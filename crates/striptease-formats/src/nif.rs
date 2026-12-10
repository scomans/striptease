//! NIF meshes (Gamebryo 20.2.0.7 as used by Skyrim), read far enough for a preview:
//! header, block types, the texture paths of shader texture sets and effect shaders,
//! and the geometry of `BSTriShape` / `BSDynamicTriShape` blocks (SSE vertex layout) with
//! the node transforms applied.
//!
//! Every block's size is in the header, so unknown blocks are skipped safely. Older
//! `NiTriShape` geometry (Oldrim meshes) is listed but not drawn.

use serde::Serialize;

use crate::{Error, Issue, Reader, Result};

/// Upper bound for the preview geometry.
const MAX_TRIANGLES: usize = 2_000_000;

/// Block types that start with the `NiNode` layout.
const NODES: &[&str] = &[
    "NiNode",
    "BSFadeNode",
    "BSLeafAnimNode",
    "BSTreeNode",
    "BSMultiBoundNode",
    "BSOrderedNode",
    "BSValueNode",
    "NiBillboardNode",
    "NiSwitchNode",
    "NiLODNode",
    "BSRangeNode",
    "BSBlastNode",
    "BSDamageStage",
    "BSDebrisNode",
    "BSMasterParticleSystem",
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShapeInfo {
    pub name: String,
    pub kind: String,
    pub vertices: u32,
    pub triangles: u32,
    /// Drawn in the preview.
    pub drawn: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NifInfo {
    pub header: String,
    pub user_version: u32,
    pub bs_version: u32,
    pub blocks: u32,
    /// Block type → count, most frequent first.
    pub block_types: Vec<(String, u32)>,
    pub textures: Vec<String>,
    pub shapes: Vec<ShapeInfo>,
}

#[derive(Debug, Clone, Default)]
pub struct Mesh {
    /// x, y, z per vertex.
    pub positions: Vec<f32>,
    pub indices: Vec<u32>,
}

#[derive(Clone, Copy)]
struct Transform {
    /// Column-major 3×3 rotation as stored (m11, m21, m31, m12, …).
    r: [f32; 9],
    t: [f32; 3],
    s: f32,
}

impl Transform {
    const IDENTITY: Self = Self {
        r: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0],
        t: [0.0; 3],
        s: 1.0,
    };

    fn apply(&self, p: [f32; 3]) -> [f32; 3] {
        let r = &self.r;
        let x = r[0] * p[0] + r[3] * p[1] + r[6] * p[2];
        let y = r[1] * p[0] + r[4] * p[1] + r[7] * p[2];
        let z = r[2] * p[0] + r[5] * p[1] + r[8] * p[2];
        [
            x * self.s + self.t[0],
            y * self.s + self.t[1],
            z * self.s + self.t[2],
        ]
    }

    /// `self` (parent) after `local` (child).
    fn then(&self, local: &Self) -> Self {
        let (a, b) = (&self.r, &local.r);
        let mut r = [0.0; 9];
        for col in 0..3 {
            for row in 0..3 {
                r[col * 3 + row] = (0..3).map(|k| a[k * 3 + row] * b[col * 3 + k]).sum();
            }
        }
        Self {
            r,
            t: self.apply(local.t),
            s: self.s * local.s,
        }
    }
}

struct Header {
    text: String,
    user_version: u32,
    bs_version: u32,
    types: Vec<String>,
    block_type: Vec<u16>,
    sizes: Vec<u32>,
    strings: Vec<String>,
    data_start: usize,
}

fn sized_string(r: &mut Reader<'_>) -> Result<String> {
    let n = r.u32()? as usize;
    if n > 1 << 16 {
        return Err(Error::invalid("NIF: corrupt string"));
    }
    Ok(Reader::text(r.bytes(n)?))
}

fn short_string(r: &mut Reader<'_>) -> Result<String> {
    let n = r.u8()? as usize;
    let b = r.bytes(n)?;
    Ok(Reader::text(b.strip_suffix(&[0]).unwrap_or(b)))
}

fn header(b: &[u8]) -> Result<Header> {
    let nl = b
        .iter()
        .take(128)
        .position(|&c| c == b'\n')
        .ok_or_else(|| Error::invalid("not a NIF file"))?;
    let text = Reader::text(&b[..nl]);
    if !text.starts_with("Gamebryo File Format") {
        return Err(Error::invalid("not a NIF file"));
    }
    let mut r = Reader::new(b);
    r.pos = nl + 1;
    let version = r.u32()?;
    if version != 0x1402_0007 {
        return Err(Error::invalid(format!(
            "NIF version {text} is not supported (only Skyrim's 20.2.0.7)"
        )));
    }
    if r.u8()? != 1 {
        return Err(Error::invalid("big-endian NIF files are not supported"));
    }
    let user_version = r.u32()?;
    let blocks = r.u32()? as usize;
    if blocks > 1 << 20 {
        return Err(Error::invalid("NIF: corrupt header"));
    }
    let mut bs_version = 0;
    if user_version >= 3 {
        bs_version = r.u32()?;
        short_string(&mut r)?; // author
        if bs_version > 130 {
            r.u32()?;
        }
        if bs_version < 131 {
            short_string(&mut r)?; // process script
        }
        short_string(&mut r)?; // export script
        if bs_version >= 103 {
            short_string(&mut r)?; // max file path
        }
    }
    let n_types = r.u16()? as usize;
    let types = (0..n_types)
        .map(|_| sized_string(&mut r))
        .collect::<Result<Vec<_>>>()?;
    let block_type = (0..blocks)
        .map(|_| r.u16().map(|t| t & 0x7FFF))
        .collect::<Result<Vec<_>>>()?;
    let sizes = (0..blocks).map(|_| r.u32()).collect::<Result<Vec<_>>>()?;
    let n_strings = r.u32()? as usize;
    let _max_len = r.u32()?;
    if n_strings > 1 << 20 {
        return Err(Error::invalid("NIF: corrupt string table"));
    }
    let strings = (0..n_strings)
        .map(|_| sized_string(&mut r))
        .collect::<Result<Vec<_>>>()?;
    let groups = r.u32()? as usize;
    r.skip(groups * 4)?;
    if block_type.iter().any(|&t| t as usize >= types.len()) {
        return Err(Error::invalid("NIF: corrupt block type index"));
    }
    Ok(Header {
        text,
        user_version,
        bs_version,
        types,
        block_type,
        sizes,
        strings,
        data_start: r.pos,
    })
}

/// Checks a NIF's structure (Asset Detective, PLAN Phase 9): header, game version, block
/// types, block sizes against the file and the footer with the root blocks. Block
/// contents are not parsed, so valid but unusual meshes do not show up as broken.
pub fn check(b: &[u8]) -> Vec<Issue> {
    let h = match header(b) {
        Ok(h) => h,
        Err(e) => {
            let msg = e.to_string();
            return vec![Issue::error(
                if msg.starts_with("NIF") || msg.starts_with("not a") {
                    msg
                } else {
                    format!("damaged NIF header ({msg})")
                },
            )];
        }
    };
    let mut out = Vec::new();
    match h.bs_version {
        100 => {}
        83 => out.push(Issue::warning(
            "Skyrim LE mesh: convert it for SE (Cathedral Assets Optimizer); skinned LE meshes crash SE",
        )),
        130.. => {
            return vec![Issue::error(format!(
                "Fallout 4/76 mesh (BS version {}): Skyrim cannot load it",
                h.bs_version
            ))];
        }
        v => out.push(Issue::warning(format!(
            "unusual BS version {v} (Skyrim SE uses 100, LE 83)"
        ))),
    }
    let total: u64 = h.sizes.iter().map(|&s| u64::from(s)).sum();
    let end = h.data_start as u64 + total;
    if end > b.len() as u64 {
        out.push(Issue::error(format!(
            "cut off: the blocks need {} bytes, the file has {}",
            end,
            b.len()
        )));
        return out;
    }
    let mut r = Reader::new(b);
    r.pos = end as usize;
    match refs(&mut r) {
        Ok(roots) if roots.is_empty() => out.push(Issue::error("no root block")),
        Ok(roots) => {
            if roots.iter().any(|&x| x < -1 || x >= h.sizes.len() as i32) {
                out.push(Issue::error("root block reference points outside the file"));
            }
        }
        Err(_) => out.push(Issue::error("cut off: the footer is missing")),
    }
    out
}

/// A parsed `NiAVObject` part and what follows it.
struct Av {
    name: String,
    transform: Transform,
}

fn string_ref(h: &Header, r: &mut Reader<'_>) -> Result<String> {
    let i = r.i32()?;
    Ok(usize::try_from(i)
        .ok()
        .and_then(|i| h.strings.get(i).cloned())
        .unwrap_or_default())
}

fn object_net(h: &Header, r: &mut Reader<'_>) -> Result<String> {
    let name = string_ref(h, r)?;
    let extra = r.u32()? as usize;
    r.skip(extra * 4)?;
    r.i32()?; // controller
    Ok(name)
}

fn av_object(h: &Header, r: &mut Reader<'_>) -> Result<Av> {
    let name = object_net(h, r)?;
    if h.bs_version > 26 {
        r.u32()?;
    } else {
        r.u16()?;
    }
    let t = [r.f32()?, r.f32()?, r.f32()?];
    let mut rot = [0.0; 9];
    for v in &mut rot {
        *v = r.f32()?;
    }
    let s = r.f32()?;
    if h.bs_version <= 34 {
        let props = r.u32()? as usize;
        r.skip(props * 4)?;
    }
    r.i32()?; // collision object
    Ok(Av {
        name,
        transform: Transform { r: rot, t, s },
    })
}

fn refs(r: &mut Reader<'_>) -> Result<Vec<i32>> {
    let n = r.u32()? as usize;
    if n > 1 << 16 {
        return Err(Error::invalid("NIF: corrupt reference list"));
    }
    (0..n).map(|_| r.i32()).collect()
}

/// Reads a NIF: summary and preview geometry.
pub fn read(b: &[u8]) -> Result<(NifInfo, Mesh)> {
    let h = header(b)?;
    let mut offsets = Vec::with_capacity(h.sizes.len());
    let mut pos = h.data_start;
    for &s in &h.sizes {
        offsets.push(pos);
        pos = pos
            .checked_add(s as usize)
            .filter(|&p| p <= b.len())
            .ok_or_else(|| Error::invalid("NIF: block sizes exceed the file"))?;
    }
    let type_of = |i: usize| h.types[h.block_type[i] as usize].as_str();
    let block = |i: usize| Reader::new(&b[offsets[i]..offsets[i] + h.sizes[i] as usize]);

    // Block type statistics.
    let mut counts: Vec<(String, u32)> = Vec::new();
    for i in 0..h.sizes.len() {
        let t = type_of(i);
        match counts.iter_mut().find(|(n, _)| n == t) {
            Some(c) => c.1 += 1,
            None => counts.push((t.to_string(), 1)),
        }
    }
    counts.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

    // Textures.
    let mut textures: Vec<String> = Vec::new();
    for i in 0..h.sizes.len() {
        let mut r = block(i);
        let found: Result<Vec<String>> = match type_of(i) {
            "BSShaderTextureSet" => (|| {
                let n = r.i32()?.clamp(0, 64);
                (0..n).map(|_| sized_string(&mut r)).collect()
            })(),
            "BSEffectShaderProperty" => (|| {
                object_net(&h, &mut r)?;
                r.skip(8 + 16)?; // shader flags, UV offset and scale
                Ok(vec![sized_string(&mut r)?])
            })(),
            _ => Ok(Vec::new()),
        };
        for t in found.unwrap_or_default() {
            if !t.is_empty() && !textures.iter().any(|x| x.eq_ignore_ascii_case(&t)) {
                textures.push(t);
            }
        }
    }

    // World transforms: walk the node tree from the roots (blocks nobody references are
    // roots; in practice block 0).
    let mut world: Vec<Option<Transform>> = vec![None; h.sizes.len()];
    let mut stack: Vec<(usize, Transform)> = vec![(0, Transform::IDENTITY)];
    while let Some((i, parent)) = stack.pop() {
        if i >= h.sizes.len() || world[i].is_some() {
            continue;
        }
        let t = type_of(i);
        let mut r = block(i);
        let Ok(av) = av_object(&h, &mut r) else {
            continue;
        };
        let w = parent.then(&av.transform);
        world[i] = Some(w);
        if NODES.contains(&t)
            && let Ok(children) = refs(&mut r)
        {
            for c in children.into_iter().filter(|&c| c >= 0) {
                stack.push((c as usize, w));
            }
        }
    }

    // Geometry.
    let mut shapes = Vec::new();
    let mut mesh = Mesh::default();
    for (i, world_transform) in world.iter().enumerate() {
        let kind = type_of(i);
        let is_tri = matches!(
            kind,
            "BSTriShape" | "BSDynamicTriShape" | "BSMeshLODTriShape" | "BSSubIndexTriShape"
        );
        if !is_tri && !matches!(kind, "NiTriShape" | "NiTriStrips") {
            continue;
        }
        let mut r = block(i);
        let Ok(av) = av_object(&h, &mut r) else {
            continue;
        };
        let transform = world_transform.unwrap_or(av.transform);
        if !is_tri {
            shapes.push(ShapeInfo {
                name: av.name,
                kind: kind.to_string(),
                vertices: 0,
                triangles: 0,
                drawn: false,
            });
            continue;
        }
        let shape = (|| -> Result<ShapeInfo> {
            r.skip(16)?; // bounding sphere
            if h.bs_version >= 155 {
                r.skip(24)?;
            }
            r.skip(12)?; // skin, shader, alpha property
            let desc = r.u64()?;
            let n_tris = if h.bs_version >= 130 {
                r.u32()? as usize
            } else {
                r.u16()? as usize
            };
            let n_verts = r.u16()? as usize;
            let data_size = r.u32()? as usize;
            let stride = (desc & 0xF) as usize * 4;
            let attrs = desc >> 44;
            let has_pos = attrs & 1 != 0;
            let full_prec = attrs & (1 << 10) != 0 || h.bs_version == 100;
            let mut info = ShapeInfo {
                name: av.name.clone(),
                kind: kind.to_string(),
                vertices: n_verts as u32,
                triangles: n_tris as u32,
                drawn: false,
            };
            if data_size == 0 || stride == 0 {
                return Ok(info);
            }
            let verts = r.bytes(n_verts * stride)?;
            let tris = r.bytes(n_tris * 6)?;
            let mut pos: Vec<[f32; 3]> = Vec::with_capacity(n_verts);
            if kind == "BSDynamicTriShape" {
                if h.bs_version == 100 {
                    // Particle data size (no particle data in dynamic shapes).
                    let _ = r.u32();
                }
                let dyn_size = r.u32()? as usize;
                let d = r.bytes(dyn_size)?;
                for c in d.as_chunks::<16>().0.iter().take(n_verts) {
                    let f = |o: usize| f32::from_le_bytes(c[o..o + 4].try_into().unwrap());
                    pos.push([f(0), f(4), f(8)]);
                }
            } else if has_pos {
                for v in verts.chunks_exact(stride) {
                    pos.push(if full_prec {
                        let f = |o: usize| f32::from_le_bytes(v[o..o + 4].try_into().unwrap());
                        [f(0), f(4), f(8)]
                    } else {
                        let f = |o: usize| half(u16::from_le_bytes([v[o], v[o + 1]]));
                        [f(0), f(2), f(4)]
                    });
                }
            }
            if pos.len() != n_verts || mesh.indices.len() / 3 + n_tris > MAX_TRIANGLES {
                return Ok(info);
            }
            let base = (mesh.positions.len() / 3) as u32;
            for p in &pos {
                mesh.positions.extend_from_slice(&transform.apply(*p));
            }
            for t in tris.as_chunks::<6>().0 {
                let idx = [0, 2, 4].map(|o| u32::from(u16::from_le_bytes([t[o], t[o + 1]])));
                if idx.iter().all(|&k| (k as usize) < n_verts) {
                    mesh.indices.extend(idx.map(|k| base + k));
                }
            }
            info.drawn = true;
            Ok(info)
        })();
        shapes.push(shape.unwrap_or(ShapeInfo {
            name: av.name,
            kind: kind.to_string(),
            vertices: 0,
            triangles: 0,
            drawn: false,
        }));
    }

    Ok((
        NifInfo {
            header: h.text,
            user_version: h.user_version,
            bs_version: h.bs_version,
            blocks: h.sizes.len() as u32,
            block_types: counts,
            textures,
            shapes,
        },
        mesh,
    ))
}

/// IEEE 754 half → f32.
fn half(h: u16) -> f32 {
    let sign = if h & 0x8000 != 0 { -1.0 } else { 1.0 };
    let exp = (h >> 10) & 0x1F;
    let frac = f32::from(h & 0x3FF);
    match exp {
        0 => sign * frac * 2f32.powi(-24),
        31 => sign * f32::INFINITY,
        e => sign * (1.0 + frac / 1024.0) * 2f32.powi(i32::from(e) - 15),
    }
}

#[cfg(test)]
pub(crate) mod testing {
    fn sized(out: &mut Vec<u8>, s: &str) {
        out.extend_from_slice(&(s.len() as u32).to_le_bytes());
        out.extend_from_slice(s.as_bytes());
    }

    fn f(out: &mut Vec<u8>, v: &[f32]) {
        for x in v {
            out.extend_from_slice(&x.to_le_bytes());
        }
    }

    fn i(out: &mut Vec<u8>, v: &[i32]) {
        for x in v {
            out.extend_from_slice(&x.to_le_bytes());
        }
    }

    /// NiObjectNET + NiAVObject (SSE) with a translation.
    fn av(out: &mut Vec<u8>, name: i32, t: [f32; 3]) {
        i(out, &[name, 0, -1]);
        out.extend_from_slice(&14u32.to_le_bytes());
        f(out, &t);
        f(out, &[1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 1.0]);
        i(out, &[-1]);
    }

    /// A NiNode (translated by +10 in x) with one BSTriShape (a single triangle) and a
    /// texture set.
    pub fn build() -> Vec<u8> {
        let mut node = Vec::new();
        av(&mut node, 0, [10.0, 0.0, 0.0]);
        i(&mut node, &[1, 1, 0]); // one child (block 1), no effects

        let mut shape = Vec::new();
        av(&mut shape, 1, [0.0, 0.0, 0.0]);
        f(&mut shape, &[0.0, 0.0, 0.0, 1.0]); // bounding sphere
        i(&mut shape, &[-1, -1, -1]);
        // Vertex desc: 4 dwords (position + bitangent x), attributes VERTEX.
        let desc: u64 = 4 | (1u64 << 44);
        shape.extend_from_slice(&desc.to_le_bytes());
        shape.extend_from_slice(&1u16.to_le_bytes()); // triangles
        shape.extend_from_slice(&3u16.to_le_bytes()); // vertices
        shape.extend_from_slice(&((3 * 16 + 6) as u32).to_le_bytes());
        for p in [[0.0f32, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]] {
            f(&mut shape, &p);
            f(&mut shape, &[0.0]);
        }
        for k in [0u16, 1, 2] {
            shape.extend_from_slice(&k.to_le_bytes());
        }
        shape.extend_from_slice(&0u32.to_le_bytes()); // particle data size

        let mut texset = Vec::new();
        i(&mut texset, &[2]);
        sized(&mut texset, "textures\\armor\\iron_d.dds");
        sized(&mut texset, "textures\\armor\\iron_n.dds");

        let blocks = [
            ("NiNode", node),
            ("BSTriShape", shape),
            ("BSShaderTextureSet", texset),
        ];
        let mut out = b"Gamebryo File Format, Version 20.2.0.7\n".to_vec();
        out.extend_from_slice(&0x1402_0007u32.to_le_bytes());
        out.push(1);
        out.extend_from_slice(&12u32.to_le_bytes());
        out.extend_from_slice(&(blocks.len() as u32).to_le_bytes());
        out.extend_from_slice(&100u32.to_le_bytes());
        for s in ["author", "process", "export"] {
            out.push(s.len() as u8 + 1);
            out.extend_from_slice(s.as_bytes());
            out.push(0);
        }
        out.extend_from_slice(&(blocks.len() as u16).to_le_bytes());
        for (t, _) in &blocks {
            sized(&mut out, t);
        }
        for k in 0..blocks.len() as u16 {
            out.extend_from_slice(&k.to_le_bytes());
        }
        for (_, b) in &blocks {
            out.extend_from_slice(&(b.len() as u32).to_le_bytes());
        }
        out.extend_from_slice(&2u32.to_le_bytes());
        out.extend_from_slice(&8u32.to_le_bytes());
        sized(&mut out, "Root");
        sized(&mut out, "IronHelmet");
        out.extend_from_slice(&0u32.to_le_bytes()); // groups
        for (_, b) in blocks {
            out.extend(b);
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_shape_textures_and_transform() {
        let (info, mesh) = read(&testing::build()).unwrap();
        assert_eq!(info.bs_version, 100);
        assert_eq!(info.blocks, 3);
        assert_eq!(
            info.textures,
            ["textures\\armor\\iron_d.dds", "textures\\armor\\iron_n.dds"]
        );
        assert_eq!(info.shapes.len(), 1);
        let s = &info.shapes[0];
        assert_eq!(
            (s.name.as_str(), s.vertices, s.triangles, s.drawn),
            ("IronHelmet", 3, 1, true)
        );
        assert_eq!(mesh.indices, [0, 1, 2]);
        // The node's translation is applied.
        assert_eq!(&mesh.positions[3..6], &[11.0, 0.0, 0.0]);
    }

    #[test]
    fn rejects_other_files() {
        assert!(read(b"not a nif").is_err());
        let mut b = testing::build();
        b.truncate(b.len() - 10);
        assert!(read(&b).is_err());
    }

    #[test]
    fn checks_structure() {
        let mut ok = testing::build();
        // The test builder has no footer: one root, block 0.
        ok.extend_from_slice(&1u32.to_le_bytes());
        ok.extend_from_slice(&0i32.to_le_bytes());
        assert_eq!(check(&ok), vec![]);
        let cut = &ok[..ok.len() - 8];
        assert!(check(cut)[0].message.contains("footer"));
        let cut = &ok[..ok.len() - 30];
        assert!(
            check(cut)[0].message.starts_with("cut off"),
            "{:?}",
            check(cut)
        );
        assert!(check(b"hello")[0].message.contains("not a NIF"));
        // BS version 83 (LE) is a warning, 130 (FO4) an error.
        let at = ok
            .windows(4)
            .position(|w| w == 100u32.to_le_bytes())
            .unwrap();
        let mut le = ok.clone();
        le[at..at + 4].copy_from_slice(&83u32.to_le_bytes());
        assert_eq!(check(&le)[0].severity, crate::Severity::Warning);
        let mut fo4 = ok.clone();
        fo4[at..at + 4].copy_from_slice(&130u32.to_le_bytes());
        // From BS version 103 on the header also has a "max file path" string.
        let after_export = fo4.windows(7).position(|w| w == b"export\0").unwrap() + 7;
        fo4.splice(after_export..after_export, [1u8, 0]);
        assert!(check(&fo4)[0].message.contains("Fallout 4"));
        let mut bad_root = ok.clone();
        let n = bad_root.len();
        bad_root[n - 4..].copy_from_slice(&7i32.to_le_bytes());
        assert!(check(&bad_root)[0].message.contains("root block"));
    }

    #[test]
    fn half_floats() {
        assert_eq!(half(0x3C00), 1.0);
        assert_eq!(half(0xC000), -2.0);
        assert_eq!(half(0), 0.0);
    }
}
