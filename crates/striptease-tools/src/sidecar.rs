//! Client for the Mutagen helper `striptease-records` (PLAN 4.6.3).
//!
//! The helper is a small .NET program (`sidecar/striptease-records/`) that reads plugins
//! with Mutagen and reports field-level differences. It talks JSON lines over stdio:
//!
//! ```text
//! → {"id":1,"method":"diffRecord","params":{…}}
//! ← {"id":1,"result":{…}}        or   {"id":1,"error":"message"}
//! ```
//!
//! Methods: `hello` → `{protocol, mutagen}`; `diffRecord` (`release`, `plugins` as
//! `[{name, path}]` in load order, `formKey`) → fields that differ; `diffPlugins`
//! (`release`, `plugins` = two plugins, `limit`) → shared records with the differing field
//! paths. Without the helper the Rust side falls back to subrecord-level differences
//! ([`crate::records`]).
//!
//! The process is started once and kept (the .NET start costs about a second).

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::time::Duration;

use serde_json::{Value, json};

use crate::Error;

pub const PROTOCOL: u32 = 1;
const NAMES: &[&str] = &[
    "striptease-records",
    "striptease-records.exe",
    "striptease-records.dll",
];

/// Finds the helper: `STRIPTEASE_RECORDS`, then the given folders (installed helpers,
/// app resources, the build output of `sidecar/striptease-records`).
pub fn find(dirs: &[PathBuf]) -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("STRIPTEASE_RECORDS").map(PathBuf::from)
        && p.is_file()
    {
        return Some(p);
    }
    dirs.iter()
        .flat_map(|d| NAMES.iter().map(move |n| d.join(n)))
        .find(|p| p.is_file())
}

/// The command for a helper path (`.dll` runs through `dotnet`).
pub fn command_for(path: &Path) -> Command {
    if path
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("dll"))
    {
        let mut c = Command::new("dotnet");
        c.arg(path);
        c
    } else {
        Command::new(path)
    }
}

pub struct Sidecar {
    child: Child,
    stdin: ChildStdin,
    lines: Receiver<String>,
    next: u64,
    pub path: PathBuf,
}

impl Sidecar {
    pub fn spawn(path: &Path) -> Result<Self, Error> {
        Self::spawn_command(command_for(path), path)
    }

    pub fn spawn_command(mut cmd: Command, path: &Path) -> Result<Self, Error> {
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| Error::io(format!("starting {}", path.display()), e))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| Error::Invalid("no stdin".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| Error::Invalid("no stdout".into()))?;
        let (tx, rx) = channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
        Ok(Sidecar {
            child,
            stdin,
            lines: rx,
            next: 1,
            path: path.to_path_buf(),
        })
    }

    /// Sends a request and waits for its answer.
    pub fn call(&mut self, method: &str, params: Value, timeout: Duration) -> Result<Value, Error> {
        let id = self.next;
        self.next += 1;
        let mut line = serde_json::to_vec(&json!({ "id": id, "method": method, "params": params }))
            .map_err(|e| Error::Invalid(e.to_string()))?;
        line.push(b'\n');
        self.stdin
            .write_all(&line)
            .and_then(|_| self.stdin.flush())
            .map_err(|e| Error::io("writing to striptease-records", e))?;
        let deadline = std::time::Instant::now() + timeout;
        loop {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            let text = match self.lines.recv_timeout(left) {
                Ok(t) => t,
                Err(RecvTimeoutError::Timeout) => {
                    return Err(Error::Invalid(format!(
                        "striptease-records did not answer '{method}' in {} s",
                        timeout.as_secs()
                    )));
                }
                Err(RecvTimeoutError::Disconnected) => {
                    return Err(Error::Invalid("striptease-records exited".into()));
                }
            };
            // Ignore anything that is not our answer (e.g. stray library output).
            let Ok(v) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            if v.get("id").and_then(Value::as_u64) != Some(id) {
                continue;
            }
            if let Some(e) = v.get("error") {
                return Err(Error::Invalid(format!(
                    "striptease-records: {}",
                    e.as_str()
                        .map(String::from)
                        .unwrap_or_else(|| e.to_string())
                )));
            }
            return Ok(v.get("result").cloned().unwrap_or(Value::Null));
        }
    }

    /// Checks the protocol version.
    pub fn hello(&mut self) -> Result<Value, Error> {
        let v = self.call("hello", json!({}), Duration::from_secs(30))?;
        let p = v.get("protocol").and_then(Value::as_u64).unwrap_or(0);
        if p != u64::from(PROTOCOL) {
            return Err(Error::Invalid(format!(
                "striptease-records speaks protocol {p}, expected {PROTOCOL}"
            )));
        }
        Ok(v)
    }

    pub fn is_alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }
}

impl Drop for Sidecar {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    /// A stand-in helper that answers like the real one (no .NET needed).
    fn fake(dir: &Path) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let p = dir.join("striptease-records");
        std::fs::write(
            &p,
            r#"#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"hello"'*) echo 'starting up'; printf '{"id":%s,"result":{"protocol":1,"mutagen":"0.0-fake"}}\n' "$id";;
    *'"diffRecord"'*) printf '{"id":%s,"result":{"fields":[{"path":"Data.Damage"}]}}\n' "$id";;
    *) printf '{"id":%s,"error":"unknown method"}\n' "$id";;
  esac
done
"#,
        )
        .unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        p
    }

    #[test]
    fn talks_json_lines() {
        let tmp = tempfile::tempdir().unwrap();
        let path = fake(tmp.path());
        assert_eq!(
            find(&[tmp.path().to_path_buf()]).as_deref(),
            Some(path.as_path())
        );
        let mut s = Sidecar::spawn(&path).unwrap();
        assert_eq!(s.hello().unwrap()["mutagen"], "0.0-fake");
        let r = s
            .call(
                "diffRecord",
                json!({"formKey": "012EB7:Skyrim.esm"}),
                Duration::from_secs(10),
            )
            .unwrap();
        assert_eq!(r["fields"][0]["path"], "Data.Damage");
        let e = s
            .call("nope", json!({}), Duration::from_secs(10))
            .unwrap_err();
        assert!(e.to_string().contains("unknown method"));
        assert!(s.is_alive());
    }
}
