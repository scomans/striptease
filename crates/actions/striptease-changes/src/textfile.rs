//! Text files as the `editFile` operation sees them: decoding that survives a round trip,
//! edits by exact text, and the line diff the user approves.
//!
//! Mods come with UTF-8 and Windows-1252 files and both kinds of line ends. Everything an
//! edit does not touch must stay byte for byte the same, so the encoding is kept and the
//! edits (written with `\n`) take over the line ends of the file.

use serde::{Deserialize, Serialize};

use crate::{ChangeError, Result};

/// Larger files are data, not configuration.
const MAX_BYTES: usize = 1 << 20;
/// More changed lines than anyone reviews before approving.
const MAX_CHANGED_LINES: usize = 2000;
/// Unchanged lines shown around a change.
const CONTEXT: usize = 3;
/// Above this many cells the changed block is shown as replaced as a whole.
const MAX_LCS_CELLS: usize = 4_000_000;
/// Files the AI may read and edit.
const EXTENSIONS: &[&str] = &["ini", "txt", "json", "toml", "yaml", "yml", "xml", "cfg"];

/// Replaces one piece of text. `find` must occur exactly once.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TextEdit {
    pub find: String,
    pub replace: String,
}

/// Whether a path names a configuration file by its extension.
pub fn is_config_path(path: &str) -> bool {
    path.rsplit_once('.')
        .is_some_and(|(_, e)| EXTENSIONS.contains(&e.to_ascii_lowercase().as_str()))
}

fn invalid(msg: impl Into<String>) -> ChangeError {
    ChangeError::Invalid(msg.into())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextFile {
    text: String,
    utf8: bool,
}

impl TextFile {
    pub fn decode(bytes: &[u8]) -> Result<Self> {
        if bytes.len() > MAX_BYTES {
            return Err(invalid("the file is larger than 1 MiB"));
        }
        // UTF-16 and binary files contain zero bytes.
        if bytes.contains(&0) {
            return Err(invalid("not a UTF-8 or Windows-1252 text file"));
        }
        Ok(match std::str::from_utf8(bytes) {
            Ok(t) => Self {
                text: t.to_string(),
                utf8: true,
            },
            Err(_) => Self {
                text: encoding_rs::WINDOWS_1252
                    .decode_without_bom_handling(bytes)
                    .0
                    .into_owned(),
                utf8: false,
            },
        })
    }

    /// The text with `\n` line ends and without a byte order mark.
    pub fn plain(&self) -> String {
        self.text
            .trim_start_matches('\u{feff}')
            .replace("\r\n", "\n")
    }

    /// Applies the edits one after the other.
    pub fn edited(&self, edits: &[TextEdit]) -> Result<Self> {
        let crlf = self.text.contains("\r\n");
        let native = |t: &str| {
            let t = t.replace("\r\n", "\n");
            if crlf { t.replace('\n', "\r\n") } else { t }
        };
        let mut text = self.text.clone();
        for (i, e) in edits.iter().enumerate() {
            let find = native(&e.find);
            let mut hits = text.match_indices(&find).map(|(at, _)| at);
            let at = match (hits.next(), hits.next()) {
                (Some(at), None) => at,
                (None, _) => {
                    return Err(invalid(format!(
                        "edit {}: the text to find is not in the file",
                        i + 1
                    )));
                }
                _ => {
                    return Err(invalid(format!(
                        "edit {}: the text to find occurs more than once; include more of the lines around it",
                        i + 1
                    )));
                }
            };
            text.replace_range(at..at + find.len(), &native(&e.replace));
        }
        Ok(Self {
            text,
            utf8: self.utf8,
        })
    }

    pub fn encode(&self) -> Result<Vec<u8>> {
        let bytes = if self.utf8 {
            self.text.clone().into_bytes()
        } else {
            let (bytes, _, lossy) = encoding_rs::WINDOWS_1252.encode(&self.text);
            if lossy {
                return Err(invalid(
                    "the file is Windows-1252 text and cannot hold one of the new characters",
                ));
            }
            bytes.into_owned()
        };
        if bytes.len() > MAX_BYTES {
            return Err(invalid("the file would be larger than 1 MiB"));
        }
        Ok(bytes)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LineKind {
    Same,
    Removed,
    Added,
    /// Unchanged lines that are left out.
    Gap,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DiffLine {
    pub kind: LineKind,
    /// Line number, in the old file for removed lines and in the new one otherwise.
    pub line: usize,
    pub text: String,
}

/// Line diff of two texts with a few unchanged lines around each change. Never shortened:
/// a change too large to review is an error.
pub fn diff(before: &str, after: &str) -> Result<Vec<DiffLine>> {
    let a: Vec<&str> = before.split_terminator('\n').collect();
    let b: Vec<&str> = after.split_terminator('\n').collect();
    let mut all = Vec::new();
    let mut push = |kind, line: usize, text: &str| {
        all.push(DiffLine {
            kind,
            line: line + 1,
            text: text.to_string(),
        });
    };
    let start = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let tail = a[start..]
        .iter()
        .rev()
        .zip(b[start..].iter().rev())
        .take_while(|(x, y)| x == y)
        .count();
    let (a_end, b_end) = (a.len() - tail, b.len() - tail);
    for (i, line) in b[..start].iter().enumerate() {
        push(LineKind::Same, i, line);
    }
    let common = common_lines(&a[start..a_end], &b[start..b_end]);
    let (mut i, mut j) = (start, start);
    let end = (a_end - start, b_end - start);
    for (x, y) in common.into_iter().chain([end]) {
        while i < start + x {
            push(LineKind::Removed, i, a[i]);
            i += 1;
        }
        while j < start + y {
            push(LineKind::Added, j, b[j]);
            j += 1;
        }
        if (x, y) != end {
            push(LineKind::Same, j, b[j]);
            i += 1;
            j += 1;
        }
    }
    for (j, line) in b.iter().enumerate().skip(b_end) {
        push(LineKind::Same, j, line);
    }
    let changed = all.iter().filter(|l| l.kind != LineKind::Same).count();
    if changed > MAX_CHANGED_LINES {
        return Err(invalid(format!(
            "{changed} changed lines are too many to review; at most {MAX_CHANGED_LINES}"
        )));
    }
    Ok(fold(all))
}

/// Index pairs of a longest common subsequence.
fn common_lines(a: &[&str], b: &[&str]) -> Vec<(usize, usize)> {
    let w = b.len() + 1;
    if a.is_empty() || b.is_empty() || (a.len() + 1) * w > MAX_LCS_CELLS {
        return Vec::new();
    }
    let mut len = vec![0u32; (a.len() + 1) * w];
    for i in (0..a.len()).rev() {
        for j in (0..b.len()).rev() {
            len[i * w + j] = if a[i] == b[j] {
                len[(i + 1) * w + j + 1] + 1
            } else {
                len[(i + 1) * w + j].max(len[i * w + j + 1])
            };
        }
    }
    let (mut i, mut j) = (0, 0);
    let mut out = Vec::new();
    while i < a.len() && j < b.len() {
        if a[i] == b[j] {
            out.push((i, j));
            i += 1;
            j += 1;
        } else if len[(i + 1) * w + j] >= len[i * w + j + 1] {
            i += 1;
        } else {
            j += 1;
        }
    }
    out
}

/// Replaces unchanged lines far from any change by a gap.
fn fold(all: Vec<DiffLine>) -> Vec<DiffLine> {
    let mut near = vec![false; all.len()];
    for (i, _) in all
        .iter()
        .enumerate()
        .filter(|(_, l)| l.kind != LineKind::Same)
    {
        let to = (i + CONTEXT + 1).min(all.len());
        near[i.saturating_sub(CONTEXT)..to].fill(true);
    }
    let mut out: Vec<DiffLine> = Vec::new();
    for (l, near) in all.into_iter().zip(near) {
        if near {
            out.push(l);
        } else if out.last().is_none_or(|p| p.kind != LineKind::Gap) {
            out.push(DiffLine {
                kind: LineKind::Gap,
                line: l.line,
                text: String::new(),
            });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn edit(find: &str, replace: &str) -> TextEdit {
        TextEdit {
            find: find.into(),
            replace: replace.into(),
        }
    }

    fn after(bytes: &[u8], edits: &[TextEdit]) -> Result<Vec<u8>> {
        TextFile::decode(bytes)?.edited(edits)?.encode()
    }

    #[test]
    fn edits_keep_line_ends_encoding_and_bom() {
        let e = [edit("a=1\nb=2", "a=1\nb=3\nc=4")];
        assert_eq!(
            after(b"[X]\r\na=1\r\nb=2\r\n", &e).unwrap(),
            b"[X]\r\na=1\r\nb=3\r\nc=4\r\n"
        );
        // 0xFC is "ü" in Windows-1252, 0x81 is not assigned there.
        assert_eq!(
            after(b"; f\xfcr \x81\na=1\n", &[edit("a=1", "a=\u{e4}")]).unwrap(),
            b"; f\xfcr \x81\na=\xe4\n"
        );
        assert!(after(b"\xfc a=1", &[edit("a=1", "\u{4e2d}")]).is_err());
        let bom = "\u{feff}a=1\n".as_bytes();
        assert_eq!(
            after(bom, &[edit("a=1", "a=2")]).unwrap(),
            "\u{feff}a=2\n".as_bytes()
        );
        assert_eq!(TextFile::decode(bom).unwrap().plain(), "a=1\n");
    }

    #[test]
    fn find_must_be_unique() {
        assert!(after(b"a=1\na=1\n", &[edit("a=1", "a=2")]).is_err());
        assert!(after(b"a=1\n", &[edit("b=1", "b=2")]).is_err());
        // Later edits see the result of earlier ones.
        assert_eq!(
            after(b"a=1", &[edit("a=1", "b=1"), edit("b=1", "c=1")]).unwrap(),
            b"c=1"
        );
    }

    #[test]
    fn refuses_what_is_not_text() {
        assert!(TextFile::decode(b"a\0b\0").is_err());
        assert!(TextFile::decode(&vec![b'a'; MAX_BYTES + 1]).is_err());
        assert!(is_config_path("SKSE/Plugins/A.INI"));
        assert!(!is_config_path("SKSE/Plugins/A.dll"));
        assert!(!is_config_path("ini"));
    }

    fn shown(before: &str, after: &str) -> Vec<String> {
        diff(before, after)
            .unwrap()
            .into_iter()
            .map(|l| {
                let sign = match l.kind {
                    LineKind::Same => ' ',
                    LineKind::Removed => '-',
                    LineKind::Added => '+',
                    LineKind::Gap => '~',
                };
                format!("{sign}{}{}", l.line, l.text)
            })
            .collect()
    }

    #[test]
    fn diff_shows_changes_with_context() {
        let before = "a\nb\nc\nd\ne\nf\ng\nh\ni\n";
        assert_eq!(
            shown(before, &before.replace("e\n", "E\n")),
            [
                "~1", " 2b", " 3c", " 4d", "-5e", "+5E", " 6f", " 7g", " 8h", "~9"
            ]
        );
        // Two changes with a common line between them.
        assert_eq!(
            shown("a\nb\nc\n", "x\nb\ny\n"),
            ["-1a", "+1x", " 2b", "-3c", "+3y"]
        );
        assert_eq!(shown("", "a\nb\n"), ["+1a", "+2b"]);
        assert_eq!(shown("a\n", "a\nb\n"), [" 1a", "+2b"]);
        assert_eq!(shown("a\nb\n", "a\n"), [" 1a", "-2b"]);
    }

    #[test]
    fn diff_refuses_what_nobody_reviews() {
        let long: String = (0..=MAX_CHANGED_LINES).map(|i| format!("{i}\n")).collect();
        assert!(diff("", &long).is_err());
    }
}
