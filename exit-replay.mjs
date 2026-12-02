import { createHash } from 'node:crypto';
import {
  fields, hash, identifier, InputError, parseJson, positive, reject,
} from './cli.mjs';
import { maxLogBytes, releaseProfile, terminalEvent } from './codex-events.mjs';
import { decide } from './review-loop.mjs';

export const byteLimits = Object.freeze({
  envelope: 16 * 1024, events: maxLogBytes,
  snapshot: 1024 * 1024, plan: 1024 * 1024, evidence: 1024 * 1024, review: 1024 * 1024, counterexamples: 1024 * 1024,
});

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function checkSize(bytes, role) {
  if (!(bytes instanceof Uint8Array)) reject('BYTES_REQUIRED', role);
  if (bytes.length > byteLimits[role]) reject('INPUT_TOO_LARGE', role);
}

function parseEnvelope(bytes) {
  const run = parseJson(bytes, 'envelope', { exactIntegers: true });
  if (![1, 2].includes(run?.schema_version) || run.source !== 'codex-exec-json') reject('UNSUPPORTED_RUN_FORMAT', 'envelope');
  const common = 'schema_version source repo job_id candidate_sha plan_revision plan_sha256 attempt thread_id expected_exit_code process snapshot_sha256 log_sha256';
  fields(run, 'envelope', run.schema_version === 1 ? common : common + ' profile');
  if (run.schema_version === 2 && run.profile !== releaseProfile) reject('UNSUPPORTED_EVENT_PROFILE', 'envelope.profile');
  identifier(run.job_id, 'envelope.job_id');
  if (typeof run.thread_id !== 'string' ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(run.thread_id)) reject('INVALID_THREAD_ID', 'envelope.thread_id');
  hash(run.candidate_sha, 'envelope.candidate_sha', 40);
  for (const pin of ['plan_sha256', 'snapshot_sha256', 'log_sha256']) hash(run[pin], 'envelope.' + pin, 64);
  positive(run.attempt, 'envelope.attempt');
  positive(run.plan_revision, 'envelope.plan_revision');
  fields(run.process, 'envelope.process', 'exit_code signal');
  if (!Number.isInteger(run.expected_exit_code) || run.expected_exit_code < 0 || run.expected_exit_code > 255 ||
      run.process.exit_code !== run.expected_exit_code || run.process.signal !== null) {
    reject('PROCESS_RESULT_MISMATCH', 'envelope.process');
  }
  return run;
}

function matchTarget(run, snapshot, plan) {
  if (!snapshot || snapshot.repo !== run.repo || snapshot.item !== run.job_id ||
      snapshot.attempt !== run.attempt || snapshot.candidate_sha !== run.candidate_sha ||
      snapshot.plan_sha256 !== run.plan_sha256 || plan?.candidate?.sha !== run.candidate_sha ||
      plan.id !== run.job_id || plan.revision !== run.plan_revision) reject('RUN_TARGET_MISMATCH', 'envelope');
}

function matchPin(bytes, expected, role) {
  if (digest(bytes) !== expected) reject('RUN_PIN_MISMATCH', role);
}

function replayInputs(envelopeBytes, logBytes, snapshotBytes, planBytes, evidenceBytes, reviewBytes, counterexampleBytes) {
  checkSize(envelopeBytes, 'envelope');
  checkSize(logBytes, 'events');
  checkSize(snapshotBytes, 'snapshot');
  checkSize(planBytes, 'plan');
  if (evidenceBytes !== null) checkSize(evidenceBytes, 'evidence');
  if (reviewBytes !== null) checkSize(reviewBytes, 'review');
  if (counterexampleBytes !== undefined) checkSize(counterexampleBytes, 'counterexamples');
  const run = parseEnvelope(envelopeBytes);
  matchPin(logBytes, run.log_sha256, 'events');
  matchPin(snapshotBytes, run.snapshot_sha256, 'snapshot');
  matchPin(planBytes, run.plan_sha256, 'plan');
  const snapshot = parseJson(snapshotBytes, 'snapshot');
  const plan = parseJson(planBytes, 'plan');
  matchTarget(run, snapshot, plan);
  const terminal = terminalEvent(logBytes, run.thread_id, run.schema_version === 1 ? 'synthetic-v1' : run.profile);
  const exitCode = run.process.exit_code;
  if ((terminal === 'turn.completed') !== (exitCode === 0)) reject('TERMINAL_EXIT_MISMATCH', 'envelope.process');

  // A later review can change the snapshot without changing the identity of the captured run.
  const format = run.schema_version === 1 ? [1, run.source] : [2, run.source, run.profile];
  const id = digest(JSON.stringify([...format, run.repo, run.job_id, run.candidate_sha,
    run.plan_sha256, run.plan_revision, run.attempt, run.thread_id, run.log_sha256, terminal, exitCode]));
  const event = { kind: 'codex_exit', id };
  const decision = decide(snapshotBytes, planBytes, evidenceBytes, reviewBytes, { replayedExitId: id, counterexampleBytes });
  return {
    exit_evidence: { ...event, terminal, exit_code: exitCode },
    decision: exitCode === 0
      ? { status: decision.status, reason: decision.reason, proposal_id: decision.proposal?.id ?? null }
      : { status: 'blocked', reason: 'process_failed', proposal_id: null },
  };
}

// No exception or result exposes submitted text, property names, paths, commands or item IDs.
export function replay(envelopeBytes, logBytes, snapshotBytes, planBytes, evidenceBytes = null, reviewBytes = null, counterexampleBytes) {
  try {
    return replayInputs(envelopeBytes, logBytes, snapshotBytes, planBytes, evidenceBytes, reviewBytes, counterexampleBytes);
  } catch (error) {
    if (error instanceof InputError) {
      const location = /^(events\[\d+\])$/.exec(error.report.path)?.[1]
        ?? /^(events|envelope|snapshot|plan|evidence|review|counterexamples)(?:\.|$)/.exec(error.report.path)?.[1]
        ?? 'replay';
      throw new InputError(error.report.code, location);
    }
    throw new InputError('REPLAY_ERROR', 'replay');
  }
}
