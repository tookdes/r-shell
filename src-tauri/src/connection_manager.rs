use crate::commands::GpuDetectionResult;
use crate::desktop_protocol::{DesktopConnectRequest, DesktopProtocol, FrameUpdate};
use crate::ftp_client::FtpClient;
use crate::os_detect::OsInfoCache;
use crate::rdp_client::RdpClient;
use crate::sftp_client::StandaloneSftpClient;
use crate::ssh::{PtyInput, PtySession, SshClient, SshConfig};
use crate::vnc_client::VncClient;
use anyhow::Result;
use std::collections::HashMap;
use std::future::Future;
use std::sync::Arc;
use tokio::sync::{mpsc, oneshot, Mutex, OnceCell, RwLock};
use tokio_util::sync::CancellationToken;

/// Per-connection GPU detection cache.
///
/// Mirrors `OsInfoCache`: uses one `OnceCell` per connection so concurrent
/// `detect_gpu` callers coalesce onto a single in-flight probe, while also
/// supporting fast non-blocking reads (`get`) and updates (`set`) from
/// `get_gpu_stats` fallback paths.
pub struct GpuDetectionCache {
    cells: Arc<Mutex<HashMap<String, Arc<OnceCell<GpuDetectionResult>>>>>,
}

impl Default for GpuDetectionCache {
    fn default() -> Self {
        Self::new()
    }
}

impl GpuDetectionCache {
    pub fn new() -> Self {
        Self {
            cells: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Return the cached GPU detection result if already populated for `connection_id`.
    pub async fn get(&self, connection_id: &str) -> Option<GpuDetectionResult> {
        let cell = {
            let cells = self.cells.lock().await;
            cells.get(connection_id).cloned()
        };
        cell.and_then(|c| c.get().cloned())
    }

    /// Return the cached GPU detection result, running `init` at most once per connection.
    pub async fn get_or_init<F, Fut>(&self, connection_id: &str, init: F) -> GpuDetectionResult
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = GpuDetectionResult>,
    {
        let cell = {
            let mut cells = self.cells.lock().await;
            cells
                .entry(connection_id.to_string())
                .or_insert_with(|| Arc::new(OnceCell::new()))
                .clone()
        };
        cell.get_or_init(init).await.clone()
    }

    /// Insert or replace the cached GPU detection result for `connection_id`.
    pub async fn set(&self, connection_id: &str, result: GpuDetectionResult) {
        let mut cells = self.cells.lock().await;
        cells.insert(connection_id.to_string(), Arc::new(OnceCell::from(result)));
    }

    /// Remove cached GPU detection info when a connection is closed.
    pub async fn remove(&self, connection_id: &str) {
        self.cells.lock().await.remove(connection_id);
    }
}

type DesktopClient = Arc<RwLock<Box<dyn DesktopProtocol>>>;
type DesktopConnectionMap = Arc<RwLock<HashMap<String, DesktopClient>>>;

pub struct ConnectionManager {
    connections: Arc<RwLock<HashMap<String, Arc<RwLock<SshClient>>>>>,
    pty_sessions: Arc<RwLock<HashMap<String, Arc<PtySession>>>>,
    /// Generation counter per connection_id — incremented on each StartPty.
    /// Used to prevent a stale Close from killing a newly created session.
    pty_generations: Arc<RwLock<HashMap<String, u64>>>,
    pending_connections: Arc<RwLock<HashMap<String, CancellationToken>>>,
    /// Standalone SFTP connections (no PTY)
    sftp_connections: Arc<RwLock<HashMap<String, Arc<RwLock<StandaloneSftpClient>>>>>,
    /// FTP/FTPS connections
    ftp_connections: Arc<RwLock<HashMap<String, Arc<tokio::sync::Mutex<FtpClient>>>>>,
    /// Remote desktop (RDP/VNC) connections
    desktop_connections: DesktopConnectionMap,
    /// Track protocol type per connection ID ("SSH", "SFTP", "FTP", "RDP", "VNC")
    connection_types: Arc<RwLock<HashMap<String, String>>>,
    // (see type alias above for `desktop_connections`)
    /// Cached OS info per SSH connection (auto-detected on first monitoring call)
    os_info_cache: OsInfoCache,
    /// Cached GPU detection info per SSH connection (populated by `detect_gpu` / `get_gpu_stats`)
    gpu_detection_cache: GpuDetectionCache,
    /// Per-connection cancellation for in-flight file transfers.
    transfer_tokens: Arc<RwLock<HashMap<String, CancellationToken>>>,
}

impl ConnectionManager {
    pub fn new() -> Self {
        Self {
            connections: Arc::new(RwLock::new(HashMap::new())),
            pty_sessions: Arc::new(RwLock::new(HashMap::new())),
            pty_generations: Arc::new(RwLock::new(HashMap::new())),
            pending_connections: Arc::new(RwLock::new(HashMap::new())),
            sftp_connections: Arc::new(RwLock::new(HashMap::new())),
            ftp_connections: Arc::new(RwLock::new(HashMap::new())),
            desktop_connections: Arc::new(RwLock::new(HashMap::new())),
            connection_types: Arc::new(RwLock::new(HashMap::new())),
            os_info_cache: OsInfoCache::new(),
            gpu_detection_cache: GpuDetectionCache::new(),
            transfer_tokens: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    pub async fn create_connection(&self, connection_id: String, config: SshConfig) -> Result<()> {
        let mut client = SshClient::new();
        let cancel_token = self
            .register_pending_connection(&connection_id)
            .await
            .ok_or_else(|| {
                anyhow::anyhow!(
                    "A connection attempt for '{}' is already in progress",
                    connection_id
                )
            })?;

        let connect_result = tokio::select! {
            biased;
            _ = cancel_token.cancelled() => Err(anyhow::anyhow!("Connection cancelled by user")),
            res = client.connect(&config) => res,
        };

        // Final cancellation check and publication are serialized by the
        // pending registry lock. A close racing a just-finished connect either
        // cancels before publication or waits and then removes the published
        // connection; it can never strand a session behind a closed tab.
        let mut pending = self.pending_connections.write().await;
        if cancel_token.is_cancelled() {
            pending.remove(&connection_id);
            return Err(anyhow::anyhow!("Connection cancelled by user"));
        }

        match connect_result {
            Ok(()) => {
                let mut connections = self.connections.write().await;
                connections.insert(connection_id.clone(), Arc::new(RwLock::new(client)));
                pending.remove(&connection_id);
                Ok(())
            }
            Err(error) => {
                pending.remove(&connection_id);
                Err(error)
            }
        }
    }

    async fn register_pending_connection(&self, connection_id: &str) -> Option<CancellationToken> {
        let token = CancellationToken::new();
        let mut pending = self.pending_connections.write().await;
        if pending.contains_key(connection_id) {
            return None;
        }
        pending.insert(connection_id.to_string(), token.clone());
        Some(token)
    }

    #[cfg(test)]
    async fn clear_pending_connection(&self, connection_id: &str) {
        let mut pending = self.pending_connections.write().await;
        pending.remove(connection_id);
    }

    pub async fn cancel_pending_connection(&self, connection_id: &str) -> bool {
        let pending = self.pending_connections.read().await;
        if let Some(token) = pending.get(connection_id) {
            token.cancel();
            true
        } else {
            false
        }
    }

    pub async fn get_connection(&self, connection_id: &str) -> Option<Arc<RwLock<SshClient>>> {
        let connections = self.connections.read().await;
        connections.get(connection_id).cloned()
    }

    pub async fn close_connection(&self, connection_id: &str) -> Result<()> {
        // Closing a pending tab must cancel the in-flight dial as well as any
        // already-published connection. Keeping this in the backend makes every
        // frontend close path race-safe.
        self.cancel_pending_connection(connection_id).await;
        self.abort_transfers(connection_id).await;
        // Detach both handles atomically with respect to PTY reservation/publication.
        // Never hold a global guard while disconnecting or waiting on a client.
        let client = {
            let mut connections = self.connections.write().await;
            let client = connections.remove(connection_id);
            if let Some(old_session) = self.pty_sessions.write().await.remove(connection_id) {
                old_session.cancel.cancel();
                tracing::info!("Cancelled PTY session while closing {}", connection_id);
            }
            self.os_info_cache.remove(connection_id).await;
            self.gpu_detection_cache.remove(connection_id).await;
            client
        };
        if let Some(client) = client {
            let mut client = client.write().await;
            client.disconnect().await?;
        }
        Ok(())
    }

    /// Access the OS info cache (for distro-aware monitoring commands).
    pub fn os_info_cache(&self) -> &OsInfoCache {
        &self.os_info_cache
    }

    /// Access the per-connection GPU detection cache.
    pub fn gpu_detection_cache(&self) -> &GpuDetectionCache {
        &self.gpu_detection_cache
    }

    /// Close every SSH/SFTP/FTP/desktop connection and cancel PTY + transfers.
    pub async fn close_all_connections(&self) {
        self.abort_all_transfers().await;

        let connection_ids: Vec<String> = {
            let connections = self.connections.read().await;
            connections.keys().cloned().collect()
        };
        for connection_id in connection_ids {
            if let Err(error) = self.close_connection(&connection_id).await {
                tracing::warn!("Failed to close connection {}: {}", connection_id, error);
            }
        }

        let sftp_ids: Vec<String> = {
            let sftp = self.sftp_connections.read().await;
            sftp.keys().cloned().collect()
        };
        for connection_id in sftp_ids {
            if let Err(error) = self.close_sftp_connection(&connection_id).await {
                tracing::warn!("Failed to close SFTP {}: {}", connection_id, error);
            }
        }

        let ftp_ids: Vec<String> = {
            let ftp = self.ftp_connections.read().await;
            ftp.keys().cloned().collect()
        };
        for connection_id in ftp_ids {
            if let Err(error) = self.close_ftp_connection(&connection_id).await {
                tracing::warn!("Failed to close FTP {}: {}", connection_id, error);
            }
        }

        let desktop_ids: Vec<String> = {
            let desktop = self.desktop_connections.read().await;
            desktop.keys().cloned().collect()
        };
        for connection_id in desktop_ids {
            if let Err(error) = self.close_desktop_connection(&connection_id).await {
                tracing::warn!("Failed to close desktop {}: {}", connection_id, error);
            }
        }

        // Cancel any leftover PTY sessions not paired with a connection entry.
        let mut pty_sessions = self.pty_sessions.write().await;
        for (connection_id, session) in pty_sessions.drain() {
            session.cancel.cancel();
            tracing::info!("Cancelled orphaned PTY session for {}", connection_id);
        }
    }

    pub async fn list_connections(&self) -> Vec<String> {
        let connections = self.connections.read().await;
        connections.keys().cloned().collect()
    }

    // ===== PTY Connection Management (Interactive Terminal) =====

    /// Start a PTY shell connection (like ttyd does)
    /// Enables interactive commands: vim, less, more, top, htop, etc.
    pub async fn start_pty_connection(
        &self,
        connection_id: &str,
        cols: u32,
        rows: u32,
    ) -> Result<u64> {
        // Reserve against the current client. Lock order for these short sections
        // is connections -> generations -> sessions; no network I/O under them.
        let (client, current_gen) = {
            let connections = self.connections.read().await;
            let client = connections
                .get(connection_id)
                .cloned()
                .ok_or_else(|| anyhow::anyhow!("Connection not found"))?;
            let mut generations = self.pty_generations.write().await;
            let generation = generations.entry(connection_id.to_string()).or_insert(0);
            *generation += 1;
            if let Some(old_session) = self.pty_sessions.write().await.remove(connection_id) {
                old_session.cancel.cancel();
            }
            (client, *generation)
        };

        let pty = client
            .read()
            .await
            .create_pty_session(connection_id, current_gen, cols, rows)
            .await?;
        self.publish_pty(connection_id, &client, pty).await?;
        Ok(current_gen)
    }

    async fn publish_pty(
        &self,
        connection_id: &str,
        client: &Arc<RwLock<SshClient>>,
        pty: PtySession,
    ) -> Result<()> {
        // Setup can finish after close, reconnect with the same ID, or another
        // StartPty. Never let a stale setup replace the current generation.
        let connections = self.connections.read().await;
        let generations = self.pty_generations.read().await;
        let current = connections
            .get(connection_id)
            .is_some_and(|live| Arc::ptr_eq(live, client));
        if !current || generations.get(connection_id).copied() != Some(pty.generation) {
            pty.cancel.cancel();
            anyhow::bail!("PTY start superseded");
        }
        self.pty_sessions
            .write()
            .await
            .insert(connection_id.to_string(), Arc::new(pty));
        Ok(())
    }

    /// Snapshot the session associated with the WebSocket's PTY generation.
    /// A stale socket must not inject bytes/barriers into a replacement PTY.
    async fn pty_for_input(
        &self,
        connection_id: &str,
        expected_generation: Option<u64>,
    ) -> Result<Arc<PtySession>> {
        let sessions = self.pty_sessions.read().await;
        let pty = sessions
            .get(connection_id)
            .cloned()
            .ok_or_else(|| anyhow::anyhow!("PTY connection not found"))?;
        if expected_generation.is_some_and(|generation| generation != pty.generation) {
            anyhow::bail!("Stale PTY input generation");
        }
        if pty.cancel.is_cancelled() {
            anyhow::bail!("PTY connection closed");
        }
        Ok(pty)
    }

    /// Send ordinary/binary data in order. During a legacy large paste, wait
    /// rather than silently drop it; cancellation unwinds a full-queue wait.
    pub async fn write_to_pty(
        &self,
        connection_id: &str,
        data: Vec<u8>,
        expected_generation: Option<u64>,
    ) -> Result<()> {
        let pty = self
            .pty_for_input(connection_id, expected_generation)
            .await?;
        match pty.input_tx.try_send(PtyInput::Data(data)) {
            Ok(_) => Ok(()),
            Err(mpsc::error::TrySendError::Full(data)) => tokio::select! {
                biased;
                _ = pty.cancel.cancelled() => Err(anyhow::anyhow!("PTY connection closed")),
                result = pty.input_tx.send(data) => result.map_err(|_| anyhow::anyhow!("PTY channel closed")),
            },
            Err(mpsc::error::TrySendError::Closed(_)) => Err(anyhow::anyhow!("PTY channel closed")),
        }
    }

    /// Admit a barrier without waiting for space in the input queue. The
    /// uploader sends one small batch then waits for the corresponding ack.
    /// A full queue is an explicit error, not a blocked WebSocket dispatcher.
    pub async fn enqueue_pty_input_barrier(
        &self,
        connection_id: &str,
        generation: u64,
    ) -> Result<(oneshot::Receiver<Result<(), String>>, CancellationToken)> {
        let pty = self.pty_for_input(connection_id, Some(generation)).await?;
        let (ack, receiver) = oneshot::channel();
        pty.input_tx
            .try_send(PtyInput::Barrier(ack))
            .map_err(|error| match error {
                mpsc::error::TrySendError::Full(_) => anyhow::anyhow!("PTY input queue full"),
                mpsc::error::TrySendError::Closed(_) => anyhow::anyhow!("PTY channel closed"),
            })?;
        Ok((receiver, pty.cancel.clone()))
    }

    /// Read data from PTY (output for display), event-driven with no idle polling.
    /// With no deadline this blocks until output arrives. A deadline is used only
    /// while the WebSocket reader already has pending bytes to preserve the 10ms
    /// small-output flush cadence.
    pub async fn read_from_pty(
        &self,
        connection_id: &str,
        max_wait: Option<std::time::Duration>,
    ) -> Result<Option<Vec<u8>>> {
        let pty = {
            let pty_sessions = self.pty_sessions.read().await;
            pty_sessions
                .get(connection_id)
                .cloned()
                .ok_or_else(|| anyhow::anyhow!("PTY connection not found"))?
        };

        let mut rx = pty.output_rx.lock().await;
        match max_wait {
            None => match rx.recv().await {
                Some(data) => Ok(Some(data)),
                None => Err(anyhow::anyhow!("PTY connection closed")),
            },
            Some(duration) => match tokio::time::timeout(duration, rx.recv()).await {
                Ok(Some(data)) => Ok(Some(data)),
                Ok(None) => Err(anyhow::anyhow!("PTY connection closed")),
                Err(_) => Ok(None),
            },
        }
    }

    /// Close PTY connection, but only if the generation matches.
    /// This prevents a stale Close (from a remounting component) from killing
    /// a newly created PTY session.
    pub async fn close_pty_connection(
        &self,
        connection_id: &str,
        expected_gen: Option<u64>,
    ) -> Result<()> {
        let mut generations = self.pty_generations.write().await;
        let mut pty_sessions = self.pty_sessions.write().await;
        if let Some(gen) = expected_gen {
            if generations
                .get(connection_id)
                .is_some_and(|live| *live != gen)
            {
                return Ok(());
            }
            if let Some(session) = pty_sessions.get(connection_id) {
                if session.generation != gen {
                    tracing::info!(
                        "Ignoring stale Close for {} (gen {} != current {})",
                        connection_id,
                        gen,
                        session.generation
                    );
                    return Ok(());
                }
            }
        }
        // A matching close can arrive before channel setup has published a session.
        if let Some(generation) = generations.get_mut(connection_id) {
            *generation += 1;
        }
        if let Some(session) = pty_sessions.remove(connection_id) {
            // Cancel the session so the WebSocket reader task stops immediately
            session.cancel.cancel();
        }
        Ok(())
    }

    /// Get the cancellation token for a PTY session (used by WebSocket reader tasks)
    pub async fn get_pty_cancel_token(
        &self,
        connection_id: &str,
        generation: u64,
    ) -> Option<CancellationToken> {
        let sessions = self.pty_sessions.read().await;
        sessions
            .get(connection_id)
            .filter(|s| s.generation == generation)
            .map(|s| s.cancel.clone())
    }

    /// A generation-specific receive-window handle; no session-map lock is held
    /// when the WebSocket acknowledges frontend consumption.
    pub async fn get_pty_receive_window(
        &self,
        connection_id: &str,
        generation: u64,
    ) -> Option<russh::client::ReceiveWindowReleaser> {
        self.pty_sessions
            .read()
            .await
            .get(connection_id)
            .filter(|s| s.generation == generation)
            .and_then(|s| s.receive_window.clone())
    }

    /// Resize PTY terminal (send window-change to remote SSH channel).
    ///
    /// StartPty inserts the session only after SSH channel setup has completed.
    /// A resize can race that startup window, especially after a panel/layout fit.
    /// Retry only while the session is absent so the latest terminal geometry is
    /// not silently lost; once a session exists, channel errors are returned
    /// immediately instead of being masked by retries.
    pub async fn resize_pty(&self, connection_id: &str, cols: u32, rows: u32) -> Result<()> {
        const RETRY_INTERVAL: std::time::Duration = std::time::Duration::from_millis(100);
        const RETRY_BUDGET: u32 = 12;

        for attempt in 0..RETRY_BUDGET {
            let resize_tx = {
                let pty_sessions = self.pty_sessions.read().await;
                pty_sessions
                    .get(connection_id)
                    .map(|pty| pty.resize_tx.clone())
            };

            if let Some(resize_tx) = resize_tx {
                return resize_tx
                    .send((cols, rows))
                    .await
                    .map_err(|_| anyhow::anyhow!("PTY resize channel closed"));
            }

            if attempt + 1 >= RETRY_BUDGET {
                return Err(anyhow::anyhow!("PTY connection not found"));
            }

            tokio::time::sleep(RETRY_INTERVAL).await;
        }

        unreachable!("retry loop always returns within RETRY_BUDGET attempts")
    }

    /// Token that file-transfer commands should select on / poll.
    pub async fn transfer_token(&self, connection_id: &str) -> CancellationToken {
        let mut tokens = self.transfer_tokens.write().await;
        tokens
            .entry(connection_id.to_string())
            .or_insert_with(CancellationToken::new)
            .clone()
    }

    /// Cancel all in-flight transfers for a connection (and issue a fresh token).
    pub async fn abort_transfers(&self, connection_id: &str) {
        let mut tokens = self.transfer_tokens.write().await;
        if let Some(token) = tokens.remove(connection_id) {
            token.cancel();
            tracing::info!("Aborted transfers for {}", connection_id);
        }
    }

    pub async fn abort_all_transfers(&self) {
        let mut tokens = self.transfer_tokens.write().await;
        for (id, token) in tokens.drain() {
            token.cancel();
            tracing::info!("Aborted transfers for {}", id);
        }
    }

    // ===== Standalone SFTP Connection Management =====

    pub async fn create_sftp_connection(
        &self,
        connection_id: String,
        config: crate::sftp_client::SftpConfig,
    ) -> Result<()> {
        let client = StandaloneSftpClient::connect(&config).await?;
        {
            let mut sftp_connections = self.sftp_connections.write().await;
            let mut types = self.connection_types.write().await;
            sftp_connections.insert(connection_id.clone(), Arc::new(RwLock::new(client)));
            types.insert(connection_id, "SFTP".to_string());
        }
        Ok(())
    }

    pub async fn get_sftp_connection(
        &self,
        connection_id: &str,
    ) -> Option<Arc<RwLock<StandaloneSftpClient>>> {
        let sftp_connections = self.sftp_connections.read().await;
        sftp_connections.get(connection_id).cloned()
    }

    pub async fn close_sftp_connection(&self, connection_id: &str) -> Result<()> {
        self.abort_transfers(connection_id).await;
        let client = {
            let mut sftp_connections = self.sftp_connections.write().await;
            let mut types = self.connection_types.write().await;
            let client = sftp_connections.remove(connection_id);
            if types.get(connection_id).is_some_and(|t| t == "SFTP") {
                types.remove(connection_id);
            }
            client
        };
        if let Some(client) = client {
            let mut client = client.write().await;
            client.disconnect().await?;
        }
        Ok(())
    }

    // ===== FTP Connection Management =====

    pub async fn create_ftp_connection(
        &self,
        connection_id: String,
        config: crate::ftp_client::FtpConfig,
    ) -> Result<()> {
        let client = FtpClient::connect(&config).await?;
        {
            let mut ftp_connections = self.ftp_connections.write().await;
            let mut types = self.connection_types.write().await;
            ftp_connections.insert(
                connection_id.clone(),
                Arc::new(tokio::sync::Mutex::new(client)),
            );
            types.insert(connection_id, "FTP".to_string());
        }
        Ok(())
    }

    pub async fn get_ftp_connection(
        &self,
        connection_id: &str,
    ) -> Option<Arc<tokio::sync::Mutex<FtpClient>>> {
        let ftp_connections = self.ftp_connections.read().await;
        ftp_connections.get(connection_id).cloned()
    }

    pub async fn close_ftp_connection(&self, connection_id: &str) -> Result<()> {
        self.abort_transfers(connection_id).await;
        let client = {
            let mut ftp_connections = self.ftp_connections.write().await;
            let mut types = self.connection_types.write().await;
            let client = ftp_connections.remove(connection_id);
            if types.get(connection_id).is_some_and(|t| t == "FTP") {
                types.remove(connection_id);
            }
            client
        };
        if let Some(client) = client {
            let mut client = client.lock().await;
            client.disconnect().await?;
        }
        Ok(())
    }

    /// Get the protocol type for a connection ID.
    pub async fn get_connection_type(&self, connection_id: &str) -> Option<String> {
        let types = self.connection_types.read().await;
        types.get(connection_id).cloned()
    }

    // ===== Desktop (RDP/VNC) Connection Management =====

    /// Create a desktop connection (RDP or VNC) based on the request.
    pub async fn create_desktop_connection(
        &self,
        connection_id: String,
        request: &DesktopConnectRequest,
    ) -> Result<(u16, u16)> {
        let protocol = request.protocol.to_uppercase();
        let client: Box<dyn DesktopProtocol> = match protocol.as_str() {
            "RDP" => {
                let config = request.to_rdp_config();
                Box::new(RdpClient::connect(&config).await?)
            }
            "VNC" => {
                let config = request.to_vnc_config();
                Box::new(VncClient::connect(&config).await?)
            }
            _ => return Err(anyhow::anyhow!("Unknown desktop protocol: {}", protocol)),
        };

        let (w, h) = client.desktop_size();

        {
            let mut desktop = self.desktop_connections.write().await;
            let mut types = self.connection_types.write().await;
            desktop.insert(connection_id.clone(), Arc::new(RwLock::new(client)));
            types.insert(connection_id, protocol);
        }

        Ok((w, h))
    }

    /// Get a desktop connection by ID.
    pub async fn get_desktop_connection(
        &self,
        connection_id: &str,
    ) -> Option<Arc<RwLock<Box<dyn DesktopProtocol>>>> {
        let desktop = self.desktop_connections.read().await;
        desktop.get(connection_id).cloned()
    }

    /// Close and remove a desktop connection.
    pub async fn close_desktop_connection(&self, connection_id: &str) -> Result<()> {
        let client = {
            let mut desktop = self.desktop_connections.write().await;
            let mut types = self.connection_types.write().await;
            let client = desktop.remove(connection_id);
            let kind = types.get(connection_id).map(String::as_str);
            if matches!(kind, Some("RDP" | "VNC")) {
                types.remove(connection_id);
            }
            client
        };
        if let Some(client) = client {
            let mut client = client.write().await;
            client.disconnect().await?;
        }
        Ok(())
    }

    /// Start the frame update loop for a desktop connection.
    #[allow(dead_code)] // Reserved for future desktop streaming use.
    pub async fn start_desktop_stream(
        &self,
        connection_id: &str,
        frame_tx: mpsc::UnboundedSender<FrameUpdate>,
        cancel: CancellationToken,
    ) -> Result<()> {
        let client = self
            .get_desktop_connection(connection_id)
            .await
            .ok_or_else(|| anyhow::anyhow!("Desktop connection not found: {}", connection_id))?;
        let client = client.read().await;
        client.start_frame_loop(frame_tx, cancel).await
    }
}

// =============================================================================
// Unit tests — Task 6.4: Connection manager dispatch / protocol routing
// =============================================================================
#[cfg(test)]
mod tests {
    use super::*;

    fn fake_pty_session(resize_tx: mpsc::Sender<(u32, u32)>) -> PtySession {
        let (input_tx, _input_rx) = mpsc::channel::<PtyInput>(1);
        let (_output_tx, output_rx) = mpsc::channel::<Vec<u8>>(8);
        PtySession {
            receive_window: None,
            generation: 1,
            input_tx,
            output_rx: Arc::new(tokio::sync::Mutex::new(output_rx)),
            resize_tx,
            cancel: CancellationToken::new(),
        }
    }

    #[tokio::test]
    async fn test_new_manager_has_no_connections() {
        let mgr = ConnectionManager::new();
        let connections = mgr.list_connections().await;
        assert!(connections.is_empty());
    }

    #[tokio::test]
    async fn test_read_from_pty_is_event_driven_and_honors_flush_deadline() {
        let mgr = ConnectionManager::new();
        let (input_tx, _input_rx) = tokio::sync::mpsc::channel::<PtyInput>(1);
        let (output_tx, output_rx) = tokio::sync::mpsc::channel::<Vec<u8>>(8);
        let (resize_tx, _resize_rx) = tokio::sync::mpsc::channel::<(u32, u32)>(1);
        let session = PtySession {
            receive_window: None,
            generation: 1,
            input_tx,
            output_rx: Arc::new(tokio::sync::Mutex::new(output_rx)),
            resize_tx,
            cancel: CancellationToken::new(),
        };
        mgr.pty_sessions
            .write()
            .await
            .insert("event-read".to_string(), Arc::new(session));

        output_tx.send(b"hello".to_vec()).await.unwrap();
        let data = mgr
            .read_from_pty("event-read", None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(data, b"hello");

        let deadline_result = mgr
            .read_from_pty("event-read", Some(std::time::Duration::from_millis(10)))
            .await
            .unwrap();
        assert!(deadline_result.is_none());

        drop(output_tx);
        assert!(mgr.read_from_pty("event-read", None).await.is_err());
    }

    #[tokio::test]
    async fn test_blocked_pty_sends_do_not_hold_session_map_lock() {
        let mgr = Arc::new(ConnectionManager::new());
        let (input_tx, mut input_rx) = tokio::sync::mpsc::channel::<PtyInput>(1);
        let (_output_tx, output_rx) = tokio::sync::mpsc::channel::<Vec<u8>>(1);
        let (resize_tx, mut resize_rx) = tokio::sync::mpsc::channel::<(u32, u32)>(1);

        input_tx
            .send(PtyInput::Data(b"occupied".to_vec()))
            .await
            .unwrap();
        resize_tx.send((1, 1)).await.unwrap();

        let session = PtySession {
            receive_window: None,
            generation: 1,
            input_tx,
            output_rx: Arc::new(tokio::sync::Mutex::new(output_rx)),
            resize_tx,
            cancel: CancellationToken::new(),
        };
        mgr.pty_sessions
            .write()
            .await
            .insert("blocked-sends".to_string(), Arc::new(session));

        let write_mgr = mgr.clone();
        let write_task = tokio::spawn(async move {
            write_mgr
                .write_to_pty("blocked-sends", b"next".to_vec(), None)
                .await
        });
        let resize_mgr = mgr.clone();
        let resize_task =
            tokio::spawn(async move { resize_mgr.resize_pty("blocked-sends", 80, 24).await });

        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        let close = tokio::time::timeout(
            std::time::Duration::from_millis(500),
            mgr.close_pty_connection("blocked-sends", None),
        )
        .await;
        assert!(
            close.is_ok(),
            "blocked PTY input/resize sends must not hold the pty_sessions map lock"
        );

        assert!(
            matches!(input_rx.recv().await.unwrap(), PtyInput::Data(data) if data == b"occupied")
        );
        assert_eq!(resize_rx.recv().await.unwrap(), (1, 1));
        assert!(
            write_task.await.unwrap().is_err(),
            "close cancels blocked input"
        );
        assert!(resize_task.await.unwrap().is_ok());
        assert!(
            input_rx.recv().await.is_none(),
            "cancelled data must not be delivered"
        );
        assert_eq!(resize_rx.recv().await.unwrap(), (80, 24));
    }

    #[tokio::test]
    async fn input_barrier_preserves_order_and_rejects_stale_generations() {
        let mgr = ConnectionManager::new();
        let (input_tx, mut input_rx) = mpsc::channel::<PtyInput>(2);
        let (_output_tx, output_rx) = mpsc::channel::<Vec<u8>>(1);
        let (resize_tx, _resize_rx) = mpsc::channel::<(u32, u32)>(1);
        let session = Arc::new(PtySession {
            receive_window: None,
            generation: 9,
            input_tx,
            output_rx: Arc::new(tokio::sync::Mutex::new(output_rx)),
            resize_tx,
            cancel: CancellationToken::new(),
        });
        mgr.pty_sessions
            .write()
            .await
            .insert("upload".into(), session.clone());

        assert!(mgr.write_to_pty("upload", vec![5], Some(8)).await.is_err());
        assert!(mgr.enqueue_pty_input_barrier("upload", 8).await.is_err());
        mgr.close_pty_connection("upload", Some(8)).await.unwrap();
        assert!(!session.cancel.is_cancelled());
        mgr.write_to_pty("upload", vec![1, 2, 3], Some(9))
            .await
            .unwrap();
        let (ack, token) = mgr.enqueue_pty_input_barrier("upload", 9).await.unwrap();
        // Barrier admission must never wait for a full queue.
        let result = tokio::time::timeout(
            std::time::Duration::from_millis(20),
            mgr.enqueue_pty_input_barrier("upload", 9),
        )
        .await
        .unwrap();
        assert!(result.is_err());
        assert!(
            matches!(input_rx.recv().await.unwrap(), PtyInput::Data(data) if data == vec![1,2,3])
        );
        let Some(PtyInput::Barrier(done)) = input_rx.recv().await else {
            panic!("missing barrier");
        };
        done.send(Ok(())).unwrap();
        assert_eq!(ack.await.unwrap(), Ok(()));
        mgr.close_pty_connection("upload", Some(9)).await.unwrap();
        assert!(token.is_cancelled());
    }

    #[tokio::test]
    async fn test_resize_pty_waits_for_late_start() {
        let mgr = Arc::new(ConnectionManager::new());
        let late_mgr = mgr.clone();
        let (resize_tx, mut resize_rx) = mpsc::channel::<(u32, u32)>(8);

        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            late_mgr.pty_sessions.write().await.insert(
                "late-resize".to_string(),
                Arc::new(fake_pty_session(resize_tx)),
            );
        });

        let start = std::time::Instant::now();
        mgr.resize_pty("late-resize", 120, 40).await.unwrap();
        assert!(start.elapsed() >= std::time::Duration::from_millis(200));
        assert_eq!(resize_rx.recv().await.unwrap(), (120, 40));
    }

    #[tokio::test]
    async fn test_resize_pty_is_immediate_when_session_exists() {
        let mgr = ConnectionManager::new();
        let (resize_tx, mut resize_rx) = mpsc::channel::<(u32, u32)>(8);
        mgr.pty_sessions.write().await.insert(
            "live-resize".to_string(),
            Arc::new(fake_pty_session(resize_tx)),
        );

        let start = std::time::Instant::now();
        mgr.resize_pty("live-resize", 100, 30).await.unwrap();
        assert!(start.elapsed() < std::time::Duration::from_millis(100));
        assert_eq!(resize_rx.recv().await.unwrap(), (100, 30));
    }

    #[tokio::test]
    async fn test_resize_pty_retry_is_bounded() {
        let mgr = ConnectionManager::new();
        let start = std::time::Instant::now();
        assert!(mgr.resize_pty("missing-resize", 80, 24).await.is_err());
        let elapsed = start.elapsed();
        assert!(elapsed >= std::time::Duration::from_millis(1000));
        assert!(elapsed < std::time::Duration::from_secs(5));
    }

    #[tokio::test]
    async fn concurrent_connect_registrations_for_one_id_are_refused() {
        let mgr = ConnectionManager::new();

        assert!(mgr.register_pending_connection("conn-1").await.is_some());
        assert!(mgr.register_pending_connection("conn-1").await.is_none());

        // Cancellation marks the current attempt but deliberately keeps its
        // registry slot until that attempt finishes, so an old cleanup cannot
        // delete a newer retry's token.
        assert!(mgr.cancel_pending_connection("conn-1").await);
        assert!(mgr.register_pending_connection("conn-1").await.is_none());

        mgr.clear_pending_connection("conn-1").await;
        assert!(mgr.register_pending_connection("conn-1").await.is_some());
    }

    #[tokio::test]
    async fn test_get_connection_type_returns_none_for_unknown() {
        let mgr = ConnectionManager::new();
        assert!(mgr.get_connection_type("unknown-id").await.is_none());
    }

    #[tokio::test]
    async fn test_connection_type_set_for_sftp() {
        let mgr = ConnectionManager::new();
        // Manually insert a connection type (simulating what create_sftp_connection does)
        {
            let mut types = mgr.connection_types.write().await;
            types.insert("sftp-1".to_string(), "SFTP".to_string());
        }
        assert_eq!(
            mgr.get_connection_type("sftp-1").await,
            Some("SFTP".to_string())
        );
    }

    #[tokio::test]
    async fn test_connection_type_set_for_ftp() {
        let mgr = ConnectionManager::new();
        {
            let mut types = mgr.connection_types.write().await;
            types.insert("ftp-1".to_string(), "FTP".to_string());
        }
        assert_eq!(
            mgr.get_connection_type("ftp-1").await,
            Some("FTP".to_string())
        );
    }

    #[tokio::test]
    async fn test_close_sftp_removes_connection_type() {
        let mgr = ConnectionManager::new();
        // Simulate having an SFTP connection
        {
            let mut types = mgr.connection_types.write().await;
            types.insert("sftp-close".to_string(), "SFTP".to_string());
        }
        // close_sftp_connection removes from both maps
        let result = mgr.close_sftp_connection("sftp-close").await;
        assert!(result.is_ok());
        assert!(mgr.get_connection_type("sftp-close").await.is_none());
    }

    #[tokio::test]
    async fn test_close_ftp_removes_connection_type() {
        let mgr = ConnectionManager::new();
        {
            let mut types = mgr.connection_types.write().await;
            types.insert("ftp-close".to_string(), "FTP".to_string());
        }
        let result = mgr.close_ftp_connection("ftp-close").await;
        assert!(result.is_ok());
        assert!(mgr.get_connection_type("ftp-close").await.is_none());
    }

    #[tokio::test]
    async fn test_close_protocol_preserves_other_protocol_connection_type() {
        let mgr = ConnectionManager::new();
        {
            let mut types = mgr.connection_types.write().await;
            types.insert("conn-ftp".to_string(), "FTP".to_string());
            types.insert("conn-sftp".to_string(), "SFTP".to_string());
            types.insert("conn-rdp".to_string(), "RDP".to_string());
        }

        // Closing with a mismatched protocol must not remove another protocol's type entry.
        mgr.close_sftp_connection("conn-ftp").await.unwrap();
        assert_eq!(
            mgr.get_connection_type("conn-ftp").await.as_deref(),
            Some("FTP")
        );

        mgr.close_ftp_connection("conn-sftp").await.unwrap();
        assert_eq!(
            mgr.get_connection_type("conn-sftp").await.as_deref(),
            Some("SFTP")
        );

        mgr.close_desktop_connection("conn-ftp").await.unwrap();
        assert_eq!(
            mgr.get_connection_type("conn-ftp").await.as_deref(),
            Some("FTP")
        );

        // Closing desktop removes an orphaned desktop protocol entry.
        mgr.close_desktop_connection("conn-rdp").await.unwrap();
        assert!(mgr.get_connection_type("conn-rdp").await.is_none());
    }

    #[tokio::test]
    async fn test_close_stale_client_preserves_new_protocol_type() {
        let mgr = ConnectionManager::new();
        let id = "reused-id";
        mgr.ftp_connections.write().await.insert(
            id.to_string(),
            Arc::new(tokio::sync::Mutex::new(FtpClient::new())),
        );
        mgr.sftp_connections.write().await.insert(
            id.to_string(),
            Arc::new(RwLock::new(StandaloneSftpClient::new())),
        );
        mgr.connection_types
            .write()
            .await
            .insert(id.to_string(), "SFTP".to_string());

        mgr.close_ftp_connection(id).await.unwrap();
        assert!(mgr.get_ftp_connection(id).await.is_none());
        assert!(mgr.get_sftp_connection(id).await.is_some());
        assert_eq!(mgr.get_connection_type(id).await.as_deref(), Some("SFTP"));

        mgr.close_sftp_connection(id).await.unwrap();
        assert!(mgr.get_sftp_connection(id).await.is_none());
        assert!(mgr.get_connection_type(id).await.is_none());
    }

    #[tokio::test]
    async fn test_cancel_nonexistent_pending_connection() {
        let mgr = ConnectionManager::new();
        let cancelled = mgr.cancel_pending_connection("ghost").await;
        assert!(!cancelled);
    }

    #[tokio::test]
    async fn test_multiple_protocol_types_tracked() {
        let mgr = ConnectionManager::new();
        {
            let mut types = mgr.connection_types.write().await;
            types.insert("ssh-1".to_string(), "SSH".to_string());
            types.insert("sftp-1".to_string(), "SFTP".to_string());
            types.insert("ftp-1".to_string(), "FTP".to_string());
        }
        assert_eq!(
            mgr.get_connection_type("ssh-1").await,
            Some("SSH".to_string())
        );
        assert_eq!(
            mgr.get_connection_type("sftp-1").await,
            Some("SFTP".to_string())
        );
        assert_eq!(
            mgr.get_connection_type("ftp-1").await,
            Some("FTP".to_string())
        );
    }

    #[tokio::test]
    async fn test_dispatch_routing_sftp_vs_ftp() {
        let mgr = ConnectionManager::new();
        {
            let mut types = mgr.connection_types.write().await;
            types.insert("conn-sftp".to_string(), "SFTP".to_string());
            types.insert("conn-ftp".to_string(), "FTP".to_string());
        }

        // Simulate dispatch logic from list_remote_files command
        let sftp_type = mgr.get_connection_type("conn-sftp").await.unwrap();
        assert_eq!(sftp_type, "SFTP");

        let ftp_type = mgr.get_connection_type("conn-ftp").await.unwrap();
        assert_eq!(ftp_type, "FTP");

        // Unknown connection returns None
        assert!(mgr.get_connection_type("conn-unknown").await.is_none());
    }

    #[tokio::test]
    async fn stale_pty_cannot_publish_after_reconnect_or_new_start() {
        let mgr = ConnectionManager::new();
        let old = Arc::new(RwLock::new(SshClient::new()));
        let current = Arc::new(RwLock::new(SshClient::new()));
        let id = "same-id";
        mgr.connections
            .write()
            .await
            .insert(id.into(), Arc::clone(&current));
        mgr.pty_generations.write().await.insert(id.into(), 2);
        let make_pty = |generation| {
            let (tx, _) = mpsc::channel(1);
            let mut pty = fake_pty_session(tx);
            pty.generation = generation;
            pty
        };
        mgr.publish_pty(id, &current, make_pty(2)).await.unwrap();
        for (handle, generation) in [(&old, 2), (&current, 1)] {
            let pty = make_pty(generation);
            let cancel = pty.cancel.clone();
            assert!(mgr.publish_pty(id, handle, pty).await.is_err());
            assert!(cancel.is_cancelled());
            assert_eq!(mgr.pty_sessions.read().await[id].generation, 2);
        }
        mgr.close_pty_connection(id, Some(2)).await.unwrap();
        assert!(mgr.publish_pty(id, &current, make_pty(2)).await.is_err());
        let reserved = mgr.pty_generations.read().await[id];
        mgr.close_connection(id).await.unwrap();
        assert!(mgr
            .publish_pty(id, &current, make_pty(reserved))
            .await
            .is_err());
        assert!(!mgr.pty_sessions.read().await.contains_key(id));
    }

    #[tokio::test]
    async fn test_active_ftp_operation_does_not_block_other_ftp_tab() {
        use std::time::{Duration, Instant};

        let mgr = Arc::new(ConnectionManager::new());
        {
            let mut ftp = mgr.ftp_connections.write().await;
            ftp.insert(
                "ftp-a".to_string(),
                Arc::new(tokio::sync::Mutex::new(FtpClient::new())),
            );
            ftp.insert(
                "ftp-b".to_string(),
                Arc::new(tokio::sync::Mutex::new(FtpClient::new())),
            );
        }

        let (ready_tx, ready_rx) = oneshot::channel();
        let mgr_a = mgr.clone();
        let active_transfer = tokio::spawn(async move {
            let conn = mgr_a.get_ftp_connection("ftp-a").await.unwrap();
            let _guard = conn.lock().await;
            let _ = ready_tx.send(());
            tokio::time::sleep(Duration::from_millis(300)).await;
        });

        ready_rx.await.unwrap();

        let start = Instant::now();
        let conn_b = mgr.get_ftp_connection("ftp-b").await.unwrap();
        {
            let _guard_b = conn_b.lock().await;
        }
        mgr.close_ftp_connection("ftp-b").await.unwrap();
        let elapsed = start.elapsed();

        assert!(
            elapsed < Duration::from_millis(100),
            "unrelated FTP tab should not block behind active FTP operation (took {:?})",
            elapsed
        );
        assert!(mgr.get_ftp_connection("ftp-b").await.is_none());
        active_transfer.await.unwrap();
    }

    #[tokio::test]
    async fn test_active_sftp_operation_does_not_block_sftp_map_writer() {
        use std::time::{Duration, Instant};

        let mgr = Arc::new(ConnectionManager::new());
        {
            let mut sftp = mgr.sftp_connections.write().await;
            sftp.insert(
                "sftp-a".to_string(),
                Arc::new(RwLock::new(StandaloneSftpClient::new())),
            );
            sftp.insert(
                "sftp-b".to_string(),
                Arc::new(RwLock::new(StandaloneSftpClient::new())),
            );
        }

        let (ready_tx, ready_rx) = oneshot::channel();
        let mgr_a = mgr.clone();
        let active_transfer = tokio::spawn(async move {
            let conn = mgr_a.get_sftp_connection("sftp-a").await.unwrap();
            let _guard = conn.read().await;
            let _ = ready_tx.send(());
            tokio::time::sleep(Duration::from_millis(300)).await;
        });

        ready_rx.await.unwrap();

        let start = Instant::now();
        mgr.close_sftp_connection("sftp-b").await.unwrap();
        {
            let mut sftp = mgr.sftp_connections.write().await;
            sftp.insert(
                "sftp-c".to_string(),
                Arc::new(RwLock::new(StandaloneSftpClient::new())),
            );
        }
        let elapsed = start.elapsed();

        assert!(
            elapsed < Duration::from_millis(100),
            "SFTP map writer should not block behind active SFTP operation (took {:?})",
            elapsed
        );
        assert!(mgr.get_sftp_connection("sftp-b").await.is_none());
        assert!(mgr.get_sftp_connection("sftp-c").await.is_some());
        active_transfer.await.unwrap();
    }

    #[tokio::test]
    async fn test_close_connection_waiting_on_busy_ssh_client_does_not_block_list_connections() {
        use std::time::{Duration, Instant};

        let mgr = Arc::new(ConnectionManager::new());
        let client_a = Arc::new(RwLock::new(SshClient::new()));
        let client_b = Arc::new(RwLock::new(SshClient::new()));
        {
            let mut conns = mgr.connections.write().await;
            conns.insert("ssh-a".to_string(), client_a.clone());
            conns.insert("ssh-b".to_string(), client_b.clone());
        }

        let read_guard = client_a.clone().read_owned().await;
        let mgr_close = mgr.clone();
        let close_task = tokio::spawn(async move { mgr_close.close_connection("ssh-a").await });

        // Give close_connection time to remove ssh-a and block on client_a.write().await.
        tokio::time::sleep(Duration::from_millis(20)).await;
        let release_task = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(300)).await;
            drop(read_guard);
        });

        let start = Instant::now();
        let active = mgr.list_connections().await;
        let lookup_b = mgr.get_connection("ssh-b").await;
        let elapsed = start.elapsed();

        assert!(
            elapsed < Duration::from_millis(100),
            "list_connections/get_connection should not block while close_connection awaits busy SSH client (took {:?})",
            elapsed
        );
        assert_eq!(active, vec!["ssh-b".to_string()]);
        assert!(lookup_b.is_some());

        release_task.await.unwrap();
        close_task.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn test_start_pty_connection_does_not_hold_connections_map_lock() {
        use std::time::{Duration, Instant};

        let mgr = Arc::new(ConnectionManager::new());
        let client_a = Arc::new(RwLock::new(SshClient::new()));
        let client_b = Arc::new(RwLock::new(SshClient::new()));
        {
            let mut conns = mgr.connections.write().await;
            conns.insert("ssh-a".to_string(), client_a.clone());
            conns.insert("ssh-b".to_string(), client_b.clone());
        }

        // Hold client_a's write lock so start_pty_connection suspends while awaiting client_a.read().
        let write_guard = client_a.clone().write_owned().await;
        let mgr_pty = mgr.clone();
        let pty_task =
            tokio::spawn(async move { mgr_pty.start_pty_connection("ssh-a", 80, 24).await });

        tokio::time::sleep(Duration::from_millis(20)).await;
        let release_task = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(300)).await;
            drop(write_guard);
        });

        let start = Instant::now();
        mgr.close_connection("ssh-b").await.unwrap();
        let elapsed = start.elapsed();

        assert!(
            elapsed < Duration::from_millis(100),
            "connections map writer should not block while start_pty_connection is running (took {:?})",
            elapsed
        );
        assert!(mgr.get_connection("ssh-b").await.is_none());

        release_task.await.unwrap();
        // SshClient::new() has no live session so create_pty_session returns Err("Not connected").
        assert!(pty_task.await.unwrap().is_err());
    }

    #[tokio::test]
    async fn test_close_connection_evicts_gpu_detection_cache_for_reprobe() {
        use crate::commands::{GpuDetectionResult, GpuInfo, GpuVendor};
        use std::sync::atomic::{AtomicUsize, Ordering};

        let mgr = ConnectionManager::new();
        let conn_id = "gpu-conn-1";
        let probes = Arc::new(AtomicUsize::new(0));

        // First probe populates the cache.
        let p1 = probes.clone();
        let first = mgr
            .gpu_detection_cache()
            .get_or_init(conn_id, || async move {
                p1.fetch_add(1, Ordering::SeqCst);
                GpuDetectionResult {
                    available: true,
                    vendor: GpuVendor::Nvidia,
                    gpus: vec![GpuInfo {
                        index: 0,
                        name: "NVIDIA A100".to_string(),
                        vendor: GpuVendor::Nvidia,
                        driver_version: Some("550.54.15".to_string()),
                        cuda_version: Some("12.4".to_string()),
                    }],
                    detection_method: "nvidia-smi".to_string(),
                }
            })
            .await;
        assert_eq!(first.detection_method, "nvidia-smi");
        assert_eq!(probes.load(Ordering::SeqCst), 1);

        // Repeat call hits the cache without re-probing.
        let p2 = probes.clone();
        let cached = mgr
            .gpu_detection_cache()
            .get_or_init(conn_id, || async move {
                p2.fetch_add(1, Ordering::SeqCst);
                GpuDetectionResult {
                    available: false,
                    vendor: GpuVendor::Unknown,
                    gpus: Vec::new(),
                    detection_method: "none".to_string(),
                }
            })
            .await;
        assert_eq!(cached, first);
        assert_eq!(probes.load(Ordering::SeqCst), 1);
        assert_eq!(mgr.gpu_detection_cache().get(conn_id).await, Some(first));

        // Closing the connection evicts the cached entry.
        mgr.close_connection(conn_id).await.unwrap();
        assert_eq!(mgr.gpu_detection_cache().get(conn_id).await, None);

        // A subsequent connection reusing the same ID probes cleanly.
        let p3 = probes.clone();
        let second = mgr
            .gpu_detection_cache()
            .get_or_init(conn_id, || async move {
                p3.fetch_add(1, Ordering::SeqCst);
                GpuDetectionResult {
                    available: true,
                    vendor: GpuVendor::Amd,
                    gpus: vec![GpuInfo {
                        index: 0,
                        name: "AMD GPU 0".to_string(),
                        vendor: GpuVendor::Amd,
                        driver_version: None,
                        cuda_version: None,
                    }],
                    detection_method: "sysfs".to_string(),
                }
            })
            .await;
        assert_eq!(second.detection_method, "sysfs");
        assert_eq!(probes.load(Ordering::SeqCst), 2);
    }
}
