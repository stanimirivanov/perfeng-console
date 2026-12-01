import { createHash } from 'node:crypto';
import { Data, Effect, Stream } from 'effect';
import * as HttpClient from 'effect/http/HttpClient';
import type { HttpClientError } from 'effect/http/HttpClientError';
import * as NodeHttpClient from '@effect/platform-node/NodeHttpClient';
import { NodeHttpIncomingMessage } from '@effect/platform-node/NodeHttpIncomingMessage';
import type { loadUpstreamTarget } from './config.ts';
import type { Run, Failure, RunResult, ArtifactResult, Artifacts, ReportResult } from './transport-result.ts';
import { run_Run, run_ArtifactCollection } from '#perfeng/validators';

class TransportFailure extends Data.TaggedError('TransportFailure')<{ readonly reason: Failure; }> {}
function isRun(value: unknown): value is Run { return run_Run(value); }
const fail = (reason: Failure) => Effect.fail(new TransportFailure({ reason }));
const REPORT_FORMAT = 'analysis-result/v1';
const ARTIFACT_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

/** Build a lazy, fixed-origin Run reader; the caller owns Effect execution. */
export function createRunReader(config: ReturnType<typeof loadUpstreamTarget>, token: string) {
  const { origin, ca, deadlineMs, maxResponseBytes } = config;
  const layer = NodeHttpClient.layerNodeHttpOptions({ ca, minVersion: 'TLSv1.2', rejectUnauthorized: true, keepAlive: false });

  function collect<E>(response: NodeHttpIncomingMessage<E>, limit: number) {
    return Effect.gen(function* () {
      let length = 0;
      const chunks: Uint8Array[] = [];
      yield* Stream.runForEach(response.stream, chunk => {
        length += chunk.byteLength;
        if (length > limit) return fail('invalid_response');
        chunks.push(chunk);
        return Effect.void;
      });
      return Buffer.concat(chunks, length);
    });
  }

  function read<Result>(runId: string, suffix: string, accept: string, consume: (response: NodeHttpIncomingMessage<HttpClientError>) => Effect.Effect<Result, TransportFailure | HttpClientError>) {
    return Effect.scoped(Effect.gen(function* () {
      const client = HttpClient.withScope(yield* HttpClient.HttpClient);
      const response = yield* client.get(new URL('/v1/runs/' + encodeURIComponent(runId) + suffix, origin).href, {
        headers: { authorization: 'Bearer ' + token, accept },
      });
      // Provider error bodies may carry secrets. Status alone maps to the Console outcome.
      if (response.status === 404) return yield* fail('not_found');
      if (response.status === 401 || response.status === 403) return yield* fail('forbidden');
      if (response.status === 429 || response.status >= 500) return yield* fail('unavailable');
      if (response.status !== 200 || !(response instanceof NodeHttpIncomingMessage)) return yield* fail('invalid_response');
      return yield* consume(response);
    })).pipe(Effect.provide(layer));
  }

  function settle<Result>(operation: Effect.Effect<Result, TransportFailure | HttpClientError>) {
    return operation.pipe(
      Effect.timeout(deadlineMs),
      Effect.catchTag('TimeoutError', () => fail('deadline')),
      Effect.catchTag('HttpClientError', () => fail('unavailable')),
      Effect.catchTag('TransportFailure', error => Effect.succeed({ ok: false as const, reason: error.reason })),
    );
  }

  function json<Result>(id: string, suffix: string, decode: (value: unknown) => Result) {
    return read(id, suffix, 'application/json', response => Effect.gen(function* () {
      // Normalized headers lose duplicate cardinality. Inspect the pinned Node source.
      const headers = response.source.headersDistinct;
      const media = headers['content-type'];
      if (media?.length !== 1 || media[0]?.split(';')[0]?.trim().toLowerCase() !== 'application/json' ||
        headers['content-encoding']) return yield* fail('invalid_response');
      const bytes = yield* collect(response, maxResponseBytes);
      return yield* Effect.try({
        try: () => decode(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))),
        catch: () => new TransportFailure({ reason: 'invalid_response' }),
      });
    }));
  }

  function list(id: string) {
    return json<ArtifactResult>(id, '/artifacts', value => {
      if (!run_ArtifactCollection(value)) return { ok: false, reason: 'invalid_response' };
      const { artifacts } = value as { artifacts: Artifacts; };
      return artifacts.every(artifact => artifact.runId === id)
        ? { ok: true, artifacts } : { ok: false, reason: 'invalid_response' };
    });
  }

  function originalReport(id: string, artifactId: string): Effect.Effect<ReportResult, TransportFailure | HttpClientError> {
    return Effect.gen(function* () {
      if (!ARTIFACT_ID.test(artifactId)) return { ok: false as const, reason: 'invalid_input' as const };
      const result = yield* list(id);
      if (!result.ok) return result;
      const matches = result.artifacts.filter(artifact => artifact.id === artifactId);
      const report = matches[0];
      if (!report || report.kind !== 'normalized' || report.mediaType !== 'application/json' ||
          report.format !== REPORT_FORMAT) return { ok: false as const, reason: 'not_found' as const };
      const { sha256, sizeBytes } = report;
      if (matches.length !== 1 || sizeBytes < 1 || sizeBytes > maxResponseBytes) return yield* fail('invalid_response');
      return yield* read(id, '/artifacts/' + artifactId + '/content', 'application/octet-stream', response => Effect.gen(function* () {
        const headers = response.source.headersDistinct;
        const expected = {
          'content-type': 'application/octet-stream',
          'content-length': String(sizeBytes),
          'content-digest': 'sha-256=:' + Buffer.from(sha256, 'hex').toString('base64') + ':',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'x-perfeng-evidence-media-type': 'application/json',
          'x-perfeng-evidence-format': REPORT_FORMAT,
          'x-perfeng-run-id': id,
          'x-perfeng-artifact-id': artifactId,
          'x-perfeng-artifact-run-id': id,
        };
        if (['content-encoding', 'content-range', 'location', 'content-location', 'etag'].some(name => headers[name]) ||
          Object.entries(expected).some(([name, value]) => headers[name]?.length !== 1 || headers[name][0] !== value)) {
          return yield* fail('invalid_response');
        }
        const bytes = yield* collect(response, sizeBytes);
        if (bytes.length !== sizeBytes || createHash('sha256').update(bytes).digest('hex') !== sha256) {
          return yield* fail('invalid_response');
        }
        return { ok: true as const, bytes, digest: expected['content-digest'] };
      }));
    });
  }

  return {
    getRun: (id: string) => settle(json<RunResult>(id, '', value => isRun(value) && value.id === id
      ? { ok: true, run: value } : { ok: false, reason: 'invalid_response' })),
    listArtifacts: (id: string) => settle(list(id)),
    getOriginalReport: (id: string, artifactId: string) => settle(originalReport(id, artifactId)),
  };
}
