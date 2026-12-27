//! Spreads one extraction over several threads: one downloads and inflates, the
//! caller walks the tar in archive order, and a few create the files, which is
//! where most of the time goes.
//!
//! With a [`Pack`], those threads append to it instead of creating files.
//!
//! Buffered bytes are bounded by both channels' slot counts times the largest
//! item a slot may hold: (32 + 2) x 64 KiB of tar stream, plus
//! 3 writers x (32 + 1) files x 128 KiB and one more in the walk, about 15 MiB.
//! A pack adds one larger file at a time.

use std::{
    collections::HashMap,
    fs,
    hash::{DefaultHasher, Hash, Hasher},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{sync_channel, Receiver, SyncSender},
        Arc, Mutex, OnceLock,
    },
    thread,
};

use anyhow::{anyhow, Context};
use flate2::read::GzDecoder;
use tar::{Archive, Entry};

use super::{
    gitfetch::{blob_oid, Oid},
    pack::Pack,
};

/// The blob id of each file written, by path.
pub(super) type Oids = Mutex<HashMap<PathBuf, Oid>>;

const CHUNK_BYTES: usize = 64 * 1024;
const CHUNK_SLOTS: usize = 32;
/// The API has only a few CPUs; creating files mostly waits on the kernel.
const WRITERS: usize = 3;
const FILE_SLOTS: usize = 32;
/// Larger files are written by the walk itself, so they are never buffered whole.
const MAX_QUEUED_FILE_BYTES: u64 = 128 * 1024;

/// Runs `walk` over the gzipped tar in `source`. Every thread is joined, and
/// `source` dropped, before this returns.
///
/// Inflating runs ahead of the walk, so `source` may trip `oversized` on bytes
/// the walk never asked for. The flag is cleared unless the stream is what
/// failed the walk, so another error is not reported as an oversized archive.
pub(super) fn extract<R: Read + Send, T>(
    source: R,
    oversized: &AtomicBool,
    pack: Option<&Pack>,
    walk: impl FnOnce(&mut Archive<Inflated>, &Writers) -> anyhow::Result<T>,
) -> anyhow::Result<T> {
    thread::scope(|scope| {
        let (chunks, inflated) = sync_channel(CHUNK_SLOTS);
        let inflater = scope.spawn(move || inflate(source, &chunks));
        let (queues, writers): (Vec<_>, Vec<_>) = (0..WRITERS)
            .map(|_| {
                let (queue, jobs) = sync_channel(FILE_SLOTS);
                (queue, scope.spawn(move || write_files(jobs, pack)))
            })
            .unzip();
        let queues = Writers {
            queues,
            pack: pack.is_some(),
            oids: OnceLock::new(),
        };

        let mut archive = Archive::new(Inflated {
            chunks: inflated,
            chunk: io::Cursor::default(),
            done: false,
            failed: false,
        });
        // Only paths and contents feed Git attributes and the counter. These files
        // live in a private, single-analysis directory and are then removed.
        archive.set_preserve_mtime(false);
        let walked = walk(&mut archive, &queues);

        // Hanging up both ways is what lets every thread finish.
        drop(queues);
        let stream_failed = archive.into_inner().failed;
        let mut written = Ok(());
        for writer in writers {
            let result = writer
                .join()
                .unwrap_or_else(|_| Err(anyhow!("a file writer panicked")));
            written = written.and(result);
        }
        let inflated = inflater.join();

        // A writer is behind the walk, so its error is the earlier one in the
        // archive, and the walk's is often only that the writer went away.
        let outcome = written.and(walked);
        if outcome.is_err() && !stream_failed {
            oversized.store(false, Ordering::Relaxed);
        }
        inflated.map_err(|_| anyhow!("the inflate thread panicked"))?;
        outcome
    })
}

/// An empty chunk marks the end; a hang-up without one is a failure.
fn inflate(source: impl Read, chunks: &SyncSender<io::Result<Vec<u8>>>) {
    let mut decoder = GzDecoder::new(source);
    loop {
        let mut chunk = Vec::with_capacity(CHUNK_BYTES);
        let read = (&mut decoder)
            .take(CHUNK_BYTES as u64)
            .read_to_end(&mut chunk);
        if let Err(error) = read {
            if chunk.is_empty() || chunks.send(Ok(chunk)).is_ok() {
                let _ = chunks.send(Err(error));
            }
            return;
        }
        let end = chunk.is_empty();
        if chunks.send(Ok(chunk)).is_err() || end {
            return;
        }
    }
}

/// The tar stream as the inflate thread hands it over.
pub(super) struct Inflated {
    chunks: Receiver<io::Result<Vec<u8>>>,
    chunk: io::Cursor<Vec<u8>>,
    done: bool,
    failed: bool,
}

impl Read for Inflated {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        loop {
            let read = self.chunk.read(buf)?;
            if read > 0 || buf.is_empty() || self.done {
                return Ok(read);
            }
            match self.chunks.recv() {
                Ok(Ok(chunk)) => {
                    self.done = chunk.is_empty();
                    self.chunk = io::Cursor::new(chunk);
                }
                Ok(Err(error)) => {
                    self.failed = true;
                    return Err(error);
                }
                Err(_) => return Err(io::Error::other("the inflate thread stopped")),
            }
        }
    }
}

enum Job {
    File {
        path: PathBuf,
        mode: Option<u32>,
        data: Vec<u8>,
        oids: Option<Arc<Oids>>,
    },
    /// Answered once everything queued before it is on disk.
    Sync(SyncSender<()>),
}

pub(super) struct Writers {
    queues: Vec<SyncSender<Job>>,
    pack: bool,
    oids: OnceLock<Arc<Oids>>,
}

impl Writers {
    /// Notes the blob id of every file unpacked from here on.
    pub(super) fn record(&self, oids: Arc<Oids>) {
        let _ = self.oids.set(oids);
    }

    /// `Entry::unpack` for a regular file, done on a writer thread when small.
    ///
    /// A path always goes to the same writer, so a repeated entry still replaces
    /// the earlier one. Case is folded for filesystems that fold it too.
    pub(super) fn unpack<R: Read>(
        &self,
        entry: &mut Entry<'_, R>,
        path: PathBuf,
    ) -> anyhow::Result<()> {
        const STOPPED: &str = "a file writer stopped";
        let mut hasher = DefaultHasher::new();
        path.to_string_lossy().to_lowercase().hash(&mut hasher);
        let queue = &self.queues[hasher.finish() as usize % self.queues.len()];

        let size = entry.size();
        // tar reads this pre-ustar spelling as a directory.
        let old_style_dir =
            entry.header().as_ustar().is_none() && entry.path_bytes().ends_with(b"/");
        let large = size > MAX_QUEUED_FILE_BYTES;
        let sync = || {
            let (done, synced) = sync_channel(1);
            queue.send(Job::Sync(done)).ok().context(STOPPED)?;
            synced.recv().context(STOPPED)
        };
        // A pack has only the writers append to it.
        if old_style_dir || (large && !self.pack) {
            sync()?;
            entry.unpack(&path)?;
            if let Some(oids) = self.oids.get() {
                if !old_style_dir {
                    record(oids, &path, &fs::read(&path)?);
                }
            }
            return Ok(());
        }

        let mut data = Vec::with_capacity(size as usize);
        let read = entry.read_to_end(&mut data);
        if !matches!(read, Ok(read) if read as u64 == size) {
            return Err(anyhow!("failed to unpack `{}`", path.display()));
        }
        let mode = entry.header().mode().ok();
        let oids = self.oids.get().cloned();
        queue
            .send(Job::File {
                path,
                mode,
                data,
                oids,
            })
            .ok()
            .context(STOPPED)?;
        // Only one large file is held at a time.
        if large {
            sync()?;
        }
        Ok(())
    }
}

fn write_files(jobs: Receiver<Job>, pack: Option<&Pack>) -> anyhow::Result<()> {
    for job in jobs {
        match job {
            Job::File {
                path,
                mode,
                data,
                oids,
            } => {
                match pack {
                    Some(pack) => pack.add([path.clone()], mode, &data),
                    None => write_file(&path, mode, &data),
                }
                .with_context(|| format!("failed to unpack `{}`", path.display()))?;
                if let Some(oids) = oids {
                    record(&oids, &path, &data);
                }
            }
            Job::Sync(done) => {
                let _ = done.send(());
            }
        }
    }
    Ok(())
}

fn record(oids: &Oids, path: &Path, data: &[u8]) {
    let oid = blob_oid(data);
    oids.lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(path.to_path_buf(), oid);
}

/// As `tar` does it: always a new file, replacing an earlier one.
pub(super) fn write_file(path: &Path, mode: Option<u32>, data: &[u8]) -> io::Result<()> {
    let create = || {
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
    };
    let mut file = match create() {
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            fs::remove_file(path)?;
            create()?
        }
        file => file?,
    };
    file.write_all(data)?;
    #[cfg(unix)]
    if let Some(mode) = mode {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(mode & 0o777))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::{collections::BTreeMap, io::Cursor, sync::mpsc, time::Duration};

    use super::super::{ensure_dir, extract_archive, strip_archive_root, LimitedReader};
    use super::*;

    const DIR: Option<&[u8]> = None;

    fn raw_tar<'a>(entries: impl IntoIterator<Item = (&'a str, Option<&'a [u8]>)>) -> Vec<u8> {
        let mut builder = tar::Builder::new(Vec::new());
        for (path, data) in entries {
            let mut header = tar::Header::new_gnu();
            if data.is_none() {
                header.set_entry_type(tar::EntryType::Directory);
            }
            let data = data.unwrap_or_default();
            header.set_size(data.len() as u64);
            header.set_mode(if path.ends_with(".sh") { 0o755 } else { 0o644 });
            builder
                .append_data(&mut header, format!("root/{path}"), data)
                .unwrap();
        }
        builder.into_inner().unwrap()
    }

    fn gzip(data: &[u8]) -> Vec<u8> {
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        encoder.write_all(data).unwrap();
        encoder.finish().unwrap()
    }

    /// Bytes gzip cannot shrink, more of them than the channels can hold.
    fn noise(len: usize) -> Vec<u8> {
        let mut state = 1_u64;
        (0..len)
            .map(|_| {
                state ^= state << 13;
                state ^= state >> 7;
                state ^= state << 17;
                state as u8
            })
            .collect()
    }

    /// The single-threaded extraction the pipeline has to match.
    fn serial(archive: &[u8], destination: &Path) {
        let mut archive = Archive::new(GzDecoder::new(archive));
        archive.set_preserve_mtime(false);
        let mut created = Default::default();
        for entry in archive.entries().unwrap() {
            let mut entry = entry.unwrap();
            let out = destination.join(strip_archive_root(&entry.path().unwrap()).unwrap());
            if entry.header().entry_type().is_dir() {
                ensure_dir(&out, &mut created).unwrap();
            } else {
                ensure_dir(out.parent().unwrap(), &mut created).unwrap();
                entry.unpack(&out).unwrap();
            }
        }
    }

    fn listing(root: &Path, dir: &Path, out: &mut BTreeMap<PathBuf, (Vec<u8>, u32)>) {
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            let relative = path.strip_prefix(root).unwrap().to_path_buf();
            if path.is_dir() {
                out.insert(relative, Default::default());
                listing(root, &path, out);
            } else {
                #[cfg(unix)]
                let mode = std::os::unix::fs::PermissionsExt::mode(
                    &fs::metadata(&path).unwrap().permissions(),
                );
                #[cfg(not(unix))]
                let mode = 0;
                out.insert(relative, (fs::read(&path).unwrap(), mode));
            }
        }
    }

    /// Extracts through the pipeline, failing instead of hanging.
    fn pipeline(archive: Vec<u8>) -> (tempfile::TempDir, anyhow::Result<()>) {
        let (done, result) = mpsc::channel();
        thread::spawn(move || {
            let temp = tempfile::TempDir::new().unwrap();
            let extracted = extract(Cursor::new(archive), &Default::default(), None, |a, w| {
                extract_archive(a, w, temp.path(), &[], false, &Default::default())
            });
            let _ = done.send((temp, extracted));
        });
        result
            .recv_timeout(Duration::from_secs(60))
            .expect("extraction hung")
    }

    #[test]
    fn the_tree_matches_a_serial_extraction() {
        let large = noise(3 * 1024 * 1024);
        let small: Vec<(String, String)> = (0..2000)
            .map(|i| (format!("d{}/f{i}.rs", i % 40), format!("fn f{i}() {{}}\n")))
            .collect();
        let mut entries: Vec<(&str, Option<&[u8]>)> = small
            .iter()
            .map(|(path, data)| (path.as_str(), Some(data.as_bytes())))
            .collect();
        // Every order of small and large replacing each other.
        entries.extend([
            ("big", Some(&large[..])),
            ("run.sh", Some(&b"first"[..])),
            ("run.sh", Some(&b"second"[..])),
            ("grows.rs", Some(&b"small"[..])),
            ("grows.rs", Some(&large[..])),
            ("shrinks.rs", Some(&large[..])),
            ("shrinks.rs", Some(&b"small"[..])),
            ("empty", DIR),
        ]);
        let mut raw = raw_tar(entries);
        // Whatever follows the end of the tar is not read, however much it is.
        raw.extend(noise(8 * 1024 * 1024));
        let archive = gzip(&raw);

        let expected = tempfile::TempDir::new().unwrap();
        serial(&archive, expected.path());
        let (actual, result) = pipeline(archive);
        result.unwrap();

        let (mut want, mut got) = Default::default();
        listing(expected.path(), expected.path(), &mut want);
        listing(actual.path(), actual.path(), &mut got);
        assert_eq!(want.len(), got.len());
        assert!(want == got, "trees differ");
    }

    #[test]
    fn a_name_that_is_both_file_and_directory_fails() {
        let filler = noise(64 * 1024);
        let rest: Vec<String> = (0..300).map(|i| format!("after/{i}")).collect();
        for conflict in [
            [("x", DIR), ("x", Some(&b"file"[..]))],
            [("x", Some(&b"file"[..])), ("x", DIR)],
            [("x", Some(&b"file"[..])), ("x/y", Some(&b"child"[..]))],
        ] {
            // Enough follows that a dead writer has a full queue behind it.
            let entries = conflict
                .into_iter()
                .chain(rest.iter().map(|path| (path.as_str(), Some(&filler[..]))));
            let (_temp, result) = pipeline(gzip(&raw_tar(entries)));
            result.unwrap_err();
        }
        // The writer's own error is reported, not that it stopped.
        let entries = [("x", DIR), ("x", Some(&b"file"[..]))];
        let (_temp, result) = pipeline(gzip(&raw_tar(entries)));
        let message = result.unwrap_err().to_string();
        assert!(message.starts_with("failed to unpack"), "{message}");
    }

    #[test]
    fn truncated_streams_fail() {
        let data = noise(1024 * 1024);
        let archive = gzip(&raw_tar([("a", Some(&data[..])), ("b", Some(&b"b"[..]))]));
        for keep in [0, 5, 100, archive.len() / 2] {
            let (_temp, result) = pipeline(archive[..keep].to_vec());
            assert!(result.is_err(), "kept {keep} bytes");
        }
    }

    /// Inflating runs ahead, so the compressed limit can trip on bytes a failing
    /// walk never wanted; that must not rename the walk's error.
    #[test]
    fn oversized_is_reported_only_when_the_stream_failed_the_walk() {
        let oversized = std::sync::Arc::new(AtomicBool::new(true));
        let data = noise(8 * 1024 * 1024);
        let archive = gzip(&raw_tar([("a", Some(&data[..]))]));

        let error = extract(Cursor::new(archive.clone()), &oversized, None, |_, _| {
            Err::<(), _>(anyhow!("too many files"))
        })
        .unwrap_err();
        assert_eq!(error.to_string(), "too many files");
        assert!(!oversized.load(Ordering::Relaxed));

        let temp = tempfile::TempDir::new().unwrap();
        let limited = LimitedReader::new(Cursor::new(archive), 1024, oversized.clone());
        extract(limited, &oversized, None, |a, w| {
            extract_archive(a, w, temp.path(), &[], false, &Default::default())
        })
        .unwrap_err();
        assert!(oversized.load(Ordering::Relaxed));
    }

    #[test]
    fn a_panic_on_the_inflate_thread_is_an_error() {
        struct Panics;
        impl Read for Panics {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                panic!("source")
            }
        }
        extract(Panics, &Default::default(), None, |a, w| {
            let temp = tempfile::TempDir::new()?;
            extract_archive(a, w, temp.path(), &[], false, &Default::default())
        })
        .unwrap_err();
    }
}
