//! Node-API bindings loaded by the Electron utility process.

use napi_derive::napi;

/// Returns the addon version; used as a smoke test by the IPC layer.
#[napi]
pub fn version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}
