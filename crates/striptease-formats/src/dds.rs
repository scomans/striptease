//! DDS textures decoded to RGBA for previews.
//!
//! The decoder (BC1–BC7 and uncompressed formats) comes from `image_dds`. A preview never
//! needs the full 4K/8K level: the largest mip level that fits into `max_dim` is decoded,
//! and textures without mip levels are scaled down afterwards.

use serde::Serialize;

use image_dds::ddsfile::Dds;

use crate::{Error, Result};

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

#[cfg(test)]
mod tests {
    use super::*;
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
}
