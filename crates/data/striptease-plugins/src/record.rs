//! Fast skim of a Skyrim plugin (`.esp`/`.esm`/`.esl`): header fields and the FormID of
//! every record, without decoding record contents.
//!
//! File layout (TES5/SSE): a `TES4` header record, then top-level groups. Records and
//! groups both have 24-byte headers:
//! - record: type, data size, flags, FormID, version control, version, unknown
//! - group: `GRUP`, total size (incl. header), label, type, stamps
//!
//! Groups contain records and groups back to back, so a flat walk that steps into every
//! group header and over every record body visits all records. Compressed records are
//! skipped by their stored size; their FormID is in the uncompressed header.

use serde::Serialize;

pub mod flags {
    pub const MASTER: u32 = 0x1;
    pub const LOCALIZED: u32 = 0x80;
    pub const LIGHT: u32 = 0x200;
}

/// Result of skimming one plugin.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginScan {
    /// `TES4` record flags.
    pub flags: u32,
    /// `HEDR` version (1.7 for SSE, 1.71 allows the extended ESL FormID range).
    pub header_version: f32,
    pub author: String,
    pub description: String,
    pub masters: Vec<String>,
    /// Number of records (excluding `TES4`).
    pub records: u32,
    /// Records this plugin defines itself (FormID mod index == number of masters).
    pub new_records: u32,
    /// Smallest and largest object id of the plugin's own records (0 if none).
    pub new_min: u32,
    pub new_max: u32,
    /// Raw FormIDs of records that override a master's record (mod index < masters).
    #[serde(skip)]
    pub overrides: Vec<u32>,
}

#[derive(Debug, thiserror::Error)]
pub enum ScanError {
    #[error("not a Skyrim plugin (no TES4 header)")]
    NotAPlugin,
    #[error("truncated or corrupt at offset {0}")]
    Corrupt(usize),
}

pub(crate) fn u32_at(b: &[u8], o: usize) -> Option<u32> {
    Some(u32::from_le_bytes(b.get(o..o + 4)?.try_into().ok()?))
}

pub(crate) fn zstring(b: &[u8]) -> String {
    let end = b.iter().position(|&c| c == 0).unwrap_or(b.len());
    // Plugin strings are Windows-1252 in practice; Latin-1 is close enough for display.
    b[..end].iter().map(|&c| c as char).collect()
}

pub(crate) const HEADER: usize = 24;

/// Parses the header record's subrecords.
fn parse_tes4(data: &[u8], scan: &mut PluginScan) {
    let mut pos = 0;
    let mut big_size: Option<usize> = None;
    while pos + 6 <= data.len() {
        let kind = &data[pos..pos + 4];
        let mut size = u16::from_le_bytes([data[pos + 4], data[pos + 5]]) as usize;
        pos += 6;
        if let Some(s) = big_size.take() {
            size = s;
        }
        let Some(body) = data.get(pos..pos + size) else {
            break;
        };
        match kind {
            b"XXXX" => big_size = u32_at(body, 0).map(|v| v as usize),
            b"HEDR" if body.len() >= 4 => {
                scan.header_version = f32::from_le_bytes(body[..4].try_into().unwrap());
            }
            b"CNAM" => scan.author = zstring(body),
            b"SNAM" => scan.description = zstring(body),
            b"MAST" => scan.masters.push(zstring(body)),
            _ => {}
        }
        pos += size;
    }
}

/// The `MAST` entries of a `TES4` record's data.
pub(crate) fn parse_masters(data: &[u8]) -> Vec<String> {
    let mut scan = PluginScan::default();
    parse_tes4(data, &mut scan);
    scan.masters
}

/// Skims a whole plugin file.
pub fn scan_bytes(b: &[u8]) -> Result<PluginScan, ScanError> {
    if b.len() < HEADER || &b[..4] != b"TES4" {
        return Err(ScanError::NotAPlugin);
    }
    let mut scan = PluginScan {
        flags: u32_at(b, 8).unwrap_or(0),
        ..Default::default()
    };
    let size = u32_at(b, 4).unwrap_or(0) as usize;
    let data = b.get(HEADER..HEADER + size).ok_or(ScanError::Corrupt(0))?;
    parse_tes4(data, &mut scan);

    let own = scan.masters.len().min(0xFF) as u32;
    let mut new_min = u32::MAX;
    let mut new_max = 0;
    let mut pos = HEADER + size;
    while pos + HEADER <= b.len() {
        if &b[pos..pos + 4] == b"GRUP" {
            let group_size = u32_at(b, pos + 4).unwrap_or(0) as usize;
            if group_size < HEADER {
                return Err(ScanError::Corrupt(pos));
            }
            pos += HEADER; // step into the group
            continue;
        }
        let data_size = u32_at(b, pos + 4).ok_or(ScanError::Corrupt(pos))? as usize;
        let form_id = u32_at(b, pos + 12).ok_or(ScanError::Corrupt(pos))?;
        scan.records += 1;
        let index = form_id >> 24;
        if index >= own {
            scan.new_records += 1;
            let obj = form_id & 0x00FF_FFFF;
            new_min = new_min.min(obj);
            new_max = new_max.max(obj);
        } else {
            scan.overrides.push(form_id);
        }
        pos += HEADER + data_size;
    }
    if pos != b.len() {
        return Err(ScanError::Corrupt(pos));
    }
    if scan.new_records > 0 {
        scan.new_min = new_min;
        scan.new_max = new_max;
    }
    Ok(scan)
}

impl PluginScan {
    pub fn is_master_flagged(&self) -> bool {
        self.flags & flags::MASTER != 0
    }

    pub fn is_light_flagged(&self) -> bool {
        self.flags & flags::LIGHT != 0
    }

    /// Could this (non-light) plugin be flagged as ESL without renumbering FormIDs?
    /// SSE accepts object ids 0x800–0xFFF; header version 1.71 (game 1.6.1130+) also
    /// allows 0x000–0x7FF.
    pub fn esl_eligible(&self) -> bool {
        self.new_records == 0 || self.new_ids_fit_esl()
    }

    /// The plugin's own records lie in the range a light plugin may use (0x800–0xFFF, from
    /// header 1.71 on 0x000–0xFFF).
    pub fn new_ids_fit_esl(&self) -> bool {
        let low = if self.header_version >= 1.705 {
            0
        } else {
            0x800
        };
        self.new_records == 0 || (self.new_min >= low && self.new_max <= 0xFFF)
    }
}

/// Builds a minimal valid plugin (masters, then one group with the given FormIDs).
/// Used by tests and fixtures; no real plugin files are kept in the repository.
pub fn synthetic(masters: &[&str], flags: u32, hedr: f32, form_ids: &[u32]) -> Vec<u8> {
    let mut tes4 = Vec::new();
    let mut sub = |kind: &[u8], body: &[u8]| {
        tes4.extend_from_slice(kind);
        tes4.extend_from_slice(&(body.len() as u16).to_le_bytes());
        tes4.extend_from_slice(body);
    };
    let mut hedr_body = hedr.to_le_bytes().to_vec();
    hedr_body.extend_from_slice(&(form_ids.len() as i32).to_le_bytes());
    hedr_body.extend_from_slice(&0x800u32.to_le_bytes());
    sub(b"HEDR", &hedr_body);
    sub(b"CNAM", b"me\0");
    for m in masters {
        let mut z = m.as_bytes().to_vec();
        z.push(0);
        sub(b"MAST", &z);
        sub(b"DATA", &0u64.to_le_bytes());
    }
    let mut out = Vec::new();
    let header = |out: &mut Vec<u8>, kind: &[u8], size: u32, flags: u32, id: u32| {
        out.extend_from_slice(kind);
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&flags.to_le_bytes());
        out.extend_from_slice(&id.to_le_bytes());
        out.extend_from_slice(&[0u8; 8]);
    };
    header(&mut out, b"TES4", tes4.len() as u32, flags, 0);
    out.extend_from_slice(&tes4);
    let records: usize = form_ids.len() * (HEADER + 4);
    header(
        &mut out,
        b"GRUP",
        (HEADER + records) as u32,
        u32::from_le_bytes(*b"WEAP"),
        0,
    );
    for id in form_ids {
        header(&mut out, b"WEAP", 4, 0, *id);
        out.extend_from_slice(b"EDID");
    }
    out
}

#[cfg(test)]
pub(crate) mod tests {
    pub use super::synthetic as plugin;
    use super::*;

    #[test]
    fn skims_header_and_records() {
        let b = plugin(
            &["Skyrim.esm"],
            flags::LIGHT,
            1.71,
            &[0x0001_2345, 0x0100_0801, 0x0100_0FFF],
        );
        let s = scan_bytes(&b).unwrap();
        assert_eq!(s.masters, ["Skyrim.esm"]);
        assert_eq!(s.author, "me");
        assert!(s.is_light_flagged() && !s.is_master_flagged());
        assert_eq!((s.records, s.new_records), (3, 2));
        assert_eq!(s.overrides, [0x0001_2345]);
        assert_eq!((s.new_min, s.new_max), (0x801, 0xFFF));
        assert!(s.esl_eligible());

        let s = scan_bytes(&plugin(&[], 0, 1.7, &[0x0000_0100])).unwrap();
        assert!(!s.esl_eligible(), "0x100 needs header 1.71");
        let s = scan_bytes(&plugin(&[], 0, 1.71, &[0x0000_0100])).unwrap();
        assert!(s.esl_eligible());

        assert!(matches!(scan_bytes(b"nope"), Err(ScanError::NotAPlugin)));
        let mut cut = plugin(&[], 0, 1.7, &[0x800]);
        cut.truncate(cut.len() - 2);
        assert!(matches!(scan_bytes(&cut), Err(ScanError::Corrupt(_))));
    }
}
