import { Effect } from 'effect';
import type { SessionRead, SessionReply } from './session-reader.port';

const endpoint = '/console/api/session';

export const sessionRequest: SessionRead = (action, credential) => {
  return Effect.tryPromise(async (signal): Promise<SessionReply> => {
    const target = action === 'login'
      ? '/console/auth/start' + (credential ? '?run=' + encodeURIComponent(credential) : '')
      : action ? endpoint + '/' + action : endpoint;
    const response = await fetch(target, {
      signal,
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      ...(action === 'login' ? { method: 'POST', headers: { 'X-Perfeng-CSRF': 'login' } } : action ? {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Perfeng-CSRF': action === 'pair' ? 'pair' : credential ?? '' },
        body: action === 'pair' ? JSON.stringify({ code: credential }) : '{}',
      } : { headers: { 'X-Perfeng-CSRF': 'read' } }),
    });
    if (!response.ok) {
      throw new Error('Session request rejected');
    }
    const value: unknown = await response.json();
    if (!value || typeof value !== 'object') {
      throw new Error('Invalid session reply');
    }
    if (action === 'login') {
      if (!('authorizationUrl' in value) || typeof value.authorizationUrl !== 'string') {throw new Error('Invalid sign-in reply');}
      const url = new URL(value.authorizationUrl);
      if (url.protocol !== 'https:' || url.username || url.password || url.hash) {throw new Error('Invalid sign-in reply');}
      return { mode: 'redirect', follow: () => { window.location.assign(url.href); } };
    }
    const named = 'named' in value && value.named === true;
    if ('csrf' in value && typeof value.csrf === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value.csrf)) {
      return { mode: 'paired', csrf: value.csrf, ...(named ? { named: true } : {}) };
    }
    if (action === 'pair') {
      throw new Error('Missing session grant');
    }
    return { mode: named ? 'named' : 'pairing' };
  }).pipe(Effect.timeout(3000), Effect.catch(() => Effect.succeed({ mode: 'unavailable' } as const)));
};
