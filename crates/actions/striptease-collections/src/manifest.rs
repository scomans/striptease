//! `collection.json`, the manifest in a collection's archive (Vortex' `ICollection`).
//! Fields may be missing or `null`; unknown ones are ignored.

use std::collections::HashSet;

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

use crate::CollectionError;

fn or_default<'de, D: Deserializer<'de>, T: Default + Deserialize<'de>>(
    d: D,
) -> Result<T, D::Error> {
    Ok(Option::<T>::deserialize(d)?.unwrap_or_default())
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Info {
    #[serde(deserialize_with = "or_default")]
    pub author: String,
    #[serde(deserialize_with = "or_default")]
    pub name: String,
    #[serde(deserialize_with = "or_default")]
    pub install_instructions: String,
    #[serde(deserialize_with = "or_default")]
    pub domain_name: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SourceKind {
    Nexus,
    /// Part of the collection's own archive.
    Bundle,
    /// A direct download address.
    Direct,
    /// A web page to download from.
    Browse,
    #[default]
    #[serde(other)]
    Manual,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Source {
    #[serde(rename = "type")]
    pub kind: SourceKind,
    #[serde(deserialize_with = "or_default")]
    pub url: String,
    #[serde(deserialize_with = "or_default")]
    pub instructions: String,
    #[serde(deserialize_with = "or_default")]
    pub mod_id: i64,
    #[serde(deserialize_with = "or_default")]
    pub file_id: i64,
    #[serde(deserialize_with = "or_default")]
    pub md5: String,
    #[serde(deserialize_with = "or_default")]
    pub file_size: u64,
    #[serde(deserialize_with = "or_default")]
    pub logical_filename: String,
    #[serde(deserialize_with = "or_default")]
    pub file_expression: String,
    #[serde(deserialize_with = "or_default")]
    pub tag: String,
}

/// A file of the curator's installed mod and the content it has.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct FileHash {
    #[serde(deserialize_with = "or_default")]
    pub path: String,
    #[serde(deserialize_with = "or_default")]
    pub md5: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Details {
    /// Vortex' mod type: which folder the mod is deployed to.
    #[serde(rename = "type", deserialize_with = "or_default")]
    kind: String,
}

/// One mod of the collection.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Member {
    #[serde(deserialize_with = "or_default")]
    pub name: String,
    #[serde(deserialize_with = "or_default")]
    pub version: String,
    #[serde(deserialize_with = "or_default")]
    pub optional: bool,
    #[serde(deserialize_with = "or_default")]
    pub domain_name: String,
    #[serde(deserialize_with = "or_default")]
    pub source: Source,
    /// The exact files to install, when the curator chose that.
    #[serde(deserialize_with = "or_default")]
    pub hashes: Vec<FileHash>,
    /// Installer choices, as Vortex' FOMOD installer stores them.
    #[serde(deserialize_with = "or_default")]
    pub choices: Value,
    /// File → CRC-32 (hex) of the unpatched file.
    #[serde(deserialize_with = "or_default")]
    pub patches: std::collections::BTreeMap<String, String>,
    #[serde(deserialize_with = "or_default")]
    pub instructions: String,
    /// Mods of a later phase are installed after all of the earlier ones.
    #[serde(deserialize_with = "or_default")]
    pub phase: i64,
    #[serde(deserialize_with = "or_default")]
    pub details: Details,
    /// Files Vortex does not deploy from this mod, so that another one provides them:
    /// absolute paths on the curator's computer.
    #[serde(deserialize_with = "or_default")]
    pub file_overrides: Vec<String>,
}

impl Member {
    /// Do its files belong next to the game's executable instead of into `Data`?
    pub fn for_game_folder(&self) -> bool {
        ["dinput", "enb"].contains(&self.details.kind.as_str())
    }

    /// The paths a file of `file_overrides` can have in a mod, the likeliest first: the part
    /// below a `Data` folder, or for the game's own folder any end of the path below `Root/`.
    pub fn override_paths(&self, file: &str) -> Vec<String> {
        let file = file.replace('\\', "/");
        let parts: Vec<&str> = file.split('/').filter(|p| !p.is_empty()).collect();
        let ends = |i: usize| parts[i..].join("/");
        let absolute = file.starts_with('/') || parts.first().is_some_and(|p| p.ends_with(':'));
        let mut out: Vec<String> = (1..parts.len())
            .rev()
            .filter(|&i| parts[i - 1].eq_ignore_ascii_case("data"))
            .map(ends)
            .collect();
        if !absolute && !parts.is_empty() {
            out.push(ends(0));
        }
        if self.for_game_folder() {
            let first = usize::from(absolute);
            out.extend((first..parts.len()).map(|i| format!("Root/{}", ends(i))));
        }
        out
    }

    /// Is it installed the same way (choices, exact files, patches)?
    pub(crate) fn same_setup(&self, other: &Member) -> bool {
        self.choices == other.choices
            && self.hashes == other.hashes
            && self.patches == other.patches
            && self.details == other.details
    }

    /// Is it the same file?
    pub(crate) fn same_file(&self, other: &Member) -> bool {
        let (a, b) = (&self.source, &other.source);
        a.kind == b.kind
            && match a.kind {
                SourceKind::Nexus => (a.mod_id, a.file_id) == (b.mod_id, b.file_id),
                // Bundled files have no checksum; the size is all there is to compare.
                SourceKind::Bundle => {
                    a.file_expression == b.file_expression
                        && a.file_size == b.file_size
                        && self.version == other.version
                }
                _ => a.md5 == b.md5 && a.url == b.url && self.version == other.version,
            }
    }
}

/// Which mod a rule means.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Reference {
    #[serde(deserialize_with = "or_default")]
    pub tag: String,
    #[serde(rename = "fileMD5", deserialize_with = "or_default")]
    pub file_md5: String,
    #[serde(deserialize_with = "or_default")]
    pub logical_file_name: String,
    #[serde(deserialize_with = "or_default")]
    pub file_expression: String,
    #[serde(deserialize_with = "or_default")]
    pub version_match: String,
    #[serde(deserialize_with = "or_default")]
    pub repo: Repo,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Repo {
    /// Ids are strings here, unlike in [`Source`].
    #[serde(deserialize_with = "or_default")]
    pub mod_id: String,
    #[serde(deserialize_with = "or_default")]
    pub file_id: String,
}

/// `source` loads before or after `reference`; other types do not affect the order.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct ModRule {
    #[serde(deserialize_with = "or_default")]
    pub source: Reference,
    #[serde(rename = "type", deserialize_with = "or_default")]
    pub kind: String,
    #[serde(deserialize_with = "or_default")]
    pub reference: Reference,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Plugin {
    #[serde(deserialize_with = "or_default")]
    pub name: String,
    pub enabled: Option<bool>,
}

/// A plugin, the plugins it loads after and its LOOT group.
pub type LootRule = (String, Vec<String>, Option<String>);

/// A LOOT rule of the curator.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct PluginRule {
    #[serde(deserialize_with = "or_default")]
    name: String,
    #[serde(deserialize_with = "or_default")]
    group: String,
    /// Names, or objects with a `name`.
    #[serde(deserialize_with = "or_default")]
    after: Vec<Value>,
}

impl PluginRule {
    fn is_for(&self, plugins: &HashSet<String>) -> bool {
        plugins.contains(&self.name.to_lowercase())
    }

    /// The rule without a group LOOT does not have; `None` if nothing is left of it.
    fn usable(
        &self,
        groups: &HashSet<String>,
        left_out: &mut Vec<(String, String)>,
    ) -> Option<LootRule> {
        let group = Some(self.group.clone()).filter(|g| groups.contains(g));
        if group.is_none() && !self.group.is_empty() {
            let why = format!("LOOT has no group \"{}\"", self.group);
            left_out.push((self.name.clone(), why));
        }
        let after = self.after();
        (group.is_some() || !after.is_empty()).then(|| (self.name.clone(), after, group))
    }

    fn after(&self) -> Vec<String> {
        self.after
            .iter()
            .filter_map(|v| v.as_str().or_else(|| v["name"].as_str()))
            .map(str::to_string)
            .collect()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct PluginRules {
    #[serde(deserialize_with = "or_default")]
    plugins: Vec<PluginRule>,
}

impl PluginRules {
    pub fn is_empty(&self) -> bool {
        self.plugins.is_empty()
    }

    /// The rules that say something about the plugins that are here (`plugins`: lowercase
    /// names). A group LOOT does not have is left out and noted with its plugin.
    pub fn usable(
        &self,
        plugins: &HashSet<String>,
        groups: &HashSet<String>,
        left_out: &mut Vec<(String, String)>,
    ) -> Vec<LootRule> {
        let here = self.plugins.iter().filter(|r| r.is_for(plugins));
        here.filter_map(|r| r.usable(groups, left_out)).collect()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Manifest {
    #[serde(deserialize_with = "or_default")]
    pub info: Info,
    #[serde(deserialize_with = "or_default")]
    pub mods: Vec<Member>,
    #[serde(deserialize_with = "or_default")]
    pub mod_rules: Vec<ModRule>,
    /// The curator's load order.
    #[serde(deserialize_with = "or_default")]
    pub plugins: Vec<Plugin>,
    #[serde(deserialize_with = "or_default")]
    pub plugin_rules: PluginRules,
}

impl Manifest {
    pub fn parse(json: &[u8]) -> Result<Self, CollectionError> {
        let json = json.strip_prefix(b"\xef\xbb\xbf").unwrap_or(json);
        Ok(serde_json::from_slice(json)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_paths_of_overrides() {
        let mut m = Member::default();
        let abs = r"C:\Data\Skyrim\data\textures\a.dds";
        assert_eq!(
            m.override_paths(abs),
            ["textures/a.dds", "Skyrim/data/textures/a.dds"]
        );
        assert_eq!(m.override_paths("/games/sse/Data/x.esp"), ["x.esp"]);
        assert!(m.override_paths(r"C:\Games\d3d11.dll").is_empty());
        assert!(m.override_paths("").is_empty());
        m.details.kind = "enb".into();
        assert_eq!(
            m.override_paths(r"C:\Games\d3d11.dll"),
            ["Root/Games/d3d11.dll", "Root/d3d11.dll"]
        );
    }

    #[test]
    fn reads_missing_null_and_unknown_fields() {
        let m = Manifest::parse(
            br#"{"info":{"name":"C","author":null,"gameVersions":["1"]},
            "mods":[{"name":"A","version":"1","optional":false,"hashes":null,
              "source":{"type":"nexus","modId":1,"fileId":2,"updatePolicy":"exact"},
              "patches":{"a.esp":"0011AABB"},"phase":null},
              {"name":"B","source":{"type":"something new"}}],
            "modRules":[{"type":"after","source":{"tag":"x"},"reference":{"fileMD5":"abc","repo":{"modId":"1","fileId":"2"}}}],
            "pluginRules":{"plugins":[{"name":"a.esp","after":["b.esp",{"name":"c.esp"}]}],"groups":[]}}"#,
        )
        .unwrap();
        assert_eq!(m.info.name, "C");
        assert_eq!(m.mods[0].source.kind, SourceKind::Nexus);
        assert_eq!(m.mods[0].patches["a.esp"], "0011AABB");
        assert_eq!(m.mods[1].source.kind, SourceKind::Manual);
        assert_eq!(m.mod_rules[0].reference.file_md5, "abc");
        assert_eq!(m.mod_rules[0].reference.repo.file_id, "2");
        assert_eq!(m.plugin_rules.plugins[0].after(), ["b.esp", "c.esp"]);
        // What is stored with an installed collection reads back the same.
        let again = Manifest::parse(&serde_json::to_vec(&m).unwrap()).unwrap();
        assert_eq!(m, again);
    }
}
