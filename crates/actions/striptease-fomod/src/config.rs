//! The FOMOD model (`fomod/ModuleConfig.xml`, schema 5.0 and the older, compatible
//! variants) and `fomod/info.xml`.
//!
//! Lists are stored in display order: `order="Ascending"` (the schema's default for
//! groups and plugins) and `"Descending"` are applied while parsing, so indices used
//! by the UI and in recorded choices always mean "as shown".

use serde::Serialize;

use crate::FomodError;
use crate::xml::{self, Element};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
pub enum PluginType {
    Required,
    Recommended,
    Optional,
    CouldBeUsable,
    NotUsable,
}

impl PluginType {
    fn parse(s: &str) -> Self {
        match s.trim().to_lowercase().as_str() {
            "required" => Self::Required,
            "recommended" => Self::Recommended,
            "notusable" => Self::NotUsable,
            "couldbeusable" => Self::CouldBeUsable,
            _ => Self::Optional,
        }
    }

    pub fn usable(self) -> bool {
        self != Self::NotUsable
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum GroupKind {
    SelectExactlyOne,
    SelectAtMostOne,
    SelectAtLeastOne,
    SelectAll,
    SelectAny,
}

impl GroupKind {
    fn parse(s: &str) -> Self {
        match s.trim().to_lowercase().as_str() {
            "selectexactlyone" => Self::SelectExactlyOne,
            "selectatmostone" => Self::SelectAtMostOne,
            "selectatleastone" => Self::SelectAtLeastOne,
            "selectall" => Self::SelectAll,
            _ => Self::SelectAny,
        }
    }

    /// At most one plugin can be selected (radio buttons).
    pub fn single(self) -> bool {
        matches!(self, Self::SelectExactlyOne | Self::SelectAtMostOne)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum FileState {
    Active,
    Inactive,
    Missing,
}

impl FileState {
    fn parse(s: &str) -> Self {
        match s.trim().to_lowercase().as_str() {
            "active" => Self::Active,
            "inactive" => Self::Inactive,
            _ => Self::Missing,
        }
    }
}

/// A condition (`<dependencies>`, `<visible>`, `<moduleDependencies>`).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub enum Condition {
    All(Vec<Condition>),
    Any(Vec<Condition>),
    /// `<fileDependency file="…" state="…"/>`; path with `/`, as written.
    File {
        path: String,
        state: FileState,
    },
    /// `<flagDependency flag="…" value="…"/>`.
    Flag {
        name: String,
        value: String,
    },
    /// `<gameDependency version="…"/>`: the game is at least this version.
    Game {
        version: String,
    },
    /// Dependencies on the installer or a script extender version (always true).
    Always,
}

/// `<file>` or `<folder>` to install.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileItem {
    /// Path in the archive, relative to the FOMOD root, with `/`.
    pub source: String,
    /// Path in the mod, with `/` (`""` = the mod's root for folders).
    pub destination: String,
    pub folder: bool,
    pub priority: i32,
    pub always_install: bool,
    pub install_if_usable: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub enum TypeDescriptor {
    Fixed(PluginType),
    /// The first pattern whose condition holds decides; otherwise the default.
    Dynamic {
        default: PluginType,
        patterns: Vec<(Condition, PluginType)>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plugin {
    pub name: String,
    pub description: String,
    /// Image path in the archive (relative to the FOMOD root, `/`).
    pub image: Option<String>,
    pub files: Vec<FileItem>,
    /// Condition flags set when the plugin is selected (name, value).
    pub flags: Vec<(String, String)>,
    pub type_descriptor: TypeDescriptor,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Group {
    pub name: String,
    pub kind: GroupKind,
    pub plugins: Vec<Plugin>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Step {
    pub name: String,
    pub visible: Option<Condition>,
    pub groups: Vec<Group>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConditionalInstall {
    pub condition: Condition,
    pub files: Vec<FileItem>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleConfig {
    pub name: String,
    pub image: Option<String>,
    pub dependencies: Option<Condition>,
    pub required_files: Vec<FileItem>,
    pub steps: Vec<Step>,
    pub conditional: Vec<ConditionalInstall>,
    /// `xxh3:` hash of the raw file (identifies the installer version).
    pub hash: String,
}

/// `fomod/info.xml`.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub name: String,
    pub author: String,
    pub version: String,
    pub website: String,
    pub description: String,
}

/// Normalizes an archive path: `/` separators, no leading `./` or `/`, no trailing `/`.
pub fn norm_path(p: &str) -> String {
    let p = p.replace('\\', "/");
    let mut parts: Vec<&str> = Vec::new();
    for c in p.split('/') {
        match c {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            c => parts.push(c),
        }
    }
    parts.join("/")
}

fn text(el: Option<&Element>) -> String {
    el.map(|e| e.text.trim().to_string()).unwrap_or_default()
}

fn order_of(el: Option<&Element>) -> &str {
    el.and_then(|e| e.attr("order")).unwrap_or("Ascending")
}

/// Sorts by name for `Ascending`/`Descending`; `Explicit` keeps the file's order.
fn apply_order<T>(items: &mut [T], order: &str, name: impl Fn(&T) -> &str) {
    match order.trim().to_lowercase().as_str() {
        "explicit" => {}
        "descending" => items.sort_by(|a, b| natural(name(b), name(a))),
        _ => items.sort_by(|a, b| natural(name(a), name(b))),
    }
}

/// Case-insensitive comparison with numbers compared by value ("2" < "10").
fn natural(a: &str, b: &str) -> std::cmp::Ordering {
    let (mut a, mut b) = (a.chars().peekable(), b.chars().peekable());
    loop {
        match (a.peek().copied(), b.peek().copied()) {
            (None, None) => return std::cmp::Ordering::Equal,
            (None, _) => return std::cmp::Ordering::Less,
            (_, None) => return std::cmp::Ordering::Greater,
            (Some(x), Some(y)) if x.is_ascii_digit() && y.is_ascii_digit() => {
                let mut na = String::new();
                while let Some(c) = a.peek().copied().filter(char::is_ascii_digit) {
                    na.push(c);
                    a.next();
                }
                let mut nb = String::new();
                while let Some(c) = b.peek().copied().filter(char::is_ascii_digit) {
                    nb.push(c);
                    b.next();
                }
                let (ta, tb) = (na.trim_start_matches('0'), nb.trim_start_matches('0'));
                let o = ta.len().cmp(&tb.len()).then_with(|| ta.cmp(tb));
                if o != std::cmp::Ordering::Equal {
                    return o;
                }
            }
            (Some(x), Some(y)) => {
                let o = x.to_lowercase().cmp(y.to_lowercase());
                if o != std::cmp::Ordering::Equal {
                    return o;
                }
                a.next();
                b.next();
            }
        }
    }
}

fn condition(el: &Element) -> Condition {
    let any = el
        .attr("operator")
        .is_some_and(|o| o.trim().eq_ignore_ascii_case("or"));
    let parts: Vec<Condition> = el
        .children
        .iter()
        .filter_map(|c| match c.name.as_str() {
            "filedependency" => Some(Condition::File {
                path: norm_path(c.attr("file").unwrap_or_default()),
                state: FileState::parse(c.attr("state").unwrap_or("Active")),
            }),
            "flagdependency" => Some(Condition::Flag {
                name: c.attr("flag").unwrap_or_default().to_string(),
                value: c.attr("value").unwrap_or_default().to_string(),
            }),
            "gamedependency" => Some(Condition::Game {
                version: c.attr("version").unwrap_or_default().to_string(),
            }),
            "fommdependency"
            | "fosedependency"
            | "nvsedependency"
            | "skse"
            | "scriptextenderdependency" => Some(Condition::Always),
            "dependencies" => Some(condition(c)),
            _ => None,
        })
        .collect();
    if any {
        Condition::Any(parts)
    } else {
        Condition::All(parts)
    }
}

fn files(el: Option<&Element>) -> Vec<FileItem> {
    let Some(el) = el else {
        return Vec::new();
    };
    el.children
        .iter()
        .filter(|c| c.name == "file" || c.name == "folder")
        .map(|c| {
            let source = norm_path(c.attr("source").unwrap_or_default());
            let folder = c.name == "folder";
            // A missing destination means "same as the source"; an empty one is the
            // mod's root (folders) or the file's name at the root (files).
            let destination = match c.attr("destination") {
                None => source.clone(),
                Some(d) => {
                    let d = norm_path(d);
                    if d.is_empty() && !folder {
                        source.rsplit('/').next().unwrap_or_default().to_string()
                    } else {
                        d
                    }
                }
            };
            let flag = |k: &str| {
                c.attr(k)
                    .is_some_and(|v| v.trim().eq_ignore_ascii_case("true"))
            };
            FileItem {
                source,
                destination,
                folder,
                priority: c
                    .attr("priority")
                    .and_then(|p| p.trim().parse().ok())
                    .unwrap_or(0),
                always_install: flag("alwaysinstall"),
                install_if_usable: flag("installifusable"),
            }
        })
        .collect()
}

fn type_descriptor(el: Option<&Element>) -> TypeDescriptor {
    let Some(el) = el else {
        return TypeDescriptor::Fixed(PluginType::Optional);
    };
    if let Some(dt) = el.child("dependencytype") {
        let default = PluginType::parse(
            dt.child("defaulttype")
                .and_then(|d| d.attr("name"))
                .unwrap_or("Optional"),
        );
        let patterns = dt
            .child("patterns")
            .map(|ps| {
                ps.children_named("pattern")
                    .filter_map(|p| {
                        let cond = condition(p.child("dependencies")?);
                        let t = PluginType::parse(p.child("type")?.attr("name")?);
                        Some((cond, t))
                    })
                    .collect()
            })
            .unwrap_or_default();
        return TypeDescriptor::Dynamic { default, patterns };
    }
    TypeDescriptor::Fixed(PluginType::parse(
        el.child("type")
            .and_then(|t| t.attr("name"))
            .unwrap_or("Optional"),
    ))
}

fn plugin(el: &Element) -> Plugin {
    Plugin {
        name: el.attr("name").unwrap_or_default().trim().to_string(),
        description: text(el.child("description")),
        image: el
            .child("image")
            .and_then(|i| i.attr("path"))
            .map(norm_path)
            .filter(|p| !p.is_empty()),
        files: files(el.child("files")),
        flags: el
            .child("conditionflags")
            .map(|f| {
                f.children_named("flag")
                    .map(|x| {
                        (
                            x.attr("name").unwrap_or_default().to_string(),
                            x.text.trim().to_string(),
                        )
                    })
                    .collect()
            })
            .unwrap_or_default(),
        type_descriptor: type_descriptor(el.child("typedescriptor")),
    }
}

fn group(el: &Element) -> Group {
    let plugins_el = el.child("plugins");
    let mut plugins: Vec<Plugin> = plugins_el
        .map(|p| p.children_named("plugin").map(plugin).collect())
        .unwrap_or_default();
    apply_order(&mut plugins, order_of(plugins_el), |p| &p.name);
    Group {
        name: el.attr("name").unwrap_or_default().trim().to_string(),
        kind: GroupKind::parse(el.attr("type").unwrap_or("SelectAny")),
        plugins,
    }
}

fn step(el: &Element) -> Step {
    // `<visible>` holds the conditions directly (schema 5) or a `<dependencies>`
    // element (older files); both parse to the same condition.
    let visible = el.child("visible").map(|v| match v.children.as_slice() {
        [only] if only.name == "dependencies" => condition(only),
        _ => condition(v),
    });
    let groups_el = el.child("optionalfilegroups");
    let mut groups: Vec<Group> = groups_el
        .map(|g| g.children_named("group").map(group).collect())
        .unwrap_or_default();
    apply_order(&mut groups, order_of(groups_el), |g| &g.name);
    Step {
        name: el.attr("name").unwrap_or_default().trim().to_string(),
        visible,
        groups,
    }
}

/// Short content hash used to recognise an installer version.
pub fn hash(bytes: &[u8]) -> String {
    format!("xxh3:{:016x}", xxhash_rust::xxh3::xxh3_64(bytes))
}

impl ModuleConfig {
    /// Parses `ModuleConfig.xml` (raw bytes in any of the encodings FOMODs use).
    pub fn parse(bytes: &[u8]) -> Result<Self, FomodError> {
        let root = xml::parse(&xml::decode(bytes))?;
        if root.name != "config" {
            return Err(FomodError::NotFomod(root.name));
        }
        let steps_el = root.child("installsteps");
        let mut steps: Vec<Step> = steps_el
            .map(|s| s.children_named("installstep").map(step).collect())
            .unwrap_or_default();
        apply_order(&mut steps, order_of(steps_el), |s| &s.name);
        let conditional = root
            .child("conditionalfileinstalls")
            .and_then(|c| c.child("patterns"))
            .map(|ps| {
                ps.children_named("pattern")
                    .map(|p| ConditionalInstall {
                        condition: p
                            .child("dependencies")
                            .map_or(Condition::All(Vec::new()), condition),
                        files: files(p.child("files")),
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(ModuleConfig {
            name: text(root.child("modulename")),
            image: root
                .child("moduleimage")
                .and_then(|i| i.attr("path"))
                .map(norm_path)
                .filter(|p| !p.is_empty()),
            dependencies: root.child("moduledependencies").map(condition),
            required_files: files(root.child("requiredinstallfiles")),
            steps,
            conditional,
            hash: hash(bytes),
        })
    }

    pub fn group(&self, step: usize, group: usize) -> Option<&Group> {
        self.steps.get(step)?.groups.get(group)
    }
}

impl Info {
    pub fn parse(bytes: &[u8]) -> Result<Self, FomodError> {
        let root = xml::parse(&xml::decode(bytes))?;
        let t = |n: &str| text(root.child(n));
        Ok(Info {
            name: t("name"),
            author: t("author"),
            version: t("version"),
            website: t("website"),
            description: t("description"),
        })
    }
}
