use std::sync::Arc;

use tokio::sync::{Notify, OwnedSemaphorePermit, Semaphore, SemaphorePermit, TryAcquireError};

use super::MAX_QUEUED_ANALYSES;

pub(super) struct AnalysisSlots {
    pub(super) admission: Arc<Semaphore>,
    background_admission: Arc<Semaphore>,
    workers: Semaphore,
    background_workers: Semaphore,
    released: Notify,
}

pub(super) struct Admission {
    _total: OwnedSemaphorePermit,
    _background: Option<OwnedSemaphorePermit>,
}

// Rust drops fields in declaration order. Return both permits before waking
// background waiters so they observe the newly available capacity.
pub(super) struct Worker<'a> {
    _worker: SemaphorePermit<'a>,
    _background: Option<SemaphorePermit<'a>>,
    _wake: WakeOnDrop<'a>,
}

struct WakeOnDrop<'a>(&'a Notify);

impl Drop for WakeOnDrop<'_> {
    fn drop(&mut self) {
        self.0.notify_waiters();
    }
}

impl AnalysisSlots {
    pub(super) fn new(concurrency: usize) -> Self {
        let background_workers = concurrency.saturating_sub(1).max(1);
        Self {
            admission: Arc::new(Semaphore::new(concurrency + MAX_QUEUED_ANALYSES)),
            background_admission: Arc::new(Semaphore::new(
                background_workers + MAX_QUEUED_ANALYSES / 2,
            )),
            workers: Semaphore::new(concurrency),
            background_workers: Semaphore::new(background_workers),
            released: Notify::new(),
        }
    }

    pub(super) fn try_admit(&self, background: bool) -> Option<Admission> {
        let background = if background {
            Some(self.background_admission.clone().try_acquire_owned().ok()?)
        } else {
            None
        };
        Some(Admission {
            _total: self.admission.clone().try_acquire_owned().ok()?,
            _background: background,
        })
    }

    pub(super) async fn worker(&self, background: bool) -> Option<Worker<'_>> {
        let wake = WakeOnDrop(&self.released);
        let (worker, background) = if background {
            let background = self.background_workers.acquire().await.ok()?;
            loop {
                // Register before checking to avoid missing a release. Only
                // users queue on the shared semaphore, so Tokio assigns freed
                // permits to them before a background try_acquire can succeed.
                let released = self.released.notified();
                match self.workers.try_acquire() {
                    Ok(worker) => break (worker, Some(background)),
                    Err(TryAcquireError::Closed) => return None,
                    Err(TryAcquireError::NoPermits) => released.await,
                }
            }
        } else {
            (self.workers.acquire().await.ok()?, None)
        };
        Some(Worker {
            _worker: worker,
            _background: background,
            _wake: wake,
        })
    }

    #[cfg(test)]
    pub(super) fn close(&self) {
        self.workers.close();
        self.background_workers.close();
        self.released.notify_waiters();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::poll;
    use std::task::Poll;

    #[tokio::test]
    async fn queued_user_precedes_earlier_background_on_single_worker() {
        let slots = AnalysisSlots::new(1);
        let running = slots.worker(false).await.unwrap();
        let mut automatic = Box::pin(slots.worker(true));
        let mut normal = Box::pin(slots.worker(false));
        assert!(poll!(&mut automatic).is_pending());
        assert!(poll!(&mut normal).is_pending());
        drop(running);
        assert!(poll!(&mut automatic).is_pending());
        let Poll::Ready(Some(user)) = poll!(&mut normal) else {
            panic!("user must go first")
        };
        drop(user);
        assert!(matches!(poll!(&mut automatic), Poll::Ready(Some(_))));
    }

    #[tokio::test]
    async fn automatic_work_leaves_room_for_users_in_admission_and_execution() {
        let slots = AnalysisSlots::new(2);
        let admitted: Vec<_> = std::iter::from_fn(|| slots.try_admit(true)).collect();
        assert_eq!(admitted.len(), 1 + MAX_QUEUED_ANALYSES / 2);
        assert!(slots.try_admit(false).is_some());
        let first = slots.worker(true).await.unwrap();
        let mut second = Box::pin(slots.worker(true));
        assert!(poll!(&mut second).is_pending());
        let user = slots.worker(false).await.unwrap();
        drop(first);
        assert!(matches!(poll!(&mut second), Poll::Ready(Some(_))));
        drop(user);
    }
}
