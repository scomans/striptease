//! Which exterior cells a plugin touches (PLAN Phase 9, world heatmap).
//!
//! Unlike the flat skim in [`crate::record`], this walk follows the group nesting:
//!
//! - `WRLD` top group → type 1 group (label: the worldspace's FormID) → exterior blocks
//!   (types 4 and 5) → a `CELL` record directly followed by its type 6 group (label: that
//!   cell's FormID) → temporary / persistent / distant children (types 8, 9, 10).
//! - A cell's grid position is the `XCLC` subrecord of its `CELL` record. Interior cells
//!   and a worldspace's persistent cell have none and are not on the map.
//! - Per exterior cell we count the child records (references, navmeshes), note whether
//!   the `CELL` record itself and the `LAND` record are in the plugin, and keep a coarse
//!   copy of the landscape heights (every eighth vertex of `VHGT`) for a relief map.

use std::collections::{BTreeMap, HashMap};
use std::io::Read;

use flate2::read::ZlibDecoder;

use crate::record::{HEADER, ScanError, parse_masters, u32_at, zstring};

/// Landscape samples per axis: vertices 0, 8, 16, 24 and 32 of the 33×33 grid.
pub const GRID: usize = 5;
pub const SAMPLES: usize = GRID * GRID;

const COMPRESSED: u32 = 0x0004_0000;
const VERTICES: usize = 33;

/// What one plugin does in one exterior cell.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CellEdit {
    pub x: i32,
    pub y: i32,
    /// The plugin has the `CELL` record (new or overriding).
    pub cell: bool,
    /// The plugin has the `LAND` record.
    pub land: bool,
    /// Records in the cell's children except `LAND`.
    pub refs: u32,
    /// Landscape heights in steps of 8 game units, row by row (south to north), present
    /// when the `LAND` record has `VHGT`.
    pub heights: Option<[i16; SAMPLES]>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WorldCells {
    /// FormID as the plugin writes it (the high byte indexes [`CellScan::masters`]).
    pub world: u32,
    /// Sorted by `(y, x)`.
    pub cells: Vec<CellEdit>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CellScan {
    pub masters: Vec<String>,
    pub worlds: Vec<WorldCells>,
    /// Editor ids of the worldspaces the plugin defines or overrides.
    pub world_names: Vec<(u32, String)>,
}

/// Where the walk is: the enclosing worldspace and cell, if any.
#[derive(Clone, Copy, Default)]
struct Scope {
    world: Option<u32>,
    cell: Option<(i32, i32)>,
}

#[derive(Default)]
struct Walk {
    /// Grid position of every exterior `CELL` seen so far, by FormID.
    positions: HashMap<u32, (i32, i32)>,
    edits: BTreeMap<(u32, i32, i32), CellEdit>,
    names: Vec<(u32, String)>,
}

/// The subrecord `kind` of a record's data, following `XXXX` size overrides.
fn subrecord<'a>(data: &'a [u8], kind: &[u8; 4]) -> Option<&'a [u8]> {
    let mut pos = 0;
    let mut big: Option<usize> = None;
    while pos + 6 <= data.len() {
        let name = &data[pos..pos + 4];
        let mut size = u16::from_le_bytes([data[pos + 4], data[pos + 5]]) as usize;
        pos += 6;
        if let Some(s) = big.take() {
            size = s;
        }
        let body = data.get(pos..pos + size)?;
        if name == b"XXXX" {
            big = u32_at(body, 0).map(|v| v as usize);
        } else if name == kind {
            return Some(body);
        }
        pos += size;
    }
    None
}

fn inflate(body: &[u8]) -> Option<Vec<u8>> {
    let expected = u32_at(body, 0)? as usize;
    let mut out = Vec::with_capacity(expected.min(1 << 24));
    ZlibDecoder::new(body.get(4..)?)
        .read_to_end(&mut out)
        .ok()?;
    Some(out)
}

/// Coarse landscape heights from a `VHGT` subrecord: a float offset, then 33×33 signed
/// byte deltas (each relative to its left neighbour, the first of a row to the row above).
fn coarse_heights(vhgt: &[u8]) -> Option<[i16; SAMPLES]> {
    let offset = f32::from_le_bytes(vhgt.get(..4)?.try_into().ok()?);
    let deltas = vhgt.get(4..4 + VERTICES * VERTICES)?;
    let mut out = [0i16; SAMPLES];
    let mut row_start = offset;
    for row in 0..VERTICES {
        row_start += f32::from(deltas[row * VERTICES] as i8);
        let mut h = row_start;
        for col in 0..VERTICES {
            if col > 0 {
                h += f32::from(deltas[row * VERTICES + col] as i8);
            }
            if row % 8 == 0 && col % 8 == 0 {
                out[(row / 8) * GRID + col / 8] = h.round().clamp(-32768.0, 32767.0) as i16;
            }
        }
    }
    Some(out)
}

impl Walk {
    fn record(&mut self, b: &[u8], pos: usize, scope: Scope) -> Result<usize, ScanError> {
        let kind = &b[pos..pos + 4];
        let size = u32_at(b, pos + 4).ok_or(ScanError::Corrupt(pos))? as usize;
        let flags = u32_at(b, pos + 8).ok_or(ScanError::Corrupt(pos))?;
        let form_id = u32_at(b, pos + 12).ok_or(ScanError::Corrupt(pos))?;
        let end = pos + HEADER + size;
        let body = b.get(pos + HEADER..end).ok_or(ScanError::Corrupt(pos))?;
        let unpacked;
        let data = if flags & COMPRESSED != 0 && matches!(kind, b"CELL" | b"LAND" | b"WRLD") {
            unpacked = inflate(body);
            unpacked.as_deref().unwrap_or(&[])
        } else {
            body
        };
        match kind {
            b"WRLD" => {
                if let Some(name) = subrecord(data, b"EDID") {
                    self.names.push((form_id, zstring(name)));
                }
            }
            b"CELL" => {
                let position = subrecord(data, b"XCLC").and_then(|c| {
                    Some((
                        i32::from_le_bytes(c.get(0..4)?.try_into().ok()?),
                        i32::from_le_bytes(c.get(4..8)?.try_into().ok()?),
                    ))
                });
                if let Some((x, y)) = position {
                    self.positions.insert(form_id, (x, y));
                    if let Some(world) = scope.world {
                        self.edit(world, x, y).cell = true;
                    }
                }
            }
            b"LAND" => {
                if let (Some(world), Some((x, y))) = (scope.world, scope.cell) {
                    let heights = subrecord(data, b"VHGT").and_then(coarse_heights);
                    let edit = self.edit(world, x, y);
                    edit.land = true;
                    edit.heights = heights;
                }
            }
            _ => {
                if let (Some(world), Some((x, y))) = (scope.world, scope.cell) {
                    self.edit(world, x, y).refs += 1;
                }
            }
        }
        Ok(end)
    }

    fn edit(&mut self, world: u32, x: i32, y: i32) -> &mut CellEdit {
        self.edits.entry((world, y, x)).or_insert_with(|| CellEdit {
            x,
            y,
            ..Default::default()
        })
    }

    fn walk(
        &mut self,
        b: &[u8],
        mut pos: usize,
        end: usize,
        scope: Scope,
    ) -> Result<(), ScanError> {
        while pos + HEADER <= end {
            if &b[pos..pos + 4] != b"GRUP" {
                pos = self.record(b, pos, scope)?;
                continue;
            }
            let size = u32_at(b, pos + 4).ok_or(ScanError::Corrupt(pos))? as usize;
            let label = u32_at(b, pos + 8).ok_or(ScanError::Corrupt(pos))?;
            let kind = u32_at(b, pos + 12).ok_or(ScanError::Corrupt(pos))?;
            let group_end = pos + size;
            if size < HEADER || group_end > end {
                return Err(ScanError::Corrupt(pos));
            }
            let inner = match kind {
                1 => Scope {
                    world: Some(label),
                    cell: None,
                },
                6 => Scope {
                    cell: self.positions.get(&label).copied(),
                    ..scope
                },
                _ => scope,
            };
            self.walk(b, pos + HEADER, group_end, inner)?;
            pos = group_end;
        }
        if pos != end {
            return Err(ScanError::Corrupt(pos));
        }
        Ok(())
    }
}

/// Walks a whole plugin file for its exterior cells.
pub fn scan_cells(b: &[u8]) -> Result<CellScan, ScanError> {
    if b.len() < HEADER || &b[..4] != b"TES4" {
        return Err(ScanError::NotAPlugin);
    }
    let size = u32_at(b, 4).unwrap_or(0) as usize;
    let header = b.get(HEADER..HEADER + size).ok_or(ScanError::Corrupt(0))?;
    let mut walk = Walk::default();
    walk.walk(b, HEADER + size, b.len(), Scope::default())?;

    let mut worlds: Vec<WorldCells> = Vec::new();
    for ((world, _, _), edit) in walk.edits {
        match worlds.last_mut() {
            Some(w) if w.world == world => w.cells.push(edit),
            _ => worlds.push(WorldCells {
                world,
                cells: vec![edit],
            }),
        }
    }
    Ok(CellScan {
        masters: parse_masters(header),
        worlds,
        world_names: walk.names,
    })
}

// ----- cache encoding ------------------------------------------------------------------
// masters (count, then u32-length-prefixed UTF-8), world names (count, FormID, string), then
// the worlds: count, and per world its FormID, cell count and the cells (x, y as i32 LE,
// a flag byte: 1 = CELL, 2 = LAND, 4 = heights; refs as u32; the heights as i16 LE).

pub(crate) fn encode(s: &CellScan) -> Vec<u8> {
    let mut out = Vec::new();
    let u32_ = |out: &mut Vec<u8>, v: u32| out.extend_from_slice(&v.to_le_bytes());
    let string = |out: &mut Vec<u8>, t: &str| {
        out.extend_from_slice(&(t.len() as u32).to_le_bytes());
        out.extend_from_slice(t.as_bytes());
    };
    u32_(&mut out, s.masters.len() as u32);
    for m in &s.masters {
        string(&mut out, m);
    }
    u32_(&mut out, s.world_names.len() as u32);
    for (id, name) in &s.world_names {
        u32_(&mut out, *id);
        string(&mut out, name);
    }
    u32_(&mut out, s.worlds.len() as u32);
    for w in &s.worlds {
        u32_(&mut out, w.world);
        u32_(&mut out, w.cells.len() as u32);
        for c in &w.cells {
            out.extend_from_slice(&c.x.to_le_bytes());
            out.extend_from_slice(&c.y.to_le_bytes());
            out.push(u8::from(c.cell) | u8::from(c.land) << 1 | u8::from(c.heights.is_some()) << 2);
            u32_(&mut out, c.refs);
            for h in c.heights.iter().flatten() {
                out.extend_from_slice(&h.to_le_bytes());
            }
        }
    }
    out
}

struct Reader<'a> {
    b: &'a [u8],
    pos: usize,
}

impl Reader<'_> {
    fn take(&mut self, n: usize) -> Option<&[u8]> {
        let s = self.b.get(self.pos..self.pos.checked_add(n)?)?;
        self.pos += n;
        Some(s)
    }

    fn u32(&mut self) -> Option<u32> {
        Some(u32::from_le_bytes(self.take(4)?.try_into().ok()?))
    }

    fn string(&mut self) -> Option<String> {
        let n = self.u32()? as usize;
        String::from_utf8(self.take(n)?.to_vec()).ok()
    }
}

pub(crate) fn decode(b: &[u8]) -> Option<CellScan> {
    let mut r = Reader { b, pos: 0 };
    let masters = (0..r.u32()?).map(|_| r.string()).collect::<Option<_>>()?;
    let world_names = (0..r.u32()?)
        .map(|_| Some((r.u32()?, r.string()?)))
        .collect::<Option<_>>()?;
    let mut worlds = Vec::new();
    for _ in 0..r.u32()? {
        let world = r.u32()?;
        let mut cells = Vec::new();
        for _ in 0..r.u32()? {
            let x = r.u32()? as i32;
            let y = r.u32()? as i32;
            let flags = *r.take(1)?.first()?;
            let refs = r.u32()?;
            let heights = if flags & 4 != 0 {
                let raw = r.take(SAMPLES * 2)?;
                let mut h = [0i16; SAMPLES];
                for (slot, c) in h.iter_mut().zip(raw.as_chunks::<2>().0) {
                    *slot = i16::from_le_bytes(*c);
                }
                Some(h)
            } else {
                None
            };
            cells.push(CellEdit {
                x,
                y,
                cell: flags & 1 != 0,
                land: flags & 2 != 0,
                refs,
                heights,
            });
        }
        worlds.push(WorldCells { world, cells });
    }
    (r.pos == b.len()).then_some(CellScan {
        masters,
        worlds,
        world_names,
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    fn sub(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut v = kind.to_vec();
        v.extend_from_slice(&(body.len() as u16).to_le_bytes());
        v.extend_from_slice(body);
        v
    }

    fn record(kind: &[u8; 4], id: u32, data: &[u8]) -> Vec<u8> {
        let mut v = kind.to_vec();
        v.extend_from_slice(&(data.len() as u32).to_le_bytes());
        v.extend_from_slice(&0u32.to_le_bytes());
        v.extend_from_slice(&id.to_le_bytes());
        v.extend_from_slice(&[0u8; 8]);
        v.extend_from_slice(data);
        v
    }

    fn group(label: [u8; 4], kind: u32, children: &[Vec<u8>]) -> Vec<u8> {
        let body: Vec<u8> = children.concat();
        let mut v = b"GRUP".to_vec();
        v.extend_from_slice(&((HEADER + body.len()) as u32).to_le_bytes());
        v.extend_from_slice(&label);
        v.extend_from_slice(&kind.to_le_bytes());
        v.extend_from_slice(&[0u8; 8]);
        v.extend_from_slice(&body);
        v
    }

    fn vhgt(offset: f32, delta: i8) -> Vec<u8> {
        let mut v = offset.to_le_bytes().to_vec();
        v.extend(std::iter::repeat_n(delta as u8, VERTICES * VERTICES));
        v.extend_from_slice(&[0; 3]);
        v
    }

    /// One worldspace `Tamriel` (FormID 0x3C) with the cell (x, y) and a reference and
    /// landscape in it, plus an interior cell that must be ignored.
    pub(crate) fn plugin_with_cell(x: i32, y: i32) -> Vec<u8> {
        let mut tes4 = sub(b"HEDR", &[0; 12]);
        tes4.extend(sub(b"MAST", b"Skyrim.esm\0"));
        tes4.extend(sub(b"DATA", &[0; 8]));
        let mut xclc = x.to_le_bytes().to_vec();
        xclc.extend_from_slice(&y.to_le_bytes());
        xclc.extend_from_slice(&[0; 4]);
        let cell_id: u32 = 0x0100_0900;
        let children = group(
            cell_id.to_le_bytes(),
            9,
            &[
                record(b"REFR", 0x0100_0901, b""),
                record(b"LAND", 0x0100_0902, &sub(b"VHGT", &vhgt(2.0, 1))),
                record(b"NAVM", 0x0100_0903, b""),
            ],
        );
        let cell = [
            record(b"CELL", cell_id, &sub(b"XCLC", &xclc)),
            group(cell_id.to_le_bytes(), 6, &[children]),
        ]
        .concat();
        let world = group(
            0x3Cu32.to_le_bytes(),
            1,
            &[group([0; 4], 4, &[group([0; 4], 5, &[cell])])],
        );
        let interior = record(b"CELL", 0x0100_0A00, &sub(b"DATA", &[1]));
        let mut out = record(b"TES4", 0, &tes4);
        out.extend(group(
            *b"WRLD",
            0,
            &[record(b"WRLD", 0x3C, &sub(b"EDID", b"Tamriel\0")), world],
        ));
        out.extend(group(*b"CELL", 0, &[interior]));
        out
    }

    #[test]
    fn finds_exterior_cells_in_their_worldspace() {
        let s = scan_cells(&plugin_with_cell(-3, 12)).unwrap();
        assert_eq!(s.masters, ["Skyrim.esm"]);
        assert_eq!(s.world_names, [(0x3C, "Tamriel".to_string())]);
        let [w] = &s.worlds[..] else { panic!() };
        assert_eq!(w.world, 0x3C);
        let [c] = &w.cells[..] else { panic!() };
        assert_eq!((c.x, c.y), (-3, 12));
        assert!(c.cell && c.land);
        assert_eq!(
            c.refs, 2,
            "the reference and the navmesh, not the landscape"
        );
        // Offset 2, every delta +1: the first row starts at 3 and rises by one per vertex.
        let h = c.heights.unwrap();
        assert_eq!((h[0], h[1], h[GRID]), (3, 11, 11));
    }

    #[test]
    fn cache_encoding_round_trips() {
        let s = scan_cells(&plugin_with_cell(5, -7)).unwrap();
        assert_eq!(decode(&encode(&s)), Some(s));
        assert_eq!(decode(b"x"), None);
    }

    #[test]
    fn rejects_garbage() {
        let mut b = plugin_with_cell(0, 0);
        b.truncate(b.len() - 3);
        assert!(scan_cells(&b).is_err());
        assert!(matches!(scan_cells(b"nope"), Err(ScanError::NotAPlugin)));
    }
}
