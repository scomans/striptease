//! SKSE plugin logs and crash logs (PLAN 4.10: SKSE-Log-Tab, crash log viewer; the AI
//! gets them as MCP tools from Phase 7 on).
//!
//! Where they are:
//! - SKSE plugin logs: `Documents/My Games/<game>/SKSE/*.log` (in the Wine prefix on Linux).
//!   SKSE for 1.6.117x has a path bug that writes them to `My Games/SKYRIM.INI/SKSE/`
//!   instead; that folder is searched too.
//! - Crash Logger SSE: `crash-*.log` in the same folder; Trainwreck: `SKSE/Crashlogs/`.
//! - .NET Script Framework: `Data/NetScriptFramework/Crash/Crash_*.txt` (written through
//!   the overlay, so it lands in the overwrite folder).
//! - Some plugins write next to their DLL (`Data/SKSE/Plugins/**/*.log`): in the overwrite
//!   folder, or in the mod an overwrite rule moved them to.
//! - Files of the overwrite folder that a rule marks as logs.
//!
//! Log → mod: by the DLL name (log name without `.log`/`_log`; exact, else a common prefix
//! of at least 5 characters), else by the plugin author (`SKSEPluginVersionData`) when the
//! author has a single DLL.

use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::Serialize;
use striptease_core::fsutil::join_case_insensitive;

/// An SKSE DLL of the profile and the mod that provides it.
#[derive(Debug, Clone)]
pub struct DllOwner {
    /// File name without `.dll`.
    pub stem: String,
    pub mod_name: String,
    pub author: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LogKind {
    Skse,
    Crash,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogFile {
    pub name: String,
    pub path: PathBuf,
    pub kind: LogKind,
    pub size: u64,
    /// Milliseconds since the epoch.
    pub modified: u64,
    pub r#mod: Option<String>,
    /// How the mod was found: `dll`, `prefix`, `author`.
    pub matched_by: Option<&'static str>,
}

/// Folder below `Data` where SKSE plugins live, and some write their logs.
pub const PLUGIN_DIR: &str = "SKSE/Plugins";

/// Whether a file below [`PLUGIN_DIR`] is a log. Only `.log`: text files there are
/// usually readmes or configuration.
pub fn is_plugin_dir_log(path: &str) -> bool {
    path.to_ascii_lowercase().ends_with(".log")
}

/// Where the logs of a profile are.
#[derive(Debug, Default)]
pub struct LogSources {
    /// Folders to list; the kind, if all logs of the folder have the same.
    folders: Vec<(PathBuf, Option<LogKind>)>,
    /// Single logs below `Data`: lowercase path relative to it, and the file.
    files: Vec<(String, PathBuf)>,
}

impl LogSources {
    /// The SKSE folder of `My Games` (and of the misnamed `My Games/SKYRIM.INI` folder some
    /// SKSE builds write to), its `Crashlogs`, the .NET Script Framework crash folder in the
    /// overwrite folder, and the logs in the overwrite folder's [`PLUGIN_DIR`].
    pub fn new(my_games: Option<&Path>, overwrite: &Path) -> Self {
        let mut out = Self::default();
        if let Some(m) = my_games {
            let misnamed = m.parent().map(|p| join_case_insensitive(p, "SKYRIM.INI"));
            for base in std::iter::once(m.to_path_buf()).chain(misnamed) {
                let skse = join_case_insensitive(&base, "SKSE");
                out.folders
                    .push((skse.join("Crashlogs"), Some(LogKind::Crash)));
                out.folders.push((skse, None));
            }
        }
        out.folders.push((
            join_case_insensitive(overwrite, "NetScriptFramework/Crash"),
            Some(LogKind::Crash),
        ));
        let plugins = join_case_insensitive(overwrite, PLUGIN_DIR);
        for rel in striptease_core::overwrite_rules::list_files(&plugins) {
            out.add_plugin_dir_log(&rel, plugins.join(&rel));
        }
        out
    }

    /// Adds a log a mod has at `rel` below [`PLUGIN_DIR`] (other files are ignored). A copy
    /// in the overwrite folder is newer and hides it: the game wrote it since the log was
    /// moved into the mod.
    pub fn add_plugin_dir_log(&mut self, rel: &str, file: PathBuf) {
        if is_plugin_dir_log(rel) {
            self.add_log(&format!("{PLUGIN_DIR}/{rel}"), file);
        }
    }

    /// Adds a file that is known to be a log, with its path below `Data`. The first file
    /// added for a path hides later ones, so add those of the overwrite folder first.
    pub fn add_log(&mut self, rel: &str, file: PathBuf) {
        let key = rel.to_lowercase();
        if !self.files.iter().any(|(k, _)| *k == key) {
            self.files.push((key, file));
        }
    }
}

fn is_crash_name(lower: &str) -> bool {
    lower.starts_with("crash") || lower.contains("crashlog")
}

fn log_stem(name: &str) -> String {
    let mut s = name.to_ascii_lowercase();
    for suffix in [".log", ".txt"] {
        if let Some(x) = s.strip_suffix(suffix) {
            s = x.to_string();
            break;
        }
    }
    for suffix in ["_log", "-log", " log", ".log"] {
        if let Some(x) = s.strip_suffix(suffix) {
            s = x.to_string();
            break;
        }
    }
    s
}

/// The mod a log belongs to.
pub fn owner_of(log_name: &str, dlls: &[DllOwner]) -> Option<(String, &'static str)> {
    let stem = log_stem(log_name);
    if let Some(d) = dlls.iter().find(|d| d.stem.eq_ignore_ascii_case(&stem)) {
        return Some((d.mod_name.clone(), "dll"));
    }
    let best = dlls
        .iter()
        .filter_map(|d| {
            let s = d.stem.to_ascii_lowercase();
            let common = s
                .bytes()
                .zip(stem.bytes())
                .take_while(|(a, b)| a == b)
                .count();
            let shorter = s.len().min(stem.len());
            (common >= 5 && common == shorter).then_some((common, d))
        })
        .max_by_key(|(c, _)| *c);
    if let Some((_, d)) = best {
        return Some((d.mod_name.clone(), "prefix"));
    }
    let mut by_author = dlls.iter().filter(|d| {
        d.author.as_deref().is_some_and(|a| {
            let a: String = a
                .chars()
                .filter(|c| c.is_alphanumeric())
                .collect::<String>()
                .to_ascii_lowercase();
            a.len() >= 5 && stem.replace(['_', '-', ' '], "").starts_with(&a)
        })
    });
    match (by_author.next(), by_author.next()) {
        (Some(d), None) => Some((d.mod_name.clone(), "author")),
        _ => None,
    }
}

fn log_file(path: PathBuf, kind: Option<LogKind>, dlls: &[DllOwner]) -> Option<LogFile> {
    let meta = fs::metadata(&path).ok().filter(|m| m.is_file())?;
    let name = path.file_name()?.to_string_lossy().into_owned();
    let kind = kind.unwrap_or(if is_crash_name(&name.to_ascii_lowercase()) {
        LogKind::Crash
    } else {
        LogKind::Skse
    });
    let (owner, matched_by) = match kind {
        LogKind::Skse => owner_of(&name, dlls).unzip(),
        LogKind::Crash => (None, None),
    };
    Some(LogFile {
        name,
        path,
        kind,
        size: meta.len(),
        modified: meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0),
        r#mod: owner,
        matched_by,
    })
}

/// All logs of `sources`, newest first.
pub fn list_logs(sources: &LogSources, dlls: &[DllOwner]) -> Vec<LogFile> {
    let mut out: Vec<LogFile> = Vec::new();
    for (dir, kind) in &sources.folders {
        let Ok(rd) = fs::read_dir(dir) else { continue };
        for e in rd.flatten() {
            let lower = e.file_name().to_string_lossy().to_ascii_lowercase();
            if lower.ends_with(".log") || lower.ends_with(".txt") {
                out.extend(log_file(e.path(), *kind, dlls));
            }
        }
    }
    for (_, file) in &sources.files {
        // A marked file can be in one of the folders, too.
        if !out.iter().any(|l| l.path == *file) {
            out.extend(log_file(file.clone(), None, dlls));
        }
    }
    out.sort_by(|a, b| b.modified.cmp(&a.modified).then(a.name.cmp(&b.name)));
    out
}

/// Reads a log as text: the last `max_bytes`, or only lines containing `grep`
/// (case-insensitive, at most `max_lines`).
pub fn read_log(
    path: &Path,
    grep: Option<&str>,
    max_bytes: u64,
    max_lines: usize,
) -> std::io::Result<(String, bool)> {
    let mut f = fs::File::open(path)?;
    let len = f.metadata()?.len();
    if let Some(q) = grep.filter(|q| !q.is_empty()) {
        let mut buf = Vec::new();
        f.take(256 << 20).read_to_end(&mut buf)?;
        let text = String::from_utf8_lossy(&buf);
        let q = q.to_lowercase();
        let lines: Vec<&str> = text
            .lines()
            .filter(|l| l.to_lowercase().contains(&q))
            .collect();
        let cut = lines.len() > max_lines;
        return Ok((lines[..lines.len().min(max_lines)].join("\n"), cut));
    }
    let start = len.saturating_sub(max_bytes);
    f.seek(SeekFrom::Start(start))?;
    let mut buf = Vec::new();
    f.read_to_end(&mut buf)?;
    let mut text = String::from_utf8_lossy(&buf).into_owned();
    if start > 0 {
        // Start at a line boundary.
        if let Some(i) = text.find('\n') {
            text.drain(..=i);
        }
    }
    Ok((text, start > 0))
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModuleHit {
    pub module: String,
    /// Frames of the probable call stack in this module.
    pub frames: u32,
    /// Position of its first frame (0 = top).
    pub first_frame: u32,
    pub r#mod: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CrashSummary {
    /// Program and logger lines from the top of the log.
    pub header: Vec<String>,
    pub exception: Option<String>,
    /// Modules in the probable call stack, most relevant first (game executable last).
    pub modules: Vec<ModuleHit>,
    /// Plugin files mentioned in the log (relevant objects), most mentioned first.
    pub plugins: Vec<(String, u32)>,
    /// First lines of the probable call stack.
    pub call_stack: Vec<String>,
}

fn module_in(line: &str) -> Option<String> {
    // "... SomePlugin.dll+0012345", "(SkyrimSE.exe+C1E3F2)"
    let l = line.to_ascii_lowercase();
    for ext in [".dll+", ".exe+", ".dll ", ".exe "] {
        if let Some(i) = l.find(ext) {
            let end = i + 4;
            let start = line[..i]
                .rfind(|c: char| c.is_whitespace() || c == '(' || c == '\t' || c == ']')
                .map(|s| s + 1)
                .unwrap_or(0);
            let m = line[start..end].trim();
            if !m.is_empty() && !m.starts_with("0x") {
                return Some(m.to_string());
            }
        }
    }
    None
}

fn plugin_names(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let lower = line.to_ascii_lowercase();
    for ext in [".esp", ".esm", ".esl"] {
        let mut from = 0;
        while let Some(i) = lower[from..].find(ext) {
            let end = from + i + 4;
            let after = lower.as_bytes().get(end).copied();
            if after.is_none_or(|c| !c.is_ascii_alphanumeric()) {
                let before = &line[..from + i];
                let start = [
                    before
                        .rfind(['"', '(', '[', '\t', '`', '\''])
                        .map(|s| s + 1),
                    before.rfind(": ").map(|s| s + 2),
                    before.rfind("> ").map(|s| s + 2),
                    before.rfind(", ").map(|s| s + 2),
                ]
                .into_iter()
                .flatten()
                .max()
                .unwrap_or(0);
                let name = line[start..end].trim().trim_start_matches("File: ").trim();
                if !name.is_empty() && name.len() < 200 {
                    out.push(name.to_string());
                }
            }
            from = end;
        }
    }
    out
}

/// Mesh and texture paths named in a crash log (`.nif`, `.dds`), `/`-separated, without a
/// leading `Data/`, in order of first mention, without duplicates.
pub fn asset_paths(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in text.lines() {
        let lower = line.to_ascii_lowercase();
        for ext in [".nif", ".dds"] {
            let mut from = 0;
            while let Some(i) = lower[from..].find(ext) {
                let end = from + i + 4;
                from = end;
                if lower
                    .as_bytes()
                    .get(end)
                    .is_some_and(|c| c.is_ascii_alphanumeric())
                {
                    continue;
                }
                let before = &line[..end - 4];
                // Quoted paths may contain spaces; otherwise stop at a space or bracket.
                let quote = before.rfind(['"', '\'']);
                let start = match quote {
                    Some(q) if !line[q + 1..end].contains(['"', '\'']) => q + 1,
                    _ => before
                        .rfind(|c: char| c.is_whitespace() || "([{:=,".contains(c))
                        .map_or(0, |p| p + 1),
                };
                let mut path = line[start..end].trim().replace('\\', "/");
                while path.starts_with('/') {
                    path.remove(0);
                }
                if path.len() > 4 && path.to_ascii_lowercase().starts_with("data/") {
                    path.drain(..5);
                }
                if path.len() > 4
                    && path.len() < 260
                    && !out.iter().any(|p| p.eq_ignore_ascii_case(&path))
                {
                    out.push(path);
                }
            }
        }
    }
    out
}

/// Summary of a crash log (Crash Logger SSE, Trainwreck, .NET Script Framework).
pub fn summarize_crash(text: &str, dlls: &[DllOwner]) -> CrashSummary {
    let mut header = Vec::new();
    let mut exception = None;
    let mut modules: Vec<ModuleHit> = Vec::new();
    let mut call_stack = Vec::new();
    let mut plugins: Vec<(String, u32)> = Vec::new();
    let mut in_stack = false;
    let mut frame = 0u32;
    let mut in_plugin_list = false;
    for line in text.lines() {
        let t = line.trim();
        let upper = t.to_ascii_uppercase();
        if header.len() < 3 && !t.is_empty() && exception.is_none() && !upper.contains("EXCEPTION")
        {
            header.push(t.to_string());
        }
        if exception.is_none() && upper.contains("EXCEPTION") {
            exception = Some(t.to_string());
        }
        if upper.starts_with("PROBABLE CALL STACK")
            || upper.starts_with("PROBABLE CALLSTACK")
            || upper == "CALL STACK:"
        {
            in_stack = true;
            continue;
        }
        // An empty line after the frames or the next section header ("REGISTERS:")
        // ends the stack.
        if in_stack && ((t.is_empty() && frame > 0) || (t.ends_with(':') && !t.starts_with('['))) {
            in_stack = false;
        }
        // The game's plugin list at the end mentions every plugin: not evidence.
        if upper.starts_with("PLUGINS:")
            || upper.starts_with("GAME PLUGINS")
            || upper.starts_with("LOADED PLUGINS")
        {
            in_plugin_list = true;
        } else if in_plugin_list && t.ends_with(':') && !t.starts_with('[') {
            in_plugin_list = false;
        }
        if in_stack && !t.is_empty() {
            if call_stack.len() < 15 {
                call_stack.push(t.to_string());
            }
            if let Some(m) = module_in(t) {
                match modules
                    .iter_mut()
                    .find(|h| h.module.eq_ignore_ascii_case(&m))
                {
                    Some(h) => h.frames += 1,
                    None => modules.push(ModuleHit {
                        r#mod: dlls
                            .iter()
                            .find(|d| format!("{}.dll", d.stem).eq_ignore_ascii_case(&m))
                            .map(|d| d.mod_name.clone()),
                        module: m,
                        frames: 1,
                        first_frame: frame,
                    }),
                }
            }
            frame += 1;
        } else if !in_plugin_list {
            for p in plugin_names(t) {
                match plugins.iter_mut().find(|(n, _)| n.eq_ignore_ascii_case(&p)) {
                    Some((_, c)) => *c += 1,
                    None => plugins.push((p, 1)),
                }
            }
        }
    }
    // Game and system modules are rarely the cause; keep them, but last.
    let is_game = |m: &str| {
        let l = m.to_ascii_lowercase();
        l.starts_with("skyrim")
            || l.starts_with("kernel")
            || l.starts_with("ntdll")
            || l.starts_with("kernelbase")
            || l.starts_with("ucrtbase")
            || l.starts_with("vcruntime")
            || l.starts_with("msvcp")
    };
    modules.sort_by_key(|h| (is_game(&h.module), h.first_frame));
    plugins.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    plugins.truncate(30);
    CrashSummary {
        header,
        exception,
        modules,
        plugins,
        call_stack,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dlls() -> Vec<DllOwner> {
        vec![
            DllOwner {
                stem: "po3_PapyrusExtender".into(),
                mod_name: "Papyrus Extender".into(),
                author: Some("powerofthree".into()),
            },
            DllOwner {
                stem: "EngineFixes".into(),
                mod_name: "SSE Engine Fixes".into(),
                author: Some("aers".into()),
            },
            DllOwner {
                stem: "MCMHelper".into(),
                mod_name: "MCM Helper".into(),
                author: Some("Ryan McKenzie".into()),
            },
        ]
    }

    #[test]
    fn finds_asset_paths() {
        let log = r#"POSSIBLE RELEVANT OBJECTS (2):
	[  12] NiNode(Name: `HelmetRoot`)
		File: "meshes\armor\my helmet\helmet.nif"
	[  30] BSShaderTextureSet
		Texture: textures\armor\helmet_d.dds, Data\Textures\Armor\Helmet_N.DDS
	RSP+40 (char*) "MESHES\ARMOR\MY HELMET\HELMET.NIF"
	not a path: something.nifty
"#;
        assert_eq!(
            asset_paths(log),
            [
                "meshes/armor/my helmet/helmet.nif",
                "textures/armor/helmet_d.dds",
                "Textures/Armor/Helmet_N.DDS",
            ]
        );
    }

    #[test]
    fn maps_logs_to_mods() {
        let d = dlls();
        assert_eq!(
            owner_of("po3_PapyrusExtender.log", &d).unwrap(),
            ("Papyrus Extender".into(), "dll")
        );
        assert_eq!(
            owner_of("EngineFixes_log.log", &d).unwrap(),
            ("SSE Engine Fixes".into(), "dll")
        );
        // "MCMHelper" is a prefix of the log name (≥ 5 characters).
        assert_eq!(owner_of("MCMHelperSettings.log", &d).unwrap().1, "prefix");
        assert_eq!(
            owner_of("RyanMcKenzie_misc.log", &d).unwrap(),
            ("MCM Helper".into(), "author")
        );
        assert!(owner_of("Engi.log", &d).is_none());
        assert!(owner_of("skse64.log", &d).is_none());
    }

    #[test]
    fn lists_and_reads_logs() {
        let tmp = tempfile::tempdir().unwrap();
        let my_games = tmp.path().join("My Games/Skyrim Special Edition");
        let skse = my_games.join("SKSE");
        fs::create_dir_all(skse.join("Crashlogs")).unwrap();
        fs::write(skse.join("po3_PapyrusExtender.log"), "a\nb\nError: x\nc\n").unwrap();
        fs::write(skse.join("crash-2026-12-01-10-00-00.log"), "crash").unwrap();
        fs::write(skse.join("Crashlogs/crash-x.log"), "crash").unwrap();
        let misnamed = tmp.path().join("My Games/SKYRIM.INI/SKSE");
        fs::create_dir_all(&misnamed).unwrap();
        fs::write(misnamed.join("MCMHelper.log"), "x").unwrap();
        let ow = tmp.path().join("overwrite");
        let logs = list_logs(&LogSources::new(Some(&my_games), &ow), &dlls());
        assert_eq!(logs.len(), 4);
        assert!(
            logs.iter()
                .any(|l| l.name == "MCMHelper.log" && l.kind == LogKind::Skse)
        );
        let pe = logs.iter().find(|l| l.name.starts_with("po3")).unwrap();
        assert_eq!(pe.kind, LogKind::Skse);
        assert_eq!(pe.r#mod.as_deref(), Some("Papyrus Extender"));
        assert_eq!(logs.iter().filter(|l| l.kind == LogKind::Crash).count(), 2);
        let (text, cut) = read_log(&pe.path, Some("error"), 1000, 10).unwrap();
        assert_eq!((text.as_str(), cut), ("Error: x", false));
        let (text, cut) = read_log(&pe.path, None, 4, 10).unwrap();
        assert_eq!((text.as_str(), cut), ("c\n", true));
    }

    #[test]
    fn lists_marked_files_once() {
        let tmp = tempfile::tempdir().unwrap();
        let ow = tmp.path().join("overwrite");
        let moved = tmp.path().join("mods/SKSE Logs");
        for dir in [
            ow.join("NetScriptFramework/Crash"),
            ow.join("Foo"),
            moved.join("Foo"),
        ] {
            fs::create_dir_all(dir).unwrap();
        }
        let crash = "NetScriptFramework/Crash/Crash_1.txt";
        fs::write(ow.join(crash), "x").unwrap();
        fs::write(ow.join("Foo/debug.txt"), "new").unwrap();
        fs::write(moved.join("Foo/debug.txt"), "old").unwrap();
        let mut sources = LogSources::new(None, &ow);
        sources.add_log(crash, ow.join(crash));
        sources.add_log("Foo/debug.txt", ow.join("Foo/debug.txt"));
        sources.add_log("foo/Debug.txt", moved.join("Foo/debug.txt"));
        let mut got: Vec<_> = list_logs(&sources, &[])
            .into_iter()
            .map(|l| l.path)
            .collect();
        got.sort();
        assert_eq!(got, [ow.join("Foo/debug.txt"), ow.join(crash)]);
    }

    #[test]
    fn lists_logs_written_next_to_the_dlls() {
        let tmp = tempfile::tempdir().unwrap();
        let ow = tmp.path().join("overwrite");
        // Folder names on disk may be spelled differently.
        let written = ow.join("skse/plugins");
        let moved = tmp.path().join("mods/SKSE Logs/SKSE/Plugins");
        for dir in [&written, &moved] {
            fs::create_dir_all(dir.join("Sub")).unwrap();
        }
        fs::write(written.join("MCMHelper.log"), "new").unwrap();
        fs::write(written.join("readme.txt"), "not a log").unwrap();
        fs::write(moved.join("mcmhelper.log"), "old").unwrap();
        fs::write(moved.join("Sub/EngineFixes.log"), "x").unwrap();
        let mut sources = LogSources::new(None, &ow);
        for rel in ["mcmhelper.log", "Sub/EngineFixes.log", "gone.log", "a.ini"] {
            sources.add_plugin_dir_log(rel, moved.join(rel));
        }
        let mut logs = list_logs(&sources, &dlls());
        logs.sort_by(|a, b| a.name.cmp(&b.name));
        // The same files: on Windows the listed path may keep the spelling asked for.
        let on_disk = |p: &Path| fs::canonicalize(p).unwrap();
        let got: Vec<_> = logs
            .iter()
            .map(|l| (on_disk(&l.path), l.r#mod.as_deref()))
            .collect();
        assert_eq!(
            got,
            [
                (
                    on_disk(&moved.join("Sub/EngineFixes.log")),
                    Some("SSE Engine Fixes")
                ),
                (on_disk(&written.join("MCMHelper.log")), Some("MCM Helper")),
            ]
        );
    }

    #[test]
    fn summarizes_a_crash_logger_log() {
        let log = "Skyrim SSE v1.6.1170\n\
            CrashLoggerSSE v1-15-0-0 Nov 1 2026\n\
            \n\
            Unhandled exception \"EXCEPTION_ACCESS_VIOLATION\" at 0x7FF6A1B2C3D4 SkyrimSE.exe+0C1E3F2\n\
            \n\
            PROBABLE CALL STACK:\n\
            \t[ 0] 0x7FF6A1B2C3D4 SkyrimSE.exe+0C1E3F2\n\
            \t[ 1] 0x7FFA00001234 po3_PapyrusExtender.dll+0001234\n\
            \t[ 2] 0x7FFA00001299 po3_PapyrusExtender.dll+0001299\n\
            \t[ 3] 0x7FFB00000001 SomethingElse.dll+0000001\n\
            \n\
            REGISTERS:\n\
            \tRAX 0x0 (TESObjectREFR*) File: \"Immersive Patrols.esp\"\n\
            STACK:\n\
            \t[RSP+8] (Actor*) File: \"Immersive Patrols.esp\" Modified by: Skyrim.esm -> Patch.esp\n\
            PLUGINS:\n\
            \t[00] Skyrim.esm\n\
            \t[FE:000] Unrelated.esl\n";
        let s = summarize_crash(log, &dlls());
        assert_eq!(s.header[0], "Skyrim SSE v1.6.1170");
        assert!(s.exception.unwrap().contains("ACCESS_VIOLATION"));
        let mods: Vec<_> = s
            .modules
            .iter()
            .map(|m| (m.module.as_str(), m.frames))
            .collect();
        assert_eq!(
            mods,
            [
                ("po3_PapyrusExtender.dll", 2),
                ("SomethingElse.dll", 1),
                ("SkyrimSE.exe", 1)
            ]
        );
        assert_eq!(s.modules[0].r#mod.as_deref(), Some("Papyrus Extender"));
        assert_eq!(s.plugins[0], ("Immersive Patrols.esp".to_string(), 2));
        assert!(!s.plugins.iter().any(|(p, _)| p == "Unrelated.esl"));
        assert_eq!(s.call_stack.len(), 4);
    }
}
