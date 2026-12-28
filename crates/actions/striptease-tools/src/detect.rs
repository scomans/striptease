//! Finding the tools of an instance: MO2 executables (`[customExecutables]`) first,
//! then programs that mods bring along inside `Data` (BodySlide, Pandora, Nemesis, …),
//! which only exist inside the virtual `Data` folder.

use std::path::{Path, PathBuf};

use serde::Serialize;
use striptease_tree::{FileTree, ROOT};

use crate::catalog::{Automation, TOOLS, ToolDef, tool_for_exe};

/// An executable of the instance, as the Run page knows it.
#[derive(Debug, Clone, Default)]
pub struct ExeInput {
    pub title: String,
    pub binary: PathBuf,
    /// Where the running program is: inside `Data` for a program of a mod.
    pub virtual_binary: PathBuf,
    pub arguments: String,
    pub working_directory: Option<PathBuf>,
    pub steam_app_id: String,
    /// Path of the profile's output mod for this executable.
    pub output_mod_path: Option<PathBuf>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum ToolSource {
    /// An entry of the Run page.
    Executable { title: String },
    /// A program inside `Data`, provided by a mod (path relative to `Data`).
    Mod { r#mod: String, path: String },
}

/// One installation of a known tool.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedTool {
    pub id: &'static str,
    pub name: &'static str,
    pub automation: Automation,
    pub source: ToolSource,
    /// Program path. For tools inside `Data` this is the path inside the virtual folder.
    pub binary: PathBuf,
    /// The binary exists (for `Mod` sources: the conflict tree has it).
    pub exists: bool,
    /// Arguments configured on the Run page (kept for every action).
    pub arguments: String,
    pub working_directory: Option<PathBuf>,
    pub steam_app_id: String,
    pub output_mod_path: Option<PathBuf>,
    /// Provided by another tool's program (xLODGen by SSEEdit in its LODGen mode).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub via: Option<&'static str>,
}

impl DetectedTool {
    pub fn def(&self) -> &'static ToolDef {
        crate::catalog::tool(self.id).expect("detected tools come from the catalog")
    }
}

fn file_name(p: &Path) -> String {
    // MO2 stores Windows paths with either slash.
    let s = p.to_string_lossy();
    s.rsplit(['/', '\\']).next().unwrap_or_default().to_string()
}

/// Every known tool found among the executables and inside `Data`. Executables come
/// first; a program inside `Data` that an executable already points to is not listed twice.
pub fn detect(exes: &[ExeInput], tree: Option<&FileTree>, data_dir: &Path) -> Vec<DetectedTool> {
    let mut out: Vec<DetectedTool> = Vec::new();
    for e in exes {
        let Some(def) = tool_for_exe(&file_name(&e.binary)) else {
            continue;
        };
        out.push(DetectedTool {
            id: def.id,
            name: def.name,
            automation: def.automation,
            source: ToolSource::Executable {
                title: e.title.clone(),
            },
            binary: e.binary.clone(),
            exists: e.binary.is_file() || in_data(tree, data_dir, &e.virtual_binary),
            arguments: e.arguments.clone(),
            working_directory: e.working_directory.clone(),
            steam_app_id: e.steam_app_id.clone(),
            output_mod_path: e.output_mod_path.clone(),
            via: None,
        });
    }
    if let Some(tree) = tree {
        for node in tree.files() {
            let name = tree.node(node).name();
            if !name.to_ascii_lowercase().ends_with(".exe") {
                continue;
            }
            let Some(def) = tool_for_exe(name) else {
                continue;
            };
            let rel = tree.node(node).path();
            let binary = striptease_core::fsutil::join_case_insensitive(data_dir, &rel);
            // `join` uses the platform separator, MO2 stores either: compare with `/`.
            let wanted = binary.to_string_lossy().replace('\\', "/");
            let same = |b: &Path| {
                b.to_string_lossy()
                    .replace('\\', "/")
                    .eq_ignore_ascii_case(&wanted)
            };
            if exes.iter().any(|e| same(&e.virtual_binary)) {
                continue;
            }
            let r#mod = tree
                .node(node)
                .winner()
                .map(|o| tree.origins().name(o).to_string())
                .unwrap_or_default();
            out.push(DetectedTool {
                id: def.id,
                name: def.name,
                automation: def.automation,
                source: ToolSource::Mod { r#mod, path: rel },
                binary,
                exists: true,
                arguments: String::new(),
                working_directory: None,
                steam_app_id: String::new(),
                output_mod_path: None,
                via: None,
            });
        }
    }
    // xLODGen is xEdit under another name: without it, SSEEdit runs in its LODGen mode.
    if !out.iter().any(|d| d.id == "xlodgen" && d.exists)
        && let Some(x) = out.iter().find(|d| d.id == "xedit" && d.exists).cloned()
        && let Some(def) = crate::catalog::tool("xlodgen")
    {
        out.push(DetectedTool {
            id: def.id,
            name: def.name,
            automation: def.automation,
            arguments: String::new(),
            via: Some("xedit"),
            ..x
        });
    }
    // Catalog order (xEdit first), executables before mod copies.
    let rank = |id: &str| TOOLS.iter().position(|t| t.id == id).unwrap_or(usize::MAX);
    out.sort_by_key(|d| {
        (
            rank(d.id),
            matches!(d.source, ToolSource::Mod { .. }),
            !d.exists,
        )
    });
    out
}

/// Is `binary` a path inside `data_dir` that the virtual folder provides?
fn in_data(tree: Option<&FileTree>, data_dir: &Path, binary: &Path) -> bool {
    let (Some(tree), Ok(rel)) = (tree, binary.strip_prefix(data_dir)) else {
        return false;
    };
    tree.node(ROOT)
        .lookup(&rel.to_string_lossy().replace('\\', "/"))
        .is_some()
}

#[cfg(test)]
mod tests {
    use super::*;
    use striptease_tree::OriginFiles;

    #[test]
    fn sseedit_provides_xlodgen_when_missing() {
        let t = tempfile::tempdir().unwrap();
        let exe = t.path().join("SSEEdit.exe");
        std::fs::write(&exe, b"x").unwrap();
        let exes = vec![ExeInput {
            title: "SSEEdit".into(),
            binary: exe.clone(),
            ..Default::default()
        }];
        let found = detect(&exes, None, Path::new("/game/Data"));
        let lod = found.iter().find(|d| d.id == "xlodgen").unwrap();
        assert_eq!(lod.via, Some("xedit"));
        assert_eq!(lod.binary, exe);
        // A real xLODGen wins.
        let lodgen = t.path().join("xLODGenx64.exe");
        std::fs::write(&lodgen, b"x").unwrap();
        let mut both = exes.clone();
        both.push(ExeInput {
            title: "xLODGen".into(),
            binary: lodgen,
            ..Default::default()
        });
        let found = detect(&both, None, Path::new("/game/Data"));
        assert_eq!(found.iter().filter(|d| d.id == "xlodgen").count(), 1);
        assert!(found.iter().all(|d| d.via.is_none()));
    }

    #[test]
    fn finds_executables_and_tools_inside_mods() {
        let boxed = |v: &[&str]| v.iter().map(|s| Box::<str>::from(*s)).collect::<Vec<_>>();
        let a = boxed(&[
            "CalienteTools/BodySlide/BodySlide x64.exe",
            "CalienteTools/BodySlide/Config.xml",
        ]);
        let b = boxed(&["Pandora Behaviour Engine+.exe"]);
        let tree = FileTree::from_files(
            &[
                OriginFiles {
                    name: "BodySlide and Outfit Studio",
                    files: &a,
                },
                OriginFiles {
                    name: "Pandora",
                    files: &b,
                },
            ],
            &[],
        );
        let exes = vec![
            ExeInput {
                title: "SSEEdit".into(),
                binary: "/nope/SSEEdit.exe".into(),
                ..Default::default()
            },
            ExeInput {
                title: "Pandora".into(),
                binary: "/mods/Pandora/Pandora Behaviour Engine+.exe".into(),
                virtual_binary: "/game/Data/Pandora Behaviour Engine+.exe".into(),
                ..Default::default()
            },
            ExeInput {
                title: "SKSE".into(),
                binary: "/game/skse64_loader.exe".into(),
                ..Default::default()
            },
        ];
        let found = detect(&exes, Some(&tree), Path::new("/game/Data"));
        let ids: Vec<_> = found.iter().map(|d| d.id).collect();
        assert_eq!(ids, ["xedit", "pandora", "bodyslide"]);
        assert!(!found[0].exists);
        // The Pandora executable is a program of a mod: found once, as the Run page entry.
        assert!(found[1].exists);
        assert!(matches!(found[1].source, ToolSource::Executable { .. }));
        match &found[2].source {
            ToolSource::Mod { r#mod, path } => {
                assert_eq!(r#mod, "BodySlide and Outfit Studio");
                assert_eq!(path, "CalienteTools/BodySlide/BodySlide x64.exe");
            }
            other => panic!("{other:?}"),
        }
    }
}
