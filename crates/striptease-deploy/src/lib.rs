//! Making the mod setup visible to the game: staging and platform-specific deployment.

pub mod staging;

#[cfg(target_os = "linux")]
pub mod overlay;
