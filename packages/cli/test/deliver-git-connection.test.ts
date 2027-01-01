import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gitEnvironment } from '@temrax/verify';
import {
  classifyPushFailure,
  parsePushOrigin,
  pushConditionally,
  remoteFailure,
  type GitPushRunner,
} from '../src/git-push.ts';
import { gitPath } from './support/world.ts';

const parsed = parsePushOrigin('https://git.example:8443/team/app.git');
assert.equal(parsed.kind, 'push');
const origin = parsed.origin;
const failed = (detail: string) => ({
  exit: 128,
  stdout: '',
  stderr: `fatal: unable to access '${['https:', '//user', ':CANARY', '@'].join('')}other.example/private/': ${detail}\n`,
});
const ca =
  'Temrax does not turn off certificate checks. If your company issued the certificate, use its CA file with git config --global http."https://git.example:8443/".sslCAInfo <file>. A --global setting counts for all your projects on git.example:8443.';
const windows =
  ' On Windows with Schannel, also run git config --global http."https://git.example:8443/".sslBackend openssl.';
const trust = 'Git does not trust the certificate for git.example:8443. ' + ca;
const expired =
  'The certificate for git.example:8443 has expired. Check your clock and the certificate dates.';
const early =
  'The certificate for git.example:8443 is not yet valid. Check your clock and the certificate dates.';
const timeInvalid =
  'The certificate for git.example:8443 has expired or is not yet valid. Check your clock and the certificate dates.';
const name =
  'The certificate does not match git.example:8443. Check the host name in the remote URL.';
const proxy =
  'The proxy requires sign-in to reach git.example:8443 (HTTP 407). Check your proxy credentials in HTTPS_PROXY or ~/.gitconfig.';
const dns =
  'Git could not resolve the host name git.example:8443. Check the remote URL and your DNS settings.';
const network =
  'Cannot reach git.example:8443 over Git. Check your network connection and repository access, then run "temrax deliver" again.';

// Message provenance:
// - Captured directly with git 2.50.1.windows.1 on Windows against a local test HTTPS server or
//   .invalid host:
//     * schannel SEC_E_UNTRUSTED_ROOT (0x80090325)
//     * SSL certificate problem: self-signed certificate
//     * SSL: no alternative certificate subject name matches target ipv4 address '127.0.0.1'
//     * Could not resolve host: <host>
//     * fatal: unable to get password from user
// - Captured directly with OpenSSH_for_Windows_9.5p2 against a .invalid host:
//     * ssh: Could not resolve hostname <host>: <OS error>
// - From memory / tool knowledge (not captured live on this host):
//     * Debian 13 / newer libcurl-GnuTLS: server verification failed: certificate signer not trusted.
//     * Older libcurl-GnuTLS (e.g. Ubuntu 22.04): server certificate verification failed / expiration / activation
//     * Schannel SEC_E_CERT_EXPIRED, SEC_E_WRONG_PRINCIPAL, CERT_TRUST_IS_*
//     * OpenSSL / LibreSSL / SecureTransport variants, libcurl HTTP 407, Linux OpenSSH gai_strerror
//     * Python urllib3 credential-helper TLS output + Git non-interactive sign-in refusal
for (const [detail, message] of [
  // Captured with git 2.50.1.windows.1 (http.sslBackend=schannel).
  [
    'schannel: SEC_E_UNTRUSTED_ROOT (0x80090325) - Die Zertifikatkette wurde von einer nicht vertrauenswürdigen Zertifizierungsstelle ausgestellt.',
    trust + windows,
  ],
  // From memory (Windows Schannel): expired and wrong-host never advise sslCAInfo or sslBackend.
  ['schannel: next InitializeSecurityContext failed: SEC_E_CERT_EXPIRED (0x80090328)', expired],
  ['schannel: CertGetCertificateChain trust error CERT_TRUST_IS_UNTRUSTED_ROOT', trust + windows],
  ['schannel: CertGetCertificateChain trust error CERT_TRUST_IS_PARTIAL_CHAIN', trust + windows],
  ['schannel: CertGetCertificateChain trust error CERT_TRUST_IS_NOT_TIME_VALID', timeInvalid],
  ['schannel: SEC_E_WRONG_PRINCIPAL (0x80090322)', name],
  // Captured with git 2.50.1.windows.1 (http.sslBackend=openssl).
  ['SSL certificate problem: self-signed certificate', trust],
  ["SSL: no alternative certificate subject name matches target ipv4 address '127.0.0.1'", name],
  // From memory (OpenSSL / libcurl).
  ['SSL certificate problem: unable to get local issuer certificate', trust],
  ['SSL certificate problem: self-signed certificate in certificate chain', trust],
  ['SSL certificate problem: certificate has expired', expired],
  ['SSL certificate problem: certificate is not yet valid', early],
  ["SSL: no alternative certificate subject name matches target hostname 'CANARY'", name],
  ["SSL: certificate subject name 'CANARY' does not match target host name 'other.example'", name],
  // From memory (Debian 13 / newer libcurl-GnuTLS): untrusted company CA.
  [
    'server verification failed: certificate signer not trusted. (CAfile: /etc/ssl/certs/ca-certificates.crt CRLfile: none)',
    trust,
  ],
  // From memory (older libcurl-GnuTLS, e.g. Ubuntu 22.04).
  ['server certificate verification failed. CAfile: /private/CANARY CApath: none', trust],
  ['server certificate expiration date has passed.', expired],
  ['server certificate activation date not yet reached.', early],
  ["The certificate owner does not match hostname 'CANARY'", name],
  // From memory (SecureTransport / LibreSSL).
  ['SSL certificate problem: Invalid certificate chain', trust],
  ['SSL certificate problem: certificate is not trusted', trust],
  [
    'LibreSSL: error:14090086:SSL routines:ssl3_get_server_certificate:certificate verify failed',
    trust,
  ],
  // From memory (libcurl HTTP 407 proxy sign-in).
  ['CONNECT tunnel failed, response 407', proxy],
  ['The requested URL returned error: 407', proxy],
  ['Received HTTP code 407 from proxy after CONNECT', proxy],
  // Captured shape with git 2.50.1.windows.1: matching remote host resolves to DNS advice.
  ['Could not resolve host: git.example', dns],
  // From memory (older libcurl DNS format with trailing reason after semicolon).
  ['Could not resolve host: git.example; Unknown error', dns],
  // Unresolved host that is not the remote host stays neutral.
  ['Could not resolve host: CANARY', network],
  ['Could not resolve host: redirect.corp', network],
  // From memory (libcurl non-certificate / proxy DNS errors stay neutral).
  ['Failed to connect to other.example port 407 after 40 ms: Connection refused', network],
  ['SSL connection timeout', network],
  ['Could not resolve proxy: CANARY', network],
  ['error setting certificate file: /private/CANARY', network],
] as const) {
  test('direct Git reports only the configured host for ' + detail, () => {
    const refusal = remoteFailure(origin, failed(detail));
    assert.equal(refusal.code, 'remote_unavailable');
    assert.equal(refusal.message, message);
    assert.doesNotMatch(refusal.message, /CANARY|other\.example|redirect\.corp/u);
  });
}

test('expired certificate and wrong host name never advise setting sslCAInfo or sslBackend', () => {
  for (const detail of [
    'schannel: next InitializeSecurityContext failed: SEC_E_CERT_EXPIRED (0x80090328)',
    'schannel: CertGetCertificateChain trust error CERT_TRUST_IS_NOT_TIME_VALID',
    'schannel: SEC_E_WRONG_PRINCIPAL (0x80090322)',
    'SSL certificate problem: certificate has expired',
    'SSL certificate problem: certificate is not yet valid',
    "SSL: no alternative certificate subject name matches target ipv4 address '127.0.0.1'",
    "SSL: no alternative certificate subject name matches target hostname 'CANARY'",
    'server certificate expiration date has passed.',
  ]) {
    const refusal = remoteFailure(origin, failed(detail));
    assert.equal(refusal.code, 'remote_unavailable');
    assert.doesNotMatch(refusal.message, /sslCAInfo|sslBackend|company issued/iu);
  }
});

test('a repository sign-in failure still asks for Git credentials', () => {
  assert.equal(
    remoteFailure(origin, failed('The requested URL returned error: 401')).code,
    'auth_required',
  );
  // Captured with git 2.50.1.windows.1 when HTTP 401 occurs without an interactive helper.
  assert.equal(
    remoteFailure(origin, {
      exit: 128,
      stdout: '',
      stderr: 'fatal: unable to get password from user\n',
    }).code,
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

test('a credential helper certificate error before Git sign-in failure stays auth_required', () => {
  // From memory (Python urllib3 credential helper + Git non-interactive prompt refusal).
  const result = {
    exit: 128,
    stdout: '',
    stderr:
      '[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed: unable to get local issuer certificate\n' +
      "fatal: could not read Username for 'https://git.example:8443': terminal prompts disabled\n",
  };
  const refusal = remoteFailure(origin, result);
  assert.equal(refusal.code, 'auth_required');
  assert.doesNotMatch(refusal.message, /sslCAInfo|certificate/iu);
});

test('a credential helper certificate error alone does not trigger Git certificate advice', () => {
  const result = {
    exit: 128,
    stdout: '',
    stderr:
      '[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed: unable to get local issuer certificate\n' +
      "fatal: unable to access 'https://git.example:8443/team/app.git/': The requested URL returned error: 500\n",
  };
  const refusal = remoteFailure(origin, result);
  assert.equal(refusal.code, 'remote_unavailable');
  assert.equal(refusal.message, network);
});

test('pushConditionally keeps auth_required when a helper prints a certificate error before Git sign-in failure', async () => {
  const root = mkdtempSync(join(tmpdir(), 'temrax-git-conn-'));
  const repoDir = join(root, 'repo');
  const homeDir = join(root, 'home');
  mkdirSync(homeDir, { recursive: true });
  try {
    const git = gitPath();
    const env = gitEnvironment();
    execFileSync(git, ['init', '-b', 'main', repoDir], { env, stdio: 'ignore' });
    execFileSync(git, ['-C', repoDir, 'config', 'user.name', 'Test'], {
      env,
      stdio: 'ignore',
    });
    execFileSync(git, ['-C', repoDir, 'config', 'user.email', 'test@example.com'], {
      env,
      stdio: 'ignore',
    });
    writeFileSync(join(repoDir, 'a.txt'), 'one\n', 'utf8');
    execFileSync(git, ['-C', repoDir, 'add', 'a.txt'], { env, stdio: 'ignore' });
    execFileSync(git, ['-C', repoDir, 'commit', '-m', 'base'], { env, stdio: 'ignore' });
    const base = execFileSync(git, ['-C', repoDir, 'rev-parse', 'HEAD'], {
      env,
      encoding: 'utf8',
    }).trim();
    writeFileSync(join(repoDir, 'a.txt'), 'two\n', 'utf8');
    execFileSync(git, ['-C', repoDir, 'add', 'a.txt'], { env, stdio: 'ignore' });
    execFileSync(git, ['-C', repoDir, 'commit', '-m', 'head'], { env, stdio: 'ignore' });
    const head = execFileSync(git, ['-C', repoDir, 'rev-parse', 'HEAD'], {
      env,
      encoding: 'utf8',
    }).trim();

    const runner: GitPushRunner = {
      async run() {
        return {
          exit: 128,
          stdout: '',
          stderr:
            '[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed\n' +
            "fatal: could not read Username for 'https://git.example:8443': terminal prompts disabled\n",
        };
      },
    };
    const outcome = await pushConditionally(
      {
        home: homeDir,
        environment: {},
        gitPush: () => runner,
      },
      { repository: repoDir, git },
      origin,
      { target: 'main', base, head },
    );
    assert.deepEqual(outcome, { outcome: 'refused', kind: 'auth_required' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SSH reports DNS failure only when the unresolved host matches the remote host', () => {
  const ssh = parsePushOrigin('git@git.example:team/app.git');
  assert.equal(ssh.kind, 'push');
  // From memory (Linux OpenSSH glibc) and captured shape (OpenSSH_for_Windows_9.5p2).
  for (const stderr of [
    'ssh: Could not resolve hostname git.example: Name or service not known\n',
    'ssh: Could not resolve hostname git.example: Der angegebene Host ist unbekannt.\n',
  ]) {
    const refusal = remoteFailure(ssh.origin, { exit: 128, stdout: '', stderr });
    assert.equal(refusal.code, 'remote_unavailable');
    assert.equal(
      refusal.message,
      'Git could not resolve the host name git.example. Check the remote URL and your DNS settings.',
    );
  }
  // ProxyJump bastion (from memory, OpenSSH): different host stays neutral and is not echoed.
  const jump = remoteFailure(ssh.origin, {
    exit: 128,
    stdout: '',
    stderr: 'ssh: Could not resolve hostname bastion.corp: Name or service not known\n',
  });
  assert.equal(jump.code, 'remote_unavailable');
  assert.equal(
    jump.message,
    'Cannot reach git.example over Git. Check your network connection and repository access, then run "temrax deliver" again.',
  );
  assert.doesNotMatch(jump.message, /bastion\.corp/u);
});

test('repository or host named publickey does not turn DNS or CA failure into auth_required', async () => {
  const pubRepo = parsePushOrigin('https://git.example/team/publickey.git');
  assert.equal(pubRepo.kind, 'push');
  const dnsStderr =
    "fatal: unable to access 'https://git.example/team/publickey.git/': Could not resolve host: git.example\n";
  const caStderr =
    "fatal: unable to access 'https://git.example/team/publickey.git/': server verification failed: certificate signer not trusted.\n";

  const dnsRefusal = remoteFailure(pubRepo.origin, { exit: 128, stdout: '', stderr: dnsStderr });
  assert.equal(dnsRefusal.code, 'remote_unavailable');
  assert.equal(
    dnsRefusal.message,
    'Git could not resolve the host name git.example. Check the remote URL and your DNS settings.',
  );

  const caRefusal = remoteFailure(pubRepo.origin, { exit: 128, stdout: '', stderr: caStderr });
  assert.equal(caRefusal.code, 'remote_unavailable');
  assert.equal(
    caRefusal.message,
    'Git does not trust the certificate for git.example. Temrax does not turn off certificate checks. If your company issued the certificate, use its CA file with git config --global http."https://git.example/".sslCAInfo <file>. A --global setting counts for all your projects on git.example.',
  );

  // Hostname itself containing "publickey" also keeps DNS advice instead of auth_required.
  const pubHost = parsePushOrigin('https://publickey.example/team/publickey.git');
  assert.equal(pubHost.kind, 'push');
  const pubHostDns = remoteFailure(pubHost.origin, {
    exit: 128,
    stdout: '',
    stderr:
      "fatal: unable to access 'https://publickey.example/team/publickey.git/': Could not resolve host: publickey.example\n",
  });
  assert.equal(pubHostDns.code, 'remote_unavailable');
  assert.equal(
    pubHostDns.message,
    'Git could not resolve the host name publickey.example. Check the remote URL and your DNS settings.',
  );

  // Real sign-in failures on publickey.git (HTTPS and SSH) still return auth_required.
  assert.equal(
    remoteFailure(pubRepo.origin, {
      exit: 128,
      stdout: '',
      stderr: "fatal: Authentication failed for 'https://git.example/team/publickey.git/'\n",
    }).code,
    'auth_required',
  );
  const pubSsh = parsePushOrigin('git@git.example:team/publickey.git');
  assert.equal(pubSsh.kind, 'push');
  assert.equal(
    remoteFailure(pubSsh.origin, {
      exit: 128,
      stdout: '',
      stderr: 'git@git.example: Permission denied (publickey).\n',
    }).code,
    'auth_required',
  );

  // Both DNS and CA cases also stay push_failed (with advice) on pushConditionally.
  const root = mkdtempSync(join(tmpdir(), 'temrax-git-pub-'));
  const repoDir = join(root, 'repo');
  const homeDir = join(root, 'home');
  mkdirSync(homeDir, { recursive: true });
  try {
    const git = gitPath();
    const env = gitEnvironment();
    execFileSync(git, ['init', '-b', 'main', repoDir], { env, stdio: 'ignore' });
    execFileSync(git, ['-C', repoDir, 'config', 'user.name', 'Test'], { env, stdio: 'ignore' });
    execFileSync(git, ['-C', repoDir, 'config', 'user.email', 'test@example.com'], {
      env,
      stdio: 'ignore',
    });
    writeFileSync(join(repoDir, 'a.txt'), 'one\n', 'utf8');
    execFileSync(git, ['-C', repoDir, 'add', 'a.txt'], { env, stdio: 'ignore' });
    execFileSync(git, ['-C', repoDir, 'commit', '-m', 'base'], { env, stdio: 'ignore' });
    const base = execFileSync(git, ['-C', repoDir, 'rev-parse', 'HEAD'], {
      env,
      encoding: 'utf8',
    }).trim();
    writeFileSync(join(repoDir, 'a.txt'), 'two\n', 'utf8');
    execFileSync(git, ['-C', repoDir, 'add', 'a.txt'], { env, stdio: 'ignore' });
    execFileSync(git, ['-C', repoDir, 'commit', '-m', 'head'], { env, stdio: 'ignore' });
    const head = execFileSync(git, ['-C', repoDir, 'rev-parse', 'HEAD'], {
      env,
      encoding: 'utf8',
    }).trim();

    for (const [stderr, expectedMessage] of [
      [dnsStderr, dnsRefusal.message],
      [caStderr, caRefusal.message],
    ] as const) {
      const runner: GitPushRunner = {
        async run() {
          return { exit: 128, stdout: '', stderr };
        },
      };
      await assert.rejects(
        pushConditionally(
          { home: homeDir, environment: {}, gitPush: () => runner },
          { repository: repoDir, git },
          pubRepo.origin,
          { target: 'main', base, head },
        ),
        (err: unknown) => {
          const refusal = err as { code?: string; message?: string };
          assert.equal(refusal.code, 'push_failed');
          assert.equal(refusal.message, expectedMessage);
          return true;
        },
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Git fatal or error sign-in line beats stale or protection words from helper stderr on push', () => {
  const helperStale =
    'Traceback (most recent call last):\n' +
    '  File "/opt/non-fast-forward/helper.py", line 12, in <module>\n' +
    '[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed\n' +
    "fatal: could not read Username for 'https://git.example:8443': terminal prompts disabled\n";
  assert.equal(classifyPushFailure(helperStale), 'auth_required');

  const helperRpc401 =
    'Traceback (most recent call last):\n' +
    '  File "/opt/non-fast-forward/helper.py", line 12, in <module>\n' +
    'error: RPC failed; HTTP 401 curl 22 The requested URL returned error: 401\n';
  assert.equal(classifyPushFailure(helperRpc401), 'auth_required');

  const helperProtected =
    'helper: protected branch check skipped after [SSL: CERTIFICATE_VERIFY_FAILED]\n' +
    "fatal: Authentication failed for 'https://git.example:8443/team/app.git/'\n";
  assert.equal(classifyPushFailure(helperProtected), 'auth_required');

  // Host names matching push rejection phrases never become stale_base on transport or SSH auth failures.
  assert.equal(
    classifyPushFailure(
      "fatal: unable to access 'https://non-fast-forward.example/team/app.git/': Could not resolve host: non-fast-forward.example\n",
    ),
    'push_failed',
  );
  assert.equal(
    classifyPushFailure(
      'git@non-fast-forward.example: Permission denied (publickey).\nfatal: Could not read from remote repository.\n',
    ),
    'auth_required',
  );

  // Real rejected pushes keep their stale_base and branch_protected classification.
  assert.equal(
    classifyPushFailure(
      '!\tHEAD:refs/heads/main\t[rejected] (non-fast-forward)\nerror: failed to push some refs\n',
    ),
    'stale_base',
  );
  assert.equal(
    classifyPushFailure(
      'remote: You are not allowed to push to a protected branch.\n!\tHEAD:refs/heads/main\t[remote rejected] (pre-receive hook declined)\n',
    ),
    'branch_protected',
  );
});

test('unresolved host or proxy stops before certificate matching across curl wordings', () => {
  for (const detail of [
    'Could not resolve host: 0x80090325.example',
    'Could not resolve proxy: 0x80090325.corp',
    'Could not resolve proxy: git.example',
    "Couldn't resolve host '0x80090325.example'",
    "Couldn't resolve proxy '0x80090325.corp'",
    "Couldn't resolve proxy name",
    'Failed to connect to 0x80090325.corp port 8080 after 12 ms: Could not connect to server',
    'error setting certificate file: /etc/ssl/0x80090325/ca.pem',
  ]) {
    const refusal = remoteFailure(origin, failed(detail));
    assert.equal(refusal.code, 'remote_unavailable');
    assert.equal(refusal.message, network);
    assert.doesNotMatch(refusal.message, /sslCAInfo|certificate|0x80090325/iu);
  }

  // Older curl host resolution wording for the remote host still produces DNS advice.
  const olderDns = remoteFailure(origin, failed("Couldn't resolve host 'git.example'"));
  assert.equal(olderDns.code, 'remote_unavailable');
  assert.equal(olderDns.message, dns);
});
