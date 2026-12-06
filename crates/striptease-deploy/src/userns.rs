//! Linux: can this user create the user + mount namespace the overlay needs?
//!
//! Known blockers:
//! - `kernel.unprivileged_userns_clone=0` (older Debian kernels) or
//!   `user.max_user_namespaces=0`,
//! - **Ubuntu ≥ 23.10**: `kernel.apparmor_restrict_unprivileged_userns=1`. `unshare`
//!   still succeeds, but the new namespace has no capabilities, so mounting fails.
//!   Ubuntu's answer is a per-program AppArmor profile with the `userns` permission
//!   (like the ones it ships for browsers and `bwrap`); [`apparmor_profile`] renders one
//!   for `striptease-launch`. Installing it needs root, so the app only shows the text
//!   and the commands; it never runs `sudo` itself.

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsernsStatus {
    /// The kernel allows unprivileged user namespaces at all.
    pub kernel_allows: bool,
    /// AppArmor restricts unprivileged user namespaces (Ubuntu ≥ 23.10).
    pub apparmor_restricted: bool,
    /// An AppArmor profile for `striptease-launch` exists in `/etc/apparmor.d`.
    pub profile_installed: bool,
    /// Human-readable problem, `None` if the overlay should work.
    pub problem: Option<String>,
}

fn read_flag(path: &Path) -> Option<i64> {
    fs::read_to_string(path).ok()?.trim().parse().ok()
}

/// Name of the AppArmor profile and of its file in `/etc/apparmor.d`.
pub const PROFILE_NAME: &str = "striptease-launch";

/// Checks the system state (cheap: reads a few files under `/proc` and `/etc`).
pub fn check() -> UsernsStatus {
    check_in(Path::new("/"))
}

/// [`check`] with a different file system root (tests).
pub fn check_in(root: &Path) -> UsernsStatus {
    let sys = root.join("proc/sys");
    let clone_ok = read_flag(&sys.join("kernel/unprivileged_userns_clone")).is_none_or(|v| v != 0);
    let max_ok = read_flag(&sys.join("user/max_user_namespaces")).is_none_or(|v| v > 0);
    let kernel_allows = clone_ok && max_ok;
    let apparmor_restricted =
        read_flag(&sys.join("kernel/apparmor_restrict_unprivileged_userns")) == Some(1);
    let profile_installed = profile_installed_in(&root.join("etc/apparmor.d"));
    let problem = if !kernel_allows {
        Some(
            "The kernel does not allow unprivileged user namespaces \
             (kernel.unprivileged_userns_clone or user.max_user_namespaces is 0)."
                .to_string(),
        )
    } else if apparmor_restricted && !profile_installed {
        Some(format!(
            "AppArmor restricts unprivileged user namespaces \
             (kernel.apparmor_restrict_unprivileged_userns=1, Ubuntu 23.10 and newer). \
             Install the AppArmor profile for {PROFILE_NAME} to allow the overlay mount."
        ))
    } else {
        None
    };
    UsernsStatus {
        kernel_allows,
        apparmor_restricted,
        profile_installed,
        problem,
    }
}

fn profile_installed_in(dir: &Path) -> bool {
    if dir.join(PROFILE_NAME).is_file() {
        return true;
    }
    // A differently named file that declares our profile also counts.
    fs::read_dir(dir).is_ok_and(|entries| {
        entries.flatten().any(|e| {
            e.file_type().is_ok_and(|t| t.is_file())
                && fs::read_to_string(e.path())
                    .is_ok_and(|t| t.contains(&format!("profile {PROFILE_NAME} ")))
        })
    })
}

/// AppArmor profile that lets the given `striptease-launch` binaries create user
/// namespaces, in the style of the profiles Ubuntu ships for unprivileged sandboxes.
pub fn apparmor_profile(binaries: &[PathBuf]) -> String {
    let attach = match binaries {
        [one] => one.display().to_string(),
        many => format!(
            "{{{}}}",
            many.iter()
                .map(|p| p.display().to_string())
                .collect::<Vec<_>>()
                .join(",")
        ),
    };
    format!(
        "# AppArmor profile for S.T.R.I.P.T.E.A.S.E. (Ubuntu 23.10 and newer).\n\
         # Allows striptease-launch to create the user namespace for the overlay mount.\n\
         abi <abi/4.0>,\n\
         include <tunables/global>\n\
         \n\
         profile {PROFILE_NAME} {attach} flags=(unconfined) {{\n  userns,\n\n  \
         include if exists <local/{PROFILE_NAME}>\n}}\n"
    )
}

/// Shell commands that install the profile (shown to the user, never run by the app).
pub fn install_commands(profile_file: &Path) -> String {
    format!(
        "sudo install -m 644 '{}' /etc/apparmor.d/{PROFILE_NAME}\n\
         sudo apparmor_parser -r /etc/apparmor.d/{PROFILE_NAME}",
        profile_file.display()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fake(files: &[(&str, &str)]) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "striptease-userns-{}-{}",
            std::process::id(),
            files.len()
        ));
        let _ = fs::remove_dir_all(&root);
        for (p, c) in files {
            let p = root.join(p);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, c).unwrap();
        }
        root
    }

    #[test]
    fn detects_ubuntu_restriction_and_profile() {
        let open = fake(&[]);
        assert_eq!(check_in(&open).problem, None);

        let ubuntu = fake(&[(
            "proc/sys/kernel/apparmor_restrict_unprivileged_userns",
            "1\n",
        )]);
        let s = check_in(&ubuntu);
        assert!(s.apparmor_restricted && !s.profile_installed);
        assert!(s.problem.unwrap().contains("AppArmor"));

        let fixed = fake(&[
            ("proc/sys/kernel/apparmor_restrict_unprivileged_userns", "1"),
            (
                "etc/apparmor.d/other",
                "profile striptease-launch /x flags=(unconfined) {}",
            ),
        ]);
        assert_eq!(check_in(&fixed).problem, None);

        let off = fake(&[("proc/sys/user/max_user_namespaces", "0"), ("x", "")]);
        assert!(!check_in(&off).kernel_allows);
        for r in [open, ubuntu, fixed, off] {
            let _ = fs::remove_dir_all(r);
        }
    }

    #[test]
    fn renders_profile_for_several_binaries() {
        let p = apparmor_profile(&["/a/striptease-launch".into(), "/b/striptease-launch".into()]);
        assert!(p.contains("profile striptease-launch {/a/striptease-launch,/b/striptease-launch} flags=(unconfined)"));
        assert!(p.contains("  userns,"));
    }
}
