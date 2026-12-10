//! The game's registry entries that tools look for (xEdit, BodySlide, DynDOLOD, …):
//! `HKLM\Software\Wow6432Node\Bethesda Softworks\<game>` → `Installed Path` (the
//! 32-bit view; the Steam installer writes only that one, and tools read it there).
//!
//! The Steam installer writes them; GOG and Epic copies under Heroic or Lutris, moved
//! installs and fresh Wine prefixes often lack them, and the tools then do not find the
//! game. Under Wine the prefix's `system.reg` is read directly (no Wine start needed);
//! the fix is a `.reg` file that Wine's `reg import` (Linux) or the user (Windows,
//! needs administrator rights) imports.

use std::path::{Path, PathBuf};

use crate::GameVariant;

pub const VALUE: &str = "Installed Path";

/// One registry value below `HKEY_LOCAL_MACHINE`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegEntry {
    /// Key relative to HKLM, `\`-separated.
    pub key: String,
    pub value: String,
    pub data: String,
}

/// The key tools read (32-bit view, as the Steam installer writes it).
pub fn key(variant: GameVariant) -> String {
    format!(
        r"Software\Wow6432Node\Bethesda Softworks\{}",
        variant.mo2_game_name()
    )
}

/// Windows path of a Linux folder in a Wine prefix (`Z:` is `/`), with the trailing
/// backslash the Steam installer writes.
pub fn wine_path(dir: &Path) -> String {
    let s = dir.to_string_lossy().replace('/', "\\");
    let s = s.trim_end_matches('\\');
    format!("Z:{s}\\")
}

/// Windows path of a native folder, with a trailing backslash.
pub fn native_path(dir: &Path) -> String {
    let s = dir.to_string_lossy().replace('/', "\\");
    format!("{}\\", s.trim_end_matches('\\'))
}

/// The entries the game folder should have (`wine`: path as seen inside the prefix).
pub fn expected(variant: GameVariant, game_dir: &Path, wine: bool) -> Vec<RegEntry> {
    let data = if wine {
        wine_path(game_dir)
    } else {
        native_path(game_dir)
    };
    vec![RegEntry {
        key: key(variant),
        value: VALUE.into(),
        data,
    }]
}

/// A value from a Wine registry file (`system.reg`), keys and names case-insensitive.
pub fn wine_reg_value(text: &str, key: &str, value: &str) -> Option<String> {
    let want_key = key.to_lowercase();
    let want_value = format!("\"{}\"", escape(&value.to_lowercase()));
    let mut in_key = false;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix('[') {
            let name = rest.split(']').next().unwrap_or("");
            in_key = unescape(name).to_lowercase() == want_key;
            continue;
        }
        if !in_key {
            continue;
        }
        let Some((name, data)) = line.split_once('=') else {
            continue;
        };
        if name.to_lowercase() != want_value {
            continue;
        }
        // Only plain strings ("…"); `str(2):` and `hex:` values are not used here.
        let data = data.trim();
        return data
            .strip_prefix('"')
            .and_then(|d| d.strip_suffix('"'))
            .map(unescape);
    }
    None
}

fn escape(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}

fn unescape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            if let Some(n) = chars.next() {
                out.push(n);
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// Where a Windows path inside a prefix points on Linux: the drive letter through
/// `dosdevices/<x>:`, the rest matched case-insensitively as far as it exists.
pub fn resolve_wine_path(prefix: &Path, win: &str) -> Option<PathBuf> {
    let win = win.trim();
    let mut chars = win.chars();
    let letter = chars.next()?.to_ascii_lowercase();
    if chars.next()? != ':' || !letter.is_ascii_alphabetic() {
        return None;
    }
    let dosdevices = prefix.join("dosdevices");
    let link = dosdevices.join(format!("{letter}:"));
    let target = std::fs::read_link(&link).ok()?;
    let root = if target.is_absolute() {
        target
    } else {
        dosdevices.join(target)
    };
    let rest = win[2..].replace('\\', "/");
    let rest = rest.trim_matches('/');
    Some(if rest.is_empty() {
        root
    } else {
        join_ci(&root, rest)
    })
}

/// Joins `rel` below `root`, matching each component case-insensitively where the exact
/// name does not exist (Windows paths ignore case, Linux file systems do not).
fn join_ci(root: &Path, rel: &str) -> PathBuf {
    let mut cur = root.to_path_buf();
    for part in rel.split('/').filter(|p| !p.is_empty()) {
        let exact = cur.join(part);
        if exact.exists() {
            cur = exact;
            continue;
        }
        let found = std::fs::read_dir(&cur).ok().and_then(|rd| {
            rd.flatten()
                .find(|e| e.file_name().to_string_lossy().eq_ignore_ascii_case(part))
                .map(|e| e.path())
        });
        cur = found.unwrap_or(exact);
    }
    cur
}

/// Whether two folders are the same (after resolving links).
pub fn same_dir(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(x), Ok(y)) => x == y,
        _ => false,
    }
}

/// A value below `HKEY_LOCAL_MACHINE` (64-bit view: `Wow6432Node` in the key name is
/// taken literally).
#[cfg(windows)]
pub fn native_value(key: &str, value: &str) -> Option<String> {
    use winreg::RegKey;
    use winreg::enums::{HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_64KEY};
    RegKey::predef(HKEY_LOCAL_MACHINE)
        .open_subkey_with_flags(key, KEY_READ | KEY_WOW64_64KEY)
        .ok()?
        .get_value(value)
        .ok()
}

/// A `.reg` file setting the entries (UTF-16 with BOM, as regedit writes them).
pub fn reg_file(entries: &[RegEntry]) -> Vec<u8> {
    let mut text = String::from("Windows Registry Editor Version 5.00\r\n");
    for e in entries {
        text.push_str(&format!(
            "\r\n[HKEY_LOCAL_MACHINE\\{}]\r\n\"{}\"=\"{}\"\r\n",
            e.key,
            escape(&e.value),
            escape(&e.data)
        ));
    }
    let mut out = vec![0xFF, 0xFE];
    for u in text.encode_utf16() {
        out.extend_from_slice(&u.to_le_bytes());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const SYSTEM_REG: &str = r#"WINE REGISTRY Version 2
;; All keys relative to \\Machine

[Software\\Wow6432Node\\Bethesda Softworks\\Skyrim Special Edition] 1700000000
#time=1da0000000000
"Installed Path"="S:\\steamapps\\common\\Skyrim Special Edition\\"
"Other"=dword:00000001

[Software\\Bethesda Softworks\\Skyrim VR] 1700000000
"installed path"="Z:\\games\\Skyrim VR\\"
"#;

    #[test]
    fn reads_wine_registry_values() {
        assert_eq!(
            wine_reg_value(
                SYSTEM_REG,
                r"software\wow6432node\bethesda softworks\skyrim special edition",
                "Installed Path"
            )
            .as_deref(),
            Some(r"S:\steamapps\common\Skyrim Special Edition\")
        );
        assert_eq!(
            wine_reg_value(SYSTEM_REG, r"Software\Bethesda Softworks\Skyrim VR", VALUE).as_deref(),
            Some(r"Z:\games\Skyrim VR\")
        );
        assert_eq!(
            wine_reg_value(
                SYSTEM_REG,
                r"Software\Bethesda Softworks\Skyrim Special Edition",
                VALUE
            ),
            None
        );
        assert_eq!(
            wine_reg_value(
                SYSTEM_REG,
                r"Software\Wow6432Node\Bethesda Softworks\Skyrim Special Edition",
                "Other"
            ),
            None
        );
    }

    #[test]
    fn builds_paths_and_reg_files() {
        assert_eq!(
            wine_path(Path::new("/mnt/games/Skyrim SE/")),
            r"Z:\mnt\games\Skyrim SE\"
        );
        assert_eq!(
            native_path(Path::new(r"C:\Games\Skyrim")),
            r"C:\Games\Skyrim\"
        );
        let e = expected(GameVariant::SkyrimSE, Path::new("/g/Skyrim"), true);
        assert_eq!(
            e[0].key,
            r"Software\Wow6432Node\Bethesda Softworks\Skyrim Special Edition"
        );
        assert_eq!(e.len(), 1);
        assert_eq!(e[0].data, r"Z:\g\Skyrim\");
        let bytes = reg_file(&e[..1]);
        assert_eq!(&bytes[..2], &[0xFF, 0xFE]);
        let units: Vec<u16> = bytes[2..]
            .chunks(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        let text = String::from_utf16(&units).unwrap();
        assert!(text.contains(
            "[HKEY_LOCAL_MACHINE\\Software\\Wow6432Node\\Bethesda Softworks\\Skyrim Special Edition]\r\n\"Installed Path\"=\"Z:\\\\g\\\\Skyrim\\\\\""
        ));
    }

    #[cfg(unix)]
    #[test]
    fn resolves_drive_letters() {
        let root = std::env::temp_dir().join(format!("st-reg-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let game = root.join("library/SteamApps/common/Skyrim Special Edition");
        std::fs::create_dir_all(&game).unwrap();
        let dos = root.join("pfx/dosdevices");
        std::fs::create_dir_all(&dos).unwrap();
        std::os::unix::fs::symlink("/", dos.join("z:")).unwrap();
        std::os::unix::fs::symlink("../../library", dos.join("s:")).unwrap();
        let pfx = root.join("pfx");
        let via_s =
            resolve_wine_path(&pfx, r"S:\steamapps\common\Skyrim Special Edition\").unwrap();
        assert!(same_dir(&via_s, &game), "{via_s:?}");
        let via_z = resolve_wine_path(&pfx, &wine_path(&game)).unwrap();
        assert!(same_dir(&via_z, &game));
        assert!(resolve_wine_path(&pfx, r"Q:\x").is_none());
        assert!(resolve_wine_path(&pfx, "nonsense").is_none());
        let _ = std::fs::remove_dir_all(&root);
    }
}
