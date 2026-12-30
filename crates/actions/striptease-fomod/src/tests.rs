use std::collections::{HashMap, HashSet};

use crate::*;

/// Modelled on real Nexus installers: a main step with a texture resolution choice
/// (same paths, different files), an optional step shown by a flag, patches whose type
/// depends on other plugins, a flag-only option that drives a conditional install, and
/// required files.
const CONFIG: &str = r#"<?xml version="1.0" encoding="UTF-16"?>
<config xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="http://qconsulting.ca/fo3/ModConfig5.0.xsd">
  <moduleName>Example Overhaul</moduleName>
  <moduleImage path="fomod\images\cover.png" />
  <requiredInstallFiles>
    <folder source="00 Core" destination="" />
  </requiredInstallFiles>
  <installSteps order="Explicit">
    <installStep name="Main">
      <optionalFileGroups order="Explicit">
        <group name="Texture Resolution" type="SelectExactlyOne">
          <plugins order="Explicit">
            <plugin name="2K">
              <description>Smaller &amp; faster.</description>
              <image path="fomod/images/2k.png" />
              <files><folder source="10 Textures\2K" destination="textures" priority="0" /></files>
              <typeDescriptor><type name="Optional" /></typeDescriptor>
            </plugin>
            <plugin name="4K">
              <description>Sharper.</description>
              <files><folder source="10 Textures\4K" destination="textures" priority="0" /></files>
              <typeDescriptor><type name="Recommended" /></typeDescriptor>
            </plugin>
          </plugins>
        </group>
        <group name="Extras" type="SelectAny">
          <plugins order="Ascending">
            <plugin name="Snow Variant">
              <description>Snowy.</description>
              <conditionFlags><flag name="snow">On</flag></conditionFlags>
              <typeDescriptor><type name="Optional" /></typeDescriptor>
            </plugin>
            <plugin name="Alt Meshes">
              <description>Other shapes.</description>
              <files><file source="20 Extras\Alt.nif" destination="meshes\alt.nif" /></files>
              <conditionFlags><flag name="altmeshes">On</flag></conditionFlags>
              <typeDescriptor><type name="Optional" /></typeDescriptor>
            </plugin>
          </plugins>
        </group>
      </optionalFileGroups>
    </installStep>
    <installStep name="Alt Mesh Options">
      <visible>
        <flagDependency flag="altmeshes" value="On" />
      </visible>
      <optionalFileGroups order="Explicit">
        <group name="Alt Mesh Style" type="SelectExactlyOne">
          <plugins order="Explicit">
            <plugin name="Round">
              <description>Round.</description>
              <files><file source="20 Extras\Round.nif" destination="meshes\style.nif" /></files>
              <typeDescriptor><type name="Optional" /></typeDescriptor>
            </plugin>
            <plugin name="Square">
              <description>Square.</description>
              <files><file source="20 Extras\Square.nif" destination="meshes\style.nif" /></files>
              <typeDescriptor><type name="Optional" /></typeDescriptor>
            </plugin>
          </plugins>
        </group>
      </optionalFileGroups>
    </installStep>
    <installStep name="Patches">
      <optionalFileGroups order="Explicit">
        <group name="Compatibility" type="SelectAny">
          <plugins order="Explicit">
            <plugin name="Patch for Lux">
              <description>Needs Lux.</description>
              <files><file source="30 Patches\Example - Lux.esp" destination="Example - Lux.esp" /></files>
              <typeDescriptor>
                <dependencyType>
                  <defaultType name="NotUsable" />
                  <patterns>
                    <pattern>
                      <dependencies operator="And">
                        <fileDependency file="Lux.esp" state="Active" />
                      </dependencies>
                      <type name="Recommended" />
                    </pattern>
                  </patterns>
                </dependencyType>
              </typeDescriptor>
            </plugin>
            <plugin name="Patch for JK">
              <description>Needs JK's Skyrim.</description>
              <files><file source="30 Patches\Example - JK.esp" destination="Example - JK.esp" /></files>
              <typeDescriptor>
                <dependencyType>
                  <defaultType name="Optional" />
                  <patterns>
                    <pattern>
                      <dependencies operator="Or">
                        <fileDependency file="JKs Skyrim.esp" state="Active" />
                        <fileDependency file="JK's Skyrim.esp" state="Active" />
                      </dependencies>
                      <type name="Recommended" />
                    </pattern>
                  </patterns>
                </dependencyType>
              </typeDescriptor>
            </plugin>
          </plugins>
        </group>
      </optionalFileGroups>
    </installStep>
  </installSteps>
  <conditionalFileInstalls>
    <patterns>
      <pattern>
        <dependencies operator="And">
          <flagDependency flag="snow" value="on" />
        </dependencies>
        <files><folder source="40 Snow" destination="" priority="1" /></files>
      </pattern>
    </patterns>
  </conditionalFileInstalls>
</config>
"#;

fn utf16le(s: &str) -> Vec<u8> {
    let mut v = vec![0xFF, 0xFE];
    for u in s.encode_utf16() {
        v.extend_from_slice(&u.to_le_bytes());
    }
    v
}

fn cfg() -> ModuleConfig {
    ModuleConfig::parse(&utf16le(CONFIG)).unwrap()
}

fn entry(path: &str, size: u64, crc: u32) -> SourceEntry {
    SourceEntry {
        path: path.into(),
        size,
        crc: Some(crc),
    }
}

/// The archive's files (below the FOMOD root).
fn entries() -> Vec<SourceEntry> {
    vec![
        entry("00 Core/Example.esp", 100, 1),
        entry("00 Core/Scripts/example.pex", 50, 2),
        entry("10 Textures/2K/rock.dds", 1000, 3),
        entry("10 Textures/4K/rock.dds", 4000, 4),
        entry("10 Textures/2K/tree.dds", 500, 11),
        entry("10 Textures/4K/tree.dds", 2000, 12),
        entry("20 Extras/Alt.nif", 30, 5),
        entry("20 Extras/Round.nif", 20, 6),
        // Same size as Round.nif, different content.
        entry("20 Extras/Square.nif", 20, 7),
        entry("30 Patches/Example - Lux.esp", 10, 8),
        entry("30 Patches/Example - JK.esp", 11, 9),
        // Case differs from the config ("Snow" vs "snow" folder in XML).
        entry("40 snow/Textures/rock.dds", 4001, 10),
    ]
}

struct Setup {
    files: HashSet<String>,
    active: HashSet<String>,
}

impl Setup {
    fn new(active: &[&str]) -> Self {
        Setup {
            files: active.iter().map(|s| s.to_lowercase()).collect(),
            active: active.iter().map(|s| s.to_lowercase()).collect(),
        }
    }
}

impl Context for Setup {
    fn file_state(&self, path: &str) -> FileState {
        let p = path.to_lowercase();
        if !self.files.contains(&p) {
            FileState::Missing
        } else if self.active.contains(&p) {
            FileState::Active
        } else {
            FileState::Inactive
        }
    }
}

fn selected_names(cfg: &ModuleConfig, e: &Evaluation, step: usize, group: usize) -> Vec<String> {
    e.steps[step].groups[group]
        .selected
        .iter()
        .map(|&i| cfg.steps[step].groups[group].plugins[i].name.clone())
        .collect()
}

fn dests(cfg: &ModuleConfig, ctx: &dyn Context, choices: &Choices) -> Vec<(String, String)> {
    let e = evaluate(cfg, ctx, choices);
    let items = file_items(cfg, &e, ctx);
    let ents = entries();
    let idx = SourceIndex::new(&ents);
    let p = plan(&items, &idx);
    let mut v: Vec<(String, String)> = p
        .files
        .into_iter()
        .map(|(d, i)| (d, ents[i].path.clone()))
        .collect();
    v.sort();
    v
}

#[test]
fn parses_utf16_with_orders_and_types() {
    let c = cfg();
    assert_eq!(c.name, "Example Overhaul");
    assert_eq!(c.image.as_deref(), Some("fomod/images/cover.png"));
    assert_eq!(c.steps.len(), 3);
    assert_eq!(c.required_files[0].source, "00 Core");
    assert_eq!(c.required_files[0].destination, "");
    // `order="Ascending"` sorts the extras by name.
    let extras: Vec<&str> = c.steps[0].groups[1]
        .plugins
        .iter()
        .map(|p| p.name.as_str())
        .collect();
    assert_eq!(extras, ["Alt Meshes", "Snow Variant"]);
    assert_eq!(
        c.steps[0].groups[0].plugins[0].description,
        "Smaller & faster."
    );
    assert!(matches!(
        c.steps[2].groups[0].plugins[0].type_descriptor,
        TypeDescriptor::Dynamic { .. }
    ));
    assert!(c.hash.starts_with("xxh3:"));
    // The same file in UTF-8 parses to the same model.
    let utf8 = ModuleConfig::parse(CONFIG.replace("UTF-16", "UTF-8").as_bytes()).unwrap();
    assert_eq!(utf8.steps, c.steps);
}

#[test]
fn defaults_flags_visibility_and_dynamic_types() {
    let c = cfg();
    let e = evaluate(&c, &Setup::new(&[]), &Choices::new());
    // Recommended preselected in an exactly-one group; nothing in "Extras".
    assert_eq!(selected_names(&c, &e, 0, 0), ["4K"]);
    assert!(e.steps[0].groups[1].selected.is_empty());
    // The alt mesh step is hidden until its flag is set.
    assert!(!e.steps[1].visible);
    // Lux is missing: its patch is not usable; JK's patch is optional.
    assert_eq!(
        e.steps[2].groups[0].types,
        [PluginType::NotUsable, PluginType::Optional]
    );

    let mut ch = Choices::new();
    ch.insert((0, 1), vec![0]); // Alt Meshes
    ch.insert((2, 0), vec![0, 1]); // try to pick the unusable Lux patch too
    let with_lux = Setup::new(&["Lux.esp"]);
    let e = evaluate(&c, &with_lux, &ch);
    assert!(e.steps[1].visible);
    assert_eq!(e.flags.get("altmeshes").map(String::as_str), Some("On"));
    // With Lux active the patch is recommended and stays selected.
    assert_eq!(e.steps[2].groups[0].types[0], PluginType::Recommended);
    assert_eq!(
        selected_names(&c, &e, 2, 0),
        ["Patch for Lux", "Patch for JK"]
    );
    // Without Lux the unusable patch is dropped from the selection.
    let e = evaluate(&c, &Setup::new(&[]), &ch);
    assert_eq!(selected_names(&c, &e, 2, 0), ["Patch for JK"]);
    // An "Or" pattern with the second alternative.
    let e = evaluate(&c, &Setup::new(&["JK's Skyrim.esp"]), &Choices::new());
    assert_eq!(e.steps[2].groups[0].types[1], PluginType::Recommended);
    assert_eq!(selected_names(&c, &e, 2, 0), ["Patch for JK"]);
    // Inactive plugins do not count as active.
    let mut inactive = Setup::new(&[]);
    inactive.files.insert("lux.esp".into());
    let e = evaluate(&c, &inactive, &Choices::new());
    assert_eq!(e.steps[2].groups[0].types[0], PluginType::NotUsable);
}

#[test]
fn single_choice_groups_keep_one_selection() {
    let c = cfg();
    let mut ch = Choices::new();
    ch.insert((0, 0), vec![1, 0]);
    let e = evaluate(&c, &EmptyContext, &ch);
    assert_eq!(e.steps[0].groups[0].selected.len(), 1);
    // An exactly-one group never ends up empty.
    ch.insert((0, 0), vec![]);
    let e = evaluate(&c, &EmptyContext, &ch);
    assert_eq!(selected_names(&c, &e, 0, 0), ["4K"]);
}

#[test]
fn file_plan_with_priorities_folders_and_case() {
    let c = cfg();
    let mut ch = Choices::new();
    ch.insert((0, 0), vec![1]); // 4K
    ch.insert((0, 1), vec![0, 1]); // Alt Meshes + Snow
    ch.insert((1, 0), vec![1]); // Square
    let d = dests(&c, &EmptyContext, &ch);
    let map: HashMap<&str, &str> = d.iter().map(|(a, b)| (a.as_str(), b.as_str())).collect();
    assert_eq!(map["Example.esp"], "00 Core/Example.esp");
    assert_eq!(map["Scripts/example.pex"], "00 Core/Scripts/example.pex");
    assert_eq!(map["meshes/alt.nif"], "20 Extras/Alt.nif");
    assert_eq!(map["meshes/style.nif"], "20 Extras/Square.nif");
    // Snow (priority 1, matched case-insensitively) overwrites the 4K texture; the
    // destination keeps the first spelling ("textures/").
    assert_eq!(map["textures/rock.dds"], "40 snow/Textures/rock.dds");
    assert_eq!(map["textures/tree.dds"], "10 Textures/4K/tree.dds");
    assert_eq!(d.len(), 6);
    // A source missing from the archive is reported, not fatal.
    let mut c2 = c.clone();
    c2.required_files[0].source = "99 Missing".into();
    let e = evaluate(&c2, &EmptyContext, &ch);
    let ents = entries();
    let p = plan(
        &file_items(&c2, &e, &EmptyContext),
        &SourceIndex::new(&ents),
    );
    assert_eq!(p.missing, ["99 Missing"]);
}

#[test]
fn record_round_trip_and_previous_marks() {
    let c = cfg();
    let mut ch = Choices::new();
    ch.insert((0, 0), vec![0]);
    ch.insert((0, 1), vec![0]);
    ch.insert((1, 0), vec![0]);
    let e = evaluate(&c, &EmptyContext, &ch);
    let r = Record::from_eval(&c, &e);
    assert_eq!(r.steps.len(), 3);
    assert_eq!(r.steps[0].groups[0].chosen, ["2K"]);
    let json = serde_json::to_string(&r).unwrap();
    let back: Record = serde_json::from_str(&json).unwrap();
    let e2 = evaluate(&c, &EmptyContext, &back.choices(&c));
    assert_eq!(Record::from_eval(&c, &e2), r);
    let prev = back.previous(&c);
    assert_eq!(prev.get(&(0, 0, 0)), Some(&true));
    assert_eq!(prev.get(&(0, 0, 1)), Some(&false));
}

#[test]
fn imports_mo2_plugin_formats() {
    let c = cfg();
    // FOMOD Plus (meta.ini value).
    let fp = r#"{"steps":[{"groups":[{"name":"Texture Resolution","plugins":["2K"]},{"name":"Extras","plugins":["Snow Variant"]}],"name":"Main"}]}"#;
    let r = record::from_fomod_plus(fp).unwrap();
    assert_eq!(r.source, RecordSource::FomodPlus);
    let e = evaluate(&c, &EmptyContext, &r.choices(&c));
    assert_eq!(selected_names(&c, &e, 0, 0), ["2K"]);
    assert_eq!(selected_names(&c, &e, 0, 1), ["Snow Variant"]);
    assert_eq!(
        record::from_fomod_plus("{}").unwrap().source,
        RecordSource::Manual
    );
    // MO2 Improved: rows without step names, matched by group.
    let mi = r#"{"mod:example overhaul":{"saved":"2026-01-01T10:00","mod":"Example Overhaul","module":"Example Overhaul","archive":"Example-1-1.7z","choices":[[0,"Texture Resolution","2K",false],[0,"Texture Resolution","4K",true],[1,"Alt Mesh Style","Square",true]]}}"#;
    let v = record::from_mo2_improved(mi);
    assert_eq!(v.len(), 1);
    assert_eq!(v[0].0, "Example Overhaul");
    let ch = v[0].1.choices(&c);
    assert_eq!(ch[&(0, 0)], [1]);
    assert_eq!(ch[&(1, 0)], [1]);
    // Remember Installation Choices.
    let ric = r#"{"steps":[{"widgetIndex":2,"groups":[{"title":"Compatibility","choices":[{"text":"Patch for JK","isChecked":true},{"text":"Patch for Lux","isChecked":false}]}]}]}"#;
    let r = record::from_remember_choices(ric).unwrap();
    assert_eq!(r.choices(&c)[&(2, 0)], [1]);
}

fn installed_from(c: &ModuleConfig, ch: &Choices) -> HashMap<String, InstalledFile> {
    let ents = entries();
    dests(c, &EmptyContext, ch)
        .into_iter()
        .map(|(d, src)| {
            let e = ents.iter().find(|e| e.path == src).unwrap();
            (d.to_lowercase(), InstalledFile { size: e.size })
        })
        .collect()
}

fn crc_of(c: &ModuleConfig, ch: &Choices) -> HashMap<String, u32> {
    let ents = entries();
    dests(c, &EmptyContext, ch)
        .into_iter()
        .map(|(d, src)| {
            (
                d.to_lowercase(),
                ents.iter().find(|e| e.path == src).unwrap().crc.unwrap(),
            )
        })
        .collect()
}

#[test]
fn reconstructs_choices_from_installed_files() {
    let c = cfg();
    let mut truth = Choices::new();
    truth.insert((0, 0), vec![0]); // 2K
    truth.insert((0, 1), vec![0, 1]); // Alt Meshes + Snow (flag only, conditional files)
    truth.insert((1, 0), vec![1]); // Square: same size as Round, told apart by CRC
    truth.insert((2, 0), vec![1]); // JK patch
    let files = installed_from(&c, &truth);
    let crcs = crc_of(&c, &truth);
    let crc_reads = std::cell::Cell::new(0);
    let crc = |p: &str| {
        crc_reads.set(crc_reads.get() + 1);
        crcs.get(p).copied()
    };
    let installed = Installed { files, crc: &crc };
    let r = reconstruct(&c, &EmptyContext, &entries(), &installed);
    assert!(
        (r.confidence - 1.0).abs() < 1e-6,
        "confidence {}",
        r.confidence
    );
    let e = evaluate(&c, &EmptyContext, &r.choices);
    assert_eq!(selected_names(&c, &e, 0, 0), ["2K"]);
    assert_eq!(selected_names(&c, &e, 0, 1), ["Alt Meshes", "Snow Variant"]);
    assert_eq!(selected_names(&c, &e, 1, 0), ["Square"]);
    assert_eq!(selected_names(&c, &e, 2, 0), ["Patch for JK"]);
    assert_eq!(r.record.source, RecordSource::Reconstructed);
    assert!(r.record.uncertain.is_empty(), "{:?}", r.record.uncertain);
    // Only the ambiguous file was read.
    assert!(
        crc_reads.get() >= 1 && crc_reads.get() <= 2,
        "{}",
        crc_reads.get()
    );
}

#[test]
fn reconstruction_reports_partial_matches() {
    let c = cfg();
    let mut truth = Choices::new();
    truth.insert((0, 0), vec![1]);
    let mut files = installed_from(&c, &truth);
    // The user added a file by hand later.
    files.insert("textures/extra.dds".into(), InstalledFile { size: 5 });
    let none = |_: &str| None;
    let r = reconstruct(
        &c,
        &EmptyContext,
        &entries(),
        &Installed { files, crc: &none },
    );
    let e = evaluate(&c, &EmptyContext, &r.choices);
    assert_eq!(selected_names(&c, &e, 0, 0), ["4K"]);
    assert!(
        r.confidence < 1.0 && r.confidence > 0.85,
        "{}",
        r.confidence
    );
}

#[test]
fn known_choices_leave_other_groups_unknown() {
    let c = cfg();
    let mut known = Choices::new();
    known.insert((0, 0), vec![0]);
    let e = evaluate(&c, &EmptyContext, &known);
    let rec = Record::from_known(&c, &e, &known);
    assert_eq!(rec.source, RecordSource::Reconstructed);
    assert_eq!(rec.choices(&c), known);
    // The step's other group and the other steps were not given: nothing is claimed.
    let (s0, s1) = (&c.steps[0], &c.steps[1]);
    assert!(rec.group_for(&s0.name, &s0.groups[1].name).is_none());
    assert_eq!(rec.step_seen(&s1.name), Some(false));
}

#[test]
fn choosing_nothing_differs_from_a_removed_option() {
    let c = cfg();
    let mut known = Choices::new();
    known.insert((0, 1), vec![]);
    known.insert((0, 0), vec![0]);
    let e = evaluate(&c, &EmptyContext, &known);
    let mut rec = Record::from_known(&c, &e, &known);
    assert_eq!(rec.chose_none(&c), [(0, 1)]);
    // The defaults stay known next to the choice.
    let plain = evaluate(&c, &EmptyContext, &Choices::new());
    assert_eq!(e.steps[0].groups[0].selected, [0]);
    assert_eq!(
        e.steps[0].groups[0].defaults,
        plain.steps[0].groups[0].selected
    );
    // The option chosen then is gone from the installer: not "nothing chosen".
    rec.steps[0].groups[1].chosen = vec!["Removed".into()];
    assert!(rec.chose_none(&c).is_empty());
}

#[test]
fn takes_over_the_choices_of_a_collection() {
    let v = serde_json::json!({ "type": "fomod", "options": [
        { "name": "Main", "groups": [
            { "name": "Texture Resolution", "choices": [{ "name": "2K", "idx": 0 }] },
            { "name": "Extras", "choices": [{ "name": "Alt Meshes", "idx": 1 }, { "name": "Gone", "idx": 7 }] },
        ] },
    ] });
    let r = record::from_collection(&v).unwrap();
    assert_eq!(r.source, RecordSource::Collection);
    assert_eq!(r.steps[0].groups[1].chosen, ["Alt Meshes", "Gone"]);
    assert_eq!(r.unknown_options(&cfg()), ["Main › Extras › Gone"]);
    assert!(record::from_collection(&serde_json::Value::Null).is_none());
}

#[test]
fn choices_repeat_only_while_the_offer_is_unchanged() {
    let c = cfg();
    let setup = Setup::new(&["JKs Skyrim.esp"]);
    // 2K instead of the recommended 4K, and JK's recommended patch declined.
    let ch = Choices::from([((0, 0), vec![0]), ((2, 0), vec![])]);
    let rec = Record::from_eval(&c, &evaluate(&c, &setup, &ch));
    assert!(repeatable(&c, &rec, &setup));
    // Another mod makes a patch usable, or one is no longer recommended.
    let lux = Setup::new(&["JKs Skyrim.esp", "Lux.esp"]);
    assert!(!repeatable(&c, &rec, &lux));
    assert!(!repeatable(&c, &rec, &EmptyContext));

    let edited = |from: &str, to: &str| {
        assert!(CONFIG.contains(from));
        ModuleConfig::parse(&utf16le(&CONFIG.replace(from, to))).unwrap()
    };
    // Other texts and files are no other options; another name is.
    let texts = edited("Sharper.", "Much sharper.");
    assert_ne!(texts.hash, c.hash);
    assert!(repeatable(&texts, &rec, &setup));
    assert!(!repeatable(&edited("\"4K\"", "\"8K\""), &rec, &setup));
    // Also in a step that these choices do not show.
    assert!(!repeatable(&edited("\"Square\"", "\"Oval\""), &rec, &setup));

    // Not chosen in the installer.
    let mut other = rec.clone();
    other.source = RecordSource::Reconstructed;
    assert!(!repeatable(&c, &other, &setup));
}

#[test]
fn records_without_an_offer_repeat_only_if_the_setup_has_no_say() {
    let old = |c: &ModuleConfig| {
        let mut r = Record::from_eval(c, &evaluate(c, &EmptyContext, &Choices::new()));
        r.offer.clear();
        r
    };
    let c = cfg();
    assert!(!repeatable(&c, &old(&c), &EmptyContext));
    let mut fixed = cfg();
    fixed.steps.pop(); // the patches for other mods
    let rec = old(&fixed);
    assert!(repeatable(&fixed, &rec, &EmptyContext));
    fixed.hash = "xxh3:other".into();
    assert!(!repeatable(&fixed, &rec, &EmptyContext));
}

#[test]
fn review_finds_new_recommendations_removed_targets_and_new_steps() {
    let c = cfg();
    // Installed without Lux, with JK's patch chosen while JK was active.
    let mut ch = Choices::new();
    ch.insert((2, 0), vec![1]);
    let e = evaluate(&c, &Setup::new(&["JKs Skyrim.esp"]), &ch);
    let rec = Record::from_eval(&c, &e);
    // Nothing changed: nothing to review (static "Recommended" 4K was declined? no, it
    // was the default; and declined static options never show up).
    assert!(review(&c, &rec, &Setup::new(&["JKs Skyrim.esp"])).is_empty());
    // Lux gets installed: its patch is recommended now.
    let items = review(&c, &rec, &Setup::new(&["JKs Skyrim.esp", "Lux.esp"]));
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].kind, ReviewKind::Recommended);
    assert_eq!(items[0].option, "Patch for Lux");
    assert_eq!(items[0].chosen_instead, None);
    // A static option that was declined is no reason to nag.
    let mut declined = Choices::new();
    declined.insert((0, 0), vec![0]);
    let rec2 = Record::from_eval(&c, &evaluate(&c, &EmptyContext, &declined));
    assert!(review(&c, &rec2, &EmptyContext).is_empty());
    // Lux patch chosen, Lux removed later: the chosen option is not usable any more.
    let mut with_lux = Choices::new();
    with_lux.insert((2, 0), vec![0]);
    let rec3 = Record::from_eval(&c, &evaluate(&c, &Setup::new(&["Lux.esp"]), &with_lux));
    let items = review(&c, &rec3, &Setup::new(&[]));
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].kind, ReviewKind::NotUsable);
    // A step that was hidden at installation and is visible under the recorded flags
    // now (installer update added a step): reported as new.
    let mut rec4 = rec.clone();
    rec4.steps.retain(|s| s.name != "Patches");
    let items = review(&c, &rec4, &Setup::new(&["JKs Skyrim.esp"]));
    assert!(
        items
            .iter()
            .any(|i| i.kind == ReviewKind::NewStep && i.step == "Patches")
    );
    // Records without choices are skipped.
    assert!(review(&c, &Record::default(), &EmptyContext).is_empty());
}

/// One option per game version, each recommended for "this version or newer".
#[test]
fn review_names_the_choice_that_is_recommended_too() {
    struct Game;
    impl Context for Game {
        fn file_state(&self, _: &str) -> FileState {
            FileState::Missing
        }
        fn game_version(&self) -> Option<String> {
            Some("1.7.104.0".into())
        }
    }
    let option = |v: &str| {
        format!(
            r#"<plugin name="{v}"><description/><typeDescriptor><dependencyType><defaultType name="Optional"/>
<patterns><pattern><dependencies><gameDependency version="{v}"/></dependencies><type name="Recommended"/></pattern></patterns>
</dependencyType></typeDescriptor></plugin>"#
        )
    };
    let options: String = ["1.7.104", "1.6.1170", "1.8.0"].map(option).concat();
    let installer = |kind: &str| {
        let xml = format!(
            r#"<config><moduleName>M</moduleName><installSteps order="Explicit"><installStep name="Version">
<optionalFileGroups><group name="Game" type="{kind}"><plugins order="Explicit">{options}</plugins></group></optionalFileGroups>
</installStep></installSteps></config>"#
        );
        ModuleConfig::parse(xml.as_bytes()).unwrap()
    };
    let items = |kind: &str, chosen: usize| {
        let c = installer(kind);
        let choices = Choices::from([((0, 0), vec![chosen])]);
        let rec = Record::from_eval(&c, &evaluate(&c, &Game, &choices));
        review(&c, &rec, &Game)
            .into_iter()
            .map(|i| (i.option, i.chosen_instead))
            .collect::<Vec<_>>()
    };
    let of = |option: &str, chosen: Option<&str>| (option.to_string(), chosen.map(str::to_string));
    assert_eq!(
        items("SelectExactlyOne", 0),
        [of("1.6.1170", Some("1.7.104"))]
    );
    // The choice itself is not recommended: a real hint.
    assert_eq!(
        items("SelectExactlyOne", 2),
        [of("1.7.104", None), of("1.6.1170", None)]
    );
    // Both could be chosen: a real hint too.
    assert_eq!(items("SelectAny", 0), [of("1.6.1170", None)]);
}

#[test]
fn parses_older_and_sloppy_files() {
    // Windows-1252 text, <visible> wrapping <dependencies>, no order attributes
    // (ascending), lowercase type names, missing destination.
    let xml = b"<?xml version=\"1.0\" encoding=\"windows-1252\"?>\r\n<config><moduleName>Caf\xe9</moduleName>\
<installSteps><installStep name=\"b\"><visible><dependencies operator=\"Or\"><flagDependency flag=\"x\" value=\"\"/></dependencies></visible>\
<optionalFileGroups><group name=\"g\" type=\"selectany\"><plugins><plugin name=\"z\"><description/><files><file source=\"a\\b.esp\"/></files>\
<typeDescriptor><type name=\"recommended\"/></typeDescriptor></plugin><plugin name=\"a\"><description/><typeDescriptor><type name=\"optional\"/></typeDescriptor></plugin></plugins></group></optionalFileGroups></installStep>\
<installStep name=\"a\"><optionalFileGroups/></installStep></installSteps></config>";
    let c = ModuleConfig::parse(xml).unwrap();
    assert_eq!(c.name, "Caf\u{e9}");
    assert_eq!(c.steps[0].name, "a");
    assert_eq!(c.steps[1].groups[0].plugins[0].name, "a");
    let z = &c.steps[1].groups[0].plugins[1];
    assert_eq!(z.files[0].destination, "a/b.esp");
    // An unset flag equals the empty value.
    let e = evaluate(&c, &EmptyContext, &Choices::new());
    assert!(e.steps[1].visible);
    assert_eq!(e.steps[1].groups[0].selected, [1]);
    assert!(ModuleConfig::parse(b"<notfomod/>").is_err());
    let info =
        Info::parse(b"<fomod><Name>X</Name><Author>Y</Author><Version>1.2</Version></fomod>")
            .unwrap();
    assert_eq!((info.name.as_str(), info.version.as_str()), ("X", "1.2"));
}

/// Parses every `ModuleConfig.xml` below `STRIPTEASE_FOMOD_CORPUS` (real installers,
/// not part of the repository) and evaluates it with defaults.
#[test]
#[ignore = "needs a folder of real ModuleConfig.xml files"]
fn real_corpus() {
    let Ok(dir) = std::env::var("STRIPTEASE_FOMOD_CORPUS") else {
        return;
    };
    let mut n = 0;
    let mut stack = vec![std::path::PathBuf::from(dir)];
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d).unwrap().flatten() {
            let p = e.path();
            if p.is_dir() {
                stack.push(p);
            } else if p
                .file_name()
                .unwrap()
                .to_string_lossy()
                .eq_ignore_ascii_case("moduleconfig.xml")
            {
                let c = ModuleConfig::parse(&std::fs::read(&p).unwrap())
                    .unwrap_or_else(|e| panic!("{}: {e}", p.display()));
                let ev = evaluate(&c, &EmptyContext, &Choices::new());
                let _ = file_items(&c, &ev, &EmptyContext);
                assert!(
                    !c.steps.is_empty() || !c.required_files.is_empty(),
                    "{}",
                    p.display()
                );
                n += 1;
            }
        }
    }
    eprintln!("parsed {n} installers");
}
