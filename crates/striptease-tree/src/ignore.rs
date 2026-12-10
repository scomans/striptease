//! Glob patterns for files whose conflicts do not count.

/// Glob patterns for ignored conflicts, matched case-insensitively. A pattern without
/// `/` matches the file name (`*.txt`, `readme*`); with `/` it matches the whole path
/// inside `Data` (`fomod/*`, `textures/**/*.png`). `*` and `?` stop at `/`, `**` does not.
#[derive(Debug, Clone, Default)]
pub(crate) struct IgnorePatterns {
    names: Vec<Vec<char>>,
    paths: Vec<Vec<char>>,
}

impl IgnorePatterns {
    pub(crate) fn new<S: AsRef<str>>(patterns: &[S]) -> Self {
        let mut out = Self::default();
        for p in patterns {
            let p = p.as_ref().trim().replace('\\', "/").to_lowercase();
            let p = p.trim_start_matches('/');
            if p.is_empty() {
                continue;
            }
            if p.contains('/') {
                out.paths.push(p.chars().collect());
            } else {
                out.names.push(p.chars().collect());
            }
        }
        out
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.names.is_empty() && self.paths.is_empty()
    }

    /// `name`: lowercase file name; `path`: lowercase full path, built only if needed.
    pub(crate) fn matches(&self, name: &str, path: impl FnOnce() -> String) -> bool {
        let n: Vec<char> = name.chars().collect();
        if self.names.iter().any(|p| glob(p, &n)) {
            return true;
        }
        if self.paths.is_empty() {
            return false;
        }
        let full: Vec<char> = path().chars().collect();
        self.paths.iter().any(|p| glob(p, &full))
    }
}

/// Matches `text` against a glob (`*`, `**`, `?`); both already lowercase.
fn glob(p: &[char], t: &[char]) -> bool {
    match p.first() {
        None => t.is_empty(),
        Some('*') if p.get(1) == Some(&'*') => {
            let rest = &p[2..];
            // `**/` may also match nothing.
            let rest_no_slash = rest.strip_prefix(&['/']).unwrap_or(rest);
            (0..=t.len()).any(|i| glob(rest, &t[i..]) || glob(rest_no_slash, &t[i..]))
        }
        Some('*') => {
            let rest = &p[1..];
            for i in 0..=t.len() {
                if glob(rest, &t[i..]) {
                    return true;
                }
                if t.get(i) == Some(&'/') {
                    break;
                }
            }
            false
        }
        Some('?') => t.first().is_some_and(|&c| c != '/') && glob(&p[1..], &t[1..]),
        Some(c) => t.first() == Some(c) && glob(&p[1..], &t[1..]),
    }
}
