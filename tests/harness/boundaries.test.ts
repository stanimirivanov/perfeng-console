import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { scan } from '#perfeng/harness/boundaries';

function diagnostics(files: Record<string, string>, link = false): string {
  const root = mkdtempSync(join(tmpdir(), 'perfeng-guard-'));
  try {
    for (const [path, source] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), source);
    }
    if (link) symlinkSync(tmpdir(), join(root, 'src/browser/escape'));
    return scan(root).join('\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('browser may consume presentation, including a corrected forbidden edge', () => {
  assert.equal(diagnostics({ 'src/browser/view.ts': "import '../presentation/view.js';",'src/presentation/view.ts': 'export {};' }), '');
});

for (const [name, code, rule] of [
  ['barrel crossing authority', "export * from '../bff/token.js';", 'layer'],
  ['type crossing authority', "type T = import('../simulator/step.js').T;", 'layer'],
  ['built-in authority', "import {readFile} from 'node:fs';", 'package'],
  ['computed import', 'void import(name);', 'dynamic'],
  ['CommonJS loader', "require('fs');", 'loader'],
  ['encoded relative target', "import './%2e%2e/bff/token.js';", 'specifier'],
  ['ambient compiler reference', '/// <reference types="node" />', 'reference'],
  ['unadmitted package', "import 'unexpected';", 'package'],
  ['repository escape', "import '../../../secret.js';", 'escape'],
] as const) {
  test(name, () => assert.match(diagnostics({ 'src/browser/view.ts':code }), new RegExp(rule)));
}

test('evaluator may not import the runner or provider comparison package', () => {
  assert.match(diagnostics({ 'src/scenarios/evaluate.ts': "import '../simulator/runner.js';" }), /layer/);
  assert.match(diagnostics({ 'src/scenarios/evaluate.ts': "import 'perfeng-analysis';" }), /package/);
});

test('unknown layers, alternate source languages and symlinks fail closed', () => {
  const results = diagnostics({ 'src/other/x.ts':'', 'src/browser/hide.cjs':'' }, true);
  for (const reason of ['owner','extension','symlink']) assert.match(results, new RegExp(reason));
});

test('generated schema namespace admits Effect Schema without admitting server clients', () => {
  assert.equal(diagnostics({
    'src/generated/schemas/run.ts': "import * as Schema from 'effect/Schema'; export {Schema};",
    'src/presentation/run.ts': "import '../generated/schemas/run.js';",
  }), '');
  for (const code of [
    "import '../../bff/generated/client.js';",
    "export * from '../../bff/generated/client.js';",
    "type Client = import('../../bff/generated/client.js').Client;",
    "import * as Client from 'effect/unstable/http/HttpClient';",
  ]) {
    assert.match(diagnostics({ 'src/generated/schemas/run.ts': code }), /layer|package/);
  }
});

test('generated schemas cannot smuggle server resources through URL constructors or styles', () => {
  assert.match(diagnostics({
    'src/generated/schemas/resource.ts': "export const file = new URL('../../bff/secret.txt', import.meta.url);",
  }), /resource/);
  assert.match(diagnostics({
    'src/generated/schemas/style.css': '@import "../../bff/secret.css";',
  }), /resource/);
});

test('Effect Node imports are admitted only to the reviewed BFF modules', () => {
  assert.equal(diagnostics({ 'src/bff/run-reader.ts': "import * as N from '@effect/platform-node/NodeHttpClient';" }), '');
  assert.equal(diagnostics({ 'src/bff/transport.ts': "import {Effect} from 'effect';" }), '');
  for (const path of ['src/bff/other.ts', 'src/browser/view.ts']) {
    assert.match(diagnostics({ [path]: "import * as N from '@effect/platform-node/NodeHttpClient';" }), /package/);
  }
  assert.match(diagnostics({ 'src/bff/transport.ts': "import 'node:https';" }), /package/);
});

test('shared DTOs are consumable by browser and BFF without acquiring authority', () => {
  assert.equal(diagnostics({
    'src/shared/contracts/observation.ts': 'export interface Observation { value: string }',
    'src/browser/view.ts': "import type { Observation } from '#perfeng/contracts';",
    'src/bff/view.ts': "import type { Observation } from '../shared/contracts/observation.ts';",
  }), '');
  for (const source of ["import '../../bff/config.ts';", "import '../../simulator/runner.ts';", "import 'effect';"]) {
    assert.match(diagnostics({ 'src/shared/contracts/observation.ts': source }), /layer|package/);
  }
});

test('root browser shared imports are exact and type-only', () => {
  for (const source of [
    "import type { RunSummary } from '../shared/contracts/observation.ts';",
    "import '../shared/contracts/observation.ts';",
    "export * from '../shared/contracts/observation.ts';",
    "import('../shared/contracts/observation.ts');",
    "import type { Other } from '../shared/contracts/other.ts';",
  ]) assert.match(diagnostics({ 'src/browser/view.ts': source }), /shared-contract/);
});

test('aliases preserve layer authority and type-only DTO admission', () => {
  assert.equal(diagnostics({ 'src/bff/view.ts': "import type { Observation } from '#perfeng/contracts';" }), '');
  assert.match(diagnostics({ 'src/browser/view.ts': "import '#perfeng/bff';" }), /layer/);
  assert.match(diagnostics({ 'src/browser/view.ts': "import '#perfeng/contracts';" }), /shared-contract/);
});

test('token POST platform admission belongs only to its concrete BFF adapter', () => {
  const code = "import * as NodeHttpClient from '@effect/platform-node/NodeHttpClient'; import * as Request from 'effect/http/HttpClientRequest';";
  assert.equal(diagnostics({ 'src/bff/login/token-endpoint/token-post.ts': code }), '');
  assert.match(diagnostics({ 'src/bff/login/copied-post.ts': code }), /package/);
  assert.match(diagnostics({ 'src/browser/token-post.ts': code }), /package/);
  assert.match(diagnostics({ 'src/bff/login/token-endpoint/token-post.ts': "import { request } from 'node:https';" }), /package/);
});

test('identity dependencies admit exact named members in their reviewed private adapters only', () => {
  const profile = 'src/bff/login/identity/token-profile.ts';
  const json = 'src/bff/login/identity/strict-json.ts';
  assert.equal(diagnostics({ [profile]: "import { importJWK, jwtVerify } from 'jose';" }), '');
  assert.equal(diagnostics({ [json]: "import { parseTree } from 'jsonc-parser'; import type { Node, ParseError } from 'jsonc-parser';" }), '');
  for (const [file, source] of [
    [profile, "import * as jose from 'jose';"],
    [profile, "import { createRemoteJWKSet } from 'jose';"],
    [profile, "import('jose');"],
    [json, "export { parseTree } from 'jsonc-parser';"],
    ['src/bff/other.ts', "import { jwtVerify } from 'jose';"],
    ['src/browser/view.ts', "import { parseTree } from 'jsonc-parser';"],
  ]) assert.match(diagnostics({ [file!]: source! }), /package/);
});


test('private identity helpers do not inherit general BFF filesystem, network or runtime packages', () => {
  for (const source of ["import { readFileSync } from 'node:fs';", "import { createRemoteJWKSet } from 'jose';", "import { HttpClient } from 'effect/http';", "import { randomBytes } from 'node:crypto';"]) {
    assert.match(diagnostics({ 'src/bff/login/identity/snapshot-verifier.ts': source }), /package/);
  }
  assert.match(diagnostics({ 'src/bff/login/identity/code-pair.ts': "import * as crypto from 'node:crypto';" }), /package/);
});

test('the key wire admits exact platform members without giving its source or cache I/O authority', () => {
  const wire = 'src/bff/login/identity/signing-key-get.ts';
  for (const source of [
    "import { maxHeaderSize } from 'node:http';",
    "import { X509Certificate } from 'node:crypto';",
    "import { HttpClient, withScope } from 'effect/http/HttpClient';",
    "import { layerNodeHttpOptions } from '@effect/platform-node/NodeHttpClient';",
  ]) assert.equal(diagnostics({ [wire]: source }), '');
  for (const file of [wire, 'src/bff/login/identity/signing-key-source.ts', 'src/bff/login/identity/signing-key-store.ts', 'src/bff/login/identity/signing-key-resolver.ts']) {
    for (const source of ["import { request } from 'node:https';", "import { request } from 'node:http';", "import * as http from '@effect/platform-node/NodeHttpClient';", "import { readFile } from 'node:fs';"]) {
      assert.match(diagnostics({ [file]: source }), /package/);
    }
  }
});

test('verified exchange ports and operations gain only their reviewed Effect members', () => {
  const file = 'src/bff/login/verified-exchange-contracts.ts';
  assert.equal(diagnostics({ [file]: "import type { Effect } from 'effect';" }), '');
  for (const source of ["import { Effect } from 'effect';", "import * as E from 'effect';", "import { ManagedRuntime } from 'effect';"]) {
    assert.match(diagnostics({ [file]: source }), /package/);
  }
  assert.equal(diagnostics({ 'src/bff/login/identity/resolved-pair.operation.ts': "import { Effect, Option, Semaphore } from 'effect';" }), '');
  assert.match(diagnostics({ 'src/bff/login/identity/resolved-pair.operation.ts': "import { HttpClient } from 'effect/http/HttpClient';" }), /package/);
});


test('epoch helper admits plain TypeScript without external runtime or native packages', () => {
  const epoch = 'src/bff/login/identity/epoch.ts';
  assert.equal(diagnostics({ [epoch]: 'export const isEpochInstant = (value: number) => Number.isSafeInteger(value);' }), '');
  for (const source of [
    "import { Effect } from 'effect'; Effect.sync(() => 1);",
    "import { request } from 'node:https'; request('https://example.com');",
  ]) assert.match(diagnostics({ [epoch]: source }), /package/);
});


test('key freshness policy admits constants without external package authority', () => {
  const policy = 'src/bff/login/identity/key-policy.ts';
  assert.equal(diagnostics({ [policy]: 'export const KEY_SNAPSHOT_MAX_AGE_MS = 300000;' }), '');
  for (const source of [
    "import { Effect } from 'effect';",
    "import { request } from 'node:https';",
  ]) assert.match(diagnostics({ [policy]: source }), /package/);
});

test('bounded body reader admits only its exact Effect stream primitives', () => {
  const reader = 'src/bff/transport/bounded-body.ts';
  assert.equal(diagnostics({ [reader]: "import { Data, Effect, Stream } from 'effect';" }), '');
  for (const source of [
    "import * as Effect from 'effect';",
    "import { ManagedRuntime } from 'effect';",
    "import { readFileSync } from 'node:fs';",
    "import { maxHeaderSize } from 'node:http';",
    "import { request } from 'node:https';",
    "import { HttpClient } from 'effect/http/HttpClient';",
    "import { NodeHttpIncomingMessage } from '@effect/platform-node/NodeHttpIncomingMessage';",
  ]) assert.match(diagnostics({ [reader]: source }), /package/);
});

test('retired token POST location does not retain native header authority', () => {
  assert.match(diagnostics({ 'src/bff/login/token-post.ts': "import { maxHeaderSize } from 'node:http';" }), /package/);
});

test('the Run reader admits only the erased HTTP error declaration', () => {
  const file = 'src/bff/run-reader.ts';
  const source = 'effect/http/HttpClientError';
  assert.equal(diagnostics({ [file]: `import type { HttpClientError as Failure } from '${source}';` }), '');
  for (const code of [
    `import { HttpClientError } from '${source}';`,
    `import type { RequestError } from '${source}';`,
    `import * as E from '${source}';`,
    `export type { HttpClientError } from '${source}';`,
    `void import('${source}');`,
  ]) assert.match(diagnostics({ [file]: code }), /package/, code);
  assert.match(diagnostics({ 'src/bff/transport.ts': `import type { HttpClientError } from '${source}';` }), /package/);
});

test('named profile has only its reviewed Effect composition imports', () => {
  const file = 'src/bff/named-profile.ts';
  assert.equal(diagnostics({ [file]: "import { Effect, Exit, Scope } from 'effect';" }), '');
  for (const code of [
    "import * as E from 'effect';",
    "import { ManagedRuntime } from 'effect';",
    "import { HttpClient } from 'effect/http/HttpClient';",
  ]) assert.match(diagnostics({ [file]: code }), /package/, code);
});
