use std::fs;

use striptease_index::{OpenOptions, open_profile};
use striptease_plugins::record::synthetic;

use super::*;

fn write(path: &Path, bytes: &[u8]) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, bytes).unwrap();
}

#[test]
fn analyzes_synthetic_instance() {
    let root = std::env::temp_dir().join(format!("striptease-analysis-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    let game = root.join("game");
    write(&game.join("SkyrimSE.exe"), b"");
    let master = synthetic(&[], 1, 1.7, &[0x100, 0x101]);
    write(&game.join("Data/Skyrim.esm"), &master);
    write(
        &game.join("Data/Update.esm"),
        &synthetic(&["Skyrim.esm"], 1, 1.7, &[]),
    );

    let inst = root.join("instance");
    write(
        &inst.join("ModOrganizer.ini"),
        format!(
            "[General]\ngameName=Skyrim Special Edition\ngamePath=@ByteArray({})\nselected_profile=@ByteArray(Default)\n",
            game.display()
        )
        .as_bytes(),
    );
    write(
        &inst.join("profiles/Default/modlist.txt"),
        b"+New\n+Patch\n+Base\n+Hidden\n",
    );
    write(
        &inst.join("profiles/Default/plugins.txt"),
        b"# MO2\n*Base.esp\n*Patch.esp\n*NeedsMissing.esp\n",
    );
    write(
        &inst.join("profiles/Default/loadorder.txt"),
        b"Skyrim.esm\nUpdate.esm\nBase.esp\nPatch.esp\nNeedsMissing.esp\n",
    );
    write(
        &inst.join("mods/Base/Base.esp"),
        &synthetic(&["Skyrim.esm"], 0, 1.7, &[0x100]),
    );
    write(&inst.join("mods/Base/textures/x.dds"), b"");
    write(&inst.join("mods/Hidden/textures/x.dds"), b"");
    write(
        &inst.join("mods/Patch/Patch.esp"),
        &synthetic(&["Skyrim.esm"], 0, 1.7, &[0x100]),
    );
    write(
        &inst.join("mods/Patch/NeedsMissing.esp"),
        &synthetic(&["Skyrim.esm", "Gone.esm"], 0, 1.7, &[]),
    );

    // A freshly installed mod whose plugins are in neither file yet.
    write(
        &inst.join("mods/New/New.esp"),
        &synthetic(&["Skyrim.esm"], 0, 1.7, &[]),
    );
    write(
        &inst.join("mods/New/New Master.esm"),
        &synthetic(&["Skyrim.esm"], 1, 1.7, &[]),
    );

    let masterlist = root.join("masterlist.yaml");
    write(
        &masterlist,
        br#"
globals:
  - type: say
    content: 'Hello from the masterlist'
plugins:
  - name: 'Base.esp'
    msg:
      - type: warn
        content: 'Base needs care'
    req: [ 'Requirement.esp' ]
  - name: 'Patch.esp'
    inc: [ 'Base.esp' ]
"#,
    );

    let p = open_profile(&inst, None, OpenOptions::default()).unwrap();
    let a = analyze(
        &p,
        &AnalysisOptions {
            masterlist: Some(masterlist),
            ..Default::default()
        },
    );
    let names: Vec<&str> = a.plugins.plugins.iter().map(|p| p.name.as_str()).collect();
    assert_eq!(
        names,
        [
            "Skyrim.esm",
            "Update.esm",
            "Base.esp",
            "Patch.esp",
            "NeedsMissing.esp",
            "New Master.esm",
            "New.esp"
        ]
    );
    let new = a.plugins.find("New.esp").unwrap();
    assert!(!new.active);
    assert_eq!(new.origin.as_deref(), Some("New"));
    assert_eq!(a.plugins.stats.conflicted_records, 1);
    let missing = a.plugins.find("NeedsMissing.esp").unwrap();
    assert_eq!(missing.missing_masters, ["Gone.esm"]);
    assert_eq!(missing.origin.as_deref(), Some("Patch"));

    let loot = a.loot.as_ref().expect("loot evaluates");
    assert_eq!(loot.general[0].text, "Hello from the masterlist");
    let base = loot.plugins.iter().find(|p| p.name == "Base.esp").unwrap();
    assert_eq!(base.missing_requirements, ["Requirement.esp"]);
    assert_eq!(base.worst(), Some(Severity::Warn));
    let patch = loot.plugins.iter().find(|p| p.name == "Patch.esp").unwrap();
    assert_eq!(patch.incompatibilities, ["Base.esp"]);

    // Per-mod findings: Patch provides the broken plugin and an incompatible one;
    // Hidden loses its only file.
    let idx = |n: &str| p.mods.iter().position(|m| m.name == n).unwrap();
    assert!(a.mods[idx("Patch")].plugin_problem);
    assert_eq!(a.mods[idx("Patch")].loot, Some(Severity::Error));
    assert!(a.mods[idx("Hidden")].fully_overwritten);
    assert!(!a.mods[idx("Base")].fully_overwritten);
    assert!(a.skse.dlls.is_empty());
    assert!(a.whiteouts.is_empty());
    let _ = serde_json::to_string(&a.mods).unwrap();
    fs::remove_dir_all(&root).unwrap();
}

#[test]
fn plugins_leave_and_return_with_their_mod() {
    let root = std::env::temp_dir().join(format!("striptease-plugin-sync-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    let game = root.join("game");
    write(&game.join("SkyrimSE.exe"), b"");
    write(&game.join("Data/Skyrim.esm"), b"");
    let inst = root.join("instance");
    write(
        &inst.join("ModOrganizer.ini"),
        format!(
            "[General]\ngameName=Skyrim Special Edition\ngamePath=@ByteArray({})\nselected_profile=@ByteArray(Default)\n",
            game.display()
        )
        .as_bytes(),
    );
    let profile = inst.join("profiles/Default");
    write(
        &profile.join("plugins.txt"),
        b"*A.esp\n*Shared.esp\n*B.esp\nOff.esp\n*C.esp\n",
    );
    write(
        &profile.join("loadorder.txt"),
        b"Skyrim.esm\nA.esp\nShared.esp\nB.esp\nOff.esp\nC.esp\n",
    );
    for file in [
        "One/A.esp",
        "One/Shared.esp",
        "One/C.esp",
        "Two/B.esp",
        "Two/Off.esp",
        "Two/Shared.esp",
    ] {
        write(&inst.join("mods").join(file), b"");
    }

    // Opens the profile with these mods and writes the plugin files if they changed.
    let sync = |mods: &str| {
        write(&profile.join("modlist.txt"), mods.as_bytes());
        let p = open_profile(&inst, None, OpenOptions::default()).unwrap();
        let plugins = changed_plugins(&p, GameVariant::SkyrimSE)?;
        let order: Vec<_> = plugins
            .into_iter()
            .map(|i| pluginlist::PluginEntry {
                name: i.name,
                active: i.active,
                implicit: i.implicit,
            })
            .collect();
        p.instance.write_plugin_order(&p.profile, &order).unwrap();
        assert!(changed_plugins(&p, GameVariant::SkyrimSE).is_none());
        let text = fs::read_to_string(profile.join("plugins.txt")).unwrap();
        let lines: Vec<String> = text.lines().skip(1).map(str::to_string).collect();
        Some(lines.join(" "))
    };
    let all = "*A.esp *Shared.esp *B.esp Off.esp *C.esp";
    assert_eq!(sync("+Two\n+One\n"), None);
    // Another mod still provides Shared.esp.
    assert_eq!(
        sync("-Two\n+One\n").as_deref(),
        Some("*A.esp *Shared.esp *C.esp")
    );
    assert_eq!(sync("-Two\n-One\n").as_deref(), Some(""));
    assert_eq!(
        sync("+Two\n-One\n").as_deref(),
        Some("*Shared.esp *B.esp Off.esp")
    );
    assert_eq!(sync("+Two\n+One\n").as_deref(), Some(all));
    assert!(!profile.join("plugins.striptease.txt").exists());
    fs::remove_dir_all(&root).unwrap();
}

#[test]
fn finds_skse_in_the_game_folder_and_in_mods() {
    let root = std::env::temp_dir().join(format!("striptease-skse-mod-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    let game = root.join("game");
    write(&game.join("SkyrimSE.exe"), b"");
    let inst = root.join("instance");
    write(
        &inst.join("ModOrganizer.ini"),
        format!(
            "[General]\ngameName=Skyrim Special Edition\ngamePath=@ByteArray({})\nselected_profile=@ByteArray(Default)\n",
            game.display()
        )
        .as_bytes(),
    );
    write(&inst.join("mods/SKSE/Root/skse64_1_7_104.dll"), b"");

    let runtimes = |modlist: &str| -> Vec<String> {
        write(
            &inst.join("profiles/Default/modlist.txt"),
            modlist.as_bytes(),
        );
        let p = open_profile(&inst, None, OpenOptions::default()).unwrap();
        let (_, facts) = skse_inputs(&p, GameVariant::SkyrimSE);
        facts
            .skse_runtimes
            .iter()
            .map(ToString::to_string)
            .collect()
    };
    assert!(runtimes("-SKSE\n").is_empty());
    assert_eq!(runtimes("+SKSE\n"), ["1.7.104"]);
    write(&game.join("skse64_1_6_1170.dll"), b"");
    assert_eq!(runtimes("-SKSE\n"), ["1.6.1170"]);
    assert_eq!(runtimes("+SKSE\n"), ["1.6.1170", "1.7.104"]);
    fs::remove_dir_all(&root).unwrap();
}
