//! DDS textures decoded to RGBA for previews.
//!
//! The decoder (BC1–BC7 and uncompressed formats) comes from `image_dds`. A preview never
//! needs the full 4K/8K level: the largest mip level that fits into `max_dim` is decoded,
//! and textures without mip levels are scaled down afterwards.

use serde::Serialize;

use image_dds::ddsfile::Dds;

use crate::{Error, Issue, Result};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextureInfo {
    pub width: u32,
    pub height: u32,
    pub mipmaps: u32,
    /// Array layers (6 for cube maps).
    pub layers: u32,
    pub format: String,
}

#[derive(Debug, Clone)]
pub struct Decoded {
    pub info: TextureInfo,
    /// Size of the decoded image.
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

fn format_name(dds: &Dds) -> String {
    if let Some(f) = dds.get_dxgi_format() {
        format!("{f:?}")
    } else if let Some(f) = dds.get_d3d_format() {
        format!("{f:?}")
    } else {
        "unknown".into()
    }
}

/// Reads only the header.
pub fn info(bytes: &[u8]) -> Result<TextureInfo> {
    let dds = Dds::read(bytes).map_err(|e| Error::invalid(format!("DDS: {e}")))?;
    Ok(TextureInfo {
        width: dds.get_width(),
        height: dds.get_height(),
        mipmaps: dds.get_num_mipmap_levels(),
        layers: dds.get_num_array_layers(),
        format: format_name(&dds),
    })
}

/// Decodes the first layer at the largest mip level not bigger than `max_dim`.
pub fn decode(bytes: &[u8], max_dim: u32) -> Result<Decoded> {
    let dds = Dds::read(bytes).map_err(|e| Error::invalid(format!("DDS: {e}")))?;
    let surface =
        image_dds::Surface::from_dds(&dds).map_err(|e| Error::invalid(format!("DDS: {e}")))?;
    let info = TextureInfo {
        width: surface.width,
        height: surface.height,
        mipmaps: surface.mipmaps,
        layers: surface.layers,
        format: format_name(&dds),
    };
    let max_dim = max_dim.max(1);
    let mut mip = 0;
    while mip + 1 < surface.mipmaps
        && image_dds::mip_dimension(surface.width.max(surface.height), mip) > max_dim
    {
        mip += 1;
    }
    let img = surface
        .decode_layers_mipmaps_rgba8(0..1, mip..mip + 1)
        .map_err(|e| Error::invalid(format!("DDS: {e}")))?;
    let (w, h) = (img.width, img.height);
    let mut rgba = img.data;
    // Volume textures: the first slice.
    rgba.truncate(w as usize * h as usize * 4);
    let (rgba, w, h) = shrink(rgba, w, h, max_dim);
    Ok(Decoded {
        info,
        width: w,
        height: h,
        rgba,
    })
}

/// Box-filters an RGBA image down by an integer factor until it fits into `max_dim`.
pub fn shrink(rgba: Vec<u8>, w: u32, h: u32, max_dim: u32) -> (Vec<u8>, u32, u32) {
    let longest = w.max(h);
    if longest <= max_dim || w == 0 || h == 0 {
        return (rgba, w, h);
    }
    let f = longest.div_ceil(max_dim);
    let (nw, nh) = ((w / f).max(1), (h / f).max(1));
    let mut out = vec![0u8; (nw * nh * 4) as usize];
    for y in 0..nh {
        for x in 0..nw {
            let mut acc = [0u32; 4];
            let mut n = 0;
            for dy in 0..f {
                for dx in 0..f {
                    let (sx, sy) = (x * f + dx, y * f + dy);
                    if sx < w && sy < h {
                        let i = ((sy * w + sx) * 4) as usize;
                        for c in 0..4 {
                            acc[c] += u32::from(rgba[i + c]);
                        }
                        n += 1;
                    }
                }
            }
            let o = ((y * nw + x) * 4) as usize;
            for c in 0..4 {
                out[o + c] = (acc[c] / n.max(1)) as u8;
            }
        }
    }
    (out, nw, nh)
}

// ----- check (PLAN Phase 9, Asset Detective) -------------------------------------------------

/// Bytes of the header needed by [`check`] (magic, header, DX10 extension).
pub const CHECK_HEADER_LEN: usize = 148;

fn le32(b: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
}

/// Size unit of a format: bytes per 4×4 block (compressed) or per pixel.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Unit {
    Block(u32),
    Pixel(u32),
}

fn dxgi_unit(f: u32) -> Option<Unit> {
    Some(match f {
        70..=72 | 79..=81 => Unit::Block(8),
        73..=78 | 82..=84 | 94..=99 => Unit::Block(16),
        1..=4 => Unit::Pixel(16),
        10..=14 => Unit::Pixel(8),
        23..=43 | 87..=93 => Unit::Pixel(4),
        48..=57 | 85 | 86 | 115 => Unit::Pixel(2),
        60..=65 => Unit::Pixel(1),
        _ => return None,
    })
}

fn fourcc_unit(cc: &[u8]) -> Option<Unit> {
    Some(match cc {
        b"DXT1" | b"ATI1" | b"BC4U" | b"BC4S" => Unit::Block(8),
        b"DXT2" | b"DXT3" | b"DXT4" | b"DXT5" | b"ATI2" | b"BC5U" | b"BC5S" => Unit::Block(16),
        _ => return None,
    })
}

/// Checks a DDS texture from its first [`CHECK_HEADER_LEN`] bytes (fewer for a damaged
/// file) and its size on disk: header, dimensions, mip levels and whether the data is
/// complete. Unknown formats get no size check.
pub fn check(head: &[u8], file_len: u64) -> Vec<Issue> {
    if head.len() < 128 || &head[..4] != b"DDS " || le32(head, 4) != 124 {
        return vec![Issue::error(if head.len() >= 4 && &head[..4] == b"DDS " {
            "damaged DDS header (cut off or overwritten)"
        } else {
            "not a DDS file (wrong signature)"
        })];
    }
    let mut out = Vec::new();
    let flags = le32(head, 8);
    let height = le32(head, 12);
    let width = le32(head, 16);
    let depth = le32(head, 24);
    let mut mips = le32(head, 28);
    let pf_flags = le32(head, 80);
    let fourcc = &head[84..88];
    let bits = le32(head, 88);
    let caps2 = le32(head, 112);
    if width == 0 || height == 0 {
        return vec![Issue::error(format!("invalid size {width}×{height}"))];
    }
    if width > 16384 || height > 16384 {
        out.push(Issue::warning(format!(
            "{width}×{height} is larger than the GPU limit of 16384"
        )));
    }
    if flags & 0x2_0000 == 0 || mips == 0 {
        mips = 1;
    }
    let max_mips = 32 - width.max(height).leading_zeros();
    if mips > max_mips {
        out.push(Issue::error(format!(
            "{mips} mip levels, but {width}×{height} allows at most {max_mips}"
        )));
        return out;
    }
    let dx10 = pf_flags & 0x4 != 0 && fourcc == b"DX10";
    let (unit, mut layers, header_len) = if dx10 {
        if head.len() < CHECK_HEADER_LEN {
            return vec![Issue::error("damaged DDS header (DX10 part cut off)")];
        }
        let cube = le32(head, 136) & 0x4 != 0;
        let array = le32(head, 140).max(1);
        (
            dxgi_unit(le32(head, 128)),
            array * if cube { 6 } else { 1 },
            148u64,
        )
    } else {
        let unit = if pf_flags & 0x4 != 0 {
            fourcc_unit(fourcc)
        } else if bits.is_multiple_of(8) && (8..=128).contains(&bits) {
            Some(Unit::Pixel(bits / 8))
        } else {
            None
        };
        let faces = if caps2 & 0x200 != 0 {
            (caps2 & 0xFC00).count_ones().max(1)
        } else {
            1
        };
        (unit, faces, 128u64)
    };
    if let Some(Unit::Block(_)) = unit
        && (!width.is_multiple_of(4) || !height.is_multiple_of(4))
    {
        out.push(Issue::warning(format!(
            "block-compressed texture of {width}×{height}: sides not divisible by 4 can crash the game"
        )));
    }
    // Volume textures are rare in Skyrim; their size is not checked.
    let volume = caps2 & 0x20_0000 != 0 && depth > 1;
    if let (Some(unit), false) = (unit, volume) {
        layers = layers.max(1);
        let mut per_layer: u64 = 0;
        for level in 0..mips {
            let w = u64::from((width >> level).max(1));
            let h = u64::from((height >> level).max(1));
            per_layer += match unit {
                Unit::Block(b) => w.div_ceil(4) * h.div_ceil(4) * u64::from(b),
                Unit::Pixel(p) => w * h * u64::from(p),
            };
        }
        let expected = header_len + per_layer * u64::from(layers);
        if file_len < expected {
            out.push(Issue::error(format!(
                "cut off: {} of {} bytes ({} missing)",
                file_len,
                expected,
                expected - file_len
            )));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Severity;
    use image_dds::ddsfile::{AlphaMode, D3D10ResourceDimension, DxgiFormat, NewDxgiParams};

    fn bc1_red(size: u32, mips: u32) -> Vec<u8> {
        let mut dds = Dds::new_dxgi(NewDxgiParams {
            height: size,
            width: size,
            depth: None,
            format: DxgiFormat::BC1_UNorm,
            mipmap_levels: Some(mips),
            array_layers: None,
            caps2: None,
            is_cubemap: false,
            resource_dimension: D3D10ResourceDimension::Texture2D,
            alpha_mode: AlphaMode::Straight,
        })
        .unwrap();
        let data = dds.get_mut_data(0).unwrap();
        // Every block: color0 = pure red (565), all indices 0.
        for block in data.as_chunks_mut::<8>().0 {
            block.copy_from_slice(&[0x00, 0xF8, 0x00, 0x00, 0, 0, 0, 0]);
        }
        let mut out = Vec::new();
        dds.write(&mut out).unwrap();
        out
    }

    #[test]
    fn decodes_bc1_and_picks_a_mip() {
        let bytes = bc1_red(64, 5);
        let i = info(&bytes).unwrap();
        assert_eq!((i.width, i.height, i.mipmaps), (64, 64, 5));
        assert!(i.format.contains("BC1"), "{}", i.format);
        let d = decode(&bytes, 16).unwrap();
        assert_eq!((d.width, d.height), (16, 16));
        assert_eq!(&d.rgba[..4], &[255, 0, 0, 255]);
        // Without mip levels the image is scaled down.
        let d = decode(&bc1_red(64, 1), 16).unwrap();
        assert_eq!((d.width, d.height), (16, 16));
        assert_eq!(&d.rgba[..4], &[255, 0, 0, 255]);
    }

    #[test]
    fn rejects_other_files() {
        assert!(decode(b"PNG not a dds", 256).is_err());
    }

    #[test]
    fn checks_textures() {
        let ok = bc1_red(64, 7);
        assert_eq!(check(&ok[..CHECK_HEADER_LEN], ok.len() as u64), vec![]);
        // Cut off: the last mip levels are missing.
        let issues = check(&ok[..CHECK_HEADER_LEN], ok.len() as u64 - 8);
        assert!(
            issues[0].severity == Severity::Error && issues[0].message.contains("8 missing"),
            "{issues:?}"
        );
        // Not a DDS, damaged header.
        assert_eq!(
            check(b"PNG", 3)[0].message,
            "not a DDS file (wrong signature)"
        );
        assert!(check(&ok[..60], 60)[0].message.contains("damaged"));
        // Too many mip levels for the size.
        let mut bad = ok.clone();
        bad[28..32].copy_from_slice(&9u32.to_le_bytes());
        assert!(
            check(&bad[..CHECK_HEADER_LEN], bad.len() as u64)[0]
                .message
                .contains("at most 7")
        );
        // Sides not divisible by 4.
        let mut odd = bc1_red(64, 1);
        odd[16..20].copy_from_slice(&62u32.to_le_bytes());
        let issues = check(&odd[..CHECK_HEADER_LEN], odd.len() as u64);
        assert!(
            issues
                .iter()
                .any(|i| i.severity == Severity::Warning && i.message.contains("divisible by 4")),
            "{issues:?}"
        );
    }
}
