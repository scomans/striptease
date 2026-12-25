//! Where the API key lives: the OS keyring (Secret Service over D-Bus on Linux, the
//! Credential Manager on Windows). There is deliberately no plain-text fallback; without
//! a keyring the user is told so.

use std::sync::Mutex;

use crate::{NexusError, Result};

pub trait SecretStore: Send + Sync {
    fn get(&self) -> Result<Option<String>>;
    fn set(&self, secret: &str) -> Result<()>;
    fn delete(&self) -> Result<()>;
}

/// One entry in the OS keyring.
pub struct KeyringStore {
    service: String,
    account: String,
}

/// Keyring service name of the app.
pub const SERVICE: &str = "striptease";
/// Account name of the Nexus API key in the default configuration.
pub const ACCOUNT: &str = "nexus-api-key";

impl KeyringStore {
    pub fn new(service: &str, account: &str) -> Self {
        Self {
            service: service.into(),
            account: account.into(),
        }
    }

    /// The entry for a configuration folder: the default folder uses [`ACCOUNT`], any
    /// other (`STRIPTEASE_CONFIG_DIR`, tests) gets its own entry, so a test setup never
    /// sees or replaces the user's key.
    pub fn for_config(custom_config_dir: Option<&str>) -> Self {
        match custom_config_dir.filter(|d| !d.is_empty()) {
            None => Self::new(SERVICE, ACCOUNT),
            Some(dir) => {
                let hash = dir.bytes().fold(0xcbf2_9ce4_8422_2325u64, |h, b| {
                    (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3)
                });
                Self::new(SERVICE, &format!("{ACCOUNT}@{hash:016x}"))
            }
        }
    }

    pub fn account(&self) -> &str {
        &self.account
    }

    fn entry(&self) -> Result<keyring::Entry> {
        // `Entry::new` hides why there is no keyring behind a generic error; this is the cause.
        if let Err(e) = keyring::Entry::store_status() {
            return Err(NexusError::Keyring(e.to_string()));
        }
        keyring::Entry::new(&self.service, &self.account)
            .map_err(|e| NexusError::Keyring(e.to_string()))
    }
}

impl SecretStore for KeyringStore {
    fn get(&self) -> Result<Option<String>> {
        match self.entry()?.get_password() {
            Ok(p) => Ok(Some(p)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(NexusError::Keyring(e.to_string())),
        }
    }

    fn set(&self, secret: &str) -> Result<()> {
        self.entry()?
            .set_password(secret)
            .map_err(|e| NexusError::Keyring(e.to_string()))
    }

    fn delete(&self) -> Result<()> {
        match self.entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(NexusError::Keyring(e.to_string())),
        }
    }
}

/// In memory only (tests, and `STRIPTEASE_NEXUS_KEYSTORE=memory` for mock setups).
#[derive(Default)]
pub struct MemoryStore(Mutex<Option<String>>);

impl SecretStore for MemoryStore {
    fn get(&self) -> Result<Option<String>> {
        Ok(self.0.lock().ok().and_then(|g| g.clone()))
    }

    fn set(&self, secret: &str) -> Result<()> {
        if let Ok(mut g) = self.0.lock() {
            *g = Some(secret.to_string());
        }
        Ok(())
    }

    fn delete(&self) -> Result<()> {
        if let Ok(mut g) = self.0.lock() {
            *g = None;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_configs_get_their_own_entry() {
        assert_eq!(KeyringStore::for_config(None).account(), ACCOUNT);
        let a = KeyringStore::for_config(Some("/tmp/a"));
        let b = KeyringStore::for_config(Some("/tmp/b"));
        assert_ne!(a.account(), ACCOUNT);
        assert_ne!(a.account(), b.account());
        let m = MemoryStore::default();
        m.set("k").unwrap();
        assert_eq!(m.get().unwrap().as_deref(), Some("k"));
        m.delete().unwrap();
        assert_eq!(m.get().unwrap(), None);
    }
}
