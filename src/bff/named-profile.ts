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
    const custody = new WeakMap<LoginDelegationSuccess, ReturnType<typeof bind>>();
    const login = await Effect.runPromise(Scope.provide(makeLoginDelegation({
      consoleOrigin,
      issuer,
      ca: readProtectedFile(config.issuerCaFile, 16_384, true),
      loginPrivateKeyPem: readProtectedFile(config.loginKeyFile, 16_384, true),
      delegatePrivateKeyPem: readProtectedFile(config.delegateKeyFile, 16_384, true),
    }, now, (observation, bearer) => { custody.set(observation, bind(bearer)); }), scope));

    return {
      begin: login.begin,
      read: sessions.read,
      logout: sessions.logout,
      async complete(target: string, cookies: readonly string[], previous: string | undefined, signal: AbortSignal) {
        const replacing = !!sessions.read(previous);
        const result = await Effect.runPromise(login.complete(target, cookies), { signal });
        if (!result.ok) return { clearCookie: result.clearCookie };
        const { clearCookie, returnIntent, validUntilMs } = result;
        const runs = custody.get(result);
        custody.delete(result);
        if (!runs || signal.aborted || (replacing && !sessions.read(previous))) return { clearCookie };
        const id = sessions.establish(previous, runs, validUntilMs);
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
