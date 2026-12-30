//! The `installFile` change set operation: installs an archive from this computer, e.g. a
//! plugin the AI built from source, once the user approved it.
//!
//! The file can be rebuilt at any time, so the contents the user looked at are pinned: the
//! hash is stored with the operation when it is proposed, and applying refuses anything else.
//! The archive is copied into the downloads folder and installed from that copy, under a
//! name of its own when an earlier build took the name: reinstalling finds the right build.

use std::collections::HashSet;
use std::fs;
use std::io::{self, Read};
use std::path::Path;

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use striptease_changes::ops::Operation;
use striptease_core::EntryState;
use striptease_core::mod_folder::hidden::visible_name;
use striptease_index::ModRow;
use striptease_installer::download::{meta_path, tidy_name};
use striptease_installer::{Archive, Layout, plan};

use crate::data::walk_rel;
use crate::edit::{check_new_mod, check_writable};
use crate::install::{archive_path, in_downloads, install_new, install_update, is_plugin_file};
use crate::sources::nexus::store_version;
use crate::{Session, err, session};

/// Files named in the warning about files an install removes.
const NAMED: usize = 5;

// The functions on plain files return `io::Result`: unit tests cannot link `napi::Error`.

/// `e` with the file it is about.
fn at(path: &Path, e: impl std::fmt::Display) -> io::Error {
    io::Error::other(format!("{}: {e}", path.display()))
}

fn hash_file(path: &Path) -> io::Result<String> {
    let mut f = fs::File::open(path).map_err(|e| at(path, e))?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf).map_err(|e| at(path, e))?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

/// Stores what the archives contain now with the operations that do not say it yet.
pub(crate) fn pin(s: &Session, ops: &mut [Operation]) -> napi::Result<()> {
    for op in ops {
        if let Operation::InstallFile { file, sha256, .. } = op
            && sha256.is_none()
        {
            *sha256 = Some(hash_file(&archive_path(s, file)).map_err(err)?);
        }
    }
    Ok(())
}

fn check_pinned(path: &Path, sha256: Option<&str>) -> io::Result<()> {
    if sha256 == Some(hash_file(path)?.as_str()) {
        Ok(())
    } else {
        Err(changed(path))
    }
}

fn changed(path: &Path) -> io::Error {
    at(
        path,
        "changed after it was proposed: propose the operation again, so the user sees the new file",
    )
}

/// The installed mod an operation replaces; `None`: it makes a new one.
fn replaced<'a>(s: &'a Session, name: &str) -> napi::Result<Option<&'a ModRow>> {
    let m = s
        .profile
        .mods
        .iter()
        .find(|m| m.name.eq_ignore_ascii_case(name));
    if m.is_some_and(|m| m.is_separator || m.state == EntryState::Unmanaged) {
        return Err(err(format!("\"{name}\" is not a mod that can be replaced")));
    }
    Ok(m)
}

/// What an install does, for the preview.
pub(crate) struct Planned {
    pub(crate) row: Value,
    /// Plugins the mod did not have before; they are activated.
    pub(crate) new_plugins: Vec<String>,
    pub(crate) warnings: Vec<String>,
}

fn plan_one(s: &Session, op: &Operation) -> napi::Result<Option<Planned>> {
    let Operation::InstallFile {
        mod_name,
        file,
        sha256,
        version,
        reason,
    } = op
    else {
        return Ok(None);
    };
    let path = archive_path(s, file);
    check_pinned(&path, sha256.as_deref()).map_err(err)?;
    let archive = Archive::open(&path).map_err(err)?;
    let title = tidy_name(mod_name);
    let old = replaced(s, &title)?;
    if old.is_none() {
        check_new_mod(s, &title)?;
    }
    // Destinations; unknown for an installer, whose choices are evaluated when installing.
    let files: Option<Vec<String>> = match archive.layout() {
        Layout::Simple { root } => Some(plan::simple(&archive, &root)),
        Layout::Game { root } => Some(plan::game_folder(&archive, &root)),
        Layout::Fomod { .. } if old.is_some() => None,
        other => {
            return Err(err(format!(
                "{} cannot be installed this way (archive kind: {}). Pack it like the Data folder, e.g. SKSE/Plugins/x.dll; \
                 an archive with choices is installed by the user on the Downloads page",
                path.display(),
                other.kind()
            )));
        }
    }
    .map(|l| l.into_iter().map(|(dest, _)| dest).collect());
    let enabled = old.is_none_or(|m| m.origin.is_some());
    let mut had = Vec::new();
    if let Some(m) = old {
        let dir = s.profile.instance.mod_path(&m.name);
        walk_rel(&dir, &dir, &mut had);
    }
    // Hidden files stay hidden when they are installed again.
    let shown = |p: &str| {
        p.split('/')
            .map(|c| visible_name(c).unwrap_or(c))
            .collect::<Vec<_>>()
            .join("/")
            .to_lowercase()
    };
    let before: HashSet<String> = had.iter().map(|(p, _)| shown(p)).collect();
    let mut new_plugins = Vec::new();
    let mut warnings = Vec::new();
    if let Some(files) = &files {
        if files.is_empty() {
            return Err(err(format!("{} has no files to install", path.display())));
        }
        if enabled {
            new_plugins = files
                .iter()
                .filter(|p| !p.contains('/') && is_plugin_file(p))
                .filter(|p| !before.contains(&p.to_lowercase()))
                .cloned()
                .collect();
        }
        let after: HashSet<String> = files.iter().map(|p| p.to_lowercase()).collect();
        let gone: Vec<&str> = had
            .iter()
            .map(|(p, _)| p.as_str())
            .filter(|p| !after.contains(&shown(p)))
            .collect();
        if !gone.is_empty() {
            let more = if gone.len() > NAMED { ", …" } else { "" };
            warnings.push(format!(
                "{title}: {} file(s) of the installed version are not in the archive and will be gone: {}{more}",
                gone.len(),
                gone[..gone.len().min(NAMED)].join(", ")
            ));
        }
    }
    Ok(Some(Planned {
        row: json!({
            "mod": old.map_or(title.as_str(), |m| m.name.as_str()),
            "newMod": old.is_none(),
            "path": path.to_string_lossy(),
            "size": fs::metadata(&path).map_or(0, |m| m.len()),
            "files": files.as_ref().map(Vec::len),
            "from": old.map(|m| m.meta.shown_version()),
            "to": version,
            "enabled": enabled,
            "newPlugins": new_plugins,
            "reason": reason,
        }),
        new_plugins,
        warnings,
    }))
}

/// Checks the archives and works out what installing them does. Problems are errors, so the
/// proposer can fix them right away.
pub(crate) fn plan_all(s: &Session, ops: &[Operation]) -> napi::Result<Vec<Planned>> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for op in ops {
        if let Operation::InstallFile { mod_name, .. } = op
            && !seen.insert(tidy_name(mod_name).to_lowercase())
        {
            return Err(err(format!("{mod_name} is installed twice")));
        }
        out.extend(plan_one(s, op)?);
    }
    Ok(out)
}

/// Copies the archive into the downloads folder and returns its name there. Another file of
/// that name (an earlier build) stays, since the mod it was installed as refers to it.
fn keep_in_downloads(dir: &Path, src: &Path, sha256: &str) -> io::Result<String> {
    let stem = src.file_stem().unwrap_or_default().to_string_lossy();
    let ext = src
        .extension()
        .map_or_else(String::new, |e| format!(".{}", e.to_string_lossy()));
    fs::create_dir_all(dir)?;
    let mut n = 1;
    let (name, dest) = loop {
        let name = match n {
            1 => format!("{stem}{ext}"),
            n => format!("{stem} ({n}){ext}"),
        };
        let dest = dir.join(&name);
        if dest.is_file() && hash_file(&dest)? == sha256 {
            return Ok(name);
        }
        // A left-over `.meta` would give the copy the Nexus ids of some other file.
        if !dest.exists() && !meta_path(&dest).exists() {
            break (name, dest);
        }
        n += 1;
    };
    let part = dir.join(format!("{name}.striptease-part"));
    // The copy is what gets installed, so the copy is what must match.
    let copied = fs::copy(src, &part)
        .map_err(|e| at(src, e))
        .and_then(|_| hash_file(&part))
        .and_then(|h| {
            if h == sha256 {
                Ok(())
            } else {
                Err(changed(src))
            }
        })
        .and_then(|()| fs::rename(&part, &dest));
    if copied.is_err() {
        let _ = fs::remove_file(&part);
    }
    copied.map(|()| name)
}

/// Installs the archive of one operation. Returns what undo needs, like an update.
pub(crate) fn apply(handle: u32, op: &Operation) -> napi::Result<Value> {
    let Operation::InstallFile {
        mod_name,
        file,
        sha256,
        ..
    } = op
    else {
        return Err(err("not an installFile operation"));
    };
    let s = session(handle)?;
    check_writable(&s)?;
    // The plan of the state right now: the mod may have been added or removed meanwhile.
    let planned = plan_one(&s, op)?.ok_or_else(|| err("nothing to install"))?;
    let path = archive_path(&s, file);
    let kept = if in_downloads(&s, &path) {
        file_name(&path)
    } else {
        keep_in_downloads(
            &s.profile.instance.downloads_dir,
            &path,
            sha256.as_deref().unwrap_or_default(),
        )
        .map_err(err)?
    };
    let title = tidy_name(mod_name);
    let mut r = match replaced(&s, &title)? {
        Some(m) => install_update(handle, &m.name, &kept)?,
        None => install_new(handle, &title, &kept)?,
    };
    r["mod"] = planned.row["mod"].clone();
    r["file"] = json!(kept);
    if r.get("needsChoices").is_none() {
        r["newPlugins"] = json!(planned.new_plugins);
    }
    Ok(r)
}

/// Writes the version the operation names; separate from [`apply`], whose result has to be
/// recorded for undo before anything else can fail.
pub(crate) fn finish(handle: u32, op: &Operation, result: &Value) -> napi::Result<()> {
    if let Operation::InstallFile {
        version: Some(v), ..
    } = op
        && !v.trim().is_empty()
        && result.get("needsChoices").is_none()
        && let Some(name) = result["mod"].as_str()
    {
        store_version(handle, name, v)?;
    }
    Ok(())
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_build_is_kept_under_its_own_name() {
        let base = std::env::temp_dir().join(format!("st-local-install-{}", std::process::id()));
        let (build, downloads) = (base.join("build"), base.join("downloads"));
        fs::create_dir_all(&build).unwrap();
        let src = build.join("MyPlugin.zip");
        let keep = |text: &[u8]| {
            fs::write(&src, text).unwrap();
            keep_in_downloads(&downloads, &src, &hash_file(&src).unwrap()).unwrap()
        };
        assert_eq!(keep(b"build 1"), "MyPlugin.zip");
        // Same size, other contents.
        assert_eq!(keep(b"build 2"), "MyPlugin (2).zip");
        assert_eq!(keep(b"build 1"), "MyPlugin.zip");
        assert_eq!(
            fs::read(downloads.join("MyPlugin.zip")).unwrap(),
            b"build 1"
        );

        // Rebuilt after the approval: refused, and nothing is left behind.
        let approved = hash_file(&src).unwrap();
        fs::write(&src, b"build 3").unwrap();
        fs::remove_file(downloads.join("MyPlugin.zip")).unwrap();
        assert!(keep_in_downloads(&downloads, &src, &approved).is_err());
        assert_eq!(fs::read_dir(&downloads).unwrap().count(), 1);
        fs::remove_dir_all(&base).unwrap();
    }
}
