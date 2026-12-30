//! The tools S.T.R.I.P.T.E.A.S.E. knows, what each can do and how far it can be
//! automated (PLAN Phase 7, table "Adapter").
//!
//! Automation levels (decided per tool):
//! - `builtin`: done by S.T.R.I.P.T.E.A.S.E. itself, no external program.
//! - `cli`: runs unattended from the command line; the result is evaluated afterwards.
//! - `assisted`: starts the program's window with prepared arguments (output folder,
//!   game mode, preselected plugins); the user clicks through it, the result is
//!   evaluated when it closes.
//! - `gui`: only starts the program; the result is still collected and evaluated.

use serde::Serialize;

use crate::lodlite;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Automation {
    Builtin,
    Cli,
    Assisted,
    Gui,
}

/// Kind of a parameter of an action.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ParamKind {
    /// One plugin file name of the load order.
    Plugin,
    /// Several plugin file names.
    Plugins,
    /// A mod name of the mod list.
    Mod,
    Text,
    Flag,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParamDef {
    pub id: &'static str,
    pub kind: ParamKind,
    pub required: bool,
    pub description: &'static str,
}

/// Where files a run writes end up (see `run::apply`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum OutputPolicy {
    /// New files go to the executable's output mod or the overwrite folder; changed
    /// files go back into the mod they came from (like MO2/usvfs does).
    Data,
    /// The program writes into its own output folder (outside `Data`); the folder
    /// becomes (or replaces the contents of) the mod `<output mod name>`.
    OutputFolder,
    /// The program keeps `<output mod name>` up to date itself: it reads its earlier output
    /// there and writes in place. It runs without the deployment, its output is read as
    /// progress, and the run cannot be reverted (the output can always be built again).
    OutputMod,
    /// Nothing is written through the overlay (built-in actions).
    None,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionDef {
    pub id: &'static str,
    pub title: &'static str,
    pub automation: Automation,
    pub description: &'static str,
    pub params: &'static [ParamDef],
    pub output: OutputPolicy,
    /// Name of the mod with the output (`OutputFolder` and `OutputMod` only).
    pub output_mod: Option<&'static str>,
    /// Plugins named in the parameters are modified in place; they are backed up before
    /// the run so the run can be reverted (also on Windows, where usvfs writes in place).
    pub modifies_targets: bool,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolDef {
    pub id: &'static str,
    pub name: &'static str,
    pub purpose: &'static str,
    /// Lower-case executable file names that identify the tool.
    #[serde(skip)]
    pub exe_names: &'static [&'static str],
    /// Best automation level of the tool's actions.
    pub automation: Automation,
    pub actions: &'static [ActionDef],
    /// What could and could not be automated, shown to the user and the AI.
    pub notes: &'static str,
    /// Where to get it (empty for built-in actions).
    pub url: &'static str,
}

const PLUGIN: ParamDef = ParamDef {
    id: "plugin",
    kind: ParamKind::Plugin,
    required: true,
    description: "Plugin file name, e.g. \"Dawnguard.esm\"",
};
const PLUGINS_OPT: ParamDef = ParamDef {
    id: "plugins",
    kind: ParamKind::Plugins,
    required: false,
    description: "Plugins to preselect (masters are added by the tool)",
};
const WITH_CONFLICTS: ParamDef = ParamDef {
    id: "withConflicts",
    kind: ParamKind::Flag,
    required: false,
    description: "Also load every plugin that changes the same records (real conflicts)",
};
const MOD: ParamDef = ParamDef {
    id: "mod",
    kind: ParamKind::Mod,
    required: true,
    description: "Mod name",
};

const fn gui_open(title: &'static str, description: &'static str) -> ActionDef {
    ActionDef {
        id: "open",
        title,
        automation: Automation::Gui,
        description,
        params: &[],
        output: OutputPolicy::Data,
        output_mod: None,
        modifies_targets: false,
    }
}

pub static TOOLS: &[ToolDef] = &[
    ToolDef {
        id: "xedit",
        url: "https://www.nexusmods.com/skyrimspecialedition/mods/164",
        name: "SSEEdit / xEdit",
        purpose: "Inspect and edit plugins, clean them (ITM/UDR), run scripts",
        exe_names: &[
            "sseedit.exe",
            "sseedit64.exe",
            "tes5vredit.exe",
            "tes5vredit64.exe",
            "xedit.exe",
            "xedit64.exe",
            "enderalseedit.exe",
            "enderalseedit64.exe",
        ],
        automation: Automation::Cli,
        actions: &[
            ActionDef {
                id: "open",
                title: "Open plugins",
                automation: Automation::Assisted,
                description: "Opens xEdit with the given plugins preselected (their masters load too). \
                    With withConflicts, every plugin that really changes the same records is added.",
                params: &[PLUGINS_OPT, WITH_CONFLICTS],
                output: OutputPolicy::Data,
                output_mod: None,
                modifies_targets: false,
            },
            ActionDef {
                id: "quickAutoClean",
                title: "Quick Auto Clean",
                automation: Automation::Cli,
                description: "Removes identical-to-master records and undeletes deleted references \
                    (xEdit -QAC -autoexit). The plugin is backed up first; the cleaned file goes \
                    back into its mod. Never clean the game's own masters without a reason.",
                params: &[PLUGIN],
                output: OutputPolicy::Data,
                output_mod: None,
                modifies_targets: true,
            },
            ActionDef {
                id: "script",
                title: "Run script",
                automation: Automation::Assisted,
                description: "Starts xEdit with -script:<file> on the given plugins. Most scripts \
                    ask questions in xEdit's window; the user answers them there.",
                params: &[
                    ParamDef {
                        id: "script",
                        kind: ParamKind::Text,
                        required: true,
                        description: "Script file name in xEdit's 'Edit Scripts' folder",
                    },
                    PLUGINS_OPT,
                ],
                output: OutputPolicy::Data,
                output_mod: None,
                modifies_targets: false,
            },
        ],
        notes: "QuickAutoClean runs unattended (-QAC -autoexit -autoload); the log is parsed for \
            removed ITMs, undeleted references and errors. Opening plugins preselects them \
            (-autoload skips the selection dialog). Scripts usually need answers in xEdit's window.",
    },
    ToolDef {
        id: "loot",
        url: "https://loot.github.io/",
        name: "LOOT",
        purpose: "Load order sorting and messages",
        exe_names: &["loot.exe"],
        automation: Automation::Builtin,
        actions: &[
            ActionDef {
                id: "sort",
                title: "Sort plugins (built in)",
                automation: Automation::Builtin,
                description: "Sorts the load order with libloot inside S.T.R.I.P.T.E.A.S.E. as a \
                    change set (MCP: propose_loot_rules / propose_change_set with lootSort).",
                params: &[],
                output: OutputPolicy::None,
                output_mod: None,
                modifies_targets: false,
            },
            gui_open(
                "Open LOOT",
                "Starts the external LOOT program (normally not needed).",
            ),
        ],
        notes: "Built in through libloot (masterlist, messages, dirty plugins, sorting, user rules); \
            the external program is never needed.",
    },
    ToolDef {
        id: "synthesis",
        url: "https://github.com/Mutagen-Modding/Synthesis",
        name: "Synthesis",
        purpose: "Mutagen patcher pipelines",
        exe_names: &["synthesis.exe", "synthesis.cli.exe"],
        automation: Automation::Cli,
        actions: &[
            ActionDef {
                id: "runPipeline",
                title: "Run pipeline",
                automation: Automation::Cli,
                description: "Runs a Synthesis profile without its window \
                    (Synthesis.CLI.exe run-pipeline). Synthesis.esp lands in the output mod or overwrite.",
                params: &[ParamDef {
                    id: "profile",
                    kind: ParamKind::Text,
                    required: false,
                    description: "Synthesis profile name (default: the one selected in Synthesis)",
                }],
                output: OutputPolicy::Data,
                output_mod: None,
                modifies_targets: false,
            },
            gui_open(
                "Open Synthesis",
                "Starts Synthesis' window to edit pipelines and run them.",
            ),
        ],
        notes: "run-pipeline of Synthesis.CLI.exe (next to Synthesis.exe) runs unattended; the patch \
            lands in the output mod or overwrite.",
    },
    ToolDef {
        id: "wryebash",
        url: "https://www.nexusmods.com/skyrimspecialedition/mods/6837",
        name: "Wrye Bash",
        purpose: "Bashed Patch (leveled lists, tags)",
        exe_names: &["wrye bash.exe", "wryebash.exe"],
        automation: Automation::Gui,
        actions: &[gui_open(
            "Open Wrye Bash",
            "Starts Wrye Bash; build the Bashed Patch there. The patch lands in the output mod \
             or overwrite and is reported afterwards.",
        )],
        notes: "Wrye Bash has no unattended mode for building the Bashed Patch; it is started and \
            its result is evaluated.",
    },
    ToolDef {
        id: "pandora",
        url: "https://www.nexusmods.com/skyrimspecialedition/search/?gsearch=Pandora%20Behaviour%20Engine",
        name: "Pandora Behaviour Engine+",
        purpose: "Animation and behavior generation",
        exe_names: &[
            "pandora behaviour engine+.exe",
            "pandora behaviour engine.exe",
            "pandora.exe",
        ],
        automation: Automation::Assisted,
        actions: &[
            gui_open(
                "Run Pandora",
                "Starts Pandora; press Launch there. Its output lands in the output mod or overwrite.",
            ),
            ActionDef {
                id: "generate",
                title: "Generate",
                automation: Automation::Cli,
                description: "Runs Pandora with the mods selected in its last run and closes it \
                    when done (--auto_run --auto_close; its window shows meanwhile). Output lands \
                    in the output mod or overwrite.",
                params: &[],
                output: OutputPolicy::Data,
                output_mod: None,
                modifies_targets: false,
            },
        ],
        notes: "Run with its window (choose mods, press Launch) or unattended with --auto_run \
            --auto_close, which uses the selection Pandora saved last time. The game folder and \
            Data are passed explicitly (--tesv, -o). Output is collected through the overlay.",
    },
    ToolDef {
        id: "nemesis",
        url: "https://www.nexusmods.com/skyrimspecialedition/mods/60033",
        name: "Nemesis Unlimited Behavior Engine",
        purpose: "Animation and behavior generation (older)",
        exe_names: &["nemesis unlimited behavior engine.exe"],
        automation: Automation::Gui,
        actions: &[gui_open(
            "Run Nemesis",
            "Starts Nemesis; update the engine and launch there. Output lands in the output mod or overwrite.",
        )],
        notes: "GUI only.",
    },
    ToolDef {
        id: "dyndolod",
        url: "https://www.nexusmods.com/skyrimspecialedition/mods/68518",
        name: "DynDOLOD",
        purpose: "Distant LOD for objects and trees",
        exe_names: &["dyndolodx64.exe", "dyndolod.exe"],
        automation: Automation::Assisted,
        actions: &[ActionDef {
            id: "generate",
            title: "Generate LOD",
            automation: Automation::Assisted,
            description: "Starts DynDOLOD with the game mode and an own output folder (-o:). The user \
                picks worldspaces and presses Medium/High; the output becomes the mod 'DynDOLOD Output'.",
            params: &[],
            output: OutputPolicy::OutputFolder,
            output_mod: Some("DynDOLOD Output"),
            modifies_targets: false,
        }],
        notes: "Worldspace and preset choices stay in DynDOLOD's window; output folder and game mode \
            are set on the command line.",
    },
    ToolDef {
        id: "texgen",
        url: "https://www.nexusmods.com/skyrimspecialedition/mods/68518",
        name: "TexGen",
        purpose: "Textures for DynDOLOD",
        exe_names: &["texgenx64.exe", "texgen.exe"],
        automation: Automation::Assisted,
        actions: &[ActionDef {
            id: "generate",
            title: "Generate textures",
            automation: Automation::Assisted,
            description: "Starts TexGen with its own output folder; the output becomes the mod 'TexGen Output'.",
            params: &[],
            output: OutputPolicy::OutputFolder,
            output_mod: Some("TexGen Output"),
            modifies_targets: false,
        }],
        notes: "Like DynDOLOD: choices in the window, output folder and game mode set by us.",
    },
    ToolDef {
        id: "xlodgen",
        url: "https://stepmodifications.org/forum/topic/13451-xlodgen-terrain-lod-beta-132-for-fnv-fo3-fo4-fo4vr-tes5-sse-tes5vr-enderal-enderalse/",
        name: "xLODGen",
        purpose: "Terrain LOD",
        exe_names: &["xlodgenx64.exe", "xlodgen.exe"],
        automation: Automation::Assisted,
        actions: &[ActionDef {
            id: "generate",
            title: "Generate terrain LOD",
            automation: Automation::Assisted,
            description: "Starts xLODGen in terrain LOD mode with its own output folder; the output \
                becomes the mod 'xLODGen Output'.",
            params: &[],
            output: OutputPolicy::OutputFolder,
            output_mod: Some("xLODGen Output"),
            modifies_targets: false,
        }],
        notes: "Like DynDOLOD: choices in the window, output folder and game mode set by us.",
    },
    ToolDef {
        id: lodlite::TOOL_ID,
        url: "https://github.com/YoucefNabil/lodlite/releases",
        name: "lodlite",
        purpose: "Distant LOD for objects, trees and terrain without plugins (alpha)",
        exe_names: &["lodlite_cli.exe"],
        automation: Automation::Cli,
        actions: &[ActionDef {
            id: "update",
            title: "Update LOD",
            automation: Automation::Cli,
            description: "Builds the LOD of every world whose plugins or files changed, straight into \
                the mod 'lodlite - Output'. The first build takes long (25 minutes for 1300 mods), \
                a run without changes seconds. The instance cannot be edited meanwhile. Cannot be \
                reverted; disable the output mod instead.",
            params: &[
                ParamDef {
                    id: "force",
                    kind: ParamKind::Flag,
                    required: false,
                    description: "Check every part again, also in worlds without changes",
                },
                ParamDef {
                    id: "mapLod",
                    kind: ParamKind::Flag,
                    required: false,
                    description: "Also build level 32 object LOD for 3D world map mods (not for paper maps)",
                },
                ParamDef {
                    id: "skipSeasons",
                    kind: ParamKind::Flag,
                    required: false,
                    description: "No seasonal LOD, even with Seasons of Skyrim installed",
                },
                ParamDef {
                    id: "excludeWorlds",
                    kind: ParamKind::Text,
                    required: false,
                    description: "Comma-separated editor ids of worlds to leave out",
                },
            ],
            output: OutputPolicy::OutputMod,
            output_mod: Some(lodlite::OUTPUT_MOD),
            modifies_targets: false,
        }],
        notes: "Replaces TexGen, DynDOLOD and xLODGen: do not use their output together with it. Its \
            SKSE plugin (lodlite.dll) is a separate mod. Not for Skyrim VR.",
    },
    ToolDef {
        id: "bodyslide",
        url: "https://www.nexusmods.com/skyrimspecialedition/mods/201",
        name: "BodySlide",
        purpose: "Build bodies and outfits",
        exe_names: &["bodyslide x64.exe", "bodyslide.exe"],
        automation: Automation::Cli,
        actions: &[
            ActionDef {
                id: "batchBuild",
                title: "Batch build",
                automation: Automation::Cli,
                description: "Builds the given groups with a preset (--groupbuild … --preset … \
                    [--trimorphs]). The meshes land in the output mod or overwrite.",
                params: &[
                    ParamDef {
                        id: "groups",
                        kind: ParamKind::Text,
                        required: true,
                        description: "Comma-separated BodySlide group names",
                    },
                    ParamDef {
                        id: "preset",
                        kind: ParamKind::Text,
                        required: true,
                        description: "Preset name",
                    },
                    ParamDef {
                        id: "morphs",
                        kind: ParamKind::Flag,
                        required: false,
                        description: "Build morphs (.tri) for RaceMenu",
                    },
                ],
                output: OutputPolicy::Data,
                output_mod: None,
                modifies_targets: false,
            },
            gui_open("Open BodySlide", "Starts BodySlide's window."),
        ],
        notes: "Batch builds run from the command line (--groupbuild, --preset, --targetdir, \
            --trimorphs); everything else in the window.",
    },
    ToolDef {
        id: "outfitstudio",
        url: "https://www.nexusmods.com/skyrimspecialedition/mods/201",
        name: "Outfit Studio",
        purpose: "Edit and convert outfits",
        exe_names: &["outfitstudio x64.exe", "outfitstudio.exe"],
        automation: Automation::Gui,
        actions: &[gui_open("Open Outfit Studio", "Starts Outfit Studio.")],
        notes: "GUI only.",
    },
    ToolDef {
        id: "zedit",
        url: "https://github.com/z-edit/zedit",
        name: "zEdit / zMerge",
        purpose: "Merge plugins",
        exe_names: &["zedit.exe"],
        automation: Automation::Gui,
        actions: &[gui_open(
            "Open zEdit",
            "Starts zEdit (zMerge is inside it). Merged plugins land in the output mod or overwrite.",
        )],
        notes: "GUI only. For new setups Synthesis patchers or ESL flagging are usually the better \
            choice than merging.",
    },
    ToolDef {
        id: "smash",
        url: "https://www.nexusmods.com/skyrimspecialedition/search/?gsearch=Mator%20Smash",
        name: "Mator Smash",
        purpose: "Conflict resolution patch",
        exe_names: &["matorsmash.exe", "mator smash.exe"],
        automation: Automation::Gui,
        actions: &[gui_open("Open Mator Smash", "Starts Mator Smash.")],
        notes: "GUI only and no longer maintained; Synthesis patchers are the modern alternative.",
    },
    ToolDef {
        id: "eslflag",
        url: "",
        name: "ESL flag (built in)",
        purpose: "Flag ESL-capable plugins as light (like ESLifier, without renumbering)",
        exe_names: &[],
        automation: Automation::Builtin,
        actions: &[ActionDef {
            id: "flag",
            title: "Flag as ESL",
            automation: Automation::Builtin,
            description: "Sets the light flag on a plugin whose own FormIDs already fit the ESL range. \
                The original is backed up; the run can be reverted. Plugins that need renumbering \
                (compaction) are refused.",
            params: &[PLUGIN],
            output: OutputPolicy::None,
            output_mod: None,
            modifies_targets: true,
        }],
        notes: "Built in. Compacting FormIDs is not done (it breaks saves and dependent plugins).",
    },
    ToolDef {
        id: "autobsa",
        url: "",
        name: "Auto BSA (built in)",
        purpose: "Pack a mod's loose files into BSA archives",
        exe_names: &[],
        automation: Automation::Builtin,
        actions: &[ActionDef {
            id: "pack",
            title: "Pack into BSA",
            automation: Automation::Builtin,
            description: "Packs the loose files of a mod with a plugin into '<plugin>.bsa' (and \
                '<plugin> - Textures.bsa'). Loose files move to the run's backup, so the run can be \
                reverted. Refused when the mod's loose files win file conflicts (a BSA would lose them).",
            params: &[MOD],
            output: OutputPolicy::None,
            output_mod: None,
            modifies_targets: false,
        }],
        notes: "Built in. Archives are written uncompressed (SSE format 105).",
    },
];

/// Tools that are distributed as mods (their program lives inside `Data`): their archives
/// are installed like any other mod, not into the tools folder.
pub const INSTALLED_AS_MOD: &[&str] = &["bodyslide", "outfitstudio", "pandora", "nemesis"];

/// Tools whose archive can be downloaded from Nexus (Skyrim Special Edition mod ids). The
/// newest main file is taken; DynDOLOD's archive also holds TexGen.
pub const NEXUS_TOOLS: &[(&str, i64)] = &[("xedit", 164), ("dyndolod", 68518), ("texgen", 68518)];

/// A Nexus mod a tool needs next to it (installed as a normal mod).
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceDef {
    pub tool: &'static str,
    pub name: &'static str,
    /// Skyrim Special Edition mod id.
    pub mod_id: i64,
    /// Without it the tool does not work (otherwise: recommended).
    pub required: bool,
    pub hint: &'static str,
}

pub static RESOURCES: &[ResourceDef] = &[
    ResourceDef {
        tool: "dyndolod",
        name: "DynDOLOD Resources SE",
        mod_id: 52897,
        required: true,
        hint: "Meshes and textures DynDOLOD builds its LOD from",
    },
    ResourceDef {
        tool: "dyndolod",
        name: "DynDOLOD DLL NG and Scripts",
        mod_id: 97720,
        required: false,
        hint: "SKSE plugin for dynamic LOD (large references, glow and moving LOD)",
    },
    ResourceDef {
        tool: "xlodgen",
        name: "xLODGen Resource - SSE Terrain Tamriel",
        mod_id: 54680,
        required: false,
        hint: "Better terrain LOD textures and meshes for xLODGen",
    },
];

pub fn tool(id: &str) -> Option<&'static ToolDef> {
    TOOLS.iter().find(|t| t.id == id)
}

impl ToolDef {
    pub fn action(&self, id: &str) -> Option<&'static ActionDef> {
        self.actions.iter().find(|a| a.id == id)
    }
}

/// The tool an executable file belongs to (by its file name).
pub fn tool_for_exe(file_name: &str) -> Option<&'static ToolDef> {
    let lower = file_name.to_lowercase();
    TOOLS.iter().find(|t| t.exe_names.contains(&lower.as_str()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_unique_and_exes_lower_case() {
        let mut ids: Vec<_> = TOOLS.iter().map(|t| t.id).collect();
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), TOOLS.len());
        for t in TOOLS {
            assert!(!t.actions.is_empty(), "{}", t.id);
            for e in t.exe_names {
                assert_eq!(*e, e.to_lowercase());
            }
            for a in t.actions {
                assert_eq!(
                    matches!(
                        a.output,
                        OutputPolicy::OutputFolder | OutputPolicy::OutputMod
                    ),
                    a.output_mod.is_some()
                );
            }
        }
        assert_eq!(tool_for_exe("SSEEdit64.exe").unwrap().id, "xedit");
        assert_eq!(tool_for_exe("BodySlide x64.exe").unwrap().id, "bodyslide");
        assert!(tool_for_exe("SkyrimSE.exe").is_none());
    }
}
