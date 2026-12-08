//! Installing a tool from the archive the user downloaded: the archive is searched for
//! known programs (by file name), the folder holding the first one is extracted into
//! `<instance>/tools/<Tool>/`, and the programs found there are returned so they can be
//! added to the Run page. Archives of tools that live inside `Data` (BodySlide, Pandora,
//! Nemesis) are reported as mods; they go through the normal mod installer.
//!
//! Updating extracts over the existing folder, so the tool's own settings and caches in
//! there survive.

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;
use striptease_installer::archive::Archive;
use striptease_installer::install::move_merge;

use crate::Error;
use crate::catalog::{INSTALLED_AS_MOD, TOOLS, tool_for_exe};

/// A known program inside an archive.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FoundProgram {
    pub id: &'static str,
    pub name: &'static str,
    /// Path inside the archive.
    pub path: String,
}

/// What an archive holds, for the confirmation before installing.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolArchive {
    /// Known programs, catalog order.
    pub programs: Vec<FoundProgram>,
    /// The tool is distributed as a mod: install the archive as a mod instead.
    pub as_mod: bool,
    /// Archive folder that is extracted ("" = the whole archive).
    pub root: String,
    /// Folder name below the tools folder.
    pub folder: String,
    /// Full destination folder.
    pub target: PathBuf,
    /// The destination exists already (installing updates it).
    pub exists: bool,
}

/// A program after installing, with its path on disk.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledProgram {
    pub id: &'static str,
    pub name: &'static str,
    pub binary: PathBuf,
}

/// The tools folder of an instance.
pub fn tools_dir(instance_base: &Path) -> PathBuf {
    instance_base.join("tools")
}

/// Name of the tool's folder: the archive's own top folder, else the tool's short name
/// ("SSEEdit / xEdit" → "SSEEdit").
fn folder_name(root: &str, tool_name: &str) -> String {
    let base = root
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| tool_name.split(" / ").next().unwrap_or(tool_name));
    let clean: String = base
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || " ._-+()".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect();
    let clean = clean.trim().trim_matches('.').to_string();
    if clean.is_empty() {
        "Tool".into()
    } else {
        clean
    }
}

fn parent(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(p, _)| p)
}

/// Looks for known programs in an archive.
pub fn inspect(archive: &Archive, tools_dir: &Path) -> Result<ToolArchive, Error> {
    let mut programs: Vec<FoundProgram> = archive
        .entries
        .iter()
        .filter(|e| !e.is_dir)
        .filter_map(|e| {
            let def = tool_for_exe(e.path.rsplit('/').next()?)?;
            Some(FoundProgram {
                id: def.id,
                name: def.name,
                path: e.path.clone(),
            })
        })
        .collect();
    if programs.is_empty() {
        return Err(Error::Invalid(
            "the archive holds no known tool program (SSEEdit.exe, DynDOLODx64.exe, …)".into(),
        ));
    }
    let rank = |id: &str| TOOLS.iter().position(|t| t.id == id).unwrap_or(usize::MAX);
    // Catalog order; within a tool the shallowest copy first (some archives ship extras
    // in subfolders).
    programs.sort_by_key(|p| (rank(p.id), p.path.matches('/').count(), p.path.clone()));
    let first = &programs[0];
    let as_mod = INSTALLED_AS_MOD.contains(&first.id);
    let root = parent(&first.path).to_string();
    // Only programs inside the extracted folder count (one per tool).
    let prefix = if root.is_empty() {
        String::new()
    } else {
        format!("{root}/")
    };
    let mut seen = Vec::new();
    programs.retain(|p| {
        let keep = p.path.starts_with(&prefix) && !seen.contains(&p.id);
        if keep {
            seen.push(p.id);
        }
        keep
    });
    let folder = folder_name(&root, programs[0].name);
    let target = tools_dir.join(&folder);
    Ok(ToolArchive {
        exists: target.exists(),
        programs,
        as_mod,
        root,
        folder,
        target,
    })
}

/// Extracts the tool's folder into the tools folder (over an existing installation).
pub fn install(
    archive: &Archive,
    plan: &ToolArchive,
    tools_dir: &Path,
) -> Result<Vec<InstalledProgram>, Error> {
    if plan.as_mod {
        return Err(Error::Invalid(format!(
            "{} is installed as a mod, not into the tools folder",
            plan.programs[0].name
        )));
    }
    let prefix = if plan.root.is_empty() {
        String::new()
    } else {
        format!("{}/", plan.root)
    };
    let staging = tools_dir.join(format!(".{}.partial", plan.folder));
    if staging.exists() {
        fs::remove_dir_all(&staging).map_err(|e| Error::io(staging.display(), e))?;
    }
    let targets: Vec<(usize, Vec<PathBuf>)> = archive
        .entries
        .iter()
        .enumerate()
        .filter(|(_, e)| !e.is_dir)
        .filter_map(|(i, e)| {
            let rel = e.path.strip_prefix(&prefix)?;
            Some((i, vec![staging.join(rel)]))
        })
        .collect();
    fs::create_dir_all(&staging).map_err(|e| Error::io(staging.display(), e))?;
    let done = archive
        .extract(&targets)
        .map_err(|e| Error::Invalid(e.to_string()))
        .and_then(|_| {
            move_merge(&staging, &plan.target).map_err(|e| Error::io(plan.target.display(), e))
        });
    if done.is_err() {
        let _ = fs::remove_dir_all(&staging);
    }
    done?;
    Ok(plan
        .programs
        .iter()
        .map(|p| InstalledProgram {
            id: p.id,
            name: p.name,
            binary: plan
                .target
                .join(p.path.strip_prefix(&prefix).unwrap_or(&p.path)),
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use super::*;

    fn zip(path: &Path, files: &[(&str, &[u8])]) {
        let f = fs::File::create(path).unwrap();
        let mut z = zip::ZipWriter::new(f);
        let opts = zip::write::SimpleFileOptions::default();
        for (name, data) in files {
            z.start_file(*name, opts).unwrap();
            z.write_all(data).unwrap();
        }
        z.finish().unwrap();
    }

    #[test]
    fn installs_dyndolod_folder_with_texgen() {
        let t = tempfile::tempdir().unwrap();
        let a = t.path().join("DynDOLOD 3.00-68518-3-00.7z.zip");
        zip(
            &a,
            &[
                ("DynDOLOD/DynDOLODx64.exe", b"dyn"),
                ("DynDOLOD/TexGenx64.exe", b"tex"),
                ("DynDOLOD/Edit Scripts/DynDOLOD/x.txt", b"x"),
                ("readme.txt", b"r"),
            ],
        );
        let tools = tools_dir(&t.path().join("inst"));
        let ar = Archive::open(&a).unwrap();
        let plan = inspect(&ar, &tools).unwrap();
        assert!(!plan.as_mod);
        assert_eq!(plan.folder, "DynDOLOD");
        assert_eq!(
            plan.programs.iter().map(|p| p.id).collect::<Vec<_>>(),
            ["dyndolod", "texgen"]
        );
        let got = install(&ar, &plan, &tools).unwrap();
        assert_eq!(got[0].binary, tools.join("DynDOLOD/DynDOLODx64.exe"));
        assert_eq!(
            fs::read(tools.join("DynDOLOD/TexGenx64.exe")).unwrap(),
            b"tex"
        );
        assert!(tools.join("DynDOLOD/Edit Scripts/DynDOLOD/x.txt").is_file());
        assert!(!tools.join("DynDOLOD/readme.txt").exists());
        assert!(!tools.join(".DynDOLOD.partial").exists());

        // Updating keeps files the tool wrote itself.
        fs::write(tools.join("DynDOLOD/DynDOLOD_SSE.ini"), "mine").unwrap();
        let plan = inspect(&ar, &tools).unwrap();
        assert!(plan.exists);
        install(&ar, &plan, &tools).unwrap();
        assert_eq!(
            fs::read_to_string(tools.join("DynDOLOD/DynDOLOD_SSE.ini")).unwrap(),
            "mine"
        );
    }

    #[test]
    fn flat_xedit_archive_gets_a_folder_name() {
        let t = tempfile::tempdir().unwrap();
        let a = t.path().join("SSEEdit 4.1.5f-164-4-1-5f.zip");
        zip(&a, &[("SSEEdit.exe", b"e"), ("Edit Scripts/a.pas", b"p")]);
        let tools = tools_dir(t.path());
        let ar = Archive::open(&a).unwrap();
        let plan = inspect(&ar, &tools).unwrap();
        assert_eq!(plan.root, "");
        assert_eq!(plan.folder, "SSEEdit");
        let got = install(&ar, &plan, &tools).unwrap();
        assert_eq!(got[0].binary, tools.join("SSEEdit/SSEEdit.exe"));
        assert!(tools.join("SSEEdit/Edit Scripts/a.pas").is_file());
    }

    #[test]
    fn mod_tools_and_unknown_archives() {
        let t = tempfile::tempdir().unwrap();
        let a = t.path().join("bs.zip");
        zip(&a, &[("CalienteTools/BodySlide/BodySlide x64.exe", b"b")]);
        let plan = inspect(&Archive::open(&a).unwrap(), t.path()).unwrap();
        assert!(plan.as_mod);
        let b = t.path().join("other.zip");
        zip(&b, &[("Data/x.esp", b"b")]);
        assert!(inspect(&Archive::open(&b).unwrap(), t.path()).is_err());
    }
}
