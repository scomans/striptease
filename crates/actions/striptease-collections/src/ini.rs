//! The INI tweaks of a collection. The game ignores case in section and key names, so it is
//! ignored here, too. Files are handled as bytes: whatever encoding they have is kept.

use serde::{Deserialize, Serialize};

/// A value the collection sets.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Setting {
    pub section: String,
    pub key: String,
    pub value: String,
}

/// A value the collection has set, and what was there before.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Applied {
    #[serde(flatten)]
    pub setting: Setting,
    pub before: Option<String>,
}

/// The game file a tweak is for: `Shadows [SkyrimPrefs].ini` → `SkyrimPrefs.ini`.
/// `None` for tweaks the curator left optional and for files the game does not have.
pub fn target<'a>(tweak: &str, game_files: &[&'a str]) -> Option<&'a str> {
    let lower = tweak.to_lowercase();
    if lower.starts_with("(optional)") {
        return None;
    }
    let (_, rest) = lower.rsplit_once('[')?;
    let (name, _) = rest.split_once(']')?;
    let name = name.strip_suffix(".ini").unwrap_or(name);
    game_files.iter().copied().find(|f| {
        let f = f.to_lowercase();
        f.strip_suffix(".ini").unwrap_or(&f) == name
    })
}

struct Ini {
    lines: Vec<String>,
    crlf: bool,
}

/// One character per byte, so that any encoding survives the way back.
fn text(bytes: &[u8]) -> String {
    bytes.iter().map(|&b| b as char).collect()
}

fn header(line: &str) -> Option<&str> {
    // A byte order mark sits before the first header.
    let t = line.trim_start_matches("\u{ef}\u{bb}\u{bf}").trim();
    t.strip_prefix('[')?
        .split_once(']')
        .map(|(name, _)| name.trim())
}

fn assignment(line: &str) -> Option<(&str, &str)> {
    let t = line.trim();
    if t.starts_with([';', '#']) {
        return None;
    }
    t.split_once('=').map(|(k, v)| (k.trim(), v.trim()))
}

impl Ini {
    fn new(bytes: &[u8]) -> Self {
        let t = text(bytes);
        Ini {
            lines: t.lines().map(str::to_string).collect(),
            crlf: t.contains("\r\n") || t.is_empty(),
        }
    }

    fn bytes(&self) -> Vec<u8> {
        let end = if self.crlf { "\r\n" } else { "\n" };
        self.lines
            .iter()
            .flat_map(|l| l.chars().chain(end.chars()))
            .map(|c| c as u8)
            .collect()
    }

    /// Where the key is, or where it would go. The game reads its files like Windows does: of
    /// several sections with the same name only the first counts, and in it the first key.
    fn find(&self, section: &str, key: &str) -> Result<usize, Option<usize>> {
        let mut inside = false;
        let mut end = None;
        for (i, l) in self.lines.iter().enumerate() {
            if let Some(h) = header(l) {
                if inside {
                    break;
                }
                inside = h.eq_ignore_ascii_case(section);
                if inside {
                    end = Some(i + 1);
                }
            } else if inside && let Some((k, _)) = assignment(l) {
                end = Some(i + 1);
                if k.eq_ignore_ascii_case(key) {
                    return Ok(i);
                }
            }
        }
        Err(end)
    }

    fn get(&self, section: &str, key: &str) -> Option<String> {
        let i = self.find(section, key).ok()?;
        assignment(&self.lines[i]).map(|(_, v)| v.to_string())
    }

    fn remove(&mut self, section: &str, key: &str) {
        if let Ok(i) = self.find(section, key) {
            self.lines.remove(i);
        }
    }

    fn set(&mut self, s: &Setting) {
        let line = format!("{}={}", s.key, s.value);
        match self.find(&s.section, &s.key) {
            Ok(i) => self.lines[i] = line,
            Err(Some(i)) => self.lines.insert(i, line),
            Err(None) => {
                self.lines.push(format!("[{}]", s.section));
                self.lines.push(line);
            }
        }
    }
}

pub fn settings(tweak: &[u8]) -> Vec<Setting> {
    let mut section = String::new();
    let mut out = Vec::new();
    for l in Ini::new(tweak).lines {
        if let Some(h) = header(&l) {
            section = h.to_string();
        } else if let Some((k, v)) = assignment(&l)
            && !section.is_empty()
            && !k.is_empty()
        {
            out.push(Setting {
                section: section.clone(),
                key: k.to_string(),
                value: v.to_string(),
            });
        }
    }
    out
}

/// Brings a file from the tweaks set earlier (`old`) to the ones of now (`new`). Values the
/// user has changed since stay, and are remembered as such for the next time. Returns the file
/// and what the collection has set in it.
pub fn update(file: &[u8], old: &[Applied], new: &[Setting]) -> (Vec<u8>, Vec<Applied>) {
    let mut ini = Ini::new(file);
    let same = |a: &Setting, b: &Setting| {
        a.section.eq_ignore_ascii_case(&b.section) && a.key.eq_ignore_ascii_case(&b.key)
    };
    let mut users: Vec<&Applied> = Vec::new();
    for a in old {
        let s = &a.setting;
        if ini.get(&s.section, &s.key).as_ref() != Some(&s.value) {
            users.push(a);
            continue;
        }
        match &a.before {
            Some(v) => ini.set(&Setting {
                value: v.clone(),
                ..s.clone()
            }),
            None => ini.remove(&s.section, &s.key),
        }
    }
    let (kept, new): (Vec<&Setting>, Vec<&Setting>) = new
        .iter()
        .partition(|s| users.iter().any(|u| same(&u.setting, s)));
    users.retain(|u| kept.iter().any(|s| same(&u.setting, s)));
    let mut applied: Vec<Applied> = users.into_iter().cloned().collect();
    for s in new {
        // Two tweaks can set the same value: the last one counts, the first one knows what
        // was there before.
        let earlier = applied.iter().position(|a| same(&a.setting, s));
        let before = match earlier {
            Some(i) => applied.remove(i).before,
            None => ini.get(&s.section, &s.key),
        };
        ini.set(s);
        applied.push(Applied {
            setting: s.clone(),
            before,
        });
    }
    (ini.bytes(), applied)
}

#[cfg(test)]
mod tests {
    use super::*;

    const FILES: &[&str] = &["Skyrim.ini", "SkyrimPrefs.ini"];

    #[test]
    fn finds_the_file_of_a_tweak() {
        assert_eq!(target("A b [skyrim].ini", FILES), Some("Skyrim.ini"));
        assert_eq!(
            target("a [1] [SkyrimPrefs].ini", FILES),
            Some("SkyrimPrefs.ini")
        );
        assert_eq!(
            target("x [SkyrimPrefs.ini].ini", FILES),
            Some("SkyrimPrefs.ini")
        );
        assert_eq!(target("(optional).x [Skyrim].ini", FILES), None);
        assert_eq!(target("x [Fallout4].ini", FILES), None);
    }

    #[test]
    fn keeps_what_the_user_changed_every_time() {
        let tweak = settings(b"[A]\nx=1\ny=1\n");
        let (_, mut set) = update(b"[A]\nx=0\ny=0\n", &[], &tweak);
        let mut file = b"[A]\nx=5\ny=1\n".to_vec();
        for _ in 0..3 {
            (file, set) = update(&file, &set, &tweak);
            assert_eq!(file, b"[A]\nx=5\ny=1\n");
        }
        assert_eq!(update(&file, &set, &[]).0, b"[A]\nx=5\ny=0\n");
    }

    #[test]
    fn uses_what_the_game_reads_of_duplicates() {
        let file = b"[A]\nx=1\nx=2\n[B]\nz=1\n[A]\nx=3\ny=3\n";
        let (out, set) = update(file, &[], &settings(b"[A]\nx=7\ny=7\n"));
        assert_eq!(out, b"[A]\nx=7\nx=2\ny=7\n[B]\nz=1\n[A]\nx=3\ny=3\n");
        assert_eq!(update(&out, &set, &[]).0, file);
    }

    #[test]
    fn applies_and_takes_back() {
        let file =
            b"\xef\xbb\xbf[General]\r\nsLanguage=\xc4\r\nuGrids=5\r\n\r\n[Display]\r\nx=1\r\n";
        let tweak = settings(b"[general]\nugrids=7\nnew=1\n; no=1\n[Fresh]\na = b=c\n");
        assert_eq!(tweak.len(), 3);
        let (out, set) = update(file, &[], &tweak);
        let want = b"\xef\xbb\xbf[General]\r\nsLanguage=\xc4\r\nugrids=7\r\nnew=1\r\n\r\n[Display]\r\nx=1\r\n[Fresh]\r\na=b=c\r\n";
        assert_eq!(out, want);
        assert_eq!(set[0].before.as_deref(), Some("5"));
        // Without tweaks, the old values are back; an empty section remains.
        let (back, set) = update(&out, &set, &[]);
        assert!(set.is_empty());
        assert_eq!(
            settings(&back),
            settings(&file[3..])
                .into_iter()
                .map(|mut s| {
                    if s.key == "uGrids" {
                        s.key = "ugrids".into();
                    }
                    s
                })
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn keeps_what_the_user_changed() {
        let (out, set) = update(b"[A]\nx=1\ny=1\n", &[], &settings(b"[A]\nx=2\ny=2\n"));
        let edited = text(&out).replace("x=2", "x=9").into_bytes();
        let (out, set) = update(&edited, &set, &settings(b"[A]\nx=3\ny=3\n"));
        assert_eq!(out, b"[A]\nx=9\ny=3\n");
        // The user's value is still known as one the collection had set.
        assert_eq!(set.len(), 2);
        assert_eq!(update(&out, &set, &[]).0, b"[A]\nx=9\ny=1\n");
    }
}
