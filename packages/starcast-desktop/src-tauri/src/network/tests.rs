use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc;
use std::thread;

use super::*;

fn request(method: &str, url: &str, headers: &[(&str, &str)], body: Option<&str>) -> PageRequest {
    PageRequest {
        url: url.into(),
        method: method.into(),
        headers: headers
            .iter()
            .map(|(name, value)| (name.to_string(), value.to_string()))
            .collect(),
        body: body.map(Into::into),
    }
}

#[test]
fn the_hosts_are_those_of_the_website_without_its_free_relay() {
    let html = include_str!("../../../../starcast-web/index.html");
    let (_, rest) = html.split_once("connect-src 'self' ").unwrap();
    let (hosts, _) = rest.split_once(';').unwrap();
    let relay = "https://starcast-gateway.0ai.run";
    let (relays, others): (Vec<_>, Vec<_>) = hosts.split(' ').partition(|host| *host == relay);
    assert_eq!(relays, [relay]);
    assert_eq!(others, HOSTS.map(|host| format!("https://{host}")));
    assert!(check(request("GET", &format!("{relay}/api/mpp/info"), &[], None)).is_err());
}

#[test]
fn sends_what_the_web_app_sends() {
    let headers = [
        ("Content-Type", "application/json"),
        ("X-Client-Name", "js-stellar-sdk"),
        ("x-starcast-auth", "abc"),
    ];
    let checked = check(request(
        "POST",
        "https://directory.0ai.run/v1/route/ab/infer",
        &headers,
        Some("{}"),
    ))
    .unwrap();
    assert_eq!(checked.method(), Method::POST);
    assert_eq!(checked.headers()["x-starcast-auth"], "abc");
    assert_eq!(checked.headers().len(), 3);
    assert_eq!(checked.body().unwrap().as_bytes(), Some(&b"{}"[..]));
    assert!(check(request("GET", "https://friendbot.stellar.org/?addr=G", &[], None)).is_ok());
}

#[test]
fn refuses_everything_else() {
    let refused =
        |method: &str, url: &str, headers: &[(&str, &str)]| check(request(method, url, headers, None)).is_err();
    for url in [
        "http://directory.0ai.run/",
        "https://directory.0ai.run:8443/",
        "https://directory.0ai.run.evil.example/",
        "https://directory.0ai.run@evil.example/",
        "https://user:pass@directory.0ai.run/",
        "https://evil.example/#directory.0ai.run",
        "https://127.0.0.1/",
        "file:///etc/hosts",
        "//directory.0ai.run/",
        "",
    ] {
        assert!(refused("GET", url, &[]), "{url}");
    }
    let known = "https://directory.0ai.run/";
    for method in ["PUT", "DELETE", "OPTIONS", "CONNECT", "get", ""] {
        assert!(refused(method, known, &[]), "{method}");
    }
    for header in [
        "origin",
        "cookie",
        "host",
        "authorization",
        "referer",
        "x-forwarded-for",
        "a b",
    ] {
        assert!(refused("GET", known, &[(header, "x")]), "{header}");
    }
    assert!(refused("GET", known, &[("accept", "a\r\nhost: evil.example")]));
    assert!(check(request("GET", known, &[], Some("body"))).is_err());
    assert!(check(request("POST", known, &[], Some(&"x".repeat(MAX_BODY_BYTES + 1)))).is_err());
}

/// A server for one request. It hands over the connection once it has read the head.
fn serve(answer: impl FnOnce(TcpStream, String) + Send + 'static) -> Url {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
    thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut head = Vec::new();
        let mut byte = [0];
        while !head.ends_with(b"\r\n\r\n") {
            stream.read_exact(&mut byte).unwrap();
            head.push(byte[0]);
        }
        answer(stream, String::from_utf8(head).unwrap());
    });
    url
}

fn post(url: Url) -> reqwest::Request {
    reqwest::Request::new(Method::POST, url)
}

fn chunk(stream: &mut TcpStream, text: &str) {
    write!(stream, "{:x}\r\n{text}\r\n", text.len()).unwrap();
}

const HEAD: &[u8] = b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nset-cookie: a=b\r\nx-starcast-e2ee: v1\r\ntransfer-encoding: chunked\r\n\r\n";

#[tokio::test]
async fn passes_each_piece_on_before_the_next_one_is_sent() {
    let (go_on, wait) = mpsc::channel::<()>();
    let url = serve(move |mut stream, head| {
        assert!(!head.to_lowercase().contains("origin") && !head.to_lowercase().contains("cookie"));
        stream.write_all(HEAD).unwrap();
        for text in ["one", "two"] {
            wait.recv().unwrap();
            chunk(&mut stream, text);
        }
        wait.recv().unwrap();
        chunk(&mut stream, "");
    });
    let network = Network::new();
    let head = network.open(1, post(url)).await.unwrap();
    assert_eq!(head.status, 200);
    assert_eq!(
        head.headers,
        [
            ("content-type", "text/event-stream".to_owned()),
            ("x-starcast-e2ee", "v1".to_owned())
        ]
    );
    for expected in ["one", "two", ""] {
        assert!(network.is_writing());
        go_on.send(()).unwrap();
        assert_eq!(network.read(1).await.unwrap(), expected.as_bytes());
    }
    assert!(!network.is_writing());
    assert!(network.read(1).await.is_err());
}

/// Resolves once the client has closed the connection.
fn wait_for_hang_up(mut stream: TcpStream) {
    stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    assert!(matches!(stream.read(&mut [0; 16]), Ok(0)), "the client is still there");
}

#[tokio::test]
async fn cancelling_closes_the_connection_to_the_host() {
    for has_answered in [false, true] {
        let (tell, told) = tokio::sync::oneshot::channel();
        let (arrived, has_arrived) = tokio::sync::oneshot::channel();
        let url = serve(move |mut stream, _| {
            if has_answered {
                stream.write_all(HEAD).unwrap();
            }
            arrived.send(()).unwrap();
            wait_for_hang_up(stream);
            tell.send(()).unwrap();
        });
        let network = Arc::new(Network::new());
        let reader = tokio::spawn({
            let network = network.clone();
            async move {
                network.open(1, post(url)).await?;
                network.read(1).await.map(|_| ())
            }
        });
        has_arrived.await.unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        network.cancel(1);
        assert_eq!(reader.await.unwrap(), Err(STOPPED.to_owned()));
        told.await.expect("the host was not told");
        assert!(!network.is_writing());
    }
}

#[tokio::test]
async fn a_request_that_was_given_up_before_it_came_is_not_sent() {
    let network = Network::new();
    network.cancel(7);
    let nobody = Url::parse("http://127.0.0.1:9/").unwrap();
    assert_eq!(network.open(7, post(nobody.clone())).await.unwrap_err(), STOPPED);
    // Late ones pile up only so far.
    (100..1_000).for_each(|id| network.cancel(id));
    assert_eq!(network.exchanges().given_up.len(), MAX_OPEN);
    assert_ne!(network.open(8, post(nobody)).await.unwrap_err(), STOPPED);
}

#[tokio::test]
async fn follows_no_redirect() {
    let url = serve(|mut stream, _| {
        stream
            .write_all(b"HTTP/1.1 302 Found\r\nlocation: http://127.0.0.1:9/\r\ncontent-length: 0\r\n\r\n")
            .unwrap();
    });
    let network = Network::new();
    assert_eq!(
        network.open(1, post(url)).await.unwrap_err(),
        "The host sent a redirect"
    );
    assert!(!network.is_writing());
}
