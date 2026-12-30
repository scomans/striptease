//! Tool adapters (PLAN Phase 7): detection, tool runs with their own overlay upper
//! folder, result evaluation and applying, reverting, built-in actions (ESL flag, Auto
//! BSA), real record conflicts, record differences (Mutagen helper or subrecords) and
//! SKSE/crash logs.
//!
//! The utility process starts the program itself (`striptease-launch tool … --upper
//! <run>/upper`); this module prepares the run and evaluates it afterwards.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use napi::bindgen_prelude::AsyncTask;
use napi_derive::napi;
use serde_json::{Value, json};
use striptease_core::EntryState;
use striptease_core::lock;
use striptease_core::modlist::ModEntry;
use striptease_game::GameVariant;
use striptease_index::LoadedProfile;
use striptease_tools::catalog::{self, Automation, OutputPolicy};
use striptease_tools::command::{self, Context, Game};
use striptease_tools::detect::{self, DetectedTool, ExeInput, ToolSource};
use striptease_tools::records::{self, FormKey, PluginFile};
use striptease_tools::run::{self, Destinations, Provider, RunDir, RunRecord, RunStatus};
use striptease_tools::{Params, lodlite, logs, setup, sidecar};

use crate::edit::{EditResult, check_writable, commit, result};
use crate::{Job, Json, Session, err, session};

fn terr(e: striptease_tools::Error) -> napi::Error {
    err(e)
}

// ----- detection ------------------------------------------------------------------------

/// The Run page entries, read from `ModOrganizer.ini` again: entries added since the
/// instance was opened (an installed tool, MO2's own edits) count right away.
fn exe_inputs(p: &LoadedProfile) -> Vec<ExeInput> {
    let fresh = striptease_core::Instance::open(&p.instance.root).ok();
    let inst = fresh.as_ref().unwrap_or(&p.instance);
    let outputs = crate::manage::custom_overwrites(inst, &p.profile);
    inst.executables
        .iter()
        .map(|e| {
            let binary = PathBuf::from(e.binary.to_string_lossy().replace('\\', "/"));
            ExeInput {
                title: e.title.clone(),
                virtual_binary: striptease_index::virtual_path(inst, &p.tree, &binary),
                binary,
                arguments: e.arguments.clone(),
                working_directory: e.working_directory.clone(),
                steam_app_id: e.steam_app_id.clone(),
                output_mod_path: outputs
                    .iter()
                    .find(|(t, _)| t == &e.title)
                    .map(|(_, m)| inst.mod_path(m)),
            }
        })
        .collect()
}

fn data_dir(p: &LoadedProfile) -> PathBuf {
    striptease_core::fsutil::join_case_insensitive(&p.instance.game_path, "Data")
}

fn detected(p: &LoadedProfile) -> Vec<DetectedTool> {
    detect::detect(&exe_inputs(p), Some(&p.tree), &data_dir(p))
}

/// Known tools (catalog with automation levels) and the installed ones.
#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn tools_list(handle: u32) -> napi::Result<Json> {
    let s = session(handle)?;
    let installed = detected(&s.profile);
    // Resource mods a tool needs, and whether a mod of the list comes from them.
    let resources: Vec<Value> = catalog::RESOURCES
        .iter()
        .map(|r| {
            let m = s
                .profile
                .mods
                .iter()
                .find(|m| !m.is_separator && m.meta.mod_id == Some(r.mod_id));
            json!({
                "def": r,
                "mod": m.map(|m| m.name.clone()),
            })
        })
        .collect();
    Ok(Json(json!({
        "catalog": catalog::TOOLS,
        "installed": installed,
        "resources": resources,
        "nexusTools": catalog::NEXUS_TOOLS.iter().map(|(t, m)| json!({ "tool": t, "modId": m })).collect::<Vec<_>>(),
        "toolsDir": setup::tools_dir(&s.profile.instance.base_dir),
        "recordsHelper": helper_path().map(|p| p.to_string_lossy().into_owned()),
    })))
}

/// Tools that enabled mods bring along (BodySlide, Pandora, Nemesis, …) and that are not
/// on the Run page yet: `[{ title, binary, arguments, mod }]`. `binary` is the file in the
/// mod's folder, as MO2 stores it.
#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn mod_programs(handle: u32) -> napi::Result<Json> {
    let s = session(handle)?;
    let p = &s.profile;
    let g = game(crate::variant(&p.instance));
    let list: Vec<Value> = detected(p)
        .iter()
        .filter(|d| d.via.is_none())
        .filter_map(|d| {
            let ToolSource::Mod { r#mod, .. } = &d.source else {
                return None;
            };
            let binary = real_binary(p, d);
            Some(json!({
                "title": binary.file_stem()?.to_string_lossy(),
                "binary": binary,
                "arguments": command::run_arguments(d.id, &binary, g),
                "mod": r#mod,
            }))
        })
        .collect();
    Ok(Json(json!(list)))
}

/// What a downloaded tool archive holds and where it would be installed.
#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn tool_archive_inspect(handle: u32, file: String) -> napi::Result<Json> {
    let s = session(handle)?;
    let ar = striptease_installer::Archive::open(&file).map_err(err)?;
    let plan =
        setup::inspect(&ar, &setup::tools_dir(&s.profile.instance.base_dir)).map_err(terr)?;
    Ok(Json(serde_json::to_value(plan).map_err(err)?))
}

/// Installs a tool from its archive into the instance's tools folder. Returns the
/// programs with their paths (the caller adds them to the Run page).
#[napi(ts_return_type = "Promise<unknown>")]
pub fn tool_archive_install(handle: u32, file: String) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        let dir = setup::tools_dir(&s.profile.instance.base_dir);
        let ar = striptease_installer::Archive::open(&file).map_err(err)?;
        let plan = setup::inspect(&ar, &dir).map_err(terr)?;
        let programs = setup::install(&ar, &plan, &dir).map_err(terr)?;
        crate::install::mark_tool_download(&s, Path::new(&file));
        let g = game(crate::variant(&s.profile.instance));
        let programs: Vec<_> = programs
            .iter()
            .map(|p| {
                json!({
                    "id": p.id,
                    "name": p.name,
                    "binary": p.binary,
                    "arguments": command::run_arguments(p.id, &p.binary, g),
                })
            })
            .collect();
        Ok(Json(json!({ "folder": plan.target, "programs": programs })))
    })
}

/// Moves a tool's folder below the instance's tools folder to the trash (uninstalling a
/// tool installed from an archive). Other folders are refused.
#[napi(catch_unwind)]
pub fn tool_folder_trash(handle: u32, folder: String) -> napi::Result<()> {
    let s = session(handle)?;
    let tools = setup::tools_dir(&s.profile.instance.base_dir);
    let dir = PathBuf::from(&folder);
    let inside = dir.parent() == Some(tools.as_path())
        && dir
            .file_name()
            .is_some_and(|n| !n.to_string_lossy().starts_with('.'));
    if !inside || !dir.is_dir() {
        return Err(err(format!(
            "{folder} is not a tool folder of this instance"
        )));
    }
    trash::delete(&dir).map_err(err)
}

// ----- ignored dirty plugins ----------------------------------------------------------------

fn ignored_file(s: &Session) -> PathBuf {
    s.profile.instance.data_dir().join("ignored-dirty.json")
}

fn read_ignored(s: &Session) -> Vec<String> {
    fs::read(ignored_file(s))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

/// Dirty plugins the user chose not to clean (per instance; plugin file names).
#[napi(catch_unwind)]
pub fn tool_ignored_dirty(handle: u32) -> napi::Result<Vec<String>> {
    let s = session(handle)?;
    Ok(read_ignored(&s))
}

/// Marks a dirty plugin as ignored (or not) on the Tools page.
#[napi(catch_unwind)]
pub fn tool_ignore_dirty(handle: u32, plugin: String, ignore: bool) -> napi::Result<Vec<String>> {
    let s = session(handle)?;
    let mut list = read_ignored(&s);
    list.retain(|p| !p.eq_ignore_ascii_case(&plugin));
    if ignore {
        list.push(plugin);
        list.sort_by_key(|p| p.to_lowercase());
    }
    let path = ignored_file(&s);
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(err)?;
    }
    fs::write(&path, serde_json::to_vec_pretty(&list).map_err(err)?).map_err(err)?;
    Ok(list)
}

// ----- .NET runtimes in the Wine prefix (Linux) --------------------------------------------

/// Where a detected tool's program really is (programs inside `Data` live in a mod).
fn real_binary(p: &LoadedProfile, t: &DetectedTool) -> PathBuf {
    let data = data_dir(p);
    let rel = t
        .binary
        .strip_prefix(&data)
        .ok()
        .map(|r| r.to_string_lossy().replace('\\', "/"));
    if let Some(rel) = rel
        && let Some(node) = p.tree.node(striptease_tree::ROOT).lookup(&rel)
        && let Some(o) = p.tree.node(node).winner()
    {
        return p.origin_file(o, &rel);
    }
    t.binary.clone()
}

fn wine_prefix(p: &LoadedProfile) -> Option<PathBuf> {
    if cfg!(windows) {
        return None;
    }
    striptease_game::install_for(&p.instance.game_path, &striptease_game::Env::from_system())
        .and_then(|i| i.prefix().map(Path::to_path_buf))
}

// ----- game registry entries (PLAN Phase 9) -------------------------------------------------

/// Expected registry entries and the prefix (None on Windows); errors when the game install
/// or (on Linux) its Wine prefix is unknown.
fn registry_setup(
    p: &LoadedProfile,
    need_prefix: bool,
) -> napi::Result<(Vec<striptease_game::registry::RegEntry>, Option<PathBuf>)> {
    use striptease_game::registry;
    let install =
        striptease_game::install_for(&p.instance.game_path, &striptease_game::Env::from_system())
            .ok_or_else(|| err("the game install of this instance was not found"))?;
    let prefix = install.prefix().map(Path::to_path_buf);
    if need_prefix && !cfg!(windows) && prefix.is_none() {
        return Err(err("the game's Wine prefix is unknown"));
    }
    let entries = registry::expected(install.variant, &p.instance.game_path, !cfg!(windows));
    Ok((entries, prefix))
}

/// Whether the registry has the game's `Installed Path` entries that tools (xEdit,
/// BodySlide, DynDOLOD) look for, pointing at this game folder. Reads the Wine prefix's
/// `system.reg` on Linux. `{ ok, prefix, entries: [{ key, value, expected, current, ok }] }`.
#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn game_registry(handle: u32) -> napi::Result<Json> {
    use striptease_game::registry;
    let s = session(handle)?;
    let p = &s.profile;
    let (entries, prefix) = registry_setup(p, true)?;
    let system_reg = prefix
        .as_ref()
        .and_then(|pfx| fs::read(pfx.join("system.reg")).ok())
        .map(|b| String::from_utf8_lossy(&b).into_owned());
    let game = &p.instance.game_path;
    let rows: Vec<Value> = entries
        .iter()
        .map(|e| {
            let (current, ok) = match &prefix {
                Some(pfx) => {
                    let cur = system_reg
                        .as_deref()
                        .and_then(|t| registry::wine_reg_value(t, &e.key, &e.value));
                    let ok = cur
                        .as_deref()
                        .and_then(|c| registry::resolve_wine_path(pfx, c))
                        .is_some_and(|d| registry::same_dir(&d, game));
                    (cur, ok)
                }
                None => native_registry_value(&e.key, &e.value, game),
            };
            json!({
                "key": format!("HKLM\\{}", e.key),
                "value": e.value,
                "expected": e.data,
                "current": current,
                "ok": ok,
            })
        })
        .collect();
    let ok = rows.iter().all(|r| r["ok"] == true);
    Ok(Json(json!({ "ok": ok, "prefix": prefix, "entries": rows })))
}

#[cfg(windows)]
fn native_registry_value(key: &str, value: &str, game: &Path) -> (Option<String>, bool) {
    let cur = striptease_game::registry::native_value(key, value);
    let ok = cur.as_deref().is_some_and(|c| {
        striptease_game::registry::same_dir(Path::new(c.trim_end_matches('\\')), game)
    });
    (cur, ok)
}

#[cfg(not(windows))]
fn native_registry_value(_key: &str, _value: &str, _game: &Path) -> (Option<String>, bool) {
    (None, false)
}

/// Writes `.striptease/registry/<game>.reg` with the game's entries and returns its path.
/// Linux imports it with Wine's `reg import` in the prefix; Windows asks the user (needs
/// administrator rights).
#[napi(catch_unwind)]
pub fn game_registry_file(handle: u32) -> napi::Result<String> {
    let s = session(handle)?;
    let p = &s.profile;
    let (entries, _) = registry_setup(p, false)?;
    let dir = p.instance.data_dir().join("registry");
    fs::create_dir_all(&dir).map_err(err)?;
    let name = entries
        .first()
        .and_then(|e| e.key.rsplit('\\').next())
        .unwrap_or("game")
        .replace(' ', "-");
    let file = dir.join(format!("{name}.reg"));
    striptease_core::fsutil::write_atomic(&file, &striptease_game::registry::reg_file(&entries))
        .map_err(err)?;
    Ok(file.to_string_lossy().into_owned())
}

/// The .NET runtimes a tool needs and whether the game's Wine prefix has them (Linux).
#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn tool_dotnet(handle: u32, tool: String) -> napi::Result<Json> {
    let s = session(handle)?;
    let p = &s.profile;
    let prefix = wine_prefix(p);
    let have = prefix
        .as_deref()
        .map(striptease_tools::dotnet::installed)
        .unwrap_or_default();
    let needs: Vec<Value> = detected(p)
        .iter()
        .find(|d| d.id == tool && d.exists)
        .map(|d| striptease_tools::dotnet::requirements(&real_binary(p, d)))
        .unwrap_or_default()
        .iter()
        .map(|r| {
            json!({
                "framework": r.framework,
                "version": r.version,
                "major": r.major,
                "installed": striptease_tools::dotnet::satisfied(r, &have),
            })
        })
        .collect();
    Ok(Json(json!({
        "prefix": prefix,
        "needs": needs,
        "installed": have,
    })))
}

/// Downloads Microsoft's newest installer for a framework's major version (checked against
/// the SHA-512 of the release metadata) and returns its path. Running it in the prefix is
/// up to the caller (`striptease-launch prefix-run`).
#[napi(ts_return_type = "Promise<string>")]
pub fn dotnet_download(framework: String, major: u32) -> AsyncTask<Job<String>> {
    use sha2::{Digest, Sha512};
    use std::io::{Read, Write};
    Job::new(move || {
        if !(6..=30).contains(&major) {
            return Err(err(format!(".NET {major} is not supported")));
        }
        let agent = striptease_nexus::api::download_agent(&Default::default());
        let get = |url: &str| -> napi::Result<_> {
            let res = agent.get(url).call().map_err(err)?;
            if !res.status().is_success() {
                return Err(err(format!("{url}: HTTP {}", res.status())));
            }
            Ok(res)
        };
        let meta = get(&striptease_tools::dotnet::metadata_url(major))?
            .body_mut()
            .read_to_string()
            .map_err(err)?;
        let pkg = striptease_tools::dotnet::package(&meta, &framework).ok_or_else(|| {
            err(format!(
                "no Windows installer for {framework} {major} found"
            ))
        })?;
        let dir = std::env::temp_dir().join("striptease-dotnet");
        fs::create_dir_all(&dir).map_err(err)?;
        let dest = dir.join(&pkg.file_name);
        let hex = |d: &[u8]| d.iter().map(|b| format!("{b:02x}")).collect::<String>();
        if dest.is_file() {
            let have = hex(&Sha512::digest(fs::read(&dest).map_err(err)?));
            if have == pkg.sha512 {
                return Ok(dest.to_string_lossy().into_owned());
            }
        }
        let part = dir.join(format!("{}.part", pkg.file_name));
        let mut res = get(&pkg.url)?;
        let mut body = res.body_mut().as_reader();
        let mut out = fs::File::create(&part).map_err(err)?;
        let mut h = Sha512::new();
        let mut buf = vec![0u8; 1 << 20];
        loop {
            let k = body.read(&mut buf).map_err(err)?;
            if k == 0 {
                break;
            }
            h.update(&buf[..k]);
            out.write_all(&buf[..k]).map_err(err)?;
        }
        drop(out);
        if hex(&h.finalize()) != pkg.sha512 {
            let _ = fs::remove_file(&part);
            return Err(err(format!(
                "{} does not match Microsoft's checksum; not installed",
                pkg.file_name
            )));
        }
        fs::rename(&part, &dest).map_err(err)?;
        Ok(dest.to_string_lossy().into_owned())
    })
}

// ----- helpers -----------------------------------------------------------------------------

fn game(v: GameVariant) -> Game {
    match v {
        GameVariant::SkyrimVR => Game::SkyrimVR,
        _ => Game::SkyrimSE,
    }
}

/// Who provided a `Data` path before the run.
fn provider(p: &LoadedProfile) -> impl Fn(&str) -> Option<Provider> + '_ {
    let data = data_dir(p);
    move |rel: &str| {
        if let Some(node) = p.tree.node(striptease_tree::ROOT).lookup(rel)
            && !p.tree.node(node).is_dir()
            && let Some(o) = p.tree.node(node).winner()
        {
            let dir = p.origin_dir(o);
            return Some(if o == p.overwrite_origin {
                Provider::Overwrite { dir }
            } else {
                Provider::Mod {
                    name: p.tree.origins().name(o).to_string(),
                    dir,
                }
            });
        }
        striptease_core::fsutil::join_case_insensitive(&data, rel)
            .is_file()
            .then_some(Provider::Game)
    }
}

/// Load order with the winning file of every plugin.
fn plugin_files(p: &LoadedProfile) -> Vec<striptease_plugins::PluginInput> {
    striptease_analysis::plugin_inputs(p, crate::variant(&p.instance))
}

fn as_file(i: &striptease_plugins::PluginInput) -> Option<PluginFile> {
    Some(PluginFile {
        name: i.name.clone(),
        path: i.path.clone()?,
    })
}

/// Candidates for real conflicts with `targets`: plugins that share records according to
/// the plugin analysis, plus plugins that have a target as master (patches). Without an
/// analysis every active plugin is a candidate.
fn conflict_candidates(
    s: &Session,
    inputs: &[striptease_plugins::PluginInput],
    targets: &[String],
) -> Vec<PluginFile> {
    let lower: HashSet<String> = targets.iter().map(|t| t.to_ascii_lowercase()).collect();
    let analysis = s.analysis.read().ok().and_then(|a| a.clone());
    let mut wanted: HashSet<usize> = HashSet::new();
    match &analysis {
        Some(a) => {
            for (i, info) in a.plugins.plugins.iter().enumerate() {
                if lower.contains(&info.name.to_ascii_lowercase()) {
                    for pair in a.plugins.overrides[i]
                        .iter()
                        .chain(&a.plugins.overridden_by[i])
                    {
                        wanted.insert(pair.other as usize);
                    }
                }
                if info
                    .masters
                    .iter()
                    .any(|m| lower.contains(&m.to_ascii_lowercase()))
                {
                    wanted.insert(i);
                }
            }
            inputs
                .iter()
                .enumerate()
                .filter(|(i, p)| {
                    p.active && wanted.contains(i) && !lower.contains(&p.name.to_ascii_lowercase())
                })
                .filter_map(|(_, p)| as_file(p))
                .collect()
        }
        None => inputs
            .iter()
            .filter(|p| p.active && !lower.contains(&p.name.to_ascii_lowercase()))
            .filter_map(as_file)
            .collect(),
    }
}

fn find_plugin<'a>(
    inputs: &'a [striptease_plugins::PluginInput],
    name: &str,
) -> napi::Result<&'a striptease_plugins::PluginInput> {
    inputs
        .iter()
        .find(|p| p.name.eq_ignore_ascii_case(name))
        .ok_or_else(|| err(format!("no plugin named '{name}' in the load order")))
}

// ----- runs --------------------------------------------------------------------------------

/// Prepares a run of an external tool: picks the installation, checks parameters, backs
/// up the plugins the action changes in place, builds the command line and writes the
/// run record. The caller starts `striptease-launch tool … --upper <upper>`.
#[napi(ts_return_type = "Promise<unknown>")]
pub fn tool_run_prepare(
    handle: u32,
    tool: String,
    action: String,
    binary: Option<String>,
    #[napi(ts_arg_type = "unknown")] params: Value,
    by: String,
) -> AsyncTask<Job<Json>> {
    locked_job(handle, move |s| {
        let p = &s.profile;
        let def = catalog::tool(&tool).ok_or_else(|| err(format!("unknown tool '{tool}'")))?;
        let act = def
            .action(&action)
            .ok_or_else(|| err(format!("{} has no action '{action}'", def.name)))?;
        if act.automation == Automation::Builtin {
            return Err(err(format!(
                "'{}' is built in; it does not start a program",
                act.title
            )));
        }
        let installs = detected(p);
        let mut install = installs
            .iter()
            .filter(|d| d.id == def.id)
            .find(|d| match &binary {
                Some(b) => d.binary.to_string_lossy().eq_ignore_ascii_case(b),
                None => d.exists,
            })
            .cloned()
            .ok_or_else(|| {
                err(format!(
                    "{} is not installed: add it on the Run page (Executables) or install it as a mod",
                    def.name
                ))
            })?;
        install.binary = striptease_index::virtual_path(&p.instance, &p.tree, &install.binary);
        let params_v = Params::from_value(&params);
        let inputs = plugin_files(p);
        let mut named: Vec<String> = params_v.strings("plugins");
        if let Some(x) = params_v.string("plugin") {
            named.insert(0, x);
        }
        let mut targets: Vec<(String, PathBuf)> = Vec::new();
        for n in &named {
            let pi = find_plugin(&inputs, n)?;
            let path = pi
                .path
                .clone()
                .ok_or_else(|| err(format!("the file of '{n}' is missing")))?;
            targets.push((pi.name.clone(), path));
        }
        let own_mod = act
            .output_mod
            .filter(|_| act.output == OutputPolicy::OutputMod);
        if own_mod.is_some() && crate::variant(&p.instance) == GameVariant::SkyrimVR {
            return Err(err(format!("{} does not support Skyrim VR", def.name)));
        }
        let folders = lodlite_setup(p);
        if own_mod.is_some() && folders.skyrim_ini.is_none() {
            // It names the game's archives; without them lodlite finds no world to build.
            return Err(err(
                "Skyrim.ini was not found; start the game once, so that it is created",
            ));
        }
        let mut notes = if own_mod.is_some() {
            lodlite_warnings(p)
        } else {
            Vec::new()
        };
        let mut extra = Vec::new();
        if params_v.flag("withConflicts") && !targets.is_empty() {
            let t: Vec<PluginFile> = targets
                .iter()
                .map(|(name, path)| PluginFile {
                    name: name.clone(),
                    path: path.clone(),
                })
                .collect();
            let cands = conflict_candidates(s, &inputs, &named);
            let found = records::real_conflicts(&t, &cands).map_err(terr)?;
            notes.push(format!(
                "{} plugins change the same records differently and were added",
                found.len()
            ));
            // Load order, as xEdit shows them.
            let order: Vec<String> = inputs
                .iter()
                .filter(|i| found.iter().any(|f| f.plugin.eq_ignore_ascii_case(&i.name)))
                .map(|i| i.name.clone())
                .collect();
            extra = order;
        }
        let new = match own_mod {
            Some(name) => open_output_mod(handle, s, name)?,
            None => None,
        };
        let (run, id) = RunDir::create(&p.instance.data_dir()).map_err(terr)?;
        let ctx = Context {
            game: game(crate::variant(&p.instance)),
            data_dir: data_dir(p),
            output_dir: own_mod.map_or_else(|| run.output(), |name| p.instance.mod_path(name)),
            setup: folders,
            wine_paths: cfg!(unix),
        };
        let inv = command::invocation(&install, act, &params_v, &extra, &ctx).map_err(terr)?;
        let mut rec = run::new_record(
            &id,
            def.id,
            act.id,
            act.title,
            &p.profile,
            params.clone(),
            &by,
        );
        rec.notes = notes;
        rec.output_mod = match act.output {
            OutputPolicy::OutputFolder | OutputPolicy::OutputMod => {
                act.output_mod.map(String::from)
            }
            _ => install
                .output_mod_path
                .as_ref()
                .and_then(|m| m.file_name())
                .map(|n| n.to_string_lossy().into_owned()),
        };
        if act.modifies_targets {
            for (name, path) in &targets {
                rec.targets
                    .push(run.back_up_target(name, path).map_err(terr)?);
            }
        }
        // Logs next to the program (xEdit writes `<Name>_log.txt` there).
        if let Some(dir) = inv.program.parent().filter(|_| inv.program.is_file()) {
            rec.watched_logs = run::watch_logs(dir);
            rec.log_dir = Some(dir.to_path_buf());
        }
        rec.invocation = Some(inv.clone());
        run.save(&rec).map_err(terr)?;
        if own_mod.is_some() {
            lock::set_tool_writing(&p.instance, Some(def.name));
        }
        Ok((
            new,
            json!({
                "id": id,
                "console": (!inv.deployed).then(|| run.console_log()),
                "invocation": inv,
                "upper": run.upper(),
                "record": rec,
            }),
        ))
    })
}

/// Marks a prepared run as running (the program was started).
#[napi(catch_unwind)]
pub fn tool_run_started(dir: String, id: String) -> napi::Result<()> {
    let inst = striptease_core::Instance::open(&dir).map_err(err)?;
    let run = RunDir::open(&inst.data_dir(), &id).map_err(terr)?;
    let mut rec = run.load().map_err(terr)?;
    rec.status = RunStatus::Running;
    rec.started_at = run::now_ms();
    run.save(&rec).map_err(terr)
}

fn edit_json(r: &EditResult) -> Value {
    json!({ "count": r.count, "modCount": r.mod_count, "activeCount": r.active_count })
}

/// Runs `f` under the session's edit lock on the newest snapshot (like `edit_job`), and
/// returns its JSON with the edit result when a new snapshot was installed.
fn locked_job(
    handle: u32,
    f: impl FnOnce(&Arc<Session>) -> napi::Result<(Option<Arc<Session>>, Value)> + Send + 'static,
) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let first = session(handle)?;
        let shared = first.shared.clone();
        let _guard = shared.serialize_edits()?;
        let s = session(handle)?;
        let (new, mut v) = f(&s)?;
        if let Some(n) = new {
            v["edit"] = edit_json(&result(&n)?);
        }
        Ok(Json(v))
    })
}

/// The output mod of a run that wrote it itself.
fn own_output_mod(rec: &RunRecord) -> Option<&'static str> {
    let act = catalog::tool(&rec.tool)?.action(&rec.action)?;
    act.output_mod
        .filter(|_| act.output == OutputPolicy::OutputMod)
}

/// A record for the UI: a running tool whose console output we read reports how far it is.
fn with_progress(run: &RunDir, mut rec: RunRecord) -> RunRecord {
    if rec.status == RunStatus::Running {
        rec.summary = summarize(run, &rec);
    }
    rec
}

/// Parsed result for runs whose logs we understand.
fn summarize(run: &RunDir, rec: &RunRecord) -> Option<Value> {
    if rec.tool == "xedit" && rec.action == "quickAutoClean" {
        let plugin = rec
            .params
            .get("plugin")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let text: String = rec
            .logs
            .iter()
            .filter_map(|l| fs::read_to_string(run.logs().join(&l.name)).ok())
            .collect::<Vec<_>>()
            .join("\n");
        let mut s = run::parse_clean_log(plugin, &text);
        s.saved |= rec
            .files
            .iter()
            .any(|f| f.path.eq_ignore_ascii_case(plugin));
        return serde_json::to_value(s).ok();
    }
    if rec.tool == lodlite::TOOL_ID {
        return serde_json::to_value(lodlite::parse_output(&run.console_text())).ok();
    }
    None
}

/// Creates the mod `name` for a tool's output unless the list has it: enabled at the
/// highest priority here, disabled in the other profiles. Says whether it was created.
fn ensure_output_mod(
    p: &LoadedProfile,
    entries: &mut Vec<ModEntry>,
    name: &str,
) -> napi::Result<bool> {
    if entries.iter().any(|e| e.name.eq_ignore_ascii_case(name)) {
        return Ok(false);
    }
    let inst = &p.instance;
    let entry = |state| ModEntry {
        name: name.to_string(),
        state,
        is_separator: false,
        priority: 0,
    };
    striptease_core::profile::validate_name(name).map_err(err)?;
    let dir = inst.mod_path(name);
    fs::create_dir_all(&dir).map_err(err)?;
    if !dir.join("meta.ini").is_file() {
        fs::write(
            dir.join("meta.ini"),
            "[General]\r\nmodid=0\r\nversion=\r\nnewestVersion=\r\ncategory=0\r\ninstallationFile=\r\n\r\n[installedFiles]\r\nsize=0\r\n",
        )
        .map_err(err)?;
    }
    for other in inst.profiles().map_err(err)? {
        if other == p.profile {
            continue;
        }
        let mut list = inst.mod_list(&other).map_err(err)?;
        if !list.iter().any(|e| e.name.eq_ignore_ascii_case(name)) {
            list.push(entry(EntryState::Disabled));
            inst.write_mod_list(&other, &list).map_err(err)?;
        }
    }
    entries.push(entry(EntryState::Enabled));
    Ok(true)
}

// ----- tools that keep their output mod up to date themselves (`OutputPolicy::OutputMod`) ------

/// The folders lodlite reads.
fn lodlite_setup(p: &LoadedProfile) -> lodlite::Setup {
    let inst = &p.instance;
    let profile_dir = inst.profile_dir(&p.profile);
    let ini_dir = if inst.profile_settings(&p.profile).local_settings {
        Some(profile_dir.clone())
    } else {
        crate::manage::ini_source(inst)
    };
    lodlite::Setup {
        instance: inst.root.clone(),
        profile: p.profile.clone(),
        mods_dir: inst.mods_dir.clone(),
        overwrite_dir: inst.overwrite_dir.clone(),
        skyrim_ini: ini_dir
            .map(|d| striptease_core::fsutil::join_case_insensitive(&d, "Skyrim.ini"))
            .filter(|f| f.is_file()),
        profile_dir,
    }
}

/// What keeps lodlite's LOD from showing in the game as intended.
fn lodlite_warnings(p: &LoadedProfile) -> Vec<String> {
    let mut notes = Vec::new();
    if provider(p)(lodlite::RUNTIME_DLL).is_none() {
        notes.push(
            "lodlite's SKSE plugin (lodlite.dll) is not installed or not enabled: city, large object and moving LOD will be missing in the game"
                .to_string(),
        );
    }
    let rivals: Vec<String> = plugin_files(p)
        .into_iter()
        .filter(|i| {
            i.active
                && lodlite::RIVAL_PLUGINS
                    .iter()
                    .any(|r| r.eq_ignore_ascii_case(&i.name))
        })
        .map(|i| i.name)
        .collect();
    if !rivals.is_empty() {
        notes.push(format!(
            "{} from another LOD generator is active; use only one of them",
            rivals.join(", ")
        ));
    }
    notes
}

/// Files of `name` that other mods override: that LOD does not reach the game.
fn overridden_note(p: &LoadedProfile, name: &str) -> Option<String> {
    let origins = p.tree.origins();
    let mine = origins.by_name(name)?;
    let mut by: BTreeMap<&str, usize> = BTreeMap::new();
    for id in p.tree.files() {
        let node = p.tree.node(id);
        if node.providers().contains(&mine)
            && let Some(w) = node.winner().filter(|&w| w != mine)
        {
            *by.entry(origins.name(w)).or_default() += 1;
        }
    }
    let total: usize = by.values().sum();
    (total > 0).then(|| {
        let mods: Vec<&str> = by.keys().copied().collect();
        format!(
            "{total} files of '{name}' are overridden by {}: move '{name}' below them",
            mods.join(", ")
        )
    })
}

/// Checks and prepares the output mod before the tool starts; a new snapshot when the mod
/// was created.
fn open_output_mod(
    handle: u32,
    s: &Arc<Session>,
    name: &str,
) -> napi::Result<Option<Arc<Session>>> {
    check_writable(s)?;
    let p = &s.profile;
    let mut entries = p.entries();
    if ensure_output_mod(p, &mut entries, name)? {
        return commit(handle, s, entries, &[name]).map(Some);
    }
    let disabled = entries
        .iter()
        .any(|e| e.name.eq_ignore_ascii_case(name) && e.state == EntryState::Disabled);
    if disabled {
        return Err(err(format!(
            "the mod '{name}' is disabled in this profile; enable it to update the LOD"
        )));
    }
    fs::create_dir_all(p.instance.mod_path(name)).map_err(err)?;
    Ok(None)
}

/// Half-written files of a build that was stopped.
fn remove_partial_files(dir: &Path) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let path = e.path();
        if e.file_type().is_ok_and(|t| t.is_dir()) {
            remove_partial_files(&path);
        } else if path.extension().is_some_and(|x| x == "tmp") {
            let _ = fs::remove_file(&path);
        }
    }
}

/// Ends a run that wrote its output mod itself: result, then a snapshot with the new files.
fn finish_output_mod(
    handle: u32,
    s: &Arc<Session>,
    run: &RunDir,
    rec: &mut RunRecord,
    name: &str,
) -> napi::Result<Arc<Session>> {
    if rec.error.is_none() && rec.exit_code != Some(0) {
        rec.error = Some(lodlite::failure(&run.console_text()).unwrap_or_else(|| {
            // It always says why it gives up.
            format!(
                "the program ended before it was done, without an error message (code {}); it was closed or crashed",
                rec.exit_code.unwrap_or(-1)
            )
        }));
    }
    if rec.error.is_some() {
        rec.status = RunStatus::Failed;
        remove_partial_files(&s.profile.instance.mod_path(name));
    } else {
        rec.status = RunStatus::Applied;
    }
    // The files are in the mod already, whatever happens next.
    run.save(rec).map_err(terr)?;
    let new = commit(handle, s, s.profile.entries(), &[name])?;
    if let Some(note) = overridden_note(&new.profile, name) {
        rec.notes.push(note);
        run.save(rec).map_err(terr)?;
    }
    Ok(new)
}

/// Applies a finished run: output mod (created when needed), files into their mods or
/// the overwrite folder, then a new snapshot.
fn apply_run(
    handle: u32,
    s: &Arc<Session>,
    run: &RunDir,
    rec: &mut RunRecord,
) -> napi::Result<Arc<Session>> {
    check_writable(s)?;
    let p = &s.profile;
    let inst = &p.instance;
    let mut entries = p.entries();
    let mut refresh: Vec<String> = Vec::new();
    let out_dir = rec.output_mod.as_ref().map(|m| inst.mod_path(m));
    if let Some(name) = &rec.output_mod
        && rec
            .files
            .iter()
            .any(|f| f.destination.as_deref() == Some(name) || f.origin.is_none())
        && ensure_output_mod(p, &mut entries, name)?
    {
        rec.notes
            .push(format!("created the mod '{name}' at the highest priority"));
    }
    let out = rec.output_mod.clone();
    let dest = Destinations {
        overwrite_dir: &inst.overwrite_dir,
        output_mod: out.as_deref().zip(out_dir.as_deref()),
    };
    let prov = provider(p);
    let applied = run::apply(run, rec, &dest, &prov);
    run.save(rec).map_err(terr)?;
    applied.map_err(terr)?;
    for f in &rec.files {
        if let Some(d) = &f.destination
            && d != "overwrite"
            && !refresh.contains(d)
        {
            refresh.push(d.clone());
        }
    }
    let names: Vec<&str> = refresh.iter().map(String::as_str).collect();
    commit(handle, s, entries, &names)
}

/// Evaluates a run after the program exited and applies it when the instance can be
/// written (otherwise it stays `finished` until `tool_run_apply`).
#[napi(ts_return_type = "Promise<unknown>")]
pub fn tool_run_finish(
    handle: u32,
    id: String,
    exit_code: Option<i32>,
    error: Option<String>,
) -> AsyncTask<Job<Json>> {
    locked_job(handle, move |s| {
        // Whatever happens below: the program is gone, the instance may be edited again.
        lock::set_tool_writing(&s.profile.instance, None);
        let run = RunDir::open(&s.profile.instance.data_dir(), &id).map_err(terr)?;
        let mut rec = run.load().map_err(terr)?;
        if !matches!(rec.status, RunStatus::Running | RunStatus::Prepared) {
            return Ok((None, json!({ "record": rec })));
        }
        rec.finished_at = Some(run::now_ms());
        rec.exit_code = exit_code;
        rec.error = error;
        run::collect(&run, &mut rec, &provider(&s.profile));
        rec.summary = summarize(&run, &rec);
        if let Some(name) = own_output_mod(&rec) {
            let new = finish_output_mod(handle, s, &run, &mut rec, name)?;
            return Ok((Some(new), json!({ "record": rec })));
        }
        let failed = rec.error.is_some() || exit_code.is_some_and(|c| c != 0);
        if failed && rec.files.is_empty() {
            rec.status = RunStatus::Failed;
            if rec.error.is_none() {
                rec.error = Some(format!(
                    "the program exited with code {}",
                    exit_code.unwrap_or(-1)
                ));
            }
            run.save(&rec).map_err(terr)?;
            return Ok((None, json!({ "record": rec })));
        }
        rec.status = RunStatus::Finished;
        run.save(&rec).map_err(terr)?;
        if rec.files.is_empty() {
            return Ok((None, json!({ "record": rec })));
        }
        match apply_run(handle, s, &run, &mut rec) {
            Ok(new) => Ok((Some(new), json!({ "record": rec }))),
            Err(e) => {
                rec.notes.push(format!("not applied yet: {}", e.reason));
                run.save(&rec).map_err(terr)?;
                Ok((None, json!({ "record": rec })))
            }
        }
    })
}

/// Applies a run that finished while the instance could not be written.
#[napi(ts_return_type = "Promise<unknown>")]
pub fn tool_run_apply(handle: u32, id: String) -> AsyncTask<Job<Json>> {
    locked_job(handle, move |s| {
        let run = RunDir::open(&s.profile.instance.data_dir(), &id).map_err(terr)?;
        let mut rec = run.load().map_err(terr)?;
        if rec.status != RunStatus::Finished {
            return Err(err("only finished runs can be applied"));
        }
        let new = apply_run(handle, s, &run, &mut rec)?;
        Ok((Some(new), json!({ "record": rec })))
    })
}

/// Reverts an applied run (files back, added files out).
#[napi(ts_return_type = "Promise<unknown>")]
pub fn tool_run_revert(handle: u32, id: String) -> AsyncTask<Job<Json>> {
    locked_job(handle, move |s| {
        check_writable(s)?;
        let run = RunDir::open(&s.profile.instance.data_dir(), &id).map_err(terr)?;
        let mut rec = run.load().map_err(terr)?;
        let r = run::revert(&run, &mut rec);
        run.save(&rec).map_err(terr)?;
        r.map_err(terr)?;
        let refresh: Vec<String> = rec
            .files
            .iter()
            .filter_map(|f| f.destination.clone())
            .filter(|d| d != "overwrite")
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        let names: Vec<&str> = refresh.iter().map(String::as_str).collect();
        let new = commit(handle, s, s.profile.entries(), &names)?;
        Ok((Some(new), json!({ "record": rec })))
    })
}

/// The tool that writes into a mod of the instance right now: starting the game would mount
/// folders that still change.
#[napi(catch_unwind)]
pub fn tool_writing(dir: String) -> napi::Result<Option<String>> {
    let inst = striptease_core::Instance::open(&dir).map_err(err)?;
    Ok(lock::tool_writing(&inst).map(|r| r.to_string()))
}

/// Runs of the instance, newest first.
#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn tool_runs(dir: String, limit: u32) -> napi::Result<Json> {
    let inst = striptease_core::Instance::open(&dir).map_err(err)?;
    let runs: Vec<RunRecord> = run::list_runs(&inst.data_dir(), limit as usize)
        .into_iter()
        .map(|rec| match RunDir::open(&inst.data_dir(), &rec.id) {
            Ok(run) => with_progress(&run, rec),
            Err(_) => rec,
        })
        .collect();
    Ok(Json(json!(runs)))
}

#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn tool_run(dir: String, id: String) -> napi::Result<Json> {
    let inst = striptease_core::Instance::open(&dir).map_err(err)?;
    let run = RunDir::open(&inst.data_dir(), &id).map_err(terr)?;
    let rec = run.load().map_err(terr)?;
    Ok(Json(json!(with_progress(&run, rec))))
}

// ----- built-in actions -------------------------------------------------------------------

/// ESL flag or Auto BSA, done here; recorded as a run so it can be reverted.
#[napi(ts_return_type = "Promise<unknown>")]
pub fn tool_builtin(
    handle: u32,
    tool: String,
    action: String,
    #[napi(ts_arg_type = "unknown")] params: Value,
    by: String,
) -> AsyncTask<Job<Json>> {
    locked_job(handle, move |s| {
        check_writable(s)?;
        let p = &s.profile;
        let def = catalog::tool(&tool).ok_or_else(|| err(format!("unknown tool '{tool}'")))?;
        let act = def
            .action(&action)
            .filter(|a| a.automation == Automation::Builtin && a.output == OutputPolicy::None)
            .ok_or_else(|| err(format!("{} has no built-in action '{action}'", def.name)))?;
        let pv = Params::from_value(&params);
        let (run, id) = RunDir::create(&p.instance.data_dir()).map_err(terr)?;
        let mut rec = run::new_record(
            &id,
            def.id,
            act.id,
            act.title,
            &p.profile,
            params.clone(),
            &by,
        );
        rec.status = RunStatus::Running;
        let outcome = match (def.id, act.id) {
            ("eslflag", "flag") => {
                esl_flag(s, &run, &mut rec, &pv.required("plugin").map_err(terr)?)
            }
            ("autobsa", "pack") => auto_bsa(s, &run, &mut rec, &pv.required("mod").map_err(terr)?),
            _ => Err(err("not a built-in action")),
        };
        rec.finished_at = Some(run::now_ms());
        match outcome {
            Ok(changed_mod) => {
                rec.status = RunStatus::Applied;
                run.save(&rec).map_err(terr)?;
                let new = commit(handle, s, p.entries(), &[changed_mod.as_str()])?;
                Ok((Some(new), json!({ "record": rec })))
            }
            Err(e) => {
                // Undo what was done so far, keep the record for the log.
                if !rec.applied.is_empty() {
                    rec.status = RunStatus::Applied;
                    let _ = run::revert(&run, &mut rec);
                }
                rec.status = RunStatus::Failed;
                rec.error = Some(e.reason.clone());
                run.save(&rec).map_err(terr)?;
                Err(e)
            }
        }
    })
}

fn esl_flag(s: &Session, run: &RunDir, rec: &mut RunRecord, plugin: &str) -> napi::Result<String> {
    let p = &s.profile;
    if crate::variant(&p.instance) == GameVariant::SkyrimVR
        && p.tree
            .node(striptease_tree::ROOT)
            .lookup("skse/plugins/skyrimvresl.dll")
            .is_none()
    {
        return Err(err(
            "Skyrim VR loads light plugins only with \"Skyrim VR ESL Support\" installed",
        ));
    }
    let inputs = plugin_files(p);
    let pi = find_plugin(&inputs, plugin)?;
    let path = pi
        .path
        .clone()
        .ok_or_else(|| err("the plugin file is missing"))?;
    let origin = pi
        .origin
        .clone()
        .ok_or_else(|| err("plugins of the game's own Data folder are not changed"))?;
    if origin.eq_ignore_ascii_case("overwrite")
        || p.tree.origins().name(p.overwrite_origin) == origin
    {
        return Err(err(
            "move the plugin from the overwrite folder into a mod first",
        ));
    }
    let bytes = fs::read(&path).map_err(err)?;
    striptease_tools::esl::check(&bytes, &pi.name).map_err(terr)?;
    let t = run.back_up_target(&pi.name, &path).map_err(terr)?;
    striptease_tools::esl::flag_file(&path, &pi.name).map_err(terr)?;
    run::record_replaced(rec, &path, &t.backup, &pi.name, &origin);
    rec.targets.push(t);
    Ok(origin)
}

fn auto_bsa(
    s: &Session,
    run: &RunDir,
    rec: &mut RunRecord,
    mod_name: &str,
) -> napi::Result<String> {
    let p = &s.profile;
    let m = p
        .mods
        .iter()
        .find(|m| {
            m.name.eq_ignore_ascii_case(mod_name)
                && !m.is_separator
                && m.state != EntryState::Unmanaged
        })
        .ok_or_else(|| err(format!("no mod named '{mod_name}'")))?;
    let dir = p.instance.mod_path(&m.name);
    let mut files: Vec<String> = Vec::new();
    let mut plugins: Vec<String> = Vec::new();
    let mut stack = vec![(dir.clone(), String::new())];
    while let Some((d, prefix)) = stack.pop() {
        for e in fs::read_dir(&d).map_err(err)?.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            let rel = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{prefix}/{name}")
            };
            let ft = e.file_type().map_err(err)?;
            if ft.is_dir() {
                stack.push((e.path(), rel));
            } else if prefix.is_empty() && striptease_tools::is_plugin_name(&name) {
                plugins.push(name);
            } else if striptease_tools::bsa::packable(&rel) {
                files.push(rel);
            }
        }
    }
    plugins.sort_by_key(|n| {
        (
            !n.to_ascii_lowercase().ends_with(".esp"),
            n.to_ascii_lowercase(),
        )
    });
    let plugin = plugins.first().ok_or_else(|| {
        err("the mod has no plugin; the game only loads archives named after a plugin")
    })?;
    if files.is_empty() {
        return Err(err("the mod has no loose files to pack"));
    }
    // Loose files beat archives, whatever the priority: packing must not change which
    // file wins.
    if let Some(origin) = m.origin {
        let mut beaten: Vec<String> = Vec::new();
        for f in &files {
            if let Some(node) = p.tree.node(striptease_tree::ROOT).lookup(f) {
                let provs = p.tree.node(node).providers();
                if let Some(pos) = provs.iter().position(|&o| o == origin)
                    && pos > 0
                {
                    let mut names: Vec<&str> = provs[..pos]
                        .iter()
                        .map(|&o| p.tree.origins().name(o))
                        .collect();
                    names.dedup();
                    beaten.push(format!("{f} (over {})", names.join(", ")));
                }
            }
        }
        if !beaten.is_empty() {
            let shown: Vec<&str> = beaten.iter().take(5).map(String::as_str).collect();
            return Err(err(format!(
                "{} loose files of this mod win file conflicts; in an archive they would lose, e.g. {}",
                beaten.len(),
                shown.join("; ")
            )));
        }
    }
    let stem = plugin
        .rsplit_once('.')
        .map(|(a, _)| a)
        .unwrap_or(plugin)
        .to_string();
    let (textures, other): (Vec<String>, Vec<String>) = files
        .into_iter()
        .partition(|f| f.to_ascii_lowercase().starts_with("textures/"));
    let mut archives = Vec::new();
    if !other.is_empty() {
        archives.push((format!("{stem}.bsa"), other));
    }
    if !textures.is_empty() {
        archives.push((format!("{stem} - Textures.bsa"), textures));
    }
    for (name, _) in &archives {
        if striptease_core::fsutil::join_case_insensitive(&dir, name).exists() {
            return Err(err(format!("the mod already has '{name}'")));
        }
    }
    for (name, list) in &archives {
        let out = dir.join(name);
        let pairs: Vec<(String, PathBuf)> = list.iter().map(|r| (r.clone(), dir.join(r))).collect();
        striptease_tools::bsa::write_archive(&out, &pairs).map_err(terr)?;
        run::record_added(rec, &out, name, &m.name);
    }
    for (_, list) in &archives {
        for r in list {
            run::remove_with_backup(run, rec, &dir.join(r), &m.name, r).map_err(terr)?;
        }
    }
    remove_empty_dirs(&dir);
    rec.notes.push(format!(
        "packed {} files into {}",
        archives.iter().map(|(_, l)| l.len()).sum::<usize>(),
        archives
            .iter()
            .map(|(n, _)| n.as_str())
            .collect::<Vec<_>>()
            .join(" and ")
    ));
    Ok(m.name.clone())
}

fn remove_empty_dirs(dir: &Path) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        if e.file_type().is_ok_and(|t| t.is_dir()) {
            remove_empty_dirs(&e.path());
            let _ = fs::remove_dir(e.path());
        }
    }
}

// ----- record conflicts ------------------------------------------------------------------

/// What the built-in actions could be used on: active plugins that could get the ESL flag
/// (from the last analysis) and mods whose loose files could go into BSAs (same checks as
/// Auto BSA, from the file tree, without touching the disk).
#[napi(ts_return_type = "Promise<unknown>")]
pub fn tool_candidates(handle: u32) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        let p = &s.profile;
        let overwrite = p.tree.origins().name(p.overwrite_origin).to_string();
        let analysis = s.analysis.read().map_err(err)?.clone();
        let esl: Vec<Value> = analysis
            .as_ref()
            .map(|a| {
                a.plugins
                    .plugins
                    .iter()
                    .filter(|i| i.active && !i.is_light && i.esl_eligible && !i.missing_file)
                    .filter_map(|i| {
                        let o = i.origin.as_ref()?;
                        (!o.eq_ignore_ascii_case("overwrite") && *o != overwrite)
                            .then(|| json!({ "plugin": i.name, "mod": o, "records": i.records }))
                    })
                    .collect()
            })
            .unwrap_or_default();

        // Per mod origin: top-level plugins and archives, packable files, files that win
        // over a lower-priority mod (an archive would lose them).
        #[derive(Default)]
        struct Acc {
            plugins: Vec<String>,
            archives: bool,
            files: u32,
            textures: u32,
            beats: u32,
        }
        let mut acc: Vec<Acc> = p.tree.origins().ids().map(|_| Acc::default()).collect();
        for node in p.tree.files() {
            let provs = p.tree.node(node).providers();
            let rel = p.tree.node(node).path();
            let top = !rel.contains('/');
            let lower = rel.to_ascii_lowercase();
            for (pos, &o) in provs.iter().enumerate() {
                let a = &mut acc[o as usize];
                if top && striptease_tools::is_plugin_name(&rel) {
                    a.plugins.push(rel.clone());
                } else if top && (lower.ends_with(".bsa") || lower.ends_with(".ba2")) {
                    a.archives = true;
                } else if striptease_tools::bsa::packable(&rel) {
                    a.files += 1;
                    if lower.starts_with("textures/") {
                        a.textures += 1;
                    }
                    if pos > 0 {
                        a.beats += 1;
                    }
                }
            }
        }
        let mut bsa: Vec<Value> = p
            .mods
            .iter()
            .filter(|m| !m.is_separator && m.state == EntryState::Enabled)
            .filter_map(|m| {
                let o = m.origin?;
                if o == p.overwrite_origin {
                    return None;
                }
                let a = &acc[o as usize];
                if a.archives || a.files == 0 || a.beats > 0 {
                    return None;
                }
                let mut plugins = a.plugins.clone();
                plugins.sort_by_key(|n| (!n.to_ascii_lowercase().ends_with(".esp"), n.to_ascii_lowercase()));
                let plugin = plugins.first()?;
                Some(json!({ "mod": m.name, "plugin": plugin, "files": a.files, "textures": a.textures }))
            })
            .collect();
        bsa.sort_by_key(|v| std::cmp::Reverse(v["files"].as_u64().unwrap_or(0)));
        Ok(Json(
            json!({ "esl": esl, "bsa": bsa, "analyzed": analysis.is_some() }),
        ))
    })
}

/// Plugins that really change the same records as `plugin` (content differs), with
/// counts; with `other`, the shared differing records of the two (at most `limit`).
#[napi(ts_return_type = "Promise<unknown>")]
pub fn record_conflicts(
    handle: u32,
    plugin: String,
    other: Option<String>,
    limit: u32,
) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        let inputs = plugin_files(&s.profile);
        let pi = find_plugin(&inputs, &plugin)?;
        let a = as_file(pi).ok_or_else(|| err("the plugin file is missing"))?;
        if let Some(o) = other {
            let b = as_file(find_plugin(&inputs, &o)?)
                .ok_or_else(|| err("the other plugin file is missing"))?;
            let (records, differing, identical) =
                records::differing_records(&a, &b, limit as usize).map_err(terr)?;
            return Ok(Json(json!({
                "plugin": a.name,
                "other": b.name,
                "differing": differing,
                "identical": identical,
                "records": records,
            })));
        }
        let cands = conflict_candidates(&s, &inputs, std::slice::from_ref(&a.name));
        let t0 = std::time::Instant::now();
        let found = records::real_conflicts(std::slice::from_ref(&a), &cands).map_err(terr)?;
        let position = |n: &str| inputs.iter().position(|i| i.name.eq_ignore_ascii_case(n));
        let me = position(&a.name);
        let list: Vec<Value> = found
            .iter()
            .take(limit as usize)
            .map(|c| {
                json!({
                    "plugin": c.plugin,
                    "differing": c.differing,
                    "identical": c.identical,
                    "loadsAfter": position(&c.plugin) > me,
                })
            })
            .collect();
        Ok(Json(json!({
            "plugin": a.name,
            "candidates": cands.len(),
            "total": found.len(),
            "conflicts": list,
            "ms": t0.elapsed().as_secs_f64() * 1000.0,
        })))
    })
}

// ----- record differences (Mutagen helper) ------------------------------------------------

static HELPER_DIRS: LazyLock<Mutex<Vec<PathBuf>>> = LazyLock::new(|| Mutex::new(Vec::new()));
static SIDECAR: LazyLock<Mutex<Option<sidecar::Sidecar>>> = LazyLock::new(|| Mutex::new(None));

/// Folders to look for helper programs (installed helpers, app resources, build output).
#[napi(catch_unwind)]
pub fn tools_configure(helper_dirs: Vec<String>) -> napi::Result<()> {
    *HELPER_DIRS.lock().map_err(err)? = helper_dirs.into_iter().map(PathBuf::from).collect();
    Ok(())
}

fn helper_path() -> Option<PathBuf> {
    let dirs = HELPER_DIRS.lock().ok()?.clone();
    sidecar::find(&dirs)
}

/// Calls the Mutagen helper (started on first use and kept).
fn call_helper(method: &str, params: Value) -> Result<Value, String> {
    let path = helper_path().ok_or("striptease-records is not installed")?;
    let mut guard = SIDECAR.lock().map_err(|e| e.to_string())?;
    let alive = guard
        .as_mut()
        .is_some_and(|s| s.is_alive() && s.path == path);
    if !alive {
        let mut sc = sidecar::Sidecar::spawn(&path).map_err(|e| e.to_string())?;
        sc.hello().map_err(|e| e.to_string())?;
        *guard = Some(sc);
    }
    let sc = guard.as_mut().ok_or("striptease-records is not running")?;
    let r = sc.call(method, params, Duration::from_secs(120));
    if r.is_err() && !sc.is_alive() {
        *guard = None;
    }
    r.map_err(|e| e.to_string())
}

/// Status of the Mutagen helper: found, protocol, Mutagen version.
#[napi(ts_return_type = "Promise<unknown>")]
pub fn records_helper_status() -> AsyncTask<Job<Json>> {
    Job::new(|| {
        let path = helper_path();
        let hello = path.as_ref().map(|_| call_helper("hello", json!({})));
        Ok(Json(json!({
            "path": path,
            "ok": hello.as_ref().is_some_and(Result::is_ok),
            "info": hello.as_ref().and_then(|h| h.as_ref().ok()).cloned(),
            "error": hello.and_then(Result::err),
        })))
    })
}

/// How one record differs between plugins: field level with the Mutagen helper, else
/// subrecord level. `plugins` defaults to the record's file and its dependents (at most 64).
#[napi(ts_return_type = "Promise<unknown>")]
pub fn record_diff(
    handle: u32,
    form_key: String,
    plugins: Option<Vec<String>>,
) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        let form = FormKey::parse(&form_key).ok_or_else(|| {
            err(format!(
                "'{form_key}' is not a FormKey like 012EB7:Skyrim.esm"
            ))
        })?;
        let inputs = plugin_files(&s.profile);
        let list: Vec<PluginFile> =
            match plugins.filter(|p| !p.is_empty()) {
                Some(names) => {
                    let mut v = Vec::new();
                    // Load order, whatever order the caller used.
                    for i in &inputs {
                        if names.iter().any(|n| n.eq_ignore_ascii_case(&i.name)) {
                            v.push(as_file(i).ok_or_else(|| {
                                err(format!("the file of '{}' is missing", i.name))
                            })?);
                        }
                    }
                    for n in &names {
                        find_plugin(&inputs, n)?;
                    }
                    v
                }
                None => {
                    let analysis = s.analysis.read().map_err(err)?.clone();
                    let a = analysis
                        .ok_or_else(|| err("run the analysis first or name the plugins"))?;
                    let file = form.file.to_ascii_lowercase();
                    let v: Vec<PluginFile> = inputs
                        .iter()
                        .zip(&a.plugins.plugins)
                        .filter(|(i, info)| {
                            i.active
                                && (i.name.eq_ignore_ascii_case(&file)
                                    || info.masters.iter().any(|m| m.eq_ignore_ascii_case(&file)))
                        })
                        .filter_map(|(i, _)| as_file(i))
                        .collect();
                    if v.len() > 64 {
                        return Err(err(format!(
                            "{} plugins depend on {}; name the plugins to compare",
                            v.len(),
                            form.file
                        )));
                    }
                    v
                }
            };
        let rust = records::diff_record(&list, &form).map_err(terr)?;
        // Only plugins that contain the record go to the helper.
        let containing: Vec<Value> = list
            .iter()
            .filter(|p| rust.plugins.iter().any(|n| n == &p.name))
            .map(|p| json!({ "name": p.name, "path": p.path }))
            .collect();
        let release = match crate::variant(&s.profile.instance) {
            GameVariant::SkyrimVR => "SkyrimVR",
            _ => "SkyrimSE",
        };
        let fields = if helper_path().is_some() {
            Some(call_helper(
                "diffRecord",
                json!({
                    "release": release,
                    "dataFolder": data_dir(&s.profile),
                    "plugins": containing,
                    "formKey": form.to_string(),
                    "recordType": rust.record_type,
                }),
            ))
        } else {
            None
        };
        let (fields, helper_error) = match fields {
            Some(Ok(v)) => (Some(v), None),
            Some(Err(e)) => (None, Some(e)),
            None => (
                None,
                Some("striptease-records is not installed; showing subrecords".to_string()),
            ),
        };
        Ok(Json(json!({
            "formKey": rust.form_key,
            "recordType": rust.record_type,
            "editorId": rust.editor_id,
            "plugins": rust.plugins,
            "subrecords": rust.differences,
            "fields": fields,
            "helperError": helper_error,
        })))
    })
}

// ----- SKSE and crash logs ----------------------------------------------------------------

fn dll_owners(p: &LoadedProfile, s: &Session) -> Vec<logs::DllOwner> {
    let analysis = s.analysis.read().ok().and_then(|a| a.clone());
    let (inputs, _) = striptease_analysis::skse_inputs(p, crate::variant(&p.instance));
    inputs
        .iter()
        .enumerate()
        .map(|(i, d)| {
            let stem = d
                .rel_path
                .rsplit('/')
                .next()
                .unwrap_or(&d.rel_path)
                .trim_end_matches(".dll")
                .trim_end_matches(".DLL")
                .to_string();
            // The analysis holds the decoded version data (same order when it is fresh).
            let author = analysis.as_ref().and_then(|a| {
                let j = if a
                    .dlls
                    .inputs
                    .get(i)
                    .is_some_and(|x| x.rel_path == d.rel_path)
                {
                    Some(i)
                } else {
                    a.dlls.inputs.iter().position(|x| x.rel_path == d.rel_path)
                }?;
                match a.dlls.infos.get(j)? {
                    Ok(striptease_skse::PluginInfo::Versioned { data, .. }) => {
                        Some(data.author.clone()).filter(|x| !x.is_empty())
                    }
                    _ => None,
                }
            });
            logs::DllOwner {
                stem,
                mod_name: d.mod_name.clone(),
                author,
            }
        })
        .collect()
}

pub(crate) fn log_sources(p: &LoadedProfile) -> logs::LogSources {
    let env = striptease_game::Env::from_system();
    let my_games = crate::manage::game_install(&p.instance).and_then(|i| i.my_games_dir(&env));
    let mut out = logs::LogSources::new(my_games.as_deref(), &p.instance.overwrite_dir);
    for rel in crate::manage::overwrite_logs(&p.instance) {
        out.add_log(&rel, p.instance.overwrite_dir.join(&rel));
    }
    // Plugin logs that are already in a mod.
    let root = p.tree.node(striptease_tree::ROOT);
    let mut todo: Vec<_> = root.lookup(logs::PLUGIN_DIR).into_iter().collect();
    while let Some(n) = todo.pop() {
        let node = p.tree.node(n);
        todo.extend(node.children());
        if node.is_dir() || !logs::is_plugin_dir_log(node.name()) {
            continue;
        }
        let path = node.path();
        // The tree may be older than the last move out of the overwrite folder.
        let file = node
            .providers()
            .iter()
            .rev()
            .map(|&o| p.origin_file(o, &path))
            .find(|f| f.is_file());
        if let (Some(file), Some(rel)) = (file, path.get(logs::PLUGIN_DIR.len() + 1..)) {
            out.add_plugin_dir_log(rel, file);
        }
    }
    out
}

/// SKSE plugin logs and crash logs with the mod each belongs to, newest first.
#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn skse_logs(handle: u32) -> napi::Result<Json> {
    let s = session(handle)?;
    let p = &s.profile;
    Ok(Json(json!(logs::list_logs(
        &log_sources(p),
        &dll_owners(p, &s)
    ))))
}

/// A log by its full path (as listed) or by its name (the newest with that name).
pub(crate) fn find_log(p: &LoadedProfile, name: &str) -> napi::Result<logs::LogFile> {
    let list = logs::list_logs(&log_sources(p), &[]);
    list.iter()
        .find(|l| l.path == Path::new(name))
        .or_else(|| list.iter().find(|l| l.name.eq_ignore_ascii_case(name)))
        .cloned()
        .ok_or_else(|| err(format!("no log named '{name}'")))
}

/// Text of a log (by name, or by path when several have the same name): the end
/// (`max_bytes`) or the lines matching `grep`.
#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn read_skse_log(
    handle: u32,
    name: String,
    grep: Option<String>,
    max_bytes: u32,
) -> napi::Result<Json> {
    let s = session(handle)?;
    let log = find_log(&s.profile, &name)?;
    let (text, truncated) = logs::read_log(
        &log.path,
        grep.as_deref(),
        u64::from(max_bytes.max(1024)),
        400,
    )
    .map_err(err)?;
    Ok(Json(
        json!({ "name": log.name, "path": log.path, "size": log.size, "truncated": truncated, "text": text }),
    ))
}

/// Freeze without a crash log (PLAN Phase 9): the SKSE plugin logs written last in the
/// latest game session with their mods and last lines, a crash log of that session if any,
/// and what the Papyrus log shows (stack dumps, overload, scripts named most, with the mod
/// whose loose `scripts/<name>.pex` wins).
#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn freeze_report(handle: u32) -> napi::Result<Json> {
    let s = session(handle)?;
    let p = &s.profile;
    let env = striptease_game::Env::from_system();
    let papyrus = crate::manage::game_install(&p.instance)
        .and_then(|i| i.my_games_dir(&env))
        .map(|m| striptease_core::fsutil::join_case_insensitive(&m, "Logs/Script/Papyrus.0.log"));
    let report = striptease_tools::freeze::freeze_report(
        &log_sources(p),
        papyrus.as_deref(),
        &dll_owners(p, &s),
    );
    let mut v = serde_json::to_value(&report).map_err(err)?;
    if let Some(list) = v
        .pointer_mut("/papyrus/scripts")
        .and_then(Value::as_array_mut)
    {
        for item in list.iter_mut() {
            let name = item
                .get(0)
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let count = item.get(1).cloned().unwrap_or(Value::Null);
            let owner = p
                .tree
                .node(striptease_tree::ROOT)
                .lookup(&format!("scripts/{name}.pex"))
                .and_then(|n| p.tree.node(n).winner())
                .map(|o| p.tree.origins().name(o).to_string());
            *item = json!({ "script": name, "count": count, "mod": owner });
        }
    }
    v["papyrusLog"] = json!(papyrus);
    Ok(Json(v))
}

/// Names (lower case) of the plugins `plugins.txt` of a profile enables.
fn enabled_plugins(inst: &striptease_core::Instance, profile: &str) -> Vec<String> {
    let (text, _) = inst.plugin_files(profile);
    striptease_core::pluginlist::parse_plugins_txt(&text.unwrap_or_default())
        .into_iter()
        .filter(|(_, active)| *active)
        .map(|(name, _)| name.to_lowercase())
        .collect()
}

/// Plugins `plugins.txt` enables (lower case), read before a program starts.
#[napi(catch_unwind)]
pub fn active_plugins(dir: String, profile: String) -> napi::Result<Vec<String>> {
    let inst = striptease_core::Instance::open(&dir).map_err(err)?;
    Ok(enabled_plugins(&inst, &profile))
}

/// Plugins of `before` (from [`active_plugins`]) that `plugins.txt` no longer enables,
/// with the mod providing each (PLAN Phase 9, Load Order Detective): something switched
/// them off while the program ran. Plugins whose mod was disabled meanwhile do not count.
#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn plugins_switched_off(handle: u32, before: Vec<String>) -> napi::Result<Json> {
    let s = session(handle)?;
    let p = &s.profile;
    let now: HashSet<String> = enabled_plugins(&p.instance, &p.profile)
        .into_iter()
        .collect();
    let inputs = plugin_files(p);
    let off: Vec<Value> = before
        .iter()
        .filter(|n| !now.contains(*n))
        .filter_map(|n| {
            let i = inputs.iter().find(|i| i.name.eq_ignore_ascii_case(n))?;
            let origin = i.origin.as_deref().unwrap_or("game");
            Some(json!({ "plugin": n, "mod": origin }))
        })
        .collect();
    Ok(Json(json!(off)))
}

/// The tree node a crash log's mesh or texture path points at (logs often leave out the
/// `meshes/` or `textures/` folder).
pub(crate) fn resolve_log_asset(
    tree: &striptease_tree::FileTree,
    path: &str,
) -> Option<striptease_tree::NodeId> {
    let prefix = if path.to_ascii_lowercase().ends_with(".nif") {
        "meshes"
    } else {
        "textures"
    };
    let root = tree.node(striptease_tree::ROOT);
    root.lookup(path)
        .or_else(|| root.lookup(&format!("{prefix}/{path}")))
}

/// Summary of a crash log (exception, modules in the call stack with their mods,
/// plugins mentioned, meshes and textures named). Without a name: the newest crash log.
#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn crash_summary(handle: u32, name: Option<String>) -> napi::Result<Json> {
    let s = session(handle)?;
    let p = &s.profile;
    let owners = dll_owners(p, &s);
    let log = match name {
        Some(n) => find_log(p, &n)?,
        None => logs::list_logs(&log_sources(p), &[])
            .into_iter()
            .find(|l| l.kind == logs::LogKind::Crash)
            .ok_or_else(|| err("no crash logs found"))?,
    };
    let bytes = fs::read(&log.path).map_err(err)?;
    let text = String::from_utf8_lossy(&bytes);
    let mut summary = serde_json::to_value(logs::summarize_crash(&text, &owners)).map_err(err)?;
    // Plugins → mods.
    if let Some(list) = summary.get_mut("plugins").and_then(Value::as_array_mut) {
        let inputs = plugin_files(p);
        for item in list.iter_mut() {
            let name = item
                .get(0)
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let count = item.get(1).cloned().unwrap_or(Value::Null);
            let origin = inputs
                .iter()
                .find(|i| i.name.eq_ignore_ascii_case(&name))
                .map(|i| i.origin.clone().unwrap_or_else(|| "game".into()));
            *item = json!({ "plugin": name, "mentions": count, "mod": origin });
        }
    }
    // Files → the mod that wins them, plus the mods it overrides.
    let tree = &p.tree;
    let (mut files, mut missing) = (Vec::new(), Vec::new());
    for path in striptease_tools::logs::asset_paths(&text) {
        match resolve_log_asset(tree, &path) {
            Some(n) => {
                let node = tree.node(n);
                let mut names = node
                    .providers()
                    .iter()
                    .rev()
                    .map(|&o| tree.origins().name(o).to_string());
                files.push(json!({
                    "path": node.path(),
                    "mod": names.next(),
                    "overrides": names.collect::<Vec<_>>(),
                }));
            }
            None => missing.push(path),
        }
    }
    summary["files"] = json!(files);
    summary["missingFiles"] = json!(missing);
    summary["name"] = json!(log.name);
    summary["path"] = json!(log.path);
    summary["modified"] = json!(log.modified);
    Ok(Json(summary))
}
