//! FOMOD installers (PLAN Phase 5, 4.6.5): parsing `ModuleConfig.xml`, evaluating
//! conditions and selections, recording choices, reconstructing them for mods that
//! were installed earlier, and re-evaluating them when the setup changes.

pub mod config;
pub mod eval;
pub mod reconstruct;
pub mod record;
pub mod repeat;
pub mod review;
pub mod xml;

#[cfg(test)]
mod tests;

pub use config::{
    Condition, FileItem, FileState, Group, GroupKind, Info, ModuleConfig, Plugin, PluginType, Step,
    TypeDescriptor, norm_path,
};
pub use eval::{
    Choices, Context, EmptyContext, Evaluation, Flags, InstallPlan, SourceEntry, SourceIndex,
    evaluate, file_items, plan,
};
pub use reconstruct::{Installed, InstalledFile, Reconstruction, reconstruct};
pub use record::{Record, RecordGroup, RecordSource, RecordStep};
pub use repeat::repeatable;
pub use review::{ReviewItem, ReviewKind, review};

#[derive(Debug, thiserror::Error)]
pub enum FomodError {
    #[error("invalid XML: {0}")]
    Xml(String),
    #[error("not a FOMOD configuration (root element <{0}>)")]
    NotFomod(String),
}
