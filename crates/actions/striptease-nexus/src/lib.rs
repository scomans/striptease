//! Nexus Mods for S.T.R.I.P.T.E.A.S.E. (PLAN Phase 6).
//!
//! - [`api`]: the v1 REST API with the user's **personal API key** (no SSO, no app
//!   registration). Requests carry our own application name and user agent; we never
//!   claim to be Mod Organizer 2.
//! - [`rate`]: Nexus' rate limits (daily and hourly, from the `X-RL-*` headers), a
//!   reserve that is never spent, and at most a few requests at a time.
//! - [`keystore`]: the API key in the OS keyring (Secret Service / Credential Manager).
//! - [`nxm`]: `nxm://` links and registering the app as their handler (Linux `.desktop`
//!   + `xdg-mime`, Windows registry).
//! - [`transfer`] and [`queue`]: resumable downloads and the download queue.
//! - [`update`]: which file updates an installed one, changelog excerpts and hints.
//! - [`meta`]: MO2's `.meta` files for downloads and the Nexus fields of `meta.ini`.

pub mod api;
pub mod github;
pub mod keystore;
pub mod meta;
pub mod nxm;
pub mod queue;
pub mod rate;
pub mod transfer;
pub mod update;

pub use api::{
    Account, ClientConfig, DownloadLink, Endorsement, FileInfo, FileList, FileUpdate, Md5Hit,
    ModInfo, NexusClient, UpdatedMod,
};
pub use keystore::{KeyringStore, MemoryStore, SecretStore};
pub use nxm::NxmLink;
pub use rate::{RateLimiter, RateSnapshot};

#[derive(Debug, thiserror::Error)]
pub enum NexusError {
    #[error("no Nexus API key is set")]
    NoKey,
    #[error("the Nexus API key was rejected (invalid or revoked)")]
    InvalidKey,
    #[error("{0}")]
    PremiumRequired(String),
    #[error("not found on Nexus")]
    NotFound,
    #[error("Nexus rate limit reached; try again after {0}")]
    RateLimited(String),
    #[error("Nexus answered {status}: {message}")]
    Status { status: u16, message: String },
    #[error("network error: {0}")]
    Http(String),
    #[error("unexpected answer from Nexus: {0}")]
    Json(String),
    #[error("refusing to send the API key over an insecure connection: {0}")]
    Insecure(String),
    #[error("keyring: {0}")]
    Keyring(String),
    #[error("i/o error at {path}: {message}")]
    Io { path: String, message: String },
    #[error("cancelled")]
    Cancelled,
    #[error("{0}")]
    Invalid(String),
}

impl NexusError {
    pub(crate) fn io(path: &std::path::Path) -> impl FnOnce(std::io::Error) -> NexusError + '_ {
        move |e| NexusError::Io {
            path: path.display().to_string(),
            message: e.to_string(),
        }
    }
}

pub type Result<T> = std::result::Result<T, NexusError>;

/// Nexus game domain for MO2's `gameName` (`.meta`, `meta.ini`) or a game name.
/// Skyrim VR mods are hosted on the Special Edition site.
pub fn game_domain(game_name: &str) -> Option<&'static str> {
    let g: String = game_name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect::<String>()
        .to_ascii_lowercase();
    match g.as_str() {
        "skyrimse"
        | "skyrimspecialedition"
        | "skyrimanniversaryedition"
        | "skyrimae"
        | "skyrimvr" => Some("skyrimspecialedition"),
        _ => None,
    }
}

/// Seconds since 1970.
pub(crate) fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_game_names() {
        assert_eq!(game_domain("SkyrimSE"), Some("skyrimspecialedition"));
        assert_eq!(
            game_domain("Skyrim Special Edition"),
            Some("skyrimspecialedition")
        );
        assert_eq!(game_domain("skyrimvr"), Some("skyrimspecialedition"));
        assert_eq!(game_domain("Skyrim"), None);
        assert_eq!(game_domain(""), None);
    }
}
