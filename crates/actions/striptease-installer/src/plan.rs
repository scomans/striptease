//! Install plans: which archive entry goes where in the mod folder, for simple, BAIN and
//! FOMOD archives.

use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::Path;
use std::sync::Arc;

use striptease_fomod::{
    Context, Evaluation, Info, ModuleConfig, SourceEntry, SourceIndex, file_items, plan,
};

use crate::InstallError;
use crate::archive::{Archive, ReadProgress};
use crate::layout::Layout;

/// Strips `root/` from a path (case-insensitive); `None` if it is not below `root`.
pub(crate) fn below<'a>(path: &'a str, root: &str) -> Option<&'a str> {
    if root.is_empty() {
        return Some(path);
    }
    let n = root.len();
    (path.len() > n + 1 && path.as_bytes()[n] == b'/' && path[..n].eq_ignore_ascii_case(root))
        .then(|| &path[n + 1..])
}

/// Everything below `root` (files only), as (destination, entry).
pub fn simple(archive: &Archive, root: &str) -> Vec<(String, usize)> {
    archive
        .files()
        .filter_map(|(i, e)| below(&e.path, root).map(|rest| (rest.to_string(), i)))
        .collect()
}

/// Where a file of the game folder is in a mod: what is in its `Data` folder at the mod's
/// top, the rest in the mod's `Root/` folder (Root Builder layout), whose files are put next
/// to the game's executable at launch.
pub fn game_path(path: &str) -> String {
    match below(path, "Data") {
        Some(rest) => rest.to_string(),
        None if below(path, "Root").is_some() => path.to_string(),
        None => format!("Root/{path}"),
    }
}

/// Everything below `root`, which is laid out like the game folder (see [`game_path`]).
pub fn game_folder(archive: &Archive, root: &str) -> Vec<(String, usize)> {
    simple(archive, root)
        .into_iter()
        .map(|(dest, i)| (game_path(&dest), i))
        .collect()
}

/// BAIN packages in the given order; later packages overwrite earlier ones.
pub fn bain(archive: &Archive, packages: &[String]) -> Vec<(String, usize)> {
    let mut out: Vec<(String, usize)> = Vec::new();
    let mut at: HashMap<String, usize> = HashMap::new();
    for p in packages {
        for (dest, i) in simple(archive, p) {
            match at.get(&dest.to_lowercase()) {
                Some(&k) => out[k].1 = i,
                None => {
                    at.insert(dest.to_lowercase(), out.len());
                    out.push((dest, i));
                }
            }
        }
    }
    out
}

/// The installer files of a FOMOD archive as stored. Reading them can mean unpacking most
/// of a solid archive, so callers keep them.
#[derive(Debug, Clone)]
pub struct FomodFiles {
    config: Vec<u8>,
    info: Option<Vec<u8>>,
    /// Images that lie before the installer files in a solid archive, by entry: kept, since
    /// showing them would otherwise mean unpacking all of it again.
    pub images: HashMap<usize, Vec<u8>>,
}

/// Larger images are not shown.
pub const IMAGE_MAX: u64 = 16 << 20;
/// Images kept from one archive, in bytes.
const IMAGES_MAX: u64 = 200 << 20;

fn is_image(path: &str) -> bool {
    path.rsplit_once('.').is_some_and(|(_, ext)| {
        ["png", "jpg", "jpeg", "bmp", "gif", "webp"]
            .iter()
            .any(|x| ext.eq_ignore_ascii_case(x))
    })
}

impl FomodFiles {
    pub fn read(
        archive: &Archive,
        layout: &Layout,
        progress: &Arc<ReadProgress>,
    ) -> Result<Self, InstallError> {
        let Layout::Fomod { config, info, .. } = layout else {
            return Err(InstallError::NotFomod);
        };
        let mut wanted = vec![*config];
        wanted.extend(info);
        let mut room = IMAGES_MAX;
        for i in archive.on_the_way(&wanted) {
            if let Some(e) = archive.entry(i)
                && is_image(&e.path)
                && e.size <= IMAGE_MAX.min(room)
            {
                room -= e.size;
                wanted.push(i);
            }
        }
        let mut data = archive.read_watched(&wanted, progress)?;
        Ok(FomodFiles {
            config: data.remove(config).unwrap_or_default(),
            info: info.and_then(|i| data.remove(&i)),
            images: data,
        })
    }
}

/// A FOMOD archive, ready for the wizard.
pub struct FomodPackage {
    pub config: ModuleConfig,
    pub info: Option<Info>,
    pub raw_config: Vec<u8>,
    pub raw_info: Option<Vec<u8>>,
    /// Folder holding `fomod/` (`""` = archive root).
    pub root: String,
    /// Files below the root, with paths relative to it.
    pub sources: Vec<SourceEntry>,
    /// Source index → archive entry index.
    pub entry_of: Vec<usize>,
}

impl FomodPackage {
    pub fn load(
        archive: &Archive,
        layout: &Layout,
        files: &FomodFiles,
    ) -> Result<Self, InstallError> {
        let Layout::Fomod { root, .. } = layout else {
            return Err(InstallError::NotFomod);
        };
        let config = ModuleConfig::parse(&files.config).map_err(InstallError::Fomod)?;
        Ok(Self::new(
            archive,
            root,
            config,
            files.config.clone(),
            files.info.clone(),
        ))
    }

    /// From a configuration read elsewhere (the copy kept with the mod).
    pub fn new(
        archive: &Archive,
        root: &str,
        config: ModuleConfig,
        raw_config: Vec<u8>,
        raw_info: Option<Vec<u8>>,
    ) -> Self {
        let info = raw_info.as_deref().and_then(|b| Info::parse(b).ok());
        let mut sources = Vec::new();
        let mut entry_of = Vec::new();
        for (i, e) in archive.files() {
            if let Some(rest) = below(&e.path, root) {
                sources.push(SourceEntry {
                    path: rest.to_string(),
                    size: e.size,
                    crc: e.crc,
                });
                entry_of.push(i);
            }
        }
        FomodPackage {
            config,
            info,
            raw_config,
            raw_info,
            root: root.to_string(),
            sources,
            entry_of,
        }
    }

    /// The files an evaluated installer produces, as (destination, archive entry), and
    /// the sources that are missing from the archive.
    pub fn plan(
        &self,
        eval: &Evaluation,
        ctx: &dyn Context,
    ) -> (Vec<(String, usize)>, Vec<String>) {
        let items = file_items(&self.config, eval, ctx);
        let index = SourceIndex::new(&self.sources);
        let p = plan(&items, &index);
        (
            p.files
                .into_iter()
                .map(|(d, s)| (d, self.entry_of[s]))
                .collect(),
            p.missing,
        )
    }

    /// Archive entry of a file below the FOMOD root (images), case-insensitive.
    pub fn entry(&self, path: &str) -> Option<usize> {
        let p = striptease_fomod::norm_path(path);
        self.sources
            .iter()
            .position(|s| s.path.eq_ignore_ascii_case(&p))
            .map(|i| self.entry_of[i])
    }

    /// Module version from `info.xml`.
    pub fn version(&self) -> String {
        self.info
            .as_ref()
            .map(|i| i.version.clone())
            .unwrap_or_default()
    }
}

/// Files of an installed mod folder (lowercased relative path → size), without
/// `meta.ini`.
pub fn scan_installed(mod_dir: &Path) -> HashMap<String, striptease_fomod::InstalledFile> {
    let mut out = HashMap::new();
    let mut stack = vec![(mod_dir.to_path_buf(), String::new())];
    while let Some((dir, rel)) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            let r = if rel.is_empty() {
                name
            } else {
                format!("{rel}/{name}")
            };
            let Ok(t) = e.file_type() else { continue };
            if t.is_dir() {
                stack.push((e.path(), r));
            } else if !(rel.is_empty() && r.eq_ignore_ascii_case("meta.ini")) {
                let size = e.metadata().map_or(0, |m| m.len());
                out.insert(r.to_lowercase(), striptease_fomod::InstalledFile { size });
            }
        }
    }
    out
}

/// CRC-32 of a file below `mod_dir` (lowercased relative path; resolved
/// case-insensitively).
pub fn crc_of(mod_dir: &Path, rel_lower: &str) -> Option<u32> {
    let path = striptease_core::fsutil::join_case_insensitive(mod_dir, rel_lower);
    let mut f = fs::File::open(path).ok()?;
    let mut h = crc32fast::Hasher::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Some(h.finalize())
}
