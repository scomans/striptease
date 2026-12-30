//! Nexus Mods v1 REST API with a personal API key.
//!
//! Identification: `Application-Name: STRIPTEASE`, `Application-Version` and a user
//! agent of the form `STRIPTEASE/<version> (<os>; <arch>)`. We never send Mod
//! Organizer's name or user agent.
//!
//! The key only goes to the API host, over HTTPS (plain HTTP is accepted for loopback
//! addresses only, for the tests' mock server). The API agent follows no redirects, so
//! the key cannot leak to another host. Downloads from the CDN use a separate agent
//! without the key.

use std::collections::BTreeMap;
use std::sync::Arc;
#[cfg(not(windows))]
use std::sync::Once;
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use ureq::Agent;

use crate::collection::{self, CollectionRevision};
use crate::rate::RateLimiter;
use crate::{NexusError, Result};

pub const DEFAULT_BASE: &str = "https://api.nexusmods.com";
pub const APP_NAME: &str = "STRIPTEASE";

#[derive(Debug, Clone)]
pub struct ClientConfig {
    /// Scheme and host, e.g. `https://api.nexusmods.com`.
    pub base_url: String,
    pub app_name: String,
    pub app_version: String,
}

impl Default for ClientConfig {
    fn default() -> Self {
        Self {
            base_url: DEFAULT_BASE.into(),
            app_name: APP_NAME.into(),
            app_version: env!("CARGO_PKG_VERSION").into(),
        }
    }
}

impl ClientConfig {
    pub fn user_agent(&self) -> String {
        format!(
            "{}/{} ({}; {})",
            self.app_name,
            self.app_version,
            match std::env::consts::OS {
                "linux" => "Linux",
                "windows" => "Windows",
                o => o,
            },
            std::env::consts::ARCH
        )
    }
}

/// `https://…`, or `http://` to a loopback address.
pub fn check_secure(url: &str) -> Result<()> {
    if url.starts_with("https://") {
        return Ok(());
    }
    if let Some(rest) = url.strip_prefix("http://") {
        let host = rest.split(['/', '?']).next().unwrap_or("");
        let host = host
            .rsplit_once(':')
            .filter(|(h, p)| !h.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
            .map_or(host, |(h, _)| h);
        if matches!(host, "127.0.0.1" | "localhost" | "[::1]") {
            return Ok(());
        }
    }
    Err(NexusError::Insecure(url.into()))
}

#[cfg(not(windows))]
fn tls() -> ureq::tls::TlsConfig {
    static PROVIDER: Once = Once::new();
    PROVIDER.call_once(|| {
        // ring is deprecated in rustls only for lacking post-quantum key exchange; the
        // alternative (aws-lc-rs) needs CMake and cannot be cross-checked for Windows.
        // Fails only if another provider was installed first, which is fine.
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
    ureq::tls::TlsConfig::builder()
        .provider(ureq::tls::TlsProvider::Rustls)
        .root_certs(ureq::tls::RootCerts::WebPki)
        .build()
}

#[cfg(windows)]
fn tls() -> ureq::tls::TlsConfig {
    ureq::tls::TlsConfig::builder()
        .provider(ureq::tls::TlsProvider::NativeTls)
        .root_certs(ureq::tls::RootCerts::PlatformVerifier)
        .build()
}

/// Agent for API calls: no redirects, status codes handled by us.
pub(crate) fn api_agent(cfg: &ClientConfig) -> Agent {
    Agent::config_builder()
        .tls_config(tls())
        .user_agent(cfg.user_agent())
        .http_status_as_error(false)
        .max_redirects(0)
        .timeout_global(Some(Duration::from_secs(60)))
        .build()
        .into()
}

/// Agent for file downloads: follows CDN redirects, no compression (archives are
/// compressed already, and ranges must refer to the file's bytes).
pub fn download_agent(cfg: &ClientConfig) -> Agent {
    Agent::config_builder()
        .tls_config(tls())
        .user_agent(cfg.user_agent())
        .http_status_as_error(false)
        .accept_encoding("identity")
        .max_redirects(10)
        .timeout_connect(Some(Duration::from_secs(30)))
        .timeout_recv_response(Some(Duration::from_secs(60)))
        .timeout_recv_body(None)
        .timeout_per_read(Some(Duration::from_secs(60)))
        .build()
        .into()
}

// ----- answers ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", from = "RawAccount")]
pub struct Account {
    pub user_id: i64,
    pub name: String,
    pub is_premium: bool,
    pub is_supporter: bool,
    pub profile_url: String,
}

/// Nexus sends `is_premium?` and `is_premium` (and the same for supporters).
#[derive(Deserialize)]
struct RawAccount {
    #[serde(alias = "userId", default)]
    user_id: i64,
    #[serde(default)]
    name: String,
    #[serde(rename = "is_premium?", default)]
    premium_q: bool,
    #[serde(alias = "isPremium", default)]
    is_premium: bool,
    #[serde(rename = "is_supporter?", default)]
    supporter_q: bool,
    #[serde(alias = "isSupporter", default)]
    is_supporter: bool,
    #[serde(alias = "profileUrl", default, deserialize_with = "null_str")]
    profile_url: String,
}

impl From<RawAccount> for Account {
    fn from(r: RawAccount) -> Self {
        Account {
            user_id: r.user_id,
            name: r.name,
            is_premium: r.is_premium || r.premium_q,
            is_supporter: r.is_supporter || r.supporter_q,
            profile_url: r.profile_url,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Endorsement {
    #[serde(alias = "endorse_status", default)]
    pub endorse_status: String,
    #[serde(default)]
    pub version: Option<String>,
}

fn null_str<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<String, D::Error> {
    Ok(Option::<String>::deserialize(d)?.unwrap_or_default())
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModInfo {
    #[serde(alias = "mod_id", default)]
    pub mod_id: i64,
    #[serde(default, deserialize_with = "null_str")]
    pub name: String,
    #[serde(default, deserialize_with = "null_str")]
    pub summary: String,
    #[serde(default, deserialize_with = "null_str")]
    pub description: String,
    #[serde(default, deserialize_with = "null_str")]
    pub version: String,
    #[serde(default, deserialize_with = "null_str")]
    pub author: String,
    #[serde(alias = "uploaded_by", default, deserialize_with = "null_str")]
    pub uploaded_by: String,
    #[serde(alias = "category_id", default)]
    pub category_id: u32,
    #[serde(alias = "picture_url", default, deserialize_with = "null_str")]
    pub picture_url: String,
    #[serde(alias = "updated_timestamp", default)]
    pub updated_timestamp: i64,
    #[serde(alias = "created_timestamp", default)]
    pub created_timestamp: i64,
    #[serde(alias = "endorsement_count", default)]
    pub endorsement_count: i64,
    #[serde(default)]
    pub available: bool,
    #[serde(default, deserialize_with = "null_str")]
    pub status: String,
    #[serde(alias = "contains_adult_content", default)]
    pub contains_adult_content: bool,
    #[serde(default)]
    pub endorsement: Option<Endorsement>,
}

/// Nexus file categories.
pub mod category {
    pub const MAIN: u32 = 1;
    pub const UPDATE: u32 = 2;
    pub const OPTIONAL: u32 = 3;
    pub const OLD_VERSION: u32 = 4;
    pub const MISCELLANEOUS: u32 = 5;
    pub const DELETED: u32 = 6;
    pub const ARCHIVED: u32 = 7;
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileInfo {
    #[serde(alias = "file_id", default)]
    pub file_id: i64,
    #[serde(default, deserialize_with = "null_str")]
    pub name: String,
    #[serde(default, deserialize_with = "null_str")]
    pub version: String,
    #[serde(alias = "category_id", default)]
    pub category_id: u32,
    #[serde(alias = "category_name", default, deserialize_with = "null_str")]
    pub category_name: String,
    #[serde(alias = "is_primary", default)]
    pub is_primary: bool,
    #[serde(alias = "file_name", default, deserialize_with = "null_str")]
    pub file_name: String,
    #[serde(alias = "size_in_bytes", default)]
    pub size_in_bytes: Option<u64>,
    #[serde(alias = "size_kb", default)]
    pub size_kb: Option<u64>,
    #[serde(alias = "uploaded_timestamp", default)]
    pub uploaded_timestamp: i64,
    #[serde(alias = "mod_version", default, deserialize_with = "null_str")]
    pub mod_version: String,
    #[serde(default, deserialize_with = "null_str")]
    pub description: String,
    #[serde(alias = "changelog_html", default, deserialize_with = "null_str")]
    pub changelog_html: String,
}

impl FileInfo {
    pub fn size(&self) -> Option<u64> {
        self.size_in_bytes.or(self.size_kb.map(|k| k * 1024))
    }

    /// Main, update, optional or miscellaneous file (not old, archived or deleted).
    pub fn is_current(&self) -> bool {
        !matches!(
            self.category_id,
            category::OLD_VERSION | category::DELETED | category::ARCHIVED
        )
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileUpdate {
    #[serde(alias = "old_file_id", default)]
    pub old_file_id: i64,
    #[serde(alias = "new_file_id", default)]
    pub new_file_id: i64,
    #[serde(alias = "old_file_name", default, deserialize_with = "null_str")]
    pub old_file_name: String,
    #[serde(alias = "new_file_name", default, deserialize_with = "null_str")]
    pub new_file_name: String,
    #[serde(alias = "uploaded_timestamp", default)]
    pub uploaded_timestamp: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileList {
    #[serde(default)]
    pub files: Vec<FileInfo>,
    #[serde(alias = "file_updates", default)]
    pub file_updates: Vec<FileUpdate>,
}

/// One entry of the user's endorsements.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UserEndorsement {
    #[serde(default)]
    pub mod_id: i64,
    #[serde(default, deserialize_with = "null_str")]
    pub domain_name: String,
    /// `Endorsed` or `Abstained`.
    #[serde(default, deserialize_with = "null_str")]
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DownloadLink {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub short_name: String,
    #[serde(rename = "URI")]
    pub uri: String,
}

/// One link or several, depending on the account.
#[derive(Deserialize)]
#[serde(untagged)]
enum Links {
    Many { download_links: Vec<DownloadLink> },
    One { download_link: Link },
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Link {
    Full(DownloadLink),
    Address(String),
}

impl From<Links> for Vec<DownloadLink> {
    fn from(l: Links) -> Self {
        match l {
            Links::Many { download_links } => download_links,
            Links::One {
                download_link: Link::Full(l),
            } => vec![l],
            Links::One {
                download_link: Link::Address(uri),
            } => vec![DownloadLink {
                name: String::new(),
                short_name: String::new(),
                uri,
            }],
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdatedMod {
    #[serde(alias = "mod_id")]
    pub mod_id: i64,
    #[serde(alias = "latest_file_update", default)]
    pub latest_file_update: i64,
    #[serde(alias = "latest_mod_activity", default)]
    pub latest_mod_activity: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Md5Hit {
    #[serde(rename = "mod")]
    pub mod_info: ModInfo,
    #[serde(alias = "file_details")]
    pub file_details: FileInfo,
}

#[derive(Deserialize)]
struct Message {
    #[serde(default)]
    message: String,
}

enum Body<'a> {
    None,
    Form(&'a [(&'a str, &'a str)]),
    Json(&'a serde_json::Value),
}

// ----- client ----------------------------------------------------------------------------

pub struct NexusClient {
    cfg: ClientConfig,
    key: String,
    agent: Agent,
    limiter: Arc<RateLimiter>,
}

impl NexusClient {
    pub fn new(cfg: ClientConfig, key: &str, limiter: Arc<RateLimiter>) -> Result<Self> {
        check_secure(&cfg.base_url)?;
        let key = key.trim();
        if key.is_empty() {
            return Err(NexusError::NoKey);
        }
        if !key.chars().all(|c| c.is_ascii_graphic()) {
            return Err(NexusError::Invalid(
                "the API key contains characters that are not allowed".into(),
            ));
        }
        Ok(Self {
            agent: api_agent(&cfg),
            cfg,
            key: key.to_string(),
            limiter,
        })
    }

    pub fn config(&self) -> &ClientConfig {
        &self.cfg
    }

    pub fn limiter(&self) -> &Arc<RateLimiter> {
        &self.limiter
    }

    /// `path` starts with the API version. The key goes to this address, so nothing a server
    /// sent may change the host.
    fn send<T: DeserializeOwned>(&self, path: &str, body: Body<'_>, manual: bool) -> Result<T> {
        let _permit = self.limiter.acquire(manual)?;
        let url = format!("{}/{path}", self.cfg.base_url.trim_end_matches('/'));
        let post = || {
            self.agent
                .post(&url)
                .header("apikey", &self.key)
                .header("Application-Name", &self.cfg.app_name)
                .header("Application-Version", &self.cfg.app_version)
                .header("Accept", "application/json")
        };
        let res = match body {
            Body::Form(form) => post().send_form(form.iter().copied()),
            Body::Json(json) => post().send_json(json),
            Body::None => self
                .agent
                .get(&url)
                .header("apikey", &self.key)
                .header("Application-Name", &self.cfg.app_name)
                .header("Application-Version", &self.cfg.app_version)
                .header("Accept", "application/json")
                .call(),
        };
        let mut res = res.map_err(|e| NexusError::Http(e.to_string()))?;
        let headers = res.headers().clone();
        self.limiter.update(|n| {
            headers
                .get(n)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string)
        });
        let status = res.status().as_u16();
        let body = res
            .body_mut()
            .with_config()
            .limit(64 * 1024 * 1024)
            .read_to_string()
            .map_err(|e| NexusError::Http(e.to_string()))?;
        let message = || {
            serde_json::from_str::<Message>(&body)
                .map(|m| m.message)
                .ok()
                .filter(|m| !m.is_empty())
                .unwrap_or_else(|| body.chars().take(200).collect())
        };
        match status {
            200..=299 => {
                serde_json::from_str(&body).map_err(|e| NexusError::Json(format!("{path}: {e}")))
            }
            401 => Err(NexusError::InvalidKey),
            403 => Err(NexusError::PremiumRequired(message())),
            404 => Err(NexusError::NotFound),
            429 => {
                let retry = headers
                    .get("retry-after")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.trim().parse::<i64>().ok())
                    .unwrap_or(3600);
                self.limiter.block(retry);
                Err(NexusError::RateLimited(message()))
            }
            _ => Err(NexusError::Status {
                status,
                message: message(),
            }),
        }
    }

    fn get<T: DeserializeOwned>(&self, path: &str, manual: bool) -> Result<T> {
        self.send(&format!("v1/{path}"), Body::None, manual)
    }

    /// Checks the key and returns the account (name, premium).
    pub fn validate(&self) -> Result<Account> {
        self.get("users/validate.json", true)
    }

    pub fn mod_info(&self, game: &str, mod_id: i64, manual: bool) -> Result<ModInfo> {
        self.get(&format!("games/{game}/mods/{mod_id}.json"), manual)
    }

    pub fn mod_files(&self, game: &str, mod_id: i64, manual: bool) -> Result<FileList> {
        self.get(&format!("games/{game}/mods/{mod_id}/files.json"), manual)
    }

    pub fn file_info(&self, game: &str, mod_id: i64, file_id: i64) -> Result<FileInfo> {
        self.get(
            &format!("games/{game}/mods/{mod_id}/files/{file_id}.json"),
            true,
        )
    }

    /// CDN links for a file. Premium accounts need no `nxm` part; free accounts pass the
    /// `key` and `expires` from the NXM link the user clicked on the website.
    pub fn download_links(
        &self,
        game: &str,
        mod_id: i64,
        file_id: i64,
        nxm: Option<(&str, i64)>,
    ) -> Result<Vec<DownloadLink>> {
        let mut path = format!("games/{game}/mods/{mod_id}/files/{file_id}/download_link.json");
        if let Some((key, expires)) = nxm {
            let key: String = key
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || "-_".contains(*c))
                .collect();
            path.push_str(&format!("?key={key}&expires={expires}"));
        }
        self.get(&path, true)
    }

    /// Mods with changes in the last day, week or month (`1d`, `1w`, `1m`).
    pub fn updated_mods(&self, game: &str, period: &str) -> Result<Vec<UpdatedMod>> {
        let period = match period {
            "1d" | "1w" | "1m" => period,
            _ => "1m",
        };
        self.get(
            &format!("games/{game}/mods/updated.json?period={period}"),
            false,
        )
    }

    /// Changelogs by version (as the author entered them).
    pub fn changelogs(&self, game: &str, mod_id: i64) -> Result<BTreeMap<String, Vec<String>>> {
        // Some mods answer `[]` instead of an object.
        let v: serde_json::Value = self.get(
            &format!("games/{game}/mods/{mod_id}/changelogs.json"),
            false,
        )?;
        Ok(match v {
            serde_json::Value::Object(m) => m
                .into_iter()
                .map(|(k, v)| {
                    let lines = match v {
                        serde_json::Value::Array(a) => a
                            .into_iter()
                            .filter_map(|x| x.as_str().map(str::to_string))
                            .collect(),
                        serde_json::Value::String(s) => vec![s],
                        _ => Vec::new(),
                    };
                    (k, lines)
                })
                .collect(),
            _ => BTreeMap::new(),
        })
    }

    /// The user's endorsements (all games).
    pub fn endorsements(&self) -> Result<Vec<UserEndorsement>> {
        self.get("user/endorsements.json", true)
    }

    /// Endorses (or abstains from) a mod; only on the user's request.
    pub fn endorse(&self, game: &str, mod_id: i64, version: &str, endorse: bool) -> Result<String> {
        let action = if endorse { "endorse" } else { "abstain" };
        #[derive(Deserialize)]
        struct Answer {
            #[serde(default)]
            status: String,
            #[serde(default)]
            message: String,
        }
        let a: Answer = self.send(
            &format!("v1/games/{game}/mods/{mod_id}/{action}.json"),
            Body::Form(&[("version", version)]),
            true,
        )?;
        Ok(if a.status.is_empty() {
            a.message
        } else {
            a.status
        })
    }

    /// A published revision of a collection with its files (`revision`: the newest one if
    /// `None`), in one request however many mods it has.
    pub fn collection(&self, slug: &str, revision: Option<i64>) -> Result<CollectionRevision> {
        let body = collection::request(slug, revision);
        collection::answer(self.send("v2/graphql", Body::Json(&body), true)?)
    }

    /// CDN links for the archive of a collection revision (manifest, patches, bundled mods).
    pub fn collection_links(&self, r: &CollectionRevision) -> Result<Vec<DownloadLink>> {
        let answer: Links = self.send(r.archive_path()?, Body::None, true)?;
        Ok(answer.into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_secure_urls() {
        assert!(check_secure("https://api.nexusmods.com").is_ok());
        assert!(check_secure("http://127.0.0.1:8080/v1").is_ok());
        assert!(check_secure("http://localhost").is_ok());
        assert!(check_secure("http://api.nexusmods.com").is_err());
        assert!(check_secure("http://127.0.0.1.evil.com/").is_err());
        assert!(check_secure("ftp://x").is_err());
    }

    #[test]
    fn identifies_as_striptease() {
        let ua = ClientConfig::default().user_agent();
        assert!(ua.starts_with("STRIPTEASE/"), "{ua}");
        assert!(!ua.to_lowercase().contains("organizer"));
    }

    #[test]
    fn parses_nexus_shapes() {
        let a: Account = serde_json::from_str(
            r#"{"user_id":7,"key":"x","name":"me","is_premium?":true,"is_supporter?":false,"email":null,"profile_url":"https://p"}"#,
        )
        .unwrap();
        assert!(a.is_premium);
        assert_eq!(a.user_id, 7);
        let f: FileList = serde_json::from_str(
            r#"{"files":[{"file_id":5,"name":"Main","version":null,"category_id":1,"category_name":"MAIN","file_name":"a.7z","size_kb":2,"size_in_bytes":null,"uploaded_timestamp":10}],
                "file_updates":[{"old_file_id":4,"new_file_id":5,"old_file_name":"a","new_file_name":"b","uploaded_timestamp":10}]}"#,
        )
        .unwrap();
        assert_eq!(f.files[0].size(), Some(2048));
        assert_eq!(f.files[0].version, "");
        assert_eq!(f.file_updates[0].new_file_id, 5);
    }

    #[test]
    fn reads_one_or_several_links() {
        let l = |v: serde_json::Value| Vec::from(serde_json::from_value::<Links>(v).unwrap());
        assert_eq!(
            l(serde_json::json!({ "download_links": [{ "URI": "a" }, { "URI": "b" }] })).len(),
            2
        );
        assert_eq!(
            l(serde_json::json!({ "download_link": { "URI": "a" } }))[0].uri,
            "a"
        );
        assert_eq!(l(serde_json::json!({ "download_link": "a" }))[0].uri, "a");
    }
}
