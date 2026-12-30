//! Building a ReShade mod from its setup program: the shader packages to choose from, and
//! the finished archive in the downloads folder, which installs like any other.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};

use napi::bindgen_prelude::AsyncTask;
use napi_derive::napi;
use rayon::prelude::*;
use serde_json::json;
use striptease_installer::reshade::{Builder, Needs, PACKAGES_URL, Package, Preset, setup_version};
use striptease_nexus::{api, transfer};

use crate::edit::check_writable;
use crate::install::archive_path;
use crate::{Job, Json, err, session};

/// A folder for downloads that is gone afterwards.
struct Scratch(PathBuf);

impl Scratch {
    fn new() -> napi::Result<Self> {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("striptease-reshade-{}-{n}", std::process::id()));
        // Left over from a crashed run with the same id: a partial file would be continued.
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).map_err(err)?;
        Ok(Self(dir))
    }

    fn fetch(&self, url: &str, name: &str) -> napi::Result<PathBuf> {
        let file = self.0.join(name);
        let agent = api::download_agent(&Default::default());
        transfer::fetch(&agent, url, &file, &Default::default())
            .map_err(|e| err(format!("{url}: {e}")))?;
        Ok(file)
    }

    fn packages(&self) -> napi::Result<Vec<Package>> {
        let list = fs::read(self.fetch(PACKAGES_URL, "packages.ini")?).map_err(err)?;
        let packages = Package::parse_list(&String::from_utf8_lossy(&list));
        if packages.is_empty() {
            return Err(err("ReShade's package list is empty or has a new format"));
        }
        Ok(packages)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn read_presets(files: &[String]) -> napi::Result<Vec<Preset>> {
    let mut out: Vec<Preset> = Vec::new();
    for f in files {
        for p in Preset::read(Path::new(f)).map_err(err)? {
            if !out.iter().any(|o| o.name.eq_ignore_ascii_case(&p.name)) {
                out.push(p);
            }
        }
    }
    Ok(out)
}

/// ReShade's shader packages (its current list from the web), the presets found in
/// `presets` (`.ini` files or archives with some) and the packages these need.
#[napi(ts_return_type = "Promise<any>")]
pub fn reshade_options(file: String, presets: Vec<String>) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let presets = read_presets(&presets)?;
        let packages = Scratch::new()?.packages()?;
        let needs = Needs::of(&presets, &packages);
        Ok(Json(json!({
            "version": setup_version(Path::new(&file)),
            "packages": packages.iter().map(|p| json!({
                "name": p.name,
                "description": p.description,
                "repository": p.repository,
                "required": p.required,
                "preselected": p.preselected,
                "needed": needs.packages.contains(&p.name),
            })).collect::<Vec<_>>(),
            "presets": presets.iter().map(|p| &p.name).collect::<Vec<_>>(),
            "missing": needs.missing,
        })))
    })
}

/// Downloads the named packages and writes the finished mod as an archive into the
/// downloads folder. The first preset becomes the active one. Returns the file name.
#[napi(ts_return_type = "Promise<string>")]
pub fn reshade_build(
    handle: u32,
    file: String,
    packages: Vec<String>,
    presets: Vec<String>,
) -> AsyncTask<Job<String>> {
    Job::new(move || {
        let s = session(handle)?;
        check_writable(&s)?;
        let presets = read_presets(&presets)?;
        let scratch = Scratch::new()?;
        let all = scratch.packages()?;
        let chosen: Vec<&Package> = all
            .iter()
            .filter(|p| p.required || packages.contains(&p.name))
            .collect();
        let packages = chosen
            .par_iter()
            .enumerate()
            .map(|(i, p)| Ok((*p, scratch.fetch(&p.url, &format!("{i}.zip"))?)))
            .collect::<napi::Result<Vec<_>>>()?;
        Builder {
            setup: &archive_path(&s, &file),
            packages,
            presets,
        }
        .build(&s.profile.instance.downloads_dir)
        .map_err(err)
    })
}
