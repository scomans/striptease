//! Nexus Mods in the backend (PLAN Phase 6): the API key (OS keyring), the account,
//! update checks with Nexus data in `meta.ini` and the knowledge base, the update
//! assessment for the AI, the download queue, NXM links and handler registration,
//! re-downloads, and the downloads list's tags, hiding and deleting (to the trash).
//!
//! The API key is never returned to JavaScript, logged or written anywhere but the
//! keyring.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, LazyLock, Mutex, RwLock};
use std::time::Duration;

use napi::bindgen_prelude::AsyncTask;
use napi_derive::napi;
use serde_json::{Value, json};
use striptease_installer::download::{DownloadMeta, KindCache, is_archive};
use striptease_installer::tags::{Tag, TagStore};
use striptease_knowledge::{Knowledge, NexusCache, NexusPart};
use striptease_nexus::api::{ClientConfig, DownloadLink, download_agent};
use striptease_nexus::keystore::{KeyringStore, MemoryStore, SecretStore};
use striptease_nexus::meta::{
    DownloadInfo, ModNexusFields, endorsed_value, iso_time, set_download_hidden, write_mod_fields,
};
use striptease_nexus::queue::{Item, Manager, NewDownload, Resolved, Resolver};
use striptease_nexus::transfer::Progress;
use striptease_nexus::update::{self, Risk};
use striptease_nexus::{
    Account, CollectionRevision, FileList, ModInfo, NexusClient, NexusError, NxmLink, RateLimiter,
    game_domain, game_short_name, nxm,
};

use crate::edit::{check_writable, reload_meta};
use crate::{Job, Json, Session, err, session};

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

// ----- state ------------------------------------------------------------------------------

struct State {
    cfg: ClientConfig,
    limiter: Arc<RateLimiter>,
    store: Box<dyn SecretStore>,
    store_kind: &'static str,
    key: Option<String>,
    account: Option<Account>,
    account_error: Option<String>,
    manager: Option<Manager>,
    /// Preferred CDN (`short_name`), empty = Nexus' first choice.
    cdn: String,
}

static STATE: LazyLock<RwLock<State>> = LazyLock::new(|| {
    RwLock::new(State {
        cfg: ClientConfig::default(),
        limiter: Arc::new(RateLimiter::new()),
        store: Box::new(MemoryStore::default()),
        store_kind: "memory",
        key: None,
        account: None,
        account_error: None,
        manager: None,
        cdn: String::new(),
    })
});

// The state holds no invariants a panic could break, so a poisoned lock is still used.
// The resolver runs on download threads and must not create `napi::Error`s (they need
// a JavaScript environment), hence the plain guards and `nexus_client`.
fn read_state_raw() -> std::sync::RwLockReadGuard<'static, State> {
    STATE
        .read()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn read_state() -> napi::Result<std::sync::RwLockReadGuard<'static, State>> {
    Ok(read_state_raw())
}

fn write_state() -> napi::Result<std::sync::RwLockWriteGuard<'static, State>> {
    Ok(STATE
        .write()
        .unwrap_or_else(std::sync::PoisonError::into_inner))
}

fn nexus_client() -> striptease_nexus::Result<NexusClient> {
    let st = read_state_raw();
    let key = st.key.as_deref().ok_or(NexusError::NoKey)?;
    NexusClient::new(st.cfg.clone(), key, st.limiter.clone())
}

fn client() -> napi::Result<NexusClient> {
    nexus_client().map_err(err)
}

pub(crate) fn manager() -> napi::Result<Manager> {
    read_state()?
        .manager
        .clone()
        .ok_or_else(|| err("the download manager is not ready"))
}

fn is_premium() -> bool {
    read_state_raw()
        .account
        .as_ref()
        .is_some_and(|a| a.is_premium)
}

/// The address on the CDN the user prefers, or on the first one.
fn preferred(links: Vec<DownloadLink>) -> Option<String> {
    let cdn = read_state_raw().cdn.clone();
    let wanted = |l: &&DownloadLink| !cdn.is_empty() && l.short_name.eq_ignore_ascii_case(&cdn);
    let link = links.iter().find(wanted).or(links.first())?;
    Some(link.uri.clone())
}

/// A revision of a collection (`None`: the newest).
pub(crate) fn collection(slug: &str, revision: Option<i64>) -> napi::Result<CollectionRevision> {
    client()?.collection(slug, revision).map_err(err)
}

/// Downloads the archive of a collection revision to `to`, continuing what is there.
pub(crate) fn fetch_collection(
    revision: &CollectionRevision,
    to: &Path,
    progress: &Progress,
) -> napi::Result<()> {
    let links = client()?.collection_links(revision).map_err(err)?;
    let url = preferred(links).ok_or_else(|| err("Nexus has no download for this collection"))?;
    let agent = download_agent(&read_state()?.cfg);
    striptease_nexus::transfer::fetch(&agent, &url, to, progress).map_err(err)?;
    Ok(())
}

/// Queues a file of a collection. `file_name`: its name on Nexus, if `info` is complete.
pub(crate) fn queue_member(
    dir: &Path,
    game: &str,
    info: DownloadInfo,
    file_name: Option<String>,
) -> napi::Result<u64> {
    Ok(manager()?.add(NewDownload {
        dir: dir.to_path_buf(),
        game: game.to_string(),
        nxm: None,
        purpose: "collection".into(),
        page_url: nxm::file_page_url(game, info.mod_id, info.file_id),
        // Collections also have mods from the pages of other games.
        info: DownloadInfo {
            game_name: game_short_name(game),
            ..info
        },
        listed_name: file_name,
    }))
}

/// Resolves queued downloads with the API (premium) or the NXM key (free).
struct ApiResolver;

impl Resolver for ApiResolver {
    fn resolve(&self, item: &Item) -> striptease_nexus::Result<Resolved> {
        let c = nexus_client()?;
        let nxm = match (&item.nxm_key, item.nxm_expires) {
            (Some(k), Some(e)) if e > now() => Some((k.as_str(), e)),
            _ => None,
        };
        if nxm.is_none() && !is_premium() {
            return Err(NexusError::PremiumRequired(
                "needs Nexus Premium or a click on \"Mod Manager Download\"".into(),
            ));
        }
        let (mod_id, file_id) = (item.info.mod_id, item.info.file_id);
        let link = || {
            let links = c.download_links(&item.game, mod_id, file_id, nxm)?;
            preferred(links).ok_or_else(|| NexusError::Json("no download link".into()))
        };
        // Everything about it is known: one request instead of three.
        if let Some(name) = &item.listed_name {
            return Ok(Resolved {
                url: link()?,
                file_name: name.clone(),
                info: item.info.clone(),
            });
        }
        let f = c.file_info(&item.game, mod_id, file_id)?;
        let mut info = item.info.clone();
        if (info.mod_name.is_empty() || info.category == 0)
            && let Ok(m) = c.mod_info(&item.game, mod_id, true)
        {
            info.mod_name = m.name;
            info.category = m.category_id;
        }
        if info.game_name.is_empty() {
            info.game_name = game_short_name(&item.game);
        }
        info.name = f.name.clone();
        info.version = if f.version.is_empty() {
            f.mod_version.clone()
        } else {
            f.version.clone()
        };
        info.file_category = f.category_id;
        Ok(Resolved {
            url: link()?,
            file_name: if f.file_name.is_empty() {
                format!("{}-{mod_id}-{file_id}.7z", info.name)
            } else {
                f.file_name
            },
            info,
        })
    }
}

#[napi(object)]
pub struct NexusInit {
    /// App configuration folder (the queue is saved there).
    pub config_dir: String,
    /// `STRIPTEASE_CONFIG_DIR` was set: use a keyring entry of its own.
    pub custom_config: bool,
    /// API base URL (mock servers for tests; plain HTTP only to loopback addresses).
    pub base_url: Option<String>,
    /// Keep the key in memory only (mock setups).
    pub memory_keystore: Option<bool>,
}

/// Sets up keyring, client and download queue; loads the key and checks the account in
/// the background.
#[napi(catch_unwind)]
pub fn nexus_init(o: NexusInit) -> napi::Result<()> {
    let mut st = write_state()?;
    if let Some(b) = o.base_url.filter(|b| !b.trim().is_empty()) {
        striptease_nexus::api::check_secure(&b).map_err(err)?;
        st.cfg.base_url = b.trim_end_matches('/').to_string();
    }
    if o.memory_keystore.unwrap_or(false) {
        st.store = Box::new(MemoryStore::default());
        st.store_kind = "memory";
    } else {
        let dir = o.custom_config.then_some(o.config_dir.as_str());
        st.store = Box::new(KeyringStore::for_config(dir));
        st.store_kind = "keyring";
    }
    match st.store.get() {
        Ok(k) => st.key = k.filter(|k| !k.trim().is_empty()),
        Err(e) => st.account_error = Some(e.to_string()),
    }
    let queue = PathBuf::from(&o.config_dir).join("downloads-queue.json");
    let m = Manager::new(Some(queue), download_agent(&st.cfg));
    st.manager = Some(m);
    let has_key = st.key.is_some();
    drop(st);
    if has_key {
        std::thread::spawn(|| {
            let _ = refresh_account();
        });
    }
    Ok(())
}

fn refresh_account() -> napi::Result<Account> {
    let c = client()?;
    let r = c.validate();
    let mut st = write_state()?;
    match r {
        Ok(a) => {
            st.account = Some(a.clone());
            st.account_error = None;
            let m = st.manager.clone();
            drop(st);
            if let Some(m) = m {
                m.set_resolver(Some(Arc::new(ApiResolver)));
            }
            Ok(a)
        }
        Err(e) => {
            st.account_error = Some(e.to_string());
            Err(err(e))
        }
    }
}

#[napi(catch_unwind, ts_return_type = "any")]
pub fn nexus_status() -> napi::Result<Json> {
    let st = read_state()?;
    Ok(Json(json!({
        "hasKey": st.key.is_some(),
        "account": st.account,
        "accountError": st.account_error,
        "rate": st.limiter.snapshot(),
        "keystore": st.store_kind,
        "baseUrl": st.cfg.base_url,
        "userAgent": st.cfg.user_agent(),
        "cdn": st.cdn,
        "parallel": st.manager.as_ref().map_or(2, Manager::parallel),
    })))
}

/// Checks a key with Nexus and stores it in the keyring (only when valid).
#[napi(ts_return_type = "Promise<any>")]
pub fn nexus_set_key(key: String) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let key = key.trim().to_string();
        let (cfg, limiter) = {
            let st = read_state()?;
            (st.cfg.clone(), st.limiter.clone())
        };
        let c = NexusClient::new(cfg, &key, limiter).map_err(err)?;
        let account = c.validate().map_err(err)?;
        let mut st = write_state()?;
        st.store.set(&key).map_err(err)?;
        st.key = Some(key);
        st.account = Some(account.clone());
        st.account_error = None;
        let m = st.manager.clone();
        drop(st);
        if let Some(m) = m {
            m.set_resolver(Some(Arc::new(ApiResolver)));
        }
        Ok(Json(serde_json::to_value(account).map_err(err)?))
    })
}

#[napi(catch_unwind)]
pub fn nexus_clear_key() -> napi::Result<()> {
    let mut st = write_state()?;
    st.store.delete().map_err(err)?;
    st.key = None;
    st.account = None;
    st.account_error = None;
    if let Some(m) = st.manager.clone() {
        m.set_resolver(None);
    }
    Ok(())
}

#[napi(ts_return_type = "Promise<any>")]
pub fn nexus_refresh_account() -> AsyncTask<Job<Json>> {
    Job::new(|| Ok(Json(serde_json::to_value(refresh_account()?).map_err(err)?)))
}

#[napi(catch_unwind)]
pub fn nexus_set_download_options(cdn: String, parallel: u32) -> napi::Result<()> {
    let mut st = write_state()?;
    st.cdn = cdn.trim().to_string();
    if let Some(m) = &st.manager {
        m.set_parallel(parallel as usize);
    }
    Ok(())
}

// ----- mods -------------------------------------------------------------------------------

/// Nexus game domain of the session's instance.
pub(crate) fn game_of(s: &Session) -> napi::Result<&'static str> {
    game_domain(&s.profile.instance.game_name)
        .or_else(|| {
            s.profile
                .mods
                .iter()
                .find_map(|m| game_domain(&m.meta.game_name))
        })
        .ok_or_else(|| err("this instance's game is not on Nexus as Skyrim Special Edition"))
}

/// Mods that come from Nexus: mod id → list indices.
fn nexus_mods(s: &Session, game: &str) -> BTreeMap<i64, Vec<usize>> {
    let mut out: BTreeMap<i64, Vec<usize>> = BTreeMap::new();
    for (i, m) in s.profile.mods.iter().enumerate() {
        if m.is_separator {
            continue;
        }
        let Some(id) = m.meta.mod_id else { continue };
        let repo_ok =
            m.meta.repository.is_empty() || m.meta.repository.eq_ignore_ascii_case("nexus");
        let game_ok = m.meta.game_name.is_empty() || game_domain(&m.meta.game_name) == Some(game);
        if repo_ok && game_ok {
            out.entry(id).or_default().push(i);
        }
    }
    out
}

/// The Nexus files installed in a mod that come from the mod page `id`.
fn installed_files(m: &striptease_index::ModRow, id: i64) -> Vec<i64> {
    m.meta
        .installed_files
        .iter()
        .filter(|f| f.mod_id == id)
        .map(|f| f.file_id)
        .collect()
}

/// Nexus only has a version for the whole mod page. Where the stored file list shows that
/// a mod is the newest of its kind, the newest version in `meta.ini` becomes the
/// installed one; where that no longer holds, it becomes the page's again. An update the
/// user ignored stays the newest version until a file appears that may fit the mod: other
/// files of the page raise its version too.
fn settle_versions(handle: u32, game: &str) -> napi::Result<Arc<Session>> {
    let first = session(handle)?;
    let _guard = first.shared.serialize_edits()?;
    let s = session(handle)?;
    let groups = nexus_mods(&s, game);
    let kb = Knowledge::open(&s.profile.instance.data_dir()).map_err(err)?;
    let mut touched: Vec<&str> = Vec::new();
    for c in kb.nexus_all(game).map_err(err)? {
        let (Some(idx), Some(info)) = (groups.get(&c.mod_id), &c.info) else {
            continue;
        };
        let page = info["version"].as_str().unwrap_or_default();
        let outdated: Vec<_> = idx
            .iter()
            .map(|&i| &s.profile.mods[i])
            .filter(|m| striptease_core::version::is_newer(page, &m.meta.version))
            // Not a version from elsewhere (GitHub).
            .filter(|m| {
                [page, &m.meta.version, &m.meta.ignored_version]
                    .contains(&m.meta.newest_version.as_str())
            })
            .collect();
        if outdated.is_empty() || c.files_at < c.info_at {
            continue;
        }
        let Some(files) = files_of(&c) else { continue };
        let owned: Vec<i64> = idx
            .iter()
            .flat_map(|&i| installed_files(&s.profile.mods[i], c.mod_id))
            .collect();
        for m in outdated {
            let own = installed_files(m, c.mod_id);
            let version = &m.meta.version;
            let ignored = m.meta.ignored_version.as_str();
            let is_newest =
                |ignored: &str| update::is_newest(&files, &own, version, &owned, ignored);
            let newer = striptease_core::version::is_newer;
            let newest = if is_newest("") {
                version
            } else if newer(ignored, version) && newer(page, ignored) && is_newest(ignored) {
                ignored
            } else {
                page
            };
            if newest == m.meta.newest_version {
                continue;
            }
            let fields = ModNexusFields {
                newest_version: Some(newest.to_string()),
                ..Default::default()
            };
            if write_mod_fields(&s.profile.instance.mod_path(&m.name), &fields).is_ok() {
                touched.push(&m.name);
            }
        }
    }
    if touched.is_empty() {
        return Ok(s);
    }
    reload_meta(handle, &s, &touched)
}

/// Looks again which mods are up to date, from the stored Nexus data (no request): after
/// installing a patch, its main mod no longer has an update.
#[napi(ts_return_type = "Promise<void>")]
pub fn nexus_settle_updates(handle: u32) -> AsyncTask<Job<()>> {
    Job::new(move || {
        let s = session(handle)?;
        settle_versions(handle, game_of(&s)?).map(|_| ())
    })
}

fn fields_from(info: &ModInfo, at: i64) -> ModNexusFields {
    ModNexusFields {
        newest_version: (!info.version.is_empty()).then(|| info.version.clone()),
        last_query: Some(iso_time(at)),
        last_modified: (info.updated_timestamp > 0).then(|| iso_time(info.updated_timestamp)),
        nexus_category: (info.category_id > 0).then_some(info.category_id),
        endorsed: info
            .endorsement
            .as_ref()
            .and_then(|e| endorsed_value(&e.endorse_status)),
        ..Default::default()
    }
}

/// Progress of the running update check (polled by the UI).
static CHECK_RUNNING: AtomicBool = AtomicBool::new(false);
static CHECK_DONE: AtomicU32 = AtomicU32::new(0);
static CHECK_TOTAL: AtomicU32 = AtomicU32::new(0);

#[napi(
    catch_unwind,
    ts_return_type = "{ running: boolean; done: number; total: number }"
)]
pub fn nexus_check_progress() -> Json {
    Json(json!({
        "running": CHECK_RUNNING.load(Ordering::Relaxed),
        "done": CHECK_DONE.load(Ordering::Relaxed),
        "total": CHECK_TOTAL.load(Ordering::Relaxed),
    }))
}

/// One mod of an update check: its info, and files + changelogs when outdated.
type CheckResult = Result<(ModInfo, Option<(FileList, Value)>), NexusError>;

struct CheckGuard;
impl Drop for CheckGuard {
    fn drop(&mut self) {
        CHECK_RUNNING.store(false, Ordering::Relaxed);
    }
}

/// Checks the instance's Nexus mods for updates (PLAN Phase 6).
///
/// One request lists the mods changed in the last month; only those, mods never
/// checked and mods not checked for a month are queried (`force`: all). Mods whose
/// Nexus version differs from the installed one also get their file list and
/// changelogs. The rate-limit reserve is never touched; what does not fit is left for
/// the next check. Results go to `meta.ini` (as MO2 writes them) and the knowledge base.
#[napi(ts_return_type = "Promise<any>")]
pub fn nexus_check_updates(handle: u32, force: bool) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        if CHECK_RUNNING.swap(true, Ordering::Relaxed) {
            return Err(err("an update check is already running"));
        }
        let _guard = CheckGuard;
        CHECK_DONE.store(0, Ordering::Relaxed);
        CHECK_TOTAL.store(0, Ordering::Relaxed);
        let s = session(handle)?;
        let game = game_of(&s)?;
        let c = client()?;
        let groups = nexus_mods(&s, game);
        let data_dir = s.profile.instance.data_dir();
        let kb = Knowledge::open(&data_dir).map_err(err)?;
        let cache: HashMap<i64, NexusCache> = kb
            .nexus_all(game)
            .map_err(err)?
            .into_iter()
            .map(|c| (c.mod_id, c))
            .collect();
        drop(kb);
        let t0 = now();
        let month = 30 * 86_400;
        let changed: HashMap<i64, i64> = match c.updated_mods(game, "1m") {
            Ok(v) => v
                .into_iter()
                .map(|u| (u.mod_id, u.latest_file_update.max(u.latest_mod_activity)))
                .collect(),
            Err(e @ NexusError::RateLimited(_)) => return Err(err(e)),
            Err(e) => return Err(err(format!("listing changed mods failed: {e}"))),
        };
        let mut todo: Vec<i64> = groups
            .keys()
            .copied()
            .filter(|id| {
                force
                    || match cache.get(id).and_then(|c| c.info_at) {
                        None => true,
                        Some(at) => {
                            at < t0 - month + 3600 || changed.get(id).is_some_and(|&ch| ch >= at)
                        }
                    }
            })
            .collect();
        // Never into the reserve: each mod costs one request, outdated ones three.
        let budget = c.limiter().snapshot().available().max(0) as usize;
        let deferred = todo.len().saturating_sub(budget / 2);
        todo.truncate(todo.len() - deferred);
        CHECK_TOTAL.store(todo.len() as u32, Ordering::Relaxed);

        let installed_versions: HashMap<i64, Vec<String>> = groups
            .iter()
            .map(|(id, idx)| {
                (
                    *id,
                    idx.iter()
                        .map(|&i| s.profile.mods[i].meta.version.clone())
                        .collect(),
                )
            })
            .collect();
        let queue = Mutex::new(todo.clone());
        let results: Mutex<Vec<(i64, CheckResult)>> = Mutex::new(Vec::new());
        let stop = AtomicBool::new(false);
        std::thread::scope(|sc| {
            for _ in 0..striptease_nexus::rate::MAX_PARALLEL {
                sc.spawn(|| {
                    loop {
                        if stop.load(Ordering::Relaxed) {
                            return;
                        }
                        let Some(id) = queue.lock().ok().and_then(|mut q| q.pop()) else {
                            return;
                        };
                        let r = c.mod_info(game, id, false).and_then(|info| {
                            let outdated = installed_versions.get(&id).is_some_and(|vs| {
                                vs.iter()
                                    .any(|v| striptease_core::version::is_newer(&info.version, v))
                            });
                            if !outdated {
                                return Ok((info, None));
                            }
                            let files = c.mod_files(game, id, false)?;
                            let log = c
                                .changelogs(game, id)
                                .map(|l| serde_json::to_value(l).unwrap_or(Value::Null))
                                .unwrap_or(Value::Null);
                            Ok((info, Some((files, log))))
                        });
                        if matches!(r, Err(NexusError::RateLimited(_) | NexusError::InvalidKey)) {
                            stop.store(true, Ordering::Relaxed);
                        }
                        CHECK_DONE.fetch_add(1, Ordering::Relaxed);
                        if let Ok(mut v) = results.lock() {
                            v.push((id, r));
                        }
                    }
                });
            }
        });
        let results = results.into_inner().map_err(err)?;
        let mut kb_rows: Vec<(i64, NexusPart, Value)> = Vec::new();
        let mut touched: Vec<String> = Vec::new();
        let mut errors: Vec<Value> = Vec::new();
        let mut missing: Vec<String> = Vec::new();
        let mut rate_limited = None;
        for (id, r) in &results {
            match r {
                Ok((info, extra)) => {
                    kb_rows.push((
                        *id,
                        NexusPart::Info,
                        serde_json::to_value(info).map_err(err)?,
                    ));
                    if let Some((files, log)) = extra {
                        kb_rows.push((
                            *id,
                            NexusPart::Files,
                            serde_json::to_value(files).map_err(err)?,
                        ));
                        if !log.is_null() {
                            kb_rows.push((*id, NexusPart::Changelog, log.clone()));
                        }
                    }
                    let fields = fields_from(info, t0);
                    for &i in groups.get(id).into_iter().flatten() {
                        let m = &s.profile.mods[i];
                        if write_mod_fields(&s.profile.instance.mod_path(&m.name), &fields).is_ok()
                        {
                            touched.push(m.name.clone());
                        }
                    }
                }
                Err(NexusError::NotFound) => {
                    kb_rows.push((
                        *id,
                        NexusPart::Info,
                        json!({ "modId": id, "status": "not found" }),
                    ));
                    for &i in groups.get(id).into_iter().flatten() {
                        missing.push(s.profile.mods[i].name.clone());
                    }
                }
                Err(e @ NexusError::RateLimited(_)) => rate_limited = Some(e.to_string()),
                Err(e) => errors.push(json!({ "modId": id, "error": e.to_string() })),
            }
        }
        if !kb_rows.is_empty() {
            let mut kb = Knowledge::open(&data_dir).map_err(err)?;
            kb.set_nexus_many(game, &kb_rows, t0).map_err(err)?;
        }
        if !touched.is_empty() {
            let names: Vec<&str> = touched.iter().map(String::as_str).collect();
            let _guard = s.shared.serialize_edits()?;
            let cur = session(handle)?;
            reload_meta(handle, &cur, &names)?;
        }
        let s = settle_versions(handle, game)?;
        let updates: Vec<&str> = s
            .profile
            .mods
            .iter()
            .filter(|m| !m.is_separator && m.meta.update_available())
            .map(|m| m.name.as_str())
            .collect();
        let not_done = todo.len().saturating_sub(results.len());
        Ok(Json(json!({
            "nexusMods": groups.len(),
            "checked": results.len(),
            "skipped": groups.len() - todo.len(),
            "deferred": deferred + not_done,
            "updates": updates.len(),
            "updatedMods": updates,
            "missing": missing,
            "errors": errors,
            "rateLimited": rate_limited,
            "rate": c.limiter().snapshot(),
            "seconds": now() - t0,
        })))
    })
}

fn files_of(cache: &NexusCache) -> Option<FileList> {
    cache
        .files
        .as_ref()
        .and_then(|f| serde_json::from_value(f.clone()).ok())
}

fn changelog_of(cache: &NexusCache) -> BTreeMap<String, Vec<String>> {
    cache
        .changelog
        .as_ref()
        .and_then(|f| serde_json::from_value(f.clone()).ok())
        .unwrap_or_default()
}

/// Mods with an update (or all Nexus mods with `all`), with the deterministic
/// assessment: candidate files, changelog since the installed version, warning signs,
/// risk, and the link to the SKSE analysis ("update may fix an incompatibility").
#[napi(ts_return_type = "Promise<any>")]
pub fn nexus_updates(handle: u32, all: bool) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        let game = game_of(&s)?;
        let kb = Knowledge::open(&s.profile.instance.data_dir()).map_err(err)?;
        let analysis = s.analysis.read().map_err(err)?.clone();
        let mut dlls: HashMap<&str, (u32, u32)> = HashMap::new();
        if let Some(a) = &analysis {
            for d in &a.skse.dlls {
                let e = dlls.entry(d.mod_name.as_str()).or_default();
                e.0 += 1;
                if d.state.is_broken() {
                    e.1 += 1;
                }
            }
        }
        let runtime = analysis
            .as_ref()
            .and_then(|a| a.skse.game_runtime.clone())
            .unwrap_or_default();
        let fomods: HashSet<String> = kb
            .fomod_all()
            .map_err(err)?
            .into_iter()
            .map(|(n, _)| n)
            .collect();
        // One pass over the downloads folder instead of one per candidate file.
        let downloads = crate::install::download_index(&s.profile.instance.downloads_dir);
        let mut caches: HashMap<i64, NexusCache> = kb
            .nexus_all(game)
            .map_err(err)?
            .into_iter()
            .map(|c| (c.mod_id, c))
            .collect();
        let mut out = Vec::new();
        for (id, idx) in nexus_mods(&s, game) {
            let cache = caches.remove(&id);
            for i in idx {
                let m = &s.profile.mods[i];
                let available = m.meta.update_available();
                let ignored = m.meta.update_ignored();
                if !all && !available {
                    continue;
                }
                let installed = installed_files(m, id);
                let files = cache.as_ref().and_then(files_of);
                let update::Replacements {
                    candidates: cands,
                    skipped,
                } = files
                    .as_ref()
                    .map(|f| update::replacements(f, &installed))
                    .unwrap_or_default();
                let log = cache.as_ref().map(changelog_of).unwrap_or_default();
                let excerpt =
                    update::changelog_between(&log, &m.meta.version, &m.meta.newest_version);
                let hints = update::hints(&excerpt);
                let (n_dlls, broken) = dlls.get(m.name.as_str()).copied().unwrap_or((0, 0));
                let fomod = fomods.contains(&m.name);
                let conf = cands.first().map_or(0.0, |c| c.confidence);
                let risk = update::risk(
                    &hints,
                    &m.meta.version,
                    &m.meta.newest_version,
                    n_dlls > 0,
                    fomod,
                    conf,
                );
                let fixes_skse = broken > 0
                    && (hints.skse
                        || hints
                            .game_versions
                            .iter()
                            .any(|v| runtime.starts_with(v.as_str()))
                        || n_dlls > 0);
                let info = cache.as_ref().and_then(|c| c.info.clone());
                let downloaded: Vec<Value> = cands
                    .iter()
                    .map(|c| c.file.file_id)
                    .chain(skipped.iter().map(|x| x.file.file_id))
                    .filter_map(|f| {
                        downloads
                            .get(&(id, f))
                            .map(|file| json!({ "fileId": f, "file": file }))
                    })
                    .collect();
                let installed_file = files.as_ref().and_then(|f| {
                    installed
                        .iter()
                        .find_map(|i| f.files.iter().find(|x| x.file_id == *i))
                        .cloned()
                });
                out.push(json!({
                    "index": i,
                    "name": m.name,
                    "enabled": m.origin.is_some(),
                    "modId": id,
                    "version": m.meta.shown_version(),
                    "newestVersion": m.meta.shown_newest_version(),
                    "updateAvailable": available,
                    "ignored": ignored,
                    "installedFiles": installed,
                    "installedFile": installed_file,
                    "installedFileRemoved": files.as_ref().is_some_and(|f| installed.iter().any(|i| !f.files.iter().any(|x| x.file_id == *i && x.is_current()))),
                    "candidates": cands,
                    "skipped": skipped.iter().map(|x| json!({
                        "fileId": x.file.file_id, "name": x.file.name, "why": x.why,
                        "version": if x.file.version.is_empty() { &x.file.mod_version } else { &x.file.version },
                    })).collect::<Vec<_>>(),
                    "changelog": excerpt,
                    "hints": hints,
                    "risk": match risk { Risk::Low => "low", Risk::Medium => "medium", Risk::High => "high" },
                    "fomod": fomod,
                    "skse": { "dlls": n_dlls, "broken": broken, "updateMayFix": fixes_skse, "gameRuntime": runtime },
                    "downloaded": downloaded,
                    "nexus": info.map(|i| json!({
                        "name": i["name"], "summary": i["summary"], "author": i["author"],
                        "updatedTimestamp": i["updatedTimestamp"], "available": i["available"], "status": i["status"],
                    })),
                    "checkedAt": cache.as_ref().and_then(|c| c.info_at),
                    "filesKnown": files.is_some(),
                    "url": nxm::mod_page_url(game, id),
                }));
            }
        }
        Ok(Json(json!({ "game": game, "mods": out })))
    })
}

/// Fetches a mod page (info, files, changelogs) into the knowledge base. Installed copies
/// get the data in `meta.ini` too: the update check skips pages stored recently.
fn fetch_page(handle: u32, game: &str, id: i64) -> napi::Result<()> {
    let c = client()?;
    let info = c.mod_info(game, id, true).map_err(err)?;
    let files = c.mod_files(game, id, true).map_err(err)?;
    let log = c.changelogs(game, id).unwrap_or_default();
    let t = now();
    let rows = [
        (
            id,
            NexusPart::Info,
            serde_json::to_value(&info).map_err(err)?,
        ),
        (
            id,
            NexusPart::Files,
            serde_json::to_value(&files).map_err(err)?,
        ),
        (
            id,
            NexusPart::Changelog,
            serde_json::to_value(&log).map_err(err)?,
        ),
    ];
    let first = session(handle)?;
    let guard = first.shared.serialize_edits()?;
    let s = session(handle)?;
    Knowledge::open(&s.profile.instance.data_dir())
        .map_err(err)?
        .set_nexus_many(game, &rows, t)
        .map_err(err)?;
    let installed = nexus_mods(&s, game).remove(&id).unwrap_or_default();
    if installed.is_empty() {
        return Ok(());
    }
    let names: Vec<&str> = installed
        .iter()
        .map(|&i| s.profile.mods[i].name.as_str())
        .collect();
    let fields = fields_from(&info, t);
    for name in &names {
        write_mod_fields(&s.profile.instance.mod_path(name), &fields).map_err(err)?;
    }
    reload_meta(handle, &s, &names)?;
    drop(guard);
    settle_versions(handle, game).map(|_| ())
}

fn stored_page(s: &Session, game: &str, id: i64) -> napi::Result<Option<NexusCache>> {
    Knowledge::open(&s.profile.instance.data_dir())
        .and_then(|kb| kb.nexus(game, id))
        .map_err(err)
}

fn page_json(game: &str, id: i64, cache: Option<NexusCache>) -> Json {
    Json(json!({
        "game": game,
        "modId": id,
        "url": nxm::mod_page_url(game, id),
        "cache": cache,
    }))
}

/// Nexus data of one mod (by list index): cached, or fresh from Nexus with `refresh`
/// (mod info, files, changelogs; written to `meta.ini` and the knowledge base).
#[napi(ts_return_type = "Promise<any>")]
pub fn nexus_mod(handle: u32, index: u32, refresh: bool) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        let game = game_of(&s)?;
        let m = s
            .profile
            .mods
            .get(index as usize)
            .ok_or_else(|| err("no such mod"))?;
        let id = m
            .meta
            .mod_id
            .ok_or_else(|| err(format!("{} has no Nexus id", m.name)))?;
        if refresh {
            fetch_page(handle, game, id)?;
        }
        Ok(page_json(game, id, stored_page(&s, game, id)?))
    })
}

/// Nexus data of a mod page, installed or not: `page` is its address or the mod id.
/// Fetched when it is not stored yet, or with `refresh`.
#[napi(ts_return_type = "Promise<any>")]
pub fn nexus_page(handle: u32, page: String, refresh: bool) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        let game = game_of(&s)?;
        let id = match page.trim().parse::<i64>() {
            Ok(id) if id > 0 => id,
            _ => {
                let (domain, id) = nxm::parse_mod_page_url(&page).map_err(err)?;
                if domain != game {
                    return Err(err(format!(
                        "this page is for another game ({domain}); only {game} pages can be read"
                    )));
                }
                id
            }
        };
        let mut stored = stored_page(&s, game, id)?;
        // An update check stores only the info of mods that are up to date.
        let complete = stored
            .as_ref()
            .is_some_and(|c| c.info.is_some() && c.files.is_some());
        if refresh || !complete {
            fetch_page(handle, game, id)?;
            stored = stored_page(&s, game, id)?;
        }
        Ok(page_json(game, id, stored))
    })
}

fn indices_names(s: &Session, indices: &[u32]) -> Vec<(usize, String)> {
    indices
        .iter()
        .filter_map(|&i| {
            let m = s.profile.mods.get(i as usize)?;
            (!m.is_separator).then(|| (i as usize, m.name.clone()))
        })
        .collect()
}

/// A mod without a Nexus id whose archive name carries one (PLAN Phase 9, AutoMeta).
fn nexus_id_guess(m: &striptease_index::ModRow) -> Option<striptease_nexus::meta::ArchiveName> {
    let repo = m.meta.repository.trim();
    if m.is_separator
        || m.meta.mod_id.is_some_and(|id| id > 0)
        || !(repo.is_empty() || repo.eq_ignore_ascii_case("nexus"))
    {
        return None;
    }
    striptease_nexus::meta::parse_archive_name(&m.meta.installation_file)
}

/// Mods without a Nexus id (`missing`) and those whose archive name gives one
/// (`candidates`: index, mod, file, modId, version), for filling them in.
#[napi(catch_unwind, ts_return_type = "any")]
pub fn nexus_id_candidates(handle: u32) -> napi::Result<Json> {
    let s = session(handle)?;
    let mut missing = 0;
    let mut candidates = Vec::new();
    for (i, m) in s.profile.mods.iter().enumerate() {
        if m.is_separator || m.meta.mod_id.is_some_and(|id| id > 0) {
            continue;
        }
        missing += 1;
        if let Some(a) = nexus_id_guess(m) {
            candidates.push(json!({
                "index": i,
                "mod": m.name,
                "file": file_name_only(&m.meta.installation_file),
                "modId": a.mod_id,
                "version": a.version,
            }));
        }
    }
    Ok(Json(
        json!({ "missing": missing, "candidates": candidates }),
    ))
}

fn file_name_only(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

/// Writes the Nexus id (and the version, where none is set) read from the archive names
/// of the mods into their `meta.ini`. Returns how many changed.
#[napi(ts_return_type = "Promise<number>")]
pub fn nexus_ids_fill(handle: u32, indices: Vec<u32>) -> AsyncTask<Job<u32>> {
    Job::new(move || {
        let first = session(handle)?;
        let _guard = first.shared.serialize_edits()?;
        let s = session(handle)?;
        let mut names = Vec::new();
        for (i, name) in indices_names(&s, &indices) {
            let Some(a) = nexus_id_guess(&s.profile.mods[i]) else {
                continue;
            };
            striptease_nexus::meta::write_mod_identity(
                &s.profile.instance.mod_path(&name),
                a.mod_id,
                &a.version,
            )
            .map_err(err)?;
            names.push(name);
        }
        let refs: Vec<&str> = names.iter().map(String::as_str).collect();
        if !refs.is_empty() {
            reload_meta(handle, &s, &refs)?;
        }
        Ok(names.len() as u32)
    })
}

/// Sets the web page of a mod from outside Nexus (`url` in `meta.ini`); empty clears it.
/// Only `http(s)` addresses are accepted.
#[napi(ts_return_type = "Promise<void>")]
pub fn set_mod_source_url(handle: u32, index: u32, url: String) -> AsyncTask<Job<()>> {
    Job::new(move || {
        let url = url.trim().to_string();
        if !url.is_empty() && !(url.starts_with("https://") || url.starts_with("http://")) {
            return Err(err("the address must start with https:// or http://"));
        }
        let first = session(handle)?;
        let _guard = first.shared.serialize_edits()?;
        let s = session(handle)?;
        let names = indices_names(&s, &[index]);
        let Some((_, name)) = names.into_iter().next() else {
            return Err(err("not a mod"));
        };
        write_mod_fields(
            &s.profile.instance.mod_path(&name),
            &ModNexusFields {
                url: Some(url),
                ..Default::default()
            },
        )
        .map_err(err)?;
        reload_meta(handle, &s, &[name.as_str()])?;
        Ok(())
    })
}

/// The mods whose web page (`url` in `meta.ini`) is a GitHub repository, with its owner and name.
fn github_mods(s: &Session) -> impl Iterator<Item = (&striptease_index::ModRow, (String, String))> {
    s.profile
        .mods
        .iter()
        .filter(|m| !m.is_separator)
        .filter_map(|m| Some((m, striptease_nexus::github::parse_repo(&m.meta.url)?)))
}

/// How many mods `githubCheckUpdates` would check (no request).
#[napi(catch_unwind)]
pub fn github_mod_count(handle: u32) -> napi::Result<u32> {
    Ok(github_mods(&*session(handle)?).count() as u32)
}

/// Checks the mods whose web page (`url` in `meta.ini`) is a GitHub repository for a newer
/// release (PLAN Phase 9, own source URL). No login; the newest release tag goes to
/// `newestVersion`, so the mod shows up with the other updates. Returns
/// `{ repos, checked, updates: [{ mod, version, newest, url }], errors }`.
#[napi(ts_return_type = "Promise<any>")]
pub fn github_check_updates(handle: u32) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let first = session(handle)?;
        let _guard = first.shared.serialize_edits()?;
        let s = session(handle)?;
        let cfg = ClientConfig::default();
        let mut repos = 0;
        let mut touched = Vec::new();
        let mut updates = Vec::new();
        let mut errors = Vec::new();
        // Mods of one repository share a single request.
        let mut cache: HashMap<
            (String, String),
            Result<Option<striptease_nexus::github::Release>, String>,
        > = HashMap::new();
        for (m, repo) in github_mods(&s) {
            repos += 1;
            let answer = cache.entry(repo.clone()).or_insert_with(|| {
                striptease_nexus::github::latest_release(&cfg, &repo.0, &repo.1)
            });
            match answer {
                Ok(Some(rel)) => {
                    write_mod_fields(
                        &s.profile.instance.mod_path(&m.name),
                        &ModNexusFields {
                            newest_version: Some(rel.version()),
                            last_query: Some(striptease_nexus::meta::iso_time(now())),
                            ..Default::default()
                        },
                    )
                    .map_err(err)?;
                    touched.push(m.name.clone());
                    if striptease_core::version::is_newer(&rel.version(), &m.meta.version) {
                        updates.push(json!({
                            "mod": m.name,
                            "version": m.meta.shown_version(),
                            "newest": rel.version(),
                            "url": rel.html_url,
                        }));
                    }
                }
                Ok(None) => {
                    errors.push(json!({ "mod": m.name, "error": "the repository has no release" }));
                }
                Err(e) => errors.push(json!({ "mod": m.name, "error": e })),
            }
        }
        if !touched.is_empty() {
            let refs: Vec<&str> = touched.iter().map(String::as_str).collect();
            reload_meta(handle, &s, &refs)?;
        }
        Ok(Json(json!({
            "repos": repos,
            "checked": touched.len(),
            "updates": updates,
            "errors": errors,
        })))
    })
}

/// Ignores the current Nexus version of the mods (`ignore`), or resets that.
#[napi(ts_return_type = "Promise<number>")]
pub fn nexus_ignore_update(handle: u32, indices: Vec<u32>, ignore: bool) -> AsyncTask<Job<u32>> {
    Job::new(move || {
        let first = session(handle)?;
        let _guard = first.shared.serialize_edits()?;
        let s = session(handle)?;
        let mut names = Vec::new();
        for (i, name) in indices_names(&s, &indices) {
            let m = &s.profile.mods[i];
            let value = if ignore {
                m.meta.newest_version.clone()
            } else {
                String::new()
            };
            if ignore && value.is_empty() {
                continue;
            }
            write_mod_fields(
                &s.profile.instance.mod_path(&name),
                &ModNexusFields {
                    ignored_version: Some(value),
                    ..Default::default()
                },
            )
            .map_err(err)?;
            names.push(name);
        }
        let refs: Vec<&str> = names.iter().map(String::as_str).collect();
        if !refs.is_empty() {
            reload_meta(handle, &s, &refs)?;
        }
        Ok(names.len() as u32)
    })
}

/// Sets the installed version of a mod (`version` in `meta.ini`) by hand, for mods whose
/// author left a wrong version on Nexus or in the archive.
#[napi(ts_return_type = "Promise<void>")]
pub fn set_mod_version(handle: u32, index: u32, version: String) -> AsyncTask<Job<()>> {
    Job::new(move || {
        let version = version.trim().to_string();
        // Without an installed version no update would ever be found again.
        if version.is_empty() {
            return Err(err("the version must not be empty"));
        }
        let names = indices_names(&*session(handle)?, &[index]);
        let Some((_, name)) = names.into_iter().next() else {
            return Err(err("not a mod"));
        };
        store_version(handle, &name, &version)
    })
}

/// Writes `version` as the installed version of a mod.
pub(crate) fn store_version(handle: u32, name: &str, version: &str) -> napi::Result<()> {
    let first = session(handle)?;
    let _guard = first.shared.serialize_edits()?;
    let s = session(handle)?;
    let m = s
        .profile
        .mods
        .iter()
        .find(|m| m.name == name)
        .ok_or_else(|| err(format!("there is no mod named '{name}'")))?;
    // Keep MO2's scheme letter if the version did not change.
    if version == m.meta.shown_version() {
        return Ok(());
    }
    write_mod_fields(
        &s.profile.instance.mod_path(name),
        &ModNexusFields {
            version: Some(version.to_string()),
            ..Default::default()
        },
    )
    .map_err(err)?;
    reload_meta(handle, &s, &[name])?;
    Ok(())
}

/// Version correction: sets the installed version from the Nexus file the mod was
/// installed from (cached file list), where it differs.
#[napi(ts_return_type = "Promise<any>")]
pub fn nexus_fix_versions(handle: u32, indices: Vec<u32>) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let first = session(handle)?;
        let _guard = first.shared.serialize_edits()?;
        let s = session(handle)?;
        let game = game_of(&s)?;
        let kb = Knowledge::open(&s.profile.instance.data_dir()).map_err(err)?;
        let mut changed = Vec::new();
        let mut unknown = Vec::new();
        for (i, name) in indices_names(&s, &indices) {
            let m = &s.profile.mods[i];
            let Some(id) = m.meta.mod_id else { continue };
            let files = kb.nexus(game, id).map_err(err)?.as_ref().and_then(files_of);
            let file = files.as_ref().and_then(|f| {
                m.meta
                    .installed_files
                    .iter()
                    .find_map(|x| f.files.iter().find(|y| y.file_id == x.file_id))
            });
            let version = file
                .map(|f| {
                    if f.version.is_empty() {
                        f.mod_version.clone()
                    } else {
                        f.version.clone()
                    }
                })
                .filter(|v| !v.is_empty());
            match version {
                Some(v) if v != m.meta.shown_version() => {
                    write_mod_fields(
                        &s.profile.instance.mod_path(&name),
                        &ModNexusFields {
                            version: Some(v.clone()),
                            ..Default::default()
                        },
                    )
                    .map_err(err)?;
                    changed.push(json!({ "mod": name, "from": m.meta.shown_version(), "to": v }));
                }
                Some(_) => {}
                None => unknown.push(name),
            }
        }
        drop(kb);
        let names: Vec<String> = changed
            .iter()
            .filter_map(|c| c["mod"].as_str().map(str::to_string))
            .collect();
        let refs: Vec<&str> = names.iter().map(String::as_str).collect();
        if !refs.is_empty() {
            reload_meta(handle, &s, &refs)?;
        }
        Ok(Json(json!({ "changed": changed, "unknown": unknown })))
    })
}

/// Endorses (or abstains from) a mod on Nexus; only on the user's click.
#[napi(ts_return_type = "Promise<string>")]
pub fn nexus_endorse(handle: u32, index: u32, endorse: bool) -> AsyncTask<Job<String>> {
    Job::new(move || {
        let s = session(handle)?;
        let game = game_of(&s)?;
        let m = s
            .profile
            .mods
            .get(index as usize)
            .ok_or_else(|| err("no such mod"))?;
        let id = m
            .meta
            .mod_id
            .ok_or_else(|| err("the mod has no Nexus id"))?;
        let name = m.name.clone();
        let status = client()?
            .endorse(game, id, m.meta.shown_version(), endorse)
            .map_err(err)?;
        let v = endorsed_value(&status).or(if endorse { Some("1") } else { Some("3") });
        write_mod_fields(
            &s.profile.instance.mod_path(&name),
            &ModNexusFields {
                endorsed: v,
                ..Default::default()
            },
        )
        .map_err(err)?;
        let _guard = s.shared.serialize_edits()?;
        let cur = session(handle)?;
        reload_meta(handle, &cur, &[name.as_str()])?;
        Ok(status)
    })
}

/// The user's endorsements for this instance's game: Nexus mod id → `Endorsed` or
/// `Abstained`.
#[napi(ts_return_type = "Promise<Record<number, string>>")]
pub fn nexus_endorsements(handle: u32) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        let game = game_of(&s)?;
        let list = client()?.endorsements().map_err(err)?;
        let map: serde_json::Map<String, Value> = list
            .into_iter()
            .filter(|e| e.domain_name.eq_ignore_ascii_case(game))
            .map(|e| (e.mod_id.to_string(), Value::String(e.status)))
            .collect();
        Ok(Json(Value::Object(map)))
    })
}

/// Endorses (or abstains from) a Nexus mod by its id, also for downloads and tools that
/// are not in the mod list; the mods of the list that come from it get the new state in
/// `meta.ini`. Only on the user's click.
#[napi(ts_return_type = "Promise<string>")]
pub fn nexus_endorse_id(handle: u32, mod_id: i64, endorse: bool) -> AsyncTask<Job<String>> {
    Job::new(move || {
        let s = session(handle)?;
        let game = game_of(&s)?;
        let c = client()?;
        let names: Vec<String> = nexus_mods(&s, game)
            .get(&mod_id)
            .map(|ix| ix.iter().map(|&i| s.profile.mods[i].name.clone()).collect())
            .unwrap_or_default();
        let version = names
            .first()
            .and_then(|n| s.profile.mods.iter().find(|m| &m.name == n))
            .map(|m| m.meta.shown_version().to_string())
            .filter(|v| !v.is_empty());
        let version = match version {
            Some(v) => v,
            None => c.mod_info(game, mod_id, true).map_err(err)?.version,
        };
        let status = c.endorse(game, mod_id, &version, endorse).map_err(err)?;
        if !names.is_empty() {
            let v = endorsed_value(&status).or(if endorse { Some("1") } else { Some("3") });
            for n in &names {
                write_mod_fields(
                    &s.profile.instance.mod_path(n),
                    &ModNexusFields {
                        endorsed: v,
                        ..Default::default()
                    },
                )
                .map_err(err)?;
            }
            let _guard = s.shared.serialize_edits()?;
            let cur = session(handle)?;
            let refs: Vec<&str> = names.iter().map(String::as_str).collect();
            reload_meta(handle, &cur, &refs)?;
        }
        Ok(status)
    })
}

// ----- download queue ---------------------------------------------------------------------

#[napi(catch_unwind, ts_return_type = "any")]
pub fn download_queue() -> napi::Result<Json> {
    let m = manager()?;
    Ok(Json(json!({ "seq": m.seq(), "items": m.list() })))
}

fn queue_file(
    dir: &Path,
    game: &str,
    mod_id: i64,
    file_id: i64,
    nxm: Option<(String, i64)>,
    purpose: &str,
) -> napi::Result<u64> {
    if mod_id <= 0 || file_id <= 0 {
        return Err(err("invalid Nexus mod or file id"));
    }
    Ok(manager()?.add(NewDownload {
        dir: dir.to_path_buf(),
        game: game.to_string(),
        info: DownloadInfo {
            mod_id,
            file_id,
            ..Default::default()
        },
        nxm,
        purpose: purpose.to_string(),
        page_url: nxm::file_page_url(game, mod_id, file_id),
        listed_name: None,
    }))
}

/// Queues a Nexus file for the session's downloads folder. Returns the item id.
#[napi(catch_unwind)]
pub fn download_add(handle: u32, mod_id: i64, file_id: i64, purpose: String) -> napi::Result<u32> {
    let s = session(handle)?;
    let game = game_of(&s)?;
    queue_file(
        &s.profile.instance.downloads_dir,
        game,
        mod_id,
        file_id,
        None,
        &purpose,
    )
    .map(|id| id as u32)
}

/// Queues the newest main file of a tool (SSEEdit, DynDOLOD) or of a tool's resource mod
/// (e.g. DynDOLOD Resources SE). Without Premium the item waits for a click on "Mod
/// Manager Download" on its page.
#[napi(ts_return_type = "Promise<number>")]
pub fn tool_nexus_download(handle: u32, mod_id: i64) -> AsyncTask<Job<u32>> {
    Job::new(move || {
        use striptease_tools::catalog::{NEXUS_TOOLS, RESOURCES};
        let tool = NEXUS_TOOLS.iter().any(|(_, m)| *m == mod_id);
        if !tool && !RESOURCES.iter().any(|r| r.mod_id == mod_id) {
            return Err(err(format!(
                "{mod_id} is not a known tool or tool resource"
            )));
        }
        let s = session(handle)?;
        let game = game_of(&s)?;
        let files = client()?.mod_files(game, mod_id, true).map_err(err)?;
        let main = files
            .files
            .iter()
            .filter(|f| f.category_id == striptease_nexus::api::category::MAIN)
            .max_by_key(|f| (f.is_primary, f.uploaded_timestamp))
            .ok_or_else(|| err("the mod has no main file on Nexus"))?;
        queue_file(
            &s.profile.instance.downloads_dir,
            game,
            mod_id,
            main.file_id,
            None,
            if tool { "tool" } else { "tool-resource" },
        )
        .map(|id| id as u32)
    })
}

#[napi(catch_unwind)]
pub fn download_pause(id: u32) -> napi::Result<()> {
    manager()?.pause(id as u64).map_err(err)
}

#[napi(catch_unwind)]
pub fn download_resume(id: u32) -> napi::Result<()> {
    manager()?.resume(id as u64).map_err(err)
}

#[napi(catch_unwind)]
pub fn download_cancel(id: u32) -> napi::Result<()> {
    manager()?.cancel(id as u64).map_err(err)
}

#[napi(catch_unwind)]
pub fn download_clear(ids: Option<Vec<u32>>) -> napi::Result<()> {
    let ids: Option<Vec<u64>> = ids.map(|v| v.into_iter().map(u64::from).collect());
    manager()?.clear_finished(ids.as_deref());
    Ok(())
}

/// Waits until a queued download is finished, paused or waiting for an NXM click.
#[napi(ts_return_type = "Promise<any>")]
pub fn download_wait(id: u32, timeout_ms: u32) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let m = manager()?;
        let v = m.wait(
            id as u64,
            Duration::from_millis(timeout_ms.min(600_000) as u64),
        );
        Ok(Json(serde_json::to_value(v).map_err(err)?))
    })
}

/// Handles an `nxm://` link: queues the file for the session's downloads folder with
/// the link's key.
#[napi(catch_unwind, ts_return_type = "any")]
pub fn nxm_handle(handle: u32, url: String) -> napi::Result<Json> {
    let link = NxmLink::parse(&url).map_err(err)?;
    if game_domain(&link.game) != Some("skyrimspecialedition") {
        return Err(err(format!(
            "the link is for another game ({}); only Skyrim Special Edition is supported",
            link.game
        )));
    }
    let auth = link.auth(now()).map(|(k, e)| (k.to_string(), e));
    if link.key.is_some() && auth.is_none() {
        return Err(err(
            "the link expired; click \"Mod Manager Download\" on the Nexus page again",
        ));
    }
    let s = session(handle)?;
    let dir = s.profile.instance.downloads_dir.clone();
    let id = queue_file(&dir, &link.game, link.mod_id, link.file_id, auth, "nxm")?;
    Ok(Json(json!({
        "id": id,
        "modId": link.mod_id,
        "fileId": link.file_id,
        "game": link.game,
    })))
}

#[napi(catch_unwind, ts_return_type = "any")]
pub fn nxm_status(command: Vec<String>) -> napi::Result<Json> {
    Ok(Json(
        serde_json::to_value(nxm::status(&command)).map_err(err)?,
    ))
}

/// Registers the app as the handler of `nxm://` links (only on the user's click).
/// Returns the previous handler so it can be restored.
#[napi(catch_unwind)]
pub fn nxm_register(command: Vec<String>) -> napi::Result<Option<String>> {
    nxm::register(&command).map_err(err)
}

#[napi(catch_unwind)]
pub fn nxm_unregister(previous: Option<String>) -> napi::Result<()> {
    nxm::unregister(previous.as_deref()).map_err(err)
}

/// Downloads the installed files of mods again (Nexus Premium; free accounts get items
/// that wait for an NXM click). File ids come from `meta.ini` `[installedFiles]`; files
/// that are gone from Nexus are skipped and reported.
#[napi(ts_return_type = "Promise<any>")]
pub fn redownload(handle: u32, indices: Vec<u32>) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        let game = game_of(&s)?;
        let c = client()?;
        let dir = s.profile.instance.downloads_dir.clone();
        let data_dir = s.profile.instance.data_dir();
        let mut kb = Knowledge::open(&data_dir).map_err(err)?;
        let mut queued = Vec::new();
        let mut skipped = Vec::new();
        let mut lists: HashMap<i64, Option<FileList>> = HashMap::new();
        for (i, name) in indices_names(&s, &indices) {
            let m = &s.profile.mods[i];
            if m.meta.installed_files.is_empty() {
                skipped
                    .push(json!({ "mod": name, "reason": "no Nexus file recorded in meta.ini" }));
                continue;
            }
            for f in &m.meta.installed_files {
                let list = match lists.get(&f.mod_id) {
                    Some(l) => l.clone(),
                    None => {
                        let l = match c.mod_files(game, f.mod_id, true) {
                            Ok(l) => {
                                let _ = kb.set_nexus(
                                    game,
                                    f.mod_id,
                                    NexusPart::Files,
                                    &serde_json::to_value(&l).unwrap_or(Value::Null),
                                    now(),
                                );
                                Some(l)
                            }
                            Err(NexusError::NotFound) => None,
                            Err(e) => return Err(err(e)),
                        };
                        lists.insert(f.mod_id, l.clone());
                        l
                    }
                };
                let entry = list
                    .as_ref()
                    .and_then(|l| l.files.iter().find(|x| x.file_id == f.file_id));
                match entry {
                    Some(e) if e.category_id != striptease_nexus::api::category::DELETED => {
                        let id = queue_file(&dir, game, f.mod_id, f.file_id, None, "redownload")?;
                        queued.push(json!({ "mod": name, "fileId": f.file_id, "file": e.file_name, "id": id }));
                    }
                    _ => skipped.push(json!({
                        "mod": name,
                        "fileId": f.file_id,
                        "reason": "the file was deleted from Nexus",
                    })),
                }
            }
        }
        Ok(Json(json!({
            "queued": queued,
            "skipped": skipped,
            "premium": is_premium(),
        })))
    })
}

// ----- downloads list: tags, hide, delete ---------------------------------------------------

fn data_dir_of(s: &Session) -> PathBuf {
    s.profile.instance.data_dir()
}

/// Tags of the instance and whether MO2 Improved's tags can be imported.
#[napi(catch_unwind, ts_return_type = "any")]
pub fn download_tags(handle: u32) -> napi::Result<Json> {
    let s = session(handle)?;
    let dd = data_dir_of(&s);
    let store = TagStore::open(&dd);
    let offer = TagStore::import_offer(&dd, &s.profile.instance.root);
    // Which separator each link points to now (by its id).
    let links: Vec<Value> = store
        .iter()
        .filter(|t| !t.link_uid.is_empty())
        .map(|t| {
            let sep = t.separator_in(separator_dirs(&s));
            json!({ "tag": t.id, "separator": sep, "name": sep.map(|i| s.profile.mods[i].name.trim_end_matches("_separator").to_string()) })
        })
        .collect();
    let separators: Vec<Value> = s
        .profile
        .mods
        .iter()
        .enumerate()
        .filter(|(_, m)| m.is_separator)
        .map(|(i, m)| json!({ "index": i, "name": m.name.trim_end_matches("_separator") }))
        .collect();
    Ok(Json(json!({
        "tags": store.iter().collect::<Vec<_>>(),
        "importOffer": offer,
        "links": links,
        "separators": separators,
    })))
}

/// (list index, folder) of every separator, to resolve a tag's separator link.
fn separator_dirs(s: &Session) -> impl Iterator<Item = (usize, PathBuf)> + '_ {
    s.profile
        .mods
        .iter()
        .enumerate()
        .filter(|(_, m)| m.is_separator)
        .map(|(i, m)| (i, s.profile.instance.mod_path(&m.name)))
}

/// Adds or changes a tag (JSON in the stored shape). Returns its id.
#[napi(catch_unwind)]
pub fn download_tag_save(
    handle: u32,
    #[napi(ts_arg_type = "unknown")] mut tag: Value,
) -> napi::Result<String> {
    let s = session(handle)?;
    // New tags come without an id.
    if let Some(o) = tag.as_object_mut() {
        o.entry("id").or_insert_with(|| json!(""));
    }
    let t: Tag = serde_json::from_value(tag).map_err(err)?;
    if t.name.trim().is_empty() {
        return Err(err("a tag needs a name"));
    }
    if !t.color.is_empty()
        && !(t.color.len() == 7
            && t.color.starts_with('#')
            && t.color[1..].chars().all(|c| c.is_ascii_hexdigit()))
    {
        return Err(err("colors are #rrggbb"));
    }
    TagStore::open(&data_dir_of(&s)).save_tag(t).map_err(err)
}

#[napi(catch_unwind)]
pub fn download_tag_remove(handle: u32, id: String) -> napi::Result<()> {
    let s = session(handle)?;
    TagStore::open(&data_dir_of(&s))
        .delete_tag(&id)
        .map_err(err)
}

#[napi(catch_unwind)]
pub fn download_tags_set(
    handle: u32,
    files: Vec<String>,
    tag: String,
    on: bool,
) -> napi::Result<()> {
    let s = session(handle)?;
    TagStore::open(&data_dir_of(&s))
        .assign(&files, &tag, on)
        .map_err(err)
}

/// Links a tag to a separator (list index), or removes the link (`None`). The separator
/// gets a stable id in its `meta.ini` (needs write access).
#[napi(catch_unwind)]
pub fn download_tag_link(
    handle: u32,
    tag: String,
    separator: Option<u32>,
    position: String,
) -> napi::Result<()> {
    let s = session(handle)?;
    let mut store = TagStore::open(&data_dir_of(&s));
    let target = match separator {
        Some(i) => {
            check_writable(&s)?;
            let m = s
                .profile
                .mods
                .get(i as usize)
                .filter(|m| m.is_separator)
                .ok_or_else(|| err("not a separator"))?;
            Some((
                s.profile.instance.mod_path(&m.name),
                m.name.trim_end_matches("_separator").to_string(),
            ))
        }
        None => None,
    };
    store
        .link(
            &tag,
            target
                .as_ref()
                .map(|(dir, name)| (dir.as_path(), name.as_str())),
            &position,
        )
        .map_err(err)
}

/// Takes over MO2 Improved's download tags (`accept`), or declines the offer for good
/// (an empty tag file of our own is written). Their file is only read.
#[napi(catch_unwind)]
pub fn download_tags_import(handle: u32, accept: bool) -> napi::Result<u32> {
    let s = session(handle)?;
    TagStore::import_mo2_improved(&data_dir_of(&s), &s.profile.instance.root, accept)
        .map(|taken| taken as u32)
        .map_err(err)
}

/// Where a download goes when installed: its tags' separator link (`into` for the
/// bottom, `target` for the top of the block) and whether to enable it.
#[napi(
    catch_unwind,
    ts_return_type = "{ into?: number; target?: number; enable: boolean; tag?: string }"
)]
pub fn download_install_target(handle: u32, file: String) -> napi::Result<Json> {
    let s = session(handle)?;
    let store = TagStore::open(&data_dir_of(&s));
    let own = store.of(&file);
    let enable = own.iter().any(|t| t.enable);
    for t in own.iter().filter(|t| !t.link_uid.is_empty()) {
        let Some(i) = t.separator_in(separator_dirs(&s)) else {
            continue;
        };
        return Ok(Json(if t.position == "top" {
            json!({ "target": i + 1, "enable": enable, "tag": t.name })
        } else {
            json!({ "into": i, "enable": enable, "tag": t.name })
        }));
    }
    Ok(Json(json!({ "enable": enable })))
}

/// Hides downloads (MO2's `removed` flag in the `.meta`) or shows them again.
#[napi(catch_unwind)]
pub fn downloads_hide(handle: u32, files: Vec<String>, hidden: bool) -> napi::Result<u32> {
    let s = session(handle)?;
    let dir = &s.profile.instance.downloads_dir;
    let mut n = 0;
    for f in &files {
        let p = safe_child(dir, f).map_err(err)?;
        if p.is_file() {
            set_download_hidden(&p, hidden).map_err(err)?;
            n += 1;
        }
    }
    Ok(n)
}

/// A file directly inside `dir` (no folders, no `..`).
/// Plain `String` errors keep `napi::Error` out of the unit tests' binary.
fn safe_child(dir: &Path, file: &str) -> Result<PathBuf, String> {
    if file.is_empty() || file.contains(['/', '\\']) || file == ".." || file == "." {
        return Err(format!("not a file name: {file}"));
    }
    Ok(dir.join(file))
}

/// Moves downloads (and their `.meta`) to the system trash. Protected downloads are
/// always kept, FOMOD archives unless `include_fomod` (they are needed to review and
/// reconstruct installer choices).
#[napi(ts_return_type = "Promise<any>")]
pub fn downloads_delete(
    handle: u32,
    files: Vec<String>,
    include_fomod: bool,
) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        let dir = s.profile.instance.downloads_dir.clone();
        let dd = data_dir_of(&s);
        let store = TagStore::open(&dd);
        let kinds = KindCache::load(&dd);
        let mut deleted = Vec::new();
        let mut skipped = Vec::new();
        let mut targets: Vec<PathBuf> = Vec::new();
        for f in &files {
            let p = safe_child(&dir, f).map_err(err)?;
            if !p.is_file() || !is_archive(&p) {
                skipped.push(json!({ "file": f, "reason": "not found" }));
                continue;
            }
            if store.is_protected(f) {
                skipped.push(json!({ "file": f, "reason": "protected by a tag" }));
                continue;
            }
            let fomod = kinds.get(&p) == Some("fomod");
            if fomod && !include_fomod {
                skipped.push(
                    json!({ "file": f, "reason": "FOMOD archive (kept for installer choices)" }),
                );
                continue;
            }
            targets.push(p.clone());
            let meta = striptease_installer::download::meta_path(&p);
            if meta.is_file() {
                targets.push(meta);
            }
            deleted.push(f.clone());
        }
        if !targets.is_empty() {
            trash::delete_all(&targets)
                .map_err(|e| err(format!("moving to the trash failed: {e}")))?;
        }
        Ok(Json(json!({ "deleted": deleted, "skipped": skipped })))
    })
}

/// Downloads a cleanup would delete: installed ones (a mod of this profile came from
/// it, or MO2 marked it installed) that are neither protected nor FOMOD archives.
/// With `removed_only`, only those whose mod is gone: marked installed, but no mod of
/// the profile lists them as its installation file any more.
#[napi(ts_return_type = "Promise<any>")]
pub fn downloads_cleanup_preview(handle: u32, removed_only: bool) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        let dir = s.profile.instance.downloads_dir.clone();
        let dd = data_dir_of(&s);
        let store = TagStore::open(&dd);
        let kinds = KindCache::load(&dd);
        let installed: HashSet<String> = s
            .profile
            .mods
            .iter()
            .filter(|m| !m.meta.installation_file.is_empty())
            .map(|m| {
                m.meta
                    .installation_file
                    .rsplit(['/', '\\'])
                    .next()
                    .unwrap_or_default()
                    .to_lowercase()
            })
            .collect();
        let mut files = Vec::new();
        let mut kept = Vec::new();
        let mut bytes = 0u64;
        if let Ok(rd) = fs::read_dir(&dir) {
            for e in rd.flatten() {
                let p = e.path();
                if !is_archive(&p) || !p.is_file() {
                    continue;
                }
                let name = e.file_name().to_string_lossy().into_owned();
                let meta = DownloadMeta::read(&p).unwrap_or_default();
                let has_mod = installed.contains(&name.to_lowercase());
                let wanted = if removed_only {
                    meta.installed && !has_mod
                } else {
                    has_mod || meta.installed
                };
                if !wanted {
                    continue;
                }
                if store.is_protected(&name) {
                    kept.push(json!({ "file": name, "reason": "protected" }));
                } else if kinds.get(&p) == Some("fomod") {
                    kept.push(json!({ "file": name, "reason": "fomod" }));
                } else {
                    bytes += e.metadata().map(|m| m.len()).unwrap_or(0);
                    files.push(name);
                }
            }
        }
        files.sort();
        Ok(Json(
            json!({ "files": files, "kept": kept, "bytes": bytes }),
        ))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn child_names_only() {
        let d = Path::new("/tmp/downloads");
        assert!(safe_child(d, "a.7z").is_ok());
        for bad in ["", "..", "../a.7z", "x/a.7z", "x\\a.7z"] {
            assert!(safe_child(d, bad).is_err(), "{bad}");
        }
    }
}
