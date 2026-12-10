//! Update check for mods hosted on GitHub (PLAN Phase 9, own source URL): the newest
//! release of the repository in the mod's `url`, compared with the installed version.
//! Uses the public API without a login (60 requests per hour and address).

use std::time::Duration;

use serde::Deserialize;

use crate::api::{ClientConfig, api_agent};

/// Owner and name of `https://github.com/<owner>/<repo>[/…]`.
pub fn parse_repo(url: &str) -> Option<(String, String)> {
    let rest = url
        .trim()
        .strip_prefix("https://")
        .or_else(|| url.trim().strip_prefix("http://"))?;
    let rest = rest
        .strip_prefix("www.github.com/")
        .or_else(|| rest.strip_prefix("github.com/"))?;
    let mut parts = rest.split(['/', '?', '#']);
    let owner = parts.next().filter(|s| valid_part(s))?;
    let repo = parts.next()?;
    let repo = repo.strip_suffix(".git").unwrap_or(repo);
    valid_part(repo).then(|| (owner.to_string(), repo.to_string()))
}

fn valid_part(s: &str) -> bool {
    !s.is_empty()
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// The newest published release of a repository.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Release {
    pub tag_name: String,
    #[serde(default)]
    pub name: Option<String>,
    pub html_url: String,
    #[serde(default)]
    pub prerelease: bool,
}

impl Release {
    /// The tag without a leading `v` (`v1.2.0` → `1.2.0`), as a version.
    pub fn version(&self) -> String {
        let t = self.tag_name.trim();
        match t.strip_prefix(['v', 'V']) {
            Some(rest) if rest.starts_with(|c: char| c.is_ascii_digit()) => rest.to_string(),
            _ => t.to_string(),
        }
    }
}

/// `releases/latest` of a repository (the newest non-draft, non-prerelease release).
/// `Ok(None)`: the repository has no release.
pub fn latest_release(
    cfg: &ClientConfig,
    owner: &str,
    repo: &str,
) -> Result<Option<Release>, String> {
    let agent = api_agent(cfg);
    let url = format!("https://api.github.com/repos/{owner}/{repo}/releases/latest");
    let mut res = agent
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .config()
        .timeout_global(Some(Duration::from_secs(30)))
        .build()
        .call()
        .map_err(|e| format!("network error: {e}"))?;
    match res.status().as_u16() {
        200 => res
            .body_mut()
            .read_json::<Release>()
            .map(Some)
            .map_err(|e| format!("unexpected answer from GitHub: {e}")),
        404 => Ok(None),
        403 | 429 => {
            Err("GitHub rate limit reached (60 requests per hour); try again later".into())
        }
        s => Err(format!("GitHub answered {s}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_repo_from_urls() {
        let ok = |u: &str| parse_repo(u);
        assert_eq!(
            ok("https://github.com/owner/repo"),
            Some(("owner".into(), "repo".into()))
        );
        assert_eq!(
            ok("https://github.com/owner/repo/releases/tag/v1"),
            Some(("owner".into(), "repo".into()))
        );
        assert_eq!(
            ok("https://www.github.com/o/r.git?x=1"),
            Some(("o".into(), "r".into()))
        );
        assert_eq!(ok("https://github.com/owner"), None);
        assert_eq!(ok("https://example.com/owner/repo"), None);
        assert_eq!(ok("https://github.com/o w/repo"), None);
    }

    #[test]
    fn tag_becomes_version() {
        let r = |t: &str| Release {
            tag_name: t.into(),
            name: None,
            html_url: String::new(),
            prerelease: false,
        };
        assert_eq!(r("v1.2.0").version(), "1.2.0");
        assert_eq!(r("1.2").version(), "1.2");
        assert_eq!(r("verbose").version(), "verbose");
    }
}
