import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { checkOwnership, roles as productionRoles, type Role } from '#perfeng/harness/ownership';

function inspect(files: Record<string, string>, roles: Readonly<Record<string, Role>> = productionRoles) {
  const root = mkdtempSync(join(tmpdir(), 'ownership-'));
  try {
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), content);
    }
    return checkOwnership(root, roles).join('\n');
  } finally { rmSync(root, { recursive: true, force: true }); }
}
const file = 'apps/console/src/view.ts';
test('unregistered production modules and alternate executable extensions fail closed', () => {
  assert.match(inspect({ [file]: 'export {};' }, {}), /OWN-01/);
  assert.match(inspect({ 'apps/console/src/hidden.mts': 'fetch("/")' }, {}), /OWN-01/);
});
for (const code of [
  'fetch("/")',
  'globalThis.fetch("/")',
  'window["fetch"]("/")',
  'const send = fetch; send("/")',
  'const { fetch: send } = globalThis; send("/")',
  'new AbortController()',
  'AbortSignal.timeout(10)',
  'setInterval(() => {}, 1000)',
]) test('component rejects ambient authority: ' + code, () => {
  assert.match(inspect({ [file]: code }, { [file]: 'component' }), /OWN-03/);
});
for (const code of [
  "import { Effect as E } from 'effect'; E.runFork(job);",
  "import { runPromise as execute } from 'effect/Effect'; execute(job);",
  "import * as Runtime from 'effect/ManagedRuntime'; Runtime.make(layer);",
]) test('operation rejects hidden runtime entry: ' + code, () => {
  assert.match(inspect({ [file]: code }, { [file]: 'operation' }), /OWN-02/);
});
test('role edges reject barrels and type/lazy imports of adapters', () => {
  for (const code of ["export * from './adapter.ts';", "type A = import('./adapter.ts').A;", "import('./adapter.ts')"]) {
    assert.match(inspect({ [file]: code, 'apps/console/src/adapter.ts': 'export {};' },{ [file]: 'store', 'apps/console/src/adapter.ts': 'adapter' }), /OWN-01/);
  }
});
test('compiler path aliases resolve to the actual owner', () => {
  assert.match(inspect({ 'tsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"@io":["apps/console/src/adapter.ts"]}}}',[file]: "import '@io';", 'apps/console/src/adapter.ts': 'export {};' },{ [file]: 'component', 'apps/console/src/adapter.ts': 'adapter' }), /OWN-01/);
});
test('permitted component to store and adapter I/O; runtime only in composition', () => {
  assert.equal(inspect({ [file]: "import './store.ts';", 'apps/console/src/store.ts': 'export {};','apps/console/src/io.ts': 'fetch("/")', 'apps/console/src/root.ts': "import { Effect } from 'effect'; Effect.runFork(job);" },{ [file]: 'component', 'apps/console/src/store.ts': 'store', 'apps/console/src/io.ts': 'adapter','apps/console/src/root.ts': 'composition' }), '');
});
test('native HTTP is refused outside an admitted adapter', () => {
  assert.match(inspect({ 'src/bff/new.ts': "import { request } from 'node:https';" }, { 'src/bff/new.ts': 'operation' }), /OWN-03/);
});
for (const code of [
  "import { ManagedRuntime as M } from 'effect'; M.make(layer)",
  "import { Effect as E } from 'effect'; E[method](job)",
  'const g = globalThis; g[method]("/")',
]) test('computed or aliased authority is refused: ' + code, () => {
  assert.match(inspect({ [file]: code }, { [file]: 'operation' }), /OWN-02|OWN-03/);
});
test('an adapter role alone does not grant native HTTP dispatch', () => {
  assert.match(inspect({ 'src/bff/config.ts': "import 'node:https'" }, { 'src/bff/config.ts': 'adapter' }), /OWN-03/);
});
test('presentation rejects runtime dependencies', () => {
  assert.match(inspect({ 'src/presentation/view.ts': "import { Effect } from 'effect';" }, { 'src/presentation/view.ts': 'presentation' }), /OWN-04/);
});
test('Verification facade cannot regain native I/O through the retired legacy allowance', () => {
  assert.equal(productionRoles['apps/console/src/verification/access.ts'], 'integration');
  assert.match(inspect({ 'apps/console/src/verification/access.ts': 'fetch("/");' }), /OWN-03/);
  assert.equal(productionRoles['apps/console/src/verification/access-client.ts'], 'adapter');
  assert.equal(productionRoles['apps/console/src/verification/access.store.ts'], 'store');
});
test('namespace-import runtime authority cannot hide behind computed access', () => {
  assert.match(inspect({ [file]: "import * as R from 'effect/Effect'; R[method](job)" }, { [file]: 'operation' }), /OWN-02|OWN-03/);
});

test('production transport has no native-dispatch legacy allowance', () => {
  const root = mkdtempSync(join(tmpdir(), 'transport-retired-'));
  try {
    mkdirSync(join(root, 'src/bff'), { recursive: true });
    writeFileSync(join(root, 'src/bff/transport.ts'), "import { request } from 'node:https';");
    assert.match(checkOwnership(root).join('\n'), /Native dispatch/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('composition may accept an AbortSignal type without constructing native abort machinery', () => {
  assert.equal(inspect({ [file]: 'export function run(signal?: AbortSignal) { return signal?.aborted; }' }, { [file]: 'composition' }), '');
  assert.match(inspect({ [file]: 'new AbortController()' }, { [file]: 'composition' }), /OWN-03/);
});

test('shared contracts are scanned for unregistered code and ambient authority', () => {
  assert.match(inspect({ 'src/shared/contracts/hidden.ts': 'export {};' }, {}), /OWN-01/);
  const root = mkdtempSync(join(tmpdir(), 'dto-ownership-'));
  try {
    mkdirSync(join(root, 'src/shared/contracts'), { recursive: true });
    for (const source of ['fetch("/")', "import { Effect } from 'effect';"]) {
      writeFileSync(join(root, 'src/shared/contracts/observation.ts'), source);
      assert.match(checkOwnership(root).join('\n'), /OWN-03|OWN-04/);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('contracts contain only type declarations and admit no runtime consumers', () => {
  const dto = 'src/shared/contracts/observation.ts';
  for (const source of ['export const marker = 1;', 'export function work() {}', 'export class Runtime {}']) {
    assert.match(inspect({ [dto]: source }, { [dto]: 'contract' }), /OWN-04/);
  }
  assert.equal(inspect({ [dto]: 'export interface Value { id: string }\nexport type Id = string;' }, { [dto]: 'contract' }), '');
  assert.match(inspect({ [dto]: 'export interface Value {}', [file]: "import '../../../src/shared/contracts/observation.ts';" },{ [dto]: 'contract', [file]: 'component' }), /OWN-04/);
});

test('the BFF public entry re-exports composition without becoming a runtime owner', () => {
  const root = mkdtempSync(join(tmpdir(), 'public-entry-'));
  try {
    mkdirSync(join(root, 'src/bff'), { recursive: true });
    writeFileSync(join(root, 'src/bff/transport.ts'), 'export function createRunTransport() {}');
    const entry = join(root, 'src/bff/public-api.ts');
    writeFileSync(entry, "export { createRunTransport } from './transport.ts';");
    assert.deepEqual(checkOwnership(root), []);
    writeFileSync(entry, "export const runtime = 1;");
    assert.match(checkOwnership(root).join('\n'), /OWN-01/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('qualification config entry contains only named re-exports of its config owner', () => {
  const root = mkdtempSync(join(tmpdir(), 'config-entry-'));
  try {
    mkdirSync(join(root, 'src/bff'), { recursive: true });
    writeFileSync(join(root, 'src/bff/config.ts'), 'export const loadUpstreamConfig = () => ({});');
    const entry = join(root, 'src/bff/config-public-api.ts');
    writeFileSync(entry, "export { loadUpstreamConfig } from './config.ts';");
    assert.deepEqual(checkOwnership(root), []);
    writeFileSync(entry, 'setTimeout(() => {}, 1);');
    assert.match(checkOwnership(root).join('\n'), /OWN-01/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const schedulingCases = [
  ...['queueMicrotask', 'setImmediate', 'requestAnimationFrame', 'requestIdleCallback'].flatMap(name => [
    `${name}(() => {});`,
    `globalThis.${name}(() => {});`,
    `window['${name}'](() => {});`,
    `const schedule = ${name}; schedule(() => {});`,
    `const { ${name}: schedule } = globalThis; schedule(() => {});`,
    `const { ['${name}']: schedule } = globalThis; schedule(() => {});`,
  ]),
  'scheduler.postTask(() => {});',
  'globalThis.scheduler.postTask(() => {});',
  "const s = scheduler; s['postTask'](() => {});",
  'const { postTask: schedule } = scheduler; schedule(() => {});',
  "import { setImmediate as schedule } from 'node:timers'; schedule(() => {});",
  "import * as timers from 'node:timers'; timers['setImmediate'](() => {});",
];
for (const role of ['component', 'store', 'operation', 'composition'] as const) {
  test(role + ' cannot own native microtask, immediate, rendering or task scheduling', () => {
    const files = Object.fromEntries(schedulingCases.map((code, index) =>
      ['apps/console/src/case-' + index + '.ts', code]));
    const registry = Object.fromEntries(Object.keys(files).map(name => [name, role]));
    const errors = inspect(files, registry);
    for (const name of Object.keys(files)) {
      assert.ok(errors.split('\n').some(error => error.startsWith(name + ':') && error.includes('[OWN-03]')), name);
    }
  });
}
test('an explicitly registered adapter can schedule but does not gain an Effect runtime', () => {
  const files = Object.fromEntries(schedulingCases.map((code, index) =>
    ['apps/console/src/adapter-' + index + '.ts', code]));
  assert.equal(inspect(files, Object.fromEntries(Object.keys(files).map(name => [name, 'adapter' as const]))), '');
  assert.match(inspect({ [file]: "import { Effect } from 'effect'; Effect.runFork(job);" },{ [file]: 'adapter' }), /OWN-02/);
});
test('framework rendering hooks and pure Effect descriptions do not confer native scheduling authority', () => {
  assert.equal(inspect({ [file]: "import { afterNextRender } from '@angular/core'; afterNextRender(() => {});" },{ [file]: 'component' }), '');
  assert.equal(inspect({ [file]: "import { Effect } from 'effect'; export const wait = Effect.sleep(10);" },{ [file]: 'operation' }), '');
});

test('computed scheduler authority cannot hide behind assigned or destructured aliases', () => {
  for (const code of [
    'const s = scheduler; s[method](() => {});',
    "const { ['scheduler']: s } = globalThis; s[method](() => {});",
  ]) {
    assert.match(inspect({ [file]: code }, { [file]: 'component' }), /OWN-03/);
  }
  assert.match(inspect({ [file]: 'const s = scheduler; s[method](() => {});' },{ [file]: 'adapter' }), /Computed authority/);
});

test('composition assembly no longer needs H4 mixed-component exceptions', () => {
  assert.equal(productionRoles['apps/console/src/shell/app.ts'], 'component');
  assert.equal(productionRoles['apps/console/src/runs/run-lookup.ts'], 'component');
  const app = 'apps/console/src/app.ts';
  assert.match(inspect({ 'apps/console/src/other.ts': "import './app.ts';", [app]: 'export {};' },{ 'apps/console/src/other.ts': 'composition', [app]: 'composition' }), /OWN-01.*composition/);
});
for (const role of ['composition', 'integration', 'adapter', 'store', 'operation', 'port'] as const) {
  test(role + ' cannot conceal a component or directive declaration', () => {
    for (const code of [
      "import { Component as View } from '@angular/core'; @View({}) class Screen {}",
      "import * as ng from '@angular/core'; @ng.Directive({}) class Screen {}",
      "import * as ng from '@angular/core'; const View = ng['Component']; @View({}) class Screen {}",
    ]) assert.match(inspect({ [file]: code }, { [file]: role }), /OWN-01.*component|OWN-01.*directive/i);
  });
}
test('registered framework integration executes Effects without gaining native I/O', () => {
  assert.equal(inspect({ [file]: "import { Effect } from 'effect'; Effect.runFork(job);" },{ [file]: 'integration' }), '');
  assert.match(inspect({ [file]: 'fetch("/")' }, { [file]: 'integration' }), /OWN-03/);
});

test('component declarations retain their component role', () => {
  assert.equal(inspect({ [file]: "import { Component as View } from '@angular/core'; @View({}) class Screen {}" },{ [file]: 'component' }), '');
});

test('a re-exported decorator alias cannot conceal a component in an integration', () => {
  assert.match(inspect({
    [file]: "import { Screen } from './barrel.ts'; @Screen({}) class Hidden {}",
    'apps/console/src/barrel.ts': "export { Component as Screen } from './decorator.ts';",
    'apps/console/src/decorator.ts': 'export function Component(_options: unknown) { return (_target: unknown) => {}; }',
  }, { [file]: 'integration', 'apps/console/src/barrel.ts': 'port', 'apps/console/src/decorator.ts': 'port' }), /OWN-01.*component/);
});

test('feature boundaries reject private and unapproved cross-feature imports in every import form', () => {
  const view = 'apps/console/src/runs/probe.ts';
  const session = 'apps/console/src/session/session.store.ts';
  for (const code of ["import '../session/session.store.ts';", "export * from '../session/session.store.ts';","type X = import('../session/session.store.ts').X;", "import('../session/session.store.ts');"]) {
    assert.match(inspect({ [view]: code, [session]: 'export interface X {}' },{ [view]: 'integration', [session]: 'store' }), /OWN-11.*feature/i);
  }
  assert.match(inspect({ [view]: "import '../session/session-ui.ts';",'apps/console/src/session/session-ui.ts': 'export {};' },{ [view]: 'integration', 'apps/console/src/session/session-ui.ts': 'port' }), /OWN-11/);
});
test('component provider assembly is allowed only through the reviewed metadata entry', () => {
  const view = 'apps/console/src/runs/run-lookup.ts';
  const provider = 'apps/console/src/runs/run.providers.ts';
  const imports = "import { Component as View } from '@angular/core'; import { provideRunLookup as setup } from './run.providers.ts'; ";
  const registry: Record<string, Role> = { [view]: 'component', [provider]: 'provider' };
  assert.equal(inspect({ [view]: imports + '@View({providers: setup()}) class Screen {}',[provider]: 'export function provideRunLookup() { return []; }' }, registry), '');
  for (const body of ['@View({}) class Screen { value = setup(); }','@View({}) class Screen { act() { return setup(); } }']) {
    assert.match(inspect({ [view]: imports + body, [provider]: 'export function provideRunLookup() { return []; }' }, registry), /OWN-12/);
  }
  assert.match(inspect({ [view]: "import * as setup from './run.providers.ts';",[provider]: 'export function provideRunLookup() { return []; }' }, registry), /OWN-12/);
});
test('provider metadata does not acquire runtime execution or native I/O', () => {
  for (const code of ["import { Effect } from 'effect'; Effect.runFork(job);", 'fetch("/");']) {
    assert.match(inspect({ [file]: code }, { [file]: 'provider' }), /OWN-02|OWN-03/);
  }
});

test('tools scan rejects unregistered deep/spec-like modules, alternate formats and symlinks', () => {
  for (const name of ['tools/helper.ts', 'tools/nested/helper.spec.ts', 'tools/generated/helper.js', 'tools/preview-copy.mjs'])
    assert.match(inspect({ [name]: 'export {};' }), /OWN-01/);
  assert.match(inspect({ 'tools/helper.mts': 'export {};' }, { 'tools/helper.mts': 'adapter' }), /OWN-01.*TypeScript/);
  const root = mkdtempSync(join(tmpdir(), 'tools-symlink-'));
  try {
    mkdirSync(join(root, 'tools'));
    writeFileSync(join(root, 'outside.ts'), 'export {};');
    symlinkSync(join(root, 'outside.ts'), join(root, 'tools/console-server.ts'));
    assert.match(checkOwnership(root).join('\n'), /Symlinks/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('incoming listeners and CLI filesystem access use exact named platform imports', () => {
  assert.equal(inspect({ 'tools/console-server.ts': "import { createServer as listen } from 'node:https'; const server = listen({}); server.setTimeout(5000, () => {});" }), '');
  assert.equal(inspect({ 'tools/serve-console.ts': "import { readFile as load } from 'node:fs/promises'; load('cert');" }), '');
  assert.equal(inspect({ 'tools/preview.mjs': "import { createServer } from 'node:http'; createServer(() => {});" }), '');
  for (const code of ["import { request as send } from 'node:https';", "import { get } from 'node:https';","import * as http from 'node:https';", "const http = await import('node:https');", "type T = import('node:https');","import { createServer } from 'https';", "import { execFile } from 'node:child_process';", 'fetch("/");','globalThis["fetch"]("/");', 'setTimeout(() => {}, 1);','const fake = {}; fake.setTimeout(5000);', 'const { fetch: send } = globalThis; send("/");','process.getBuiltinModule("https").request("/");',"import { Effect as E } from 'effect'; E.runFork(job);"])
    assert.match(inspect({ 'tools/console-server.ts': code }), /OWN-02|OWN-03|OWN-13/, code);
  assert.match(inspect({ 'tools/serve-console.ts': "import { writeFile } from 'node:fs/promises';" }), /OWN-13/);
  assert.match(inspect({ 'tools/preview.mjs': 'new AbortController();' }), /OWN-03/);
});
test('tools cannot acquire undeclared helper edges or leak a native namespace through their public entry', () => {
  assert.match(inspect({ 'tools/console-server.ts': "import './helper.ts';", 'tools/helper.ts': 'export {};' },{ ...productionRoles, 'tools/helper.ts': 'adapter' }), /OWN-13/);
  assert.match(inspect({ 'tools/public-api.ts': "export { createServer } from 'node:https';" }), /OWN-01|OWN-13/);
  assert.match(inspect({ 'tools/console-server.ts': "import { createRunTransport } from '#perfeng/bff';" }), /OWN-13/);
  assert.equal(inspect({ 'tools/public-api.ts': "export { startConsole } from './console-server.ts';",'tools/console-server.ts': 'export function startConsole() {}' }), '');
});
test('a symlinked tools root cannot turn an external tree into reviewed tooling', () => {
  const root = mkdtempSync(join(tmpdir(), 'tools-root-link-'));
  try {
    mkdirSync(join(root, 'external'));
    writeFileSync(join(root, 'external/console-server.ts'), 'export {};');
    for (const directory of ['external', 'missing']) {
      symlinkSync(join(root, directory), join(root, 'tools'), 'dir');
      assert.match(checkOwnership(root).join('\n'), /Symlinks/);
      rmSync(join(root, 'tools'));
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('tool native loaders cannot hide behind computed names or assigned process aliases', () => {
  for (const code of ["process['getBuiltinModule']('https').request('/');","const p = process; p['binding']('tcp_wrap');","const { ['getBuiltinModule']: load } = process; load('https');",'const p = process; p[method]("https");'])
    assert.match(inspect({ 'tools/console-server.ts': code }), /OWN-03|OWN-13/, code);
});

test('token POST may read the effective header limit without acquiring native dispatch', () => {
  const file = 'src/bff/login/token-endpoint/token-post.ts';
  assert.equal(inspect({ [file]: "import { maxHeaderSize } from 'node:http'; void maxHeaderSize;" }), '');
  for (const source of [
    "import { request } from 'node:http';",
    "import * as http from 'node:http';",
    "import http from 'node:http';",
    "import { maxHeaderSize, get } from 'node:http';",
    "export { maxHeaderSize } from 'node:http';",
  ]) assert.match(inspect({ [file]: source }), /Native dispatch/);
  assert.match(inspect({ 'src/bff/run-reader.ts': "import { maxHeaderSize } from 'node:http';" }), /Native dispatch/);
});

test('extracted server handlers retain exact capabilities', () => {
  assert.equal(inspect({ 'tools/server/run-routes.ts': 'new AbortController();' }), '');
  assert.equal(inspect({ 'tools/server/named-routes.ts': 'new AbortController();' }), '');
  assert.match(inspect({ 'tools/server/named-routes.ts': "import { createNamedRunTransport } from '#perfeng/bff';" }), /OWN-13/);
  assert.match(inspect({ 'tools/server/named-routes.ts': "import { request } from 'node:https';" }), /OWN-03|OWN-13/);
  assert.match(inspect({ 'tools/server/named-routes.ts': "import { startNamedProfile } from '#perfeng/bff-named-profile';" }), /OWN-13/);
  for (const file of ['tools/server/request-policy.ts', 'tools/server/session-routes.ts', 'tools/server/static-route.ts']) {
    assert.match(inspect({ [file]: 'new AbortController();' }), /OWN-03/);
    assert.match(inspect({ [file]: "import { request } from 'node:https';" }), /OWN-03|OWN-13/);
  }
  assert.match(inspect({ 'tools/server/run-routes.ts': "import { createRunTransport } from '#perfeng/bff';" }), /OWN-13/);
  assert.match(inspect({ 'tools/server/request-policy.ts': "import { IncomingMessage } from 'node:http';" }), /OWN-13.*type/);
});


test('private snapshot adapters cannot acquire ambient network or scheduling authority', () => {
  const file = 'src/bff/login/identity/snapshot-verifier.ts';
  for (const code of ['fetch("https://issuer.invalid")', 'setTimeout(() => {}, 10)', 'new AbortController()']) {
    assert.match(inspect({ [file]: code }, { [file]: 'adapter' }), /OWN-03/);
  }
});

test('key qualification entry may re-export its reviewed contract types without runtime port authority', () => {
  const entry = 'src/bff/login/identity/key-qualification-api.ts';
  const contract = 'src/bff/login/identity/signing-key-contracts.ts';
  const files = { [entry]: "export type { SigningKeySourceConfig } from './signing-key-contracts.ts';", [contract]: 'export interface SigningKeySourceConfig { readonly issuer: string; }' };
  assert.equal(inspect(files, { [entry]: 'entry', [contract]: 'port' }), '');
  assert.match(inspect({ ...files, [entry]: "export { SigningKeySourceConfig } from './signing-key-contracts.ts';" }, { [entry]: 'entry', [contract]: 'port' }), /OWN-01/);
});

test('verified exchange composes only the two reviewed factories without a general composition edge', () => {
  const file = 'src/bff/login/verified-code-exchange.ts';
  const raw = 'src/bff/login/code-exchange.ts';
  const verifier = 'src/bff/login/identity/resolved-pair-verifier.ts';
  const roles = { [file]: 'composition', [raw]: 'composition', [verifier]: 'composition' } as const;
  const files = { [raw]: 'export function createCodeExchange() {}', [verifier]: 'export function makeCodePairVerifier() {}' };
  assert.equal(inspect({ ...files, [file]: "import { createCodeExchange } from './code-exchange.ts'; import { makeCodePairVerifier } from './identity/resolved-pair-verifier.ts';" }, roles), '');
  for (const source of ["import * as raw from './code-exchange.ts';", "import('./code-exchange.ts');", "export { createCodeExchange } from './code-exchange.ts';", "import { unknownFactory } from './code-exchange.ts';"]) {
    assert.match(inspect({ ...files, [file]: source }, roles), /OWN-01/);
  }
});

test('verified delegation composes only the two reviewed factories without a general composition edge', () => {
  const file = 'src/bff/login/verified-delegation.ts';
  const raw = 'src/bff/login/delegated-exchange.ts';
  const verifier = 'src/bff/login/identity/resolved-delegated-verifier.ts';
  const roles = { [file]: 'composition', [raw]: 'composition', [verifier]: 'composition' } as const;
  const files = { [raw]: 'export function makeDelegatedExchange() {}', [verifier]: 'export function makeDelegatedVerifier() {}' };
  assert.equal(inspect({ ...files, [file]: "import { makeDelegatedExchange } from './delegated-exchange.ts'; import { makeDelegatedVerifier } from './identity/resolved-delegated-verifier.ts';" }, roles), '');
  for (const source of ["import * as raw from './delegated-exchange.ts';", "import('./delegated-exchange.ts');", "export { makeDelegatedExchange } from './delegated-exchange.ts';", "import { unknownFactory } from './delegated-exchange.ts';"]) {
    assert.match(inspect({ ...files, [file]: source }, roles), /OWN-01/);
  }
});


test('login delegation admits only its three exact constructors', () => {
  const file = 'src/bff/login/login-delegation.ts';
  const raw = 'src/bff/login/code-exchange.ts';
  const pair = 'src/bff/login/identity/resolved-pair-verifier.ts';
  const delegated = 'src/bff/login/verified-delegation.ts';
  const roles = { [file]: 'composition', [raw]: 'composition', [pair]: 'composition', [delegated]: 'composition' } as const;
  const files = { [raw]: 'export function createCodeExchange() {}', [pair]: 'export function makeCodePairVerifier() {}', [delegated]: 'export function makeVerifiedDelegation() {}' };
  assert.equal(inspect({ ...files, [file]: "import { createCodeExchange } from './code-exchange.ts'; import { makeCodePairVerifier } from './identity/resolved-pair-verifier.ts'; import { makeVerifiedDelegation } from './verified-delegation.ts';" }, roles), '');
  for (const source of ["import * as raw from './code-exchange.ts';", "import('./verified-delegation.ts');", "export { makeVerifiedDelegation } from './verified-delegation.ts';", "import { unknownFactory } from './code-exchange.ts';"]) assert.match(inspect({ ...files, [file]: source }, roles), /OWN-01/);
});

test('bounded body reader cannot acquire ambient dispatch, abort or timer authority', () => {
  for (const source of ['fetch("/")', 'new AbortController()', 'setTimeout(() => {}, 1)']) {
    assert.match(inspect({ 'src/bff/transport/bounded-body.ts': source }), /OWN-03/);
  }
});

test('shared token-endpoint modules reject flow-specific adapters and ports', () => {
  for (const name of ['token-post.ts', 'token-response.ts', 'token-envelope.ts']) {
    const findings = inspect({
      ['src/bff/login/token-endpoint/' + name]: "import '../protocol.ts'; import type { T } from '../verified-exchange-contracts.ts';",
      'src/bff/login/protocol.ts': 'export {};',
      'src/bff/login/verified-exchange-contracts.ts': 'export type T = string;',
    });
    assert.equal(findings.match(/OWN-14/g)?.length ?? 0, 2, findings);
  }
});

test('shared token-endpoint modules retain their reviewed neutral foundations', () => {
  assert.equal(inspect({
    'src/bff/login/token-endpoint/token-post.ts': "import { readBoundedUtf8 } from '../../transport/bounded-body.ts'; import type { T } from '../login-contracts.ts';",
    'src/bff/login/token-endpoint/token-response.ts': "import { decodeTokenEnvelope } from './token-envelope.ts'; import type { T } from '../login-contracts.ts';",
    'src/bff/login/token-endpoint/token-envelope.ts': 'export const decodeTokenEnvelope = () => undefined;',
    'src/bff/login/login-contracts.ts': 'export type T = string;',
    'src/bff/transport/bounded-body.ts': 'export const readBoundedUtf8 = () => undefined;',
  }), '');
});

test('named profile composes only the reviewed login and reader factories', () => {
  const profile = 'src/bff/named-profile.ts';
  const files = {
    'src/bff/login/login-delegation.ts': 'export function makeLoginDelegation() {}',
    'src/bff/transport.ts': 'export function createNamedRunTransport() {} export function createRunTransport() {}',
  };
  assert.equal(inspect({ ...files, [profile]: "import { makeLoginDelegation } from './login/login-delegation.ts'; import { createNamedRunTransport } from './transport.ts';" }), '');
  for (const code of [
    "import { createRunTransport } from './transport.ts';",
    "import * as T from './transport.ts';",
    "void import('./login/login-delegation.ts');",
  ]) assert.match(inspect({ ...files, [profile]: code }), /OWN-01/, code);
});

test('incoming tools can use only their named entry members in the reviewed import form', () => {
  const entry = '#perfeng/bff-named-profile';
  assert.equal(inspect({
    'tools/console-server.ts': `import { startNamedProfile } from '${entry}'; import type { NamedProfile, NamedProfileConfig } from '${entry}';`,
    'tools/server/named-routes.ts': `import type { NamedProfile } from '${entry}';`,
    'tools/serve-console.ts': `import { loadNamedTls } from '${entry}';`,
  }), '');
  for (const code of [
    `import { NamedProfile } from '${entry}';`,
    `import { startNamedProfile } from '${entry}';`,
    `import * as P from '${entry}';`,
    `void import('${entry}');`,
  ]) assert.match(inspect({ 'tools/server/named-routes.ts': code }), /OWN-13/, code);
  assert.match(inspect({ 'tools/console-server.ts': `import { loadNamedTls } from '${entry}';` }), /OWN-13/);
});


test('named session and request adapters can cancel work without acquiring native dispatch', () => {
  assert.equal(inspect({
    'src/bff/session.ts': 'const revoked = new AbortController(); setTimeout(() => revoked.abort(), 100);',
    'tools/server/run-routes.ts': 'AbortSignal.any([new AbortController().signal]);',
    'tools/server/named-routes.ts': 'AbortSignal.any([new AbortController().signal]);',
  }), '');
  assert.match(inspect({ 'src/bff/session.ts': 'fetch("/");' }), /OWN-03/);
  assert.match(inspect({ 'tools/preview.mjs': 'AbortSignal.any([]);' }), /OWN-03/);
});
