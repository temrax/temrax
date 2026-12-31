import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePushOrigin, remoteFailure } from '../src/git-push.ts';

const parsed = parsePushOrigin('https://git.example:8443/team/app.git');
assert.equal(parsed.kind, 'push');
const origin = parsed.origin;
const failed = (detail: string) => ({
  exit: 128,
  stdout: '',
  stderr: `fatal: unable to access '${['https:', '//user', ':CANARY', '@'].join('')}other.example/private/': ${detail}\n`,
});
const ca =
  'Temrax does not turn off certificate checks. If your company issued the certificate, use its CA file with git config --global http."https://git.example:8443/".sslCAInfo <file>.';
const windows =
  ' On Windows with Schannel, also run git config --global http."https://git.example:8443/".sslBackend openssl.';
const trust = 'Git does not trust the certificate for git.example:8443. ' + ca;
const expired =
  'The certificate for git.example:8443 has expired. Check your clock and the certificate dates. ' +
  ca;
const early =
  'The certificate for git.example:8443 is not yet valid. Check your clock and the certificate dates. ' +
  ca;
const name =
  'The certificate does not match git.example:8443. Check the host name in the remote URL. ' + ca;
const proxy =
  'The proxy requires sign-in to reach git.example:8443 (HTTP 407). Check your proxy credentials in HTTPS_PROXY or ~/.gitconfig.';
const network =
  'Cannot reach git.example:8443 over Git. Check your network connection and repository access, then run "temrax deliver" again.';

for (const [detail, message] of [
  [
    'schannel: SEC_E_UNTRUSTED_ROOT (0x80090325) - Die Zertifikatkette wurde von einer nicht vertrauenswürdigen Zertifizierungsstelle ausgestellt.',
    trust + windows,
  ],
  [
    'schannel: next InitializeSecurityContext failed: SEC_E_CERT_EXPIRED (0x80090328)',
    expired + windows,
  ],
  ['schannel: CertGetCertificateChain trust error CERT_TRUST_IS_UNTRUSTED_ROOT', trust + windows],
  ['schannel: CertGetCertificateChain trust error CERT_TRUST_IS_PARTIAL_CHAIN', trust + windows],
  [
    'schannel: CertGetCertificateChain trust error CERT_TRUST_IS_NOT_TIME_VALID',
    'The certificate for git.example:8443 has expired or is not yet valid. Check your clock and the certificate dates. ' +
      ca +
      windows,
  ],
  ['schannel: SEC_E_WRONG_PRINCIPAL (0x80090322)', name + windows],
  ['SSL certificate problem: unable to get local issuer certificate', trust],
  ['SSL certificate problem: self-signed certificate in certificate chain', trust],
  ['SSL certificate problem: certificate has expired', expired],
  ['SSL certificate problem: certificate is not yet valid', early],
  ["SSL: no alternative certificate subject name matches target hostname 'CANARY'", name],
  ["SSL: certificate subject name 'CANARY' does not match target host name 'other.example'", name],
  ['server certificate verification failed. CAfile: /private/CANARY CApath: none', trust],
  ['server certificate expiration date has passed.', expired],
  ['server certificate activation date not yet reached.', early],
  ['SSL certificate problem: Invalid certificate chain', trust],
  ['SSL certificate problem: certificate is not trusted', trust],
  [
    'LibreSSL: error:14090086:SSL routines:ssl3_get_server_certificate:certificate verify failed',
    trust,
  ],
  ['CONNECT tunnel failed, response 407', proxy],
  ['The requested URL returned error: 407', proxy],
  ['Received HTTP code 407 from proxy after CONNECT', proxy],
  [
    'Could not resolve host: CANARY',
    'Git could not resolve the host name git.example:8443. Check the remote URL and your DNS settings.',
  ],
  ['Failed to connect to other.example port 407 after 40 ms: Connection refused', network],
  ['SSL connection timeout', network],
  ['Could not resolve proxy: CANARY', network],
  ['error setting certificate file: /private/CANARY', network],
] as const) {
  test('direct Git reports only the configured host for ' + detail, () => {
    const refusal = remoteFailure(origin, failed(detail));
    assert.equal(refusal.code, 'remote_unavailable');
    assert.equal(refusal.message, message);
  });
}

test('a repository sign-in failure still asks for Git credentials', () => {
  assert.equal(
    remoteFailure(origin, failed('The requested URL returned error: 401')).code,
    'auth_required',
  );
});

test('a remote message about certificates cannot override Git authentication failure', () => {
  const result = {
    exit: 128,
    stdout: '',
    stderr: 'remote: certificate verify failed\nfatal: Authentication failed',
  };
  assert.equal(remoteFailure(origin, result).code, 'auth_required');
});

test('SSH reports DNS failure without echoing the SSH user or suggesting HTTPS settings', () => {
  const ssh = parsePushOrigin('git@git.example:team/app.git');
  assert.equal(ssh.kind, 'push');
  const result = {
    exit: 128,
    stdout: '',
    stderr: 'ssh: Could not resolve hostname CANARY: Name or service not known',
  };
  assert.equal(
    remoteFailure(ssh.origin, result).message,
    'Git could not resolve the host name git.example. Check the remote URL and your DNS settings.',
  );
});
