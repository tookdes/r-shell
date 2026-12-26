//! Linux opt-in: cargo test --test openssh_rekey -- --ignored
//! Requires /usr/sbin/sshd, ssh-keygen, and util-linux script. Loopback only;
//! no existing SSH config, authorized_keys, passwords or keys are used.
#![cfg(target_os = "linux")]

use anyhow::{ensure, Context, Result};
use russh::{client, keys, ChannelMsg};
use russh_keys::PublicKeyBase64;
use std::fs;
use std::net::TcpListener;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncWriteExt;

struct Sshd(Child);
impl Drop for Sshd {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

struct TestPeer(String);
#[async_trait::async_trait]
impl client::Handler for TestPeer {
    type Error = russh::Error;
    async fn check_server_key(&mut self, key: &keys::key::PublicKey) -> Result<bool, Self::Error> {
        Ok(key.public_key_base64() == self.0)
    }
}

struct Fixture {
    // Drop server before its temporary files.
    _server: Sshd,
    dir: tempfile::TempDir,
    session: client::Handle<TestPeer>,
}

impl Fixture {
    async fn start(
        server_rekey_limit: &str,
        client_rekey_limit: usize,
        compression: bool,
    ) -> Result<Self> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        for name in ["user", "host"] {
            ensure!(
                Command::new("ssh-keygen")
                    .args(["-q", "-t", "ed25519", "-N", "", "-f"])
                    .arg(root.join(name))
                    .status()?
                    .success(),
                "ssh-keygen failed"
            );
        }
        let id = Command::new("id").arg("-un").output()?;
        ensure!(id.status.success());
        let user = std::str::from_utf8(&id.stdout)?.trim();
        let port = TcpListener::bind(("127.0.0.1", 0))?.local_addr()?.port();
        let config = format!("ListenAddress 127.0.0.1\nPort {port}\nHostKey {0}/host\nAuthorizedKeysFile {0}/user.pub\nPidFile {0}/sshd.pid\nAllowUsers {user}\nStrictModes no\nDisableForwarding yes\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nUsePAM no\nRekeyLimit {server_rekey_limit}\nLogLevel DEBUG1\n", root.display());
        fs::write(root.join("sshd_config"), config)?;
        let log = root.join("sshd.log");
        let mut server = Sshd(
            Command::new("/usr/sbin/sshd")
                .args(["-D", "-e", "-f"])
                .arg(root.join("sshd_config"))
                .stderr(Stdio::from(fs::File::create(&log)?))
                .spawn()?,
        );
        let addr = ("127.0.0.1", port);
        let socket = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Ok(sock) = tokio::net::TcpStream::connect(addr).await {
                    return Ok(sock);
                }
                ensure!(
                    server.0.try_wait()?.is_none(),
                    "sshd exited: {}",
                    fs::read_to_string(&log)?
                );
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await??;
        let public = fs::read_to_string(root.join("host.pub"))?;
        let peer = TestPeer(
            public
                .split_whitespace()
                .nth(1)
                .context("missing host key")?
                .to_owned(),
        );
        let preferred = russh::Preferred {
            compression: std::borrow::Cow::Borrowed(if compression {
                &[
                    russh::compression::ZLIB,
                    russh::compression::ZLIB_LEGACY,
                    russh::compression::NONE,
                ]
            } else {
                &[russh::compression::NONE]
            }),
            ..russh::Preferred::DEFAULT
        };
        let config = client::Config {
            preferred,
            limits: russh::Limits::new(
                client_rekey_limit,
                client_rekey_limit,
                Duration::from_secs(3600),
            ),
            ..Default::default()
        };
        let session = tokio::time::timeout(Duration::from_secs(10), async {
            let mut session = client::connect_stream(Arc::new(config), socket, peer).await?;
            ensure!(
                session
                    .authenticate_publickey(
                        user,
                        Arc::new(keys::load_secret_key(root.join("user"), None)?)
                    )
                    .await?
            );
            anyhow::Ok(session)
        })
        .await??;
        Ok(Self {
            _server: server,
            dir,
            session,
        })
    }

    fn assert_compressed(&self) -> Result<()> {
        ensure!(
            fs::read_to_string(self.dir.path().join("sshd.log"))?
                .contains("compression: zlib@openssh.com"),
            "expected negotiated OpenSSH compression"
        );
        Ok(())
    }

    fn assert_rekeyed(&self) -> Result<()> {
        // A pass must demonstrate actual rekey, not just a completed transfer.
        ensure!(
            fs::read_to_string(self.dir.path().join("sshd.log"))?
                .matches("SSH2_MSG_NEWKEYS received")
                .count()
                > 1,
            "expected initial key exchange and at least one rekey"
        );
        Ok(())
    }
}

#[tokio::test]
#[ignore = "requires a local OpenSSH server and util-linux on Linux"]
async fn server_rekey_during_download_keeps_channel_interactive() -> Result<()> {
    check_download(false).await
}

#[tokio::test]
#[ignore = "requires a local OpenSSH server and util-linux on Linux"]
async fn compressed_download_survives_server_rekey() -> Result<()> {
    check_download(true).await
}

fn random_payload() -> Vec<u8> {
    let mut state = 42u32;
    (0..2 * 1024 * 1024)
        .map(|_| {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state as u8
        })
        .collect()
}

async fn check_download(compression: bool) -> Result<()> {
    let fixture = Fixture::start("128K", 1 << 30, compression).await?;
    let payload = random_payload();
    let path = fixture.dir.path().join("payload");
    fs::write(&path, &payload)?;
    let command = format!(
        "script -qefc 'stty -echo -opost; cat {} ; read reply; printf ACK:%s \"$reply\"' /dev/null",
        path.display()
    );
    tokio::time::timeout(Duration::from_secs(30), async {
        let mut chan = fixture.session.channel_open_session().await?;
        // In unprivileged containers sshd cannot chown /dev/pts/N; use a real
        // user-mode PTY inside the same SSH channel instead of a pty-req.
        chan.exec(true, command).await?;
        const LEN: usize = 2 * 1024 * 1024;
        let mut received = 0usize;
        let mut reply = Vec::new();
        while let Some(msg) = chan.wait().await {
            if let ChannelMsg::Data { data } = msg {
                if received < LEN {
                    ensure!(received + data.len() <= LEN);
                    ensure!(
                        data[..] == payload[received..received + data.len()],
                        "payload corruption"
                    );
                    received += data.len();
                    if received == LEN {
                        chan.data(&b"alive\n"[..]).await?;
                    }
                } else {
                    reply.extend_from_slice(&data);
                }
            }
        }
        ensure!(
            received == LEN,
            "received {received}/{LEN} bytes before close"
        );
        ensure!(
            reply == b"ACK:alive",
            "same PTY did not respond after transfer"
        );
        anyhow::Ok(())
    })
    .await??;
    fixture.assert_rekeyed()?;
    if compression {
        fixture.assert_compressed()?;
    }
    Ok(())
}

#[tokio::test]
#[ignore = "requires a local OpenSSH server and util-linux on Linux"]
async fn client_rekey_during_upload_keeps_channel_interactive() -> Result<()> {
    check_upload("1G", 128 * 1024, false, true).await
}

#[tokio::test]
#[ignore = "requires a local OpenSSH server and util-linux on Linux"]
async fn compressed_upload_survives_client_rekey() -> Result<()> {
    check_upload("1G", 128 * 1024, true, true).await
}

#[tokio::test]
#[ignore = "requires a local OpenSSH server and util-linux on Linux"]
async fn compressed_upload_survives_server_rekey() -> Result<()> {
    check_upload("128K", 1 << 30, true, true).await
}

#[tokio::test]
#[ignore = "requires a local OpenSSH server and util-linux on Linux"]
async fn compressed_upload_works_before_rekey() -> Result<()> {
    check_upload("1G", 1 << 30, true, false).await
}

async fn check_upload(
    server_limit: &str,
    client_limit: usize,
    compression: bool,
    expect_rekey: bool,
) -> Result<()> {
    let fixture = Fixture::start(server_limit, client_limit, compression).await?;
    tokio::time::timeout(Duration::from_secs(30), async {
        let mut chan = fixture.session.channel_open_session().await?;
        // Same AsyncWrite path as the app's frontend-to-SSH PTY worker.
        let mut writer = chan.make_writer();
        chan.exec(true, "script -qefc 'stty raw -echo; printf READY; head -c 2097152 | sha256sum; head -c 5' /dev/null").await?;
        let mut prompt = Vec::new();
        while prompt != b"READY" {
            match chan.wait().await {
                Some(ChannelMsg::Data { data }) => {
                    prompt.extend_from_slice(&data);
                    ensure!(b"READY".starts_with(&prompt), "unexpected PTY greeting");
                }
                None => anyhow::bail!("PTY closed before upload"),
                _ => (),
            }
        }
        let send = tokio::spawn(async move {
            let payload = random_payload();
            for chunk in payload.chunks(64 * 1024) {
                writer.write_all(chunk).await?;
                writer.flush().await?;
            }
            std::io::Result::Ok(writer)
        });
        let mut checksum = Vec::new();
        while !checksum.ends_with(b"  -\n") {
            match chan.wait().await {
                Some(ChannelMsg::Data { data }) => {
                    checksum.extend_from_slice(&data);
                    ensure!(checksum.len() <= 68, "unexpected PTY response");
                }
                None => anyhow::bail!("PTY closed during upload"),
                _ => (),
            }
        }
        let mut writer = send.await??;
        ensure!(checksum == b"e3e673b650e08e76b1531283c1743815e16130956ac81d239bfe02003b296d79  -\n", "upload corrupted across rekey");
        writer.write_all(b"ALIVE").await?;
        writer.flush().await?;
        let mut reply = Vec::new();
        while let Some(msg) = chan.wait().await {
            if let ChannelMsg::Data { data } = msg {
                reply.extend_from_slice(&data);
            }
        }
        ensure!(reply == b"ALIVE", "same PTY did not respond after upload");
        anyhow::Ok(())
    }).await??;
    if expect_rekey {
        fixture.assert_rekeyed()?;
    }
    if compression {
        fixture.assert_compressed()?;
    }
    Ok(())
}

// Byte-window backpressure must not suspend the SSH event loop: a side
// channel can run while the PTY is out of receive credits.
#[tokio::test]
#[ignore = "requires a local OpenSSH server and util-linux on Linux"]
async fn manual_pty_receive_window_pauses_and_resumes_across_rekeys() -> Result<()> {
    const WINDOW: usize = 64 * 1024;
    let fixture = Fixture::start("128K", 1 << 30, true).await?;
    let payload = random_payload();
    let path = fixture.dir.path().join("payload");
    fs::write(&path, &payload)?;
    let command = format!(
        "script -qefc 'stty -echo -opost; cat {}; read reply; printf ACK:%s \"$reply\"' /dev/null",
        path.display()
    );
    tokio::time::timeout(Duration::from_secs(30), async {
        let mut chan = fixture
            .session
            .channel_open_session_manual_window(WINDOW as u32)
            .await?;
        let release = chan.receive_window_releaser();
        chan.exec(true, command).await?;
        let mut received = 0;
        while received < WINDOW {
            match chan.wait().await {
                Some(ChannelMsg::Data { data }) => {
                    ensure!(received + data.len() <= WINDOW);
                    ensure!(&payload[received..received + data.len()] == &data[..]);
                    received += data.len();
                }
                Some(_) => (),
                None => anyhow::bail!("channel ended before initial window drained"),
            }
        }

        // No data may arrive while all receive bytes are unacknowledged.
        let paused: std::result::Result<anyhow::Result<()>, _> =
            tokio::time::timeout(Duration::from_millis(300), async {
                while let Some(msg) = chan.wait().await {
                    if matches!(
                        msg,
                        ChannelMsg::Data { .. } | ChannelMsg::ExtendedData { .. }
                    ) {
                        anyhow::bail!("peer sent data beyond the uncredited window");
                    }
                }
                anyhow::bail!("channel ended while paused");
            })
            .await;
        ensure!(paused.is_err(), "paused receive did not obey its window");

        // An unrelated channel on the same SSH connection still works.
        let mut side = fixture.session.channel_open_session().await?;
        side.exec(true, "printf SIDE").await?;
        let mut side_output = Vec::new();
        while let Some(msg) = side.wait().await {
            if let ChannelMsg::Data { data } = msg {
                side_output.extend_from_slice(&data);
            }
        }
        ensure!(side_output == b"SIDE");

        // The window is replenished only as actual bytes are consumed.
        release.release(WINDOW as u32).await?;
        let mut reply = Vec::new();
        while let Some(msg) = chan.wait().await {
            if let ChannelMsg::Data { data } = msg {
                if received < payload.len() {
                    ensure!(received + data.len() <= payload.len());
                    ensure!(&payload[received..received + data.len()] == &data[..]);
                    received += data.len();
                    release.release(data.len() as u32).await?;
                    if received == payload.len() {
                        chan.data(&b"alive\n"[..]).await?;
                    }
                } else {
                    reply.extend_from_slice(&data);
                    release.release(data.len() as u32).await?;
                }
            }
        }
        ensure!(received == payload.len());
        ensure!(reply == b"ACK:alive");
        anyhow::Ok(())
    })
    .await??;
    fixture.assert_rekeyed()?;
    fixture.assert_compressed()
}
