//! Command lines for tool actions.
//!
//! Tools run inside the deployment (overlay on Linux, usvfs on Windows), so `Data` is the
//! game's own `Data` path. On Linux every tool is a Windows program run through Wine or
//! Proton: paths in arguments are given as `Z:\…` paths.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::catalog::{ActionDef, OutputPolicy};
use crate::detect::DetectedTool;
use crate::{Error, Params, lodlite};

/// Game edition, for tools that need a mode switch.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Game {
    SkyrimSE,
    SkyrimVR,
}

/// Facts the command lines depend on.
#[derive(Debug, Clone)]
pub struct Context {
    pub game: Game,
    /// The game's `Data` folder (the overlay's mount point on Linux).
    pub data_dir: PathBuf,
    /// Where tools with an output of their own write: the run's output folder
    /// (`OutputFolder`) or the output mod's folder (`OutputMod`).
    pub output_dir: PathBuf,
    /// The folders for tools that read the instance themselves.
    pub setup: lodlite::Setup,
    /// Arguments are Windows paths of a Wine prefix (Linux).
    pub wine_paths: bool,
}

impl Context {
    /// A path as the tool sees it.
    pub fn tool_path(&self, p: &Path) -> String {
        if self.wine_paths {
            to_wine_path(p)
        } else {
            p.to_string_lossy().into_owned()
        }
    }
}

/// `/a/b` → `Z:\a\b` (Wine maps `Z:` to `/`).
pub fn to_wine_path(p: &Path) -> String {
    let s = p.to_string_lossy();
    if s.starts_with('/') {
        format!("Z:{}", s.replace('/', "\\"))
    } else {
        s.replace('/', "\\")
    }
}

/// What to start.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Invocation {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
    pub steam_app_id: Option<u32>,
    /// Runs inside the deployment (virtual `Data`); otherwise only in the game's prefix.
    #[serde(default = "deployed_by_default")]
    pub deployed: bool,
}

/// Records of older runs do not say it: all of them were.
fn deployed_by_default() -> bool {
    true
}

/// Splits an MO2 argument string (double quotes group, no escapes).
pub fn split_args(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quoted = false;
    let mut any = false;
    for c in s.chars() {
        if c == '"' {
            quoted = !quoted;
            any = true;
        } else if c.is_whitespace() && !quoted {
            if any || !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
            any = false;
        } else {
            cur.push(c);
        }
    }
    if any || !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// Configured xEdit arguments that choose a mode of their own; they would clash with ours.
fn is_xedit_mode_arg(a: &str) -> bool {
    let l = a.to_ascii_lowercase();
    let l = l.trim_start_matches('-');
    [
        "qac",
        "quickautoclean",
        "quickclean",
        "quickshowconflicts",
        "veryquickshowconflicts",
        "qsc",
        "vqsc",
        "autoexit",
        "autoload",
        "script",
    ]
    .iter()
    .any(|m| l == *m || l.starts_with(&format!("{m}:")))
}

fn stem_lower(p: &Path) -> String {
    let s = p.to_string_lossy();
    let name = s.rsplit(['/', '\\']).next().unwrap_or_default();
    name.rsplit_once('.')
        .map(|(a, _)| a)
        .unwrap_or(name)
        .to_ascii_lowercase()
}

/// Arguments a tool's Run page entry starts with when it is added on install: the game
/// mode for programs that cannot tell it from their file name. Everything else (output
/// folder, plugins) belongs to the actions on the Tools page.
pub fn run_arguments(tool_id: &str, binary: &Path, game: Game) -> String {
    let flag = match game {
        Game::SkyrimSE => "-sse",
        Game::SkyrimVR => "-tes5vr",
    };
    let stem = stem_lower(binary);
    match tool_id {
        // SSEEdit/TES5VREdit know the game; the generic xEdit.exe does not.
        "xedit" if stem.starts_with("xedit") => flag.to_uppercase(),
        "xlodgen" if stem.contains("lodgen") => flag.into(),
        "dyndolod" | "texgen" => flag.into(),
        _ => String::new(),
    }
}

/// The command line for `action` of `tool`. `extra_plugins` are added to the plugin
/// parameters (e.g. the plugins in real conflict, found by the caller).
pub fn invocation(
    tool: &DetectedTool,
    action: &ActionDef,
    params: &Params,
    extra_plugins: &[String],
    ctx: &Context,
) -> Result<Invocation, Error> {
    let configured = split_args(&tool.arguments);
    let mut args: Vec<String> = Vec::new();
    let mut program = tool.binary.clone();
    let stem = stem_lower(&tool.binary);
    let game_flag = match ctx.game {
        Game::SkyrimSE => "-sse",
        Game::SkyrimVR => "-tes5vr",
    };
    let plugins = || {
        let mut v = params.strings("plugins");
        if let Some(p) = params.string("plugin") {
            v.insert(0, p);
        }
        for p in extra_plugins {
            if !v.iter().any(|q| q.eq_ignore_ascii_case(p)) {
                v.push(p.clone());
            }
        }
        v
    };
    match (tool.id, action.id) {
        ("xedit", _) => {
            args.extend(configured.into_iter().filter(|a| !is_xedit_mode_arg(a)));
            // The generic xEdit.exe needs the game mode; SSEEdit/TES5VREdit know it.
            if stem.starts_with("xedit") && !args.iter().any(|a| a.eq_ignore_ascii_case(game_flag))
            {
                args.insert(0, game_flag.to_uppercase());
            }
            match action.id {
                "open" => {
                    let list = plugins();
                    if !list.is_empty() {
                        args.push("-autoload".into());
                        args.extend(list);
                    }
                }
                "quickAutoClean" => {
                    let p = params.required("plugin")?;
                    args.extend(["-qac".into(), "-autoexit".into(), "-autoload".into(), p]);
                }
                "script" => {
                    let script = params.required("script")?;
                    if script.contains(['/', '\\']) {
                        return Err(Error::Invalid(
                            "the script must be a file name in xEdit's 'Edit Scripts' folder"
                                .into(),
                        ));
                    }
                    args.push(format!("-script:{script}"));
                    let list = plugins();
                    if !list.is_empty() {
                        args.push("-autoload".into());
                        args.extend(list);
                    }
                }
                other => return Err(Error::Invalid(format!("unknown xEdit action {other}"))),
            }
        }
        ("synthesis", "runPipeline") => {
            // The command line runner sits next to the window program.
            program = synthesis_cli(&tool.binary).ok_or_else(|| {
                Error::Invalid(
                    "Synthesis' command line runner (Synthesis.CLI.exe) was not found next to Synthesis.exe"
                        .into(),
                )
            })?;
            let data = ctx.tool_path(&ctx.data_dir);
            args.extend([
                "run-pipeline".into(),
                "--OutputDirectory".into(),
                data.clone(),
                "--DataFolderPath".into(),
                data,
                "--GameRelease".into(),
                match ctx.game {
                    Game::SkyrimSE => "SkyrimSE",
                    Game::SkyrimVR => "SkyrimVR",
                }
                .into(),
            ]);
            if let Some(p) = params.string("profile") {
                args.extend(["--ProfileName".into(), p]);
            }
        }
        ("dyndolod" | "texgen" | "xlodgen", "generate") => {
            args.extend(configured.into_iter().filter(|a| {
                let l = a.to_ascii_lowercase();
                !l.starts_with("-o:") && l != "-sse" && l != "-tes5vr"
            }));
            args.insert(0, game_flag.into());
            // SSEEdit standing in for xLODGen: its LODGen mode by switch, not by name.
            if tool.id == "xlodgen" && !stem.contains("lodgen") {
                args.insert(1, "-lodgen".into());
            }
            args.push(format!("-o:{}", ctx.tool_path(&ctx.output_dir)));
        }
        (lodlite::TOOL_ID, "update") => {
            args = lodlite::build_args(
                &program,
                &ctx.data_dir,
                &ctx.output_dir,
                &ctx.setup,
                params,
                |p| ctx.tool_path(p),
            );
        }
        ("pandora", "generate") => {
            args.extend(configured.into_iter().filter(|a| {
                let l = a.to_ascii_lowercase();
                !["-o", "--output", "--tesv", "--auto_run", "--auto_close"]
                    .iter()
                    .any(|f| {
                        l == *f
                            || l.starts_with(&format!("{f}:"))
                            || l.starts_with(&format!("{f}="))
                    })
            }));
            let game = ctx.data_dir.parent().unwrap_or(&ctx.data_dir);
            args.extend([
                "--tesv".into(),
                ctx.tool_path(game),
                "-o".into(),
                ctx.tool_path(&ctx.data_dir),
                "--auto_run".into(),
                "--auto_close".into(),
            ]);
        }
        ("bodyslide", "batchBuild") => {
            let groups = params.required("groups")?;
            let preset = params.required("preset")?;
            args.extend([
                "--groupbuild".into(),
                groups,
                "--targetdir".into(),
                ctx.tool_path(&ctx.data_dir),
                "--preset".into(),
                preset,
            ]);
            if params.flag("morphs") {
                args.push("--trimorphs".into());
            }
        }
        (_, "open") => args.extend(configured),
        (id, a) => return Err(Error::Invalid(format!("{id} has no external action {a}"))),
    }
    Ok(Invocation {
        program,
        args,
        cwd: tool.working_directory.clone(),
        steam_app_id: tool
            .steam_app_id
            .trim()
            .parse()
            .ok()
            .filter(|&n: &u32| n > 0),
        deployed: action.output != OutputPolicy::OutputMod,
    })
}

/// `Synthesis.CLI.exe` (any casing, also `Synthesis.Bethesda.CLI.exe`) next to `gui`.
fn synthesis_cli(gui: &Path) -> Option<PathBuf> {
    if stem_lower(gui).contains("cli") {
        return Some(gui.to_path_buf());
    }
    let dir = gui.parent()?;
    std::fs::read_dir(dir).ok()?.flatten().find_map(|e| {
        let n = e.file_name().to_string_lossy().to_ascii_lowercase();
        (n.starts_with("synthesis") && n.contains("cli") && n.ends_with(".exe")).then(|| e.path())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::{Automation, tool};
    use crate::detect::ToolSource;

    #[test]
    fn run_arguments_name_the_game_only_where_needed() {
        let se = Game::SkyrimSE;
        assert_eq!(
            run_arguments("xedit", Path::new("t/xEdit64.exe"), se),
            "-SSE"
        );
        assert_eq!(run_arguments("xedit", Path::new("t/SSEEdit.exe"), se), "");
        assert_eq!(
            run_arguments("dyndolod", Path::new("t/DynDOLODx64.exe"), Game::SkyrimVR),
            "-tes5vr"
        );
        assert_eq!(
            run_arguments("texgen", Path::new("t/TexGenx64.exe"), se),
            "-sse"
        );
        assert_eq!(
            run_arguments("xlodgen", Path::new("t/xLODGenx64.exe"), se),
            "-sse"
        );
        assert_eq!(run_arguments("loot", Path::new("t/LOOT.exe"), se), "");
    }

    fn detected(id: &'static str, binary: &str, arguments: &str) -> DetectedTool {
        DetectedTool {
            id,
            name: "",
            automation: Automation::Gui,
            source: ToolSource::Executable { title: "t".into() },
            binary: binary.into(),
            exists: true,
            arguments: arguments.into(),
            working_directory: None,
            steam_app_id: String::new(),
            output_mod_path: None,
            via: None,
        }
    }

    fn ctx() -> Context {
        Context {
            game: Game::SkyrimSE,
            data_dir: "/games/Skyrim/Data".into(),
            output_dir: "/inst/.striptease/tool-runs/7/output".into(),
            setup: lodlite::Setup {
                instance: "/inst".into(),
                profile: "Main".into(),
                profile_dir: "/base/profiles/Main".into(),
                mods_dir: "/base/mods".into(),
                overwrite_dir: "/base/overwrite".into(),
                skyrim_ini: None,
            },
            wine_paths: true,
        }
    }

    fn params(v: serde_json::Value) -> Params {
        Params(v.as_object().cloned().unwrap_or_default())
    }

    #[test]
    fn splits_mo2_arguments() {
        assert_eq!(
            split_args(r#"-D:"C:\a b\Data" -quickedit"#),
            [r"-D:C:\a b\Data", "-quickedit"]
        );
        assert_eq!(split_args(r#"  "" x "#), ["", "x"]);
    }

    #[test]
    fn xedit_quick_auto_clean() {
        let t = detected(
            "xedit",
            "/tools/SSEEdit/SSEEdit.exe",
            "-D:\"Z:\\g\\Data\" -qac -IKnowWhatImDoing",
        );
        let a = tool("xedit").unwrap().action("quickAutoClean").unwrap();
        let inv = invocation(
            &t,
            a,
            &params(serde_json::json!({"plugin": "Dawnguard.esm"})),
            &[],
            &ctx(),
        )
        .unwrap();
        assert_eq!(
            inv.args,
            [
                "-D:Z:\\g\\Data",
                "-IKnowWhatImDoing",
                "-qac",
                "-autoexit",
                "-autoload",
                "Dawnguard.esm"
            ]
        );
        assert!(invocation(&t, a, &params(serde_json::json!({})), &[], &ctx()).is_err());
    }

    #[test]
    fn generic_xedit_gets_the_game_mode_and_conflicting_plugins() {
        let t = detected("xedit", "/tools/xEdit64.exe", "");
        let a = tool("xedit").unwrap().action("open").unwrap();
        let inv = invocation(
            &t,
            a,
            &params(serde_json::json!({"plugins": ["A.esp"]})),
            &["B.esp".into(), "a.esp".into()],
            &ctx(),
        )
        .unwrap();
        assert_eq!(inv.args, ["-SSE", "-autoload", "A.esp", "B.esp"]);
    }

    #[test]
    fn lod_tools_get_mode_and_output_folder() {
        let t = detected(
            "dyndolod",
            "/tools/DynDOLOD/DynDOLODx64.exe",
            "-sse -o:C:\\old",
        );
        let a = tool("dyndolod").unwrap().action("generate").unwrap();
        let inv = invocation(&t, a, &Params::default(), &[], &ctx()).unwrap();
        assert_eq!(
            inv.args,
            ["-sse", "-o:Z:\\inst\\.striptease\\tool-runs\\7\\output"]
        );
    }

    #[test]
    fn lodlite_gets_every_folder_and_runs_without_the_deployment() {
        let t = detected("lodlite", "/tools/lodlite/lodlite_cli.exe", "");
        let a = tool("lodlite").unwrap().action("update").unwrap();
        let p = params(serde_json::json!({"force": true, "excludeWorlds": "A, B"}));
        let inv = invocation(&t, a, &p, &[], &ctx()).unwrap();
        assert!(!inv.deployed);
        assert_eq!(inv.args[0], "world");
        let has = |name: &str, value: &str| inv.args.windows(2).any(|w| w == [name, value]);
        assert!(has("--mods", "Z:\\base\\mods"));
        assert!(has("--profile-dir", "Z:\\base\\profiles\\Main"));
        assert!(has("--game", "Z:\\games\\Skyrim"));
        assert!(has("--cache", "Z:\\tools\\lodlite\\cache\\trees"));
        assert!(has("--exclude-worlds", "A, B"));
        assert!(has("--force", "1"));
        assert!(
            !inv.args
                .iter()
                .any(|a| a == "--seasons" || a == "--map-lod32")
        );
    }

    #[test]
    fn sseedit_stands_in_for_xlodgen() {
        let mut t = detected("xlodgen", "/tools/SSEEdit/SSEEdit.exe", "");
        t.via = Some("xedit");
        let a = tool("xlodgen").unwrap().action("generate").unwrap();
        let inv = invocation(&t, a, &Params::default(), &[], &ctx()).unwrap();
        assert_eq!(inv.args[..2], ["-sse", "-lodgen"]);
        let real = detected("xlodgen", "/tools/xLODGen/xLODGenx64.exe", "");
        let inv = invocation(&real, a, &Params::default(), &[], &ctx()).unwrap();
        assert!(!inv.args.iter().any(|a| a == "-lodgen"));
    }

    #[test]
    fn pandora_runs_unattended() {
        let t = detected(
            "pandora",
            "/game/Data/Pandora Behaviour Engine+.exe",
            "-o:C:\\old --foo",
        );
        let a = tool("pandora").unwrap().action("generate").unwrap();
        let inv = invocation(&t, a, &params(serde_json::json!({})), &[], &ctx()).unwrap();
        assert_eq!(inv.args[0], "--foo");
        assert!(
            inv.args
                .windows(2)
                .any(|w| w[0] == "-o" && w[1].ends_with("\\Data"))
        );
        assert!(inv.args.contains(&"--auto_run".to_string()));
        assert!(inv.args.contains(&"--auto_close".to_string()));
        assert!(!inv.args.iter().any(|a| a.contains("old")));
    }

    #[test]
    fn bodyslide_batch_build() {
        let t = detected(
            "bodyslide",
            "/games/Skyrim/Data/CalienteTools/BodySlide/BodySlide x64.exe",
            "",
        );
        let a = tool("bodyslide").unwrap().action("batchBuild").unwrap();
        let p =
            params(serde_json::json!({"groups": "CBBE, 3BA", "preset": "Curvy", "morphs": true}));
        let inv = invocation(&t, a, &p, &[], &ctx()).unwrap();
        assert_eq!(
            inv.args,
            [
                "--groupbuild",
                "CBBE, 3BA",
                "--targetdir",
                "Z:\\games\\Skyrim\\Data",
                "--preset",
                "Curvy",
                "--trimorphs"
            ]
        );
    }

    #[test]
    fn synthesis_needs_its_command_line_runner() {
        let dir = tempfile::tempdir().unwrap();
        let gui = dir.path().join("Synthesis.exe");
        std::fs::write(&gui, b"").unwrap();
        let t = detected("synthesis", gui.to_str().unwrap(), "");
        let a = tool("synthesis").unwrap().action("runPipeline").unwrap();
        assert!(invocation(&t, a, &Params::default(), &[], &ctx()).is_err());
        std::fs::write(dir.path().join("Synthesis.CLI.exe"), b"").unwrap();
        let p = params(serde_json::json!({"profile": "Main"}));
        let inv = invocation(&t, a, &p, &[], &ctx()).unwrap();
        assert!(inv.program.ends_with("Synthesis.CLI.exe"));
        assert_eq!(inv.args[0], "run-pipeline");
        assert_eq!(inv.args[2], "Z:\\games\\Skyrim\\Data");
        assert_eq!(&inv.args[inv.args.len() - 2..], ["--ProfileName", "Main"]);
    }
}
