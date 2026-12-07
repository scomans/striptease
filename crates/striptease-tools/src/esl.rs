//! Built-in ESL flagging (PLAN 4.10, like ESLifier but without renumbering).
//!
//! A plugin can carry the light flag without changes to its FormIDs when all records it
//! defines itself already use object ids of the light range (0x800–0xFFF; 0x000–0xFFF
//! with header version 1.71). Then only the flag bit in the `TES4` header changes, saves
//! and dependent plugins keep working. Plugins that would need compaction are refused:
//! renumbering FormIDs breaks saves and every plugin that references them.

use std::fs;
use std::path::Path;

use striptease_plugins::record::flags;

use crate::Error;

/// Why a plugin can or cannot be flagged.
pub fn check(bytes: &[u8], name: &str) -> Result<(), Error> {
    let scan = striptease_plugins::record::scan_bytes(bytes)
        .map_err(|e| Error::Invalid(format!("{name}: {e}")))?;
    if name.to_ascii_lowercase().ends_with(".esl") || scan.is_light_flagged() {
        return Err(Error::Invalid(format!("{name} is already a light plugin")));
    }
    if !scan.esl_eligible() {
        return Err(Error::Invalid(format!(
            "{name} defines records outside the light FormID range ({:03X}–{:03X}); \
             it would need renumbering, which breaks saves and dependent plugins",
            scan.new_min, scan.new_max
        )));
    }
    Ok(())
}

/// Sets the light flag in place (atomic write). The caller backs the file up first.
pub fn flag_file(path: &Path, name: &str) -> Result<(), Error> {
    let mut bytes = fs::read(path).map_err(|e| Error::io(path.display(), e))?;
    check(&bytes, name)?;
    let f = u32::from_le_bytes(bytes[8..12].try_into().unwrap()) | flags::LIGHT;
    bytes[8..12].copy_from_slice(&f.to_le_bytes());
    striptease_core::fsutil::write_atomic(path, &bytes).map_err(|e| Error::io(path.display(), e))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flags_only_eligible_plugins() {
        let tmp = tempfile::tempdir().unwrap();
        let ok = tmp.path().join("Small.esp");
        fs::write(
            &ok,
            striptease_plugins::record::synthetic(&["Skyrim.esm"], 0, 1.7, &[0x0100_0801, 0x12]),
        )
        .unwrap();
        flag_file(&ok, "Small.esp").unwrap();
        let scan = striptease_plugins::record::scan_bytes(&fs::read(&ok).unwrap()).unwrap();
        assert!(scan.is_light_flagged());
        assert!(flag_file(&ok, "Small.esp").is_err(), "already light");

        let big = tmp.path().join("Big.esp");
        fs::write(
            &big,
            striptease_plugins::record::synthetic(&["Skyrim.esm"], 0, 1.7, &[0x0100_1801]),
        )
        .unwrap();
        let before = fs::read(&big).unwrap();
        assert!(flag_file(&big, "Big.esp").is_err());
        assert_eq!(fs::read(&big).unwrap(), before);
    }
}
