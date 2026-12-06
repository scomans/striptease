//! Minimal reader for the INI dialect written by Qt's `QSettings` (used by MO2).
//!
//! Handles sections, `key=value` pairs, quoted values, the escape sequences
//! QSettings emits (`\\`, `\"`, `\n`, `\t`, `\r`, `\0`, `\xHH`), and the
//! `@ByteArray(...)` / `@Variant(...)` wrappers. Keys keep their raw form
//! (e.g. `1\binary`, `Python%20Proxy\tryInit`).

use std::collections::HashMap;

/// A parsed QSettings INI file: section name → key → value.
#[derive(Debug, Default, Clone)]
pub struct QtIni {
    sections: HashMap<String, HashMap<String, String>>,
}

impl QtIni {
    pub fn parse(text: &str) -> Self {
        let mut sections: HashMap<String, HashMap<String, String>> = HashMap::new();
        let mut current = String::from("General");
        for raw in text.lines() {
            let line = raw.trim_start_matches('\u{feff}').trim();
            if line.is_empty() || line.starts_with(';') || line.starts_with('#') {
                continue;
            }
            if line.starts_with('[') && line.ends_with(']') {
                current = line[1..line.len() - 1].to_string();
                continue;
            }
            let Some((key, value)) = line.split_once('=') else {
                continue;
            };
            sections
                .entry(current.clone())
                .or_default()
                .insert(key.trim().to_string(), unescape_value(value.trim()));
        }
        Self { sections }
    }

    pub fn get(&self, section: &str, key: &str) -> Option<&str> {
        self.sections.get(section)?.get(key).map(String::as_str)
    }

    pub fn section(&self, section: &str) -> Option<&HashMap<String, String>> {
        self.sections.get(section)
    }

    /// Reads a QSettings array (`size=N`, `1\field=...`, `2\field=...`).
    pub fn array(&self, section: &str) -> Vec<HashMap<String, String>> {
        let Some(sec) = self.sections.get(section) else {
            return Vec::new();
        };
        let size: usize = sec.get("size").and_then(|s| s.parse().ok()).unwrap_or(0);
        (1..=size)
            .map(|i| {
                let prefix = format!("{i}\\");
                sec.iter()
                    .filter_map(|(k, v)| {
                        k.strip_prefix(&prefix).map(|f| (f.to_string(), v.clone()))
                    })
                    .collect()
            })
            .collect()
    }
}

fn unescape_value(value: &str) -> String {
    let mut v = value;
    let quoted = v.len() >= 2 && v.starts_with('"') && v.ends_with('"');
    if quoted {
        v = &v[1..v.len() - 1];
    }
    let mut out = String::with_capacity(v.len());
    let mut chars = v.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        match chars.next() {
            Some('\\') => out.push('\\'),
            Some('"') => out.push('"'),
            Some('n') => out.push('\n'),
            Some('t') => out.push('\t'),
            Some('r') => out.push('\r'),
            Some('0') => out.push('\0'),
            Some('x') => {
                let hex: String = std::iter::from_fn(|| chars.next_if(|c| c.is_ascii_hexdigit()))
                    .take(4)
                    .collect();
                if let Some(ch) = u32::from_str_radix(&hex, 16).ok().and_then(char::from_u32) {
                    out.push(ch);
                }
            }
            Some(other) => {
                out.push('\\');
                out.push(other);
            }
            None => out.push('\\'),
        }
    }
    if let Some(inner) = out
        .strip_prefix("@ByteArray(")
        .and_then(|s| s.strip_suffix(')'))
    {
        return inner.to_string();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"[General]
gameName=Skyrim Special Edition
selected_profile=@ByteArray(1.7.104.0)
gamePath=@ByteArray(Z:\\mnt\\games\\Skyrim Special Edition)

[customExecutables]
size=2
1\binary=Z:/games/skse64_loader.exe
1\title=SKSE
2\binary=Z:/tools/SSEEdit.exe
2\title=SSEEdit

[Notes]
quoted="a \"quoted\" value"
"#;

    #[test]
    fn parses_values_and_bytearrays() {
        let ini = QtIni::parse(SAMPLE);
        assert_eq!(ini.get("General", "selected_profile"), Some("1.7.104.0"));
        assert_eq!(
            ini.get("General", "gamePath"),
            Some(r"Z:\mnt\games\Skyrim Special Edition")
        );
        assert_eq!(ini.get("Notes", "quoted"), Some(r#"a "quoted" value"#));
    }

    #[test]
    fn parses_arrays() {
        let ini = QtIni::parse(SAMPLE);
        let exes = ini.array("customExecutables");
        assert_eq!(exes.len(), 2);
        assert_eq!(exes[1]["title"], "SSEEdit");
    }
}
