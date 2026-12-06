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
        Self::parse_filtered(text, |_, _| true)
    }

    /// Parses only the keys accepted by `keep(section, key)`. Values of skipped keys are
    /// never unescaped, which matters for `meta.ini` files with huge `nexusDescription`s.
    pub fn parse_filtered(text: &str, keep: impl Fn(&str, &str) -> bool) -> Self {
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
            let key = key.trim();
            if !keep(&current, key) {
                continue;
            }
            sections
                .entry(current.clone())
                .or_default()
                .insert(key.to_string(), unescape_value(value.trim()));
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

/// Writes INI text in the QSettings dialect. Sections and keys keep insertion order.
#[derive(Debug, Default)]
pub struct QtIniWriter {
    out: String,
}

impl QtIniWriter {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn section(&mut self, name: &str) -> &mut Self {
        if !self.out.is_empty() {
            self.out.push('\n');
        }
        self.out.push('[');
        self.out.push_str(name);
        self.out.push_str("]\n");
        self
    }

    /// Writes a plain string value, escaped and quoted when needed.
    pub fn value(&mut self, key: &str, value: &str) -> &mut Self {
        self.raw(key, &escape_value(value))
    }

    /// Writes a value as `@ByteArray(...)`, which MO2 uses for paths and profile names.
    pub fn byte_array(&mut self, key: &str, value: &str) -> &mut Self {
        let escaped = escape_value(value);
        let inner = escaped
            .strip_prefix('"')
            .and_then(|s| s.strip_suffix('"'))
            .unwrap_or(&escaped);
        self.raw(key, &format!("@ByteArray({inner})"))
    }

    fn raw(&mut self, key: &str, value: &str) -> &mut Self {
        self.out.push_str(key);
        self.out.push('=');
        self.out.push_str(value);
        self.out.push('\n');
        self
    }

    pub fn finish(self) -> String {
        self.out
    }
}

fn escape_value(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    let mut needs_quotes = value.starts_with(' ') || value.ends_with(' ');
    for c in value.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\t' => out.push_str("\\t"),
            '\r' => out.push_str("\\r"),
            ';' | ',' | '=' | '#' => {
                needs_quotes = true;
                out.push(c);
            }
            _ => out.push(c),
        }
    }
    if needs_quotes {
        format!("\"{out}\"")
    } else {
        out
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
    fn filtered_parse_skips_keys() {
        let ini = QtIni::parse_filtered(SAMPLE, |s, k| s == "General" && k == "gameName");
        assert_eq!(
            ini.get("General", "gameName"),
            Some("Skyrim Special Edition")
        );
        assert_eq!(ini.get("General", "gamePath"), None);
        assert!(ini.section("Notes").is_none());
    }

    #[test]
    fn writer_round_trips() {
        let mut w = QtIniWriter::new();
        w.section("General")
            .byte_array("gamePath", r"Z:\mnt\games\Skyrim Special Edition")
            .value("note", r#"a "quoted", value"#)
            .value("plain", "Skyrim Special Edition");
        let text = w.finish();
        assert!(text.contains(r"gamePath=@ByteArray(Z:\\mnt\\games\\Skyrim Special Edition)"));
        let ini = QtIni::parse(&text);
        assert_eq!(
            ini.get("General", "gamePath"),
            Some(r"Z:\mnt\games\Skyrim Special Edition")
        );
        assert_eq!(ini.get("General", "note"), Some(r#"a "quoted", value"#));
        assert_eq!(ini.get("General", "plain"), Some("Skyrim Special Edition"));
    }

    #[test]
    fn parses_arrays() {
        let ini = QtIni::parse(SAMPLE);
        let exes = ini.array("customExecutables");
        assert_eq!(exes.len(), 2);
        assert_eq!(exes[1]["title"], "SSEEdit");
    }
}
