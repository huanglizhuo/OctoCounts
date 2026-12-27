use std::{
    collections::HashSet,
    ffi::OsStr,
    fs,
    io::{self, Read},
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

use anyhow::{anyhow, Context};
use chrono::Utc;
use sha2::{Digest, Sha256};
use tar::Archive;
use tempfile::TempDir;
use tokio::{runtime::Handle, sync::Semaphore, time::timeout};
use tokio_util::sync::CancellationToken;

use crate::models::{
    AnalysisOptions, CountingPolicy, DirectoryTree, LanguageReport, LanguageStats, RepoRef, Report,
    Repository,
};

mod engine;
mod gitfetch;
mod snapshot;
mod tree;
mod unpack;

mod pack;
pub use engine::check as check_engine;
pub(crate) use engine::ENGINE_VERSION;
use engine::{FileReport, Language, Languages};
pub use gitfetch::Takeover;
use snapshot::Extraction;

const MAX_ARCHIVE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_EXTRACTED_BYTES: u64 = 4 * 1024 * 1024 * 1024;
const MAX_FILES: usize = 240_000;
const MAX_SINGLE_FILE_BYTES: u64 = 16 * 1024 * 1024;
const JOB_TIMEOUT: Duration = Duration::from_secs(300);

const IGNORED_DIRS: &[&str] = &[
    ".cache",
    ".git",
    ".next",
    "build",
    "dist",
    "node_modules",
    "target",
    "vendor",
];

pub struct AnalysisInput {
    pub repo_ref: RepoRef,
    /// The archive as a blocking stream rather than a buffer. Read on the
    /// blocking thread the analysis already runs on, so the download and the
    /// extraction overlap and the whole tarball is never resident.
    pub archive: Box<dyn Read + Send>,
    pub options: AnalysisOptions,
    pub analysis_key: String,
    /// A parallel fetch that may replace `archive`; only for standard reports.
    pub takeover: Option<Takeover>,
    /// Whether to leave a snapshot for the next analysis of this repository;
    /// only for standard reports.
    pub remember: bool,
}

/// Why an analysis did not produce a report.
///
/// The size limit is called out separately because it is the user's problem,
/// not ours: it has its own API error code and status. Everything else is an
/// internal failure the caller reports generically.
#[derive(Debug, thiserror::Error)]
pub enum AnalysisError {
    #[error("repository archive is too large")]
    ArchiveTooLarge,
    /// The parallel fetch failed after stopping the tarball; rerun without it.
    #[error("parallel fetch failed")]
    FetchFailed(anyhow::Error),
    #[error(transparent)]
    Failed(#[from] anyhow::Error),
}

const PRODUCTION_IGNORED_LANGUAGES: &[&str] = &[
    "asciidoc",
    "csv",
    "diff",
    "generic config",
    "ini",
    "json",
    "markdown",
    "org",
    "plain text",
    "restructuredtext",
    "svg",
    "toml",
    "xml",
    "yaml",
];

pub struct AnalysisOutput {
    pub report: Report,
    pub tree: DirectoryTree,
    /// The repository's new snapshot, encoded.
    pub snapshot: Option<Vec<u8>>,
}

pub fn max_archive_bytes() -> u64 {
    MAX_ARCHIVE_BYTES
}

#[allow(dead_code)]
pub async fn analyze(input: AnalysisInput) -> Result<Report, AnalysisError> {
    analyze_with_tree(input).await.map(|output| output.report)
}

pub async fn analyze_with_tree(input: AnalysisInput) -> Result<AnalysisOutput, AnalysisError> {
    timeout(
        JOB_TIMEOUT,
        tokio::task::spawn_blocking(move || analyze_blocking_with_tree(input)),
    )
    .await
    .context("analysis timed out")?
    .context("analysis task failed")?
}

fn analyze_blocking_with_tree(input: AnalysisInput) -> Result<AnalysisOutput, AnalysisError> {
    analyze_blocking_with_limit_and_tree(input, MAX_ARCHIVE_BYTES, engine::packs())
}

#[cfg(test)]
fn analyze_blocking(input: AnalysisInput) -> Result<Report, AnalysisError> {
    analyze_blocking_with_tree(input).map(|output| output.report)
}

#[cfg(test)]
fn analyze_blocking_with_limit(
    input: AnalysisInput,
    max_archive_bytes: u64,
) -> Result<Report, AnalysisError> {
    analyze_blocking_with_limit_and_tree(input, max_archive_bytes, engine::packs())
        .map(|output| output.report)
}

/// Split out from [`analyze_blocking_with_tree`] so the limit can be driven down to
/// fixture size in tests; a test that had to produce two gigabytes to check the
/// cap would never be run.
fn analyze_blocking_with_limit_and_tree(
    input: AnalysisInput,
    max_archive_bytes: u64,
    packs: bool,
) -> Result<AnalysisOutput, AnalysisError> {
    let AnalysisInput {
        repo_ref,
        archive,
        options,
        analysis_key,
        takeover,
        remember,
    } = input;
    let started = Instant::now();
    let ignored_dirs = effective_ignored_dirs(&options);
    // The walk reads `--exclude` values as globs, extraction as plain names.
    let packs = packs
        && !ignored_dirs
            .iter()
            .any(|name| name.contains(['*', '?', '[', '{', '\\', '/']));

    let tarball = |cancel: &CancellationToken, passed: &AtomicUsize| {
        let oids = Arc::new(unpack::Oids::default());
        let temp_dir = TempDir::new().context("failed to create temp directory")?;
        let extract_root = temp_dir.path().join("repo");
        fs::create_dir(&extract_root).context("failed to create the extraction directory")?;
        let pack = packs
            .then(|| pack::Pack::create(temp_dir.path()))
            .transpose()
            .context("failed to create the pack file")?;

        // The limit is enforced as the bytes arrive, not after the download
        // finishes, so a 3 GB repository is abandoned in the first seconds
        // instead of being paid for in full and then rejected. Once the cap
        // trips, the failure surfaces as an ordinary I/O error somewhere inside
        // gzip or tar, so the reader also records *why* it failed.
        let oversized = Arc::new(AtomicBool::new(false));
        let cancellable = CancelReader {
            inner: archive,
            cancel,
        };
        let limited = LimitedReader::new(cancellable, max_archive_bytes, Arc::clone(&oversized));

        let extracted = unpack::extract(limited, &oversized, pack.as_ref(), |archive, writers| {
            if remember {
                writers.record(oids.clone());
            }
            extract_archive(
                archive,
                writers,
                &extract_root,
                &ignored_dirs,
                options.respect_gitattributes,
                passed,
            )
        });
        match extracted {
            Ok(()) => Ok(Extraction {
                temp: temp_dir,
                // Every writer thread is gone.
                oids: std::mem::take(&mut *oids.lock().unwrap_or_else(|e| e.into_inner())),
                known: Vec::new(),
                pack,
            }),
            Err(error) => {
                remove_extraction(temp_dir, &PENDING_REMOVAL);
                Err(if oversized.load(Ordering::Relaxed) {
                    AnalysisError::ArchiveTooLarge
                } else {
                    AnalysisError::Failed(error)
                })
            }
        }
    };
    let extraction = match takeover {
        None => tarball(&CancellationToken::new(), &AtomicUsize::new(0))?,
        Some(takeover) => takeover.race(&ignored_dirs, max_archive_bytes, packs, tarball)?,
    };
    let Extraction {
        temp: temp_dir,
        oids,
        known,
        pack,
    } = extraction;
    let extract_root = temp_dir.path().join("repo");

    let mut unwritten: Vec<_> = known.iter().map(|(path, ..)| path.clone()).collect();
    if let Some(pack) = &pack {
        unwritten.extend(pack.unwritten(&extract_root));
    }
    let filtered = crate::attributes::filter(&extract_root, &options, &unwritten)?;
    let repository_attributes = filtered.attributes;
    let index = match pack {
        Some(pack) => pack.finish(&extract_root, &filtered.excluded_paths)?,
        None => None,
    };
    let deadline = started + JOB_TIMEOUT;
    let mut languages = match index {
        Some(index) => engine::count_pack(temp_dir.path(), &index, deadline)?,
        None => engine::count(temp_dir.path(), &extract_root, &ignored_dirs, deadline)?,
    };
    let stored = remember
        .then(|| {
            let excluded = &filtered.excluded_paths;
            snapshot::build(&extract_root, &languages, &oids, &known, excluded)
        })
        .flatten();
    snapshot::merge(
        &extract_root,
        &mut languages,
        &known,
        &filtered.excluded_paths,
    );
    let mut output = build_report_output(
        &repo_ref,
        options,
        analysis_key,
        &ignored_dirs,
        repository_attributes,
        &extract_root,
        &languages,
        started.elapsed().as_millis(),
    )?;

    remove_extraction(temp_dir, &PENDING_REMOVAL);

    output.snapshot = stored;
    Ok(output)
}

/// One deletion may run behind the jobs, so extra disk use is one extraction.
static PENDING_REMOVAL: Semaphore = Semaphore::const_new(1);

/// Removing a large extraction takes seconds (2.3 s for microsoft/vscode) that
/// the report need not wait for. While `slot` is taken the caller deletes
/// inline, so directories cannot pile up behind back-to-back jobs.
///
/// A tokio blocking task, not a bare thread: runtime shutdown waits for a
/// running one and drops a queued one, and either way the directory goes.
/// Error paths need nothing here, `TempDir` removes itself on drop.
fn remove_extraction(temp_dir: TempDir, slot: &'static Semaphore) {
    let remove = |temp_dir: TempDir| {
        if let Err(error) = temp_dir.close() {
            tracing::warn!(%error, "failed to remove temporary extraction directory");
        }
    };
    match (Handle::try_current(), slot.try_acquire()) {
        (Ok(runtime), Ok(permit)) => {
            runtime.spawn_blocking(move || {
                let _permit = permit;
                remove(temp_dir);
            });
        }
        _ => remove(temp_dir),
    }
}

#[allow(clippy::too_many_arguments)]
fn build_report_output(
    repo_ref: &RepoRef,
    options: AnalysisOptions,
    analysis_key: String,
    ignored_dirs: &[String],
    repository_attributes: crate::models::RepositoryAttributes,
    extract_root: &Path,
    languages: &Languages,
    duration_ms: u128,
) -> anyhow::Result<AnalysisOutput> {
    let excludes_non_source = options.profile.excludes_non_source_dirs();
    let ignored_languages = effective_ignored_languages(&options);
    let counting_policy = CountingPolicy {
        version: if options.respect_gitattributes {
            "attributes-v1"
        } else {
            "directories-v1"
        }
        .into(),
        include_docs: options.include_docs && !excludes_non_source,
        include_tests: options.include_tests && !excludes_non_source,
        include_generated: options.include_generated && !excludes_non_source,
        ignored_dirs: ignored_dirs.to_vec(),
        ignored_languages: ignored_languages.clone(),
        repository_attributes,
    };
    let (language_reports, total) = normalize_languages(languages, &ignored_languages);
    let base_id = report_id(
        &repo_ref.owner,
        &repo_ref.repo,
        &repo_ref.commit_sha,
        &analysis_key,
    );
    // Pin the measured payload too: a recount may invalidate an old handle,
    // but must never make that handle show different counts.
    let measured = serde_json::to_vec(&(&language_reports, &total, &counting_policy))
        .context("failed to encode measured statistics")?;
    let id: String = Sha256::digest([base_id.as_bytes(), &measured].concat())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();

    let directory_tree = tree::build_directory_tree(
        &id,
        &repo_ref.repo,
        extract_root,
        languages,
        &ignored_languages,
    );

    let report = Report {
        id,
        repository: Repository {
            provider: repo_ref.provider,
            owner: repo_ref.owner.clone(),
            name: repo_ref.repo.clone(),
            html_url: repo_ref.html_url.clone(),
            stars: repo_ref.stars,
        },
        ref_name: repo_ref.ref_name.clone(),
        commit_sha: repo_ref.commit_sha.clone(),
        generated_at: Utc::now(),
        duration_ms,
        cached: false,
        tokei_version: ENGINE_VERSION.to_string(),
        analysis_key,
        analysis_options: options,
        counting_policy: Some(counting_policy),
        languages: language_reports,
        total,
    };

    Ok(AnalysisOutput {
        snapshot: None,
        report,
        tree: directory_tree,
    })
}

/// Ends the tarball once the parallel fetch has taken over.
struct CancelReader<'a, R> {
    inner: R,
    cancel: &'a CancellationToken,
}

impl<R: Read> Read for CancelReader<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let taken_over = || io::Error::other("the parallel fetch took over");
        if self.cancel.is_cancelled() {
            return Err(taken_over());
        }
        let read = self.inner.read(buf);
        // Cancelling also ends a blocked download, as a clean end of stream:
        // that must not pass for a complete archive.
        if self.cancel.is_cancelled() {
            return Err(taken_over());
        }
        read
    }
}

/// Caps how many bytes may be pulled from the archive stream.
///
/// Reads one byte past the limit deliberately: an archive of exactly
/// `MAX_ARCHIVE_BYTES` is allowed, so the only way to know the stream is too
/// long is to see a byte beyond it. The flag exists because the error has to
/// travel back through `GzDecoder` and `tar`, which flatten everything into
/// `io::Error`; by the time it reaches the caller it is no longer
/// distinguishable from a truncated download.
struct LimitedReader<R> {
    inner: R,
    limit: u64,
    consumed: u64,
    oversized: Arc<AtomicBool>,
}

impl<R: Read> LimitedReader<R> {
    fn new(inner: R, limit: u64, oversized: Arc<AtomicBool>) -> Self {
        Self {
            inner,
            limit,
            consumed: 0,
            oversized,
        }
    }
}

impl<R: Read> Read for LimitedReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let allowance = self.limit.saturating_sub(self.consumed).saturating_add(1);
        let cap = allowance.min(buf.len() as u64) as usize;
        let read = self.inner.read(&mut buf[..cap])?;
        self.consumed += read as u64;

        if self.consumed > self.limit {
            self.oversized.store(true, Ordering::Relaxed);
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "repository archive is too large",
            ));
        }
        Ok(read)
    }
}

fn extract_archive<R: Read>(
    archive: &mut Archive<R>,
    writers: &unpack::Writers,
    destination: &Path,
    ignored_dirs: &[String],
    respect_gitattributes: bool,
    passed: &AtomicUsize,
) -> anyhow::Result<()> {
    let mut extracted_bytes = 0_u64;
    let mut file_count = 0_usize;
    // The caller created `destination`; seeding it stops the very first file
    // from re-walking it.
    let mut created_dirs: HashSet<PathBuf> = HashSet::from([destination.to_path_buf()]);

    for entry in archive.entries()? {
        let mut entry = entry?;
        let path = entry.path()?.into_owned();
        let stripped = strip_archive_root(&path)
            .map(utf8_path)
            .ok_or_else(|| anyhow!("invalid archive path"))?;

        if stripped.as_os_str().is_empty() || should_ignore(&stripped, ignored_dirs) {
            continue;
        }

        let out_path = destination.join(&stripped);
        if !out_path.starts_with(destination) {
            return Err(anyhow!("archive contains path traversal"));
        }

        let entry_type = entry.header().entry_type();
        if entry_type.is_dir() {
            ensure_dir(&out_path, &mut created_dirs)?;
            continue;
        }
        if !entry_type.is_file() {
            continue;
        }
        passed.fetch_add(1, Ordering::Relaxed);

        let size = entry.header().size()?;
        if size > MAX_SINGLE_FILE_BYTES {
            if respect_gitattributes
                && stripped
                    .file_name()
                    .is_some_and(|name| name == ".gitattributes")
            {
                return Err(anyhow!("repository attribute declarations are too large"));
            }
            continue;
        }
        extracted_bytes = extracted_bytes.saturating_add(size);
        file_count += 1;
        if extracted_bytes > MAX_EXTRACTED_BYTES {
            return Err(anyhow!("repository is too large after extraction"));
        }
        if file_count > MAX_FILES {
            return Err(anyhow!("repository has too many files"));
        }

        // Deliberately after the byte and file accounting above: those guards
        // describe the archive we were handed, not the subset we chose to keep,
        // and a repository that used to be rejected as too large must still be
        // rejected. Skipping only avoids the write and the later read.
        if is_uncountable_asset(&stripped) {
            continue;
        }

        if let Some(parent) = out_path.parent() {
            ensure_dir(parent, &mut created_dirs)?;
        }
        writers.unpack(&mut entry, out_path)?;
    }

    Ok(())
}

/// `create_dir_all`, minus the syscalls for directories we already made.
///
/// A tar lists files depth-first, so calling `create_dir_all` per file asks the
/// kernel about the same chain of parents once for every sibling — a `mkdir`
/// per component per file, each failing with `EEXIST` after the first. Real
/// repositories have long shared prefixes (`src/vs/workbench/contrib/...`), so
/// this is a large multiple of the number of directories that actually exist.
///
/// Remembering the chain rather than just the leaf matters: `create_dir_all`
/// already created every ancestor, so a later sibling deeper in a different
/// branch can stop as soon as it reaches a known ancestor.
fn ensure_dir(path: &Path, created: &mut HashSet<PathBuf>) -> anyhow::Result<()> {
    if created.contains(path) {
        return Ok(());
    }
    fs::create_dir_all(path)?;

    let mut current = Some(path);
    while let Some(dir) = current {
        if !created.insert(dir.to_path_buf()) {
            break;
        }
        current = dir.parent();
    }
    Ok(())
}

/// True when the line counter would never count this path, so writing it to disk
/// only buys a write, a directory entry, and a file to open and reject later.
///
/// Not a hand-maintained blacklist of image and archive extensions: it matches
/// names against the counter's own vendored language table, which a test checks
/// against the binary, so it cannot swallow a language.
///
/// Files with no extension are always kept. Those are resolved by reading a
/// shebang out of the file, which cannot be done for a file we never wrote, and
/// that set also contains the ignore files (`.gitignore`, `.ignore`,
/// `.tokeignore`) whose presence changes which *other* files get walked.
fn is_uncountable_asset(path: &Path) -> bool {
    path.extension().is_some() && !engine::knows_file_name(path)
}

/// Gives a path that is not valid UTF-8 a name that is. The counter's JSON
/// output cannot carry the raw bytes, and one such name fails its whole run.
///
/// Each invalid byte becomes U+FFFD plus its two hex digits, and a literal
/// U+FFFD is doubled, so distinct names stay distinct. Valid text around them,
/// extension included, is untouched.
fn utf8_path(path: PathBuf) -> PathBuf {
    if path.to_str().is_some_and(|text| !text.contains('\u{FFFD}')) {
        return path;
    }
    path.components()
        .map(|component| utf8_name(component.as_os_str()))
        .collect()
}

fn utf8_name(name: &OsStr) -> String {
    let mut out = String::new();
    for chunk in name.as_encoded_bytes().utf8_chunks() {
        out.push_str(&chunk.valid().replace('\u{FFFD}', "\u{FFFD}\u{FFFD}"));
        for byte in chunk.invalid() {
            out.push_str(&format!("\u{FFFD}{byte:02x}"));
        }
    }
    // The escapes can outgrow what one directory entry may hold.
    if out.len() > 255 {
        let extension = Path::new(&out)
            .extension()
            .and_then(OsStr::to_str)
            .filter(|extension| extension.len() < 64)
            .map(|extension| format!(".{extension}"))
            .unwrap_or_default();
        let digest: String = Sha256::digest(name.as_encoded_bytes())
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        out = format!("\u{FFFD}{digest}{extension}");
    }
    out
}

fn strip_archive_root(path: &Path) -> Option<PathBuf> {
    let mut components = path.components();
    components.next()?;
    let mut stripped = PathBuf::new();
    for component in components {
        match component {
            Component::Normal(part) => stripped.push(part),
            Component::CurDir => {}
            _ => return None,
        }
    }
    Some(stripped)
}

fn should_ignore(path: &Path, ignored_dirs: &[String]) -> bool {
    path.components().any(|component| {
        let Component::Normal(part) = component else {
            return false;
        };
        let Some(part) = part.to_str() else {
            return false;
        };
        ignored_dirs.iter().any(|ignored| part == ignored)
    })
}

fn effective_ignored_languages(options: &AnalysisOptions) -> Vec<String> {
    let mut langs: Vec<String> = options
        .ignored_languages
        .iter()
        .map(|language| language.trim().to_lowercase())
        .filter(|language| !language.is_empty())
        .collect();
    if options.profile.excludes_non_code_languages() {
        langs.extend(
            PRODUCTION_IGNORED_LANGUAGES
                .iter()
                .map(|value| (*value).to_string()),
        );
        langs.sort();
        langs.dedup();
    }
    langs
}

fn normalize_languages(
    languages: &Languages,
    ignored_languages: &[String],
) -> (Vec<LanguageReport>, LanguageStats) {
    let mut rows: Vec<_> = languages
        .iter()
        .filter(|(name, _)| {
            !ignored_languages
                .iter()
                .any(|ignored| ignored == &name.to_lowercase())
        })
        .map(|(name, language)| language_to_report(name, language))
        .collect();
    rows.sort_by(|a, b| {
        b.stats
            .code
            .cmp(&a.stats.code)
            .then_with(|| a.name.cmp(&b.name))
    });

    let total = rows
        .iter()
        .fold(LanguageStats::default(), |mut total, row| {
            add_stats(&mut total, &row.stats);
            total
        });

    (rows, total)
}

fn language_to_report(name: &str, language: &Language) -> LanguageReport {
    let mut children: Vec<_> = language
        .children
        .iter()
        .map(|(child, reports)| LanguageReport {
            name: child.clone(),
            stats: report_stats(reports),
            children: Vec::new(),
        })
        .collect();
    children.sort_by(|a, b| {
        b.stats
            .code
            .cmp(&a.stats.code)
            .then_with(|| a.name.cmp(&b.name))
    });

    LanguageReport {
        name: name.to_string(),
        stats: LanguageStats {
            files: language.reports.len(),
            lines: language.blanks + language.code + language.comments,
            code: language.code,
            comments: language.comments,
            blanks: language.blanks,
        },
        children,
    }
}

fn report_stats(reports: &[FileReport]) -> LanguageStats {
    reports
        .iter()
        .fold(LanguageStats::default(), |mut stats, report| {
            stats.files += 1;
            stats.lines += report.stats.lines();
            stats.code += report.stats.code;
            stats.comments += report.stats.comments;
            stats.blanks += report.stats.blanks;
            stats
        })
}

fn add_stats(total: &mut LanguageStats, stats: &LanguageStats) {
    total.files += stats.files;
    total.lines += stats.lines;
    total.code += stats.code;
    total.comments += stats.comments;
    total.blanks += stats.blanks;
}

pub fn analysis_key(options: &AnalysisOptions) -> String {
    let canonical = serde_json::to_string(options).unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(ENGINE_VERSION.as_bytes());
    hasher.update(b":");
    hasher.update(canonical.as_bytes());
    if options.respect_gitattributes {
        hasher.update(b":attributes-v1");
    }
    let digest: String = hasher
        .finalize()
        .iter()
        .map(|b| format!("{:02x}", b))
        .collect();
    format!("{}:{}", ENGINE_VERSION, &digest[..16])
}

pub fn effective_ignored_dirs(options: &AnalysisOptions) -> Vec<String> {
    let mut dirs: Vec<String> = IGNORED_DIRS
        .iter()
        .map(|value| (*value).to_string())
        .collect();
    dirs.extend(
        options
            .ignored_dirs
            .iter()
            .map(|value| value.trim().to_string()),
    );
    if options.profile.excludes_non_source_dirs() || !options.include_docs {
        dirs.extend(
            ["docs", "doc", "documentation"]
                .iter()
                .map(|value| (*value).to_string()),
        );
    }
    if options.profile.excludes_non_source_dirs() || !options.include_tests {
        dirs.extend(
            ["test", "tests", "__tests__", "fixtures"]
                .iter()
                .map(|value| (*value).to_string()),
        );
    }
    if options.profile.excludes_non_source_dirs() || !options.include_generated {
        dirs.extend(
            ["generated", "gen", ".generated"]
                .iter()
                .map(|value| (*value).to_string()),
        );
    }
    dirs.retain(|value| !value.is_empty());
    dirs.sort();
    dirs.dedup();
    dirs
}

fn report_id(owner: &str, repo: &str, sha: &str, analysis_key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(owner.as_bytes());
    hasher.update(b"/");
    hasher.update(repo.as_bytes());
    hasher.update(b"@");
    hasher.update(sha.as_bytes());
    hasher.update(b":");
    hasher.update(analysis_key.as_bytes());
    hasher
        .finalize()
        .iter()
        .map(|b| format!("{:02x}", b))
        .collect()
}

/// Differential harness: pins the exact numbers this service sells.
///
/// Lives next to the analyzer rather than in `golden.rs` because it exercises
/// the extraction and counting path end to end, not an HTTP response shape.
#[cfg(test)]
mod difftest;

#[cfg(test)]
mod tests {
    use super::{
        analysis_key, effective_ignored_dirs, ensure_dir, is_uncountable_asset, report_id,
        should_ignore,
    };
    use crate::models::{AnalysisOptions, AnalysisProfile};
    use std::{collections::HashSet, path::Path};

    #[test]
    fn at_most_one_extraction_waits_for_deletion() {
        use super::{remove_extraction, Semaphore, TempDir};
        static SLOT: Semaphore = Semaphore::const_new(1);
        let runtime = tokio::runtime::Builder::new_current_thread()
            .max_blocking_threads(1)
            .build()
            .unwrap();
        // Hold the only blocking thread so the background deletion stays pending.
        let (release, held) = std::sync::mpsc::channel::<()>();
        runtime.spawn_blocking(move || held.recv());
        let (first, second) = (TempDir::new().unwrap(), TempDir::new().unwrap());
        let (first_path, second_path) = (first.path().to_owned(), second.path().to_owned());
        {
            let _inside = runtime.enter();
            remove_extraction(first, &SLOT);
            assert!(first_path.exists(), "the first deletion is deferred");
            remove_extraction(second, &SLOT);
            assert!(!second_path.exists(), "a full backlog deletes inline");
        }
        release.send(()).unwrap();
        // Shutting down with a deletion pending must not leave the directory.
        drop(runtime);
        assert!(!first_path.exists());
        assert_eq!(SLOT.available_permits(), 1);
    }

    #[test]
    fn ensure_dir_creates_the_whole_chain_and_records_every_ancestor() {
        let temp = tempfile::TempDir::new().unwrap();
        let root = temp.path();
        let mut created = HashSet::from([root.to_path_buf()]);

        let deep = root.join("a/b/c/d/e/f/g/h");
        ensure_dir(&deep, &mut created).unwrap();
        assert!(deep.is_dir());

        // `create_dir_all` made the ancestors too, so the next file under
        // `a/b/c/` must be able to stop at a hash lookup instead of walking
        // eight components through the kernel again.
        for ancestor in ["a", "a/b", "a/b/c", "a/b/c/d/e/f/g"] {
            assert!(
                created.contains(&root.join(ancestor)),
                "{ancestor} was created but not recorded"
            );
        }
    }

    /// Siblings must still be created; only repeats of the *same* directory are
    /// elided.
    #[test]
    fn ensure_dir_still_creates_previously_unseen_siblings() {
        let temp = tempfile::TempDir::new().unwrap();
        let root = temp.path();
        let mut created = HashSet::from([root.to_path_buf()]);

        ensure_dir(&root.join("shared/left"), &mut created).unwrap();
        ensure_dir(&root.join("shared/right"), &mut created).unwrap();
        ensure_dir(&root.join("shared/left"), &mut created).unwrap();

        assert!(root.join("shared/left").is_dir());
        assert!(root.join("shared/right").is_dir());
    }

    /// The payload types that dominate repository size. None of them are
    /// languages, so none of them may reach the disk.
    #[test]
    fn binary_and_asset_payloads_are_skipped_during_extraction() {
        for path in [
            "assets/logo.png",
            "assets/photo.JPEG",
            "assets/icon.ico",
            "assets/Inter.woff2",
            "assets/Inter.ttf",
            "assets/bundle.zip",
            "assets/archive.tar.gz",
            "assets/model.onnx",
            "assets/weights.safetensors",
            "assets/native.so",
            "assets/report.pdf",
            "assets/sheet.xlsx",
            "assets/cache.sqlite3",
            "Cargo.lock",
            "yarn.lock",
            "data/records.csv",
        ] {
            assert!(
                is_uncountable_asset(Path::new(path)),
                "{path} is not counted and should not be extracted"
            );
        }
    }

    /// The expensive half of the guarantee: nothing the counter counts may be dropped.
    /// SVG in particular looks like an image and is a language.
    #[test]
    fn source_files_are_never_skipped_during_extraction() {
        for path in [
            "src/main.rs",
            "src/app.tsx",
            "src/app.ts",
            "public/bundle.min.js",
            "assets/logo.svg",
            "index.html",
            "styles/app.css",
            "src/Widget.vue",
            "README.md",
            "Cargo.toml",
            "package.json",
            "config/ci.yml",
            "CMakeLists.txt",
            "meson.build",
            "meson_options.txt",
            "nuget.config",
            "scripts/run.sh",
        ] {
            assert!(
                !is_uncountable_asset(Path::new(path)),
                "{path} is counted and must be extracted"
            );
        }
    }

    /// Extension-less files are resolved by reading a shebang, which only works
    /// if the bytes are on disk. The ignore files in this set additionally
    /// change which *other* files are walked, so dropping them would move the
    /// counts for the rest of the tree.
    #[test]
    fn extensionless_files_are_always_extracted() {
        for path in [
            "scripts/deploy",
            "Makefile",
            "Dockerfile",
            "LICENSE",
            ".gitignore",
            ".ignore",
            ".tokeignore",
        ] {
            assert!(
                !is_uncountable_asset(Path::new(path)),
                "{path} must be extracted; its language is decided from its contents"
            );
        }
    }

    #[test]
    fn cache_key_includes_commit() {
        let key = analysis_key(&AnalysisOptions::default());
        assert_ne!(
            report_id("a", "b", "1", &key),
            report_id("a", "b", "2", &key)
        );
    }

    #[test]
    fn ignores_heavy_directories() {
        let ignored = effective_ignored_dirs(&AnalysisOptions::default());
        assert!(should_ignore(
            Path::new("web/node_modules/react/index.js"),
            &ignored
        ));
        assert!(should_ignore(Path::new("target/debug/app"), &ignored));
        assert!(!should_ignore(Path::new("src/main.rs"), &ignored));
    }

    #[test]
    fn source_only_profile_adds_common_non_source_dirs() {
        let options = AnalysisOptions {
            profile: AnalysisProfile::SourceOnly,
            ..AnalysisOptions::default()
        };
        let ignored = effective_ignored_dirs(&options);
        assert!(ignored.contains(&"docs".to_string()));
        assert!(ignored.contains(&"tests".to_string()));
        assert!(ignored.contains(&"generated".to_string()));
    }

    #[test]
    fn production_profile_excludes_non_source_dirs_and_data_languages() {
        let options = AnalysisOptions {
            profile: AnalysisProfile::Production,
            include_docs: true,
            include_tests: true,
            include_generated: true,
            ..AnalysisOptions::default()
        };
        let ignored_dirs = effective_ignored_dirs(&options);
        assert!(ignored_dirs.contains(&"docs".to_string()));
        assert!(ignored_dirs.contains(&"tests".to_string()));
        assert!(ignored_dirs.contains(&"generated".to_string()));

        let ignored_langs = super::effective_ignored_languages(&options);
        assert!(ignored_langs.contains(&"markdown".to_string()));
        assert!(ignored_langs.contains(&"json".to_string()));
        assert!(ignored_langs.contains(&"yaml".to_string()));
        assert!(!ignored_langs.contains(&"rust".to_string()));
    }

    #[test]
    fn analysis_key_changes_with_options() {
        let default_key = analysis_key(&AnalysisOptions::default());
        let custom_key = analysis_key(&AnalysisOptions {
            ignored_dirs: vec!["examples".to_string()],
            ..AnalysisOptions::default()
        });
        assert_ne!(default_key, custom_key);
    }

    /// The counter cannot print a name that is not UTF-8, and one failed name
    /// fails its whole run. Through the tar, because some filesystems refuse to
    /// create such names at all.
    #[cfg(unix)]
    #[test]
    fn names_that_are_not_utf8_are_counted_under_distinct_names() {
        use std::{ffi::OsStr, os::unix::ffi::OsStrExt};

        let encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        let mut builder = tar::Builder::new(encoder);
        for name in [
            &b"repo-sha/src\xff/a.rs"[..],
            b"repo-sha/b\xfe.rs",
            b"repo-sha/b\xfd.rs",
            "repo-sha/b\u{FFFD}fd.rs".as_bytes(),
            b"repo-sha/gen\xff.rs",
            b"repo-sha/.gitattributes",
        ] {
            let body: &[u8] = if name.ends_with(b".gitattributes") {
                b"gen*.rs linguist-generated\n"
            } else {
                b"fn a() {}\n"
            };
            let mut header = tar::Header::new_gnu();
            header.set_size(body.len() as u64);
            header.set_mode(0o644);
            builder
                .append_data(&mut header, OsStr::from_bytes(name), body)
                .unwrap();
        }
        let archive = builder.into_inner().unwrap().finish().unwrap();

        let files: Vec<usize> = [
            AnalysisOptions::full_repo(),
            AnalysisOptions::canonical(),
            AnalysisOptions::production(),
        ]
        .into_iter()
        .map(|options| {
            super::analyze_blocking(super::AnalysisInput {
                repo_ref: test_repo_ref(),
                archive: Box::new(std::io::Cursor::new(archive.clone())),
                analysis_key: analysis_key(&options),
                options,
                takeover: None,
                remember: false,
            })
            .unwrap()
            .total
            .files
        })
        .collect();
        // The generated file is left out only where a `.gitattributes` glob is
        // honoured, which has to match its renamed path.
        assert_eq!(files, [5, 5, 4]);

        for (raw, renamed) in [
            (&b"b\xfe.rs"[..], "b\u{FFFD}fe.rs"),
            (b"a\xff\xfe", "a\u{FFFD}ff\u{FFFD}fe"),
            ("\u{FFFD}ff".as_bytes(), "\u{FFFD}\u{FFFD}ff"),
        ] {
            assert_eq!(super::utf8_name(OsStr::from_bytes(raw)), renamed);
        }
        let long = super::utf8_name(OsStr::from_bytes(&[&[0xff; 250][..], b".rs"].concat()));
        assert!(long.len() <= 255 && long.ends_with(".rs"), "{long}");
    }

    fn test_repo_ref() -> crate::models::RepoRef {
        crate::models::RepoRef {
            default_head: true,
            provider: crate::models::RepositoryProvider::GitHub,
            owner: "octo".to_string(),
            repo: "multi".to_string(),
            ref_name: "main".to_string(),
            commit_sha: "abc123def456".to_string(),
            html_url: "https://github.com/octo/multi".to_string(),
            stars: Some(42),
            renamed_from: None,
        }
    }

    #[test]
    fn a_read_that_ends_because_of_the_cancel_is_an_error() {
        struct Ends<'a>(&'a tokio_util::sync::CancellationToken);
        impl std::io::Read for Ends<'_> {
            fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
                self.0.cancel();
                Ok(0)
            }
        }
        let cancel = tokio_util::sync::CancellationToken::new();
        let mut reader = super::CancelReader {
            inner: Ends(&cancel),
            cancel: &cancel,
        };
        assert!(std::io::Read::read(&mut reader, &mut [0]).is_err());
    }
}
