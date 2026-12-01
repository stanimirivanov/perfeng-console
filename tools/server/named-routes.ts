import type { IncomingMessage, ServerResponse } from 'node:http';
import type { NamedProfile } from '#perfeng/bff-named-profile';
import { COOKIE_ATTRIBUTES, SESSION_COOKIE, SESSION_PATH, readAllowed } from './request-policy.ts';

const INITIATION = /^\/console\/auth\/start(?:\?run=([a-z0-9-]{1,100}))?$/;
const CALLBACK = '/console/auth/callback';

export function matchesNamed(req: IncomingMessage): boolean {
  const path = req.url ?? '';
  return path === SESSION_PATH || path.startsWith(SESSION_PATH + '/') ||
    path.startsWith('/console/auth/');
}

/** Admit closed named routes and retain callback/cookie instructions server-side. */
export async function handleNamed(req: IncomingMessage, res: ServerResponse, profile: NamedProfile, id: string | undefined, origin: string): Promise<void> {
  const path = req.url ?? '';
  const end = (status: number): void => { res.writeHead(status).end(); };
  const json = (value: object): void => { res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value)); };
  if (path === SESSION_PATH && req.method === 'GET') {
    if (!readAllowed(req)) return end(403);
    const session = profile.read(id);
    return json(session ? { named: true, csrf: session.csrf } : { named: true });
  }
  if (req.method === 'POST' && (path === SESSION_PATH + '/logout' || INITIATION.test(path))) {
    if (req.headersDistinct.origin?.length !== 1 || req.headers.origin !== origin || req.headersDistinct['x-perfeng-csrf']?.length !== 1) return end(403);
    const csrf = req.headers['x-perfeng-csrf'];
    if (typeof csrf !== 'string') return end(403);
    if (path === SESSION_PATH + '/logout') {
      if (!profile.logout(id, csrf)) return end(403);
      res.setHeader('Set-Cookie', SESSION_COOKIE + '=' + COOKIE_ATTRIBUTES + '; Max-Age=0');
      return json({ named: true });
    }
    if (csrf !== 'login' || req.headers['transfer-encoding'] ||
        (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0')) return end(403);
    const runId = INITIATION.exec(path)?.[1];
    const begun = profile.begin(runId ? { kind: 'run', runId } : { kind: 'home' }, id);
    if (!begun) return end(400);
    res.setHeader('Set-Cookie', begun.setCookie);
    return json({ authorizationUrl: begun.authorizationUrl });
  }
  if (req.method === 'GET' && path.startsWith(CALLBACK + '?')) {
    if (req.headers['transfer-encoding'] ||
        (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0')) return end(400);
    const cancel = new AbortController();
    res.once('close', () => cancel.abort());
    const signal = AbortSignal.any([cancel.signal, profile.signal]);
    const result = await profile.complete(path, req.headersDistinct.cookie ?? [], signal);
    if (res.destroyed) return;
    const cookies = result.clearCookie ? [result.clearCookie] : [];
    if (result.id && result.path) {
      cookies.push(SESSION_COOKIE + '=' + result.id + COOKIE_ATTRIBUTES);
      res.setHeader('Set-Cookie', cookies);
      return void res.writeHead(303, { Location: result.path }).end();
    }
    if (cookies.length > 0) res.setHeader('Set-Cookie', cookies);
    return end(403);
  }
  return end(404);
}
