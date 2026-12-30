//! What a revision of a collection consists of, kept in its [`Store`]: its archive, the
//! manifest in it and what Nexus says about its files.

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;

use striptease_collections::update::Content;
use striptease_collections::{Manifest, SourceKind, Store};
use striptease_core::fsutil::write_atomic;
use striptease_installer::Archive;
use striptease_nexus::transfer::Progress;
use striptease_nexus::{CollectionFile, CollectionRevision};

use crate::err;
use crate::sources::nexus;

const FILES: &str = "files.json";

pub(super) fn archive(store: &Store, revision: i64) -> napi::Result<PathBuf> {
    store.file(revision, "archive").map_err(err)
}

/// What is known about the files of a revision on Nexus, by (mod id, file id).
pub(super) fn files(
    store: &Store,
    revision: i64,
) -> napi::Result<HashMap<(i64, i64), CollectionFile>> {
    let json = fs::read(store.file(revision, FILES).map_err(err)?).map_err(err)?;
    let list: Vec<CollectionFile> = serde_json::from_slice(&json).map_err(err)?;
    let key = |f: &CollectionFile| (f.info.mod_id, f.info.file_id);
    Ok(list.into_iter().map(|f| (key(&f), f)).collect())
}

/// Reads the manifest, which is kept next to the archive once read.
pub(super) fn manifest(store: &Store, revision: i64) -> napi::Result<Manifest> {
    let kept = store.file(revision, "manifest.json").map_err(err)?;
    // A damaged copy is replaced from the archive.
    if let Ok(b) = fs::read(&kept)
        && let Ok(m) = Manifest::parse(&b)
    {
        return Ok(m);
    }
    let archive = Archive::open(archive(store, revision)?).map_err(err)?;
    let at = archive
        .files()
        .find(|(_, e)| e.path.eq_ignore_ascii_case("collection.json"))
        .map(|(i, _)| i)
        .ok_or_else(|| err("the collection's archive has no manifest"))?;
    let json = archive
        .read(&[at])
        .map_err(err)?
        .remove(&at)
        .unwrap_or_default();
    let manifest = Manifest::parse(&json).map_err(err)?;
    write_atomic(&kept, &json).map_err(err)?;
    Ok(manifest)
}

/// What the archive holds for each mod: names, sizes and checksums of the bundled files and
/// of the patches.
pub(super) fn contents(
    store: &Store,
    revision: i64,
    manifest: &Manifest,
) -> napi::Result<Vec<Content>> {
    let archive = Archive::open(archive(store, revision)?).map_err(err)?;
    let mut files: Vec<(String, String)> = archive
        .files()
        .map(|(_, e)| (e.path.to_lowercase(), format!("{} {:?}", e.size, e.crc)))
        .collect();
    files.sort();
    let below = |root: String| -> String {
        let root = root.replace('\\', "/").to_lowercase();
        let folder = format!("{root}/");
        let inside = files
            .iter()
            .filter(|(p, _)| *p == root || p.starts_with(&folder));
        inside.map(|(p, what)| format!("{p} {what}\n")).collect()
    };
    let of = |m: &striptease_collections::Member| Content {
        bundled: match m.source.kind {
            SourceKind::Bundle => below(format!("bundled/{}", m.source.file_expression)),
            _ => String::new(),
        },
        patches: if m.patches.is_empty() {
            String::new()
        } else {
            below(format!("patches/{}", m.name))
        },
    };
    Ok(manifest.mods.iter().map(of).collect())
}

/// Downloads a revision's archive unless it is here.
pub(super) fn fetch(
    store: &Store,
    r: &CollectionRevision,
    progress: &Progress,
) -> napi::Result<Manifest> {
    let files = serde_json::to_vec(&r.files).map_err(err)?;
    write_atomic(&store.file(r.revision, FILES).map_err(err)?, &files).map_err(err)?;
    let archive = archive(store, r.revision)?;
    if !archive.is_file() {
        let part = store.file(r.revision, "unfinished").map_err(err)?;
        nexus::fetch_collection(r, &part, progress)?;
        // A part that turns out to be no archive must not be continued next time.
        if let Err(e) = Archive::open(&part) {
            let _ = fs::remove_file(&part);
            return Err(err(e));
        }
        fs::rename(&part, &archive).map_err(err)?;
    }
    manifest(store, r.revision)
}
