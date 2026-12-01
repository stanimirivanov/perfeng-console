import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import type { IncomingHttpHeaders } from 'node:http';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '@playwright/test';
import { serverSources } from '#perfeng/harness/product-release';

const temporary = mkdtempSync(join(tmpdir(), 'perfeng-console-isolation-'));
const source = join(temporary, 'source');
const installed = join(temporary, 'installed');
// Keep build-time transitive imports explicit too; do not copy the verifier to hide a missing input.
const inputs = [
  '.node-version',
  'LICENSE',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.paths.json',
  'angular.json',
  'nx.json',
  'tsconfig.base.json',
  'Makefile',
  'apps/console',
  'harness/imports.ts',
  'harness/diagnostics.ts',
  'harness/assets.ts',
  'harness/workspace.ts',
  'harness/angular-features.ts',
  'harness/boundaries.ts',
  'harness/product-release.ts',
  'scripts/package-console.ts',
  ...serverSources,
];

/** Exercise the installed named entry with only mounted-style files and exact environment settings. */
async function checkNamed(entry: string, cert: string, key: string) {
  const runtime = mkdtempSync(join(homedir(), '.perfeng-console-named-isolation-'));
  try {
    const tlsCert = join(runtime, 'listener.pem');
    const tlsKey = join(runtime, 'listener-key.pem');
    cpSync(cert, tlsCert);
    cpSync(key, tlsKey);
    chmodSync(tlsCert, 0o400);
    chmodSync(tlsKey, 0o400);
    const loginKey = join(runtime, 'login.pem');
    const delegateKey = join(runtime, 'delegate.pem');
    for (const path of [loginKey, delegateKey]) {
      const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      writeFileSync(path, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o400 });
    }

    const reservation = createServer();
    reservation.listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const address = reservation.address();
    assert.ok(address && typeof address === 'object');
    await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
    const origin = 'https://127.0.0.1:' + address.port;
    const issuer = 'https://localhost:1/realms/perfeng';
    const child = spawn(process.execPath, [entry, tlsCert, tlsKey, String(address.port)], {
      cwd: temporary,
      env: {
        PERFENG_CONSOLE_PROFILE: 'named',
        PERFENG_CONSOLE_ORIGIN: origin,
        PERFENG_ISSUER: issuer,
        PERFENG_ISSUER_CA_FILE: tlsCert,
        PERFENG_LOGIN_KEY_FILE: loginKey,
        PERFENG_DELEGATE_KEY_FILE: delegateKey,
        PERFENG_UPSTREAM_ORIGIN: 'https://127.0.0.1:1',
        PERFENG_UPSTREAM_CA_FILE: tlsCert,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const exited = once(child, 'exit');
    try {
      let output = '';
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Installed named console did not start')), 5000);
        child.once('exit', () => { clearTimeout(timer); reject(new Error('Installed named console exited before startup')); });
        child.once('error', error => { clearTimeout(timer); reject(error); });
        child.stderr.setEncoding('utf8').on('data', chunk => {
          output = (output + chunk).slice(-4096);
          if (!output.includes('Console URL ' + origin + '\n')) return;
          clearTimeout(timer);
          resolve();
        });
      });
      const ca = readFileSync(tlsCert);
      function call(path: string, method: 'GET' | 'POST', headers: IncomingHttpHeaders) {
        return new Promise<{
          status: number | undefined;
          body: string;
          headers: IncomingHttpHeaders;
        }>((resolve, reject) => {
          const req = request(origin + path, { ca, method, headers, timeout: 3000 }, res => {
            let body = '';
            res.setEncoding('utf8').on('data', chunk => { body += chunk; });
            res.once('error', reject);
            res.once('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
          });
          req.once('error', reject);
          req.once('timeout', () => req.destroy(new Error('Installed named console TLS probe timed out')));
          req.end();
        });
      }
      const session = await call('/console/api/session', 'GET', { 'X-Perfeng-CSRF': 'read' });
      assert.equal(session.status, 200);
      assert.deepEqual(JSON.parse(session.body), { named: true });
      assert.equal(session.headers['cache-control'], 'no-store');
      const initiation = { Origin: origin, 'X-Perfeng-CSRF': 'login' };
      assert.equal((await call('/console/api/session/pair', 'POST', initiation)).status, 404);
      const start = await call('/console/auth/start', 'POST', initiation);
      assert.equal(start.status, 200);
      const authorization = new URL(JSON.parse(start.body).authorizationUrl);
      assert.equal(authorization.origin + authorization.pathname, issuer + '/protocol/openid-connect/auth');
      assert.equal(authorization.searchParams.get('redirect_uri'), origin + '/console/auth/callback');
      assert.ok(start.headers['set-cookie']?.some(cookie => /\bSameSite=Lax\b/.test(cookie)));
      assert.ok(!output.includes('Pairing code'));
    } finally {
      child.kill('SIGTERM');
      await exited;
    }
    const [code, signal] = await exited;
    assert.equal(signal, null);
    assert.equal(code, 0);
  } finally { rmSync(runtime, { recursive: true, force: true }); }
}

try {
  for (const path of inputs) cpSync(path, join(source, path), { recursive: true });
  const run = (cmd: string, args: string[]) => execFileSync(cmd, args, { cwd: source, stdio: 'inherit' });
  run('make', ['bootstrap']);
  run('make', ['console-release']);

  const { version } = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
  mkdirSync(installed);
  execFileSync('tar', ['-xzf', join(source, 'dist/releases', 'perfeng-console-' + version + '.tar.gz'), '-C', installed]);
  const release = JSON.parse(readFileSync(join(installed, 'release.json'), 'utf8'));
  if (release.name !== '@perfeng/console' || release.version !== version || release.node !== process.versions.node ||
      release.entry !== 'tools/serve-console.mjs') throw new Error('Invalid installed release identity');

  const cert = join(temporary, 'certificate.pem');
  const key = join(temporary, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1','-subj', '/CN=loopback-test', '-addext', 'subjectAltName=IP:127.0.0.1', '-out', cert, '-keyout', key],{ stdio: 'ignore' });
  // Use a separate working directory and an empty environment to expose ambient runtime dependencies.
  const child = spawn(process.execPath, [join(installed, release.entry), cert, key, '0'], {
    cwd: temporary,
    env: {},
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const exited = once(child, 'exit');
  try {
    const ready = await new Promise<{
      origin: string;
      code: string;
    }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Installed console did not start')), 5000);
      child.once('exit', () => { clearTimeout(timer); reject(new Error('Installed console exited before startup')); });
      child.once('error', error => { clearTimeout(timer); reject(error); });
      let output = '';
      child.stderr.setEncoding('utf8').on('data', chunk => {
        output += chunk;
        const match = /Console URL (https:\/\/127\.0\.0\.1:\d+)\nPairing code ([A-Za-z0-9_-]{43})\n/.exec(output);
        if (!match) return;
        clearTimeout(timer);
        resolve({ origin: match[1]!, code: match[2]! });
      });
    });
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ ignoreHTTPSErrors: true });
      const foreign: string[] = [];
      page.on('request', request => {
        if (new URL(request.url()).origin !== ready.origin) foreign.push(request.url());
      });
      await page.goto(ready.origin);
      await page.getByRole('heading', { name: 'Pair local console' }).waitFor();
      await page.getByLabel('Pairing code').fill(ready.code);
      await page.getByLabel('Pairing code').press('Enter');
      await page.getByRole('heading', { name: 'Perfeng Console' }).waitFor();
      if (foreign.length) throw new Error('Installed console requested a foreign origin');
    } finally { await browser.close(); }
  } finally {
    child.kill();
    await exited;
  }
  await checkNamed(join(installed, release.entry), cert, key);
  console.log('Verified clean build, archive install, Chromium pairing and named TLS profile for ' + release.name + '@' + version);
} finally { rmSync(temporary, { recursive: true, force: true }); }
