//! Conversion between paths stored in MO2 files and native paths.
//!
//! MO2 running under Wine/Proton stores paths like `Z:\mnt\games\Skyrim`.
//! On Linux the `Z:` drive maps to `/`; on Windows paths are used as-is.

use std::path::{Path, PathBuf};

/// Converts a path as written by MO2 into a native path for the current OS.
pub fn from_mo2(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if cfg!(windows) {
        return PathBuf::from(trimmed);
    }
    let bytes = trimmed.as_bytes();
    let has_z_drive = bytes.len() >= 2 && bytes[1] == b':' && bytes[0].eq_ignore_ascii_case(&b'z');
    if has_z_drive {
        let rest = trimmed[2..].replace('\\', "/");
        return PathBuf::from(if rest.is_empty() {
            "/".to_string()
        } else {
            rest
        });
    }
    // Other drive letters would need the prefix's `dosdevices` mapping; keep as-is for now.
    PathBuf::from(trimmed.replace('\\', "/"))
}

/// Converts a native path into the form MO2 expects in its INI files.
///
/// On Linux MO2 runs under Wine/Proton, so absolute paths become `Z:\...`.
pub fn to_mo2(path: &Path) -> String {
    let s = path.to_string_lossy();
    if cfg!(windows) {
        return s.into_owned();
    }
    if s.starts_with('/') {
        format!("Z:{}", s.replace('/', "\\"))
    } else {
        s.into_owned()
    }
}

#[cfg(all(test, not(windows)))]
mod tests {
    use super::*;

    #[test]
    fn converts_wine_z_drive() {
        assert_eq!(
            from_mo2(r"Z:\mnt\ssd\Skyrim"),
            PathBuf::from("/mnt/ssd/Skyrim")
        );
        assert_eq!(from_mo2("Z:/mnt/ssd/MO2"), PathBuf::from("/mnt/ssd/MO2"));
        assert_eq!(from_mo2("z:"), PathBuf::from("/"));
    }

    #[test]
    fn round_trips_to_wine_path() {
        let p = Path::new("/mnt/ssd/Skyrim Special Edition");
        assert_eq!(to_mo2(p), r"Z:\mnt\ssd\Skyrim Special Edition");
        assert_eq!(from_mo2(&to_mo2(p)), p);
    }
}
