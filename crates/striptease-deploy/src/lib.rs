//! Making the mod setup visible to the game: staging and platform-specific deployment.

pub mod staging;
pub mod whiteout;

#[cfg(target_os = "linux")]
pub mod overlay;
#[cfg(target_os = "linux")]
pub mod userns;
