import { Effect, Option, Semaphore } from 'effect';
import type { Scope } from 'effect';
import { createCodeExchange } from './code-exchange.ts';
import { makeCodePairVerifier } from './identity/resolved-pair-verifier.ts';
import { makeVerifiedDelegation } from './verified-delegation.ts';
import type { VerifiedDelegationSuccess } from './verified-delegation-contracts.ts';
import { consumeLoginDelegation } from './login-delegation.operation.ts';
import type { LoginDelegation, LoginDelegationConfig, LoginDelegationDependencies, LoginDelegationResult, RetainLoginBearer } from './login-delegation-contracts.ts';

/** Unmounted consumed-login custody owner; creates no authenticated session or service grant.
 *
 * @param config - Trusted fixed issuer/transport and separate login/delegate keys, captured at factory call.
 * @param now - Epoch milliseconds for signing, verification and source-expiry fences; protocol time stays separate.
 * @param retain - Optional product owner retaining delegated custody after all login fences.
 * @returns A scoped acquisition Effect. Login/delegate construction errors enter its Error channel on execution;
 * complete retains credential custody through verification and returns minimal observations plus server-only cookie instructions.
 */
export function makeLoginDelegation(config: LoginDelegationConfig, now = Date.now, retain?: RetainLoginBearer): Effect.Effect<LoginDelegation, Error, Scope.Scope> {
  const { loginPrivateKeyPem, delegatePrivateKeyPem, ...captured } = { ...config };
  return Effect.gen(function* () {
    const scope = yield* Effect.scope;
    let active = true;
    const isActive = () => active && scope.state._tag !== 'Closed';
    const exchange = yield* Effect.acquireRelease(
      Effect.try({ try: () => createCodeExchange({ ...captured, privateKeyPem: loginPrivateKeyPem }, now), catch: () => new Error('Invalid login delegation configuration') }),
      owner => Effect.sync(() => { active = false; owner.stop(); }),
    );
    const verifier = yield* makeCodePairVerifier({ ...captured, now });
    // Keep exact bytes keyed to the verified operation that produced them, including across concurrent callbacks.
    const custody = new WeakMap<VerifiedDelegationSuccess, string>();
    const delegation = yield* makeVerifiedDelegation({ ...captured, privateKeyPem: delegatePrivateKeyPem }, now,retain ? (observation, bearer) => { custody.set(observation, bearer); } : undefined);
    yield* Effect.addFinalizer(() => Effect.sync(() => { active = false; exchange.stop(); delegation.stop(); }));
    const callers = Semaphore.makeUnsafe(32);
    const deps: LoginDelegationDependencies = {
      issuer: captured.issuer,
      active: isActive,
      now,
      exchange: exchange.complete,
      verifyPair: verifier.verify,
      delegate: delegation.delegate,
      ...(retain ? { retain(login, verified) {
        const bearer = custody.get(verified);
        if (!bearer) return false;
        custody.delete(verified);
        retain(login, bearer);
        return true;
      } } : {}),
    };
    return {
      begin: (intent, context) => isActive() ? exchange.begin(intent, context) : undefined,
      complete(target, cookies) {
        const operation = consumeLoginDelegation(deps, target, [...cookies]);
        return Effect.map(callers.withPermitsIfAvailable(1)(operation), result => Option.getOrElse(result, (): LoginDelegationResult => ({ ok: false, reason: 'unavailable' })));
      },
      stop() { active = false; exchange.stop(); delegation.stop(); },
    };
  });
}
