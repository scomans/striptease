//! ReShade as a mod: what its setup program does next to a game, done as an archive.
//!
//! `ReShade_Setup_*.exe` is a program with a zip behind it that holds only the DLLs. The
//! shaders come from repositories named in ReShade's own package list, and the settings are
//! written by the program. [`Builder`] puts the same files into an archive laid out like
//! the game folder, which then installs like any other mod.

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};

use striptease_core::fsutil::write_atomic;
use zip::write::SimpleFileOptions;

use crate::InstallError;
use crate::archive::{Archive, clean};
use crate::download::{is_archive, meta_path};
use crate::plan::below;

/// ReShade's list of shader packages, the one its setup program shows.
pub const PACKAGES_URL: &str =
    "https://raw.githubusercontent.com/crosire/reshade-shaders/list/EffectPackages.ini";

/// The DLL of the setup for 64-bit games.
const MODULE: &str = "ReShade64.dll";
/// The name under which a Direct3D 11 game loads it.
const LOADED_AS: &str = "dxgi.dll";

/// The version in the setup's file name (`ReShade_Setup_6.9.1_Addon.exe` → `6.9.1`).
pub fn setup_version(path: &Path) -> Option<String> {
    let stem = path.file_stem()?.to_string_lossy().into_owned();
    stem.split(['_', ' ', '-'])
        .find(|p| p.contains('.') && p.chars().all(|c| c.is_ascii_digit() || c == '.'))
        .map(str::to_string)
}

/// Sections of a plain INI file in order, with their lines. ReShade does not escape
/// backslashes, so Qt's INI rules do not fit.
fn sections(text: &str) -> Vec<Vec<(&str, &str)>> {
    let mut out = vec![Vec::new()];
    for line in text.trim_start_matches('\u{feff}').lines().map(str::trim) {
        if line.starts_with('[') {
            out.push(Vec::new());
        } else if let (Some((k, v)), Some(s)) = (line.split_once('='), out.last_mut())
            && !line.starts_with([';', '#'])
        {
            s.push((k.trim(), v.trim()));
        }
    }
    out
}

fn list(value: &str) -> Vec<String> {
    value
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect()
}

/// One entry of ReShade's package list.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Package {
    pub name: String,
    pub description: String,
    pub url: String,
    pub repository: String,
    /// Every other package builds on it.
    pub required: bool,
    /// The setup program preselects it.
    pub preselected: bool,
    effects: Vec<String>,
    denied: Vec<String>,
    shaders_to: String,
    textures_to: String,
}

impl Package {
    /// Reads the package list; entries that name no download or a folder outside the game
    /// folder are left out.
    pub fn parse_list(text: &str) -> Vec<Package> {
        sections(text)
            .iter()
            .filter_map(|s| {
                let get = |key: &str| {
                    s.iter()
                        .find(|(k, _)| k.eq_ignore_ascii_case(key))
                        .map_or("", |(_, v)| *v)
                };
                let folder = |key: &str| clean(get(key)).filter(|p| !p.is_empty());
                let required = get("Required") == "1";
                Some(Package {
                    name: Some(get("PackageName")).filter(|n| !n.is_empty())?.into(),
                    description: get("PackageDescription").into(),
                    url: Some(get("DownloadUrl")).filter(|u| !u.is_empty())?.into(),
                    repository: get("RepositoryUrl").into(),
                    required,
                    preselected: required || get("Enabled") == "1",
                    effects: list(get("EffectFiles")),
                    denied: list(get("DenyEffectFiles")),
                    shaders_to: folder("InstallPath")?,
                    textures_to: folder("TextureInstallPath")?,
                })
            })
            .collect()
    }

    fn has(&self, effect: &str) -> bool {
        self.effects.iter().any(|e| e.eq_ignore_ascii_case(effect))
    }

    /// Where the files of the downloaded repository go, by archive entry.
    fn plan(&self, archive: &Archive) -> Vec<(String, usize)> {
        let shaders = source_folder(archive, "Shaders", &["fx"]);
        let textures = source_folder(archive, "Textures", &["png", "jpg", "jpeg"]);
        let mut out = Vec::new();
        for (i, e) in archive.files() {
            // Textures first: some repositories keep them below the shaders.
            let dest = match (&textures, &shaders) {
                (Some(t), _) if below(&e.path, t).is_some() => {
                    below(&e.path, t).map(|rest| format!("{}/{rest}", self.textures_to))
                }
                (_, Some(s)) => below(&e.path, s)
                    .filter(|rest| {
                        let name = rest.rsplit('/').next().unwrap_or(rest);
                        !self.denied.iter().any(|d| d.eq_ignore_ascii_case(name))
                    })
                    .map(|rest| format!("{}/{rest}", self.shaders_to)),
                _ => None,
            };
            out.extend(dest.map(|d| (d, i)));
        }
        out
    }
}

/// The repository's folder called `name`, else the topmost one with files of these kinds.
fn source_folder(archive: &Archive, name: &str, exts: &[&str]) -> Option<String> {
    let depth = |p: &str| p.matches('/').count();
    let last = |p: &str| p.rsplit('/').next().unwrap_or(p).to_string();
    archive
        .folders()
        .into_iter()
        .filter(|f| last(f).eq_ignore_ascii_case(name))
        .min_by_key(|f| depth(f))
        .map(str::to_string)
        .or_else(|| {
            archive
                .files()
                .filter_map(|(_, e)| e.path.rsplit_once('/'))
                .filter(|(_, file)| {
                    file.rsplit_once('.')
                        .is_some_and(|(_, x)| exts.iter().any(|e| e.eq_ignore_ascii_case(x)))
                })
                .map(|(dir, _)| dir)
                .min_by_key(|dir| depth(dir))
                .map(str::to_string)
        })
}

/// A ReShade preset: the settings file of a look.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Preset {
    /// File name.
    pub name: String,
    text: Vec<u8>,
}

impl Preset {
    /// The presets in a file: the file itself, or every preset of an archive.
    pub fn read(path: &Path) -> Result<Vec<Preset>, InstallError> {
        let found = if is_archive(path) {
            let archive = Archive::open(path)?;
            let inis: Vec<(usize, String)> = archive
                .files()
                .filter(|(_, e)| e.path.to_lowercase().ends_with(".ini"))
                .map(|(i, e)| (i, file_name(&e.path)))
                .collect();
            let mut data = archive.read(&inis.iter().map(|(i, _)| *i).collect::<Vec<_>>())?;
            inis.into_iter()
                .filter_map(|(i, name)| Some((name, data.remove(&i)?)))
                .collect()
        } else {
            let text = fs::read(path).map_err(InstallError::io(path))?;
            vec![(file_name(&path.to_string_lossy()), text)]
        };
        let presets: Vec<Preset> = found
            .into_iter()
            .map(|(name, text)| Preset { name, text })
            .filter(|p| p.techniques().is_some())
            .collect();
        if presets.is_empty() {
            return Err(InstallError::Archive {
                path: path.to_path_buf(),
                message: "no ReShade preset found (an .ini file with a Techniques line)".into(),
            });
        }
        Ok(presets)
    }

    fn techniques(&self) -> Option<String> {
        let text = String::from_utf8_lossy(&self.text);
        sections(&text)
            .iter()
            .flatten()
            .find(|(k, _)| *k == "Techniques")
            .map(|(_, v)| v.to_string())
    }

    /// Effect files (`Clarity.fx`) of the techniques the preset switches on.
    fn effects(&self) -> Vec<String> {
        list(&self.techniques().unwrap_or_default())
            .iter()
            .filter_map(|t| t.split_once('@').map(|(_, file)| file.to_string()))
            .collect()
    }
}

fn file_name(path: &str) -> String {
    path.rsplit(['/', '\\']).next().unwrap_or(path).to_string()
}

/// What presets need from the package list.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Needs {
    /// Names of the packages that hold the presets' effects.
    pub packages: Vec<String>,
    /// Effects no package has.
    pub missing: Vec<String>,
}

impl Needs {
    pub fn of(presets: &[Preset], packages: &[Package]) -> Needs {
        let mut needs = Needs::default();
        for effect in presets.iter().flat_map(Preset::effects) {
            // Several packages may have an effect of this name: prefer one that is
            // installed anyway.
            let from = packages
                .iter()
                .filter(|p| p.has(&effect))
                .min_by_key(|p| !(p.preselected || needs.packages.contains(&p.name)));
            let (into, name) = match from {
                Some(p) => (&mut needs.packages, p.name.clone()),
                None => (&mut needs.missing, effect),
            };
            if !into.contains(&name) {
                into.push(name);
            }
        }
        needs
    }
}

/// The settings the setup program writes for Skyrim SE: its compatibility list says the
/// depth buffer is not reversed. Effects that are off are not compiled, since whole
/// packages are installed.
fn settings(preset: Option<&str>) -> String {
    let preset = preset.unwrap_or("ReShadePreset.ini");
    [
        "[GENERAL]",
        r"EffectSearchPaths=.\reshade-shaders\Shaders\**",
        r"TextureSearchPaths=.\reshade-shaders\Textures\**",
        "PreprocessorDefinitions=RESHADE_DEPTH_LINEARIZATION_FAR_PLANE=1000.0,\
         RESHADE_DEPTH_INPUT_IS_UPSIDE_DOWN=0,RESHADE_DEPTH_INPUT_IS_REVERSED=0,\
         RESHADE_DEPTH_INPUT_IS_LOGARITHMIC=0",
        &format!(r"PresetPath=.\{preset}"),
        "SkipLoadingDisabledEffects=1",
        "",
        "[INPUT]",
        "KeyOverlay=36,0,0,0",
        "GamepadNavigation=0",
        "",
        "[PROXY]",
        "EnableProxyLibrary=0",
        "ProxyLibrary=",
        "",
    ]
    .join("\r\n")
}

/// Everything that goes into the mod.
pub struct Builder<'a> {
    pub setup: &'a Path,
    /// Packages with their downloaded repository; where two have the same file, the later
    /// one wins, as with the setup program.
    pub packages: Vec<(&'a Package, PathBuf)>,
    /// The first one is active.
    pub presets: Vec<Preset>,
}

impl Builder<'_> {
    /// Writes the archive into `dir` with the `.meta` that names the mod. An earlier build
    /// of the same version is replaced. Returns its file name.
    pub fn build(&self, dir: &Path) -> Result<String, InstallError> {
        let version = setup_version(self.setup).unwrap_or_default();
        let name = format!("ReShade_{version}_Striptease.zip").replace("__", "_");
        let dest = dir.join(&name);
        let part = dir.join(format!("{name}.striptease-part"));
        fs::create_dir_all(dir).map_err(InstallError::io(dir))?;
        let written = self
            .write(&part)
            .and_then(|()| fs::rename(&part, &dest).map_err(InstallError::io(&dest)));
        if written.is_err() {
            let _ = fs::remove_file(&part);
        }
        written?;
        let meta = meta_path(&dest);
        let text = format!(
            "[General]\r\nmodName=ReShade\r\nname=ReShade\r\nversion={version}\r\ninstalled=false\r\nremoved=false\r\n"
        );
        write_atomic(&meta, text.as_bytes()).map_err(InstallError::io(&meta))?;
        Ok(name)
    }

    fn write(&self, part: &Path) -> Result<(), InstallError> {
        let file = File::create(part).map_err(InstallError::io(part))?;
        let mut zip = zip::ZipWriter::new(BufWriter::new(file));
        let mut taken: HashSet<String> = HashSet::new();
        let mut add = |path: &str, data: &[u8]| -> Result<(), InstallError> {
            if !taken.insert(path.to_lowercase()) {
                return Ok(());
            }
            zip.start_file(path, SimpleFileOptions::default())
                .map_err(std::io::Error::from)
                .and_then(|()| zip.write_all(data))
                .map_err(InstallError::io(part))
        };

        let setup = Archive::open(self.setup)?;
        let module = setup
            .files()
            .find(|(_, e)| e.path.eq_ignore_ascii_case(MODULE))
            .map(|(i, _)| i)
            .ok_or_else(|| InstallError::Archive {
                path: self.setup.to_path_buf(),
                message: format!("{MODULE} is not in it"),
            })?;
        for data in setup.read(&[module])?.values() {
            add(LOADED_AS, data)?;
        }
        let active = self.presets.first().map(|p| p.name.as_str());
        add("ReShade.ini", settings(active).as_bytes())?;
        for p in &self.presets {
            add(&p.name, &p.text)?;
        }
        // Last package first: `add` keeps the first file of a path.
        for (package, path) in self.packages.iter().rev() {
            let archive = Archive::open(path)?;
            let files = package.plan(&archive);
            let data = archive.read(&files.iter().map(|(_, i)| *i).collect::<Vec<_>>())?;
            for (dest, i) in &files {
                if let Some(d) = data.get(i) {
                    add(dest, d)?;
                }
            }
        }
        zip.finish()
            .map_err(std::io::Error::from)
            .and_then(|mut f| f.flush())
            .map_err(InstallError::io(part))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Layout, plan};

    const LIST: &str = "[00]\nEnabled=1\nRequired=1\nPackageName=Standard\nInstallPath=.\\reshade-shaders\\Shaders\nTextureInstallPath=.\\reshade-shaders\\Textures\nDownloadUrl=https://x/a.zip\nEffectFiles=Deband.fx,LUT.fx\n\
        [01]\nPackageName=Other\nInstallPath=.\\reshade-shaders\\Shaders\\Other\nTextureInstallPath=.\\reshade-shaders\\Textures\\Other\nDownloadUrl=https://x/b.zip\nEffectFiles=Clarity.fx,deband.fx\nDenyEffectFiles=Bad.fx\n\
        [02]\nPackageName=Outside\nInstallPath=..\\..\\x\nTextureInstallPath=.\\t\nDownloadUrl=https://x/c.zip\n";

    fn write_zip(path: &Path, prefix: &[u8], files: &[(&str, &str)]) {
        let mut z = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for (name, text) in files {
            z.start_file(*name, SimpleFileOptions::default()).unwrap();
            z.write_all(text.as_bytes()).unwrap();
        }
        let zip = z.finish().unwrap().into_inner();
        fs::write(path, [prefix, &zip].concat()).unwrap();
    }

    #[test]
    fn finds_the_packages_of_a_preset() {
        let packages = Package::parse_list(LIST);
        assert_eq!(packages.len(), 2, "no folder outside the game folder");
        let preset = Preset {
            name: "a.ini".into(),
            text: b"Techniques=Deband@Deband.fx,C@Clarity.fx,Old,X@Gone.fx\nTechniqueSorting=L@LUT.fx\n\n[Clarity.fx]\na=1".to_vec(),
        };
        let needs = Needs::of(&[preset], &packages);
        assert_eq!(needs.packages, ["Standard", "Other"]);
        assert_eq!(needs.missing, ["Gone.fx"]);
    }

    #[test]
    fn reads_the_version_from_the_name() {
        let v = |n: &str| setup_version(Path::new(n));
        assert_eq!(v("ReShade_Setup_6.9.1.exe").as_deref(), Some("6.9.1"));
        assert_eq!(v("ReShade_Setup_6.9.1_Addon.exe").as_deref(), Some("6.9.1"));
        assert_eq!(v("ReShade_Setup.exe"), None);
    }

    #[test]
    fn builds_an_archive_for_the_game_folder() {
        let dir = std::env::temp_dir().join(format!("striptease-reshade-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        // The setup is a program with a zip behind it.
        let setup = dir.join("ReShade_Setup_6.9.1.exe");
        write_zip(
            &setup,
            b"MZ program",
            &[("ReShade32.dll", "32"), ("ReShade64.dll", "64")],
        );
        assert_eq!(Archive::open(&setup).unwrap().layout(), Layout::ReShade);
        let (a, b) = (dir.join("a.zip"), dir.join("b.zip"));
        write_zip(
            &a,
            b"",
            &[
                ("repo-slim/README.md", "r"),
                ("repo-slim/Shaders/ReShade.fxh", "h"),
                ("repo-slim/Textures/lut.png", "p"),
            ],
        );
        // No standard folder names.
        write_zip(
            &b,
            b"",
            &[
                ("repo/fx/Clarity.fx", "c"),
                ("repo/fx/Bad.fx", "b"),
                ("repo/fx/sub/x.fxh", "x"),
            ],
        );
        let presets = dir.join("presets.zip");
        write_zip(
            &presets,
            b"",
            &[
                ("P/Look.ini", "Techniques=C@Clarity.fx"),
                ("P/other.ini", "a=1"),
            ],
        );
        let packages = Package::parse_list(LIST);
        let out = dir.join("downloads");
        let name = Builder {
            setup: &setup,
            packages: vec![(&packages[0], a), (&packages[1], b)],
            presets: Preset::read(&presets).unwrap(),
        }
        .build(&out)
        .unwrap();
        assert_eq!(name, "ReShade_6.9.1_Striptease.zip");

        let built = Archive::open(out.join(&name)).unwrap();
        let Layout::Game { root } = built.layout() else {
            panic!("{:?}", built.layout());
        };
        let files = plan::game_folder(&built, &root);
        let mut paths: Vec<&str> = files.iter().map(|(p, _)| p.as_str()).collect();
        paths.sort_unstable();
        assert_eq!(
            paths,
            [
                "Root/Look.ini",
                "Root/ReShade.ini",
                "Root/dxgi.dll",
                "Root/reshade-shaders/Shaders/Other/Clarity.fx",
                "Root/reshade-shaders/Shaders/Other/sub/x.fxh",
                "Root/reshade-shaders/Shaders/ReShade.fxh",
                "Root/reshade-shaders/Textures/lut.png",
            ]
        );
        let text = |path: &str| {
            let i = files.iter().find(|(p, _)| p == path).unwrap().1;
            String::from_utf8(built.read(&[i]).unwrap().remove(&i).unwrap()).unwrap()
        };
        assert_eq!(text("Root/dxgi.dll"), "64");
        assert!(text("Root/ReShade.ini").contains("PresetPath=.\\Look.ini\r\n"));
        fs::remove_dir_all(&dir).unwrap();
    }
}
