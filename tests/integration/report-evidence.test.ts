import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createNamedRunTransport } from '#perfeng/bff';

const fixture = (name: string) => readFileSync(new URL('../fixtures/report-evidence/' + name, import.meta.url));
const pin = JSON.parse(fixture('pin.json').toString());
const comparison = JSON.parse(fixture('comparison-cases.json').toString());
const operation = JSON.parse(fixture('operation.json').toString());
const responseContract = JSON.parse(fixture('response.json').toString());
const report = fixture('original-report.json');
const runId = comparison.runId;
const reportRef = { ...comparison.evidence.report, kind: 'normalized' };
const base = '/v1/runs/' + runId + '/artifacts';
const contentPath = base + '/' + reportRef.id + '/content';

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest();
const wireHeaders = (bytes: Buffer) => ({
  'Content-Type': 'application/octet-stream',
  'Content-Length': String(bytes.length),
  'Content-Digest': 'sha-256=:' + digest(bytes).toString('base64') + ':',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Perfeng-Evidence-Media-Type': 'application/json',
  'X-Perfeng-Evidence-Format': 'analysis-result/v1',
  'X-Perfeng-Run-Id': runId,
  'X-Perfeng-Artifact-Id': reportRef.id,
  'X-Perfeng-Artifact-Run-Id': runId,
});

test('named Run reader returns original Analysis Report bytes registered by the provider', { timeout: 10000 }, async t => {
  for (const [file, details] of Object.entries(pin.files) as [string, { sha256: string; }][]) {
    assert.equal(digest(fixture(file)).toString('hex'), details.sha256);
  }
  assert.equal(operation.get.operationId, 'getRunArtifactContent');
  assert.equal(operation.get['x-perfeng-service-permission'], 'run:read');
  assert.equal(operation.get['x-perfeng-max-response-bytes'], 1048576);
  assert.deepEqual(Object.keys(responseContract.headers).sort(),Object.keys(wireHeaders(report)).filter(key => key !== 'Content-Type').sort());

  const root = mkdtempSync(join(homedir(), '.perfeng-report-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const caFile = join(root, 'ca.pem');
  const keyFile = join(root, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1','-subj', '/CN=local-fixture', '-addext', 'subjectAltName=IP:127.0.0.1','-keyout', keyFile, '-out', caFile], { stdio: 'ignore' });
  chmodSync(caFile, 0o600);
  const hits: string[] = [];
  let mode = 'valid';
  let localAuthority = true;
  const server = createServer({ cert: readFileSync(caFile), key: readFileSync(keyFile) }, (req, res) => {
    hits.push(req.url ?? '');
    assert.equal(req.headers.authorization, 'Bearer named-reader-fixture');
    if (req.url === base) {
      if (mode === 'retired-after-registration') localAuthority = false;
      const registered = mode === 'oversized-metadata' ? { ...reportRef, sizeBytes: 1_048_577 } : reportRef;
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ artifacts: [registered] }));
    } else if (req.url === contentPath) {
      if (mode === 'revoked-after-registration') { res.writeHead(404).end('fixture-private-refusal'); return; }
      const tampered = Buffer.from(report);
      tampered[0] = 0x20;
      const body = mode === 'same-size' || mode === 'forged-digest' ? tampered : report;
      const headers = wireHeaders(mode === 'forged-digest' ? tampered : report);
      if (mode === 'foreign-owner') headers['X-Perfeng-Artifact-Run-Id'] = 'perf-20260902-120000-abcdef12';
      if (mode === 'wrong-size') headers['Content-Length'] = String(body.length + 1);
      const extra = mode === 'duplicate-digest' ? { 'Content-Digest': [headers['Content-Digest'], headers['Content-Digest']] } : {};
      res.writeHead(200, { ...headers, ...extra }).end(body);
    } else {
      res.writeHead(404).end();
    }
  });
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const bind = createNamedRunTransport({ origin: 'https://127.0.0.1:' + address.port, caFile });
  const reader = bind('named-reader-fixture', () => localAuthority);
  const result = await reader.getOriginalReport(runId, reportRef.id);
  assert.deepEqual(result, { ok: true, bytes: report, digest: wireHeaders(report)['Content-Digest'] });
  assert.deepEqual(hits, [base, contentPath]);

  for (const invalid of ['same-size', 'forged-digest', 'foreign-owner', 'wrong-size', 'duplicate-digest']) {
    mode = invalid;
    assert.deepEqual(await reader.getOriginalReport(runId, reportRef.id), { ok: false, reason: 'invalid_response' }, invalid);
  }
  mode = 'oversized-metadata';
  const beforeOversize = hits.length;
  assert.deepEqual(await reader.getOriginalReport(runId, reportRef.id), { ok: false, reason: 'invalid_response' });
  assert.deepEqual(hits.slice(beforeOversize), [base]);

  mode = 'revoked-after-registration';
  const beforeRevocation = hits.length;
  assert.deepEqual(await reader.getOriginalReport(runId, reportRef.id), { ok: false, reason: 'not_found' });
  assert.deepEqual(hits.slice(beforeRevocation), [base, contentPath]);

  mode = 'retired-after-registration';
  const beforeRetirement = hits.length;
  assert.deepEqual(await reader.getOriginalReport(runId, reportRef.id), { ok: false, reason: 'aborted' });
  assert.deepEqual(hits.slice(beforeRetirement), [base]);
});
