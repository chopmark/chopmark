// TLS for Chopmark's MySQL connections (PLAN 6.4; audit M1-3 and M1-10).
//
// The client builds its own rustls configuration here and takes none from
// outside. A configuration exists only as a `VerifiedTls`, whose fields are
// private and whose one constructor is `VerifiedTls::for_check`, so no other
// code can hand the client a configuration that checks less.
//
// VERIFY_CA (this machine only): the server's certificate must chain to a root
//   in the named CA file, and only that file (never the operating system's
//   roots); it must be valid now and meant for server authentication. The host
//   name is not looked at: MySQL's own certificates name none. The chain is
//   checked directly, as src/tls.rs does for Postgres's verify-ca, so no answer
//   about a name can stand in for one about the chain. The roots come from a
//   `FileRoots`, which only a file read can make.
// VERIFY_IDENTITY: rustls's WebPKI check, chain and host name, to the CA file's
//   roots, or to the operating system's when no file is named.
// Both: the handshake's own signatures are verified with the provider's
//   algorithms; TLS 1.3, or TLS 1.2 with the Extended Master Secret (RFC 7627)
//   required; no session resumption (a resumed session skips the certificate
//   check the person was promised); no ALPN; no key log; no early data; no
//   client certificate. The cryptography provider is aws-lc-rs, as for Postgres.

use super::url::{TlsCheck, TlsMode};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::client::{Resumption, WebPkiServerVerifier, verify_server_cert_signed_by_trust_anchor};
use rustls::crypto::{CryptoProvider, verify_tls12_signature, verify_tls13_signature};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::server::ParsedCertificate;
use rustls::{ClientConfig, DigitallySignedStruct, Error, RootCertStore, SignatureScheme};
use std::sync::Arc;

fn provider() -> Arc<CryptoProvider> {
    Arc::new(rustls::crypto::aws_lc_rs::default_provider())
}

mod file_roots {
    use rustls::RootCertStore;
    use rustls::pki_types::CertificateDer;
    use rustls::pki_types::pem::PemObject;

    /// The roots read from one certificate file. Its only constructor reads a file, so
    /// the operating system's authorities can never become one: the chain-only check
    /// (VERIFY_CA) takes only this.
    #[derive(Debug)]
    pub struct FileRoots(RootCertStore);

    impl FileRoots {
        pub fn read(path: &str) -> Result<FileRoots, String> {
            let mut store = RootCertStore::empty();
            let certs =
                CertificateDer::pem_file_iter(path).map_err(|e| format!("Could not read the CA file {path} (ssl-ca): {e}. Chopmark made no connection."))?;
            for cert in certs {
                let cert =
                    cert.map_err(|e| format!("The CA file {path} (ssl-ca) holds something that is not a PEM certificate: {e}. Chopmark made no connection."))?;
                store
                    .add(cert)
                    .map_err(|e| format!("The CA file {path} (ssl-ca) holds a certificate Chopmark cannot use: {e}. Chopmark made no connection."))?;
            }
            if store.is_empty() {
                return Err(format!("The CA file {path} (ssl-ca) holds no certificate. Chopmark made no connection."));
            }
            Ok(FileRoots(store))
        }

        pub fn store(&self) -> &RootCertStore {
            &self.0
        }

        pub fn into_store(self) -> RootCertStore {
            self.0
        }
    }
}
use file_roots::FileRoots;

/// VERIFY_CA: the chain to the file's roots and validity now; the name is never looked at.
#[derive(Debug)]
struct ChainOnly {
    roots: FileRoots,
    provider: Arc<CryptoProvider>,
}

impl ServerCertVerifier for ChainOnly {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        let cert = ParsedCertificate::try_from(end_entity)?;
        verify_server_cert_signed_by_trust_anchor(&cert, self.roots.store(), intermediates, now, self.provider.signature_verification_algorithms.all)?;
        Ok(ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, Error> {
        verify_tls12_signature(message, cert, dss, &self.provider.signature_verification_algorithms)
    }
    fn verify_tls13_signature(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, Error> {
        verify_tls13_signature(message, cert, dss, &self.provider.signature_verification_algorithms)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider.signature_verification_algorithms.supported_schemes()
    }
}

/// The operating system's trusted certificate authorities, for VERIFY_IDENTITY without a
/// CA file only. Certificates that fail to load are left out; none at all is an error.
fn system_roots() -> Result<RootCertStore, String> {
    let mut store = RootCertStore::empty();
    let loaded = rustls_native_certs::load_native_certs();
    let (added, _ignored) = store.add_parsable_certificates(loaded.certs);
    if added == 0 {
        let why = loaded.errors.first().map(|e| format!(" ({e})")).unwrap_or_default();
        return Err(format!(
            "Chopmark found no trusted certificate authorities on this system{why}. Name the server's CA file with ssl-ca=<file>. Chopmark made no connection."
        ));
    }
    Ok(store)
}

/// A TLS configuration the client built itself for one `TlsCheck`. Sealed: its fields are
/// private and `for_check` is its only constructor.
pub struct VerifiedTls {
    config: Arc<ClientConfig>,
    mode: TlsMode,
}

impl std::fmt::Debug for VerifiedTls {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("VerifiedTls").field("mode", &self.mode).finish()
    }
}

impl VerifiedTls {
    /// Builds the configuration, reading the CA file (or the system's roots) now, so a
    /// bad file is said before any connection is made.
    pub fn for_check(check: &TlsCheck) -> Result<VerifiedTls, String> {
        let provider = provider();
        let builder = ClientConfig::builder_with_provider(provider.clone())
            .with_safe_default_protocol_versions()
            .map_err(|e| format!("Chopmark could not set up TLS: {e}"))?;
        let mut config = match (check.mode, check.ca_file.as_deref()) {
            (TlsMode::VerifyCa, None) => {
                return Err("ssl-mode=VERIFY_CA needs ssl-ca, the server's own CA file. Chopmark made no connection.".into());
            }
            (TlsMode::VerifyCa, Some(path)) => {
                let roots = FileRoots::read(path)?;
                builder.dangerous().with_custom_certificate_verifier(Arc::new(ChainOnly { roots, provider })).with_no_client_auth()
            }
            (TlsMode::VerifyIdentity, file) => {
                let roots = match file {
                    Some(path) => FileRoots::read(path)?.into_store(),
                    None => system_roots()?,
                };
                let verifier = WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider)
                    .build()
                    .map_err(|e| format!("Chopmark could not set up certificate checks: {e}"))?;
                builder.with_webpki_verifier(verifier).with_no_client_auth()
            }
        };
        // No ALPN: MySQL uses none.
        config.alpn_protocols = Vec::new();
        // No resumption: each connection checks the certificate in full.
        config.resumption = Resumption::disabled();
        // TLS 1.2 only with the Extended Master Secret.
        config.require_ems = true;
        config.enable_early_data = false;
        config.enable_secret_extraction = false;
        // The key log stays rustls's default, which writes nothing (tested below).
        Ok(VerifiedTls { config: Arc::new(config), mode: check.mode })
    }

    pub fn mode(&self) -> TlsMode {
        self.mode
    }

    /// The rustls configuration, for the connection code beside this file only.
    pub(super) fn config(&self) -> Arc<ClientConfig> {
        self.config.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn authority(dir: &std::path::Path) -> String {
        let cert = dir.join("ca.pem");
        let status = std::process::Command::new("openssl")
            .args(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "2", "-subj", "/CN=Chopmark unit test authority"])
            .args(["-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign", "-keyout"])
            .arg(dir.join("ca.key"))
            .arg("-out")
            .arg(&cert)
            .stderr(std::process::Stdio::null())
            .status()
            .expect("openssl runs");
        assert!(status.success());
        cert.to_string_lossy().into_owned()
    }

    fn check(mode: TlsMode, ca_file: Option<&str>) -> TlsCheck {
        TlsCheck { mode, ca_file: ca_file.map(String::from), host: "127.0.0.1".into() }
    }

    #[test]
    fn the_settings_are_the_strict_ones_for_both_modes() {
        let dir = std::env::temp_dir().join(format!("cm-b2-tls-unit-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let ca = authority(&dir);
        for mode in [TlsMode::VerifyCa, TlsMode::VerifyIdentity] {
            let tls = VerifiedTls::for_check(&check(mode, Some(&ca))).unwrap();
            assert_eq!(tls.mode(), mode);
            let c = tls.config();
            assert!(c.alpn_protocols.is_empty(), "{mode:?}: ALPN");
            assert!(c.require_ems, "{mode:?}: Extended Master Secret not required");
            assert!(!c.enable_early_data && !c.enable_secret_extraction, "{mode:?}");
            for label in ["CLIENT_RANDOM", "CLIENT_HANDSHAKE_TRAFFIC_SECRET", "CLIENT_TRAFFIC_SECRET_0"] {
                assert!(!c.key_log.will_log(label), "{mode:?}: the key log would write {label}");
            }
            // Resumption is off: the store keeps nothing (rustls's NoClientSessionStorage).
            assert!(format!("{:?}", c.resumption).contains("NoClientSessionStorage"), "{mode:?}: {:?}", c.resumption);
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_chain_only_check_takes_roots_from_a_file_only() {
        assert!(VerifiedTls::for_check(&check(TlsMode::VerifyCa, None)).unwrap_err().contains("needs ssl-ca"));
        assert!(FileRoots::read("/no/such/ca.pem").unwrap_err().starts_with("Could not read the CA file"));
        let dir = std::env::temp_dir().join(format!("cm-b2-tls-files-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let empty = dir.join("empty.pem");
        std::fs::write(&empty, "").unwrap();
        assert!(FileRoots::read(empty.to_str().unwrap()).unwrap_err().contains("holds no certificate"));
        let junk = dir.join("junk.pem");
        std::fs::write(&junk, "-----BEGIN CERTIFICATE-----\nnot base64 at all\n-----END CERTIFICATE-----\n").unwrap();
        assert!(FileRoots::read(junk.to_str().unwrap()).is_err());
        assert_eq!(FileRoots::read(&authority(&dir)).unwrap().store().len(), 1);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
