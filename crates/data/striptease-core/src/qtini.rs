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

/// Edits QSettings INI text in place: only the touched keys change, every other line
/// (order, comments, unknown sections, line endings) stays as it was. MO2 keeps its
/// own settings in the same files, so rewriting them from a parsed model would lose data.
#[derive(Debug, Clone)]
pub struct IniEdit {
    lines: Vec<String>,
    crlf: bool,
}

impl IniEdit {
    pub fn new(text: &str) -> Self {
        let crlf = text.contains("\r\n");
        let mut lines: Vec<String> = text
            .split('\n')
            .map(|l| l.trim_end_matches('\r').to_string())
            .collect();
        if lines.last().is_some_and(String::is_empty) {
            lines.pop();
        }
        Self { lines, crlf }
    }

    fn header(line: &str) -> Option<&str> {
        let t = line.trim();
        (t.starts_with('[') && t.ends_with(']')).then(|| &t[1..t.len() - 1])
    }

    /// Line range of a section's body (after the header up to the next header).
    fn section_range(&self, section: &str) -> Option<(usize, usize)> {
        let start = self
            .lines
            .iter()
            .position(|l| Self::header(l) == Some(section))?
            + 1;
        let end = self.lines[start..]
            .iter()
            .position(|l| Self::header(l).is_some())
            .map_or(self.lines.len(), |p| start + p);
        Some((start, end))
    }

    fn key_of(line: &str) -> Option<&str> {
        let t = line.trim_start();
        if t.starts_with(';') || t.starts_with('#') {
            return None;
        }
        t.split_once('=').map(|(k, _)| k.trim())
    }

    /// Sets `key` to an already escaped raw value (see [`escape_value`]), appending the
    /// key (and the section) if missing.
    pub fn set_raw(&mut self, section: &str, key: &str, raw: &str) -> &mut Self {
        let line = format!("{key}={raw}");
        match self.section_range(section) {
            Some((start, end)) => {
                if let Some(i) = (start..end).find(|&i| Self::key_of(&self.lines[i]) == Some(key)) {
                    self.lines[i] = line;
                } else {
                    // Insert after the last non-empty line of the section.
                    let mut at = end;
                    while at > start && self.lines[at - 1].trim().is_empty() {
                        at -= 1;
                    }
                    self.lines.insert(at, line);
                }
            }
            None => {
                if self.lines.last().is_some_and(|l| !l.trim().is_empty()) {
                    self.lines.push(String::new());
                }
                self.lines.push(format!("[{section}]"));
                self.lines.push(line);
            }
        }
        self
    }

    /// Sets a plain string value.
    pub fn set(&mut self, section: &str, key: &str, value: &str) -> &mut Self {
        self.set_raw(section, key, &escape_value(value))
    }

    /// Sets a value written as `@ByteArray(...)`.
    pub fn set_byte_array(&mut self, section: &str, key: &str, value: &str) -> &mut Self {
        let escaped = escape_value(value);
        let inner = escaped
            .strip_prefix('"')
            .and_then(|s| s.strip_suffix('"'))
            .unwrap_or(&escaped)
            .to_string();
        self.set_raw(section, key, &format!("@ByteArray({inner})"))
    }

    /// Removes every key of `section` for which `pred(key)` is true.
    pub fn remove_where(&mut self, section: &str, pred: impl Fn(&str) -> bool) -> &mut Self {
        if let Some((start, end)) = self.section_range(section) {
            let mut i = start;
            let mut end = end;
            while i < end {
                if Self::key_of(&self.lines[i]).is_some_and(&pred) {
                    self.lines.remove(i);
                    end -= 1;
                } else {
                    i += 1;
                }
            }
        }
        self
    }

    pub fn remove(&mut self, section: &str, key: &str) -> &mut Self {
        self.remove_where(section, |k| k == key)
    }

    /// Replaces a QSettings array (`size=N`, `i\field=value`) with `items`; each item
    /// is a list of (field, raw value) pairs. Other keys of the section stay.
    pub fn set_array(&mut self, section: &str, items: &[Vec<(String, String)>]) -> &mut Self {
        self.remove_where(section, |k| {
            k == "size"
                || k.split_once('\\')
                    .is_some_and(|(n, _)| n.parse::<u32>().is_ok())
        });
        for (i, item) in items.iter().enumerate() {
            for (field, raw) in item {
                self.set_raw(section, &format!("{}\\{field}", i + 1), raw);
            }
        }
        self.set_raw(section, "size", &items.len().to_string())
    }

    pub fn finish(&self) -> String {
        let nl = if self.crlf { "\r\n" } else { "\n" };
        let mut out = self.lines.join(nl);
        out.push_str(nl);
        out
    }
}

/// Escapes and, if needed, quotes a value the way QSettings writes it.
pub fn escape(value: &str) -> String {
    escape_value(value)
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

    #[test]
    fn a_read_value_is_written_back_byte_for_byte() {
        // MO2 quotes values with a comma, `0,` is its "no category"; undoing a label change
        // relies on this.
        let text = "[General]\ncategory=\"0,\"\nnotes=\nversion=1.0\n\n[other]\ncategory=9\n";
        let parsed = QtIni::parse(text);
        let mut edit = IniEdit::new(text);
        edit.set("General", "category", "1,2,");
        assert!(edit.finish().contains("category=\"1,2,\"\n"));
        for key in ["category", "notes", "version"] {
            edit.set("General", key, parsed.get("General", key).unwrap());
        }
        assert_eq!(edit.finish(), text);
    }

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

    #[test]
    fn edits_in_place() {
        let text = "[General]\r\ngameName=Skyrim\r\nselected_profile=@ByteArray(A)\r\n\r\n[Other]\r\nx=1\r\n";
        let mut e = IniEdit::new(text);
        e.set_byte_array("General", "selected_profile", "B")
            .set("General", "new", "a,b")
            .set("Fresh", "k", "v")
            .remove("Other", "x");
        let out = e.finish();
        assert_eq!(
            out,
            "[General]\r\ngameName=Skyrim\r\nselected_profile=@ByteArray(B)\r\nnew=\"a,b\"\r\n\r\n[Other]\r\n\r\n[Fresh]\r\nk=v\r\n"
        );
        let ini = QtIni::parse(&out);
        assert_eq!(ini.get("General", "selected_profile"), Some("B"));
    }

    #[test]
    fn replaces_arrays() {
        let mut e = IniEdit::new(SAMPLE);
        e.set_array(
            "customExecutables",
            &[vec![
                ("title".into(), "Only".into()),
                ("binary".into(), "x.exe".into()),
            ]],
        );
        let ini = QtIni::parse(&e.finish());
        let exes = ini.array("customExecutables");
        assert_eq!(exes.len(), 1);
        assert_eq!(exes[0]["title"], "Only");
        assert_eq!(ini.get("Notes", "quoted"), Some(r#"a "quoted" value"#));
    }
}
