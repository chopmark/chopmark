// Throwaway certificates for the encryption tests, made with openssl (3.4 or
// later, for the expired certificate). Everything is written into the given
// folder and removed with it.
//
//   ca.crt / ca.key                 a certificate authority the tests trust
//   other-ca.crt                    one they do not
//   server.crt / server.key         DNS:localhost, issued by ca, valid now
//   expired.crt / expired.key       DNS:localhost, issued by ca, expired in 2020
//   untrusted.crt / untrusted.key   DNS:localhost, issued by other-ca, valid now

import { execFileSync } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function openssl(args: string[]): void {
  execFileSync('openssl', args, { stdio: 'pipe' });
}

export interface Certificates {
  dir: string;
  ca: string;
  otherCa: string;
  server: { cert: string; key: string };
  expired: { cert: string; key: string };
  untrusted: { cert: string; key: string };
}

export function makeCertificates(dir: string): Certificates {
  const ca = (name: string, subject: string) =>
    openssl([
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
      '-keyout', join(dir, `${name}.key`), '-out', join(dir, `${name}.crt`), '-days', '2', '-subj', subject,
      '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
    ]);
  ca('ca', '/CN=Chopmark test authority');
  ca('other-ca', '/CN=Some other authority');
  writeFileSync(join(dir, 'server.ext'), 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost\n');
  const leaf = (name: string, issuer: string, validity: string[]) => {
    openssl(['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', join(dir, `${name}.key`), '-out', join(dir, `${name}.csr`), '-subj', '/CN=localhost']);
    openssl([
      'x509', '-req', '-in', join(dir, `${name}.csr`), '-CA', join(dir, `${issuer}.crt`), '-CAkey', join(dir, `${issuer}.key`), '-CAcreateserial',
      '-out', join(dir, `${name}.crt`), ...validity, '-extfile', join(dir, 'server.ext'),
    ]);
    chmodSync(join(dir, `${name}.key`), 0o600);
  };
  leaf('server', 'ca', ['-days', '2']);
  leaf('expired', 'ca', ['-not_before', '20200101000000Z', '-not_after', '20200102000000Z']);
  leaf('untrusted', 'other-ca', ['-days', '2']);
  const pair = (name: string) => ({ cert: join(dir, `${name}.crt`), key: join(dir, `${name}.key`) });
  return { dir, ca: join(dir, 'ca.crt'), otherCa: join(dir, 'other-ca.crt'), server: pair('server'), expired: pair('expired'), untrusted: pair('untrusted') };
}

/**
 * Another server certificate issued by the test authority, for the given names
 * (an openssl subjectAltName value, such as "IP:192.0.2.1"): for a server that is
 * not on this machine, whose address the certificate must name.
 */
export function issueServerCertificate(certs: Certificates, name: string, subjectAltName: string): { cert: string; key: string } {
  const dir = certs.dir;
  writeFileSync(join(dir, `${name}.ext`), `basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=${subjectAltName}\n`);
  openssl(['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', join(dir, `${name}.key`), '-out', join(dir, `${name}.csr`), '-subj', `/CN=${name}`]);
  openssl([
    'x509', '-req', '-in', join(dir, `${name}.csr`), '-CA', join(dir, 'ca.crt'), '-CAkey', join(dir, 'ca.key'), '-CAcreateserial',
    '-out', join(dir, `${name}.crt`), '-days', '2', '-extfile', join(dir, `${name}.ext`),
  ]);
  chmodSync(join(dir, `${name}.key`), 0o600);
  return { cert: join(dir, `${name}.crt`), key: join(dir, `${name}.key`) };
}
