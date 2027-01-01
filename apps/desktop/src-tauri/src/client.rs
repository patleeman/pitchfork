//! Hardened HTTP/HTTPS client for the native Tauri bridge to fkd.
//! Features:
//! - Native TLS (`rustls` via `ureq` 3, zero OpenSSL linkage) supporting both `http://` and `https://`
//! - Strict method, URL scheme, and header validation with IPv6 host handling
//! - Binary-safe request and response bodies (`decode_base64` / `encode_base64`)
//! - Bounded response reading (32 MiB cap) and strict connect/read/global timeouts
//! - Non-idempotent mutation safety: POST/PUT/PATCH/DELETE NEVER replay on dropped connections

use std::io::ErrorKind;
use std::sync::OnceLock;
use std::time::Duration;

use ureq::config::Config;
use ureq::http::{Method, Request};
use ureq::{Agent, Error as UreqError};

const MAX_BODY_BYTES: usize = 32 * 1024 * 1024;
const BASE64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

#[derive(Debug, PartialEq, Eq)]
pub struct Target {
    pub scheme: String,
    pub host: String,
    pub port: u16,
    pub path: String,
}

#[derive(Debug)]
pub struct Reply {
    pub status: u16,
    pub content_type: String,
    pub body: String,
    pub body_base64: Option<String>,
}

fn shared_agent() -> &'static Agent {
    static AGENT: OnceLock<Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        let config = Config::builder()
            .http_status_as_error(false)
            .max_redirects(0)
            .max_redirects_will_error(false)
            .max_idle_connections(8)
            .max_idle_connections_per_host(4)
            .no_delay(true)
            .build();
        Agent::new_with_config(config)
    })
}

fn validate_method(method: &str) -> Result<Method, String> {
    match method {
        "GET" => Ok(Method::GET),
        "POST" => Ok(Method::POST),
        "PATCH" => Ok(Method::PATCH),
        "PUT" => Ok(Method::PUT),
        "DELETE" => Ok(Method::DELETE),
        "HEAD" => Ok(Method::HEAD),
        "OPTIONS" => Ok(Method::OPTIONS),
        _ => Err(format!("Unsupported HTTP method: {method}")),
    }
}

pub fn parse_url(url: &str) -> Result<Target, String> {
    let (scheme, default_port, rest) = if let Some(rest) = url.strip_prefix("http://") {
        ("http", "80", rest)
    } else if let Some(rest) = url.strip_prefix("https://") {
        ("https", "443", rest)
    } else {
        return Err(format!("Only http:// and https:// daemons are supported: {url}"));
    };

    let (authority, path) = match rest.find('/') {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, "/"),
    };
    if authority.is_empty() {
        return Err(format!("Missing host in {url}"));
    }
    if authority.contains('@') {
        return Err("URL userinfo credentials are not permitted".into());
    }
    if path.bytes().any(|b| b == b'\r' || b == b'\n' || b == b' ' || b < 0x20) {
        return Err("Request path contains invalid control characters".into());
    }

    let (host, port) = if let Some(stripped) = authority.strip_prefix('[') {
        let end = stripped.find(']').ok_or("Invalid IPv6 host")?;
        let host = &stripped[..end];
        if host.parse::<std::net::Ipv6Addr>().is_err() {
            return Err(format!("Invalid IPv6 literal host in {url}"));
        }
        let after = &stripped[end + 1..];
        let port = if after.is_empty() {
            default_port
        } else {
            after.strip_prefix(':').ok_or("Invalid IPv6 authority")?
        };
        (host.to_string(), port)
    } else if let Some((host, port)) = authority.rsplit_once(':') {
        (host.to_string(), port)
    } else {
        (authority.to_string(), default_port)
    };

    if host.is_empty() || host.bytes().any(|b| b == b'\r' || b == b'\n' || b == b' ' || b < 0x20) {
        return Err(format!("Invalid host in {url}"));
    }
    if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!("Invalid port in {url}"));
    }
    let port = port.parse::<u16>().map_err(|_| format!("Invalid port in {url}"))?;
    Ok(Target {
        scheme: scheme.to_string(),
        host,
        port,
        path: path.to_string(),
    })
}

pub fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity((input.len() * 3) / 4);
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    for b in input.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            break;
        }
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return Err("Invalid base64 character in request body".into()),
        };
        buf = (buf << 6) | u32::from(val);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xff) as u8);
        }
    }
    Ok(out)
}

pub fn encode_base64(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = chunk.get(1).copied().map(u32::from).unwrap_or(0);
        let b2 = chunk.get(2).copied().map(u32::from).unwrap_or(0);
        let triple = (b0 << 16) | (b1 << 8) | b2;

        out.push(BASE64_ALPHABET[((triple >> 18) & 0x3f) as usize] as char);
        out.push(BASE64_ALPHABET[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(BASE64_ALPHABET[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(BASE64_ALPHABET[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn format_host_header(scheme: &str, host: &str, port: u16) -> String {
    let is_ipv6 = host.contains(':');
    let is_default_port = (scheme == "http" && port == 80) || (scheme == "https" && port == 443);
    match (is_ipv6, is_default_port) {
        (true, true) => format!("[{host}]"),
        (true, false) => format!("[{host}]:{port}"),
        (false, true) => host.to_string(),
        (false, false) => format!("{host}:{port}"),
    }
}

fn validate_headers(headers: &[(String, String)]) -> Result<Vec<(String, String)>, String> {
    let mut out = Vec::with_capacity(headers.len() + 1);
    let mut has_accept = false;
    for (name, value) in headers {
        if name.is_empty()
            || name.contains(['\r', '\n', ':', ' '])
            || value.contains(['\r', '\n'])
        {
            return Err("Header names/values cannot contain invalid characters".into());
        }
        let lower = name.to_ascii_lowercase();
        if lower == "host"
            || lower == "content-length"
            || lower == "transfer-encoding"
            || lower == "connection"
        {
            continue;
        }
        if lower == "accept" {
            has_accept = true;
        }
        out.push((name.clone(), value.clone()));
    }
    if !has_accept {
        out.push(("Accept".to_string(), "application/json".to_string()));
    }
    Ok(out)
}

fn is_stale_pool_error(err: &UreqError) -> bool {
    match err {
        UreqError::ConnectionFailed => true,
        UreqError::Io(io_err) => matches!(
            io_err.kind(),
            ErrorKind::UnexpectedEof
                | ErrorKind::ConnectionReset
                | ErrorKind::BrokenPipe
                | ErrorKind::ConnectionAborted
        ),
        _ => false,
    }
}

enum AttemptError {
    StalePool(String),
    Fatal(String),
}

impl AttemptError {
    fn into_message(self) -> String {
        match self {
            Self::StalePool(msg) | Self::Fatal(msg) => msg,
        }
    }
}

fn classify_ureq_error(err: UreqError) -> AttemptError {
    let stale = is_stale_pool_error(&err);
    let msg = err.to_string();
    if stale {
        AttemptError::StalePool(msg)
    } else {
        AttemptError::Fatal(msg)
    }
}

fn execute_once(
    agent: &Agent,
    method: &Method,
    canonical_url: &str,
    headers: &[(String, String)],
    body: Option<&[u8]>,
    timeout: Duration,
) -> Result<Reply, AttemptError> {
    let mut builder = Request::builder().method(method.clone()).uri(canonical_url);
    for (name, value) in headers {
        builder = builder.header(name.as_str(), value.as_str());
    }

    let connect_timeout = timeout.min(Duration::from_secs(10));
    let mut response = if let Some(bytes) = body {
        let req = builder
            .body(bytes)
            .map_err(|e| AttemptError::Fatal(e.to_string()))?;
        let req = agent
            .configure_request(req)
            .timeout_global(Some(timeout))
            .timeout_connect(Some(connect_timeout))
            .timeout_per_read(Some(timeout))
            .timeout_per_write(Some(timeout))
            .build();
        agent.run(req).map_err(classify_ureq_error)?
    } else {
        let req = builder
            .body(())
            .map_err(|e| AttemptError::Fatal(e.to_string()))?;
        let req = agent
            .configure_request(req)
            .timeout_global(Some(timeout))
            .timeout_connect(Some(connect_timeout))
            .timeout_per_read(Some(timeout))
            .timeout_per_write(Some(timeout))
            .build();
        agent.run(req).map_err(classify_ureq_error)?
    };

    if response.headers().contains_key("transfer-encoding")
        && response.headers().contains_key("content-length")
    {
        return Err(AttemptError::Fatal(
            "Conflicting Transfer-Encoding and Content-Length headers".into(),
        ));
    }

    let status = response.status().as_u16();
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    if method == Method::HEAD || status == 204 || status == 304 {
        return Ok(Reply {
            status,
            content_type,
            body: String::new(),
            body_base64: None,
        });
    }

    let bytes = response
        .body_mut()
        .with_config()
        .limit(MAX_BODY_BYTES as u64)
        .read_to_vec()
        .map_err(|e| AttemptError::Fatal(e.to_string()))?;

    let (body_text, body_base64) = match String::from_utf8(bytes) {
        Ok(text) => (text, None),
        Err(err) => {
            let raw = err.into_bytes();
            let b64 = encode_base64(&raw);
            let lossy = String::from_utf8_lossy(&raw).into_owned();
            (lossy, Some(b64))
        }
    };

    Ok(Reply {
        status,
        content_type,
        body: body_text,
        body_base64,
    })
}

pub fn send(
    method: &str,
    url: &str,
    headers: &[(String, String)],
    body: Option<&[u8]>,
    timeout: Duration,
) -> Result<Reply, String> {
    let method_val = validate_method(method)?;
    let target = parse_url(url)?;
    let clean_headers = validate_headers(headers)?;
    let authority = format_host_header(&target.scheme, &target.host, target.port);
    let canonical_url = format!("{}://{}{}", target.scheme, authority, target.path);
    let agent = shared_agent();
    let is_safe = matches!(method_val, Method::GET | Method::HEAD | Method::OPTIONS);

    match execute_once(agent, &method_val, &canonical_url, &clean_headers, body, timeout) {
        Ok(reply) => Ok(reply),
        Err(AttemptError::StalePool(_)) if is_safe => {
            execute_once(agent, &method_val, &canonical_url, &clean_headers, body, timeout)
                .map_err(AttemptError::into_message)
        }
        Err(err) => Err(err.into_message()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;
    use std::time::Instant;

    #[test]
    fn parses_urls_and_brackets_ipv6() {
        assert_eq!(
            parse_url("http://127.0.0.1:4790/api/v1/status?x=1").unwrap(),
            Target {
                scheme: "http".into(),
                host: "127.0.0.1".into(),
                port: 4790,
                path: "/api/v1/status?x=1".into(),
            }
        );
        assert_eq!(parse_url("http://box.local").unwrap().port, 80);
        assert_eq!(
            parse_url("https://atlas.tailnet.ts.net/api/v1/health").unwrap(),
            Target {
                scheme: "https".into(),
                host: "atlas.tailnet.ts.net".into(),
                port: 443,
                path: "/api/v1/health".into(),
            }
        );
        assert_eq!(parse_url("http://[::1]:9/").unwrap().host, "::1");
        assert_eq!(parse_url("https://[::1]/status").unwrap().port, 443);
        assert_eq!(format_host_header("http", "::1", 4790), "[::1]:4790");
        assert_eq!(format_host_header("http", "::1", 80), "[::1]");
        assert_eq!(format_host_header("https", "::1", 443), "[::1]");
        assert!(parse_url("file:///etc/passwd").is_err());
        assert!(parse_url("javascript:alert(1)").is_err());
        assert!(parse_url("http://127.0.0.1:4790/bad\r\npath").is_err());
        assert!(parse_url("http://[localhost]").is_err());
        assert!(parse_url("http://[example.com]:80").is_err());
        assert!(parse_url("http://localhost:+80").is_err());
        assert!(parse_url("http://localhost:-1").is_err());
        assert!(parse_url("http://localhost:").is_err());
    }

    #[test]
    fn decodes_base64_and_rejects_bad_methods() {
        assert_eq!(decode_base64("SGVsbG8=").unwrap(), b"Hello");
        assert_eq!(decode_base64("AQIDBA==").unwrap(), &[1, 2, 3, 4]);
        assert_eq!(encode_base64(b"Hello"), "SGVsbG8=");
        assert_eq!(encode_base64(&[1, 2, 3, 4]), "AQIDBA==");
        assert!(validate_method("GET").is_ok());
        assert!(validate_method("GET / HTTP/1.1\r\n").is_err());
    }

    #[test]
    fn decodes_chunked_and_rejects_truncated_or_conflicting_framing() {
        // 1. Chunked 404 response decodes accurately.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv = thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut buf = [0u8; 1024];
            let _ = s.read(&mut buf);
            let _ = s.write_all(
                b"HTTP/1.1 404 Not Found\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{\"a\"\r\n3\r\n:1}\r\n0\r\n\r\n",
            );
        });
        let chunked = send(
            "GET",
            &format!("http://127.0.0.1:{port}/chunked"),
            &[],
            None,
            Duration::from_secs(2),
        )
        .unwrap();
        srv.join().unwrap();
        assert_eq!(chunked.status, 404);
        assert_eq!(chunked.body, "{\"a\":1}");

        // 2. Truncated Content-Length response must error.
        let listener2 = TcpListener::bind("127.0.0.1:0").unwrap();
        let port2 = listener2.local_addr().unwrap().port();
        let srv2 = thread::spawn(move || {
            let (mut s, _) = listener2.accept().unwrap();
            let mut buf = [0u8; 1024];
            let _ = s.read(&mut buf);
            let _ = s.write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 50\r\n\r\n{}");
        });
        assert!(send(
            "POST",
            &format!("http://127.0.0.1:{port2}/trunc"),
            &[],
            Some(b"{}"),
            Duration::from_secs(2),
        )
        .is_err());
        srv2.join().unwrap();

        // 3. Conflicting Transfer-Encoding + Content-Length must error.
        let listener3 = TcpListener::bind("127.0.0.1:0").unwrap();
        let port3 = listener3.local_addr().unwrap().port();
        let srv3 = thread::spawn(move || {
            let (mut s, _) = listener3.accept().unwrap();
            let mut buf = [0u8; 1024];
            let _ = s.read(&mut buf);
            let _ = s.write_all(
                b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n",
            );
        });
        assert!(send(
            "POST",
            &format!("http://127.0.0.1:{port3}/conflict"),
            &[],
            Some(b"{}"),
            Duration::from_secs(2),
        )
        .is_err());
        srv3.join().unwrap();
    }

    #[test]
    fn round_trips_binary_body_against_local_server() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let binary_payload: Vec<u8> = vec![0x00, 0xff, 0x1a, 0x45, 0xdf, 0xa3];
        let expected_payload = binary_payload.clone();
        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut seen = Vec::new();
            let mut buf = [0u8; 2048];
            while !seen.ends_with(&expected_payload) {
                let read = socket.read(&mut buf).unwrap();
                if read == 0 {
                    break;
                }
                seen.extend_from_slice(&buf[..read]);
            }
            let reply = "{\"text\":\"hello\"}";
            write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",
                reply.len(),
                reply
            )
            .unwrap();
            seen
        });
        let headers = vec![
            ("Authorization".to_string(), "Bearer t".to_string()),
            ("Content-Type".to_string(), "audio/webm".to_string()),
        ];
        let reply = send(
            "POST",
            &format!("http://127.0.0.1:{port}/api/v1/audio/transcribe"),
            &headers,
            Some(&binary_payload),
            Duration::from_secs(2),
        )
        .unwrap();
        let seen = server.join().unwrap();
        assert_eq!(reply.status, 200);
        assert_eq!(reply.body, "{\"text\":\"hello\"}");
        assert!(reply.body_base64.is_none());
        assert!(seen.ends_with(&binary_payload));
    }

    #[test]
    fn preserves_non_utf8_binary_response_via_base64() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let png_stub: Vec<u8> = vec![0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe];
        let body_srv = png_stub.clone();
        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut buf = [0u8; 1024];
            let _ = socket.read(&mut buf);
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nConnection: close\r\nContent-Length: {}\r\n\r\n",
                body_srv.len()
            );
            socket.write_all(head.as_bytes()).unwrap();
            socket.write_all(&body_srv).unwrap();
        });
        let reply = send(
            "GET",
            &format!("http://127.0.0.1:{port}/blob"),
            &[],
            None,
            Duration::from_secs(2),
        )
        .unwrap();
        server.join().unwrap();
        assert_eq!(reply.status, 200);
        assert_eq!(reply.content_type, "image/png");
        assert_eq!(reply.body_base64.as_deref(), Some(encode_base64(&png_stub).as_str()));
    }

    #[test]
    fn never_replays_post_when_pooled_connection_drops_mid_response() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        listener.set_nonblocking(false).unwrap();
        let post_count = Arc::new(AtomicUsize::new(0));
        let post_count_srv = Arc::clone(&post_count);

        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket.set_read_timeout(Some(Duration::from_secs(2))).unwrap();

            // 1. Serve a keep-alive GET so the client pools this socket.
            let mut buf = [0u8; 2048];
            let _ = socket.read(&mut buf).unwrap();
            let get_body = "{\"ok\":true}";
            write!(
                socket,
                "HTTP/1.1 200 OK\r\nConnection: keep-alive\r\nContent-Length: {}\r\n\r\n{}",
                get_body.len(),
                get_body
            )
            .unwrap();

            // 2. Receive the POST on the pooled socket, record it, then drop mid-response.
            let mut post_buf = [0u8; 2048];
            let n = socket.read(&mut post_buf).unwrap();
            if n > 0 && std::str::from_utf8(&post_buf[..n]).unwrap_or("").starts_with("POST ") {
                post_count_srv.fetch_add(1, Ordering::SeqCst);
            }
            let _ = write!(socket, "HTTP/1.1 200 OK\r\nContent-Length: 50\r\n\r\npartial");
            drop(socket);

            // 3. Wait briefly to verify no second connection/replay arrives.
            listener.set_nonblocking(true).unwrap();
            let deadline = Instant::now() + Duration::from_millis(150);
            while Instant::now() < deadline {
                if let Ok((mut s2, _)) = listener.accept() {
                    let mut b2 = [0u8; 512];
                    let _ = s2.set_read_timeout(Some(Duration::from_millis(100)));
                    if let Ok(m) = s2.read(&mut b2) {
                        if m > 0 && std::str::from_utf8(&b2[..m]).unwrap_or("").starts_with("POST ")
                        {
                            post_count_srv.fetch_add(1, Ordering::SeqCst);
                        }
                    }
                }
                thread::sleep(Duration::from_millis(10));
            }
        });

        let get_reply = send(
            "GET",
            &format!("http://127.0.0.1:{port}/api/v1/status"),
            &[],
            None,
            Duration::from_secs(2),
        )
        .unwrap();
        assert_eq!(get_reply.status, 200);

        let post_result = send(
            "POST",
            &format!("http://127.0.0.1:{port}/api/v1/main/message"),
            &[("Content-Type".to_string(), "application/json".to_string())],
            Some(b"{\"text\":\"once\"}"),
            Duration::from_secs(2),
        );
        assert!(post_result.is_err(), "truncated POST response must error without replay");

        server.join().unwrap();
        assert_eq!(
            post_count.load(Ordering::SeqCst),
            1,
            "POST must be sent exactly once and never replayed"
        );
    }

    #[test]
    fn retries_safe_get_on_stale_pooled_connection() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();

        let server = thread::spawn(move || {
            // Connection 1: serve keep-alive GET, then close idle socket immediately.
            let (mut s1, _) = listener.accept().unwrap();
            let mut buf = [0u8; 1024];
            let _ = s1.read(&mut buf).unwrap();
            write!(
                s1,
                "HTTP/1.1 200 OK\r\nConnection: keep-alive\r\nContent-Length: 2\r\n\r\n{{}}"
            )
            .unwrap();
            drop(s1);

            // Connection 2: fresh retry of GET succeeds.
            let (mut s2, _) = listener.accept().unwrap();
            let _ = s2.read(&mut buf).unwrap();
            write!(
                s2,
                "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 7\r\n\r\n{{\"r\":2}}"
            )
            .unwrap();
        });

        let r1 = send(
            "GET",
            &format!("http://127.0.0.1:{port}/api/v1/status"),
            &[],
            None,
            Duration::from_secs(2),
        )
        .unwrap();
        assert_eq!(r1.body, "{}");

        // Give OS a tiny moment so FIN reaches the pooled socket.
        thread::sleep(Duration::from_millis(20));

        let r2 = send(
            "GET",
            &format!("http://127.0.0.1:{port}/api/v1/status"),
            &[],
            None,
            Duration::from_secs(2),
        )
        .unwrap();
        assert_eq!(r2.status, 200);
        assert_eq!(r2.body, "{\"r\":2}");
        server.join().unwrap();
    }

    #[test]
    fn invokes_rustls_tls_handshake_for_https_urls() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();

        let server = thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut buf = [0u8; 64];
            let n = s.read(&mut buf).unwrap_or(0);
            // TLS ClientHello record starts with 0x16 (handshake) 0x03 (TLS major version).
            let saw_tls = n >= 2 && buf[0] == 0x16 && buf[1] == 0x03;
            let _ = s.write_all(b"not-tls");
            saw_tls
        });

        let result = send(
            "GET",
            &format!("https://127.0.0.1:{port}/health"),
            &[],
            None,
            Duration::from_secs(2),
        );
        let saw_tls = server.join().unwrap();
        assert!(saw_tls, "https:// target must initiate a real TLS ClientHello");
        assert!(result.is_err(), "non-TLS reply on https:// must fail handshake cleanly");
    }
}
