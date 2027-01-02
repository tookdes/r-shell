use crate::commands::GpuDetectionResult;
use std::future::Future;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

const NEGATIVE_TTL: Duration = Duration::from_secs(30);

#[derive(Default)]
struct State {
    details: Option<(Instant, GpuDetectionResult)>,
    working: Option<&'static str>,
}

impl State {
    fn fresh_details(&self) -> Option<&GpuDetectionResult> {
        self.details.as_ref().and_then(|(at, value)| {
            (value.available || at.elapsed() < NEGATIVE_TTL).then_some(value)
        })
    }
}

/// Owned by this SSH session, never by a reusable UI connection ID.
/// Stats may learn a working backend, but never substitute for a full hardware probe.
#[derive(Default)]
pub(crate) struct GpuDetectionCache(Mutex<State>);

impl GpuDetectionCache {
    pub(crate) async fn get_or_init<F, Fut>(&self, probe: F) -> GpuDetectionResult
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = GpuDetectionResult>,
    {
        // Only this session's detection is serialized. Cancellation drops the guard,
        // and a late probe on a retired session cannot write to its replacement.
        let mut state = self.0.lock().await;
        if let Some(result) = state.fresh_details() {
            return result.clone();
        }
        let result = probe().await;
        state.details = Some((Instant::now(), result.clone()));
        result
    }

    pub(crate) async fn working_method(&self) -> Option<String> {
        let state = self.0.lock().await;
        state.working.map(str::to_owned).or_else(|| {
            state
                .fresh_details()
                .map(|result| result.detection_method.clone())
        })
    }

    pub(crate) async fn record_working_method(&self, method: &'static str) {
        let mut state = self.0.lock().await;
        state.working = Some(method);
        if state
            .details
            .as_ref()
            .is_some_and(|(_, value)| !value.available)
        {
            state.details = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::{GpuInfo, GpuVendor};
    fn result(method: &str) -> GpuDetectionResult {
        let available = method != "none";
        let vendor = if available {
            GpuVendor::Nvidia
        } else {
            GpuVendor::Unknown
        };
        GpuDetectionResult {
            available,
            vendor: vendor.clone(),
            detection_method: method.into(),
            gpus: if available {
                vec![GpuInfo {
                    index: 0,
                    vendor,
                    name: "GPU".into(),
                    driver_version: Some("550".into()),
                    cuda_version: Some("12.4".into()),
                }]
            } else {
                vec![]
            },
        }
    }

    #[tokio::test]
    async fn sampling_first_preserves_details_and_retired_session_cannot_fill_replacement() {
        let old = GpuDetectionCache::default();
        let fresh = GpuDetectionCache::default();
        let (begun, started) = tokio::sync::oneshot::channel();
        let (finish, resume) = tokio::sync::oneshot::channel();
        let old_probe = old.get_or_init(|| async {
            begun.send(()).unwrap();
            resume.await.unwrap();
            result("none")
        });
        let replacement = async {
            started.await.unwrap();
            fresh.record_working_method("nvidia-smi").await;
            let detected = fresh.get_or_init(|| async { result("nvidia-smi") }).await;
            assert_eq!(detected.gpus[0].driver_version.as_deref(), Some("550"));
            assert_eq!(detected.gpus[0].cuda_version.as_deref(), Some("12.4"));
            finish.send(()).unwrap();
        };
        tokio::join!(old_probe, replacement);
        old.record_working_method("sysfs").await;
        assert_eq!(fresh.working_method().await.as_deref(), Some("nvidia-smi"));
        assert!(
            fresh
                .get_or_init(|| async { panic!("already probed") })
                .await
                .available
        );
    }

    #[tokio::test]
    async fn negative_detection_is_retryable_after_a_transient_failure() {
        let cache = GpuDetectionCache::default();
        assert!(
            !cache
                .get_or_init(|| async { result("none") })
                .await
                .available
        );
        assert_eq!(cache.working_method().await.as_deref(), Some("none"));
        cache.0.lock().await.details.as_mut().unwrap().0 = Instant::now() - NEGATIVE_TTL;
        assert!(cache.working_method().await.is_none());
        assert!(
            cache
                .get_or_init(|| async { result("nvidia-smi") })
                .await
                .available
        );
    }
}
