//! Installing mods from archives (PLAN Phase 5): reading 7z/zip/rar archives, telling
//! simple, BAIN and FOMOD archives apart from their listing, planning which files go
//! where, and writing the mod folder (new, replace or merge).

pub mod archive;
pub mod download;
mod hidden;
pub mod install;
pub mod layout;
pub mod plan;
pub mod reshade;
pub mod tags;

#[cfg(test)]
mod tests;

use std::path::{Path, PathBuf};

pub use archive::{Archive, Entry, Format, ReadProgress};
pub use download::{DownloadMeta, KindCache};
pub use install::{Mode, Outcome};
pub use layout::Layout;
pub use plan::{FomodFiles, FomodPackage, IMAGE_MAX};

#[derive(Debug, thiserror::Error)]
pub enum InstallError {
    #[error("i/o error at {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("cannot read {path}: {message}")]
    Archive { path: PathBuf, message: String },
    #[error("not a supported archive: {0}")]
    Unsupported(String),
    #[error("a mod named '{0}' already exists")]
    Exists(String),
    #[error("the archive has no FOMOD installer")]
    NotFomod,
    #[error("FOMOD: {0}")]
    Fomod(striptease_fomod::FomodError),
}

impl InstallError {
    pub fn io(path: &Path) -> impl FnOnce(std::io::Error) -> InstallError + '_ {
        move |source| InstallError::Io {
            path: path.to_path_buf(),
            source,
        }
    }
}
