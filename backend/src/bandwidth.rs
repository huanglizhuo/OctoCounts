//! Reserve compressed archive bytes before opening or extending a download.
//! Unused credit is returned on drop. A crashed worker leaves a conservative charge.
use chrono::{NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
};

const BLOCK: u64 = 8 * 1024 * 1024;
const EXHAUSTED: &str = "archive bandwidth budget exhausted; try again later";

#[derive(Default, Clone)]
pub struct Policy {
    pub(crate) dir: Option<PathBuf>,
    pub tracked: Vec<(String, String, String)>,
}

impl Policy {
    pub fn from_env() -> anyhow::Result<Self> {
        let dir = std::env::var_os("ARCHIVE_BUDGET_DIR").map(PathBuf::from);
        let mut tracked = vec![];
        for entry in std::env::var("SLOC_TRACKED_REPOS")
            .unwrap_or_default()
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let (kind, slug) = entry
                .split_once(':')
                .ok_or_else(|| anyhow::anyhow!("expected kind:owner/repo"))?;
            let (owner, repo) = slug
                .split_once('/')
                .ok_or_else(|| anyhow::anyhow!("expected owner/repo"))?;
            anyhow::ensure!(
                matches!(kind, "forward" | "repair" | "backfill")
                    && !owner.is_empty()
                    && !repo.is_empty()
                    && !repo.contains('/'),
                "invalid SLOC_TRACKED_REPOS entry"
            );
            tracked.push((kind.to_owned(), owner.to_owned(), repo.to_owned()));
        }
        anyhow::ensure!(
            tracked.is_empty() || dir.is_some(),
            "automatic sampling requires an archive budget"
        );
        Ok(Self { dir, tracked })
    }

    pub fn reserve(&self, kind: &'static str) -> io::Result<Option<Credit>> {
        let Some(dir) = &self.dir else {
            return Ok(None);
        };
        let mut credit = Credit {
            dir: dir.clone(),
            kind,
            day: Utc::now().date_naive(),
            left: 0,
            epoch: 0,
        };
        credit.extend()?;
        Ok(Some(credit))
    }
}

#[derive(Deserialize)]
struct Meter {
    timestamp: i64,
    remaining: u64,
    background_daily: u64,
    archive_daily: u64,
    archive_monthly: u64,
}

#[derive(Default, Deserialize, Serialize)]
struct Ledger {
    days: BTreeMap<NaiveDate, BTreeMap<String, u64>>,
    #[serde(default)]
    deferred: BTreeMap<NaiveDate, BTreeMap<String, u64>>,
    epoch: i64,
    issued: u64,
}

fn update<T>(
    dir: &Path,
    day: NaiveDate,
    f: impl FnOnce(&mut Ledger) -> io::Result<T>,
) -> io::Result<T> {
    let dir = dir.join("ledger");
    let lock = File::options()
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join("lock"))?;
    lock.lock()?;
    // One byte per update, for tests to count.
    #[cfg(test)]
    io::Write::write_all(
        &mut File::options()
            .append(true)
            .create(true)
            .open(dir.join("updates"))?,
        b".",
    )?;
    let path = dir.join(day.format("%Y-%m.json").to_string());
    let mut ledger = match fs::read(&path) {
        Ok(data) => serde_json::from_slice(&data)?,
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ledger::default(),
        Err(e) => return Err(e),
    };
    let result = f(&mut ledger)?;
    let mut temp = tempfile::NamedTempFile::new_in(&dir)?;
    serde_json::to_writer(&mut temp, &ledger)?;
    temp.as_file().sync_all()?;
    temp.persist(path)?;
    File::open(dir)?.sync_all()?;
    Ok(result)
}

pub struct Credit {
    dir: PathBuf,
    kind: &'static str,
    day: NaiveDate,
    left: u64,
    epoch: i64,
}

impl Credit {
    fn extend(&mut self) -> io::Result<()> {
        let now = Utc::now();
        let day = now.date_naive();
        let (bytes, epoch) = update(&self.dir, day, |l| {
            let meter: Meter = serde_json::from_slice(&fs::read(self.dir.join("meter.json"))?)?;
            if !(0..=120).contains(&(now.timestamp() - meter.timestamp)) {
                return Err(io::Error::other("host bandwidth meter is stale"));
            }
            if l.epoch != meter.timestamp {
                l.epoch = meter.timestamp;
                l.issued = 0;
            }
            let month: u64 = l.days.values().flat_map(|s| s.values()).sum();
            let today = l.days.entry(day).or_default();
            let daily: u64 = today.values().sum();
            let mut available = meter
                .archive_daily
                .saturating_sub(daily)
                .min(meter.archive_monthly.saturating_sub(month))
                .min(meter.remaining.saturating_sub(l.issued));
            if self.kind != "interactive" {
                let background = daily - today.get("interactive").copied().unwrap_or_default();
                // Keep one background day's worth of headroom for users even
                // if the host meter or monthly limit becomes the binding cap.
                available = available
                    .saturating_sub(meter.background_daily)
                    .min(meter.background_daily.saturating_sub(background));
            }
            let bytes = BLOCK.min(available);
            if bytes == 0 {
                *l.deferred
                    .entry(day)
                    .or_default()
                    .entry(self.kind.to_owned())
                    .or_default() += 1;
                return Ok((0, meter.timestamp));
            }
            *today.entry(self.kind.to_owned()).or_default() += bytes;
            l.issued += bytes;
            Ok((bytes, meter.timestamp))
        })?;
        if bytes == 0 {
            return Err(io::Error::other(EXHAUSTED));
        }
        self.day = day;
        self.left = bytes;
        self.epoch = epoch;
        Ok(())
    }
}

impl Drop for Credit {
    fn drop(&mut self) {
        if self.left == 0 {
            return;
        }
        if let Err(error) = update(&self.dir, self.day, |l| {
            let used = l
                .days
                .get_mut(&self.day)
                .and_then(|s| s.get_mut(self.kind))
                .ok_or_else(|| io::Error::other("missing archive reservation"))?;
            *used = used
                .checked_sub(self.left)
                .ok_or_else(|| io::Error::other("invalid archive reservation"))?;
            if l.epoch == self.epoch {
                l.issued = l.issued.saturating_sub(self.left);
            }
            Ok(())
        }) {
            tracing::error!(%error, "could not refund unused archive credit");
        }
    }
}

/// Several readers may draw on one credit; each ledger update costs two fsyncs.
pub struct MeteredReader {
    pub archive: Box<dyn Read + Send>,
    pub credit: Arc<Mutex<Credit>>,
    pub denied: Arc<std::sync::atomic::AtomicBool>,
}

fn lock(credit: &Mutex<Credit>) -> MutexGuard<'_, Credit> {
    credit.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Read for MeteredReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        // Claim before reading and never hold the lock across the network.
        let (claim, day, epoch) = {
            let mut credit = lock(&self.credit);
            if credit.left == 0 {
                credit.extend().inspect_err(|_| {
                    self.denied
                        .store(true, std::sync::atomic::Ordering::Relaxed)
                })?;
            }
            let claim = buf.len().min(credit.left as usize);
            credit.left -= claim as u64;
            (claim, credit.day, credit.epoch)
        };
        let result = self.archive.read(&mut buf[..claim]);
        let used = result.as_ref().map_or(0, |n| *n);
        let mut credit = lock(&self.credit);
        // Unused bytes of an earlier day or meter epoch stay charged: refunding
        // them from the current one would undercount it.
        if (credit.day, credit.epoch) == (day, epoch) {
            credit.left += (claim - used) as u64;
        }
        result
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// A ledger in a temporary directory with `daily` bytes to hand out.
    pub(crate) fn budget(daily: u64) -> (tempfile::TempDir, Policy) {
        let tmp = tempfile::tempdir().unwrap();
        fs::create_dir(tmp.path().join("ledger")).unwrap();
        set_meter(tmp.path(), Utc::now().timestamp(), daily);
        let policy = Policy {
            dir: Some(tmp.path().into()),
            tracked: vec![],
        };
        (tmp, policy)
    }

    fn set_meter(dir: &Path, timestamp: i64, daily: u64) {
        let meter = serde_json::json!({"timestamp":timestamp,"remaining":daily,
            "archive_daily":daily,"archive_monthly":daily,"background_daily":0});
        fs::write(dir.join("meter.json"), meter.to_string()).unwrap();
    }

    /// Bytes charged over all days, and how often the ledger was written.
    pub(crate) fn charged(dir: &Path) -> (u64, u64) {
        let dir = dir.join("ledger");
        let total = fs::read_dir(&dir)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
            .map(|path| {
                let ledger: Ledger = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
                ledger
                    .days
                    .values()
                    .flat_map(|day| day.values())
                    .sum::<u64>()
            })
            .sum();
        (total, fs::metadata(dir.join("updates")).unwrap().len())
    }
    #[test]
    fn each_binding_limit_protects_interactive_headroom() {
        for (remaining, daily, monthly) in [(5, 20, 30), (20, 5, 30), (20, 30, 5)] {
            let tmp = tempfile::tempdir().unwrap();
            fs::create_dir(tmp.path().join("ledger")).unwrap();
            let meter = serde_json::json!({"timestamp":Utc::now().timestamp(),"remaining":remaining,
                "archive_daily":daily,"archive_monthly":monthly,"background_daily":3});
            fs::write(tmp.path().join("meter.json"), meter.to_string()).unwrap();
            let policy = Policy {
                dir: Some(tmp.path().into()),
                tracked: vec![],
            };
            let automatic = policy.reserve("seed").unwrap().unwrap();
            assert_eq!(automatic.left, 2);
            assert!(policy.reserve("backfill").is_err());
            assert_eq!(policy.reserve("interactive").unwrap().unwrap().left, 3);
        }
    }

    #[test]
    fn concurrent_credit_restart_failure_and_background_limits() {
        let tmp = tempfile::tempdir().unwrap();
        fs::create_dir(tmp.path().join("ledger")).unwrap();
        let meter = serde_json::json!({"timestamp":Utc::now().timestamp(),"remaining":11,"archive_daily":10,"archive_monthly":12,"background_daily":3});
        fs::write(tmp.path().join("meter.json"), meter.to_string()).unwrap();
        let p = Policy {
            dir: Some(tmp.path().into()),
            tracked: vec![],
        };
        let mut bg = p.reserve("forward").unwrap().unwrap();
        assert_eq!(bg.left, 3);
        assert!(p.reserve("backfill").is_err());
        let mut fg = p.reserve("interactive").unwrap().unwrap();
        assert_eq!(fg.left, 7);
        assert!(p.reserve("interactive").is_err());
        fg.left -= 5;
        drop(fg);
        bg.left = 0;
        drop(bg);
        assert_eq!(p.clone().reserve("interactive").unwrap().unwrap().left, 2);
        fs::remove_file(tmp.path().join("meter.json")).unwrap();
        assert!(p.reserve("interactive").is_err());
    }

    fn metered(credit: &Arc<Mutex<Credit>>, archive: impl Read + Send + 'static) -> MeteredReader {
        MeteredReader {
            archive: Box::new(archive),
            credit: credit.clone(),
            denied: Arc::default(),
        }
    }

    struct Broken;
    impl Read for Broken {
        fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
            Err(io::Error::other("connection lost"))
        }
    }

    #[test]
    fn threads_share_one_credit_across_blocks() {
        let (tmp, policy) = budget(1 << 30);
        let credit = Arc::new(Mutex::new(policy.reserve("interactive").unwrap().unwrap()));
        const EACH: u64 = 5 * 1024 * 1024 + 3;
        std::thread::scope(|scope| {
            for _ in 0..4 {
                let mut reader = metered(&credit, io::repeat(0).take(EACH).chain(Broken));
                scope.spawn(move || {
                    let mut buffer = vec![0; 64 * 1024];
                    let mut read = 0;
                    while let Ok(n) = reader.read(&mut buffer) {
                        read += n as u64;
                    }
                    assert_eq!(read, EACH);
                });
            }
        });
        drop(credit);
        // Three blocks and one refund.
        assert_eq!(charged(tmp.path()), (4 * EACH, 4));
    }

    /// Another reader extends the credit while this one is on the network.
    #[test]
    fn bytes_unused_across_an_epoch_change_stay_charged() {
        struct Overtaken(PathBuf, i64, MeteredReader);
        impl Read for Overtaken {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                set_meter(&self.0, self.1, 1 << 30);
                self.2.read(&mut [0])?;
                Ok(0)
            }
        }
        let (tmp, policy) = budget(1 << 30);
        // The meter's timestamp is the epoch, so the two readings are a second
        // apart by construction and not by when the clock is asked.
        let first = Utc::now().timestamp();
        set_meter(tmp.path(), first, 1 << 30);
        let credit = Arc::new(Mutex::new(policy.reserve("interactive").unwrap().unwrap()));
        let other = metered(&credit, io::repeat(0));
        let next = Overtaken(tmp.path().into(), first - 1, other);
        let mut reader = metered(&credit, next);
        assert_eq!(reader.read(&mut vec![0; BLOCK as usize]).unwrap(), 0);
        drop((reader, credit));
        assert_eq!(charged(tmp.path()).0, BLOCK + 1);
    }
}
