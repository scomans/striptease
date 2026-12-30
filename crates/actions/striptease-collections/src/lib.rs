//! Nexus Mods collections, without the network and without touching mods.
//!
//! - [`ini`]: the INI tweaks, set and taken back.
//! - [`manifest`]: `collection.json` as Vortex writes it.
//! - [`order`]: the mod order. Vortex stores "A after B" rules, MO2 needs one list.
//! - [`patch`]: the binary patches a collection carries for some files.
//! - [`state`]: what is remembered of an installed collection.
//! - [`store`]: where it is kept in the instance.
//! - [`update`]: what a new revision changes, compared with the installed revision and
//!   with what the user has changed since.

pub mod ini;
pub mod manifest;
pub mod order;
pub mod patch;
pub mod state;
pub mod store;
pub mod update;

pub use manifest::{Manifest, Member, Source, SourceKind};
pub use state::{Entry, Progress, State};
pub use store::{Store, Work};

#[derive(Debug, thiserror::Error)]
pub enum CollectionError {
    #[error("the collection's manifest cannot be read: {0}")]
    Manifest(#[from] serde_json::Error),
    #[error("the patch is damaged: {0}")]
    Patch(&'static str),
    #[error("this is not the name of a collection")]
    Slug,
    #[error("this collection is not installed")]
    NotInstalled,
    #[error("this collection is being installed: stop that first")]
    InUse,
    #[error("what is stored about the collection cannot be read: {0}")]
    State(#[source] serde_json::Error),
    #[error(transparent)]
    Io(#[from] std::io::Error),
}
