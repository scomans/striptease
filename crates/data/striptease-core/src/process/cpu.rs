//! CPU lists for the per-executable CPU affinity (PLAN 4.10, "CPU affinity at start").
//!
//! The format is the one `taskset -c` uses: comma-separated CPU numbers and ranges,
//! e.g. `0-3,6`. MO2's `[customExecutables]` has no field for it, so the app keeps it in
//! `.striptease/executables.json`.

/// Parses a CPU list into sorted, unique CPU numbers. Empty input yields an empty list.
pub fn parse_cpu_list(text: &str) -> Result<Vec<usize>, String> {
    let mut out = Vec::new();
    for part in text.split(',').map(str::trim).filter(|p| !p.is_empty()) {
        let num = |s: &str| -> Result<usize, String> {
            s.trim()
                .parse::<usize>()
                .map_err(|_| format!("not a CPU number: '{s}'"))
        };
        match part.split_once('-') {
            Some((a, b)) => {
                let (a, b) = (num(a)?, num(b)?);
                if a > b {
                    return Err(format!("empty CPU range: '{part}'"));
                }
                out.extend(a..=b);
            }
            None => out.push(num(part)?),
        }
        if out.last().is_some_and(|&c| c >= 1024) {
            return Err(format!("CPU number too large: '{part}'"));
        }
    }
    out.sort_unstable();
    out.dedup();
    Ok(out)
}

/// Bit mask of the CPUs below 64 (Windows `SetProcessAffinityMask`).
pub fn cpu_mask(cpus: &[usize]) -> u64 {
    cpus.iter()
        .filter(|&&c| c < 64)
        .fold(0, |m, &c| m | (1u64 << c))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_lists_and_ranges() {
        assert_eq!(parse_cpu_list(" 0-3, 6,2 ").unwrap(), vec![0, 1, 2, 3, 6]);
        assert_eq!(parse_cpu_list("").unwrap(), Vec::<usize>::new());
        assert!(parse_cpu_list("3-1").is_err());
        assert!(parse_cpu_list("a").is_err());
        assert!(parse_cpu_list("2000").is_err());
        assert_eq!(cpu_mask(&[0, 2, 70]), 0b101);
    }
}
