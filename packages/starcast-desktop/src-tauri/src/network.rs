//! The page's way to the internet. It reaches the hosts of Starcast and nothing else, and what it
//! sends says nothing about where it came from: no origin, no cookies, no referrer.

use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::{Client, Method, Response, Url, redirect};
use serde::{Deserialize, Serialize};
use tauri::{State, ipc};
use tokio::sync::Notify;

/// Those in the policy of `starcast-web/index.html`, without its free relay, which reads every message and
/// which the app does not offer. A test compares them.
pub const HOSTS: [&str; 5] = [
    "directory.0ai.run",
    "points.0ai.run",
    "soroban-testnet.stellar.org",
    "horizon-testnet.stellar.org",
    "friendbot.stellar.org",
];
/// All that the web app and the Stellar SDK send. Another one is a mistake, or worse.
const REQUEST_HEADERS: [&str; 11] = [
    "accept",
    "content-type",
    "x-app-name",
    "x-app-version",
    "x-client-name",
    "x-client-version",
    "x-starcast-auth",
    "x-starcast-e2ee",
    "x-starcast-reserve",
    "x-starcast-topup",
    "x-starcast-voucher",
];
/// All that a browser would show the page.
const RESPONSE_HEADERS: [&str; 3] = ["content-type", "retry-after", "x-starcast-e2ee"];
/// Far above any chat.
const MAX_BODY_BYTES: usize = 32 * 1024 * 1024;
/// The page never has more than a few. This keeps a broken one from using up all connections.
const MAX_OPEN: usize = 64;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// The page gives up long before this. It only ends what a page that hangs has left open.
const READ_TIMEOUT: Duration = Duration::from_secs(180);

const STOPPED: &str = "Stopped";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PageRequest {
    url: String,
    method: String,
    headers: Vec<(String, String)>,
    body: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct Head {
    status: u16,
    headers: Vec<(&'static str, String)>,
}

/// One request of the page, from the moment it is sent until its reply was read or given up.
#[derive(Default)]
struct Exchange {
    cancelled: Notify,
    /// `None` until the head of the reply is there.
    response: tokio::sync::Mutex<Option<Response>>,
    is_write: bool,
}

#[derive(Default)]
struct Exchanges {
    open: HashMap<u32, Arc<Exchange>>,
    /// Given up before they were here, see `cancel`.
    given_up: BTreeSet<u32>,
}

pub struct Network {
    client: Client,
    exchanges: Mutex<Exchanges>,
}

impl Network {
    pub fn new() -> Self {
        let client = Client::builder()
            .redirect(redirect::Policy::none())
            .referer(false)
            .connect_timeout(CONNECT_TIMEOUT)
            .read_timeout(READ_TIMEOUT)
            .user_agent(concat!("starcast-desktop/", env!("CARGO_PKG_VERSION")))
            .build()
            .expect("the HTTP client takes only constants");
        Self {
            client,
            exchanges: Mutex::default(),
        }
    }

    /// Whether something is on its way that may move money, such as a voucher or a transaction.
    pub fn is_writing(&self) -> bool {
        self.exchanges().open.values().any(|exchange| exchange.is_write)
    }

    /// Gives up everything that a page has left behind.
    pub fn clear(&self) {
        for exchange in std::mem::take(&mut *self.exchanges()).open.values() {
            exchange.cancelled.notify_one();
        }
    }

    /// Sends a request and waits for the head of the reply.
    async fn open(&self, id: u32, request: reqwest::Request) -> Result<Head, String> {
        let exchange = Arc::new(Exchange {
            is_write: request.method() == Method::POST,
            ..Exchange::default()
        });
        {
            let mut exchanges = self.exchanges();
            if exchanges.given_up.remove(&id) {
                return Err(STOPPED.into());
            }
            if exchanges.open.len() >= MAX_OPEN {
                return Err("Too many requests at once".into());
            }
            exchanges.open.insert(id, exchange.clone());
        }
        let sent = tokio::select! {
            _ = exchange.cancelled.notified() => return Err(STOPPED.into()),
            sent = self.client.execute(request) => sent,
        };
        // What the error says can name an address, and the page needs no more than this.
        let response = match sent {
            Ok(response) if response.status().is_redirection() => Err("The host sent a redirect"),
            Ok(response) => Ok(response),
            Err(_) => Err("The host could not be reached"),
        }
        .inspect_err(|_| self.forget(id))?;
        let headers = RESPONSE_HEADERS.iter().filter_map(|name| {
            let value = response.headers().get(*name)?.to_str().ok()?;
            Some((*name, value.to_owned()))
        });
        let head = Head {
            status: response.status().as_u16(),
            headers: headers.collect(),
        };
        *exchange.response.lock().await = Some(response);
        Ok(head)
    }

    /// The next piece of the reply as soon as there is one. It is empty at the end.
    async fn read(&self, id: u32) -> Result<Vec<u8>, String> {
        let exchange = self.exchanges().open.get(&id).cloned().ok_or(STOPPED)?;
        let mut response = exchange.response.lock().await;
        let response = response.as_mut().ok_or("There is no reply yet")?;
        loop {
            let piece = tokio::select! {
                _ = exchange.cancelled.notified() => return Err(STOPPED.into()),
                piece = response.chunk() => piece,
            };
            match piece {
                Ok(Some(piece)) if piece.is_empty() => {}
                Ok(Some(piece)) => return Ok(piece.into()),
                Ok(None) => {
                    self.forget(id);
                    return Ok(Vec::new());
                }
                Err(_) => {
                    self.forget(id);
                    return Err("The connection was lost".into());
                }
            }
        }
    }

    /// Dropping a reply that was not read to its end closes its connection, which tells the host.
    fn cancel(&self, id: u32) {
        let mut exchanges = self.exchanges();
        if let Some(exchange) = exchanges.open.remove(&id) {
            exchange.cancelled.notify_one();
            return;
        }
        // Commands run side by side, so this one can be faster than its `net_open`. Or the reply has just
        // ended, and then the number stays here until newer ones push it out.
        exchanges.given_up.insert(id);
        if exchanges.given_up.len() > MAX_OPEN {
            exchanges.given_up.pop_first();
        }
    }

    fn forget(&self, id: u32) {
        self.exchanges().open.remove(&id);
    }

    fn exchanges(&self) -> MutexGuard<'_, Exchanges> {
        self.exchanges.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// Only what the web app would send from a browser passes. Everything here comes from the page.
fn check(request: PageRequest) -> Result<reqwest::Request, String> {
    let url = Url::parse(&request.url).map_err(|_| "This is not an address")?;
    let is_known =
        url.scheme() == "https" && url.port().is_none() && url.host_str().is_some_and(|host| HOSTS.contains(&host));
    if !is_known || !url.username().is_empty() || url.password().is_some() {
        return Err("This host is not one of Starcast's".into());
    }
    let method = match (request.method.as_str(), &request.body) {
        ("GET", None) => Method::GET,
        ("POST", _) => Method::POST,
        _ => return Err("Only GET and POST are sent".into()),
    };
    let mut headers = HeaderMap::new();
    for (name, value) in request.headers {
        let known = REQUEST_HEADERS.iter().find(|known| name.eq_ignore_ascii_case(known));
        let name = known.ok_or_else(|| format!("The header {name:?} is not sent"))?;
        let value = HeaderValue::from_str(&value).map_err(|_| format!("The header {name} has a bad value"))?;
        headers.insert(HeaderName::from_static(name), value);
    }
    let mut checked = reqwest::Request::new(method, url);
    *checked.headers_mut() = headers;
    if let Some(body) = request.body {
        if body.len() > MAX_BODY_BYTES {
            return Err("The request is too long".into());
        }
        *checked.body_mut() = Some(body.into());
    }
    Ok(checked)
}

#[tauri::command]
pub async fn net_open(network: State<'_, Network>, id: u32, request: PageRequest) -> Result<Head, String> {
    network.open(id, check(request)?).await
}

#[tauri::command]
pub async fn net_read(network: State<'_, Network>, id: u32) -> Result<ipc::Response, String> {
    network.read(id).await.map(ipc::Response::new)
}

#[tauri::command]
pub fn net_cancel(network: State<'_, Network>, id: u32) {
    network.cancel(id);
}

#[cfg(test)]
mod tests;
