use crate::connection_manager::ConnectionManager;
use crate::ftp_client::FtpConfig;
use crate::os_detect::{self, OsInfo};
use crate::sftp_client::{FileEntry, FileEntryType, SftpAuthMethod, SftpConfig};
use crate::ssh::{AuthMethod, SshConfig};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tauri::{Emitter, State};

#[derive(Debug, Serialize, Deserialize)]
pub struct ConnectRequest {
    pub connection_id: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_method: String,
    pub password: Option<String>,
    pub key_path: Option<String>,
    /// Inline PEM / OpenSSH private key (optional alternative to key_path).
    #[serde(default)]
    pub key_data: Option<String>,
    pub passphrase: Option<String>,
    /// TCP/SSH handshake timeout in seconds (from app settings).
    #[serde(default)]
    pub connection_timeout_secs: Option<u64>,
    /// SSH keepalive interval in seconds (from app settings). 0 disables.
    #[serde(default)]
    pub keepalive_interval_secs: Option<u64>,
    /// TOFU known_hosts verification. Defaults to true when omitted.
    #[serde(default = "default_true")]
    pub verify_host_key: bool,
    #[serde(default)]
    pub proxy_type: Option<String>,
    #[serde(default)]
    pub proxy_host: Option<String>,
    #[serde(default)]
    pub proxy_port: Option<u16>,
    #[serde(default)]
    pub proxy_username: Option<String>,
    #[serde(default)]
    pub proxy_password: Option<String>,
    /// Shell startup command(s) run after PTY is ready.
    #[serde(default)]
    pub startup_command: Option<String>,
    #[serde(default)]
    pub compression: Option<bool>,
    #[serde(default)]
    pub keepalive_enabled: Option<bool>,
    #[serde(default)]
    pub keepalive_interval: Option<u64>,
    #[serde(default)]
    pub keepalive_max: Option<u32>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Serialize, Deserialize)]
pub struct MemoryStats {
    pub total: u64,
    pub used: u64,
    pub free: u64,
    pub available: u64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct DiskStats {
    pub total: String,
    pub used: String,
    pub available: String,
    pub use_percent: f64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SystemStats {
    pub cpu_percent: f64,
    pub memory: MemoryStats,
    pub swap: MemoryStats,
    pub disk: DiskStats,
    pub uptime: String,
    pub load_average: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct CommandResponse {
    pub success: bool,
    pub output: Option<String>,
    pub error: Option<String>,
}

#[tauri::command]
pub async fn ssh_connect(
    request: ConnectRequest,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    // Keepalive defaults match the connection dialog UI: enabled at 60 s / 3.
    let keepalive_enabled = request.keepalive_enabled.unwrap_or(true);
    let keepalive_interval = if keepalive_enabled {
        Some(request.keepalive_interval.unwrap_or(60))
    } else {
        Some(0)
    };
    let effective_keepalive_interval = request.keepalive_interval_secs.or(keepalive_interval);
    let keepalive_max = if keepalive_enabled {
        Some(request.keepalive_max.unwrap_or(3))
    } else {
        None
    };

    let auth_method = match request.auth_method.as_str() {
        "password" => AuthMethod::Password {
            password: request.password.ok_or("Password required")?,
        },
        "publickey" => {
            // Missing/blank key_path is intentional: load_private_key()
            // resolves the user's default ~/.ssh/id_rsa or id_ed25519.
            AuthMethod::PublicKey {
                key_path: request.key_path,
                key_data: request.key_data,
                passphrase: request.passphrase,
            }
        }
        _ => return Err("Invalid auth method".to_string()),
    };

    let proxy = match request.proxy_type.as_deref() {
        Some(t) if !t.is_empty() && t != "none" => Some(crate::proxy_stream::ProxyConfig {
            proxy_type: t.to_string(),
            host: request.proxy_host.unwrap_or_default(),
            port: request.proxy_port.unwrap_or(0),
            username: request.proxy_username,
            password: request.proxy_password,
        }),
        _ => None,
    };

    let config = SshConfig {
        host: request.host,
        port: request.port,
        username: request.username,
        auth_method,
        connection_timeout_secs: request.connection_timeout_secs,
        keepalive_interval_secs: effective_keepalive_interval,
        verify_host_key: request.verify_host_key,
        proxy,
        startup_command: request.startup_command,
        compression: request.compression.unwrap_or(true),
        keepalive_max,
    };

    match state
        .create_connection(request.connection_id.clone(), config)
        .await
    {
        Ok(_) => Ok(CommandResponse {
            success: true,
            output: Some(format!("Connected: {}", request.connection_id)),
            error: None,
        }),
        Err(e) => Ok(CommandResponse {
            success: false,
            output: None,
            error: Some(e.to_string()),
        }),
    }
}

#[tauri::command]
pub async fn ssh_cancel_connect(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    if state.cancel_pending_connection(&connection_id).await {
        Ok(CommandResponse {
            success: true,
            output: Some("Connection cancelled".to_string()),
            error: None,
        })
    } else {
        Ok(CommandResponse {
            success: false,
            output: None,
            error: Some("No pending connection to cancel".to_string()),
        })
    }
}

#[tauri::command]
pub async fn ssh_disconnect(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    match state.close_connection(&connection_id).await {
        Ok(_) => Ok(CommandResponse {
            success: true,
            output: Some("Disconnected".to_string()),
            error: None,
        }),
        Err(e) => Ok(CommandResponse {
            success: false,
            output: None,
            error: Some(e.to_string()),
        }),
    }
}

#[tauri::command]
pub async fn ssh_disconnect_all(
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    state.close_all_connections().await;
    Ok(CommandResponse {
        success: true,
        output: Some("All connections closed".to_string()),
        error: None,
    })
}

#[tauri::command]
pub async fn ssh_execute_command(
    connection_id: String,
    command: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    // Transform interactive commands to batch mode
    let transformed_command = transform_interactive_command(&command);

    match client.execute_command(&transformed_command).await {
        Ok(output) => Ok(CommandResponse {
            success: true,
            output: Some(output),
            error: None,
        }),
        Err(e) => {
            // Check if it's an interactive command that failed
            let error_msg = if is_interactive_command(&command) {
                format!("{}\n\nNote: Interactive commands like '{}' may not work in this terminal. Try using batch mode alternatives.",
                    e,
                    get_command_name(&command))
            } else {
                e.to_string()
            };

            Ok(CommandResponse {
                success: false,
                output: None,
                error: Some(error_msg),
            })
        }
    }
}

// Helper function to transform interactive commands to batch mode
fn transform_interactive_command(command: &str) -> String {
    let cmd = command.trim();

    // Handle 'top' - convert to batch mode with 1 iteration
    if cmd == "top" || cmd.starts_with("top ") {
        return format!("{} -bn1", cmd);
    }

    // Handle 'htop' - suggest alternative
    if cmd == "htop" || cmd.starts_with("htop ") {
        return "top -bn1".to_string();
    }

    // Return original command if no transformation needed
    command.to_string()
}

// Helper function to check if a command is interactive
fn is_interactive_command(command: &str) -> bool {
    let cmd_name = get_command_name(command);
    matches!(
        cmd_name.as_str(),
        "top"
            | "htop"
            | "vim"
            | "vi"
            | "nano"
            | "emacs"
            | "less"
            | "more"
            | "man"
            | "tmux"
            | "screen"
    )
}

// Helper function to extract command name
fn get_command_name(command: &str) -> String {
    command.split_whitespace().next().unwrap_or("").to_string()
}

/// Get or detect OS info for a connection (cached after first call).
///
/// Concurrent callers for the same connection share a single in-flight
/// detection via `OnceCell`; only the first caller runs `detect_os`.
async fn get_os_info(
    connection_id: &str,
    client: &crate::ssh::SshClient,
    state: &Arc<ConnectionManager>,
) -> OsInfo {
    state
        .os_info_cache()
        .get_or_init(connection_id, || async {
            let info = os_detect::detect_os(client).await;
            tracing::info!(
                "Detected OS for {}: {} ({})",
                connection_id,
                info.pretty_name,
                info.id
            );
            info
        })
        .await
}

#[derive(Clone, Copy)]
enum StatsSection {
    Cpu,
    Mem,
    Swap,
    Disk,
    Uptime,
    Load,
}

/// Parse the delimited output produced by `OsInfo::system_stats_cmd()`.
///
/// Returns `None` when framing is missing, truncated, or out of order (e.g.
/// empty output or a Windows `cmd.exe`/PowerShell host that rejected POSIX
/// syntax), allowing callers on `OsFamily::Unknown` to fall back gracefully.
/// Missing or malformed individual sections default safely without affecting
/// other metrics.
fn parse_system_stats_output(output: &str) -> Option<SystemStats> {
    let expected = [
        os_detect::STATS_MARKER_CPU,
        os_detect::STATS_MARKER_MEM,
        os_detect::STATS_MARKER_SWAP,
        os_detect::STATS_MARKER_DISK,
        os_detect::STATS_MARKER_UPTIME,
        os_detect::STATS_MARKER_LOAD,
        os_detect::STATS_MARKER_END,
    ];
    let mut next = 0;
    let mut current: Option<StatsSection> = None;

    let mut cpu_raw = String::new();
    let mut mem_raw = String::new();
    let mut swap_raw = String::new();
    let mut disk_raw = String::new();
    let mut uptime_raw = String::new();
    let mut load_raw = String::new();

    for line in output.lines() {
        let trimmed = line.trim();
        if expected.contains(&trimmed) {
            if expected.get(next) != Some(&trimmed) {
                return None;
            }
            next += 1;
        }
        match trimmed {
            os_detect::STATS_MARKER_CPU => {
                current = Some(StatsSection::Cpu);
            }
            os_detect::STATS_MARKER_MEM => {
                current = Some(StatsSection::Mem);
            }
            os_detect::STATS_MARKER_SWAP => {
                current = Some(StatsSection::Swap);
            }
            os_detect::STATS_MARKER_DISK => {
                current = Some(StatsSection::Disk);
            }
            os_detect::STATS_MARKER_UPTIME => {
                current = Some(StatsSection::Uptime);
            }
            os_detect::STATS_MARKER_LOAD => {
                current = Some(StatsSection::Load);
            }
            os_detect::STATS_MARKER_END => {
                current = None;
            }
            _ => {
                if trimmed.is_empty() {
                    continue;
                }
                let target = match current {
                    Some(StatsSection::Cpu) => &mut cpu_raw,
                    Some(StatsSection::Mem) => &mut mem_raw,
                    Some(StatsSection::Swap) => &mut swap_raw,
                    Some(StatsSection::Disk) => &mut disk_raw,
                    Some(StatsSection::Uptime) => &mut uptime_raw,
                    Some(StatsSection::Load) => &mut load_raw,
                    None => continue,
                };
                if target.is_empty() {
                    target.push_str(trimmed);
                }
            }
        }
    }

    if next != expected.len() {
        return None;
    }

    let cpu_percent = cpu_raw
        .parse::<f64>()
        .ok()
        .filter(|value| (0.0..=100.0).contains(value))
        .unwrap_or(0.0);

    let mem_parts: Vec<&str> = mem_raw.split_whitespace().collect();
    let memory = MemoryStats {
        total: mem_parts.first().and_then(|s| s.parse().ok()).unwrap_or(0),
        used: mem_parts.get(1).and_then(|s| s.parse().ok()).unwrap_or(0),
        free: mem_parts.get(2).and_then(|s| s.parse().ok()).unwrap_or(0),
        available: mem_parts.get(3).and_then(|s| s.parse().ok()).unwrap_or(0),
    };

    let swap_parts: Vec<&str> = swap_raw.split_whitespace().collect();
    let swap = MemoryStats {
        total: swap_parts.first().and_then(|s| s.parse().ok()).unwrap_or(0),
        used: swap_parts.get(1).and_then(|s| s.parse().ok()).unwrap_or(0),
        free: swap_parts.get(2).and_then(|s| s.parse().ok()).unwrap_or(0),
        available: 0, // Swap doesn't have 'available' concept
    };

    let disk_parts: Vec<&str> = disk_raw.split_whitespace().collect();
    let disk = DiskStats {
        total: disk_parts.first().unwrap_or(&"0").to_string(),
        used: disk_parts.get(1).unwrap_or(&"0").to_string(),
        available: disk_parts.get(2).unwrap_or(&"0").to_string(),
        use_percent: disk_parts
            .get(3)
            .and_then(|s| s.trim_end_matches('%').parse::<f64>().ok())
            .filter(|value| value.is_finite() && *value >= 0.0)
            .unwrap_or(0.0),
    };

    let uptime = if uptime_raw.is_empty() {
        "Unknown".to_string()
    } else {
        uptime_raw
    };

    let load_average = if load_raw.is_empty() {
        None
    } else {
        Some(load_raw)
    };

    Some(SystemStats {
        cpu_percent,
        memory,
        swap,
        disk,
        uptime,
        load_average,
    })
}

/// Legacy 6-command sequential fallback used only when `OsFamily::Unknown`
/// (e.g. Windows OpenSSH with `cmd.exe` or PowerShell) rejects the POSIX
/// compound command.
async fn collect_system_stats_individual(
    client: &crate::ssh::SshClient,
    os_info: &OsInfo,
) -> SystemStats {
    let cpu_percent = client
        .execute_command(os_info.cpu_cmd())
        .await
        .ok()
        .and_then(|s| s.trim().parse::<f64>().ok())
        .unwrap_or(0.0);

    let mem_output = client
        .execute_command(os_info.memory_cmd())
        .await
        .unwrap_or_default();
    let mem_parts: Vec<&str> = mem_output.split_whitespace().collect();
    let memory = MemoryStats {
        total: mem_parts.first().and_then(|s| s.parse().ok()).unwrap_or(0),
        used: mem_parts.get(1).and_then(|s| s.parse().ok()).unwrap_or(0),
        free: mem_parts.get(2).and_then(|s| s.parse().ok()).unwrap_or(0),
        available: mem_parts.get(3).and_then(|s| s.parse().ok()).unwrap_or(0),
    };

    let swap_output = client
        .execute_command(os_info.swap_cmd())
        .await
        .unwrap_or_default();
    let swap_parts: Vec<&str> = swap_output.split_whitespace().collect();
    let swap = MemoryStats {
        total: swap_parts.first().and_then(|s| s.parse().ok()).unwrap_or(0),
        used: swap_parts.get(1).and_then(|s| s.parse().ok()).unwrap_or(0),
        free: swap_parts.get(2).and_then(|s| s.parse().ok()).unwrap_or(0),
        available: 0,
    };

    let disk_output = client
        .execute_command(os_info.disk_cmd())
        .await
        .unwrap_or_default();
    let disk_parts: Vec<&str> = disk_output.split_whitespace().collect();
    let disk = DiskStats {
        total: disk_parts.first().unwrap_or(&"0").to_string(),
        used: disk_parts.get(1).unwrap_or(&"0").to_string(),
        available: disk_parts.get(2).unwrap_or(&"0").to_string(),
        use_percent: disk_parts
            .get(3)
            .and_then(|s| s.trim_end_matches('%').parse().ok())
            .unwrap_or(0.0),
    };

    let uptime = client
        .execute_command(os_info.uptime_cmd())
        .await
        .unwrap_or_else(|_| "Unknown".to_string())
        .trim()
        .to_string();

    let load_average = client
        .execute_command(os_info.load_average_cmd())
        .await
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    SystemStats {
        cpu_percent,
        memory,
        swap,
        disk,
        uptime: if uptime.is_empty() {
            "Unknown".to_string()
        } else {
            uptime
        },
        load_average,
    }
}

/// Collect system stats over SSH using a single OS-aware compound command.
///
/// On POSIX targets (`Debian`, `RedHat`, `Alpine`, `Suse`, `Arch`,
/// `GenericLinux`, `MacOS`, `Bsd`), this executes at most one
/// `client.execute_command` call per poll. On `OsFamily::Unknown` (such as
/// Windows OpenSSH with `cmd.exe` or PowerShell), it falls back gracefully to
/// individual probes if the POSIX compound script is rejected.
pub(crate) async fn collect_system_stats(
    client: &crate::ssh::SshClient,
    os_info: &OsInfo,
) -> Result<SystemStats, String> {
    // SSH exec passes the command through the user's login shell, which may
    // be fish or tcsh even on Linux/FreeBSD. Decode the script inside POSIX sh.
    let compound_cmd =
        crate::ssh::remote_shell::sh_with_args(r#"exec sh -c "$1""#, &[os_info.system_stats_cmd()]);
    let result = client
        .execute_command(&compound_cmd)
        .await
        .map_err(|err| err.to_string())
        .and_then(|output| {
            parse_system_stats_output(&output)
                .ok_or_else(|| "Incomplete system stats frame".to_string())
        });
    if result.is_err() && os_info.family == os_detect::OsFamily::Unknown {
        return Ok(collect_system_stats_individual(client, os_info).await);
    }
    result
}

#[tauri::command]
pub async fn get_system_stats(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<SystemStats, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    // Detect OS for distro-aware commands
    let os_info = get_os_info(&connection_id, &client, state.inner()).await;

    collect_system_stats(&client, &os_info).await
}

#[tauri::command]
pub async fn list_files(
    connection_id: String,
    path: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<Vec<FileEntry>, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;
    let os_info = get_os_info(&connection_id, &client, state.inner()).await;
    let command = os_info.list_files_cmd(&path);

    let output = client
        .execute_command(&command)
        .await
        .map_err(|e| e.to_string())?;

    // Parse the `ls -l` output on the backend so the frontend never has to
    // guess the column layout. Supports GNU `--time-style=long-iso` (used when
    // GNU coreutils are detected) and the BusyBox/BSD default layout, plus
    // ACL/SELinux/no-group variants. See `ls_parser` for details.
    let entries = output
        .lines()
        .filter_map(crate::ls_parser::parse_ls_long_line)
        .collect::<Vec<_>>();

    Ok(entries)
}

#[derive(Debug, Serialize, Deserialize)]
pub struct FileTransferRequest {
    pub connection_id: String,
    pub local_path: String,
    pub remote_path: String,
    pub data: Option<Vec<u8>>, // For upload: file contents
}

#[derive(Debug, Serialize)]
pub struct FileTransferResponse {
    pub success: bool,
    pub bytes_transferred: Option<u64>,
    pub data: Option<Vec<u8>>, // For download: file contents
    pub error: Option<String>,
}

/// @deprecated Use `download_remote_file` instead. Kept for backward compatibility.
#[tauri::command]
pub async fn sftp_download_file(
    request: FileTransferRequest,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<FileTransferResponse, String> {
    let cancel = state.transfer_token(&request.connection_id).await;
    let connection = state
        .get_connection(&request.connection_id)
        .await
        .ok_or("Connection not found")?;
    let client = connection.read().await;

    let transfer = async {
        if request.local_path.is_empty() {
            client
                .download_file_to_memory(&request.remote_path)
                .await
                .map(|data| {
                    let bytes = data.len() as u64;
                    (bytes, Some(data))
                })
        } else {
            client
                .download_file(&request.remote_path, &request.local_path)
                .await
                .map(|bytes| (bytes, None))
        }
    };

    let result = tokio::select! {
        _ = cancel.cancelled() => Err(anyhow::anyhow!("Transfer cancelled")),
        result = transfer => result,
    };

    match result {
        Ok((bytes, data)) => Ok(FileTransferResponse {
            success: true,
            bytes_transferred: Some(bytes),
            data,
            error: None,
        }),
        Err(error) => Ok(FileTransferResponse {
            success: false,
            bytes_transferred: None,
            data: None,
            error: Some(error.to_string()),
        }),
    }
}

/// @deprecated Use `upload_remote_file` instead. Kept for backward compatibility.
#[tauri::command]
pub async fn sftp_upload_file(
    request: FileTransferRequest,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<FileTransferResponse, String> {
    let cancel = state.transfer_token(&request.connection_id).await;
    let connection = state
        .get_connection(&request.connection_id)
        .await
        .ok_or("Connection not found")?;
    let client = connection.read().await;

    let transfer = async {
        if let Some(data) = &request.data {
            client
                .upload_file_from_bytes(data, &request.remote_path)
                .await
        } else {
            client
                .upload_file(&request.local_path, &request.remote_path)
                .await
        }
    };

    let result = tokio::select! {
        _ = cancel.cancelled() => Err(anyhow::anyhow!("Transfer cancelled")),
        result = transfer => result,
    };

    match result {
        Ok(bytes) => Ok(FileTransferResponse {
            success: true,
            bytes_transferred: Some(bytes),
            data: None,
            error: None,
        }),
        Err(error) => Ok(FileTransferResponse {
            success: false,
            bytes_transferred: None,
            data: None,
            error: Some(error.to_string()),
        }),
    }
}

// File operation commands

/// Progress event payload emitted while a file transfer is in flight.
/// The frontend matches events by `connection_id` + optional `transfer_id`.
#[derive(Debug, Clone, Serialize)]
pub struct TransferProgressPayload {
    pub connection_id: String,
    pub transfer_id: Option<String>,
    pub bytes: u64,
}

const TRANSFER_PROGRESS_THROTTLE_INTERVAL: std::time::Duration =
    std::time::Duration::from_millis(100);

/// Throttles `transfer-progress` IPC events using a monotonic clock while
/// preserving immediate per-chunk cancellation checks and a final completion flush.
struct TransferProgressThrottler<F> {
    interval: std::time::Duration,
    last_emitted_at: Option<std::time::Instant>,
    last_emitted_bytes: Option<u64>,
    emit: F,
}

impl<F: FnMut(u64)> TransferProgressThrottler<F> {
    fn new(emit: F) -> Self {
        Self::with_interval(TRANSFER_PROGRESS_THROTTLE_INTERVAL, emit)
    }

    fn with_interval(interval: std::time::Duration, emit: F) -> Self {
        Self {
            interval,
            last_emitted_at: None,
            last_emitted_bytes: None,
            emit,
        }
    }

    fn on_progress(&mut self, bytes: u64, cancel: &tokio_util::sync::CancellationToken) -> bool {
        self.on_progress_at(bytes, std::time::Instant::now(), cancel)
    }

    fn on_progress_at(
        &mut self,
        bytes: u64,
        now: std::time::Instant,
        cancel: &tokio_util::sync::CancellationToken,
    ) -> bool {
        if cancel.is_cancelled() {
            return false;
        }
        let should_emit = match self.last_emitted_at {
            None => true,
            Some(last) => now.saturating_duration_since(last) >= self.interval,
        };
        if should_emit {
            (self.emit)(bytes);
            self.last_emitted_at = Some(now);
            self.last_emitted_bytes = Some(bytes);
        }
        !cancel.is_cancelled()
    }

    fn finish(&mut self, final_bytes: u64) {
        if self.last_emitted_bytes.unwrap_or(0) < final_bytes {
            (self.emit)(final_bytes);
            self.last_emitted_bytes = Some(final_bytes);
        }
    }
}

/// Emit a transfer-progress event (best-effort; the frontend may be gone).
fn emit_transfer_progress(
    app: &tauri::AppHandle,
    connection_id: &str,
    transfer_id: Option<&str>,
    bytes: u64,
) {
    let _ = app.emit(
        "transfer-progress",
        TransferProgressPayload {
            connection_id: connection_id.to_string(),
            transfer_id: transfer_id.map(str::to_string),
            bytes,
        },
    );
}

/// Refuse destructive/rename/copy operations on root or empty remote paths.
fn ensure_safe_remote_path(path: &str) -> Result<(), String> {
    let trimmed = path.trim();
    if trimmed.is_empty()
        || trimmed == "/"
        || trimmed == "\\"
        || trimmed == "~"
        || trimmed == "."
        || trimmed == ".."
    {
        return Err(format!("Refusing to operate on unsafe path: '{}'", trimmed));
    }
    Ok(())
}

fn parse_positive_pid(pid: &str) -> Result<i32, String> {
    let parsed = pid
        .parse::<i32>()
        .map_err(|_| format!("Invalid process id: {pid:?}"))?;
    if parsed <= 0 {
        return Err("Process id must be greater than zero".to_string());
    }
    Ok(parsed)
}

fn parse_signal_number(signal: Option<&str>) -> Result<u8, String> {
    let raw = signal.unwrap_or("15");
    let parsed = raw
        .parse::<u8>()
        .map_err(|_| format!("Invalid signal number: {raw:?}"))?;
    if !(1..=64).contains(&parsed) {
        return Err(format!("Signal number out of range: {parsed}"));
    }
    Ok(parsed)
}

fn exact_remote_path_command(operation: &str, path: &str) -> String {
    crate::ssh::remote_shell::sh_with_args(&format!(r#"{operation} -- "$1""#), &[path])
}

fn exact_remote_file_command(operation: &str, source_path: &str, dest_path: &str) -> String {
    crate::ssh::remote_shell::sh_with_args(
        &format!(
            r#"if [ -d "$2" ]; then printf "Destination is an existing directory: %s\\n" "$2" >&2; exit 1; fi; exec {operation} -- "$1" "$2""#
        ),
        &[source_path, dest_path],
    )
}

fn remote_file_size_command(path: &str) -> String {
    crate::ssh::remote_shell::sh_with_args(
        r#"stat -c %s -- "$1" 2>/dev/null || stat -f %z -- "$1""#,
        &[path],
    )
}

fn remote_base64_command(path: &str) -> String {
    crate::ssh::remote_shell::sh_with_args(
        r#"base64 -w0 -- "$1" 2>/dev/null || base64 -- "$1" | tr -d "\\n""#,
        &[path],
    )
}

fn log_sizes_command(paths: &[&str]) -> String {
    crate::ssh::remote_shell::sh_with_args(r#"du -h -- "$@" 2>/dev/null"#, paths)
}

fn read_log_command(source_type: &str, path: &str, lines: u32) -> String {
    let script = match source_type {
        "journal" => format!(r#"journalctl -u "$1" -n {lines} --no-pager 2>/dev/null"#),
        "docker" => format!(r#"docker logs --tail {lines} "$1" 2>&1"#),
        _ => format!(r#"tail -n {lines} -- "$1" 2>/dev/null"#),
    };
    crate::ssh::remote_shell::sh_with_args(&script, &[path])
}

fn search_log_command(
    source_type: &str,
    path: &str,
    pattern: &str,
    is_regex: bool,
    limit: u32,
) -> String {
    let grep = if is_regex {
        "grep -nE -i"
    } else {
        "grep -nF -i"
    };
    let script = match source_type {
        "journal" => format!(
            r#"journalctl -u "$1" --no-pager 2>/dev/null | {grep} -- "$2" | tail -n {limit}"#
        ),
        "docker" => format!(r#"docker logs "$1" 2>&1 | {grep} -- "$2" | tail -n {limit}"#),
        _ => format!(r#"{grep} -- "$2" "$1" 2>/dev/null | tail -n {limit}"#),
    };
    crate::ssh::remote_shell::sh_with_args(&script, &[path, pattern])
}

#[tauri::command]
pub async fn create_directory(
    connection_id: String,
    path: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<bool, String> {
    ensure_safe_remote_path(&path)?;
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;
    let command = exact_remote_path_command("mkdir -p", &path);

    match client.execute_command(&command).await {
        Ok(_) => Ok(true),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub async fn delete_file(
    connection_id: String,
    path: String,
    is_directory: bool,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<bool, String> {
    ensure_safe_remote_path(&path)?;
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;
    let command = if is_directory {
        exact_remote_path_command("rm -rf", &path)
    } else {
        exact_remote_path_command("rm -f", &path)
    };

    match client.execute_command(&command).await {
        Ok(_) => Ok(true),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub async fn rename_file(
    connection_id: String,
    old_path: String,
    new_path: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<bool, String> {
    ensure_safe_remote_path(&old_path)?;
    ensure_safe_remote_path(&new_path)?;
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;
    let command = exact_remote_file_command("mv", &old_path, &new_path);

    match client.execute_command(&command).await {
        Ok(_) => Ok(true),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub async fn create_file(
    connection_id: String,
    path: String,
    content: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<bool, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    // Upload the content as bytes
    match client
        .upload_file_from_bytes(content.as_bytes(), &path)
        .await
    {
        Ok(_) => Ok(true),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub async fn read_file_content(
    connection_id: String,
    path: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<String, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;
    let command = exact_remote_path_command("cat", &path);

    match client.execute_command(&command).await {
        Ok(output) => Ok(output),
        Err(e) => Err(e.to_string()),
    }
}

/// Response for `read_remote_file_base64`.
#[derive(Debug, Serialize, Deserialize)]
pub struct Base64FileResponse {
    pub data: String,
    pub size: u64,
    pub mime_type: String,
}

/// Read a remote file and return its content as base64 with an inferred MIME type.
/// Used for image previews in the embedded file viewer. Refuses files > 20 MB.
#[tauri::command]
pub async fn read_remote_file_base64(
    connection_id: String,
    path: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<Base64FileResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    // Refuse very large files to avoid memory / performance issues
    let size_cmd = remote_file_size_command(&path);
    let size_str = client
        .execute_command(&size_cmd)
        .await
        .unwrap_or_default()
        .trim()
        .to_string();
    let file_size: u64 = size_str.parse().unwrap_or(0);
    if file_size > 20 * 1024 * 1024 {
        return Err(format!(
            "File too large for preview ({} MB). Download it first to open with your local application.",
            file_size / (1024 * 1024)
        ));
    }

    // Read raw bytes via `cat` then base64-encode on the remote side.
    // `base64 -w0` (GNU) disables line wrapping; on macOS `base64` wraps by default,
    // so we pipe through `tr -d '\n'` as a portable fallback.
    let b64_cmd = remote_base64_command(&path);
    let b64_data = client
        .execute_command(&b64_cmd)
        .await
        .map_err(|e| e.to_string())?;

    // Infer MIME type from extension
    let ext = path.rsplit('.').next().unwrap_or("").to_lowercase();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "tiff" | "tif" => "image/tiff",
        "avif" => "image/avif",
        _ => "application/octet-stream",
    };

    Ok(Base64FileResponse {
        data: b64_data.trim().to_string(),
        size: file_size,
        mime_type: mime.to_string(),
    })
}

#[tauri::command]
pub async fn copy_file(
    connection_id: String,
    source_path: String,
    dest_path: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<bool, String> {
    ensure_safe_remote_path(&source_path)?;
    ensure_safe_remote_path(&dest_path)?;
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;
    let command = exact_remote_file_command("cp -R", &source_path, &dest_path);

    match client.execute_command(&command).await {
        Ok(_) => Ok(true),
        Err(e) => Err(e.to_string()),
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ProcessInfo {
    pub pid: String,
    pub user: String,
    pub cpu: String,
    pub mem: String,
    pub command: String,
}

#[derive(Debug, Serialize)]
pub struct ProcessListResponse {
    pub success: bool,
    pub processes: Option<Vec<ProcessInfo>>,
    pub error: Option<String>,
}

#[tauri::command]
pub async fn get_processes(
    connection_id: String,
    sort_by: Option<String>,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<ProcessListResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    // Use OS-aware process listing command
    let os_info = get_os_info(&connection_id, &client, state.inner()).await;
    let sort_option = match sort_by.as_deref() {
        Some("mem") => "mem",
        _ => "cpu",
    };
    let command = os_info.process_cmd(sort_option);

    match client.execute_command(&command).await {
        Ok(output) => {
            let mut processes = Vec::new();

            // Parse ps output (skip header line)
            for line in output.lines().skip(1) {
                let parts: Vec<&str> = line.split_whitespace().collect();
                if parts.len() >= 11 {
                    processes.push(ProcessInfo {
                        user: parts[0].to_string(),
                        pid: parts[1].to_string(),
                        cpu: parts[2].to_string(),
                        mem: parts[3].to_string(),
                        command: parts[10..].join(" "),
                    });
                }
            }

            Ok(ProcessListResponse {
                success: true,
                processes: Some(processes),
                error: None,
            })
        }
        Err(e) => Ok(ProcessListResponse {
            success: false,
            processes: None,
            error: Some(e.to_string()),
        }),
    }
}

#[tauri::command]
pub async fn kill_process(
    connection_id: String,
    pid: String,
    signal: Option<String>,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    let pid = parse_positive_pid(&pid)?;
    let sig = parse_signal_number(signal.as_deref())?;
    let command = format!("kill -{} {}", sig, pid);

    match client.execute_command(&command).await {
        Ok(output) => Ok(CommandResponse {
            success: true,
            output: Some(output),
            error: None,
        }),
        Err(e) => Ok(CommandResponse {
            success: false,
            output: None,
            error: Some(e.to_string()),
        }),
    }
}

#[tauri::command]
pub async fn list_connections(
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<Vec<String>, String> {
    Ok(state.list_connections().await)
}

#[derive(Debug, Serialize, Deserialize)]
#[allow(dead_code)] // Deserialized from frontend JSON for the tail_log command.
pub struct TailLogRequest {
    pub connection_id: String,
    pub log_path: String,
    pub lines: Option<u32>, // Number of lines to show (default 50)
}

#[tauri::command]
pub async fn tail_log(
    connection_id: String,
    log_path: String,
    lines: Option<u32>,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    let line_count = lines.unwrap_or(50);
    let command = read_log_command("file", &log_path, line_count);

    match client.execute_command(&command).await {
        Ok(output) => Ok(CommandResponse {
            success: true,
            output: Some(output),
            error: None,
        }),
        Err(e) => Ok(CommandResponse {
            success: false,
            output: None,
            error: Some(e.to_string()),
        }),
    }
}

#[tauri::command]
pub async fn list_log_files(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    // Common log directories
    let command = "find /var/log -type f -name '*.log' 2>/dev/null | head -50";

    match client.execute_command(command).await {
        Ok(output) => Ok(CommandResponse {
            success: true,
            output: Some(output),
            error: None,
        }),
        Err(e) => Ok(CommandResponse {
            success: false,
            output: None,
            error: Some(e.to_string()),
        }),
    }
}

// ── Enhanced Log Monitor Commands ──

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct LogSource {
    pub id: String,
    pub name: String,
    pub source_type: String, // "file" | "journal" | "docker"
    pub path: String,
    pub category: String, // "system" | "auth" | "kernel" | "service" | "container" | "application" | ...
    pub size_human: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct LogSourcesResponse {
    pub success: bool,
    pub sources: Vec<LogSource>,
    pub error: Option<String>,
}

fn categorize_log_file(name: &str) -> String {
    let lower = name.to_lowercase();
    if lower.contains("auth") || lower.contains("secure") || lower.contains("faillog") {
        "auth".into()
    } else if lower.contains("kern") || lower.contains("dmesg") {
        "kernel".into()
    } else if lower.contains("syslog") || lower.contains("messages") || lower.contains("boot") {
        "system".into()
    } else if lower.contains("cron") {
        "cron".into()
    } else if lower.contains("mail") {
        "mail".into()
    } else if lower.contains("dpkg") || lower.contains("yum") || lower.contains("apt") {
        "package".into()
    } else if lower.contains("nginx") || lower.contains("apache") || lower.contains("httpd") {
        "web".into()
    } else {
        "application".into()
    }
}

// BSD and GNU find both support -exec; test -r checks access as the SSH user.
const LOG_DISCOVERY_COMMAND: &str = concat!(
    "find /var/log -maxdepth 3 -type f \\( ",
    "-name '*.log' -o -name '*.log.*' -o ",
    "-name 'syslog' -o -name 'syslog.*' -o ",
    "-name 'messages' -o -name 'messages.*' -o ",
    "-name 'auth.log' -o -name 'auth.log.*' -o ",
    "-name 'secure' -o -name 'secure.*' -o ",
    "-name 'kern.log' -o -name 'daemon.log' -o ",
    "-name 'dmesg' -o -name 'mail.log' -o ",
    "-name 'cron' -o -name 'cron.log' -o ",
    "-name 'boot.log' -o -name 'dpkg.log' -o ",
    "-name 'yum.log' -o -name 'alternatives.log' ",
    "\\) -exec test -r {} \\; -print 2>/dev/null | head -80"
);

#[cfg(all(test, unix))]
mod log_discovery_command_tests {
    use super::LOG_DISCOVERY_COMMAND;
    use std::{fs, os::unix::fs::PermissionsExt, process::Command};

    #[test]
    fn discovers_only_matching_files_readable_by_the_current_user() {
        let dir = tempfile::tempdir().unwrap();
        let private = dir.path().join("private.log");
        fs::write(&private, "").unwrap();
        fs::set_permissions(&private, fs::Permissions::from_mode(0o000)).unwrap();
        fs::write(dir.path().join("with spaces.log"), "").unwrap();
        fs::write(dir.path().join("other.txt"), "").unwrap();

        let output = Command::new("sh")
            .args(["-c", &LOG_DISCOVERY_COMMAND.replacen("/var/log", ".", 1)])
            .current_dir(dir.path())
            .output()
            .unwrap();
        assert!(output.status.success());
        let stdout = String::from_utf8(output.stdout).unwrap();
        let paths: Vec<_> = stdout.lines().collect();
        assert!(paths.contains(&"./with spaces.log"));
        assert!(!paths.contains(&"./other.txt"));
        // A privileged account can legitimately read a mode-000 file.
        assert_eq!(
            paths.contains(&"./private.log"),
            fs::File::open(private).is_ok()
        );
    }

    #[test]
    fn compound_log_discovery_script_handles_spaces_special_chars_and_sizes() {
        use super::{parse_discover_log_sources_output, LOG_DISCOVERY_COMPOUND_SCRIPT};

        let dir = tempfile::tempdir().unwrap();
        let private = dir.path().join("private.log");
        fs::write(&private, "secret").unwrap();
        fs::set_permissions(&private, fs::Permissions::from_mode(0o000)).unwrap();
        fs::write(dir.path().join("with spaces.log"), "hello world\n").unwrap();
        fs::write(dir.path().join("app [1] 'quote'.log"), "line1\nline2\n").unwrap();
        fs::write(dir.path().join("other.txt"), "ignored").unwrap();

        // Never contact the developer's local Docker or systemd daemon in this test.
        let script = format!(
            "docker() {{ :; }}; systemctl() {{ :; }};\n{}",
            LOG_DISCOVERY_COMPOUND_SCRIPT.replacen("/var/log", ".", 1)
        );
        let output = Command::new("sh")
            .args(["-c", &script])
            .current_dir(dir.path())
            .output()
            .unwrap();
        assert!(output.status.success());
        let stdout = String::from_utf8(output.stdout).unwrap();
        let sources = parse_discover_log_sources_output(&stdout)
            .expect("compound log discovery output should parse");

        let with_spaces = sources
            .iter()
            .find(|s| s.path == "./with spaces.log")
            .expect("filename with spaces should be discovered");
        assert!(
            with_spaces.size_human.is_some(),
            "du -h should populate size_human for filename with spaces"
        );

        let special = sources
            .iter()
            .find(|s| s.path == "./app [1] 'quote'.log")
            .expect("filename with globs and quotes should be discovered");
        assert!(
            special.size_human.is_some(),
            "du -h should populate size_human for filename with special chars"
        );

        assert!(!sources.iter().any(|s| s.path == "./other.txt"));
        assert_eq!(
            sources.iter().any(|s| s.path == "./private.log"),
            fs::File::open(private).is_ok()
        );
    }
}

const LOG_DISCOVER_MARKER_FILES: &str = "===RSHELL_LOG_FILES===";
const LOG_DISCOVER_MARKER_SIZES: &str = "===RSHELL_LOG_SIZES===";
const LOG_DISCOVER_MARKER_SERVICES: &str = "===RSHELL_LOG_SERVICES===";
const LOG_DISCOVER_MARKER_DOCKER: &str = "===RSHELL_LOG_DOCKER===";
const LOG_DISCOVER_MARKER_END: &str = "===RSHELL_LOG_END===";

const LOG_DISCOVERY_COMPOUND_SCRIPT: &str = concat!(
    "printf '%s\\n' '===RSHELL_LOG_FILES==='\n",
    "files=$(",
    "find /var/log -maxdepth 3 -type f \\( ",
    "-name '*.log' -o -name '*.log.*' -o ",
    "-name 'syslog' -o -name 'syslog.*' -o ",
    "-name 'messages' -o -name 'messages.*' -o ",
    "-name 'auth.log' -o -name 'auth.log.*' -o ",
    "-name 'secure' -o -name 'secure.*' -o ",
    "-name 'kern.log' -o -name 'daemon.log' -o ",
    "-name 'dmesg' -o -name 'mail.log' -o ",
    "-name 'cron' -o -name 'cron.log' -o ",
    "-name 'boot.log' -o -name 'dpkg.log' -o ",
    "-name 'yum.log' -o -name 'alternatives.log' ",
    "\\) -exec test -r {} \\; -print 2>/dev/null | head -80",
    ")\n",
    "if [ -n \"$files\" ]; then\n",
    "  printf '%s\\n' \"$files\"\n",
    "fi\n",
    "printf '%s\\n' '===RSHELL_LOG_SIZES==='\n",
    "if [ -n \"$files\" ]; then\n",
    "  set --\n",
    "  old_ifs=$IFS\n",
    "  IFS='\n'\n",
    "  set -f\n",
    "  for f in $files; do\n",
    "    [ -n \"$f\" ] && set -- \"$@\" \"$f\"\n",
    "  done\n",
    "  set +f\n",
    "  IFS=$old_ifs\n",
    "  if [ $# -gt 0 ]; then\n",
    "    du -h -- \"$@\" 2>/dev/null\n",
    "  fi\n",
    "fi\n",
    "printf '%s\\n' '===RSHELL_LOG_SERVICES==='\n",
    "systemctl list-units --type=service --state=running --no-pager --no-legend 2>/dev/null | awk '{print $1}' | head -30\n",
    "printf '%s\\n' '===RSHELL_LOG_DOCKER==='\n",
    "docker ps --format '{{.Names}}\\t{{.Status}}' 2>/dev/null | head -20\n",
    "printf '%s\\n' '===RSHELL_LOG_END==='\n"
);

fn sort_log_sources(sources: &mut [LogSource]) {
    // Sort: files first (by category), then journals, then docker
    sources.sort_by(|a, b| {
        let type_order = |t: &str| match t {
            "file" => 0,
            "journal" => 1,
            "docker" => 2,
            _ => 3,
        };
        type_order(&a.source_type)
            .cmp(&type_order(&b.source_type))
            .then(a.category.cmp(&b.category))
            .then(a.name.cmp(&b.name))
    });
}

fn parse_log_file_lines(output: &str, sources: &mut Vec<LogSource>) {
    for line in output.lines() {
        let path = line.trim().to_string();
        if path.is_empty() {
            continue;
        }
        let name = path.rsplit('/').next().unwrap_or(&path).to_string();
        let category = categorize_log_file(&name);
        sources.push(LogSource {
            id: format!("file:{}", path),
            name,
            source_type: "file".into(),
            path,
            category,
            size_human: None,
        });
    }
}

fn apply_log_size_lines(output: &str, sources: &mut [LogSource]) {
    for line in output.lines() {
        let parts: Vec<&str> = line.trim().split('\t').collect();
        if parts.len() >= 2 {
            let size = parts[0].trim();
            let path = parts[1].trim();
            if let Some(src) = sources.iter_mut().find(|s| s.path == path) {
                src.size_human = Some(size.to_string());
            }
        }
    }
}

fn parse_log_service_lines(output: &str, sources: &mut Vec<LogSource>) {
    for line in output.lines() {
        let unit = line.trim().to_string();
        if unit.is_empty() || unit.starts_with("UNIT") {
            continue;
        }
        let name = unit.strip_suffix(".service").unwrap_or(&unit).to_string();
        sources.push(LogSource {
            id: format!("journal:{}", unit),
            name,
            source_type: "journal".into(),
            path: unit,
            category: "service".to_string(),
            size_human: None,
        });
    }
}

fn parse_log_docker_lines(output: &str, sources: &mut Vec<LogSource>) {
    if !output.contains("command not found") && !output.contains("Cannot connect") {
        for line in output.lines() {
            let parts: Vec<&str> = line.trim().splitn(2, '\t').collect();
            if parts.is_empty() || parts[0].is_empty() {
                continue;
            }
            let container = parts[0].to_string();
            let status = parts.get(1).map(|s| s.to_string());
            sources.push(LogSource {
                id: format!("docker:{}", container),
                name: container.clone(),
                source_type: "docker".into(),
                path: container,
                category: "container".to_string(),
                size_human: status,
            });
        }
    }
}

/// Match whole framing lines, not a marker inside a path, GPU name, or shell banner.
fn split_marker_line<'a>(text: &'a str, marker: &str) -> Option<(&'a str, &'a str)> {
    let mut offset = 0;
    for line in text.split_inclusive('\n') {
        if line.trim_end_matches(['\r', '\n']) == marker {
            return Some((&text[..offset], &text[offset + line.len()..]));
        }
        offset += line.len();
    }
    None
}

fn extract_marker_section<'a>(text: &'a str, start: &str, end: &str) -> Option<&'a str> {
    let (_, tail) = split_marker_line(text, start)?;
    Some(split_marker_line(tail, end)?.0)
}

pub(crate) fn parse_discover_log_sources_output(output: &str) -> Option<Vec<LogSource>> {
    let files_section =
        extract_marker_section(output, LOG_DISCOVER_MARKER_FILES, LOG_DISCOVER_MARKER_SIZES)?;
    let sizes_section = extract_marker_section(
        output,
        LOG_DISCOVER_MARKER_SIZES,
        LOG_DISCOVER_MARKER_SERVICES,
    )?;
    let services_section = extract_marker_section(
        output,
        LOG_DISCOVER_MARKER_SERVICES,
        LOG_DISCOVER_MARKER_DOCKER,
    )?;
    let docker_section =
        extract_marker_section(output, LOG_DISCOVER_MARKER_DOCKER, LOG_DISCOVER_MARKER_END)?;

    let mut sources = Vec::new();
    parse_log_file_lines(files_section, &mut sources);
    apply_log_size_lines(sizes_section, &mut sources);
    parse_log_service_lines(services_section, &mut sources);
    parse_log_docker_lines(docker_section, &mut sources);
    sort_log_sources(&mut sources);
    Some(sources)
}

/// Legacy 4-command sequential fallback used when a non-POSIX remote shell
/// rejects the compound POSIX script.
pub(crate) async fn discover_log_sources_individual(
    client: &crate::ssh::SshClient,
) -> Vec<LogSource> {
    let mut sources: Vec<LogSource> = Vec::new();

    if let Ok(output) = client.execute_command(LOG_DISCOVERY_COMMAND).await {
        parse_log_file_lines(&output, &mut sources);
    }

    // Get file sizes using du -h
    if !sources.is_empty() {
        let file_paths: Vec<&str> = sources
            .iter()
            .filter(|s| s.source_type == "file")
            .map(|s| s.path.as_str())
            .collect();

        if !file_paths.is_empty() {
            let size_cmd = log_sizes_command(&file_paths);
            if let Ok(output) = client.execute_command(&size_cmd).await {
                apply_log_size_lines(&output, &mut sources);
            }
        }
    }

    // 2. Discover journalctl services
    let journal_cmd = "systemctl list-units --type=service --state=running --no-pager --no-legend 2>/dev/null | awk '{print $1}' | head -30";
    if let Ok(output) = client.execute_command(journal_cmd).await {
        parse_log_service_lines(&output, &mut sources);
    }

    // 3. Discover docker containers
    let docker_cmd = r#"docker ps --format '{{.Names}}\t{{.Status}}' 2>/dev/null | head -20"#;
    if let Ok(output) = client.execute_command(docker_cmd).await {
        parse_log_docker_lines(&output, &mut sources);
    }

    sort_log_sources(&mut sources);
    sources
}

/// Discover log sources over SSH in a single compound POSIX command, falling
/// back to sequential probes if a non-POSIX remote shell rejects compound syntax.
pub(crate) async fn collect_log_sources(client: &crate::ssh::SshClient) -> Vec<LogSource> {
    let compound_cmd = crate::ssh::remote_shell::sh_with_args(
        r#"exec sh -c "$1""#,
        &[LOG_DISCOVERY_COMPOUND_SCRIPT],
    );
    if let Ok(output) = client.execute_command(&compound_cmd).await {
        if let Some(sources) = parse_discover_log_sources_output(&output) {
            return sources;
        }
    }
    discover_log_sources_individual(client).await
}

#[tauri::command]
pub async fn discover_log_sources(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<LogSourcesResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;
    let client = connection.read().await;

    let sources = collect_log_sources(&client).await;

    Ok(LogSourcesResponse {
        success: true,
        sources,
        error: None,
    })
}

#[tauri::command]
pub async fn read_log(
    connection_id: String,
    source_type: String, // "file" | "journal" | "docker" | "custom"
    path: String,
    lines: Option<u32>,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;
    let client = connection.read().await;

    let line_count = lines.unwrap_or(200);

    let cmd = read_log_command(&source_type, &path, line_count);

    match client.execute_command(&cmd).await {
        Ok(output) => Ok(CommandResponse {
            success: true,
            output: Some(output),
            error: None,
        }),
        Err(e) => Ok(CommandResponse {
            success: false,
            output: None,
            error: Some(e.to_string()),
        }),
    }
}

#[tauri::command]
pub async fn search_log(
    connection_id: String,
    source_type: String,
    path: String,
    pattern: String,
    is_regex: Option<bool>,
    max_results: Option<u32>,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;
    let client = connection.read().await;

    let limit = max_results.unwrap_or(500);
    let cmd = search_log_command(
        &source_type,
        &path,
        &pattern,
        is_regex.unwrap_or(false),
        limit,
    );

    match client.execute_command(&cmd).await {
        Ok(output) => Ok(CommandResponse {
            success: true,
            output: Some(output),
            error: None,
        }),
        Err(e) => Ok(CommandResponse {
            success: false,
            output: None,
            error: Some(e.to_string()),
        }),
    }
}

// Network interface statistics
#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct NetworkInterface {
    pub name: String,
    pub rx_bytes: u64,
    pub tx_bytes: u64,
    pub rx_packets: u64,
    pub tx_packets: u64,
}

#[derive(Debug, serde::Serialize)]
pub struct NetworkStatsResponse {
    pub success: bool,
    pub interfaces: Vec<NetworkInterface>,
    pub error: Option<String>,
}

#[tauri::command]
pub async fn get_network_stats(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<NetworkStatsResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    // Use OS-aware network stats command
    let os_info = get_os_info(&connection_id, &client, state.inner()).await;
    let command = os_info.network_stats_cmd();

    match client.execute_command(command).await {
        Ok(output) => {
            let mut interfaces = Vec::new();

            for line in output.lines() {
                if line.trim().is_empty() {
                    continue;
                }

                let parts: Vec<&str> = line.split(',').collect();
                if parts.len() == 5 {
                    if let (Ok(rx_bytes), Ok(tx_bytes), Ok(rx_packets), Ok(tx_packets)) = (
                        parts[1].parse::<u64>(),
                        parts[2].parse::<u64>(),
                        parts[3].parse::<u64>(),
                        parts[4].parse::<u64>(),
                    ) {
                        interfaces.push(NetworkInterface {
                            name: parts[0].to_string(),
                            rx_bytes,
                            tx_bytes,
                            rx_packets,
                            tx_packets,
                        });
                    }
                }
            }

            Ok(NetworkStatsResponse {
                success: true,
                interfaces,
                error: None,
            })
        }
        Err(e) => Ok(NetworkStatsResponse {
            success: false,
            interfaces: Vec::new(),
            error: Some(e.to_string()),
        }),
    }
}

// Active network connections
#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct NetworkConnection {
    pub protocol: String,
    pub local_address: String,
    pub remote_address: String,
    pub state: String,
    pub pid_program: String,
}

#[derive(Debug, serde::Serialize)]
pub struct ConnectionsResponse {
    pub success: bool,
    pub connections: Vec<NetworkConnection>,
    pub error: Option<String>,
}

#[tauri::command]
pub async fn get_active_connections(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<ConnectionsResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    // Use OS-aware command (ss on modern systems, netstat on older ones)
    let os_info = get_os_info(&connection_id, &client, state.inner()).await;
    let command = os_info.active_connections_cmd();

    match client.execute_command(command).await {
        Ok(output) => {
            let mut connections = Vec::new();

            for line in output.lines() {
                if line.trim().is_empty() {
                    continue;
                }

                // Parse ss output format: Proto Recv-Q Send-Q Local-Address:Port Peer-Address:Port Process
                let parts: Vec<&str> = line.split_whitespace().collect();
                if parts.len() >= 5 {
                    let protocol = parts[0].to_string();
                    let local_address = parts[4].to_string();
                    let remote_address = parts[5].to_string();
                    let state = if parts.len() > 1 && parts[1] != "0" {
                        "ESTAB".to_string()
                    } else {
                        parts.get(1).unwrap_or(&"").to_string()
                    };
                    let pid_program = parts.get(6).unwrap_or(&"").to_string();

                    connections.push(NetworkConnection {
                        protocol,
                        local_address,
                        remote_address,
                        state,
                        pid_program,
                    });
                }
            }

            Ok(ConnectionsResponse {
                success: true,
                connections,
                error: None,
            })
        }
        Err(e) => Ok(ConnectionsResponse {
            success: false,
            connections: Vec::new(),
            error: Some(e.to_string()),
        }),
    }
}

// Network bandwidth monitoring (real-time)
#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct NetworkBandwidth {
    pub interface: String,
    pub rx_bytes_per_sec: f64,
    pub tx_bytes_per_sec: f64,
}

#[derive(Debug, serde::Serialize)]
pub struct BandwidthResponse {
    pub success: bool,
    pub bandwidth: Vec<NetworkBandwidth>,
    pub error: Option<String>,
}

#[tauri::command]
pub async fn get_network_bandwidth(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<BandwidthResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    // Use OS-aware bandwidth sampling command
    let os_info = get_os_info(&connection_id, &client, state.inner()).await;
    let command = os_info.network_bandwidth_cmd();

    match client.execute_command(command).await {
        Ok(output) => {
            let mut bandwidth = Vec::new();

            // The command already diffs its two samples and emits a flat
            // `interface,rx_per_sec,tx_per_sec` list, so there is nothing to
            // pair up here. It used to emit both snapshots and match them by
            // splitting the line count in half, which made this parser depend
            // on the command emitting exactly two well-formed blocks in order.
            for line in output.lines() {
                let line = line.trim();
                if line.is_empty() {
                    continue;
                }
                let parts: Vec<&str> = line.split(',').collect();
                if parts.len() != 3 {
                    continue;
                }
                if let (Ok(rx), Ok(tx)) = (parts[1].parse::<f64>(), parts[2].parse::<f64>()) {
                    bandwidth.push(NetworkBandwidth {
                        interface: parts[0].to_string(),
                        rx_bytes_per_sec: rx,
                        tx_bytes_per_sec: tx,
                    });
                }
            }

            Ok(BandwidthResponse {
                success: true,
                bandwidth,
                error: None,
            })
        }
        Err(e) => Ok(BandwidthResponse {
            success: false,
            bandwidth: Vec::new(),
            error: Some(e.to_string()),
        }),
    }
}

// Network latency monitoring (SSH connection latency)
#[derive(Debug, serde::Serialize)]
pub struct LatencyResponse {
    pub success: bool,
    pub latency_ms: Option<f64>,
    pub error: Option<String>,
}

#[tauri::command]
pub async fn get_network_latency(
    connection_id: String,
    _target: Option<String>,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<LatencyResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    // Measure SSH connection latency by timing a simple command execution
    // This gives us the round-trip time between client and remote server
    let start = std::time::Instant::now();

    // Execute a lightweight command (echo) to measure latency
    match client.execute_command("echo ping").await {
        Ok(output) => {
            let duration = start.elapsed();
            let latency_ms = duration.as_secs_f64() * 1000.0;

            // Verify the command executed successfully
            if output.trim() == "ping" {
                Ok(LatencyResponse {
                    success: true,
                    latency_ms: Some(latency_ms),
                    error: None,
                })
            } else {
                Ok(LatencyResponse {
                    success: false,
                    latency_ms: None,
                    error: Some("Command verification failed".to_string()),
                })
            }
        }
        Err(e) => Ok(LatencyResponse {
            success: false,
            latency_ms: None,
            error: Some(format!("SSH connection error: {}", e)),
        }),
    }
}

// Disk usage details
#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct DiskInfo {
    pub filesystem: String,
    pub path: String,
    pub total: String,
    pub used: String,
    pub available: String,
    pub usage: u32,
}

#[derive(Debug, serde::Serialize)]
pub struct DiskUsageResponse {
    pub success: bool,
    pub disks: Vec<DiskInfo>,
    pub error: Option<String>,
}

#[tauri::command]
pub async fn get_disk_usage(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<DiskUsageResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    // Use OS-aware disk usage command
    let os_info = get_os_info(&connection_id, &client, state.inner()).await;
    let command = os_info.disk_usage_cmd();

    match client.execute_command(command).await {
        Ok(output) => {
            let mut disks = Vec::new();

            for line in output.lines() {
                if line.trim().is_empty() {
                    continue;
                }

                // Parse format: filesystem|mountpoint|size|used|avail|use%
                let parts: Vec<&str> = line.split('|').collect();
                if parts.len() == 6 {
                    // Parse usage percentage (remove % sign)
                    let usage_str = parts[5].trim_end_matches('%');
                    let usage = usage_str.parse::<u32>().unwrap_or(0);

                    disks.push(DiskInfo {
                        filesystem: parts[0].to_string(),
                        path: parts[1].to_string(),
                        total: parts[2].to_string(),
                        used: parts[3].to_string(),
                        available: parts[4].to_string(),
                        usage,
                    });
                }
            }

            Ok(DiskUsageResponse {
                success: true,
                disks,
                error: None,
            })
        }
        Err(e) => Ok(DiskUsageResponse {
            success: false,
            disks: Vec::new(),
            error: Some(e.to_string()),
        }),
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[allow(dead_code)] // Deserialized from frontend JSON for the ssh_tab_complete command.
pub struct TabCompletionRequest {
    pub connection_id: String,
    pub input: String,
    pub cursor_position: usize,
}

#[derive(Debug, Serialize)]
pub struct TabCompletionResponse {
    pub success: bool,
    pub completions: Vec<String>,
    pub common_prefix: Option<String>,
    pub error: Option<String>,
}

#[tauri::command]
pub async fn ssh_tab_complete(
    connection_id: String,
    input: String,
    cursor_position: usize,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<TabCompletionResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;

    // Extract the word to complete (last word before cursor)
    let text_before_cursor = &input[..cursor_position.min(input.len())];
    let words: Vec<&str> = text_before_cursor.split_whitespace().collect();
    let word_to_complete = words.last().copied().unwrap_or("");

    // Determine completion type
    let is_first_word = words.len() <= 1;

    // Build completion command based on context
    let completion_cmd = if is_first_word {
        // Command completion: use compgen -c for commands
        format!("compgen -c {} 2>/dev/null || echo", word_to_complete)
    } else {
        // File/directory completion: use compgen -f for files
        format!(
            "compgen -f {} 2>/dev/null || ls -1ap {} 2>/dev/null | grep '^{}' || echo",
            word_to_complete,
            if word_to_complete.is_empty() {
                "."
            } else {
                word_to_complete
            },
            word_to_complete
        )
    };

    match client.execute_command(&completion_cmd).await {
        Ok(output) => {
            let completions: Vec<String> = output
                .lines()
                .filter(|s| !s.is_empty() && s.starts_with(word_to_complete))
                .map(|s| s.trim().to_string())
                .take(50) // Limit to 50 completions
                .collect();

            // Find common prefix
            let common_prefix = if completions.len() > 1 {
                find_common_prefix(&completions)
            } else {
                None
            };

            Ok(TabCompletionResponse {
                success: true,
                completions,
                common_prefix,
                error: None,
            })
        }
        Err(e) => Ok(TabCompletionResponse {
            success: false,
            completions: Vec::new(),
            common_prefix: None,
            error: Some(e.to_string()),
        }),
    }
}

// Helper function to find common prefix among strings
fn find_common_prefix(strings: &[String]) -> Option<String> {
    if strings.is_empty() {
        return None;
    }
    if strings.len() == 1 {
        return Some(strings[0].clone());
    }

    let first = &strings[0];
    let mut prefix = String::new();

    for (i, ch) in first.chars().enumerate() {
        if strings.iter().all(|s| s.chars().nth(i) == Some(ch)) {
            prefix.push(ch);
        } else {
            break;
        }
    }

    if prefix.is_empty() || prefix == strings[0] {
        None
    } else {
        Some(prefix)
    }
}

// ========== GPU Monitoring ==========

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum GpuVendor {
    Nvidia,
    Amd,
    Unknown,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
pub struct GpuInfo {
    pub index: u32,
    pub name: String,
    pub vendor: GpuVendor,
    pub driver_version: Option<String>,
    pub cuda_version: Option<String>, // NVIDIA only
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
pub struct GpuStats {
    pub index: u32,
    pub name: String,
    pub vendor: GpuVendor,
    pub utilization: f64,          // GPU core usage %
    pub memory_used: u64,          // MiB
    pub memory_total: u64,         // MiB
    pub memory_percent: f64,       // Calculated
    pub temperature: Option<f64>,  // Celsius
    pub power_draw: Option<f64>,   // Watts
    pub power_limit: Option<f64>,  // Watts
    pub fan_speed: Option<f64>,    // %
    pub encoder_util: Option<f64>, // NVIDIA NVENC %
    pub decoder_util: Option<f64>, // NVIDIA NVDEC %
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
pub struct GpuDetectionResult {
    pub available: bool,
    pub vendor: GpuVendor,
    pub gpus: Vec<GpuInfo>,
    pub detection_method: String, // "nvidia-smi", "rocm-smi", "sysfs", "none"
}

#[derive(Debug, Serialize)]
pub struct GpuStatsResponse {
    pub success: bool,
    pub gpus: Vec<GpuStats>,
    pub error: Option<String>,
}

const GPU_DETECT_MARKER_START: &str = "===RSHELL_GPU_DETECT_START===";
const GPU_DETECT_MARKER_METHOD: &str = "===RSHELL_GPU_METHOD===";
const GPU_DETECT_MARKER_DATA: &str = "===RSHELL_GPU_DATA===";
const GPU_DETECT_MARKER_CUDA: &str = "===RSHELL_GPU_CUDA===";
const GPU_DETECT_MARKER_END: &str = "===RSHELL_GPU_DETECT_END===";

const GPU_DETECT_COMPOUND_SCRIPT: &str = concat!(
    "printf '%s\\n' '===RSHELL_GPU_DETECT_START==='\n",
    "if command -v nvidia-smi >/dev/null 2>&1; then\n",
    "  nv_out=$(nvidia-smi --query-gpu=index,name,driver_version --format=csv,noheader 2>/dev/null)\n",
    "  if [ -n \"$nv_out\" ] && printf '%s\\n' \"$nv_out\" | grep -q ','; then\n",
    "    printf '%s\\n' '===RSHELL_GPU_METHOD==='\n",
    "    printf '%s\\n' 'nvidia-smi'\n",
    "    printf '%s\\n' '===RSHELL_GPU_DATA==='\n",
    "    printf '%s\\n' \"$nv_out\"\n",
    "    printf '%s\\n' '===RSHELL_GPU_CUDA==='\n",
    "    nvidia-smi 2>/dev/null | sed -n 's/.*CUDA Version: \\([0-9.]*\\).*/\\1/p' | head -1\n",
    "    printf '%s\\n' '===RSHELL_GPU_DETECT_END==='\n",
    "    exit 0\n",
    "  fi\n",
    "fi\n",
    "if command -v rocm-smi >/dev/null 2>&1; then\n",
    "  rocm_out=$(rocm-smi --showid --showproductname 2>/dev/null)\n",
    "  if [ -n \"$rocm_out\" ] && printf '%s\\n' \"$rocm_out\" | grep -q 'GPU'; then\n",
    "    printf '%s\\n' '===RSHELL_GPU_METHOD==='\n",
    "    printf '%s\\n' 'rocm-smi'\n",
    "    printf '%s\\n' '===RSHELL_GPU_DATA==='\n",
    "    printf '%s\\n' \"$rocm_out\"\n",
    "    printf '%s\\n' '===RSHELL_GPU_DETECT_END==='\n",
    "    exit 0\n",
    "  fi\n",
    "fi\n",
    "sysfs_cards=$(ls -d /sys/class/drm/card[0-9]*/device/gpu_busy_percent 2>/dev/null)\n",
    "if [ -n \"$sysfs_cards\" ]; then\n",
    "  printf '%s\\n' '===RSHELL_GPU_METHOD==='\n",
    "  printf '%s\\n' 'sysfs'\n",
    "  printf '%s\\n' '===RSHELL_GPU_DATA==='\n",
    "  printf '%s\\n' \"$sysfs_cards\"\n",
    "  printf '%s\\n' '===RSHELL_GPU_DETECT_END==='\n",
    "  exit 0\n",
    "fi\n",
    "printf '%s\\n' '===RSHELL_GPU_METHOD==='\n",
    "printf '%s\\n' 'none'\n",
    "printf '%s\\n' '===RSHELL_GPU_DETECT_END==='\n"
);

fn parse_nvidia_detection_rows(output: &str, cuda_version: Option<String>) -> Vec<GpuInfo> {
    let mut gpus = Vec::new();
    for line in output.lines() {
        if line.contains("nvidia-smi") || line.trim().is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.split(',').map(|s| s.trim()).collect();
        if parts.len() >= 2 {
            let index = parts[0].parse::<u32>().unwrap_or(0);
            let name = parts[1].to_string();
            let driver_version = parts.get(2).map(|s| s.to_string());
            gpus.push(GpuInfo {
                index,
                name,
                vendor: GpuVendor::Nvidia,
                driver_version,
                cuda_version: cuda_version.clone(),
            });
        }
    }
    gpus
}

fn parse_rocm_detection_output(output: &str) -> Vec<GpuInfo> {
    let output = output.trim();
    if output.is_empty() || output.contains("not found") || !output.contains("GPU") {
        return Vec::new();
    }
    let mut current_index = 0u32;
    let mut current_name = String::new();

    for line in output.lines() {
        if line.contains("rocm-smi") || line.trim().is_empty() || line.starts_with('=') {
            continue;
        }
        if line.contains("GPU[") {
            if let Some(start) = line.find("GPU[") {
                if let Some(end) = line[start..].find(']') {
                    let idx_str = &line[start + 4..start + end];
                    current_index = idx_str.parse::<u32>().unwrap_or(current_index);
                }
            }
        }
        if line.contains("Card series:") || line.contains("Card model:") {
            if let Some(name) = line.split(':').nth(1) {
                current_name = name.trim().to_string();
            }
        }
    }

    if current_name.is_empty() {
        current_name = "AMD GPU".to_string();
    }

    vec![GpuInfo {
        index: current_index,
        name: current_name,
        vendor: GpuVendor::Amd,
        driver_version: None,
        cuda_version: None,
    }]
}

fn build_sysfs_gpu_list(card_count: u32) -> Vec<GpuInfo> {
    (0..card_count)
        .map(|i| GpuInfo {
            index: i,
            name: format!("AMD GPU {}", i),
            vendor: GpuVendor::Amd,
            driver_version: None,
            cuda_version: None,
        })
        .collect()
}

pub(crate) fn parse_gpu_detection_compound_output(output: &str) -> Option<GpuDetectionResult> {
    let frame = extract_marker_section(output, GPU_DETECT_MARKER_START, GPU_DETECT_MARKER_END)?;
    let (_, after_method) = split_marker_line(frame, GPU_DETECT_MARKER_METHOD)?;
    let method_line = after_method.lines().next()?.trim();

    match method_line {
        "nvidia-smi" => {
            let data_section = extract_marker_section(
                after_method,
                GPU_DETECT_MARKER_DATA,
                GPU_DETECT_MARKER_CUDA,
            )?;
            let cuda_section = split_marker_line(after_method, GPU_DETECT_MARKER_CUDA)?.1;
            let cuda_version = cuda_section
                .lines()
                .map(str::trim)
                .find(|s| !s.is_empty())
                .map(ToString::to_string);
            let gpus = parse_nvidia_detection_rows(data_section, cuda_version);
            if gpus.is_empty() {
                return Some(GpuDetectionResult {
                    available: false,
                    vendor: GpuVendor::Unknown,
                    gpus: Vec::new(),
                    detection_method: "none".to_string(),
                });
            }
            Some(GpuDetectionResult {
                available: true,
                vendor: GpuVendor::Nvidia,
                gpus,
                detection_method: "nvidia-smi".to_string(),
            })
        }
        "rocm-smi" => {
            let data_section = split_marker_line(after_method, GPU_DETECT_MARKER_DATA)?.1;
            let gpus = parse_rocm_detection_output(data_section);
            if gpus.is_empty() {
                return Some(GpuDetectionResult {
                    available: false,
                    vendor: GpuVendor::Unknown,
                    gpus: Vec::new(),
                    detection_method: "none".to_string(),
                });
            }
            Some(GpuDetectionResult {
                available: true,
                vendor: GpuVendor::Amd,
                gpus,
                detection_method: "rocm-smi".to_string(),
            })
        }
        "sysfs" => {
            let data_section = split_marker_line(after_method, GPU_DETECT_MARKER_DATA)?.1;
            let card_count = data_section
                .lines()
                .filter(|line| line.contains("gpu_busy_percent"))
                .count() as u32;
            if card_count == 0 {
                return Some(GpuDetectionResult {
                    available: false,
                    vendor: GpuVendor::Unknown,
                    gpus: Vec::new(),
                    detection_method: "none".to_string(),
                });
            }
            Some(GpuDetectionResult {
                available: true,
                vendor: GpuVendor::Amd,
                gpus: build_sysfs_gpu_list(card_count),
                detection_method: "sysfs".to_string(),
            })
        }
        "none" => Some(GpuDetectionResult {
            available: false,
            vendor: GpuVendor::Unknown,
            gpus: Vec::new(),
            detection_method: "none".to_string(),
        }),
        _ => None,
    }
}

/// Legacy sequential GPU detection fallback used when a non-POSIX remote shell
/// rejects the compound POSIX script.
pub(crate) async fn detect_gpu_individual(client: &crate::ssh::SshClient) -> GpuDetectionResult {
    // Check for NVIDIA GPU first (most common)
    let nvidia_check = client
        .execute_command("which nvidia-smi 2>/dev/null && nvidia-smi --query-gpu=index,name,driver_version --format=csv,noheader 2>/dev/null")
        .await;

    if let Ok(output) = nvidia_check {
        let output = output.trim();
        if !output.is_empty() && !output.contains("not found") && !output.contains("No such file") {
            let mut gpus = Vec::new();
            // Skip first line if it's the path to nvidia-smi
            for line in output.lines() {
                if line.contains("nvidia-smi") || line.trim().is_empty() {
                    continue;
                }
                let parts: Vec<&str> = line.split(',').map(|s| s.trim()).collect();
                if parts.len() >= 2 {
                    let index = parts[0].parse::<u32>().unwrap_or(0);
                    let name = parts[1].to_string();
                    let driver_version = parts.get(2).map(|s| s.to_string());

                    // Get CUDA version from nvidia-smi header (more reliable than query flag)
                    let cuda_version = client
                        .execute_command(
                            "nvidia-smi | sed -n 's/.*CUDA Version: \\([0-9.]*\\).*/\\1/p' | head -1",
                        )
                        .await
                        .ok()
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());

                    gpus.push(GpuInfo {
                        index,
                        name,
                        vendor: GpuVendor::Nvidia,
                        driver_version,
                        cuda_version,
                    });
                }
            }

            if !gpus.is_empty() {
                return GpuDetectionResult {
                    available: true,
                    vendor: GpuVendor::Nvidia,
                    gpus,
                    detection_method: "nvidia-smi".to_string(),
                };
            }
        }
    }

    // Check for AMD GPU with rocm-smi
    let amd_rocm_check = client
        .execute_command(
            "which rocm-smi 2>/dev/null && rocm-smi --showid --showproductname 2>/dev/null",
        )
        .await;

    if let Ok(output) = amd_rocm_check {
        let gpus = parse_rocm_detection_output(&output);
        if !gpus.is_empty() {
            return GpuDetectionResult {
                available: true,
                vendor: GpuVendor::Amd,
                gpus,
                detection_method: "rocm-smi".to_string(),
            };
        }
    }

    // Fallback: Check for AMD GPU via sysfs
    let amd_sysfs_check = client
        .execute_command("ls /sys/class/drm/card*/device/gpu_busy_percent 2>/dev/null | head -1")
        .await;

    if let Ok(output) = amd_sysfs_check {
        let output = output.trim();
        if !output.is_empty() && output.contains("gpu_busy_percent") {
            // Count available cards
            let card_count = client
                .execute_command(
                    "ls -d /sys/class/drm/card[0-9]*/device/gpu_busy_percent 2>/dev/null | wc -l",
                )
                .await
                .ok()
                .and_then(|s| s.trim().parse::<u32>().ok())
                .unwrap_or(1);

            return GpuDetectionResult {
                available: true,
                vendor: GpuVendor::Amd,
                gpus: build_sysfs_gpu_list(card_count),
                detection_method: "sysfs".to_string(),
            };
        }
    }

    // No GPU detected
    GpuDetectionResult {
        available: false,
        vendor: GpuVendor::Unknown,
        gpus: Vec::new(),
        detection_method: "none".to_string(),
    }
}

/// Detect GPU hardware over SSH using a single compound POSIX command, falling
/// back to individual probes if a non-POSIX remote shell rejects compound syntax.
pub(crate) async fn detect_gpu_uncached(client: &crate::ssh::SshClient) -> GpuDetectionResult {
    let compound_cmd =
        crate::ssh::remote_shell::sh_with_args(r#"exec sh -c "$1""#, &[GPU_DETECT_COMPOUND_SCRIPT]);
    if let Ok(output) = client.execute_command(&compound_cmd).await {
        if let Some(result) = parse_gpu_detection_compound_output(&output) {
            return result;
        }
    }
    detect_gpu_individual(client).await
}

pub(crate) async fn detect_gpu_with_cache(client: &crate::ssh::SshClient) -> GpuDetectionResult {
    client
        .gpu_cache
        .get_or_init(|| detect_gpu_uncached(client))
        .await
}

#[tauri::command]
pub async fn detect_gpu(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<GpuDetectionResult, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;
    Ok(detect_gpu_with_cache(&client).await)
}

const NVIDIA_GPU_STATS_CMD: &str = "nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit,fan.speed,utilization.encoder,utilization.decoder --format=csv,noheader,nounits 2>/dev/null";
const AMD_ROCM_GPU_STATS_CMD: &str =
    "rocm-smi --showuse --showmeminfo vram --showtemp --showpower --showfan --json 2>/dev/null";
const AMD_SYSFS_GPU_STATS_CMD: &str = r#"
for card in /sys/class/drm/card[0-9]*; do
    if [ -f "$card/device/gpu_busy_percent" ]; then
        idx=$(basename $card | sed 's/card//')
        util=$(cat "$card/device/gpu_busy_percent" 2>/dev/null || echo "0")
        vram_used=$(cat "$card/device/mem_info_vram_used" 2>/dev/null || echo "0")
        vram_total=$(cat "$card/device/mem_info_vram_total" 2>/dev/null || echo "0")
        hwmon=$(ls -d "$card/device/hwmon/hwmon"* 2>/dev/null | head -1)
        if [ -n "$hwmon" ]; then
            temp=$(cat "$hwmon/temp1_input" 2>/dev/null || echo "0")
            power=$(cat "$hwmon/power1_average" 2>/dev/null || echo "0")
            fan=$(cat "$hwmon/fan1_input" 2>/dev/null || echo "0")
            fan_max=$(cat "$hwmon/fan1_max" 2>/dev/null || echo "1")
        else
            temp="0"
            power="0"
            fan="0"
            fan_max="1"
        fi
        echo "$idx|$util|$vram_used|$vram_total|$temp|$power|$fan|$fan_max"
    fi
done
"#;

async fn query_nvidia_gpu_stats(client: &crate::ssh::SshClient) -> Option<Vec<GpuStats>> {
    let output = client.execute_command(NVIDIA_GPU_STATS_CMD).await.ok()?;
    let output = output.trim();
    if output.is_empty() || output.contains("not found") || output.contains("Failed") {
        return None;
    }

    let mut gpus = Vec::new();
    for line in output.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.split(',').map(|s| s.trim()).collect();
        if parts.len() >= 5 {
            let index = parts[0].parse::<u32>().unwrap_or(0);
            let name = parts[1].to_string();
            let utilization = parts[2].parse::<f64>().unwrap_or(0.0);
            let memory_used = parts[3].parse::<u64>().unwrap_or(0);
            let memory_total = parts[4].parse::<u64>().unwrap_or(1);
            let memory_percent = if memory_total > 0 {
                (memory_used as f64 / memory_total as f64) * 100.0
            } else {
                0.0
            };

            let temperature = parts.get(5).and_then(|s| s.parse::<f64>().ok());
            let power_draw = parts.get(6).and_then(|s| s.parse::<f64>().ok());
            let power_limit = parts.get(7).and_then(|s| s.parse::<f64>().ok());
            let fan_speed = parts.get(8).and_then(|s| s.parse::<f64>().ok());
            let encoder_util = parts.get(9).and_then(|s| s.parse::<f64>().ok());
            let decoder_util = parts.get(10).and_then(|s| s.parse::<f64>().ok());

            gpus.push(GpuStats {
                index,
                name,
                vendor: GpuVendor::Nvidia,
                utilization,
                memory_used,
                memory_total,
                memory_percent,
                temperature,
                power_draw,
                power_limit,
                fan_speed,
                encoder_util,
                decoder_util,
            });
        }
    }

    (!gpus.is_empty()).then_some(gpus)
}

async fn query_amd_rocm_gpu_stats(client: &crate::ssh::SshClient) -> Option<Vec<GpuStats>> {
    let output = client.execute_command(AMD_ROCM_GPU_STATS_CMD).await.ok()?;
    let output = output.trim();
    if output.is_empty() || !output.starts_with('{') {
        return None;
    }

    let json = serde_json::from_str::<serde_json::Value>(output).ok()?;
    let obj = json.as_object()?;
    let mut gpus = Vec::new();

    for (key, value) in obj {
        if key.starts_with("card") {
            let index = key.trim_start_matches("card").parse::<u32>().unwrap_or(0);

            let utilization = value
                .get("GPU use (%)")
                .and_then(|v| v.as_str())
                .and_then(|s| s.trim_end_matches('%').parse::<f64>().ok())
                .unwrap_or(0.0);

            let memory_used = value
                .get("VRAM Total Used Memory (B)")
                .and_then(|v| v.as_str())
                .and_then(|s| s.parse::<u64>().ok())
                .map(|b| b / (1024 * 1024)) // Convert to MiB
                .unwrap_or(0);

            let memory_total = value
                .get("VRAM Total Memory (B)")
                .and_then(|v| v.as_str())
                .and_then(|s| s.parse::<u64>().ok())
                .map(|b| b / (1024 * 1024))
                .unwrap_or(1);

            let memory_percent = if memory_total > 0 {
                (memory_used as f64 / memory_total as f64) * 100.0
            } else {
                0.0
            };

            let temperature = value
                .get("Temperature (Sensor edge) (C)")
                .and_then(|v| v.as_str())
                .and_then(|s| s.parse::<f64>().ok());

            let power_draw = value
                .get("Average Graphics Package Power (W)")
                .and_then(|v| v.as_str())
                .and_then(|s| s.parse::<f64>().ok());

            let fan_speed = value
                .get("Fan speed (%)")
                .and_then(|v| v.as_str())
                .and_then(|s| s.trim_end_matches('%').parse::<f64>().ok());

            gpus.push(GpuStats {
                index,
                name: format!("AMD GPU {}", index),
                vendor: GpuVendor::Amd,
                utilization,
                memory_used,
                memory_total,
                memory_percent,
                temperature,
                power_draw,
                power_limit: None,
                fan_speed,
                encoder_util: None,
                decoder_util: None,
            });
        }
    }

    (!gpus.is_empty()).then_some(gpus)
}

async fn query_amd_sysfs_gpu_stats(client: &crate::ssh::SshClient) -> Option<Vec<GpuStats>> {
    let output = client.execute_command(AMD_SYSFS_GPU_STATS_CMD).await.ok()?;
    let output = output.trim();
    if output.is_empty() {
        return None;
    }

    let mut gpus = Vec::new();
    for line in output.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.split('|').collect();
        if parts.len() >= 8 {
            let index = parts[0].parse::<u32>().unwrap_or(0);
            let utilization = parts[1].parse::<f64>().unwrap_or(0.0);
            let memory_used = parts[2].parse::<u64>().unwrap_or(0) / (1024 * 1024); // bytes to MiB
            let memory_total = parts[3].parse::<u64>().unwrap_or(1) / (1024 * 1024);
            let memory_percent = if memory_total > 0 {
                (memory_used as f64 / memory_total as f64) * 100.0
            } else {
                0.0
            };

            // Temperature is in millidegrees
            let temperature = parts[4].parse::<f64>().ok().map(|t| t / 1000.0);
            // Power is in microwatts
            let power_draw = parts[5].parse::<f64>().ok().map(|p| p / 1_000_000.0);
            // Fan speed as percentage of max
            let fan_speed = match (parts[6].parse::<f64>(), parts[7].parse::<f64>()) {
                (Ok(fan), Ok(max)) if max > 0.0 => Some((fan / max) * 100.0),
                _ => None,
            };

            gpus.push(GpuStats {
                index,
                name: format!("AMD GPU {}", index),
                vendor: GpuVendor::Amd,
                utilization,
                memory_used,
                memory_total,
                memory_percent,
                temperature,
                power_draw,
                power_limit: None,
                fan_speed,
                encoder_util: None,
                decoder_util: None,
            });
        }
    }

    (!gpus.is_empty()).then_some(gpus)
}

async fn query_gpu_stats_by_method(
    client: &crate::ssh::SshClient,
    method: &str,
) -> Option<Vec<GpuStats>> {
    match method {
        "nvidia-smi" => query_nvidia_gpu_stats(client).await,
        "rocm-smi" => query_amd_rocm_gpu_stats(client).await,
        "sysfs" => query_amd_sysfs_gpu_stats(client).await,
        _ => None,
    }
}

fn no_gpu_stats_response() -> GpuStatsResponse {
    GpuStatsResponse {
        success: false,
        gpus: Vec::new(),
        error: Some("No GPU detected or drivers not installed".to_string()),
    }
}

/// Legacy uncached vendor probe chain (`nvidia-smi` -> `rocm-smi` -> `sysfs`).
pub(crate) async fn collect_gpu_stats_individual(
    client: &crate::ssh::SshClient,
) -> GpuStatsResponse {
    for method in ["nvidia-smi", "rocm-smi", "sysfs"] {
        if let Some(gpus) = query_gpu_stats_by_method(client, method).await {
            return GpuStatsResponse {
                success: true,
                gpus,
                error: None,
            };
        }
    }
    no_gpu_stats_response()
}

/// Collect GPU stats using the per-connection cached backend when available.
///
/// On cache hit, runs only the cached backend (or returns immediately for `"none"`).
/// On cache miss or transient backend failure, falls back once to the remaining
/// vendor probe chain and updates the cache when a working backend succeeds.
pub(crate) async fn collect_gpu_stats_with_cache(
    client: &crate::ssh::SshClient,
) -> GpuStatsResponse {
    let cache = &client.gpu_cache;
    if let Some(cached) = cache.working_method().await {
        match cached.as_str() {
            "none" => return no_gpu_stats_response(),
            method @ ("nvidia-smi" | "rocm-smi" | "sysfs") => {
                if let Some(gpus) = query_gpu_stats_by_method(client, method).await {
                    return GpuStatsResponse {
                        success: true,
                        gpus,
                        error: None,
                    };
                }
                // Cached backend returned no data — fall back once to remaining backends.
                for fallback in ["nvidia-smi", "rocm-smi", "sysfs"] {
                    if fallback == method {
                        continue;
                    }
                    if let Some(gpus) = query_gpu_stats_by_method(client, fallback).await {
                        cache.record_working_method(fallback).await;
                        return GpuStatsResponse {
                            success: true,
                            gpus,
                            error: None,
                        };
                    }
                }
                return no_gpu_stats_response();
            }
            _ => {}
        }
    }

    // Cache miss (or unrecognized method) — run full probe chain once and cache winner.
    for method in ["nvidia-smi", "rocm-smi", "sysfs"] {
        if let Some(gpus) = query_gpu_stats_by_method(client, method).await {
            cache.record_working_method(method).await;
            return GpuStatsResponse {
                success: true,
                gpus,
                error: None,
            };
        }
    }

    no_gpu_stats_response()
}

#[tauri::command]
pub async fn get_gpu_stats(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<GpuStatsResponse, String> {
    let connection = state
        .get_connection(&connection_id)
        .await
        .ok_or("Connection not found")?;

    let client = connection.read().await;
    Ok(collect_gpu_stats_with_cache(&client).await)
}

// ========== WebSocket Port ==========

/// Get the dynamically assigned WebSocket port for PTY terminal connections
#[tauri::command]
pub async fn get_websocket_port() -> Result<u16, String> {
    use crate::WEBSOCKET_PORT;
    use std::sync::atomic::Ordering;

    let port = WEBSOCKET_PORT.load(Ordering::SeqCst);
    if port == 0 {
        Err("WebSocket server not yet started".to_string())
    } else {
        Ok(port)
    }
}

#[derive(Debug, Serialize)]
pub struct WebSocketEndpoint {
    pub port: u16,
    pub token: String,
}

#[tauri::command]
pub async fn get_websocket_endpoint() -> Result<WebSocketEndpoint, String> {
    let port = get_websocket_port().await?;
    let token = crate::WEBSOCKET_TOKEN
        .get()
        .cloned()
        .ok_or_else(|| "WebSocket server not yet started".to_string())?;
    Ok(WebSocketEndpoint { port, token })
}

// ========== PTY Connection ==========
// PTY terminal I/O now uses WebSocket instead of IPC for better performance
// WebSocket server runs on a dynamically assigned port (9001-9010)
// Use get_websocket_port() command to get the actual port
// See src/websocket_server.rs for implementation

// ========== Standalone SFTP Connection ==========

#[derive(Debug, Deserialize)]
pub struct SftpConnectRequest {
    pub connection_id: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_method: String,
    pub password: Option<String>,
    pub key_path: Option<String>,
    #[serde(default)]
    pub key_data: Option<String>,
    pub passphrase: Option<String>,
    #[serde(default)]
    pub connection_timeout_secs: Option<u64>,
    #[serde(default)]
    pub keepalive_interval_secs: Option<u64>,
    #[serde(default = "default_true")]
    pub verify_host_key: bool,
    #[serde(default)]
    pub proxy_type: Option<String>,
    #[serde(default)]
    pub proxy_host: Option<String>,
    #[serde(default)]
    pub proxy_port: Option<u16>,
    #[serde(default)]
    pub proxy_username: Option<String>,
    #[serde(default)]
    pub proxy_password: Option<String>,
}

#[tauri::command]
pub async fn sftp_connect(
    request: SftpConnectRequest,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    let auth = match request.auth_method.as_str() {
        "password" => SftpAuthMethod::Password {
            password: request.password.unwrap_or_default(),
        },
        "publickey" => SftpAuthMethod::PublicKey {
            key_path: request.key_path,
            key_data: request.key_data,
            passphrase: request.passphrase,
        },
        _ => return Err("Invalid SFTP auth method".to_string()),
    };

    let proxy = match request.proxy_type.as_deref() {
        Some(t) if !t.is_empty() && t != "none" => Some(crate::proxy_stream::ProxyConfig {
            proxy_type: t.to_string(),
            host: request.proxy_host.unwrap_or_default(),
            port: request.proxy_port.unwrap_or(0),
            username: request.proxy_username,
            password: request.proxy_password,
        }),
        _ => None,
    };

    let config = SftpConfig {
        host: request.host,
        port: request.port,
        username: request.username,
        auth_method: auth,
        connection_timeout_secs: request.connection_timeout_secs,
        keepalive_interval_secs: request.keepalive_interval_secs,
        verify_host_key: request.verify_host_key,
        proxy,
    };

    match state
        .create_sftp_connection(request.connection_id.clone(), config)
        .await
    {
        Ok(_) => Ok(CommandResponse {
            success: true,
            output: Some(format!("SFTP connected: {}", request.connection_id)),
            error: None,
        }),
        Err(e) => Err(format!("SFTP connection failed: {}", e)),
    }
}

#[tauri::command]
pub async fn sftp_standalone_disconnect(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    match state.close_sftp_connection(&connection_id).await {
        Ok(_) => Ok(CommandResponse {
            success: true,
            output: Some("SFTP disconnected".to_string()),
            error: None,
        }),
        Err(e) => Ok(CommandResponse {
            success: false,
            output: None,
            error: Some(e.to_string()),
        }),
    }
}

// ========== FTP Connection ==========

#[derive(Debug, Deserialize)]
pub struct FtpConnectRequest {
    pub connection_id: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: Option<String>,
    pub ftps_enabled: bool,
    pub anonymous: bool,
}

#[tauri::command]
pub async fn ftp_connect(
    request: FtpConnectRequest,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    tracing::info!(
        "ftp_connect: id={}, host={}:{}, user={}, ftps={}, anon={}",
        request.connection_id,
        request.host,
        request.port,
        request.username,
        request.ftps_enabled,
        request.anonymous
    );

    let config = FtpConfig {
        host: request.host,
        port: request.port,
        username: if request.anonymous {
            "anonymous".to_string()
        } else {
            request.username
        },
        password: if request.anonymous {
            "anonymous@".to_string()
        } else {
            request.password.unwrap_or_default()
        },
        ftps_enabled: request.ftps_enabled,
        anonymous: request.anonymous,
    };

    match state
        .create_ftp_connection(request.connection_id.clone(), config)
        .await
    {
        Ok(_) => Ok(CommandResponse {
            success: true,
            output: Some(format!("FTP connected: {}", request.connection_id)),
            error: None,
        }),
        Err(e) => Err(format!("FTP connection failed: {}", e)),
    }
}

#[tauri::command]
pub async fn ftp_disconnect(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    match state.close_ftp_connection(&connection_id).await {
        Ok(_) => Ok(CommandResponse {
            success: true,
            output: Some("FTP disconnected".to_string()),
            error: None,
        }),
        Err(e) => Ok(CommandResponse {
            success: false,
            output: None,
            error: Some(e.to_string()),
        }),
    }
}

// ========== Unified File Operations ==========

#[tauri::command]
pub async fn list_remote_files(
    connection_id: String,
    path: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<Vec<FileEntry>, String> {
    let conn_type = state
        .get_connection_type(&connection_id)
        .await
        .ok_or_else(|| format!("No file connection found for '{}'", connection_id))?;

    match conn_type.as_str() {
        "SFTP" => {
            let connection = state
                .get_sftp_connection(&connection_id)
                .await
                .ok_or("SFTP connection not found")?;
            let client = connection.read().await;
            client.list_dir(&path).await.map_err(|e| e.to_string())
        }
        "FTP" => {
            let connection = state
                .get_ftp_connection(&connection_id)
                .await
                .ok_or("FTP connection not found")?;
            let mut client = connection.lock().await;
            client.list_dir(&path).await.map_err(|e| e.to_string())
        }
        _ => Err(format!("Unsupported protocol: {}", conn_type)),
    }
}

#[tauri::command]
pub async fn download_remote_file(
    connection_id: String,
    remote_path: String,
    local_path: String,
    transfer_id: Option<String>,
    app: tauri::AppHandle,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<FileTransferResponse, String> {
    let cancel = state.transfer_token(&connection_id).await;
    let conn_type = state.get_connection_type(&connection_id).await;

    let mut progress = TransferProgressThrottler::new(|bytes: u64| {
        emit_transfer_progress(&app, &connection_id, transfer_id.as_deref(), bytes);
    });

    let result = {
        let mut on_progress = |bytes: u64| progress.on_progress(bytes, &cancel);

        match conn_type.as_deref() {
            Some("SFTP") => {
                let connection = state
                    .get_sftp_connection(&connection_id)
                    .await
                    .ok_or("SFTP connection not found".to_string())?;
                let client = connection.read().await;
                client
                    .download_file_progress(&remote_path, &local_path, &cancel, &mut on_progress)
                    .await
            }
            Some("FTP") => {
                let connection = state
                    .get_ftp_connection(&connection_id)
                    .await
                    .ok_or("FTP connection not found".to_string())?;
                let mut client = connection.lock().await;
                client
                    .download_file_progress(&remote_path, &local_path, &cancel, &mut on_progress)
                    .await
            }
            Some(other) => return Err(format!("Unsupported protocol: {}", other)),
            None => {
                // Fallback: try SSH connection (integrated file browser uses SSH connections
                // which are not registered in connection_types)
                let connection = state
                    .get_connection(&connection_id)
                    .await
                    .ok_or_else(|| format!("No connection found for '{}'", connection_id))?;
                let client = connection.read().await;
                client
                    .download_file_progress(&remote_path, &local_path, &cancel, &mut on_progress)
                    .await
            }
        }
    };

    match result {
        Ok(bytes) => {
            progress.finish(bytes);
            Ok(FileTransferResponse {
                success: true,
                bytes_transferred: Some(bytes),
                data: None,
                error: None,
            })
        }
        Err(error) => Ok(FileTransferResponse {
            success: false,
            bytes_transferred: None,
            data: None,
            error: Some(error.to_string()),
        }),
    }
}

#[tauri::command]
pub async fn download_remote_file_confined(
    connection_id: String,
    remote_root: String,
    destination_root: String,
    remote_relative_path: String,
    destination_relative_path: String,
    app: tauri::AppHandle,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<FileTransferResponse, String> {
    validate_remote_relative_path(&remote_relative_path)?;
    let local_path = resolve_confined_local_path(
        std::path::Path::new(&destination_root),
        &destination_relative_path,
    )?;
    let local_path = local_path
        .to_str()
        .ok_or_else(|| "Local destination path is not valid UTF-8".to_string())?;
    let remote_path = if remote_root == "/" {
        format!("/{}", remote_relative_path)
    } else {
        format!(
            "{}/{}",
            remote_root.trim_end_matches('/'),
            remote_relative_path
        )
    };

    download_remote_file(
        connection_id,
        remote_path,
        local_path.to_string(),
        None,
        app,
        state,
    )
    .await
}

#[tauri::command]
pub async fn upload_remote_file(
    connection_id: String,
    local_path: String,
    remote_path: String,
    transfer_id: Option<String>,
    app: tauri::AppHandle,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<FileTransferResponse, String> {
    let cancel = state.transfer_token(&connection_id).await;
    let conn_type = state.get_connection_type(&connection_id).await;

    let mut progress = TransferProgressThrottler::new(|bytes: u64| {
        emit_transfer_progress(&app, &connection_id, transfer_id.as_deref(), bytes);
    });

    let result = {
        let mut on_progress = |bytes: u64| progress.on_progress(bytes, &cancel);

        match conn_type.as_deref() {
            Some("SFTP") => {
                let connection = state
                    .get_sftp_connection(&connection_id)
                    .await
                    .ok_or("SFTP connection not found".to_string())?;
                let client = connection.read().await;
                client
                    .upload_file_progress(&local_path, &remote_path, &cancel, &mut on_progress)
                    .await
            }
            Some("FTP") => {
                let connection = state
                    .get_ftp_connection(&connection_id)
                    .await
                    .ok_or("FTP connection not found".to_string())?;
                let mut client = connection.lock().await;
                client
                    .upload_file_progress(&local_path, &remote_path, &cancel, &mut on_progress)
                    .await
            }
            Some(other) => return Err(format!("Unsupported protocol: {}", other)),
            None => {
                // Fallback: try SSH connection (integrated file browser uses SSH connections
                // which are not registered in connection_types)
                let connection = state
                    .get_connection(&connection_id)
                    .await
                    .ok_or_else(|| format!("No connection found for '{}'", connection_id))?;
                let client = connection.read().await;
                client
                    .upload_file_progress(&local_path, &remote_path, &cancel, &mut on_progress)
                    .await
            }
        }
    };

    match result {
        Ok(bytes) => {
            progress.finish(bytes);
            Ok(FileTransferResponse {
                success: true,
                bytes_transferred: Some(bytes),
                data: None,
                error: None,
            })
        }
        Err(error) => Ok(FileTransferResponse {
            success: false,
            bytes_transferred: None,
            data: None,
            error: Some(error.to_string()),
        }),
    }
}

#[tauri::command]
pub async fn delete_remote_item(
    connection_id: String,
    path: String,
    is_directory: bool,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    let conn_type = state
        .get_connection_type(&connection_id)
        .await
        .ok_or_else(|| format!("No file connection found for '{}'", connection_id))?;

    let result = match conn_type.as_str() {
        "SFTP" => {
            let connection = state
                .get_sftp_connection(&connection_id)
                .await
                .ok_or("SFTP connection not found".to_string())?;
            let client = connection.read().await;
            if is_directory {
                client.delete_dir(&path).await
            } else {
                client.delete_file(&path).await
            }
        }
        "FTP" => {
            let connection = state
                .get_ftp_connection(&connection_id)
                .await
                .ok_or("FTP connection not found".to_string())?;
            let mut client = connection.lock().await;
            if is_directory {
                client.delete_dir(&path).await
            } else {
                client.delete_file(&path).await
            }
        }
        _ => return Err(format!("Unsupported protocol: {}", conn_type)),
    };

    match result {
        Ok(_) => Ok(CommandResponse {
            success: true,
            output: Some(format!("Deleted: {}", path)),
            error: None,
        }),
        Err(e) => Ok(CommandResponse {
            success: false,
            output: None,
            error: Some(e.to_string()),
        }),
    }
}

#[tauri::command]
pub async fn create_remote_directory(
    connection_id: String,
    path: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    let conn_type = state
        .get_connection_type(&connection_id)
        .await
        .ok_or_else(|| format!("No file connection found for '{}'", connection_id))?;

    let result = match conn_type.as_str() {
        "SFTP" => {
            let connection = state
                .get_sftp_connection(&connection_id)
                .await
                .ok_or("SFTP connection not found".to_string())?;
            let client = connection.read().await;
            client.create_dir(&path).await
        }
        "FTP" => {
            let connection = state
                .get_ftp_connection(&connection_id)
                .await
                .ok_or("FTP connection not found".to_string())?;
            let mut client = connection.lock().await;
            client.create_dir(&path).await
        }
        _ => return Err(format!("Unsupported protocol: {}", conn_type)),
    };

    match result {
        Ok(_) => Ok(CommandResponse {
            success: true,
            output: Some(format!("Created directory: {}", path)),
            error: None,
        }),
        Err(e) => Ok(CommandResponse {
            success: false,
            output: None,
            error: Some(e.to_string()),
        }),
    }
}

#[tauri::command]
pub async fn rename_remote_item(
    connection_id: String,
    old_path: String,
    new_path: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    let conn_type = state
        .get_connection_type(&connection_id)
        .await
        .ok_or_else(|| format!("No file connection found for '{}'", connection_id))?;

    let result = match conn_type.as_str() {
        "SFTP" => {
            let connection = state
                .get_sftp_connection(&connection_id)
                .await
                .ok_or("SFTP connection not found".to_string())?;
            let client = connection.read().await;
            client.rename(&old_path, &new_path).await
        }
        "FTP" => {
            let connection = state
                .get_ftp_connection(&connection_id)
                .await
                .ok_or("FTP connection not found".to_string())?;
            let mut client = connection.lock().await;
            client.rename(&old_path, &new_path).await
        }
        _ => return Err(format!("Unsupported protocol: {}", conn_type)),
    };

    match result {
        Ok(_) => Ok(CommandResponse {
            success: true,
            output: Some(format!("Renamed '{}' to '{}'", old_path, new_path)),
            error: None,
        }),
        Err(e) => Ok(CommandResponse {
            success: false,
            output: None,
            error: Some(e.to_string()),
        }),
    }
}

// ========== Local Filesystem Commands ==========

const LOCAL_RECURSIVE_FS_CONCURRENCY: usize = 4;

static LOCAL_RECURSIVE_FS_SEMAPHORE: std::sync::OnceLock<tokio::sync::Semaphore> =
    std::sync::OnceLock::new();

fn local_recursive_fs_semaphore() -> &'static tokio::sync::Semaphore {
    LOCAL_RECURSIVE_FS_SEMAPHORE
        .get_or_init(|| tokio::sync::Semaphore::new(LOCAL_RECURSIVE_FS_CONCURRENCY))
}

async fn run_blocking_fs<F, T>(operation: &'static str, task: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    // Dropping a JoinHandle alone detaches even a queued write. If the caller
    // goes away while the pool is busy, abort work that has not started yet.
    // Already-running blocking operations must finish normally.
    struct AbortQueued(tokio::task::AbortHandle);
    impl Drop for AbortQueued {
        fn drop(&mut self) {
            self.0.abort();
        }
    }

    let handle = tokio::task::spawn_blocking(task);
    let _abort_queued = AbortQueued(handle.abort_handle());
    handle
        .await
        .map_err(|e| format!("Local filesystem task '{}' failed: {}", operation, e))?
}

#[tauri::command]
pub async fn list_local_files(path: String) -> Result<Vec<FileEntry>, String> {
    run_blocking_fs("list_local_files", move || {
        use std::fs;

        let dir_path = std::path::Path::new(&path);
        if !dir_path.exists() {
            return Err(format!("Path does not exist: {}", path));
        }
        if !dir_path.is_dir() {
            return Err(format!("Path is not a directory: {}", path));
        }

        let read_dir = fs::read_dir(dir_path)
            .map_err(|e| format!("Failed to read directory '{}': {}", path, e))?;

        let mut entries: Vec<FileEntry> = Vec::new();
        for item in read_dir {
            let item = match item {
                Ok(i) => i,
                Err(_) => continue,
            };

            let name = item.file_name().to_string_lossy().to_string();
            // Skip hidden files starting with . (optional, but common in FTP clients)
            // Actually, let's show all files like FileZilla does

            let metadata = match item.metadata() {
                Ok(m) => m,
                Err(_) => continue,
            };

            let file_type = if metadata.is_dir() {
                FileEntryType::Directory
            } else if metadata.file_type().is_symlink() {
                FileEntryType::Symlink
            } else {
                FileEntryType::File
            };

            let size = metadata.len();

            let modified = metadata.modified().ok().map(|t| {
                let duration = t.duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
                let secs = duration.as_secs() as i64;
                format_unix_timestamp(secs)
            });

            #[cfg(unix)]
            let permissions = {
                use std::os::unix::fs::PermissionsExt;
                let mode = metadata.permissions().mode();
                Some(format_unix_permissions(mode))
            };
            #[cfg(not(unix))]
            let permissions: Option<String> = None;

            // Numeric uid/gid — the filesystem exposes ids, not names, without a
            // passwd/group lookup. Symbolic names come from remote `ls -l` listings.
            #[cfg(unix)]
            let (owner, group): (Option<String>, Option<String>) = {
                use std::os::unix::fs::MetadataExt;
                (
                    Some(metadata.uid().to_string()),
                    Some(metadata.gid().to_string()),
                )
            };
            #[cfg(not(unix))]
            let (owner, group): (Option<String>, Option<String>) = (None, None);

            entries.push(FileEntry {
                name,
                size,
                modified,
                permissions,
                file_type,
                owner,
                group,
            });
        }

        // Sort: directories first, then files, alphabetical within each group
        entries.sort_by(|a, b| {
            let a_is_dir = matches!(a.file_type, FileEntryType::Directory);
            let b_is_dir = matches!(b.file_type, FileEntryType::Directory);
            match (a_is_dir, b_is_dir) {
                (true, false) => std::cmp::Ordering::Less,
                (false, true) => std::cmp::Ordering::Greater,
                _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
            }
        });

        Ok(entries)
    })
    .await
}

/// Format a unix timestamp (seconds since epoch) into an ISO-like datetime string.
fn format_unix_timestamp(secs: i64) -> String {
    // Simple manual conversion for local display
    // This avoids pulling in chrono — we just need a readable date string
    let days = secs / 86400;
    let time_of_day = secs % 86400;
    let hours = time_of_day / 3600;
    let minutes = (time_of_day % 3600) / 60;
    let seconds = time_of_day % 60;

    // Compute year, month, day from days since epoch (1970-01-01)
    let mut y = 1970i64;
    let mut remaining_days = days;

    loop {
        let days_in_year = if is_leap_year(y) { 366 } else { 365 };
        if remaining_days < days_in_year {
            break;
        }
        remaining_days -= days_in_year;
        y += 1;
    }

    let month_days = if is_leap_year(y) {
        [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    } else {
        [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    };

    let mut m = 0usize;
    for (i, &md) in month_days.iter().enumerate() {
        if remaining_days < md as i64 {
            m = i;
            break;
        }
        remaining_days -= md as i64;
    }

    let d = remaining_days + 1;
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
        y,
        m + 1,
        d,
        hours,
        minutes,
        seconds
    )
}

fn is_leap_year(y: i64) -> bool {
    (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0)
}

/// Format Unix file mode bits into a human-readable rwx string.
#[cfg(unix)]
fn format_unix_permissions(mode: u32) -> String {
    let mut s = String::with_capacity(10);
    // File type
    s.push(match mode & 0o170000 {
        0o040000 => 'd',
        0o120000 => 'l',
        _ => '-',
    });
    // Owner
    s.push(if mode & 0o400 != 0 { 'r' } else { '-' });
    s.push(if mode & 0o200 != 0 { 'w' } else { '-' });
    s.push(if mode & 0o100 != 0 { 'x' } else { '-' });
    // Group
    s.push(if mode & 0o040 != 0 { 'r' } else { '-' });
    s.push(if mode & 0o020 != 0 { 'w' } else { '-' });
    s.push(if mode & 0o010 != 0 { 'x' } else { '-' });
    // Other
    s.push(if mode & 0o004 != 0 { 'r' } else { '-' });
    s.push(if mode & 0o002 != 0 { 'w' } else { '-' });
    s.push(if mode & 0o001 != 0 { 'x' } else { '-' });
    s
}

#[tauri::command]
pub async fn get_home_directory() -> Result<String, String> {
    dirs::home_dir()
        .map(|p| p.to_string_lossy().to_string())
        .ok_or_else(|| "Could not determine home directory".to_string())
}

#[tauri::command]
pub async fn delete_local_item(path: String, is_directory: bool) -> Result<(), String> {
    let permit = if is_directory {
        Some(
            local_recursive_fs_semaphore()
                .acquire()
                .await
                .map_err(|e| format!("Failed to acquire local filesystem permit: {}", e))?,
        )
    } else {
        None
    };

    run_blocking_fs("delete_local_item", move || {
        use std::fs;

        let _permit = permit;
        let p = std::path::Path::new(&path);
        if !p.exists() {
            return Err(format!("Path does not exist: {}", path));
        }
        if is_directory {
            fs::remove_dir_all(p)
                .map_err(|e| format!("Failed to delete directory '{}': {}", path, e))
        } else {
            fs::remove_file(p).map_err(|e| format!("Failed to delete file '{}': {}", path, e))
        }
    })
    .await
}

#[tauri::command]
pub async fn rename_local_item(old_path: String, new_path: String) -> Result<(), String> {
    run_blocking_fs("rename_local_item", move || {
        use std::fs;

        let p = std::path::Path::new(&old_path);
        if !p.exists() {
            return Err(format!("Path does not exist: {}", old_path));
        }
        fs::rename(&old_path, &new_path)
            .map_err(|e| format!("Failed to rename '{}' to '{}': {}", old_path, new_path, e))
    })
    .await
}

fn validate_remote_relative_path(remote_relative_path: &str) -> Result<(), String> {
    if remote_relative_path.is_empty()
        || remote_relative_path.starts_with('/')
        || remote_relative_path.starts_with('\\')
        || remote_relative_path.contains('\\')
    {
        return Err(format!(
            "Unsafe remote relative path: {}",
            remote_relative_path
        ));
    }

    for (index, component) in remote_relative_path.split('/').enumerate() {
        let has_windows_prefix = index == 0
            && component
                .as_bytes()
                .get(1)
                .is_some_and(|separator| *separator == b':');
        if component.is_empty()
            || component == "."
            || component == ".."
            || component.contains('\0')
            || has_windows_prefix
        {
            return Err(format!(
                "Unsafe remote relative path: {}",
                remote_relative_path
            ));
        }
    }
    Ok(())
}

fn resolve_confined_local_path(
    destination_root: &std::path::Path,
    remote_relative_path: &str,
) -> Result<std::path::PathBuf, String> {
    if !destination_root.is_absolute() {
        return Err("Destination root must be absolute".to_string());
    }
    validate_remote_relative_path(remote_relative_path)?;

    let mut resolved = destination_root.to_path_buf();
    for component in remote_relative_path.split('/') {
        resolved.push(component);
    }

    if !resolved.starts_with(destination_root) {
        return Err(format!(
            "Remote path escapes destination root: {}",
            remote_relative_path
        ));
    }
    Ok(resolved)
}

#[tauri::command]
pub async fn create_local_directory(path: String) -> Result<(), String> {
    run_blocking_fs("create_local_directory", move || {
        use std::fs;

        fs::create_dir_all(&path)
            .map_err(|e| format!("Failed to create directory '{}': {}", path, e))
    })
    .await
}

#[tauri::command]
pub async fn create_local_directory_confined(
    destination_root: String,
    relative_path: String,
) -> Result<(), String> {
    let path =
        resolve_confined_local_path(std::path::Path::new(&destination_root), &relative_path)?;
    run_blocking_fs("create_local_directory_confined", move || {
        std::fs::create_dir_all(&path)
            .map_err(|e| format!("Failed to create directory '{}': {}", path.display(), e))
    })
    .await
}

#[tauri::command]
pub async fn open_in_os(path: String) -> Result<(), String> {
    run_blocking_fs("open_in_os", move || {
        open::that(&path).map_err(|e| format!("Failed to open '{}': {}", path, e))
    })
    .await
}

/// Metadata for a local path. Returned by `stat_local_path` so the frontend can
/// cheaply decide (without recursing) whether a dropped filesystem entry is a
/// file or a directory before building an upload plan.
///
/// `is_symlink` is true iff the path itself is a symlink (we read the link's own
/// metadata). `is_directory` / `size` follow the link's target; if the target is
/// missing (broken link or network share down) we fall back to the link's own
/// metadata so `exists` stays true and the path is treated as a file (size 0).
#[derive(Debug, Clone, serde::Serialize)]
pub struct LocalPathStat {
    pub exists: bool,
    pub is_directory: bool,
    pub is_symlink: bool,
    pub size: u64,
}

#[tauri::command]
pub async fn stat_local_path(path: String) -> Result<LocalPathStat, String> {
    run_blocking_fs("stat_local_path", move || {
        use std::fs;

        let p = std::path::Path::new(&path);
        // `symlink_metadata` never follows the link — works on Windows without the
        // SE_CREATE_SYMBOLIC_LINK privilege.
        let sym = match fs::symlink_metadata(p) {
            Ok(m) => m,
            Err(_) => {
                return Ok(LocalPathStat {
                    exists: false,
                    is_directory: false,
                    is_symlink: false,
                    size: 0,
                })
            }
        };
        let is_symlink = sym.file_type().is_symlink();
        // Follow the link; if the target is missing (broken link, unmounted share,
        // etc.) fall back to the link's own metadata so `exists` stays true and we
        // still surface the entry as a (zero-byte) file to the upload pipeline.
        let md = match fs::metadata(p) {
            Ok(m) => m,
            Err(_) => sym,
        };
        Ok(LocalPathStat {
            exists: true,
            is_directory: md.is_dir(),
            is_symlink,
            size: if md.is_file() { md.len() } else { 0 },
        })
    })
    .await
}

// ========== Directory Synchronization ==========

/// A file entry with a relative path (used for recursive listing comparisons).
#[derive(Debug, Clone, Serialize)]
pub struct SyncFileEntry {
    pub relative_path: String,
    pub name: String,
    pub size: u64,
    pub modified: Option<String>,
    pub file_type: FileEntryType,
}

/// Recursively list all files/dirs under a local directory, returning relative paths.
#[tauri::command]
pub async fn list_local_files_recursive(
    path: String,
    exclude_patterns: Vec<String>,
) -> Result<Vec<SyncFileEntry>, String> {
    let permit = local_recursive_fs_semaphore()
        .acquire()
        .await
        .map_err(|e| format!("Failed to acquire local filesystem permit: {}", e))?;

    run_blocking_fs("list_local_files_recursive", move || {
        use std::fs;

        let _permit = permit;

        fn relative_path_to_string(path: &std::path::Path) -> String {
            path.components()
                .map(|component| component.as_os_str().to_string_lossy())
                .filter(|component| !component.is_empty())
                .collect::<Vec<_>>()
                .join("/")
        }

        fn walk_dir(
            base: &std::path::Path,
            current: &std::path::Path,
            exclude: &[String],
            results: &mut Vec<SyncFileEntry>,
        ) -> Result<(), String> {
            let read_dir = fs::read_dir(current)
                .map_err(|e| format!("Failed to read '{}': {}", current.display(), e))?;

            for item in read_dir {
                let item = match item {
                    Ok(i) => i,
                    Err(_) => continue,
                };
                let name = item.file_name().to_string_lossy().to_string();

                // Check exclude patterns
                if matches_exclude(&name, exclude) {
                    continue;
                }

                let metadata = match item.metadata() {
                    Ok(m) => m,
                    Err(_) => continue,
                };

                let rel_path = item
                    .path()
                    .strip_prefix(base)
                    .unwrap_or(item.path().as_path())
                    .to_path_buf();
                let rel_path = relative_path_to_string(&rel_path);

                let file_type = if metadata.is_dir() {
                    FileEntryType::Directory
                } else if metadata.file_type().is_symlink() {
                    FileEntryType::Symlink
                } else {
                    FileEntryType::File
                };

                let modified = metadata.modified().ok().map(|t| {
                    let duration = t.duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
                    let secs = duration.as_secs() as i64;
                    format_unix_timestamp(secs)
                });

                results.push(SyncFileEntry {
                    relative_path: rel_path.clone(),
                    name: name.clone(),
                    size: metadata.len(),
                    modified,
                    file_type: file_type.clone(),
                });

                // Recurse into directories
                if metadata.is_dir() {
                    walk_dir(base, &item.path(), exclude, results)?;
                }
            }
            Ok(())
        }

        let base_path = std::path::Path::new(&path);
        if !base_path.exists() || !base_path.is_dir() {
            return Err(format!(
                "Path does not exist or is not a directory: {}",
                path
            ));
        }

        let mut results = Vec::new();
        walk_dir(base_path, base_path, &exclude_patterns, &mut results)?;

        // Sort: directories first, then by relative path
        results.sort_by(|a, b| {
            let a_dir = matches!(a.file_type, FileEntryType::Directory);
            let b_dir = matches!(b.file_type, FileEntryType::Directory);
            match (a_dir, b_dir) {
                (true, false) => std::cmp::Ordering::Less,
                (false, true) => std::cmp::Ordering::Greater,
                _ => a.relative_path.cmp(&b.relative_path),
            }
        });

        Ok(results)
    })
    .await
}

pub(crate) const SFTP_WALK_CONCURRENCY: usize = 8;

pub(crate) async fn walk_sftp_with_concurrency(
    sftp: &russh_sftp::client::SftpSession,
    base: &str,
    exclude: &[String],
    max_concurrency: usize,
) -> Result<Vec<SyncFileEntry>, String> {
    use futures::stream::{FuturesUnordered, StreamExt};
    use std::collections::VecDeque;

    let limit = max_concurrency.max(1);
    let mut pending = VecDeque::from([base.to_string()]);
    let mut in_flight = FuturesUnordered::new();
    let mut results = Vec::new();

    while !pending.is_empty() || !in_flight.is_empty() {
        while in_flight.len() < limit {
            let Some(dir) = pending.pop_front() else {
                break;
            };
            in_flight.push(async move {
                let list_result = crate::sftp_client::list_sftp_dir(sftp, &dir).await;
                (dir, list_result)
            });
        }

        let Some((current, list_result)) = in_flight.next().await else {
            break;
        };

        let entries = match list_result {
            Ok(entries) => entries,
            Err(err) => {
                // read_dir owns a remote handle while awaiting READDIR/CLOSE. Don't
                // cancel sibling reads in the middle of that lifecycle on first error.
                while in_flight.next().await.is_some() {}
                return Err(err.to_string());
            }
        };

        for entry in entries {
            if matches_exclude(&entry.name, exclude) {
                continue;
            }
            let full_path = if current == "/" {
                format!("/{}", entry.name)
            } else {
                format!("{}/{}", current, entry.name)
            };
            let relative_path = full_path
                .strip_prefix(base)
                .unwrap_or(&full_path)
                .trim_start_matches('/')
                .to_string();
            let is_dir = matches!(entry.file_type, FileEntryType::Directory);

            results.push(SyncFileEntry {
                relative_path,
                name: entry.name,
                size: entry.size,
                modified: entry.modified,
                file_type: entry.file_type,
            });

            if is_dir {
                pending.push_back(full_path);
            }
        }
    }

    Ok(results)
}

pub(crate) async fn walk_sftp(
    sftp: &russh_sftp::client::SftpSession,
    base: &str,
    exclude: &[String],
) -> Result<Vec<SyncFileEntry>, String> {
    walk_sftp_with_concurrency(sftp, base, exclude, SFTP_WALK_CONCURRENCY).await
}

pub(crate) fn sort_sync_file_entries(results: &mut [SyncFileEntry]) {
    results.sort_by(|a, b| {
        let a_dir = matches!(a.file_type, FileEntryType::Directory);
        let b_dir = matches!(b.file_type, FileEntryType::Directory);
        match (a_dir, b_dir) {
            (true, false) => std::cmp::Ordering::Less,
            (false, true) => std::cmp::Ordering::Greater,
            _ => a.relative_path.cmp(&b.relative_path),
        }
    });
}

/// Recursively list all files/dirs under a remote directory (SSH/SFTP/FTP).
#[tauri::command]
pub async fn list_remote_files_recursive(
    connection_id: String,
    path: String,
    exclude_patterns: Vec<String>,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<Vec<SyncFileEntry>, String> {
    let conn_type = state.get_connection_type(&connection_id).await;

    let mut results = Vec::new();

    match conn_type.as_deref() {
        Some("SFTP") => {
            let connection = state
                .get_sftp_connection(&connection_id)
                .await
                .ok_or("SFTP connection not found")?;
            let client = connection.read().await;
            let sftp = client.sftp_session().map_err(|e| e.to_string())?;
            results = walk_sftp(sftp, &path, &exclude_patterns).await?;
        }
        Some("FTP") => {
            let connection = state
                .get_ftp_connection(&connection_id)
                .await
                .ok_or("FTP connection not found")?;
            let mut client = connection.lock().await;

            // FTP recursive walk — iterative with a queue since we need &mut
            let mut dirs_to_visit: Vec<String> = vec![path.clone()];
            while let Some(dir) = dirs_to_visit.pop() {
                let entries = client.list_dir(&dir).await.map_err(|e| e.to_string())?;
                for entry in entries {
                    if matches_exclude(&entry.name, &exclude_patterns) {
                        continue;
                    }
                    let full_path = if dir == "/" {
                        format!("/{}", entry.name)
                    } else {
                        format!("{}/{}", dir, entry.name)
                    };
                    let rel = full_path
                        .strip_prefix(&path)
                        .unwrap_or(&full_path)
                        .trim_start_matches('/')
                        .to_string();

                    let is_dir = matches!(entry.file_type, FileEntryType::Directory);

                    results.push(SyncFileEntry {
                        relative_path: rel.clone(),
                        name: entry.name.clone(),
                        size: entry.size,
                        modified: entry.modified.clone(),
                        file_type: entry.file_type.clone(),
                    });

                    if is_dir {
                        dirs_to_visit.push(full_path);
                    }
                }
            }
        }
        None | Some("SSH") => {
            let connection = state
                .get_connection(&connection_id)
                .await
                .ok_or("SSH connection not found")?;
            // A recursive scan may allocate remote directory handles. Use a
            // dedicated channel, release the connection lock before the walk,
            // and close the channel even if the server fails partway through.
            let sftp = {
                let client = connection.read().await;
                client
                    .open_sftp_session()
                    .await
                    .map_err(|e| e.to_string())?
            };
            let scan = walk_sftp(&sftp, &path, &exclude_patterns).await;
            let close = sftp.close().await;
            results = scan?;
            close.map_err(|e| e.to_string())?;
        }
        Some(other) => return Err(format!("Unsupported protocol: {}", other)),
    }

    // Sort similarly
    sort_sync_file_entries(&mut results);

    Ok(results)
}

/// Simple glob-like pattern matching for exclude filter.
fn matches_exclude(name: &str, patterns: &[String]) -> bool {
    for pat in patterns {
        if pat.starts_with("*.") {
            // Extension match
            let ext = &pat[1..]; // e.g., ".log"
            if name.ends_with(ext) {
                return true;
            }
        } else if name == pat {
            return true;
        }
    }
    false
}

// ========== Desktop (RDP/VNC) Commands ==========

/// Connect to a remote desktop via RDP or VNC
#[tauri::command]
pub async fn desktop_connect(
    connection_id: String,
    request: crate::desktop_protocol::DesktopConnectRequest,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<crate::desktop_protocol::DesktopConnectResponse, String> {
    tracing::info!(
        "Desktop connect: {} ({}) to {}:{}",
        connection_id,
        request.protocol,
        request.host,
        request.port
    );

    let (width, height) = state
        .create_desktop_connection(connection_id, &request)
        .await
        .map_err(|e| e.to_string())?;

    Ok(crate::desktop_protocol::DesktopConnectResponse { width, height })
}

/// Disconnect a remote desktop session
#[tauri::command]
pub async fn desktop_disconnect(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<(), String> {
    tracing::info!("Desktop disconnect: {}", connection_id);
    state
        .close_desktop_connection(&connection_id)
        .await
        .map_err(|e| e.to_string())
}

/// Send a keyboard event to a remote desktop session
#[tauri::command]
pub async fn desktop_send_key(
    connection_id: String,
    key_code: u32,
    down: bool,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<(), String> {
    let client = state
        .get_desktop_connection(&connection_id)
        .await
        .ok_or_else(|| format!("Desktop connection not found: {}", connection_id))?;
    let c = client.read().await;
    c.send_key(key_code, down).await.map_err(|e| e.to_string())
}

/// Send a mouse/pointer event to a remote desktop session
#[tauri::command]
pub async fn desktop_send_pointer(
    connection_id: String,
    x: u16,
    y: u16,
    button_mask: u8,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<(), String> {
    let client = state
        .get_desktop_connection(&connection_id)
        .await
        .ok_or_else(|| format!("Desktop connection not found: {}", connection_id))?;
    let c = client.read().await;
    c.send_pointer(x, y, button_mask)
        .await
        .map_err(|e| e.to_string())
}

/// Request a full framebuffer update from a remote desktop session
#[tauri::command]
pub async fn desktop_request_frame(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<(), String> {
    let client = state
        .get_desktop_connection(&connection_id)
        .await
        .ok_or_else(|| format!("Desktop connection not found: {}", connection_id))?;
    let c = client.read().await;
    c.request_full_frame().await.map_err(|e| e.to_string())
}

/// Send clipboard text to a remote desktop session
#[tauri::command]
pub async fn desktop_set_clipboard(
    connection_id: String,
    text: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<(), String> {
    let client = state
        .get_desktop_connection(&connection_id)
        .await
        .ok_or_else(|| format!("Desktop connection not found: {}", connection_id))?;
    let c = client.read().await;
    c.set_clipboard(text).await.map_err(|e| e.to_string())
}

/// Request a remote desktop session to resize to the given dimensions.
/// For RDP: sends a display resize request to the remote server.
/// For VNC: no-op (client-side scaling is used instead).
#[tauri::command]
pub async fn desktop_resize(
    connection_id: String,
    width: u16,
    height: u16,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<(), String> {
    let client = state
        .get_desktop_connection(&connection_id)
        .await
        .ok_or_else(|| format!("Desktop connection not found: {}", connection_id))?;
    let mut c = client.write().await;
    c.resize(width, height).await.map_err(|e| e.to_string())
}

// ========== Native Menu i18n ==========

/// Rebuild the native macOS menu bar with translated labels from the frontend.
/// On non-macOS platforms this is a no-op.
#[tauri::command]
pub async fn update_menu_language(
    app: tauri::AppHandle,
    translations: std::collections::HashMap<String, String>,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let menu = crate::build_app_menu(&app, move |key: &str| {
            translations
                .get(key)
                .cloned()
                .unwrap_or_else(|| crate::default_menu_text(key))
        })
        .map_err(|e| e.to_string())?;
        app.set_menu(menu).map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, translations);
    }
    Ok(())
}

/// Return the OS-level locale string (e.g. "en-US", "zh-CN").
/// Used on first run to match the app language to the user's system preference.
#[tauri::command]
pub fn get_system_locale() -> Result<String, String> {
    sys_locale::get_locale().ok_or_else(|| "Failed to detect system locale".to_string())
}

// ========== Local Filesystem Tests ==========

#[cfg(test)]
mod local_fs_tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    fn create_test_dir() -> TempDir {
        let dir = TempDir::new().unwrap();
        // Create some test files and directories
        fs::write(dir.path().join("file1.txt"), "hello").unwrap();
        fs::write(dir.path().join("file2.rs"), "fn main() {}").unwrap();
        fs::create_dir(dir.path().join("subdir")).unwrap();
        fs::write(dir.path().join("subdir").join("nested.txt"), "nested").unwrap();
        dir
    }

    #[test]
    fn process_command_numbers_reject_shell_syntax() {
        assert_eq!(parse_positive_pid("123").unwrap(), 123);
        assert!(parse_positive_pid("0").is_err());
        assert!(parse_positive_pid("-1").is_err());
        assert!(parse_positive_pid("4294967295").is_err());
        assert!(parse_positive_pid("123; reboot").is_err());

        assert_eq!(parse_signal_number(None).unwrap(), 15);
        assert_eq!(parse_signal_number(Some("9")).unwrap(), 9);
        assert!(parse_signal_number(Some("15; reboot")).is_err());
        assert!(parse_signal_number(Some("0")).is_err());
        assert!(parse_signal_number(Some("65")).is_err());
    }

    #[tokio::test]
    async fn test_list_local_files() {
        let dir = create_test_dir();
        let path = dir.path().to_string_lossy().to_string();
        let result = list_local_files(path).await;
        assert!(result.is_ok());
        let entries = result.unwrap();
        // subdir should come first (directories first)
        assert_eq!(entries[0].name, "subdir");
        assert!(matches!(entries[0].file_type, FileEntryType::Directory));
        // Then files alphabetically
        let file_names: Vec<&str> = entries[1..].iter().map(|e| e.name.as_str()).collect();
        assert!(file_names.contains(&"file1.txt"));
        assert!(file_names.contains(&"file2.rs"));
    }

    #[tokio::test]
    async fn test_list_local_files_nonexistent() {
        let result = list_local_files("/nonexistent/path/xyz".to_string()).await;
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("does not exist"));
    }

    #[tokio::test]
    async fn test_get_home_directory() {
        let result = get_home_directory().await;
        assert!(result.is_ok());
        let home = result.unwrap();
        assert!(!home.is_empty());
        assert!(std::path::Path::new(&home).exists());
    }

    #[tokio::test]
    async fn test_delete_local_file() {
        let dir = create_test_dir();
        let file_path = dir.path().join("file1.txt").to_string_lossy().to_string();
        assert!(std::path::Path::new(&file_path).exists());
        let result = delete_local_item(file_path.clone(), false).await;
        assert!(result.is_ok());
        assert!(!std::path::Path::new(&file_path).exists());
    }

    #[tokio::test]
    async fn test_delete_local_directory() {
        let dir = create_test_dir();
        let sub_path = dir.path().join("subdir").to_string_lossy().to_string();
        assert!(std::path::Path::new(&sub_path).exists());
        let result = delete_local_item(sub_path.clone(), true).await;
        assert!(result.is_ok());
        assert!(!std::path::Path::new(&sub_path).exists());
    }

    #[tokio::test]
    async fn test_rename_local_item() {
        let dir = create_test_dir();
        let old_path = dir.path().join("file1.txt").to_string_lossy().to_string();
        let new_path = dir.path().join("renamed.txt").to_string_lossy().to_string();
        let result = rename_local_item(old_path.clone(), new_path.clone()).await;
        assert!(result.is_ok());
        assert!(!std::path::Path::new(&old_path).exists());
        assert!(std::path::Path::new(&new_path).exists());
    }

    #[tokio::test]
    async fn test_create_local_directory() {
        let dir = create_test_dir();
        let new_dir = dir.path().join("new_subdir").to_string_lossy().to_string();
        let result = create_local_directory(new_dir.clone()).await;
        assert!(result.is_ok());
        assert!(std::path::Path::new(&new_dir).is_dir());
    }

    #[tokio::test]
    async fn confined_directory_creation_stays_under_destination_root() {
        let dir = TempDir::new().unwrap();
        let root = dir.path().to_string_lossy().to_string();

        create_local_directory_confined(root, "nested/子目录".to_string())
            .await
            .unwrap();

        assert!(dir.path().join("nested").join("子目录").is_dir());
    }

    #[tokio::test]
    async fn confined_directory_creation_rejects_windows_traversal() {
        let dir = TempDir::new().unwrap();
        let root = dir.path().join("destination");
        fs::create_dir(&root).unwrap();

        let result = create_local_directory_confined(
            root.to_string_lossy().to_string(),
            "nested\\..\\outside".to_string(),
        )
        .await;

        assert!(result.is_err());
        assert!(!dir.path().join("outside").exists());
    }

    #[test]
    fn confined_local_path_accepts_portable_nested_paths() {
        let dir = TempDir::new().unwrap();

        let resolved = resolve_confined_local_path(dir.path(), "子目录/report 1.txt").unwrap();

        assert_eq!(resolved, dir.path().join("子目录").join("report 1.txt"));
    }

    #[test]
    fn confined_local_path_rejects_escaping_or_ambiguous_paths() {
        let dir = TempDir::new().unwrap();
        let unsafe_paths = [
            "",
            ".",
            "../escape.txt",
            "nested/../../escape.txt",
            "/absolute.txt",
            "\\absolute.txt",
            "nested//file.txt",
            "nested/./file.txt",
            "C:/escape.txt",
            "C:\\escape.txt",
            "\\\\server\\share\\escape.txt",
            "nested\\..\\escape.txt",
        ];

        for relative_path in unsafe_paths {
            assert!(
                resolve_confined_local_path(dir.path(), relative_path).is_err(),
                "unsafe path should be rejected: {relative_path:?}"
            );
        }
    }

    #[test]
    fn confined_local_path_allows_dots_within_normal_names() {
        let dir = TempDir::new().unwrap();

        for relative_path in ["report..txt", "..hidden", "nested/v1..2.txt"] {
            assert!(
                resolve_confined_local_path(dir.path(), relative_path).is_ok(),
                "normal name should be accepted: {relative_path:?}"
            );
        }
    }

    #[test]
    fn confined_local_path_requires_an_absolute_root() {
        assert!(resolve_confined_local_path(
            std::path::Path::new("relative-root"),
            "nested/file.txt"
        )
        .is_err());
    }

    #[tokio::test]
    async fn test_list_local_files_recursive_returns_portable_relative_paths() {
        let dir = create_test_dir();
        let path = dir.path().to_string_lossy().to_string();
        let entries = list_local_files_recursive(path, vec![]).await.unwrap();
        let relative_paths: Vec<&str> = entries
            .iter()
            .map(|entry| entry.relative_path.as_str())
            .collect();

        assert!(relative_paths.contains(&"subdir/nested.txt"));
        assert!(
            relative_paths
                .iter()
                .all(|relative_path| !relative_path.contains('\\')),
            "relative paths should use forward slashes: {:?}",
            relative_paths
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn local_fs_runs_off_the_async_runtime_thread() {
        let async_thread = std::thread::current().id();
        let fs_thread = run_blocking_fs("thread-check", || Ok(std::thread::current().id()))
            .await
            .unwrap();
        assert_ne!(async_thread, fs_thread);
    }

    #[test]
    fn cancelled_queued_fs_operation_does_not_write() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .max_blocking_threads(1)
            .build()
            .unwrap();
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("must-not-be-created");
        runtime.block_on(async {
            let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
            let (release_tx, release_rx) = std::sync::mpsc::channel();
            let occupied = tokio::task::spawn_blocking(move || {
                let _ = ready_tx.send(());
                let _ = release_rx.recv();
            });
            ready_rx.await.unwrap();

            let mut queued = Box::pin(create_local_directory(path.to_string_lossy().into_owned()));
            assert!(futures::poll!(&mut queued).is_pending());
            drop(queued);
            release_tx.send(()).unwrap();
            occupied.await.unwrap();
        });
        // Shutdown waits for all submitted blocking tasks; this is not a timing assertion.
        drop(runtime);
        assert!(!path.exists());
    }

    #[tokio::test]
    async fn test_stat_local_path_file_dir_missing_and_symlink_fallback() {
        let dir = create_test_dir();
        let file_path = dir.path().join("file1.txt");
        let file_stat = stat_local_path(file_path.to_string_lossy().to_string())
            .await
            .unwrap();
        assert!(file_stat.exists);
        assert!(!file_stat.is_directory);
        assert!(!file_stat.is_symlink);
        assert_eq!(file_stat.size, fs::metadata(&file_path).unwrap().len());

        let dir_stat = stat_local_path(dir.path().join("subdir").to_string_lossy().to_string())
            .await
            .unwrap();
        assert!(dir_stat.exists);
        assert!(dir_stat.is_directory);
        assert!(!dir_stat.is_symlink);
        assert_eq!(dir_stat.size, 0);

        let missing_stat = stat_local_path(
            dir.path()
                .join("does_not_exist")
                .to_string_lossy()
                .to_string(),
        )
        .await
        .unwrap();
        assert!(!missing_stat.exists);
        assert!(!missing_stat.is_directory);
        assert!(!missing_stat.is_symlink);
        assert_eq!(missing_stat.size, 0);

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;

            let valid_link = dir.path().join("link_to_file");
            symlink(&file_path, &valid_link).unwrap();
            let valid_stat = stat_local_path(valid_link.to_string_lossy().to_string())
                .await
                .unwrap();
            assert!(valid_stat.exists);
            assert!(!valid_stat.is_directory);
            assert!(valid_stat.is_symlink);
            assert_eq!(valid_stat.size, file_stat.size);

            let broken_link = dir.path().join("broken_link");
            symlink(dir.path().join("missing_target"), &broken_link).unwrap();
            let broken_stat = stat_local_path(broken_link.to_string_lossy().to_string())
                .await
                .unwrap();
            assert!(broken_stat.exists);
            assert!(!broken_stat.is_directory);
            assert!(broken_stat.is_symlink);
            assert_eq!(broken_stat.size, 0);
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn test_local_recursive_fs_semaphore_bounds_concurrency_asynchronously() {
        let dir = create_test_dir();
        let path = dir.path().to_string_lossy().to_string();

        // Exhaust all permits on the shared recursive FS semaphore.
        let mut held_permits = Vec::with_capacity(LOCAL_RECURSIVE_FS_CONCURRENCY);
        for _ in 0..LOCAL_RECURSIVE_FS_CONCURRENCY {
            held_permits.push(local_recursive_fs_semaphore().acquire().await.unwrap());
        }
        assert_eq!(local_recursive_fs_semaphore().available_permits(), 0);

        // Launch a recursive walk while permits are exhausted — it must wait
        // asynchronously without blocking the single-worker runtime.
        let mut walk = Box::pin(list_local_files_recursive(path, vec![]));
        assert!(futures::poll!(&mut walk).is_pending());

        // Release one permit; the already-polled walk should now complete.
        held_permits.pop();
        let entries = walk.await.unwrap();
        assert!(entries
            .iter()
            .any(|e| e.relative_path == "subdir/nested.txt"));

        // Drop remaining permits and confirm all permits can be re-acquired
        // (i.e., none were leaked), even if other tests run concurrently.
        drop(held_permits);
        let all_permits = local_recursive_fs_semaphore()
            .acquire_many(LOCAL_RECURSIVE_FS_CONCURRENCY as u32)
            .await
            .unwrap();
        assert_eq!(local_recursive_fs_semaphore().available_permits(), 0);
        drop(all_permits);
    }

    #[test]
    #[cfg(unix)]
    fn test_format_unix_permissions() {
        assert_eq!(format_unix_permissions(0o100644), "-rw-r--r--");
        assert_eq!(format_unix_permissions(0o040755), "drwxr-xr-x");
        assert_eq!(format_unix_permissions(0o100755), "-rwxr-xr-x");
        assert_eq!(format_unix_permissions(0o120777), "lrwxrwxrwx");
    }

    #[test]
    fn test_format_unix_timestamp() {
        // 2024-01-01 00:00:00 UTC = 1704067200
        let s = format_unix_timestamp(1704067200);
        assert_eq!(s, "2024-01-01 00:00:00");
    }

    #[test]
    fn transfer_progress_throttler_bounds_100_mib_transfer_events() {
        const CHUNK_SIZE: u64 = 32 * 1024;
        const CHUNK_COUNT: u64 = 3_200; // 100 MiB
        const TOTAL_BYTES: u64 = CHUNK_SIZE * CHUNK_COUNT;
        // 100 MiB at 50 MiB/s takes 2.0 seconds -> 625 microseconds per 32 KiB chunk.
        const CHUNK_STEP_MICROS: u64 = 625;

        let cancel = tokio_util::sync::CancellationToken::new();
        let start = std::time::Instant::now();

        // Baseline: unthrottled emission (one event per 32 KiB chunk).
        let baseline_start = std::time::Instant::now();
        let mut baseline_events = Vec::with_capacity(CHUNK_COUNT as usize);
        for i in 1..=CHUNK_COUNT {
            baseline_events.push(i * CHUNK_SIZE);
        }
        let baseline_elapsed = baseline_start.elapsed();
        assert_eq!(baseline_events.len(), CHUNK_COUNT as usize);

        // Post-fix: 100 ms throttled emission over simulated 2.0 s (50 MiB/s) transfer.
        let throttled_start = std::time::Instant::now();
        let mut emitted = Vec::new();
        let mut throttler = TransferProgressThrottler::new(|bytes| emitted.push(bytes));

        for i in 1..=CHUNK_COUNT {
            let now = start + std::time::Duration::from_micros((i - 1) * CHUNK_STEP_MICROS);
            assert!(throttler.on_progress_at(i * CHUNK_SIZE, now, &cancel));
        }
        throttler.finish(TOTAL_BYTES);
        let throttled_elapsed = throttled_start.elapsed();

        eprintln!(
            "100 MiB transfer-progress measurement: baseline={} events ({:?}), throttled={} events ({:?})",
            baseline_events.len(),
            baseline_elapsed,
            emitted.len(),
            throttled_elapsed
        );

        // Initial chunk emitted immediately.
        assert_eq!(emitted.first().copied(), Some(CHUNK_SIZE));
        // Final byte count flushed on completion.
        assert_eq!(emitted.last().copied(), Some(TOTAL_BYTES));
        // Strictly monotonic byte counts with no duplicate final flush.
        assert!(emitted.windows(2).all(|w| w[0] < w[1]));
        // 2.0 s / 100 ms = 20 intervals + initial emit + final flush <= 25 events (vs 3,200).
        assert!(
            emitted.len() <= 25,
            "expected <= 25 throttled events for 100 MiB @ 50 MiB/s, got {}",
            emitted.len()
        );
        assert_eq!(emitted.len(), 21);
    }

    #[test]
    fn transfer_progress_throttler_cancels_immediately_inside_throttle_window() {
        let cancel = tokio_util::sync::CancellationToken::new();
        let start = std::time::Instant::now();
        let mut emitted = Vec::new();
        let mut throttler = TransferProgressThrottler::new(|bytes| emitted.push(bytes));

        // First chunk emits immediately and opens a 100 ms throttle window.
        assert!(throttler.on_progress_at(32_768, start, &cancel));

        // Cancel inside the active 100 ms throttle window (e.g. 1 ms later).
        cancel.cancel();
        let should_continue =
            throttler.on_progress_at(65_536, start + std::time::Duration::from_millis(1), &cancel);
        assert!(
            !should_continue,
            "cancelled transfer must abort on the next chunk even inside the throttle window"
        );
        assert_eq!(emitted, vec![32_768]);
    }

    #[test]
    fn transfer_progress_throttler_handles_small_and_zero_byte_transfers() {
        let cancel = tokio_util::sync::CancellationToken::new();
        let start = std::time::Instant::now();

        // Single small chunk (< 32 KiB): emits once on first chunk, finish does not duplicate.
        let mut small_emitted = Vec::new();
        let mut small_throttler = TransferProgressThrottler::new(|bytes| small_emitted.push(bytes));
        assert!(small_throttler.on_progress_at(1_024, start, &cancel));
        small_throttler.finish(1_024);
        assert_eq!(small_emitted, vec![1_024]);

        // Zero-byte transfer: finish(0) does not emit spurious progress events.
        let mut empty_emitted = Vec::new();
        let mut empty_throttler = TransferProgressThrottler::new(|bytes| empty_emitted.push(bytes));
        empty_throttler.finish(0);
        assert!(empty_emitted.is_empty());
    }

    #[test]
    fn parse_system_stats_output_linux_procps() {
        let output = "\
===RSHELL_STATS_CPU===
23.4
===RSHELL_STATS_MEM===
16384 6144 4096 10240
===RSHELL_STATS_SWAP===
2048 256 1792
===RSHELL_STATS_DISK===
100G 42G 53G 45%
===RSHELL_STATS_UPTIME===
up 3 days, 4 hours, 12 minutes
===RSHELL_STATS_LOAD===
0.42, 0.38, 0.29
===RSHELL_STATS_END===
";
        let stats = parse_system_stats_output(output).expect("valid linux procps output");
        assert!((stats.cpu_percent - 23.4).abs() < 1e-6);
        assert_eq!(stats.memory.total, 16384);
        assert_eq!(stats.memory.used, 6144);
        assert_eq!(stats.memory.free, 4096);
        assert_eq!(stats.memory.available, 10240);
        assert_eq!(stats.swap.total, 2048);
        assert_eq!(stats.swap.used, 256);
        assert_eq!(stats.swap.free, 1792);
        assert_eq!(stats.swap.available, 0);
        assert_eq!(stats.disk.total, "100G");
        assert_eq!(stats.disk.used, "42G");
        assert_eq!(stats.disk.available, "53G");
        assert!((stats.disk.use_percent - 45.0).abs() < 1e-6);
        assert_eq!(stats.uptime, "up 3 days, 4 hours, 12 minutes");
        assert_eq!(stats.load_average.as_deref(), Some("0.42, 0.38, 0.29"));
    }

    #[test]
    fn parse_system_stats_output_alpine_busybox() {
        // Older BusyBox `free -m` may omit the 7th (`available`) column.
        let output = "\
===RSHELL_STATS_CPU===
8
===RSHELL_STATS_MEM===
512 128 384
===RSHELL_STATS_SWAP===
0 0 0
===RSHELL_STATS_DISK===
16.0G 2.1G 13.9G 13%
===RSHELL_STATS_UPTIME===
up 1 day(s), 02:15
===RSHELL_STATS_LOAD===
0.05, 0.03, 0.01
===RSHELL_STATS_END===
";
        let stats = parse_system_stats_output(output).expect("valid busybox output");
        assert!((stats.cpu_percent - 8.0).abs() < 1e-6);
        assert_eq!(stats.memory.total, 512);
        assert_eq!(stats.memory.used, 128);
        assert_eq!(stats.memory.free, 384);
        assert_eq!(stats.memory.available, 0);
        assert_eq!(stats.swap.total, 0);
        assert_eq!(stats.disk.total, "16.0G");
        assert!((stats.disk.use_percent - 13.0).abs() < 1e-6);
        assert_eq!(stats.uptime, "up 1 day(s), 02:15");
        assert_eq!(stats.load_average.as_deref(), Some("0.05, 0.03, 0.01"));
    }

    #[test]
    fn parse_system_stats_output_macos() {
        let output = "\
===RSHELL_STATS_CPU===
14.7
===RSHELL_STATS_MEM===
32768 18432 4096 4096
===RSHELL_STATS_SWAP===
1024 512 512
===RSHELL_STATS_DISK===
460Gi 210Gi 230Gi 48%
===RSHELL_STATS_UPTIME===
up 5 days
===RSHELL_STATS_LOAD===
1.85 2.04 1.97
===RSHELL_STATS_END===
";
        let stats = parse_system_stats_output(output).expect("valid macos output");
        assert!((stats.cpu_percent - 14.7).abs() < 1e-6);
        assert_eq!(stats.memory.total, 32768);
        assert_eq!(stats.memory.used, 18432);
        assert_eq!(stats.memory.free, 4096);
        assert_eq!(stats.memory.available, 4096);
        assert_eq!(stats.swap.total, 1024);
        assert_eq!(stats.swap.used, 512);
        assert_eq!(stats.swap.free, 512);
        assert_eq!(stats.disk.total, "460Gi");
        assert!((stats.disk.use_percent - 48.0).abs() < 1e-6);
        assert_eq!(stats.uptime, "up 5 days");
        assert_eq!(stats.load_average.as_deref(), Some("1.85 2.04 1.97"));
    }

    #[test]
    fn parse_system_stats_output_freebsd() {
        let output = "\
===RSHELL_STATS_CPU===
5.2
===RSHELL_STATS_MEM===
8192 2048 4096 6144
===RSHELL_STATS_SWAP===
4096 0 4096
===RSHELL_STATS_DISK===
50G 10G 36G 22%
===RSHELL_STATS_UPTIME===
up 12 days
===RSHELL_STATS_LOAD===
0.11, 0.09, 0.07
===RSHELL_STATS_END===
";
        let stats = parse_system_stats_output(output).expect("valid freebsd output");
        assert!((stats.cpu_percent - 5.2).abs() < 1e-6);
        assert_eq!(stats.memory.total, 8192);
        assert_eq!(stats.memory.used, 2048);
        assert_eq!(stats.swap.total, 4096);
        assert_eq!(stats.disk.total, "50G");
        assert!((stats.disk.use_percent - 22.0).abs() < 1e-6);
        assert_eq!(stats.uptime, "up 12 days");
        assert_eq!(stats.load_average.as_deref(), Some("0.11, 0.09, 0.07"));
    }

    #[test]
    fn parse_system_stats_output_partial_and_missing_tools_defaults_only_missing_metrics() {
        // Simulates a restricted host where CPU, swap, and load tools failed/were missing.
        let output = "\
===RSHELL_STATS_CPU===
===RSHELL_STATS_MEM===
4096 1024 2048 3072
===RSHELL_STATS_SWAP===
===RSHELL_STATS_DISK===
80G 20G 56G 26%
===RSHELL_STATS_UPTIME===
===RSHELL_STATS_LOAD===
===RSHELL_STATS_END===
";
        let stats = parse_system_stats_output(output).expect("partial output should still parse");
        assert_eq!(stats.cpu_percent, 0.0);
        assert_eq!(stats.memory.total, 4096);
        assert_eq!(stats.memory.used, 1024);
        assert_eq!(stats.swap.total, 0);
        assert_eq!(stats.swap.used, 0);
        assert_eq!(stats.disk.total, "80G");
        assert!((stats.disk.use_percent - 26.0).abs() < 1e-6);
        assert_eq!(stats.uptime, "Unknown");
        assert_eq!(stats.load_average, None);
    }

    #[test]
    fn parse_system_stats_output_rejects_truncated_and_reordered_frames() {
        let output = SAMPLE_COMPOUND_STATS_OUTPUT;
        for marker in [
            os_detect::STATS_MARKER_CPU,
            os_detect::STATS_MARKER_MEM,
            os_detect::STATS_MARKER_END,
        ] {
            assert!(parse_system_stats_output(&output.replace(marker, "")).is_none());
        }
        assert!(parse_system_stats_output(
            &output.replace(os_detect::STATS_MARKER_MEM, os_detect::STATS_MARKER_CPU)
        )
        .is_none());
    }

    #[test]
    fn parse_system_stats_output_empty_and_windows_non_posix_return_none() {
        assert!(parse_system_stats_output("").is_none());
        assert!(parse_system_stats_output("   \n\t\n").is_none());
        // Simulated cmd.exe / PowerShell error output when POSIX syntax is rejected.
        assert!(parse_system_stats_output(
            "'printf' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n"
        )
        .is_none());
        assert!(parse_system_stats_output(
            "ParserError: Unexpected token '(' in expression or statement."
        )
        .is_none());
    }

    // ─── In-process SSH server tests for channel count, RTT, and Windows fallback ───

    type StatsTestResponder = Arc<dyn Fn(&str) -> (String, u32) + Send + Sync>;

    #[derive(Clone)]
    struct StatsTestServerState {
        channel_opens: Arc<std::sync::atomic::AtomicUsize>,
        commands_seen: Arc<tokio::sync::Mutex<Vec<String>>>,
        responder: StatsTestResponder,
    }

    #[derive(Clone)]
    struct StatsTestSshServer {
        state: StatsTestServerState,
    }

    struct StatsTestSshHandler {
        state: StatsTestServerState,
    }

    impl russh::server::Server for StatsTestSshServer {
        type Handler = StatsTestSshHandler;

        fn new_client(&mut self, _peer_addr: Option<std::net::SocketAddr>) -> Self::Handler {
            StatsTestSshHandler {
                state: self.state.clone(),
            }
        }
    }

    #[async_trait::async_trait]
    impl russh::server::Handler for StatsTestSshHandler {
        type Error = russh::Error;

        async fn auth_password(
            &mut self,
            _user: &str,
            _password: &str,
        ) -> Result<russh::server::Auth, Self::Error> {
            Ok(russh::server::Auth::Accept)
        }

        async fn channel_open_session(
            &mut self,
            _channel: russh::Channel<russh::server::Msg>,
            _session: &mut russh::server::Session,
        ) -> Result<bool, Self::Error> {
            self.state
                .channel_opens
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(true)
        }

        async fn exec_request(
            &mut self,
            channel: russh::ChannelId,
            data: &[u8],
            session: &mut russh::server::Session,
        ) -> Result<(), Self::Error> {
            let cmd = String::from_utf8_lossy(data).to_string();
            self.state.commands_seen.lock().await.push(cmd.clone());
            let (out, code) = (self.state.responder)(&cmd);
            session.channel_success(channel);
            if !out.is_empty() {
                session.data(channel, russh::CryptoVec::from_slice(out.as_bytes()));
            }
            session.eof(channel);
            session.exit_status_request(channel, code);
            session.close(channel);
            Ok(())
        }
    }

    async fn spawn_stats_latency_proxy(target_port: u16, rtt: std::time::Duration) -> u16 {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let one_way = rtt / 2;

        tokio::spawn(async move {
            while let Ok((client_stream, _)) = listener.accept().await {
                let Ok(server_stream) =
                    tokio::net::TcpStream::connect(("127.0.0.1", target_port)).await
                else {
                    continue;
                };
                let _ = client_stream.set_nodelay(true);
                let _ = server_stream.set_nodelay(true);

                let (mut c_read, mut c_write) = client_stream.into_split();
                let (mut s_read, mut s_write) = server_stream.into_split();

                let (c2s_tx, mut c2s_rx) =
                    tokio::sync::mpsc::unbounded_channel::<(std::time::Instant, Vec<u8>)>();
                let (s2c_tx, mut s2c_rx) =
                    tokio::sync::mpsc::unbounded_channel::<(std::time::Instant, Vec<u8>)>();

                tokio::spawn(async move {
                    let mut buf = vec![0u8; 65536];
                    while let Ok(n) = c_read.read(&mut buf).await {
                        if n == 0 {
                            break;
                        }
                        if c2s_tx
                            .send((std::time::Instant::now() + one_way, buf[..n].to_vec()))
                            .is_err()
                        {
                            break;
                        }
                    }
                });
                tokio::spawn(async move {
                    while let Some((deliver_at, chunk)) = c2s_rx.recv().await {
                        tokio::time::sleep_until(deliver_at.into()).await;
                        if s_write.write_all(&chunk).await.is_err() {
                            break;
                        }
                    }
                });
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 65536];
                    while let Ok(n) = s_read.read(&mut buf).await {
                        if n == 0 {
                            break;
                        }
                        if s2c_tx
                            .send((std::time::Instant::now() + one_way, buf[..n].to_vec()))
                            .is_err()
                        {
                            break;
                        }
                    }
                });
                tokio::spawn(async move {
                    while let Some((deliver_at, chunk)) = s2c_rx.recv().await {
                        tokio::time::sleep_until(deliver_at.into()).await;
                        if c_write.write_all(&chunk).await.is_err() {
                            break;
                        }
                    }
                });
            }
        });

        port
    }

    async fn spawn_stats_test_server(
        rtt: std::time::Duration,
        responder: impl Fn(&str) -> (String, u32) + Send + Sync + 'static,
    ) -> (crate::ssh::SshClient, StatsTestServerState) {
        use russh::server::Server as _;
        let mut config = russh::server::Config::default();
        config
            .keys
            .push(russh_keys::key::KeyPair::generate_ed25519());
        let config = Arc::new(config);

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ssh_port = listener.local_addr().unwrap().port();

        let state = StatsTestServerState {
            channel_opens: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            commands_seen: Arc::new(tokio::sync::Mutex::new(Vec::new())),
            responder: Arc::new(responder),
        };

        let mut server = StatsTestSshServer {
            state: state.clone(),
        };
        tokio::spawn(async move {
            let _ = server.run_on_socket(config, &listener).await;
        });

        let connect_port = if rtt.is_zero() {
            ssh_port
        } else {
            spawn_stats_latency_proxy(ssh_port, rtt).await
        };

        let mut client = crate::ssh::SshClient::new();
        client
            .connect(&SshConfig {
                host: "127.0.0.1".to_string(),
                port: connect_port,
                username: "testuser".to_string(),
                auth_method: AuthMethod::Password {
                    password: "testpass".to_string(),
                },
                connection_timeout_secs: Some(15),
                keepalive_interval_secs: Some(0),
                verify_host_key: false,
                proxy: None,
                startup_command: None,
                compression: false,
                keepalive_max: Some(3),
            })
            .await
            .expect("connect to local stats test SSH server");

        (client, state)
    }

    const SAMPLE_COMPOUND_STATS_OUTPUT: &str = "\
===RSHELL_STATS_CPU===
18.5
===RSHELL_STATS_MEM===
16384 4096 8192 12288
===RSHELL_STATS_SWAP===
2048 128 1920
===RSHELL_STATS_DISK===
100G 35G 60G 37%
===RSHELL_STATS_UPTIME===
up 2 days, 1 hour
===RSHELL_STATS_LOAD===
0.25, 0.20, 0.15
===RSHELL_STATS_END===
";

    #[tokio::test]
    async fn collect_system_stats_uses_at_most_one_ssh_channel_on_posix_targets() {
        let (mut client, state) = spawn_stats_test_server(std::time::Duration::ZERO, |_cmd| {
            (SAMPLE_COMPOUND_STATS_OUTPUT.to_string(), 0)
        })
        .await;

        let posix_targets = [
            OsInfo {
                family: os_detect::OsFamily::Debian,
                ..Default::default()
            },
            OsInfo {
                family: os_detect::OsFamily::Alpine,
                has_procps_top: false,
                has_gnu_coreutils: false,
                ..Default::default()
            },
            OsInfo {
                family: os_detect::OsFamily::MacOS,
                ..Default::default()
            },
            OsInfo {
                family: os_detect::OsFamily::Bsd,
                ..Default::default()
            },
        ];

        for os_info in &posix_targets {
            let before = state
                .channel_opens
                .load(std::sync::atomic::Ordering::SeqCst);
            let stats = collect_system_stats(&client, os_info).await.unwrap();
            let after = state
                .channel_opens
                .load(std::sync::atomic::Ordering::SeqCst);

            assert_eq!(
                after - before,
                1,
                "regression: {:?} must open exactly 1 SSH channel per poll, opened {}",
                os_info.family,
                after - before
            );
            assert!((stats.cpu_percent - 18.5).abs() < 1e-6);
            assert_eq!(stats.memory.total, 16384);
            assert_eq!(stats.swap.total, 2048);
            assert_eq!(stats.disk.total, "100G");
            assert_eq!(stats.uptime, "up 2 days, 1 hour");
            assert_eq!(stats.load_average.as_deref(), Some("0.25, 0.20, 0.15"));
        }

        let _ = client.disconnect().await;
    }

    #[tokio::test]
    async fn collect_system_stats_windows_unknown_falls_back_gracefully() {
        // Simulate a Windows OpenSSH target with cmd.exe rejecting POSIX compound syntax.
        let (mut client, state) = spawn_stats_test_server(std::time::Duration::ZERO, |_cmd| {
            (
                "'printf' is not recognized as an internal or external command.\r\n".to_string(),
                1,
            )
        })
        .await;

        let unknown_os = OsInfo {
            family: os_detect::OsFamily::Unknown,
            ..Default::default()
        };
        let stats = collect_system_stats(&client, &unknown_os).await.unwrap();

        // Safe defaults returned without panicking or erroring.
        assert_eq!(stats.cpu_percent, 0.0);
        assert_eq!(stats.memory.total, 0);
        assert_eq!(stats.swap.total, 0);
        assert_eq!(stats.disk.total, "0");
        assert_eq!(stats.uptime, "Unknown");
        assert_eq!(stats.load_average, None);
        // Compound attempt + individual fallback ran for Unknown OS.
        assert_eq!(
            state
                .channel_opens
                .load(std::sync::atomic::Ordering::SeqCst),
            7
        );

        let _ = client.disconnect().await;
    }

    #[tokio::test]
    async fn collect_system_stats_rtt_benchmark_single_vs_six_channels() {
        let rtt = std::time::Duration::from_millis(150);
        let (mut client, state) = spawn_stats_test_server(rtt, |cmd| {
            if cmd.contains(os_detect::STATS_MARKER_CPU) {
                (SAMPLE_COMPOUND_STATS_OUTPUT.to_string(), 0)
            } else if cmd.contains("top ") {
                ("18.5\n".to_string(), 0)
            } else if cmd.contains("free -m") && cmd.contains("NR==2") {
                ("16384 4096 8192 12288".to_string(), 0)
            } else if cmd.contains("free -m") && cmd.contains("NR==3") {
                ("2048 128 1920".to_string(), 0)
            } else if cmd.contains("df -h /") {
                ("100G 35G 60G 37%".to_string(), 0)
            } else if cmd.contains("uptime -p") {
                ("up 2 days, 1 hour\n".to_string(), 0)
            } else {
                ("0.25, 0.20, 0.15\n".to_string(), 0)
            }
        })
        .await;

        let linux = OsInfo {
            family: os_detect::OsFamily::Debian,
            ..Default::default()
        };

        // Baseline: legacy 6 sequential SSH commands.
        let baseline_ch_start = state
            .channel_opens
            .load(std::sync::atomic::Ordering::SeqCst);
        let baseline_t0 = std::time::Instant::now();
        let baseline_stats = collect_system_stats_individual(&client, &linux).await;
        let baseline_elapsed = baseline_t0.elapsed();
        let baseline_channels = state
            .channel_opens
            .load(std::sync::atomic::Ordering::SeqCst)
            - baseline_ch_start;

        // Post-fix: single compound SSH command.
        let compound_ch_start = state
            .channel_opens
            .load(std::sync::atomic::Ordering::SeqCst);
        let compound_t0 = std::time::Instant::now();
        let compound_stats = collect_system_stats(&client, &linux).await.unwrap();
        let compound_elapsed = compound_t0.elapsed();
        let compound_channels = state
            .channel_opens
            .load(std::sync::atomic::Ordering::SeqCst)
            - compound_ch_start;

        let reduction_pct =
            (1.0 - (compound_elapsed.as_secs_f64() / baseline_elapsed.as_secs_f64())) * 100.0;
        eprintln!(
            "get_system_stats 150ms RTT measurement: baseline={} channels ({:?}), compound={} channel ({:?}), latency_reduction={:.1}%",
            baseline_channels,
            baseline_elapsed,
            compound_channels,
            compound_elapsed,
            reduction_pct
        );

        assert_eq!(baseline_channels, 6);
        assert_eq!(compound_channels, 1);
        // Channel counts are deterministic; latency is diagnostic, not a CI gate.
        // Functional equivalence between legacy and compound results.
        assert_eq!(baseline_stats.cpu_percent, compound_stats.cpu_percent);
        assert_eq!(baseline_stats.memory.total, compound_stats.memory.total);
        assert_eq!(baseline_stats.memory.used, compound_stats.memory.used);
        assert_eq!(baseline_stats.swap.total, compound_stats.swap.total);
        assert_eq!(baseline_stats.disk.total, compound_stats.disk.total);
        assert_eq!(baseline_stats.uptime, compound_stats.uptime);
        assert_eq!(baseline_stats.load_average, compound_stats.load_average);

        let _ = client.disconnect().await;
    }

    const SAMPLE_COMPOUND_GPU_NVIDIA_4X: &str = "\
===RSHELL_GPU_DETECT_START===
===RSHELL_GPU_METHOD===
nvidia-smi
===RSHELL_GPU_DATA===
0, NVIDIA A100-SXM4-80GB, 550.54.15
1, NVIDIA A100-SXM4-80GB, 550.54.15
2, NVIDIA A100-SXM4-80GB, 550.54.15
3, NVIDIA A100-SXM4-80GB, 550.54.15
===RSHELL_GPU_CUDA===
12.4
===RSHELL_GPU_DETECT_END===
";

    const SAMPLE_COMPOUND_GPU_ROCM: &str = "\
===RSHELL_GPU_DETECT_START===
===RSHELL_GPU_METHOD===
rocm-smi
===RSHELL_GPU_DATA===
========================= ROCm System Management Interface =========================
GPU[0]		: Card series: Instinct MI250X
GPU[0]		: Card model: 0x0b0c
====================================================================================
===RSHELL_GPU_DETECT_END===
";

    const SAMPLE_COMPOUND_GPU_SYSFS_2X: &str = "\
===RSHELL_GPU_DETECT_START===
===RSHELL_GPU_METHOD===
sysfs
===RSHELL_GPU_DATA===
/sys/class/drm/card0/device/gpu_busy_percent
/sys/class/drm/card1/device/gpu_busy_percent
===RSHELL_GPU_DETECT_END===
";

    const SAMPLE_COMPOUND_GPU_NONE: &str = "\
===RSHELL_GPU_DETECT_START===
===RSHELL_GPU_METHOD===
none
===RSHELL_GPU_DETECT_END===
";

    const SAMPLE_COMPOUND_LOG_DISCOVERY: &str = "\
===RSHELL_LOG_FILES===
/var/log/syslog
/var/log/auth.log
/var/log/app with spaces.log
/var/log/nginx/access.log
===RSHELL_LOG_SIZES===
1.2M\t/var/log/syslog
48K\t/var/log/auth.log
12K\t/var/log/app with spaces.log
512K\t/var/log/nginx/access.log
===RSHELL_LOG_SERVICES===
UNIT
sshd.service
nginx.service
===RSHELL_LOG_DOCKER===
api-server\tUp 3 hours
worker\tUp 2 days
===RSHELL_LOG_END===
";

    const SAMPLE_AMD_ROCM_STATS_JSON: &str = r#"{
  "card0": {
    "GPU use (%)": "42%",
    "VRAM Total Used Memory (B)": "4294967296",
    "VRAM Total Memory (B)": "17179869184",
    "Temperature (Sensor edge) (C)": "61.0",
    "Average Graphics Package Power (W)": "185.5",
    "Fan speed (%)": "35%"
  }
}"#;

    const SAMPLE_AMD_SYSFS_STATS: &str = "\
0|55|2147483648|8589934592|64000|125000000|1500|3000
1|20|1073741824|8589934592|58000|90000000|1200|3000
";

    #[test]
    fn framing_does_not_split_paths_or_gpu_names_containing_delimiters() {
        let name = "/var/log/prefix===RSHELL_LOG_SIZES===suffix.log";
        let logs = SAMPLE_COMPOUND_LOG_DISCOVERY
            .replace("/var/log/syslog", name)
            .replace('\n', "\r\n");
        let found = parse_discover_log_sources_output(&logs).unwrap();
        assert!(found
            .iter()
            .any(|s| s.path == name && s.size_human.is_some()));
        let name = "NVIDIA ===RSHELL_GPU_DETECT_END=== A100";
        let gpu = SAMPLE_COMPOUND_GPU_NVIDIA_4X.replace("NVIDIA A100-SXM4-80GB", name);
        let found = parse_gpu_detection_compound_output(&gpu).unwrap();
        assert_eq!(found.gpus[0].name, name);
        assert_eq!(found.gpus[0].cuda_version.as_deref(), Some("12.4"));
    }

    #[test]
    fn parse_gpu_detection_compound_output_handles_all_vendors_and_cpu_only() {
        let nv = parse_gpu_detection_compound_output(SAMPLE_COMPOUND_GPU_NVIDIA_4X)
            .expect("nvidia output should parse");
        assert!(nv.available);
        assert_eq!(nv.vendor, GpuVendor::Nvidia);
        assert_eq!(nv.detection_method, "nvidia-smi");
        assert_eq!(nv.gpus.len(), 4);
        for (i, gpu) in nv.gpus.iter().enumerate() {
            assert_eq!(gpu.index, i as u32);
            assert_eq!(gpu.name, "NVIDIA A100-SXM4-80GB");
            assert_eq!(gpu.driver_version.as_deref(), Some("550.54.15"));
            assert_eq!(gpu.cuda_version.as_deref(), Some("12.4"));
        }

        let rocm = parse_gpu_detection_compound_output(SAMPLE_COMPOUND_GPU_ROCM)
            .expect("rocm output should parse");
        assert!(rocm.available);
        assert_eq!(rocm.vendor, GpuVendor::Amd);
        assert_eq!(rocm.detection_method, "rocm-smi");
        assert_eq!(rocm.gpus.len(), 1);
        assert_eq!(rocm.gpus[0].index, 0);
        assert_eq!(rocm.gpus[0].name, "Card model");

        let sysfs = parse_gpu_detection_compound_output(SAMPLE_COMPOUND_GPU_SYSFS_2X)
            .expect("sysfs output should parse");
        assert!(sysfs.available);
        assert_eq!(sysfs.vendor, GpuVendor::Amd);
        assert_eq!(sysfs.detection_method, "sysfs");
        assert_eq!(sysfs.gpus.len(), 2);
        assert_eq!(sysfs.gpus[0].name, "AMD GPU 0");
        assert_eq!(sysfs.gpus[1].name, "AMD GPU 1");

        let none = parse_gpu_detection_compound_output(SAMPLE_COMPOUND_GPU_NONE)
            .expect("cpu-only output should parse");
        assert!(!none.available);
        assert_eq!(none.vendor, GpuVendor::Unknown);
        assert_eq!(none.detection_method, "none");
        assert!(none.gpus.is_empty());

        // Non-POSIX / malformed output returns None so caller falls back safely.
        assert!(parse_gpu_detection_compound_output(
            "'printf' is not recognized as an internal or external command.\r\n"
        )
        .is_none());
    }

    #[test]
    fn parse_discover_log_sources_output_handles_spaces_missing_tools_and_sorting() {
        let sources = parse_discover_log_sources_output(SAMPLE_COMPOUND_LOG_DISCOVERY)
            .expect("compound log output should parse");

        // Files sorted by category then name, followed by journals, followed by docker.
        let ids: Vec<&str> = sources.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "file:/var/log/nginx/access.log",
                "file:/var/log/app with spaces.log",
                "file:/var/log/auth.log",
                "file:/var/log/syslog",
                "journal:nginx.service",
                "journal:sshd.service",
                "docker:api-server",
                "docker:worker",
            ]
        );
        assert_eq!(sources[0].category, "application");
        assert_eq!(sources[0].size_human.as_deref(), Some("512K"));
        assert_eq!(sources[1].category, "application");
        assert_eq!(sources[1].size_human.as_deref(), Some("12K"));
        assert_eq!(sources[2].category, "auth");
        assert_eq!(sources[3].category, "system");
        assert_eq!(sources[4].name, "nginx");
        assert_eq!(sources[6].size_human.as_deref(), Some("Up 3 hours"));

        // Missing systemctl and docker (or docker daemon unavailable).
        let minimal = "\
===RSHELL_LOG_FILES===
/var/log/kern.log
===RSHELL_LOG_SIZES===
8.0K\t/var/log/kern.log
===RSHELL_LOG_SERVICES===
===RSHELL_LOG_DOCKER===
Cannot connect to the Docker daemon
===RSHELL_LOG_END===
";
        let min_sources =
            parse_discover_log_sources_output(minimal).expect("minimal output should parse");
        assert_eq!(min_sources.len(), 1);
        assert_eq!(min_sources[0].id, "file:/var/log/kern.log");
        assert_eq!(min_sources[0].category, "kernel");
        assert_eq!(min_sources[0].size_human.as_deref(), Some("8.0K"));

        // Non-POSIX output returns None so caller falls back safely.
        assert!(parse_discover_log_sources_output("'sh' is not recognized\r\n").is_none());
    }

    #[tokio::test]
    async fn detect_gpu_opens_one_channel_per_vendor_and_reuses_cache() {
        let scenarios: [(&str, &str, bool, &str, usize); 4] = [
            (
                "conn-nv",
                SAMPLE_COMPOUND_GPU_NVIDIA_4X,
                true,
                "nvidia-smi",
                4,
            ),
            ("conn-rocm", SAMPLE_COMPOUND_GPU_ROCM, true, "rocm-smi", 1),
            ("conn-sysfs", SAMPLE_COMPOUND_GPU_SYSFS_2X, true, "sysfs", 2),
            ("conn-none", SAMPLE_COMPOUND_GPU_NONE, false, "none", 0),
        ];

        for (_conn_id, payload, expected_avail, expected_method, expected_len) in scenarios {
            let payload_owned = payload.to_string();
            let (mut client, state) =
                spawn_stats_test_server(std::time::Duration::ZERO, move |_cmd| {
                    (payload_owned.clone(), 0)
                })
                .await;

            let first = detect_gpu_with_cache(&client).await;
            assert_eq!(
                state
                    .channel_opens
                    .load(std::sync::atomic::Ordering::SeqCst),
                1,
                "detect_gpu for {} must open exactly 1 SSH channel",
                expected_method
            );
            assert_eq!(first.available, expected_avail);
            assert_eq!(first.detection_method, expected_method);
            assert_eq!(first.gpus.len(), expected_len);

            // Second call on the same connection reuses cache with 0 extra SSH channels.
            let second = detect_gpu_with_cache(&client).await;
            assert_eq!(second, first);
            assert_eq!(
                state
                    .channel_opens
                    .load(std::sync::atomic::Ordering::SeqCst),
                1,
                "cached detect_gpu for {} must open 0 additional SSH channels",
                expected_method
            );

            let _ = client.disconnect().await;
        }
    }

    #[tokio::test]
    async fn detect_gpu_non_posix_falls_back_gracefully() {
        let (mut client, state) = spawn_stats_test_server(std::time::Duration::ZERO, |cmd| {
            if cmd.contains(GPU_DETECT_MARKER_START) {
                (
                    "'sh' is not recognized as an internal or external command.\r\n".to_string(),
                    1,
                )
            } else {
                (String::new(), 1)
            }
        })
        .await;

        let result = detect_gpu_uncached(&client).await;
        assert!(!result.available);
        assert_eq!(result.detection_method, "none");
        // 1 compound attempt + 3 individual vendor probes (nvidia, rocm, sysfs).
        assert_eq!(
            state
                .channel_opens
                .load(std::sync::atomic::Ordering::SeqCst),
            4
        );

        let _ = client.disconnect().await;
    }

    #[tokio::test]
    async fn get_gpu_stats_uses_one_channel_when_cached_and_recovers_on_miss_or_failure() {
        // 1. Cached AMD rocm-smi opens 1 SSH channel per poll.
        let (mut rocm_client, rocm_state) =
            spawn_stats_test_server(std::time::Duration::ZERO, |cmd| {
                if cmd.contains("rocm-smi") {
                    (SAMPLE_AMD_ROCM_STATS_JSON.to_string(), 0)
                } else {
                    (String::new(), 1)
                }
            })
            .await;
        rocm_client
            .gpu_cache
            .get_or_init(|| async {
                parse_gpu_detection_compound_output(SAMPLE_COMPOUND_GPU_ROCM).unwrap()
            })
            .await;
        let rocm_resp = collect_gpu_stats_with_cache(&rocm_client).await;
        assert!(rocm_resp.success);
        assert_eq!(rocm_resp.gpus.len(), 1);
        assert_eq!(
            rocm_state
                .channel_opens
                .load(std::sync::atomic::Ordering::SeqCst),
            1
        );
        let _ = rocm_client.disconnect().await;

        // 2. Cached AMD sysfs opens 1 SSH channel per poll.
        let (mut sysfs_client, sysfs_state) =
            spawn_stats_test_server(std::time::Duration::ZERO, |cmd| {
                if cmd.contains("gpu_busy_percent") {
                    (SAMPLE_AMD_SYSFS_STATS.to_string(), 0)
                } else {
                    (String::new(), 1)
                }
            })
            .await;
        sysfs_client
            .gpu_cache
            .get_or_init(|| async {
                parse_gpu_detection_compound_output(SAMPLE_COMPOUND_GPU_SYSFS_2X).unwrap()
            })
            .await;
        let sysfs_resp = collect_gpu_stats_with_cache(&sysfs_client).await;
        assert!(sysfs_resp.success);
        assert_eq!(sysfs_resp.gpus.len(), 2);
        assert_eq!(
            sysfs_state
                .channel_opens
                .load(std::sync::atomic::Ordering::SeqCst),
            1
        );
        let _ = sysfs_client.disconnect().await;

        // 3. Cached "none" opens 0 SSH channels.
        let (mut cpu_client, cpu_state) =
            spawn_stats_test_server(std::time::Duration::ZERO, |_cmd| (String::new(), 1)).await;
        cpu_client
            .gpu_cache
            .get_or_init(|| async {
                parse_gpu_detection_compound_output(SAMPLE_COMPOUND_GPU_NONE).unwrap()
            })
            .await;
        let cpu_resp = collect_gpu_stats_with_cache(&cpu_client).await;
        assert!(!cpu_resp.success);
        assert_eq!(
            cpu_state
                .channel_opens
                .load(std::sync::atomic::Ordering::SeqCst),
            0
        );
        let _ = cpu_client.disconnect().await;

        // 4. Cache miss probes once, caches winning backend, and next poll opens 1 channel.
        let (mut miss_client, miss_state) =
            spawn_stats_test_server(std::time::Duration::ZERO, |cmd| {
                if cmd.contains("gpu_busy_percent") {
                    (SAMPLE_AMD_SYSFS_STATS.to_string(), 0)
                } else {
                    (String::new(), 1)
                }
            })
            .await;
        let miss_resp = collect_gpu_stats_with_cache(&miss_client).await;
        assert!(miss_resp.success);
        assert_eq!(
            miss_client.gpu_cache.working_method().await.unwrap(),
            "sysfs"
        );
        let after_miss = miss_state
            .channel_opens
            .load(std::sync::atomic::Ordering::SeqCst);
        assert_eq!(after_miss, 3);
        let next_resp = collect_gpu_stats_with_cache(&miss_client).await;
        assert!(next_resp.success);
        assert_eq!(
            miss_state
                .channel_opens
                .load(std::sync::atomic::Ordering::SeqCst)
                - after_miss,
            1
        );
        let _ = miss_client.disconnect().await;

        // 5. Transient failure of cached backend falls back once and updates cache.
        let (mut fb_client, fb_state) = spawn_stats_test_server(std::time::Duration::ZERO, |cmd| {
            if cmd.contains("gpu_busy_percent") {
                (SAMPLE_AMD_SYSFS_STATS.to_string(), 0)
            } else {
                (String::new(), 1)
            }
        })
        .await;
        fb_client
            .gpu_cache
            .get_or_init(|| async {
                parse_gpu_detection_compound_output(SAMPLE_COMPOUND_GPU_ROCM).unwrap()
            })
            .await;
        let fb_resp = collect_gpu_stats_with_cache(&fb_client).await;
        assert!(fb_resp.success);
        assert_eq!(fb_client.gpu_cache.working_method().await.unwrap(), "sysfs");
        let after_fb = fb_state
            .channel_opens
            .load(std::sync::atomic::Ordering::SeqCst);
        assert_eq!(after_fb, 3); // rocm-smi (cached, failed) -> nvidia-smi -> sysfs
        let steady_resp = collect_gpu_stats_with_cache(&fb_client).await;
        assert!(steady_resp.success);
        assert_eq!(
            fb_state
                .channel_opens
                .load(std::sync::atomic::Ordering::SeqCst)
                - after_fb,
            1
        );
        let _ = fb_client.disconnect().await;
    }

    #[tokio::test]
    async fn discover_log_sources_uses_one_channel_and_falls_back_on_non_posix() {
        let (mut client, state) = spawn_stats_test_server(std::time::Duration::ZERO, |_cmd| {
            (SAMPLE_COMPOUND_LOG_DISCOVERY.to_string(), 0)
        })
        .await;

        let sources = collect_log_sources(&client).await;
        assert_eq!(
            state
                .channel_opens
                .load(std::sync::atomic::Ordering::SeqCst),
            1
        );
        assert_eq!(sources.len(), 8);
        let _ = client.disconnect().await;

        // Non-POSIX rejection falls back to individual probes cleanly.
        let (mut win_client, win_state) =
            spawn_stats_test_server(std::time::Duration::ZERO, |cmd| {
                if cmd.contains(LOG_DISCOVER_MARKER_FILES) {
                    ("'sh' is not recognized\r\n".to_string(), 1)
                } else {
                    (String::new(), 1)
                }
            })
            .await;
        let win_sources = collect_log_sources(&win_client).await;
        assert!(win_sources.is_empty());
        // 1 compound attempt + 3 individual probes (find, systemctl, docker; du skipped when no files).
        assert_eq!(
            win_state
                .channel_opens
                .load(std::sync::atomic::Ordering::SeqCst),
            4
        );
        let _ = win_client.disconnect().await;
    }

    #[tokio::test]
    async fn compound_ssh_probes_rtt_benchmark_150ms() {
        let rtt = std::time::Duration::from_millis(150);

        // 1. detect_gpu (4 NVIDIA GPUs): baseline 5 channels (1 + 4 CUDA calls) vs compound 1 channel.
        let (mut nv_client, nv_state) = spawn_stats_test_server(rtt, |cmd| {
            if cmd.contains(GPU_DETECT_MARKER_START) {
                (SAMPLE_COMPOUND_GPU_NVIDIA_4X.to_string(), 0)
            } else if cmd.contains("--query-gpu=index,name,driver_version") {
                (
                    "/usr/bin/nvidia-smi\n\
0, NVIDIA A100-SXM4-80GB, 550.54.15\n\
1, NVIDIA A100-SXM4-80GB, 550.54.15\n\
2, NVIDIA A100-SXM4-80GB, 550.54.15\n\
3, NVIDIA A100-SXM4-80GB, 550.54.15\n"
                        .to_string(),
                    0,
                )
            } else if cmd.contains("CUDA Version") {
                ("12.4\n".to_string(), 0)
            } else {
                (String::new(), 1)
            }
        })
        .await;

        let b_ch = nv_state
            .channel_opens
            .load(std::sync::atomic::Ordering::SeqCst);
        let b_t0 = std::time::Instant::now();
        let nv_baseline = detect_gpu_individual(&nv_client).await;
        let nv_baseline_elapsed = b_t0.elapsed();
        let nv_baseline_channels = nv_state
            .channel_opens
            .load(std::sync::atomic::Ordering::SeqCst)
            - b_ch;

        let c_ch = nv_state
            .channel_opens
            .load(std::sync::atomic::Ordering::SeqCst);
        let c_t0 = std::time::Instant::now();
        let nv_compound = detect_gpu_uncached(&nv_client).await;
        let nv_compound_elapsed = c_t0.elapsed();
        let nv_compound_channels = nv_state
            .channel_opens
            .load(std::sync::atomic::Ordering::SeqCst)
            - c_ch;

        let nv_reduction =
            (1.0 - (nv_compound_elapsed.as_secs_f64() / nv_baseline_elapsed.as_secs_f64())) * 100.0;
        eprintln!(
            "detect_gpu (4x NVIDIA) 150ms RTT: baseline={} ch ({:?}), compound={} ch ({:?}), reduction={:.1}%",
            nv_baseline_channels, nv_baseline_elapsed, nv_compound_channels, nv_compound_elapsed, nv_reduction
        );
        assert_eq!(nv_baseline_channels, 5);
        assert_eq!(nv_compound_channels, 1);
        assert_eq!(nv_baseline, nv_compound);
        let _ = nv_client.disconnect().await;

        // 2. detect_gpu (AMD sysfs): baseline 4 channels vs compound 1 channel.
        let (mut amd_det_client, amd_det_state) = spawn_stats_test_server(rtt, |cmd| {
            if cmd.contains(GPU_DETECT_MARKER_START) {
                (SAMPLE_COMPOUND_GPU_SYSFS_2X.to_string(), 0)
            } else if cmd.contains("head -1") && cmd.contains("gpu_busy_percent") {
                (
                    "/sys/class/drm/card0/device/gpu_busy_percent\n".to_string(),
                    0,
                )
            } else if cmd.contains("wc -l") && cmd.contains("gpu_busy_percent") {
                ("2\n".to_string(), 0)
            } else {
                (String::new(), 1)
            }
        })
        .await;

        let b_ch = amd_det_state
            .channel_opens
            .load(std::sync::atomic::Ordering::SeqCst);
        let b_t0 = std::time::Instant::now();
        let amd_det_baseline = detect_gpu_individual(&amd_det_client).await;
        let amd_det_baseline_elapsed = b_t0.elapsed();
        let amd_det_baseline_channels = amd_det_state
            .channel_opens
            .load(std::sync::atomic::Ordering::SeqCst)
            - b_ch;

        let c_ch = amd_det_state
            .channel_opens
            .load(std::sync::atomic::Ordering::SeqCst);
        let c_t0 = std::time::Instant::now();
        let amd_det_compound = detect_gpu_uncached(&amd_det_client).await;
        let amd_det_compound_elapsed = c_t0.elapsed();
        let amd_det_compound_channels = amd_det_state
            .channel_opens
            .load(std::sync::atomic::Ordering::SeqCst)
            - c_ch;

        let amd_det_reduction = (1.0
            - (amd_det_compound_elapsed.as_secs_f64() / amd_det_baseline_elapsed.as_secs_f64()))
            * 100.0;
        eprintln!(
            "detect_gpu (AMD sysfs) 150ms RTT: baseline={} ch ({:?}), compound={} ch ({:?}), reduction={:.1}%",
            amd_det_baseline_channels, amd_det_baseline_elapsed, amd_det_compound_channels, amd_det_compound_elapsed, amd_det_reduction
        );
        assert_eq!(amd_det_baseline_channels, 4);
        assert_eq!(amd_det_compound_channels, 1);
        assert_eq!(amd_det_baseline, amd_det_compound);
        let _ = amd_det_client.disconnect().await;

        // 3. get_gpu_stats (AMD sysfs): baseline 3 channels vs cached 1 channel.
        let (mut stats_client, stats_state) = spawn_stats_test_server(rtt, |cmd| {
            if cmd.contains("gpu_busy_percent") {
                (SAMPLE_AMD_SYSFS_STATS.to_string(), 0)
            } else {
                (String::new(), 1)
            }
        })
        .await;
        stats_client
            .gpu_cache
            .get_or_init(|| async { amd_det_compound.clone() })
            .await;

        let b_ch = stats_state
            .channel_opens
            .load(std::sync::atomic::Ordering::SeqCst);
        let b_t0 = std::time::Instant::now();
        let stats_baseline = collect_gpu_stats_individual(&stats_client).await;
        let stats_baseline_elapsed = b_t0.elapsed();
        let stats_baseline_channels = stats_state
            .channel_opens
            .load(std::sync::atomic::Ordering::SeqCst)
            - b_ch;

        let c_ch = stats_state
            .channel_opens
            .load(std::sync::atomic::Ordering::SeqCst);
        let c_t0 = std::time::Instant::now();
        let stats_cached = collect_gpu_stats_with_cache(&stats_client).await;
        let stats_cached_elapsed = c_t0.elapsed();
        let stats_cached_channels = stats_state
            .channel_opens
            .load(std::sync::atomic::Ordering::SeqCst)
            - c_ch;

        let stats_reduction = (1.0
            - (stats_cached_elapsed.as_secs_f64() / stats_baseline_elapsed.as_secs_f64()))
            * 100.0;
        eprintln!(
            "get_gpu_stats (AMD sysfs) 150ms RTT: baseline={} ch ({:?}), cached={} ch ({:?}), reduction={:.1}%",
            stats_baseline_channels, stats_baseline_elapsed, stats_cached_channels, stats_cached_elapsed, stats_reduction
        );
        assert_eq!(stats_baseline_channels, 3);
        assert_eq!(stats_cached_channels, 1);
        assert_eq!(stats_baseline.success, stats_cached.success);
        assert_eq!(stats_baseline.gpus, stats_cached.gpus);
        let _ = stats_client.disconnect().await;

        // 4. discover_log_sources: baseline 4 channels vs compound 1 channel.
        let (mut log_client, log_state) = spawn_stats_test_server(rtt, |cmd| {
            if cmd.contains(LOG_DISCOVER_MARKER_FILES) {
                (SAMPLE_COMPOUND_LOG_DISCOVERY.to_string(), 0)
            } else if cmd.contains("find /var/log") {
                (
                    "/var/log/syslog\n/var/log/auth.log\n/var/log/app with spaces.log\n/var/log/nginx/access.log\n"
                        .to_string(),
                    0,
                )
            } else if cmd.contains("du -h") {
                (
                    "1.2M\t/var/log/syslog\n48K\t/var/log/auth.log\n12K\t/var/log/app with spaces.log\n512K\t/var/log/nginx/access.log\n"
                        .to_string(),
                    0,
                )
            } else if cmd.contains("systemctl list-units") {
                ("UNIT\nsshd.service\nnginx.service\n".to_string(), 0)
            } else if cmd.contains("docker ps") {
                ("api-server\tUp 3 hours\nworker\tUp 2 days\n".to_string(), 0)
            } else {
                (String::new(), 1)
            }
        })
        .await;

        let b_ch = log_state
            .channel_opens
            .load(std::sync::atomic::Ordering::SeqCst);
        let b_t0 = std::time::Instant::now();
        let log_baseline = discover_log_sources_individual(&log_client).await;
        let log_baseline_elapsed = b_t0.elapsed();
        let log_baseline_channels = log_state
            .channel_opens
            .load(std::sync::atomic::Ordering::SeqCst)
            - b_ch;

        let c_ch = log_state
            .channel_opens
            .load(std::sync::atomic::Ordering::SeqCst);
        let c_t0 = std::time::Instant::now();
        let log_compound = collect_log_sources(&log_client).await;
        let log_compound_elapsed = c_t0.elapsed();
        let log_compound_channels = log_state
            .channel_opens
            .load(std::sync::atomic::Ordering::SeqCst)
            - c_ch;

        let log_reduction = (1.0
            - (log_compound_elapsed.as_secs_f64() / log_baseline_elapsed.as_secs_f64()))
            * 100.0;
        eprintln!(
            "discover_log_sources 150ms RTT: baseline={} ch ({:?}), compound={} ch ({:?}), reduction={:.1}%",
            log_baseline_channels, log_baseline_elapsed, log_compound_channels, log_compound_elapsed, log_reduction
        );
        assert_eq!(log_baseline_channels, 4);
        assert_eq!(log_compound_channels, 1);
        assert_eq!(log_baseline, log_compound);
        let _ = log_client.disconnect().await;
    }
}

// ========== Host key / secrets / known_hosts ==========

#[tauri::command]
pub async fn host_key_respond(prompt_id: String, accept: bool) -> Result<CommandResponse, String> {
    if crate::host_key_prompt::respond(&prompt_id, accept) {
        Ok(CommandResponse {
            success: true,
            output: Some("ok".into()),
            error: None,
        })
    } else {
        Ok(CommandResponse {
            success: false,
            output: None,
            error: Some("Unknown or expired host-key prompt".into()),
        })
    }
}

#[tauri::command]
pub async fn known_hosts_forget(host: String, port: u16) -> Result<CommandResponse, String> {
    match crate::known_hosts::forget(&host, port) {
        Ok(()) => Ok(CommandResponse {
            success: true,
            output: Some(format!("Forgot host key for {host}:{port}")),
            error: None,
        }),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub async fn secrets_encrypt(plaintext: String) -> Result<String, String> {
    crate::secrets::encrypt_string(&plaintext)
}

#[tauri::command]
pub async fn secrets_decrypt(ciphertext: String) -> Result<String, String> {
    crate::secrets::decrypt_string(&ciphertext)
}

#[tauri::command]
pub async fn abort_connection_transfers(
    connection_id: String,
    state: State<'_, Arc<ConnectionManager>>,
) -> Result<CommandResponse, String> {
    state.abort_transfers(&connection_id).await;
    Ok(CommandResponse {
        success: true,
        output: Some("transfers aborted".into()),
        error: None,
    })
}
