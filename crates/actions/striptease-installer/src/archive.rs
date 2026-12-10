//! Reading archives: listing (headers only), reading single entries into memory and
//! extracting a set of entries to destinations.
//!
//! - **7z** (`sevenz-turbo`): only the blocks holding wanted files are decoded; blocks
//!   are spread over threads, and LZMA2 decodes on several threads where the archive
//!   allows it.
//! - **zip** (`zip`): entries are independent, so they are extracted in parallel, each
//!   worker with its own file handle.
//! - **rar** (`rars`): non-solid archives decode members in parallel; solid ones stream.
//!
//! Entry paths are normalized (`/`, no leading `./` or `/`); entries that would leave the
//! destination (`..`) are dropped.

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use rayon::prelude::*;

use crate::InstallError;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
pub enum Format {
    Zip,
    SevenZip,
    Rar,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    /// Normalized path inside the archive (original case).
    pub path: String,
    pub size: u64,
    pub crc: Option<u32>,
    pub is_dir: bool,
}

pub struct Archive {
    pub path: PathBuf,
    pub format: Format,
    entries: Vec<Entry>,
    /// Entry index → index in the format's own listing.
    raw: Vec<usize>,
}

impl Archive {
    /// All members (files and folders), in listing order. Crate-internal: other crates
    /// ask the questions below instead.
    pub(crate) fn entries(&self) -> &[Entry] {
        &self.entries
    }

    pub fn entry(&self, index: usize) -> Option<&Entry> {
        self.entries.get(index)
    }

    /// The files (no folders) with their entry index, the handle `extract` and `read` take.
    pub fn files(&self) -> impl Iterator<Item = (usize, &Entry)> {
        self.entries.iter().enumerate().filter(|(_, e)| !e.is_dir)
    }

    pub fn file_count(&self) -> usize {
        self.files().count()
    }

    pub fn total_size(&self) -> u64 {
        self.entries.iter().map(|e| e.size).sum()
    }

    /// Every folder: listed ones and those implied by file paths; sorted, case-insensitive
    /// duplicates removed.
    pub fn folders(&self) -> Vec<&str> {
        let mut folders: Vec<&str> = self
            .entries
            .iter()
            .filter(|e| e.is_dir)
            .map(|e| e.path.as_str())
            .collect();
        let implied: std::collections::HashSet<&str> = self
            .entries
            .iter()
            .filter_map(|e| e.path.rsplit_once('/').map(|(d, _)| d))
            .collect();
        folders.extend(implied);
        folders.sort_unstable_by_key(|f| f.to_lowercase());
        folders.dedup_by(|x, y| x.eq_ignore_ascii_case(y));
        folders
    }
}

/// Normalizes an archive member name; `None` for names that escape the destination.
fn clean(name: &str) -> Option<String> {
    let n = name.replace('\\', "/");
    let mut parts = Vec::new();
    for c in n.split('/') {
        match c {
            "" | "." => {}
            ".." => return None,
            c => parts.push(c),
        }
    }
    if parts.first().is_some_and(|p| p.ends_with(':')) {
        return None;
    }
    Some(parts.join("/"))
}

fn sniff(path: &Path) -> Result<Format, InstallError> {
    let mut head = [0u8; 8];
    let n = File::open(path)
        .and_then(|mut f| f.read(&mut head))
        .map_err(InstallError::io(path))?;
    let head = &head[..n];
    if head.starts_with(b"PK\x03\x04") || head.starts_with(b"PK\x05\x06") {
        return Ok(Format::Zip);
    }
    if head.starts_with(b"7z\xBC\xAF\x27\x1C") {
        return Ok(Format::SevenZip);
    }
    if head.starts_with(b"Rar!\x1A\x07") {
        return Ok(Format::Rar);
    }
    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "zip" => Ok(Format::Zip),
        "7z" => Ok(Format::SevenZip),
        "rar" => Ok(Format::Rar),
        _ => Err(InstallError::Unsupported(path.display().to_string())),
    }
}

fn arc_err(path: &Path) -> impl Fn(String) -> InstallError + '_ {
    move |e| InstallError::Archive {
        path: path.to_path_buf(),
        message: e,
    }
}

impl Archive {
    /// Opens an archive and reads its listing (no decompression).
    pub fn open(path: impl AsRef<Path>) -> Result<Self, InstallError> {
        let path = path.as_ref().to_path_buf();
        let format = sniff(&path)?;
        let p2 = path.clone();
        let fail = arc_err(&p2);
        let mut entries = Vec::new();
        let mut raw = Vec::new();
        let mut push = |i: usize, name: &str, size: u64, crc: Option<u32>, is_dir: bool| {
            if let Some(p) = clean(name).filter(|p| !p.is_empty()) {
                entries.push(Entry {
                    path: p,
                    size,
                    crc,
                    is_dir,
                });
                raw.push(i);
            }
        };
        match format {
            Format::Zip => {
                let f = File::open(&path).map_err(InstallError::io(&path))?;
                let mut z =
                    zip::ZipArchive::new(BufReader::new(f)).map_err(|e| fail(e.to_string()))?;
                for i in 0..z.len() {
                    let e = z.by_index_raw(i).map_err(|e| fail(e.to_string()))?;
                    let name = e.name().map(|n| n.into_owned()).unwrap_or_default();
                    push(i, &name, e.size(), Some(e.crc32()), e.is_dir());
                }
            }
            Format::SevenZip => {
                let a = sevenz_turbo::Archive::open(&path).map_err(|e| fail(e.to_string()))?;
                for (i, e) in a.files.iter().enumerate() {
                    let crc = e.has_crc.then_some(e.crc as u32);
                    push(i, e.name(), e.size(), crc, e.is_directory());
                }
            }
            Format::Rar => {
                let a = rars::ArchiveReader::read_path(&path).map_err(|e| fail(e.to_string()))?;
                for (i, m) in a.members().enumerate() {
                    let name = m.meta.name_lossy();
                    let crc = match &m.detail {
                        rars::ArchiveMemberDetail::Rar50Plus { crc32, .. } => *crc32,
                        rars::ArchiveMemberDetail::Rar15To40 { crc32, .. } => Some(*crc32),
                        _ => None,
                    };
                    push(i, &name, m.meta.unpacked_size, crc, m.meta.is_directory);
                }
            }
        }
        Ok(Archive {
            path,
            format,
            entries,
            raw,
        })
    }

    /// Reads entries into memory (FOMOD configs and images).
    pub fn read(&self, wanted: &[usize]) -> Result<HashMap<usize, Vec<u8>>, InstallError> {
        if self.format == Format::Rar {
            let out = Arc::new(Mutex::new(HashMap::new()));
            let o2 = out.clone();
            self.rar(wanted, move |i| {
                Box::new(MemWriter {
                    index: i,
                    buf: Vec::new(),
                    out: o2.clone(),
                })
            })?;
            let mut m = out
                .lock()
                .map_err(|_| arc_err(&self.path)("poisoned".into()))?;
            return Ok(std::mem::take(&mut *m));
        }
        let mut out: HashMap<usize, Vec<u8>> = HashMap::new();
        let sinks: Vec<(usize, Vec<PathBuf>)> = wanted.iter().map(|&i| (i, Vec::new())).collect();
        let collected = std::sync::Mutex::new(&mut out);
        self.run(&sinks, &|i, r: &mut dyn Read| {
            let mut v = Vec::with_capacity(self.entries[i].size.min(1 << 26) as usize);
            r.read_to_end(&mut v)?;
            collected
                .lock()
                .map_err(|_| io::Error::other("poisoned"))?
                .insert(i, v);
            Ok(())
        })?;
        Ok(out)
    }

    /// Extracts entries: each entry index to one or more destination files. Returns the
    /// number of bytes written.
    pub fn extract(&self, targets: &[(usize, Vec<PathBuf>)]) -> Result<u64, InstallError> {
        let dests: HashMap<usize, &Vec<PathBuf>> = targets.iter().map(|(i, d)| (*i, d)).collect();
        if self.format == Format::Rar {
            let written = Arc::new(AtomicU64::new(0));
            let firsts: HashMap<usize, PathBuf> = targets
                .iter()
                .filter_map(|(i, d)| Some((*i, d.first()?.clone())))
                .collect();
            let w2 = written.clone();
            let errors: Arc<Mutex<Vec<String>>> = Arc::default();
            let e2 = errors.clone();
            let wanted: Vec<usize> = firsts.keys().copied().collect();
            self.rar(&wanted, move |i| {
                let Some(p) = firsts.get(&i) else {
                    return Box::new(io::sink());
                };
                let f = p
                    .parent()
                    .map_or(Ok(()), fs::create_dir_all)
                    .and_then(|()| File::create(p));
                match f {
                    Ok(f) => Box::new(CountingFile {
                        f: io::BufWriter::with_capacity(1 << 20, f),
                        n: w2.clone(),
                    }),
                    Err(e) => {
                        if let Ok(mut v) = e2.lock() {
                            v.push(format!("{}: {e}", p.display()));
                        }
                        Box::new(io::sink())
                    }
                }
            })?;
            if let Some(e) = errors.lock().ok().and_then(|v| v.first().cloned()) {
                return Err(arc_err(&self.path)(e));
            }
            for (_, d) in targets {
                for other in d.iter().skip(1) {
                    if let Some(parent) = other.parent() {
                        fs::create_dir_all(parent).map_err(InstallError::io(parent))?;
                    }
                    fs::copy(&d[0], other).map_err(InstallError::io(other))?;
                }
            }
            return Ok(written.load(Ordering::Relaxed));
        }
        let written = AtomicU64::new(0);
        self.run(targets, &|i, r: &mut dyn Read| {
            let Some(d) = dests.get(&i) else {
                return Ok(());
            };
            let Some(first) = d.first() else {
                return Ok(());
            };
            if let Some(parent) = first.parent() {
                fs::create_dir_all(parent)?;
            }
            let n = copy_to_file(r, first)?;
            for other in &d[1..] {
                if let Some(parent) = other.parent() {
                    fs::create_dir_all(parent)?;
                }
                fs::copy(first, other)?;
            }
            written.fetch_add(n, Ordering::Relaxed);
            Ok(())
        })?;
        Ok(written.into_inner())
    }

    /// Calls `sink` with a reader for every wanted entry (any order, possibly from
    /// several threads). Directories and empty entries get an empty reader.
    fn run(
        &self,
        wanted: &[(usize, Vec<PathBuf>)],
        sink: &(dyn Fn(usize, &mut dyn Read) -> io::Result<()> + Sync),
    ) -> Result<(), InstallError> {
        let fail = arc_err(&self.path);
        let wanted: Vec<usize> = {
            let mut v: Vec<usize> = wanted
                .iter()
                .map(|(i, _)| *i)
                .filter(|&i| i < self.entries.len() && !self.entries[i].is_dir)
                .collect();
            v.sort_unstable();
            v.dedup();
            v
        };
        if wanted.is_empty() {
            return Ok(());
        }
        let threads = std::thread::available_parallelism().map_or(4, |n| n.get());
        match self.format {
            Format::Zip => {
                let chunk = wanted.len().div_ceil(threads).max(16);
                wanted.par_chunks(chunk).try_for_each(|part| {
                    let f = File::open(&self.path).map_err(InstallError::io(&self.path))?;
                    let mut z = zip::ZipArchive::new(BufReader::with_capacity(1 << 16, f))
                        .map_err(|e| fail(e.to_string()))?;
                    for &i in part {
                        let mut e = z.by_index(self.raw[i]).map_err(|e| fail(e.to_string()))?;
                        sink(i, &mut e).map_err(|e| fail(e.to_string()))?;
                    }
                    Ok(())
                })
            }
            Format::SevenZip => {
                let a = sevenz_turbo::Archive::open(&self.path).map_err(|e| fail(e.to_string()))?;
                // Raw file index → entry index.
                let by_raw: HashMap<usize, usize> =
                    wanted.iter().map(|&i| (self.raw[i], i)).collect();
                let map = &a.stream_map;
                let mut blocks: Vec<usize> = Vec::new();
                for &i in &wanted {
                    match map.file_block_index.get(self.raw[i]).copied().flatten() {
                        Some(b) if a.files[self.raw[i]].has_stream() => blocks.push(b),
                        // Empty files have no data.
                        _ => sink(i, &mut io::empty()).map_err(|e| fail(e.to_string()))?,
                    }
                }
                blocks.sort_unstable();
                blocks.dedup();
                let groups = threads.min(blocks.len()).max(1);
                let per_block_threads = (threads / groups).max(1) as u32;
                let chunk = blocks.len().div_ceil(groups);
                blocks.par_chunks(chunk.max(1)).try_for_each(|part| {
                    let mut r = sevenz_turbo::ArchiveReader::open(
                        &self.path,
                        sevenz_turbo::Password::empty(),
                    )
                    .map_err(|e| fail(e.to_string()))?
                    .with_threads(per_block_threads);
                    for &b in part {
                        let first = r.archive().stream_map.block_first_file_index[b];
                        // Solid blocks decode sequentially: stop after the last wanted
                        // file (FOMOD configs and images without the rest of the block).
                        let last = by_raw
                            .keys()
                            .copied()
                            .filter(|&raw| {
                                map.file_block_index.get(raw).copied().flatten() == Some(b)
                            })
                            .max()
                            .unwrap_or(usize::MAX);
                        let mut k = 0usize;
                        let dec = r.block_decoder(b).map_err(|e| fail(e.to_string()))?;
                        dec.for_each_entries(&mut |_entry, rd| {
                            let raw = first + k;
                            k += 1;
                            if let Some(&i) = by_raw.get(&raw) {
                                sink(i, rd).map_err(sevenz_turbo::Error::from)?;
                            } else {
                                io::copy(rd, &mut io::sink())?;
                            }
                            Ok(raw < last)
                        })
                        .map_err(|e| fail(e.to_string()))?;
                    }
                    Ok(())
                })
            }
            Format::Rar => Err(fail("internal: rar goes through Archive::rar".into())),
        }
    }

    /// Runs a rar extraction: `open(entry)` gives the writer for each wanted entry.
    fn rar(
        &self,
        wanted: &[usize],
        open: impl Fn(usize) -> Box<dyn Write> + Send + 'static,
    ) -> Result<(), InstallError> {
        let fail = arc_err(&self.path);
        let a = rars::ArchiveReader::read_path(&self.path).map_err(|e| fail(e.to_string()))?;
        // Member name → wanted entry indices (duplicates in archive order).
        let mut by_name: HashMap<String, Vec<usize>> = HashMap::new();
        for &i in wanted {
            if i < self.entries.len() && !self.entries[i].is_dir {
                by_name
                    .entry(self.entries[i].path.clone())
                    .or_default()
                    .push(i);
            }
        }
        a.extract_to_parallel_buffered(None, move |meta| {
            let next = clean(&meta.name_lossy()).and_then(|name| {
                by_name
                    .get_mut(&name)
                    .filter(|v| !v.is_empty())
                    .map(|v| v.remove(0))
            });
            Ok(match next {
                Some(i) => open(i),
                None => Box::new(io::sink()),
            })
        })
        .map_err(|e| fail(e.to_string()))
    }
}

/// Collects a rar member in memory (handed over when dropped).
struct MemWriter {
    index: usize,
    buf: Vec<u8>,
    out: Arc<Mutex<HashMap<usize, Vec<u8>>>>,
}

impl Write for MemWriter {
    fn write(&mut self, b: &[u8]) -> io::Result<usize> {
        self.buf.extend_from_slice(b);
        Ok(b.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl Drop for MemWriter {
    fn drop(&mut self) {
        if let Ok(mut m) = self.out.lock() {
            m.insert(self.index, std::mem::take(&mut self.buf));
        }
    }
}

/// A file writer that counts bytes.
struct CountingFile {
    f: io::BufWriter<File>,
    n: Arc<AtomicU64>,
}

impl Write for CountingFile {
    fn write(&mut self, b: &[u8]) -> io::Result<usize> {
        let k = self.f.write(b)?;
        self.n.fetch_add(k as u64, Ordering::Relaxed);
        Ok(k)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.f.flush()
    }
}

/// Copies a reader to a new file with a large buffer.
fn copy_to_file(r: &mut dyn Read, path: &Path) -> io::Result<u64> {
    let mut f = File::create(path)?;
    let mut buf = vec![0u8; 1 << 20];
    let mut n = 0u64;
    loop {
        let k = match r.read(&mut buf) {
            Ok(0) => break,
            Ok(k) => k,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        f.write_all(&buf[..k])?;
        n += k as u64;
    }
    Ok(n)
}

#[cfg(test)]
pub(crate) mod test_util {
    use std::io::Write;
    use std::path::Path;

    /// Writes a zip with the given (name, content) pairs.
    pub(crate) fn write_zip(path: &Path, files: &[(&str, &[u8])]) {
        let f = std::fs::File::create(path).unwrap();
        let mut z = zip::ZipWriter::new(f);
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        for (name, data) in files {
            if name.ends_with('/') {
                z.add_directory(*name, opts).unwrap();
            } else {
                z.start_file(*name, opts).unwrap();
                z.write_all(data).unwrap();
            }
        }
        z.finish().unwrap();
    }
}
