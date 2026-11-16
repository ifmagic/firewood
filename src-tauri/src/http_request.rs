//! HTTP client command for the API Debug tool.
//!
//! Runs in the Tauri async runtime via `reqwest` — the same client stack the
//! updater plugin already compiles in (rustls TLS + ring provider + system
//! proxy), so adding this command pulls no new crates. Requests are one-shot:
//! no state, nothing to clean up on exit; every socket is bounded by the
//! caller-supplied timeout.
//!
//! Bodies are capped at 20 MB (truncation is reported) and decoded UTF-8
//! first — non-UTF-8 bodies that still look textual are shown lossily, binary
//! bodies come back as base64 for the frontend's save button.

use base64::Engine;
use serde::{Deserialize, Serialize};
use std::str::FromStr;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

const MAX_RESPONSE_BYTES: usize = 20 * 1024 * 1024;
const MAX_REDIRECTS: usize = 10;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeaderPair {
    pub name: String,
    pub value: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpSpec {
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub headers: Vec<HeaderPair>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub body_content_type: Option<String>,
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: u64,
    #[serde(default = "default_follow_redirects")]
    pub follow_redirects: bool,
}

fn default_timeout_ms() -> u64 {
    30_000
}

fn default_follow_redirects() -> bool {
    true
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpReply {
    pub status: u16,
    pub reason: String,
    /// Response headers as received.
    pub headers: Vec<HeaderPair>,
    /// Effective request headers as sent: the user's rows, anything this
    /// command adds (the automatic Content-Type) and the wire-level headers the
    /// HTTP stack appends (Host, Content-Length).
    pub request_headers: Vec<HeaderPair>,
    pub body_text: Option<String>,
    pub body_base64: Option<String>,
    pub size: u64,
    pub truncated: bool,
    pub time_ms: u64,
    pub final_url: String,
    pub content_type: Option<String>,
}

fn header_pairs(headers: &reqwest::header::HeaderMap) -> Vec<HeaderPair> {
    headers
        .iter()
        .map(|(name, value)| HeaderPair {
            name: name.as_str().to_string(),
            value: String::from_utf8_lossy(value.as_bytes()).into_owned(),
        })
        .collect()
}

fn header_index(headers: &[HeaderPair], name: &str) -> Option<usize> {
    headers
        .iter()
        .position(|pair| pair.name.eq_ignore_ascii_case(name))
}

/// The headers the HTTP stack will actually put on the wire. `Request::headers`
/// only holds what reqwest set; hyper adds `Host` and `Content-Length` while
/// encoding, and drops `Content-Length` when the body is chunked. Mirror those
/// rules (hyper-util legacy client + h1 role encode) so the UI can show the
/// complete request without guessing.
fn effective_request_headers(
    request: &reqwest::Request,
    body_len: Option<usize>,
) -> Vec<HeaderPair> {
    let mut headers = header_pairs(request.headers());

    // No body: hyper removes Transfer-Encoding outright.
    if body_len.is_none() {
        if let Some(index) = header_index(&headers, "transfer-encoding") {
            headers.remove(index);
        }
    } else if header_index(&headers, "transfer-encoding").is_some() {
        // Chunked bodies carry no Content-Length.
        if let Some(index) = header_index(&headers, "content-length") {
            headers.remove(index);
        }
    } else if header_index(&headers, "content-length").is_none() {
        headers.push(HeaderPair {
            name: "content-length".to_string(),
            value: body_len.unwrap_or_default().to_string(),
        });
    }

    if header_index(&headers, "host").is_none() {
        let url = request.url();
        if let Some(host) = url.host_str() {
            // `Url::port` already folds away the scheme's default port, which
            // matches hyper's `get_non_default_port` host derivation.
            let value = match url.port() {
                Some(port) => format!("{host}:{port}"),
                None => host.to_string(),
            };
            headers.push(HeaderPair {
                name: "host".to_string(),
                value,
            });
        }
    }

    headers
}

#[tauri::command]
pub async fn http_request(spec: HttpSpec) -> Result<HttpReply, String> {
    let started = Instant::now();
    let timeout = Duration::from_millis(spec.timeout_ms.clamp(100, 300_000));
    let method = reqwest::Method::from_str(spec.method.trim().to_uppercase().as_str())
        .map_err(|_| format!("invalid HTTP method {:?}", spec.method))?;
    let url = reqwest::Url::parse(spec.url.trim()).map_err(|err| format!("invalid URL: {err}"))?;

    let mut headers = reqwest::header::HeaderMap::new();
    let mut has_content_type = false;
    for header in &spec.headers {
        let raw_name = header.name.trim();
        if raw_name.is_empty() {
            continue;
        }
        let name = reqwest::header::HeaderName::from_bytes(raw_name.as_bytes())
            .map_err(|_| format!("invalid header name {raw_name:?}"))?;
        let value = reqwest::header::HeaderValue::from_str(header.value.trim()).map_err(|_| {
            format!("invalid value for header {raw_name}: control characters are not allowed")
        })?;
        if name == reqwest::header::CONTENT_TYPE {
            has_content_type = true;
        }
        headers.insert(name, value);
    }
    let body = spec.body.filter(|body| !body.is_empty());
    if let (Some(content_type), false) = (spec.body_content_type.as_deref(), has_content_type) {
        let name = reqwest::header::HeaderName::from_bytes(b"content-type").unwrap();
        let value = reqwest::header::HeaderValue::from_str(content_type.trim())
            .map_err(|_| format!("invalid content type {content_type:?}"))?;
        headers.insert(name, value);
    }

    let client = client_for(spec.follow_redirects)?;
    let mut builder = client
        .request(method, url)
        .timeout(timeout)
        .headers(headers);
    if let Some(body) = &body {
        builder = builder.body(body.clone());
    }
    // Build before sending so the reply can report the exact header map the
    // request carries — including the auto Content-Type above, which never
    // appears in the user's own header rows.
    let request = builder
        .build()
        .map_err(|err| format!("invalid request: {err}"))?;
    let request_headers = effective_request_headers(&request, body.as_ref().map(|text| text.len()));
    let response = client
        .execute(request)
        .await
        .map_err(|err| format!("request failed: {err}"))?;

    let status = response.status();
    let final_url = response.url().to_string();
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .map(|value| value.to_str().unwrap_or_default().to_string());
    let reply_headers = header_pairs(response.headers());

    let mut bytes: Vec<u8> = Vec::new();
    let mut truncated = false;
    let mut response = response;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|err| format!("failed reading response body: {err}"))?
    {
        if bytes.len() + chunk.len() > MAX_RESPONSE_BYTES {
            let room = MAX_RESPONSE_BYTES - bytes.len();
            bytes.extend_from_slice(&chunk[..room]);
            truncated = true;
            break;
        }
        bytes.extend_from_slice(&chunk);
    }

    let size = bytes.len() as u64;
    let text_like = content_type
        .as_deref()
        .map(is_text_content_type)
        .unwrap_or(false);
    let (body_text, body_base64) = if text_like || is_probably_utf8(&bytes) && !looks_binary(&bytes)
    {
        (Some(String::from_utf8_lossy(&bytes).into_owned()), None)
    } else {
        (
            None,
            Some(base64::engine::general_purpose::STANDARD.encode(&bytes)),
        )
    };

    Ok(HttpReply {
        status: status.as_u16(),
        reason: status.canonical_reason().unwrap_or("").to_string(),
        headers: reply_headers,
        request_headers,
        body_text,
        body_base64,
        size,
        truncated,
        time_ms: started.elapsed().as_millis() as u64,
        final_url,
        content_type,
    })
}

/// Two lazily-built clients: the redirect policy lives on the client, so the
/// follow/no-follow variants are cached separately.
fn client_for(follow_redirects: bool) -> Result<&'static reqwest::Client, String> {
    static FOLLOW: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    static NO_FOLLOW: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    let slot = if follow_redirects {
        &FOLLOW
    } else {
        &NO_FOLLOW
    };
    slot.get_or_init(|| {
        install_rustls_provider();
        let policy = if follow_redirects {
            reqwest::redirect::Policy::limited(MAX_REDIRECTS)
        } else {
            reqwest::redirect::Policy::none()
        };
        reqwest::Client::builder()
            .redirect(policy)
            .build()
            .map_err(|err| format!("failed to build HTTP client: {err}"))
    })
    .as_ref()
    .map_err(|err| err.clone())
}

/// reqwest pulls its TLS backend from the updater plugin's
/// `rustls-no-provider` feature, which leaves the process-level crypto provider
/// to someone else — and without one `ClientBuilder::build` *panics*
/// (`default_rustls_crypto_provider`'s "No provider set"). The updater installs
/// ring on its first check, but that runs seconds after launch and may never
/// run (offline, disabled). Install it here first so the first HTTPS request can
/// never take the app down.
fn install_rustls_provider() {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
}

/// Text-ish content types are inlined (lossily if needed); everything else
/// (images, archives, octet-streams) comes back as base64.
fn is_text_content_type(content_type: &str) -> bool {
    let lower = content_type.trim().to_ascii_lowercase();
    let mime = lower.split(';').next().unwrap_or("").trim();
    if mime.starts_with("text/") {
        return true;
    }
    let textual = [
        "application/json",
        "application/xml",
        "application/javascript",
        "application/ecmascript",
        "application/x-www-form-urlencoded",
        "application/yaml",
        "application/toml",
        "application/x-sh",
        "application/graphql",
    ];
    if textual.iter().any(|candidate| mime == *candidate) {
        return true;
    }
    // Structured syntax suffixes: application/geo+json, image/svg+xml, …
    mime.ends_with("+json") || mime.ends_with("+xml")
}

fn is_probably_utf8(bytes: &[u8]) -> bool {
    bytes.len() < 4 || std::str::from_utf8(bytes).is_ok()
}

/// Binary sniff for responses with no/unknown content type: control bytes
/// other than tab/lf/cr make it binary. A UTF-8 BOM counts as text.
fn looks_binary(bytes: &[u8]) -> bool {
    let sample: &[u8] = if bytes.len() > 4096 {
        &bytes[..4096]
    } else {
        bytes
    };
    let body = if sample.starts_with(&[0xef, 0xbb, 0xbf]) {
        &sample[3..]
    } else {
        sample
    };
    body.iter()
        .any(|&byte| byte < 0x20 && byte != b'\t' && byte != b'\n' && byte != b'\r')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_content_types() {
        assert!(is_text_content_type("text/html; charset=utf-8"));
        assert!(is_text_content_type("APPLICATION/JSON"));
        assert!(is_text_content_type("application/vnd.api+json"));
        assert!(is_text_content_type("image/svg+xml"));
        assert!(is_text_content_type("application/x-www-form-urlencoded"));
        assert!(!is_text_content_type("application/octet-stream"));
        assert!(!is_text_content_type("image/png"));
        assert!(!is_text_content_type(""));
    }

    #[test]
    fn sniffs_binary_bodies() {
        assert!(looks_binary(b"\x89PNG\r\n\x1a\n..."));
        assert!(!looks_binary(b"plain text with a new line\n"));
        assert!(!looks_binary(b"\xef\xbb\xbfbom text"));
        assert!(!looks_binary(&[]));
    }

    #[test]
    fn utf8_samples_pass() {
        assert!(is_probably_utf8(b"hi"));
        assert!(is_probably_utf8(b"caf\xc3\xa9"));
        assert!(!is_probably_utf8(b"caf\xe9"));
    }

    #[test]
    fn client_builds_without_a_preinstalled_crypto_provider() {
        // `ClientBuilder::build` panics when rustls has no process provider
        // (`rustls-no-provider` leaves it to us); this test process starts
        // without one, so it pins the install in `client_for`.
        assert!(client_for(true).is_ok());
        assert!(client_for(false).is_ok());
    }

    /// Reads one request off the accepted socket, answers it, returns the raw
    /// request head. Nonblocking accept with a deadline so a failing client
    /// fails the test instead of hanging it.
    fn read_wire_request(listener: &std::net::TcpListener) -> String {
        use std::io::{Read, Write};
        use std::time::{Duration, Instant};

        let deadline = Instant::now() + Duration::from_secs(5);
        let mut stream = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(err)
                    if err.kind() == std::io::ErrorKind::WouldBlock
                        && Instant::now() < deadline =>
                {
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(err) => panic!("accept failed: {err}"),
            }
        };
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut wire = Vec::new();
        let mut buf = [0u8; 1024];
        while !wire.windows(4).any(|window| window == b"\r\n\r\n") {
            match stream.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => wire.extend_from_slice(&buf[..n]),
                Err(_) => break,
            }
        }
        let _ = stream
            .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok");
        String::from_utf8_lossy(&wire).to_lowercase()
    }

    /// The reported request headers must match what a server actually receives
    /// — including the Host and Content-Length hyper appends at send time, and
    /// no Content-Length when the request has no body.
    #[test]
    fn reports_the_headers_that_reach_the_wire() {
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        listener.set_nonblocking(true).expect("nonblocking");
        let addr = listener.local_addr().expect("addr");
        let server = std::thread::spawn(move || {
            (read_wire_request(&listener), read_wire_request(&listener))
        });

        let post = tauri::async_runtime::block_on(http_request(HttpSpec {
            method: "POST".to_string(),
            url: format!("http://{addr}/echo"),
            headers: vec![HeaderPair {
                name: "x-trace".to_string(),
                value: "1".to_string(),
            }],
            body: Some("hi".to_string()),
            body_content_type: Some("text/plain".to_string()),
            timeout_ms: 5_000,
            follow_redirects: false,
        }))
        .expect("post request");
        let get = tauri::async_runtime::block_on(http_request(HttpSpec {
            method: "GET".to_string(),
            url: format!("http://{addr}/echo"),
            headers: vec![],
            body: None,
            body_content_type: None,
            timeout_ms: 5_000,
            follow_redirects: false,
        }))
        .expect("get request");

        let (post_wire, get_wire) = server.join().expect("server");

        let reported = |reply: &HttpReply| -> Vec<String> {
            reply
                .request_headers
                .iter()
                .map(|pair| format!("{}: {}", pair.name, pair.value))
                .collect()
        };
        for line in reported(&post) {
            assert!(
                post_wire.contains(&line),
                "reported header missing on the wire: {line}\n--- wire ---\n{post_wire}"
            );
        }
        for line in reported(&get) {
            assert!(
                get_wire.contains(&line),
                "reported header missing on the wire: {line}\n--- wire ---\n{get_wire}"
            );
        }

        // POST: the server sees the auto Content-Type, its length and the host.
        assert!(reported(&post).contains(&"content-type: text/plain".to_string()));
        assert!(reported(&post).contains(&"content-length: 2".to_string()));
        assert!(reported(&post)
            .iter()
            .any(|line| line.starts_with("host: 127.0.0.1:")));

        // GET: hyper sends no Content-Length, so neither may the panel claim one.
        assert!(!get_wire.contains("content-length"));
        assert!(!reported(&get)
            .iter()
            .any(|line| line.starts_with("content-length:")));
        assert!(reported(&get)
            .iter()
            .any(|line| line.starts_with("host: 127.0.0.1:")));
    }
}
