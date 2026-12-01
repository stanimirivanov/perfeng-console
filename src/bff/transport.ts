import { Effect } from 'effect';
import { run_RunId } from '#perfeng/validators';
import { loadUpstreamConfig, loadUpstreamTarget } from './config.ts';
import type { UpstreamConfig, UpstreamTarget } from './config.ts';
import { createRunReader } from './run-reader.ts';
import type { RunResult, ArtifactResult, ReportResult } from './transport-result.ts';

/** Compose protected config and the qualified adapter; expose safe public results. */
export function createRunTransport(config: UpstreamConfig) {
  const { token, ...target } = loadUpstreamConfig(config);
  const { getRun, listArtifacts } = bindRunReader(target, token);
  return { getRun, listArtifacts };
}

/** Bind only a verified named user's delegated credential to the fixed provider. */
export function createNamedRunTransport(config: UpstreamTarget) {
  const target = loadUpstreamTarget(config, true);
  return (delegatedToken: string, active: () => boolean) => bindRunReader(target, delegatedToken, active);
}

function bindRunReader(target: ReturnType<typeof loadUpstreamTarget>, token: string, active?: () => boolean) {
  const read = createRunReader(target, token, active);
  async function execute<Result, Error>(runId: string, operation: (id: string) => Effect.Effect<Result, Error>, signal?: AbortSignal): Promise<Result | {
    ok: false;
    reason: 'invalid_input' | 'aborted' | 'unavailable';
  }> {
    if (!run_RunId(runId)) return { ok: false, reason: 'invalid_input' };
    if (signal?.aborted) return { ok: false, reason: 'aborted' };
    try { return await Effect.runPromise(operation(runId), { signal }); }
    catch {
      if (signal?.aborted) return { ok: false, reason: 'aborted' };
      console.error('[transport-defect] Unexpected upstream operation failure');
      return { ok: false, reason: 'unavailable' };
    }
  }
  return {
    getRun: (id: string, signal?: AbortSignal): Promise<RunResult> => execute(id, read.getRun, signal),
    listArtifacts: (id: string, signal?: AbortSignal): Promise<ArtifactResult> => execute(id, read.listArtifacts, signal),
    getOriginalReport: (id: string, artifactId: string, signal?: AbortSignal): Promise<ReportResult> =>
      execute(id, runId => read.getOriginalReport(runId, artifactId), signal),
  };
}
