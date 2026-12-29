//! Core model of S.T.R.I.P.T.E.A.S.E.: MO2 instances, profiles, mod lists and metadata.

pub mod categories;
pub mod fsutil;
pub mod instance;
pub mod layout;
pub mod lock;
pub mod mod_folder;
pub mod modlist;
pub mod overwrite_rules;
pub mod paths;
pub mod pluginlist;
pub mod process;
pub mod profile;
pub mod qtini;
pub mod version;

pub use categories::Category;
pub use instance::{DEFAULT_PROFILE, Executable, Instance, InstanceError, NewInstance};
pub use mod_folder::meta::ModMeta;
pub use modlist::{EntryState, ModEntry};
pub use pluginlist::PluginEntry;
