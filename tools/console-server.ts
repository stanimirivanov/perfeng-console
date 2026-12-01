import { createServer } from 'node:https';
import type { Server } from 'node:https';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { createSession } from '#perfeng/bff-session';
import { startNamedProfile } from '#perfeng/bff-named-profile';
import type { NamedProfile, NamedProfileConfig } from '#perfeng/bff-named-profile';
import { requestAllowed, sessionId, SESSION_PATH } from './server/request-policy.ts';
import { handleSession } from './server/session-routes.ts';
import { handleNamed, matchesNamed } from './server/named-routes.ts';
import { handleRun, matchesRun } from './server/run-routes.ts';
import type { RunReader } from './server/run-routes.ts';
import { handleStatic } from './server/static-route.ts';

/** Loopback TLS settings plus optional local clock/read capabilities; port 0 selects an ephemeral port. */
export interface ConsoleServerOptions {
  readonly cert: Buffer;
  readonly key: Buffer;
  readonly port: number;
  readonly now?: () => number;
  readonly runs?: RunReader;
}
/** Caller owns shutdown. The one-use code must stay in the operator terminal. */
export interface ConsoleServerResult {
  readonly server: Server;
  readonly origin: string;
  readonly code: string;
}

// Existing local connection/request deadline; bounded waiting, not a benchmark duration.
const REQUEST_TIMEOUT_MS = 5_000;
// Keep Node's request-timeout checks periodic without adding an application timer.
const CONNECTION_CHECK_INTERVAL_MS = 1_000;

type TlsOptions = Pick<ConsoleServerOptions, 'cert' | 'key' | 'port'>;

/** Bind IPv4 loopback HTTPS and resolve after the actual port is available.
 * @param options TLS material and local capabilities; no bearer credential enters this interface.
 * @returns Running HTTPS handle, exact origin and private one-use pairing code.
 * @throws TLS setup or listener/bind errors; no partially ready handle is returned.
 */
export async function startConsole(options: ConsoleServerOptions): Promise<ConsoleServerResult> {
  const local = createSession(options.now);
  const started = await listen(options, { local, runs: options.runs });
  return { ...started, code: local.code };
}

/** Bind the named profile's dedicated TLS listener with the explicitly configured authority. */
export async function startNamedConsole(options: TlsOptions & NamedProfileConfig, now = Date.now) {
  const profile = await startNamedProfile(options, now);
  try {
    const started = await listen(options, { profile, origin: options.consoleOrigin });
    let profileStopped: Promise<void> | undefined;
    const stopProfile = () => profileStopped ??= profile.stop();
    let stopped: Promise<void> | undefined;
    function stop(): Promise<void> {
      return stopped ??= Promise.all([
        stopProfile(),
        new Promise<void>((resolve, reject) => {
          started.server.close(error => error ? reject(error) : resolve());
        }),
      ]).then(() => undefined);
    }
    started.server.once('close', () => {
      void stopProfile().catch(() => { console.error('[console-defect] Named profile cleanup failed'); });
    });
    return { ...started, stop };
  } catch (error) {
    await profile.stop();
    throw error;
  }
}

async function listen(options: TlsOptions, mode: {
  local: ReturnType<typeof createSession>;
  runs: RunReader | undefined;
} | {
  profile: NamedProfile;
  origin: string;
}) {
  const named = 'profile' in mode;
  let origin = named ? mode.origin : '';
  const root = fileURLToPath(new URL('../dist/apps/console/browser', import.meta.url));
  const server = createServer({ cert: options.cert, key: options.key, minVersion: 'TLSv1.2', requestTimeout: REQUEST_TIMEOUT_MS, connectionsCheckingInterval: CONNECTION_CHECK_INTERVAL_MS }, (req, res) => {
    // EventEmitter ignores returned promises; every request must have a terminal boundary.
    void (async () => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (named) res.setHeader('Referrer-Policy', 'no-referrer');
      const end = (status: number) => res.writeHead(status).end();
      if (!requestAllowed(req, origin)) return end(403);
      const id = sessionId(req);
      // The named route is wired to its session capability only.
      if (matchesRun(req, named)) return handleRun(req, res, () =>
        named ? mode.profile.read(id) : mode.local.read(id) && { runs: mode.runs });
      if (named && matchesNamed(req)) return handleNamed(req, res, mode.profile, id, origin);
      if (!named && (req.url === SESSION_PATH || req.url === SESSION_PATH + '/pair' || req.url === SESSION_PATH + '/logout'))
        return handleSession(req, res, mode.local, id, origin);
      return handleStatic(req, res, root);
    })().catch(() => {
      // Never reflect exceptions or write a second response after partial output.
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) { res.destroy(); return; }
      try {
        res.removeHeader('Set-Cookie');
        res.writeHead(500).end();
      } catch { res.destroy(); }
    });
  });
  server.setTimeout(REQUEST_TIMEOUT_MS, socket => socket.destroy());
  server.listen(options.port, named ? '0.0.0.0' : '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP address');
  if (!named) origin = 'https://127.0.0.1:' + address.port;
  return { server, origin };
}
