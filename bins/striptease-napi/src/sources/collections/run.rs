//! Working through a collection: downloads what is missing, installs each mod as soon as its
//! file is there, and sets the order at the end. A mod that fails does not stop the others.
//! The state is saved after every mod, so a run can be stopped and started again.

use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::Duration;

use serde::Serialize;
use striptease_analysis::AnalysisOptions;
use striptease_collections::{Manifest, Progress, SourceKind, State, Store, Work};
use striptease_core::Instance;
use striptease_installer::Mode;
use striptease_installer::download::{is_archive, tidy_name};
use striptease_knowledge::Knowledge;
use striptease_nexus::meta::DownloadInfo;
use striptease_nexus::queue::{ItemView, Status};

use super::arrange;
use super::member::{self, Failure, Located};
use super::revision;
use crate::edit::check_writable;
use crate::install::download_index;
use crate::sources::nexus;
use crate::{Session, err, guarded, session};

const POLL: Duration = Duration::from_millis(300);

/// A file only a click on its page can download (free accounts).
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Click {
    name: String,
    url: String,
}

/// What a run is doing right now.
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Live {
    pub running: bool,
    pub step: String,
    pub error: Option<String>,
    /// Files being downloaded or waiting for it.
    pub downloads: usize,
    pub bytes: u64,
    pub total: u64,
    pub speed: f64,
    pub clicks: Vec<Click>,
}

#[derive(Default)]
pub(super) struct Run {
    stop: AtomicBool,
    /// Do not wait for downloads any longer.
    enough: AtomicBool,
    live: Mutex<Live>,
}

static RUNS: LazyLock<Mutex<HashMap<Store, Arc<Run>>>> = LazyLock::new(Default::default);

impl Run {
    fn live(&self) -> MutexGuard<'_, Live> {
        self.live.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn end(&self, enough: bool) {
        let flag = if enough { &self.enough } else { &self.stop };
        flag.store(true, Ordering::Relaxed);
    }
}

fn find(store: &Store) -> Option<Arc<Run>> {
    let runs = RUNS.lock().unwrap_or_else(|p| p.into_inner());
    runs.get(store).cloned()
}

/// The current or last run of a collection.
pub(super) fn live(store: &Store) -> Live {
    find(store).map(|r| r.live().clone()).unwrap_or_default()
}

/// Ends a run after the current mod, or (`enough`) lets it finish without what is missing.
pub(super) fn stop(store: &Store, enough: bool) {
    if let Some(r) = find(store) {
        r.end(enough);
    }
}

/// Starts working on a collection in the background.
pub(super) fn start(handle: u32, store: Store, opts: AnalysisOptions) -> napi::Result<()> {
    let (work, state) = store.work().map_err(err)?;
    let s = session(handle)?;
    if s.profile.profile != state.profile {
        return Err(err(format!(
            "this collection belongs to the profile {}",
            state.profile
        )));
    }
    check_writable(&s)?;
    let manifest = revision::manifest(&store, state.revision)?;
    if manifest.mods.len() != state.entries.len() {
        return Err(err("the collection's state does not fit its manifest"));
    }
    let run = Arc::new(Run::default());
    run.live().running = true;
    RUNS.lock().map_err(err)?.insert(store.clone(), run.clone());
    std::thread::spawn(move || {
        let end = guarded(|| {
            Runner {
                handle,
                store,
                work,
                manifest,
                state,
                opts,
                run: run.clone(),
                waiting: Vec::new(),
                ready: VecDeque::new(),
            }
            .go()
        });
        *run.live() = Live {
            error: end.err().map(|e| e.reason.clone()),
            ..Default::default()
        };
    });
    Ok(())
}

struct Runner {
    handle: u32,
    store: Store,
    work: Work,
    manifest: Manifest,
    state: State,
    opts: AnalysisOptions,
    run: Arc<Run>,
    /// Entry and its item in the download queue.
    waiting: Vec<(usize, u64)>,
    ready: VecDeque<(usize, Located)>,
}

impl Runner {
    /// Where bundled mods are unpacked for the time of the run.
    fn bundled(&self) -> napi::Result<PathBuf> {
        self.store.file(self.state.revision, "bundled").map_err(err)
    }

    fn step(&self, text: impl Into<String>) {
        self.run.live().step = text.into();
    }

    fn stopped(&self) -> bool {
        self.run.stop.load(Ordering::Relaxed)
    }

    /// Runs `f` on the newest snapshot of the session while nothing else edits it.
    fn edit<T>(
        &mut self,
        f: impl FnOnce(&mut Self, &Arc<Session>) -> napi::Result<T>,
    ) -> napi::Result<T> {
        let closed = |_| err("the profile was closed: open it again to continue");
        let shared = session(self.handle).map_err(closed)?.shared.clone();
        let _guard = shared.serialize_edits()?;
        let s = session(self.handle)?;
        check_writable(&s)?;
        // Nothing is renamed while `f` works.
        self.work.catch_up(&mut self.state);
        f(self, &s)
    }

    fn save(&mut self) -> napi::Result<()> {
        self.work.save(&mut self.state).map_err(err)
    }

    fn list(&mut self) -> napi::Result<()> {
        self.edit(|r, s| arrange::list(r.handle, s, &r.manifest, &mut r.state).map(drop))?;
        self.save()
    }

    fn leave_open(&mut self, i: usize, why: String) -> napi::Result<()> {
        let e = &mut self.state.entries[i];
        e.progress = Progress::Open;
        e.note = why;
        self.save()
    }

    fn go(mut self) -> napi::Result<()> {
        self.step("Looking for the files");
        for e in &mut self.state.entries {
            if e.progress == Progress::Open {
                e.progress = Progress::Pending;
                e.note.clear();
            }
        }
        self.state.finished = false;
        // What an update could not remove.
        self.edit(|r, s| super::remove_dropped(r.handle, s, &r.store, &mut r.state))?;
        self.locate()?;
        self.save()?;

        // Installers that look for files of other mods come after everything else.
        let mut later = Vec::new();
        while !self.stopped() {
            self.poll()?;
            if let Some((i, at)) = self.ready.pop_front() {
                if !self.install(i, &at, true)? {
                    later.push((i, at));
                }
            } else if self.waiting.is_empty() {
                break;
            } else if self.run.enough.load(Ordering::Relaxed) {
                for (i, _) in std::mem::take(&mut self.waiting) {
                    self.leave_open(i, "not downloaded yet".into())?;
                }
            } else {
                self.step("Waiting for downloads");
                std::thread::sleep(POLL);
            }
        }
        later.sort_by_key(|(i, _)| (self.manifest.mods[*i].phase, *i));
        for (i, at) in later {
            if self.stopped() {
                break;
            }
            self.list()?;
            self.install(i, &at, false)?;
        }
        self.step("Updating the mod list");
        self.list()?;
        if self.stopped() {
            return Ok(());
        }
        self.finish()
    }

    /// Finds or queues the file of every entry that is still to be installed.
    fn locate(&mut self) -> napi::Result<()> {
        let s = session(self.handle)?;
        let downloads = s.profile.instance.downloads_dir.clone();
        let here = download_index(&downloads);
        let known = revision::files(&self.store, self.state.revision)?;
        let collection = revision::archive(&self.store, self.state.revision)?;
        let unpacked = self.bundled()?;
        let mut sizes = None;
        for i in 0..self.state.entries.len() {
            if self.state.entries[i].progress != Progress::Pending {
                continue;
            }
            let m = &self.manifest.mods[i];
            let id = (m.source.mod_id, m.source.file_id);
            match m.source.kind {
                SourceKind::Nexus => {
                    if let Some(file) = here.get(&id) {
                        let at = Located::Archive(downloads.join(file));
                        self.ready.push_back((i, at));
                        continue;
                    }
                    if id.0 <= 0 || id.1 <= 0 {
                        self.leave_open(i, "the collection does not say which file it is".into())?;
                        continue;
                    }
                    let game = if m.domain_name.is_empty() {
                        &self.state.game
                    } else {
                        &m.domain_name
                    };
                    let (info, name) = match known.get(&id).cloned() {
                        Some(f) if !f.file_name.is_empty() => (f.info, Some(f.file_name)),
                        _ => {
                            let info = DownloadInfo {
                                mod_id: id.0,
                                file_id: id.1,
                                ..Default::default()
                            };
                            (info, None)
                        }
                    };
                    let item = nexus::queue_member(&downloads, game, info, name)?;
                    self.waiting.push((i, item));
                }
                SourceKind::Bundle => {
                    match member::bundled(&collection, &unpacked.join(i.to_string()), m) {
                        Ok(Some(at)) => self.ready.push_back((i, at)),
                        Ok(None) => {
                            self.leave_open(i, "it is missing in the collection's archive".into())?;
                        }
                        Err(e) => self.leave_open(i, e.reason.clone())?,
                    }
                }
                SourceKind::Direct | SourceKind::Browse | SourceKind::Manual => {
                    let sizes = sizes.get_or_insert_with(|| archive_sizes(&s.profile.instance));
                    match member::by_content(sizes, m) {
                        Some(p) => self.ready.push_back((i, Located::Archive(p))),
                        None => self.leave_open(
                            i,
                            "it is not on Nexus: put its file into the downloads folder".into(),
                        )?,
                    }
                }
            }
        }
        Ok(())
    }

    /// Takes over what the download queue has done.
    fn poll(&mut self) -> napi::Result<()> {
        if self.waiting.is_empty() {
            let mut live = self.run.live();
            (live.downloads, live.speed) = (0, 0.0);
            live.clicks.clear();
            return Ok(());
        }
        let items: HashMap<u64, ItemView> = nexus::manager()?
            .list()
            .into_iter()
            .map(|v| (v.item.id, v))
            .collect();
        let mut next = Live {
            running: true,
            ..Default::default()
        };
        let mut failed = Vec::new();
        for (i, id) in std::mem::take(&mut self.waiting) {
            let Some(v) = items.get(&id) else {
                failed.push((i, "the download was removed from the list".to_string()));
                continue;
            };
            match v.item.status {
                Status::Done => {
                    let file = v.item.dir.join(&v.item.file_name);
                    self.ready.push_back((i, Located::Archive(file)));
                    continue;
                }
                Status::Failed | Status::Cancelled => {
                    let why = v.item.error.clone();
                    failed.push((
                        i,
                        why.unwrap_or_else(|| "the download was cancelled".into()),
                    ));
                    continue;
                }
                Status::WaitingForNxm => next.clicks.push(Click {
                    name: self.manifest.mods[i].name.clone(),
                    url: v.item.page_url.clone(),
                }),
                Status::Queued | Status::Downloading | Status::Paused => {}
            }
            next.downloads += 1;
            next.bytes += v.item.bytes;
            next.total += v.item.total;
            next.speed += v.speed;
            self.waiting.push((i, id));
        }
        for (i, why) in failed {
            self.leave_open(i, why)?;
        }
        let mut live = self.run.live();
        next.step = std::mem::take(&mut live.step);
        *live = next;
        Ok(())
    }

    /// Installs an entry. `false`: it has to wait for the others.
    fn install(&mut self, i: usize, at: &Located, others_missing: bool) -> napi::Result<bool> {
        self.step(format!("Installing {}", self.manifest.mods[i].name));
        let collection = revision::archive(&self.store, self.state.revision)?;
        let result = self.edit(|r, s| {
            let member = &r.manifest.mods[i];
            let entry = &r.state.entries[i];
            let (name, mode) = if entry.is_installed() {
                (entry.mod_name.clone(), Mode::Replace)
            } else {
                (free_name(s, &member.name), Mode::New)
            };
            let job = member::Job {
                member,
                at,
                collection: &collection,
                name: &name,
                mode,
                others_missing,
            };
            let note = match member::install(s, &job) {
                Ok(note) => note,
                Err(e) => return Ok(Err(e)),
            };
            let kb = Knowledge::open(&s.profile.instance.data_dir()).map_err(err)?;
            let entry = &mut r.state.entries[i];
            entry.setup = member::setup(s, &kb, &name).unwrap_or_default();
            entry.progress = Progress::Done;
            entry.note = note;
            entry.mod_name.clone_from(&name);
            r.state.stale.push(name);
            Ok(Ok(()))
        })?;
        match result {
            Ok(()) => self.save()?,
            Err(Failure::Later) => return Ok(false),
            Err(Failure::Open(why)) => self.leave_open(i, why)?,
        }
        Ok(true)
    }

    fn finish(&mut self) -> napi::Result<()> {
        self.step("Setting the order");
        let collection = revision::archive(&self.store, self.state.revision)?;
        self.edit(|r, s| {
            let s = arrange::mods(r.handle, s, &r.store, &r.manifest, &mut r.state)?;
            let inis = arrange::inis(&s, Some(&collection), &mut r.state);
            // Also if that failed: some files can have their new values already.
            r.store.save(&r.state).map_err(err)?;
            inis?;
            arrange::loot_rules(&s, Some(&r.manifest), &r.opts, &mut r.state)?;
            arrange::plugins(&s, &r.manifest, Some(&r.opts), &mut r.state)
        })?;
        self.state.finished = true;
        self.save()?;
        let _ = fs::remove_dir_all(self.bundled()?);
        self.store.tidy(self.state.revision);
        Ok(())
    }
}

fn archive_sizes(inst: &Instance) -> Vec<(u64, PathBuf)> {
    fs::read_dir(&inst.downloads_dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| is_archive(&e.path()))
        .filter_map(|e| Some((e.metadata().ok()?.len(), e.path())))
        .collect()
}

/// A folder name for a new mod. The collection never takes over a mod that is there: it may
/// be used in other profiles.
fn free_name(s: &Session, title: &str) -> String {
    let title = tidy_name(title);
    let title = if title.is_empty() || title.ends_with("_separator") {
        "Collection mod".to_string()
    } else {
        title
    };
    let taken = |n: &str| {
        s.profile.instance.mod_path(n).exists()
            || s.profile
                .mods
                .iter()
                .any(|m| m.name.eq_ignore_ascii_case(n))
    };
    let numbered = (2..).map(|i| format!("{title} ({i})"));
    std::iter::once(title.clone())
        .chain(numbered)
        .find(|n| !taken(n))
        .unwrap_or(title)
}
