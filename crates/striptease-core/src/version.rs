//! Comparing mod version strings as they appear on Nexus and in `meta.ini`.
//!
//! Versions are free text ("1.2.3", "v2.0", "1.0a", "2.1.0-beta", "1.6.1170"). They are
//! split into number and word runs; separators are ignored. Numbers compare by value,
//! words case-insensitively. Missing trailing parts count as zero, so "1.0" equals
//! "1.0.0". A trailing pre-release word (alpha, beta, rc, …) sorts before the release,
//! any other trailing word ("1.0a", a hotfix letter) after it.

use std::cmp::Ordering;

#[derive(Debug, Clone, PartialEq, Eq)]
enum Part {
    Num(u64),
    Word(String),
}

const PRERELEASE: &[&str] = &["alpha", "beta", "rc", "pre", "preview", "dev", "test"];

fn parts(v: &str) -> Vec<Part> {
    let v = v.trim();
    let v = v
        .strip_prefix(['v', 'V'])
        .filter(|r| r.starts_with(|c: char| c.is_ascii_digit()))
        .unwrap_or(v);
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut digits = false;
    let flush = |cur: &mut String, digits: bool, out: &mut Vec<Part>| {
        if cur.is_empty() {
            return;
        }
        out.push(if digits {
            Part::Num(cur.parse().unwrap_or(u64::MAX))
        } else {
            Part::Word(cur.to_lowercase())
        });
        cur.clear();
    };
    for c in v.chars() {
        if c.is_ascii_digit() {
            if !digits {
                flush(&mut cur, digits, &mut out);
            }
            digits = true;
            cur.push(c);
        } else if c.is_alphanumeric() {
            if digits {
                flush(&mut cur, digits, &mut out);
            }
            digits = false;
            cur.push(c);
        } else {
            flush(&mut cur, digits, &mut out);
        }
    }
    flush(&mut cur, digits, &mut out);
    out
}

/// Compares two version strings; `None` if either has no parts at all.
pub fn compare(a: &str, b: &str) -> Option<Ordering> {
    let (pa, pb) = (parts(a), parts(b));
    if pa.is_empty() || pb.is_empty() {
        return None;
    }
    let n = pa.len().max(pb.len());
    for i in 0..n {
        let o = match (pa.get(i), pb.get(i)) {
            (Some(Part::Num(x)), Some(Part::Num(y))) => x.cmp(y),
            (Some(Part::Word(x)), Some(Part::Word(y))) => {
                let (px, py) = (is_pre(x), is_pre(y));
                match (px, py) {
                    (true, false) => Ordering::Less,
                    (false, true) => Ordering::Greater,
                    _ => x.cmp(y),
                }
            }
            // A number beats a word at the same place ("1.2.1" > "1.2a").
            (Some(Part::Num(_)), Some(Part::Word(_))) => Ordering::Greater,
            (Some(Part::Word(_)), Some(Part::Num(_))) => Ordering::Less,
            (Some(p), None) => tail(p),
            (None, Some(p)) => tail(p).reverse(),
            (None, None) => Ordering::Equal,
        };
        if o != Ordering::Equal {
            return Some(o);
        }
    }
    Some(Ordering::Equal)
}

fn is_pre(w: &str) -> bool {
    PRERELEASE.contains(&w)
}

/// How an extra trailing part compares against nothing.
fn tail(p: &Part) -> Ordering {
    match p {
        Part::Num(0) => Ordering::Equal,
        Part::Num(_) => Ordering::Greater,
        Part::Word(w) if is_pre(w) => Ordering::Less,
        Part::Word(_) => Ordering::Greater,
    }
}

/// True if `newer` is a later version than `current`. Unparsable versions count as
/// newer when the strings differ (as MO2 does without a version scheme).
pub fn is_newer(newer: &str, current: &str) -> bool {
    let (n, c) = (newer.trim(), current.trim());
    if n.is_empty() {
        return false;
    }
    match compare(n, c) {
        Some(o) => o == Ordering::Greater,
        None => n != c,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn orders_common_schemes() {
        use Ordering::*;
        let cases = [
            ("1.2.3", "1.2.10", Less),
            ("v2.0", "2.0.0", Equal),
            ("1.0", "1.0.0", Equal),
            ("1.0a", "1.0", Greater),
            ("1.0-beta", "1.0", Less),
            ("2.1.0rc1", "2.1.0", Less),
            ("1.6.1170", "1.6.640", Greater),
            ("1.2.1", "1.2a", Greater),
            ("1.0.0.0", "1.1.0.0", Less),
            ("SE 1.4", "SE 1.3", Greater),
        ];
        for (a, b, want) in cases {
            assert_eq!(compare(a, b), Some(want), "{a} vs {b}");
        }
        assert_eq!(compare("", "1"), None);
    }

    #[test]
    fn newer_falls_back_to_inequality() {
        assert!(is_newer("1.1", "1.0"));
        assert!(!is_newer("1.0", "1.1"));
        assert!(!is_newer("1.0.0", "1.0"));
        assert!(is_newer("1.0", ""));
        assert!(!is_newer("", "1.0"));
        assert!(is_newer("-", "?"));
    }
}
