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

#[cfg(test)]
mod tests {
    use super::*;
    use striptease_core::ModMeta;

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
