use std::fs;
use std::path::{Path, PathBuf};

use striptease_fomod::{Choices, EmptyContext, evaluate};

use crate::archive::test_util::write_zip;
use crate::*;

/// Names actually stored in `dir`. `Path::exists` cannot tell `Textures` from `textures`
/// on a case-insensitive file system (NTFS), but the directory listing can.
fn entry_names(dir: &Path) -> Vec<String> {
    fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect()
}

fn tmp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!(
        "striptease-installer-{name}-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    d
}

fn read(p: &Path) -> String {
    fs::read_to_string(p).unwrap()
}

#[test]
fn lists_and_extracts_zip_and_7z() {
    let d = tmp("formats");
    let zip = d.join("a.zip");
    write_zip(
        &zip,
        &[
            ("Wrapper/", b""),
            ("Wrapper/readme.txt", b"hi"),
            ("Wrapper/Data/Foo.esp", b"plugin"),
            ("Wrapper/Data/textures/a.dds", b"tex"),
            ("../evil.txt", b"x"),
        ],
    );
    let a = Archive::open(&zip).unwrap();
    assert_eq!(a.format, Format::Zip);
    // The escaping entry is dropped.
    assert!(a.files().map(|(_, e)| e).all(|e| !e.path.contains("evil")));
    assert_eq!(
        a.layout(),
        Layout::Simple {
            root: "Wrapper/Data".into()
        }
    );
    let (foo, _) = a
        .files()
        .find(|(_, e)| e.path.ends_with("Foo.esp"))
        .unwrap();
    assert_eq!(a.entry(foo).unwrap().crc, Some(crc32fast::hash(b"plugin")));
    let data = a.read(&[foo]).unwrap();
    assert_eq!(data[&foo], b"plugin");

    // 7z with the same content.
    let src = d.join("src");
    fs::create_dir_all(src.join("Data/textures")).unwrap();
    fs::write(src.join("Data/Foo.esp"), b"plugin").unwrap();
    fs::write(src.join("Data/textures/a.dds"), b"tex").unwrap();
    fs::write(src.join("Data/empty.txt"), b"").unwrap();
    let sz = d.join("b.7z");
    sevenz_turbo::compress_to_path(&src, &sz).unwrap();
    let a = Archive::open(&sz).unwrap();
    assert_eq!(a.format, Format::SevenZip);
    let (foo, _) = a
        .files()
        .find(|(_, e)| e.path.ends_with("Foo.esp"))
        .unwrap();
    let progress = std::sync::Arc::default();
    let data = a.read_watched(&[foo], &progress).unwrap();
    assert_eq!(data[&foo], b"plugin");
    let (done, total) = progress.get();
    assert!(done == total && total >= 6, "{done} of {total}");
    let plan = plan::simple(&a, "Data");
    assert_eq!(plan.len(), 3);
    let out = d.join("out");
    let targets: Vec<(usize, Vec<PathBuf>)> = plan
        .iter()
        .map(|(dst, i)| (*i, vec![out.join(dst)]))
        .collect();
    a.extract(&targets).unwrap();
    assert_eq!(read(&out.join("Foo.esp")), "plugin");
    assert_eq!(read(&out.join("textures/a.dds")), "tex");
    assert_eq!(read(&out.join("empty.txt")), "");

    // The rest of a solid block before a file comes for free; what lies behind it does not.
    let solid = d.join("solid.7z");
    let mut w = sevenz_turbo::ArchiveWriter::create(&solid).unwrap();
    w.push_source_path(&src, |_| true).unwrap();
    w.finish().unwrap();
    assert!(a.files().all(|(i, _)| a.on_the_way(&[i]).is_empty()));
    let a = Archive::open(&solid).unwrap();
    let order: Vec<usize> = a
        .files()
        .filter(|(_, e)| e.size > 0)
        .map(|(i, _)| i)
        .collect();
    assert_eq!(a.on_the_way(&[order[1]]), [order[0]]);
    assert!(a.on_the_way(&[order[0]]).is_empty());
    let _ = fs::remove_dir_all(&d);
}

#[test]
fn plans_game_folder_archives() {
    let d = tmp("game");
    let zip = d.join("a.zip");
    write_zip(
        &zip,
        &[
            ("Wrap/d3dx9_42.dll", b"x"),
            ("Wrap/enbseries/a.fx", b"x"),
            ("Wrap/data/Foo.esp", b"x"),
            ("other.txt", b"x"),
        ],
    );
    let a = Archive::open(&zip).unwrap();
    let mut dests: Vec<String> = plan::game_folder(&a, "Wrap")
        .into_iter()
        .map(|(dest, _)| dest)
        .collect();
    dests.sort();
    assert_eq!(
        dests,
        ["Foo.esp", "Root/d3dx9_42.dll", "Root/enbseries/a.fx"]
    );
    let _ = fs::remove_dir_all(&d);
}

#[test]
fn installs_new_replace_and_merge() {
    let d = tmp("modes");
    let mods = d.join("mods");
    let data = d.join(".striptease");
    fs::create_dir_all(&mods).unwrap();
    let zip = d.join("Cool Mod-123-1-0-1700000000.zip");
    write_zip(
        &zip,
        &[
            ("Cool Mod.esp", b"v1"),
            ("Textures/a.dds", b"a"),
            ("textures/sub/b.dds", b"b"),
        ],
    );
    let a = Archive::open(&zip).unwrap();
    let files = plan::simple(&a, "");
    let req = |mode| install::Request {
        archive: &a,
        files: files.clone(),
        mods_dir: &mods,
        name: "Cool Mod",
        mode,
        data_dir: &data,
    };
    let o = install::install(req(Mode::New)).unwrap();
    assert_eq!(o.files, 3);
    // Folder spellings are unified.
    assert!(mods.join("Cool Mod/Textures/sub/b.dds").is_file());
    let names = entry_names(&mods.join("Cool Mod"));
    assert!(names.contains(&"Textures".to_string()));
    assert!(!names.contains(&"textures".to_string()));
    assert!(matches!(
        install::install(req(Mode::New)),
        Err(InstallError::Exists(_))
    ));

    let meta = DownloadMeta::parse(
        "[General]\ngameName=SkyrimSE\nmodID=123\nfileID=456\nname=Cool File\nmodName=Cool Mod\nversion=1.0\nfileCategory=1\n",
    );
    install::write_meta(
        &o.mod_dir,
        &zip.file_name().unwrap().to_string_lossy(),
        Some(&meta),
        "SkyrimSE",
        Some(7),
    )
    .unwrap();
    let m = striptease_core::ModMeta::read(&o.mod_dir).unwrap();
    assert_eq!(m.mod_id, Some(123));
    assert_eq!(m.version, "1.0");
    assert_eq!(m.primary_category, Some(7));
    assert_eq!(m.installed_files[0].file_id, 456);
    assert!(m.installation_file.starts_with("Cool Mod-123"));

    // Merge keeps extra files and replaces the archive's.
    fs::write(mods.join("Cool Mod/extra.txt"), b"mine").unwrap();
    fs::write(mods.join("Cool Mod/Cool Mod.esp"), b"edited").unwrap();
    install::install(req(Mode::Merge)).unwrap();
    assert_eq!(read(&mods.join("Cool Mod/extra.txt")), "mine");
    assert_eq!(read(&mods.join("Cool Mod/Cool Mod.esp")), "v1");

    // Replace moves the old folder to the trash and keeps meta.ini.
    let o = install::install(req(Mode::Replace)).unwrap();
    assert!(!mods.join("Cool Mod/extra.txt").exists());
    assert!(mods.join("Cool Mod/meta.ini").is_file());
    let trashed = o.trashed.unwrap();
    assert_eq!(read(&trashed.join("extra.txt")), "mine");
    // No staging leftovers.
    assert!(!data.join("install-tmp").exists());
    let _ = fs::remove_dir_all(&d);
}

#[test]
fn hidden_files_stay_hidden() {
    let d = tmp("hidden");
    let (mods, data) = (d.join("mods"), d.join("data"));
    let zip = d.join("a.zip");
    write_zip(
        &zip,
        &[
            ("Textures/Sub/a.dds", b"new"),
            ("Textures/Sub/b.dds", b"new"),
            ("meshes/x.nif", b"new"),
            ("meshes/y.nif", b"new"),
            ("meshes/z.nif", b"new"),
        ],
    );
    let a = Archive::open(&zip).unwrap();
    for mode in [Mode::Merge, Mode::Replace] {
        let m = mods.join("M");
        let _ = fs::remove_dir_all(&m);
        for old in [
            "textures.mohidden/sub/a.dds.mohidden",
            "meshes/X.nif.mohidden",
            // Hidden and visible: the game loads it.
            "meshes/y.nif.mohidden",
            "meshes/y.nif",
            // Not in the archive.
            "gone.esp.mohidden",
        ] {
            fs::create_dir_all(m.join(old).parent().unwrap()).unwrap();
            fs::write(m.join(old), b"old").unwrap();
        }
        install::install(install::Request {
            archive: &a,
            files: plan::simple(&a, ""),
            mods_dir: &mods,
            name: "M",
            mode,
            data_dir: &data,
        })
        .unwrap();
        let scan = striptease_tree::scan_dir(&m);
        let mut visible: Vec<&str> = scan.files.iter().map(|f| &**f).collect();
        visible.sort();
        assert_eq!(visible, ["meshes/y.nif", "meshes/z.nif"], "{mode:?}");
        assert_eq!(read(&m.join("meshes/y.nif")), "new");
        // One hidden folder, with the new files in it.
        let tex = striptease_core::fsutil::join_case_insensitive(&m, "textures.mohidden/sub");
        assert_eq!(read(&tex.join("a.dds.mohidden")), "new", "{mode:?}");
        assert_eq!(read(&tex.join("b.dds")), "new", "{mode:?}");
        assert_eq!(m.join("gone.esp.mohidden").exists(), mode == Mode::Merge);
    }
    let _ = fs::remove_dir_all(&d);
}

const CONFIG: &str = r#"<config>
  <moduleName>Zip Fomod</moduleName>
  <requiredInstallFiles><file source="core\main.esp" destination="Main.esp"/></requiredInstallFiles>
  <installSteps order="Explicit">
    <installStep name="Choose">
      <optionalFileGroups order="Explicit">
        <group name="Variant" type="SelectExactlyOne">
          <plugins order="Explicit">
            <plugin name="Red"><description>red</description><image path="fomod\red.png"/>
              <files><folder source="opt\red" destination="textures"/></files>
              <typeDescriptor><type name="Optional"/></typeDescriptor></plugin>
            <plugin name="Blue"><description>blue</description>
              <files><folder source="opt\blue" destination="textures"/></files>
              <typeDescriptor><type name="Recommended"/></typeDescriptor></plugin>
          </plugins>
        </group>
      </optionalFileGroups>
    </installStep>
  </installSteps>
</config>"#;

#[test]
fn fomod_install_and_reconstruction() {
    let d = tmp("fomod");
    let zip = d.join("f.zip");
    write_zip(
        &zip,
        &[
            ("Pkg/fomod/ModuleConfig.xml", CONFIG.as_bytes()),
            (
                "Pkg/fomod/info.xml",
                b"<fomod><Name>Zip Fomod</Name><Version>2.0</Version></fomod>",
            ),
            ("Pkg/fomod/red.png", b"png"),
            ("Pkg/core/main.esp", b"main"),
            ("Pkg/opt/red/x.dds", b"red!"),
            ("Pkg/opt/blue/x.dds", b"blue"),
        ],
    );
    let a = Archive::open(&zip).unwrap();
    let layout = a.layout();
    let pkg = FomodPackage::load(
        &a,
        &layout,
        &FomodFiles::read(&a, &layout, &Default::default()).unwrap(),
    )
    .unwrap();
    assert_eq!(pkg.config.name, "Zip Fomod");
    assert_eq!(pkg.version(), "2.0");
    assert_eq!(
        pkg.entry("fomod/RED.png")
            .map(|i| a.entry(i).unwrap().path.as_str()),
        Some("Pkg/fomod/red.png")
    );
    let mut ch = Choices::new();
    ch.insert((0, 0), vec![0]);
    let eval = evaluate(&pkg.config, &EmptyContext, &ch);
    let (files, missing) = pkg.plan(&eval, &EmptyContext);
    assert!(missing.is_empty());
    let mods = d.join("mods");
    let o = install::install(install::Request {
        archive: &a,
        files,
        mods_dir: &mods,
        name: "Zip Fomod",
        mode: Mode::New,
        data_dir: &d.join(".striptease"),
    })
    .unwrap();
    assert_eq!(read(&o.mod_dir.join("textures/x.dds")), "red!");
    assert_eq!(read(&o.mod_dir.join("Main.esp")), "main");

    // Reconstruct: "Red" has the same size as "Blue" ("red!" vs "blue"), so the CRC
    // decides.
    let installed = plan::scan_installed(&o.mod_dir);
    let dir = o.mod_dir.clone();
    let crc = move |p: &str| plan::crc_of(&dir, p);
    let r = striptease_fomod::reconstruct(
        &pkg.config,
        &EmptyContext,
        &pkg.sources,
        &striptease_fomod::Installed {
            files: installed,
            crc: &crc,
        },
    );
    assert_eq!(r.record.steps[0].groups[0].chosen, ["Red"]);
    assert!((r.confidence - 1.0).abs() < 1e-6);
    let _ = fs::remove_dir_all(&d);
}

/// Extracts real downloads (read-only) into a temporary folder and compares with 7-Zip:
/// `STRIPTEASE_REAL_ARCHIVES` = list of archive paths separated by `;`.
#[test]
#[ignore = "needs real archives and 7z"]
fn real_archives_match_7zip() {
    let Ok(list) = std::env::var("STRIPTEASE_REAL_ARCHIVES") else {
        return;
    };
    for p in list.split(';').filter(|s| !s.is_empty()) {
        let d = tmp("real");
        let a = Archive::open(p).unwrap();
        let files = plan::simple(&a, "");
        let targets: Vec<(usize, Vec<PathBuf>)> = files
            .iter()
            .map(|(dst, i)| (*i, vec![d.join("ours").join(dst)]))
            .collect();
        a.extract(&targets).unwrap();
        // Reading single files gives the same bytes, and the progress ends at its total.
        let pick: Vec<usize> = files.iter().map(|(_, i)| *i).step_by(97).collect();
        let progress = std::sync::Arc::default();
        let read = a.read_watched(&pick, &progress).unwrap();
        for (dst, i) in files.iter().filter(|(_, i)| pick.contains(i)) {
            let ours = fs::read(d.join("ours").join(dst)).unwrap();
            assert!(read.get(i).cloned().unwrap_or_default() == ours, "{dst}");
        }
        let (done, total) = progress.get();
        assert_eq!(done, total);
        let st = std::process::Command::new("7z")
            .arg("x")
            .arg("-y")
            .arg(format!("-o{}", d.join("7z").display()))
            .arg(p)
            .stdout(std::process::Stdio::null())
            .status()
            .unwrap();
        assert!(st.success());
        for (dst, _) in &files {
            let ours = fs::read(d.join("ours").join(dst)).unwrap();
            let theirs = fs::read(
                d.join("7z")
                    .join(dst.replace('/', std::path::MAIN_SEPARATOR_STR)),
            )
            .unwrap_or_else(|_| panic!("7z has no {dst}"));
            assert!(ours == theirs, "{dst} differs");
        }
        let _ = fs::remove_dir_all(&d);
    }
}
