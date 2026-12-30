//! Tool adapters (PLAN Phase 7).
//!
//! - [`catalog`]: known tools, their actions and how far each is automated.
//! - [`detect`]: finds the tools of an instance (Run page entries, programs inside mods).
//! - [`command`]: command line per action (game mode, output folder, preselected plugins).
//! - [`run`]: a tool run gets its own overlay upper folder; afterwards its files are
//!   classified (new, changed, deleted), logs are read (xEdit cleaning results), and the
//!   files are applied (output mod / overwrite / back into their mod) with backups, so
//!   every run can be reverted.
//! - [`records`]: real record conflicts (content hash per record, master-independent
//!   FormIDs, noisy subrecords left out) and subrecord-level differences.
//! - [`sidecar`]: client for the Mutagen helper `striptease-records` (field-level diffs).
//! - [`esl`], [`bsa`]: the built-in ESL flagging and BSA packing.
//! - [`dotnet`]: .NET runtimes tools need under Wine/Proton and Microsoft's installers.
//! - [`lodlite`]: command line and output of lodlite, which updates its output mod itself.
//! - [`logs`]: SKSE plugin logs and crash logs, mapped to mods.
//! - [`setup`]: installs a tool from its downloaded archive into the instance's tools folder.

pub mod bsa;
pub mod catalog;
pub mod command;
pub mod detect;
pub mod dotnet;
pub mod esl;
pub mod freeze;
pub mod lodlite;
pub mod logs;
pub mod records;
pub mod run;
pub mod setup;
pub mod sidecar;

use serde_json::{Map, Value};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{0}")]
    Invalid(String),
    #[error("{0}: {1}")]
    Io(String, std::io::Error),
}

impl Error {
    pub fn io(what: impl std::fmt::Display, e: std::io::Error) -> Self {
        Error::Io(what.to_string(), e)
    }
}

/// Parameters of an action (a JSON object from the UI or the MCP tool).
#[derive(Debug, Clone, Default)]
pub struct Params(pub Map<String, Value>);

impl Params {
    pub fn from_value(v: &Value) -> Self {
        Params(v.as_object().cloned().unwrap_or_default())
    }

    pub fn string(&self, key: &str) -> Option<String> {
        self.0
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
    }

    pub fn required(&self, key: &str) -> Result<String, Error> {
        self.string(key)
            .ok_or_else(|| Error::Invalid(format!("parameter '{key}' is required")))
    }

    pub fn strings(&self, key: &str) -> Vec<String> {
        match self.0.get(key) {
            Some(Value::Array(a)) => a
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect(),
            Some(Value::String(s)) => s
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect(),
            _ => Vec::new(),
        }
    }

    pub fn flag(&self, key: &str) -> bool {
        self.0.get(key).and_then(Value::as_bool).unwrap_or(false)
    }
}

/// Plugin file extension check (`.esp`, `.esm`, `.esl`).
pub fn is_plugin_name(name: &str) -> bool {
    let l = name.to_ascii_lowercase();
    l.ends_with(".esp") || l.ends_with(".esm") || l.ends_with(".esl")
}
