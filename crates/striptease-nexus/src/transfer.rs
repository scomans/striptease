//! One file download with resume.
//!
//! Data goes to `<file>.unfinished` (MO2's name for partial downloads). An existing
//! partial file is continued with a `Range` request; when the server ignores the range
//! (`200`), the download starts over. The MD5 is computed while writing (the part that
//! was already there is hashed first).

use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use md5::{Digest, Md5};
use ureq::Agent;

use crate::api::check_secure;
use crate::{NexusError, Result};

/// Shared with the UI: bytes so far, expected size, and stop requests.
#[derive(Default, Debug)]
pub struct Progress {
    pub done: AtomicU64,
    pub total: AtomicU64,
    /// Stop and keep the partial file (pause).
    pub stop: AtomicBool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fetched {
    pub bytes: u64,
    pub md5: String,
    /// The partial file was continued.
    pub resumed: bool,
}

const CHUNK: usize = 256 * 1024;

fn hash_file(path: &Path, h: &mut Md5) -> Result<u64> {
    let mut f = File::open(path).map_err(NexusError::io(path))?;
    let mut buf = vec![0u8; 1 << 20];
    let mut n = 0u64;
    loop {
        let k = f.read(&mut buf).map_err(NexusError::io(path))?;
        if k == 0 {
            return Ok(n);
        }
        h.update(&buf[..k]);
        n += k as u64;
    }
}

fn hex(d: &[u8]) -> String {
    d.iter().map(|b| format!("{b:02x}")).collect()
}

/// Total size from `Content-Range: bytes a-b/total`.
fn range_total(v: &str) -> Option<u64> {
    v.rsplit('/').next()?.trim().parse().ok()
}

/// Percent-encodes what a URI may not contain (spaces, brackets, non-ASCII, ...) after
/// the host. CDN links from Nexus carry the archive name unencoded, and names like
/// `Fair Skin Complexion [SE].7z` would otherwise fail with "invalid uri character".
/// Existing `%XX` escapes are kept.
pub(crate) fn escape_url(url: &str) -> std::borrow::Cow<'_, str> {
    let path_start = url
        .find("://")
        .map(|i| i + 3)
        .and_then(|i| url[i..].find('/').map(|j| i + j))
        .unwrap_or(url.len());
    let ok = |b: u8| b.is_ascii_alphanumeric() || b"-._~:/?#@!$&'()*+,;=%".contains(&b);
    let tail = &url.as_bytes()[path_start..];
    if tail.iter().all(|&b| ok(b)) {
        return std::borrow::Cow::Borrowed(url);
    }
    let mut out = String::with_capacity(url.len() + 16);
    out.push_str(&url[..path_start]);
    for &b in tail {
        if ok(b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    std::borrow::Cow::Owned(out)
}

/// Downloads `url` into `part` (continuing it when it exists).
pub fn fetch(agent: &Agent, url: &str, part: &Path, progress: &Progress) -> Result<Fetched> {
    check_secure(url)?;
    let url = escape_url(url);
    let have = fs::metadata(part).map(|m| m.len()).unwrap_or(0);
    let mut req = agent.get(url.as_ref());
    if have > 0 {
        req = req.header("Range", &format!("bytes={have}-"));
    }
    let mut res = req.call().map_err(|e| NexusError::Http(e.to_string()))?;
    let status = res.status().as_u16();
    let header = |n: &str| {
        res.headers()
            .get(n)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string)
    };
    let mut h = Md5::new();
    let (append, start, total) = match status {
        206 if have > 0 => {
            let total = header("content-range").and_then(|v| range_total(&v));
            hash_file(part, &mut h)?;
            (true, have, total)
        }
        200 => {
            let total = header("content-length").and_then(|v| v.parse().ok());
            (false, 0, total)
        }
        416 if have > 0 => {
            // Range starts at the end: the partial file is complete.
            let total = header("content-range").and_then(|v| range_total(&v));
            if total.is_none_or(|t| t == have) {
                hash_file(part, &mut h)?;
                progress.done.store(have, Ordering::Relaxed);
                progress.total.store(have, Ordering::Relaxed);
                return Ok(Fetched {
                    bytes: have,
                    md5: hex(&h.finalize()),
                    resumed: true,
                });
            }
            // A different file now: start over.
            fs::remove_file(part).map_err(NexusError::io(part))?;
            return fetch(agent, &url, part, progress);
        }
        403 | 410 => {
            return Err(NexusError::Status {
                status,
                message: "the download link expired".into(),
            });
        }
        _ => {
            return Err(NexusError::Status {
                status,
                message: "download failed".into(),
            });
        }
    };
    progress.done.store(start, Ordering::Relaxed);
    progress.total.store(total.unwrap_or(0), Ordering::Relaxed);
    if let Some(parent) = part.parent() {
        fs::create_dir_all(parent).map_err(NexusError::io(parent))?;
    }
    let file = OpenOptions::new()
        .create(true)
        .write(true)
        .append(append)
        .truncate(!append)
        .open(part)
        .map_err(NexusError::io(part))?;
    let mut out = BufWriter::with_capacity(CHUNK, file);
    let mut body = res.body_mut().as_reader();
    let mut buf = vec![0u8; CHUNK];
    let mut n = start;
    loop {
        if progress.stop.load(Ordering::Relaxed) {
            out.flush().map_err(NexusError::io(part))?;
            return Err(NexusError::Cancelled);
        }
        let k = body
            .read(&mut buf)
            .map_err(|e| NexusError::Http(e.to_string()))?;
        if k == 0 {
            break;
        }
        out.write_all(&buf[..k]).map_err(NexusError::io(part))?;
        h.update(&buf[..k]);
        n += k as u64;
        progress.done.store(n, Ordering::Relaxed);
    }
    let file = out
        .into_inner()
        .map_err(|e| NexusError::io(part)(e.into_error()))?;
    file.sync_all().map_err(NexusError::io(part))?;
    if let Some(t) = total
        && t != n
    {
        return Err(NexusError::Http(format!(
            "the connection ended after {n} of {t} bytes"
        )));
    }
    progress.total.store(n, Ordering::Relaxed);
    Ok(Fetched {
        bytes: n,
        md5: hex(&h.finalize()),
        resumed: append,
    })
}

/// MD5 of a whole file (hex).
pub fn md5_file(path: &Path) -> Result<String> {
    let mut h = Md5::new();
    hash_file(path, &mut h)?;
    Ok(hex(&h.finalize()))
}

#[cfg(test)]
mod tests {
    use super::escape_url;

    #[test]
    fn escapes_invalid_uri_characters_after_the_host() {
        assert_eq!(
            escape_url("https://cdn.nexus.test/1704/Fair Skin [SE] Ä.7z?md5=a%2Fb&expires=1"),
            "https://cdn.nexus.test/1704/Fair%20Skin%20%5BSE%5D%20%C3%84.7z?md5=a%2Fb&expires=1"
        );
        let ok = "https://cdn.nexus.test/a/b-c_d.7z?x=1";
        assert!(matches!(escape_url(ok), std::borrow::Cow::Borrowed(s) if s == ok));
    }
}
