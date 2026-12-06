//! Static analysis of SKSE plugin DLLs and game executables.
//!
//! An SKSE plugin built for Skyrim AE exports a data symbol `SKSEPlugin_Version`
//! (`SKSEPluginVersionData`), which declares the plugin name, author and either
//! version independence (Address Library / signature scanning) or an explicit list
//! of compatible game runtimes. Older SE-only plugins export just the function
//! `SKSEPlugin_Query`; SKSE for AE (1.6.x) refuses to load those.

pub mod report;

use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};

use object::read::pe::{PeFile32, PeFile64};
use rayon::prelude::*;
use serde::Serialize;

/// Packed runtime version as used by SKSE: `major.minor.build.sub`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
pub struct RuntimeVersion(pub u32);

impl RuntimeVersion {
    pub const fn new(major: u32, minor: u32, build: u32, sub: u32) -> Self {
        Self((major << 24) | (minor << 16) | ((build & 0xFFF) << 4) | (sub & 0xF))
    }
    pub fn major(self) -> u32 {
        self.0 >> 24
    }
    pub fn minor(self) -> u32 {
        (self.0 >> 16) & 0xFF
    }
    pub fn build(self) -> u32 {
        (self.0 >> 4) & 0xFFF
    }
    pub fn sub(self) -> u32 {
        self.0 & 0xF
    }
    /// First AE runtime; from here on SKSE requires `SKSEPlugin_Version`.
    pub const FIRST_AE: Self = Self::new(1, 6, 317, 0);
    /// Runtimes from here on need the post-AE Address Library (`versionlib-*.bin`).
    pub const POST_AE_ADDRESS_LIBRARY: Self = Self::new(1, 6, 317, 0);

    /// File name of the Address Library database for this runtime.
    pub fn address_library_file(self) -> String {
        let (maj, min, bld, sub) = (self.major(), self.minor(), self.build(), self.sub());
        if self >= Self::POST_AE_ADDRESS_LIBRARY {
            format!("versionlib-{maj}-{min}-{bld}-{sub}.bin")
        } else {
            format!("version-{maj}-{min}-{bld}-{sub}.bin")
        }
    }
}

impl fmt::Display for RuntimeVersion {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{}.{}", self.major(), self.minor(), self.build())?;
        if self.sub() != 0 {
            write!(f, ".{}", self.sub())?;
        }
        Ok(())
    }
}

/// Flags of `SKSEPluginVersionData::versionIndependence`.
pub mod independence {
    pub const ADDRESS_LIBRARY_POST_AE: u32 = 1 << 0;
    pub const SIGNATURES: u32 = 1 << 1;
    pub const STRUCTS_POST_629: u32 = 1 << 2;
}

/// Decoded `SKSEPluginVersionData`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionData {
    pub data_version: u32,
    pub plugin_version: u32,
    pub name: String,
    pub author: String,
    pub support_email: String,
    pub version_independence_ex: u32,
    pub version_independence: u32,
    pub compatible_versions: Vec<RuntimeVersion>,
    pub se_version_required: u32,
}

impl VersionData {
    // Layout of SKSEPluginVersionData (SKSE64 PluginAPI.h).
    const SIZE: usize = 848;

    fn parse(b: &[u8]) -> Option<Self> {
        if b.len() < Self::SIZE {
            return None;
        }
        let u32_at = |o: usize| u32::from_le_bytes(b[o..o + 4].try_into().unwrap());
        let cstr = |o: usize, len: usize| {
            let s = &b[o..o + len];
            let end = s.iter().position(|&c| c == 0).unwrap_or(len);
            String::from_utf8_lossy(&s[..end]).into_owned()
        };
        let compatible_versions = (0..16)
            .map(|i| u32_at(780 + i * 4))
            .take_while(|&v| v != 0)
            .map(RuntimeVersion)
            .collect();
        Some(Self {
            data_version: u32_at(0),
            plugin_version: u32_at(4),
            name: cstr(8, 256),
            author: cstr(264, 256),
            support_email: cstr(520, 252),
            version_independence_ex: u32_at(772),
            version_independence: u32_at(776),
            compatible_versions,
            se_version_required: u32_at(844),
        })
    }

    pub fn is_version_independent(&self) -> bool {
        self.version_independence
            & (independence::ADDRESS_LIBRARY_POST_AE | independence::SIGNATURES)
            != 0
    }

    pub fn uses_address_library(&self) -> bool {
        self.version_independence & independence::ADDRESS_LIBRARY_POST_AE != 0
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum PluginInfo {
    /// Exports `SKSEPlugin_Version` (AE-style plugin).
    Versioned { data: VersionData, has_query: bool },
    /// Exports only `SKSEPlugin_Query` (SE-style plugin).
    LegacyQueryOnly,
    /// No SKSE entry points: a helper library loaded by another plugin.
    NotAPlugin,
}

#[derive(Debug, thiserror::Error)]
pub enum SkseError {
    #[error("i/o error at {0}: {1}")]
    Io(PathBuf, std::io::Error),
    #[error("not a valid PE file: {0}")]
    Pe(#[from] object::Error),
}

/// Reads the SKSE entry points of a DLL.
pub fn analyze_dll(path: &Path) -> Result<PluginInfo, SkseError> {
    let data = fs::read(path).map_err(|e| SkseError::Io(path.to_path_buf(), e))?;
    analyze_dll_bytes(&data)
}

pub fn analyze_dll_bytes(data: &[u8]) -> Result<PluginInfo, SkseError> {
    // SKSE64 plugins are always 64-bit; fall back to 32-bit only to classify stray DLLs.
    let (exports, sections) = match PeFile64::parse(data) {
        Ok(pe) => (export_names(pe.export_table()?), pe.section_table()),
        Err(_) => {
            let pe = PeFile32::parse(data)?;
            let _ = export_names(pe.export_table()?);
            return Ok(PluginInfo::NotAPlugin);
        }
    };
    let has_query = exports.iter().any(|(n, _)| n == "SKSEPlugin_Query");
    if let Some((_, rva)) = exports.iter().find(|(n, _)| n == "SKSEPlugin_Version") {
        let bytes = sections.pe_data_at(data, *rva).unwrap_or(&[]);
        if let Some(vd) = VersionData::parse(bytes) {
            return Ok(PluginInfo::Versioned {
                data: vd,
                has_query,
            });
        }
    }
    Ok(if has_query {
        PluginInfo::LegacyQueryOnly
    } else {
        PluginInfo::NotAPlugin
    })
}

fn export_names(table: Option<object::read::pe::ExportTable<'_>>) -> Vec<(String, u32)> {
    let Some(table) = table else {
        return Vec::new();
    };
    let Ok(exports) = table.exports() else {
        return Vec::new();
    };
    exports
        .into_iter()
        .filter_map(|e| {
            let name = String::from_utf8_lossy(e.name?).into_owned();
            match e.target {
                object::read::pe::ExportTarget::Address(rva) => Some((name, rva)),
                _ => None,
            }
        })
        .collect()
}

/// Reads the file version (`VS_FIXEDFILEINFO`) of a Windows executable.
pub fn file_version(path: &Path) -> Result<Option<RuntimeVersion>, SkseError> {
    let data = fs::read(path).map_err(|e| SkseError::Io(path.to_path_buf(), e))?;
    Ok(file_version_bytes(&data))
}

pub fn file_version_bytes(data: &[u8]) -> Option<RuntimeVersion> {
    const SIGNATURE: [u8; 4] = 0xFEEF04BDu32.to_le_bytes();
    let pos = data.windows(4).position(|w| w == SIGNATURE)?;
    let at = |o: usize| -> Option<u32> {
        Some(u32::from_le_bytes(
            data.get(pos + o..pos + o + 4)?.try_into().ok()?,
        ))
    };
    let ms = at(8)?;
    let ls = at(12)?;
    Some(RuntimeVersion::new(
        ms >> 16,
        ms & 0xFFFF,
        ls >> 16,
        ls & 0xFFFF,
    ))
}

/// Finds installed SKSE runtimes by their DLL names (`skse64_1_6_1170.dll` → 1.6.1170).
pub fn installed_skse_runtimes(game_dir: &Path) -> Vec<RuntimeVersion> {
    let Ok(entries) = fs::read_dir(game_dir) else {
        return Vec::new();
    };
    let mut out: Vec<RuntimeVersion> = entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_lowercase();
            let ver = name
                .strip_prefix("skse64_")
                .or_else(|| name.strip_prefix("sksevr_"))?
                .strip_suffix(".dll")?;
            let parts: Vec<u32> = ver
                .split('_')
                .map(|p| p.parse().ok())
                .collect::<Option<_>>()?;
            (parts.len() == 3).then(|| RuntimeVersion::new(parts[0], parts[1], parts[2], 0))
        })
        .collect();
    out.sort();
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Compatibility {
    /// The runtime is listed explicitly.
    Compatible,
    /// Version independent; works as long as the Address Library (if used) is present.
    VersionIndependent,
    /// Version independent but the Address Library file for this runtime is missing.
    MissingAddressLibrary,
    /// Will not be loaded by SKSE on this runtime.
    Incompatible,
    /// Not an SKSE plugin (helper DLL).
    NotAPlugin,
}

/// Decides whether a plugin will load on `runtime`.
pub fn compatibility(
    info: &PluginInfo,
    runtime: RuntimeVersion,
    has_address_library: bool,
) -> Compatibility {
    match info {
        PluginInfo::NotAPlugin => Compatibility::NotAPlugin,
        PluginInfo::LegacyQueryOnly => {
            if runtime >= RuntimeVersion::FIRST_AE {
                Compatibility::Incompatible
            } else {
                // Pre-AE plugins hard-code their runtime inside the query function; we
                // cannot tell statically. Treat as compatible on SE runtimes.
                Compatibility::Compatible
            }
        }
        PluginInfo::Versioned { data, .. } => {
            if data.is_version_independent() {
                if data.uses_address_library() && !has_address_library {
                    Compatibility::MissingAddressLibrary
                } else {
                    Compatibility::VersionIndependent
                }
            } else if data.compatible_versions.contains(&runtime) {
                Compatibility::Compatible
            } else {
                Compatibility::Incompatible
            }
        }
    }
}

/// Analyzes many DLLs in parallel, preserving input order.
pub fn analyze_many(paths: &[PathBuf]) -> Vec<Result<PluginInfo, SkseError>> {
    paths.par_iter().map(|p| analyze_dll(p)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runtime_version_roundtrip() {
        let v = RuntimeVersion::new(1, 6, 1170, 0);
        assert_eq!((v.major(), v.minor(), v.build(), v.sub()), (1, 6, 1170, 0));
        assert_eq!(v.to_string(), "1.6.1170");
        assert_eq!(v.address_library_file(), "versionlib-1-6-1170-0.bin");
        assert_eq!(
            RuntimeVersion::new(1, 5, 97, 0).address_library_file(),
            "version-1-5-97-0.bin"
        );
    }

    fn version_data(independence: u32, versions: &[RuntimeVersion]) -> PluginInfo {
        PluginInfo::Versioned {
            has_query: false,
            data: VersionData {
                data_version: 1,
                plugin_version: 1,
                name: "Test".into(),
                author: String::new(),
                support_email: String::new(),
                version_independence_ex: 0,
                version_independence: independence,
                compatible_versions: versions.to_vec(),
                se_version_required: 0,
            },
        }
    }

    #[test]
    fn compatibility_rules() {
        let ae = RuntimeVersion::new(1, 6, 1170, 0);
        let old = RuntimeVersion::new(1, 6, 640, 0);
        assert_eq!(
            compatibility(&version_data(0, &[ae]), ae, false),
            Compatibility::Compatible
        );
        assert_eq!(
            compatibility(&version_data(0, &[old]), ae, true),
            Compatibility::Incompatible
        );
        assert_eq!(
            compatibility(
                &version_data(independence::ADDRESS_LIBRARY_POST_AE, &[]),
                ae,
                false
            ),
            Compatibility::MissingAddressLibrary
        );
        assert_eq!(
            compatibility(&version_data(independence::SIGNATURES, &[]), ae, false),
            Compatibility::VersionIndependent
        );
        assert_eq!(
            compatibility(&PluginInfo::LegacyQueryOnly, ae, true),
            Compatibility::Incompatible
        );
        assert_eq!(
            compatibility(
                &PluginInfo::LegacyQueryOnly,
                RuntimeVersion::new(1, 5, 97, 0),
                true
            ),
            Compatibility::Compatible
        );
    }
}
