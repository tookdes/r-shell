#[cfg(test)]
mod client_tests {
    use crate::ssh::{AuthMethod, SshClient, SshConfig};
    use std::sync::Arc;
    use tokio::sync::RwLock;

    // Test credentials - Replace with your own test server credentials
    const TEST_HOST: &str = "localhost"; // Replace with your test SSH server
    const TEST_USERNAME: &str = "testuser"; // Replace with your test username
    const TEST_PASSWORD: &str = "testpass"; // Replace with your test password
    const TEST_PORT: u16 = 22;

    fn create_test_config() -> SshConfig {
        SshConfig {
            host: TEST_HOST.to_string(),
            port: TEST_PORT,
            username: TEST_USERNAME.to_string(),
            auth_method: AuthMethod::Password {
                password: TEST_PASSWORD.to_string(),
            },
            connection_timeout_secs: Some(30),
            keepalive_interval_secs: Some(60),
            verify_host_key: false,
            proxy: None,
            startup_command: None,
            compression: true,
            keepalive_max: None,
        }
    }

    // Unit test - doesn't require external SSH server
    #[test]
    fn test_ssh_config_creation() {
        let config = create_test_config();
        assert_eq!(config.host, "localhost");
        assert_eq!(config.port, 22);
        assert_eq!(config.username, "testuser");
    }

    // Note: The following tests are integration tests that require a running SSH server.
    // They are marked as ignored to prevent CI failures.
    // To run these tests locally, start an SSH server and run: cargo test -- --ignored --nocapture

    #[tokio::test]
    #[ignore]
    async fn test_ssh_connection() {
        let client = Arc::new(RwLock::new(SshClient::new()));
        let mut client_write = client.write().await;
        let config = create_test_config();

        let result = client_write.connect(&config).await;

        assert!(
            result.is_ok(),
            "SSH connection should succeed: {:?}",
            result.err()
        );

        // Disconnect
        let disconnect_result = client_write.disconnect().await;
        assert!(disconnect_result.is_ok(), "Disconnect should succeed");
    }

    #[tokio::test]
    #[ignore]
    async fn test_execute_command() {
        let client = Arc::new(RwLock::new(SshClient::new()));
        let mut client_write = client.write().await;
        let config = create_test_config();

        // Connect
        client_write
            .connect(&config)
            .await
            .expect("Failed to connect");

        // Execute command
        let output = client_write
            .execute_command("echo 'test'")
            .await
            .expect("Failed to execute command");

        assert!(
            output.contains("test"),
            "Command output should contain 'test'"
        );

        // Disconnect
        client_write.disconnect().await.ok();
    }

    #[tokio::test]
    #[ignore]
    async fn test_invalid_credentials() {
        let client = Arc::new(RwLock::new(SshClient::new()));
        let mut client_write = client.write().await;

        let config = SshConfig {
            host: TEST_HOST.to_string(),
            port: TEST_PORT,
            username: TEST_USERNAME.to_string(),
            auth_method: AuthMethod::Password {
                password: "wrongpassword".to_string(),
            },
            connection_timeout_secs: Some(30),
            keepalive_interval_secs: Some(60),
            verify_host_key: false,
            proxy: None,
            startup_command: None,
            compression: true,
            keepalive_max: None,
        };

        let result = client_write.connect(&config).await;

        assert!(
            result.is_err(),
            "Connection with invalid password should fail"
        );
    }

    #[tokio::test]
    #[ignore]
    async fn test_get_system_stats() {
        let client = Arc::new(RwLock::new(SshClient::new()));
        let mut client_write = client.write().await;
        let config = create_test_config();

        // Connect
        client_write
            .connect(&config)
            .await
            .expect("Failed to connect");

        // Get CPU usage
        let cpu_output = client_write
            .execute_command("top -bn1 | grep 'Cpu(s)' | awk '{print $2}' | cut -d'%' -f1")
            .await;
        assert!(cpu_output.is_ok(), "Should get CPU stats");

        // Get memory usage
        let mem_output = client_write
            .execute_command("free | grep Mem | awk '{print ($3/$2) * 100.0}'")
            .await;
        assert!(mem_output.is_ok(), "Should get memory stats");

        // Disconnect
        client_write.disconnect().await.ok();
    }

    #[tokio::test]
    #[ignore]
    async fn test_process_list() {
        let client = Arc::new(RwLock::new(SshClient::new()));
        let mut client_write = client.write().await;
        let config = create_test_config();

        // Connect
        client_write
            .connect(&config)
            .await
            .expect("Failed to connect");

        // Get process list
        let output = client_write
            .execute_command("ps aux --sort=-%cpu | head -10")
            .await
            .expect("Failed to get process list");

        assert!(!output.is_empty(), "Process list should not be empty");
        assert!(
            output.contains("PID") || output.contains("USER"),
            "Output should contain process info"
        );

        // Disconnect
        client_write.disconnect().await.ok();
    }
}

#[cfg(test)]
mod shell_integration_tests {
    use crate::sftp_client::list_sftp_dir;
    use crate::ssh::{
        bash_shell_integration_command, bash_version_from_probe, login_shell_from_probe,
        truecolor_login_shell_command, AuthMethod, BashVersion, PtySession, SshClient, SshConfig,
    };
    use std::time::Duration;
    use tokio::time::{timeout, Instant};

    #[test]
    fn parses_major_and_minor_from_bash_probe_results() {
        assert_eq!(
            bash_version_from_probe("__RSHELL_BASH_VERSION__5.2.37(1)-release"),
            Some(BashVersion { major: 5, minor: 2 })
        );
        assert_eq!(
            bash_version_from_probe("profile output\n__RSHELL_BASH_VERSION__4.4.20(1)-release"),
            Some(BashVersion { major: 4, minor: 4 })
        );
        assert_eq!(
            bash_version_from_probe("__RSHELL_BASH_VERSION__5.1.0"),
            Some(BashVersion { major: 5, minor: 1 })
        );
    }

    #[test]
    fn rejects_missing_or_malformed_bash_probe_results() {
        for output in [
            "__RSHELL_BASH_VERSION__",
            "__RSHELL_BASH_VERSION__five.two",
            "__RSHELL_BASH_VERSION__5",
            "5.2.37",
        ] {
            assert_eq!(bash_version_from_probe(output), None, "output: {output:?}");
        }
    }

    #[test]
    fn parses_separate_login_shell_and_bash_version_probes() {
        let login_output = "profile output\n__RSHELL_LOGIN_SHELL__/opt/homebrew/bin/fish";
        let bash_output = "__RSHELL_BASH_VERSION__5.2.37(1)-release";

        assert_eq!(
            login_shell_from_probe(login_output),
            Some("/opt/homebrew/bin/fish")
        );
        assert_eq!(
            bash_version_from_probe(bash_output),
            Some(BashVersion { major: 5, minor: 2 })
        );
    }

    #[test]
    fn accepts_common_absolute_login_shells() {
        for shell in ["/bin/bash", "/usr/bin/zsh", "/opt/homebrew/bin/fish"] {
            let output = format!("__RSHELL_LOGIN_SHELL__{shell}");
            assert_eq!(login_shell_from_probe(&output), Some(shell));
        }
    }

    #[test]
    fn rejects_missing_relative_or_unsafe_login_shells() {
        for output in [
            "",
            "__RSHELL_LOGIN_SHELL__",
            "__RSHELL_LOGIN_SHELL__bash",
            "__RSHELL_LOGIN_SHELL__/bin/bash -c evil",
            "__RSHELL_LOGIN_SHELL__/tmp/evil;id",
            "__RSHELL_LOGIN_SHELL__/'/bin/bash'",
            "__RSHELL_LOGIN_SHELL__/bin/ba\tsh",
        ] {
            assert_eq!(login_shell_from_probe(output), None, "output: {output:?}");
        }
    }

    #[test]
    fn truecolor_wrapper_sets_environment_before_login_shell() {
        let command = String::from_utf8(
            truecolor_login_shell_command("/bin/zsh").expect("valid shell should produce command"),
        )
        .unwrap();

        assert_eq!(
            command,
            "/bin/sh -c 'exec env TERM=xterm-256color COLORTERM=truecolor RUNEWIDTH_EASTASIAN=0 /bin/zsh -l'"
        );
    }

    #[test]
    fn truecolor_wrapper_rejects_unsafe_shells() {
        for shell in ["bash", "/bin/bash -c evil", "/tmp/evil;id", "'/bin/bash'"] {
            assert_eq!(
                truecolor_login_shell_command(shell),
                None,
                "shell: {shell:?}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn zsh_does_not_receive_interactive_bash_integration() {
        // A zsh login must not be given an injected shell setup command:
        // ZLE can visibly render it even with the tty's ECHO disabled.
        let result = std::process::Command::new("zsh")
            .args(["-f", "-c", crate::ssh::BASH_VERSION_PROBE])
            .env_remove("BASH_VERSION")
            .output();
        let output = match result {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
            result => result.unwrap(),
        };
        assert!(output.status.success());
        assert_eq!(
            bash_version_from_probe(&String::from_utf8(output.stdout).unwrap()),
            None
        );
    }

    #[test]
    fn uses_scalar_prompt_command_before_bash_5_1() {
        for version in [
            BashVersion { major: 3, minor: 2 },
            BashVersion { major: 4, minor: 4 },
            BashVersion { major: 5, minor: 0 },
        ] {
            let command = String::from_utf8(bash_shell_integration_command(version)).unwrap();
            assert!(command.contains("PROMPT_COMMAND+=$'\\n__rshell_report_cwd'"));
            assert!(!command.contains("PROMPT_COMMAND=(\"${PROMPT_COMMAND[@]}\""));
        }
    }

    #[test]
    fn uses_prompt_command_array_from_bash_5_1() {
        for version in [
            BashVersion { major: 5, minor: 1 },
            BashVersion { major: 5, minor: 2 },
            BashVersion { major: 6, minor: 0 },
        ] {
            let command = String::from_utf8(bash_shell_integration_command(version)).unwrap();
            assert!(
                command.contains("PROMPT_COMMAND=(\"${PROMPT_COMMAND[@]}\" __rshell_report_cwd)")
            );
        }
    }

    #[test]
    fn shell_integration_restores_echo_and_emits_osc_7() {
        for version in [
            BashVersion { major: 4, minor: 4 },
            BashVersion { major: 5, minor: 2 },
        ] {
            let command = bash_shell_integration_command(version);
            assert!(command.starts_with(b" stty echo;"));
            assert!(!command
                .windows(b"history -d".len())
                .any(|window| window == b"history -d"));
            assert!(command
                .windows(b"]7;file://".len())
                .any(|window| window == b"]7;file://"));
            assert!(command.ends_with(b"\n"));
        }
    }

    async fn read_until(pty: &PtySession, needle: &[u8]) -> Vec<u8> {
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut output = Vec::new();
        while !output.windows(needle.len()).any(|window| window == needle) {
            let remaining = deadline.saturating_duration_since(Instant::now());
            assert!(!remaining.is_zero(), "timed out waiting for PTY output");
            let chunk = timeout(remaining, async { pty.output_rx.lock().await.recv().await })
                .await
                .expect("timed out waiting for PTY output")
                .expect("PTY output channel closed");
            output.extend_from_slice(&chunk);
        }
        output
    }

    async fn send_and_expect_cwd(pty: &PtySession, command: &str, expected_path: &str) {
        let mut input = command.as_bytes().to_vec();
        input.push(b'\n');
        pty.input_tx
            .send(crate::ssh::PtyInput::Data(input))
            .await
            .expect("send shell command");

        let output = read_until(pty, b"\x1b\\").await;
        assert!(
            String::from_utf8_lossy(&output).contains(expected_path),
            "OSC 7 output should contain {expected_path:?}"
        );
    }

    #[tokio::test]
    #[ignore]
    async fn docker_ssh_reports_cwd_and_lists_sftp_directories() {
        let mut client = SshClient::new();
        client
            .connect(&SshConfig {
                host: std::env::var("RSHELL_TEST_SSH_HOST")
                    .unwrap_or_else(|_| "rshell-test-ssh".to_string()),
                port: 22,
                username: "testuser".to_string(),
                auth_method: AuthMethod::Password {
                    password: "testpass".to_string(),
                },
                connection_timeout_secs: Some(30),
                keepalive_interval_secs: Some(60),
                verify_host_key: false,
                proxy: None,
                startup_command: None,
                compression: true,
                keepalive_max: Some(3),
            })
            .await
            .expect("connect to Docker SSH server");

        let pty = client
            .create_pty_session("test-pty", 1, 80, 24)
            .await
            .expect("create PTY");
        let initial_output = read_until(&pty, b"\x1b\\").await;
        assert!(
            String::from_utf8_lossy(&initial_output).contains("/home/testuser"),
            "initial OSC 7 should report the login directory"
        );

        send_and_expect_cwd(
            &pty,
            "cd '/srv/release files/子目录'",
            "/srv/release%20files/子目录",
        )
        .await;
        send_and_expect_cwd(&pty, "cd ..", "/srv/release%20files").await;
        send_and_expect_cwd(&pty, "cd '子目录'", "/srv/release%20files/子目录").await;
        send_and_expect_cwd(&pty, "cd -", "/srv/release%20files").await;
        send_and_expect_cwd(&pty, "cd ~", "/home/testuser").await;
        send_and_expect_cwd(
            &pty,
            "pushd '/srv/release files/子目录'",
            "/srv/release%20files/子目录",
        )
        .await;
        send_and_expect_cwd(&pty, "popd", "/home/testuser").await;

        let sftp = client.open_sftp_session().await.expect("open SFTP");
        let root_entries = list_sftp_dir(&sftp, "/srv/release files")
            .await
            .expect("list directory over SFTP");
        assert!(root_entries.iter().any(|entry| entry.name == "子目录"));
        let nested_entries = list_sftp_dir(&sftp, "/srv/release files/子目录")
            .await
            .expect("list nested directory over SFTP");
        assert!(nested_entries
            .iter()
            .any(|entry| entry.name == "report 1.txt"));
    }
}

// ── Key-loading unit tests (no SSH server required) ──────────────────────────

#[cfg(test)]
mod key_loading_tests {
    use russh_keys::{decode_secret_key, encode_pkcs8_pem, key::KeyPair};
    use std::io::Write;
    use tempfile::NamedTempFile;

    /// Generate a fresh Ed25519 key pair and return its PKCS#8 PEM encoding as a
    /// `String` with Unix (`\n`) line endings.
    fn generate_pem_lf() -> String {
        let key = KeyPair::generate_ed25519();
        let mut buf = Vec::new();
        encode_pkcs8_pem(&key, &mut buf).expect("PEM encoding must succeed");
        String::from_utf8(buf).expect("PEM is valid UTF-8")
    }

    // ── 1. Baseline: decode from key content with LF line endings ────────────

    #[test]
    fn test_decode_secret_key_with_lf_content() {
        let pem = generate_pem_lf();
        assert!(pem.contains("-----BEGIN"), "Should be a PEM-encoded key");
        let result = decode_secret_key(&pem, None);
        assert!(
            result.is_ok(),
            "decode_secret_key should succeed with LF-only PEM content: {:?}",
            result.err()
        );
    }

    // ── 2. CRLF fix: key content normalised from \r\n to \n must parse OK ───

    #[test]
    fn test_decode_secret_key_after_crlf_normalisation() {
        let pem_lf = generate_pem_lf();
        // Simulate a Windows-created file by converting every \n to \r\n.
        let pem_crlf = pem_lf.replace('\n', "\r\n");

        // Sanity check: raw CRLF content should fail (or at least shows the
        // parser is sensitive to line endings on some platforms — we normalise
        // before calling decode_secret_key so users never hit this).
        // We don't assert failure here because behaviour may vary; what matters
        // is that after normalisation it always succeeds.

        let normalised = pem_crlf.replace("\r\n", "\n");
        let result = decode_secret_key(&normalised, None);
        assert!(
            result.is_ok(),
            "decode_secret_key should succeed after CRLF→LF normalisation: {:?}",
            result.err()
        );
    }

    // ── 3. Bug repro: passing a file *path* string directly fails ────────────
    //    This confirms why the old code was broken on every platform.

    #[test]
    fn test_decode_secret_key_rejects_file_path_string() {
        // A file path is not valid PEM content — decode must fail.
        let fake_path = if cfg!(windows) {
            r"C:\Users\leeec\.ssh\id_rsa"
        } else {
            "/home/user/.ssh/id_rsa"
        };
        let result = decode_secret_key(fake_path, None);
        assert!(
            result.is_err(),
            "decode_secret_key should reject a bare file path string"
        );
    }

    // ── 4. Missing key file returns a clear error ─────────────────────────────

    #[tokio::test]
    async fn test_connect_missing_key_file_returns_error() {
        use crate::ssh::{AuthMethod, SshClient, SshConfig};

        let config = SshConfig {
            host: "127.0.0.1".to_string(),
            port: 22,
            username: "user".to_string(),
            auth_method: AuthMethod::PublicKey {
                key_path: Some("/nonexistent/path/id_rsa".to_string()),
                key_data: None,
                passphrase: None,
            },
            connection_timeout_secs: Some(1),
            keepalive_interval_secs: Some(0),
            verify_host_key: false,
            proxy: None,
            startup_command: None,
            compression: true,
            keepalive_max: None,
        };

        let mut client = SshClient::new();
        let err = client.connect(&config).await.unwrap_err();
        let msg = err.to_string();
        assert!(
            msg.contains("not found")
                || msg.contains("SSH key file")
                || msg.contains("Connection refused"),
            "Error should mention the missing file, got: {msg}"
        );
    }

    // ── 5. Key loaded from a temp file (via read+decode) succeeds ────────────
    //    This mirrors the code path that was fixed: read file → normalise → decode.

    #[test]
    fn test_key_round_trip_via_file() {
        let pem = generate_pem_lf();

        let mut tmp = NamedTempFile::new().expect("tempfile creation must succeed");
        tmp.write_all(pem.as_bytes()).expect("write must succeed");
        tmp.flush().unwrap();

        // Replicate the fixed code path exactly.
        let content = std::fs::read_to_string(tmp.path()).expect("read_to_string must succeed");
        let content = content.replace("\r\n", "\n");
        let result = decode_secret_key(&content, None);
        assert!(
            result.is_ok(),
            "Key round-tripped through a file should decode successfully: {:?}",
            result.err()
        );
    }

    // ── 6. CRLF key written to file still loads correctly after normalisation ─

    #[test]
    fn test_crlf_key_file_round_trip() {
        let pem_crlf = generate_pem_lf().replace('\n', "\r\n");

        let mut tmp = NamedTempFile::new().expect("tempfile creation must succeed");
        tmp.write_all(pem_crlf.as_bytes())
            .expect("write must succeed");
        tmp.flush().unwrap();

        let content = std::fs::read_to_string(tmp.path()).expect("read_to_string must succeed");
        let normalised = content.replace("\r\n", "\n");
        let result = decode_secret_key(&normalised, None);
        assert!(
            result.is_ok(),
            "CRLF key written to file should parse after normalisation: {:?}",
            result.err()
        );
    }

    // ── 7. Tilde expansion: ~\ (Windows) and ~/ (Unix) both expand ───────────

    #[test]
    fn test_tilde_expansion_unix_style() {
        // ~/some/path — the tilde portion must be replaced with the home dir.
        let path = "~/.ssh/id_rsa".to_string();
        let expanded = expand_tilde(&path);
        assert!(
            !expanded.starts_with('~'),
            "Unix-style tilde should be expanded, got: {expanded}"
        );
    }

    #[test]
    fn test_tilde_expansion_windows_style() {
        // ~\some\path — Windows convention.
        let path = r"~\.ssh\id_rsa".to_string();
        let expanded = expand_tilde(&path);
        assert!(
            !expanded.starts_with('~'),
            "Windows-style tilde should be expanded, got: {expanded}"
        );
    }

    #[test]
    fn test_no_tilde_path_unchanged() {
        let path = "/absolute/path/to/key".to_string();
        let expanded = expand_tilde(&path);
        assert_eq!(expanded, path, "Path without tilde should be unchanged");
    }

    /// Replication of the tilde-expansion logic from `SshClient::connect` so it
    /// can be tested independently without constructing a full `SshConfig`.
    fn expand_tilde(key_path: &str) -> String {
        if key_path.starts_with("~/") || key_path.starts_with("~\\") {
            if let Some(home) = dirs::home_dir() {
                let home_str = home.to_string_lossy();
                return key_path.replacen('~', &home_str, 1);
            }
        }
        key_path.to_string()
    }
}

#[cfg(test)]
mod compression_pref_tests {
    use crate::ssh::compression_preferences;
    use russh::compression::{NONE, ZLIB, ZLIB_LEGACY};

    /// Mirror russh's client-side negotiation: pick the first algorithm in our
    /// preferred list that the server also advertises (see negotiation.rs).
    fn negotiate<'a>(
        our_list: &'a [russh::compression::Name],
        server_list: &str,
    ) -> Option<&'a str> {
        for ours in our_list {
            if server_list.split(',').any(|s| s == ours.as_ref()) {
                return Some(ours.as_ref());
            }
        }
        None
    }

    #[test]
    fn enabled_prefers_zlib_over_none() {
        let prefs = compression_preferences(true);
        assert_eq!(
            prefs[0], ZLIB,
            "zlib must come before none or russh picks none"
        );
        assert!(prefs.contains(&ZLIB_LEGACY));
        assert!(prefs.contains(&NONE));

        // OpenSSH with `Compression delayed` advertises none,zlib@openssh.com.
        assert_eq!(
            negotiate(prefs, "none,zlib@openssh.com"),
            Some("zlib@openssh.com")
        );
        // OpenSSH with `Compression yes` advertises none,zlib.
        assert_eq!(negotiate(prefs, "none,zlib"), Some("zlib"));
    }

    #[test]
    fn disabled_only_offers_none() {
        let prefs = compression_preferences(false);
        assert_eq!(prefs, &[NONE]);
        assert_eq!(negotiate(prefs, "none,zlib@openssh.com"), Some("none"));
    }
}

#[cfg(test)]
mod pty_loop_stats_tests {
    use super::super::{PtyLoopStats, PTY_NON_DATA_WAKEUP_WARN_THRESHOLD};

    #[test]
    fn idle_stats_have_no_activity() {
        let stats = PtyLoopStats::default();
        assert!(!stats.has_activity());
        assert!(!stats.suspicious_non_data_loop());
    }

    #[test]
    fn non_data_wakeup_threshold_is_flagged() {
        let stats = PtyLoopStats {
            wait_wakeups: PTY_NON_DATA_WAKEUP_WARN_THRESHOLD,
            window_adjusted_messages: PTY_NON_DATA_WAKEUP_WARN_THRESHOLD,
            ..PtyLoopStats::default()
        };

        assert!(stats.has_activity());
        assert_eq!(stats.non_data_wakeups(), PTY_NON_DATA_WAKEUP_WARN_THRESHOLD);
        assert!(stats.suspicious_non_data_loop());
    }

    #[test]
    fn real_output_suppresses_non_data_loop_warning() {
        let mut stats = PtyLoopStats {
            wait_wakeups: PTY_NON_DATA_WAKEUP_WARN_THRESHOLD,
            window_adjusted_messages: PTY_NON_DATA_WAKEUP_WARN_THRESHOLD,
            ..PtyLoopStats::default()
        };
        stats.record_data(128);

        assert_eq!(stats.data_messages, 1);
        assert_eq!(stats.data_bytes, 128);
        assert!(!stats.suspicious_non_data_loop());
    }
}

#[cfg(test)]
mod auth_timeout_tests {
    use super::super::{auth_timeout_for, MIN_AUTH_TIMEOUT_SECS};
    use std::time::Duration;

    #[test]
    fn authentication_timeout_has_a_floor_and_respects_larger_settings() {
        assert_eq!(
            auth_timeout_for(3),
            Duration::from_secs(MIN_AUTH_TIMEOUT_SECS)
        );
        assert_eq!(
            auth_timeout_for(MIN_AUTH_TIMEOUT_SECS),
            Duration::from_secs(MIN_AUTH_TIMEOUT_SECS)
        );
        assert_eq!(auth_timeout_for(45), Duration::from_secs(45));
    }
}

#[cfg(test)]
mod input_barrier_tests {
    use crate::ssh::{run_pty_input_writer, PtyInput};
    use std::time::Duration;
    use tokio::io::AsyncReadExt;
    use tokio::sync::{mpsc, oneshot};
    use tokio_util::sync::CancellationToken;

    #[tokio::test]
    async fn ack_waits_for_ssh_writer_and_data_stays_ordered() {
        let (writer, mut reader) = tokio::io::duplex(1);
        let (tx, rx) = mpsc::channel(4);
        let cancel = CancellationToken::new();
        let task = tokio::spawn(run_pty_input_writer(writer, rx, cancel.clone()));
        tx.send(PtyInput::Data(vec![1, 2, 3])).await.unwrap();
        tx.send(PtyInput::Data(vec![4, 5])).await.unwrap();
        let (done, mut ack) = oneshot::channel();
        tx.send(PtyInput::Barrier(done)).await.unwrap();
        assert!(tokio::time::timeout(Duration::from_millis(25), &mut ack)
            .await
            .is_err());
        let mut buf = [0; 5];
        reader.read_exact(&mut buf).await.unwrap();
        assert_eq!(buf, [1, 2, 3, 4, 5]);
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(1), ack)
                .await
                .unwrap()
                .unwrap(),
            Ok(())
        );
        cancel.cancel();
        task.await.unwrap();
    }

    #[tokio::test]
    async fn cancellation_interrupts_blocked_write_and_rejects_barrier() {
        let (writer, _reader) = tokio::io::duplex(1);
        let (tx, rx) = mpsc::channel(4);
        let cancel = CancellationToken::new();
        let task = tokio::spawn(run_pty_input_writer(writer, rx, cancel.clone()));
        tx.send(PtyInput::Data(vec![1, 2, 3])).await.unwrap();
        let (done, mut ack) = oneshot::channel();
        tx.send(PtyInput::Barrier(done)).await.unwrap();
        assert!(tokio::time::timeout(Duration::from_millis(25), &mut ack)
            .await
            .is_err());
        cancel.cancel();
        assert!(tokio::time::timeout(Duration::from_secs(1), ack)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err()
            .contains("cancelled"));
        tokio::time::timeout(Duration::from_secs(1), task)
            .await
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn write_failure_rejects_pending_barriers() {
        let (writer, reader) = tokio::io::duplex(1);
        drop(reader);
        let (tx, rx) = mpsc::channel(4);
        tx.send(PtyInput::Data(vec![1, 2, 3])).await.unwrap();
        let (done, ack) = oneshot::channel();
        tx.send(PtyInput::Barrier(done)).await.unwrap();
        let cancel = CancellationToken::new();
        run_pty_input_writer(writer, rx, cancel.clone()).await;
        assert!(ack
            .await
            .unwrap()
            .unwrap_err()
            .contains("input write failed"));
        assert!(cancel.is_cancelled());
    }
}

#[cfg(test)]
mod sftp_session_reuse_tests {
    use crate::commands::{sort_sync_file_entries, walk_sftp, walk_sftp_with_concurrency};
    use crate::ssh::{AuthMethod, SshClient, SshConfig};
    use russh::server::{Auth, Msg, Server as _, Session};
    use russh::{Channel, ChannelId};
    use russh_keys::key::KeyPair;
    use russh_sftp::protocol::{
        Attrs, Data, File, FileAttributes, Handle, Name, OpenFlags, Status, StatusCode,
    };
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
    use std::sync::{Arc, RwLock};
    use std::time::{Duration, Instant};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};
    use tokio::sync::{mpsc, Notify};

    type DirEntryList = Vec<(String, bool, u64)>;

    #[derive(Clone, Default)]
    struct InMemoryFs {
        /// Map from directory path -> list of child entries (name, is_dir, size)
        dirs: Arc<RwLock<HashMap<String, DirEntryList>>>,
        /// Map from file path -> bytes
        files: Arc<RwLock<HashMap<String, Vec<u8>>>>,
        reject_close: Arc<std::sync::atomic::AtomicBool>,
        creates: Arc<AtomicUsize>,
    }

    impl InMemoryFs {
        fn insert_dir(&self, path: &str) {
            let mut dirs = self.dirs.write().unwrap();
            dirs.entry(path.to_string()).or_default();
            if let Some((parent, name)) = split_parent(path) {
                let entry = dirs.entry(parent.to_string()).or_default();
                if !entry.iter().any(|(n, _, _)| n == name) {
                    entry.push((name.to_string(), true, 0));
                }
            }
        }

        fn insert_file(&self, path: &str, content: Vec<u8>) {
            let size = content.len() as u64;
            self.files
                .write()
                .unwrap()
                .insert(path.to_string(), content);
            if let Some((parent, name)) = split_parent(path) {
                let mut dirs = self.dirs.write().unwrap();
                let entry = dirs.entry(parent.to_string()).or_default();
                if let Some(existing) = entry.iter_mut().find(|(n, _, _)| n == name) {
                    existing.2 = size;
                } else {
                    entry.push((name.to_string(), false, size));
                }
            }
        }
    }

    fn split_parent(path: &str) -> Option<(&str, &str)> {
        let trimmed = path.trim_end_matches('/');
        if trimmed.is_empty() {
            return None;
        }
        match trimmed.rfind('/') {
            Some(0) => Some(("/", &trimmed[1..])),
            Some(idx) => Some((&trimmed[..idx], &trimmed[idx + 1..])),
            None => None,
        }
    }

    struct MockSftpHandler {
        fs: InMemoryFs,
        next_handle: AtomicU64,
        dir_handles: HashMap<String, (String, bool)>,
        file_handles: HashMap<String, (String, bool)>,
    }

    impl MockSftpHandler {
        fn new(fs: InMemoryFs) -> Self {
            Self {
                fs,
                next_handle: AtomicU64::new(1),
                dir_handles: HashMap::new(),
                file_handles: HashMap::new(),
            }
        }

        fn alloc_handle(&self) -> String {
            self.next_handle.fetch_add(1, Ordering::Relaxed).to_string()
        }
    }

    fn file_attrs(is_dir: bool, size: u64) -> FileAttributes {
        FileAttributes {
            size: Some(size),
            permissions: Some(if is_dir { 0o040755 } else { 0o100644 }),
            mtime: Some(1_700_000_000),
            ..Default::default()
        }
    }

    impl russh_sftp::server::Handler for MockSftpHandler {
        type Error = StatusCode;

        fn unimplemented(&self) -> Self::Error {
            StatusCode::OpUnsupported
        }

        async fn open(
            &mut self,
            id: u32,
            filename: String,
            pflags: OpenFlags,
            _attrs: FileAttributes,
        ) -> Result<Handle, Self::Error> {
            let is_write = pflags.contains(OpenFlags::WRITE) || pflags.contains(OpenFlags::CREATE);
            if is_write {
                self.fs.creates.fetch_add(1, Ordering::SeqCst);
                if pflags.contains(OpenFlags::TRUNCATE)
                    || !self.fs.files.read().unwrap().contains_key(&filename)
                {
                    self.fs.insert_file(&filename, Vec::new());
                }
            } else if !self.fs.files.read().unwrap().contains_key(&filename) {
                return Err(StatusCode::NoSuchFile);
            }
            let handle = self.alloc_handle();
            self.file_handles
                .insert(handle.clone(), (filename, is_write));
            Ok(Handle { id, handle })
        }

        async fn close(&mut self, id: u32, handle: String) -> Result<Status, Self::Error> {
            self.dir_handles.remove(&handle);
            let file = self.file_handles.remove(&handle);
            if file.is_some_and(|(_, writable)| writable)
                && self.fs.reject_close.load(Ordering::SeqCst)
            {
                return Err(StatusCode::Failure);
            }
            Ok(Status {
                id,
                status_code: StatusCode::Ok,
                error_message: "ok".to_string(),
                language_tag: "en-US".to_string(),
            })
        }

        async fn read(
            &mut self,
            id: u32,
            handle: String,
            offset: u64,
            len: u32,
        ) -> Result<Data, Self::Error> {
            let (path, _) = self
                .file_handles
                .get(&handle)
                .ok_or(StatusCode::NoSuchFile)?;
            let files = self.fs.files.read().unwrap();
            let bytes = files.get(path).ok_or(StatusCode::NoSuchFile)?;
            let start = offset as usize;
            if start >= bytes.len() {
                return Err(StatusCode::Eof);
            }
            let end = (start + len as usize).min(bytes.len());
            Ok(Data {
                id,
                data: bytes[start..end].to_vec(),
            })
        }

        async fn write(
            &mut self,
            id: u32,
            handle: String,
            offset: u64,
            data: Vec<u8>,
        ) -> Result<Status, Self::Error> {
            let (path, _) = self
                .file_handles
                .get(&handle)
                .ok_or(StatusCode::NoSuchFile)?
                .clone();
            {
                let mut files = self.fs.files.write().unwrap();
                let entry = files.entry(path.clone()).or_default();
                let start = offset as usize;
                let end = start + data.len();
                if entry.len() < end {
                    entry.resize(end, 0);
                }
                entry[start..end].copy_from_slice(&data);
                let new_size = entry.len() as u64;
                drop(files);
                if let Some((parent, name)) = split_parent(&path) {
                    let mut dirs = self.fs.dirs.write().unwrap();
                    let list = dirs.entry(parent.to_string()).or_default();
                    if let Some(existing) = list.iter_mut().find(|(n, _, _)| n == name) {
                        existing.2 = new_size;
                    } else {
                        list.push((name.to_string(), false, new_size));
                    }
                }
            }
            Ok(Status {
                id,
                status_code: StatusCode::Ok,
                error_message: "ok".to_string(),
                language_tag: "en-US".to_string(),
            })
        }

        async fn fstat(&mut self, id: u32, handle: String) -> Result<Attrs, Self::Error> {
            let (path, _) = self
                .file_handles
                .get(&handle)
                .ok_or(StatusCode::NoSuchFile)?;
            let size = self
                .fs
                .files
                .read()
                .unwrap()
                .get(path)
                .map(|b| b.len() as u64)
                .unwrap_or(0);
            Ok(Attrs {
                id,
                attrs: file_attrs(false, size),
            })
        }

        async fn opendir(&mut self, id: u32, path: String) -> Result<Handle, Self::Error> {
            if !self.fs.dirs.read().unwrap().contains_key(&path) {
                return Err(StatusCode::NoSuchFile);
            }
            let handle = self.alloc_handle();
            self.dir_handles.insert(handle.clone(), (path, false));
            Ok(Handle { id, handle })
        }

        async fn readdir(&mut self, id: u32, handle: String) -> Result<Name, Self::Error> {
            let Some((path, done)) = self.dir_handles.get_mut(&handle) else {
                return Err(StatusCode::NoSuchFile);
            };
            if *done {
                return Err(StatusCode::Eof);
            }
            *done = true;
            let entries = self
                .fs
                .dirs
                .read()
                .unwrap()
                .get(path)
                .cloned()
                .unwrap_or_default();
            let files = entries
                .into_iter()
                .map(|(name, is_dir, size)| File::new(name, file_attrs(is_dir, size)))
                .collect();
            Ok(Name { id, files })
        }
    }

    #[derive(Clone)]
    struct TestServerState {
        fs: InMemoryFs,
        channel_opens: Arc<AtomicUsize>,
        sftp_subsystems: Arc<AtomicUsize>,
        drop_active_sftp: Arc<Notify>,
    }

    #[derive(Clone)]
    struct TestSshServer {
        state: TestServerState,
    }

    struct TestSshHandler {
        state: TestServerState,
        channels: HashMap<ChannelId, Channel<Msg>>,
    }

    impl russh::server::Server for TestSshServer {
        type Handler = TestSshHandler;

        fn new_client(&mut self, _peer_addr: Option<std::net::SocketAddr>) -> Self::Handler {
            TestSshHandler {
                state: self.state.clone(),
                channels: HashMap::new(),
            }
        }
    }

    #[async_trait::async_trait]
    impl russh::server::Handler for TestSshHandler {
        type Error = russh::Error;

        async fn auth_password(
            &mut self,
            _user: &str,
            _password: &str,
        ) -> Result<Auth, Self::Error> {
            Ok(Auth::Accept)
        }

        async fn channel_open_session(
            &mut self,
            channel: Channel<Msg>,
            _session: &mut Session,
        ) -> Result<bool, Self::Error> {
            self.state.channel_opens.fetch_add(1, Ordering::SeqCst);
            self.channels.insert(channel.id(), channel);
            Ok(true)
        }

        async fn subsystem_request(
            &mut self,
            channel_id: ChannelId,
            name: &str,
            session: &mut Session,
        ) -> Result<(), Self::Error> {
            if name == "sftp" {
                self.state.sftp_subsystems.fetch_add(1, Ordering::SeqCst);
                if let Some(channel) = self.channels.remove(&channel_id) {
                    session.channel_success(channel_id);
                    let sftp_handler = MockSftpHandler::new(self.state.fs.clone());
                    let drop_notify = Arc::clone(&self.state.drop_active_sftp);
                    let handle = session.handle();
                    tokio::spawn(async move {
                        let stream = channel.into_stream();
                        russh_sftp::server::run(stream, sftp_handler).await;
                    });
                    tokio::spawn(async move {
                        drop_notify.notified().await;
                        let _ = handle.close(channel_id).await;
                    });
                }
            }
            Ok(())
        }
    }

    /// Spawns a pipelined TCP delay proxy that adds `one_way` delay to every
    /// packet in each direction (total RTT = 2 * one_way) without serializing
    /// concurrent in-flight packets.
    async fn spawn_latency_proxy(target_port: u16, rtt: Duration) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let one_way = rtt / 2;

        tokio::spawn(async move {
            while let Ok((client_stream, _)) = listener.accept().await {
                let Ok(server_stream) = TcpStream::connect(("127.0.0.1", target_port)).await else {
                    continue;
                };
                let _ = client_stream.set_nodelay(true);
                let _ = server_stream.set_nodelay(true);

                let (mut c_read, mut c_write) = client_stream.into_split();
                let (mut s_read, mut s_write) = server_stream.into_split();

                let (c2s_tx, mut c2s_rx) = mpsc::unbounded_channel::<(Instant, Vec<u8>)>();
                let (s2c_tx, mut s2c_rx) = mpsc::unbounded_channel::<(Instant, Vec<u8>)>();

                tokio::spawn(async move {
                    let mut buf = vec![0u8; 65536];
                    while let Ok(n) = c_read.read(&mut buf).await {
                        if n == 0 {
                            break;
                        }
                        if c2s_tx
                            .send((Instant::now() + one_way, buf[..n].to_vec()))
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
                            .send((Instant::now() + one_way, buf[..n].to_vec()))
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

    async fn spawn_test_ssh_server(fs: InMemoryFs, rtt: Duration) -> (u16, TestServerState) {
        let mut config = russh::server::Config::default();
        config.keys.push(KeyPair::generate_ed25519());
        let config = Arc::new(config);

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ssh_port = listener.local_addr().unwrap().port();

        let state = TestServerState {
            fs,
            channel_opens: Arc::new(AtomicUsize::new(0)),
            sftp_subsystems: Arc::new(AtomicUsize::new(0)),
            drop_active_sftp: Arc::new(Notify::new()),
        };

        let mut server = TestSshServer {
            state: state.clone(),
        };
        tokio::spawn(async move {
            let _ = server.run_on_socket(config, &listener).await;
        });

        let connect_port = if rtt.is_zero() {
            ssh_port
        } else {
            spawn_latency_proxy(ssh_port, rtt).await
        };

        (connect_port, state)
    }

    async fn connect_test_client(port: u16) -> SshClient {
        let mut client = SshClient::new();
        client
            .connect(&SshConfig {
                host: "127.0.0.1".to_string(),
                port,
                username: "testuser".to_string(),
                auth_method: AuthMethod::Password {
                    password: "testpass".to_string(),
                },
                connection_timeout_secs: Some(10),
                keepalive_interval_secs: Some(0),
                verify_host_key: false,
                proxy: None,
                startup_command: None,
                compression: false,
                keepalive_max: Some(3),
            })
            .await
            .expect("connect to local test SSH server");
        client
    }

    #[tokio::test]
    async fn ssh_client_reuses_single_sftp_session_across_batch_transfers_and_clears_on_disconnect()
    {
        let fs = InMemoryFs::default();
        fs.insert_dir("/work");
        let (port, state) = spawn_test_ssh_server(fs, Duration::ZERO).await;
        let mut client = connect_test_client(port).await;

        let tmp = tempfile::tempdir().unwrap();

        // Upload 8 files via upload_file_from_bytes and upload_file_progress concurrently
        let client_arc = Arc::new(client);
        let mut tasks = Vec::new();
        for idx in 0..8 {
            let c = Arc::clone(&client_arc);
            let local_path = tmp.path().join(format!("up-{idx}.txt"));
            let payload = format!("payload-{idx}");
            std::fs::write(&local_path, &payload).unwrap();
            tasks.push(tokio::spawn(async move {
                let remote_a = format!("/work/bytes-{idx}.txt");
                c.upload_file_from_bytes(payload.as_bytes(), &remote_a)
                    .await
                    .unwrap();
                let remote_b = format!("/work/file-{idx}.txt");
                c.upload_file(local_path.to_str().unwrap(), &remote_b)
                    .await
                    .unwrap();
                let got = c.download_file_to_memory(&remote_a).await.unwrap();
                assert_eq!(got, payload.as_bytes());
            }));
        }
        for task in tasks {
            task.await.unwrap();
        }

        // Download files via download_file_progress as well
        for idx in 0..4 {
            let out_path = tmp.path().join(format!("down-{idx}.txt"));
            let remote = format!("/work/file-{idx}.txt");
            let n = client_arc
                .download_file(&remote, out_path.to_str().unwrap())
                .await
                .unwrap();
            assert_eq!(n, format!("payload-{idx}").len() as u64);
            assert_eq!(
                std::fs::read_to_string(&out_path).unwrap(),
                format!("payload-{idx}")
            );
        }

        // Regression check: must open at most ONE SSH channel / SFTP subsystem across the entire batch
        assert_eq!(
            state.channel_opens.load(Ordering::SeqCst),
            1,
            "SshClient must reuse one cached SFTP channel instead of opening one per file"
        );
        assert_eq!(state.sftp_subsystems.load(Ordering::SeqCst), 1);

        client = Arc::try_unwrap(client_arc).ok().unwrap();
        assert!(client.sftp_session.lock().await.is_some());
        client.disconnect().await.unwrap();
        assert!(
            client.sftp_session.lock().await.is_none(),
            "disconnect() must clear the cached SFTP session"
        );
    }

    #[tokio::test]
    async fn ssh_client_invalidates_and_reopens_stale_sftp_session_once() {
        let fs = InMemoryFs::default();
        fs.insert_dir("/work");
        fs.insert_file("/work/hello.txt", b"hello-world".to_vec());
        let (port, state) = spawn_test_ssh_server(fs, Duration::ZERO).await;
        let mut client = connect_test_client(port).await;

        let first = client
            .download_file_to_memory("/work/hello.txt")
            .await
            .unwrap();
        assert_eq!(first, b"hello-world");
        assert_eq!(state.sftp_subsystems.load(Ordering::SeqCst), 1);

        // Simulate a stale/dropped SFTP channel while the SSH connection stays alive
        state.drop_active_sftp.notify_one();
        tokio::time::sleep(Duration::from_millis(30)).await;

        // Next transfer must transparently invalidate and reopen the SFTP session once
        let second = client
            .download_file_to_memory("/work/hello.txt")
            .await
            .unwrap();
        assert_eq!(second, b"hello-world");
        assert_eq!(state.sftp_subsystems.load(Ordering::SeqCst), 2);

        // Subsequent transfer reuses the newly reopened session
        client
            .upload_file_from_bytes(b"updated", "/work/new.txt")
            .await
            .unwrap();
        assert_eq!(state.sftp_subsystems.load(Ordering::SeqCst), 2);

        client.disconnect().await.unwrap();
    }

    #[tokio::test]
    async fn failed_remote_close_is_not_reported_as_success_or_replayed() {
        let fs = InMemoryFs::default();
        fs.insert_dir("/work");
        fs.reject_close.store(true, Ordering::SeqCst);
        let (port, _) = spawn_test_ssh_server(fs.clone(), Duration::ZERO).await;
        let mut client = connect_test_client(port).await;
        assert!(client
            .upload_file_from_bytes(b"one", "/work/one")
            .await
            .is_err());
        assert_eq!(fs.creates.load(Ordering::SeqCst), 1);
        assert!(client.sftp_session.lock().await.is_none());
        let tmp = tempfile::tempdir().unwrap();
        let local_path = tmp.path().join("two");
        std::fs::write(&local_path, b"two").unwrap();
        assert!(client
            .upload_file(local_path.to_str().unwrap(), "/work/two")
            .await
            .is_err());
        assert_eq!(fs.creates.load(Ordering::SeqCst), 2);
        fs.reject_close.store(false, Ordering::SeqCst);
        client
            .upload_file_from_bytes(b"three", "/work/three")
            .await
            .unwrap();
        assert_eq!(fs.creates.load(Ordering::SeqCst), 3);
        client.disconnect().await.unwrap();
    }

    #[tokio::test]
    async fn walk_sftp_matches_serial_output() {
        let fs = InMemoryFs::default();
        fs.insert_dir("/tree");
        for d in 0..16 {
            let dir_path = format!("/tree/dir_{d:02}");
            fs.insert_dir(&dir_path);
            fs.insert_file(&format!("{dir_path}/keep.txt"), b"ok".to_vec());
            fs.insert_file(&format!("{dir_path}/ignore.log"), b"log".to_vec());
        }
        fs.insert_dir("/tree/node_modules");
        fs.insert_file("/tree/node_modules/pkg.js", b"js".to_vec());

        // Correctness is deterministic; elapsed time is measured only by the ignored benchmark.
        let (port, state) = spawn_test_ssh_server(fs, Duration::from_millis(12)).await;
        let mut client = connect_test_client(port).await;
        let sftp = client.get_or_open_sftp_session().await.unwrap();
        let excludes = vec!["node_modules".to_string(), "*.log".to_string()];

        let mut serial_entries = walk_sftp_with_concurrency(&sftp, "/tree", &excludes, 1)
            .await
            .unwrap();
        sort_sync_file_entries(&mut serial_entries);

        let mut concurrent_entries = walk_sftp(&sftp, "/tree", &excludes).await.unwrap();
        sort_sync_file_entries(&mut concurrent_entries);

        assert_eq!(
            serial_entries.len(),
            concurrent_entries.len(),
            "concurrent walk must return the exact same number of entries"
        );
        for (a, b) in serial_entries.iter().zip(concurrent_entries.iter()) {
            assert_eq!(a.relative_path, b.relative_path);
            assert_eq!(a.name, b.name);
            assert_eq!(a.size, b.size);
            assert_eq!(a.file_type, b.file_type);
        }
        assert!(
            !concurrent_entries
                .iter()
                .any(|e| e.relative_path.contains("node_modules") || e.name.ends_with(".log")),
            "exclude patterns must filter both directories and extension patterns"
        );

        assert_eq!(state.sftp_subsystems.load(Ordering::SeqCst), 1);

        client.disconnect().await.unwrap();
    }

    /// Full before-and-after benchmark on a 50-directory, 200-file fixture over a 50 ms RTT link.
    /// Run with: `cargo test benchmark_50_dirs_200_files_over_50ms_rtt -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn benchmark_50_dirs_200_files_over_50ms_rtt() {
        let fs = InMemoryFs::default();
        fs.insert_dir("/bench");
        let mut file_paths = Vec::with_capacity(200);
        for d in 0..50 {
            let dir_path = format!("/bench/dir_{d:02}");
            fs.insert_dir(&dir_path);
            for f in 0..4 {
                let path = format!("{dir_path}/file_{f}.bin");
                fs.insert_file(&path, vec![b'x'; 512]);
                file_paths.push(path);
            }
        }
        assert_eq!(file_paths.len(), 200);

        let (port, state) = spawn_test_ssh_server(fs, Duration::from_millis(50)).await;
        let client = Arc::new(connect_test_client(port).await);
        let sftp = client.get_or_open_sftp_session().await.unwrap();

        // 1. Directory walk benchmark: serial (concurrency=1) vs bounded concurrent (concurrency=8)
        let walk_serial_start = Instant::now();
        let mut serial_walk = walk_sftp_with_concurrency(&sftp, "/bench", &[], 1)
            .await
            .unwrap();
        let walk_serial_elapsed = walk_serial_start.elapsed();
        sort_sync_file_entries(&mut serial_walk);

        let walk_conc_start = Instant::now();
        let mut conc_walk = walk_sftp(&sftp, "/bench", &[]).await.unwrap();
        let walk_conc_elapsed = walk_conc_start.elapsed();
        sort_sync_file_entries(&mut conc_walk);

        assert_eq!(serial_walk.len(), 250);
        assert_eq!(conc_walk.len(), 250);
        let walk_speedup =
            walk_serial_elapsed.as_secs_f64() / walk_conc_elapsed.as_secs_f64().max(1e-6);

        // 2. Multi-file SSH transfer benchmark (200 files):
        //    Baseline: serial transfers opening a fresh SFTP channel per file
        let baseline_channels_before = state.sftp_subsystems.load(Ordering::SeqCst);
        let transfer_baseline_start = Instant::now();
        for path in &file_paths {
            let per_file_sftp = client.open_sftp_session().await.unwrap();
            let mut f = per_file_sftp.open(path).await.unwrap();
            let mut buf = Vec::new();
            f.read_to_end(&mut buf).await.unwrap();
            assert_eq!(buf.len(), 512);
        }
        let transfer_baseline_elapsed = transfer_baseline_start.elapsed();
        let baseline_channels_opened =
            state.sftp_subsystems.load(Ordering::SeqCst) - baseline_channels_before;

        //    Optimized: 4-way bounded concurrent transfers over the single cached SFTP session
        let opt_channels_before = state.sftp_subsystems.load(Ordering::SeqCst);
        let transfer_opt_start = Instant::now();
        let sem = Arc::new(tokio::sync::Semaphore::new(4));
        let mut handles = Vec::with_capacity(file_paths.len());
        for path in file_paths {
            let c = Arc::clone(&client);
            let permit = Arc::clone(&sem);
            handles.push(tokio::spawn(async move {
                let _guard = permit.acquire_owned().await.unwrap();
                let data = c.download_file_to_memory(&path).await.unwrap();
                assert_eq!(data.len(), 512);
            }));
        }
        for h in handles {
            h.await.unwrap();
        }
        let transfer_opt_elapsed = transfer_opt_start.elapsed();
        let opt_channels_opened =
            state.sftp_subsystems.load(Ordering::SeqCst) - opt_channels_before;
        let transfer_speedup =
            transfer_baseline_elapsed.as_secs_f64() / transfer_opt_elapsed.as_secs_f64().max(1e-6);

        println!(
            "\n=== 50-dir / 200-file / 50ms RTT Benchmark ===\n\
             list_remote_files_recursive:\n\
               baseline (serial):     {:?}\n\
               optimized (8-way):     {:?}\n\
               speedup:               {:.2}x\n\
             200-file SSH download batch:\n\
               baseline (per-file):   {:?} (new SFTP channels: {})\n\
               optimized (cached+4x): {:?} (new SFTP channels: {})\n\
               speedup:               {:.2}x\n",
            walk_serial_elapsed,
            walk_conc_elapsed,
            walk_speedup,
            transfer_baseline_elapsed,
            baseline_channels_opened,
            transfer_opt_elapsed,
            opt_channels_opened,
            transfer_speedup,
        );

        assert_eq!(baseline_channels_opened, 200);
        assert_eq!(opt_channels_opened, 0); // Reused the already-cached single SFTP session!
        assert!(
            walk_speedup >= 3.0,
            "expected >=3x walk speedup, got {:.2}x",
            walk_speedup
        );
        assert!(
            transfer_speedup >= 3.0,
            "expected >=3x transfer speedup, got {:.2}x",
            transfer_speedup
        );
    }
}
