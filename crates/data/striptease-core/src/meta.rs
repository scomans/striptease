//! Reader for `mods/<mod>/meta.ini`.
//!
//! Only the fields needed for lists and analysis are decoded. Large values such as
//! `nexusDescription` are skipped without unescaping them.

use std::fs;
use std::path::Path;

use serde::Serialize;

use crate::qtini::QtIni;
use crate::version;

/// Nexus mod/file pair from the `[installedFiles]` array.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledFile {
    pub mod_id: i64,
    pub file_id: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModMeta {
    pub game_name: String,
    /// Nexus mod id; `None` when missing or `0`.
    pub mod_id: Option<i64>,
    pub version: String,
    pub newest_version: String,
    pub ignored_version: String,
    pub categories: Vec<u32>,
    /// The `category` value as written (`0,` is MO2's "none"), `None` if the key is missing.
    /// Lets a change be undone without altering the file.
    pub category_raw: Option<String>,
    pub primary_category: Option<u32>,
    pub installation_file: String,
    pub repository: String,
    pub url: String,
    pub has_notes: bool,
    pub endorsed: Option<i64>,
    pub tracked: Option<i64>,
    pub installed_files: Vec<InstalledFile>,
    /// FOMOD choices stored by the FOMOD Plus plugin (`[Plugins] FOMOD%20Plus\fomod`,
    /// JSON; `{}` = installed with FOMOD, no choices kept).
    pub fomod_plus: Option<String>,
}

const FOMOD_PLUS_KEY: &str = "FOMOD%20Plus\\fomod";

const GENERAL_KEYS: &[&str] = &[
    "gameName",
    "modid",
    "version",
    "newestVersion",
    "ignoredVersion",
    "category",
    "installationFile",
    "repository",
    "url",
    "notes",
    "comments",
    "endorsed",
    "tracked",
];

impl ModMeta {
    /// Reads `meta.ini` from a mod folder. A missing file yields default metadata.
    pub fn read(mod_dir: &Path) -> std::io::Result<Self> {
        match fs::read(mod_dir.join("meta.ini")) {
            Ok(bytes) => Ok(Self::parse(&String::from_utf8_lossy(&bytes))),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(e),
        }
    }

    pub fn parse(text: &str) -> Self {
        let ini = QtIni::parse_filtered(text, |section, key| match section {
            "General" => GENERAL_KEYS.contains(&key),
            "installedFiles" => true,
            "Plugins" => key == FOMOD_PLUS_KEY,
            _ => false,
        });
        let get = |k: &str| ini.get("General", k).unwrap_or_default().to_string();
        let int = |k: &str| ini.get("General", k).and_then(|v| v.trim().parse().ok());

        // MO2 writes `category="11,4,"`: comma-separated, first entry is the primary one.
        let categories: Vec<u32> = ini
            .get("General", "category")
            .unwrap_or_default()
            .split(',')
            .filter_map(|c| c.trim().parse().ok())
            .filter(|&c| c > 0)
            .collect();

        let installed_files = ini
            .array("installedFiles")
            .into_iter()
            .filter_map(|e| {
                Some(InstalledFile {
                    mod_id: e.get("modid")?.parse().ok()?,
                    file_id: e.get("fileid")?.parse().ok()?,
                })
            })
            .collect();

        Self {
            game_name: get("gameName"),
            mod_id: int("modid").filter(|&id| id > 0),
            version: get("version"),
            newest_version: get("newestVersion"),
            ignored_version: get("ignoredVersion"),
            category_raw: ini.get("General", "category").map(str::to_string),
            primary_category: categories.first().copied(),
            categories,
            installation_file: get("installationFile"),
            repository: get("repository"),
            url: get("url"),
            has_notes: ["notes", "comments"]
                .iter()
                .any(|k| ini.get("General", k).is_some_and(|v| !v.trim().is_empty())),
            endorsed: int("endorsed"),
            tracked: int("tracked"),
            installed_files,
            fomod_plus: ini.get("Plugins", FOMOD_PLUS_KEY).map(str::to_string),
        }
    }

    /// True if Nexus reports a newer version that the user did not choose to ignore
    /// (compared as versions, see [`crate::version`]).
    pub fn update_available(&self) -> bool {
        self.newer_on_nexus() && !self.newest_ignored()
    }

    /// True if Nexus reports a newer version, but the user chose to ignore it.
    pub fn update_ignored(&self) -> bool {
        self.newer_on_nexus() && self.newest_ignored()
    }

    fn newer_on_nexus(&self) -> bool {
        version::is_newer(&self.newest_version, &self.version)
    }

    fn newest_ignored(&self) -> bool {
        // MO2 pads what it writes: Nexus's "1.2" is ignored as "1.2.0.0".
        self.shown_newest_version() == version::plain(&self.ignored_version)
            || version::compare(&self.newest_version, &self.ignored_version)
                == Some(std::cmp::Ordering::Equal)
    }

    /// The installed version for people and for Nexus. `version` itself keeps MO2's
    /// scheme letter ("f1.01"), which comparing needs.
    pub fn shown_version(&self) -> &str {
        version::plain(&self.version)
    }

    /// Like [`Self::shown_version`], for the newest version on Nexus.
    pub fn shown_newest_version(&self) -> &str {
        version::plain(&self.newest_version)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"[General]
gameName=SkyrimSE
modid=138716
version=1.0.0.0
newestVersion=1.1.0.0
category="11,4,"
installationFile=AI voice-138716-1-1736596953.zip
repository=Nexus
notes=
comments=
nexusDescription="[size=5]very long \"text\"[/size]\n<br />"
endorsed=0
color=@Variant(\0\0\0\x43\0\xff\xff\0\0\0\0\0\0\0\0)

[installedFiles]
size=1
1\modid=138716
1\fileid=581952
"#;

    #[test]
    fn parses_relevant_fields() {
        let m = ModMeta::parse(SAMPLE);
        assert_eq!(m.mod_id, Some(138716));
        assert_eq!(m.categories, vec![11, 4]);
        assert_eq!(m.primary_category, Some(11));
        assert_eq!(m.category_raw.as_deref(), Some("11,4,"));
        assert_eq!(m.installation_file, "AI voice-138716-1-1736596953.zip");
        assert!(!m.has_notes);
        assert!(m.update_available());
        assert_eq!(
            m.installed_files,
            vec![InstalledFile {
                mod_id: 138716,
                file_id: 581952
            }]
        );
    }

    #[test]
    fn mo2_scheme_letter_is_no_update() {
        let m = ModMeta::parse("[General]\nversion=f1.01\nnewestVersion=1.01\n");
        assert!(!m.update_available());
        assert_eq!(m.shown_version(), "1.01");

        let m =
            ModMeta::parse("[General]\nversion=f1.01\nnewestVersion=1.02\nignoredVersion=f1.02\n");
        assert!(!m.update_available());
        assert!(m.update_ignored());
    }

    #[test]
    fn mo2_pads_the_ignored_version() {
        let of = |newest: &str| {
            ModMeta::parse(&format!(
                "[General]\nversion=1.0.0.0\nnewestVersion={newest}\nignoredVersion=1.2.0.0\n"
            ))
        };
        assert!(of("1.2").update_ignored());
        assert!(!of("1.2").update_available());
        assert!(of("1.3").update_available());
    }

    #[test]
    fn reads_fomod_plus_choices() {
        let m = ModMeta::parse(
            "[General]\nmodid=1\n[Plugins]\nFOMOD%20Plus\\fomod=\"{\\\"steps\\\":[]}\"\nother\\x=1\n",
        );
        assert_eq!(m.fomod_plus.as_deref(), Some(r#"{"steps":[]}"#));
        assert_eq!(ModMeta::parse("[General]\nmodid=1\n").fomod_plus, None);
    }

    #[test]
    fn empty_meta_is_default() {
        let m = ModMeta::parse("");
        assert_eq!(m, ModMeta::default());
        assert!(!m.update_available());
    }
}
