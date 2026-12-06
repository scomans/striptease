//! Core model of S.T.R.I.P.T.E.A.S.E.: MO2 instances, profiles and mod lists.

pub mod instance;
pub mod modlist;
pub mod paths;
pub mod qtini;

pub use instance::{Executable, Instance, InstanceError};
pub use modlist::{EntryState, ModEntry};
