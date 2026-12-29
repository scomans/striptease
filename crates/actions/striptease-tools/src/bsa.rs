//! Writing (and, for checks, reading) Skyrim SE archives (BSA version 105), for the
//! built-in "Auto BSA" (PLAN 4.10).
//!
//! Archives are written uncompressed: no extra dependency, fast to write and to read for
//! the game. What stays loose (never packed): plugins and archives, everything at the
//! top level of the mod, `SKSE/` (DLLs and their configs are read with plain file
//! access), `Root/`, `fomod/`, tool folders (BodySlide, Nemesis, Pandora read loose
//! files), behavior/animation sources under `meshes/actors/`, DLLs and executables.

use std::collections::BTreeMap;
use std::fs;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};

use crate::Error;

/// The game does not load archives larger than this.
pub const MAX_ARCHIVE: u64 = 2_000_000_000;

const KEEP_DIRS: &[&str] = &[
    "skse",
    "root",
    "fomod",
    "calientetools",
    "nemesis_engine",
    "pandora_engine",
    "tools",
    "meshes/actors",
    "netscriptframework",
];
const KEEP_EXT: &[&str] = &[
    "esp", "esm", "esl", "bsa", "ba2", "dll", "exe", "pdb", "bat", "ps1",
];

/// Is a mod file (relative, `/`-separated) packed into an archive?
pub fn packable(rel: &str) -> bool {
    if striptease_core::mod_folder::hidden::is_hidden_path(rel) {
        return false;
    }
    let l = rel.to_ascii_lowercase();
    let Some((dir, name)) = l.rsplit_once('/') else {
        return false; // top level stays loose
    };
    if KEEP_DIRS
        .iter()
        .any(|k| dir == *k || dir.starts_with(&format!("{k}/")))
    {
        return false;
    }
    let ext = name.rsplit_once('.').map(|(_, e)| e).unwrap_or("");
    !KEEP_EXT.contains(&ext)
}

/// The classic Bethesda archive hash of a folder or file name.
pub fn hash(name: &str, is_folder: bool) -> u64 {
    let lower = name.to_ascii_lowercase().replace('/', "\\");
    let b = lower.as_bytes();
    let (root, ext) = if is_folder {
        (b, &b[..0])
    } else {
        match lower.rfind('.') {
            Some(i) => (&b[..i], &b[i..]),
            None => (b, &b[..0]),
        }
    };
    let len = root.len();
    let mut h: u64 = 0;
    if len > 0 {
        h = u64::from(root[len - 1])
            | (if len > 2 { u64::from(root[len - 2]) } else { 0 }) << 8
            | (len as u64) << 16
            | u64::from(root[0]) << 24;
    }
    match ext {
        b".kf" => h |= 0x80,
        b".nif" => h |= 0x8000,
        b".dds" => h |= 0x8080,
        b".wav" => h |= 0x8000_0000,
        _ => {}
    }
    let mut h2: u32 = 0;
    if len > 3 {
        for &c in &root[1..len - 2] {
            h2 = h2.wrapping_mul(0x1003F).wrapping_add(u32::from(c));
        }
    }
    let mut h3: u32 = 0;
    for &c in ext {
        h3 = h3.wrapping_mul(0x1003F).wrapping_add(u32::from(c));
    }
    h | (u64::from(h2.wrapping_add(h3)) << 32)
}

/// Content type bits of the header ("file flags").
fn content_bit(folder: &str) -> u16 {
    let top = folder.split('\\').next().unwrap_or("");
    match top {
        "meshes" => 0x1,
        "textures" => 0x2,
        "interface" => 0x4,
        "sound" => {
            if folder.starts_with("sound\\voice") {
                0x10
            } else {
                0x8
            }
        }
        "shadersfx" => 0x20,
        "trees" => 0x40,
        _ => 0x100,
    }
}

struct Entry {
    hash: u64,
    name: String,
    src: PathBuf,
    size: u64,
}

/// Writes an uncompressed v105 archive with `files` (relative `/` paths inside the
/// archive → source file). Returns the archive size.
pub fn write_archive(out: &Path, files: &[(String, PathBuf)]) -> Result<u64, Error> {
    // folder → files, both sorted by hash as the game expects.
    let mut folders: BTreeMap<u64, (String, Vec<Entry>)> = BTreeMap::new();
    for (rel, src) in files {
        let l = rel.to_ascii_lowercase().replace('/', "\\");
        let (dir, name) = l
            .rsplit_once('\\')
            .ok_or_else(|| Error::Invalid(format!("'{rel}' is not inside a folder")))?;
        let size = fs::metadata(src)
            .map_err(|e| Error::io(src.display(), e))?
            .len();
        if size >= 1 << 30 {
            return Err(Error::Invalid(format!(
                "'{rel}' is too large for an archive"
            )));
        }
        folders
            .entry(hash(dir, true))
            .or_insert_with(|| (dir.to_string(), Vec::new()))
            .1
            .push(Entry {
                hash: hash(name, false),
                name: name.to_string(),
                src: src.clone(),
                size,
            });
    }
    for (_, list) in folders.values_mut() {
        list.sort_by_key(|e| e.hash);
        if list.windows(2).any(|w| w[0].hash == w[1].hash) {
            return Err(Error::Invalid(
                "two files of one folder have the same hash".into(),
            ));
        }
    }
    let folder_count = folders.len() as u64;
    let file_count: u64 = folders.values().map(|(_, l)| l.len() as u64).sum();
    let folder_names_len: u64 = folders.values().map(|(n, _)| n.len() as u64 + 1).sum();
    let file_names_len: u64 = folders
        .values()
        .flat_map(|(_, l)| l.iter().map(|e| e.name.len() as u64 + 1))
        .sum();
    let header = 36u64;
    let folder_records = 24 * folder_count;
    let file_blocks = folder_count + folder_names_len + 16 * file_count;
    let data_start = header + folder_records + file_blocks + file_names_len;
    let total = data_start
        + folders
            .values()
            .flat_map(|(_, l)| l.iter().map(|e| e.size))
            .sum::<u64>();
    if total > MAX_ARCHIVE {
        return Err(Error::Invalid(format!(
            "the archive would be {total} bytes; the game loads at most {MAX_ARCHIVE}"
        )));
    }
    let flags: u16 = folders.values().fold(0, |f, (n, _)| f | content_bit(n));

    let tmp = out.with_extension("bsa.tmp");
    let file = fs::File::create(&tmp).map_err(|e| Error::io(tmp.display(), e))?;
    let mut w = BufWriter::new(file);
    let io = |e| Error::io(out.display(), e);
    w.write_all(b"BSA\0").map_err(io)?;
    for v in [
        105u32,
        36,
        0x1 | 0x2, // folder names, file names
        folder_count as u32,
        file_count as u32,
        folder_names_len as u32,
        file_names_len as u32,
    ] {
        w.write_all(&v.to_le_bytes()).map_err(io)?;
    }
    w.write_all(&flags.to_le_bytes()).map_err(io)?;
    w.write_all(&0u16.to_le_bytes()).map_err(io)?;
    // Folder records: offset points at the folder's file block, plus the total length
    // of the file name block (a quirk of the format).
    let mut block = header + folder_records;
    for (h, (name, list)) in &folders {
        w.write_all(&h.to_le_bytes()).map_err(io)?;
        w.write_all(&(list.len() as u32).to_le_bytes())
            .map_err(io)?;
        w.write_all(&0u32.to_le_bytes()).map_err(io)?;
        w.write_all(&(block + file_names_len).to_le_bytes())
            .map_err(io)?;
        block += 1 + name.len() as u64 + 1 + 16 * list.len() as u64;
    }
    // File record blocks.
    let mut offset = data_start;
    for (name, list) in folders.values() {
        w.write_all(&[(name.len() + 1) as u8]).map_err(io)?;
        w.write_all(name.as_bytes()).map_err(io)?;
        w.write_all(&[0]).map_err(io)?;
        for e in list {
            w.write_all(&e.hash.to_le_bytes()).map_err(io)?;
            w.write_all(&(e.size as u32).to_le_bytes()).map_err(io)?;
            w.write_all(&(offset as u32).to_le_bytes()).map_err(io)?;
            offset += e.size;
        }
    }
    for (_, list) in folders.values() {
        for e in list {
            w.write_all(e.name.as_bytes()).map_err(io)?;
            w.write_all(&[0]).map_err(io)?;
        }
    }
    for (_, list) in folders.values() {
        for e in list {
            let mut f = fs::File::open(&e.src).map_err(|x| Error::io(e.src.display(), x))?;
            let n = std::io::copy(&mut f, &mut w).map_err(io)?;
            if n != e.size {
                return Err(Error::Invalid(format!(
                    "{} changed while packing",
                    e.src.display()
                )));
            }
        }
    }
    w.flush().map_err(io)?;
    drop(w);
    fs::rename(&tmp, out).map_err(|e| Error::io(out.display(), e))?;
    Ok(total)
}

/// Lists an archive written by [`write_archive`] (or any uncompressed v104/v105 archive
/// with names): `folder\file` → (offset, size).
pub fn list_archive(path: &Path) -> Result<Vec<(String, u64, u32)>, Error> {
    let b = fs::read(path).map_err(|e| Error::io(path.display(), e))?;
    let u32_at = |o: usize| -> Result<u32, Error> {
        b.get(o..o + 4)
            .map(|s| u32::from_le_bytes(s.try_into().unwrap()))
            .ok_or_else(|| Error::Invalid("truncated archive".into()))
    };
    if b.get(..4) != Some(b"BSA\0") {
        return Err(Error::Invalid("not a BSA archive".into()));
    }
    let version = u32_at(4)?;
    let flags = u32_at(12)?;
    if flags & 0x4 != 0 || flags & 0x3 != 0x3 {
        return Err(Error::Invalid(
            "only uncompressed archives with names are supported".into(),
        ));
    }
    let folders = u32_at(16)? as usize;
    let rec = if version == 105 { 24 } else { 16 };
    let mut pos = 36 + rec * folders;
    let mut out = Vec::new();
    let mut counts = Vec::new();
    for i in 0..folders {
        counts.push(u32_at(36 + rec * i + 8)? as usize);
    }
    let mut records = Vec::new();
    for count in counts {
        let len = *b
            .get(pos)
            .ok_or_else(|| Error::Invalid("truncated archive".into()))? as usize;
        let name = String::from_utf8_lossy(&b[pos + 1..pos + len]).into_owned();
        pos += 1 + len;
        for _ in 0..count {
            records.push((
                name.clone(),
                u32_at(pos + 8)? & 0x3FFF_FFFF,
                u32_at(pos + 12)?,
            ));
            pos += 16;
        }
    }
    for (folder, size, offset) in records {
        let end = b[pos..]
            .iter()
            .position(|&c| c == 0)
            .ok_or_else(|| Error::Invalid("truncated name block".into()))?;
        let name = String::from_utf8_lossy(&b[pos..pos + end]).into_owned();
        pos += end + 1;
        out.push((format!("{folder}\\{name}"), u64::from(offset), size));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_hashes() {
        // Low halves worked out by hand: last char | second-to-last << 8 | length << 16 |
        // first char << 24, plus the extension bits. Full values guard against regressions;
        // that the game reads the archives is a manual check.
        assert_eq!(hash("a", true), 0x6101_0061);
        assert_eq!(hash("meshes", true) & 0xFFFF_FFFF, 0x6D06_6573);
        assert_eq!(hash("x.dds", false), 0x8ddb_a9c5_7801_80f8);
        assert_eq!(hash("Meshes", true), hash("meshes", true));
        assert_eq!(hash("textures/x", true), 0x26fe_22ec_740a_5c78);
    }

    #[test]
    fn packable_files() {
        assert!(packable("textures/a/b.dds"));
        assert!(packable("scripts/foo.pex"));
        assert!(!packable("textures/a.dds.mohidden"));
        assert!(!packable("textures.mohidden/a/b.dds"));
        assert!(!packable("Plugin.esp"));
        assert!(!packable("readme.txt"));
        assert!(!packable("SKSE/Plugins/x.dll"));
        assert!(!packable("skse/plugins/x.ini"));
        assert!(!packable("meshes/actors/character/animations/x.hkx"));
        assert!(!packable("interface/x.dll"));
    }

    #[test]
    fn writes_a_readable_archive() {
        let tmp = tempfile::tempdir().unwrap();
        let a = tmp.path().join("a.dds");
        let b = tmp.path().join("b.nif");
        fs::write(&a, b"AAAA").unwrap();
        fs::write(&b, b"BBBBBB").unwrap();
        let out = tmp.path().join("Test.bsa");
        let size = write_archive(
            &out,
            &[
                ("textures/x/a.dds".into(), a.clone()),
                ("Meshes/b.nif".into(), b.clone()),
            ],
        )
        .unwrap();
        assert_eq!(size, fs::metadata(&out).unwrap().len());
        let bytes = fs::read(&out).unwrap();
        let mut list = list_archive(&out).unwrap();
        list.sort();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].0, "meshes\\b.nif");
        assert_eq!(list[1].0, "textures\\x\\a.dds");
        let (_, off, len) = &list[1];
        assert_eq!(
            &bytes[*off as usize..*off as usize + *len as usize],
            b"AAAA"
        );
        // Content flags: meshes | textures.
        assert_eq!(u16::from_le_bytes([bytes[32], bytes[33]]), 0x3);
    }
}
