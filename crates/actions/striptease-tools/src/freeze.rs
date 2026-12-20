//! Freezes without a crash log (PLAN Phase 9, Freeze Detective): which logs were written
//! last before the game hung, what they said at the end, and what Papyrus was busy with.
//!
//! The game session is bounded by the SKSE loader log (written once at launch); without it
//! by a window before the newest SKSE log. A crash log from the same session means it was a
//! crash after all. The code collects the evidence; explaining it is up to the user or
//! Claude.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::Serialize;

use crate::logs::{self, DllOwner, LogFile, LogKind};

/// Without a loader log: logs written up to this long before the newest one count.
const WINDOW_MS: u64 = 2 * 60 * 60 * 1000;
/// Logs listed as last active.
const LAST_LOGS: usize = 8;
const TAIL_LINES: usize = 6;
/// Bytes read from the end of each log.
const TAIL_BYTES: u64 = 64 * 1024;
/// Bytes of the Papyrus log that are searched.
const PAPYRUS_BYTES: u64 = 2 << 20;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ActiveLog {
    pub name: String,
    pub r#mod: Option<String>,
    pub modified: u64,
    /// Last non-empty lines.
    pub tail: Vec<String>,
    /// Lines with error, fail, exception or assert in the part that was read.
    pub errors: u32,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PapyrusReport {
    pub path: PathBuf,
    pub modified: u64,
    /// Written during the session (else Papyrus logging is probably off).
    pub in_session: bool,
    pub tail: Vec<String>,
    pub stack_dumps: u32,
    /// "Suspended stack count" / "overstressed" warnings: the script VM could not keep up.
    pub overstressed: u32,
    pub errors: u32,
    /// Scripts named in the part that was read, most frequent first (name, count).
    pub scripts: Vec<(String, u32)>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FreezeReport {
    /// Milliseconds since the epoch; `None` without any SKSE log.
    pub session_start: Option<u64>,
    /// `loader` (SKSE loader log) or `window` (guessed from the newest log).
    pub session_basis: Option<&'static str>,
    pub session_end: Option<u64>,
    /// A crash log written during the session: it was a crash, not a freeze.
    pub crash_log: Option<String>,
    /// SKSE plugin logs written during the session, the last written first.
    pub last_logs: Vec<ActiveLog>,
    pub papyrus: Option<PapyrusReport>,
}

fn is_loader_log(lower: &str) -> bool {
    lower.ends_with("_loader.log") && lower.starts_with("skse")
}

/// SKSE's own logs (loader, runtime, steam loader): not a plugin.
fn is_skse_own(lower: &str) -> bool {
    lower.starts_with("skse64") || lower.starts_with("sksevr") || lower.starts_with("skse_")
}

fn modified_ms(path: &Path) -> Option<u64> {
    fs::metadata(path)
        .ok()?
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis() as u64)
}

fn is_error_line(l: &str) -> bool {
    let l = l.to_ascii_lowercase();
    ["error", "fail", "exception", "assert"]
        .iter()
        .any(|w| l.contains(w))
}

fn tail_of(text: &str, n: usize) -> Vec<String> {
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim_end)
        .filter(|l| !l.trim().is_empty())
        .collect();
    lines[lines.len().saturating_sub(n)..]
        .iter()
        .map(|l| l.chars().take(400).collect())
        .collect()
}

/// Script names in Papyrus log text: `"Name.psc"` in stack lines and `.Name.Function(`
/// in object references.
pub fn papyrus_scripts(text: &str) -> Vec<(String, u32)> {
    let mut counts: Vec<(String, u32)> = Vec::new();
    let mut add = |name: &str| {
        if name.is_empty() || !name.chars().all(|c| c.is_alphanumeric() || c == '_') {
            return;
        }
        match counts
            .iter_mut()
            .find(|(n, _)| n.eq_ignore_ascii_case(name))
        {
            Some((_, c)) => *c += 1,
            None => counts.push((name.to_string(), 1)),
        }
    };
    for line in text.lines() {
        let mut found = false;
        let mut rest = line;
        while let Some(i) = rest.find(".psc\"") {
            let before = &rest[..i];
            if let Some(q) = before.rfind('"') {
                add(&before[q + 1..]);
                found = true;
            }
            rest = &rest[i + 5..];
        }
        // `[Quest <MyQuest (0A001234)>].MyScript.OnUpdate()` when no file is named.
        if !found
            && let Some(i) = line.find("].")
            && let Some(dot) = line[i + 2..].find('.')
            && line[i + 2 + dot..].contains('(')
        {
            add(&line[i + 2..i + 2 + dot]);
        }
    }
    counts.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    counts
}

fn papyrus_report(path: &Path, session_start: Option<u64>) -> Option<PapyrusReport> {
    let modified = modified_ms(path)?;
    let (text, _) = logs::read_log(path, None, PAPYRUS_BYTES, 0).ok()?;
    let lower = text.to_ascii_lowercase();
    let count = |needles: &[&str]| -> u32 {
        lower
            .lines()
            .filter(|l| needles.iter().any(|n| l.contains(n)))
            .count() as u32
    };
    let mut scripts = papyrus_scripts(&text);
    scripts.truncate(12);
    Some(PapyrusReport {
        path: path.to_path_buf(),
        modified,
        in_session: session_start.is_some_and(|s| modified >= s),
        tail: tail_of(&text, 15),
        stack_dumps: count(&["dumping stack", "dumping stacks"]),
        overstressed: count(&["suspended stack count", "overstressed"]),
        errors: count(&["error:"]),
        scripts,
    })
}

/// The freeze report. `dirs` as for [`logs::list_logs`]; `papyrus_log` is
/// `My Games/<game>/Logs/Script/Papyrus.0.log`.
pub fn freeze_report(
    dirs: &[(PathBuf, Option<LogKind>)],
    papyrus_log: Option<&Path>,
    dlls: &[DllOwner],
) -> FreezeReport {
    let all = logs::list_logs(dirs, dlls);
    let skse: Vec<&LogFile> = all.iter().filter(|l| l.kind == LogKind::Skse).collect();
    let newest = skse.iter().map(|l| l.modified).max();
    let loader = skse
        .iter()
        .filter(|l| is_loader_log(&l.name.to_ascii_lowercase()))
        .map(|l| l.modified)
        .max();
    let (session_start, session_basis) = match (loader, newest) {
        (Some(l), Some(n)) if l <= n && n - l <= 24 * 60 * 60 * 1000 => (Some(l), Some("loader")),
        (_, Some(n)) => (Some(n.saturating_sub(WINDOW_MS)), Some("window")),
        _ => (None, None),
    };
    let in_session = |l: &LogFile| session_start.is_some_and(|s| l.modified >= s);
    let crash_log = all
        .iter()
        .filter(|l| l.kind == LogKind::Crash && in_session(l))
        .max_by_key(|l| l.modified)
        .map(|l| l.name.clone());
    let last_logs = skse
        .iter()
        .filter(|l| in_session(l) && !is_skse_own(&l.name.to_ascii_lowercase()))
        .take(LAST_LOGS)
        .map(|l| {
            let text = logs::read_log(&l.path, None, TAIL_BYTES, 0)
                .map(|(t, _)| t)
                .unwrap_or_default();
            ActiveLog {
                name: l.name.clone(),
                r#mod: l.r#mod.clone(),
                modified: l.modified,
                tail: tail_of(&text, TAIL_LINES),
                errors: text.lines().filter(|x| is_error_line(x)).count() as u32,
            }
        })
        .collect();
    FreezeReport {
        session_start,
        session_basis,
        session_end: newest,
        crash_log,
        last_logs,
        papyrus: papyrus_log.and_then(|p| papyrus_report(p, session_start)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, SystemTime};

    /// The report only compares log times with each other, so "now" is a fixed point.
    fn write_at(path: &Path, text: &str, secs_ago: u64) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
        let now = SystemTime::UNIX_EPOCH + Duration::from_secs(1_800_000_000);
        let t = now - Duration::from_secs(secs_ago);
        fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(t)
            .unwrap();
    }

    #[test]
    fn finds_scripts_in_papyrus_logs() {
        let text = r#"[12/10/2026 - 08:00:01PM] error: Cannot call GetName() on a None object
stack:
	[alias Player on quest MyQuest (0A001234)].MyAliasScript.OnUpdate() - "MyAliasScript.psc" Line 42
	[alias Player on quest MyQuest (0A001234)].MyAliasScript.Tick() - "MyAliasScript.psc" Line 10
[12/10/2026 - 08:00:02PM] [Quest <Other (0B000800)>].OtherScript.OnInit()
[12/10/2026 - 08:00:03PM] Suspended stack count is over our warning threshold, dumping stacks:
"#;
        assert_eq!(
            papyrus_scripts(text),
            vec![
                ("MyAliasScript".to_string(), 2),
                ("OtherScript".to_string(), 1)
            ]
        );
    }

    #[test]
    fn reports_the_last_session() {
        let root = std::env::temp_dir().join(format!("st-freeze-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let skse = root.join("SKSE");
        // An old session, then the last one (loader at launch).
        write_at(&skse.join("OldMod.log"), "old\n", 3 * 86400);
        write_at(&skse.join("skse64_loader.log"), "loader\n", 600);
        write_at(&skse.join("skse64.log"), "plugin loaded\n", 590);
        write_at(
            &skse.join("EngineFixes.log"),
            "a\nb\nerror: patch failed\n",
            300,
        );
        write_at(
            &skse.join("po3_PapyrusExtender.log"),
            "x\n\nlast words\n",
            30,
        );
        let crash_dir = skse.join("Crashlogs");
        write_at(&crash_dir.join("crash-old.log"), "old crash\n", 2 * 86400);
        let papyrus = root.join("Logs/Script/Papyrus.0.log");
        write_at(
            &papyrus,
            "Suspended stack count is over our warning threshold, dumping stacks:\n\tframe - \"Spam.psc\" Line 1\n",
            20,
        );
        let dirs = vec![
            (crash_dir.clone(), Some(LogKind::Crash)),
            (skse.clone(), None),
        ];
        let dlls = vec![
            DllOwner {
                stem: "po3_PapyrusExtender".into(),
                mod_name: "Papyrus Extender".into(),
                author: None,
            },
            DllOwner {
                stem: "EngineFixes".into(),
                mod_name: "SSE Engine Fixes".into(),
                author: None,
            },
        ];
        let r = freeze_report(&dirs, Some(&papyrus), &dlls);
        assert_eq!(r.session_basis, Some("loader"));
        assert_eq!(r.crash_log, None);
        let names: Vec<&str> = r.last_logs.iter().map(|l| l.name.as_str()).collect();
        assert_eq!(names, ["po3_PapyrusExtender.log", "EngineFixes.log"]);
        assert_eq!(r.last_logs[0].r#mod.as_deref(), Some("Papyrus Extender"));
        assert_eq!(r.last_logs[0].tail, ["x", "last words"]);
        assert_eq!(r.last_logs[1].errors, 1);
        let p = r.papyrus.as_ref().unwrap();
        assert!(p.in_session && p.overstressed == 1 && p.stack_dumps == 1);
        assert_eq!(p.scripts, vec![("Spam".to_string(), 1)]);

        // A crash log from this session: it was a crash.
        write_at(&crash_dir.join("crash-new.log"), "crash\n", 10);
        let r = freeze_report(&dirs, None, &dlls);
        assert_eq!(r.crash_log.as_deref(), Some("crash-new.log"));
        let _ = fs::remove_dir_all(&root);
    }
}
