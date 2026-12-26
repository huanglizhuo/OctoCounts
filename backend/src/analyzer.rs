use std::{
    collections::{BTreeMap, HashSet},
    ffi::OsStr,
    fs,
    io::{self, Read},
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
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

use crate::models::{
    AnalysisOptions, CountingPolicy, DirectoryTree, LanguageReport, LanguageStats, RepoRef, Report,
    Repository,
};

mod engine;
mod tree;
mod unpack;

pub use engine::check as check_engine;
use engine::{FileReport, Language, Languages, ENGINE_VERSION};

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
}

pub struct MultiPresetAnalysisOutput {
    pub requested: AnalysisOutput,
    pub presets: Vec<(&'static str, AnalysisOutput)>,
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

/// Downloads/extracts the archive once and runs the line counter once to produce all
/// named presets (`standard`, `full-repo`, `production`) whose limits fit.
/// For custom options outside the 3 named presets, callers should use
/// [`analyze_with_tree`].
pub async fn analyze_presets_with_tree(
    input: AnalysisInput,
) -> Result<MultiPresetAnalysisOutput, AnalysisError> {
    timeout(
        JOB_TIMEOUT,
        tokio::task::spawn_blocking(move || analyze_presets_blocking_with_tree(input)),
    )
    .await
    .context("analysis timed out")?
    .context("analysis task failed")?
}

fn analyze_blocking_with_tree(input: AnalysisInput) -> Result<AnalysisOutput, AnalysisError> {
    analyze_blocking_with_limit_and_tree(input, MAX_ARCHIVE_BYTES)
}

fn analyze_presets_blocking_with_tree(
    input: AnalysisInput,
) -> Result<MultiPresetAnalysisOutput, AnalysisError> {
    analyze_presets_blocking_with_limits(input, MAX_ARCHIVE_BYTES, MAX_EXTRACTED_BYTES, MAX_FILES)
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
    analyze_blocking_with_limit_and_tree(input, max_archive_bytes).map(|output| output.report)
}

/// Split out from [`analyze_blocking_with_tree`] so the limit can be driven down to
/// fixture size in tests; a test that had to produce two gigabytes to check the
/// cap would never be run.
fn analyze_blocking_with_limit_and_tree(
    input: AnalysisInput,
    max_archive_bytes: u64,
) -> Result<AnalysisOutput, AnalysisError> {
    let AnalysisInput {
        repo_ref,
        archive,
        options,
        analysis_key,
    } = input;
    let started = Instant::now();
    let temp_dir = TempDir::new().context("failed to create temp directory")?;
    let extract_root = temp_dir.path().join("repo");
    fs::create_dir(&extract_root).context("failed to create the extraction directory")?;

    let ignored_dirs = effective_ignored_dirs(&options);

    // The limit is enforced as the bytes arrive, not after the download
    // finishes, so a 3 GB repository is abandoned in the first seconds instead
    // of being paid for in full and then rejected. Once the cap trips, the
    // failure surfaces as an ordinary I/O error somewhere inside gzip or tar,
    // so the reader also records *why* it failed.
    let oversized = Arc::new(AtomicBool::new(false));
    let limited = LimitedReader::new(archive, max_archive_bytes, Arc::clone(&oversized));

    unpack::extract(limited, &oversized, |archive, writers| {
        extract_archive(
            archive,
            writers,
            &extract_root,
            &ignored_dirs,
            options.respect_gitattributes,
        )
    })
    .map_err(|error| {
        if oversized.load(Ordering::Relaxed) {
            AnalysisError::ArchiveTooLarge
        } else {
            AnalysisError::Failed(error)
        }
    })?;

    let repository_attributes = crate::attributes::filter(&extract_root, &options)?;
    let languages = engine::count(
        temp_dir.path(),
        &extract_root,
        &ignored_dirs,
        started + JOB_TIMEOUT,
    )?;
    let output = build_report_output(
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

    Ok(output)
}

fn analyze_presets_blocking_with_limits(
    input: AnalysisInput,
    max_archive_bytes: u64,
    max_extracted_bytes: u64,
    max_files: usize,
) -> Result<MultiPresetAnalysisOutput, AnalysisError> {
    let Some(requested_preset) = input.options.preset_id() else {
        let single = analyze_blocking_with_limit_and_tree(input, max_archive_bytes)?;
        return Ok(MultiPresetAnalysisOutput {
            requested: single,
            presets: Vec::new(),
        });
    };

    let AnalysisInput {
        repo_ref,
        archive,
        options: _,
        analysis_key: _,
    } = input;
    let started = Instant::now();
    let temp_dir = TempDir::new().context("failed to create temp directory")?;
    let extract_root = temp_dir.path().join("repo");
    fs::create_dir(&extract_root).context("failed to create the extraction directory")?;

    let full_options = AnalysisOptions::full_repo();
    let standard_options = AnalysisOptions::canonical();
    let production_options = AnalysisOptions::production();
    let full_ignored_dirs = effective_ignored_dirs(&full_options);
    let standard_ignored_dirs = effective_ignored_dirs(&standard_options);
    let production_ignored_dirs = effective_ignored_dirs(&production_options);

    let oversized = Arc::new(AtomicBool::new(false));
    let limited = LimitedReader::new(archive, max_archive_bytes, Arc::clone(&oversized));

    let extract_meta = unpack::extract(limited, &oversized, |archive, writers| {
        extract_archive_for_presets(
            archive,
            writers,
            &extract_root,
            &full_ignored_dirs,
            &standard_ignored_dirs,
            requested_preset,
            max_extracted_bytes,
            max_files,
        )
    })
    .map_err(|error| {
        if oversized.load(Ordering::Relaxed) {
            AnalysisError::ArchiveTooLarge
        } else {
            AnalysisError::Failed(error)
        }
    })?;

    let scan_ignored_dirs = if extract_meta.include_full_repo {
        &full_ignored_dirs
    } else {
        &standard_ignored_dirs
    };

    let attr_result = if extract_meta.skip_production {
        None
    } else {
        match crate::attributes::collect_exclusions(
            &extract_root,
            &production_options,
            &standard_ignored_dirs,
        ) {
            Ok(result) => Some(result),
            Err(error) if requested_preset == "production" => {
                return Err(AnalysisError::Failed(error));
            }
            Err(error) => {
                tracing::warn!(%error, "skipping production preset due to gitattributes failure");
                None
            }
        }
    };

    let scanned = engine::count(
        temp_dir.path(),
        &extract_root,
        scan_ignored_dirs,
        started + JOB_TIMEOUT,
    )?;
    let duration_ms = started.elapsed().as_millis();

    let mut presets: Vec<(&'static str, AnalysisOutput)> = Vec::with_capacity(3);

    if extract_meta.include_full_repo {
        let full_output = build_report_output(
            &repo_ref,
            full_options.clone(),
            analysis_key(&full_options),
            &full_ignored_dirs,
            crate::models::RepositoryAttributes::default(),
            &extract_root,
            &scanned,
            duration_ms,
        )?;
        presets.push(("full-repo", full_output));
    }

    let filtered_standard;
    let standard_languages = if extract_meta.include_full_repo {
        filtered_standard = filter_languages(&scanned, &extract_root, |rel| {
            !should_ignore(rel, &standard_ignored_dirs)
        });
        &filtered_standard
    } else {
        &scanned
    };
    let standard_output = build_report_output(
        &repo_ref,
        standard_options.clone(),
        analysis_key(&standard_options),
        &standard_ignored_dirs,
        crate::models::RepositoryAttributes::default(),
        &extract_root,
        standard_languages,
        duration_ms,
    )?;
    presets.push(("standard", standard_output));

    if let Some(attr) = attr_result {
        let production_languages = filter_languages(standard_languages, &extract_root, |rel| {
            !attr.excluded_paths.contains(rel)
        });
        let production_output = build_report_output(
            &repo_ref,
            production_options.clone(),
            analysis_key(&production_options),
            &production_ignored_dirs,
            attr.attributes,
            &extract_root,
            &production_languages,
            duration_ms,
        )?;
        presets.push(("production", production_output));
    }

    remove_extraction(temp_dir, &PENDING_REMOVAL);

    let requested_idx = presets
        .iter()
        .position(|(name, _)| *name == requested_preset)
        .ok_or_else(|| {
            AnalysisError::Failed(anyhow!("requested preset {requested_preset} was not built"))
        })?;
    let requested = presets[requested_idx].1.report.clone();
    let requested_tree = presets[requested_idx].1.tree.clone();
    Ok(MultiPresetAnalysisOutput {
        requested: AnalysisOutput {
            report: requested,
            tree: requested_tree,
        },
        presets,
    })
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
        report,
        tree: directory_tree,
    })
}

fn filter_languages(
    source: &Languages,
    extract_root: &Path,
    keep: impl Fn(&Path) -> bool,
) -> Languages {
    let keep_report = |report: &&FileReport| {
        keep(
            report
                .name
                .strip_prefix(extract_root)
                .unwrap_or(&report.name),
        )
    };
    let mut out = Languages::new();
    for (name, language) in source {
        let reports: Vec<FileReport> = language
            .reports
            .iter()
            .filter(keep_report)
            .cloned()
            .collect();
        let children: BTreeMap<String, Vec<FileReport>> = language
            .children
            .iter()
            .filter_map(|(child, reports)| {
                let kept: Vec<FileReport> = reports.iter().filter(keep_report).cloned().collect();
                (!kept.is_empty()).then(|| (child.clone(), kept))
            })
            .collect();
        if reports.is_empty() && children.is_empty() {
            continue;
        }
        let total = report_stats(&reports);
        out.insert(
            name.clone(),
            Language {
                blanks: total.blanks,
                code: total.code,
                comments: total.comments,
                reports,
                children,
                inaccurate: language.inaccurate,
            },
        );
    }
    out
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

struct PresetExtractMeta {
    include_full_repo: bool,
    skip_production: bool,
}

#[allow(clippy::too_many_arguments)]
fn extract_archive_for_presets<R: Read>(
    archive: &mut Archive<R>,
    writers: &unpack::Writers,
    destination: &Path,
    full_ignored_dirs: &[String],
    standard_ignored_dirs: &[String],
    requested_preset: &str,
    max_extracted_bytes: u64,
    max_files: usize,
) -> anyhow::Result<PresetExtractMeta> {
    let mut full_bytes = 0_u64;
    let mut full_files = 0_usize;
    let mut standard_bytes = 0_u64;
    let mut standard_files = 0_usize;
    let mut include_full_repo = true;
    let mut skip_production = false;
    let mut created_dirs: HashSet<PathBuf> = HashSet::from([destination.to_path_buf()]);

    for entry in archive.entries()? {
        let mut entry = entry?;
        let path = entry.path()?.into_owned();
        let stripped = strip_archive_root(&path)
            .map(utf8_path)
            .ok_or_else(|| anyhow!("invalid archive path"))?;

        if stripped.as_os_str().is_empty() || should_ignore(&stripped, full_ignored_dirs) {
            continue;
        }
        let in_standard = !should_ignore(&stripped, standard_ignored_dirs);
        if !include_full_repo && !in_standard {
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

        let size = entry.header().size()?;
        if size > MAX_SINGLE_FILE_BYTES {
            if in_standard
                && stripped
                    .file_name()
                    .is_some_and(|name| name == ".gitattributes")
            {
                if requested_preset == "production" {
                    return Err(anyhow!("repository attribute declarations are too large"));
                }
                skip_production = true;
            }
            continue;
        }

        if include_full_repo {
            let next_full_bytes = full_bytes.saturating_add(size);
            let next_full_files = full_files + 1;
            if next_full_bytes > max_extracted_bytes || next_full_files > max_files {
                if requested_preset == "full-repo" {
                    return if next_full_bytes > max_extracted_bytes {
                        Err(anyhow!("repository is too large after extraction"))
                    } else {
                        Err(anyhow!("repository has too many files"))
                    };
                }
                include_full_repo = false;
                if !in_standard {
                    continue;
                }
            } else {
                full_bytes = next_full_bytes;
                full_files = next_full_files;
            }
        }

        if in_standard {
            standard_bytes = standard_bytes.saturating_add(size);
            standard_files += 1;
            if standard_bytes > max_extracted_bytes {
                return Err(anyhow!("repository is too large after extraction"));
            }
            if standard_files > max_files {
                return Err(anyhow!("repository has too many files"));
            }
        }

        if is_uncountable_asset(&stripped) {
            continue;
        }

        if let Some(parent) = out_path.parent() {
            ensure_dir(parent, &mut created_dirs)?;
        }
        writers.unpack(&mut entry, out_path)?;
    }

    Ok(PresetExtractMeta {
        include_full_repo,
        skip_production,
    })
}

fn extract_archive<R: Read>(
    archive: &mut Archive<R>,
    writers: &unpack::Writers,
    destination: &Path,
    ignored_dirs: &[String],
    respect_gitattributes: bool,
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

    fn build_test_tarball(files: &[(&str, &str)]) -> Vec<u8> {
        let encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        let mut builder = tar::Builder::new(encoder);
        for (path, content) in files {
            let bytes = content.as_bytes();
            let mut header = tar::Header::new_gnu();
            header.set_size(bytes.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            builder
                .append_data(&mut header, format!("repo-sha/{path}"), bytes)
                .unwrap();
        }
        let encoder = builder.into_inner().unwrap();
        encoder.finish().unwrap()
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

        let output = super::analyze_presets_blocking_with_tree(super::AnalysisInput {
            repo_ref: test_repo_ref(),
            archive: Box::new(std::io::Cursor::new(archive)),
            options: AnalysisOptions::production(),
            analysis_key: analysis_key(&AnalysisOptions::production()),
        })
        .unwrap();
        let files: Vec<usize> = output
            .presets
            .iter()
            .map(|(_, preset)| preset.report.total.files)
            .collect();
        // full-repo, standard, and production without the generated file, which
        // a `.gitattributes` glob still matches.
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
    fn single_pass_presets_match_single_mode_exactly() {
        let archive = build_test_tarball(&[
            ("src/main.rs", "fn main() {\n    println!(\"hi\");\n}\n"),
            (
                "src/index.html",
                "<html>\n<style>body { color: red; }</style>\n<script>const x = 1;</script>\n</html>\n",
            ),
            ("src/gen.rs", "// generated\npub fn g() {}\n"),
            ("src/vendor_lib.js", "export const v = 1;\n"),
            ("README.md", "# Title\n\nSome docs.\n"),
            ("config.json", "{\n  \"a\": 1\n}\n"),
            ("docs/guide.md", "# Guide\n\nMore docs.\n"),
            ("docs/snippet.rs", "fn doc_example() {}\n"),
            ("tests/app_test.rs", "#[test]\nfn ok() {}\n"),
            ("generated/api.ts", "export type T = string;\n"),
            (
                ".gitattributes",
                "src/gen.rs linguist-generated\nsrc/vendor_lib.js linguist-vendored\n",
            ),
        ]);

        let multi = super::analyze_presets_blocking_with_tree(super::AnalysisInput {
            repo_ref: test_repo_ref(),
            archive: Box::new(std::io::Cursor::new(archive.clone())),
            options: AnalysisOptions::canonical(),
            analysis_key: analysis_key(&AnalysisOptions::canonical()),
        })
        .unwrap();

        assert_eq!(multi.presets.len(), 3);

        for (preset_name, preset_options) in AnalysisOptions::named_presets() {
            let single = super::analyze_blocking_with_tree(super::AnalysisInput {
                repo_ref: test_repo_ref(),
                archive: Box::new(std::io::Cursor::new(archive.clone())),
                options: preset_options.clone(),
                analysis_key: analysis_key(&preset_options),
            })
            .unwrap();
            let (_, got) = multi
                .presets
                .iter()
                .find(|(name, _)| *name == preset_name)
                .expect("missing preset output");

            assert_eq!(got.report.id, single.report.id, "{preset_name} id");
            assert_eq!(
                got.report.analysis_key, single.report.analysis_key,
                "{preset_name} key"
            );
            assert_eq!(got.report.total, single.report.total, "{preset_name} total");
            assert_eq!(
                serde_json::to_value(&got.report.languages).unwrap(),
                serde_json::to_value(&single.report.languages).unwrap(),
                "{preset_name} languages"
            );
            assert_eq!(
                serde_json::to_value(&got.report.counting_policy).unwrap(),
                serde_json::to_value(&single.report.counting_policy).unwrap(),
                "{preset_name} policy"
            );
            assert_eq!(got.tree, single.tree, "{preset_name} tree");
        }
    }

    #[test]
    fn single_pass_presets_fall_back_when_full_repo_hits_file_limit() {
        let archive = build_test_tarball(&[
            ("src/main.rs", "fn main() {}\n"),
            ("docs/a.md", "# A\n"),
            ("docs/b.md", "# B\n"),
            ("tests/t.rs", "fn t() {}\n"),
        ]);
        // Only 1 file fits in `standard` + 1 in `docs` -> cap at 2 files:
        // full-repo needs 4 files (exceeds), standard needs 1 file (fits).
        let multi = super::analyze_presets_blocking_with_limits(
            super::AnalysisInput {
                repo_ref: test_repo_ref(),
                archive: Box::new(std::io::Cursor::new(archive.clone())),
                options: AnalysisOptions::canonical(),
                analysis_key: analysis_key(&AnalysisOptions::canonical()),
            },
            super::MAX_ARCHIVE_BYTES,
            super::MAX_EXTRACTED_BYTES,
            2,
        )
        .unwrap();
        let names: Vec<&str> = multi.presets.iter().map(|(n, _)| *n).collect();
        assert!(!names.contains(&"full-repo"));
        assert!(names.contains(&"standard"));
        assert!(names.contains(&"production"));
        let single_std = super::analyze_blocking_with_tree(super::AnalysisInput {
            repo_ref: test_repo_ref(),
            archive: Box::new(std::io::Cursor::new(archive)),
            options: AnalysisOptions::canonical(),
            analysis_key: analysis_key(&AnalysisOptions::canonical()),
        })
        .unwrap();
        assert_eq!(multi.requested.report.id, single_std.report.id);
        assert_eq!(multi.requested.report.total, single_std.report.total);
    }
}
