//! Which hosts a URL chosen by someone else may point to.

use std::fmt::Display;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use url::Url;

use crate::error::{Error, Result};

const METADATA_HOSTS: [&str; 4] = ["metadata", "metadata.google.internal", "metadata.goog", "metadata.azure.com"];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HostKind {
    Public,
    Local,
    Forbidden,
}

/// Cloud metadata services and link-local, multicast and unspecified ranges are never a real server.
fn classify_v4(ip: Ipv4Addr) -> HostKind {
    match ip.octets() {
        [169, 254, ..] | [100, 100, 100, 200] | [0, 0, 0, 0] | [224..=239, ..] => HostKind::Forbidden,
        [0 | 10 | 127, ..]
        | [100, 64..=127, ..]
        | [172, 16..=31, ..]
        | [192, 168, ..]
        | [198, 18 | 19, ..]
        | [240..=255, ..] => HostKind::Local,
        _ => HostKind::Public,
    }
}

fn classify_v6(ip: Ipv6Addr) -> HostKind {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return classify_v4(v4);
    }
    match ip.segments() {
        [0xfe80..=0xfebf | 0xff00..=0xffff, ..]
        | [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254]
        | [0, 0, 0, 0, 0, 0, 0, 0] => HostKind::Forbidden,
        [0xfc00..=0xfdff, ..] | [0, 0, 0, 0, 0, 0, 0, 1] => HostKind::Local,
        _ => HostKind::Public,
    }
}

/// `fe80::1%en0` names the same address as `fe80::1`.
fn parse_ip(host: &str) -> Option<IpAddr> {
    let address = match host.split_once('%') {
        Some((address, zone)) => {
            let is_zone = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b':');
            if zone.is_empty() || !zone.bytes().all(is_zone) || !address.contains(':') {
                return None;
            }
            address
        }
        None => host,
    };
    address.parse().ok()
}

pub fn classify_host(hostname: &str) -> HostKind {
    let lower = hostname.to_lowercase();
    let host = lower.strip_prefix('[').unwrap_or(&lower);
    let host = host.strip_suffix(']').unwrap_or(host);
    let host = host.strip_suffix('.').unwrap_or(host);
    match parse_ip(host) {
        Some(IpAddr::V4(ip)) => return classify_v4(ip),
        Some(IpAddr::V6(ip)) => return classify_v6(ip),
        None => {}
    }
    if METADATA_HOSTS.contains(&host) || host.ends_with(".internal") {
        return HostKind::Forbidden;
    }
    let is_local_name = [".localhost", ".local", ".lan", ".home.arpa"].iter().any(|end| host.ends_with(end));
    if host == "localhost" || is_local_name || !host.contains('.') {
        return HostKind::Local;
    }
    HostKind::Public
}

/// Checks a base URL and returns it without a trailing slash. Public hosts need https, so a name that
/// resolves to a private address still fails, because nothing there has its certificate.
pub fn read_base_url(raw: &str, label: &dyn Display, allow_local: bool) -> Result<String> {
    let refuse = |why: &str| Err(Error::validation(format!("{label} {why}")));
    let Ok(url) = Url::parse(raw) else { return refuse("is not a valid URL") };
    let is_https = url.scheme() == "https";
    if !is_https && url.scheme() != "http" {
        return refuse("must be an http or https URL");
    }
    if !url.username().is_empty() || url.password().is_some_and(|password| !password.is_empty()) {
        return refuse("must not hold credentials");
    }
    let is_used = |part: Option<&str>| part.is_some_and(|part| !part.is_empty());
    if is_used(url.query()) || is_used(url.fragment()) {
        return refuse("must not have a query or fragment");
    }
    match classify_host(url.host_str().unwrap_or_default()) {
        HostKind::Forbidden => refuse("points to a metadata or link-local host"),
        HostKind::Local if !allow_local => refuse("points to a local or private host"),
        HostKind::Public if !is_https => refuse("must use https"),
        _ => Ok(url.as_str().trim_end_matches('/').to_owned()),
    }
}
