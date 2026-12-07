//! Real record conflicts and subrecord-level differences (PLAN 4.6.3 and 4.10
//! "Open plugins in xEdit").
//!
//! The plugin analysis (`striptease-plugins`) only knows that two plugins override the
//! same FormIDs. Here the records' contents are compared:
//! - Each record's data (decompressed if needed) is hashed subrecord by subrecord.
//! - FormIDs are made independent of the plugin's master order: 4-byte words whose top
//!   byte is a valid master index are rewritten to "file name + object id" before hashing.
//!   This is a heuristic without a record schema (a FormID at an odd offset is not
//!   recognized); a miss can only make records look different, never equal.
//! - Noisy subrecords that tools rewrite without meaning are left out: model texture
//!   hashes (`MODT`, `MO2T`–`MO5T`, `DMDT`), worldspace offset and height data (`OFST`,
//!   `MHDT`), cell occlusion data (`TVDT`) and dialogue info counts (`TIFC`).
//!
//! Two plugins are in real conflict when they change at least one shared record
//! differently. Field names come from the Mutagen helper (`sidecar`), if installed.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use rayon::prelude::*;
use rustc_hash::FxHashMap;
use serde::Serialize;
use xxhash_rust::xxh3::Xxh3;

use crate::Error;

const HEADER: usize = 24;
const COMPRESSED: u32 = 0x0004_0000;
const NOISE: &[&[u8; 4]] = &[
    b"MODT", b"MO2T", b"MO3T", b"MO4T", b"MO5T", b"DMDT", b"OFST", b"MHDT", b"TVDT", b"TIFC",
];

/// A plugin and where its winning file is.
#[derive(Debug, Clone)]
pub struct PluginFile {
    pub name: String,
    pub path: PathBuf,
}

/// One record inside a plugin file.
#[derive(Debug, Clone, Copy)]
pub struct RawRecord<'a> {
    pub kind: [u8; 4],
    pub flags: u32,
    pub form_id: u32,
    pub data: &'a [u8],
}

impl RawRecord<'_> {
    /// Record data, decompressed if the record is compressed.
    pub fn payload(&self) -> Result<Cow<'_, [u8]>, Error> {
        if self.flags & COMPRESSED == 0 {
            return Ok(Cow::Borrowed(self.data));
        }
        if self.data.len() < 4 {
            return Err(Error::Invalid("compressed record without size".into()));
        }
        let size = u32::from_le_bytes(self.data[..4].try_into().unwrap()) as usize;
        let mut out = Vec::with_capacity(size.min(64 << 20));
        flate2::read::ZlibDecoder::new(&self.data[4..])
            .take(64 << 20)
            .read_to_end(&mut out)
            .map_err(|e| Error::Invalid(format!("decompressing record: {e}")))?;
        Ok(Cow::Owned(out))
    }
}

fn u32_at(b: &[u8], o: usize) -> Option<u32> {
    Some(u32::from_le_bytes(b.get(o..o + 4)?.try_into().ok()?))
}

/// Header facts needed to resolve FormIDs.
#[derive(Debug, Clone, Default)]
pub struct Header {
    pub flags: u32,
    pub masters: Vec<String>,
}

fn zstring(b: &[u8]) -> String {
    let end = b.iter().position(|&c| c == 0).unwrap_or(b.len());
    b[..end].iter().map(|&c| c as char).collect()
}

/// Reads the `TES4` header and calls `f` for every record (not for groups).
pub fn walk_records<'a>(b: &'a [u8], mut f: impl FnMut(&RawRecord<'a>)) -> Result<Header, Error> {
    if b.len() < HEADER || &b[..4] != b"TES4" {
        return Err(Error::Invalid(
            "not a Skyrim plugin (no TES4 header)".into(),
        ));
    }
    let size = u32_at(b, 4).unwrap_or(0) as usize;
    let tes4 = b
        .get(HEADER..HEADER + size)
        .ok_or_else(|| Error::Invalid("truncated header".into()))?;
    let mut header = Header {
        flags: u32_at(b, 8).unwrap_or(0),
        masters: Vec::new(),
    };
    for (kind, body) in subrecords(tes4) {
        if &kind == b"MAST" {
            header.masters.push(zstring(body));
        }
    }
    let mut pos = HEADER + size;
    while pos + HEADER <= b.len() {
        if &b[pos..pos + 4] == b"GRUP" {
            if u32_at(b, pos + 4).unwrap_or(0) < HEADER as u32 {
                return Err(Error::Invalid(format!("corrupt group at {pos}")));
            }
            pos += HEADER;
            continue;
        }
        let data_size = u32_at(b, pos + 4).unwrap_or(0) as usize;
        let data = b
            .get(pos + HEADER..pos + HEADER + data_size)
            .ok_or_else(|| Error::Invalid(format!("truncated record at {pos}")))?;
        f(&RawRecord {
            kind: b[pos..pos + 4].try_into().unwrap(),
            flags: u32_at(b, pos + 8).unwrap_or(0),
            form_id: u32_at(b, pos + 12).unwrap_or(0),
            data,
        });
        pos += HEADER + data_size;
    }
    Ok(header)
}

/// Subrecords of record data (`XXXX` sets the size of the next one).
pub fn subrecords(data: &[u8]) -> Vec<([u8; 4], &[u8])> {
    let mut out = Vec::new();
    let mut pos = 0;
    let mut big: Option<usize> = None;
    while pos + 6 <= data.len() {
        let kind: [u8; 4] = data[pos..pos + 4].try_into().unwrap();
        let mut size = u16::from_le_bytes([data[pos + 4], data[pos + 5]]) as usize;
        pos += 6;
        if let Some(s) = big.take() {
            size = s;
        }
        let Some(body) = data.get(pos..pos + size) else {
            break;
        };
        if &kind == b"XXXX" {
            big = u32_at(body, 0).map(|v| v as usize);
        } else {
            out.push((kind, body));
        }
        pos += size;
    }
    out
}

/// Maps file names to small ids shared by all plugins of one comparison.
#[derive(Default)]
pub struct Files(FxHashMap<String, u32>);

impl Files {
    pub fn id(&mut self, name: &str) -> u32 {
        let n = self.0.len() as u32;
        *self.0.entry(name.to_ascii_lowercase()).or_insert(n)
    }
}

/// A plugin's FormID index → global file id (masters, then the plugin itself).
fn file_ids(files: &mut Files, header: &Header, own: &str) -> Vec<u32> {
    let mut v: Vec<u32> = header.masters.iter().map(|m| files.id(m)).collect();
    v.push(files.id(own));
    v
}

/// Global key of a FormID: (file id << 24) | object id.
fn key(ids: &[u32], form_id: u32) -> u64 {
    let idx = ((form_id >> 24) as usize).min(ids.len() - 1);
    (u64::from(ids[idx]) << 24) | u64::from(form_id & 0x00FF_FFFF)
}

/// A word that may be a FormID: top byte is a valid file index, object id not 0.
/// Small values of file 0 (`< 0x800`) are left alone: they are mostly plain numbers,
/// and the few hardcoded engine forms there belong to the same master in practice.
fn looks_like_form_id(v: u32, ids: &[u32]) -> bool {
    ((v >> 24) as usize) < ids.len() && v & 0x00FF_FFFF != 0 && v >= 0x800
}

/// Content hash of a record's data, independent of the master order.
fn content_hash(kind: &[u8; 4], payload: &[u8], ids: &[u32]) -> u64 {
    let mut h = Xxh3::new();
    h.update(kind);
    for (sub, body) in subrecords(payload) {
        if NOISE.contains(&&sub) {
            continue;
        }
        h.update(&sub);
        h.update(&(body.len() as u32).to_le_bytes());
        if body.len() % 4 == 0 {
            for w in body.as_chunks::<4>().0 {
                let v = u32::from_le_bytes(*w);
                if looks_like_form_id(v, ids) {
                    h.update(&key(ids, v).to_le_bytes());
                } else {
                    h.update(w);
                }
            }
        } else {
            h.update(body);
        }
    }
    h.digest()
}

fn map(path: &Path) -> Result<memmap2::Mmap, Error> {
    let file = fs::File::open(path).map_err(|e| Error::io(path.display(), e))?;
    // SAFETY: read-only mapping of a user file; see striptease-plugins.
    unsafe { memmap2::Mmap::map(&file) }.map_err(|e| Error::io(path.display(), e))
}

/// Hashes of all records of a plugin (key → content hash), and its header.
fn hash_all(files: &mut Files, p: &PluginFile) -> Result<(Header, FxHashMap<u64, u64>), Error> {
    let m = map(&p.path)?;
    let mut raw: Vec<RawRecord<'_>> = Vec::new();
    let header = walk_records(&m, |r| raw.push(*r))?;
    let ids = file_ids(files, &header, &p.name);
    let hashes = raw
        .par_iter()
        .map(|r| {
            let h = r
                .payload()
                .map(|d| content_hash(&r.kind, &d, &ids))
                .unwrap_or(0);
            (key(&ids, r.form_id), h)
        })
        .collect();
    Ok((header, hashes))
}

/// How a candidate plugin relates to the targets.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RealConflict {
    pub plugin: String,
    /// Shared records the plugin changes differently.
    pub differing: u32,
    /// Shared records with the same content (no real conflict).
    pub identical: u32,
}

/// Plugins among `candidates` that change records of `targets` differently. Masters of
/// the targets (recursively) are left out: xEdit loads them anyway and overriding them
/// is not a conflict. Sorted by number of differing records.
pub fn real_conflicts(
    targets: &[PluginFile],
    candidates: &[PluginFile],
) -> Result<Vec<RealConflict>, Error> {
    let mut files = Files::default();
    let mut wanted: FxHashMap<u64, Vec<u64>> = FxHashMap::default();
    let mut skip: HashSet<String> = HashSet::new();
    let mut pending: Vec<String> = Vec::new();
    for t in targets {
        let (header, hashes) = hash_all(&mut files, t)?;
        skip.insert(t.name.to_ascii_lowercase());
        pending.extend(header.masters.iter().map(|m| m.to_ascii_lowercase()));
        for (k, h) in hashes {
            wanted.entry(k).or_default().push(h);
        }
    }
    // Master closure of the targets among the candidates.
    let by_name: HashMap<String, &PluginFile> = candidates
        .iter()
        .map(|c| (c.name.to_ascii_lowercase(), c))
        .collect();
    while let Some(m) = pending.pop() {
        if !skip.insert(m.clone()) {
            continue;
        }
        if let Some(c) = by_name.get(&m)
            && let Ok(mm) = map(&c.path)
            && let Ok(h) = header_only(&mm)
        {
            pending.extend(h.masters.iter().map(|x| x.to_ascii_lowercase()));
        }
    }
    let todo: Vec<(&PluginFile, Vec<u32>)> = candidates
        .iter()
        .filter(|c| !skip.contains(&c.name.to_ascii_lowercase()))
        .filter_map(|c| {
            let m = map(&c.path).ok()?;
            let header = header_only(&m).ok()?;
            Some((c, file_ids(&mut files, &header, &c.name)))
        })
        .collect();
    let mut out: Vec<RealConflict> = todo
        .par_iter()
        .filter_map(|(c, ids)| {
            let m = map(&c.path).ok()?;
            let mut differing = 0;
            let mut identical = 0;
            walk_records(&m, |r| {
                let k = key(ids, r.form_id);
                if let Some(hs) = wanted.get(&k) {
                    let h = r
                        .payload()
                        .map(|d| content_hash(&r.kind, &d, ids))
                        .unwrap_or(1);
                    if hs.iter().all(|&x| x == h) {
                        identical += 1;
                    } else {
                        differing += 1;
                    }
                }
            })
            .ok()?;
            (differing > 0 || identical > 0).then(|| RealConflict {
                plugin: c.name.clone(),
                differing,
                identical,
            })
        })
        .collect();
    out.retain(|c| c.differing > 0);
    out.sort_by(|a, b| b.differing.cmp(&a.differing).then(a.plugin.cmp(&b.plugin)));
    Ok(out)
}

/// Only the `TES4` header (masters, flags).
pub fn header_only(b: &[u8]) -> Result<Header, Error> {
    if b.len() < HEADER || &b[..4] != b"TES4" {
        return Err(Error::Invalid(
            "not a Skyrim plugin (no TES4 header)".into(),
        ));
    }
    let size = u32_at(b, 4).unwrap_or(0) as usize;
    let tes4 = b
        .get(HEADER..HEADER + size)
        .ok_or_else(|| Error::Invalid("truncated header".into()))?;
    let mut h = Header {
        flags: u32_at(b, 8).unwrap_or(0),
        masters: Vec::new(),
    };
    for (kind, body) in subrecords(tes4) {
        if &kind == b"MAST" {
            h.masters.push(zstring(body));
        }
    }
    Ok(h)
}

// ----- record details ----------------------------------------------------------------------

/// A FormID independent of load order: object id and the file that defines it
/// (Mutagen's FormKey format `012EB7:Skyrim.esm`).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize)]
pub struct FormKey {
    pub id: u32,
    pub file: String,
}

impl FormKey {
    pub fn parse(s: &str) -> Option<Self> {
        let (id, file) = s.split_once(':')?;
        let id = u32::from_str_radix(id.trim().trim_start_matches("0x"), 16).ok()?;
        let file = file.trim();
        (id <= 0x00FF_FFFF && !file.is_empty()).then(|| FormKey {
            id,
            file: file.to_string(),
        })
    }
}

impl std::fmt::Display for FormKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:06X}:{}", self.id, self.file)
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SubrecordValue {
    pub plugin: String,
    pub size: usize,
    /// Text for string subrecords, otherwise the first bytes as hex.
    pub preview: String,
}

/// A subrecord (n-th occurrence of its type) that differs between versions.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SubrecordDiff {
    /// e.g. `DATA` or `KWDA#2` for the second occurrence.
    pub subrecord: String,
    /// One entry per plugin; a missing subrecord has size 0 and preview "(missing)".
    pub values: Vec<SubrecordValue>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RecordDiff {
    pub form_key: String,
    pub record_type: String,
    pub editor_id: Option<String>,
    /// Plugins that contain the record, in the given (load) order.
    pub plugins: Vec<String>,
    pub differences: Vec<SubrecordDiff>,
}

fn preview(kind: &[u8; 4], body: &[u8]) -> String {
    let texty = matches!(
        kind,
        b"EDID" | b"FULL" | b"DESC" | b"MODL" | b"ICON" | b"MICO" | b"NAM1" | b"RNAM"
    );
    if texty
        && body.len() > 1
        && body[..body.len() - 1]
            .iter()
            .all(|&c| (0x20..0x7F).contains(&c))
    {
        return zstring(body);
    }
    let shown: Vec<String> = body.iter().take(32).map(|b| format!("{b:02X}")).collect();
    let mut s = shown.join(" ");
    if body.len() > 32 {
        s.push_str(" …");
    }
    s
}

/// Normalized subrecords of one version of a record: (label, body with FormIDs as keys).
/// A subrecord of one record version: label (`KWDA#2`), type, normalized body, raw body.
type Normalized = (String, [u8; 4], Vec<u8>, Vec<u8>);

fn normalized(payload: &[u8], ids: &[u32]) -> Vec<Normalized> {
    let mut seen: HashMap<[u8; 4], u32> = HashMap::new();
    subrecords(payload)
        .into_iter()
        .filter(|(k, _)| !NOISE.contains(&k))
        .map(|(k, body)| {
            let n = seen.entry(k).or_default();
            *n += 1;
            let label = if *n == 1 {
                String::from_utf8_lossy(&k).into_owned()
            } else {
                format!("{}#{}", String::from_utf8_lossy(&k), n)
            };
            let mut norm = Vec::with_capacity(body.len() * 2);
            if body.len() % 4 == 0 {
                for w in body.as_chunks::<4>().0 {
                    let v = u32::from_le_bytes(*w);
                    if looks_like_form_id(v, ids) {
                        norm.extend_from_slice(&key(ids, v).to_le_bytes());
                    } else {
                        norm.extend_from_slice(w);
                    }
                }
            } else {
                norm.extend_from_slice(body);
            }
            (label, k, norm, body.to_vec())
        })
        .collect()
}

/// Which subrecords of `form` differ between the plugins that contain it.
pub fn diff_record(plugins: &[PluginFile], form: &FormKey) -> Result<RecordDiff, Error> {
    let mut files = Files::default();
    let wanted_file = files.id(&form.file);
    let want = (u64::from(wanted_file) << 24) | u64::from(form.id);
    let mut versions = Vec::new();
    let mut record_type = String::new();
    let mut editor_id = None;
    for p in plugins {
        let m = map(&p.path)?;
        let header = header_only(&m)?;
        let ids = file_ids(&mut files, &header, &p.name);
        let mut found = None;
        walk_records(&m, |r| {
            if found.is_none() && key(&ids, r.form_id) == want {
                found = Some((r.kind, r.payload().map(|d| d.into_owned())));
            }
        })?;
        if let Some((kind, payload)) = found {
            let payload = payload?;
            record_type = String::from_utf8_lossy(&kind).into_owned();
            let subs = normalized(&payload, &ids);
            if editor_id.is_none() {
                editor_id = subs.iter().find(|s| &s.1 == b"EDID").map(|s| zstring(&s.3));
            }
            versions.push((p.name.clone(), subs));
        }
    }
    if versions.is_empty() {
        return Err(Error::Invalid(format!("no plugin contains {form}")));
    }
    let mut labels: Vec<String> = Vec::new();
    for (_, subs) in &versions {
        for s in subs {
            if !labels.contains(&s.0) {
                labels.push(s.0.clone());
            }
        }
    }
    let mut differences = Vec::new();
    for label in labels {
        let vals: Vec<Option<&Normalized>> = versions
            .iter()
            .map(|(_, subs)| subs.iter().find(|s| s.0 == label))
            .collect();
        let first = vals[0].map(|v| &v.2);
        if vals.iter().all(|v| v.map(|v| &v.2) == first) {
            continue;
        }
        differences.push(SubrecordDiff {
            subrecord: label,
            values: versions
                .iter()
                .zip(&vals)
                .map(|((plugin, _), v)| match v {
                    Some((_, k, _, raw)) => SubrecordValue {
                        plugin: plugin.clone(),
                        size: raw.len(),
                        preview: preview(k, raw),
                    },
                    None => SubrecordValue {
                        plugin: plugin.clone(),
                        size: 0,
                        preview: "(missing)".into(),
                    },
                })
                .collect(),
        });
    }
    Ok(RecordDiff {
        form_key: form.to_string(),
        record_type,
        editor_id,
        plugins: versions.into_iter().map(|(p, _)| p).collect(),
        differences,
    })
}

/// A record both plugins contain with different content.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SharedRecord {
    pub form_key: String,
    pub record_type: String,
    pub editor_id: Option<String>,
}

/// Records that `a` and `b` both change, with different content (at most `limit`), plus
/// the total counts.
pub fn differing_records(
    a: &PluginFile,
    b: &PluginFile,
    limit: usize,
) -> Result<(Vec<SharedRecord>, u32, u32), Error> {
    let mut files = Files::default();
    let ma = map(&a.path)?;
    let ha = header_only(&ma)?;
    let ida = file_ids(&mut files, &ha, &a.name);
    let mut in_a: FxHashMap<u64, (u64, [u8; 4], Option<String>)> = FxHashMap::default();
    walk_records(&ma, |r| {
        let Ok(d) = r.payload() else { return };
        let edid = subrecords(&d)
            .into_iter()
            .find(|(k, _)| k == b"EDID")
            .map(|(_, b)| zstring(b));
        in_a.insert(
            key(&ida, r.form_id),
            (content_hash(&r.kind, &d, &ida), r.kind, edid),
        );
    })?;
    let mb = map(&b.path)?;
    let hb = header_only(&mb)?;
    let idb = file_ids(&mut files, &hb, &b.name);
    let names: HashMap<u32, String> = files.0.iter().map(|(n, &i)| (i, n.clone())).collect();
    let display = |k: u64| -> String {
        let file = names.get(&((k >> 24) as u32)).cloned().unwrap_or_default();
        // Keep the casing of the plugin's own master entry if possible.
        let shown = ha
            .masters
            .iter()
            .chain(hb.masters.iter())
            .chain([&a.name, &b.name])
            .find(|m| m.eq_ignore_ascii_case(&file))
            .cloned()
            .unwrap_or(file);
        format!("{:06X}:{shown}", k & 0x00FF_FFFF)
    };
    let mut out = Vec::new();
    let mut differing = 0;
    let mut identical = 0;
    walk_records(&mb, |r| {
        let k = key(&idb, r.form_id);
        let Some((ha_hash, kind, edid)) = in_a.get(&k) else {
            return;
        };
        let h = r
            .payload()
            .map(|d| content_hash(&r.kind, &d, &idb))
            .unwrap_or(1);
        if h == *ha_hash {
            identical += 1;
            return;
        }
        differing += 1;
        if out.len() < limit {
            out.push(SharedRecord {
                form_key: display(k),
                record_type: String::from_utf8_lossy(kind).into_owned(),
                editor_id: edid.clone(),
            });
        }
    })?;
    Ok((out, differing, identical))
}

// ----- test fixtures -----------------------------------------------------------------------

/// Builds a plugin from (type, FormID, subrecords) records, for tests in this crate and
/// others (no real plugin files are kept in the repository).
/// A test record: type, FormID, subrecords.
pub type TestRecord<'a> = (&'a [u8; 4], u32, Vec<(&'a [u8; 4], Vec<u8>)>);

pub fn build_plugin(masters: &[&str], flags: u32, records: &[TestRecord<'_>]) -> Vec<u8> {
    fn sub(out: &mut Vec<u8>, kind: &[u8; 4], body: &[u8]) {
        out.extend_from_slice(kind);
        out.extend_from_slice(&(body.len() as u16).to_le_bytes());
        out.extend_from_slice(body);
    }
    fn header(out: &mut Vec<u8>, kind: &[u8; 4], size: u32, flags: u32, id: u32) {
        out.extend_from_slice(kind);
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&flags.to_le_bytes());
        out.extend_from_slice(&id.to_le_bytes());
        out.extend_from_slice(&[0u8; 8]);
    }
    let mut tes4 = Vec::new();
    let mut hedr = 1.71f32.to_le_bytes().to_vec();
    hedr.extend_from_slice(&(records.len() as i32).to_le_bytes());
    hedr.extend_from_slice(&0x800u32.to_le_bytes());
    sub(&mut tes4, b"HEDR", &hedr);
    for m in masters {
        let mut z = m.as_bytes().to_vec();
        z.push(0);
        sub(&mut tes4, b"MAST", &z);
        sub(&mut tes4, b"DATA", &0u64.to_le_bytes());
    }
    let mut out = Vec::new();
    header(&mut out, b"TES4", tes4.len() as u32, flags, 0);
    out.extend_from_slice(&tes4);
    // One group per record keeps the builder simple; readers walk groups flat anyway.
    for (kind, id, subs) in records {
        let mut data = Vec::new();
        for (k, b) in subs {
            sub(&mut data, k, b);
        }
        header(
            &mut out,
            b"GRUP",
            (HEADER * 2 + data.len()) as u32,
            u32::from_le_bytes(**kind),
            0,
        );
        header(&mut out, kind, data.len() as u32, 0, *id);
        out.extend_from_slice(&data);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn edid(s: &str) -> Vec<u8> {
        let mut v = s.as_bytes().to_vec();
        v.push(0);
        v
    }

    fn write(dir: &Path, name: &str, bytes: Vec<u8>) -> PluginFile {
        let path = dir.join(name);
        fs::write(&path, bytes).unwrap();
        PluginFile {
            name: name.into(),
            path,
        }
    }

    #[test]
    fn content_hash_ignores_master_order_and_noise() {
        let tmp = tempfile::tempdir().unwrap();
        let d = tmp.path();
        // Both override Skyrim.esm's weapon 0x012EB7 with damage 10, referencing a
        // keyword of Dawnguard.esm (0x000801), but with different master orders.
        let kw_a = (1u32 << 24) | 0x801; // A: masters [Skyrim, Dawnguard]
        let kw_b = 0x801u32; // B: masters [Dawnguard, Skyrim]
        let a = write(
            d,
            "A.esp",
            build_plugin(
                &["Skyrim.esm", "Dawnguard.esm"],
                0,
                &[(
                    b"WEAP",
                    0x012EB7,
                    vec![
                        (b"EDID", edid("IronSword")),
                        (b"KWDA", kw_a.to_le_bytes().to_vec()),
                        (b"MODT", vec![1, 2, 3]),
                        (b"DATA", 10u32.to_le_bytes().to_vec()),
                    ],
                )],
            ),
        );
        let b = write(
            d,
            "B.esp",
            build_plugin(
                &["Dawnguard.esm", "Skyrim.esm"],
                0,
                &[(
                    b"WEAP",
                    (1 << 24) | 0x012EB7,
                    vec![
                        (b"EDID", edid("IronSword")),
                        (b"KWDA", kw_b.to_le_bytes().to_vec()),
                        (b"MODT", vec![9]),
                        (b"DATA", 10u32.to_le_bytes().to_vec()),
                    ],
                )],
            ),
        );
        let c = write(
            d,
            "C.esp",
            build_plugin(
                &["Skyrim.esm"],
                0,
                &[(
                    b"WEAP",
                    0x012EB7,
                    vec![
                        (b"EDID", edid("IronSword")),
                        (b"DATA", 12u32.to_le_bytes().to_vec()),
                    ],
                )],
            ),
        );
        let (recs, differing, identical) = differing_records(&a, &b, 10).unwrap();
        assert_eq!((recs.len(), differing, identical), (0, 0, 1));
        let (recs, differing, _) = differing_records(&a, &c, 10).unwrap();
        assert_eq!(differing, 1);
        assert_eq!(recs[0].form_key, "012EB7:Skyrim.esm");
        assert_eq!(recs[0].editor_id.as_deref(), Some("IronSword"));

        let conflicts = real_conflicts(std::slice::from_ref(&a), &[b.clone(), c.clone()]).unwrap();
        assert_eq!(
            conflicts,
            [RealConflict {
                plugin: "C.esp".into(),
                differing: 1,
                identical: 0
            }]
        );

        let diff = diff_record(&[a, b, c], &FormKey::parse("012EB7:Skyrim.esm").unwrap()).unwrap();
        assert_eq!(diff.record_type, "WEAP");
        assert_eq!(diff.plugins, ["A.esp", "B.esp", "C.esp"]);
        let labels: Vec<_> = diff
            .differences
            .iter()
            .map(|d| d.subrecord.as_str())
            .collect();
        assert_eq!(labels, ["KWDA", "DATA"]);
        assert_eq!(diff.differences[1].values[2].preview, "0C 00 00 00");
        assert_eq!(diff.differences[0].values[2].preview, "(missing)");
    }

    #[test]
    fn patches_of_a_target_count_and_masters_do_not() {
        let tmp = tempfile::tempdir().unwrap();
        let d = tmp.path();
        let master = write(
            d,
            "M.esm",
            build_plugin(
                &["Skyrim.esm"],
                1,
                &[(b"NPC_", 0x01_000800, vec![(b"EDID", edid("Bob"))])],
            ),
        );
        let target = write(
            d,
            "T.esp",
            build_plugin(
                &["Skyrim.esm", "M.esm"],
                0,
                &[
                    (b"NPC_", 0x01_000800, vec![(b"EDID", edid("Bob2"))]),
                    (b"ARMO", 0x02_000800, vec![(b"EDID", edid("Hat"))]),
                ],
            ),
        );
        let patch = write(
            d,
            "P.esp",
            build_plugin(
                &["T.esp"],
                0,
                &[(b"ARMO", 0x800, vec![(b"EDID", edid("Hat2"))])],
            ),
        );
        let out = real_conflicts(&[target], &[master, patch]).unwrap();
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].plugin, "P.esp");
    }

    #[test]
    fn compressed_records_are_read() {
        use std::io::Write;
        let mut data = Vec::new();
        data.extend_from_slice(b"EDID");
        data.extend_from_slice(&4u16.to_le_bytes());
        data.extend_from_slice(b"abc\0");
        let mut enc = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
        enc.write_all(&data).unwrap();
        let mut body = (data.len() as u32).to_le_bytes().to_vec();
        body.extend(enc.finish().unwrap());
        let r = RawRecord {
            kind: *b"NPC_",
            flags: COMPRESSED,
            form_id: 1,
            data: &body,
        };
        assert_eq!(&*r.payload().unwrap(), &data[..]);
        assert_eq!(
            FormKey::parse("0x12eb7:Skyrim.esm").unwrap().to_string(),
            "012EB7:Skyrim.esm"
        );
        assert!(FormKey::parse("zz:Skyrim.esm").is_none());
    }
}
