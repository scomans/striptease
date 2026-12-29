//! Files and folders hidden from the game the way MO2 does it: `<name>.mohidden`.

pub const HIDDEN_SUFFIX: &str = ".mohidden";

/// The name a hidden file or folder has when it is visible, or `None` if it is not hidden
/// by its own name.
pub fn visible_name(name: &str) -> Option<&str> {
    let at = name.len().checked_sub(HIDDEN_SUFFIX.len())?;
    let hidden = at > 0 && name.as_bytes()[at..].eq_ignore_ascii_case(HIDDEN_SUFFIX.as_bytes());
    hidden.then(|| &name[..at])
}

/// Is a file or folder (relative, `/`-separated) hidden from the game, by its own name or
/// by a folder it is in?
pub fn is_hidden_path(rel: &str) -> bool {
    rel.split('/').any(|name| visible_name(name).is_some())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_hidden_folder_hides_its_files() {
        assert!(is_hidden_path("textures/sky.dds.mohidden"));
        assert!(is_hidden_path("Textures.MOHIDDEN/sky.dds"));
        assert!(!is_hidden_path("textures/sky.dds"));
        assert!(!is_hidden_path(".mohidden"));
    }
}
