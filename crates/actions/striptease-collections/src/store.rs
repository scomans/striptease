//! `.striptease/collections/<slug>/`: where the state of an installed collection is kept,
//! together with files that belong to one of its revisions.

use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex, MutexGuard};

use striptease_core::fsutil::write_atomic;

use crate::{CollectionError, State};

const STATE: &str = "state.json";

/// (from, to), in the order they happened.
type Renames = Vec<(String, String)>;

/// The collections being worked on, with the mods renamed since their state was saved last.
/// Held while a state is saved or mods are renamed in it, so that no rename gets lost between
/// a [`Work`]'s copy of the state and the stored one.
static IN_USE: LazyLock<Mutex<HashMap<Store, Renames>>> = LazyLock::new(Default::default);

fn in_use() -> MutexGuard<'static, HashMap<Store, Renames>> {
    IN_USE.lock().unwrap_or_else(|p| p.into_inner())
}

fn root(data_dir: &Path) -> PathBuf {
    data_dir.join("collections")
}

/// The folder of one collection. `data_dir` is always the instance's `.striptease` folder.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Store {
    dir: PathBuf,
}

impl Store {
    pub fn new(data_dir: &Path, slug: &str) -> Result<Self, CollectionError> {
        // It becomes a folder name, and it comes from a link.
        if slug.is_empty() || !slug.chars().all(|c| c.is_ascii_alphanumeric()) {
            return Err(CollectionError::Slug);
        }
        Ok(Store {
            dir: root(data_dir).join(slug),
        })
    }

    /// Every collection installed in the instance, by name.
    pub fn all(data_dir: &Path) -> Vec<(Store, State)> {
        let dirs = fs::read_dir(root(data_dir)).into_iter().flatten().flatten();
        let mut out: Vec<(Store, State)> = dirs
            .filter_map(|e| {
                let store = Store { dir: e.path() };
                let state = store.state().ok()??;
                Some((store, state))
            })
            .collect();
        out.sort_by_key(|(_, s)| s.name.to_lowercase());
        out
    }

    pub fn state(&self) -> Result<Option<State>, CollectionError> {
        match fs::read(self.dir.join(STATE)) {
            Ok(b) => Ok(Some(
                serde_json::from_slice(&b).map_err(CollectionError::State)?,
            )),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    /// The state of a collection that has to be installed.
    pub fn installed(&self) -> Result<State, CollectionError> {
        self.state()?.ok_or(CollectionError::NotInstalled)
    }

    pub fn save(&self, state: &State) -> Result<(), CollectionError> {
        let json = serde_json::to_vec_pretty(state).map_err(CollectionError::State)?;
        Ok(write_atomic(&self.dir.join(STATE), &json)?)
    }

    /// Starts longer work on the collection. Fails while other work on it goes on.
    pub fn work(&self) -> Result<(Work, State), CollectionError> {
        let mut used = in_use();
        if used.contains_key(self) {
            return Err(CollectionError::InUse);
        }
        let state = self.installed()?;
        used.insert(self.clone(), Renames::new());
        Ok((Work(self.clone()), state))
    }

    /// Fails while the collection is being worked on.
    pub fn check_idle(&self) -> Result<(), CollectionError> {
        match in_use().contains_key(self) {
            true => Err(CollectionError::InUse),
            false => Ok(()),
        }
    }

    /// Follows a mod the user renames, also in collections being worked on.
    pub fn follow_mod(data_dir: &Path, from: &str, to: &str) -> Result<(), CollectionError> {
        let mut used = in_use();
        for (store, mut state) in Store::all(data_dir) {
            if let Some(renames) = used.get_mut(&store) {
                renames.push((from.to_string(), to.to_string()));
            }
            if state.rename_mod(from, to) {
                store.save(&state)?;
            }
        }
        Ok(())
    }

    fn of_profile(data_dir: &Path, profile: &str) -> impl Iterator<Item = (Store, State)> {
        let all = Store::all(data_dir).into_iter();
        all.filter(move |(_, s)| s.profile.eq_ignore_ascii_case(profile))
    }

    /// Fails while a collection is being installed in the profile.
    pub fn check_profile_idle(data_dir: &Path, profile: &str) -> Result<(), CollectionError> {
        Store::of_profile(data_dir, profile).try_for_each(|(store, _)| store.check_idle())
    }

    /// Follows a profile the user has renamed.
    pub fn follow_profile(data_dir: &Path, from: &str, to: &str) -> Result<(), CollectionError> {
        for (store, mut state) in Store::of_profile(data_dir, from) {
            state.profile = to.to_string();
            store.save(&state)?;
        }
        Ok(())
    }

    /// The path of a file that belongs to a revision; its folder exists.
    pub fn file(&self, revision: i64, kind: &str) -> Result<PathBuf, CollectionError> {
        fs::create_dir_all(&self.dir)?;
        Ok(self.dir.join(format!("{revision}.{kind}")))
    }

    /// Removes what belongs to other revisions than `keep`.
    pub fn tidy(&self, keep: i64) {
        let own = format!("{keep}.");
        for e in fs::read_dir(&self.dir).into_iter().flatten().flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with(|c: char| c.is_ascii_digit()) && !name.starts_with(&own) {
                let p = e.path();
                let _ = if p.is_dir() {
                    fs::remove_dir_all(p)
                } else {
                    fs::remove_file(p)
                };
            }
        }
    }

    /// Moves the folder to the instance's trash.
    pub fn discard(self, data_dir: &Path) -> Result<(), CollectionError> {
        let trash = data_dir.join("trash").join("collections");
        fs::create_dir_all(&trash)?;
        let slug = self.dir.file_name().unwrap_or_default().to_string_lossy();
        let to = (1..)
            .map(|n| trash.join(format!("{slug}-{n}")))
            .find(|p| !p.exists())
            .unwrap_or_else(|| trash.join(&*slug));
        Ok(fs::rename(&self.dir, to)?)
    }
}

/// Longer work on a collection with a copy of its state. Ends when it is dropped.
#[derive(Debug)]
pub struct Work(Store);

impl Work {
    /// Brings the copy up to date with mods renamed in the meantime.
    pub fn catch_up(&self, state: &mut State) {
        self.take_renames(&mut in_use(), state);
    }

    fn take_renames(&self, used: &mut HashMap<Store, Renames>, state: &mut State) {
        for (from, to) in used.get_mut(&self.0).into_iter().flat_map(std::mem::take) {
            state.rename_mod(&from, &to);
        }
    }

    pub fn save(&self, state: &mut State) -> Result<(), CollectionError> {
        let mut used = in_use();
        self.take_renames(&mut used, state);
        self.0.save(state)
    }
}

impl Drop for Work {
    fn drop(&mut self) {
        in_use().remove(&self.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Entry, Progress};

    #[test]
    fn keeps_the_state() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::new(tmp.path(), "abc1").unwrap();
        assert!(store.state().unwrap().is_none());
        assert!(matches!(
            store.installed(),
            Err(CollectionError::NotInstalled)
        ));
        for f in ["1.archive", "2.archive"] {
            let (revision, kind) = f.split_once('.').unwrap();
            let p = store.file(revision.parse().unwrap(), kind).unwrap();
            fs::write(p, f).unwrap();
        }
        let state = State {
            name: "C".into(),
            entries: vec![Entry {
                progress: Progress::Done,
                mod_name: "Old".into(),
                ..Default::default()
            }],
            ..Default::default()
        };
        store.save(&state).unwrap();
        store.tidy(2);
        assert!(!store.file(1, "archive").unwrap().exists());
        assert!(store.file(2, "archive").unwrap().exists());

        assert_eq!(Store::all(tmp.path()).len(), 1);
        store.clone().discard(tmp.path()).unwrap();
        assert!(Store::all(tmp.path()).is_empty());
        assert!(
            tmp.path()
                .join("trash/collections/abc1-1/state.json")
                .is_file()
        );
    }

    #[test]
    fn follows_renames_while_it_is_worked_on() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::new(tmp.path(), "abc2").unwrap();
        let done = |name: &str| Entry {
            progress: Progress::Done,
            mod_name: name.into(),
            ..Default::default()
        };
        store.file(1, "archive").unwrap();
        store
            .save(&State {
                profile: "Main".into(),
                entries: vec![done("A"), Entry::default()],
                ..Default::default()
            })
            .unwrap();
        let (work, mut state) = store.work().unwrap();
        assert!(matches!(store.work(), Err(CollectionError::InUse)));
        assert!(Store::check_profile_idle(tmp.path(), "main").is_err());
        assert!(Store::check_profile_idle(tmp.path(), "Other").is_ok());

        // One mod is stored, the other one only known to the work.
        state.entries[1] = done("B");
        Store::follow_mod(tmp.path(), "A", "A2").unwrap();
        Store::follow_mod(tmp.path(), "B", "B2").unwrap();
        work.save(&mut state).unwrap();
        let names = |s: &State| s.mods().map(str::to_string).collect::<Vec<_>>();
        assert_eq!(names(&store.installed().unwrap()), ["A2", "B2"]);
        // A new mod gets the name that is free again.
        state.entries[0] = done("A");
        work.save(&mut state).unwrap();
        assert_eq!(names(&store.installed().unwrap()), ["A", "B2"]);

        drop(work);
        store.check_idle().unwrap();
        Store::follow_mod(tmp.path(), "A", "A3").unwrap();
        Store::follow_profile(tmp.path(), "Main", "New").unwrap();
        let state = store.installed().unwrap();
        assert_eq!(names(&state), ["A3", "B2"]);
        assert_eq!(state.profile, "New");
    }

    #[test]
    fn slugs_are_no_paths() {
        for bad in ["", "..", "a/b", "a\\b", "a.b"] {
            assert!(Store::new(Path::new("x"), bad).is_err(), "{bad}");
        }
    }
}
