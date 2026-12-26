use crate::connection_manager::ConnectionManager;
use crate::{WEBSOCKET_PORT, WEBSOCKET_TOKEN};
use anyhow::Result;
use futures::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, Mutex, Semaphore};
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::StatusCode;
use tokio_tungstenite::{accept_hdr_async, tungstenite::Message};
use tokio_util::sync::CancellationToken;

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum WsMessage {
    /// Start a new PTY connection
    StartPty {
        connection_id: String,
        cols: u32,
        rows: u32,
    },
    /// Terminal input (user typing)
    Input {
        connection_id: String,
        data: Vec<u8>,
    },
    /// Ordered barrier after a bounded upload batch. This does not change the
    /// existing binary/JSON input format for typing or ZMODEM protocol bytes.
    InputBarrier {
        connection_id: String,
        barrier_id: u64,
    },
    /// Sent after the SSH writer has written/flushed preceding input, or failed.
    InputBarrierAck {
        connection_id: String,
        barrier_id: u64,
        error: Option<String>,
    },
    /// Terminal output (from PTY)
    Output {
        connection_id: String,
        data: Vec<u8>,
    },
    /// Resize terminal
    Resize {
        connection_id: String,
        cols: u32,
        rows: u32,
    },
    /// Pause output (flow control - like ttyd)
    Pause { connection_id: String },
    /// Resume output (flow control - like ttyd)
    Resume {
        connection_id: String,
        // None seeds the initial frame window, or acknowledges an oldest frame
        // for an older frontend. New clients report the processed byte length.
        #[serde(default)]
        output_bytes: Option<u32>,
    },
    /// Close PTY connection
    Close {
        connection_id: String,
        /// If provided, the close is only applied when the generation matches
        /// the current session. This prevents a stale close (from a remounting
        /// component) from killing a newly created PTY session.
        #[serde(default)]
        generation: Option<u64>,
    },
    /// Error message
    Error { message: String },
    /// Success confirmation
    Success { message: String },
    /// PTY session started — includes the generation counter so the frontend
    /// can send it back in Close to avoid stale-close races.
    PtyStarted {
        connection_id: String,
        generation: u64,
    },

    // ===== Desktop (RDP/VNC) messages =====
    /// Start a desktop streaming session
    StartDesktop {
        connection_id: String,
        width: u16,
        height: u16,
    },
    /// Desktop session started confirmation
    DesktopStarted {
        connection_id: String,
        width: u16,
        height: u16,
    },
    /// Desktop keyboard event from frontend
    DesktopKeyEvent {
        connection_id: String,
        key_code: u32,
        down: bool,
    },
    /// Desktop pointer (mouse) event from frontend
    DesktopPointerEvent {
        connection_id: String,
        x: u16,
        y: u16,
        button_mask: u8,
    },
    /// Clipboard update (bidirectional)
    ClipboardUpdate { connection_id: String, text: String },
    /// Request full framebuffer refresh
    RequestFullFrame { connection_id: String },
    /// Close desktop session
    CloseDesktop { connection_id: String },
}

/// WebSocket server for terminal I/O
/// Handles bidirectional communication between frontend and PTY connections
pub struct WebSocketServer {
    connection_manager: Arc<ConnectionManager>,
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/// Back-pressure bound: maximum binary output frames queued between the PTY
/// reader task and the WebSocket sender task.  When this fills up the PTY
/// reader *blocks*, while the PTY's manual SSH receive window is replenished
/// only after frontend consumption, bounding transport data queued ahead of
/// the remote process (e.g. `yes`).
const WS_OUTPUT_QUEUE_CAPACITY: usize = 256;

/// Batch PTY output into frames of at most this size before sending.
const OUTPUT_FLUSH_BYTES: usize = 16 * 1024;

/// Maximum time (ms) between flushes — keeps latency low for slow output.
const OUTPUT_FLUSH_INTERVAL_MS: u128 = 10;

/// Timeout (ms) for sending JSON *control* messages.  Control messages are
/// best-effort: if the channel is saturated we drop the ACK rather than block
/// the message-dispatch loop.  Output frames use blocking sends instead.
const CONTROL_SEND_TIMEOUT_MS: u64 = 100;

/// Command byte that identifies a binary PTY output frame sent to the frontend.
const BINARY_OUTPUT_CMD: u8 = 0x01;

/// How often the backend pings the WebSocket client. Browsers answer pings
/// automatically at the protocol level, so this both keeps the loopback
/// WebSocket active and lets the backend detect a dead client promptly
/// (instead of holding a zombie session that only reconnects on the next
/// keystroke).
const WS_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);

/// If the client has not answered any ping within this window, treat the
/// WebSocket as dead and tear it down so the frontend reconnects cleanly.
const WS_HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(60);

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type WsTx = mpsc::Sender<Message>;
/// Per-connection credit semaphore.  The PTY reader acquires 1 permit before
/// each flush; the frontend grants 1 permit per processed frame via Resume.
/// Starting with 0 permits guarantees the reader blocks until the frontend is
/// ready, bounding the WKWebView message queue to INITIAL_WINDOW frames.
struct OutputCreditState {
    initial_grants: u8,
    outstanding: std::collections::VecDeque<u32>,
}

struct OutputCredits {
    permits: Semaphore,
    state: std::sync::Mutex<OutputCreditState>,
    receive_window: Option<russh::client::ReceiveWindowReleaser>,
    cancel: CancellationToken,
}

impl OutputCredits {
    fn new(
        receive_window: Option<russh::client::ReceiveWindowReleaser>,
        cancel: CancellationToken,
    ) -> Self {
        Self {
            permits: Semaphore::new(0),
            state: std::sync::Mutex::new(OutputCreditState {
                initial_grants: 0,
                outstanding: std::collections::VecDeque::new(),
            }),
            receive_window,
            cancel,
        }
    }

    fn record_frame(&self, bytes: u32) {
        self.state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .outstanding
            .push_back(bytes);
    }

    /// Separate initial frame credits from consumption. Explicit byte lengths
    /// also support an older xterm batch callback finishing after ZMODEM.
    fn take_ack(&self, bytes: Option<u32>) -> Option<u32> {
        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        if bytes.is_none() && state.initial_grants < 2 {
            state.initial_grants += 1;
            return Some(0);
        }
        match bytes {
            Some(0) => None,
            Some(bytes) => {
                let position = state.outstanding.iter().position(|&n| n == bytes)?;
                state.outstanding.remove(position)
            }
            None => state.outstanding.pop_front(),
        }
    }

    fn resume(self: &Arc<Self>, bytes: Option<u32>) {
        if let Some(bytes) = self.take_ack(bytes) {
            if bytes > 0 {
                if let Some(window) = self.receive_window.clone() {
                    // Waiting for the SSH sender queue must not block WebSocket
                    // Pong/control or upload input. Only two frame credits can
                    // be in flight, including these tasks until release returns.
                    let credits = Arc::clone(self);
                    tokio::spawn(async move {
                        tokio::select! {
                            biased;
                            _ = credits.cancel.cancelled() => return,
                            result = window.release(bytes) => {
                                if let Err(error) = result {
                                    tracing::debug!("PTY receive credit arrived after channel closed: {error}");
                                }
                            }
                        }
                        credits.permits.add_permits(1);
                    });
                    return;
                }
            }
            self.permits.add_permits(1);
        }
    }
}

type OutputControls = Arc<Mutex<HashMap<String, Arc<OutputCredits>>>>;

#[derive(Debug, PartialEq, Eq)]
enum SendOutcome {
    Sent,
    /// WS sender task exited — treat as a fatal error in the reader loop.
    Closed,
    /// Only returned for control messages that timed out.
    Dropped,
}

#[derive(Debug, PartialEq, Eq)]
enum PtyLifecycleEvent {
    None,
    Started {
        connection_id: String,
        generation: u64,
    },
    Closed {
        connection_id: String,
        generation: Option<u64>,
    },
}

// ---------------------------------------------------------------------------
// Helper functions
// ---------------------------------------------------------------------------

/// Encode a binary PTY output frame:
///   [0x01][id_len: u16 BE][connection_id bytes][payload bytes]
fn encode_output_frame(connection_id: &str, data: &[u8]) -> Vec<u8> {
    let id_bytes = connection_id.as_bytes();
    let id_len = id_bytes.len().min(u16::MAX as usize);
    let mut frame = Vec::with_capacity(3 + id_len + data.len());
    frame.push(BINARY_OUTPUT_CMD);
    frame.extend_from_slice(&(id_len as u16).to_be_bytes());
    frame.extend_from_slice(&id_bytes[..id_len]);
    frame.extend_from_slice(data);
    frame
}

/// Send a JSON control message with a timeout.
/// Control messages are best-effort — a saturated channel returns `Dropped`.
async fn send_control(tx: &WsTx, msg: &WsMessage) -> Result<SendOutcome> {
    let frame = Message::Text(serde_json::to_string(msg)?.into());
    match tokio::time::timeout(
        Duration::from_millis(CONTROL_SEND_TIMEOUT_MS),
        tx.send(frame),
    )
    .await
    {
        Ok(Ok(())) => Ok(SendOutcome::Sent),
        Ok(Err(_)) => Ok(SendOutcome::Closed),
        Err(_) => Ok(SendOutcome::Dropped),
    }
}

/// Flush accumulated PTY bytes as a binary output frame.
///
/// **Blocks** until the WS channel has room or the session is cancelled.
/// This is the end-to-end backpressure mechanism: a full WS channel stalls
/// the PTY reader, which stalls `output_tx`, which stalls `channel.wait()`,
/// which exhausts the SSH window and stops the remote process from sending.
async fn flush_output(
    tx: &WsTx,
    connection_id: &str,
    accumulated: &mut Vec<u8>,
    cancel: &CancellationToken,
    credits: &OutputCredits,
) -> SendOutcome {
    if accumulated.is_empty() {
        return SendOutcome::Sent;
    }
    let frame = encode_output_frame(connection_id, accumulated);
    // Every frame has consumed exactly one permit. Publish its size before
    // the WebSocket send, so even an immediate frontend Resume can match it.
    credits.record_frame(accumulated.len() as u32);
    accumulated.clear();
    tokio::select! {
        biased;
        _ = cancel.cancelled() => SendOutcome::Closed,
        result = tx.send(Message::Binary(frame.into())) => match result {
            Ok(()) => SendOutcome::Sent,
            Err(_) => SendOutcome::Closed,
        }
    }
}

fn should_remove_pty_state(active_gen: Option<u64>, closed_gen: Option<u64>) -> bool {
    match (active_gen, closed_gen) {
        (Some(a), Some(c)) => a == c,
        (Some(_), None) => true,
        _ => false,
    }
}

impl WebSocketServer {
    pub fn new(connection_manager: Arc<ConnectionManager>) -> Self {
        Self { connection_manager }
    }

    /// Start the WebSocket server, trying ports 9001-9010 to find an available one
    pub async fn start(self: Arc<Self>) -> Result<()> {
        // Try ports 9001-9010 to find an available one
        let mut listener = None;
        let mut bound_port = 0u16;

        for port in 9001..=9010 {
            let addr: SocketAddr = format!("127.0.0.1:{}", port).parse()?;
            match TcpListener::bind(&addr).await {
                Ok(l) => {
                    tracing::info!("WebSocket server listening on {}", addr);
                    listener = Some(l);
                    bound_port = port;
                    break;
                }
                Err(e) => {
                    tracing::warn!("Port {} unavailable: {}, trying next...", port, e);
                }
            }
        }

        let listener = listener
            .ok_or_else(|| anyhow::anyhow!("Failed to bind to any port in range 9001-9010"))?;

        // Generate the per-launch bridge secret before publishing the endpoint.
        // If the OS RNG fails, refuse to start the bridge rather than falling
        // back to an unauthenticated local shell endpoint.
        if WEBSOCKET_TOKEN.get().is_none() {
            let token = generate_bridge_token()?;
            WEBSOCKET_TOKEN
                .set(token)
                .map_err(|_| anyhow::anyhow!("WebSocket bridge token was already initialized"))?;
        }

        // Store the bound port in the global atomic for frontend to query
        WEBSOCKET_PORT.store(bound_port, Ordering::SeqCst);
        tracing::info!("WebSocket port stored: {}", bound_port);

        loop {
            match listener.accept().await {
                Ok((stream, addr)) => {
                    tracing::info!("New WebSocket connection from: {}", addr);
                    let server = self.clone();
                    tokio::spawn(async move {
                        if let Err(e) = server.handle_connection(stream).await {
                            tracing::error!("WebSocket connection error: {}", e);
                        }
                    });
                }
                Err(e) => {
                    tracing::error!("Failed to accept connection: {}", e);
                }
            }
        }
    }

    /// Handle a single WebSocket connection
    ///
    /// tungstenite's handshake callback has a deliberately rich HTTP response
    /// error type; Clippy 1.99 flags that callback signature as result_large_err.
    #[allow(clippy::result_large_err)]
    async fn handle_connection(&self, stream: TcpStream) -> Result<()> {
        // Loopback alone is not an authentication boundary: any local process,
        // and browser pages via localhost, can reach this listener. Require the
        // per-launch token before reading any PTY/desktop protocol message.
        let expected = WEBSOCKET_TOKEN.get().cloned().unwrap_or_default();
        let ws_stream = accept_hdr_async(stream, |req: &Request, res: Response| {
            let origin = req
                .headers()
                .get("origin")
                .and_then(|value| value.to_str().ok());
            match validate_handshake(origin, req.uri().query(), &expected) {
                Ok(()) => Ok(res),
                Err(reason) => {
                    tracing::warn!(
                        "Rejected WebSocket handshake: {} (origin={:?})",
                        reason,
                        origin
                    );
                    let mut response = ErrorResponse::new(Some(reason.to_string()));
                    *response.status_mut() = StatusCode::FORBIDDEN;
                    Err(response)
                }
            }
        })
        .await?;
        let (mut ws_sender, mut ws_receiver) = ws_stream.split();

        // Bounded channel: when full the PTY reader blocks, providing backpressure
        // all the way back to the SSH channel and the remote process.
        let (tx, mut rx) = mpsc::channel::<Message>(WS_OUTPUT_QUEUE_CAPACITY);
        let output_controls: OutputControls = Arc::new(Mutex::new(HashMap::new()));
        let mut active_pty_generations: HashMap<String, u64> = HashMap::new();
        let socket_cancel = CancellationToken::new();

        // Forward messages from the bounded channel to the WebSocket.
        let ws_sender_task = tokio::spawn(async move {
            while let Some(msg) = rx.recv().await {
                if ws_sender.send(msg).await.is_err() {
                    break;
                }
            }
        });

        // Heartbeat: send a ping every WS_HEARTBEAT_INTERVAL and watch for
        // pongs. A browser answers pings transparently; if none arrives within
        // WS_HEARTBEAT_TIMEOUT the client (or the loopback path) is dead.
        let mut heartbeat = tokio::time::interval_at(
            tokio::time::Instant::now() + WS_HEARTBEAT_INTERVAL,
            WS_HEARTBEAT_INTERVAL,
        );
        let mut last_pong = tokio::time::Instant::now();

        // Handle incoming WebSocket messages
        loop {
            tokio::select! {
                msg = ws_receiver.next() => {
                    let Some(msg) = msg else {
                        tracing::warn!("[WS] stream ended (client closed TCP connection) for a connection with {} active PTY session(s)", active_pty_generations.len());
                        break;
                    };
                    match msg {
                        Ok(Message::Binary(data)) => {
                            // Binary INPUT command from frontend (fast path, no JSON).
                            // Format: [0x00][id_len: u16 BE][connection_id bytes][data bytes]
                            // (symmetric with the binary output frame encoding)
                            if data.is_empty() {
                                continue;
                            }
                            match data[0] {
                                0x00 => {
                                    if data.len() < 3 {
                                        tracing::warn!("Binary INPUT message too short");
                                        continue;
                                    }
                                    let id_len = ((data[1] as usize) << 8) | data[2] as usize;
                                    let payload_offset = 3 + id_len;
                                    if data.len() < payload_offset {
                                        tracing::warn!("Binary INPUT message truncated");
                                        continue;
                                    }
                                    let connection_id =
                                        String::from_utf8_lossy(&data[3..payload_offset]).to_string();
                                    let input_data = data[payload_offset..].to_vec();
                                    let result = match active_pty_generations.get(&connection_id) {
                                        Some(generation) => self.connection_manager
                                            .write_to_pty(&connection_id, input_data, Some(*generation))
                                            .await,
                                        None => Err(anyhow::anyhow!("PTY is not owned by this WebSocket")),
                                    };
                                    if let Err(e) = result {
                                        tracing::error!("Failed to write to PTY: {}", e);
                                        let _ = send_control(&tx, &WsMessage::Error {
                                            message: format!("PTY input failed: {e}"),
                                        }).await?;
                                    }
                                }
                                _ => {
                                    tracing::warn!("Unknown binary command: {}", data[0]);
                                }
                            }
                        }
                        Ok(Message::Text(text)) => {
                            tracing::debug!("Received text message: {}", text);
                            let ws_msg: WsMessage = match serde_json::from_str(&text) {
                                Ok(msg) => msg,
                                Err(e) => {
                                    let error = WsMessage::Error {
                                        message: format!("Invalid message format: {}", e),
                                    };
                                    let _ = send_control(&tx, &error).await?;
                                    continue;
                                }
                            };
                            if let WsMessage::InputBarrier { connection_id, barrier_id } = ws_msg {
                                // Admit the marker in stream order, then await SSH
                                // completion elsewhere. A slow peer must not
                                // block Pongs, Resume, or Close on this socket.
                                self.queue_input_barrier(
                                    tx.clone(),
                                    socket_cancel.clone(),
                                    active_pty_generations.get(&connection_id).copied(),
                                    connection_id,
                                    barrier_id,
                                ).await;
                                continue;
                            }
                            match self
                                .handle_message(ws_msg, tx.clone(), output_controls.clone(), &active_pty_generations)
                                .await
                            {
                                Ok(PtyLifecycleEvent::Started {
                                    connection_id,
                                    generation,
                                }) => {
                                    active_pty_generations.insert(connection_id, generation);
                                }
                                Ok(PtyLifecycleEvent::Closed {
                                    connection_id,
                                    generation,
                                }) => {
                                    if should_remove_pty_state(
                                        active_pty_generations.get(&connection_id).copied(),
                                        generation,
                                    ) {
                                        active_pty_generations.remove(&connection_id);
                                        output_controls.lock().await.remove(&connection_id);
                                    }
                                }
                                Ok(PtyLifecycleEvent::None) => {}
                                Err(e) => {
                                    let error = WsMessage::Error {
                                        message: format!("Error handling message: {}", e),
                                    };
                                    let _ = send_control(&tx, &error).await?;
                                }
                            }
                        }
                        Ok(Message::Close(frame)) => {
                            let (code, reason) = frame
                                .as_ref()
                                .map(|f| (Some(f.code), f.reason.as_str()))
                                .unwrap_or((None, ""));
                            tracing::warn!("[WS] close frame from client (code={code:?} reason={reason:?}) with {} active PTY session(s)", active_pty_generations.len());
                            break;
                        }
                        Ok(Message::Ping(_)) | Ok(Message::Frame(_)) => {}
                        Ok(Message::Pong(_)) => {
                            last_pong = tokio::time::Instant::now();
                        }
                        Err(e) => {
                            tracing::error!("[WS] socket error: {} ({} active PTY session(s))", e, active_pty_generations.len());
                            break;
                        }
                    }
                }
                _ = heartbeat.tick() => {
                    if last_pong.elapsed() > WS_HEARTBEAT_TIMEOUT {
                        tracing::warn!("[WS] client unresponsive (no pong within {WS_HEARTBEAT_TIMEOUT:?}); closing ({} active PTY session(s))", active_pty_generations.len());
                        break;
                    }
                    // Best-effort ping through the sender task. A full queue is
                    // normal backpressure during heavy output — skip the ping.
                    // Only a closed queue means the sender task exited (client
                    // socket closed), which should tear the connection down.
                    match tx.try_send(Message::Ping(Vec::new().into())) {
                        Err(tokio::sync::mpsc::error::TrySendError::Closed(_)) => {
                            tracing::warn!("WebSocket ping send failed — sender task exited; closing");
                            break;
                        }
                        Err(tokio::sync::mpsc::error::TrySendError::Full(_)) => {}
                        Ok(()) => {}
                    }
                }
            }
        }

        // Stop waiting for barriers owned by this closing WebSocket.
        socket_cancel.cancel();
        // Clean up all active PTY sessions so the SSH channel and reader task
        // are torn down promptly when the browser tab closes.
        for (connection_id, generation) in active_pty_generations {
            if let Err(e) = self
                .connection_manager
                .close_pty_connection(&connection_id, Some(generation))
                .await
            {
                tracing::warn!(
                    "Failed to close PTY session {} on WebSocket cleanup: {}",
                    connection_id,
                    e
                );
            }
        }
        output_controls.lock().await.clear();
        ws_sender_task.abort();

        Ok(())
    }

    /// Schedule exactly one response for an ordered input barrier. Admission
    /// is synchronous with the dispatcher and never awaits queue capacity; the
    /// wait for SSH writes and the reliable WS ack happen in a separate task.
    async fn queue_input_barrier(
        &self,
        tx: WsTx,
        socket_cancel: CancellationToken,
        generation: Option<u64>,
        connection_id: String,
        barrier_id: u64,
    ) {
        let admitted = match generation {
            Some(generation) => {
                self.connection_manager
                    .enqueue_pty_input_barrier(&connection_id, generation)
                    .await
            }
            None => Err(anyhow::anyhow!("PTY is not owned by this WebSocket")),
        };
        tokio::spawn(async move {
            let error = match admitted {
                Ok((receiver, session_cancel)) => {
                    tokio::select! {
                        biased;
                        _ = socket_cancel.cancelled() => return,
                        result = receiver => match result {
                            Ok(Err(error)) => Some(error),
                            Ok(Ok(())) if session_cancel.is_cancelled() => Some("PTY input cancelled".to_string()),
                            Ok(Ok(())) => None,
                            Err(_) => Some("PTY SSH input writer closed".to_string()),
                        },
                        _ = session_cancel.cancelled() => Some("PTY input cancelled".to_string()),
                    }
                }
                Err(error) => Some(error.to_string()),
            };
            if let Some(error) = &error {
                tracing::warn!(
                    "PTY input barrier failed id={} barrier={} error={}",
                    connection_id,
                    barrier_id,
                    error
                );
            }
            let reply = WsMessage::InputBarrierAck {
                connection_id,
                barrier_id,
                error,
            };
            if let Ok(json) = serde_json::to_string(&reply) {
                // Unlike advisory status messages, losing a barrier ack would
                // strand the uploader. Wait on the WS sender queue, not the
                // dispatcher, and stop promptly on socket closure.
                tokio::select! {
                    _ = socket_cancel.cancelled() => {},
                    _ = tx.send(Message::Text(json.into())) => {},
                }
            }
        });
    }

    /// Handle a WebSocket message
    async fn handle_message(
        &self,
        msg: WsMessage,
        tx: WsTx,
        output_controls: OutputControls,
        active_pty_generations: &HashMap<String, u64>,
    ) -> Result<PtyLifecycleEvent> {
        match msg {
            WsMessage::StartPty {
                connection_id,
                cols,
                rows,
            } => {
                tracing::info!(
                    "Starting PTY connection: {} ({}x{})",
                    connection_id,
                    cols,
                    rows
                );

                let generation = self
                    .connection_manager
                    .start_pty_connection(&connection_id, cols, rows)
                    .await?;

                let cancel_token = self
                    .connection_manager
                    .get_pty_cancel_token(&connection_id, generation)
                    .await
                    .ok_or_else(|| {
                        anyhow::anyhow!("PTY session disappeared immediately after creation")
                    })?;

                // Credit semaphore: 0 initial permits.  The PTY reader acquires
                // 1 permit before each flush; the frontend grants permits via
                // Resume messages (1 per frame processed by xterm).
                let receive_window = self
                    .connection_manager
                    .get_pty_receive_window(&connection_id, generation)
                    .await;
                let credits = Arc::new(OutputCredits::new(receive_window, cancel_token.clone()));
                output_controls
                    .lock()
                    .await
                    .insert(connection_id.clone(), Arc::clone(&credits));

                let response = WsMessage::Success {
                    message: format!("PTY connection started: {}", connection_id),
                };
                send_control(&tx, &response).await?;

                let started = WsMessage::PtyStarted {
                    connection_id: connection_id.clone(),
                    generation,
                };
                send_control(&tx, &started).await?;

                // Spawn the PTY reader task.
                // `flush_output` blocks when the WS channel is full. SSH window
                // credits are returned separately, after actual frontend consumption.
                let connection_manager = self.connection_manager.clone();
                let connection_id_clone = connection_id.clone();
                let tx_clone = tx.clone();

                tokio::spawn(async move {
                    let mut accumulated = Vec::with_capacity(OUTPUT_FLUSH_BYTES);
                    let mut flush_deadline: Option<tokio::time::Instant> = None;

                    loop {
                        // Event-driven: block when idle. Once the first byte of a
                        // batch arrives, preserve one absolute 10 ms deadline so a
                        // continuous trickle cannot postpone the flush forever.
                        let max_wait = flush_deadline.map(|deadline| {
                            deadline.saturating_duration_since(tokio::time::Instant::now())
                        });
                        let read_result = tokio::select! {
                            biased;
                            _ = cancel_token.cancelled() => {
                                tracing::info!(
                                    "PTY reader task cancelled for {}",
                                    connection_id_clone
                                );
                                return;
                            }
                            result = connection_manager.read_from_pty(
                                &connection_id_clone,
                                max_wait,
                            ) => result,
                        };

                        match read_result {
                            Ok(None) => {
                                let ok = tokio::select! {
                                    biased;
                                    _ = cancel_token.cancelled() => false,
                                    r = credits.permits.acquire() => r.map(|p| { p.forget(); true }).unwrap_or(false),
                                };
                                if !ok {
                                    break;
                                }
                                if flush_output(
                                    &tx_clone,
                                    &connection_id_clone,
                                    &mut accumulated,
                                    &cancel_token,
                                    &credits,
                                )
                                .await
                                    == SendOutcome::Closed
                                {
                                    break;
                                }
                                flush_deadline = None;
                            }
                            Ok(Some(data)) => {
                                if accumulated.is_empty() {
                                    flush_deadline = Some(
                                        tokio::time::Instant::now()
                                            + Duration::from_millis(
                                                OUTPUT_FLUSH_INTERVAL_MS as u64,
                                            ),
                                    );
                                }
                                accumulated.extend_from_slice(&data);
                                if accumulated.len() < OUTPUT_FLUSH_BYTES {
                                    continue;
                                }
                                let ok = tokio::select! {
                                    biased;
                                    _ = cancel_token.cancelled() => false,
                                    r = credits.permits.acquire() => r.map(|p| { p.forget(); true }).unwrap_or(false),
                                };
                                if !ok {
                                    break;
                                }
                                if flush_output(
                                    &tx_clone,
                                    &connection_id_clone,
                                    &mut accumulated,
                                    &cancel_token,
                                    &credits,
                                )
                                .await
                                    == SendOutcome::Closed
                                {
                                    break;
                                }
                                flush_deadline = None;
                            }
                            Err(e) => {
                                if !accumulated.is_empty() {
                                    let ok = tokio::select! {
                                        biased;
                                        _ = cancel_token.cancelled() => false,
                                        r = credits.permits.acquire() => r.map(|p| { p.forget(); true }).unwrap_or(false),
                                    };
                                    if !ok {
                                        break;
                                    }
                                    if flush_output(
                                        &tx_clone,
                                        &connection_id_clone,
                                        &mut accumulated,
                                        &cancel_token,
                                        &credits,
                                    )
                                    .await
                                        == SendOutcome::Closed
                                    {
                                        break;
                                    }
                                }
                                tracing::error!(
                                    "Error reading from PTY {}: {}",
                                    connection_id_clone,
                                    e
                                );
                                let error_msg = WsMessage::Error {
                                    message: format!("Connection lost: {}", e),
                                };
                                let _ = send_control(&tx_clone, &error_msg).await;
                                break;
                            }
                        }
                    }

                    tracing::info!("PTY reader task exiting for {}", connection_id_clone);
                });

                Ok(PtyLifecycleEvent::Started {
                    connection_id,
                    generation,
                })
            }
            WsMessage::Input {
                connection_id,
                data,
            } => {
                tracing::debug!(
                    "Received input for connection {}: {} bytes",
                    connection_id,
                    data.len()
                );
                let generation = active_pty_generations
                    .get(&connection_id)
                    .copied()
                    .ok_or_else(|| anyhow::anyhow!("PTY is not owned by this WebSocket"))?;
                self.connection_manager
                    .write_to_pty(&connection_id, data, Some(generation))
                    .await?;
                Ok(PtyLifecycleEvent::None)
            }
            WsMessage::Resize {
                connection_id,
                cols,
                rows,
            } => {
                tracing::info!("Resizing terminal {}: {}x{}", connection_id, cols, rows);
                self.connection_manager
                    .resize_pty(&connection_id, cols, rows)
                    .await?;
                let response = WsMessage::Success {
                    message: format!("Terminal resized: {}x{}", cols, rows),
                };
                send_control(&tx, &response).await?;
                Ok(PtyLifecycleEvent::None)
            }
            WsMessage::Pause { connection_id } => {
                // With credit-based flow control the frontend no longer sends
                // Pause — when credits run out the PTY reader blocks naturally.
                // This handler is kept for protocol compatibility.
                tracing::debug!(
                    "Pause received for connection: {} (no-op with credit flow control)",
                    connection_id
                );
                Ok(PtyLifecycleEvent::None)
            }
            WsMessage::Resume {
                connection_id,
                output_bytes,
            } => {
                tracing::debug!("Credit granted for connection: {}", connection_id);
                let credits = output_controls.lock().await.get(&connection_id).cloned();
                if let Some(credits) = credits {
                    credits.resume(output_bytes);
                }
                Ok(PtyLifecycleEvent::None)
            }
            WsMessage::Close {
                connection_id,
                generation,
            } => {
                tracing::info!(
                    "Closing PTY connection: {} (gen: {:?})",
                    connection_id,
                    generation
                );
                self.connection_manager
                    .close_pty_connection(&connection_id, generation)
                    .await?;
                let response = WsMessage::Success {
                    message: format!("PTY connection closed: {}", connection_id),
                };
                send_control(&tx, &response).await?;
                Ok(PtyLifecycleEvent::Closed {
                    connection_id,
                    generation,
                })
            }

            // ===== Desktop (RDP/VNC) message handling =====
            WsMessage::StartDesktop {
                connection_id,
                width: _width,
                height: _height,
            } => {
                tracing::info!("Starting desktop session: {}", connection_id);
                let client = self
                    .connection_manager
                    .get_desktop_connection(&connection_id)
                    .await;
                if let Some(client) = client {
                    let (w, h) = {
                        let c = client.read().await;
                        c.desktop_size()
                    };
                    let started = WsMessage::DesktopStarted {
                        connection_id: connection_id.clone(),
                        width: w,
                        height: h,
                    };
                    send_control(&tx, &started).await?;
                } else {
                    let error = WsMessage::Error {
                        message: format!("Desktop connection not found: {}", connection_id),
                    };
                    send_control(&tx, &error).await?;
                }
                Ok(PtyLifecycleEvent::None)
            }

            WsMessage::DesktopKeyEvent {
                connection_id,
                key_code,
                down,
            } => {
                if let Some(client) = self
                    .connection_manager
                    .get_desktop_connection(&connection_id)
                    .await
                {
                    let c = client.read().await;
                    if let Err(e) = c.send_key(key_code, down).await {
                        tracing::error!("Failed to send desktop key event: {}", e);
                    }
                }
                Ok(PtyLifecycleEvent::None)
            }

            WsMessage::DesktopPointerEvent {
                connection_id,
                x,
                y,
                button_mask,
            } => {
                if let Some(client) = self
                    .connection_manager
                    .get_desktop_connection(&connection_id)
                    .await
                {
                    let c = client.read().await;
                    if let Err(e) = c.send_pointer(x, y, button_mask).await {
                        tracing::error!("Failed to send desktop pointer event: {}", e);
                    }
                }
                Ok(PtyLifecycleEvent::None)
            }

            WsMessage::ClipboardUpdate {
                connection_id,
                text,
            } => {
                if let Some(client) = self
                    .connection_manager
                    .get_desktop_connection(&connection_id)
                    .await
                {
                    let c = client.read().await;
                    if let Err(e) = c.set_clipboard(text).await {
                        tracing::error!("Failed to set desktop clipboard: {}", e);
                    }
                }
                Ok(PtyLifecycleEvent::None)
            }

            WsMessage::RequestFullFrame { connection_id } => {
                if let Some(client) = self
                    .connection_manager
                    .get_desktop_connection(&connection_id)
                    .await
                {
                    let c = client.read().await;
                    if let Err(e) = c.request_full_frame().await {
                        tracing::error!("Failed to request full frame: {}", e);
                    }
                }
                Ok(PtyLifecycleEvent::None)
            }

            WsMessage::CloseDesktop { connection_id } => {
                tracing::info!("Closing desktop session: {}", connection_id);
                if let Err(e) = self
                    .connection_manager
                    .close_desktop_connection(&connection_id)
                    .await
                {
                    tracing::error!("Failed to close desktop connection: {}", e);
                }
                let response = WsMessage::Success {
                    message: format!("Desktop connection closed: {}", connection_id),
                };
                send_control(&tx, &response).await?;
                Ok(PtyLifecycleEvent::None)
            }

            _ => {
                tracing::warn!("Unexpected message type received");
                Ok(PtyLifecycleEvent::None)
            }
        }
    }
}

const ALLOWED_ORIGINS: &[&str] = &[
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
];

#[cfg(debug_assertions)]
const DEV_ORIGINS: &[&str] = &["http://localhost:1420", "http://127.0.0.1:1420"];
#[cfg(not(debug_assertions))]
const DEV_ORIGINS: &[&str] = &[];

fn generate_bridge_token() -> Result<String> {
    use base64::Engine;

    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes)
        .map_err(|error| anyhow::anyhow!("Failed to generate WebSocket bridge token: {error}"))?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |accumulator, (left, right)| {
        accumulator | (left ^ right)
    }) == 0
}

pub(crate) fn validate_handshake(
    origin: Option<&str>,
    query: Option<&str>,
    expected_token: &str,
) -> Result<(), &'static str> {
    if expected_token.is_empty() {
        return Err("bridge token not initialized");
    }

    if let Some(origin) = origin {
        let allowed = ALLOWED_ORIGINS
            .iter()
            .chain(DEV_ORIGINS.iter())
            .any(|allowed_origin| allowed_origin.eq_ignore_ascii_case(origin));
        if !allowed {
            return Err("origin not allowed");
        }
    }

    let presented = query.and_then(|value| {
        value
            .split('&')
            .find_map(|part| part.strip_prefix("token="))
    });

    match presented {
        Some(token) if constant_time_eq(token.as_bytes(), expected_token.as_bytes()) => Ok(()),
        Some(_) => Err("invalid token"),
        None => Err("missing token"),
    }
}

#[cfg(test)]
mod handshake_tests {
    use super::*;

    const TOKEN: &str = "s3cr3t-t0k3n_ABC";

    #[tokio::test]
    async fn input_barrier_without_owned_session_acknowledges_error_once() {
        let server = WebSocketServer::new(Arc::new(ConnectionManager::new()));
        let (tx, mut rx) = mpsc::channel(2);
        let cancel = CancellationToken::new();
        server
            .queue_input_barrier(tx, cancel, None, "other-tab".into(), 42)
            .await;
        let Some(Message::Text(json)) = rx.recv().await else {
            panic!("missing barrier reply");
        };
        let message: WsMessage = serde_json::from_str(&json).unwrap();
        assert!(matches!(message, WsMessage::InputBarrierAck {
            connection_id, barrier_id: 42, error: Some(error)
        } if connection_id == "other-tab" && error.contains("not owned")));
        assert!(rx.recv().await.is_none());
    }

    #[test]
    fn input_barrier_wire_format_uses_number_and_optional_error() {
        let input =
            r#"{"type":"InputBarrier","connection_id":"ssh","barrier_id":9007199254740991}"#;
        assert!(
            matches!(serde_json::from_str::<WsMessage>(input).unwrap(), WsMessage::InputBarrier {
            connection_id, barrier_id: 9007199254740991
        } if connection_id == "ssh")
        );
        let ack = serde_json::to_value(WsMessage::InputBarrierAck {
            connection_id: "ssh".into(),
            barrier_id: 42,
            error: None,
        })
        .unwrap();
        assert_eq!(
            ack,
            serde_json::json!({"type":"InputBarrierAck","connection_id":"ssh","barrier_id":42,"error":null})
        );
    }

    #[test]
    fn accepts_app_origin_with_valid_token() {
        assert_eq!(
            validate_handshake(
                Some("tauri://localhost"),
                Some("token=s3cr3t-t0k3n_ABC"),
                TOKEN
            ),
            Ok(())
        );
        assert_eq!(
            validate_handshake(
                Some("http://tauri.localhost"),
                Some("token=s3cr3t-t0k3n_ABC"),
                TOKEN
            ),
            Ok(())
        );
    }

    #[test]
    fn accepts_native_client_with_valid_token() {
        assert_eq!(
            validate_handshake(None, Some("token=s3cr3t-t0k3n_ABC"), TOKEN),
            Ok(())
        );
    }

    #[test]
    fn rejects_foreign_origin_even_with_valid_token() {
        assert_eq!(
            validate_handshake(
                Some("https://example.invalid"),
                Some("token=s3cr3t-t0k3n_ABC"),
                TOKEN
            ),
            Err("origin not allowed")
        );
        assert_eq!(
            validate_handshake(Some("null"), Some("token=s3cr3t-t0k3n_ABC"), TOKEN),
            Err("origin not allowed")
        );
    }

    #[test]
    fn rejects_missing_wrong_or_uninitialized_token() {
        assert_eq!(validate_handshake(None, None, TOKEN), Err("missing token"));
        assert_eq!(
            validate_handshake(None, Some("token="), TOKEN),
            Err("invalid token")
        );
        assert_eq!(
            validate_handshake(None, Some("token=nope"), TOKEN),
            Err("invalid token")
        );
        assert_eq!(
            validate_handshake(None, Some("token=s3cr3t-t0k3n_AB"), TOKEN),
            Err("invalid token")
        );
        assert_eq!(
            validate_handshake(None, Some("token=s3cr3t-t0k3n_ABCD"), TOKEN),
            Err("invalid token")
        );
        assert_eq!(
            validate_handshake(None, Some("token="), ""),
            Err("bridge token not initialized")
        );
    }

    #[test]
    fn finds_token_among_other_query_parameters() {
        assert_eq!(
            validate_handshake(None, Some("x=1&token=s3cr3t-t0k3n_ABC&y=2"), TOKEN),
            Ok(())
        );
    }

    #[test]
    fn generated_token_is_urlsafe_and_unique() {
        let first = generate_bridge_token().expect("first token");
        let second = generate_bridge_token().expect("second token");
        assert_eq!(first.len(), 43);
        assert!(first
            .chars()
            .all(|character| character.is_ascii_alphanumeric()
                || character == '-'
                || character == '_'));
        assert_ne!(first, second);
    }
}

#[cfg(test)]
mod receive_credit_tests {
    use super::*;

    #[tokio::test]
    async fn initial_credits_cannot_ack_or_exceed_two_frames() {
        let credits = Arc::new(OutputCredits::new(None, CancellationToken::new()));
        credits.resume(Some(123));
        assert_eq!(credits.permits.available_permits(), 0);
        credits.resume(None);
        credits.resume(None);
        credits.resume(None);
        assert_eq!(credits.permits.available_permits(), 2);
    }

    #[tokio::test]
    async fn exact_ack_matches_out_of_order_frame_and_prevents_overcredit() {
        let credits = Arc::new(OutputCredits::new(None, CancellationToken::new()));
        credits.resume(None);
        credits.resume(None);
        for len in [32768, 17] {
            credits.permits.acquire().await.unwrap().forget();
            credits.record_frame(len);
        }
        credits.resume(Some(18));
        assert_eq!(credits.permits.available_permits(), 0);
        credits.resume(Some(17));
        credits.resume(Some(17));
        assert_eq!(credits.permits.available_permits(), 1);
        credits.resume(Some(32768));
        assert_eq!(credits.permits.available_permits(), 2);
    }

    #[tokio::test]
    async fn older_frontend_ack_credits_the_oldest_outstanding_frame() {
        let credits = Arc::new(OutputCredits::new(None, CancellationToken::new()));
        credits.resume(None);
        credits.resume(None);
        credits.permits.acquire().await.unwrap().forget();
        credits.record_frame(123);
        assert_eq!(credits.take_ack(None), Some(123));
        assert_eq!(credits.take_ack(None), None);
    }
}
