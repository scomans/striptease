//! Skyrim save games (`.ess`).
//!
//! Layout (SE/AE, version 12; LE saves are version 9):
//! `TESV_SAVEGAME`, header size (u32), header (version, save number, player name, level,
//! location, game date, race, sex, experience, file time, screenshot size, compression
//! type), the screenshot (RGBA in SE, RGB in LE), then the body: uncompressed in LE, in
//! SE after the uncompressed and compressed length an LZ4 block (type 2) or zlib stream
//! (type 1). The body starts with the form version, the size of the plugin list, the
//! plugins (u8 count + strings) and, from form version 78, the light plugins (u16 count +
//! strings).
//!
//! Only the start of the body is decompressed: the plugin lists are all we need.

use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::Path;

use serde::Serialize;

use crate::{Error, Reader, Result};

const MAGIC: &[u8] = b"TESV_SAVEGAME";
/// Sanity limit for the plugin section (255 plugins + 4096 light plugins of 256 bytes).
const MAX_PLUGIN_SECTION: usize = 2 << 20;

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveHeader {
    pub version: u32,
    pub save_number: u32,
    pub player_name: String,
    pub player_level: u32,
    pub location: String,
    pub game_date: String,
    pub race: String,
    /// 0 male, 1 female.
    pub sex: u16,
    pub current_exp: f32,
    pub level_up_exp: f32,
    /// Windows FILETIME of the save, converted to Unix milliseconds (0 if unset).
    pub saved_at_ms: f64,
    pub shot_width: u32,
    pub shot_height: u32,
    /// 0 none, 1 zlib, 2 LZ4.
    pub compression: u16,
    pub form_version: u8,
    pub plugins: Vec<String>,
    pub light_plugins: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct Save {
    pub header: SaveHeader,
    /// RGBA, `shot_width × shot_height × 4` bytes (when requested).
    pub screenshot: Option<Vec<u8>>,
}

fn filetime_to_ms(ft: u64) -> f64 {
    // 100 ns ticks since 1601-01-01.
    const EPOCH_DIFF: u64 = 116_444_736_000_000_000;
    if ft <= EPOCH_DIFF {
        return 0.0;
    }
    ((ft - EPOCH_DIFF) / 10_000) as f64
}

/// Decodes up to `want` bytes of a (possibly truncated) zlib stream.
fn zlib_prefix(packed: &[u8], want: usize) -> Result<Vec<u8>> {
    let mut out = Vec::with_capacity(want);
    let mut z = flate2::read::ZlibDecoder::new(packed).take(want as u64);
    // A truncated stream yields what it has, then an error.
    match z.read_to_end(&mut out) {
        Ok(_) => Ok(out),
        Err(e) if !out.is_empty() => {
            let _ = e;
            Ok(out)
        }
        Err(e) => Err(Error::invalid(format!("zlib: {e}"))),
    }
}

/// Reads a save's header and plugin lists, optionally with the screenshot.
pub fn read(path: &Path, with_screenshot: bool) -> Result<Save> {
    let io = |e| Error::io(path.display(), e);
    let mut f = BufReader::new(File::open(path).map_err(io)?);
    let mut start = [0u8; 17];
    f.read_exact(&mut start).map_err(io)?;
    if &start[..13] != MAGIC {
        return Err(Error::invalid(format!(
            "{}: not a Skyrim save",
            path.display()
        )));
    }
    let header_size = u32::from_le_bytes(start[13..17].try_into().unwrap()) as usize;
    if !(40..=1 << 16).contains(&header_size) {
        return Err(Error::invalid(format!(
            "{}: corrupt header",
            path.display()
        )));
    }
    let mut hb = vec![0u8; header_size];
    f.read_exact(&mut hb).map_err(io)?;
    let mut r = Reader::new(&hb);
    let mut h = SaveHeader {
        version: r.u32()?,
        save_number: r.u32()?,
        player_name: r.wstring()?,
        player_level: r.u32()?,
        location: r.wstring()?,
        game_date: r.wstring()?,
        race: r.wstring()?,
        sex: r.u16()?,
        current_exp: r.f32()?,
        level_up_exp: r.f32()?,
        saved_at_ms: filetime_to_ms(r.u64()?),
        shot_width: r.u32()?,
        shot_height: r.u32()?,
        ..Default::default()
    };
    if h.version >= 12 {
        h.compression = r.u16()?;
    }
    let bpp: u64 = if h.version >= 12 { 4 } else { 3 };
    let shot_len = u64::from(h.shot_width) * u64::from(h.shot_height) * bpp;
    if shot_len > 64 << 20 {
        return Err(Error::invalid(format!(
            "{}: corrupt screenshot size",
            path.display()
        )));
    }
    let screenshot = if with_screenshot {
        let mut px = vec![0u8; shot_len as usize];
        f.read_exact(&mut px).map_err(io)?;
        Some(if bpp == 3 {
            px.as_chunks::<3>()
                .0
                .iter()
                .flat_map(|c| [c[0], c[1], c[2], 255])
                .collect()
        } else {
            // The alpha channel of SE screenshots is not meaningful.
            for c in px.as_chunks_mut::<4>().0 {
                c[3] = 255;
            }
            px
        })
    } else {
        f.seek(SeekFrom::Current(shot_len as i64)).map_err(io)?;
        None
    };

    // The body, decompressed as far as needed.
    let mut decode: Box<dyn FnMut(usize) -> Result<Vec<u8>> + '_> = match h.compression {
        0 => {
            let mut buf = Vec::new();
            Box::new(move |want| {
                if buf.len() < want {
                    let more = want - buf.len();
                    (&mut f)
                        .take(more as u64)
                        .read_to_end(&mut buf)
                        .map_err(io)?;
                }
                Ok(buf.clone())
            })
        }
        1 | 2 => {
            let mut lens = [0u8; 8];
            f.read_exact(&mut lens).map_err(io)?;
            let raw_len = u32::from_le_bytes(lens[..4].try_into().unwrap()) as usize;
            let packed_len = u32::from_le_bytes(lens[4..].try_into().unwrap()) as usize;
            let lz4 = h.compression == 2;
            let mut packed: Vec<u8> = Vec::new();
            // Read the compressed data in growing chunks until the wanted prefix decodes.
            Box::new(move |want| {
                let want = want.min(raw_len);
                loop {
                    let complete = packed.len() >= packed_len;
                    let attempt = if lz4 {
                        crate::lz4::decompress_prefix(&packed, want, raw_len)
                    } else {
                        zlib_prefix(&packed, want)
                    };
                    match attempt {
                        Ok(out) if out.len() >= want || complete => return Ok(out),
                        Err(e) if complete => return Err(e),
                        _ => {}
                    }
                    let chunk = packed.len().max(64 << 10).min(packed_len - packed.len());
                    let before = packed.len();
                    (&mut f)
                        .take(chunk as u64)
                        .read_to_end(&mut packed)
                        .map_err(io)?;
                    if packed.len() == before {
                        return Err(Error::invalid("save ends inside the compressed body"));
                    }
                }
            })
        }
        c => {
            return Err(Error::invalid(format!(
                "{}: unknown compression type {c}",
                path.display()
            )));
        }
    };

    let body = decode(5)?;
    let mut r = Reader::new(&body);
    h.form_version = r.u8()?;
    let plugin_size = r.u32()? as usize;
    if plugin_size > MAX_PLUGIN_SECTION {
        return Err(Error::invalid(format!(
            "{}: corrupt plugin list",
            path.display()
        )));
    }
    let mut want = 5 + plugin_size + 2;
    let body = decode(want)?;
    let mut r = Reader::new(&body);
    r.skip(5)?;
    let count = r.u8()?;
    for _ in 0..count {
        h.plugins.push(r.wstring()?);
    }
    if h.form_version >= 78 {
        r.pos = 5 + plugin_size;
        let light = r.u16()? as usize;
        // Grow until all names fit (each needs at least 2 bytes).
        want += light * 64;
        loop {
            let body = decode(want.min(want + MAX_PLUGIN_SECTION))?;
            let mut r = Reader::new(&body);
            r.pos = 5 + plugin_size + 2;
            let mut names = Vec::with_capacity(light);
            let ok = (0..light).try_for_each(|_| {
                names.push(r.wstring()?);
                Ok::<_, Error>(())
            });
            match ok {
                Ok(()) => {
                    h.light_plugins = names;
                    break;
                }
                Err(e) => {
                    if body.len() < want || want > 5 + plugin_size + MAX_PLUGIN_SECTION {
                        return Err(e);
                    }
                    want *= 2;
                }
            }
        }
    }
    Ok(Save {
        header: h,
        screenshot,
    })
}

#[cfg(test)]
pub(crate) mod testing {
    use std::io::Write;

    fn wstr(out: &mut Vec<u8>, s: &str) {
        out.extend_from_slice(&(s.len() as u16).to_le_bytes());
        out.extend_from_slice(s.as_bytes());
    }

    /// A save as the game writes it: `compression` 0, 1 (zlib) or 2 (LZ4).
    pub fn build(version: u32, compression: u16, plugins: &[&str], light: &[&str]) -> Vec<u8> {
        let mut h = Vec::new();
        h.extend_from_slice(&version.to_le_bytes());
        h.extend_from_slice(&42u32.to_le_bytes());
        wstr(&mut h, "Lydia");
        h.extend_from_slice(&17u32.to_le_bytes());
        wstr(&mut h, "Whiterun");
        wstr(&mut h, "17.10.201");
        wstr(&mut h, "NordRace");
        h.extend_from_slice(&1u16.to_le_bytes());
        h.extend_from_slice(&100.5f32.to_le_bytes());
        h.extend_from_slice(&300f32.to_le_bytes());
        // 2024-01-01 00:00:00 UTC as FILETIME.
        h.extend_from_slice(&133_485_408_000_000_000u64.to_le_bytes());
        h.extend_from_slice(&2u32.to_le_bytes());
        h.extend_from_slice(&1u32.to_le_bytes());
        if version >= 12 {
            h.extend_from_slice(&compression.to_le_bytes());
        }
        let mut out = b"TESV_SAVEGAME".to_vec();
        out.extend_from_slice(&(h.len() as u32).to_le_bytes());
        out.extend(h);
        let bpp = if version >= 12 { 4 } else { 3 };
        out.extend((0..2 * bpp).map(|i| i as u8 * 10));

        let mut info = vec![plugins.len() as u8];
        for p in plugins {
            wstr(&mut info, p);
        }
        let mut body = vec![if light.is_empty() { 74 } else { 78 }];
        body.extend_from_slice(&(info.len() as u32).to_le_bytes());
        body.extend(info);
        if !light.is_empty() {
            body.extend_from_slice(&(light.len() as u16).to_le_bytes());
            for p in light {
                wstr(&mut body, p);
            }
        }
        // The rest of a real body: change forms etc.
        body.extend((0..200_000u32).map(|i| (i % 13) as u8));
        match compression {
            0 => out.extend(body),
            1 => {
                let mut enc =
                    flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
                enc.write_all(&body).unwrap();
                let packed = enc.finish().unwrap();
                out.extend_from_slice(&(body.len() as u32).to_le_bytes());
                out.extend_from_slice(&(packed.len() as u32).to_le_bytes());
                out.extend(packed);
            }
            _ => {
                let packed = lz4_flex::block::compress(&body);
                out.extend_from_slice(&(body.len() as u32).to_le_bytes());
                out.extend_from_slice(&(packed.len() as u32).to_le_bytes());
                out.extend(packed);
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_compressed_and_plain_saves() {
        let dir = tempfile::tempdir().unwrap();
        let plugins = ["Skyrim.esm", "Update.esm", "Dawnguard.esm", "MyMod.esp"];
        let light = ["ccBGSSSE001-Fish.esm", "Tiny.esp"];
        for (version, compression) in [(12, 2), (12, 1), (12, 0), (9, 0)] {
            let lp: &[&str] = if version >= 12 { &light } else { &[] };
            let p = dir.path().join(format!("s{version}_{compression}.ess"));
            std::fs::write(&p, testing::build(version, compression, &plugins, lp)).unwrap();
            let s = read(&p, true).unwrap();
            let h = &s.header;
            assert_eq!(h.version, version);
            assert_eq!(h.player_name, "Lydia");
            assert_eq!(h.player_level, 17);
            assert_eq!(h.location, "Whiterun");
            assert_eq!(h.race, "NordRace");
            assert_eq!(h.save_number, 42);
            assert_eq!(h.saved_at_ms, 1_704_067_200_000.0);
            assert_eq!(h.plugins, plugins);
            assert_eq!(h.light_plugins, lp);
            let shot = s.screenshot.unwrap();
            assert_eq!(shot.len(), 2 * 4);
            assert_eq!(shot[3], 255);
            // Without the screenshot the result is the same.
            assert_eq!(read(&p, false).unwrap().header.plugins, plugins);
        }
    }

    #[test]
    fn many_light_plugins() {
        let dir = tempfile::tempdir().unwrap();
        let light: Vec<String> = (0..3000)
            .map(|i| format!("A fairly long light plugin name number {i}.esp"))
            .collect();
        let refs: Vec<&str> = light.iter().map(String::as_str).collect();
        let p = dir.path().join("big.ess");
        std::fs::write(&p, testing::build(12, 2, &["Skyrim.esm"], &refs)).unwrap();
        let h = read(&p, false).unwrap().header;
        assert_eq!(h.light_plugins.len(), 3000);
        assert_eq!(h.light_plugins[2999], light[2999]);
    }

    #[test]
    fn rejects_other_files() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("x.ess");
        std::fs::write(&p, b"TES4 not a save at all").unwrap();
        assert!(read(&p, false).is_err());
        let mut save = testing::build(12, 2, &["Skyrim.esm"], &[]);
        save.truncate(save.len() - 10);
        std::fs::write(&p, &save).unwrap();
        // Truncated behind the plugin list: still readable.
        assert!(read(&p, false).is_ok());
        save.truncate(120);
        std::fs::write(&p, &save).unwrap();
        assert!(read(&p, false).is_err());
    }
}
