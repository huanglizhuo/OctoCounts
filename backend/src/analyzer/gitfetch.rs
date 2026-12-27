//! Races the codeload tarball against a smart-HTTP (protocol v2) fetch of only
//! the files the standard report counts: one request for the commit and its
//! trees, one for any `.gitattributes`, then the blobs in parallel.
//!
//! Anything odd before taking over declines and leaves the tarball running;
//! after it, the caller reruns the job on the tarball alone.

use std::{
    collections::{HashMap, HashSet},
    ffi::OsStr,
    fs,
    io::{self, BufRead, BufReader, Read},
    os::unix::ffi::OsStrExt,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
        mpsc::{channel, RecvTimeoutError},
        Arc, Mutex, MutexGuard,
    },
    thread,
    time::{Duration, Instant},
};

use anyhow::{anyhow, bail, ensure, Context};
use aws_lc_rs::digest;
use flate2::bufread::ZlibDecoder;
use tempfile::TempDir;
use tokio::runtime::Handle;
use tokio_util::sync::CancellationToken;

use super::{
    ensure_dir, is_uncountable_asset,
    pack::Pack,
    remove_extraction, should_ignore,
    snapshot::{is_hidden, is_ignore_file, Entry, Extraction, Snapshot},
    utf8_name, AnalysisError, MAX_EXTRACTED_BYTES, MAX_FILES, MAX_SINGLE_FILE_BYTES,
    PENDING_REMOVAL,
};
use crate::{
    bandwidth::{Credit, MeteredReader, Policy},
    github::{GitHubClient, GitHubError},
    models::{AnalysisOptions, RepoRef},
};

/// Most tarballs are done, or nearly, by then; those never cost a request.
const DELAY: Duration = Duration::from_millis(400);
pub(super) const WORKERS: usize = 16;
/// More shards than workers, so one slow response does not hold up the rest.
const SHARDS: usize = 48;
/// A shard running this long may be asked for a second time: a single response
/// sometimes crawls, and everything waits for it.
const HEDGE_AFTER: Duration = Duration::from_secs(1);
/// Duplicates go to the tail only: none while more shards than this are
/// unfinished, which also caps how many run at once. Earlier ones only add load.
const HEDGES: usize = 4;
/// A duplicate is held in memory; a larger one is given up.
const HEDGE_BYTES: u64 = 16 * 1024 * 1024;
/// The commit and its trees are the only objects held in memory together.
const MAX_LISTING_BYTES: usize = 256 * 1024 * 1024;
const MAX_ENTRIES: usize = 1_000_000;
const MAX_DEPTH: usize = 256;
/// Taking over costs a second download, so it has to save at least this much.
const MIN_GAIN: Duration = Duration::from_secs(2);
/// A blob request silent this long, before its headers or within its body, is
/// given up and sent again.
const STALL: Duration = Duration::from_secs(4);
const RETRIES: usize = 2;
/// With a snapshot most fetches are of a few files; not one request for each.
const MIN_SHARD: usize = 16;
/// Attributes that make the tarball differ from the blobs.
const REWRITES: [&str; 4] = [
    "export-ignore",
    "export-subst",
    "working-tree-encoding",
    "ident",
];
/// Windows-only files, where CRLF endings do not change the counts.
const CRLF_SAFE: [&str; 10] = [
    ".bat", ".cmd", ".ps1", ".sln", ".txt", ".rc", ".props", ".targets", ".vcxproj", ".csproj",
];

const COMMIT: u8 = 1;
const TREE: u8 = 2;
const BLOB: u8 = 3;

pub(super) type Oid = [u8; 20];

/// The attribute by which a `.gitattributes` could move the counts. Of the line
/// ending settings only `eol=crlf` changes a Linux archive, and CRLF changes
/// the counts of Markdown and Rust only; any pattern that might match those, or
/// that cannot be told (macro, quoted), declines.
fn rewrite(attributes: &str) -> Option<&'static str> {
    if let Some(word) = REWRITES.iter().find(|word| attributes.contains(**word)) {
        return Some(word);
    }
    attributes.lines().find_map(|line| {
        let mut tokens = line.split_whitespace();
        let pattern = tokens.next()?.to_lowercase();
        let safe = !pattern.starts_with(['"', '['])
            && CRLF_SAFE.iter().any(|suffix| pattern.ends_with(suffix));
        (!pattern.starts_with('#') && !safe && tokens.any(|token| token == "eol=crlf"))
            .then_some("eol=crlf")
    })
}

/// How much longer the tarball should take, at its pace so far. `None`: it has
/// passed nothing, so there is no telling.
fn remaining(elapsed: Duration, passed: usize, listed: usize) -> Option<Duration> {
    (passed > 0).then(|| elapsed.mul_f64(listed.saturating_sub(passed) as f64 / passed as f64))
}

/// A tarball half way through, or nearly done, is left to finish.
fn worth_taking_over(elapsed: Duration, passed: usize, listed: usize) -> bool {
    passed.saturating_mul(2) < listed
        && remaining(elapsed, passed, listed).is_none_or(|left| left > MIN_GAIN)
}

/// With a snapshot, a file that need not be fetched costs the tarball time and
/// the fetch none, so it is enough that fetching the rest is clearly less work.
fn few_missing(missing: usize, passed: usize, listed: usize) -> bool {
    missing == 0 || missing.saturating_mul(2) < listed.saturating_sub(passed)
}

/// What the log says about one attempt.
#[derive(Default)]
struct Attempt {
    took_over: bool,
    files: usize,
    /// Files the snapshot spared fetching; `files` are the rest.
    hits: usize,
    passed: usize,
    listed: usize,
    remaining_ms: Option<u64>,
    listing_ms: u64,
    blobs_ms: u64,
    shard_p50_ms: u64,
    shard_max_ms: u64,
    shard_max_bytes: u64,
    wait_ms: u64,
    work_ms: u64,
    hedges: usize,
    hedges_won: usize,
    hedge_bytes: u64,
}

pub struct Takeover {
    github: GitHubClient,
    runtime: Handle,
    url: String,
    sha: Oid,
    policy: Arc<Policy>,
    kind: &'static str,
    /// Cancels the tarball download, even under a blocked read.
    tarball: CancellationToken,
    /// The job's "refused credit" flag, set only by a failure after take-over.
    denied: Arc<AtomicBool>,
    delay: Duration,
    hedge_after: Duration,
    stall: Duration,
    /// The repository's stored snapshot, still encoded.
    snapshot: Option<Arc<[u8]>>,
}

/// What the requests of one attempt share.
struct Fetch {
    /// When the race, and so the tarball, started.
    started: Instant,
    /// Ends every request, even one blocked in a read.
    stop: CancellationToken,
    downloaded: AtomicU64,
    max_archive_bytes: u64,
    oversized: AtomicBool,
    refused: Arc<AtomicBool>,
    extracted: AtomicU64,
    /// One for the whole attempt, reserved by its first request.
    credit: Mutex<Option<Arc<Mutex<Credit>>>>,
}

impl Fetch {
    fn new(max_archive_bytes: u64) -> Self {
        Self {
            started: Instant::now(),
            stop: CancellationToken::new(),
            downloaded: AtomicU64::new(0),
            max_archive_bytes,
            oversized: AtomicBool::new(false),
            refused: Arc::default(),
            extracted: AtomicU64::new(0),
            credit: Mutex::new(None),
        }
    }
}

impl Takeover {
    /// `None` for anything but a SHA-1 commit. Call from inside the runtime.
    pub fn github(
        github: GitHubClient,
        repo_ref: &RepoRef,
        policy: Arc<Policy>,
        kind: &'static str,
        denied: Arc<AtomicBool>,
        tarball: CancellationToken,
        snapshot: Option<Arc<[u8]>>,
    ) -> Option<Self> {
        Some(Self {
            github,
            runtime: Handle::current(),
            url: format!(
                "https://github.com/{}/{}/git-upload-pack",
                urlencoding::encode(&repo_ref.owner),
                urlencoding::encode(&repo_ref.repo)
            ),
            sha: parse_oid(repo_ref.commit_sha.as_bytes())?,
            policy,
            kind,
            denied,
            tarball,
            // Listing is what finds out how little there is to fetch.
            delay: if snapshot.is_some() {
                Duration::ZERO
            } else {
                DELAY
            },
            hedge_after: HEDGE_AFTER,
            stall: STALL,
            snapshot,
        })
    }

    /// Runs `tarball`, which counts the files it passes and fails promptly once
    /// its token is cancelled, beside the fetch. Returns the directory to count.
    pub(super) fn race(
        self,
        ignored_dirs: &[String],
        max_archive_bytes: u64,
        packs: bool,
        tarball: impl FnOnce(&CancellationToken, &AtomicUsize) -> Result<Extraction, AnalysisError>,
    ) -> Result<Extraction, AnalysisError> {
        let passed = AtomicUsize::new(0);
        let fetch = Fetch::new(max_archive_bytes);
        thread::scope(|scope| {
            let (finished, tarball_finished) = channel::<()>();
            let (this, fetch_ref, passed_ref) = (&self, &fetch, &passed);
            let fetcher = scope.spawn(move || {
                (tarball_finished.recv_timeout(this.delay) == Err(RecvTimeoutError::Timeout))
                    .then(|| this.attempt(fetch_ref, ignored_dirs, packs, passed_ref))
            });
            let from_tarball = tarball(&self.tarball, &passed);
            drop(finished);
            let cancelled = from_tarball.is_err() && self.tarball.is_cancelled();
            if !cancelled {
                fetch.stop.cancel();
            }
            let fetched = fetcher
                .join()
                .map_err(|_| anyhow!("the fetch thread panicked"))?;
            match fetched {
                Some(Ok(Some(temp))) if cancelled => Ok(temp),
                Some(Err(error)) if cancelled => Err(error),
                other => {
                    if let Some(Ok(Some(unused))) = other {
                        remove_extraction(unused.temp, &PENDING_REMOVAL);
                    }
                    from_tarball
                }
            }
        })
    }

    /// `Ok(None)` is a decline.
    fn attempt(
        &self,
        fetch: &Fetch,
        ignored_dirs: &[String],
        packs: bool,
        passed: &AtomicUsize,
    ) -> Result<Option<Extraction>, AnalysisError> {
        let started = Instant::now();
        let mut log = Attempt::default();
        let result = self.fetch(fetch, ignored_dirs, packs, passed, &mut log);
        tracing::info!(
            url = %self.url,
            outcome = if log.took_over { "took over" } else { "declined" },
            reason = result.as_ref().err().map(tracing::field::display),
            files = log.files,
            hits = log.hits,
            passed = log.passed,
            listed = log.listed,
            remaining_ms = log.remaining_ms,
            listing_ms = log.listing_ms,
            blobs_ms = log.blobs_ms,
            shard_p50_ms = log.shard_p50_ms,
            shard_max_ms = log.shard_max_ms,
            shard_max_bytes = log.shard_max_bytes,
            wait_ms = log.wait_ms,
            work_ms = log.work_ms,
            hedges = log.hedges,
            hedges_won = log.hedges_won,
            hedge_bytes = log.hedge_bytes,
            bytes = fetch.downloaded.load(Ordering::Relaxed),
            elapsed_ms = started.elapsed().as_millis() as u64,
            "parallel fetch attempt"
        );
        match result {
            Ok(extraction) => Ok(Some(extraction)),
            Err(_) if !log.took_over => Ok(None),
            Err(_) if fetch.oversized.load(Ordering::Relaxed) => {
                Err(AnalysisError::ArchiveTooLarge)
            }
            Err(error) => {
                if fetch.refused.load(Ordering::Relaxed) {
                    self.denied.store(true, Ordering::Relaxed);
                }
                Err(AnalysisError::FetchFailed(error))
            }
        }
    }

    fn fetch(
        &self,
        fetch: &Fetch,
        ignored_dirs: &[String],
        packs: bool,
        passed: &AtomicUsize,
        log: &mut Attempt,
    ) -> anyhow::Result<Extraction> {
        let started = Instant::now();
        let temp = TempDir::new().context("failed to create temp directory")?;
        let root = temp.path().join("repo");
        fs::create_dir(&root).context("failed to create the extraction directory")?;

        let listed = {
            let mut objects = Objects::default();
            let token = fetch.stop.child_token();
            let mut meter = Meter::default();
            let mut response = self.request(
                fetch,
                &[self.sha],
                &["deepen 1", "filter blob:none"],
                &token,
                &mut meter,
            )?;
            read_pack(&mut response, &mut objects, MAX_ENTRIES)?;
            list(&objects.map, self.sha, ignored_dirs)?
        };
        ensure!(listed.len() <= MAX_FILES, "repository has too many files");

        let name_is = |path: &Path, name: &str| path.file_name() == Some(OsStr::new(name));
        let attributes: Vec<_> = listed
            .iter()
            .filter(|(path, _)| name_is(path, ".gitattributes"))
            .cloned()
            .collect();
        if !attributes.is_empty() {
            let token = fetch.stop.child_token();
            let group = group(&attributes);
            self.fetch_files(fetch, &group, &root, None, &token, &mut Meter::default())
                .0?;
            for (path, _) in &attributes {
                let bytes =
                    fs::read(root.join(path)).context("attribute declarations are too large")?;
                let text = String::from_utf8_lossy(&bytes);
                if let Some(word) = rewrite(&text) {
                    bail!("codeload would rewrite file contents ({word})");
                }
            }
        }

        log.listing_ms = started.elapsed().as_millis() as u64;

        // The counter skips hidden files unless an ignore file brings them back.
        let hidden_may_count = listed.iter().any(|(path, _)| is_ignore_file(path));
        // `.gitattributes` rules are reported over hidden files too.
        let hidden_matter = hidden_may_count || !attributes.is_empty();
        let mut selected: Vec<_> = listed
            .iter()
            .filter(|(path, _)| {
                !is_uncountable_asset(path)
                    && !name_is(path, ".gitattributes")
                    && (hidden_matter || !is_hidden(path))
            })
            .cloned()
            .collect();

        // An ignore file makes what is counted depend on more than each file.
        let snapshot = self
            .snapshot
            .as_deref()
            .filter(|_| !hidden_may_count)
            .and_then(Snapshot::decode);
        let mut known = Vec::new();
        if let Some(snapshot) = &snapshot {
            let paths: Vec<_> = selected.iter().map(|(path, _)| path.clone()).collect();
            let excluded = crate::attributes::collect_exclusions(
                &root,
                &AnalysisOptions::canonical(),
                &[],
                &paths,
            )?
            .excluded_paths;
            selected.retain(|(path, oid)| {
                let counted = !excluded.contains(path) && !is_hidden(path);
                match snapshot.get(path, oid) {
                    Some(entry) if !(counted && matches!(entry, Entry::Uncounted)) => {
                        known.push((path.clone(), *oid, entry.clone()));
                        false
                    }
                    // Never counted, so only unknown ones are fetched, to
                    // learn whether they are small enough to extract.
                    _ => true,
                }
            });
        }
        log.files = selected.len();
        log.hits = known.len();

        // Decided once.
        let elapsed = fetch.started.elapsed();
        log.passed = passed.load(Ordering::Relaxed);
        log.listed = listed.len();
        log.remaining_ms =
            remaining(elapsed, log.passed, log.listed).map(|left| left.as_millis() as u64);
        let worth = match snapshot {
            Some(_) => few_missing(selected.len(), log.passed, log.listed),
            None => worth_taking_over(elapsed, log.passed, log.listed),
        };
        ensure!(worth, "the tarball is half done or nearly there");
        ensure!(!fetch.stop.is_cancelled(), "the tarball finished");
        log.took_over = true;
        self.tarball.cancel();

        let unique = group(&selected);
        let smallest = if snapshot.is_some() { MIN_SHARD } else { 1 };
        let shards: Vec<_> = unique
            .chunks(unique.len().div_ceil(SHARDS).max(smallest))
            .collect();
        // With an ignore file only the walk of the files themselves will do.
        let pack = (packs && !hidden_may_count)
            .then(|| Pack::create(temp.path()))
            .transpose()
            .context("failed to create the pack file")?;
        let blobs = Blobs::new(self, fetch, &root, pack.as_ref(), shards);
        let taken_over = Instant::now();
        thread::scope(|scope| {
            for _ in 0..WORKERS.min(blobs.shards.len() * 2) {
                scope.spawn(|| blobs.work());
            }
        });
        log.blobs_ms = taken_over.elapsed().as_millis() as u64;
        blobs.report(log);
        if let Some(error) = lock(&blobs.failed).take() {
            return Err(error);
        }
        ensure!(!fetch.stop.is_cancelled(), "stopped");
        // Only the written ones: a file over the size limit was skipped.
        let oids = listed
            .into_iter()
            .map(|(path, oid)| (root.join(path), oid))
            .filter(|(path, _)| {
                pack.as_ref().is_some_and(|pack| pack.contains(path)) || path.is_file()
            })
            .collect();
        Ok(Extraction {
            temp,
            oids,
            known,
            pack,
        })
    }

    /// One response holding exactly these blobs, written to their paths. Also
    /// returns the bytes written, which count against the extraction limit.
    fn fetch_files(
        &self,
        fetch: &Fetch,
        shard: &[(Oid, Vec<PathBuf>)],
        root: &Path,
        pack: Option<&Pack>,
        cancel: &CancellationToken,
        meter: &mut Meter,
    ) -> (anyhow::Result<()>, u64) {
        let mut retries = 0;
        loop {
            meter.broken = false;
            let (result, written) = match self.request(fetch, &wants(shard), &[], cancel, meter) {
                Ok(response) => write_files(fetch, shard, root, pack, response),
                Err(error) => (Err(error), 0),
            };
            // Only a connection that stalled or dropped is worth asking again:
            // a refusal or a bad answer would only come back.
            if result.is_ok()
                || !meter.broken
                || retries == RETRIES
                || cancel.is_cancelled()
                || fetch.refused.load(Ordering::Relaxed)
            {
                return (result, written);
            }
            retries += 1;
            // The next answer writes these files again.
            fetch.extracted.fetch_sub(written, Ordering::Relaxed);
        }
    }

    /// Sends one request. The reader it returns is metered against `credit`.
    #[allow(clippy::too_many_arguments)]
    fn open<'a>(
        &self,
        body: Vec<u8>,
        max_bytes: u64,
        cancel: &CancellationToken,
        credit: Option<Arc<Mutex<Credit>>>,
        denied: Arc<AtomicBool>,
        stall: Option<Duration>,
        meter: &'a mut Meter,
    ) -> anyhow::Result<Timed<'a>> {
        let sent = Instant::now();
        let response = self.runtime.block_on(
            self.github
                .upload_pack(&self.url, body, max_bytes, cancel, stall),
        );
        meter.wait += sent.elapsed();
        // No answer at all, as opposed to one that says no.
        meter.broken = match &response {
            Err(GitHubError::UpstreamUnavailable) => true,
            Err(GitHubError::Request(error)) => error.status().is_none(),
            _ => false,
        };
        let response = response?.context("stopped")?;
        let inner: Box<dyn Read + Send> = match credit {
            Some(credit) => Box::new(MeteredReader {
                archive: response,
                credit,
                denied,
            }),
            None => response,
        };
        Ok(Timed { inner, sent, meter })
    }

    fn credit(&self, fetch: &Fetch) -> io::Result<Option<Arc<Mutex<Credit>>>> {
        let mut shared = lock(&fetch.credit);
        if shared.is_none() {
            let reserved = self.policy.reserve(self.kind)?;
            *shared = reserved.map(|credit| Arc::new(Mutex::new(credit)));
        }
        Ok(shared.clone())
    }

    /// The whole response for `shard`, in memory, touching no files and none of
    /// the fetch's limits: a duplicate that fails for any reason is just dropped.
    fn duplicate(
        &self,
        fetch: &Fetch,
        shard: &[(Oid, Vec<PathBuf>)],
        cancel: &CancellationToken,
        meter: &mut Meter,
    ) -> anyhow::Result<Vec<u8>> {
        let credit = self.credit(fetch)?;
        let body = request_body(&wants(shard), &[]);
        let mut buffer = Vec::new();
        let stall = Some(self.stall);
        self.open(
            body,
            HEDGE_BYTES,
            cancel,
            credit,
            Arc::default(),
            stall,
            meter,
        )?
        .take(HEDGE_BYTES + 1)
        .read_to_end(&mut buffer)?;
        ensure!(buffer.len() as u64 <= HEDGE_BYTES, "too large to hold");
        // Cut off, or an error inside the stream: not a download.
        io::copy(&mut Sideband::open(&buffer[..])?, &mut io::sink())?;
        Ok(buffer)
    }

    fn request<'a>(
        &self,
        fetch: &'a Fetch,
        wants: &[Oid],
        arguments: &[&str],
        cancel: &CancellationToken,
        meter: &'a mut Meter,
    ) -> anyhow::Result<Sideband<BufReader<Watched<'a>>>> {
        ensure!(!fetch.stop.is_cancelled(), "stopped");
        // No request goes out without credit.
        let credit = self
            .credit(fetch)
            .inspect_err(|_| fetch.refused.store(true, Ordering::Relaxed))?;
        let inner = self.open(
            request_body(wants, arguments),
            fetch.max_archive_bytes,
            cancel,
            credit,
            fetch.refused.clone(),
            // The listing, the request with arguments, keeps the client's limits.
            arguments.is_empty().then_some(self.stall),
            meter,
        )?;
        Sideband::open(BufReader::new(Watched { inner, fetch }))
    }
}

fn wants(shard: &[(Oid, Vec<PathBuf>)]) -> Vec<Oid> {
    shard.iter().map(|(oid, _)| *oid).collect()
}

/// Parses a response to [`wants`] into files under `root`, or into `pack`.
fn write_files(
    fetch: &Fetch,
    shard: &[(Oid, Vec<PathBuf>)],
    root: &Path,
    pack: Option<&Pack>,
    mut response: impl BufRead,
) -> (anyhow::Result<()>, u64) {
    let mut sink = Files {
        root,
        pack,
        wanted: shard
            .iter()
            .map(|(oid, paths)| (*oid, &paths[..]))
            .collect(),
        seen: HashSet::new(),
        dirs: HashSet::from([root.to_path_buf()]),
        extracted: &fetch.extracted,
        written: 0,
    };
    let result = read_pack(&mut response, &mut sink, shard.len()).and_then(|_| {
        ensure!(
            sink.seen.len() == sink.wanted.len(),
            "objects missing from the pack"
        );
        Ok(())
    });
    (result, sink.written)
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// What one request cost.
#[derive(Clone, Copy, Default)]
struct Meter {
    /// The connection failed, rather than the answer on it.
    broken: bool,
    /// Time blocked on the network: the headers, then each read.
    wait: Duration,
    first_byte: Option<Duration>,
    bytes: u64,
}

struct Timed<'a> {
    inner: Box<dyn Read + Send>,
    sent: Instant,
    meter: &'a mut Meter,
}

impl Read for Timed<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let asked = Instant::now();
        let read = self.inner.read(buf);
        self.meter.wait += asked.elapsed();
        self.meter.broken |= read.is_err();
        let read = read?;
        self.meter
            .first_byte
            .get_or_insert_with(|| self.sent.elapsed());
        self.meter.bytes += read as u64;
        Ok(read)
    }
}

/// One shard, as the workers see it.
struct State {
    started: Option<Instant>,
    /// Cancelled by the duplicate that is about to replace it.
    primary: CancellationToken,
    /// Cancelled when the primary finishes.
    hedge: CancellationToken,
    hedged: bool,
    done: bool,
    /// The primary's.
    meter: Meter,
    total: Duration,
    bytes: u64,
}

/// Stops the fetch if a worker panics: the others wait for its shard.
struct StopOnPanic<'a>(&'a CancellationToken);

impl Drop for StopOnPanic<'_> {
    fn drop(&mut self) {
        if thread::panicking() {
            self.0.cancel();
        }
    }
}

/// The blob requests: each shard once, and the last slow ones once more.
struct Blobs<'a> {
    takeover: &'a Takeover,
    fetch: &'a Fetch,
    root: &'a Path,
    pack: Option<&'a Pack>,
    shards: Vec<&'a [(Oid, Vec<PathBuf>)]>,
    /// Held by whoever writes a shard's files. A delta base is read back from
    /// where it was written, so there must never be two writers.
    files: Vec<Mutex<()>>,
    states: Mutex<Vec<State>>,
    next: AtomicUsize,
    failed: Mutex<Option<anyhow::Error>>,
    hedges: AtomicUsize,
    hedges_won: AtomicUsize,
    hedge_bytes: AtomicU64,
}

impl<'a> Blobs<'a> {
    fn new(
        takeover: &'a Takeover,
        fetch: &'a Fetch,
        root: &'a Path,
        pack: Option<&'a Pack>,
        shards: Vec<&'a [(Oid, Vec<PathBuf>)]>,
    ) -> Self {
        let states = shards
            .iter()
            .map(|_| State {
                started: None,
                primary: fetch.stop.child_token(),
                hedge: fetch.stop.child_token(),
                hedged: false,
                done: false,
                meter: Meter::default(),
                total: Duration::ZERO,
                bytes: 0,
            })
            .collect();
        Self {
            takeover,
            fetch,
            root,
            pack,
            files: shards.iter().map(|_| Mutex::default()).collect(),
            states: Mutex::new(states),
            shards,
            next: AtomicUsize::new(0),
            failed: Mutex::default(),
            hedges: AtomicUsize::new(0),
            hedges_won: AtomicUsize::new(0),
            hedge_bytes: AtomicU64::new(0),
        }
    }

    fn work(&self) {
        let _guard = StopOnPanic(&self.fetch.stop);
        while !self.fetch.stop.is_cancelled() {
            let next = self.next.fetch_add(1, Ordering::Relaxed);
            if next < self.shards.len() {
                self.primary(next);
            } else if let Some(slow) = self.pick() {
                self.hedge(slow);
            } else if lock(&self.states).iter().all(|state| state.done) {
                break;
            } else {
                thread::sleep(Duration::from_millis(20));
            }
        }
    }

    /// The longest running shard that is due a duplicate.
    fn pick(&self) -> Option<usize> {
        let mut states = lock(&self.states);
        if states.iter().filter(|state| !state.done).count() > HEDGES {
            return None;
        }
        let (_, index) = states
            .iter()
            .enumerate()
            .filter(|(_, state)| !state.done && !state.hedged)
            .filter_map(|(index, state)| Some((state.started?, index)))
            .filter(|(started, _)| started.elapsed() >= self.takeover.hedge_after)
            .min()?;
        states[index].hedged = true;
        self.hedges.fetch_add(1, Ordering::Relaxed);
        Some(index)
    }

    fn primary(&self, index: usize) {
        let _files = lock(&self.files[index]);
        let cancel = {
            let state = &mut lock(&self.states)[index];
            state.started = Some(Instant::now());
            state.primary.clone()
        };
        let mut meter = Meter::default();
        let shard = self.shards[index];
        let (result, written) = self
            .takeover
            .fetch_files(self.fetch, shard, self.root, self.pack, &cancel, &mut meter);
        let mut states = lock(&self.states);
        states[index].meter = meter;
        match result {
            Ok(()) => self.finish(index, &mut states[index], meter.bytes),
            // Its duplicate has all of it, and will write these files again.
            Err(_) if cancel.is_cancelled() && !self.fetch.stop.is_cancelled() => {
                self.fetch.extracted.fetch_sub(written, Ordering::Relaxed);
            }
            Err(error) => self.fail(error),
        }
    }

    fn hedge(&self, index: usize) {
        let (cancel, primary) = {
            let state = &lock(&self.states)[index];
            (state.hedge.clone(), state.primary.clone())
        };
        let shard = self.shards[index];
        let mut meter = Meter::default();
        let buffer = self
            .takeover
            .duplicate(self.fetch, shard, &cancel, &mut meter);
        self.hedge_bytes.fetch_add(meter.bytes, Ordering::Relaxed);
        let Ok(buffer) = buffer else { return };
        if cancel.is_cancelled() {
            return;
        }
        primary.cancel();
        let _files = lock(&self.files[index]);
        if lock(&self.states)[index].done || self.fetch.stop.is_cancelled() {
            return;
        }
        let (result, _) = match Sideband::open(&buffer[..]) {
            Ok(response) => write_files(self.fetch, shard, self.root, self.pack, response),
            Err(error) => (Err(error), 0),
        };
        match result {
            Ok(()) => {
                self.hedges_won.fetch_add(1, Ordering::Relaxed);
                self.finish(index, &mut lock(&self.states)[index], meter.bytes);
            }
            Err(error) => self.fail(error),
        }
    }

    fn finish(&self, index: usize, state: &mut State, bytes: u64) {
        state.done = true;
        state.hedge.cancel();
        state.total = state.started.map_or(Duration::ZERO, |at| at.elapsed());
        state.bytes = bytes;
        tracing::debug!(
            files = self.shards[index].len(),
            bytes,
            first_byte_ms = state.meter.first_byte.map(|at| at.as_millis() as u64),
            wait_ms = state.meter.wait.as_millis() as u64,
            total_ms = state.total.as_millis() as u64,
            hedged = state.hedged,
            "parallel fetch shard"
        );
    }

    /// The first error is the one reported; the rest follow from stopping.
    fn fail(&self, error: anyhow::Error) {
        lock(&self.failed).get_or_insert(error);
        self.fetch.stop.cancel();
    }

    fn report(&self, log: &mut Attempt) {
        let states = lock(&self.states);
        let mut done: Vec<_> = states.iter().filter(|state| state.done).collect();
        done.sort_by_key(|state| state.total);
        let millis = |time: Duration| time.as_millis() as u64;
        if let Some(slowest) = done.last() {
            log.shard_p50_ms = millis(done[done.len() / 2].total);
            log.shard_max_ms = millis(slowest.total);
            log.shard_max_bytes = slowest.bytes;
        }
        log.wait_ms = millis(done.iter().map(|state| state.meter.wait).sum());
        log.work_ms = millis(
            done.iter()
                .map(|state| state.total.saturating_sub(state.meter.wait))
                .sum(),
        );
        log.hedges = self.hedges.load(Ordering::Relaxed);
        log.hedges_won = self.hedges_won.load(Ordering::Relaxed);
        log.hedge_bytes = self.hedge_bytes.load(Ordering::Relaxed);
    }
}

/// Stops on the flag and enforces the size limit over all responses together.
struct Watched<'a> {
    inner: Timed<'a>,
    fetch: &'a Fetch,
}

impl Read for Watched<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.fetch.stop.is_cancelled() {
            return Err(io::Error::other("fetch stopped"));
        }
        let read = self.inner.read(buf)?;
        let before = self
            .fetch
            .downloaded
            .fetch_add(read as u64, Ordering::Relaxed);
        if before + read as u64 > self.fetch.max_archive_bytes {
            self.fetch.oversized.store(true, Ordering::Relaxed);
            return Err(io::Error::other("repository archive is too large"));
        }
        Ok(read)
    }
}

fn pkt(out: &mut Vec<u8>, line: &str) {
    out.extend_from_slice(format!("{:04x}{line}\n", line.len() + 5).as_bytes());
}

fn request_body(wants: &[Oid], arguments: &[&str]) -> Vec<u8> {
    let mut body = Vec::new();
    pkt(&mut body, "command=fetch");
    pkt(&mut body, "object-format=sha1");
    body.extend_from_slice(b"0001");
    pkt(&mut body, "no-progress");
    pkt(&mut body, "ofs-delta");
    for oid in wants {
        let hex: String = oid.iter().map(|byte| format!("{byte:02x}")).collect();
        pkt(&mut body, &format!("want {hex}"));
    }
    for argument in arguments {
        pkt(&mut body, argument);
    }
    pkt(&mut body, "done");
    body.extend_from_slice(b"0000");
    body
}

/// The pack inside a fetch response: pkt-lines, then side-band channel 1.
struct Sideband<R> {
    inner: R,
    packet: Vec<u8>,
    read: usize,
    ended: bool,
}

impl<R: Read> Sideband<R> {
    fn open(inner: R) -> anyhow::Result<Self> {
        let mut this = Self {
            inner,
            packet: Vec::new(),
            read: 0,
            ended: false,
        };
        // Sections before the pack, like `shallow-info`, carry nothing we need.
        loop {
            ensure!(this.next_packet()?, "the response holds no pack");
            if this.packet.starts_with(b"packfile") {
                this.read = this.packet.len();
                return Ok(this);
            }
            ensure!(
                !this.packet.starts_with(b"ERR "),
                "server error: {}",
                String::from_utf8_lossy(&this.packet)
            );
        }
    }

    /// False at the closing flush packet. A stream that just stops is an error.
    fn next_packet(&mut self) -> io::Result<bool> {
        loop {
            let mut head = [0; 4];
            self.inner.read_exact(&mut head)?;
            let length = std::str::from_utf8(&head)
                .ok()
                .and_then(|text| usize::from_str_radix(text, 16).ok())
                .ok_or_else(|| io::Error::other("bad packet length"))?;
            match length {
                0 => return Ok(false),
                1..=4 => {}
                _ => {
                    self.packet.resize(length - 4, 0);
                    self.inner.read_exact(&mut self.packet)?;
                    return Ok(true);
                }
            }
        }
    }
}

impl<R: Read> Read for Sideband<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let available = self.fill_buf()?;
        let read = available.len().min(buf.len());
        buf[..read].copy_from_slice(&available[..read]);
        self.consume(read);
        Ok(read)
    }
}

impl<R: Read> BufRead for Sideband<R> {
    fn fill_buf(&mut self) -> io::Result<&[u8]> {
        while self.read >= self.packet.len() && !self.ended {
            if !self.next_packet()? {
                self.ended = true;
                self.packet.clear();
                self.read = 0;
                break;
            }
            self.read = 1;
            match self.packet[0] {
                1 => {}
                2 => self.read = self.packet.len(),
                _ => {
                    return Err(io::Error::other(format!(
                        "server error: {}",
                        String::from_utf8_lossy(&self.packet[1..])
                    )))
                }
            }
        }
        Ok(&self.packet[self.read..])
    }

    fn consume(&mut self, amount: usize) {
        self.read += amount;
    }
}

/// Where parsed objects go, and where delta bases come back from.
trait Sink {
    /// `data` is `None` for an object over `MAX_SINGLE_FILE_BYTES`.
    fn put(&mut self, oid: Oid, kind: u8, data: Option<Vec<u8>>) -> anyhow::Result<()>;
    fn base(&mut self, oid: &Oid) -> anyhow::Result<(u8, Vec<u8>)>;
}

#[derive(Default)]
struct Objects {
    map: HashMap<Oid, (u8, Vec<u8>)>,
    bytes: usize,
}

impl Sink for Objects {
    fn put(&mut self, oid: Oid, kind: u8, data: Option<Vec<u8>>) -> anyhow::Result<()> {
        ensure!(kind == COMMIT || kind == TREE, "unrequested object");
        let data = data.context("tree is too large")?;
        self.bytes += data.len();
        ensure!(self.bytes <= MAX_LISTING_BYTES, "listing is too large");
        self.map.insert(oid, (kind, data));
        Ok(())
    }

    fn base(&mut self, oid: &Oid) -> anyhow::Result<(u8, Vec<u8>)> {
        self.map.get(oid).cloned().context("unknown delta base")
    }
}

/// Writes blobs as they arrive and reads delta bases back from those files.
struct Files<'a> {
    root: &'a Path,
    pack: Option<&'a Pack>,
    wanted: HashMap<Oid, &'a [PathBuf]>,
    seen: HashSet<Oid>,
    dirs: HashSet<PathBuf>,
    extracted: &'a AtomicU64,
    /// This response's share of `extracted`.
    written: u64,
}

impl Sink for Files<'_> {
    fn put(&mut self, oid: Oid, kind: u8, data: Option<Vec<u8>>) -> anyhow::Result<()> {
        let paths = self.wanted.get(&oid).context("unrequested object")?;
        ensure!(kind == BLOB, "unrequested object type");
        self.seen.insert(oid);
        // Skipped, as the tar path skips it.
        let Some(data) = data else { return Ok(()) };
        let mut outs = Vec::with_capacity(paths.len());
        for path in *paths {
            let size = data.len() as u64;
            let before = self.extracted.fetch_add(size, Ordering::Relaxed);
            self.written += size;
            ensure!(
                before + size <= MAX_EXTRACTED_BYTES,
                "repository is too large after extraction"
            );
            let out = self.root.join(path);
            if let Some(parent) = out.parent() {
                ensure_dir(parent, &mut self.dirs)?;
            }
            match self.pack {
                Some(_) => outs.push(out),
                None => fs::write(out, &data)?,
            }
        }
        if let Some(pack) = self.pack {
            pack.add(outs, None, &data)?;
        }
        Ok(())
    }

    fn base(&mut self, oid: &Oid) -> anyhow::Result<(u8, Vec<u8>)> {
        let path = self
            .wanted
            .get(oid)
            .filter(|_| self.seen.contains(oid))
            .and_then(|paths| paths.first())
            .context("unknown delta base")?;
        let path = self.root.join(path);
        let data = match self.pack {
            Some(pack) => pack.read(&path),
            None => fs::read(path).map_err(Into::into),
        }
        .context("delta base was not kept")?;
        Ok((BLOB, data))
    }
}

/// Counts consumed bytes: an offset delta names its base by position.
struct Position<'a, R> {
    inner: &'a mut R,
    at: u64,
}

impl<R: BufRead> Read for Position<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let read = self.inner.read(buf)?;
        self.at += read as u64;
        Ok(read)
    }
}

impl<R: BufRead> BufRead for Position<'_, R> {
    fn fill_buf(&mut self) -> io::Result<&[u8]> {
        self.inner.fill_buf()
    }

    fn consume(&mut self, amount: usize) {
        self.at += amount as u64;
        self.inner.consume(amount);
    }
}

fn byte(input: &mut impl Read) -> io::Result<u8> {
    let mut byte = [0];
    input.read_exact(&mut byte)?;
    Ok(byte[0])
}

/// Little-endian base-128, as object and delta sizes are written.
fn varint(input: &mut impl Read, mut value: u64, mut shift: u32) -> anyhow::Result<u64> {
    loop {
        ensure!(shift <= 56, "size is too long");
        let next = byte(input)?;
        value |= u64::from(next & 127) << shift;
        shift += 7;
        if next < 128 {
            return Ok(value);
        }
    }
}

/// Inflates one object of the declared size, handing it on in pieces.
fn inflate(input: &mut impl BufRead, size: u64, mut emit: impl FnMut(&[u8])) -> anyhow::Result<()> {
    let mut decoder = ZlibDecoder::new(input);
    let mut chunk = [0; 16 * 1024];
    let mut total = 0;
    loop {
        let read = decoder.read(&mut chunk)?;
        if read == 0 {
            ensure!(total == size, "object is shorter than declared");
            return Ok(());
        }
        total += read as u64;
        ensure!(total <= size, "object is longer than declared");
        emit(&chunk[..read]);
    }
}

fn apply_delta(
    base: &[u8],
    mut ops: &[u8],
    size: u64,
    mut emit: impl FnMut(&[u8]),
) -> anyhow::Result<()> {
    let mut total = 0;
    while !ops.is_empty() {
        let op = byte(&mut ops)?;
        let piece = if op & 128 != 0 {
            let (mut offset, mut length) = (0_usize, 0_usize);
            for bit in 0..7 {
                if op & (1 << bit) != 0 {
                    let value = usize::from(byte(&mut ops)?);
                    if bit < 4 {
                        offset |= value << (8 * bit);
                    } else {
                        length |= value << (8 * (bit - 4));
                    }
                }
            }
            let length = if length == 0 { 0x10000 } else { length };
            base.get(offset..offset.saturating_add(length))
                .context("delta copies past its base")?
        } else {
            ensure!(op != 0, "reserved delta instruction");
            let (insert, rest) = ops
                .split_at_checked(usize::from(op))
                .context("delta is cut short")?;
            ops = rest;
            insert
        };
        total += piece.len() as u64;
        ensure!(total <= size, "delta result is longer than declared");
        emit(piece);
    }
    ensure!(total == size, "delta result is shorter than declared");
    Ok(())
}

fn hasher(kind: u8, size: u64) -> digest::Context {
    let name = match kind {
        COMMIT => "commit",
        TREE => "tree",
        BLOB => "blob",
        _ => "tag",
    };
    // Git's object ids; aws-lc has SIMD code for it.
    let mut hash = digest::Context::new(&digest::SHA1_FOR_LEGACY_USE_ONLY);
    hash.update(format!("{name} {size}\0").as_bytes());
    hash
}

/// The id Git gives this file content.
pub(super) fn blob_oid(data: &[u8]) -> Oid {
    let mut hash = hasher(BLOB, data.len() as u64);
    hash.update(data);
    let mut oid = [0; 20];
    oid.copy_from_slice(hash.finish().as_ref());
    oid
}

/// Parses one pack as it arrives and returns how many of its objects were
/// deltas. Nothing the stream says about sizes is trusted.
fn read_pack(
    input: &mut impl BufRead,
    sink: &mut impl Sink,
    max_objects: usize,
) -> anyhow::Result<usize> {
    let mut input = Position {
        inner: input,
        at: 0,
    };
    let mut head = [0; 12];
    input.read_exact(&mut head)?;
    ensure!(&head[..4] == b"PACK", "not a pack");
    let count = u32::from_be_bytes([head[8], head[9], head[10], head[11]]) as usize;
    ensure!(count <= max_objects, "too many objects");

    let mut offsets: HashMap<u64, Oid> = HashMap::new();
    let mut deltas = 0;
    for _ in 0..count {
        let start = input.at;
        let first = byte(&mut input)?;
        let kind = (first >> 4) & 7;
        let mut size = u64::from(first & 15);
        if first & 128 != 0 {
            size = varint(&mut input, size, 4)?;
        }
        let base = match kind {
            COMMIT..=4 => None,
            6 => {
                let mut next = byte(&mut input)?;
                let mut back = u64::from(next & 127);
                while next & 128 != 0 {
                    ensure!(back < 1 << 48, "offset is too long");
                    next = byte(&mut input)?;
                    back = ((back + 1) << 7) | u64::from(next & 127);
                }
                let at = start.checked_sub(back).context("bad delta offset")?;
                Some(*offsets.get(&at).context("unknown delta base")?)
            }
            7 => {
                let mut oid = [0; 20];
                input.read_exact(&mut oid)?;
                Some(oid)
            }
            _ => bail!("unknown object type"),
        };
        let (kind, size, hash, data) = match base {
            None => {
                let keep = size <= MAX_SINGLE_FILE_BYTES;
                ensure!(size <= MAX_EXTRACTED_BYTES, "object is too large");
                let mut hash = hasher(kind, size);
                let mut data = keep.then(|| Vec::with_capacity(size as usize));
                inflate(&mut input, size, |piece| {
                    hash.update(piece);
                    if let Some(data) = &mut data {
                        data.extend_from_slice(piece);
                    }
                })?;
                (kind, size, hash, data)
            }
            Some(base) => {
                deltas += 1;
                ensure!(size <= MAX_SINGLE_FILE_BYTES, "delta is too large");
                let mut delta = Vec::with_capacity(size as usize);
                inflate(&mut input, size, |piece| delta.extend_from_slice(piece))?;
                let (kind, base) = sink.base(&base)?;
                let mut ops = &delta[..];
                ensure!(
                    varint(&mut ops, 0, 0)? == base.len() as u64,
                    "delta is for another base"
                );
                let size = varint(&mut ops, 0, 0)?;
                ensure!(size <= MAX_EXTRACTED_BYTES, "object is too large");
                let keep = size <= MAX_SINGLE_FILE_BYTES;
                let mut hash = hasher(kind, size);
                let mut data = keep.then(|| Vec::with_capacity(size as usize));
                apply_delta(&base, ops, size, |piece| {
                    hash.update(piece);
                    if let Some(data) = &mut data {
                        data.extend_from_slice(piece);
                    }
                })?;
                (kind, size, hash, data)
            }
        };
        debug_assert!(data.as_ref().is_none_or(|data| data.len() as u64 == size));
        let oid: Oid = hash.finish().as_ref().try_into()?;
        offsets.insert(start, oid);
        sink.put(oid, kind, data)?;
    }
    // The checksum and the closing flush: without them the stream was cut.
    input.read_exact(&mut [0; 20])?;
    ensure!(input.fill_buf()?.is_empty(), "data after the pack");
    Ok(deltas)
}

fn parse_oid(hex: &[u8]) -> Option<Oid> {
    let hex = std::str::from_utf8(hex).ok()?;
    if hex.len() != 40 || !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    let mut oid = [0; 20];
    for (index, byte) in oid.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&hex[2 * index..2 * index + 2], 16).ok()?;
    }
    Some(oid)
}

/// Every regular file of the commit outside the ignored names, in path order.
fn list(
    objects: &HashMap<Oid, (u8, Vec<u8>)>,
    commit: Oid,
    ignored_dirs: &[String],
) -> anyhow::Result<Vec<(PathBuf, Oid)>> {
    let tree = objects
        .get(&commit)
        .filter(|(kind, _)| *kind == COMMIT)
        .and_then(|(_, data)| parse_oid(data.strip_prefix(b"tree ")?.get(..40)?))
        .context("the commit is missing")?;
    let mut files = Vec::new();
    let mut pending = vec![(PathBuf::new(), tree, 0)];
    let mut entries = 0;
    while let Some((prefix, tree, depth)) = pending.pop() {
        let (_, mut data) = objects
            .get(&tree)
            .filter(|(kind, _)| *kind == TREE)
            .map(|(kind, data)| (kind, &data[..]))
            .context("a tree is missing")?;
        while !data.is_empty() {
            entries += 1;
            ensure!(entries <= MAX_ENTRIES, "too many tree entries");
            let end = data
                .iter()
                .position(|byte| *byte == 0)
                .context("bad tree entry")?;
            let (head, rest) = data.split_at(end);
            let oid: Oid = rest
                .get(1..21)
                .and_then(|oid| oid.try_into().ok())
                .context("bad tree entry")?;
            data = &rest[21..];
            let space = head
                .iter()
                .position(|byte| *byte == b' ')
                .context("bad tree entry")?;
            let (mode, name) = (&head[..space], &head[space + 1..]);
            ensure!(
                !matches!(name, b"" | b"." | b".." | b".git") && !name.contains(&b'/'),
                "unsafe file name"
            );
            // The same spelling the tar path gives names that are not UTF-8.
            let path = prefix.join(utf8_name(OsStr::from_bytes(name)));
            if should_ignore(&path, ignored_dirs) {
                continue;
            }
            // Some old repositories pad the mode with zeros.
            let zeros = mode.iter().take_while(|byte| **byte == b'0').count();
            let mode = &mode[zeros..];
            if mode == b"40000" {
                ensure!(depth < MAX_DEPTH, "tree is too deep");
                pending.push((path, oid, depth + 1));
            } else if mode.starts_with(b"100") {
                files.push((path, oid));
            }
        }
    }
    files.sort();
    Ok(files)
}

/// One entry per distinct blob, in the order first seen.
fn group(files: &[(PathBuf, Oid)]) -> Vec<(Oid, Vec<PathBuf>)> {
    let mut index = HashMap::new();
    let mut unique: Vec<(Oid, Vec<PathBuf>)> = Vec::new();
    for (path, oid) in files {
        let at = *index.entry(*oid).or_insert_with(|| {
            unique.push((*oid, Vec::new()));
            unique.len() - 1
        });
        unique[at].1.push(path.clone());
    }
    unique
}

#[cfg(test)]
mod tests;
