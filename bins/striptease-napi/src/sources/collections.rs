//! Nexus Mods collections: preview, installation into a profile of its own, update to
//! another revision and removal. Installing itself happens in the background ([`run`]); what
//! a revision consists of is in [`revision`].

mod arrange;
mod member;
mod revision;
mod run;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, LazyLock, Mutex};

use napi::bindgen_prelude::AsyncTask;
use napi_derive::napi;
use serde_json::{Value, json};
use striptease_analysis::AnalysisOptions;
use striptease_collections::update::{Change, Local, Revision, compare};
use striptease_collections::{Entry, Manifest, Progress, State, Store};
use striptease_core::EntryState;
use striptease_knowledge::Knowledge;
use striptease_nexus::transfer;
use striptease_nexus::{CollectionLink, CollectionRevision};

use crate::edit::{check_writable, commit, trash_mods};
use crate::install::download_index;
use crate::sources::nexus;
use crate::{Job, Json, Session, err, manage, session};

/// The archive of a collection being downloaded.
static FETCHING: LazyLock<Mutex<Option<Arc<transfer::Progress>>>> = LazyLock::new(Default::default);

fn store(s: &Session, slug: &str) -> napi::Result<Store> {
    Store::new(&s.profile.instance.data_dir(), slug).map_err(err)
}

fn fetch(store: &Store, r: &CollectionRevision) -> napi::Result<Manifest> {
    let progress = Arc::<transfer::Progress>::default();
    *FETCHING.lock().map_err(err)? = Some(progress.clone());
    let manifest = revision::fetch(store, r, &progress);
    *FETCHING.lock().map_err(err)? = None;
    manifest
}

/// How much of a collection's own archive is downloaded (`collectionStart`,
/// `collectionChanges`), or `null`.
#[napi(
    catch_unwind,
    ts_return_type = "{ done: number; total: number } | null"
)]
pub fn collection_fetch_progress() -> napi::Result<Json> {
    let p = FETCHING.lock().map_err(err)?.clone();
    Ok(Json(p.map_or(Value::Null, |p| {
        let (done, total) = p.bytes();
        json!({ "done": done, "total": total })
    })))
}

/// What a link to a collection leads to, without installing anything.
#[napi(ts_return_type = "Promise<unknown>")]
pub fn collection_preview(handle: u32, url: String) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        let link = CollectionLink::parse(&url)
            .ok_or_else(|| err("this is not a link to a collection on Nexus Mods"))?;
        let game = nexus::game_of(&s)?;
        if link.game != game {
            return Err(err(format!("this collection is for {}", link.game)));
        }
        let r = nexus::collection(&link.slug, link.revision)?;
        let installed = store(&s, &r.slug)?.state().map_err(err)?;
        let here = download_index(&s.profile.instance.downloads_dir);
        let is_here = |f: &&striptease_nexus::CollectionFile| {
            here.contains_key(&(f.info.mod_id, f.info.file_id))
        };
        let had: u64 = r.files.iter().filter(is_here).map(|f| f.size).sum();
        Ok(Json(json!({
            "revision": r,
            "bytesHere": had,
            "installed": installed.map(|i| json!({ "revision": i.revision, "profile": i.profile })),
        })))
    })
}

/// Downloads a collection's manifest and prepares its installation in a new profile.
/// `without`: file ids of the optional mods to leave out. The mods are installed by
/// `collectionRun`, once the profile is open.
#[napi(ts_return_type = "Promise<void>")]
pub fn collection_start(
    handle: u32,
    slug: String,
    revision: i64,
    profile: String,
    without: Vec<i64>,
) -> AsyncTask<Job<()>> {
    Job::new(move || {
        let s = session(handle)?;
        check_writable(&s)?;
        let store = store(&s, &slug)?;
        if store.state().map_err(err)?.is_some() {
            return Err(err("this collection is already installed"));
        }
        let inst = &s.profile.instance;
        if inst.profile_dir(&profile).exists() {
            return Err(err(format!("a profile named '{profile}' already exists")));
        }
        let r = nexus::collection(&slug, Some(revision))?;
        let manifest = fetch(&store, &r)?;
        let left_out = |m: &striptease_collections::Member| {
            m.optional && m.source.file_id > 0 && without.contains(&m.source.file_id)
        };
        let entries = manifest.mods.iter().map(|m| Entry {
            progress: if left_out(m) {
                Progress::Skipped
            } else {
                Progress::Pending
            },
            ..Default::default()
        });
        let state = State {
            slug: r.slug.clone(),
            name: r.name.clone(),
            author: r.author.clone(),
            game: r.game.clone(),
            revision: r.revision,
            profile: profile.clone(),
            entries: entries.collect(),
            ..Default::default()
        };
        let dir = inst.root.to_string_lossy().into_owned();
        let template = Some(s.profile.profile.clone());
        manage::create_profile(dir, profile, template, true, true)?;
        store.save(&state).map_err(err)
    })
}

/// Downloads and installs in the background what is still missing, and tries again what did
/// not work. The session must be the one of the collection's profile.
#[napi(ts_return_type = "Promise<void>")]
pub fn collection_run(
    handle: u32,
    slug: String,
    masterlist: Option<String>,
    prelude: Option<String>,
) -> AsyncTask<Job<()>> {
    Job::new(move || {
        let opts = AnalysisOptions {
            masterlist: masterlist.map(PathBuf::from),
            prelude: prelude.map(PathBuf::from),
            language: "en".into(),
        };
        run::start(handle, store(&*session(handle)?, &slug)?, opts)
    })
}

/// Stops the installation after the current mod. `enough`: finishes it without the files
/// that are not downloaded yet instead.
#[napi(catch_unwind)]
pub fn collection_stop(handle: u32, slug: String, enough: bool) -> napi::Result<()> {
    run::stop(&store(&*session(handle)?, &slug)?, enough);
    Ok(())
}

/// Other profiles in which mods of the collection are enabled that go with it.
fn used_by(s: &Session, state: &State) -> Vec<String> {
    let inst = &s.profile.instance;
    let ours: HashSet<String> = state.removable().into_iter().collect();
    let uses = |p: &String| {
        inst.mod_list(p).is_ok_and(|l| {
            l.iter()
                .any(|e| e.state == EntryState::Enabled && ours.contains(&e.name))
        })
    };
    let profiles = inst.profiles().unwrap_or_default();
    profiles
        .into_iter()
        .filter(|p| *p != state.profile && uses(p))
        .collect()
}

/// The installed collections and how far they are.
#[napi(ts_return_type = "Promise<unknown>")]
pub fn collections(handle: u32) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        let all = Store::all(&s.profile.instance.data_dir());
        let views: Vec<Value> = all
            .into_iter()
            .map(|(store, state)| {
                // The others must not suffer from a damaged one, and it can still be removed.
                let (manifest, damaged) = match revision::manifest(&store, state.revision) {
                    Ok(m) => (m, None),
                    Err(e) => (Manifest::default(), Some(e.reason.clone())),
                };
                let entries = state.entries.iter().zip(&manifest.mods).enumerate();
                let noted: Vec<Value> = entries
                    .filter(|(_, (e, _))| e.progress == Progress::Open || !e.note.is_empty())
                    .map(|(i, (e, m))| {
                        json!({
                            "entry": i,
                            "name": m.name,
                            "mod": e.mod_name,
                            "progress": e.progress,
                            "note": e.note,
                            "optional": m.optional,
                            "source": m.source.kind,
                            "game": if m.domain_name.is_empty() { &state.game } else { &m.domain_name },
                            "modId": m.source.mod_id,
                            "fileId": m.source.file_id,
                            "url": m.source.url,
                            "instructions": format!("{}\n{}", m.instructions, m.source.instructions).trim(),
                        })
                    })
                    .collect();
                let count = |p| state.entries.iter().filter(|e| e.progress == p).count();
                json!({
                    "slug": state.slug,
                    "name": state.name,
                    "author": state.author,
                    "game": state.game,
                    "revision": state.revision,
                    "profile": state.profile,
                    "finished": state.finished,
                    "pending": count(Progress::Pending),
                    "done": count(Progress::Done),
                    "open": count(Progress::Open),
                    "skipped": count(Progress::Skipped),
                    "entries": noted,
                    "hiddenFiles": state.hidden.len(),
                    "instructions": manifest.info.install_instructions,
                    "report": state.report,
                    "usedBy": used_by(&s, &state),
                    "live": run::live(&store),
                    "own": state.entries.iter().filter(|e| e.own).count(),
                    "damaged": damaged,
                })
            })
            .collect();
        Ok(Json(Value::Array(views)))
    })
}

/// Settles an open entry: the user has installed it as `mod_name`, or leaves it out. `own`:
/// the mod was there before and stays when the collection goes.
#[napi(ts_return_type = "Promise<void>")]
pub fn collection_settle(
    handle: u32,
    slug: String,
    entry: u32,
    mod_name: Option<String>,
    own: Option<bool>,
) -> AsyncTask<Job<()>> {
    Job::new(move || {
        let shared = session(handle)?.shared.clone();
        let _guard = shared.serialize_edits()?;
        let s = session(handle)?;
        let store = store(&s, &slug)?;
        store.check_idle().map_err(err)?;
        let mut state = store.installed().map_err(err)?;
        let e = state
            .entries
            .get_mut(entry as usize)
            .ok_or_else(|| err("the collection has no such mod"))?;
        match mod_name {
            Some(name) => {
                let kb = Knowledge::open(&s.profile.instance.data_dir()).map_err(err)?;
                let setup = member::setup(&s, &kb, &name)
                    .ok_or_else(|| err(format!("there is no mod named '{name}'")))?;
                *e = Entry {
                    progress: Progress::Done,
                    mod_name: name,
                    setup,
                    own: own.unwrap_or(false),
                    note: String::new(),
                };
                state.finished = false;
            }
            None => {
                e.progress = Progress::Skipped;
                e.note.clear();
            }
        }
        store.save(&state).map_err(err)
    })
}

/// What `revision` changes, whose manifest is `new`; `old` is the installed one's.
fn changes(
    s: &Session,
    store: &Store,
    state: &State,
    old: &Manifest,
    (revision, new): (i64, &Manifest),
) -> napi::Result<Vec<Change>> {
    let kb = Knowledge::open(&s.profile.instance.data_dir()).map_err(err)?;
    let local: Vec<Local> = state
        .entries
        .iter()
        .map(|e| {
            let now = e.is_installed().then(|| member::setup(s, &kb, &e.mod_name));
            e.local(now.flatten().as_deref())
        })
        .collect();
    let before = revision::contents(store, state.revision, old)?;
    let after = revision::contents(store, revision, new)?;
    Ok(compare(
        Revision {
            manifest: old,
            contents: &before,
        },
        Revision {
            manifest: new,
            contents: &after,
        },
        &local,
    ))
}

/// What the newest revision of an installed collection changes. Nothing is installed.
#[napi(ts_return_type = "Promise<unknown>")]
pub fn collection_changes(handle: u32, slug: String) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        let store = store(&s, &slug)?;
        store.check_idle().map_err(err)?;
        let state = store.installed().map_err(err)?;
        let r = nexus::collection(&slug, None)?;
        if r.revision == state.revision {
            return Ok(Json(json!({ "revision": r.revision, "changes": [] })));
        }
        let old = revision::manifest(&store, state.revision)?;
        let new = fetch(&store, &r)?;
        let sizes: HashMap<i64, u64> = r.files.iter().map(|f| (f.info.file_id, f.size)).collect();
        let list: Vec<Value> = changes(&s, &store, &state, &old, (r.revision, &new))?
            .iter()
            .map(|c| {
                let from = c.old.map(|i| &old.mods[i]);
                let to = c.new.map(|i| &new.mods[i]);
                json!({
                    "key": c.key(),
                    "action": c.action,
                    "name": to.or(from).map(|m| m.name.as_str()),
                    "mod": c.old.map(|i| state.entries[i].mod_name.as_str()),
                    "from": from.map(|m| m.version.as_str()),
                    "to": to.map(|m| m.version.as_str()),
                    "optional": to.is_some_and(|m| m.optional),
                    "size": to.and_then(|m| sizes.get(&m.source.file_id)),
                })
            })
            .collect();
        Ok(Json(json!({ "revision": r.revision, "changes": list })))
    })
}

/// Moves an installed collection on to `revision`, as shown by `collectionChanges`, without
/// the changes in `declined`. The mods are installed by `collectionRun` afterwards.
#[napi(ts_return_type = "Promise<void>")]
pub fn collection_update(
    handle: u32,
    slug: String,
    revision: i64,
    declined: Vec<String>,
) -> AsyncTask<Job<()>> {
    Job::new(move || {
        let shared = session(handle)?.shared.clone();
        let _guard = shared.serialize_edits()?;
        let s = session(handle)?;
        check_writable(&s)?;
        let store = store(&s, &slug)?;
        store.check_idle().map_err(err)?;
        let mut state = store.installed().map_err(err)?;
        if s.profile.profile != state.profile {
            return Err(err(format!(
                "this collection belongs to the profile {}",
                state.profile
            )));
        }
        let (old, new) = (
            revision::manifest(&store, state.revision)?,
            revision::manifest(&store, revision)?,
        );
        let changes = changes(&s, &store, &state, &old, (revision, &new))?;
        // The new versions of mods must not inherit what was hidden for the old order.
        let shown = arrange::unhide(&s, &mut state);
        state.advance(
            revision,
            new.mods.len(),
            &changes,
            &declined.into_iter().collect(),
        );
        store.save(&state).map_err(err)?;
        let refresh: Vec<&str> = shown.iter().map(String::as_str).collect();
        let s = commit(handle, &s, s.profile.entries(), &refresh)?;
        remove_dropped(handle, &s, &store, &mut state)
    })
}

/// Moves the mods an update has dropped to the trash. They stay in the state until that
/// worked: every run tries it again.
fn remove_dropped(handle: u32, s: &Session, store: &Store, state: &mut State) -> napi::Result<()> {
    if state.dropped.is_empty() {
        return Ok(());
    }
    remove_mods(handle, s, state.dropped.clone())?;
    state.dropped.clear();
    store.save(state).map_err(err)
}

/// Moves those of the mods that still exist to the trash.
fn remove_mods(handle: u32, s: &Session, names: Vec<String>) -> napi::Result<()> {
    let listed: HashSet<&str> = s.profile.mods.iter().map(|m| m.name.as_str()).collect();
    let names: Vec<String> = names
        .into_iter()
        .filter(|n| listed.contains(n.as_str()))
        .collect();
    if !names.is_empty() {
        trash_mods(handle, s, &names)?;
    }
    Ok(())
}

/// Removes a collection: its mods go to the trash, in every profile, except the user's own,
/// and its LOOT rules and INI values are taken back. The profile stays; its name is returned.
#[napi(ts_return_type = "Promise<string>")]
pub fn collection_remove(handle: u32, slug: String) -> AsyncTask<Job<String>> {
    Job::new(move || {
        let shared = session(handle)?.shared.clone();
        let _guard = shared.serialize_edits()?;
        let s = session(handle)?;
        check_writable(&s)?;
        let store = store(&s, &slug)?;
        store.check_idle().map_err(err)?;
        let mut state = store.installed().map_err(err)?;
        let inst = &s.profile.instance;
        if inst.profile_dir(&state.profile).is_dir() {
            arrange::inis(&s, None, &mut state)?;
        }
        arrange::loot_rules(&s, None, &AnalysisOptions::default(), &mut state)?;
        remove_mods(handle, &s, state.removable())?;
        store.discard(&inst.data_dir()).map_err(err)?;
        Ok(state.profile)
    })
}
