//! An extraction as a few data files and an index in memory, for `bokei --pack`:
//! creating files is most of what an extraction costs.
//!
//! Several data files, because on Linux concurrent writers of one file fight
//! over its inode write lock.
//!
//! Only `.gitattributes` files are also written out, for `git check-attr`. The
//! directories are still made, so a name that is both is still caught.

use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{self, Write},
    os::unix::{ffi::OsStrExt, fs::FileExt},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, AtomicUsize, Ordering},
        Mutex, MutexGuard,
    },
};

use anyhow::{anyhow, Context};

use super::{
    gitfetch::WORKERS,
    snapshot::{is_hidden, is_ignore_file},
    unpack::write_file,
};

#[derive(Clone, Copy)]
struct Slot {
    /// Index into `Pack::files`.
    file: usize,
    at: u64,
    len: u64,
    /// As the archive declares it.
    mode: Option<u32>,
}

struct DataFile {
    file: fs::File,
    path: PathBuf,
    end: AtomicU64,
}

pub(super) struct Pack {
    /// Beside the extraction root, never inside it.
    files: Vec<DataFile>,
    /// Calls to `add` so far, which take the data files in turn.
    next: AtomicUsize,
    index_path: PathBuf,
    /// By the absolute path the file would have had.
    slots: Mutex<HashMap<PathBuf, Slot>>,
}

fn is_attributes(path: &Path) -> bool {
    path.file_name()
        .is_some_and(|name| name == ".gitattributes")
}

impl Pack {
    pub(super) fn create(dir: &Path) -> io::Result<Self> {
        let files = (0..WORKERS)
            .map(|number| {
                let path = dir.join(format!("pack.{number}"));
                Ok(DataFile {
                    file: fs::File::options()
                        .read(true)
                        .write(true)
                        .create_new(true)
                        .open(&path)?,
                    path,
                    end: AtomicU64::new(0),
                })
            })
            .collect::<io::Result<_>>()?;
        Ok(Self {
            files,
            next: AtomicUsize::new(0),
            index_path: dir.join("pack.index"),
            slots: Mutex::default(),
        })
    }

    fn slots(&self) -> MutexGuard<'_, HashMap<PathBuf, Slot>> {
        self.slots.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Stores `data` once as the content of every one of `paths`, replacing
    /// what an earlier call gave them. Safe to call from several threads: each
    /// call writes its own region.
    pub(super) fn add(
        &self,
        paths: impl IntoIterator<Item = PathBuf>,
        mode: Option<u32>,
        data: &[u8],
    ) -> io::Result<()> {
        let len = data.len() as u64;
        let file = self.next.fetch_add(1, Ordering::Relaxed) % self.files.len();
        let into = &self.files[file];
        // An empty region past the last byte would be outside the file.
        let at = match len {
            0 => 0,
            _ => into.end.fetch_add(len, Ordering::Relaxed),
        };
        into.file.write_all_at(data, at)?;
        for path in paths {
            if is_attributes(&path) {
                write_file(&path, mode, data)?;
            }
            self.slots().insert(
                path,
                Slot {
                    file,
                    at,
                    len,
                    mode,
                },
            );
        }
        Ok(())
    }

    fn load(&self, slot: Slot) -> io::Result<Vec<u8>> {
        let mut data = vec![0; slot.len as usize];
        self.files[slot.file]
            .file
            .read_exact_at(&mut data, slot.at)?;
        Ok(data)
    }

    pub(super) fn read(&self, path: &Path) -> anyhow::Result<Vec<u8>> {
        let slot = self.slots().get(path).copied().context("not stored")?;
        Ok(self.load(slot)?)
    }

    pub(super) fn contains(&self, path: &Path) -> bool {
        self.slots().contains_key(path)
    }

    #[cfg(test)]
    pub(super) fn stored_bytes(&self) -> u64 {
        self.slots().values().map(|slot| slot.len).sum()
    }

    #[cfg(test)]
    pub(super) fn data_bytes(&self) -> u64 {
        self.files
            .iter()
            .map(|data| fs::metadata(&data.path).unwrap().len())
            .sum()
    }

    /// The files that are not on disk, relative to `root`.
    pub(super) fn unwritten(&self, root: &Path) -> Vec<PathBuf> {
        self.slots()
            .keys()
            .filter(|path| !is_attributes(path))
            .filter_map(|path| path.strip_prefix(root).ok().map(Path::to_path_buf))
            .collect()
    }

    /// Writes the index of what the counter's own walk of `root` would read,
    /// leaving out `excluded` (relative paths), and returns its path.
    ///
    /// `None` when only that walk can tell: with an ignore file, or with a file
    /// it could not open. Every file is then on disk for it.
    pub(super) fn finish(
        self,
        root: &Path,
        excluded: &HashSet<PathBuf>,
    ) -> anyhow::Result<Option<PathBuf>> {
        let mut files = Vec::new();
        for (path, slot) in self.slots().iter() {
            // What creating the file would have refused: a directory in its
            // place, or a name the filesystem cannot hold.
            match fs::symlink_metadata(path) {
                Ok(found) if !found.is_dir() => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                found => {
                    let error = found.err().unwrap_or_else(|| {
                        io::Error::new(io::ErrorKind::AlreadyExists, "is a directory")
                    });
                    return Err(anyhow!(error))
                        .with_context(|| format!("failed to unpack `{}`", path.display()));
                }
            }
            let relative = path.strip_prefix(root)?;
            if !excluded.contains(relative) {
                files.push((path.clone(), relative.to_path_buf(), *slot));
            }
        }

        let needs_walk = files.iter().any(|(path, _, slot)| {
            is_ignore_file(path) || slot.mode.is_some_and(|mode| mode & 0o400 == 0)
        });
        if needs_walk {
            // Last region of each data file first, giving back the space.
            files.sort_by_key(|(_, _, slot)| std::cmp::Reverse((slot.file, slot.at, slot.len)));
            for (path, _, slot) in files {
                self.files[slot.file].file.set_len(slot.at + slot.len)?;
                if !is_attributes(&path) {
                    write_file(&path, slot.mode, &self.load(slot)?)
                        .with_context(|| format!("failed to unpack `{}`", path.display()))?;
                }
            }
            for data in &self.files {
                fs::remove_file(&data.path)?;
            }
            return Ok(None);
        }

        let mut index = io::BufWriter::new(fs::File::create_new(&self.index_path)?);
        for (path, relative, slot) in files {
            if is_hidden(&relative) {
                continue;
            }
            // Spelled as the walk would: no `.` or repeated separators.
            let name: PathBuf = path.components().collect();
            index.write_all(self.files[slot.file].path.as_os_str().as_bytes())?;
            write!(index, "\0{}\0{}\0", slot.at, slot.len)?;
            index.write_all(name.as_os_str().as_bytes())?;
            index.write_all(b"\0")?;
        }
        index.flush()?;
        Ok(Some(self.index_path))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pack(files: &[(&str, u32, &str)]) -> (tempfile::TempDir, PathBuf, Pack) {
        let temp = tempfile::TempDir::new().unwrap();
        let root = temp.path().join("repo");
        fs::create_dir(&root).unwrap();
        let pack = Pack::create(temp.path()).unwrap();
        for (path, mode, data) in files {
            pack.add([root.join(path)], Some(*mode), data.as_bytes())
                .unwrap();
        }
        (temp, root, pack)
    }

    #[test]
    fn the_index_lists_the_last_of_each_file_the_walk_would_read() {
        let (_temp, root, pack) = pack(&[
            ("a.rs", 0o644, "first"),
            ("a.rs", 0o644, "second"),
            (".hidden.rs", 0o644, "x"),
            ("gone.rs", 0o644, "x"),
            ("empty.rs", 0o644, ""),
        ]);
        let excluded = HashSet::from([PathBuf::from("gone.rs")]);
        let index = fs::read(pack.finish(&root, &excluded).unwrap().unwrap()).unwrap();
        let fields: Vec<_> = index
            .split(|byte| *byte == 0)
            .map(String::from_utf8_lossy)
            .collect();
        let mut used = HashSet::new();
        let mut listed: Vec<_> = fields
            .chunks(4)
            .take(fields.len() / 4)
            .map(|entry| {
                let at: usize = entry[1].parse().unwrap();
                let len: usize = entry[2].parse().unwrap();
                let name = Path::new(&*entry[3]).strip_prefix(&root).unwrap();
                used.insert(entry[0].to_string());
                let data = fs::read(&*entry[0]).unwrap();
                let content = String::from_utf8(data[at..at + len].to_vec()).unwrap();
                (name.to_path_buf(), content)
            })
            .collect();
        listed.sort();
        assert_eq!(
            listed,
            [
                ("a.rs".into(), "second".into()),
                ("empty.rs".into(), "".into())
            ]
        );
        assert!(used.len() > 1, "{used:?}");
        assert!(!root.join("a.rs").exists());
    }

    #[test]
    fn an_ignore_file_or_a_locked_one_puts_every_file_on_disk() {
        for odd in [(".ignore", 0o644, "x"), ("locked.rs", 0o000, "x")] {
            // More files than there are data files, so that each holds several.
            let many: Vec<String> = (0..2 * WORKERS).map(|n| format!("{n}.rs")).collect();
            let mut files = vec![
                ("a.rs", 0o755, "first"),
                ("empty.rs", 0o644, ""),
                ("a.rs", 0o644, "second"),
                odd,
                (".gitattributes", 0o644, "rules"),
            ];
            files.extend(
                many.iter()
                    .map(|name| (name.as_str(), 0o644, name.as_str())),
            );
            let (temp, root, pack) = pack(&files);
            assert!(pack.finish(&root, &HashSet::new()).unwrap().is_none());
            assert_eq!(fs::read(root.join("a.rs")).unwrap(), b"second");
            assert_eq!(fs::read(root.join("empty.rs")).unwrap(), b"");
            assert_eq!(fs::read(root.join(".gitattributes")).unwrap(), b"rules");
            assert!(root.join(odd.0).is_file());
            for name in &many {
                assert_eq!(fs::read(root.join(name)).unwrap(), name.as_bytes());
            }
            // Nothing but the root is left.
            assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 1);
        }
    }

    #[test]
    fn a_file_where_a_directory_is_or_an_impossible_name_fails() {
        let long = "x".repeat(300);
        for name in ["taken", long.as_str(), "nul\0"] {
            let (_temp, root, pack) = pack(&[(name, 0o644, "x")]);
            fs::create_dir(root.join("taken")).unwrap();
            let error = pack.finish(&root, &HashSet::new()).unwrap_err();
            assert!(error.to_string().starts_with("failed to unpack"), "{error}");
        }
    }
}
