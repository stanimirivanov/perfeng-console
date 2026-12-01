import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { inspectImports } from './boundaries.ts';
import { publicImports, checkImportMaps } from './imports.ts';

const serverBuiltins = new Set(['node:crypto', 'node:events', 'node:fs/promises', 'node:https', 'node:path', 'node:url']);

const bundledBuiltins = new Set([...serverBuiltins, 'node:buffer', 'node:tls', 'node:stream', 'node:fs', 'node:module', 'node:http']);
const runtimePackages = new Set(['effect', 'effect/http/HttpClient', '@effect/platform-node/NodeHttpClient', '@effect/platform-node/NodeHttpIncomingMessage']);
const lockedRuntimeDirectories = new Set([
  'effect@4.1.2',
  '@effect+platform-node@4.1.2_effect@4.1.2_redis@6.3.1',
  '@effect+platform-node-shared@4.1.2_effect@4.1.2',
  'undici@8.12.4',
  'jose@6.2.17',
  'jsonc-parser@3.3.1',
]);

export const serverSources = new Set([
  'tools/serve-console.ts',
  'tools/console-server.ts',
  'tools/server/request-policy.ts',
  'tools/server/session-routes.ts',
  'tools/server/run-routes.ts',
  'tools/server/named-routes.ts',
  'src/bff/named-profile.ts',
  'src/bff/transport/bounded-body.ts',
  'src/bff/login/login-contracts.ts',
  'src/bff/login/transactions.ts',
  'src/bff/login/protocol.ts',
  'src/bff/login/client-assertion.ts',
  'src/bff/login/token-endpoint/token-post.ts',
  'src/bff/login/token-endpoint/token-envelope.ts',
  'src/bff/login/token-endpoint/token-response.ts',
  'src/bff/login/code-exchange.operation.ts',
  'src/bff/login/code-exchange.ts',
  'src/bff/login/identity/signing-key-contracts.ts',
  'src/bff/login/identity/snapshot-contracts.ts',
  'src/bff/login/identity/signing-key-get.ts',
  'src/bff/login/identity/strict-json.ts',
  'src/bff/login/identity/signing-key.ts',
  'src/bff/login/identity/jwks-admission.ts',
  'src/bff/login/identity/signing-key-source.ts',
  'src/bff/login/identity/key-policy.ts',
  'src/bff/login/identity/signing-key-store.ts',
  'src/bff/login/identity/signing-key-resolver.ts',
  'src/bff/login/identity/epoch.ts',
  'src/bff/login/identity/token-profile.ts',
  'src/bff/login/identity/code-pair.ts',
  'src/bff/login/identity/snapshot-verifier.ts',
  'src/bff/login/identity/resolved-pair.operation.ts',
  'src/bff/login/identity/resolved-pair-verifier.ts',
  'src/bff/login/delegated-exchange-contracts.ts',
  'src/bff/login/delegated-exchange.operation.ts',
  'src/bff/login/delegated-exchange.ts',
  'src/bff/login/identity/delegated-snapshot-verifier.ts',
  'src/bff/login/identity/resolved-delegated.operation.ts',
  'src/bff/login/identity/resolved-delegated-verifier.ts',
  'src/bff/login/verified-delegation-contracts.ts',
  'src/bff/login/verified-delegation.operation.ts',
  'src/bff/login/verified-delegation.ts',
  'src/bff/login/login-delegation-contracts.ts',
  'src/bff/login/login-delegation.operation.ts',
  'src/bff/login/login-delegation.ts',
  'tools/server/static-route.ts',
  'src/bff/public-api.ts',
  'src/bff/config-public-api.ts',
  'tools/public-api.ts',
  'src/shared/contracts/public-api.ts',
  'src/bff/csp.ts',
  'src/bff/session.ts',
  'src/bff/config.ts',
  'src/bff/transport.ts',
  'src/bff/transport-result.ts',
  'src/bff/run-reader.ts',
  'src/bff/runs.ts',
  'src/generated/transitions.ts',
  'src/generated/run.ts',
  'src/generated/validators.mjs',
  'src/shared/contracts/observation.ts',
]);

/** Bundle the reviewed server entry and enforce its complete runtime closure. */
export async function bundleServer(root: string) {
  // Standalone packaging excludes verifier configs; validate its actual shared maps.
  const aliasErrors = checkImportMaps(root, false);
  if (aliasErrors.length) throw new Error(aliasErrors.join('\n'));
  const bundle = await build({
    absWorkingDir: root,
    entryPoints: ['tools/serve-console.ts'],
    bundle: true,
    format: 'esm',
    // jsonc-parser's UMD entry hides relative require calls from esbuild.
    mainFields: ['module', 'main'],
    platform: 'node',
    target: 'node26',
    metafile: true,
    write: false,
  });
  for (const file of Object.keys(bundle.metafile.inputs)) {
    const dependency = /^node_modules\/\.pnpm\/([^/]+)\//.exec(file)?.[1];
    if (dependency && lockedRuntimeDirectories.has(dependency)) continue;
    if (!serverSources.has(file)) throw new Error('Forbidden product input: ' + file);
    const source = ts.createSourceFile(file, readFileSync(join(root, file), 'utf8'), ts.ScriptTarget.Latest, true);
    inspectImports(source, (node, specifier) => {
      if (!specifier || !ts.isStringLiteralLike(specifier)) throw new Error('Computed product import: ' + file);
      const name = specifier.text;
      if (name === 'node:http' && ['tools/server/request-policy.ts', 'tools/server/session-routes.ts', 'tools/server/run-routes.ts', 'tools/server/named-routes.ts', 'tools/server/static-route.ts'].includes(file) &&
          ts.isImportDeclaration(node) && node.importClause?.isTypeOnly && !node.importClause.name && node.importClause.namedBindings &&
          ts.isNamedImports(node.importClause.namedBindings) && node.importClause.namedBindings.elements.length > 0 && node.importClause.namedBindings.elements.every(member => ['IncomingMessage', 'ServerResponse'].includes((member.propertyName ?? member.name).text))) return;
      const trustWire = ['src/bff/login/token-endpoint/token-post.ts', 'src/bff/login/identity/signing-key-get.ts'].includes(file);
      if (trustWire && name === 'node:http' && ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly &&
          !node.importClause?.name && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings) &&
          node.importClause.namedBindings.elements.length === 1 &&
          (node.importClause.namedBindings.elements[0]?.propertyName ?? node.importClause.namedBindings.elements[0]?.name)?.text === 'maxHeaderSize') return;
      if ((trustWire && name === 'effect/http/HttpClientRequest') ||
          (file === 'src/bff/run-reader.ts' && name === 'effect/http/HttpClientError' && ts.isImportDeclaration(node) && node.importClause?.isTypeOnly) ||
          (file === 'src/bff/login/identity/token-profile.ts' && name === 'jose') ||
          (file === 'src/bff/login/identity/strict-json.ts' && name === 'jsonc-parser')) return;
      if (serverBuiltins.has(name) || (file === 'src/bff/config.ts' && name === 'node:fs') || (file.startsWith('src/bff/') && runtimePackages.has(name))) return;
      const target = publicImports[name] ?? (name.startsWith('.') ? relative(root, resolve(root, dirname(file), name)) : name);
      if (target.startsWith('src/shared/contracts/') &&
          !(ts.isImportDeclaration(node) && node.importClause?.isTypeOnly === true) &&
          !(file.startsWith('src/shared/contracts/') && ts.isExportDeclaration(node) && node.isTypeOnly))
        throw new Error('Type-only product contract: ' + target);
      if (!serverSources.has(target)) throw new Error('Forbidden product input: ' + target);
    }, (_node, _rule, reason) => { throw new Error(file + ': ' + reason); });
  }
  for (const output of Object.values(bundle.metafile.outputs)) {
    for (const dependency of output.imports) {
      if (!dependency.external || !bundledBuiltins.has(dependency.path)) throw new Error('Unbundled product dependency: ' + dependency.path);
    }
  }
  return bundle.outputFiles[0]!.text;
}
