import { createLoginProtocol } from './protocol.ts';
import type { LoginProtocolConfig } from './protocol.ts';
import { createClientAssertion } from './client-assertion.ts';
import { createTokenPost } from './token-endpoint/token-post.ts';
import type { TokenPostConfig } from './token-endpoint/token-post.ts';
import { decodeCodeTokens } from './token-endpoint/token-response.ts';
import { exchangeCode } from './code-exchange.operation.ts';
export type { CodeExchangeResult } from './login-contracts.ts';

export interface CodeExchangeConfig extends LoginProtocolConfig, TokenPostConfig {
  readonly privateKeyPem: string;
}

/** Compose the private code exchange. Caller owns Effect execution/interruption;
 * stop retires authority, not a browser session or a provider-issued credential.
 *
 * @param config - Trusted protocol, transport and login signing-key configuration; validated during construction.
 * @param now - Epoch milliseconds for assertions and exchange observations; protocol elapsed time stays separate.
 * @returns An owner with synchronous begin/stop and lazy complete Effects carrying private unverified credentials.
 * @throws Error synchronously on configuration/construction failure, after retiring any partially acquired signer/protocol.
 */
export function createCodeExchange(config: CodeExchangeConfig, now = () => Date.now()) {
  let protocol: ReturnType<typeof createLoginProtocol> | undefined;
  let signer: ReturnType<typeof createClientAssertion> | undefined;
  try {
    const login = createLoginProtocol(config);
    protocol = login;
    const assertion = createClientAssertion({ issuer: config.issuer, clientId: 'perfeng-console-login', privateKeyPem: config.privateKeyPem }, now);
    signer = assertion;
    const wire = createTokenPost(config);
    let active = true;
    const dependencies = { admit: login.callback, issue: assertion.issue, post: wire.post, decode: decodeCodeTokens,active: () => active, now, redirectUri: config.consoleOrigin + '/console/auth/callback' };
    return {
      begin: (intent: unknown, context?: object) => active ? login.begin(intent, context) : undefined,
      complete: (target: string, cookies: readonly string[]) => exchangeCode(dependencies, target, [...cookies]),
      stop() { active = false; login.stop(); assertion.stop(); },
    };
  } catch {
    protocol?.stop(); signer?.stop();
    throw new Error('Invalid code exchange configuration');
  }
}
