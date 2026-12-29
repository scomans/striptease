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

    /// From here on game structures have another layout; plugins must declare they know it.
    pub const NEW_STRUCT_LAYOUT: Self = Self::new(1, 6, 629, 0);
    /// From here on the Address Library is encoded in a format (v5) older plugins cannot read.
    pub const ADDRESS_LIBRARY_V5: Self = Self::new(1, 7, 99, 0);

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
    pub const KNOWN: u32 = ADDRESS_LIBRARY_POST_AE | SIGNATURES | STRUCTS_POST_629;
}

/// Flags of `SKSEPluginVersionData::versionIndependenceEx`.
pub mod independence_ex {
    pub const NO_STRUCT_USE: u32 = 1 << 0;
    pub const ADDRESS_LIBRARY_V5: u32 = 1 << 1;
}

/// Link times (Unix seconds) SKSE takes as proof that a plugin without the v5 flag cannot
/// read the v5 Address Library: up to 2025-05-26, when CommonLib learned the format. Times
/// outside are newer builds without the flag, or not a time (reproducible builds); SKSE lets
/// them through, although a newer build may still contain an older CommonLib.
const PRE_V5_BUILD_TIMES: std::ops::Range<u32> = 520_128_000..1_748_217_600;

/// Why SKSE accepts a plugin on a runtime.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Support {
    /// The runtime is listed explicitly.
    Listed,
    /// The declared version independence covers the runtime.
    Independent,
    /// Like `Independent`, but nothing shows that the plugin can read the Address Library
    /// format of the runtime. SKSE loads it; the plugin may still fail on its own.
    UnprovenAddressLibraryFormat,
}

/// Why SKSE refuses a plugin on a runtime; only another build of the plugin helps.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// Not version independent, and the runtime is not listed.
    NotListed,
    /// Version independent, but cannot read the Address Library format of 1.7.99+.
    OldAddressLibraryFormat,
    /// Version independent, but only for the structure layout before 1.6.629.
    OldStructLayout,
    /// Declares a kind of version independence SKSE does not know.
    UnknownIndependence,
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

    /// SKSE's own check (`PluginManager::CheckPluginCompatibility`, SKSE 2.3.1) for AE
    /// runtimes. `build_time` is the link time of the DLL. Whether the Address Library is
    /// installed is not part of it.
    pub fn check(&self, build_time: u32, runtime: RuntimeVersion) -> Result<Support, Refusal> {
        if self.version_independence & !independence::KNOWN != 0 {
            return Err(Refusal::UnknownIndependence);
        }
        let v5_undeclared = runtime >= RuntimeVersion::ADDRESS_LIBRARY_V5
            && self.uses_address_library()
            && self.version_independence_ex & independence_ex::ADDRESS_LIBRARY_V5 == 0;
        let old_format = v5_undeclared && PRE_V5_BUILD_TIMES.contains(&build_time);
        let listed = self.compatible_versions.contains(&runtime);
        if self.is_version_independent() && !old_format {
            let knows_layout = runtime < RuntimeVersion::NEW_STRUCT_LAYOUT
                || self.version_independence & independence::STRUCTS_POST_629 != 0
                || self.version_independence_ex & independence_ex::NO_STRUCT_USE != 0;
            return if !knows_layout {
                Err(Refusal::OldStructLayout)
            } else if v5_undeclared && !listed {
                Ok(Support::UnprovenAddressLibraryFormat)
            } else {
                Ok(Support::Independent)
            };
        }
        // A plugin with the old format may still list the runtime explicitly.
        if listed {
            Ok(Support::Listed)
        } else if old_format {
            Err(Refusal::OldAddressLibraryFormat)
        } else {
            Err(Refusal::NotListed)
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum PluginInfo {
    /// Exports `SKSEPlugin_Version` (AE-style plugin).
    Versioned {
        data: VersionData,
        has_query: bool,
        /// Link time from the PE header (Unix seconds).
        build_time: u32,
    },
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
    let (exports, sections, build_time) = match PeFile64::parse(data) {
        Ok(pe) => (
            export_names(pe.export_table()?),
            pe.section_table(),
            pe.nt_headers()
                .file_header
                .time_date_stamp
                .get(object::LittleEndian),
        ),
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
                build_time,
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

/// Finds installed SKSE runtimes among the files next to the game's program by their DLL
/// names (`skse64_1_6_1170.dll` → 1.6.1170).
pub fn installed_skse_runtimes(game_files: &[PathBuf]) -> Vec<RuntimeVersion> {
    let mut out: Vec<RuntimeVersion> = game_files
        .iter()
        .filter_map(|f| {
            let name = f.file_name()?.to_string_lossy().to_lowercase();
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

    #[test]
    fn finds_every_skse_generation_by_its_dll() {
        let found = |names: &[&str]| -> Vec<String> {
            let files: Vec<PathBuf> = names.iter().map(|n| Path::new("game").join(n)).collect();
            let runtimes = installed_skse_runtimes(&files);
            runtimes.iter().map(ToString::to_string).collect()
        };
        // SKSE 2.0.20 with the additional DLL that builds before 2.2 had.
        let old = [
            "skse64_1_5_97.dll",
            "skse64_loader.exe",
            "skse64_steam_loader.dll",
        ];
        assert_eq!(found(&old), ["1.5.97"]);
        assert_eq!(
            found(&[
                "skse64_1_7_104.dll",
                "SKSE64_1_6_640.dll",
                "skse64_1_6_353.dll"
            ]),
            ["1.6.353", "1.6.640", "1.7.104"]
        );
        assert_eq!(found(&["sksevr_1_4_15.dll"]), ["1.4.15"]);
    }

    const BEFORE_V5: u32 = 1_700_000_000;
    const AFTER_V5: u32 = 1_760_000_000;

    fn version_data(independence: u32, ex: u32, versions: &[RuntimeVersion]) -> VersionData {
        VersionData {
            data_version: 1,
            plugin_version: 1,
            name: "Test".into(),
            author: String::new(),
            support_email: String::new(),
            version_independence_ex: ex,
            version_independence: independence,
            compatible_versions: versions.to_vec(),
            se_version_required: 0,
        }
    }

    #[test]
    fn listed_versions() {
        let ae = RuntimeVersion::new(1, 6, 1170, 0);
        let old = RuntimeVersion::new(1, 6, 640, 0);
        let data = version_data(0, 0, &[old]);
        assert_eq!(data.check(BEFORE_V5, old), Ok(Support::Listed));
        assert_eq!(data.check(BEFORE_V5, ae), Err(Refusal::NotListed));
    }

    #[test]
    fn address_library_v5_needs_a_newer_build() {
        use independence::{ADDRESS_LIBRARY_POST_AE, SIGNATURES, STRUCTS_POST_629};
        let v6 = RuntimeVersion::new(1, 6, 1170, 0);
        let v7 = RuntimeVersion::new(1, 7, 104, 0);
        let flags = ADDRESS_LIBRARY_POST_AE | STRUCTS_POST_629;
        let data = version_data(flags, 0, &[]);
        assert_eq!(data.check(BEFORE_V5, v6), Ok(Support::Independent));
        assert_eq!(
            data.check(BEFORE_V5, v7),
            Err(Refusal::OldAddressLibraryFormat)
        );
        // SKSE lets newer builds without the flag, and link times that are no time, through;
        // that does not prove that they can read the format.
        let unproven = Ok(Support::UnprovenAddressLibraryFormat);
        assert_eq!(data.check(AFTER_V5, v7), unproven);
        assert_eq!(data.check(0, v7), unproven);
        assert_eq!(data.check(AFTER_V5, v6), Ok(Support::Independent));
        let flagged = version_data(flags, independence_ex::ADDRESS_LIBRARY_V5, &[]);
        assert_eq!(flagged.check(BEFORE_V5, v7), Ok(Support::Independent));
        let listed = version_data(flags, 0, &[v7]);
        assert_eq!(listed.check(BEFORE_V5, v7), Ok(Support::Listed));
        assert_eq!(listed.check(AFTER_V5, v7), Ok(Support::Independent));
        let signatures = version_data(SIGNATURES | STRUCTS_POST_629, 0, &[]);
        assert_eq!(signatures.check(BEFORE_V5, v7), Ok(Support::Independent));
    }

    #[test]
    fn struct_layout_and_unknown_flags() {
        let before = RuntimeVersion::new(1, 6, 353, 0);
        let after = RuntimeVersion::new(1, 6, 629, 0);
        let data = version_data(independence::SIGNATURES, 0, &[]);
        assert_eq!(data.check(BEFORE_V5, before), Ok(Support::Independent));
        assert_eq!(data.check(BEFORE_V5, after), Err(Refusal::OldStructLayout));
        let no_structs = version_data(
            independence::SIGNATURES,
            independence_ex::NO_STRUCT_USE,
            &[],
        );
        assert_eq!(no_structs.check(BEFORE_V5, after), Ok(Support::Independent));
        assert_eq!(
            version_data(1 << 3, 0, &[after]).check(BEFORE_V5, after),
            Err(Refusal::UnknownIndependence)
        );
    }
}
