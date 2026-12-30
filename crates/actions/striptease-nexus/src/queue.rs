//! The download queue: Nexus files downloaded in the background, a few at a time, with
//! pause, resume (also after a restart) and cancel.
//!
//! The queue is saved to a JSON file on every status change. Items that were running
//! when the app quit continue on the next start; finished ones are not carried over. Getting the download link (and the
//! file's metadata) is left to a [`Resolver`]; for free accounts without a valid NXM key
//! it answers [`NexusError::PremiumRequired`] and the item waits for the user to click
//! "Mod Manager Download" on the website.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use ureq::Agent;

use crate::meta::{DownloadInfo, write_download_meta};
use crate::transfer::{Progress, fetch};
use crate::{NexusError, Result, now};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    Queued,
    /// Free account: waits for an NXM link from the website.
    WaitingForNxm,
    Downloading,
    Paused,
    Done,
    Failed,
    Cancelled,
}

impl Status {
    pub fn is_finished(self) -> bool {
        matches!(self, Status::Done | Status::Failed | Status::Cancelled)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub id: u64,
    /// Downloads folder of the instance.
    pub dir: PathBuf,
    /// Nexus game domain.
    pub game: String,
    pub info: DownloadInfo,
    /// File name in `dir` (known once resolved).
    pub file_name: String,
    pub status: Status,
    pub bytes: u64,
    pub total: u64,
    pub error: Option<String>,
    pub md5: Option<String>,
    #[serde(default)]
    pub nxm_key: Option<String>,
    #[serde(default)]
    pub nxm_expires: Option<i64>,
    pub added_at: i64,
    pub finished_at: Option<i64>,
    /// Why it was queued (`update`, `redownload`, `nxm`, …).
    #[serde(default)]
    pub purpose: String,
    /// Nexus page to open for a manual download.
    #[serde(default)]
    pub page_url: String,
    /// Archive name on Nexus, if whoever queued it knew it: `info` is complete then.
    #[serde(default)]
    pub listed_name: Option<String>,
}

/// An item with its live transfer rate.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemView {
    #[serde(flatten)]
    pub item: Item,
    /// Bytes per second while downloading.
    pub speed: f64,
}

pub struct Resolved {
    pub url: String,
    pub file_name: String,
    pub info: DownloadInfo,
}

pub trait Resolver: Send + Sync {
    /// Completes the item's metadata and returns a fresh download URL.
    fn resolve(&self, item: &Item) -> Result<Resolved>;
}

pub struct NewDownload {
    pub dir: PathBuf,
    pub game: String,
    pub info: DownloadInfo,
    pub nxm: Option<(String, i64)>,
    pub purpose: String,
    pub page_url: String,
    /// See [`Item::listed_name`].
    pub listed_name: Option<String>,
}

struct Slot {
    item: Item,
    progress: Arc<Progress>,
    /// Cancel (delete the partial file) instead of pausing when stopped.
    discard: bool,
    started: Option<(Instant, u64)>,
}

struct Inner {
    slots: Mutex<Vec<Slot>>,
    changed: Condvar,
    state_file: Option<PathBuf>,
    resolver: Mutex<Option<Arc<dyn Resolver>>>,
    agent: Agent,
    max_parallel: AtomicUsize,
    next_id: AtomicU64,
    seq: AtomicU64,
}

#[derive(Clone)]
pub struct Manager {
    inner: Arc<Inner>,
}

#[derive(Serialize, Deserialize, Default)]
struct Saved {
    #[serde(default)]
    items: Vec<Item>,
}

fn part_path(dir: &Path, file: &str) -> PathBuf {
    dir.join(format!("{file}.unfinished"))
}

/// Keeps only characters that are safe in file names everywhere.
fn safe_file_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    let s: String = base
        .chars()
        .map(|c| {
            if "<>:\"|?*".contains(c) || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect();
    let s = s.trim().trim_end_matches('.').to_string();
    if s.is_empty() || s == ".." {
        "download".into()
    } else {
        s
    }
}

/// `name.7z`, or `name (2).7z` … when taken (by a file or another item).
fn unique_name(dir: &Path, name: &str, taken: &[String]) -> String {
    let free = |n: &str| {
        !dir.join(n).exists()
            && !part_path(dir, n).exists()
            && !taken.iter().any(|t| t.eq_ignore_ascii_case(n))
    };
    if free(name) {
        return name.to_string();
    }
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s, format!(".{e}")),
        _ => (name, String::new()),
    };
    (2..10_000)
        .map(|i| format!("{stem} ({i}){ext}"))
        .find(|n| free(n))
        .unwrap_or_else(|| format!("{stem} ({}){ext}", now()))
}

impl Manager {
    /// A queue saved in `state_file` (none: in memory only).
    pub fn new(state_file: Option<PathBuf>, agent: Agent) -> Self {
        let saved: Saved = state_file
            .as_ref()
            .and_then(|f| fs::read(f).ok())
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        let next = saved.items.iter().map(|i| i.id).max().unwrap_or(0) + 1;
        // Done and cancelled items of earlier sessions are dropped: the files are in the
        // downloads list, and nothing waits for them any more. Failed ones stay (retry).
        let slots = saved
            .items
            .into_iter()
            .filter(|item| !matches!(item.status, Status::Done | Status::Cancelled))
            .map(|mut item| {
                if item.status == Status::Downloading {
                    item.status = Status::Queued;
                }
                if !item.status.is_finished() && !item.file_name.is_empty() {
                    item.bytes = fs::metadata(part_path(&item.dir, &item.file_name))
                        .map(|m| m.len())
                        .unwrap_or(0);
                }
                Slot {
                    item,
                    progress: Arc::default(),
                    discard: false,
                    started: None,
                }
            })
            .collect();
        Self {
            inner: Arc::new(Inner {
                slots: Mutex::new(slots),
                changed: Condvar::new(),
                state_file,
                resolver: Mutex::new(None),
                agent,
                max_parallel: AtomicUsize::new(2),
                next_id: AtomicU64::new(next),
                seq: AtomicU64::new(1),
            }),
        }
    }

    fn slots(&self) -> MutexGuard<'_, Vec<Slot>> {
        self.inner.slots.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Counter that grows with every change (for the UI's polling).
    pub fn seq(&self) -> u64 {
        self.inner.seq.load(Ordering::Relaxed)
    }

    /// Starts queued items once a resolver (an API key) is there.
    pub fn set_resolver(&self, r: Option<Arc<dyn Resolver>>) {
        let ready = r.is_some();
        if let Ok(mut g) = self.inner.resolver.lock() {
            *g = r;
        }
        if ready {
            self.schedule();
        }
    }

    pub fn set_parallel(&self, n: usize) {
        self.inner
            .max_parallel
            .store(n.clamp(1, 8), Ordering::Relaxed);
        self.schedule();
    }

    pub fn parallel(&self) -> usize {
        self.inner.max_parallel.load(Ordering::Relaxed)
    }

    fn changed(&self, slots: &[Slot], save: bool) {
        self.inner.seq.fetch_add(1, Ordering::Relaxed);
        if save && let Some(f) = &self.inner.state_file {
            let saved = Saved {
                items: slots.iter().map(|s| s.item.clone()).collect(),
            };
            if let Ok(json) = serde_json::to_vec_pretty(&saved) {
                if let Some(p) = f.parent() {
                    let _ = fs::create_dir_all(p);
                }
                let _ = striptease_core::fsutil::write_atomic(f, &json);
            }
        }
        self.inner.changed.notify_all();
    }

    /// Queues a file. A file already queued for the same folder is reused (and gets the
    /// NXM key, if one came with this request). Returns the item id.
    pub fn add(&self, d: NewDownload) -> u64 {
        let mut slots = self.slots();
        let same = |s: &Slot| {
            s.item.dir == d.dir
                && s.item.info.mod_id == d.info.mod_id
                && s.item.info.file_id == d.info.file_id
                && !matches!(s.item.status, Status::Done | Status::Cancelled)
        };
        if let Some(s) = slots.iter_mut().find(|s| same(s)) {
            if let Some((k, e)) = &d.nxm {
                s.item.nxm_key = Some(k.clone());
                s.item.nxm_expires = Some(*e);
            }
            if matches!(
                s.item.status,
                Status::WaitingForNxm | Status::Failed | Status::Paused
            ) {
                s.item.status = Status::Queued;
                s.item.error = None;
            }
            let id = s.item.id;
            self.changed(&slots, true);
            drop(slots);
            self.schedule();
            return id;
        }
        let id = self.inner.next_id.fetch_add(1, Ordering::Relaxed);
        slots.push(Slot {
            item: Item {
                id,
                dir: d.dir,
                game: d.game,
                info: d.info,
                file_name: String::new(),
                status: Status::Queued,
                bytes: 0,
                total: 0,
                error: None,
                md5: None,
                nxm_key: d.nxm.as_ref().map(|n| n.0.clone()),
                nxm_expires: d.nxm.as_ref().map(|n| n.1),
                added_at: now(),
                finished_at: None,
                purpose: d.purpose,
                page_url: d.page_url,
                listed_name: d.listed_name,
            },
            progress: Arc::default(),
            discard: false,
            started: None,
        });
        self.changed(&slots, true);
        drop(slots);
        self.schedule();
        id
    }

    fn view(s: &Slot) -> ItemView {
        let mut item = s.item.clone();
        let mut speed = 0.0;
        if item.status == Status::Downloading {
            let (bytes, total) = s.progress.bytes();
            item.bytes = bytes;
            item.total = total.max(item.total);
            if let Some((t0, b0)) = s.started {
                let secs = t0.elapsed().as_secs_f64();
                if secs > 0.2 {
                    speed = item.bytes.saturating_sub(b0) as f64 / secs;
                }
            }
        }
        ItemView { item, speed }
    }

    pub fn list(&self) -> Vec<ItemView> {
        self.slots().iter().map(Self::view).collect()
    }

    pub fn get(&self, id: u64) -> Option<ItemView> {
        self.slots()
            .iter()
            .find(|s| s.item.id == id)
            .map(Self::view)
    }

    fn stop(&self, id: u64, discard: bool) -> Result<()> {
        let mut slots = self.slots();
        let s = slots
            .iter_mut()
            .find(|s| s.item.id == id)
            .ok_or_else(|| NexusError::Invalid(format!("no download {id}")))?;
        match s.item.status {
            Status::Downloading => {
                s.discard = discard;
                s.progress.stop();
            }
            Status::Queued | Status::WaitingForNxm | Status::Paused | Status::Failed => {
                if discard {
                    if !s.item.file_name.is_empty() {
                        let _ = fs::remove_file(part_path(&s.item.dir, &s.item.file_name));
                    }
                    s.item.status = Status::Cancelled;
                    s.item.finished_at = Some(now());
                } else if s.item.status == Status::Queued {
                    s.item.status = Status::Paused;
                }
            }
            _ => {}
        }
        self.changed(&slots, true);
        Ok(())
    }

    pub fn pause(&self, id: u64) -> Result<()> {
        self.stop(id, false)
    }

    /// Stops the download and deletes the partial file.
    pub fn cancel(&self, id: u64) -> Result<()> {
        self.stop(id, true)
    }

    pub fn resume(&self, id: u64) -> Result<()> {
        {
            let mut slots = self.slots();
            let s = slots
                .iter_mut()
                .find(|s| s.item.id == id)
                .ok_or_else(|| NexusError::Invalid(format!("no download {id}")))?;
            if matches!(
                s.item.status,
                Status::Paused | Status::Failed | Status::WaitingForNxm
            ) {
                s.item.status = Status::Queued;
                s.item.error = None;
            }
            self.changed(&slots, true);
        }
        self.schedule();
        Ok(())
    }

    /// Removes finished items from the list (files stay).
    pub fn clear_finished(&self, ids: Option<&[u64]>) {
        let mut slots = self.slots();
        slots.retain(|s| {
            !(s.item.status.is_finished() && ids.is_none_or(|ids| ids.contains(&s.item.id)))
        });
        self.changed(&slots, true);
    }

    /// Waits until the item's current transfer has at least `bytes`, or the timeout
    /// passes.
    pub fn wait_for_bytes(&self, id: u64, bytes: u64, timeout: Duration) -> Option<ItemView> {
        let progress = self
            .slots()
            .iter()
            .find(|s| s.item.id == id)?
            .progress
            .clone();
        progress.wait_for(bytes, timeout);
        self.get(id)
    }

    /// Waits until the item is finished, waits for an NXM link or is paused, or the
    /// timeout passes.
    pub fn wait(&self, id: u64, timeout: Duration) -> Option<ItemView> {
        let end = Instant::now() + timeout;
        let mut slots = self.slots();
        loop {
            let s = slots.iter().find(|s| s.item.id == id)?;
            if matches!(
                s.item.status,
                Status::Done
                    | Status::Failed
                    | Status::Cancelled
                    | Status::WaitingForNxm
                    | Status::Paused
            ) {
                return Some(Self::view(s));
            }
            let left = end.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Some(Self::view(s));
            }
            slots = self
                .inner
                .changed
                .wait_timeout(slots, left.min(Duration::from_millis(500)))
                .map(|(g, _)| g)
                .unwrap_or_else(|p| p.into_inner().0);
        }
    }

    fn schedule(&self) {
        let Some(resolver) = self.inner.resolver.lock().ok().and_then(|g| g.clone()) else {
            return;
        };
        let max = self.parallel();
        let mut slots = self.slots();
        let mut running = slots
            .iter()
            .filter(|s| s.item.status == Status::Downloading)
            .count();
        let mut start = Vec::new();
        for s in slots.iter_mut() {
            if running >= max {
                break;
            }
            if s.item.status == Status::Queued {
                s.item.status = Status::Downloading;
                s.item.error = None;
                s.progress = Arc::default();
                s.discard = false;
                running += 1;
                start.push(s.item.id);
            }
        }
        if start.is_empty() {
            return;
        }
        self.changed(&slots, true);
        drop(slots);
        for id in start {
            let me = self.clone();
            let r = resolver.clone();
            std::thread::Builder::new()
                .name(format!("download-{id}"))
                .spawn(move || me.run(id, r))
                .ok();
        }
    }

    fn finish(&self, id: u64, f: impl FnOnce(&mut Slot)) {
        {
            let mut slots = self.slots();
            if let Some(s) = slots.iter_mut().find(|s| s.item.id == id) {
                f(s);
                s.started = None;
            }
            self.changed(&slots, true);
        }
        self.schedule();
    }

    fn run(&self, id: u64, resolver: Arc<dyn Resolver>) {
        let mut retried = false;
        loop {
            let Some(item) = self.get(id).map(|v| v.item) else {
                return;
            };
            let resolved = match resolver.resolve(&item) {
                Ok(r) => r,
                Err(NexusError::PremiumRequired(_)) => {
                    return self.finish(id, |s| {
                        s.item.status = Status::WaitingForNxm;
                        s.item.error = None;
                    });
                }
                Err(e) => {
                    return self.finish(id, |s| {
                        s.item.status = Status::Failed;
                        s.item.error = Some(e.to_string());
                    });
                }
            };
            // Name, metadata and progress handle.
            let (file_name, progress) = {
                let mut slots = self.slots();
                let taken: Vec<String> = slots
                    .iter()
                    .filter(|s| s.item.id != id && !s.item.status.is_finished())
                    .map(|s| s.item.file_name.clone())
                    .collect();
                let Some(s) = slots.iter_mut().find(|s| s.item.id == id) else {
                    return;
                };
                if s.item.file_name.is_empty() {
                    s.item.file_name =
                        unique_name(&s.item.dir, &safe_file_name(&resolved.file_name), &taken);
                }
                s.item.info = resolved.info.clone();
                let have = fs::metadata(part_path(&s.item.dir, &s.item.file_name))
                    .map(|m| m.len())
                    .unwrap_or(0);
                s.started = Some((Instant::now(), have));
                let out = (s.item.file_name.clone(), s.progress.clone());
                self.changed(&slots, true);
                out
            };
            let part = part_path(&item.dir, &file_name);
            match fetch(&self.inner.agent, &resolved.url, &part, &progress) {
                Ok(f) => {
                    let dest = item.dir.join(&file_name);
                    let done = fs::rename(&part, &dest)
                        .map_err(NexusError::io(&dest))
                        .and_then(|_| write_download_meta(&dest, &resolved.info));
                    return self.finish(id, |s| match done {
                        Ok(()) => {
                            s.item.status = Status::Done;
                            s.item.bytes = f.bytes;
                            s.item.total = f.bytes;
                            s.item.md5 = Some(f.md5);
                            s.item.finished_at = Some(now());
                        }
                        Err(e) => {
                            s.item.status = Status::Failed;
                            s.item.error = Some(e.to_string());
                        }
                    });
                }
                // Stopped by the user; a transfer that failed after the stop request
                // (stalled connection) counts as stopped, too.
                Err(e) if matches!(e, NexusError::Cancelled) || progress.stopped() => {
                    return self.finish(id, |s| {
                        (s.item.bytes, s.item.total) = s.progress.bytes();
                        if s.discard {
                            let _ = fs::remove_file(&part);
                            s.item.status = Status::Cancelled;
                            s.item.finished_at = Some(now());
                            s.item.bytes = 0;
                        } else {
                            s.item.status = Status::Paused;
                        }
                    });
                }
                // An expired CDN link (resumed after a while): get a new one once.
                Err(NexusError::Status {
                    status: 403 | 410, ..
                }) if !retried => {
                    retried = true;
                    continue;
                }
                Err(e) => {
                    return self.finish(id, |s| {
                        s.item.bytes = s.progress.bytes().0;
                        s.item.status = Status::Failed;
                        s.item.error = Some(e.to_string());
                    });
                }
            }
        }
    }

    /// Items per (mod id, file id) for one folder that finished successfully.
    pub fn done_in(&self, dir: &Path) -> HashMap<(i64, i64), String> {
        self.slots()
            .iter()
            .filter(|s| s.item.dir == dir && s.item.status == Status::Done)
            .map(|s| {
                (
                    (s.item.info.mod_id, s.item.info.file_id),
                    s.item.file_name.clone(),
                )
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_safe_and_unique() {
        assert_eq!(safe_file_name("../evil/x?.7z"), "x_.7z");
        assert_eq!(safe_file_name(".."), "download");
        let d = std::env::temp_dir().join(format!("striptease-q-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join("a.7z"), b"x").unwrap();
        assert_eq!(unique_name(&d, "a.7z", &[]), "a (2).7z");
        assert_eq!(unique_name(&d, "b.7z", &["B.7z".into()]), "b (2).7z");
        assert_eq!(unique_name(&d, "c.7z", &[]), "c.7z");
        fs::remove_dir_all(&d).unwrap();
    }
}
