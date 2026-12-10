//! MO2's files for Nexus data:
//! - `<archive>.meta` next to a download (what MO2 writes after a Nexus download),
//! - the Nexus fields of a mod's `meta.ini` (`newestVersion`, `lastNexusQuery`, …).
//!
//! Existing keys we do not know stay as they are.

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use striptease_core::fsutil::write_atomic;
use striptease_core::qtini::IniEdit;

use crate::{NexusError, Result};

/// What we know about a download from Nexus.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadInfo {
    /// MO2's game name (`SkyrimSE`).
    pub game_name: String,
    pub mod_id: i64,
    pub file_id: i64,
    pub mod_name: String,
    /// File title on Nexus.
    pub name: String,
    pub version: String,
    /// Nexus file category (1 main, 2 update, 3 optional, …).
    pub file_category: u32,
    /// Nexus mod category.
    pub category: u32,
    pub description: String,
}

pub fn meta_path(archive: &Path) -> PathBuf {
    let mut p = archive.as_os_str().to_owned();
    p.push(".meta");
    PathBuf::from(p)
}

fn read_text(path: &Path) -> String {
    fs::read(path)
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .unwrap_or_default()
}

/// Writes (or updates) `<archive>.meta` like MO2 after a Nexus download.
pub fn write_download_meta(archive: &Path, d: &DownloadInfo) -> Result<()> {
    let path = meta_path(archive);
    let old = read_text(&path);
    let mut e = IniEdit::new(if old.trim().is_empty() {
        "[General]\r\n"
    } else {
        &old
    });
    let g = |e: &mut IniEdit, k: &str, v: &str| {
        e.set("General", k, v);
    };
    g(&mut e, "gameName", &d.game_name);
    g(&mut e, "modID", &d.mod_id.to_string());
    g(&mut e, "fileID", &d.file_id.to_string());
    g(&mut e, "name", &d.name);
    g(&mut e, "modName", &d.mod_name);
    g(&mut e, "version", &d.version);
    g(&mut e, "newestVersion", &d.version);
    g(&mut e, "category", &d.category.to_string());
    g(&mut e, "fileCategory", &d.file_category.to_string());
    g(&mut e, "repository", "Nexus");
    if !d.description.is_empty() {
        g(&mut e, "description", &d.description);
    }
    if old.trim().is_empty() {
        g(&mut e, "installed", "false");
        g(&mut e, "uninstalled", "false");
        g(&mut e, "paused", "false");
        g(&mut e, "removed", "false");
    }
    write_atomic(&path, e.finish().as_bytes()).map_err(NexusError::io(&path))
}

/// Sets `removed` (hidden from MO2's download list) in a download's `.meta`.
pub fn set_download_hidden(archive: &Path, hidden: bool) -> Result<()> {
    let path = meta_path(archive);
    let old = read_text(&path);
    let mut e = IniEdit::new(if old.trim().is_empty() {
        "[General]\r\n"
    } else {
        &old
    });
    e.set("General", "removed", if hidden { "true" } else { "false" });
    write_atomic(&path, e.finish().as_bytes()).map_err(NexusError::io(&path))
}

/// Endorsement state as MO2 stores it in `meta.ini` (`endorsed`).
pub fn endorsed_value(status: &str) -> Option<&'static str> {
    match status.to_ascii_lowercase().as_str() {
        "endorsed" => Some("1"),
        "abstained" => Some("3"),
        "undecided" => Some("0"),
        _ => None,
    }
}

/// Nexus fields for `meta.ini`, written after an update check.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ModNexusFields {
    pub newest_version: Option<String>,
    /// ISO time of this query.
    pub last_query: Option<String>,
    /// ISO time of the mod's last change on Nexus.
    pub last_modified: Option<String>,
    pub nexus_category: Option<u32>,
    pub endorsed: Option<&'static str>,
    /// Set the installed version (version correction).
    pub version: Option<String>,
    /// `Some("")` clears the ignored version.
    pub ignored_version: Option<String>,
    /// The mod's web page (`url`); `Some("")` clears it.
    pub url: Option<String>,
}

/// Seconds since 1970 → `2026-12-06T12:00:00Z` (what Qt's `Qt::ISODate` writes).
pub fn iso_time(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // Civil from days (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

/// Updates the Nexus fields of `<mod>/meta.ini` (creates `[General]` if needed).
pub fn write_mod_fields(mod_dir: &Path, f: &ModNexusFields) -> Result<()> {
    let path = mod_dir.join("meta.ini");
    let old = read_text(&path);
    let mut e = IniEdit::new(if old.trim().is_empty() {
        "[General]\r\n"
    } else {
        &old
    });
    if let Some(v) = &f.newest_version {
        e.set("General", "newestVersion", v);
    }
    if let Some(v) = &f.version {
        e.set("General", "version", v);
    }
    if let Some(v) = &f.ignored_version {
        e.set("General", "ignoredVersion", v);
    }
    if let Some(v) = &f.url {
        e.set("General", "url", v);
    }
    if let Some(v) = &f.last_query {
        e.set("General", "lastNexusQuery", v);
    }
    if let Some(v) = &f.last_modified {
        e.set("General", "lastNexusUpdate", v);
        e.set("General", "nexusLastModified", v);
    }
    if let Some(c) = f.nexus_category {
        e.set("General", "nexusCategory", &c.to_string());
    }
    if let Some(v) = f.endorsed {
        e.set("General", "endorsed", v);
    }
    let text = e.finish();
    if text == old {
        return Ok(());
    }
    write_atomic(&path, text.as_bytes()).map_err(NexusError::io(&path))
}

/// Nexus mod id and version read from a Nexus archive name (PLAN Phase 9, AutoMeta).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArchiveName {
    pub mod_id: i64,
    /// Empty if the name carries none.
    pub version: String,
}

fn is_unix_time(seg: &str) -> bool {
    seg.len() == 10
        && seg.bytes().all(|b| b.is_ascii_digit())
        && seg
            .parse::<u64>()
            .is_ok_and(|t| (1_000_000_000..4_000_000_000).contains(&t))
}

fn version_like(seg: &str) -> bool {
    let rest = seg.strip_prefix(['v', 'V']).unwrap_or(seg);
    rest.bytes().next().is_some_and(|b| b.is_ascii_digit())
        && seg.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// Reads mod id and version from a file name the way Nexus builds it:
/// `<name>-<mod id>-<version, dots as dashes>-<unix time>.<ext>`, e.g.
/// `SkyUI_5_2_SE-12604-5-2SE-1572468787.7z` → 12604, `5.2SE`.
///
/// Without the trailing timestamp (renamed or older archives) the id must have at least
/// three digits and a version must follow, so plain names like `Mod-2-0.zip` are not
/// taken for Nexus names.
pub fn parse_archive_name(file: &str) -> Option<ArchiveName> {
    let name = file.rsplit(['/', '\\']).next().unwrap_or(file);
    let stem = match name.rsplit_once('.') {
        Some((stem, ext)) if ext.len() <= 4 && ext.bytes().all(|b| b.is_ascii_alphanumeric()) => {
            stem
        }
        _ => name,
    };
    let mut segs: Vec<&str> = stem.split('-').collect();
    let stamped = segs.len() >= 3 && is_unix_time(segs[segs.len() - 1]);
    if stamped {
        segs.pop();
    }
    // The first all-digit segment after the name that only version-like segments follow.
    for i in 1..segs.len() {
        let id = segs[i];
        if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        let rest = &segs[i + 1..];
        if !rest.iter().all(|s| version_like(s)) {
            continue;
        }
        // Nexus ids have no leading zero, and Nexus names are never empty.
        if id.starts_with('0') || segs[..i].iter().all(|s| s.trim().is_empty()) {
            return None;
        }
        if !stamped && (id.len() < 3 || rest.is_empty()) {
            return None;
        }
        return Some(ArchiveName {
            mod_id: id.parse().ok()?,
            version: rest.join("."),
        });
    }
    None
}

/// Sets `modid` (and the version, if `version` is not empty and none is set) in
/// `<mod>/meta.ini`; marks the mod as coming from Nexus.
pub fn write_mod_identity(mod_dir: &Path, mod_id: i64, version: &str) -> Result<()> {
    let path = mod_dir.join("meta.ini");
    let old = read_text(&path);
    let mut e = IniEdit::new(if old.trim().is_empty() {
        "[General]\r\n"
    } else {
        &old
    });
    e.set("General", "modid", &mod_id.to_string());
    let meta = striptease_core::ModMeta::parse(&old);
    if !version.is_empty() && meta.version.trim().is_empty() {
        e.set("General", "version", version);
    }
    if meta.repository.trim().is_empty() {
        e.set("General", "repository", "Nexus");
    }
    let text = e.finish();
    if text == old {
        return Ok(());
    }
    write_atomic(&path, text.as_bytes()).map_err(NexusError::io(&path))
}

#[cfg(test)]
mod tests {
    use super::*;
    use striptease_core::ModMeta;

    #[test]
    fn reads_nexus_archive_names() {
        let p = |n: &str| parse_archive_name(n).map(|a| (a.mod_id, a.version));
        assert_eq!(
            p("SkyUI_5_2_SE-12604-5-2SE-1572468787.7z"),
            Some((12604, "5.2SE".into()))
        );
        assert_eq!(
            p("AI voice-138716-1-1736596953.zip"),
            Some((138716, "1".into()))
        );
        assert_eq!(
            p("DynDOLOD 3.00-68518-3-00.zip"),
            Some((68518, "3.00".into()))
        );
        assert_eq!(
            p("Foo-3-Bar-1234-1-0-1700000000.rar"),
            Some((1234, "1.0".into()))
        );
        assert_eq!(p("Mod-266-v1-2-1700000000.7z"), Some((266, "v1.2".into())));
        assert_eq!(
            p("C:\\dl\\Thing-4567-1700000000.zip"),
            Some((4567, "".into()))
        );
        assert_eq!(p("Mod-2-0.zip"), None, "too short without a timestamp");
        assert_eq!(p("Cool Mod.7z"), None);
        assert_eq!(p("-1234-1-1700000000.zip"), None, "no name");
        assert_eq!(
            p("Patch-0123-1-1700000000.zip"),
            None,
            "ids have no leading zero"
        );
    }

    #[test]
    fn writes_the_mod_identity() {
        let dir = std::env::temp_dir().join(format!("striptease-identity-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("meta.ini"),
            "[General]\r\nmodid=0\r\nversion=2.0\r\n",
        )
        .unwrap();
        write_mod_identity(&dir, 12604, "5.2").unwrap();
        let m = ModMeta::parse(&read_text(&dir.join("meta.ini")));
        assert_eq!(m.mod_id, Some(12604));
        assert_eq!(m.version, "2.0", "an existing version stays");
        assert_eq!(m.repository, "Nexus");
        fs::remove_dir_all(dir).unwrap();
    }

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "striptease-nexus-meta-{}-{name}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn iso_times() {
        assert_eq!(iso_time(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso_time(1_765_022_400), "2025-12-06T12:00:00Z");
        assert_eq!(iso_time(951_782_400), "2000-02-29T00:00:00Z");
    }

    #[test]
    fn writes_download_meta_mo2_reads() {
        let d = tmp("dl");
        let a = d.join("Mod-1-2-3.7z");
        write_download_meta(
            &a,
            &DownloadInfo {
                game_name: "SkyrimSE".into(),
                mod_id: 1,
                file_id: 2,
                mod_name: "My Mod".into(),
                name: "Main File".into(),
                version: "1.2".into(),
                file_category: 1,
                category: 42,
                description: String::new(),
            },
        )
        .unwrap();
        let text = fs::read_to_string(meta_path(&a)).unwrap();
        assert!(text.contains("modID=1"));
        assert!(text.contains("fileCategory=1"));
        assert!(text.contains("removed=false"));
        set_download_hidden(&a, true).unwrap();
        let text = fs::read_to_string(meta_path(&a)).unwrap();
        assert!(text.contains("removed=true"));
        assert!(text.contains("modName=My Mod"));
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn updates_mod_fields_and_keeps_the_rest() {
        let d = tmp("mod");
        fs::write(
            d.join("meta.ini"),
            "[General]\r\nmodid=5\r\nversion=1.0\r\nnotes=keep me\r\n\r\n[installedFiles]\r\nsize=0\r\n",
        )
        .unwrap();
        write_mod_fields(
            &d,
            &ModNexusFields {
                newest_version: Some("1.1".into()),
                last_query: Some(iso_time(0)),
                endorsed: endorsed_value("Endorsed"),
                ..Default::default()
            },
        )
        .unwrap();
        let m = ModMeta::read(&d).unwrap();
        assert_eq!(m.newest_version, "1.1");
        assert!(m.update_available());
        assert!(m.has_notes);
        assert_eq!(m.endorsed, Some(1));
        write_mod_fields(
            &d,
            &ModNexusFields {
                ignored_version: Some("1.1".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!ModMeta::read(&d).unwrap().update_available());
        fs::remove_dir_all(&d).unwrap();
    }
}
