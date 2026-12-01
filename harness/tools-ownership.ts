import ts from 'typescript';

// Issue #61: incoming listeners are distinct from the qualified upstream transport.
export const toolRoles = {
  'tools/console-server.ts': 'adapter',
  'tools/server/request-policy.ts': 'adapter',
  'tools/server/session-routes.ts': 'adapter',
  'tools/server/run-routes.ts': 'adapter',
  'tools/server/named-routes.ts': 'adapter',
  'tools/server/static-route.ts': 'adapter',
  'tools/serve-console.ts': 'composition',
  'tools/preview.mjs': 'adapter',
  'tools/public-api.ts': 'entry',
} as const;

const imports: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  'tools/console-server.ts': {
    'node:https': ['createServer', 'Server'],
    'node:url': ['fileURLToPath'],
    'node:events': ['once'],
    '#perfeng/bff-session': ['createSession'],
    '#perfeng/bff-named-profile': ['startNamedProfile', 'NamedProfile', 'NamedProfileConfig'],
    './server/request-policy.ts': ['requestAllowed', 'sessionId', 'SESSION_PATH'],
    './server/session-routes.ts': ['handleSession'],
    './server/named-routes.ts': ['handleNamed', 'matchesNamed'],
    './server/run-routes.ts': ['handleRun', 'matchesRun', 'RunReader'],
    './server/static-route.ts': ['handleStatic'],
  },
  'tools/server/request-policy.ts': { 'node:http': ['IncomingMessage'] },
  'tools/server/session-routes.ts': {
    'node:http': ['IncomingMessage', 'ServerResponse'],
    '#perfeng/bff-session': ['createSession'],
    './request-policy.ts': ['SESSION_COOKIE', 'COOKIE_ATTRIBUTES', 'SESSION_PATH', 'readAllowed'],
  },
  'tools/server/run-routes.ts': {
    './request-policy.ts': ['readAllowed'],
    'node:http': ['IncomingMessage', 'ServerResponse'],
    '#perfeng/bff-runs': ['artifactObservation', 'runObservation', 'RunResult', 'ArtifactResult', 'ReportResult'],
  },
  'tools/server/named-routes.ts': {
    'node:http': ['IncomingMessage', 'ServerResponse'],
    '#perfeng/bff-named-profile': ['NamedProfile'],
    './request-policy.ts': ['COOKIE_ATTRIBUTES', 'SESSION_COOKIE', 'SESSION_PATH', 'readAllowed'],
  },
  'tools/server/static-route.ts': {
    'node:http': ['IncomingMessage', 'ServerResponse'],
    'node:fs/promises': ['readFile'],
    'node:path': ['resolve'],
    '#perfeng/bff-csp': ['renderConsoleHtml'],
  },
  'tools/serve-console.ts': {
    'node:fs/promises': ['readFile'],
    './console-server.ts': ['startConsole', 'startNamedConsole'],
    '#perfeng/bff-named-profile': ['loadNamedTls'],
    '#perfeng/bff': ['createRunTransport'],
  },
  'tools/preview.mjs': {
    'node:http': ['createServer'],
    'node:fs/promises': ['readFile'],
    'node:path': ['resolve', 'extname'],
    '#perfeng/bff-csp': ['renderConsoleHtml'],
  },
  'tools/public-api.ts': { './console-server.ts': ['startConsole', 'startNamedConsole'] },
};

/** Named member admission prevents createServer from admitting request/get or a namespace. */
export function toolImportError(file: string, node: ts.Node, specifier: string): string | undefined {
  const members = imports[file]?.[specifier];
  if (!members) return 'Review this exact tool import and its members; file roles grant no platform imports.';
  if (((specifier === 'node:http' && file !== 'tools/preview.mjs') || (file === 'tools/server/session-routes.ts' && specifier === '#perfeng/bff-session')) &&
      !(ts.isImportDeclaration(node) && node.importClause?.isTypeOnly))
    return 'Consume these declarations through declaration-level import type only.';
  if (ts.isImportDeclaration(node)) {
    const clause = node.importClause;
    if (clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings) &&
        clause.namedBindings.elements.length && clause.namedBindings.elements.every(member => {
      const name = (member.propertyName ?? member.name).text;
      if (!members.includes(name)) return false;
      if (specifier !== '#perfeng/bff-named-profile') return true;
      return name === 'NamedProfile' || name === 'NamedProfileConfig'
        ? clause.isTypeOnly : !clause.isTypeOnly && !member.isTypeOnly;
    })) return;
  }
  if (file === 'tools/public-api.ts' && ts.isExportDeclaration(node) && node.exportClause &&
      ts.isNamedExports(node.exportClause) && node.exportClause.elements.length > 0 &&
      node.exportClause.elements.every(member => members.includes(member.name.text) && !member.propertyName)) return;
  return 'Use only reviewed named imports/exports; namespaces, default, lazy and import-type namespace forms grant extra authority.';
}

/** Separate owners retain their existing import/qualification checks, not these server roles. */
export function separateToolOwner(path: string): boolean {
  return path === 'tools/qualification' || path === 'tools/user-guide';
}
export function toolGlobalAllowed(file: string, member: string): boolean {
  return ['tools/server/run-routes.ts', 'tools/server/named-routes.ts'].includes(file) && (member === 'AbortController' || member === 'AbortSignal');
}

/** The existing listener deadline is not permission to start an arbitrary global timer. */
export function toolListenerTimerAllowed(file: string, node: ts.Node, checker: ts.TypeChecker): boolean {
  if (file !== 'tools/console-server.ts') return false;
  const access = ts.isIdentifier(node) ? node.parent : node;
  const receiver = ts.isPropertyAccessExpression(access) && access.name === node ? access.expression :
    ts.isElementAccessExpression(access) ? access.expression : undefined;
  if (!receiver || !ts.isIdentifier(receiver)) return false;
  const variable = checker.getSymbolAtLocation(receiver)?.declarations?.find(ts.isVariableDeclaration);
  const call = variable?.initializer;
  if (!call || !ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) return false;
  const member = checker.getSymbolAtLocation(call.expression)?.declarations?.find(ts.isImportSpecifier);
  const declaration = member?.parent.parent.parent;
  return !!member && (member.propertyName ?? member.name).text === 'createServer' &&
    !!declaration && ts.isImportDeclaration(declaration) && ts.isStringLiteral(declaration.moduleSpecifier) &&
    declaration.moduleSpecifier.text === 'node:https';
}
