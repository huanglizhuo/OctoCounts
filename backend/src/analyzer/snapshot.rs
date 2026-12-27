//! Per-file counts of a repository's last analysis, so that the next one only
//! fetches and counts the files that changed.
//!
//! The counter's result for a file depends on its name and content alone, so an
//! entry is keyed by both and holds for any path and any later commit.

use std::{
    collections::{HashMap, HashSet},
    io::{Read, Write},
    path::{Path, PathBuf},
};

use flate2::{read::ZlibDecoder, write::ZlibEncoder, Compression};
use serde::{Deserialize, Serialize};
use tempfile::TempDir;

use super::{
    engine::{FileReport, Languages, Stats},
    gitfetch::{blob_oid, Oid},
    pack::Pack,
};

/// A small repository is quicker to count again than to look up.
const MIN_FILES: usize = if cfg!(test) { 4 } else { 1000 };
/// Of one snapshot, uncompressed.
const MAX_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Clone, Serialize, Deserialize)]
pub(super) enum Entry {
    /// Seen, and small enough to extract, but never given to the counter:
    /// hidden, or excluded by `.gitattributes`.
    Uncounted,
    /// The counter knows no language for it.
    NoLanguage,
    Counted {
        language: String,
        stats: Stats,
        /// The blocks of other languages inside it.
        children: Vec<(String, Stats)>,
    },
}

/// What one extraction, whichever way it came, leaves to be counted.
pub(super) struct Extraction {
    pub temp: TempDir,
    /// The blob id of files written under `temp`, by absolute path.
    pub oids: HashMap<PathBuf, Oid>,
    /// Files of the commit, by relative path, that were not fetched because the
    /// snapshot already has them.
    pub known: Vec<(PathBuf, Oid, Entry)>,
    /// Where the files under `temp` are instead of on disk.
    pub pack: Option<Pack>,
}

#[derive(Default, Serialize, Deserialize)]
pub(super) struct Snapshot(HashMap<String, Entry>);

fn key(path: &Path, oid: &Oid) -> String {
    let mut named = path
        .file_name()
        .unwrap_or_default()
        .as_encoded_bytes()
        .to_vec();
    named.push(0);
    named.extend_from_slice(oid);
    blob_oid(&named)[..12]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// As the counter does: a leading dot anywhere in the path.
pub(super) fn is_hidden(path: &Path) -> bool {
    path.components()
        .any(|part| part.as_os_str().as_encoded_bytes().starts_with(b"."))
}

/// With one of these, what the counter reads is no longer a matter of single files.
pub(super) fn is_ignore_file(path: &Path) -> bool {
    path.file_name()
        .is_some_and(|name| name == ".ignore" || name == ".tokeignore")
}

impl Snapshot {
    /// `None` for anything that does not read back as a snapshot.
    pub(super) fn decode(data: &[u8]) -> Option<Self> {
        let mut json = Vec::new();
        ZlibDecoder::new(data)
            .take(MAX_BYTES + 1)
            .read_to_end(&mut json)
            .ok()?;
        if json.len() as u64 > MAX_BYTES {
            return None;
        }
        serde_json::from_slice(&json).ok()
    }

    fn encode(&self) -> Option<Vec<u8>> {
        let json = serde_json::to_vec(self).ok()?;
        if json.len() as u64 > MAX_BYTES {
            return None;
        }
        let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
        encoder.write_all(&json).ok()?;
        encoder.finish().ok()
    }

    pub(super) fn get(&self, path: &Path, oid: &Oid) -> Option<&Entry> {
        self.0.get(&key(path, oid))
    }

    fn insert(&mut self, path: &Path, oid: &Oid, entry: Entry) {
        let key = key(path, oid);
        match entry {
            // The same file elsewhere may have been counted; that says more.
            Entry::Uncounted => {
                self.0.entry(key).or_insert(entry);
            }
            entry => {
                self.0.insert(key, entry);
            }
        }
    }
}

/// The snapshot to store: what the counter said about the files under `root`,
/// plus the entries carried over. `None` if this repository should have none.
/// `excluded` holds relative paths.
pub(super) fn build(
    root: &Path,
    languages: &Languages,
    oids: &HashMap<PathBuf, Oid>,
    known: &[(PathBuf, Oid, Entry)],
    excluded: &HashSet<PathBuf>,
) -> Option<Vec<u8>> {
    if oids.keys().any(|path| is_ignore_file(path)) {
        return None;
    }
    let mut counted: HashMap<&Path, Entry> = HashMap::new();
    for (name, language) in languages {
        for report in &language.reports {
            counted.insert(
                &report.name,
                Entry::Counted {
                    language: name.clone(),
                    stats: report.stats,
                    children: Vec::new(),
                },
            );
        }
    }
    for language in languages.values() {
        for (child, reports) in &language.children {
            for report in reports {
                if let Some(Entry::Counted { children, .. }) = counted.get_mut(&*report.name) {
                    children.push((child.clone(), report.stats));
                }
            }
        }
    }
    let carried = known
        .iter()
        .filter(|(path, _, entry)| {
            matches!(entry, Entry::Counted { .. }) && !excluded.contains(path) && !is_hidden(path)
        })
        .count();
    if counted.len() + carried < MIN_FILES {
        return None;
    }

    let mut snapshot = Snapshot::default();
    for (path, oid) in oids {
        let Ok(relative) = path.strip_prefix(root) else {
            continue;
        };
        let entry = if excluded.contains(relative) || is_hidden(relative) {
            Entry::Uncounted
        } else {
            counted.remove(&**path).unwrap_or(Entry::NoLanguage)
        };
        snapshot.insert(relative, oid, entry);
    }
    for (path, oid, entry) in known {
        snapshot.insert(path, oid, entry.clone());
    }
    snapshot.encode()
}

/// Adds the files that were not fetched to what the counter found under `root`,
/// giving what it would have found with all of them there.
pub(super) fn merge(
    root: &Path,
    languages: &mut Languages,
    known: &[(PathBuf, Oid, Entry)],
    excluded: &HashSet<PathBuf>,
) {
    let mut changed = false;
    for (path, _, entry) in known {
        let Entry::Counted {
            language,
            stats,
            children,
        } = entry
        else {
            continue;
        };
        if excluded.contains(path) || is_hidden(path) {
            continue;
        }
        changed = true;
        let name = root.join(path);
        let language = languages.entry(language.clone()).or_default();
        language.blanks += stats.blanks;
        language.code += stats.code;
        language.comments += stats.comments;
        language.reports.push(FileReport {
            name: name.clone(),
            stats: *stats,
        });
        for (child, stats) in children {
            language
                .children
                .entry(child.clone())
                .or_default()
                .push(FileReport {
                    name: name.clone(),
                    stats: *stats,
                });
        }
    }
    if changed {
        // The counter lists files in path order.
        for language in languages.values_mut() {
            sort(&mut language.reports);
            language.children.values_mut().for_each(|r| sort(r));
        }
    }
}

fn sort(reports: &mut [FileReport]) {
    reports.sort_by(|a, b| a.name.cmp(&b.name));
}

#[cfg(test)]
mod tests;
