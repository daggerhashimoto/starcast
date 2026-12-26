"""SSRF-hardened parallel page fetcher and query-focused passage extractor for Starcast web search.

Security invariants (enforced before and at the socket layer):
  - Scheme strictly `http://` or `https://`; ports strictly `80` or `443`; no embedded credentials.
  - DNS resolution happens ONCE inside a custom `httpcore.AsyncNetworkBackend` (`_SafePublicNetworkBackend`)
    that validates EVERY resolved IP address against `is_strictly_public_ip()` (rejecting loopback,
    RFC1918, link-local `169.254.0.0/16`, cloud metadata `169.254.169.254`/`fd00:ec2::254`, CGNAT
    `100.64.0.0/10`, IPv6 ULA `fc00::/7`, IPv4-mapped IPv6 `::ffff:127.0.0.1`, 6to4/Teredo private
    tunnels, multicast, unspecified, reserved, benchmark/doc ranges, and non-global IPs), connects
    directly to the pinned validated IP, and verifies the connected peer IP post-connect — eliminating
    DNS-rebinding windows while preserving full TLS SNI and certificate hostname verification.
  - `trust_env=False` (never inherits proxy env vars) and `follow_redirects=False` with manual
    per-hop redirect validation (max 3 hops) re-running all URL and IP checks on every hop.
  - Strict timeouts (`2.2s` per page, `2.6s` total parallel deadline), strict streaming download cap
    (`256 KiB`), and strict text/HTML/JSON/XML/Atom content-type allowlist.
  - Hidden-HTML & prompt-injection defense: strips `<script>`, `<style>`, `<noscript>`, `<svg>`,
    `<nav>`, `<footer>`, `<aside>`, `<template>`, `<iframe>`, HTML comments, and hidden elements
    (`hidden`, `aria-hidden="true"`, `display:none`, `visibility:hidden`, `opacity:0`, `font-size:0`,
    off-screen positioning, `sr-only`/`visually-hidden`/`d-none`), then applies full control-char,
    bidi, invisible-tag, and multi-family LLM control-token stripping via `sanitize_untrusted_text`.
  - Zero-key structured fast-paths (GitHub `/releases.atom` with XXE/DOCTYPE rejection, clean HTML
    headings/tables/lists, JSON/plain-text extraction) plus a bounded in-memory page cache keyed
    strictly on `sha256(canonical_url)` (zero user data).
"""

from __future__ import annotations

import asyncio
import hashlib
import html as html_lib
import ipaddress
import json
import math
import os
import re
import socket
import threading
import time
import xml.etree.ElementTree as ET
import zlib
from dataclasses import dataclass
from html.parser import HTMLParser
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence, Set, Tuple
from urllib.parse import urljoin, urlparse

import anyio
import httpcore
import httpx
from httpcore._backends.anyio import AnyIOStream

from mpp_wire import BoundedRegistry
from relay_upstreams import RELAY_USER_AGENT

ALLOWED_FETCH_PORTS: frozenset[int] = frozenset({80, 443})
MAX_REDIRECTS = 3
MAX_FETCH_BYTES = 256 * 1024  # 256 KiB streaming cap per page
DEFAULT_PAGE_TIMEOUT_SEC = 1.9
DEFAULT_TOTAL_DEADLINE_SEC = 2.3
DEFAULT_MAX_FETCH_PAGES = 4
DEFAULT_MAX_PASSAGE_CHARS = 1800
DEFAULT_PAGE_CACHE_TTL_SEC = 1200  # 20 minutes
DEFAULT_PAGE_CACHE_MAX_ENTRIES = 256

ALLOWED_CONTENT_TYPES: frozenset[str] = frozenset(
    {
        "text/html",
        "application/xhtml+xml",
        "text/plain",
        "text/markdown",
        "text/x-markdown",
        "application/json",
        "application/xml",
        "text/xml",
        "application/atom+xml",
        "application/rss+xml",
    }
)

_BLOCKED_METADATA_HOSTS = frozenset(
    {
        "169.254.169.254",
        "169.254.170.2",
        "fd00:ec2::254",
        "metadata.google.internal",
        "metadata.goog",
        "metadata.azure.com",
        "metadata",
    }
)

_BLOCKED_LOCAL_SUFFIXES = (".localhost", ".local", ".internal", ".arpa", ".lan")

_EXTRA_BLOCKED_NETWORKS: Tuple[ipaddress._BaseNetwork, ...] = (
    ipaddress.ip_network("100.64.0.0/10"),      # CGNAT (RFC 6598)
    ipaddress.ip_network("192.0.0.0/24"),       # IETF protocol assignments
    ipaddress.ip_network("192.0.2.0/24"),       # TEST-NET-1
    ipaddress.ip_network("198.18.0.0/15"),      # Benchmarking
    ipaddress.ip_network("198.51.100.0/24"),    # TEST-NET-2
    ipaddress.ip_network("203.0.113.0/24"),     # TEST-NET-3
    ipaddress.ip_network("240.0.0.0/4"),        # Reserved future use
    ipaddress.ip_network("fc00::/7"),           # IPv6 Unique Local (ULA)
    ipaddress.ip_network("fe80::/10"),          # IPv6 Link-Local
    ipaddress.ip_network("2001:db8::/32"),      # IPv6 Documentation
    ipaddress.ip_network("100::/64"),           # IPv6 Discard-Only
)

_SKIP_FETCH_DOMAINS = frozenset(
    {
        "youtube.com",
        "youtu.be",
        "vimeo.com",
        "tiktok.com",
        "instagram.com",
        "facebook.com",
        "x.com",
        "twitter.com",
        "pinterest.com",
        "linkedin.com",
    }
)

_SKIP_BINARY_EXTENSIONS = (
    ".pdf", ".zip", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".7z", ".rar",
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico", ".bmp",
    ".mp3", ".mp4", ".webm", ".avi", ".mov", ".wav", ".ogg",
    ".exe", ".dmg", ".pkg", ".deb", ".rpm", ".msi", ".apk", ".wasm", ".bin",
    ".woff", ".woff2", ".ttf", ".otf", ".eot",
)

_GITHUB_REPO_RE = re.compile(
    r"^/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)(?:/(releases(?:/(?:latest|tag/[^/?#]+))?)?)?/?$"
)

# CSS / hidden-element detection (strips CSS comments and decodes CSS escapes first).
_CSS_COMMENT_RE = re.compile(r"/\*.*?\*/", re.DOTALL)
_CSS_HEX_ESCAPE_RE = re.compile(r"\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?")
_CSS_SIMPLE_ESCAPE_RE = re.compile(r"\\([^\r\n\f0-9a-fA-F])")
_HIDDEN_STYLE_RE = re.compile(
    r"(?i)(?:"
    r"(?:^|;)\s*display\s*:\s*none\b|"
    r"(?:^|;)\s*visibility\s*:\s*(?:hidden|collapse)\b|"
    r"(?:^|;)\s*opacity\s*:\s*0(?:\.0\d*)?(?:\s*!important)?\s*(?:;|$)|"
    r"(?:^|;)\s*font-size\s*:\s*0(?:\.\d+)?(?:px|pt|em|rem|%)?(?:\s*!important)?\s*(?:;|$)|"
    r"(?:^|;)\s*color\s*:\s*(?:"
    r"transparent\b|"
    r"(?:rgba|hsla)\(\s*[^,)]+,\s*[^,)]+,\s*[^,)]+,\s*0(?:\.0\d*)?\s*\)|"
    r"(?:rgb|hsl)\([^)]*/\s*0(?:\.0\d*)?%?\s*\)|"
    r"#[0-9a-f]{6}0[0-9a-f]\b|"
    r"#[0-9a-f]{3}0\b"
    r")|"
    r"(?:^|;)\s*clip-path\s*:\s*inset\(\s*(?:50|100)%|"
    r"(?:^|;)\s*clip\s*:\s*rect\(\s*(?:0(?:px)?|1px)\s*,?\s*(?:0(?:px)?|1px)\s*,?\s*(?:0(?:px)?|1px)\s*,?\s*(?:0(?:px)?|1px)\s*\)|"
    r"(?:^|;)\s*transform\s*:\s*scale(?:[xy]|3d)?\(\s*0\b|"
    r"(?:^|;)\s*text-indent\s*:\s*-\d{3,}|"
    r"(?:^|;)\s*(?:left|top)\s*:\s*-\d{3,}|"
    r"(?:^|;)\s*(?:max-)?(?:width|height)\s*:\s*(?:0(?:\.0+)?(?:px|em|rem|%)?|1px)\b[^}]*overflow\s*:\s*hidden|"
    r"(?:^|;)\s*overflow\s*:\s*hidden[^}]*(?:max-)?(?:width|height)\s*:\s*(?:0(?:\.0+)?(?:px|em|rem|%)?|1px)\b"
    r")"
)
_HIDDEN_CLASSES = frozenset(
    {
        "sr-only",
        "sr_only",
        "visually-hidden",
        "visuallyhidden",
        "screen-reader-text",
        "screen-reader-only",
        "d-none",
        "hidden",
        "is-hidden",
        "u-hidden",
        "hide",
    }
)

# Subtrees to skip completely during HTML extraction.
_SKIP_TAGS = frozenset(
    {
        "script", "style", "noscript", "svg", "math", "template", "iframe",
        "object", "embed", "canvas", "audio", "video", "source", "picture",
        "nav", "footer", "aside", "form", "button", "select", "option",
        "textarea", "input", "dialog", "menu", "head", "title",
    }
)
_VOID_TAGS = frozenset(
    {
        "area", "base", "br", "col", "embed", "hr", "img", "input",
        "link", "meta", "param", "source", "track", "wbr",
    }
)
_HEADING_TAGS = frozenset({"h1", "h2", "h3", "h4"})
_BLOCK_BREAK_TAGS = frozenset(
    {"p", "div", "section", "article", "main", "blockquote", "pre", "li", "dt", "dd", "tr", "hr", "br"}
)

_FACT_SIGNAL_RE = re.compile(
    r"(?i)(?:\bv?\d+\.\d+(?:\.\d+)?(?:-[a-z0-9.]+)?\b|\$\s*\d+(?:\.\d+)?|€\s*\d+(?:\.\d+)?|"
    r"\b20[2-3]\d\b|\b\d+(?:\.\d+)?\s*(?:xlm|stroops|usd|eur|gb|tb|mb|vcpu|ram|ms|k|m|tokens|queries|%|peps?)\b|"
    r"\bPEP\s+\d{3,4}\b|\bRFC\s+\d{3,5}\b)"
)

_TOKEN_RE = re.compile(r"[a-z0-9_]+(?:[.-][a-z0-9_]+)*")
_CTRL_ALL_RE = re.compile(r"[\x00-\x1f\x7f]")


class SSRFBlockedError(RuntimeError):
    """Raised when a URL, port, redirect, or resolved IP violates SSRF protections."""


# ---------------------------------------------------------------------------
# Environment Knobs
# ---------------------------------------------------------------------------


def _env_int(name: str, default: int, low: int, high: int) -> int:
    try:
        value = int(os.environ.get(name, "").strip())
    except ValueError:
        return default
    return value if low <= value <= high else default


def _env_float(name: str, default: float, low: float, high: float) -> float:
    try:
        value = float(os.environ.get(name, "").strip())
    except ValueError:
        return default
    return value if low <= value <= high else default


def is_fetch_enabled() -> bool:
    return os.environ.get("STARCAST_WEB_FETCH_ENABLED", "1").strip().lower() not in (
        "0", "false", "no", "off"
    )


def max_fetch_pages() -> int:
    return _env_int("STARCAST_WEB_FETCH_MAX_PAGES", DEFAULT_MAX_FETCH_PAGES, 0, 4)


def page_timeout_sec() -> float:
    return _env_float("STARCAST_WEB_FETCH_TIMEOUT_SEC", DEFAULT_PAGE_TIMEOUT_SEC, 0.5, 8.0)


def total_deadline_sec() -> float:
    return _env_float("STARCAST_WEB_FETCH_DEADLINE_SEC", DEFAULT_TOTAL_DEADLINE_SEC, 0.8, 10.0)


def max_passage_chars() -> int:
    return _env_int("STARCAST_WEB_FETCH_MAX_PASSAGE_CHARS", DEFAULT_MAX_PASSAGE_CHARS, 400, 4000)


# ---------------------------------------------------------------------------
# Airtight SSRF Defense: URL, Port, IP, and DNS-Pinned Socket Validation
# ---------------------------------------------------------------------------


def _looks_like_obfuscated_ip(host: str) -> bool:
    labels = host.split(".")
    return all(re.fullmatch(r"(?:0x[0-9a-f]+|\d+)", lbl, re.IGNORECASE) for lbl in labels)


def is_strictly_public_ip(raw_ip: Any) -> bool:
    """Return True ONLY if `raw_ip` is a strictly globally routable unicast public IP."""
    try:
        ip = raw_ip if isinstance(raw_ip, (ipaddress.IPv4Address, ipaddress.IPv6Address)) else ipaddress.ip_address(str(raw_ip).strip())
    except ValueError:
        return False

    if isinstance(ip, ipaddress.IPv6Address):
        if ip.ipv4_mapped is not None:
            return is_strictly_public_ip(ip.ipv4_mapped)
        if ip.sixtofour is not None and not is_strictly_public_ip(ip.sixtofour):
            return False
        if ip.teredo is not None:
            server_ip, client_ip = ip.teredo
            if not (is_strictly_public_ip(server_ip) and is_strictly_public_ip(client_ip)):
                return False

    if str(ip) in _BLOCKED_METADATA_HOSTS:
        return False
    if (
        ip.is_loopback
        or ip.is_private
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
        or not ip.is_global
    ):
        return False
    for net in _EXTRA_BLOCKED_NETWORKS:
        if ip.version == net.version and ip in net:
            return False
    return True


def validate_fetch_url(raw_url: Any) -> Tuple[str, str, int]:
    """Validate an untrusted URL for safe outbound fetching.

    Returns `(clean_url, hostname, port)` or raises `SSRFBlockedError`.
    """
    if not isinstance(raw_url, str):
        raise SSRFBlockedError("URL must be a string.")
    url = raw_url.strip()
    if not url or len(url) > 2048:
        raise SSRFBlockedError("URL is empty or exceeds max length.")
    if _CTRL_ALL_RE.search(url) or any(ch.isspace() for ch in url):
        raise SSRFBlockedError("URL contains control characters or whitespace.")

    try:
        parsed = urlparse(url)
    except ValueError as exc:
        raise SSRFBlockedError("Malformed URL.") from exc

    scheme = (parsed.scheme or "").lower()
    if scheme not in ("http", "https"):
        raise SSRFBlockedError(f"Disallowed URL scheme '{scheme}'.")
    if parsed.username is not None or parsed.password is not None or "@" in (parsed.netloc or ""):
        raise SSRFBlockedError("URL credentials are forbidden.")

    try:
        explicit_port = parsed.port
    except ValueError as exc:
        raise SSRFBlockedError("Invalid URL port.") from exc
    port = explicit_port if explicit_port is not None else (443 if scheme == "https" else 80)
    if port not in ALLOWED_FETCH_PORTS:
        raise SSRFBlockedError(f"Disallowed port {port}; only 80 and 443 are permitted.")

    host = (parsed.hostname or "").strip().lower()
    if not host or host.startswith(".") or host.endswith(".") or ".." in host:
        raise SSRFBlockedError("Invalid hostname.")
    if host in ("localhost", "localhost.localdomain") or host in _BLOCKED_METADATA_HOSTS:
        raise SSRFBlockedError(f"Blocked host '{host}'.")
    if any(host.endswith(suffix) for suffix in _BLOCKED_LOCAL_SUFFIXES):
        raise SSRFBlockedError(f"Blocked local/internal host suffix '{host}'.")

    ip_obj: Optional[ipaddress._BaseAddress] = None
    try:
        ip_obj = ipaddress.ip_address(host)
    except ValueError:
        ip_obj = None

    if ip_obj is not None:
        if not is_strictly_public_ip(ip_obj):
            raise SSRFBlockedError(f"Blocked non-public IP literal '{host}'.")
    else:
        if _looks_like_obfuscated_ip(host):
            raise SSRFBlockedError(f"Blocked obfuscated IP hostname '{host}'.")
        if "." not in host or not re.fullmatch(r"[a-z0-9.-]{3,253}", host):
            raise SSRFBlockedError(f"Invalid public hostname '{host}'.")

    return url, host, port


DnsResolverFn = Callable[[str, int], Any]


async def resolve_and_verify_public_ips(
    host: str,
    port: int,
    *,
    dns_resolver: Optional[DnsResolverFn] = None,
) -> List[str]:
    """Resolve `host` and verify EVERY returned IP is strictly public (fails closed on any private IP)."""
    if port not in ALLOWED_FETCH_PORTS:
        raise SSRFBlockedError(f"Disallowed port {port}.")

    # Direct IP literal check.
    try:
        ip_literal = ipaddress.ip_address(host)
    except ValueError:
        ip_literal = None
    if ip_literal is not None:
        if not is_strictly_public_ip(ip_literal):
            raise SSRFBlockedError(f"Blocked non-public IP '{host}'.")
        return [str(ip_literal)]

    try:
        if dns_resolver is not None:
            raw_infos = dns_resolver(host, port)
            if asyncio.iscoroutine(raw_infos):
                raw_infos = await raw_infos
        else:
            loop = asyncio.get_running_loop()
            raw_infos = await loop.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except SSRFBlockedError:
        raise
    except Exception as exc:
        raise SSRFBlockedError(f"DNS resolution failed for '{host}': {type(exc).__name__}") from exc

    v4_ips: List[str] = []
    v6_ips: List[str] = []
    seen: Set[str] = set()
    for info in raw_infos or ():
        if isinstance(info, str):
            ip_str = info.strip()
        elif isinstance(info, (tuple, list)) and len(info) >= 5 and isinstance(info[4], (tuple, list)) and info[4]:
            ip_str = str(info[4][0]).strip()
        else:
            continue
        # Strip IPv6 scope ID (`fe80::1%eth0`) before validation (and reject scoped addresses!).
        if "%" in ip_str:
            raise SSRFBlockedError(f"Blocked scoped IP '{ip_str}' for '{host}'.")
        try:
            ip_obj = ipaddress.ip_address(ip_str)
        except ValueError as exc:
            raise SSRFBlockedError(f"Invalid resolved IP '{ip_str}' for '{host}'.") from exc
        if not is_strictly_public_ip(ip_obj):
            raise SSRFBlockedError(f"DNS resolved '{host}' to non-public IP '{ip_obj}'.")
        canonical = str(ip_obj)
        if canonical not in seen:
            seen.add(canonical)
            if ip_obj.version == 4:
                v4_ips.append(canonical)
            else:
                v6_ips.append(canonical)

    ips = v4_ips + v6_ips
    if not ips:
        raise SSRFBlockedError(f"DNS returned no usable public IPs for '{host}'.")
    return ips


class _SafePublicNetworkBackend(httpcore.AsyncNetworkBackend):
    """Socket-level DNS-pinning backend for `httpcore` — blocks DNS rebinding and non-public peers."""

    def __init__(self, dns_resolver: Optional[DnsResolverFn] = None) -> None:
        self._dns_resolver = dns_resolver

    async def connect_tcp(
        self,
        host: str,
        port: int,
        timeout: float | None = None,
        local_address: str | None = None,
        socket_options: Iterable[Tuple[int, int, int]] | None = None,
    ) -> httpcore.AsyncNetworkStream:
        if port not in ALLOWED_FETCH_PORTS:
            raise httpcore.ConnectError(f"Blocked outbound port {port}")

        try:
            validated_ips = await resolve_and_verify_public_ips(
                host, port, dns_resolver=self._dns_resolver
            )
        except SSRFBlockedError as exc:
            raise httpcore.ConnectError(str(exc)) from exc

        last_err: Optional[Exception] = None
        for pinned_ip in validated_ips[:3]:
            try:
                with anyio.fail_after(timeout):
                    stream = await anyio.connect_tcp(
                        remote_host=pinned_ip,
                        remote_port=port,
                        local_host=local_address,
                    )
                    # Defense-in-depth: re-verify the actual connected socket peer IP.
                    peer = stream.extra(anyio.abc.SocketAttribute.remote_address, None)
                    peer_ip = peer[0] if isinstance(peer, (tuple, list)) and peer else pinned_ip
                    if not is_strictly_public_ip(peer_ip):
                        await stream.aclose()
                        raise httpcore.ConnectError(f"Connected peer IP '{peer_ip}' is non-public")
                    if socket_options:
                        raw_sock = stream.extra(anyio.abc.SocketAttribute.raw_socket, None)
                        if raw_sock is not None:
                            for opt in socket_options:
                                raw_sock.setsockopt(*opt)
                return AnyIOStream(stream)
            except TimeoutError as exc:
                last_err = httpcore.ConnectTimeout(str(exc))
            except httpcore.ConnectError:
                raise
            except (OSError, anyio.BrokenResourceError) as exc:
                last_err = httpcore.ConnectError(str(exc))

        if last_err is not None:
            raise last_err
        raise httpcore.ConnectError(f"Failed to connect to validated IPs for '{host}'")

    async def connect_unix_socket(
        self,
        path: str,
        timeout: float | None = None,
        socket_options: Iterable[Tuple[int, int, int]] | None = None,
    ) -> httpcore.AsyncNetworkStream:
        raise httpcore.ConnectError("Unix sockets are blocked for web fetching.")

    async def sleep(self, seconds: float) -> None:
        await anyio.sleep(seconds)


class _SafePublicHTTPTransport(httpx.AsyncHTTPTransport):
    """`httpx.AsyncHTTPTransport` backed strictly by `_SafePublicNetworkBackend` (no proxies/env)."""

    def __init__(self, *, dns_resolver: Optional[DnsResolverFn] = None) -> None:
        super().__init__(
            verify=True,
            trust_env=False,
            http1=True,
            http2=False,
            limits=httpx.Limits(max_connections=16, max_keepalive_connections=6, keepalive_expiry=5.0),
            retries=0,
        )
        ssl_context = httpx.create_ssl_context(verify=True, trust_env=False)
        self._pool = httpcore.AsyncConnectionPool(
            ssl_context=ssl_context,
            max_connections=16,
            max_keepalive_connections=6,
            keepalive_expiry=5.0,
            http1=True,
            http2=False,
            retries=0,
            network_backend=_SafePublicNetworkBackend(dns_resolver=dns_resolver),
        )


def create_safe_fetch_client(*, dns_resolver: Optional[DnsResolverFn] = None) -> httpx.AsyncClient:
    """Create a hardened `httpx.AsyncClient` with socket-level DNS pinning, no redirects, and no proxy env."""
    return httpx.AsyncClient(
        transport=_SafePublicHTTPTransport(dns_resolver=dns_resolver),
        follow_redirects=False,
        trust_env=False,
        timeout=httpx.Timeout(connect=1.2, read=2.0, write=1.0, pool=1.0),
        headers={
            "User-Agent": RELAY_USER_AGENT,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,application/json;q=0.7",
            "Accept-Language": "en-US,en;q=0.9",
        },
    )


# ---------------------------------------------------------------------------
# Clean Structure-Preserving HTML / XML / JSON / Text Extractor
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ExtractedBlock:
    heading: str
    text: str
    is_heading: bool = False
    is_table_row: bool = False


def _decode_css_escapes(css: str) -> str:
    def _hex_sub(match: re.Match[str]) -> str:
        try:
            cp = int(match.group(1), 16)
            if 0 < cp <= 0x10FFFF:
                return chr(cp)
        except ValueError:
            pass
        return ""

    out = _CSS_COMMENT_RE.sub("", css)
    out = _CSS_HEX_ESCAPE_RE.sub(_hex_sub, out)
    out = _CSS_SIMPLE_ESCAPE_RE.sub(r"\1", out)
    return out


def _is_hidden_element(attrs: Sequence[Tuple[str, Optional[str]]]) -> bool:
    for raw_name, raw_val in attrs:
        name = (raw_name or "").lower()
        val = (raw_val or "").strip()
        val_low = val.lower()
        # HTML5 `hidden` is a boolean attribute: even `hidden="false"` hides the element in browsers.
        if name == "hidden":
            return True
        if name == "aria-hidden" and val_low == "true":
            return True
        if name == "type" and val_low == "hidden":
            return True
        if name == "style" and val:
            cleaned_css = _decode_css_escapes(val)
            if _HIDDEN_STYLE_RE.search(cleaned_css):
                return True
        if name == "class" and val:
            classes = {c.lower() for c in val.split()}
            if classes & _HIDDEN_CLASSES:
                return True
    return False


class _CleanHTMLBlockExtractor(HTMLParser):
    """Streaming HTML -> clean structured text blocks, discarding scripts/nav/comments/hidden DOM."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.title: str = ""
        self.meta_description: str = ""
        self.blocks: List[ExtractedBlock] = []

        self._skip_stack: List[str] = []
        self._in_body: bool = False
        self._in_title: bool = False
        self._current_heading: str = ""
        self._heading_buf: Optional[List[str]] = None
        self._buf: List[str] = []
        self._in_row: bool = False
        self._row_cells: List[str] = []
        self._cell_buf: List[str] = []
        self._in_cell: bool = False
        self._in_li: bool = False
        self._li_prefix: bool = False
        self._total_chars: int = 0
        self._max_extracted_chars: int = 48_000

    def _flush_buf(self) -> None:
        if not self._buf:
            return
        text = re.sub(r"\s+", " ", "".join(self._buf)).strip()
        self._buf.clear()
        if len(text) >= 2:
            if self._li_prefix and not text.startswith("- "):
                text = f"- {text}"
            self._li_prefix = False
            self.blocks.append(ExtractedBlock(heading=self._current_heading, text=text))
            self._total_chars += len(text)

    def handle_starttag(self, tag: str, attrs: List[Tuple[str, Optional[str]]]) -> None:
        t = tag.lower()
        if self._total_chars >= self._max_extracted_chars:
            return
        if t == "body":
            self._in_body = True
            if self._skip_stack == ["head"]:
                self._skip_stack.clear()
            if _is_hidden_element(attrs):
                self._skip_stack.append("body")
            return
        in_unhidden_head = not self._in_body and (not self._skip_stack or self._skip_stack == ["head"])
        if t == "meta":
            if in_unhidden_head and not self.meta_description:
                attr_map = {(k or "").lower(): (v or "").strip() for k, v in attrs}
                if attr_map.get("name", "").lower() in ("description", "og:description") or attr_map.get("property", "").lower() == "og:description":
                    content = attr_map.get("content", "")
                    if content:
                        self.meta_description = content[:500]
            return
        if t == "title" and in_unhidden_head:
            self._in_title = True
            return

        if self._skip_stack:
            if t not in _VOID_TAGS:
                self._skip_stack.append(t)
            return

        if t in _SKIP_TAGS or _is_hidden_element(attrs):
            if t not in _VOID_TAGS:
                self._skip_stack.append(t)
            return

        if t in _HEADING_TAGS:
            self._flush_buf()
            self._heading_buf = []
            return

        if t == "tr":
            self._flush_buf()
            self._in_row = True
            self._row_cells = []
            return
        if t in ("td", "th") and self._in_row:
            self._in_cell = True
            self._cell_buf = []
            return
        if self._in_cell and t in ("br", "p", "div", "li"):
            self._cell_buf.append(" ")
            return

        if t == "li":
            self._flush_buf()
            self._in_li = True
            self._li_prefix = True
            return
        if t in _BLOCK_BREAK_TAGS:
            self._flush_buf()

    def handle_startendtag(self, tag: str, attrs: List[Tuple[str, Optional[str]]]) -> None:
        t = tag.lower()
        if t == "meta":
            self.handle_starttag(tag, attrs)
        elif t in ("br", "hr") and not self._skip_stack:
            if self._in_cell:
                self._cell_buf.append(" ")
            else:
                self._flush_buf()

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t == "title" and self._in_title:
            self._in_title = False
            return
        if self._skip_stack:
            if t not in _VOID_TAGS:
                for idx in range(len(self._skip_stack) - 1, -1, -1):
                    if self._skip_stack[idx] == t:
                        del self._skip_stack[idx:]
                        break
            return

        if t in _HEADING_TAGS and self._heading_buf is not None:
            heading = re.sub(r"\s+", " ", "".join(self._heading_buf)).strip()
            self._heading_buf = None
            if heading:
                self._current_heading = heading[:140]
                self.blocks.append(
                    ExtractedBlock(heading=self._current_heading, text=f"## {self._current_heading}", is_heading=True)
                )
                self._total_chars += len(self._current_heading)
            return

        if t in ("td", "th") and self._in_cell:
            cell = re.sub(r"\s+", " ", "".join(self._cell_buf)).strip()
            self._cell_buf.clear()
            self._in_cell = False
            if cell:
                self._row_cells.append(cell[:240])
            return
        if t == "tr" and self._in_row:
            self._in_row = False
            if self._row_cells:
                row_text = " | ".join(self._row_cells)
                self._row_cells.clear()
                if len(row_text) >= 4:
                    self.blocks.append(
                        ExtractedBlock(
                            heading=self._current_heading,
                            text=row_text,
                            is_table_row=True,
                        )
                    )
                    self._total_chars += len(row_text)
            return

        if t == "li":
            self._flush_buf()
            self._in_li = False
            self._li_prefix = False
            return
        if t in _BLOCK_BREAK_TAGS:
            self._flush_buf()

    def handle_data(self, data: str) -> None:
        if not data or self._total_chars >= self._max_extracted_chars:
            return
        if self._in_title and len(self.title) < 200:
            self.title += data
            return
        if self._skip_stack:
            return
        if self._heading_buf is not None:
            self._heading_buf.append(data)
            return
        if self._in_cell:
            self._cell_buf.append(data)
            return
        self._buf.append(data)

    def handle_comment(self, data: str) -> None:
        # Never extract HTML comments (common prompt-injection carrier).
        return

    def finish(self) -> List[ExtractedBlock]:
        self._flush_buf()
        return self.blocks


def extract_blocks_from_html(
    raw_html: str,
    *,
    sanitizer: Callable[[str, int], str],
) -> Tuple[str, List[ExtractedBlock]]:
    """Parse HTML safely, stripping hidden elements/comments/scripts, and sanitize every block."""
    parser = _CleanHTMLBlockExtractor()
    try:
        parser.feed(raw_html)
        parser.close()
    except Exception:
        pass
    raw_blocks = parser.finish()
    title = sanitizer(re.sub(r"\s+", " ", parser.title).strip(), 160)

    cleaned: List[ExtractedBlock] = []
    if parser.meta_description:
        desc = sanitizer(parser.meta_description, 400)
        if len(desc) >= 24:
            cleaned.append(ExtractedBlock(heading="", text=desc))

    for blk in raw_blocks:
        clean_text = sanitizer(blk.text, 1200)
        if not clean_text or (not blk.is_heading and len(clean_text) < 4):
            continue
        clean_heading = sanitizer(blk.heading, 140) if blk.heading else ""
        cleaned.append(
            ExtractedBlock(
                heading=clean_heading,
                text=clean_text,
                is_heading=blk.is_heading,
                is_table_row=blk.is_table_row,
            )
        )
    return title, cleaned


def extract_blocks_from_atom_or_rss(
    raw_xml: str,
    *,
    sanitizer: Callable[[str, int], str],
) -> List[ExtractedBlock]:
    """Safely parse Atom/RSS XML (e.g. GitHub `/releases.atom`), rejecting DOCTYPE/ENTITY (anti-XXE)."""
    # Scan the entire bounded payload (up to MAX_FETCH_BYTES) so leading whitespace cannot shift DOCTYPE past a prefix cap.
    if not raw_xml or re.search(r"(?i)<!\s*(?:DOCTYPE|ENTITY)\b", raw_xml):
        return []
    try:
        root = ET.fromstring(raw_xml)
    except ET.ParseError:
        return []

    def _local(tag: str) -> str:
        return tag.rsplit("}", 1)[-1].lower() if "}" in tag else tag.lower()

    blocks: List[ExtractedBlock] = []
    entries = [el for el in root.iter() if _local(el.tag) in ("entry", "item")]
    for entry in entries[:8]:
        title = ""
        updated = ""
        body_raw = ""
        for child in entry:
            name = _local(child.tag)
            text = (child.text or "").strip()
            if name == "title" and text and not title:
                title = text
            elif name in ("updated", "published", "pubdate") and text and not updated:
                updated = text[:10]
            elif name in ("content", "summary", "description") and text and not body_raw:
                body_raw = text

        if not title and not body_raw:
            continue
        heading = sanitizer(f"{title} ({updated})" if updated else title, 160)
        if heading:
            blocks.append(ExtractedBlock(heading=heading, text=f"## Release: {heading}", is_heading=True))
        if body_raw:
            unescaped = html_lib.unescape(body_raw)
            if "<" in unescaped and ">" in unescaped:
                _, sub_blocks = extract_blocks_from_html(unescaped, sanitizer=sanitizer)
                for sb in sub_blocks[:12]:
                    if not sb.is_heading:
                        blocks.append(ExtractedBlock(heading=heading, text=sb.text, is_table_row=sb.is_table_row))
            else:
                clean_body = sanitizer(unescaped, 1000)
                if clean_body:
                    blocks.append(ExtractedBlock(heading=heading, text=clean_body))
    return blocks


def extract_blocks_from_plain_or_json(
    raw_text: str,
    content_type: str,
    *,
    sanitizer: Callable[[str, int], str],
) -> List[ExtractedBlock]:
    """Extract readable blocks from plain text, Markdown, or JSON responses."""
    blocks: List[ExtractedBlock] = []
    if content_type == "application/json":
        try:
            obj = json.loads(raw_text)
        except json.JSONDecodeError:
            obj = None
        if obj is not None:
            formatted = json.dumps(obj, ensure_ascii=False, indent=2)[:24_000]
            raw_text = formatted

    current_heading = ""
    for para in re.split(r"\n{2,}", raw_text.replace("\r\n", "\n")):
        chunk = para.strip()
        if not chunk:
            continue
        if chunk.startswith("#") and len(chunk) < 160:
            current_heading = sanitizer(chunk.lstrip("#").strip(), 140)
            if current_heading:
                blocks.append(ExtractedBlock(heading=current_heading, text=f"## {current_heading}", is_heading=True))
            continue
        clean = sanitizer(chunk, 1200)
        if len(clean) >= 6:
            blocks.append(ExtractedBlock(heading=current_heading, text=clean))
        if len(blocks) >= 120:
            break
    return blocks


# ---------------------------------------------------------------------------
# Query-Focused Passage Chunker & BM25/IDF Scorer
# ---------------------------------------------------------------------------


def _tokenize(text: str) -> List[str]:
    out: List[str] = []
    for tok in _TOKEN_RE.findall((text or "").lower()):
        out.append(tok)
        if "-" in tok or "." in tok:
            for part in re.split(r"[-.]", tok):
                if len(part) >= 2:
                    out.append(part)
    return out


@dataclass(frozen=True)
class _Passage:
    order: int
    heading: str
    text: str
    tokens: Tuple[str, ...]
    has_table: bool


def _group_blocks_into_passages(blocks: Sequence[ExtractedBlock], target_chars: int = 520) -> List[_Passage]:
    """Merge adjacent short blocks under the same heading into coherent ~350-650 char passages."""
    passages: List[_Passage] = []
    buf: List[str] = []
    buf_heading = ""
    buf_len = 0
    buf_table = False

    def _flush() -> None:
        nonlocal buf_len, buf_table
        if not buf:
            return
        body = "\n".join(buf).strip()
        buf.clear()
        buf_len = 0
        has_t = buf_table
        buf_table = False
        if len(body) < 16:
            return
        text = f"[{buf_heading}] {body}" if buf_heading and not body.startswith(f"[{buf_heading}]") else body
        passages.append(
            _Passage(
                order=len(passages),
                heading=buf_heading,
                text=text[:900],
                tokens=tuple(_tokenize(text)),
                has_table=has_t,
            )
        )

    for blk in blocks:
        if blk.is_heading:
            _flush()
            buf_heading = blk.heading
            continue
        if blk.heading != buf_heading and buf:
            _flush()
            buf_heading = blk.heading
        if buf_len + len(blk.text) + 1 > target_chars and buf:
            _flush()
            buf_heading = blk.heading
        buf.append(blk.text)
        buf_len += len(blk.text) + 1
        buf_table = buf_table or blk.is_table_row
    _flush()
    return passages


def select_query_passages(
    blocks: Sequence[ExtractedBlock],
    *,
    query_terms: Sequence[str],
    query_bigrams: Sequence[str] = (),
    prefer_numeric: bool = False,
    max_chars: int = DEFAULT_MAX_PASSAGE_CHARS,
) -> str:
    """Score extracted page passages against query terms (BM25/IDF + heading + fact density) and return top excerpt."""
    if not blocks:
        return ""
    passages = _group_blocks_into_passages(blocks)
    if not passages:
        return ""

    q_terms = [t.lower() for t in query_terms if len(t) >= 2]
    q_set = set(q_terms)
    n_docs = len(passages)
    avg_len = sum(max(1, len(p.tokens)) for p in passages) / max(1, n_docs)

    # Document frequency for IDF weighting across passages on this page.
    df: Dict[str, int] = {}
    for p in passages:
        for tok in set(p.tokens):
            if tok in q_set:
                df[tok] = df.get(tok, 0) + 1

    scored: List[Tuple[float, _Passage]] = []
    for p in passages:
        p_low = p.text.lower()
        h_low = p.heading.lower()
        tf_counts: Dict[str, int] = {}
        for tok in p.tokens:
            if tok in q_set:
                tf_counts[tok] = tf_counts.get(tok, 0) + 1

        # BM25-inspired IDF-weighted score.
        bm25 = 0.0
        dl = max(1, len(p.tokens))
        k1 = 1.2
        b = 0.75
        matched_terms = 0
        for term in q_set:
            tf = tf_counts.get(term, 0)
            if tf == 0 and len(term) >= 4 and term in p_low:
                tf = 1
            if tf > 0:
                matched_terms += 1
                idf = math.log(1.0 + (n_docs - df.get(term, 0) + 0.5) / (df.get(term, 0) + 0.5))
                bm25 += idf * (tf * (k1 + 1.0)) / (tf + k1 * (1.0 - b + b * dl / max(1.0, avg_len)))

        # Coverage ratio bonus (rewards passages matching MULTIPLE query keywords together!).
        cov_bonus = 3.2 * (matched_terms / len(q_set)) if q_set else 0.0

        # Heading match bonus.
        heading_hits = sum(1 for t in q_set if t in h_low) if h_low else 0
        heading_bonus = 1.6 * (heading_hits / len(q_set)) if (q_set and heading_hits) else 0.0

        # Exact bigram / phrase match bonus.
        bigram_bonus = sum(1.1 for bg in query_bigrams if bg in p_low)

        # Fact density bonus (versions, prices, dates, specs, PEPs, RFCs, table rows).
        fact_hits = len(_FACT_SIGNAL_RE.findall(p.text))
        fact_bonus = min(2.2, 0.55 * fact_hits) if prefer_numeric else min(0.9, 0.25 * fact_hits)
        if p.has_table and prefer_numeric and matched_terms > 0:
            fact_bonus += 0.8

        # Mild lead-position bonus (release notes / Wikipedia lead / executive summary).
        lead_bonus = 0.75 if p.order == 0 else (0.35 if p.order == 1 else 0.0)

        total = bm25 + cov_bonus + heading_bonus + min(2.5, bigram_bonus) + fact_bonus + lead_bonus
        scored.append((total, p))

    scored.sort(key=lambda pair: (-pair[0], pair[1].order))

    # Greedily select non-redundant top passages within `max_chars`, then restore reading order.
    chosen: List[_Passage] = []
    chosen_sets: List[Set[str]] = []
    used_chars = 0
    for score_val, p in scored:
        if score_val <= 0.2 and chosen:
            break
        p_set = set(p.tokens)
        if p_set and any(
            (len(p_set & prev) / max(1, len(p_set | prev))) > 0.75 for prev in chosen_sets
        ):
            continue
        sep = 2 if chosen else 0
        if used_chars + sep + len(p.text) <= max_chars:
            chosen.append(p)
            chosen_sets.append(p_set)
            used_chars += sep + len(p.text)
        elif not chosen and max_chars >= 120:
            chosen.append(
                _Passage(p.order, p.heading, p.text[: max_chars - 3].rstrip() + "...", p.tokens, p.has_table)
            )
            break
        if used_chars >= max_chars - 120:
            break

    chosen.sort(key=lambda p: p.order)
    return "\n\n".join(p.text for p in chosen)


# ---------------------------------------------------------------------------
# Fetcher + Bounded Page Cache + Parallel Enrichment Pipeline
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class _CachedPage:
    blocks: Tuple[ExtractedBlock, ...]
    expires_at: float


class WebPageFetcher:
    """SSRF-safe parallel page fetcher with bounded 20-minute extracted-block cache."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._client_lock = threading.Lock()
        self._shared_client: Optional[httpx.AsyncClient] = None
        self.reset()

    def reset(self) -> None:
        with self._lock:
            self._cache: BoundedRegistry[str, _CachedPage] = BoundedRegistry(
                max_entries=DEFAULT_PAGE_CACHE_MAX_ENTRIES,
                ttl_sec=float(DEFAULT_PAGE_CACHE_TTL_SEC),
            )

    def cache_size(self) -> int:
        with self._lock:
            return len(self._cache)

    def _cache_key(self, url: str) -> str:
        return hashlib.sha256(url.strip().encode("utf-8")).hexdigest()

    def _cache_get(self, url: str) -> Optional[Tuple[ExtractedBlock, ...]]:
        now = time.monotonic()
        key = self._cache_key(url)
        with self._lock:
            entry = self._cache.get(key)
            if entry is None:
                return None
            if now >= entry.expires_at:
                self._cache.pop(key, None)
                return None
            return entry.blocks

    def _cache_put(self, url: str, blocks: Sequence[ExtractedBlock]) -> None:
        if not blocks:
            return
        entry = _CachedPage(
            blocks=tuple(blocks),
            expires_at=time.monotonic() + DEFAULT_PAGE_CACHE_TTL_SEC,
        )
        with self._lock:
            self._cache[self._cache_key(url)] = entry

    def _ensure_client(self) -> httpx.AsyncClient:
        with self._client_lock:
            if self._shared_client is None or self._shared_client.is_closed:
                self._shared_client = create_safe_fetch_client()
            return self._shared_client

    async def aclose(self) -> None:
        with self._client_lock:
            client = self._shared_client
            self._shared_client = None
        if client is not None and not client.is_closed:
            await client.aclose()

    def _should_skip_url(self, url: str) -> bool:
        parsed = urlparse(url)
        host = (parsed.hostname or "").lower()
        if host.startswith("www."):
            host = host[4:]
        if any(host == d or host.endswith(f".{d}") for d in _SKIP_FETCH_DOMAINS):
            return True
        path_low = (parsed.path or "").lower()
        if any(path_low.endswith(ext) for ext in _SKIP_BINARY_EXTENSIONS):
            return True
        return False

    def _github_releases_atom_url(self, url: str, *, prefer_releases: bool) -> Optional[str]:
        parsed = urlparse(url)
        host = (parsed.hostname or "").lower()
        if host not in ("github.com", "www.github.com"):
            return None
        m = _GITHUB_REPO_RE.match(parsed.path or "")
        if not m:
            return None
        owner, repo, sub = m.group(1), m.group(2), m.group(3)
        # Skip non-repo top-level GitHub pages.
        if owner.lower() in ("topics", "explore", "search", "features", "pricing", "about", "orgs", "marketplace", "sponsors", "settings"):
            return None
        if sub or prefer_releases:
            return f"https://github.com/{owner}/{repo}/releases.atom"
        return None

    async def fetch_raw_bounded(
        self,
        url: str,
        *,
        client: Optional[httpx.AsyncClient] = None,
        dns_resolver: Optional[DnsResolverFn] = None,
        timeout_sec: Optional[float] = None,
    ) -> Tuple[str, str, bytes]:
        """SSRF-safely fetch `url` (validating every hop, port, DNS IP, content-type, and 256 KiB cap).

        Returns `(final_url, content_type, body_bytes)`. Raises `SSRFBlockedError` or `RuntimeError`.
        """
        per_page_timeout = timeout_sec if timeout_sec is not None else page_timeout_sec()
        http_client = client if client is not None else self._ensure_client()
        using_custom_client = client is not None

        current_url = url
        visited: Set[str] = set()

        async def _run_hops() -> Tuple[str, str, bytes]:
            nonlocal current_url
            for hop in range(MAX_REDIRECTS + 1):
                clean_url, host, port = validate_fetch_url(current_url)
                if clean_url in visited:
                    raise SSRFBlockedError("Redirect loop detected.")
                visited.add(clean_url)

                # Always validate DNS IPs upfront (critical when `client` is injected/mocked, and
                # redundant defense-in-depth alongside `_SafePublicNetworkBackend` socket pinning).
                if using_custom_client or dns_resolver is not None:
                    await resolve_and_verify_public_ips(host, port, dns_resolver=dns_resolver)

                async with http_client.stream(
                    "GET",
                    clean_url,
                    follow_redirects=False,
                    timeout=httpx.Timeout(
                        connect=min(1.2, per_page_timeout),
                        read=per_page_timeout,
                        write=1.0,
                        pool=1.0,
                    ),
                    headers={
                        "User-Agent": RELAY_USER_AGENT,
                        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,application/json;q=0.7",
                        "Accept-Language": "en-US,en;q=0.9",
                        "Accept-Encoding": "gzip, deflate",
                    },
                ) as resp:
                    if resp.status_code in (301, 302, 303, 307, 308):
                        if hop >= MAX_REDIRECTS:
                            raise RuntimeError("Too many redirects.")
                        location = (resp.headers.get("location") or "").strip()
                        if not location:
                            raise RuntimeError("Redirect missing Location header.")
                        current_url = urljoin(clean_url, location)
                        continue

                    if resp.status_code != 200:
                        raise RuntimeError(f"HTTP {resp.status_code}")

                    raw_ct = (resp.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
                    if raw_ct not in ALLOWED_CONTENT_TYPES:
                        raise RuntimeError(f"Disallowed content-type '{raw_ct}'")

                    raw_ce = (resp.headers.get("content-encoding") or "").strip().lower()
                    encodings = [e.strip() for e in raw_ce.split(",") if e.strip()] if raw_ce else []
                    if len(encodings) > 1:
                        raise RuntimeError(f"Chained content-encoding '{raw_ce}' is not allowed")
                    enc = encodings[0] if encodings else "identity"
                    if enc not in ("identity", "gzip", "x-gzip", "deflate"):
                        raise RuntimeError(f"Unsupported content-encoding '{enc}'")

                    # Stream raw wire bytes via `aiter_raw()` and enforce MAX_FETCH_BYTES on BOTH
                    # wire bytes and decompressed output so gzip/deflate bombs cannot exhaust memory.
                    if resp.is_stream_consumed:
                        if enc != "identity":
                            raise RuntimeError("Pre-consumed compressed response is not supported")
                        return clean_url, raw_ct, resp.content[:MAX_FETCH_BYTES]

                    chunks: List[bytes] = []
                    raw_total = 0
                    out_total = 0
                    decomp: Optional[Any] = None
                    deflate_fallback_tried = False
                    if enc in ("gzip", "x-gzip"):
                        decomp = zlib.decompressobj(16 + zlib.MAX_WBITS)
                    elif enc == "deflate":
                        decomp = zlib.decompressobj(zlib.MAX_WBITS)

                    async for raw_chunk in resp.aiter_raw(chunk_size=16_384):
                        if not raw_chunk:
                            continue
                        raw_rem = MAX_FETCH_BYTES - raw_total
                        if raw_rem <= 0:
                            break
                        piece_in = raw_chunk[:raw_rem]
                        raw_total += len(piece_in)

                        out_rem = MAX_FETCH_BYTES - out_total
                        if out_rem <= 0:
                            break
                        if decomp is None:
                            piece_out = piece_in[:out_rem]
                            chunks.append(piece_out)
                            out_total += len(piece_out)
                        else:
                            try:
                                piece_out = decomp.decompress(piece_in, out_rem)
                            except zlib.error:
                                if enc == "deflate" and not deflate_fallback_tried and out_total == 0:
                                    deflate_fallback_tried = True
                                    decomp = zlib.decompressobj(-zlib.MAX_WBITS)
                                    piece_out = decomp.decompress(piece_in, out_rem)
                                else:
                                    raise RuntimeError("Corrupt compressed HTTP body") from None
                            if piece_out:
                                chunks.append(piece_out)
                                out_total += len(piece_out)
                            if out_total >= MAX_FETCH_BYTES or decomp.unconsumed_tail:
                                break
                        if out_total >= MAX_FETCH_BYTES or raw_total >= MAX_FETCH_BYTES:
                            break

                    if decomp is not None and out_total < MAX_FETCH_BYTES and not decomp.unconsumed_tail:
                        try:
                            tail = decomp.flush(MAX_FETCH_BYTES - out_total)
                            if tail:
                                chunks.append(tail[: MAX_FETCH_BYTES - out_total])
                        except zlib.error:
                            pass
                    return clean_url, raw_ct, b"".join(chunks)

            raise RuntimeError("Redirect limit exceeded.")

        return await asyncio.wait_for(_run_hops(), timeout=per_page_timeout)

    async def fetch_blocks(
        self,
        url: str,
        *,
        sanitizer: Callable[[str, int], str],
        prefer_releases: bool = False,
        client: Optional[httpx.AsyncClient] = None,
        dns_resolver: Optional[DnsResolverFn] = None,
        timeout_sec: Optional[float] = None,
    ) -> Tuple[ExtractedBlock, ...]:
        """Fetch and extract sanitized blocks for `url` (using cache and GitHub `/releases.atom` fast-path)."""
        if self._should_skip_url(url):
            return ()

        # Zero-key structured fast-path for GitHub repositories/releases.
        atom_url = self._github_releases_atom_url(url, prefer_releases=prefer_releases)
        target_urls: List[str] = [atom_url, url] if atom_url else [url]

        for target in target_urls:
            cached = self._cache_get(target)
            if cached is not None:
                return cached
            try:
                _final_url, ctype, raw_bytes = await self.fetch_raw_bounded(
                    target, client=client, dns_resolver=dns_resolver, timeout_sec=timeout_sec
                )
            except Exception:
                continue

            text = raw_bytes.decode("utf-8", errors="replace")
            if not text.strip():
                continue

            if ctype in ("application/atom+xml", "application/rss+xml", "application/xml", "text/xml"):
                blocks = extract_blocks_from_atom_or_rss(text, sanitizer=sanitizer)
                if not blocks and ctype in ("application/xml", "text/xml"):
                    _, blocks = extract_blocks_from_html(text, sanitizer=sanitizer)
            elif ctype in ("text/html", "application/xhtml+xml"):
                _, blocks = extract_blocks_from_html(text, sanitizer=sanitizer)
            else:
                blocks = extract_blocks_from_plain_or_json(text, ctype, sanitizer=sanitizer)

            if blocks:
                result_tuple = tuple(blocks)
                self._cache_put(target, result_tuple)
                return result_tuple

        return ()

    async def enrich_urls(
        self,
        urls: Sequence[str],
        *,
        query_terms: Sequence[str],
        query_bigrams: Sequence[str] = (),
        prefer_numeric: bool = False,
        prefer_releases: bool = False,
        sanitizer: Callable[[str, int], str],
        client: Optional[httpx.AsyncClient] = None,
        dns_resolver: Optional[DnsResolverFn] = None,
        max_pages: Optional[int] = None,
        deadline_sec: Optional[float] = None,
        passage_chars: Optional[int] = None,
    ) -> Dict[str, str]:
        """Fetch top `max_pages` URLs in parallel under `deadline_sec` and return `{url: excerpt}`."""
        if not is_fetch_enabled():
            return {}
        limit = max_fetch_pages() if max_pages is None else max(0, min(int(max_pages), 4))
        if limit <= 0 or not urls:
            return {}

        # Select up to `limit` fetchable URLs.
        targets: List[str] = []
        for u in urls:
            if len(targets) >= limit:
                break
            if not self._should_skip_url(u):
                targets.append(u)
        if not targets:
            return {}

        overall_deadline = deadline_sec if deadline_sec is not None else total_deadline_sec()
        per_page = min(page_timeout_sec(), overall_deadline)
        max_chars = passage_chars if passage_chars is not None else max_passage_chars()

        async def _one(target_url: str) -> Tuple[str, str]:
            blocks = await self.fetch_blocks(
                target_url,
                sanitizer=sanitizer,
                prefer_releases=prefer_releases,
                client=client,
                dns_resolver=dns_resolver,
                timeout_sec=per_page,
            )
            if not blocks:
                return target_url, ""
            excerpt = select_query_passages(
                blocks,
                query_terms=query_terms,
                query_bigrams=query_bigrams,
                prefer_numeric=prefer_numeric,
                max_chars=max_chars,
            )
            return target_url, excerpt

        tasks = [asyncio.create_task(_one(u)) for u in targets]
        done, pending = await asyncio.wait(tasks, timeout=overall_deadline)
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)

        enriched: Dict[str, str] = {}
        for task in done:
            try:
                u, excerpt = task.result()
                if excerpt and len(excerpt) >= 60:
                    enriched[u] = excerpt
            except Exception:
                continue
        return enriched


WEB_FETCHER = WebPageFetcher()
