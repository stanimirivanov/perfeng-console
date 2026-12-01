import { randomBytes, timingSafeEqual } from 'node:crypto';

const secret = () => randomBytes(32).toString('base64url');

function matches(actual: string | undefined, expected: string): boolean {
  return actual?.length === expected.length &&
    Buffer.byteLength(actual) === expected.length &&
    timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

/** One in-memory operator grant per server startup. */
export function createSession(now = () => performance.now()) {
  const code = secret();
  const pairingEnd = now() + 300_000;
  let attempts = 0;
  let grant: {
    id: string;
    csrf: string;
    idleEnd: number;
    absoluteEnd: number;
  } | undefined;
  function valid(id: string | undefined) {
    if (!grant) return;
    if (now() >= Math.min(grant.idleEnd, grant.absoluteEnd)) {
      grant = undefined;
      return;
    }
    if (matches(id, grant.id)) return grant;
  }
  return {
    code,
    pair(candidate: string) {
      if (attempts >= 5 || now() >= pairingEnd) return;
      attempts++;
      if (!matches(candidate, code)) return;
      attempts = 5;
      const start = now();
      grant = { id: secret(), csrf: secret(), idleEnd: start + 900_000, absoluteEnd: start + 28_800_000 };
      return { id: grant.id, csrf: grant.csrf };
    },
    read(id: string | undefined) {
      const active = valid(id);
      if (!active) return;
      active.idleEnd = now() + 900_000;
      return { csrf: active.csrf };
    },
    logout(id: string | undefined, csrf: string | undefined) {
      const active = valid(id);
      if (!active || !matches(csrf, active.csrf)) return false;
      grant = undefined;
      return true;
    },
  };
}

/** Named sessions own a fixed read capability and cancel it when the signed grant ends. */
export function createNamedSessions<Reader>(now: () => number) {
  const sessions = new Map<string, {
    csrf: string;
    validUntilMs: number;
    runs: Reader;
    controller: AbortController;
    expiry: ReturnType<typeof setTimeout>;
  }>();
  const owner = new AbortController();
  let highWater = 0;

  function revoke(id: string) {
    const session = sessions.get(id);
    if (!session) return false;
    sessions.delete(id);
    clearTimeout(session.expiry);
    session.controller.abort();
    return true;
  }

  function stop() {
    owner.abort();
    for (const id of sessions.keys()) revoke(id);
  }

  function clock() {
    if (owner.signal.aborted) return;
    try {
      const time = now();
      if (Number.isSafeInteger(time) && time >= highWater) {
        highWater = time;
        return time;
      }
    } catch { /* An unavailable clock invalidates signed authority. */ }
    stop();
  }

  function read(id: string | undefined) {
    const time = clock();
    if (!id || time === undefined) return;
    const session = sessions.get(id);
    if (session && session.validUntilMs > time) {
      return { csrf: session.csrf, runs: session.runs, signal: session.controller.signal };
    }
    revoke(id);
  }

  return {
    signal: owner.signal,
    establish(previous: string | undefined, bind: (active: () => boolean) => Reader, validUntilMs: number) {
      const time = clock();
      if (time === undefined || !Number.isSafeInteger(validUntilMs) || validUntilMs <= time ||
          validUntilMs - time > 2_147_483_647) return;
      for (const [id, session] of sessions) if (session.validUntilMs <= time) revoke(id);
      if (previous ? !sessions.has(previous) : sessions.size >= 128) return;
      const id = secret();
      if (sessions.has(id)) return;
      const runs = bind(() => !!read(id));
      if (previous) revoke(previous);
      const expiry = setTimeout(() => revoke(id), validUntilMs - time).unref();
      sessions.set(id, { csrf: secret(), runs, validUntilMs, controller: new AbortController(), expiry });
      return id;
    },
    read,
    logout(id: string | undefined, csrf: string | undefined) {
      if (!id || !csrf) return false;
      const session = read(id);
      return !!session && matches(csrf, session.csrf) && revoke(id);
    },
    stop,
  };
}
