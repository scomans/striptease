//! What kind of archive is this, judged from its listing only (PLAN 4.10):
//! - `fomod/ModuleConfig.xml` (anywhere, the shallowest wins) → FOMOD,
//! - several top-level folders that each look like a `Data` folder → BAIN,
//! - otherwise a simple archive. Its data root is found by descending through wrapper
//!   folders (a single folder, possibly next to readme files) and `Data/` folders until
//!   a level looks like `Data`,
//! - or until a level holds files that belong into the game's own folder (a DLL preloader,
//!   ENB, the script extender): that level is the game folder.

use std::collections::BTreeMap;

use serde::Serialize;

use crate::archive::{Archive, Entry};

/// Folders that belong directly into `Data` (lowercase).
const DATA_DIRS: &[&str] = &[
    "bookart",
    "calientetools",
    "dialogueviews",
    "distantlod",
    "dyndolod",
    "facegen",
    "fonts",
    "grass",
    "interface",
    "lightplacer",
    "lodsettings",
    "materials",
    "mcm",
    "menus",
    "meshes",
    "music",
    "nemesis_engine",
    "netscriptframework",
    "pandora_engine",
    "platform",
    "root",
    "scripts",
    "seq",
    "shaders",
    "shadersfx",
    "skse",
    "skyproc patchers",
    "sound",
    "source",
    "strings",
    "textures",
    "tools",
    "trees",
    "video",
    "vis",
];

/// File extensions that belong directly into `Data`.
const DATA_EXTS: &[&str] = &["esp", "esm", "esl", "bsa", "ba2", "modgroups"];

/// Files that only work next to the game's executable (lowercase): DLLs the game loads by
/// name, which preloaders and ENB replace, ENB's settings and the script extender's
/// programs. Other DLLs and programs say
/// nothing, as tools bring them too.
const GAME_FILES: &[&str] = &[
    "bink2w64.dll",
    "binkw64.dll",
    "d3d11.dll",
    "d3dx9_42.dll",
    "dinput8.dll",
    "dxgi.dll",
    "enblocal.ini",
    "enbseries.ini",
    "skse64_loader.exe",
    "sksevr_loader.exe",
    "version.dll",
    "winhttp.dll",
    "winmm.dll",
    "x3daudio1_7.dll",
    "xaudio2_7.dll",
    "xinput1_3.dll",
];

/// Loose files that may sit next to a wrapper folder without making it "data".
const DOC_EXTS: &[&str] = &[
    "txt", "md", "pdf", "rtf", "url", "html", "htm", "jpg", "jpeg", "png", "gif", "webp", "doc",
    "docx", "nfo", "log",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Layout {
    /// Install everything below `root` (`""` = archive root).
    Simple { root: String },
    /// `root` is laid out like the game folder: its `Data` folder goes into `Data`,
    /// everything else next to the game's executable.
    Game { root: String },
    /// The files of ReShade's setup program: a mod has to be built from them first (see
    /// [`crate::reshade`]).
    ReShade,
    /// `root/fomod/ModuleConfig.xml`; `config`/`info` are entry indices.
    Fomod {
        root: String,
        config: usize,
        info: Option<usize>,
    },
    /// Top-level packages (folder names), in archive order.
    Bain { packages: Vec<String> },
    /// Nothing recognizable; installs from `root` and asks the user to check.
    Unknown { root: String },
    /// No files.
    Empty,
}

impl Layout {
    pub fn kind(&self) -> &'static str {
        match self {
            Layout::Simple { .. } => "simple",
            Layout::Game { .. } => "game",
            Layout::ReShade => "reshade",
            Layout::Fomod { .. } => "fomod",
            Layout::Bain { .. } => "bain",
            Layout::Unknown { .. } => "unknown",
            Layout::Empty => "empty",
        }
    }
}

/// Folder tree of the listing: folder path (lowercase, `""` = root) → (child folders
/// with original spelling, file names).
type Tree = BTreeMap<String, (Vec<String>, Vec<String>)>;

fn tree(entries: &[Entry]) -> Tree {
    let mut t: Tree = BTreeMap::new();
    t.entry(String::new()).or_default();
    for e in entries {
        let parts: Vec<&str> = e.path.split('/').collect();
        let dirs = if e.is_dir {
            parts.len()
        } else {
            parts.len() - 1
        };
        let mut parent = String::new();
        for part in parts.iter().take(dirs) {
            let key = if parent.is_empty() {
                part.to_lowercase()
            } else {
                format!("{parent}/{}", part.to_lowercase())
            };
            let node = t.entry(parent.clone()).or_default();
            if !node.0.iter().any(|d| d.eq_ignore_ascii_case(part)) {
                node.0.push((*part).to_string());
            }
            t.entry(key.clone()).or_default();
            parent = key;
        }
        if !e.is_dir {
            t.entry(parent)
                .or_default()
                .1
                .push(parts[parts.len() - 1].to_string());
        }
    }
    t
}

fn ext(name: &str) -> String {
    name.rsplit_once('.')
        .map(|(_, e)| e.to_lowercase())
        .unwrap_or_default()
}

fn join(a: &str, b: &str) -> String {
    if a.is_empty() {
        b.to_string()
    } else {
        format!("{a}/{b}")
    }
}

/// Does this folder look like a `Data` folder?
fn looks_like_data(t: &Tree, key: &str) -> bool {
    let Some((dirs, files)) = t.get(key) else {
        return false;
    };
    dirs.iter()
        .any(|d| DATA_DIRS.contains(&d.to_lowercase().as_str()))
        || files.iter().any(|f| DATA_EXTS.contains(&ext(f).as_str()))
}

/// Descends from the top to the first folder (original spelling, `/`) that looks like
/// `Data` or like the game folder.
fn payload(t: &Tree) -> Option<Layout> {
    let (mut key, mut path) = (String::new(), String::new());
    for _ in 0..8 {
        if looks_like_data(t, &key) {
            return Some(Layout::Simple { root: path });
        }
        let (dirs, files) = t.get(&key)?;
        if files
            .iter()
            .any(|f| GAME_FILES.contains(&f.to_lowercase().as_str()))
        {
            return Some(Layout::Game { root: path });
        }
        let only_docs = files.iter().all(|f| DOC_EXTS.contains(&ext(f).as_str()));
        let data = dirs.iter().find(|d| d.eq_ignore_ascii_case("data"));
        let next = match (data, dirs.as_slice()) {
            (Some(d), _) => d.clone(),
            (None, [one]) if only_docs => one.clone(),
            _ => return None,
        };
        key = join(&key, &next.to_lowercase());
        path = join(&path, &next);
    }
    None
}

/// Detects the layout from a listing.
impl Archive {
    /// How the archive is organized (and where its payload starts).
    pub fn layout(&self) -> Layout {
        detect(self.entries())
    }

    /// Subfolders directly below `root`.
    pub fn folders_below(&self, root: &str) -> Vec<String> {
        folders_below(self.entries(), root)
    }
}

pub fn detect(entries: &[Entry]) -> Layout {
    if entries.iter().all(|e| e.is_dir) {
        return Layout::Empty;
    }
    // FOMOD: the shallowest `fomod/moduleconfig.xml`.
    let config = entries
        .iter()
        .enumerate()
        .filter(|(_, e)| !e.is_dir)
        .filter(|(_, e)| {
            let l = e.path.to_lowercase();
            l == "fomod/moduleconfig.xml" || l.ends_with("/fomod/moduleconfig.xml")
        })
        .min_by_key(|(_, e)| e.path.matches('/').count());
    if let Some((ci, e)) = config {
        let root = e.path[..e.path.len() - "fomod/moduleconfig.xml".len()]
            .trim_end_matches('/')
            .to_string();
        let info_path = join(&root, "fomod/info.xml").to_lowercase();
        let info = entries
            .iter()
            .position(|x| !x.is_dir && x.path.to_lowercase() == info_path);
        return Layout::Fomod {
            root,
            config: ci,
            info,
        };
    }
    if ["ReShade32.dll", "ReShade64.dll"]
        .iter()
        .all(|f| entries.iter().any(|e| e.path.eq_ignore_ascii_case(f)))
    {
        return Layout::ReShade;
    }
    let t = tree(entries);
    if let Some(layout) = payload(&t) {
        return layout;
    }
    // BAIN: at least two top-level folders that each look like Data.
    let (dirs, _) = t.get("").cloned().unwrap_or_default();
    let packages: Vec<String> = dirs
        .iter()
        .filter(|d| looks_like_data(&t, &d.to_lowercase()))
        .cloned()
        .collect();
    if packages.len() >= 2 {
        let mut packages = packages;
        packages.sort_by_key(|p| p.to_lowercase());
        return Layout::Bain { packages };
    }
    // A single wrapper whose content is a BAIN layout is unusual; install from the
    // deepest unambiguous folder and let the user check.
    let mut root = String::new();
    let mut key = String::new();
    while let Some((dirs, files)) = t.get(&key) {
        match dirs.as_slice() {
            [one] if files.iter().all(|f| DOC_EXTS.contains(&ext(f).as_str())) => {
                key = join(&key, &one.to_lowercase());
                root = join(&root, one);
            }
            _ => break,
        }
    }
    Layout::Unknown { root }
}

/// Top-level folders of a listing below `root` (for picking a data root by hand).
pub fn folders_below(entries: &[Entry], root: &str) -> Vec<String> {
    let t = tree(entries);
    t.get(&root.to_lowercase())
        .map(|(d, _)| d.clone())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list(paths: &[&str]) -> Vec<Entry> {
        paths
            .iter()
            .map(|p| Entry {
                path: p.trim_end_matches('/').to_string(),
                size: 1,
                crc: None,
                is_dir: p.ends_with('/'),
            })
            .collect()
    }

    #[test]
    fn detects_layouts() {
        assert_eq!(
            detect(&list(&["Foo.esp", "textures/a.dds"])),
            Layout::Simple { root: "".into() }
        );
        // Wrapper folder next to a readme, then a Data folder.
        assert_eq!(
            detect(&list(&[
                "readme.txt",
                "My Mod/Data/meshes/x.nif",
                "My Mod/Data/Foo.esp"
            ])),
            Layout::Simple {
                root: "My Mod/Data".into()
            }
        );
        // SKSE plugin in a wrapper.
        assert_eq!(
            detect(&list(&["Mod v1.2/SKSE/Plugins/x.dll"])),
            Layout::Simple {
                root: "Mod v1.2".into()
            }
        );
        // FOMOD below a wrapper; the shallowest config wins.
        let l = detect(&list(&[
            "Wrap/fomod/ModuleConfig.xml",
            "Wrap/fomod/info.xml",
            "Wrap/Other/fomod/moduleconfig.xml",
            "Wrap/00 Core/a.esp",
        ]));
        assert_eq!(
            l,
            Layout::Fomod {
                root: "Wrap".into(),
                config: 0,
                info: Some(1)
            }
        );
        // BAIN: several data-like folders.
        assert_eq!(
            detect(&list(&[
                "10 Option/textures/a.dds",
                "00 Core/Foo.esp",
                "Docs/readme.txt"
            ])),
            Layout::Bain {
                packages: vec!["00 Core".into(), "10 Option".into()]
            }
        );
        assert_eq!(
            detect(&list(&["Wrapper/stuff/a.xyz", "Wrapper/other/b.xyz"])),
            Layout::Unknown {
                root: "Wrapper".into()
            }
        );
        assert_eq!(detect(&list(&["empty/"])), Layout::Empty);
    }

    #[test]
    fn detects_game_folder_files() {
        let game = |root: &str| Layout::Game { root: root.into() };
        // A preloader: DLLs only.
        assert_eq!(
            detect(&list(&["d3dx9_42.dll", "tbb.dll", "tbbmalloc.dll"])),
            game("")
        );
        // In a wrapper, next to a Data folder.
        assert_eq!(
            detect(&list(&[
                "readme.txt",
                "Preset/D3D11.dll",
                "Preset/enbseries/a.fx",
                "Preset/Data/Foo.esp"
            ])),
            game("Preset")
        );
        // The script extender itself, with the scripts that belong into Data.
        assert_eq!(
            detect(&list(&[
                "skse64_2_02_06/skse64_loader.exe",
                "skse64_2_02_06/skse64_1_6_1170.dll",
                "skse64_2_02_06/src/skse64.sln",
                "skse64_2_02_06/Data/Scripts/a.pex"
            ])),
            game("skse64_2_02_06")
        );
        // Already in the Root Builder layout.
        assert_eq!(
            detect(&list(&["Root/d3dx9_42.dll"])),
            Layout::Simple { root: "".into() }
        );
        // A DLL of an SKSE plugin is no game folder file, and neither are a tool's.
        assert_eq!(
            detect(&list(&["SKSE/Plugins/version.dll"])),
            Layout::Simple { root: "".into() }
        );
        assert_eq!(
            detect(&list(&["Tool.exe", "helper.dll"])),
            Layout::Unknown { root: "".into() }
        );
    }
}
