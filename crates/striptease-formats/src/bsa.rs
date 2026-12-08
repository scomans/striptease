//! Bethesda archives (`.bsa`), versions 103 (Oldrim), 104 (SSE, zlib) and 105 (SSE,
//! LZ4 frames).
//!
//! [`Archive::open`] reads only the directory (header, folder and file records, names),
//! not the file data, so listing every archive of a large setup stays fast. Files are
//! extracted one at a time with [`Archive::read`].
//!
//! Layout: 36-byte header; folder records (16 bytes in 103/104, 24 in 105); for each
//! folder its name (byte length + zero-terminated) and its file records (hash, size,
//! offset); then the zero-terminated file names. Bit 30 of a file's size inverts the
//! archive's "compressed" default; with the "embedded names" flag every file's data
//! starts with its full path as a length-prefixed string. Compressed data starts with
//! the original size (u32), then a zlib stream (103/104) or an LZ4 frame (105).

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use crate::{Error, Reader, Result};

const FLAG_DIR_NAMES: u32 = 0x1;
const FLAG_FILE_NAMES: u32 = 0x2;
const FLAG_COMPRESSED: u32 = 0x4;
const FLAG_EMBEDDED_NAMES: u32 = 0x100;
const SIZE_TOGGLE_COMPRESSION: u32 = 0x4000_0000;
const SIZE_MASK: u32 = 0x3FFF_FFFF;

/// Largest file the reader extracts (a corrupt size must not allocate gigabytes).
const MAX_FILE: u32 = 1 << 30;

#[derive(Debug, Clone)]
pub struct Entry {
    /// `folder\file` as stored (lowercase in archives written by the CK).
    pub path: String,
    /// Bytes stored in the archive (compressed size for compressed files).
    pub stored: u32,
    pub offset: u32,
    pub compressed: bool,
}

impl Entry {
    /// Path with `/` separators.
    pub fn slash_path(&self) -> String {
        self.path.replace('\\', "/")
    }
}

#[derive(Debug, Clone)]
pub struct Archive {
    pub path: PathBuf,
    pub version: u32,
    pub flags: u32,
    /// Content flags (meshes, textures, sounds, …).
    pub file_flags: u32,
    pub files: Vec<Entry>,
}

impl Archive {
    /// Reads the archive's directory.
    pub fn open(path: &Path) -> Result<Self> {
        let mut f = File::open(path).map_err(|e| Error::io(path.display(), e))?;
        let mut head = [0u8; 36];
        f.read_exact(&mut head)
            .map_err(|e| Error::io(path.display(), e))?;
        let mut r = Reader::new(&head);
        if r.bytes(4)? != b"BSA\0" {
            return Err(Error::invalid(format!(
                "{}: not a BSA archive",
                path.display()
            )));
        }
        let version = r.u32()?;
        if !matches!(version, 103..=105) {
            return Err(Error::invalid(format!(
                "{}: unsupported BSA version {version}",
                path.display()
            )));
        }
        let _folder_offset = r.u32()?;
        let flags = r.u32()?;
        let folders = r.u32()? as usize;
        let files = r.u32()? as usize;
        let _folder_names_len = r.u32()?;
        let names_len = r.u32()? as usize;
        let file_flags = r.u16()? as u32;
        if flags & FLAG_DIR_NAMES == 0 || flags & FLAG_FILE_NAMES == 0 {
            return Err(Error::invalid(format!(
                "{}: archives without names are not supported",
                path.display()
            )));
        }
        if folders > 1 << 20 || files > 1 << 24 {
            return Err(Error::invalid(format!(
                "{}: corrupt header",
                path.display()
            )));
        }
        // Folder records, then per folder: name + file records, then the name block.
        let rec = if version == 105 { 24 } else { 16 };
        let mut buf = vec![0u8; rec * folders];
        f.read_exact(&mut buf)
            .map_err(|e| Error::io(path.display(), e))?;
        let counts: Vec<usize> = (0..folders)
            .map(|i| {
                u32::from_le_bytes(buf[rec * i + 8..rec * i + 12].try_into().unwrap()) as usize
            })
            .collect();
        if counts.iter().sum::<usize>() != files {
            return Err(Error::invalid(format!(
                "{}: corrupt folder records",
                path.display()
            )));
        }
        // Folder names are at most 256 bytes each: read the whole block at once.
        let block_len = folders * 257 + files * 16 + names_len;
        let mut block = Vec::with_capacity(block_len.min(64 << 20));
        (&mut f)
            .take(block_len as u64)
            .read_to_end(&mut block)
            .map_err(|e| Error::io(path.display(), e))?;
        let mut r = Reader::new(&block);
        let mut records: Vec<(usize, u32, u32)> = Vec::with_capacity(files);
        let mut folder_names: Vec<String> = Vec::with_capacity(folders);
        for (fi, &count) in counts.iter().enumerate() {
            let len = r.u8()? as usize;
            let raw = r.bytes(len)?;
            let raw = raw.strip_suffix(&[0]).unwrap_or(raw);
            folder_names.push(Reader::text(raw));
            for _ in 0..count {
                let _hash = r.u64()?;
                let size = r.u32()?;
                let offset = r.u32()?;
                records.push((fi, size, offset));
            }
        }
        let names = r.bytes(names_len)?;
        let mut name_iter = names.split(|&c| c == 0);
        let default_compressed = flags & FLAG_COMPRESSED != 0;
        let mut entries = Vec::with_capacity(files);
        for (fi, size, offset) in records {
            let name = name_iter.next().ok_or_else(|| {
                Error::invalid(format!("{}: truncated name block", path.display()))
            })?;
            let folder = &folder_names[fi];
            let name = Reader::text(name);
            entries.push(Entry {
                path: if folder.is_empty() || folder == "." {
                    name
                } else {
                    format!("{folder}\\{name}")
                },
                stored: size & SIZE_MASK,
                offset,
                compressed: default_compressed != (size & SIZE_TOGGLE_COMPRESSION != 0),
            });
        }
        Ok(Self {
            path: path.to_path_buf(),
            version,
            flags,
            file_flags,
            files: entries,
        })
    }

    /// Index of a file by path (case-insensitive, `/` or `\`).
    pub fn find(&self, path: &str) -> Option<usize> {
        let want = path.replace('/', "\\");
        self.files
            .iter()
            .position(|e| e.path.eq_ignore_ascii_case(&want))
    }

    /// Extracts one file.
    pub fn read(&self, index: usize) -> Result<Vec<u8>> {
        let e = self
            .files
            .get(index)
            .ok_or_else(|| Error::invalid("file index out of range"))?;
        let what = || format!("{} ({})", self.path.display(), e.path);
        let mut f = File::open(&self.path).map_err(|err| Error::io(what(), err))?;
        f.seek(SeekFrom::Start(u64::from(e.offset)))
            .map_err(|err| Error::io(what(), err))?;
        if e.stored > MAX_FILE {
            return Err(Error::invalid(format!("{}: file too large", what())));
        }
        let mut data = vec![0u8; e.stored as usize];
        f.read_exact(&mut data)
            .map_err(|err| Error::io(what(), err))?;
        let mut body: &[u8] = &data;
        // Oldrim (103) has no embedded names; SSE archives may have them.
        if self.flags & FLAG_EMBEDDED_NAMES != 0 && self.version != 103 {
            let n = *body
                .first()
                .ok_or_else(|| Error::invalid(format!("{}: empty record", what())))?
                as usize;
            body = body
                .get(1 + n..)
                .ok_or_else(|| Error::invalid(format!("{}: truncated record", what())))?;
        }
        if !e.compressed {
            return Ok(body.to_vec());
        }
        let mut r = Reader::new(body);
        let original = r.u32()?;
        if original > MAX_FILE {
            return Err(Error::invalid(format!("{}: file too large", what())));
        }
        let packed = &body[4..];
        let mut out = Vec::with_capacity(original as usize);
        if self.version == 105 {
            lz4_flex::frame::FrameDecoder::new(packed)
                .take(u64::from(original))
                .read_to_end(&mut out)
                .map_err(|err| Error::invalid(format!("{}: LZ4: {err}", what())))?;
        } else {
            flate2::read::ZlibDecoder::new(packed)
                .take(u64::from(original))
                .read_to_end(&mut out)
                .map_err(|err| Error::invalid(format!("{}: zlib: {err}", what())))?;
        }
        if out.len() != original as usize {
            return Err(Error::invalid(format!(
                "{}: expected {original} bytes, got {}",
                what(),
                out.len()
            )));
        }
        Ok(out)
    }

    /// Extracts a file by path.
    pub fn read_path(&self, path: &str) -> Result<Vec<u8>> {
        let i = self
            .find(path)
            .ok_or_else(|| Error::invalid(format!("{path} is not in {}", self.path.display())))?;
        self.read(i)
    }
}

/// Writes archives for tests: every flavor the reader supports.
#[cfg(test)]
pub(crate) mod testing {
    use std::collections::BTreeMap;

    /// `files`: path (`folder\name`) → contents. `compress` packs every file
    /// (zlib for 104, LZ4 frame for 105); `embed` sets the embedded-names flag.
    pub fn build(version: u32, files: &[(&str, &[u8])], compress: bool, embed: bool) -> Vec<u8> {
        use std::io::Write;
        let mut folders: BTreeMap<String, Vec<(String, Vec<u8>)>> = BTreeMap::new();
        for (path, data) in files {
            let (dir, name) = path.rsplit_once('\\').unwrap_or((".", path));
            let mut stored = Vec::new();
            if embed {
                stored.push(path.len() as u8);
                stored.extend_from_slice(path.as_bytes());
            }
            if compress {
                stored.extend_from_slice(&(data.len() as u32).to_le_bytes());
                if version == 105 {
                    let mut enc = lz4_flex::frame::FrameEncoder::new(Vec::new());
                    enc.write_all(data).unwrap();
                    stored.extend(enc.finish().unwrap());
                } else {
                    let mut enc =
                        flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
                    enc.write_all(data).unwrap();
                    stored.extend(enc.finish().unwrap());
                }
            } else {
                stored.extend_from_slice(data);
            }
            folders
                .entry(dir.to_string())
                .or_default()
                .push((name.to_string(), stored));
        }
        let n_files: usize = folders.values().map(Vec::len).sum();
        let folder_names_len: usize = folders.keys().map(|k| k.len() + 1).sum();
        let names_len: usize = folders.values().flatten().map(|(n, _)| n.len() + 1).sum();
        let rec = if version == 105 { 24 } else { 16 };
        let dir_block: usize = folders.keys().map(|k| k.len() + 2).sum::<usize>() + n_files * 16;
        let data_start = 36 + rec * folders.len() + dir_block + names_len;
        let mut flags = 0x3;
        if compress {
            flags |= 0x4;
        }
        if embed {
            flags |= 0x100;
        }
        let mut out = Vec::new();
        out.extend_from_slice(b"BSA\0");
        for v in [
            version,
            36,
            flags,
            folders.len() as u32,
            n_files as u32,
            folder_names_len as u32,
            names_len as u32,
        ] {
            out.extend_from_slice(&v.to_le_bytes());
        }
        out.extend_from_slice(&[0u8; 4]);
        for (dir, list) in &folders {
            out.extend_from_slice(&0u64.to_le_bytes());
            out.extend_from_slice(&(list.len() as u32).to_le_bytes());
            if version == 105 {
                out.extend_from_slice(&[0u8; 4]);
                out.extend_from_slice(&0u64.to_le_bytes());
            } else {
                out.extend_from_slice(&0u32.to_le_bytes());
            }
            let _ = dir;
        }
        let mut offset = data_start;
        let mut data = Vec::new();
        for (dir, list) in &folders {
            out.push((dir.len() + 1) as u8);
            out.extend_from_slice(dir.as_bytes());
            out.push(0);
            for (_, stored) in list {
                out.extend_from_slice(&0u64.to_le_bytes());
                out.extend_from_slice(&(stored.len() as u32).to_le_bytes());
                out.extend_from_slice(&(offset as u32).to_le_bytes());
                offset += stored.len();
                data.extend_from_slice(stored);
            }
        }
        for list in folders.values() {
            for (name, _) in list {
                out.extend_from_slice(name.as_bytes());
                out.push(0);
            }
        }
        assert_eq!(out.len(), data_start);
        out.extend(data);
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn roundtrip(version: u32, compress: bool, embed: bool) {
        let tex = vec![7u8; 5000];
        let files: Vec<(&str, &[u8])> = vec![
            ("meshes\\armor\\iron.nif", b"NIF data"),
            ("textures\\armor\\iron_d.dds", &tex),
            ("readme.txt", b"hello"),
        ];
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("Test.bsa");
        std::fs::write(&p, testing::build(version, &files, compress, embed)).unwrap();
        let a = Archive::open(&p).unwrap();
        assert_eq!(a.version, version);
        assert_eq!(a.files.len(), 3);
        for (path, data) in &files {
            let i = a.find(&path.replace('\\', "/").to_uppercase()).unwrap();
            assert_eq!(a.files[i].compressed, compress);
            assert_eq!(a.read(i).unwrap(), *data, "{path} v{version}");
        }
    }

    #[test]
    fn reads_all_versions() {
        for v in [103, 104, 105] {
            for compress in [false, true] {
                roundtrip(v, compress, false);
                if v != 103 {
                    roundtrip(v, compress, true);
                }
            }
        }
    }

    #[test]
    fn rejects_other_files() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("x.bsa");
        std::fs::write(&p, b"BTDX\x01\0\0\0GNRL").unwrap();
        assert!(Archive::open(&p).is_err());
        let mut bad = testing::build(105, &[("a\\b.txt", b"x")], false, false);
        bad[4] = 200;
        std::fs::write(&p, bad).unwrap();
        assert!(Archive::open(&p).is_err());
    }

    /// Reads a vanilla archive of the installed game, if there is one (read only).
    #[test]
    fn reads_game_archive_if_installed() {
        let data = std::path::PathBuf::from(
            std::env::var("STRIPTEASE_SKYRIM_DATA").unwrap_or_default(),
        );
        let p = data.join("Skyrim - Interface.bsa");
        if !p.is_file() {
            return;
        }
        let a = Archive::open(&p).unwrap();
        assert_eq!(a.version, 105);
        assert!(a.files.len() > 100);
        let i = a
            .files
            .iter()
            .position(|e| e.path.ends_with(".swf"))
            .unwrap();
        let swf = a.read(i).unwrap();
        // Flash files start with FWS / CWS / ZWS.
        assert_eq!(&swf[1..3], b"WS", "{}", a.files[i].path);
    }
}
