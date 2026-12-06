//! Minimal parser for Valve's text KeyValues format (`libraryfolders.vdf`, `*.acf`).

use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Vdf {
    Str(String),
    Obj(BTreeMap<String, Vdf>),
}

impl Vdf {
    /// Case-insensitive child lookup (Valve files are inconsistent with key casing).
    pub fn get(&self, key: &str) -> Option<&Vdf> {
        match self {
            Vdf::Obj(m) => m.get(key).or_else(|| {
                m.iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case(key))
                    .map(|(_, v)| v)
            }),
            Vdf::Str(_) => None,
        }
    }

    pub fn str(&self, key: &str) -> Option<&str> {
        match self.get(key)? {
            Vdf::Str(s) => Some(s),
            Vdf::Obj(_) => None,
        }
    }

    pub fn entries(&self) -> impl Iterator<Item = (&String, &Vdf)> {
        let map = match self {
            Vdf::Obj(m) => Some(m),
            Vdf::Str(_) => None,
        };
        map.into_iter().flatten()
    }
}

struct Lexer<'a> {
    chars: std::iter::Peekable<std::str::Chars<'a>>,
}

enum Token {
    Str(String),
    Open,
    Close,
}

impl Lexer<'_> {
    fn next(&mut self) -> Option<Token> {
        loop {
            let c = *self.chars.peek()?;
            if c.is_whitespace() {
                self.chars.next();
            } else if c == '/' {
                // `// comment` until end of line.
                while self.chars.next_if(|&c| c != '\n').is_some() {}
            } else {
                break;
            }
        }
        match self.chars.next()? {
            '{' => Some(Token::Open),
            '}' => Some(Token::Close),
            '"' => {
                let mut s = String::new();
                while let Some(c) = self.chars.next() {
                    match c {
                        '"' => break,
                        '\\' => match self.chars.next() {
                            Some('n') => s.push('\n'),
                            Some('t') => s.push('\t'),
                            Some(other) => s.push(other),
                            None => break,
                        },
                        c => s.push(c),
                    }
                }
                Some(Token::Str(s))
            }
            c => {
                // Unquoted token.
                let mut s = c.to_string();
                while let Some(c) = self
                    .chars
                    .next_if(|c| !c.is_whitespace() && *c != '{' && *c != '}' && *c != '"')
                {
                    s.push(c);
                }
                Some(Token::Str(s))
            }
        }
    }
}

fn parse_obj(lex: &mut Lexer<'_>, top: bool) -> BTreeMap<String, Vdf> {
    let mut map = BTreeMap::new();
    while let Some(tok) = lex.next() {
        let key = match tok {
            Token::Str(k) => k,
            Token::Close if !top => break,
            _ => continue,
        };
        match lex.next() {
            Some(Token::Str(v)) => {
                map.insert(key, Vdf::Str(v));
            }
            Some(Token::Open) => {
                map.insert(key, Vdf::Obj(parse_obj(lex, false)));
            }
            _ => break,
        }
    }
    map
}

/// Parses a document; the result is an object holding the top-level key(s).
pub fn parse(text: &str) -> Vdf {
    let mut lex = Lexer {
        chars: text.chars().peekable(),
    };
    Vdf::Obj(parse_obj(&mut lex, true))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_library_folders() {
        let v = parse(
            r#""libraryfolders"
{
	"0"
	{
		"path"		"/home/u/.local/share/Steam"
		"apps"
		{
			"489830"		"123"
		}
	}
	// comment
	"1" { "path" "D:\\SteamLibrary" "apps" { } }
}"#,
        );
        let lf = v.get("LibraryFolders").unwrap();
        assert_eq!(
            lf.get("0").unwrap().str("path"),
            Some("/home/u/.local/share/Steam")
        );
        assert_eq!(lf.get("1").unwrap().str("path"), Some(r"D:\SteamLibrary"));
        assert!(
            lf.get("0")
                .unwrap()
                .get("apps")
                .unwrap()
                .get("489830")
                .is_some()
        );
        assert_eq!(lf.entries().count(), 2);
    }
}
