// Encrypted connections to Postgres (design sections 15.2, 16.1 and 20).
//
// rustls does the TLS, with its default cryptography provider (aws-lc-rs).
// The root certificate file is the one named by sslrootcert, else the
// per-user file ~/.postgresql/root.crt when it exists, as PostgreSQL's own
// client uses it. The trusted certificate authorities are that file's, and
// only that file's. The operating system's are used only by verify-full, and
// only when sslrootcert=system or there is no root file; errors while loading
// them are reported (once per run), not ignored.
//
// The modes, as Postgres documents them:
//   require      encrypt; check no certificate, unless there is a root file,
//                in which case it behaves as verify-ca;
//   verify-ca    encrypt; the certificate must chain to a root in the root
//                file and be valid now. Without a root file it is refused
//                before any connection is made: the check ignores the host
//                name, so the operating system's authorities would accept a
//                certificate anyone can get for a site of their own (section
//                20, item 1). Chopmark checks the chain itself and never asks a
//                library to check the host name, so no answer about the name
//                can stand in for one about the chain (section 16.1). The
//                chain-only check takes only roots read from a file
//                (FileRoots), so it cannot be given the operating system's;
//   verify-full  encrypt; the certificate must chain to a trusted root (the
//                file's, or else the operating system's) and name the host.
//   prefer       (loopback only) encrypt if the server agrees; check nothing.
// Whatever the mode, the handshake's own signatures are always verified.

use crate::pg::SslMode;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::client::{WebPkiServerVerifier, verify_server_cert_signed_by_trust_anchor};
use rustls::crypto::{CryptoProvider, verify_tls12_signature, verify_tls13_signature};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::server::ParsedCertificate;
use rustls::{CertificateError, ClientConfig, DigitallySignedStruct, Error, RootCertStore, SignatureScheme};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

/// The value of sslrootcert that means "the operating system's roots" (as in Postgres 16).
pub const SYSTEM_ROOTS: &str = "system";

fn provider() -> Arc<CryptoProvider> {
    Arc::new(rustls::crypto::aws_lc_rs::default_provider())
}

/// The per-user root certificate file PostgreSQL's own client reads when
/// sslrootcert is not given: ~/.postgresql/root.crt (on Windows,
/// %APPDATA%\postgresql\root.crt). Some only when the file exists.
pub fn default_root_file() -> Option<PathBuf> {
    #[cfg(windows)]
    let path = std::env::var_os("APPDATA").map(|d| PathBuf::from(d).join("postgresql").join("root.crt"));
    #[cfg(not(windows))]
    let path = std::env::var_os("HOME").filter(|h| !h.is_empty()).map(|h| PathBuf::from(h).join(".postgresql").join("root.crt"));
    path.filter(|p| p.is_file())
}

/// The root certificate file or setting a connection uses: sslrootcert as
/// given, else the per-user file when it exists.
pub fn effective_root(root_cert: Option<&str>) -> Option<String> {
    match root_cert {
        Some(r) => Some(r.to_string()),
        None => default_root_file().map(|p| p.to_string_lossy().into_owned()),
    }
}

static ROOT_WARNING_GIVEN: AtomicBool = AtomicBool::new(false);

/// Says, once per run, that loading the operating system's roots went partly wrong.
fn report_root_errors(errors: &[rustls_native_certs::Error], loaded: usize) {
    if errors.is_empty() || ROOT_WARNING_GIVEN.swap(true, Ordering::SeqCst) {
        return;
    }
    let listed: Vec<String> = errors.iter().take(5).map(|e| e.to_string()).collect();
    // The errors can name files: they are made visible like any text (design section 25).
    crate::term::Printer::err().error(&format!(
        "Warning: while loading the operating system's trusted certificate authorities: {}{}. The {loaded} that loaded are used; a certificate that chains only to one that did not load will be refused. Name the server's root with sslrootcert=<file> to depend on one file only.",
        listed.join("; "),
        if errors.len() > 5 { format!(" (and {} more)", errors.len() - 5) } else { String::new() }
    ));
}

/// The operating system's trusted certificate authorities. Used only by
/// verify-full, which also checks the host name; never by the chain-only check.
fn system_roots() -> Result<RootCertStore, String> {
    let mut store = RootCertStore::empty();
    let loaded = rustls_native_certs::load_native_certs();
    let (added, _ignored) = store.add_parsable_certificates(loaded.certs);
    if added == 0 {
        let why = loaded.errors.first().map(|e| format!(" ({e})")).unwrap_or_default();
        return Err(format!(
            "Chopmark found no trusted certificate authorities on this system{why}. Name the server's root certificate with sslrootcert=<file> in the connection string."
        ));
    }
    report_root_errors(&loaded.errors, added);
    Ok(store)
}

mod file_roots {
    use super::SYSTEM_ROOTS;
    use rustls::RootCertStore;
    use rustls::pki_types::CertificateDer;
    use rustls::pki_types::pem::PemObject;

    /// The roots read from one certificate file. Its only constructor reads a
    /// file, so the operating system's authorities can never become one: the
    /// chain-only check (verify-ca, and require with a root file) takes only this.
    #[derive(Debug)]
    pub struct FileRoots(RootCertStore);

    impl FileRoots {
        pub fn read(path: &str) -> Result<FileRoots, String> {
            if path == SYSTEM_ROOTS {
                return Err("sslrootcert=system names the operating system's certificate authorities, not a file; only sslmode=verify-full can use them.".into());
            }
            let mut store = RootCertStore::empty();
            let certs = CertificateDer::pem_file_iter(path).map_err(|e| format!("Could not read the root certificate file {path}: {e}"))?;
            for cert in certs {
                let cert = cert.map_err(|e| format!("The root certificate file {path} holds something that is not a PEM certificate: {e}"))?;
                store.add(cert).map_err(|e| format!("The root certificate file {path} holds a certificate Chopmark cannot use: {e}"))?;
            }
            if store.is_empty() {
                return Err(format!("The root certificate file {path} holds no certificate."));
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

/// verify-ca (and require with a root file): the certificate must chain to a
/// root from the file and be valid now; the host name is never looked at.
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
        // The chain, the validity period and the server-authentication use, checked
        // directly: no host name check is made, so none can be mistaken for this one.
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

/// Accepts any certificate (require and prefer without a root), but still verifies the handshake signatures.
#[derive(Debug)]
struct AnyCertificate(Arc<CryptoProvider>);

impl ServerCertVerifier for AnyCertificate {
    fn verify_server_cert(
        &self,
        _: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        _: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        Ok(ServerCertVerified::assertion())
    }
    fn verify_tls12_signature(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, Error> {
        verify_tls12_signature(message, cert, dss, &self.0.signature_verification_algorithms)
    }
    fn verify_tls13_signature(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, Error> {
        verify_tls13_signature(message, cert, dss, &self.0.signature_verification_algorithms)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

/// A TLS client configuration, and whether it verifies the server's certificate
/// (verify-ca or verify-full, or require with a root file).
pub struct Tls {
    pub config: Arc<ClientConfig>,
    pub verified: bool,
}

/// The client configuration for a mode that encrypts. Called before any
/// network connection is made, so a refusal here means nothing was sent.
pub fn client_config(mode: SslMode, root_cert: Option<&str>, sni: bool) -> Result<Tls, String> {
    config_for(mode, effective_root(root_cert).as_deref(), sni)
}

/// The per-user root certificate file, as messages name it.
#[cfg(windows)]
const PER_USER_ROOT: &str = "%APPDATA%\\postgresql\\root.crt";
#[cfg(not(windows))]
const PER_USER_ROOT: &str = "~/.postgresql/root.crt";

/// What a mode checks of the server's certificate, and against which roots.
enum Check {
    ChainAndName(RootCertStore),
    Chain(FileRoots),
    Nothing,
}

/// As `client_config`, with the root already chosen: sslrootcert as given,
/// else the per-user file; None when there is neither.
fn config_for(mode: SslMode, root: Option<&str>, sni: bool) -> Result<Tls, String> {
    let root_file = root.filter(|r| *r != SYSTEM_ROOTS);
    // With a root file, require checks the chain, as Postgres does.
    let mode = if mode == SslMode::Require && root_file.is_some() { SslMode::VerifyCa } else { mode };
    // Design section 20, item 1: verify-ca checks the chain and not the name, so it
    // needs roots the person chose. Decided, and refused, before anything is sent.
    let check = match (mode, root_file) {
        (SslMode::Disable, _) => return Err("sslmode=disable does not encrypt.".into()),
        (SslMode::VerifyCa, None) => {
            return Err(format!(
                "sslmode=verify-ca needs a root certificate file, and none is given (no sslrootcert, and no {PER_USER_ROOT}). verify-ca checks who issued the server's certificate but not the host name in it, so with the operating system's certificate authorities it would accept a certificate anyone can get for a site of their own. Chopmark made no connection. Name the server's root certificate with sslrootcert=<file>, or use sslmode=verify-full."
            ));
        }
        // The chain, from the file's roots only (require with a file arrives here too).
        (SslMode::VerifyCa, Some(path)) => Check::Chain(FileRoots::read(path)?),
        // The chain and the name: from the file's roots, or else (sslrootcert=system,
        // or no file) from the operating system's.
        (SslMode::VerifyFull, Some(path)) => Check::ChainAndName(FileRoots::read(path)?.into_store()),
        (SslMode::VerifyFull, None) => Check::ChainAndName(system_roots()?),
        (SslMode::Require | SslMode::Prefer, _) => Check::Nothing,
    };
    let verified = !matches!(check, Check::Nothing);
    let provider = provider();
    let builder = ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()
        .map_err(|e| format!("Chopmark could not set up TLS: {e}"))?;
    let mut config = match check {
        Check::ChainAndName(roots) => {
            let verifier = WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider)
                .build()
                .map_err(|e| format!("Chopmark could not set up certificate checks: {e}"))?;
            builder.with_webpki_verifier(verifier).with_no_client_auth()
        }
        Check::Chain(roots) => builder.dangerous().with_custom_certificate_verifier(Arc::new(ChainOnly { roots, provider })).with_no_client_auth(),
        Check::Nothing => builder.dangerous().with_custom_certificate_verifier(Arc::new(AnyCertificate(provider))).with_no_client_auth(),
    };
    // Postgres 17 servers accept this name for the protocol; older ones ignore it.
    config.alpn_protocols = vec![b"postgresql".to_vec()];
    // sslsni=0: no host name in the handshake (an IP address is never sent anyway).
    config.enable_sni = sni;
    Ok(Tls { config: Arc::new(config), verified })
}

/// A plain sentence for a failed handshake.
pub fn handshake_error(host: &str, port: u16, error: &std::io::Error) -> String {
    let inner = error.get_ref().and_then(|e| e.downcast_ref::<Error>());
    match inner {
        Some(Error::InvalidCertificate(CertificateError::UnknownIssuer)) => format!(
            "The certificate of the server at {host}:{port} was not issued by a certificate authority Chopmark trusts for this connection: one in the root certificate file (named by sslrootcert, or {PER_USER_ROOT}), or, for sslmode=verify-full with no root file, one the operating system trusts. Chopmark did not log in."
        ),
        Some(Error::InvalidCertificate(CertificateError::NotValidForName | CertificateError::NotValidForNameContext { .. })) => format!(
            "The certificate of the server at {host}:{port} is not valid for the host name {host}. Chopmark did not log in. Connect with the name the certificate gives, or use sslmode=verify-ca to check only who issued it."
        ),
        Some(Error::InvalidCertificate(CertificateError::Expired | CertificateError::ExpiredContext { .. })) => {
            format!("The certificate of the server at {host}:{port} has expired. Chopmark did not log in.")
        }
        Some(Error::InvalidCertificate(CertificateError::NotValidYet | CertificateError::NotValidYetContext { .. })) => {
            format!("The certificate of the server at {host}:{port} is not valid yet. Chopmark did not log in.")
        }
        Some(e) => format!("The encrypted connection to {host}:{port} could not be set up: {e}. Chopmark did not log in."),
        None => format!("The encrypted connection to {host}:{port} could not be set up: {error}. Chopmark did not log in."),
    }
}

/// The name the certificate must carry: a DNS name or an IP address.
pub fn server_name(host: &str) -> Result<ServerName<'static>, String> {
    ServerName::try_from(host.to_string()).map_err(|_| format!("{host:?} is not a host name or address that a certificate can name."))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    /// A throwaway certificate authority, made with openssl in `dir`.
    fn authority(dir: &Path) -> String {
        let key = dir.join("ca.key");
        let cert = dir.join("ca.crt");
        let status = std::process::Command::new("openssl")
            .args(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "2", "-subj", "/CN=Chopmark unit test authority"])
            .args(["-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign", "-keyout"])
            .arg(&key)
            .arg("-out")
            .arg(&cert)
            .stderr(std::process::Stdio::null())
            .status()
            .expect("openssl runs");
        assert!(status.success());
        cert.to_string_lossy().into_owned()
    }

    #[test]
    fn verify_ca_without_a_root_file_is_refused() {
        // No sslrootcert and no per-user file: refused, saying what to do instead.
        let refused = config_for(SslMode::VerifyCa, None, true).err().expect("verify-ca with no root file was accepted");
        assert!(refused.starts_with("sslmode=verify-ca needs a root certificate file"), "{refused}");
        assert!(refused.contains("sslrootcert=<file>") && refused.contains("sslmode=verify-full"), "{refused}");
        // sslrootcert=system is not a file: the same.
        let system = config_for(SslMode::VerifyCa, Some(SYSTEM_ROOTS), true).err().expect("verify-ca with the system's roots was accepted");
        assert!(system.starts_with("sslmode=verify-ca needs a root certificate file"), "{system}");
        // Through the public entry point, when this machine has no per-user file.
        if default_root_file().is_none() {
            assert!(client_config(SslMode::VerifyCa, None, true).is_err());
        }
    }

    #[test]
    fn the_chain_only_check_takes_roots_from_a_file_only() {
        // FileRoots is the only thing ChainOnly takes, and it is made only by reading a file:
        // the name of the system's roots is refused, as is a missing file.
        assert!(FileRoots::read(SYSTEM_ROOTS).unwrap_err().contains("not a file"));
        assert!(FileRoots::read("/no/such/root.crt").unwrap_err().starts_with("Could not read the root certificate file"));
        let dir = std::env::temp_dir().join(format!("chopmark-tls-unit-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let ca = authority(&dir);
        let roots = FileRoots::read(&ca).unwrap();
        assert_eq!(roots.store().len(), 1);
        // verify-ca, and require upgraded by a root file, check the chain and count as verified.
        assert!(config_for(SslMode::VerifyCa, Some(&ca), true).unwrap().verified);
        assert!(config_for(SslMode::Require, Some(&ca), true).unwrap().verified);
        // require without a root file checks nothing and is not verified; it does not need one.
        assert!(!config_for(SslMode::Require, None, true).unwrap().verified);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
