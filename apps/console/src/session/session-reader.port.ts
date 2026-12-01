import type { Effect } from 'effect';

export type SessionReply = {
  mode: 'paired';
  csrf: string;
  named?: true;
} | { mode: 'pairing' | 'named' | 'unavailable'; } | {
  mode: 'redirect';
  follow: () => void;
};
export type SessionRead = (action?: 'pair' | 'logout' | 'login', credential?: string) => Effect.Effect<SessionReply>;
