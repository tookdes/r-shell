use log::{debug, trace};

use crate::cipher::SealingKey;
use crate::client::Config;
use crate::compression::Compress;
use crate::kex::KEXES;
use crate::negotiation;
use crate::negotiation::Select;
use crate::session::{KexDhDone, KexInit};
use crate::sshbuffer::SSHBuffer;
use crate::CryptoVec;

impl KexInit {
    pub fn client_parse(
        mut self,
        config: &Config,
        cipher: &mut dyn SealingKey,
        buf: &[u8],
        write_buffer: &mut SSHBuffer,
        mut compression: Option<(&mut Compress, &mut CryptoVec)>,
    ) -> Result<KexDhDone, crate::Error> {
        trace!("client parse {:?} {:?}", buf.len(), buf);
        let algo = {
            // read algorithms from packet.
            debug!("extending {:?}", &self.exchange.server_kex_init[..]);
            self.exchange.server_kex_init.extend(buf);
            negotiation::Client::read_kex(buf, &config.preferred, None)?
        };
        debug!("algo = {:?}", algo);
        debug!("write = {:?}", &write_buffer.buffer[..]);
        if !self.sent {
            self.client_write(
                config,
                cipher,
                write_buffer,
                compression
                    .as_mut()
                    .map(|(comp, buf)| (&mut **comp, &mut **buf)),
            )?
        }

        // This function is called from the public API.
        //
        // In order to simplify the public API, we reuse the
        // self.exchange.client_kex buffer to send an extra packet,
        // then truncate that buffer. Without that, we would need an
        // extra buffer.
        let i0 = self.exchange.client_kex_init.len();
        debug!("i0 = {:?}", i0);

        let mut kex = KEXES
            .get(&algo.kex)
            .ok_or(crate::Error::UnknownAlgo)?
            .make();

        kex.client_dh(
            &mut self.exchange.client_ephemeral,
            &mut self.exchange.client_kex_init,
        )?;

        #[allow(clippy::indexing_slicing)] // length checked
        write_kex_packet(
            cipher,
            &self.exchange.client_kex_init[i0..],
            write_buffer,
            compression,
        )?;
        self.exchange.client_kex_init.resize(i0);

        debug!("moving to kexdhdone, exchange = {:?}", self.exchange);
        Ok(KexDhDone {
            exchange: self.exchange,
            names: algo,
            kex,
            key: 0,
            session_id: self.session_id,
        })
    }

    pub fn client_write(
        &mut self,
        config: &Config,
        cipher: &mut dyn SealingKey,
        write_buffer: &mut SSHBuffer,
        compression: Option<(&mut Compress, &mut CryptoVec)>,
    ) -> Result<(), crate::Error> {
        self.exchange.client_kex_init.clear();
        negotiation::write_kex(&config.preferred, &mut self.exchange.client_kex_init, None)?;
        self.sent = true;
        write_kex_packet(
            cipher,
            &self.exchange.client_kex_init,
            write_buffer,
            compression,
        )?;
        Ok(())
    }
}

// KEXINIT, KEX_ECDH_INIT and NEWKEYS are SSH packet payloads, too. During
// rekey they use the active compression stream up to and including NEWKEYS.
// Initial key exchange has no active stream and must remain uncompressed.
pub(crate) fn write_kex_packet(
    cipher: &mut dyn SealingKey,
    payload: &[u8],
    write_buffer: &mut SSHBuffer,
    compression: Option<(&mut Compress, &mut CryptoVec)>,
) -> Result<(), crate::Error> {
    if let Some((compress, buffer)) = compression {
        cipher.write(compress.compress(payload, buffer)?, write_buffer);
    } else {
        cipher.write(payload, write_buffer);
    }
    Ok(())
}
