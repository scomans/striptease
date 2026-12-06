//! End-to-end: stage a tiny instance, run a program in the overlay that deletes files,
//! and check that the deletions show up as whiteouts in the upper folder.
#![cfg(target_os = "linux")]

use std::fs;
use std::path::Path;
use std::process::Command;

use striptease_deploy::whiteout::{WhiteoutKind, find_whiteouts, remove_whiteouts};

fn write(path: &Path, contents: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, contents).unwrap();
}

#[test]
fn deletions_in_overlay_become_whiteouts() {
    let bin = env!("CARGO_BIN_EXE_striptease-launch");
    let root = std::env::temp_dir().join(format!("striptease-e2e-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    let state = root.join("state");
    let probe = Command::new(bin)
        .arg("__probe")
        .env("XDG_STATE_HOME", &state)
        .output()
        .unwrap();
    if !probe.status.success() {
        eprintln!(
            "skipped: user namespaces unavailable ({})",
            String::from_utf8_lossy(&probe.stderr)
        );
        return;
    }

    let game = root.join("game");
    write(&game.join("SkyrimSE.exe"), "");
    write(&game.join("Data/vanilla.txt"), "v");
    let inst = root.join("instance");
    write(
        &inst.join("ModOrganizer.ini"),
        &format!(
            "[General]\ngameName=Skyrim Special Edition\ngamePath=@ByteArray({})\nselected_profile=@ByteArray(Default)\n",
            game.display()
        ),
    );
    write(&inst.join("profiles/Default/modlist.txt"), "+ModA\n");
    write(&inst.join("mods/ModA/textures/a.dds"), "a");
    write(&inst.join("mods/ModA/b.txt"), "b");
    let upper = root.join("upper");

    let data = game.join("Data");
    let script = format!(
        "rm '{d}/vanilla.txt' '{d}/textures/a.dds' && echo new > '{d}/new.txt' && test -f '{d}/b.txt'",
        d = data.display()
    );
    let out = Command::new(bin)
        .arg("run")
        .arg(&inst)
        .arg("--upper")
        .arg(&upper)
        .args(["--", "sh", "-c", &script])
        .env("XDG_STATE_HOME", &state)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );

    // The host view is untouched; the upper folder holds the new file and two markers.
    assert!(data.join("vanilla.txt").exists());
    assert!(inst.join("mods/ModA/textures/a.dds").exists());
    assert_eq!(fs::read_to_string(upper.join("new.txt")).unwrap(), "new\n");
    let markers = find_whiteouts(&upper);
    let paths: Vec<&str> = markers.iter().map(|w| w.path.as_str()).collect();
    assert_eq!(paths, ["textures/a.dds", "vanilla.txt"]);
    assert!(markers.iter().all(|w| w.kind == WhiteoutKind::Deleted));

    // Index scans skip the markers, and cleaning removes them.
    let scan = striptease_tree::scan_dir(&upper);
    assert_eq!(scan.files, vec![Box::<str>::from("new.txt")]);
    let n = remove_whiteouts(
        &upper,
        &paths.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
    )
    .unwrap();
    assert_eq!(n, 2);
    assert!(find_whiteouts(&upper).is_empty());
    assert!(upper.join("new.txt").exists());
    let _ = fs::remove_dir_all(&root);
}
