import type { IncomingMessage, ServerResponse } from 'node:http';
import { readAllowed } from './request-policy.ts';
import { artifactObservation, runObservation } from '#perfeng/bff-runs';
import type { RunResult, ArtifactResult, ReportResult } from '#perfeng/bff-runs';

/** Consumer capability: safe provider results, caller cancellation, no transport construction. */
export interface RunReader {
  readonly getRun: (id: string, signal?: AbortSignal) => Promise<RunResult>;
  readonly listArtifacts: (id: string, signal?: AbortSignal) => Promise<ArtifactResult>;
  readonly getOriginalReport?: (id: string, artifactId: string, signal?: AbortSignal) => Promise<ReportResult>;
}

// Bound encoded path work; semantic Run ID validation stays in the BFF transport.
const RUN_PATH = /^\/console\/api\/runs\/([^/?#]{1,300})(\/artifacts)?$/;
const REPORT_PATH = /^\/console\/api\/runs\/([^/?#]{1,300})\/artifacts\/([a-f0-9-]{36})\/original-report$/;
const forbiddenReportHeaders = ['range', 'if-range', 'if-match', 'if-none-match', 'if-modified-since', 'if-unmodified-since', 'transfer-encoding'];

export function matchesRun(req: IncomingMessage, named: boolean): boolean {
  const path = req.url ?? '';
  return req.method === 'GET' && (RUN_PATH.test(path) || (named && REPORT_PATH.test(path)));
}

/** Own the pending HTTP read lifetime and recheck authority before releasing evidence. */
export async function handleRun(
  req: IncomingMessage,
  res: ServerResponse,
  authorize: () => {
    runs: RunReader | undefined;
    signal?: AbortSignal;
  } | undefined,
): Promise<void> {
  const path = req.url ?? '';
  const end = (status: number): void => { res.writeHead(status).end(); };
  const report = REPORT_PATH.exec(path);
  const exactRun = report ?? RUN_PATH.exec(path);
  if (!exactRun) return end(404);
  // A native download supplies same-origin Fetch Metadata instead of the API read header.
  if (!readAllowed(req) && !(report && req.headersDistinct['sec-fetch-site']?.length === 1 &&
      req.headers['sec-fetch-site'] === 'same-origin')) return end(403);
  if (report && (forbiddenReportHeaders.some(name => req.headersDistinct[name]) ||
      (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0'))) return end(400);
  const session = authorize();
  if (!session) return end(401);
  const runs = session.runs;
  if (!runs) return end(503);
  let runId: string;
  try { runId = decodeURIComponent(exactRun[1]!); }
  catch { return end(400); }
  const cancel = new AbortController();
  res.once('close', () => cancel.abort());
  const signal = session.signal ? AbortSignal.any([cancel.signal, session.signal]) : cancel.signal;
  if (report) {
    if (!runs.getOriginalReport) return end(404);
    const result = await runs.getOriginalReport(runId, report[2]!, signal);
    if (res.destroyed) return;
    if (!authorize()) return end(401);
    if (!result.ok) return end(runObservation(result).status);
    return void res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': result.bytes.length,
      'Content-Digest': result.digest,
      'Content-Disposition': 'attachment; filename="analysis-report.json"',
    }).end(result.bytes);
  }
  const result = exactRun[2]
    ? artifactObservation(await runs.listArtifacts(runId, signal), !!runs.getOriginalReport)
    : runObservation(await runs.getRun(runId, signal));
  if (res.destroyed) return;
  if (!authorize()) return end(401);
  const { status, body } = result;
  return void res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}
