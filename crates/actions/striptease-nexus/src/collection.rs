//! Collections in Nexus' GraphQL API: what a revision consists of. How its mods are installed
//! is in the manifest inside the revision's archive.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::meta::DownloadInfo;
use crate::{NexusError, Result};

const QUERY: &str = "query($slug: String, $revision: Int) {
  collectionRevision(slug: $slug, revision: $revision, viewAdultContent: true) {
    revisionNumber downloadLink modCount totalSize adultContent
    gameVersions { reference }
    collection { name summary slug user { name } game { domainName } }
    externalResources { name }
    modFiles { fileId optional file {
      modId name version categoryId sizeInBytes uri
      mod { name modCategory { categoryId } }
    } }
  }
}";

/// One file of a revision, with everything the download list wants to know about it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionFile {
    pub info: DownloadInfo,
    /// Archive name on Nexus.
    pub file_name: String,
    pub size: u64,
    pub optional: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionRevision {
    pub slug: String,
    pub game: String,
    pub name: String,
    pub summary: String,
    pub author: String,
    pub revision: i64,
    /// Bytes to download.
    pub size: u64,
    pub adult: bool,
    /// Game versions the curator made it for.
    pub game_versions: Vec<String>,
    /// Files from other places than Nexus.
    pub external: Vec<String>,
    pub files: Vec<CollectionFile>,
    #[serde(skip)]
    download_link: String,
}

impl CollectionRevision {
    /// Path of the request for the archive's links, relative to the API host.
    pub(crate) fn archive_path(&self) -> Result<&str> {
        let ok = |c: char| c.is_ascii_alphanumeric() || "/_-".contains(c);
        self.download_link
            .strip_prefix('/')
            .filter(|p| p.starts_with("v2/collections/") && p.chars().all(ok))
            .ok_or_else(|| NexusError::Json("no download link for the collection".into()))
    }
}

pub(crate) fn request(slug: &str, revision: Option<i64>) -> Value {
    json!({ "query": QUERY, "variables": { "slug": slug, "revision": revision } })
}

fn text(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}

/// Large numbers come as strings.
fn number(v: &Value) -> u64 {
    v.as_u64()
        .or_else(|| v.as_str()?.parse().ok())
        .unwrap_or_default()
}

fn names<'a>(v: &'a Value, key: &'a str) -> impl Iterator<Item = String> + 'a {
    let list = v.as_array().into_iter().flatten();
    list.map(move |x| text(&x[key])).filter(|n| !n.is_empty())
}

fn file(v: &Value) -> Option<CollectionFile> {
    let f = &v["file"];
    let file_id = v["fileId"].as_i64()?;
    Some(CollectionFile {
        info: DownloadInfo {
            // Not in the answer; whoever queues the file knows it from the manifest.
            game_name: String::new(),
            mod_id: f["modId"].as_i64()?,
            file_id,
            mod_name: text(&f["mod"]["name"]),
            name: text(&f["name"]),
            version: text(&f["version"]),
            file_category: number(&f["categoryId"]) as u32,
            category: number(&f["mod"]["modCategory"]["categoryId"]) as u32,
            description: String::new(),
        },
        file_name: text(&f["uri"]),
        size: number(&f["sizeInBytes"]),
        optional: v["optional"] == true,
    })
}

pub(crate) fn answer(v: Value) -> Result<CollectionRevision> {
    if let Some(e) = v["errors"].get(0) {
        return Err(if e["extensions"]["code"] == "NOT_FOUND" {
            NexusError::NotFound
        } else {
            NexusError::Json(text(&e["message"]))
        });
    }
    let r = &v["data"]["collectionRevision"];
    let c = &r["collection"];
    let revision = r["revisionNumber"]
        .as_i64()
        .ok_or_else(|| NexusError::Json("no collection revision".into()))?;
    Ok(CollectionRevision {
        slug: text(&c["slug"]),
        game: text(&c["game"]["domainName"]),
        name: text(&c["name"]),
        summary: text(&c["summary"]),
        author: text(&c["user"]["name"]),
        revision,
        size: number(&r["totalSize"]),
        adult: r["adultContent"] == true,
        game_versions: names(&r["gameVersions"], "reference").collect(),
        external: names(&r["externalResources"], "name").collect(),
        files: r["modFiles"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(file)
            .collect(),
        download_link: text(&r["downloadLink"]),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_revision() {
        let r = answer(json!({ "data": { "collectionRevision": {
            "revisionNumber": 120, "downloadLink": "/v2/collections/1/revisions/2/download_link",
            "totalSize": "58429295611", "adultContent": false,
            "gameVersions": [{ "reference": "1.6.1170.0" }],
            "collection": { "name": "C", "summary": null, "slug": "abc", "user": { "name": "me" },
                            "game": { "domainName": "skyrimspecialedition" } },
            "externalResources": [{ "name": "x.7z" }],
            "modFiles": [
              { "fileId": 5, "optional": true, "file": { "modId": 4, "name": "F", "version": "1",
                "categoryId": 1, "sizeInBytes": "26292", "uri": "F-4-1.rar",
                "mod": { "name": "M", "modCategory": { "categoryId": 84 } } } },
              { "fileId": 6, "optional": false, "file": null }
            ] } } }))
        .unwrap();
        assert_eq!((r.revision, r.size), (120, 58_429_295_611));
        assert_eq!(r.files.len(), 1);
        let f = &r.files[0];
        assert_eq!((f.info.mod_id, f.info.file_id, f.info.category), (4, 5, 84));
        assert_eq!((f.size, f.file_name.as_str()), (26292, "F-4-1.rar"));
        assert!(r.archive_path().is_ok());
    }

    #[test]
    fn the_archive_link_stays_on_the_api_host() {
        let with = |link: &str| {
            answer(json!({ "data": { "collectionRevision": {
                "revisionNumber": 1, "downloadLink": link } } }))
            .unwrap()
        };
        assert!(with("@evil.test/v2/collections/x").archive_path().is_err());
        assert!(with("/v2/collections/../users?x=1").archive_path().is_err());
        assert!(with("").archive_path().is_err());
    }

    #[test]
    fn reports_errors() {
        let e = json!({ "errors": [{ "message": "Collection not found",
            "extensions": { "code": "NOT_FOUND" } }], "data": null });
        assert!(matches!(answer(e), Err(NexusError::NotFound)));
        assert!(answer(json!({ "data": null })).is_err());
    }
}
