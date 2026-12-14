import { X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer as createTCPServer, isIP } from 'node:net';
import { createServer as createTLSServer } from 'node:tls';

export async function stratumTLS(config = process.env) {
  const certFile = config.ELP_STRATUM_TLS_CERT_FILE?.trim();
  const keyFile = config.ELP_STRATUM_TLS_KEY_FILE?.trim();
  if (!certFile && !keyFile) return null;
  if (!certFile || !keyFile) throw Error('Set both Stratum TLS certificate and key files');
  const [cert, key] = await Promise.all([readFile(certFile), readFile(keyFile)]);
  return { cert, key };
}

export function stratumServer(host, tls, handleConnection) {
  const loopback = host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));
  if (!tls && !loopback) throw Error('Stratum requires TLS when listening beyond loopback');
  if (!tls) return { server: createTCPServer(handleConnection), fingerprint: null };
  const certificate = new X509Certificate(tls.cert);
  const now = Date.now();
  if (now < Date.parse(certificate.validFrom) || now >= Date.parse(certificate.validTo))
    throw Error('Stratum TLS certificate is outside its validity window');
  const fingerprint = certificate.fingerprint256.replaceAll(':', '').toLowerCase();
  const server = createTLSServer({ ...tls, minVersion: 'TLSv1.2', handshakeTimeout: 5000 }, handleConnection);
  server.on('tlsClientError', (_, socket) => socket.destroy());
  return { server, fingerprint };
}
