//! Applying the `BSDIFF40` patches in a collection's `patches/` folder. The patch comes from
//! the internet: every length in it is checked before it is used.

use std::io::Read;

use bzip2::read::BzDecoder;

use crate::CollectionError;

const HEADER: usize = 32;
/// Patched files are plugins, scripts and textures; nothing near this size is one.
const MAX_SIZE: u64 = 4 << 30;

/// bsdiff writes steps without data to move in the old file. More of them in a row than this
/// lead nowhere.
const MAX_EMPTY_STEPS: usize = 1000;

/// Numbers are stored as sign and magnitude, little-endian.
fn number(b: &[u8]) -> i64 {
    let raw = u64::from_le_bytes(b.try_into().expect("8 bytes"));
    let size = (raw & !(1 << 63)) as i64;
    if raw >> 63 == 1 { -size } else { size }
}

fn size(b: &[u8]) -> Result<usize, CollectionError> {
    u64::try_from(number(b))
        .ok()
        .filter(|&n| n <= MAX_SIZE)
        .and_then(|n| usize::try_from(n).ok())
        .ok_or(CollectionError::Patch("a size is out of range"))
}

/// Appends exactly `n` bytes of `from`; memory grows only as data really arrives.
fn take(from: &mut impl Read, n: usize, to: &mut Vec<u8>) -> Result<(), CollectionError> {
    let got = from
        .take(n as u64)
        .read_to_end(to)
        .map_err(|_| CollectionError::Patch("it cannot be unpacked"))?;
    if got == n {
        Ok(())
    } else {
        Err(CollectionError::Patch("it ends too early"))
    }
}

/// The patched version of `old`.
pub fn apply(old: &[u8], patch: &[u8]) -> Result<Vec<u8>, CollectionError> {
    let body = patch
        .get(HEADER..)
        .filter(|_| patch.starts_with(b"BSDIFF40"))
        .ok_or(CollectionError::Patch("it is not a bsdiff patch"))?;
    let (control, diff) = (size(&patch[8..16])?, size(&patch[16..24])?);
    let total = size(&patch[24..32])?;
    let short = CollectionError::Patch("it is too short");
    let (control, rest) = body.split_at_checked(control).ok_or(short)?;
    let short = CollectionError::Patch("it is too short");
    let (diff, extra) = rest.split_at_checked(diff).ok_or(short)?;
    let mut control = BzDecoder::new(control);
    let mut diff = BzDecoder::new(diff);
    let mut extra = BzDecoder::new(extra);

    let mut out: Vec<u8> = Vec::new();
    let mut at: i64 = 0;
    let mut step = Vec::with_capacity(24);
    let mut empty = 0;
    while out.len() < total {
        step.clear();
        take(&mut control, 24, &mut step)?;
        let (add, copy) = (size(&step[..8])?, size(&step[8..16])?);
        if add + copy > total - out.len() {
            return Err(CollectionError::Patch("a step is out of range"));
        }
        empty = if add + copy == 0 { empty + 1 } else { 0 };
        if empty > MAX_EMPTY_STEPS {
            return Err(CollectionError::Patch("it does not get anywhere"));
        }
        let start = out.len();
        take(&mut diff, add, &mut out)?;
        for (i, b) in out[start..].iter_mut().enumerate() {
            let from = usize::try_from(at + i as i64).ok();
            *b = b.wrapping_add(from.and_then(|p| old.get(p)).copied().unwrap_or(0));
        }
        take(&mut extra, copy, &mut out)?;
        at = at
            .checked_add(add as i64)
            .and_then(|a| a.checked_add(number(&step[16..24])))
            .ok_or(CollectionError::Patch("a step is out of range"))?;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use bzip2::Compression;
    use bzip2::read::BzEncoder;

    fn pack(data: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        BzEncoder::new(data, Compression::best())
            .read_to_end(&mut out)
            .unwrap();
        out
    }

    fn num(n: i64) -> [u8; 8] {
        let raw = n.unsigned_abs() | if n < 0 { 1 << 63 } else { 0 };
        raw.to_le_bytes()
    }

    fn make(steps: &[[i64; 3]], diff: &[u8], extra: &[u8], total: i64) -> Vec<u8> {
        let control: Vec<u8> = steps.iter().flatten().flat_map(|&n| num(n)).collect();
        let (c, d) = (pack(&control), pack(diff));
        let mut p = b"BSDIFF40".to_vec();
        p.extend(num(c.len() as i64));
        p.extend(num(d.len() as i64));
        p.extend(num(total));
        p.extend(c);
        p.extend(d);
        p.extend(pack(extra));
        p
    }

    #[test]
    fn patches_a_file() {
        // "Hello" with a changed letter, new text, then "World" and back to the start.
        let p = make(
            &[[5, 2, 1], [5, 0, -11], [1, 0, 0]],
            &[0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0],
            b", ",
            13,
        );
        assert_eq!(apply(b"Hello World", &p).unwrap(), b"Hellp, WorldH");
    }

    #[test]
    fn steps_may_only_move_in_the_old_file() {
        // The new file starts with what was in the middle of the old one.
        let p = make(&[[0, 0, 6], [5, 0, 0]], &[0; 5], b"", 5);
        assert_eq!(apply(b"Hello World", &p).unwrap(), b"World");
    }

    #[test]
    fn rejects_damaged_patches() {
        assert!(apply(b"x", b"BSDIFF40").is_err());
        assert!(apply(b"x", b"something else that is long enough").is_err());
        // More than the file has room for, no progress, and a huge file.
        assert!(apply(b"x", &make(&[[9, 0, 0]], &[0; 9], b"", 3)).is_err());
        assert!(apply(b"x", &make(&[[0, 0, 0]; 2000], b"", b"", 3)).is_err());
        assert!(apply(b"x", &make(&[], b"", b"", i64::MAX)).is_err());
        let mut p = make(&[[1, 0, 0]], &[0], b"", 1);
        p.truncate(40);
        assert!(apply(b"x", &p).is_err());
    }
}
