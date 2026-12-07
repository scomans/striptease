//! Pseudo terminals for the embedded terminal panel (PLAN 4.6.8).
//!
//! `portable-pty` instead of `node-pty`: it lives in this addon, so there is no second
//! native module to rebuild against Electron's ABI, and it covers Linux (openpty) and
//! Windows (ConPTY) alike.
//!
//! Output is read on a dedicated thread per terminal and handed to JavaScript through a
//! threadsafe function as UTF-8 text (incomplete multibyte sequences at a read boundary
//! are carried over to the next read).

use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

use napi::Status;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use portable_pty::{CommandBuilder, MasterPty, PtySize, native_pty_system};

use crate::err;

struct Pty {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    killer: Box<dyn portable_pty::ChildKiller + Send + Sync>,
    /// The shell's process id (only read where the foreground program is known).
    #[cfg_attr(not(unix), allow(dead_code))]
    shell: Option<u32>,
}

static PTYS: LazyLock<Mutex<HashMap<u32, Arc<Mutex<Pty>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static NEXT_ID: AtomicU32 = AtomicU32::new(1);

#[napi(object)]
pub struct PtyEvent {
    /// `data` or `exit`.
    pub kind: String,
    pub data: Option<String>,
    pub exit_code: Option<u32>,
}

#[napi(object)]
pub struct PtyOptions {
    pub file: String,
    pub args: Vec<String>,
    pub cwd: String,
    /// Extra environment variables (`KEY=VALUE`), added to the inherited environment.
    pub env: Option<Vec<String>>,
    pub cols: u32,
    pub rows: u32,
}

type Callback = ThreadsafeFunction<PtyEvent, (), PtyEvent, Status, false>;

fn size(cols: u32, rows: u32) -> PtySize {
    PtySize {
        rows: rows.clamp(2, 1000) as u16,
        cols: cols.clamp(2, 1000) as u16,
        pixel_width: 0,
        pixel_height: 0,
    }
}

/// Splits `buf` into the longest valid UTF-8 prefix (lossy for invalid bytes) and a
/// trailing incomplete sequence to keep for the next read.
fn take_utf8(buf: &mut Vec<u8>) -> String {
    let keep = match std::str::from_utf8(buf) {
        Ok(_) => 0,
        Err(e) if e.error_len().is_none() => buf.len() - e.valid_up_to(),
        Err(_) => 0,
    };
    let rest = buf.split_off(buf.len() - keep);
    let text = String::from_utf8_lossy(buf).into_owned();
    *buf = rest;
    text
}

/// Starts `file` in a new pseudo terminal; events arrive through `on_event`.
/// Returns the terminal id.
#[napi(catch_unwind)]
pub fn pty_spawn(
    options: PtyOptions,
    #[napi(ts_arg_type = "(event: PtyEvent) => void")] on_event: Callback,
) -> napi::Result<u32> {
    let system = native_pty_system();
    let pair = system
        .openpty(size(options.cols, options.rows))
        .map_err(err)?;
    let mut cmd = CommandBuilder::new(&options.file);
    cmd.args(&options.args);
    cmd.cwd(&options.cwd);
    for kv in options.env.unwrap_or_default() {
        if let Some((k, v)) = kv.split_once('=') {
            cmd.env(k, v);
        }
    }
    let mut child = pair.slave.spawn_command(cmd).map_err(err)?;
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().map_err(err)?;
    let writer = pair.master.take_writer().map_err(err)?;
    let killer = child.clone_killer();
    let shell = child.process_id();
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    PTYS.lock().map_err(err)?.insert(
        id,
        Arc::new(Mutex::new(Pty {
            master: pair.master,
            writer,
            killer,
            shell,
        })),
    );

    // The waiter drops the master when the process ends: ConPTY only ends the output
    // stream then, so the reader below sees EOF on every platform.
    let waiter = std::thread::Builder::new()
        .name(format!("pty-wait-{id}"))
        .spawn(move || {
            let code = child.wait().map(|s| s.exit_code()).ok();
            if let Ok(mut map) = PTYS.lock() {
                map.remove(&id);
            }
            code
        })
        .map_err(err)?;
    let on_event = Arc::new(on_event);
    std::thread::Builder::new()
        .name(format!("pty-{id}"))
        .spawn(move || {
            let mut buf = vec![0u8; 16 * 1024];
            let mut pending = Vec::new();
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        pending.extend_from_slice(&buf[..n]);
                        let text = take_utf8(&mut pending);
                        if !text.is_empty() {
                            on_event.call(
                                PtyEvent {
                                    kind: "data".into(),
                                    data: Some(text),
                                    exit_code: None,
                                },
                                ThreadsafeFunctionCallMode::Blocking,
                            );
                        }
                    }
                }
            }
            let code = waiter.join().ok().flatten();
            on_event.call(
                PtyEvent {
                    kind: "exit".into(),
                    data: None,
                    exit_code: code,
                },
                ThreadsafeFunctionCallMode::Blocking,
            );
        })
        .map_err(err)?;
    Ok(id)
}

fn pty(id: u32) -> napi::Result<Arc<Mutex<Pty>>> {
    PTYS.lock()
        .map_err(err)?
        .get(&id)
        .cloned()
        .ok_or_else(|| err(format!("no terminal {id}")))
}

/// Sends input (keystrokes, pasted text) to a terminal.
#[napi(catch_unwind)]
pub fn pty_write(id: u32, data: String) -> napi::Result<()> {
    let p = pty(id)?;
    let mut p = p.lock().map_err(err)?;
    p.writer.write_all(data.as_bytes()).map_err(err)?;
    p.writer.flush().map_err(err)
}

#[napi(catch_unwind)]
pub fn pty_resize(id: u32, cols: u32, rows: u32) -> napi::Result<()> {
    let p = pty(id)?;
    let p = p.lock().map_err(err)?;
    p.master.resize(size(cols, rows)).map_err(err)
}

/// The program the shell runs in the foreground of a terminal: its command line and
/// executable. Empty while the shell itself waits for input, or where this is not known
/// (Windows, or without `/proc`).
#[napi(catch_unwind)]
pub fn pty_foreground(id: u32) -> napi::Result<Vec<String>> {
    let p = pty(id)?;
    let p = p.lock().map_err(err)?;
    Ok(foreground(&p).unwrap_or_default())
}

#[cfg(unix)]
fn foreground(p: &Pty) -> Option<Vec<String>> {
    let leader = p.master.process_group_leader()?;
    if p.shell == u32::try_from(leader).ok() {
        return None;
    }
    let raw = std::fs::read(format!("/proc/{leader}/cmdline")).ok()?;
    let mut out: Vec<String> = raw
        .split(|b| *b == 0)
        .filter(|a| !a.is_empty())
        .map(|a| String::from_utf8_lossy(a).into_owned())
        .collect();
    if let Ok(exe) = std::fs::read_link(format!("/proc/{leader}/exe")) {
        out.push(exe.to_string_lossy().into_owned());
    }
    Some(out)
}

#[cfg(not(unix))]
fn foreground(_: &Pty) -> Option<Vec<String>> {
    None
}

/// Ends the process in the terminal (the `exit` event follows).
#[napi(catch_unwind)]
pub fn pty_kill(id: u32) -> napi::Result<()> {
    let Ok(p) = pty(id) else {
        return Ok(());
    };
    let mut p = p.lock().map_err(err)?;
    p.killer.kill().map_err(err)
}

#[cfg(test)]
mod tests {
    use super::take_utf8;

    #[test]
    fn carries_incomplete_utf8() {
        let mut buf = "aä".as_bytes().to_vec();
        buf.pop();
        assert_eq!(take_utf8(&mut buf), "a");
        assert_eq!(buf, vec![0xC3]);
        buf.push(0xA4);
        assert_eq!(take_utf8(&mut buf), "ä");
        assert!(buf.is_empty());
    }
}
