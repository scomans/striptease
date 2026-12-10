//! Readers for the game's file formats, used by the Data, Archives and Saves tabs and the
//! previews of the mod info dialog (PLAN Phase 8):
//!
//! - [`bsa`]: Bethesda archives (v103 Oldrim, v104 SSE with zlib, v105 SSE with LZ4
//!   frames): list the contents and extract single files.
//! - [`ess`]: save game headers, screenshot and plugin list (LZ4 or zlib compressed body;
//!   only the start of the body is decompressed).
//! - [`dds`]: DDS textures decoded to RGBA (one mip level, for previews).
//! - [`nif`]: NIF header, block types, texture paths and the geometry of `BSTriShape`
//!   blocks (SSE), for a simple 3D preview.
//!
//! [`dds::check`] and [`nif::check`] look for damaged files (Asset Detective, PLAN Phase 9).
//!
//! Everything here only reads. Nothing touches the files it was given beyond reading.

pub mod bsa;
pub mod dds;
pub mod ess;
pub mod lz4;
pub mod nif;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{0}: {1}")]
    Io(String, std::io::Error),
    #[error("{0}")]
    Invalid(String),
}

impl Error {
    pub(crate) fn io(what: impl std::fmt::Display, e: std::io::Error) -> Self {
        Self::Io(what.to_string(), e)
    }

    pub(crate) fn invalid(msg: impl Into<String>) -> Self {
        Self::Invalid(msg.into())
    }
}

pub type Result<T> = std::result::Result<T, Error>;

/// A problem found by an asset check (`dds::check`, `nif::check`).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Issue {
    pub severity: Severity,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    /// Broken: the game crashes or shows garbage.
    Error,
    /// Questionable: works in many setups, crashes in some.
    Warning,
}

impl Issue {
    pub(crate) fn error(msg: impl Into<String>) -> Self {
        Self {
            severity: Severity::Error,
            message: msg.into(),
        }
    }

    pub(crate) fn warning(msg: impl Into<String>) -> Self {
        Self {
            severity: Severity::Warning,
            message: msg.into(),
        }
    }
}

/// Little-endian cursor over a byte slice with bounds-checked reads.
#[derive(Clone)]
pub(crate) struct Reader<'a> {
    pub b: &'a [u8],
    pub pos: usize,
}

impl<'a> Reader<'a> {
    pub fn new(b: &'a [u8]) -> Self {
        Self { b, pos: 0 }
    }

    pub fn bytes(&mut self, n: usize) -> Result<&'a [u8]> {
        let end = self
            .pos
            .checked_add(n)
            .filter(|&e| e <= self.b.len())
            .ok_or_else(|| Error::invalid("unexpected end of data"))?;
        let s = &self.b[self.pos..end];
        self.pos = end;
        Ok(s)
    }

    pub fn skip(&mut self, n: usize) -> Result<()> {
        self.bytes(n).map(|_| ())
    }

    pub fn u8(&mut self) -> Result<u8> {
        Ok(self.bytes(1)?[0])
    }

    pub fn u16(&mut self) -> Result<u16> {
        Ok(u16::from_le_bytes(self.bytes(2)?.try_into().unwrap()))
    }

    pub fn u32(&mut self) -> Result<u32> {
        Ok(u32::from_le_bytes(self.bytes(4)?.try_into().unwrap()))
    }

    pub fn i32(&mut self) -> Result<i32> {
        Ok(i32::from_le_bytes(self.bytes(4)?.try_into().unwrap()))
    }

    pub fn u64(&mut self) -> Result<u64> {
        Ok(u64::from_le_bytes(self.bytes(8)?.try_into().unwrap()))
    }

    pub fn f32(&mut self) -> Result<f32> {
        Ok(f32::from_le_bytes(self.bytes(4)?.try_into().unwrap()))
    }

    /// Windows-1252 text as written by the game (ASCII in practice; other bytes map to
    /// their Latin-1 code points, which is right for everything but 0x80–0x9F).
    pub fn text(b: &[u8]) -> String {
        if b.is_ascii() {
            String::from_utf8_lossy(b).into_owned()
        } else {
            b.iter().map(|&c| c as char).collect()
        }
    }

    /// String with a u16 length prefix (saves).
    pub fn wstring(&mut self) -> Result<String> {
        let n = self.u16()? as usize;
        Ok(Self::text(self.bytes(n)?))
    }
}
