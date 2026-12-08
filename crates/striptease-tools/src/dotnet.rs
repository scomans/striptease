//! .NET runtimes for tools under Wine/Proton (Pandora, Synthesis, …): which runtime a tool
//! needs (its `*.runtimeconfig.json`), which ones a Wine prefix has
//! (`drive_c/Program Files/dotnet/shared/<framework>/<version>`), and which installer
//! from Microsoft's release metadata provides it. Downloading and running the installer
//! is up to the caller.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

/// A shared framework a program needs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Requirement {
    /// `Microsoft.NETCore.App`, `Microsoft.WindowsDesktop.App` or `Microsoft.AspNetCore.App`.
    pub framework: String,
    pub version: String,
    pub major: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeConfig {
    runtime_options: Option<RuntimeOptions>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeOptions {
    framework: Option<Framework>,
    #[serde(default)]
    frameworks: Vec<Framework>,
}

#[derive(Deserialize)]
struct Framework {
    name: String,
    version: String,
}

fn major_of(version: &str) -> Option<u32> {
    version.split('.').next()?.parse().ok()
}

/// The frameworks a .NET program needs: `<name>.runtimeconfig.json` next to it, else the
/// only `*.runtimeconfig.json` in its folder. Empty for programs that are not .NET (or
/// self-contained ones).
pub fn requirements(exe: &Path) -> Vec<Requirement> {
    let Some(dir) = exe.parent() else {
        return Vec::new();
    };
    let own = exe.with_extension("runtimeconfig.json");
    let file = if own.is_file() {
        Some(own)
    } else {
        let found: Vec<_> = fs::read_dir(dir)
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.file_name().is_some_and(|n| {
                    n.to_string_lossy()
                        .to_lowercase()
                        .ends_with(".runtimeconfig.json")
                })
            })
            .collect();
        (found.len() == 1).then(|| found[0].clone())
    };
    let Some(text) = file.and_then(|f| fs::read_to_string(f).ok()) else {
        return Vec::new();
    };
    parse_requirements(&text)
}

pub fn parse_requirements(json: &str) -> Vec<Requirement> {
    let Ok(cfg) = serde_json::from_str::<RuntimeConfig>(json) else {
        return Vec::new();
    };
    let Some(o) = cfg.runtime_options else {
        return Vec::new();
    };
    o.framework
        .into_iter()
        .chain(o.frameworks)
        .filter_map(|f| {
            Some(Requirement {
                major: major_of(&f.version)?,
                framework: f.name,
                version: f.version,
            })
        })
        .collect()
}

/// Shared frameworks in a Wine prefix: framework → installed versions.
pub fn installed(prefix: &Path) -> BTreeMap<String, Vec<String>> {
    let shared = prefix.join("drive_c/Program Files/dotnet/shared");
    let mut out = BTreeMap::new();
    for fw in fs::read_dir(&shared).into_iter().flatten().flatten() {
        let versions: Vec<String> = fs::read_dir(fw.path())
            .into_iter()
            .flatten()
            .flatten()
            .filter(|v| v.path().is_dir())
            .map(|v| v.file_name().to_string_lossy().into_owned())
            .collect();
        if !versions.is_empty() {
            out.insert(fw.file_name().to_string_lossy().into_owned(), versions);
        }
    }
    out
}

fn version_key(v: &str) -> Vec<u64> {
    v.split(['.', '-'])
        .map(|p| p.parse().unwrap_or(0))
        .collect()
}

/// .NET rolls forward to newer minor and patch versions of the same major version.
pub fn satisfied(req: &Requirement, have: &BTreeMap<String, Vec<String>>) -> bool {
    have.get(&req.framework).is_some_and(|vs| {
        vs.iter()
            .any(|v| major_of(v) == Some(req.major) && version_key(v) >= version_key(&req.version))
    })
}

/// Microsoft's release metadata for a major version.
pub fn metadata_url(major: u32) -> String {
    format!("https://builds.dotnet.microsoft.com/dotnet/release-metadata/{major}.0/releases.json")
}

/// An installer from the release metadata.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Package {
    pub version: String,
    pub url: String,
    pub sha512: String,
    pub file_name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
struct Metadata {
    latest_release: String,
    releases: Vec<Release>,
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
struct Release {
    release_version: String,
    runtime: Option<Component>,
    windowsdesktop: Option<Component>,
    #[serde(rename = "aspnetcore-runtime")]
    aspnetcore: Option<Component>,
}

#[derive(Deserialize)]
struct Component {
    version: String,
    #[serde(default)]
    files: Vec<PackageFile>,
}

#[derive(Deserialize)]
struct PackageFile {
    name: String,
    url: String,
    hash: String,
}

/// The 64-bit Windows installer of the newest release for a framework. The Windows Desktop
/// runtime also contains the base runtime, so it serves `Microsoft.NETCore.App` too (WPF
/// and WinForms tools need it anyway).
pub fn package(metadata_json: &str, framework: &str) -> Option<Package> {
    let m: Metadata = serde_json::from_str(metadata_json).ok()?;
    let r = m
        .releases
        .iter()
        .find(|r| r.release_version == m.latest_release)
        .or(m.releases.first())?;
    let (comp, file) = match framework {
        "Microsoft.AspNetCore.App" => (r.aspnetcore.as_ref()?, "aspnetcore-runtime-win-x64.exe"),
        "Microsoft.NETCore.App" | "Microsoft.WindowsDesktop.App" => (
            r.windowsdesktop.as_ref().or(r.runtime.as_ref())?,
            if r.windowsdesktop.is_some() {
                "windowsdesktop-runtime-win-x64.exe"
            } else {
                "dotnet-runtime-win-x64.exe"
            },
        ),
        _ => return None,
    };
    let f = comp.files.iter().find(|f| f.name == file)?;
    let file_name = f.url.rsplit('/').next()?.to_string();
    if !f.url.starts_with("https://") || file_name.is_empty() {
        return None;
    }
    Some(Package {
        version: comp.version.clone(),
        url: f.url.clone(),
        sha512: f.hash.to_lowercase(),
        file_name,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_requirements_and_checks_the_prefix() {
        let t = tempfile::tempdir().unwrap();
        let exe = t.path().join("tool/Pandora Behaviour Engine+.exe");
        fs::create_dir_all(exe.parent().unwrap()).unwrap();
        fs::write(&exe, b"x").unwrap();
        fs::write(
            t.path().join("tool/Pandora Behaviour Engine+.runtimeconfig.json"),
            r#"{"runtimeOptions":{"tfm":"net9.0","framework":{"name":"Microsoft.NETCore.App","version":"9.0.0"}}}"#,
        )
        .unwrap();
        let req = requirements(&exe);
        assert_eq!(req.len(), 1);
        assert_eq!(req[0].major, 9);
        let pfx = t.path().join("pfx");
        assert!(!satisfied(&req[0], &installed(&pfx)));
        fs::create_dir_all(
            pfx.join("drive_c/Program Files/dotnet/shared/Microsoft.NETCore.App/8.0.11"),
        )
        .unwrap();
        assert!(!satisfied(&req[0], &installed(&pfx)));
        fs::create_dir_all(
            pfx.join("drive_c/Program Files/dotnet/shared/Microsoft.NETCore.App/9.0.23"),
        )
        .unwrap();
        assert!(satisfied(&req[0], &installed(&pfx)));
        // Not .NET.
        assert!(requirements(&t.path().join("other/x.exe")).is_empty());
    }

    #[test]
    fn several_frameworks() {
        let r = parse_requirements(
            r#"{"runtimeOptions":{"frameworks":[{"name":"Microsoft.NETCore.App","version":"8.0.0"},{"name":"Microsoft.WindowsDesktop.App","version":"8.0.0"}]}}"#,
        );
        assert_eq!(r.len(), 2);
        assert_eq!(r[1].framework, "Microsoft.WindowsDesktop.App");
    }

    #[test]
    fn picks_the_newest_desktop_installer() {
        let m = r#"{"latest-release":"9.0.23","releases":[
          {"release-version":"9.0.23",
           "runtime":{"version":"9.0.23","files":[{"name":"dotnet-runtime-win-x64.exe","url":"https://x/dotnet-runtime-9.0.23-win-x64.exe","hash":"AA"}]},
           "windowsdesktop":{"version":"9.0.23","files":[{"name":"windowsdesktop-runtime-win-x64.exe","url":"https://x/windowsdesktop-runtime-9.0.23-win-x64.exe","hash":"BB"}]}},
          {"release-version":"9.0.22","runtime":null,"windowsdesktop":null}]}"#;
        let p = package(m, "Microsoft.NETCore.App").unwrap();
        assert_eq!(p.file_name, "windowsdesktop-runtime-9.0.23-win-x64.exe");
        assert_eq!(p.sha512, "bb");
        assert!(package(m, "Microsoft.AspNetCore.App").is_none());
    }
}
