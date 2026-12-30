//! `nxm://` links ("Mod Manager Download" on the Nexus website) and registering the app
//! as their handler.
//!
//! - **Linux:** a `.desktop` file in `$XDG_DATA_HOME/applications` with
//!   `MimeType=x-scheme-handler/nxm;`, made the default with `xdg-mime` (or, without it,
//!   by editing `$XDG_CONFIG_HOME/mimeapps.list`).
//! - **Windows:** `HKCU\Software\Classes\nxm` with `URL Protocol` and
//!   `shell\open\command`.
//!
//! Registration only happens when the user clicks the button in the settings; the
//! previous handler is returned so it can be restored.

use std::fs;
use std::path::PathBuf;
use std::process::Command;

use serde::{Deserialize, Serialize};

use crate::{NexusError, Result};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NxmLink {
    pub game: String,
    pub mod_id: i64,
    pub file_id: i64,
    /// Download key and expiry (free accounts need them).
    pub key: Option<String>,
    pub expires: Option<i64>,
    pub user_id: Option<i64>,
}

/// A collection, optionally one of its revisions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionLink {
    pub game: String,
    pub slug: String,
    /// The newest one if `None`.
    pub revision: Option<i64>,
}

impl CollectionLink {
    /// `nxm://<game>/collections/<slug>/revisions/<n>`, or the address of a collection's page.
    /// `None`: a link to something else.
    pub fn parse(url: &str) -> Option<Self> {
        let url = url.trim();
        let (scheme, rest) = url.split_once("://").unwrap_or(("https", url));
        let path = rest.split(['?', '#']).next().unwrap_or_default();
        let mut parts = path.split('/').filter(|p| !p.is_empty()).peekable();
        if !scheme.eq_ignore_ascii_case("nxm") {
            let host = parts.next()?.to_ascii_lowercase();
            if !NEXUS_HOSTS.contains(&host.as_str()) {
                return None;
            }
            parts.next_if_eq(&"games");
        }
        let game = parts.next()?.to_ascii_lowercase();
        parts.next_if_eq(&"collections")?;
        let slug = parts.next()?.to_string();
        if ![&game, &slug]
            .iter()
            .all(|p| p.chars().all(|c| c.is_ascii_alphanumeric()))
        {
            return None;
        }
        let revision = match parts.next_if_eq(&"revisions") {
            Some(_) => parts.next()?.parse().ok().filter(|r| *r > 0),
            None => None,
        };
        Some(CollectionLink {
            game,
            slug,
            revision,
        })
    }
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%'
            && i + 2 < b.len()
            && let Ok(v) =
                u8::from_str_radix(std::str::from_utf8(&b[i + 1..i + 3]).unwrap_or(""), 16)
        {
            out.push(v);
            i += 3;
            continue;
        }
        out.push(if b[i] == b'+' { b' ' } else { b[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

impl NxmLink {
    /// `nxm://<game>/mods/<mod>/files/<file>?key=…&expires=…&user_id=…`
    pub fn parse(url: &str) -> Result<Self> {
        let bad = || NexusError::Invalid(format!("not a Nexus mod download link: {url}"));
        let rest = url
            .trim()
            .strip_prefix("nxm://")
            .or_else(|| url.trim().strip_prefix("NXM://"))
            .ok_or_else(bad)?;
        let (path, query) = rest.split_once('?').unwrap_or((rest, ""));
        let parts: Vec<&str> = path.trim_end_matches('/').split('/').collect();
        let [game, kind, mod_id, files, file_id] = parts[..] else {
            return Err(bad());
        };
        if !kind.eq_ignore_ascii_case("mods") || !files.eq_ignore_ascii_case("files") {
            return Err(bad());
        }
        let game = game.to_ascii_lowercase();
        if game.is_empty() || !game.chars().all(|c| c.is_ascii_alphanumeric()) {
            return Err(bad());
        }
        let mut link = NxmLink {
            game,
            mod_id: mod_id.parse().map_err(|_| bad())?,
            file_id: file_id.parse().map_err(|_| bad())?,
            key: None,
            expires: None,
            user_id: None,
        };
        if link.mod_id <= 0 || link.file_id <= 0 {
            return Err(bad());
        }
        for pair in query.split('&').filter(|p| !p.is_empty()) {
            let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
            let v = percent_decode(v);
            match k {
                "key" if !v.is_empty() => link.key = Some(v),
                "expires" => link.expires = v.parse().ok(),
                "user_id" => link.user_id = v.parse().ok(),
                _ => {}
            }
        }
        Ok(link)
    }

    /// The download key, if still valid (`now` in seconds since 1970).
    pub fn auth(&self, now: i64) -> Option<(&str, i64)> {
        match (&self.key, self.expires) {
            (Some(k), Some(e)) if e > now => Some((k.as_str(), e)),
            _ => None,
        }
    }
}

/// The Nexus page of a file (for free accounts: the user clicks "Mod Manager Download").
pub fn file_page_url(game: &str, mod_id: i64, file_id: i64) -> String {
    format!("https://www.nexusmods.com/{game}/mods/{mod_id}?tab=files&file_id={file_id}")
}

pub fn mod_page_url(game: &str, mod_id: i64) -> String {
    format!("https://www.nexusmods.com/{game}/mods/{mod_id}")
}

const NEXUS_HOSTS: &[&str] = &["nexusmods.com", "www.nexusmods.com", "next.nexusmods.com"];

/// Game domain and mod id of a mod page address, also in the form with `/games/` and
/// with a tab, query or fragment behind the id.
pub fn parse_mod_page_url(url: &str) -> Result<(String, i64)> {
    let bad = || NexusError::Invalid(format!("not the address of a Nexus mod page: {url}"));
    let rest = url.trim();
    let rest = rest
        .strip_prefix("https://")
        .or_else(|| rest.strip_prefix("http://"))
        .unwrap_or(rest);
    let path = rest.split(['?', '#']).next().unwrap_or_default();
    let mut parts = path.split('/').filter(|p| !p.is_empty()).peekable();
    let host = parts.next().unwrap_or_default().to_ascii_lowercase();
    if !NEXUS_HOSTS.contains(&host.as_str()) {
        return Err(bad());
    }
    parts.next_if_eq(&"games");
    let (Some(game), Some("mods"), Some(id)) = (parts.next(), parts.next(), parts.next()) else {
        return Err(bad());
    };
    let id = id.parse().ok().filter(|id| *id > 0).ok_or_else(bad)?;
    Ok((game.to_ascii_lowercase(), id))
}

// ----- handler status ---------------------------------------------------------------------

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandlerStatus {
    /// The current handler: desktop file name (Linux) or command line (Windows).
    pub current: Option<String>,
    /// The current handler is this app.
    pub is_ours: bool,
    /// What [`register`] writes.
    pub ours: String,
}

/// Desktop file name of our handler.
pub const DESKTOP_FILE: &str = "striptease-nxm.desktop";
const MIME: &str = "x-scheme-handler/nxm";

/// Quotes one argument of a desktop entry's `Exec` key (Desktop Entry Specification:
/// reserved characters in double quotes, `"`, `` ` ``, `$`, `\` escaped, `%` doubled;
/// then the backslashes of the string value itself doubled).
pub fn desktop_exec_arg(arg: &str) -> String {
    let plain = !arg.is_empty()
        && arg
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "/-_.+,:=@".contains(c));
    let arg = arg.replace('%', "%%");
    if plain {
        return arg;
    }
    let mut q = String::from("\"");
    for c in arg.chars() {
        if matches!(c, '"' | '`' | '$' | '\\') {
            q.push('\\');
        }
        q.push(c);
    }
    q.push('"');
    q.replace('\\', "\\\\")
}

pub fn desktop_entry(command: &[String]) -> String {
    let exec: Vec<String> = command.iter().map(|a| desktop_exec_arg(a)).collect();
    format!(
        "[Desktop Entry]\nType=Application\nName=S.T.R.I.P.T.E.A.S.E. (Nexus downloads)\n\
         Comment=Opens Nexus \"Mod Manager Download\" links in S.T.R.I.P.T.E.A.S.E.\n\
         Exec={} %u\nMimeType={MIME};\nNoDisplay=true\nTerminal=false\n",
        exec.join(" ")
    )
}

/// Sets `x-scheme-handler/nxm` in a `mimeapps.list` (under `[Default Applications]`),
/// keeping everything else. Returns the new text.
pub fn set_mimeapps_default(text: &str, desktop: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    let mut in_defaults = false;
    let mut done = false;
    for line in text.lines() {
        let t = line.trim();
        if t.starts_with('[') {
            if in_defaults && !done {
                out.push(format!("{MIME}={desktop};"));
                done = true;
            }
            in_defaults = t == "[Default Applications]";
        } else if in_defaults && t.split('=').next().map(str::trim) == Some(MIME) {
            if !done {
                out.push(format!("{MIME}={desktop};"));
                done = true;
            }
            continue;
        }
        out.push(line.to_string());
    }
    if !done {
        if !in_defaults {
            if out.last().is_some_and(|l| !l.trim().is_empty()) {
                out.push(String::new());
            }
            out.push("[Default Applications]".into());
        }
        out.push(format!("{MIME}={desktop};"));
    }
    let mut s = out.join("\n");
    s.push('\n');
    s
}

/// The default from a `mimeapps.list`.
pub fn mimeapps_default(text: &str) -> Option<String> {
    let mut in_defaults = false;
    for line in text.lines() {
        let t = line.trim();
        if t.starts_with('[') {
            in_defaults = t == "[Default Applications]";
        } else if in_defaults
            && let Some((k, v)) = t.split_once('=')
            && k.trim() == MIME
        {
            return v
                .split(';')
                .map(str::trim)
                .find(|s| !s.is_empty())
                .map(str::to_string);
        }
    }
    None
}

/// Folders of the Linux registration (injectable for tests).
#[derive(Debug, Clone)]
pub struct XdgDirs {
    pub data_home: PathBuf,
    pub config_home: PathBuf,
    /// Use `xdg-mime` / `update-desktop-database` when available.
    pub use_tools: bool,
}

impl XdgDirs {
    pub fn from_env() -> Option<Self> {
        let home = std::env::var_os("HOME").map(PathBuf::from)?;
        let var = |n: &str, d: &str| {
            std::env::var_os(n)
                .map(PathBuf::from)
                .filter(|p| p.is_absolute())
                .unwrap_or_else(|| home.join(d))
        };
        Some(Self {
            data_home: var("XDG_DATA_HOME", ".local/share"),
            config_home: var("XDG_CONFIG_HOME", ".config"),
            use_tools: true,
        })
    }

    fn apps(&self) -> PathBuf {
        self.data_home.join("applications")
    }

    fn mimeapps(&self) -> PathBuf {
        self.config_home.join("mimeapps.list")
    }
}

fn tool(cmd: &str, args: &[&str]) -> Option<String> {
    let out = Command::new(cmd).args(args).output().ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

pub fn linux_status(dirs: &XdgDirs, command: &[String]) -> HandlerStatus {
    let current = if dirs.use_tools {
        tool("xdg-mime", &["query", "default", MIME]).filter(|s| !s.is_empty())
    } else {
        None
    }
    .or_else(|| {
        fs::read_to_string(dirs.mimeapps())
            .ok()
            .and_then(|t| mimeapps_default(&t))
    });
    let ours = desktop_entry(command);
    let installed = fs::read_to_string(dirs.apps().join(DESKTOP_FILE)).ok();
    HandlerStatus {
        is_ours: current.as_deref() == Some(DESKTOP_FILE) && installed.as_deref() == Some(&ours),
        current,
        ours,
    }
}

/// Writes the desktop file and makes it the default handler. Returns the previous one.
pub fn register_linux(dirs: &XdgDirs, command: &[String]) -> Result<Option<String>> {
    if command.is_empty() {
        return Err(NexusError::Invalid("no command to register".into()));
    }
    let before = linux_status(dirs, command).current;
    let apps = dirs.apps();
    fs::create_dir_all(&apps).map_err(NexusError::io(&apps))?;
    let file = apps.join(DESKTOP_FILE);
    striptease_core::fsutil::write_atomic(&file, desktop_entry(command).as_bytes())
        .map_err(NexusError::io(&file))?;
    set_default_linux(dirs, DESKTOP_FILE)?;
    if dirs.use_tools {
        let _ = tool("update-desktop-database", &[&apps.to_string_lossy()]);
    }
    Ok(before.filter(|b| b != DESKTOP_FILE))
}

fn set_default_linux(dirs: &XdgDirs, desktop: &str) -> Result<()> {
    if dirs.use_tools && tool("xdg-mime", &["default", desktop, MIME]).is_some() {
        return Ok(());
    }
    let path = dirs.mimeapps();
    let text = fs::read_to_string(&path).unwrap_or_default();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(NexusError::io(parent))?;
    }
    striptease_core::fsutil::write_atomic(&path, set_mimeapps_default(&text, desktop).as_bytes())
        .map_err(NexusError::io(&path))
}

/// Gives the links back to `previous` (a desktop file name) and removes our desktop file.
pub fn unregister_linux(dirs: &XdgDirs, previous: Option<&str>) -> Result<()> {
    if let Some(p) = previous.filter(|p| !p.is_empty() && *p != DESKTOP_FILE) {
        set_default_linux(dirs, p)?;
    }
    let file = dirs.apps().join(DESKTOP_FILE);
    match fs::remove_file(&file) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(NexusError::io(&file)(e)),
    }
    if dirs.use_tools {
        let _ = tool("update-desktop-database", &[&dirs.apps().to_string_lossy()]);
    }
    Ok(())
}

// ----- Windows ----------------------------------------------------------------------------

/// The `shell\open\command` value for a command line: every part quoted, then `"%1"`.
pub fn windows_command(command: &[String]) -> String {
    let mut parts: Vec<String> = command
        .iter()
        .map(|a| format!("\"{}\"", a.replace('"', "\\\"")))
        .collect();
    parts.push("\"%1\"".into());
    parts.join(" ")
}

#[cfg(windows)]
mod win {
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_READ, KEY_WRITE, REG_OPTION_NON_VOLATILE, REG_SZ,
        RRF_RT_REG_SZ, RegCloseKey, RegCreateKeyExW, RegDeleteTreeW, RegGetValueW, RegSetValueExW,
    };

    use crate::{NexusError, Result};

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub fn get(path: &str, name: Option<&str>) -> Option<String> {
        let p = wide(path);
        let n = name.map(wide);
        let np = n.as_ref().map_or(std::ptr::null(), |n| n.as_ptr());
        let mut len: u32 = 0;
        // SAFETY: valid NUL-terminated strings; a null buffer asks for the size.
        let r = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                p.as_ptr(),
                np,
                RRF_RT_REG_SZ,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut len,
            )
        };
        if r != ERROR_SUCCESS || len == 0 {
            return None;
        }
        let mut buf = vec![0u16; (len as usize).div_ceil(2)];
        // SAFETY: the buffer holds `len` bytes.
        let r = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                p.as_ptr(),
                np,
                RRF_RT_REG_SZ,
                std::ptr::null_mut(),
                buf.as_mut_ptr().cast(),
                &mut len,
            )
        };
        if r != ERROR_SUCCESS {
            return None;
        }
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        Some(String::from_utf16_lossy(&buf[..end]))
    }

    pub fn set(path: &str, name: Option<&str>, value: &str) -> Result<()> {
        let p = wide(path);
        let mut key: HKEY = std::ptr::null_mut();
        // SAFETY: valid arguments; `key` receives the handle.
        let r = unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                p.as_ptr(),
                0,
                std::ptr::null(),
                REG_OPTION_NON_VOLATILE,
                KEY_WRITE | KEY_READ,
                std::ptr::null(),
                &mut key,
                std::ptr::null_mut(),
            )
        };
        if r != ERROR_SUCCESS {
            return Err(NexusError::Invalid(format!(
                "registry: cannot open {path} ({r})"
            )));
        }
        let n = name.map(wide);
        let v = wide(value);
        // SAFETY: `key` is open; the data is a NUL-terminated UTF-16 string.
        let r = unsafe {
            RegSetValueExW(
                key,
                n.as_ref().map_or(std::ptr::null(), |n| n.as_ptr()),
                0,
                REG_SZ,
                v.as_ptr().cast(),
                (v.len() * 2) as u32,
            )
        };
        // SAFETY: closing the handle opened above.
        unsafe { RegCloseKey(key) };
        if r != ERROR_SUCCESS {
            return Err(NexusError::Invalid(format!(
                "registry: cannot write {path} ({r})"
            )));
        }
        Ok(())
    }

    pub fn delete_tree(path: &str) {
        let p = wide(path);
        // SAFETY: valid NUL-terminated path.
        unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, p.as_ptr()) };
    }
}

#[cfg(windows)]
const WIN_KEY: &str = r"Software\Classes\nxm";

#[cfg(windows)]
pub fn windows_status(command: &[String]) -> HandlerStatus {
    let ours = windows_command(command);
    let current = win::get(&format!(r"{WIN_KEY}\shell\open\command"), None);
    HandlerStatus {
        is_ours: current.as_deref() == Some(ours.as_str()),
        current,
        ours,
    }
}

/// Registers the handler for the current user. Returns the previous command line.
#[cfg(windows)]
pub fn register_windows(command: &[String]) -> Result<Option<String>> {
    if command.is_empty() {
        return Err(NexusError::Invalid("no command to register".into()));
    }
    let before = windows_status(command);
    win::set(WIN_KEY, None, "URL:NXM Protocol")?;
    win::set(WIN_KEY, Some("URL Protocol"), "")?;
    win::set(
        &format!(r"{WIN_KEY}\DefaultIcon"),
        None,
        &format!("\"{}\",0", command[0]),
    )?;
    win::set(
        &format!(r"{WIN_KEY}\shell\open\command"),
        None,
        &before.ours,
    )?;
    Ok(before.current.filter(|c| *c != before.ours))
}

/// Restores the previous command line, or removes the key when there was none.
#[cfg(windows)]
pub fn unregister_windows(previous: Option<&str>) -> Result<()> {
    match previous.filter(|p| !p.is_empty()) {
        Some(p) => win::set(&format!(r"{WIN_KEY}\shell\open\command"), None, p),
        None => {
            win::delete_tree(WIN_KEY);
            Ok(())
        }
    }
}

/// Current handler on this system.
pub fn status(command: &[String]) -> HandlerStatus {
    #[cfg(windows)]
    {
        windows_status(command)
    }
    #[cfg(not(windows))]
    {
        match XdgDirs::from_env() {
            Some(d) => linux_status(&d, command),
            None => HandlerStatus {
                ours: desktop_entry(command),
                ..Default::default()
            },
        }
    }
}

/// Registers this app as the handler. Returns the previous handler.
pub fn register(command: &[String]) -> Result<Option<String>> {
    #[cfg(windows)]
    {
        register_windows(command)
    }
    #[cfg(not(windows))]
    {
        let d = XdgDirs::from_env().ok_or_else(|| NexusError::Invalid("HOME is not set".into()))?;
        register_linux(&d, command)
    }
}

pub fn unregister(previous: Option<&str>) -> Result<()> {
    #[cfg(windows)]
    {
        unregister_windows(previous)
    }
    #[cfg(not(windows))]
    {
        let d = XdgDirs::from_env().ok_or_else(|| NexusError::Invalid("HOME is not set".into()))?;
        unregister_linux(&d, previous)
    }
}

/// For tests and diagnostics: where the Linux desktop file goes.
pub fn desktop_file_path(dirs: &XdgDirs) -> PathBuf {
    dirs.apps().join(DESKTOP_FILE)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_links() {
        let l = NxmLink::parse(
            "nxm://skyrimspecialedition/mods/266/files/12345?key=abc_D-1&expires=1700000000&user_id=99",
        )
        .unwrap();
        assert_eq!(l.game, "skyrimspecialedition");
        assert_eq!((l.mod_id, l.file_id), (266, 12345));
        assert_eq!(l.key.as_deref(), Some("abc_D-1"));
        assert_eq!(l.auth(1_600_000_000), Some(("abc_D-1", 1_700_000_000)));
        assert_eq!(l.auth(1_800_000_000), None);
        let premium = NxmLink::parse("nxm://SkyrimSpecialEdition/mods/1/files/2").unwrap();
        assert_eq!(premium.key, None);
        assert_eq!(premium.game, "skyrimspecialedition");
        for bad in [
            "https://x",
            "nxm://skyrimspecialedition/mods/a/files/2",
            "nxm://skyrimspecialedition/mods/1",
            "nxm://../mods/1/files/2",
            "nxm://skyrimspecialedition/mods/0/files/2",
        ] {
            assert!(NxmLink::parse(bad).is_err(), "{bad}");
        }
        assert!(NxmLink::parse("nxm://skyrimspecialedition/collections/abc/revisions/3").is_err());
    }

    #[test]
    fn parses_collection_links() {
        let l = |url: &str| CollectionLink::parse(url).map(|l| (l.game, l.slug, l.revision));
        let sse = |r| Some(("skyrimspecialedition".to_string(), "qdurkx".to_string(), r));
        assert_eq!(
            l("nxm://skyrimspecialedition/collections/qdurkx/revisions/120"),
            sse(Some(120))
        );
        assert_eq!(
            l("https://www.nexusmods.com/games/skyrimspecialedition/collections/qdurkx"),
            sse(None)
        );
        assert_eq!(
            l(
                "https://next.nexusmods.com/skyrimspecialedition/collections/qdurkx/revisions/7?tab=mods"
            ),
            sse(Some(7))
        );
        assert_eq!(
            l("nexusmods.com/games/skyrimspecialedition/collections/qdurkx/mods"),
            sse(None)
        );
        for bad in [
            "https://evil.test/games/skyrimspecialedition/collections/qdurkx",
            "https://www.nexusmods.com/skyrimspecialedition/mods/12",
            "nxm://skyrimspecialedition/mods/1/files/2",
            "nxm://skyrimspecialedition/collections/a\"b",
        ] {
            assert_eq!(l(bad), None, "{bad}");
        }
    }

    #[test]
    fn parses_mod_page_addresses() {
        let sse = |id| ("skyrimspecialedition".to_string(), id);
        for (url, id) in [
            (mod_page_url("skyrimspecialedition", 266).as_str(), 266),
            (file_page_url("skyrimspecialedition", 266, 5).as_str(), 266),
            ("http://nexusmods.com/SkyrimSpecialEdition/mods/7/", 7),
            (" www.nexusmods.com/skyrimspecialedition/mods/7#x ", 7),
            (
                "https://www.nexusmods.com/games/skyrimspecialedition/mods/7",
                7,
            ),
        ] {
            assert_eq!(parse_mod_page_url(url).unwrap(), sse(id), "{url}");
        }
        assert_eq!(
            parse_mod_page_url("https://www.nexusmods.com/fallout4/mods/1").unwrap(),
            ("fallout4".to_string(), 1)
        );
        for bad in [
            "",
            "https://example.com/skyrimspecialedition/mods/1",
            "https://nexusmods.com.example.com/skyrimspecialedition/mods/1",
            "https://www.nexusmods.com/skyrimspecialedition/articles/1",
            "https://www.nexusmods.com/skyrimspecialedition/mods/",
            "https://www.nexusmods.com/skyrimspecialedition/mods/0",
        ] {
            assert!(parse_mod_page_url(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn quotes_exec_lines() {
        assert_eq!(
            desktop_exec_arg("/usr/bin/striptease"),
            "/usr/bin/striptease"
        );
        assert_eq!(desktop_exec_arg("/opt/my app/x"), "\"/opt/my app/x\"");
        assert_eq!(desktop_exec_arg("a$b"), "\"a\\\\$b\"");
        assert_eq!(desktop_exec_arg("50%"), "\"50%%\"");
        let e = desktop_entry(&["/opt/app".into(), "--ozone-platform=x11".into()]);
        assert!(e.contains("Exec=/opt/app --ozone-platform=x11 %u\n"));
        assert!(e.contains("MimeType=x-scheme-handler/nxm;"));
        assert_eq!(
            windows_command(&[r"C:\Program Files\S\striptease.exe".into()]),
            r#""C:\Program Files\S\striptease.exe" "%1""#
        );
    }

    #[test]
    fn edits_mimeapps_list() {
        let t = "[Added Associations]\nx-scheme-handler/nxm=other.desktop;\n\n[Default Applications]\ntext/html=firefox.desktop\nx-scheme-handler/nxm=modorganizer2-nxm-handler.desktop;\n";
        assert_eq!(
            mimeapps_default(t).as_deref(),
            Some("modorganizer2-nxm-handler.desktop")
        );
        let n = set_mimeapps_default(t, DESKTOP_FILE);
        assert_eq!(mimeapps_default(&n).as_deref(), Some(DESKTOP_FILE));
        assert!(n.contains("text/html=firefox.desktop"));
        assert!(n.contains("[Added Associations]\nx-scheme-handler/nxm=other.desktop;"));
        assert_eq!(n.matches("x-scheme-handler/nxm=").count(), 2);
        let fresh = set_mimeapps_default("", DESKTOP_FILE);
        assert_eq!(
            fresh,
            format!("[Default Applications]\nx-scheme-handler/nxm={DESKTOP_FILE};\n")
        );
        let other = set_mimeapps_default("[Added Associations]\na=b\n", "x.desktop");
        assert!(other.ends_with("\n\n[Default Applications]\nx-scheme-handler/nxm=x.desktop;\n"));
    }

    #[test]
    fn registers_into_given_folders_only() {
        let root = std::env::temp_dir().join(format!("striptease-nxm-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let dirs = XdgDirs {
            data_home: root.join("data"),
            config_home: root.join("config"),
            use_tools: false,
        };
        fs::create_dir_all(&dirs.config_home).unwrap();
        fs::write(
            dirs.config_home.join("mimeapps.list"),
            "[Default Applications]\nx-scheme-handler/nxm=mo2.desktop;\n",
        )
        .unwrap();
        let cmd = vec!["/opt/striptease/striptease".to_string()];
        let prev = register_linux(&dirs, &cmd).unwrap();
        assert_eq!(prev.as_deref(), Some("mo2.desktop"));
        assert!(desktop_file_path(&dirs).is_file());
        let st = linux_status(&dirs, &cmd);
        assert!(st.is_ours, "{st:?}");
        unregister_linux(&dirs, prev.as_deref()).unwrap();
        assert!(!desktop_file_path(&dirs).exists());
        assert_eq!(
            linux_status(&dirs, &cmd).current.as_deref(),
            Some("mo2.desktop")
        );
        fs::remove_dir_all(&root).unwrap();
    }
}
