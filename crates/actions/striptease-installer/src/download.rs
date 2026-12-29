//! Downloads: MO2's `<archive>.meta` files, install names and the archive kind cache.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};
use striptease_core::fsutil::write_atomic;
use striptease_core::qtini::{IniEdit, QtIni};

use crate::archive::is_setup_program;

/// File extensions treated as installable archives.
pub const ARCHIVE_EXTS: &[&str] = &["7z", "zip", "rar"];

pub fn is_archive(path: &Path) -> bool {
    path.extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .is_some_and(|e| ARCHIVE_EXTS.contains(&e.as_str()))
        || is_setup_program(path)
}

/// What MO2 stores next to a download (`<archive>.meta`, `[General]`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadMeta {
    pub game_name: String,
    pub mod_id: i64,
    pub file_id: i64,
    /// Title of the file on Nexus.
    pub name: String,
    pub mod_name: String,
    pub version: String,
    pub url: String,
    pub repository: String,
    /// Nexus category id.
    pub category: u32,
    /// Main file (Nexus file category 1, or unknown).
    pub is_main: bool,
    pub installed: bool,
    pub removed: bool,
}

pub fn meta_path(archive: &Path) -> PathBuf {
    let mut p = archive.as_os_str().to_owned();
    p.push(".meta");
    PathBuf::from(p)
}

impl DownloadMeta {
    pub fn read(archive: &Path) -> Option<Self> {
        let bytes = fs::read(meta_path(archive)).ok()?;
        Some(Self::parse(&String::from_utf8_lossy(&bytes)))
    }

    pub fn parse(text: &str) -> Self {
        let ini = QtIni::parse_filtered(text, |s, k| s == "General" && k != "description");
        let get = |k: &str| ini.get("General", k).unwrap_or_default().trim().to_string();
        let int = |k: &str| get(k).parse::<i64>().unwrap_or(0);
        let cat = get("fileCategory");
        DownloadMeta {
            game_name: get("gameName"),
            mod_id: int("modID"),
            file_id: int("fileID"),
            name: get("name"),
            mod_name: get("modName"),
            version: get("version"),
            url: get("url"),
            repository: get("repository"),
            category: get("category").parse().unwrap_or(0),
            is_main: cat.is_empty() || cat == "1",
            installed: get("installed") == "true",
            removed: get("removed") == "true",
        }
    }
}

/// Marks a download as installed in its `.meta` (like MO2 does). Missing `.meta`
/// files are created.
pub fn mark_installed(archive: &Path) -> std::io::Result<()> {
    let path = meta_path(archive);
    let text = fs::read(&path)
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .unwrap_or_default();
    let mut e = IniEdit::new(&text);
    e.set("General", "installed", "true");
    e.set("General", "uninstalled", "false");
    write_atomic(&path, e.finish().as_bytes())
}

/// Characters not allowed in folder names on Windows.
pub fn tidy_name(s: &str) -> String {
    let cleaned: String = s
        .chars()
        .map(|c| {
            if "\\/:*?\"<>|".contains(c) || c.is_control() {
                ' '
            } else {
                c
            }
        })
        .collect();
    cleaned
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim_end_matches('.')
        .trim()
        .to_string()
}

/// `Some Mod-12345-1-2-1690000000` → `Some Mod` (Nexus download names: mod id, version
/// parts and a timestamp after the title).
pub(crate) fn strip_nexus_suffix(stem: &str) -> String {
    let parts: Vec<&str> = stem.split('-').collect();
    let digits = |p: &str| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit());
    // Version parts: numbers or short tags such as `a`.
    let versionish = |p: &str| {
        !p.is_empty()
            && p.chars().all(|c| c.is_ascii_alphanumeric())
            && (p.starts_with(|c: char| c.is_ascii_digit()) || p.len() <= 2)
    };
    let has_ts = parts.len() >= 3 && parts.last().is_some_and(|p| p.len() >= 9 && digits(p));
    if !has_ts {
        return tidy_name(stem);
    }
    // The tail is: mod id (digits), version parts, timestamp. Take the leftmost start.
    let mut cut = parts.len();
    for i in (1..parts.len() - 1).rev() {
        if digits(parts[i]) && parts[i + 1..].iter().all(|p| versionish(p)) {
            cut = i;
        }
    }
    tidy_name(&parts[..cut].join("-"))
}

/// Name suggestion and alternatives (PLAN 4.10): main files get the mod's name,
/// optional files their file title so they do not overwrite the main mod.
pub fn name_candidates(
    archive: &Path,
    meta: Option<&DownloadMeta>,
    fomod_name: Option<&str>,
) -> (String, Vec<String>) {
    let stem = archive
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let from_file = strip_nexus_suffix(&stem);
    let mut out: Vec<String> = Vec::new();
    let mut add = |s: String| {
        let s = tidy_name(&s);
        if !s.is_empty() && !out.iter().any(|x| x.eq_ignore_ascii_case(&s)) {
            out.push(s);
        }
    };
    let mut suggested = String::new();
    if let Some(m) = meta {
        let main = tidy_name(&m.mod_name);
        let file = tidy_name(&m.name);
        suggested = if m.is_main || file.is_empty() {
            main.clone()
        } else {
            file.clone()
        };
        if suggested.is_empty() {
            suggested = if main.is_empty() {
                file.clone()
            } else {
                main.clone()
            };
        }
        add(suggested.clone());
        add(main.clone());
        add(file.clone());
        if !main.is_empty() && !file.is_empty() && !main.eq_ignore_ascii_case(&file) {
            add(format!("{main} - {file}"));
            add(format!("{file} - {main}"));
        }
    }
    if let Some(f) = fomod_name.filter(|f| !f.trim().is_empty()) {
        if suggested.is_empty() {
            suggested = tidy_name(f);
        }
        add(f.to_string());
    }
    if suggested.is_empty() {
        suggested.clone_from(&from_file);
    }
    add(from_file);
    if suggested.is_empty() {
        suggested = "New Mod".into();
        add(suggested.clone());
    }
    (tidy_name(&suggested), out)
}

/// Could an installed mod named `mod_name`, from the same Nexus page, be an earlier version
/// of this download? Main files go by the page's name or their title. Optional files only
/// by their title: the page's name is the main mod, which they must not replace.
pub fn is_earlier_version(meta: &DownloadMeta, mod_name: &str) -> bool {
    let is = |s: &str| {
        let s = tidy_name(s);
        !s.is_empty() && s.eq_ignore_ascii_case(mod_name)
    };
    is(&meta.name) || (meta.is_main && is(&meta.mod_name))
}

// ----- archive kind cache ------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KindEntry {
    pub size: u64,
    pub mtime: i64,
    pub kind: String,
}

/// `.striptease/archive-kinds.json`: download file name (lowercase) → kind, valid while
/// size and modification time match.
#[derive(Debug, Default)]
pub struct KindCache {
    path: PathBuf,
    map: HashMap<String, KindEntry>,
    dirty: bool,
}

pub fn size_mtime(path: &Path) -> Option<(u64, i64)> {
    let m = fs::metadata(path).ok()?;
    let t = m
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64);
    Some((m.len(), t))
}

impl KindCache {
    pub fn load(data_dir: &Path) -> Self {
        let path = data_dir.join("archive-kinds.json");
        let map = fs::read(&path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        KindCache {
            path,
            map,
            dirty: false,
        }
    }

    pub fn get(&self, file: &Path) -> Option<&str> {
        let (size, mtime) = size_mtime(file)?;
        let key = file.file_name()?.to_string_lossy().to_lowercase();
        self.map
            .get(&key)
            .filter(|e| e.size == size && e.mtime == mtime)
            .map(|e| e.kind.as_str())
    }

    pub fn set(&mut self, file: &Path, kind: &str) {
        let (Some((size, mtime)), Some(name)) = (size_mtime(file), file.file_name()) else {
            return;
        };
        self.map.insert(
            name.to_string_lossy().to_lowercase(),
            KindEntry {
                size,
                mtime,
                kind: kind.to_string(),
            },
        );
        self.dirty = true;
    }

    /// Takes over MO2 Improved's cache (`plugins/data/mo2_improved_fomod.json`:
    /// `{path: [size, mtime, "fomod"|"plain"]}`) for files we do not know yet.
    pub fn seed_mo2_improved(&mut self, instance_root: &Path, downloads: &Path) -> usize {
        let Ok(bytes) = fs::read(instance_root.join("plugins/data/mo2_improved_fomod.json")) else {
            return 0;
        };
        let Ok(serde_json::Value::Object(m)) = serde_json::from_slice::<serde_json::Value>(&bytes)
        else {
            return 0;
        };
        let real: HashMap<String, PathBuf> = fs::read_dir(downloads)
            .map(|rd| {
                rd.flatten()
                    .map(|e| (e.file_name().to_string_lossy().to_lowercase(), e.path()))
                    .collect()
            })
            .unwrap_or_default();
        let mut n = 0;
        for (k, v) in m {
            let name = k
                .rsplit(['\\', '/'])
                .next()
                .unwrap_or_default()
                .to_lowercase();
            if self.map.contains_key(&name) {
                continue;
            }
            let (Some(size), Some(mtime), Some(kind)) = (
                v.get(0).and_then(serde_json::Value::as_u64),
                v.get(1).and_then(serde_json::Value::as_f64),
                v.get(2).and_then(|x| x.as_str()),
            ) else {
                continue;
            };
            // Names are lowercased in their file; look up the real spelling.
            let Some((s, t)) = real.get(&name).and_then(|p| size_mtime(p)) else {
                continue;
            };
            if s != size || (t - mtime as i64).abs() > 2 {
                continue;
            }
            let kind = if kind == "fomod" { "fomod" } else { "simple" };
            self.map.insert(
                name,
                KindEntry {
                    size,
                    mtime: t,
                    kind: kind.to_string(),
                },
            );
            n += 1;
            self.dirty = true;
        }
        n
    }

    pub fn save(&mut self) {
        if !self.dirty {
            return;
        }
        if let Ok(json) = serde_json::to_vec(&self.map)
            && write_atomic(&self.path, &json).is_ok()
        {
            self.dirty = false;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_from_meta_and_file() {
        assert_eq!(
            strip_nexus_suffix("AI Overhaul 1.8.6 AE-21654-1-8-6-1726786718"),
            "AI Overhaul 1.8.6 AE"
        );
        assert_eq!(
            strip_nexus_suffix("SSE High Quality Music-4968-1-8"),
            "SSE High Quality Music-4968-1-8"
        );
        assert_eq!(
            strip_nexus_suffix("Hot Patch - CotW-163327-1-02-1777779477"),
            "Hot Patch - CotW"
        );
        assert_eq!(strip_nexus_suffix("plain_name"), "plain_name");
        let meta = DownloadMeta::parse(
            "[General]\nmodID=82382\nfileID=348079\nname=1Atronach\nmodName=Flame Atronach SE\nversion=1.0.0.0\nfileCategory=1\ninstalled=true\n",
        );
        assert_eq!(meta.mod_id, 82382);
        assert!(meta.is_main && meta.installed);
        let p = Path::new("/d/Flame-82382-1-0-1600000000.7z");
        let (s, c) = name_candidates(p, Some(&meta), None);
        assert_eq!(s, "Flame Atronach SE");
        assert!(c.contains(&"1Atronach".to_string()));
        // Optional file: the file title, so it does not overwrite the main mod.
        let opt = DownloadMeta {
            is_main: false,
            ..meta.clone()
        };
        assert_eq!(name_candidates(p, Some(&opt), None).0, "1Atronach");
        // Installed under the file's title or the page's name: both are the main file.
        assert!(is_earlier_version(&meta, "1atronach"));
        assert!(is_earlier_version(&meta, "Flame Atronach SE"));
        assert!(!is_earlier_version(&meta, "Something else"));
        assert!(is_earlier_version(&opt, "1Atronach"));
        assert!(!is_earlier_version(&opt, "Flame Atronach SE"));
        assert_eq!(
            name_candidates(p, None, Some("Fomod: Name")).0,
            "Fomod Name"
        );
        assert_eq!(name_candidates(p, None, None).0, "Flame");
    }
}
