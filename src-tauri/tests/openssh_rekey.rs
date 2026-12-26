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

#[tokio::test]
#[ignore = "requires a local OpenSSH server and util-linux on Linux"]
async fn server_rekey_during_download_keeps_channel_interactive() -> Result<()> {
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
    let config = format!("ListenAddress 127.0.0.1\nPort {port}\nHostKey {0}/host\nAuthorizedKeysFile {0}/user.pub\nPidFile {0}/sshd.pid\nAllowUsers {user}\nStrictModes no\nDisableForwarding yes\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nUsePAM no\nRekeyLimit 128K\nLogLevel DEBUG1\n", root.display());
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
    tokio::time::timeout(Duration::from_secs(30), async {
        let mut session = client::connect_stream(Arc::new(client::Config::default()), socket, peer).await?;
        ensure!(session.authenticate_publickey(user, Arc::new(keys::load_secret_key(root.join("user"), None)?)).await?);
        let mut chan = session.channel_open_session().await?;
        // In unprivileged containers sshd cannot chown /dev/pts/N; use a real
        // user-mode PTY inside the same SSH channel instead of a pty-req.
        chan.exec(true, "script -qefc 'stty -echo -opost; head -c 2097152 /dev/zero; read reply; printf ACK:%s \"$reply\"' /dev/null").await?;
        const LEN: usize = 2 * 1024 * 1024;
        let mut received = 0usize;
        let mut reply = Vec::new();
        while let Some(msg) = chan.wait().await {
            if let ChannelMsg::Data { data } = msg {
                if received < LEN {
                    ensure!(data.iter().all(|&b| b == 0), "payload corruption");
                    received += data.len();
                    ensure!(received <= LEN);
                    if received == LEN { chan.data(&b"alive\n"[..]).await?; }
                } else { reply.extend_from_slice(&data); }
            }
        }
        ensure!(received == LEN, "received {received}/{LEN} bytes before close");
        ensure!(reply == b"ACK:alive", "same PTY did not respond after transfer");
        anyhow::Ok(())
    }).await??;
    // Otherwise a pass could just mean the server never issued a rekey.
    ensure!(
        fs::read_to_string(log)?
            .matches("SSH2_MSG_NEWKEYS received")
            .count()
            > 1,
        "expected initial key exchange and at least one server rekey"
    );
    Ok(())
}
