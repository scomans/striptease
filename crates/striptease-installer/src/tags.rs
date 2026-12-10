//! Download tags (PLAN 4.10): coloured tags for the downloads list, set by hand or by
//! keyword (case-insensitive substring of the file name, with per-file exceptions).
//!
//! Stored in `.striptease/download-tags.json` in the same shape as MO2 Improved's
//! `mo2_improved_tags.json`, so that file can be imported as it is (once, on offer;
//! it is only read):
//! `{"tags": [{id, name, color, link, link_uid, position, match, protected, filter,
//! label, pin, clear, enable}], "items": {"<file, lowercase>": {"on": [ids], "off": [ids]}}}`.
//!
//! - `protected`: never deleted by the app (cleanup, delete).
//! - `pin`: listed at the top.
//! - `clear`: removed from a file after it was installed ("Install later").
//! - `enable`: the installed mod is enabled.
//! - `link_uid` + `position`: install into that separator (top or bottom). The id is
//!   stored in the separator's `meta.ini` (`[Plugins] MO2%20Improved\link_uid`), so it
//!   survives renaming and MO2 Improved sees the same link.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use striptease_core::fsutil::write_atomic;
use striptease_core::qtini::{IniEdit, QtIni};

const FILE: &str = "download-tags.json";
/// Key of the separator id in a separator's `meta.ini` (`[Plugins]`).
const LINK_KEY: &str = "MO2%20Improved\\link_uid";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Tag {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub color: String,
    /// Separator name when the link was made (display only).
    #[serde(default)]
    pub link: String,
    #[serde(default)]
    pub link_uid: String,
    /// `top` or `bottom` of the linked separator.
    #[serde(default = "bottom")]
    pub position: String,
    #[serde(default, rename = "match")]
    pub keywords: Vec<String>,
    #[serde(default)]
    pub protected: bool,
    #[serde(default = "yes")]
    pub filter: bool,
    #[serde(default = "yes")]
    pub label: bool,
    #[serde(default)]
    pub pin: bool,
    #[serde(default)]
    pub clear: bool,
    #[serde(default)]
    pub enable: bool,
}

fn bottom() -> String {
    "bottom".into()
}
fn yes() -> bool {
    true
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Assign {
    #[serde(default)]
    pub on: Vec<String>,
    #[serde(default)]
    pub off: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TagStore {
    /// The instance data folder the store is read from and written to.
    #[serde(skip)]
    dir: PathBuf,
    #[serde(default)]
    tags: Vec<Tag>,
    #[serde(default)]
    items: BTreeMap<String, Assign>,
}

/// File key: lowercase name without folders and without `.unfinished`.
fn file_key(file: &str) -> String {
    let name = file
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(file)
        .to_lowercase();
    name.strip_suffix(".unfinished")
        .map(str::to_string)
        .unwrap_or(name)
}

fn new_id() -> String {
    let t = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    format!(
        "{:08x}",
        (t as u64 ^ (t >> 64) as u64).wrapping_mul(0x9e37_79b9_7f4a_7c15) >> 32
    )
}

impl Tag {
    fn new(name: &str) -> Self {
        Tag {
            id: new_id(),
            name: name.trim().to_string(),
            color: String::new(),
            link: String::new(),
            link_uid: String::new(),
            position: bottom(),
            keywords: Vec::new(),
            protected: false,
            filter: true,
            label: true,
            pin: false,
            clear: false,
            enable: false,
        }
    }

    /// Index of the separator this tag is linked to, among `separators` (index, folder):
    /// the link survives renames because it is matched by the id in `meta.ini`.
    pub fn separator_in(
        &self,
        separators: impl IntoIterator<Item = (usize, PathBuf)>,
    ) -> Option<usize> {
        if self.link_uid.is_empty() {
            return None;
        }
        separators
            .into_iter()
            .find(|(_, dir)| separator_uid(dir).as_deref() == Some(self.link_uid.as_str()))
            .map(|(i, _)| i)
    }

    fn matches(&self, key: &str) -> bool {
        self.keywords
            .iter()
            .any(|w| !w.trim().is_empty() && key.contains(&w.trim().to_lowercase()))
    }
}

impl TagStore {
    /// Starter tags for a fresh store.
    fn defaults() -> Self {
        let mut patches = Tag::new("Patches");
        patches.id = "patches".into();
        patches.keywords = vec!["patch".into(), "hotfix".into()];
        patches.color = "#2a9d8f".into();
        let mut later = Tag::new("Install later");
        later.id = "later".into();
        later.clear = true;
        later.color = "#c08a2e".into();
        let mut protected = Tag::new("Protected");
        protected.id = "protected".into();
        protected.protected = true;
        protected.color = "#c25b3a".into();
        TagStore {
            tags: vec![patches, later, protected],
            ..Self::default()
        }
    }

    fn path(data_dir: &Path) -> PathBuf {
        data_dir.join(FILE)
    }

    /// The instance's tags; the starter set when there is no file yet. Every change
    /// made through the methods below is written back to `data_dir`.
    pub fn open(data_dir: &Path) -> Self {
        let mut store: Self = fs::read(Self::path(data_dir))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_else(Self::defaults);
        store.dir = data_dir.to_path_buf();
        store
    }

    /// All tags, in display order.
    pub fn iter(&self) -> impl Iterator<Item = &Tag> {
        self.tags.iter()
    }

    fn persist(&self) -> std::io::Result<()> {
        fs::create_dir_all(&self.dir)?;
        let json = serde_json::to_vec_pretty(self).map_err(std::io::Error::other)?;
        write_atomic(&Self::path(&self.dir), &json)
    }

    /// Adds or replaces a tag (matched by id; empty id: a new one). Returns its id.
    pub fn save_tag(&mut self, tag: Tag) -> std::io::Result<String> {
        let id = self.upsert(tag);
        self.persist()?;
        Ok(id)
    }

    /// Deletes a tag and every assignment of it.
    pub fn delete_tag(&mut self, id: &str) -> std::io::Result<()> {
        self.remove(id);
        self.persist()
    }

    /// Sets or removes a tag on files.
    pub fn assign(&mut self, files: &[String], tag_id: &str, on: bool) -> std::io::Result<()> {
        self.set(files, tag_id, on);
        self.persist()
    }

    /// Links a tag to a separator (`(folder, display name)`; the folder gets a stable id
    /// in its `meta.ini`) or removes the link (`None`). `position`: `top` or `bottom`.
    pub fn link(
        &mut self,
        tag_id: &str,
        separator: Option<(&Path, &str)>,
        position: &str,
    ) -> std::io::Result<()> {
        let mut tag = self
            .by_id(tag_id)
            .cloned()
            .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "unknown tag"))?;
        match separator {
            Some((dir, name)) => {
                tag.link_uid = ensure_separator_uid(dir)?;
                tag.link = name.to_string();
            }
            None => {
                tag.link_uid.clear();
                tag.link.clear();
            }
        }
        tag.position = position.to_string();
        self.save_tag(tag).map(drop)
    }

    /// After a file was installed: its `clear` tags ("Install later") come off. Does
    /// nothing while the instance has no tag file of its own.
    pub fn finish_install(data_dir: &Path, file: &str) {
        if !Self::path(data_dir).is_file() {
            return;
        }
        let mut store = Self::open(data_dir);
        if store.installed(file) {
            let _ = store.persist();
        }
    }

    /// Whether MO2 Improved's tags can be offered for import (we have none of our own).
    pub fn import_offer(data_dir: &Path, instance_root: &Path) -> bool {
        !Self::path(data_dir).is_file()
            && read_mo2_improved(instance_root).is_some_and(|t| !t.tags.is_empty())
    }

    /// Takes over MO2 Improved's tags (`accept`), or declines the offer for good by
    /// writing our own file. Their file is only read. Returns the number of tags taken.
    pub fn import_mo2_improved(
        data_dir: &Path,
        instance_root: &Path,
        accept: bool,
    ) -> std::io::Result<usize> {
        let theirs = read_mo2_improved(instance_root).filter(|_| accept);
        let taken = theirs.as_ref().map_or(0, |t| t.tags.len());
        let mut store = theirs.unwrap_or_else(|| Self::open(data_dir));
        store.dir = data_dir.to_path_buf();
        store.persist()?;
        Ok(taken)
    }

    fn by_id(&self, id: &str) -> Option<&Tag> {
        self.tags.iter().find(|t| t.id == id)
    }

    /// Tags of a file: set by hand, or matched by keyword and not excluded.
    pub fn of(&self, file: &str) -> Vec<&Tag> {
        let key = file_key(file);
        let a = self.items.get(&key);
        self.tags
            .iter()
            .filter(|t| {
                a.is_some_and(|a| a.on.contains(&t.id))
                    || (a.is_none_or(|a| !a.off.contains(&t.id)) && t.matches(&key))
            })
            .collect()
    }

    pub fn is_protected(&self, file: &str) -> bool {
        self.of(file).iter().any(|t| t.protected)
    }

    /// Sets or removes a tag on files. Keyword matches are kept as exceptions (`off`)
    /// rather than entries, so the stored list stays small.
    fn set(&mut self, files: &[String], tag_id: &str, on: bool) {
        let Some(tag) = self.by_id(tag_id).cloned() else {
            return;
        };
        for f in files {
            let key = file_key(f);
            let e = self.items.entry(key.clone()).or_default();
            e.on.retain(|x| x != tag_id);
            e.off.retain(|x| x != tag_id);
            let auto = tag.matches(&key);
            if on && !auto {
                e.on.push(tag_id.to_string());
            } else if !on && auto {
                e.off.push(tag_id.to_string());
            }
            if e.on.is_empty() && e.off.is_empty() {
                self.items.remove(&key);
            }
        }
    }

    /// After installing `file`: removes its `clear` tags. Returns whether anything changed.
    fn installed(&mut self, file: &str) -> bool {
        let clear: Vec<String> = self
            .of(file)
            .iter()
            .filter(|t| t.clear)
            .map(|t| t.id.clone())
            .collect();
        for id in &clear {
            self.set(&[file.to_string()], id, false);
        }
        !clear.is_empty()
    }

    /// Adds or replaces a tag (matched by id). Returns its id.
    fn upsert(&mut self, mut tag: Tag) -> String {
        tag.name = tag.name.trim().to_string();
        if tag.id.is_empty() {
            tag.id = new_id();
        }
        if tag.position != "top" {
            tag.position = bottom();
        }
        tag.keywords.retain(|w| !w.trim().is_empty());
        let id = tag.id.clone();
        match self.tags.iter_mut().find(|t| t.id == id) {
            Some(t) => *t = tag,
            None => self.tags.push(tag),
        }
        id
    }

    fn remove(&mut self, id: &str) {
        self.tags.retain(|t| t.id != id);
        for a in self.items.values_mut() {
            a.on.retain(|x| x != id);
            a.off.retain(|x| x != id);
        }
        self.items
            .retain(|_, a| !a.on.is_empty() || !a.off.is_empty());
    }
}

/// MO2 Improved's tag file, if the instance has one.
fn mo2_improved_file(instance_root: &Path) -> PathBuf {
    instance_root
        .join("plugins")
        .join("data")
        .join("mo2_improved_tags.json")
}

/// Reads MO2 Improved's tags (read only).
fn read_mo2_improved(instance_root: &Path) -> Option<TagStore> {
    let b = fs::read(mo2_improved_file(instance_root)).ok()?;
    serde_json::from_slice(&b).ok()
}

/// The link id of a separator folder (`None` if it has none).
fn separator_uid(sep_dir: &Path) -> Option<String> {
    let text = fs::read(sep_dir.join("meta.ini")).ok()?;
    let ini = QtIni::parse_filtered(&String::from_utf8_lossy(&text), |s, k| {
        s == "Plugins" && k == LINK_KEY
    });
    ini.get("Plugins", LINK_KEY)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// The separator's link id, created (and written to its `meta.ini`) when missing.
fn ensure_separator_uid(sep_dir: &Path) -> std::io::Result<String> {
    if let Some(u) = separator_uid(sep_dir) {
        return Ok(u);
    }
    let uid = format!("{}{}", new_id(), new_id());
    let path = sep_dir.join("meta.ini");
    let old = fs::read(&path)
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .unwrap_or_default();
    let mut e = IniEdit::new(if old.trim().is_empty() {
        "[General]\r\n"
    } else {
        &old
    });
    e.set("Plugins", LINK_KEY, &uid);
    write_atomic(&path, e.finish().as_bytes())?;
    Ok(uid)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keywords_exceptions_and_manual_tags() {
        let mut s = TagStore::defaults();
        let f = "USSEP Patch-266-4-3.7z".to_string();
        assert_eq!(
            s.of(&f).iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
            ["patches"]
        );
        s.set(std::slice::from_ref(&f), "patches", false);
        assert!(s.of(&f).is_empty());
        assert_eq!(s.items[&file_key(&f)].off, ["patches"]);
        s.set(std::slice::from_ref(&f), "patches", true);
        assert!(s.items.is_empty());
        s.set(std::slice::from_ref(&f), "later", true);
        s.set(std::slice::from_ref(&f), "protected", true);
        assert!(s.is_protected(&f));
        assert!(s.is_protected("ussep patch-266-4-3.7z.unfinished"));
        assert!(s.installed(&f));
        assert!(!s.of(&f).iter().any(|t| t.id == "later"));
        assert!(s.is_protected(&f));
        s.remove("protected");
        assert!(!s.is_protected(&f));
        assert!(s.items.is_empty());
    }

    #[test]
    fn reads_mo2_improved_format() {
        let json = r##"{"tags":[{"id":"a1b2c3d4","name":"Armor","color":"#ff0000","link":"Armor","link_uid":"u1","position":"top","match":["armor"],"protected":false,"filter":true,"label":true,"pin":true,"clear":false,"enable":true}],
                       "items":{"x.7z":{"on":["a1b2c3d4"],"off":[]}}}"##;
        let s: TagStore = serde_json::from_str(json).unwrap();
        assert_eq!(s.tags[0].keywords, ["armor"]);
        assert!(s.tags[0].pin && s.tags[0].enable);
        assert_eq!(s.of("X.7z").len(), 1);
        assert_eq!(s.of("Cool Armor.zip").len(), 1);
        let back = serde_json::to_value(&s).unwrap();
        assert_eq!(back["tags"][0]["match"][0], "armor");
        assert_eq!(back["tags"][0]["link_uid"], "u1");
    }

    #[test]
    fn separator_ids_survive_renames() {
        let d = std::env::temp_dir().join(format!("striptease-tags-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join("meta.ini"), "[General]\r\nmodid=0\r\n").unwrap();
        assert_eq!(separator_uid(&d), None);
        let u = ensure_separator_uid(&d).unwrap();
        assert_eq!(separator_uid(&d), Some(u.clone()));
        assert_eq!(ensure_separator_uid(&d).unwrap(), u);
        let text = fs::read_to_string(d.join("meta.ini")).unwrap();
        assert!(text.contains("modid=0"));
        fs::remove_dir_all(&d).unwrap();
    }
}
