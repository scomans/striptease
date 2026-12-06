//! stdio bridge for AI CLIs (Claude Code etc.) to the MCP server of the running app.
//!
//! The app's MCP server listens on `127.0.0.1` (Streamable HTTP) with a random port and
//! token. It writes both to a state file that only the user can read:
//! - Linux: `$XDG_STATE_HOME/striptease/mcp.json` (default `~/.local/state/…`),
//! - Windows: `%LOCALAPPDATA%\striptease\mcp.json`.
//!
//! The CLI starts this program (configured in the instance's `.mcp.json`) and talks
//! JSON-RPC over stdin/stdout, one message per line. Each message is POSTed to the
//! server; the state file is read for every message, so restarting the app (new port and
//! token) does not break a running CLI session. Requests carry the instance folder
//! (`STRIPTEASE_INSTANCE`, default: the working directory) in `X-Striptease-Instance`,
//! so tools default to that instance.
//!
//! Only `std` and `serde_json`: no async runtime or HTTP library for a few local
//! requests. The token never appears on the command line or in `.mcp.json`.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};

fn state_file() -> PathBuf {
    if let Some(p) = std::env::var_os("STRIPTEASE_MCP_STATE") {
        return PathBuf::from(p);
    }
    #[cfg(windows)]
    let dir = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    #[cfg(not(windows))]
    let dir = std::env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::var_os("HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("/"))
                .join(".local/state")
        });
    dir.join("striptease").join("mcp.json")
}

struct Endpoint {
    host: String,
    port: u16,
    path: String,
    token: String,
}

fn endpoint() -> Result<Endpoint, String> {
    let path = state_file();
    let text = std::fs::read_to_string(&path)
        .map_err(|_| "S.T.R.I.P.T.E.A.S.E. is not running (no MCP state file)".to_string())?;
    let v: Value = serde_json::from_str(&text).map_err(|e| format!("{}: {e}", path.display()))?;
    let url = v["url"].as_str().ok_or("state file without url")?;
    let token = v["token"].as_str().ok_or("state file without token")?;
    let rest = url
        .strip_prefix("http://")
        .ok_or("only http:// URLs are supported")?;
    let (authority, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
    let (host, port) = authority.rsplit_once(':').ok_or("URL without port")?;
    if host != "127.0.0.1" && host != "localhost" && host != "[::1]" {
        return Err(format!("refusing non-local MCP server {host}"));
    }
    Ok(Endpoint {
        host: host.to_string(),
        port: port.parse().map_err(|_| "bad port")?,
        path: if path.is_empty() { "/" } else { path }.to_string(),
        token: token.to_string(),
    })
}

struct Response {
    status: u16,
    content_type: String,
    body: Vec<u8>,
}

fn decode_chunked(mut data: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    loop {
        let line_end = data
            .windows(2)
            .position(|w| w == b"\r\n")
            .ok_or("truncated chunk header")?;
        let size_text = std::str::from_utf8(&data[..line_end]).map_err(|_| "bad chunk header")?;
        let size_text = size_text.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_text, 16).map_err(|_| "bad chunk size")?;
        data = &data[line_end + 2..];
        if size == 0 {
            return Ok(out);
        }
        if data.len() < size + 2 {
            return Err("truncated chunk".into());
        }
        out.extend_from_slice(&data[..size]);
        data = &data[size + 2..];
    }
}

fn post(ep: &Endpoint, instance: &str, body: &str) -> Result<Response, String> {
    let mut stream = TcpStream::connect((ep.host.trim_matches(['[', ']']), ep.port))
        .map_err(|_| "S.T.R.I.P.T.E.A.S.E. is not running (connection refused)".to_string())?;
    stream
        .set_read_timeout(Some(Duration::from_secs(600)))
        .map_err(|e| e.to_string())?;
    // Header values must not contain line breaks; paths never do, but be strict.
    let instance: String = instance.chars().filter(|c| !c.is_control()).collect();
    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: {host}:{port}\r\nAuthorization: Bearer {token}\r\n\
         Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\n\
         X-Striptease-Instance: {instance}\r\nContent-Length: {len}\r\nConnection: close\r\n\r\n",
        path = ep.path,
        host = ep.host,
        port = ep.port,
        token = ep.token,
        len = body.len(),
    );
    stream
        .write_all(request.as_bytes())
        .and_then(|_| stream.write_all(body.as_bytes()))
        .map_err(|e| e.to_string())?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).map_err(|e| e.to_string())?;

    let head_end = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or("malformed HTTP response")?;
    let head = String::from_utf8_lossy(&raw[..head_end]);
    let mut lines = head.split("\r\n");
    let status = lines
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse().ok())
        .ok_or("malformed status line")?;
    let mut chunked = false;
    let mut content_type = String::new();
    for line in lines {
        let Some((k, v)) = line.split_once(':') else {
            continue;
        };
        let v = v.trim();
        if k.eq_ignore_ascii_case("transfer-encoding") && v.eq_ignore_ascii_case("chunked") {
            chunked = true;
        } else if k.eq_ignore_ascii_case("content-type") {
            content_type = v.to_ascii_lowercase();
        }
    }
    let body = &raw[head_end + 4..];
    let body = if chunked {
        decode_chunked(body)?
    } else {
        body.to_vec()
    };
    Ok(Response {
        status,
        content_type,
        body,
    })
}

/// JSON-RPC messages to write back for one incoming message.
fn handle(line: &str, instance: &str) -> Vec<String> {
    let id = serde_json::from_str::<Value>(line)
        .ok()
        .and_then(|v| v.get("id").cloned());
    let fail = |message: String| -> Vec<String> {
        // Notifications (no id) get no answer, not even an error.
        id.iter()
            .map(|id| {
                json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32000, "message": message },
                })
                .to_string()
            })
            .collect()
    };
    let response = match endpoint().and_then(|ep| post(&ep, instance, line)) {
        Ok(r) => r,
        Err(e) => return fail(e),
    };
    match response.status {
        202 | 204 => Vec::new(),
        200 if response.content_type.starts_with("text/event-stream") => {
            String::from_utf8_lossy(&response.body)
                .lines()
                .filter_map(|l| l.strip_prefix("data:"))
                .map(|d| d.trim().to_string())
                .filter(|d| !d.is_empty())
                .collect()
        }
        200 => {
            let text = String::from_utf8_lossy(&response.body);
            // Re-serialize so the message is guaranteed to be on one line.
            match serde_json::from_str::<Value>(&text) {
                Ok(v) => vec![v.to_string()],
                Err(e) => fail(format!("invalid response from the app: {e}")),
            }
        }
        401 => fail("the app rejected the token (restart the CLI session)".into()),
        status => fail(format!(
            "the app answered HTTP {status}: {}",
            String::from_utf8_lossy(&response.body).trim()
        )),
    }
}

fn main() {
    if std::env::args().any(|a| a == "--version") {
        println!("striptease-mcp {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    let instance = std::env::var("STRIPTEASE_INSTANCE").unwrap_or_else(|_| {
        std::env::current_dir()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default()
    });
    let instance = Arc::new(instance);
    let stdout = Arc::new(Mutex::new(std::io::stdout()));
    // One thread per message: a slow tool call must not hold up pings or other calls.
    for line in BufReader::new(std::io::stdin()).lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let instance = instance.clone();
        let stdout = stdout.clone();
        std::thread::spawn(move || {
            let out = handle(&line, &instance);
            if out.is_empty() {
                return;
            }
            let mut stdout = stdout.lock().unwrap_or_else(|e| e.into_inner());
            for msg in out {
                let _ = writeln!(stdout, "{msg}");
            }
            let _ = stdout.flush();
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_chunked_bodies() {
        let body = b"4\r\n{\"a\"\r\n3;x=1\r\n:1}\r\n0\r\n\r\n";
        assert_eq!(decode_chunked(body).unwrap(), b"{\"a\":1}");
        assert!(decode_chunked(b"5\r\nab").is_err());
    }

    #[test]
    fn answers_requests_when_the_app_is_not_running() {
        // SAFETY: tests in this binary do not read the environment concurrently.
        unsafe { std::env::set_var("STRIPTEASE_MCP_STATE", "/nonexistent/striptease-mcp.json") };
        let out = handle(r#"{"jsonrpc":"2.0","id":7,"method":"tools/list"}"#, "/x");
        assert_eq!(out.len(), 1);
        let v: Value = serde_json::from_str(&out[0]).unwrap();
        assert_eq!(v["id"], 7);
        assert!(
            v["error"]["message"]
                .as_str()
                .unwrap()
                .contains("not running")
        );
        assert!(
            handle(
                r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
                "/x"
            )
            .is_empty()
        );
    }
}
