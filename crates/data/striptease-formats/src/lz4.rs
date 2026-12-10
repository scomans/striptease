//! LZ4 block decoding that stops early.
//!
//! Save games compress their whole body (often 10–30 MB) as one LZ4 block, but the plugin
//! list sits in its first few kilobytes. [`decompress_prefix`] decodes sequences until
//! `want` bytes are produced, so listing a folder of saves stays cheap.

use crate::{Error, Result};

/// Decodes the start of an LZ4 block: at least `want` bytes (fewer only if the block is
/// shorter), at most `limit` bytes.
pub fn decompress_prefix(input: &[u8], want: usize, limit: usize) -> Result<Vec<u8>> {
    let bad = || Error::invalid("corrupt LZ4 block");
    let mut out: Vec<u8> = Vec::with_capacity(want.min(limit) + 64);
    let mut i = 0usize;
    while i < input.len() && out.len() < want {
        let token = input[i];
        i += 1;
        // Literals.
        let mut lit = (token >> 4) as usize;
        if lit == 15 {
            loop {
                let b = *input.get(i).ok_or_else(bad)?;
                i += 1;
                lit += b as usize;
                if b != 255 {
                    break;
                }
            }
        }
        let end = i
            .checked_add(lit)
            .filter(|&e| e <= input.len())
            .ok_or_else(bad)?;
        if out.len() + lit > limit {
            return Err(Error::invalid("LZ4 block larger than expected"));
        }
        out.extend_from_slice(&input[i..end]);
        i = end;
        // The last sequence has literals only.
        if i >= input.len() || out.len() >= want {
            break;
        }
        // Match.
        let off = input
            .get(i..i + 2)
            .map(|s| u16::from_le_bytes([s[0], s[1]]) as usize)
            .ok_or_else(bad)?;
        i += 2;
        if off == 0 || off > out.len() {
            return Err(bad());
        }
        let mut len = (token & 15) as usize;
        if len == 15 {
            loop {
                let b = *input.get(i).ok_or_else(bad)?;
                i += 1;
                len += b as usize;
                if b != 255 {
                    break;
                }
            }
        }
        len += 4;
        if out.len() + len > limit {
            return Err(Error::invalid("LZ4 block larger than expected"));
        }
        let start = out.len() - off;
        if off >= len {
            out.extend_from_within(start..start + len);
        } else {
            // Overlapping copy (repeats the last `off` bytes).
            for k in 0..len {
                let c = out[start + k];
                out.push(c);
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_full_decoder() {
        let mut data = Vec::new();
        for i in 0..20_000u32 {
            data.extend_from_slice(format!("Plugin{}.esp;", i % 97).as_bytes());
            data.push((i % 251) as u8);
        }
        let packed = lz4_flex::block::compress(&data);
        let full = decompress_prefix(&packed, usize::MAX, data.len()).unwrap();
        assert_eq!(full, data);
        let head = decompress_prefix(&packed, 1000, data.len()).unwrap();
        assert!(head.len() >= 1000);
        assert_eq!(head[..], data[..head.len()]);
    }

    #[test]
    fn rejects_garbage() {
        // Match offset beyond the output.
        assert!(decompress_prefix(&[0x14, b'a', 9, 0, 0], 100, 100).is_err());
        assert!(decompress_prefix(&[0xF0], 100, 100).is_err());
    }
}
