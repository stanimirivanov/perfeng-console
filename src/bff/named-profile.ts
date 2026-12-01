import { Effect, Exit, Scope } from 'effect';
import { readProtectedFile } from './config.ts';
import { makeLoginDelegation } from './login/login-delegation.ts';
import type { LoginDelegationSuccess } from './login/login-delegation-contracts.ts';
import { createNamedSessions } from './session.ts';
import { createNamedRunTransport } from './transport.ts';

export interface NamedProfileConfig {
  readonly consoleOrigin: string;
  readonly issuer: string;
  readonly issuerCaFile: string;
  readonly loginKeyFile: string;
  readonly delegateKeyFile: string;
  readonly upstreamOrigin: string;
  readonly upstreamCaFile: string;
}

export type NamedProfile = Awaited<ReturnType<typeof startNamedProfile>>;

/** Compose named trust and a fixed-origin per-session Control Plane read capability. */
export async function startNamedProfile(config: NamedProfileConfig, now = Date.now) {
  const scope = Scope.makeUnsafe();
  const close = () => Effect.runPromise(Scope.close(scope, Exit.succeed(undefined)));

  try {
    const { consoleOrigin, issuer } = config;
    // Cookies are scoped by hostname, even when two HTTPS origins use different ports.
    if (new URL(consoleOrigin).hostname === new URL(issuer).hostname) throw new Error();
    const bind = createNamedRunTransport({ origin: config.upstreamOrigin, caFile: config.upstreamCaFile });
    const sessions = createNamedSessions<ReturnType<typeof bind>>(now);
    const custody = new WeakMap<LoginDelegationSuccess, (active: () => boolean) => ReturnType<typeof bind>>();
    const login = await Effect.runPromise(Scope.provide(makeLoginDelegation({
      consoleOrigin,
      issuer,
      ca: readProtectedFile(config.issuerCaFile, 16_384, true),
      loginPrivateKeyPem: readProtectedFile(config.loginKeyFile, 16_384, true),
      delegatePrivateKeyPem: readProtectedFile(config.delegateKeyFile, 16_384, true),
    }, now, (observation, bearer) => { custody.set(observation, active => bind(bearer, active)); }), scope));

    // A cross-site callback carries the transaction cookie independently of the Strict session cookie.
    const replacements = new WeakMap<object, string>();
    return {
      signal: sessions.signal,
      begin(intent: unknown, previous: string | undefined) {
        if (!previous || !sessions.read(previous)) return login.begin(intent);
        const context = {};
        const begun = login.begin(intent, context);
        if (begun) replacements.set(context, previous);
        return begun;
      },
      read: sessions.read,
      logout: sessions.logout,
      async complete(target: string, cookies: readonly string[], signal: AbortSignal) {
        const result = await Effect.runPromise(login.complete(target, cookies), { signal }).catch(error => {
          if (!signal.aborted) throw error;
          return undefined;
        });
        if (!result) return {};
        if (!result.ok) return { clearCookie: result.clearCookie };
        const { clearCookie, context, returnIntent, validUntilMs } = result;
        const previous = context && replacements.get(context);
        const bindRuns = custody.get(result);
        custody.delete(result);
        if (!bindRuns || signal.aborted || (context && !previous)) return { clearCookie };
        const id = sessions.establish(previous, bindRuns, validUntilMs);
        const path = returnIntent.kind === 'run' ? '/runs/' + encodeURIComponent(returnIntent.runId) : '/';
        return { clearCookie, id, path };
      },
      stop() {
        sessions.stop();
        login.stop();
        return close();
      },
    };
  } catch {
    await close();
    throw new Error('Invalid named profile configuration');
  }
}

/** Admit named listener TLS material at the same protected mount boundary as its trust keys. */
export function loadNamedTls(certFile: string, keyFile: string) {
  return {
    cert: Buffer.from(readProtectedFile(certFile, 64 * 1024, true)),
    key: Buffer.from(readProtectedFile(keyFile, 16_384, true)),
  };
}
