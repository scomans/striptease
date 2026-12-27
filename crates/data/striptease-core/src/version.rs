//! Comparing mod version strings as they appear on Nexus and in `meta.ini`.
//!
//! Versions are free text ("1.2.3", "v2.0", "1.0a", "2.1.0-beta", "1.6.1170"). They are
//! split into number and word runs; separators are ignored. Numbers compare by value,
//! words case-insensitively. Missing trailing parts count as zero, so "1.0" equals
//! "1.0.0", and "1.5.0.0b" equals "1.5b". A trailing pre-release word (alpha, beta, rc, …) sorts before the release,
//! any other trailing word ("1.0a", a hotfix letter) after it.
//!
//! MO2 puts a letter for its version scheme in front of some versions in `meta.ini`:
//! `f` (decimal number, "f1.01"), `n` (numbers and letters, "n1.0a") and `d` (date,
//! "d2024.5.1"). The letter is not part of the version. Nexus never sends it, so a
//! decimal version on one side makes both sides compare as decimals: 1.5 > 1.45.

use std::cmp::Ordering;

#[derive(Debug, Clone, PartialEq, Eq)]
enum Part {
    Num(u64),
    Word(String),
}

const PRERELEASE: &[&str] = &["alpha", "beta", "rc", "pre", "preview", "dev", "test"];

/// `v` without one of the letters `prefixes` directly in front of its first digit.
fn strip_letter<'a>(v: &'a str, prefixes: &[char]) -> Option<&'a str> {
    v.strip_prefix(prefixes)
        .filter(|r| r.starts_with(|c: char| c.is_ascii_digit()))
}

/// The version as its author wrote it, without MO2's scheme letter ("f1.01" is "1.01").
pub fn plain(v: &str) -> &str {
    let v = v.trim();
    strip_letter(v, &['f', 'n', 'd']).unwrap_or(v)
}

/// Integer and fraction digits of a plain decimal number such as "1.01" or "v2".
fn decimal(v: &str) -> Option<(u64, &str)> {
    let v = plain(v);
    let v = strip_letter(v, &['v', 'V']).unwrap_or(v);
    let (int, frac) = v.split_once('.').unwrap_or((v, ""));
    if !frac.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some((int.parse().ok()?, frac.trim_end_matches('0')))
}

/// Compares as decimals if MO2 marked one side as such and both sides are decimals.
fn compare_decimal(a: &str, b: &str) -> Option<Ordering> {
    let marked = |v: &str| strip_letter(v.trim(), &['f']).is_some();
    if !marked(a) && !marked(b) {
        return None;
    }
    // Fractions without trailing zeros order like their digit strings.
    Some(decimal(a)?.cmp(&decimal(b)?))
}

fn parts(v: &str) -> Vec<Part> {
    let v = plain(v);
    let v = strip_letter(v, &['v', 'V']).unwrap_or(v);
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
    drop_padding(&mut out);
    out
}

/// Removes zeros that only fill up the version, at its end or in front of a word: "1.5",
/// "1.5.0.0" and MO2's "1.5.0.0b" for "1.5b" then compare by what the author wrote.
fn drop_padding(parts: &mut Vec<Part>) {
    let mut padding = true;
    for i in (1..parts.len()).rev() {
        match parts[i] {
            Part::Num(0) if padding => {
                parts.remove(i);
            }
            Part::Num(_) => padding = false,
            Part::Word(_) => padding = true,
        }
    }
}

/// Compares two version strings; `None` if either has no parts at all.
pub fn compare(a: &str, b: &str) -> Option<Ordering> {
    if let Some(o) = compare_decimal(a, b) {
        return Some(o);
    }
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
    fn padding_zeros_do_not_count() {
        // MO2 fills versions up to four numbers, also in front of a letter.
        for (new, old) in [
            ("1.5b", "1.5.0.0"),
            ("1.4b", "1.4.0.0"),
            ("1.5.0.0b", "1.5"),
            ("1.5.1", "1.5.0.0b"),
            ("1.5.0.1", "1.5b"),
            ("1.0", "1.0.0.0-beta"),
        ] {
            assert_eq!(compare(new, old), Some(Ordering::Greater), "{new} > {old}");
            assert!(is_newer(new, old) && !is_newer(old, new));
        }
        for (a, b) in [("1.5.0.0b", "1.5b"), ("1.0a", "1a"), ("0", "0.0.0")] {
            assert_eq!(compare(a, b), Some(Ordering::Equal), "{a} = {b}");
        }
        assert_eq!(compare("1.0.1", "1.1"), Some(Ordering::Less));
    }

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
    fn mo2_scheme_letters_are_not_part_of_the_version() {
        use Ordering::*;
        let cases = [
            ("f1.01", "1.01", Equal),
            ("f1.01", "0.5", Greater),
            ("f1.01", "1.1", Less),
            ("f1.5", "1.45", Greater),
            ("f1.5", "v1.50", Equal),
            ("f1.0", "1", Equal),
            // Not a decimal on the other side: compared part by part.
            ("f1.5", "1.5.1", Less),
            ("n1.0a", "1.0a", Equal),
            ("n1.0a", "1.0b", Less),
            ("d2024.5.1", "2024.5.1", Equal),
            ("d2024.5.1", "2024.10.1", Less),
        ];
        for (a, b, want) in cases {
            assert_eq!(compare(a, b), Some(want), "{a} vs {b}");
            assert_eq!(compare(b, a), Some(want.reverse()), "{b} vs {a}");
        }
        assert!(!is_newer("1.01", "f1.01"));
        assert_eq!(plain("f1.01"), "1.01");
        assert_eq!(plain("final"), "final");
        assert_eq!(plain("v1.0"), "v1.0");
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
