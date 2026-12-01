import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import type { Server } from 'node:https';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { startNamedConsole } from '#perfeng/server';

const fixture = (name: string) => readFileSync('tests/fixtures/report-evidence/' + name);
const comparison = JSON.parse(fixture('comparison-cases.json').toString());
const registered = { ...comparison.evidence.report, kind: 'normalized' };
const original = fixture('original-report.json');
const runId = registered.runId;
const providerRun = '/v1/runs/' + runId;
const providerContent = providerRun + '/artifacts/' + registered.id + '/content';
const consoleContent = '/console/api/runs/' + runId + '/artifacts/' + registered.id + '/original-report';
const completed = JSON.parse(readFileSync('vendor/perfeng-contracts/api/run-management/v1/examples/completed.json', 'utf8'));

function close(server: Server) {
  server.closeAllConnections();
  return new Promise<void>(resolve => { server.close(() => resolve()); });
}

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture address');
  return address.port;
}

test('named Run link signs in and downloads only an authorized original report', async ({ browser }) => {
  const directory = mkdtempSync(join(homedir(), '.perfeng-named-browser-'));
  const cleanup: (() => Promise<void>)[] = [];
  try {
    const certFile = join(directory, 'ca.pem');
    const keyFile = join(directory, 'tls.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1','-subj', '/CN=fixture', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost', '-out', certFile, '-keyout', keyFile], { stdio: 'ignore' });
    const tls = { cert: readFileSync(certFile), key: readFileSync(keyFile) };
    chmodSync(certFile, 0o600);
    const login = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const delegate = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const loginKeyFile = join(directory, 'login.pem');
    const delegateKeyFile = join(directory, 'delegate.pem');
    writeFileSync(loginKeyFile, login.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
    writeFileSync(delegateKeyFile, delegate.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });

    const signer = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...signer.publicKey.export({ format: 'jwk' }), kid: 'fixture-key', use: 'sig', alg: 'RS256' };
    const pending = new Map<string, {
      nonce: string;
      challenge: string;
      actor: string;
    }>();
    const originals = new Map<string, string>();
    const delegated = new Map<string, string>();
    let issuer = '';
    let consoleOrigin = '';
    let grant = true;
    const providerContentActors: string[] = [];
    let holdMetadata = false;
    let metadataRequests = 0;
    let metadataClosures = 0;
    let holdBody = false;
    let bodyClosures = 0;

    function token(actor: string, typ: 'ID' | 'Bearer', aud: string, azp: string, bindings: object = {}) {
      const iat = Math.floor(Date.now() / 1000);
      const content = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: jwk.kid })).toString('base64url') + '.' +
        Buffer.from(JSON.stringify({ iss: issuer, sub: actor, typ, aud, azp, iat, exp: iat + 120, ...bindings })).toString('base64url');
      return content + '.' + sign('RSA-SHA256', Buffer.from(content), signer.privateKey).toString('base64url');
    }

    const identity = createServer(tls, async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Content-Type', 'application/json');
      expect(req.headers.cookie ?? '').not.toMatch(/__Host-perfeng/);
      const target = new URL(req.url ?? '', issuer);
      const prefix = '/realms/perfeng/protocol/openid-connect/';
      if (target.pathname === prefix + 'auth') {
        const { searchParams } = target;
        const code = randomUUID();
        const actor = req.headers.cookie?.includes('fixture-actor=unrelated') ? 'unrelated' : 'developer';
        const redirect = searchParams.get('redirect_uri');
        expect(redirect).toBe(consoleOrigin + '/console/auth/callback');
        pending.set(code, { actor, nonce: searchParams.get('nonce')!, challenge: searchParams.get('code_challenge')! });
        return res.writeHead(303, { Location: redirect + '?' + new URLSearchParams({ code, iss: issuer, state: searchParams.get('state')! }) }).end();
      }
      if (target.pathname === prefix + 'certs') return res.end(JSON.stringify({ keys: [jwk] }));
      if (target.pathname !== prefix + 'token') return res.writeHead(404).end();
      let body = '';
      for await (const chunk of req) body += chunk;
      const form = new URLSearchParams(body);
      const client = form.get('client_id');
      const [header, claims, signature] = form.get('client_assertion')!.split('.');
      expect(verify('RSA-SHA256', Buffer.from(header + '.' + claims),client === 'perfeng-console-login' ? login.publicKey : delegate.publicKey, Buffer.from(signature!, 'base64url'))).toBe(true);
      if (client === 'perfeng-console-delegate') {
        const actor = originals.get(form.get('subject_token')!);
        if (!actor || form.get('audience') !== 'perfeng-control-plane') return res.writeHead(400).end();
        const bearer = token(actor, 'Bearer', 'perfeng-control-plane', 'perfeng-console-delegate');
        delegated.set(bearer, actor);
        return res.end(JSON.stringify({ access_token: bearer, token_type: 'Bearer', expires_in: 120, issued_token_type: 'urn:ietf:params:oauth:token-type:access_token' }));
      }
      const code = form.get('code')!;
      const attempt = pending.get(code);
      if (!attempt || form.get('redirect_uri') !== consoleOrigin + '/console/auth/callback' ||
          createHash('sha256').update(form.get('code_verifier')!).digest('base64url') !== attempt.challenge) return res.writeHead(400).end();
      pending.delete(code);
      const access = token(attempt.actor, 'Bearer', 'perfeng-console-delegate', 'perfeng-console-login', { nonce: attempt.nonce });
      originals.set(access, attempt.actor);
      const atHash = createHash('sha256').update(access).digest().subarray(0, 16).toString('base64url');
      const id = token(attempt.actor, 'ID', 'perfeng-console-login', 'perfeng-console-login', { nonce: attempt.nonce, at_hash: atHash });
      return res.end(JSON.stringify({ access_token: access, id_token: id, token_type: 'Bearer', expires_in: 120 }));
    });
    cleanup.push(() => close(identity));
    const issuerOrigin = 'https://127.0.0.1:' + await listen(identity);
    issuer = issuerOrigin + '/realms/perfeng';

    const provider = createServer(tls, (req, res) => {
      const actor = delegated.get(req.headers.authorization?.slice('Bearer '.length) ?? '');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (req.url === providerContent) providerContentActors.push(actor ?? 'anonymous');
      if (actor !== 'developer' || !grant) return res.writeHead(404).end('fixture-private-refusal');
      if (req.url === providerRun) return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ...completed, id: runId }));
      if (req.url === providerRun + '/artifacts') {
        if (holdMetadata) {
          metadataRequests++;
          res.once('close', () => { metadataClosures++; });
          return;
        }
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ artifacts: [registered] }));
      }
      if (req.url !== providerContent) return res.writeHead(404).end();
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': registered.sizeBytes,
        'Content-Digest': 'sha-256=:' + Buffer.from(registered.sha256, 'hex').toString('base64') + ':',
        'X-Perfeng-Evidence-Media-Type': 'application/json',
        'X-Perfeng-Evidence-Format': 'analysis-result/v1',
        'X-Perfeng-Run-Id': runId,
        'X-Perfeng-Artifact-Id': registered.id,
        'X-Perfeng-Artifact-Run-Id': runId,
      });
      if (holdBody) {
        res.once('close', () => { bodyClosures++; });
        res.write(original.subarray(0, 4));
        return;
      }
      res.end(original);
    });
    cleanup.push(() => close(provider));
    const upstreamOrigin = 'https://127.0.0.1:' + await listen(provider);
    const reservation = createServer(tls);
    const port = await listen(reservation);
    await close(reservation);
    consoleOrigin = 'https://localhost:' + port;

    const console = await startNamedConsole({ ...tls, port, consoleOrigin, issuer, issuerCaFile: certFile, loginKeyFile, delegateKeyFile, upstreamOrigin, upstreamCaFile: certFile });
    cleanup.push(console.stop);
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    cleanup.push(() => context.close());
    const page = await context.newPage();
    const browserOrigins = new Set<string>();
    page.on('request', request => { browserOrigins.add(new URL(request.url()).origin); });
    const linkedRun = console.origin + '/runs/' + runId;
    const api = console.origin + '/console/api/session';
    expect((await context.request.get(api + '/pair')).status()).toBe(404);
    expect((await context.request.post(console.origin + '/console/auth/start', {
      headers: { Origin: issuerOrigin, 'X-Perfeng-CSRF': 'login' },
    })).status()).toBe(403);
    await page.goto(linkedRun);
    await expect(page.getByRole('heading', { name: 'Sign in to Perfeng Console' })).toBeVisible();
    await page.getByRole('button', { name: 'Sign in with Keycloak' }).click();
    await expect(page.getByRole('heading', { name: 'Current Run' })).toBeVisible();
    await expect(page).toHaveURL(linkedRun);
    await expect(page.getByText(registered.sha256)).toBeVisible();
    const downloadLink = page.getByRole('link', { name: 'Download original report' });
    await expect(downloadLink).toHaveAttribute('href', consoleContent);
    const [download] = await Promise.all([page.waitForEvent('download'), downloadLink.click()]);
    expect(download.suggestedFilename()).toBe('analysis-report.json');
    const downloaded = readFileSync((await download.path())!);
    expect(downloaded).toEqual(original);
    expect(downloaded.length).toBe(registered.sizeBytes);
    expect(createHash('sha256').update(downloaded).digest('hex')).toBe(registered.sha256);
    expect(providerContentActors).toEqual(['developer']);
    expect([...browserOrigins].sort()).toEqual([console.origin, issuerOrigin].sort());

    const unrelated = await browser.newContext({ ignoreHTTPSErrors: true });
    cleanup.push(() => unrelated.close());
    await unrelated.addCookies([{ name: 'fixture-actor', value: 'unrelated', url: issuerOrigin }]);
    const unrelatedPage = await unrelated.newPage();
    await unrelatedPage.goto(linkedRun);
    await unrelatedPage.getByRole('button', { name: 'Sign in with Keycloak' }).click();
    await expect(unrelatedPage.getByText('Run not found in this operator scope.')).toBeVisible();
    await expect(unrelatedPage.getByRole('link', { name: 'Download original report' })).toHaveCount(0);

    const artifactRequest = { headers: { 'X-Perfeng-CSRF': 'read' } };
    const copied = await unrelated.request.get(console.origin + consoleContent, artifactRequest);
    expect(copied.status()).toBe(404);
    expect(await copied.body()).toHaveLength(0);
    grant = false;
    const revoked = await context.request.get(console.origin + consoleContent, artifactRequest);
    expect(revoked.status()).toBe(404);
    expect(await revoked.body()).toHaveLength(0);
    expect(revoked.headers()['cache-control']).toBe('no-store');
    expect(providerContentActors).toEqual(['developer']);
    grant = true;
    const authorizeBrowser = async () => {
      const begun = await context.request.post(console.origin + '/console/auth/start', {
        headers: { Origin: console.origin, 'X-Perfeng-CSRF': 'login' },
      });
      expect(begun.status()).toBe(200);
      const { authorizationUrl } = await begun.json();
      const authorization = await context.request.get(authorizationUrl, { maxRedirects: 0 });
      expect(authorization.status()).toBe(303);
      const transaction = (await context.cookies(console.origin)).find(cookie => cookie.name === '__Host-perfeng_login')!;
      expect(transaction.sameSite).toBe('Lax');
      const prior = (await context.cookies(console.origin)).find(cookie => cookie.sameSite === 'Strict');
      if (prior) expect((await begun.text()).includes(prior.value)).toBe(false);
      return { location: authorization.headers()['location']!, cookie: transaction.name + '=' + transaction.value };
    };
    const previous = (await context.cookies(console.origin)).find(cookie => cookie.sameSite === 'Strict')!;
    const raced = await authorizeBrowser();
    const replacing = await authorizeBrowser();
    const replacement = await context.request.get(replacing.location, {
      headers: { Cookie: replacing.cookie },
      maxRedirects: 0,
    });
    expect(replacement.status()).toBe(303);
    expect(replacement.headers()['location']).toBe('/');
    expect((await context.request.get(console.origin + consoleContent, {
      headers: { ...artifactRequest.headers, Cookie: previous.name + '=' + previous.value },
    })).status()).toBe(401);
    const losingCallback = await context.request.get(raced.location, { headers: { Cookie: raced.cookie }, maxRedirects: 0 });
    expect(losingCallback.status()).toBe(403);

    await page.reload();
    await expect(page.getByText(registered.sha256)).toBeVisible();
    const revokedAttempt = await authorizeBrowser();
    holdMetadata = true;
    const pendingDownload = context.request.get(console.origin + consoleContent, artifactRequest)
      .then(response => response.status(), () => 0);
    await expect.poll(() => metadataRequests).toBe(1);
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByRole('heading', { name: 'Sign in to Perfeng Console' })).toBeVisible();
    await expect.poll(() => metadataClosures, { timeout: 1500 }).toBe(1);
    expect(await pendingDownload).toBe(401);
    expect(providerContentActors).toEqual(['developer']);
    const loggedOutCallback = await context.request.get(revokedAttempt.location, {
      headers: { Cookie: revokedAttempt.cookie },
      maxRedirects: 0,
    });
    expect(loggedOutCallback.status()).toBe(403);
    expect((await context.request.get(console.origin + consoleContent, artifactRequest)).status()).toBe(401);

    const renewed = await authorizeBrowser();
    expect((await context.request.get(renewed.location, { headers: { Cookie: renewed.cookie }, maxRedirects: 0 })).status()).toBe(303);
    holdMetadata = false;
    holdBody = true;
    const pendingBody = context.request.get(console.origin + consoleContent, artifactRequest)
      .then(response => response.status(), () => 0);
    await expect.poll(() => providerContentActors).toEqual(['developer', 'developer']);
    const shutdown = console.stop();
    await expect.poll(() => bodyClosures, { timeout: 1500 }).toBe(1);
    expect(await pendingBody).toBe(401);
    await shutdown;
  } finally {
    for (const stop of cleanup.reverse()) await stop();
    rmSync(directory, { recursive: true, force: true });
  }
});
