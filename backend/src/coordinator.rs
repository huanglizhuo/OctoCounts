mod slots;

use slots::{Admission, AnalysisSlots};
use std::{
    collections::{hash_map::Entry, BTreeMap, HashMap},
    sync::{Arc, Mutex},
    time::Duration,
};

use tokio::{sync::watch, time::Instant};
use uuid::Uuid;

use crate::{
    analyzer::{self, AnalysisError, AnalysisInput},
    error::ApiError,
    github::{GitHubClient, GitHubError},
    indexnow::IndexNowService,
    metrics::Metrics,
    models::{
        AnalysisSource, AnalyzeRequest, AnalyzeResponse, ApiErrorBody, JobRecord, JobStatus,
        RepoRef,
    },
    store::{JobKey, JobTransition, Store},
};

/// How long a waiter goes without re-reading the job from the database.
///
/// This is a fallback, not the primary mechanism: jobs finished by this process
/// wake their waiters through [`JobEvents`] immediately. It only has to bound
/// how long a waiter can miss a completion that happened in *another* replica,
/// which no in-memory channel can observe.
const JOB_POLL_INTERVAL: Duration = Duration::from_secs(2);

/// How often a job this process owns refreshes its `updated_at`. Several beats
/// fit inside [`crate::store::JOB_ABANDONED_AFTER_SECONDS`], so one slow write
/// never makes a live job look abandoned.
const JOB_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(30);
const MAX_QUEUED_ANALYSES: usize = 8;
const _: () = assert!(
    JOB_HEARTBEAT_INTERVAL.as_secs() * 3 < crate::store::JOB_ABANDONED_AFTER_SECONDS as u64
);

/// Whether a job has reached a state it will never leave.
pub fn job_is_finished(status: JobStatus) -> bool {
    matches!(status, JobStatus::Completed | JobStatus::Failed)
}

/// Wakes in-process waiters the moment a job changes state.
///
/// The worker that finishes a job and the request waiting on it are almost
/// always in the same process, so the completion is already in memory when it
/// happens; rediscovering it by polling the database was buying nothing but
/// latency. This is strictly a fast path — another replica can finish a job this
/// process has never heard of — so every waiter keeps a database poll behind it.
#[derive(Default)]
pub struct JobEvents {
    registrations: Mutex<HashMap<Uuid, Registration>>,
}

struct Registration {
    /// The payload is deliberately meaningless. `watch::Sender::send` marks
    /// every receiver as changed whether or not the value differs, so the send
    /// *is* the signal — and, crucially, it latches: a signal that arrives
    /// before the waiter parks is still there when it parks.
    sender: watch::Sender<()>,
    /// Live [`JobWatch`] guards. The entry is removed when this hits zero, which
    /// is the only thing keeping the map from growing without bound.
    waiters: usize,
}

impl JobEvents {
    /// Starts listening for changes to `job_id`.
    ///
    /// Register **before** reading the job's current state. Doing it in that
    /// order means a change landing between the two is either already visible to
    /// the read or latched on this channel — it cannot fall between them.
    pub fn watch(self: &Arc<Self>, job_id: Uuid) -> JobWatch {
        let receiver = {
            let mut registrations = self.registrations.lock().unwrap();
            let registration = registrations.entry(job_id).or_insert_with(|| Registration {
                sender: watch::channel(()).0,
                waiters: 0,
            });
            registration.waiters += 1;
            registration.sender.subscribe()
        };
        JobWatch {
            events: Arc::clone(self),
            job_id,
            receiver,
        }
    }

    /// Wakes every waiter on `job_id`. A no-op when nobody is waiting, which is
    /// the common case — most jobs are never awaited by this process.
    pub fn publish(&self, job_id: Uuid) {
        let registrations = self.registrations.lock().unwrap();
        if let Some(registration) = registrations.get(&job_id) {
            let _ = registration.sender.send(());
        }
    }

    fn release(&self, job_id: Uuid) {
        let mut registrations = self.registrations.lock().unwrap();
        if let Entry::Occupied(mut entry) = registrations.entry(job_id) {
            entry.get_mut().waiters -= 1;
            if entry.get().waiters == 0 {
                entry.remove();
            }
        }
    }

    #[cfg(test)]
    fn tracked_jobs(&self) -> usize {
        self.registrations.lock().unwrap().len()
    }
}

/// A registered interest in one job. Dropping it deregisters.
pub struct JobWatch {
    events: Arc<JobEvents>,
    job_id: Uuid,
    receiver: watch::Receiver<()>,
}

impl JobWatch {
    /// Resolves when the job is signalled.
    ///
    /// The sender cannot outlive this guard's registration, so the channel is
    /// never actually closed here; if it somehow were, this parks forever rather
    /// than resolving in a tight loop, leaving the caller's poll in charge.
    async fn changed(&mut self) {
        if self.receiver.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

impl Drop for JobWatch {
    fn drop(&mut self) {
        self.events.release(self.job_id);
    }
}

#[derive(Clone)]
pub struct AnalysisCoordinator {
    store: Store,
    github: GitHubClient,
    slots: Arc<AnalysisSlots>,
    indexnow: Option<IndexNowService>,
    policy: Arc<crate::bandwidth::Policy>,
    events: Arc<JobEvents>,
    metrics: Arc<Metrics>,
}

impl AnalysisCoordinator {
    pub fn new(
        store: Store,
        github: GitHubClient,
        concurrency: usize,
        indexnow: Option<IndexNowService>,
        metrics: Arc<Metrics>,
    ) -> Self {
        Self {
            store,
            github,
            slots: Arc::new(AnalysisSlots::new(concurrency)),
            indexnow,
            policy: Default::default(),
            events: Arc::new(JobEvents::default()),
            metrics,
        }
    }

    pub fn store(&self) -> &Store {
        &self.store
    }

    pub fn github(&self) -> &GitHubClient {
        &self.github
    }

    /// Waits until `settled` accepts the job, `timeout` elapses, or the job is
    /// gone.
    ///
    /// Returns `Ok(None)` only when no such job row exists. On timeout it
    /// returns the last record it read, so callers always get the freshest
    /// answer available rather than a bare "gave up".
    ///
    /// The registration happens before the first read and outlives every read,
    /// which is what makes the wakeup impossible to lose.
    pub async fn await_job<F>(
        &self,
        job_id: Uuid,
        timeout: Duration,
        mut settled: F,
    ) -> anyhow::Result<Option<JobRecord>>
    where
        F: FnMut(&JobRecord) -> bool,
    {
        let mut watch = self.events.watch(job_id);
        let deadline = Instant::now() + timeout;
        loop {
            let Some(job) = self.store.job(job_id).await? else {
                return Ok(None);
            };
            if settled(&job) {
                return Ok(Some(job));
            }
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                return Ok(Some(job));
            };
            let _ = tokio::time::timeout(remaining.min(JOB_POLL_INTERVAL), watch.changed()).await;
        }
    }

    /// Records a job transition and wakes its waiters.
    ///
    /// Every status write goes through one of these three so the database write
    /// and the wakeup can never drift apart. The wakeup is always published
    /// after the write returns, so a woken waiter re-reads a committed row.
    ///
    /// Each transition is guarded by its source state: the store refuses a
    /// write whose row is not in a state the transition accepts, so a stale
    /// worker cannot resurrect a reclaimed job or un-finish a finished one. A
    /// refusal is a race outcome, not an error — the row's current state is
    /// authoritative — so it is logged and the wakeup still fires.
    pub(crate) async fn set_job_running(&self, job_id: Uuid) {
        match self.store.set_job_running(job_id).await {
            Ok(JobTransition::Applied) => {}
            Ok(JobTransition::Refused) => tracing::warn!(
                %job_id,
                "refused to mark job running: it is no longer queued (reclaimed or already finished)"
            ),
            Err(error) => tracing::error!(%error, "failed to mark job running"),
        }
        self.events.publish(job_id);
    }

    pub(crate) async fn set_job_completed(&self, job_id: Uuid, report_id: String) {
        match self.store.set_job_completed(job_id, report_id).await {
            Ok(JobTransition::Applied) => {}
            // The report stays saved; only the job row is left in its current
            // terminal state.
            Ok(JobTransition::Refused) => tracing::warn!(
                %job_id,
                "refused to mark job completed: it already finished or was reclaimed as abandoned; the saved report is left as-is"
            ),
            Err(error) => tracing::error!(%error, "failed to mark job completed"),
        }
        self.events.publish(job_id);
    }

    pub(crate) async fn set_job_failed(&self, job_id: Uuid, code: &str, message: &str) {
        match self
            .store
            .set_job_failed(
                job_id,
                ApiErrorBody {
                    request_accepted: None,
                    code: code.to_string(),
                    message: message.to_string(),
                },
            )
            .await
        {
            Ok(JobTransition::Applied) => {}
            Ok(JobTransition::Refused) => tracing::warn!(
                %job_id,
                "refused to mark job failed: it already finished or was reclaimed as abandoned"
            ),
            Err(error) => tracing::error!(%error, "failed to mark job failed"),
        }
        self.events.publish(job_id);
    }

    pub async fn load_preset_reports(
        &self,
        provider: crate::models::RepositoryProvider,
        owner: &str,
        repo: &str,
        commit_sha: &str,
    ) -> Option<BTreeMap<String, crate::models::Report>> {
        let presets = crate::models::AnalysisOptions::named_presets();
        let key0 = analyzer::analysis_key(&presets[0].1);
        let key1 = analyzer::analysis_key(&presets[1].1);
        let key2 = analyzer::analysis_key(&presets[2].1);
        let (r0, r1, r2) = tokio::join!(
            self.store
                .cached_report_for_provider(provider, owner, repo, commit_sha, &key0),
            self.store
                .cached_report_for_provider(provider, owner, repo, commit_sha, &key1),
            self.store
                .cached_report_for_provider(provider, owner, repo, commit_sha, &key2),
        );
        let mut map = BTreeMap::new();
        for ((name, _), result) in presets.into_iter().zip([r0, r1, r2]) {
            match result {
                Ok(Some(report)) => {
                    map.insert(name.to_string(), report);
                }
                Ok(None) => {}
                Err(error) => {
                    tracing::warn!(%error, preset = name, %owner, %repo, "failed to load cached preset report");
                }
            }
        }
        (!map.is_empty()).then_some(map)
    }

    pub async fn submit(
        &self,
        request: AnalyzeRequest,
        cache_only: bool,
    ) -> Result<AnalyzeResponse, ApiError> {
        // Historical provenance is assigned only by internal callers.
        let mut request = request;
        if request.source == AnalysisSource::SlocBackfill {
            request.source = AnalysisSource::Api;
        }
        let kind = match request.source {
            _ if cache_only => "lookup",
            AnalysisSource::Seed | AnalysisSource::GitHubTrending => "seed",
            _ => "interactive",
        };
        // The extension asks on every repository page view, so any stored
        // report for the ref will do, however old. Only a miss is analyzed.
        let page_view = request.source == AnalysisSource::Extension && !request.force_refresh;
        if (cache_only || page_view)
            && request.options == crate::models::AnalysisOptions::canonical()
        {
            let (owner, repo) =
                GitHubClient::parse_repo_owner_name(&request.repo_url).map_err(ApiError::from)?;
            let provider = crate::models::RepositoryProvider::GitHub;
            let (owner, repo) = self
                .store
                .redirect_target(provider, &owner, &repo)
                .await
                .map_err(ApiError::internal)?
                .unwrap_or((owner, repo));
            let report_id = match request.ref_name.as_deref().filter(|s| !s.trim().is_empty()) {
                Some(reference) => self
                    .store
                    .report_card_at_ref(provider, &owner, &repo, reference, None)
                    .await
                    .map(|card| card.and_then(|card| card.report_id)),
                None => {
                    self.store
                        .latest_canonical_report_id(provider, &owner, &repo)
                        .await
                }
            }
            .map_err(ApiError::internal)?;
            if let Some(id) = report_id {
                if let Some(mut report) =
                    self.store.report(&id).await.map_err(ApiError::internal)?
                {
                    report.cached = true;
                    let preset_reports = self
                        .load_preset_reports(
                            report.repository.provider,
                            &report.repository.owner,
                            &report.repository.name,
                            &report.commit_sha,
                        )
                        .await;
                    return Ok(AnalyzeResponse::Cached {
                        report_id: id,
                        report,
                        preset_reports,
                    });
                }
            }
            if cache_only {
                return Err(Self::lookup_miss());
            }
            // Nobody asked for this analysis, so do not download a repository
            // again on every view when it has just failed. The card shows that
            // failure, and its retry button (`force_refresh`) skips this.
            if let Some(job) = self
                .store
                .recent_analysis_failure(provider, &owner, &repo)
                .await
                .map_err(ApiError::internal)?
            {
                return Ok(AnalyzeResponse::Job {
                    job_id: job.id,
                    status: job.status,
                });
            }
        }
        self.resolve_and_submit(request, kind).await
    }

    fn lookup_miss() -> ApiError {
        ApiError::not_found(
            "analysis_required",
            "No cached analysis for this revision. Run an analysis on OctoCounts.",
        )
    }

    pub fn with_policy(mut self, policy: crate::bandwidth::Policy) -> Self {
        self.policy = Arc::new(policy);
        self
    }
    pub fn tracked_repos(&self) -> &[(String, String, String)] {
        &self.policy.tracked
    }
    pub fn history_enabled(&self, kind: &str, owner: &str, repo: &str) -> bool {
        self.tracked_repos().iter().any(|(k, o, r)| {
            k == kind && o.eq_ignore_ascii_case(owner) && r.eq_ignore_ascii_case(repo)
        })
    }

    pub async fn submit_history(
        &self,
        request: AnalyzeRequest,
        kind: &'static str,
    ) -> Result<AnalyzeResponse, ApiError> {
        self.resolve_and_submit(request, kind).await
    }

    async fn resolve_and_submit(
        &self,
        request: AnalyzeRequest,
        kind: &'static str,
    ) -> Result<AnalyzeResponse, ApiError> {
        // Handshake with the archive host while the ref resolves. A lookup
        // never downloads.
        if kind != "lookup" {
            self.github.warm_archive_connection();
        }
        let repo_ref = self
            .github
            .resolve_ref(&request.repo_url, request.ref_name, request.force_refresh)
            .await
            .map_err(ApiError::from)?;
        self.submit_resolved(repo_ref, request.options, request.source, kind)
            .await
    }

    pub(crate) async fn submit_resolved(
        &self,
        repo_ref: RepoRef,
        options: crate::models::AnalysisOptions,
        source: AnalysisSource,
        kind: &'static str,
    ) -> Result<AnalyzeResponse, ApiError> {
        let analysis_key = analyzer::analysis_key(&options);
        // Rename-follow. The resolution filed the repository under the API's
        // current spelling; when that took a rename hop, everything still
        // stored under the predecessor slug moves to the same key *before* the
        // cache lookup, so the analysis reads and writes one identity and the
        // old slug's history rides along instead of rotting behind a second,
        // newer page. Every path funnels through here — web requests, the
        // SLOC-history backfill, the forward sampler, the suspect-point
        // re-sampler — so one hook covers "on any analysis/refresh".
        //
        // Best-effort by design: a fold failure degrades to the pre-fold world
        // (two keys, latest row wins) rather than failing a user's analysis,
        // and the next resolution of the old slug retries it — the fold is
        // idempotent and the startup pass (`migrate_repo_renames`) heals the
        // known pairs anyway.
        if let Some((old_owner, old_repo)) = repo_ref.renamed_from.clone() {
            match self
                .store
                .follow_repo_rename(
                    repo_ref.provider,
                    &old_owner,
                    &old_repo,
                    &repo_ref.owner,
                    &repo_ref.repo,
                )
                .await
            {
                Ok(moved) if moved > 0 => tracing::info!(
                    from = %format!("{old_owner}/{old_repo}"),
                    to = %format!("{}/{}", repo_ref.owner, repo_ref.repo),
                    moved,
                    "followed repository rename"
                ),
                Ok(_) => {}
                Err(error) => tracing::warn!(
                    %error,
                    from = %format!("{old_owner}/{old_repo}"),
                    to = %format!("{}/{}", repo_ref.owner, repo_ref.repo),
                    "failed to follow repository rename; analysis continues under the new slug"
                ),
            }
        }

        // Record every resolved alias before the cache/active-job shortcuts.
        // SEO bookkeeping must not turn an otherwise successful analysis into an error.
        // Neither it nor the cache lookup reads what the other touches, so they
        // share one round trip.
        let record_ref = async {
            if let Err(error) = self.store.record_repository_ref(&repo_ref).await {
                tracing::warn!(%error, "could not record resolved repository ref");
            }
        };
        let cached = async {
            if kind == "repair" {
                return Ok(None);
            }
            self.store
                .cached_report_for_provider(
                    repo_ref.provider,
                    &repo_ref.owner,
                    &repo_ref.repo,
                    &repo_ref.commit_sha,
                    &analysis_key,
                )
                .await
        };
        let ((), cached) = tokio::join!(record_ref, cached);

        if kind != "repair" {
            if let Some(report) = cached.map_err(ApiError::internal)? {
                self.metrics.record_cache_hit();
                let observe = async {
                    if kind == "interactive"
                        && repo_ref.default_head
                        && options == crate::models::AnalysisOptions::canonical()
                    {
                        self.record_observation(&report, &repo_ref.ref_name).await;
                    }
                };
                let ((), preset_reports) = tokio::join!(
                    observe,
                    self.load_preset_reports(
                        report.repository.provider,
                        &report.repository.owner,
                        &report.repository.name,
                        &report.commit_sha,
                    )
                );
                return Ok(AnalyzeResponse::Cached {
                    report_id: report.id.clone(),
                    report,
                    preset_reports,
                });
            }
            self.metrics.record_cache_miss();
        }

        if kind == "lookup" {
            return Err(Self::lookup_miss());
        }
        let key = JobKey {
            provider: repo_ref.provider,
            owner: &repo_ref.owner,
            repo: &repo_ref.repo,
            commit_sha: &repo_ref.commit_sha,
            tokei_version: &analysis_key,
            source,
        };
        let admission = match self.slots.try_admit(kind != "interactive") {
            Some(permit) => permit,
            None => {
                // Full locally still allows joining a job owned by any replica.
                if let Some(job) = self
                    .store
                    .active_job(key)
                    .await
                    .map_err(ApiError::internal)?
                {
                    return Ok(AnalyzeResponse::Job {
                        job_id: job.id,
                        status: job.status,
                    });
                }
                return Err(ApiError::queue_full());
            }
        };
        let (job, created) = self
            .store
            .create_or_get_active_job(key)
            .await
            .map_err(ApiError::internal)?;
        if created {
            self.spawn_analysis_job(
                job.id,
                repo_ref,
                options,
                analysis_key,
                (source, kind),
                admission,
            );
        }

        Ok(AnalyzeResponse::Job {
            job_id: job.id,
            status: job.status,
        })
    }

    fn spawn_analysis_job(
        &self,
        job_id: Uuid,
        repo_ref: RepoRef,
        options: crate::models::AnalysisOptions,
        analysis_key: String,
        work: (AnalysisSource, &'static str),
        admission: Admission,
    ) {
        let coordinator = self.clone();
        tokio::spawn(async move {
            let _admission = admission;
            // Heartbeat while this process owns the job -- queued on the
            // semaphore or running -- so that if the process dies the job stops
            // counting as active (`Store::active_job`) instead of blocking its
            // repository until stale cleanup.
            let heartbeat = async {
                loop {
                    tokio::time::sleep(JOB_HEARTBEAT_INTERVAL).await;
                    if let Err(error) = coordinator.store.touch_job(job_id).await {
                        tracing::warn!(%error, "failed to heartbeat job");
                    }
                }
            };
            tokio::select! {
                () = coordinator.run_analysis_job(job_id, repo_ref, options, analysis_key, work) => {}
                _ = heartbeat => {}
            }
        });
    }

    async fn run_analysis_job(
        &self,
        job_id: Uuid,
        repo_ref: RepoRef,
        options: crate::models::AnalysisOptions,
        analysis_key: String,
        work: (AnalysisSource, &'static str),
    ) {
        let (source, kind) = work;
        let Some(_permit) = self.slots.worker(kind != "interactive").await else {
            self.set_job_failed(job_id, "internal", "analysis worker is unavailable")
                .await;
            return;
        };

        if source == AnalysisSource::SlocBackfill
            && !self.history_enabled(kind, &repo_ref.owner, &repo_ref.repo)
        {
            self.set_job_running(job_id).await;
            self.set_job_failed(
                job_id,
                "sampling_paused",
                "Automatic history sampling is paused",
            )
            .await;
            return;
        }
        let observed = kind == "interactive"
            && repo_ref.default_head
            && options == crate::models::AnalysisOptions::canonical();
        // The download does not need the running update, so neither waits for
        // the other. Both are over before a failure is written, so "running"
        // can never land after "failed". No request goes out without credit.
        let download = async {
            let policy = self.policy.clone();
            // Off the async thread: its fsyncs would hold up the update too.
            let credit = tokio::task::spawn_blocking(move || policy.reserve(kind))
                .await
                .map_err(std::io::Error::other)
                .and_then(|reserved| reserved)
                .map_err(|error| {
                    tracing::warn!(%error, %job_id, kind, "archive admission deferred");
                    (
                        "bandwidth_budget".to_string(),
                        "Download budget unavailable; please try again later".to_string(),
                    )
                })?;
            let archive = self
                .github
                .archive_reader(
                    &repo_ref.provider,
                    &repo_ref.owner,
                    &repo_ref.repo,
                    &repo_ref.commit_sha,
                    analyzer::max_archive_bytes(),
                )
                .await
                .map_err(|error| {
                    tracing::warn!(%error, "archive download failed");
                    let body = ApiError::from(error).body().clone();
                    (body.code, body.message)
                })?;
            Ok::<_, (String, String)>((credit, archive))
        };
        let ((), download) = tokio::join!(self.set_job_running(job_id), download);
        let (credit, archive) = match download {
            Ok(download) => download,
            Err((code, message)) => {
                self.set_job_failed(job_id, &code, &message).await;
                return;
            }
        };

        let denied = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let archive = match credit {
            Some(credit) => Box::new(crate::bandwidth::MeteredReader {
                archive,
                credit,
                denied: denied.clone(),
            }) as Box<dyn std::io::Read + Send>,
            None => archive,
        };
        let is_named_preset = options.preset_id().is_some();
        let input = AnalysisInput {
            repo_ref,
            archive,
            options,
            analysis_key,
        };
        let result = if is_named_preset {
            analyzer::analyze_presets_with_tree(input).await
        } else {
            analyzer::analyze_with_tree(input).await.map(|requested| {
                analyzer::MultiPresetAnalysisOutput {
                    requested,
                    presets: Vec::new(),
                }
            })
        };
        match result {
            Ok(multi) => {
                complete_job(
                    self,
                    job_id,
                    multi.requested.report,
                    Some(multi.requested.tree),
                    multi.presets,
                    source,
                    observed,
                )
                .await;
            }
            Err(_) if denied.load(std::sync::atomic::Ordering::Relaxed) => {
                self.set_job_failed(
                    job_id,
                    "bandwidth_budget",
                    "Download budget unavailable; please try again later",
                )
                .await;
            }
            // The size limit now trips mid-stream rather than after the
            // download, but it is the same user-facing failure, so it keeps
            // reporting through the same error code.
            Err(AnalysisError::ArchiveTooLarge) => {
                tracing::warn!("archive exceeded the size limit while streaming");
                let api_error = ApiError::from(GitHubError::TooLarge);
                self.set_job_failed(job_id, &api_error.body().code, &api_error.body().message)
                    .await;
            }
            Err(error) => {
                tracing::warn!(%error, "analysis failed");
                self.set_job_failed(job_id, "analysis_failed", &error.to_string())
                    .await;
            }
        }
    }
    async fn record_observation(&self, report: &crate::models::Report, branch: &str) {
        let r = &report.repository;
        if let Err(error) = self
            .store
            .write_sloc_snapshot(
                r.provider,
                &r.owner,
                &r.name,
                chrono::Utc::now().date_naive(),
                report.total.code as i64,
                &report.commit_sha,
                "observed",
                crate::repo_history::sloc_sample_languages(report),
                Some(branch),
            )
            .await
        {
            tracing::warn!(%error, "could not record observed SLOC");
        }
    }
}

async fn complete_job(
    coordinator: &AnalysisCoordinator,
    job_id: Uuid,
    report: crate::models::Report,
    tree: Option<crate::models::DirectoryTree>,
    presets: Vec<(&'static str, analyzer::AnalysisOutput)>,
    source: AnalysisSource,
    observed: bool,
) {
    let report_id = report.id.clone();
    // Everything a client may ask for as soon as the job reads completed is
    // stored first: the report, its sibling presets and their directory trees.
    // Each tree references its report, so those two stay in order; the three
    // pairs run at once, on one pool connection each.
    let store = &coordinator.store;
    let save_requested = async {
        store.save_report(&report, source).await?;
        if let Some(tree) = &tree {
            if let Err(error) = store.save_report_tree(tree).await {
                tracing::warn!(%error, %report_id, "failed to save report directory tree");
            }
        }
        anyhow::Ok(())
    };
    // Persist the sibling named presets produced by the single-pass scan so
    // future switches / share links / badges hit cache immediately.
    let save_siblings = futures::future::join_all(presets.iter().map(|(preset_name, output)| {
        let report_id = &report_id;
        async move {
            if output.report.id != *report_id {
                if let Err(error) = store.save_report(&output.report, source).await {
                    tracing::warn!(%error, preset = preset_name, "failed to save sibling preset report");
                    return None;
                }
                if let Err(error) = store.save_report_tree(&output.tree).await {
                    tracing::warn!(%error, preset = preset_name, report_id = %output.report.id, "failed to save sibling preset directory tree");
                }
            }
            (*preset_name == "standard").then_some(&output.report)
        }
    }));
    let (saved, siblings) = tokio::join!(save_requested, save_siblings);
    if let Err(error) = saved {
        tracing::error!(%error, "failed to save report");
        coordinator
            .set_job_failed(job_id, "internal", "failed to save report")
            .await;
        return;
    }
    coordinator
        .set_job_completed(job_id, report_id.clone())
        .await;

    // Nobody waits on the rest. The caller still holds the worker slot.
    if observed {
        coordinator
            .record_observation(&report, &report.ref_name)
            .await;
    }
    // Use the public query's canonical-options/history eligibility before notifying crawlers.
    if let Some(indexnow) = &coordinator.indexnow {
        let standard_report = siblings.into_iter().flatten().next();
        let candidate = standard_report.unwrap_or(&report);
        match coordinator
            .store
            .latest_canonical_report_id(
                candidate.repository.provider,
                &candidate.repository.owner,
                &candidate.repository.name,
            )
            .await
        {
            Ok(Some(id)) if id == candidate.id => {
                indexnow.submit_report(candidate);
            }
            Err(error) => tracing::warn!(%error, "could not verify IndexNow report eligibility"),
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Instant as StdInstant;

    use sqlx::postgres::{PgConnectOptions, PgPoolOptions};

    use super::*;
    use crate::models::{AnalysisOptions, JobStatus, Report, Repository, RepositoryProvider};

    /// Comfortably under the old 500ms polling floor, and an order of magnitude
    /// under [`JOB_POLL_INTERVAL`]: a waiter that returns this fast can only have
    /// been woken by an event or by its own immediate first read.
    const WOKEN_PROMPTLY: Duration = Duration::from_millis(300);

    struct Harness {
        coordinator: AnalysisCoordinator,
        admin: sqlx::PgPool,
        schema: String,
    }

    impl Harness {
        async fn queued_job(&self) -> Uuid {
            self.coordinator.store.create_job().await.unwrap().id
        }

        async fn drop_schema(self) {
            sqlx::query(&format!("DROP SCHEMA IF EXISTS {} CASCADE", self.schema))
                .execute(&self.admin)
                .await
                .unwrap();
        }
    }

    /// A coordinator on a throwaway schema. Unlike the single-connection harnesses
    /// elsewhere, the search path is pinned through the connect options rather than
    /// a one-off `SET`, so the pool can hand out several connections and concurrent
    /// waiters are not serialized behind each other.
    async fn harness() -> Option<Harness> {
        let database_url = std::env::var("TEST_DATABASE_URL").ok()?;
        if !database_url.starts_with("postgres://") && !database_url.starts_with("postgresql://") {
            return None;
        }
        let admin = PgPoolOptions::new()
            .max_connections(1)
            .connect(&database_url)
            .await
            .expect("TEST_DATABASE_URL is configured but PostgreSQL connection failed");
        let schema = format!("test_schema_{}", Uuid::new_v4().simple());
        sqlx::query(&format!("CREATE SCHEMA {schema}"))
            .execute(&admin)
            .await
            .unwrap();

        let options: PgConnectOptions = database_url.parse().unwrap();
        let pool = PgPoolOptions::new()
            .max_connections(8)
            // Pre-opened: a connection handshake to the test container costs
            // ~30ms, which would otherwise show up as fake wakeup latency the
            // first time two tasks want a connection at once.
            //
            // Kept to 4 rather than the full 8. `cargo test` runs one thread per
            // core, every harness holds its minimum for the life of its test, and
            // the sum has to stay under the server's `max_connections` (100 by
            // default) or the suite fails with `PoolTimedOut` on a busy machine.
            // Four covers the widest test here -- four concurrent waiters plus
            // the worker -- with room to spare.
            .min_connections(4)
            .connect_with(options.options([("search_path", schema.as_str())]))
            .await
            .unwrap();
        let store = Store::new(pool);
        store.migrate().await.unwrap();

        Some(Harness {
            coordinator: AnalysisCoordinator::new(
                store,
                GitHubClient::new().unwrap(),
                1,
                None,
                Arc::new(Metrics::new()),
            ),
            admin,
            schema,
        })
    }

    #[tokio::test]
    async fn admission_bounds_concurrent_jobs_but_allows_cache_hits_and_existing_jobs() {
        let Some(harness) = harness().await else {
            return;
        };
        let coordinator = &harness.coordinator;
        let capacity = MAX_QUEUED_ANALYSES + 1;
        let options = AnalysisOptions::default();
        let analysis_key = analyzer::analysis_key(&options);
        let reference = RepoRef {
            default_head: false,
            provider: RepositoryProvider::GitHub,
            owner: "octo".into(),
            repo: "cached".into(),
            ref_name: "main".into(),
            commit_sha: "abc123".into(),
            html_url: "https://github.com/octo/cached".into(),
            stars: None,
            renamed_from: None,
        };
        let report = Report {
            id: "cached-report".into(),
            repository: Repository {
                provider: reference.provider,
                owner: reference.owner.clone(),
                name: reference.repo.clone(),
                html_url: reference.html_url.clone(),
                stars: None,
            },
            ref_name: reference.ref_name.clone(),
            commit_sha: reference.commit_sha.clone(),
            generated_at: chrono::Utc::now(),
            duration_ms: 0,
            cached: false,
            tokei_version: "tokei-test".into(),
            analysis_key: analysis_key.clone(),
            analysis_options: options.clone(),
            counting_policy: None,
            languages: vec![],
            total: Default::default(),
        };
        coordinator
            .store
            .save_report(&report, AnalysisSource::Web)
            .await
            .unwrap();
        // Occupy the worker so accepted jobs wait without accessing GitHub.
        let worker = coordinator.slots.worker(false).await.unwrap();
        let results = futures::future::join_all((0..capacity + 3).map(|i| {
            let mut repo = reference.clone();
            repo.repo = format!("queued-{i}");
            let options = options.clone();
            async move {
                let result = coordinator
                    .submit_resolved(repo.clone(), options, AnalysisSource::Web, "interactive")
                    .await;
                (repo, result)
            }
        }))
        .await;
        let mut accepted = vec![];
        for (repo, result) in results {
            match result {
                Ok(AnalyzeResponse::Job { job_id, .. }) => accepted.push((repo, job_id)),
                Err(error) => {
                    assert_eq!(error.body.code, "queue_full");
                    assert_eq!(error.body.request_accepted, Some(false));
                    assert!(coordinator
                        .store
                        .active_job(JobKey {
                            provider: repo.provider,
                            owner: &repo.owner,
                            repo: &repo.repo,
                            commit_sha: &repo.commit_sha,
                            tokei_version: &analysis_key,
                            source: AnalysisSource::Web,
                        })
                        .await
                        .unwrap()
                        .is_none());
                }
                _ => panic!("new repository must not hit the report cache"),
            }
        }
        assert_eq!(accepted.len(), capacity);
        assert_eq!(coordinator.slots.admission.available_permits(), 0);
        let (repo, job_id) = &accepted[0];
        let reused = coordinator
            .submit_resolved(
                repo.clone(),
                options.clone(),
                AnalysisSource::Web,
                "interactive",
            )
            .await;
        assert!(matches!(reused, Ok(AnalyzeResponse::Job { job_id: id, .. }) if id == *job_id));
        let cached = coordinator
            .submit_resolved(
                reference,
                options.clone(),
                AnalysisSource::Web,
                "interactive",
            )
            .await;
        assert!(matches!(cached, Ok(AnalyzeResponse::Cached { .. })));

        coordinator.slots.close();
        drop(worker);
        for (_, id) in &accepted {
            let job = coordinator
                .await_job(*id, Duration::from_secs(5), |job| {
                    job_is_finished(job.status)
                })
                .await
                .unwrap()
                .unwrap();
            assert_eq!(job.status, JobStatus::Failed);
        }
        tokio::time::timeout(Duration::from_secs(5), async {
            while coordinator.slots.admission.available_permits() != capacity {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        // A released slot accepts new work again; no stale queue entry remains.
        let retry = coordinator
            .submit_resolved(
                accepted[0].0.clone(),
                options,
                AnalysisSource::Web,
                "interactive",
            )
            .await;
        let Ok(AnalyzeResponse::Job { job_id, .. }) = retry else {
            panic!("capacity was not released");
        };
        coordinator
            .await_job(job_id, Duration::from_secs(5), |job| {
                job_is_finished(job.status)
            })
            .await
            .unwrap();
        harness.drop_schema().await;
    }

    #[tokio::test]
    async fn an_extension_page_view_analyzes_a_miss_but_not_a_recent_failure() {
        let Some(harness) = harness().await else {
            return;
        };
        let coordinator = &harness.coordinator;
        coordinator
            .github
            .remember_ref_for_test(RepoRef {
                default_head: false,
                provider: RepositoryProvider::GitHub,
                owner: "Octo".into(),
                repo: "New".into(),
                ref_name: "main".into(),
                commit_sha: "abc123".into(),
                html_url: "https://github.com/Octo/New".into(),
                stars: None,
                renamed_from: None,
            })
            .await;
        // Occupy the worker so the accepted job waits without accessing GitHub.
        let worker = coordinator.slots.worker(false).await.unwrap();
        let view = |cache_only| {
            let request = serde_json::from_value(serde_json::json!({
                "repoUrl": "https://github.com/octo/new",
                "refName": "main",
                "source": "extension",
            }))
            .unwrap();
            coordinator.submit(request, cache_only)
        };

        let error = view(true).await.err().unwrap();
        assert_eq!(error.body().code, "analysis_required");

        let Ok(AnalyzeResponse::Job { job_id, status }) = view(false).await else {
            panic!("a miss must start an analysis");
        };
        assert_eq!(status, JobStatus::Queued);

        // A passing problem is worth another try; a broken repository is not.
        coordinator
            .set_job_failed(job_id, "bandwidth_budget", "later")
            .await;
        let Ok(AnalyzeResponse::Job { job_id: second, .. }) = view(false).await else {
            panic!("a transient failure must not block the next view");
        };
        assert_ne!(second, job_id);
        coordinator.set_job_failed(second, "too_large", "no").await;
        let Ok(AnalyzeResponse::Job { job_id, status }) = view(false).await else {
            panic!("a recent failure must be answered with its job");
        };
        assert_eq!((job_id, status), (second, JobStatus::Failed));
        drop(worker);
        harness.drop_schema().await;
    }

    /// The lost-wakeup race, isolated from the database.
    ///
    /// `await_job` registers, then reads. A completion landing in between must
    /// still wake the waiter -- and it does, because the channel latches the
    /// signal rather than firing it into the void. If `publish` were edge
    /// triggered (a bare `Notify::notify_waiters`, say) this would hang until the
    /// timeout and the assertion would fail.
    #[tokio::test]
    async fn a_signal_that_arrives_before_the_waiter_parks_is_not_lost() {
        let events = Arc::new(JobEvents::default());
        let job_id = Uuid::new_v4();

        let mut watch = events.watch(job_id);
        events.publish(job_id);

        tokio::time::timeout(Duration::from_millis(50), watch.changed())
            .await
            .expect("a signal published before the waiter parked must still wake it");
    }

    #[tokio::test]
    async fn every_registered_waiter_sees_one_signal() {
        let events = Arc::new(JobEvents::default());
        let job_id = Uuid::new_v4();
        let watches: Vec<_> = (0..4).map(|_| events.watch(job_id)).collect();

        events.publish(job_id);

        for mut watch in watches {
            tokio::time::timeout(Duration::from_millis(50), watch.changed())
                .await
                .expect("every waiter on the job must be woken");
        }
    }

    /// The map is the one piece of unbounded state here, so it has to shrink back
    /// to nothing no matter how the waiters leave.
    #[tokio::test]
    async fn the_registry_forgets_a_job_once_its_last_waiter_leaves() {
        let events = Arc::new(JobEvents::default());
        let job_id = Uuid::new_v4();

        let first = events.watch(job_id);
        let second = events.watch(job_id);
        assert_eq!(events.tracked_jobs(), 1);

        drop(first);
        assert_eq!(events.tracked_jobs(), 1, "one waiter is still registered");

        drop(second);
        assert_eq!(events.tracked_jobs(), 0);

        // Signalling a job nobody waits on is a no-op, not a new entry.
        events.publish(job_id);
        assert_eq!(events.tracked_jobs(), 0);
    }

    /// The headline fix: the old loop slept 500ms before its first query, so a
    /// job that was already finished still cost half a second.
    #[tokio::test]
    async fn an_already_finished_job_returns_without_waiting() {
        let Some(harness) = harness().await else {
            eprintln!("skipping: TEST_DATABASE_URL is not set");
            return;
        };
        let job_id = harness.queued_job().await;
        harness
            .coordinator
            .set_job_completed(job_id, "report-done".to_string())
            .await;

        let started = StdInstant::now();
        let job = harness
            .coordinator
            .await_job(job_id, Duration::from_secs(30), |job| {
                job_is_finished(job.status)
            })
            .await
            .unwrap()
            .unwrap();
        let elapsed = started.elapsed();

        assert_eq!(job.status, JobStatus::Completed);
        assert!(
            elapsed < WOKEN_PROMPTLY,
            "a finished job must not cost a polling interval, took {elapsed:?}",
        );
        harness.drop_schema().await;
    }

    #[tokio::test]
    async fn a_waiter_is_woken_when_the_job_completes() {
        let Some(harness) = harness().await else {
            eprintln!("skipping: TEST_DATABASE_URL is not set");
            return;
        };
        let job_id = harness.queued_job().await;

        let worker = harness.coordinator.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            worker.set_job_running(job_id).await;
            worker
                .set_job_completed(job_id, "report-done".to_string())
                .await;
        });

        let started = StdInstant::now();
        let job = harness
            .coordinator
            .await_job(job_id, Duration::from_secs(30), |job| {
                job_is_finished(job.status)
            })
            .await
            .unwrap()
            .unwrap();
        let elapsed = started.elapsed();

        assert_eq!(job.status, JobStatus::Completed);
        assert!(
            elapsed < WOKEN_PROMPTLY,
            "the waiter should be woken by the event, not by a poll, took {elapsed:?}",
        );
        harness.drop_schema().await;
    }

    #[tokio::test]
    async fn a_waiter_is_woken_when_the_job_fails() {
        let Some(harness) = harness().await else {
            eprintln!("skipping: TEST_DATABASE_URL is not set");
            return;
        };
        let job_id = harness.queued_job().await;

        let worker = harness.coordinator.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            worker.set_job_failed(job_id, "bad_repo", "nope").await;
        });

        let started = StdInstant::now();
        let job = harness
            .coordinator
            .await_job(job_id, Duration::from_secs(30), |job| {
                job_is_finished(job.status)
            })
            .await
            .unwrap()
            .unwrap();
        let elapsed = started.elapsed();

        assert_eq!(job.status, JobStatus::Failed);
        assert_eq!(job.error.unwrap().code, "bad_repo");
        assert!(elapsed < WOKEN_PROMPTLY, "took {elapsed:?}");
        harness.drop_schema().await;
    }

    /// Walks the completion across the whole registration/first-read window. At
    /// 0ms the job is often already finished before `await_job` reads; a few
    /// milliseconds later the completion lands while the read is in flight. Both
    /// sides of the window, and everything between, must resolve promptly.
    #[tokio::test]
    async fn a_completion_racing_the_first_read_is_never_missed() {
        let Some(harness) = harness().await else {
            eprintln!("skipping: TEST_DATABASE_URL is not set");
            return;
        };

        for delay_ms in [0, 1, 2, 3, 5, 8, 13] {
            let job_id = harness.queued_job().await;
            let worker = harness.coordinator.clone();
            tokio::spawn(async move {
                if delay_ms > 0 {
                    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                }
                worker
                    .set_job_completed(job_id, "report-done".to_string())
                    .await;
            });

            let started = StdInstant::now();
            let job = harness
                .coordinator
                .await_job(job_id, Duration::from_secs(30), |job| {
                    job_is_finished(job.status)
                })
                .await
                .unwrap()
                .unwrap();
            let elapsed = started.elapsed();

            assert_eq!(job.status, JobStatus::Completed);
            assert!(
                elapsed < WOKEN_PROMPTLY,
                "completion after {delay_ms}ms was missed and fell back to polling, took {elapsed:?}",
            );
        }
        harness.drop_schema().await;
    }

    /// The lost-wakeup window, reconstructed deterministically.
    ///
    /// `settled` runs immediately after `await_job`'s read and before it parks,
    /// so publishing from inside it *is* the race: "the job finished between the
    /// check and the wait". The waiter must still be woken at once. Move the
    /// registration in `await_job` to after the first read and this test stops
    /// being woken at all -- it falls through to [`JOB_POLL_INTERVAL`] and fails
    /// on elapsed time.
    #[tokio::test]
    async fn a_signal_published_between_the_read_and_the_wait_still_wakes_the_waiter() {
        let Some(harness) = harness().await else {
            eprintln!("skipping: TEST_DATABASE_URL is not set");
            return;
        };
        let job_id = harness.queued_job().await;
        harness
            .coordinator
            .set_job_completed(job_id, "report-done".to_string())
            .await;

        let events = Arc::clone(&harness.coordinator.events);
        let mut reads = 0;
        let started = StdInstant::now();
        let job = harness
            .coordinator
            .await_job(job_id, Duration::from_secs(30), |job| {
                reads += 1;
                if reads == 1 {
                    // Stand in for a completion that lands in the window: the
                    // read has happened, the wait has not started yet.
                    events.publish(job_id);
                    return false;
                }
                job_is_finished(job.status)
            })
            .await
            .unwrap()
            .unwrap();
        let elapsed = started.elapsed();

        assert_eq!(job.status, JobStatus::Completed);
        assert_eq!(reads, 2, "the waiter must be woken for a second read");
        assert!(
            elapsed < WOKEN_PROMPTLY,
            "the wakeup was lost between the read and the wait, took {elapsed:?}",
        );
        harness.drop_schema().await;
    }

    #[tokio::test]
    async fn concurrent_waiters_on_one_job_all_wake() {
        let Some(harness) = harness().await else {
            eprintln!("skipping: TEST_DATABASE_URL is not set");
            return;
        };
        let job_id = harness.queued_job().await;

        let waiters: Vec<_> = (0..4)
            .map(|_| {
                let coordinator = harness.coordinator.clone();
                tokio::spawn(async move {
                    let started = StdInstant::now();
                    let job = coordinator
                        .await_job(job_id, Duration::from_secs(30), |job| {
                            job_is_finished(job.status)
                        })
                        .await
                        .unwrap()
                        .unwrap();
                    (job.status, started.elapsed())
                })
            })
            .collect();

        tokio::time::sleep(Duration::from_millis(20)).await;
        harness
            .coordinator
            .set_job_completed(job_id, "report-done".to_string())
            .await;

        for waiter in waiters {
            let (status, elapsed) = waiter.await.unwrap();
            assert_eq!(status, JobStatus::Completed);
            assert!(elapsed < WOKEN_PROMPTLY, "took {elapsed:?}");
        }
        assert_eq!(
            harness.coordinator.events.tracked_jobs(),
            0,
            "every waiter must deregister when it returns",
        );
        harness.drop_schema().await;
    }

    /// A waiter that gives up is the easiest way to leak a registration, so it is
    /// checked explicitly: it must hand back the freshest record it saw *and*
    /// leave the map empty.
    #[tokio::test]
    async fn a_waiter_that_times_out_returns_the_latest_record_and_deregisters() {
        let Some(harness) = harness().await else {
            eprintln!("skipping: TEST_DATABASE_URL is not set");
            return;
        };
        let job_id = harness.queued_job().await;
        harness.coordinator.set_job_running(job_id).await;

        let job = harness
            .coordinator
            .await_job(job_id, Duration::from_millis(50), |job| {
                job_is_finished(job.status)
            })
            .await
            .unwrap()
            .unwrap();

        assert_eq!(job.status, JobStatus::Running);
        assert_eq!(harness.coordinator.events.tracked_jobs(), 0);
        harness.drop_schema().await;
    }

    #[tokio::test]
    async fn awaiting_an_unknown_job_reports_it_missing_and_deregisters() {
        let Some(harness) = harness().await else {
            eprintln!("skipping: TEST_DATABASE_URL is not set");
            return;
        };

        let job = harness
            .coordinator
            .await_job(Uuid::new_v4(), Duration::from_secs(30), |job| {
                job_is_finished(job.status)
            })
            .await
            .unwrap();

        assert!(job.is_none());
        assert_eq!(harness.coordinator.events.tracked_jobs(), 0);
        harness.drop_schema().await;
    }

    /// What a client asks for right after "completed" has to be there already.
    #[tokio::test]
    async fn completion_follows_every_report_and_tree() {
        let Some(harness) = harness().await else {
            return;
        };
        let coordinator = harness.coordinator.clone();
        let reference = RepoRef {
            default_head: true,
            provider: RepositoryProvider::GitHub,
            owner: "octo".into(),
            repo: "done".into(),
            ref_name: "main".into(),
            commit_sha: "abc123".into(),
            html_url: "https://github.com/octo/done".into(),
            stars: None,
            renamed_from: None,
        };
        coordinator
            .store
            .record_repository_ref(&reference)
            .await
            .unwrap();
        let output = |name: &str, options: AnalysisOptions| {
            analyzer::AnalysisOutput {
            report: Report {
                id: format!("{name}-report"),
                repository: Repository {
                    provider: reference.provider,
                    owner: reference.owner.clone(),
                    name: reference.repo.clone(),
                    html_url: reference.html_url.clone(),
                    stars: None,
                },
                ref_name: reference.ref_name.clone(),
                commit_sha: reference.commit_sha.clone(),
                generated_at: chrono::Utc::now(),
                duration_ms: 0,
                cached: false,
                tokei_version: "test".into(),
                analysis_key: analyzer::analysis_key(&options),
                analysis_options: options,
                counting_policy: None,
                languages: vec![],
                total: Default::default(),
            },
            tree: serde_json::from_value(serde_json::json!({
                "reportId": format!("{name}-report"),
                "maxDepth": 1,
                "maxChildrenPerDir": 1,
                "totalDirs": 0,
                "truncated": false,
                "root": {"name": "done", "path": "", "stats": crate::models::LanguageStats::default()},
            }))
            .unwrap(),
        }
        };
        let presets: Vec<_> = AnalysisOptions::named_presets()
            .into_iter()
            .map(|(name, options)| (name, output(name, options)))
            .collect();
        let requested = output("standard", AnalysisOptions::canonical());

        let job_id = harness.queued_job().await;
        let worker = tokio::spawn({
            let coordinator = coordinator.clone();
            async move {
                complete_job(
                    &coordinator,
                    job_id,
                    requested.report,
                    Some(requested.tree),
                    presets,
                    AnalysisSource::Web,
                    true,
                )
                .await
            }
        });
        let job = coordinator
            .await_job(job_id, Duration::from_secs(30), |job| {
                job_is_finished(job.status)
            })
            .await
            .unwrap()
            .unwrap();
        assert_eq!(job.status, JobStatus::Completed);
        assert_eq!(job.report_id.as_deref(), Some("standard-report"));
        let saved = coordinator
            .load_preset_reports(reference.provider, "octo", "done", "abc123")
            .await
            .unwrap();
        assert_eq!(saved.len(), 3);
        for report in saved.values() {
            assert!(coordinator
                .store
                .report_tree_json(&report.id)
                .await
                .unwrap()
                .is_some());
        }

        worker.await.unwrap();
        let history = coordinator
            .store
            .sloc_history(reference.provider, "octo", "done")
            .await
            .unwrap();
        assert_eq!(history.len(), 1);

        // The requested report failing to save still fails the job: an id may
        // not be reused for different numbers.
        let mut changed = output("standard", AnalysisOptions::canonical()).report;
        changed.total.code = 1;
        let job_id = harness.queued_job().await;
        complete_job(
            &coordinator,
            job_id,
            changed,
            None,
            Vec::new(),
            AnalysisSource::Web,
            false,
        )
        .await;
        let job = coordinator.store.job(job_id).await.unwrap().unwrap();
        assert_eq!(job.status, JobStatus::Failed);

        harness.drop_schema().await;
    }

    #[tokio::test]
    async fn a_refused_reservation_fails_the_job() {
        let Some(harness) = harness().await else {
            return;
        };
        let coordinator = harness
            .coordinator
            .clone()
            .with_policy(crate::bandwidth::Policy {
                dir: Some("/nonexistent/octocounts-budget".into()),
                tracked: Vec::new(),
            });
        let job_id = harness.queued_job().await;
        coordinator
            .run_analysis_job(
                job_id,
                RepoRef {
                    default_head: true,
                    provider: RepositoryProvider::GitHub,
                    owner: "octo".into(),
                    repo: "broke".into(),
                    ref_name: "main".into(),
                    commit_sha: "abc123".into(),
                    html_url: "https://github.com/octo/broke".into(),
                    stars: None,
                    renamed_from: None,
                },
                AnalysisOptions::canonical(),
                "key".into(),
                (AnalysisSource::Web, "interactive"),
            )
            .await;
        let job = coordinator.store.job(job_id).await.unwrap().unwrap();
        assert_eq!(job.status, JobStatus::Failed);
        assert_eq!(job.error.unwrap().code, "bandwidth_budget");

        harness.drop_schema().await;
    }
}
