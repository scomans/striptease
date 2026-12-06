//! Reader for MO2's `categories.dat`.
//!
//! MO2 2.5+: `id|name|parentId`. Older versions: `id|name|nexusIds|parentId`
//! (the Nexus mapping moved to `nexuscatmap.dat`). Both are accepted.

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Category {
    pub id: u32,
    pub name: String,
    /// `0` for top-level categories.
    pub parent: u32,
}

pub fn parse(text: &str) -> Vec<Category> {
    text.lines()
        .filter_map(|line| {
            let fields: Vec<&str> = line.trim_end_matches('\r').split('|').collect();
            if fields.len() < 3 {
                return None;
            }
            Some(Category {
                id: fields[0].trim().parse().ok()?,
                name: fields[1].to_string(),
                parent: fields.last()?.trim().parse().unwrap_or(0),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_both_formats() {
        let cats = parse("1|Skyrim Special Edition|0\n2|Buildings|1\r\n55|Old|12,13|2\nbroken\n");
        assert_eq!(cats.len(), 3);
        assert_eq!(cats[1].parent, 1);
        assert_eq!(
            cats[2],
            Category {
                id: 55,
                name: "Old".into(),
                parent: 2
            }
        );
    }
}
