import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { preflightCiTrial } from '../ci-trial.mjs';
import { decide, receiveEvidence } from '../review-loop.mjs';

const fixture = name => readFileSync(new URL('../fixtures/' + name, import.meta.url));
const snapshotBytes = fixture('codex-exit/snapshot.json');
const snapshot = JSON.parse(snapshotBytes);
const plan = fixture('review-loop/plan.json');
const evidenceBytes = fixture('review-loop/evidence.json');
const A = 'a'.repeat(40), B = 'b'.repeat(40), M = 'c'.repeat(40);
const testId = 'normalize';
const observation = {
  repo: snapshot.repo, item: snapshot.item, attempt: snapshot.attempt, trial_id: snapshot.trials[testId],
  start_shas: [A], end_sha: A, body: 'passed',
};
const check = changes => preflightCiTrial(snapshot, testId, { ...observation, ...changes });

function receive(row) {
  const evidence = JSON.parse(evidenceBytes);
  Object.assign(evidence.results[0], row);
  const bytes = Buffer.from(JSON.stringify(evidence));
  const received = receiveEvidence(snapshotBytes, () => [plan, bytes]);
  assert.ok(received.snapshot);
  return decide(Buffer.from(JSON.stringify(received.snapshot)), plan, bytes, null, { diagnostics: true });
}

test('a PR head copied into a row hides a merge checkout and a launcher failure from ordinary receipt', () => {
  const event = { head: A, base: B };
  const launch = { start_shas: [M], end_sha: M, body: 'not_run' };
  // Deliberately mislabeled input reproduces the limit of checking a submitted row alone.
  const legacy = receive({ tested_sha: event.head, status: 'fail' });
  assert.equal(legacy.reason, 'independent_review_required');
  assert.deepEqual(legacy.diagnostics.issues, [{ test_id: testId, reasons: ['fail'] }]);
  assert.throws(() => receive({ tested_sha: M, status: 'fail' }),
    error => error.report?.code === 'TESTED_SHA_MISMATCH');
  assert.deepEqual(check(launch), { checkout: 'target_mismatch', body: 'not_run', result: null });
});

test('only attributable body results supply row fields, and ordinary receipt still needs review', () => {
  for (const [body, status] of [['passed', 'pass'], ['assertion_failed', 'fail']]) {
    const { checkout, result } = check({ start_shas: [A, A], body });
    assert.equal(checkout, 'matched');
    assert.deepEqual(result, { test_id: testId, trial_id: observation.trial_id, attempt: 1, tested_sha: A, status });
    const report = receive(result);
    assert.equal(report.status, 'verify');
    assert.equal(report.diagnostics.review, 'not_received');
    assert.deepEqual(report.diagnostics.issues, status === 'pass' ? [] : [{ test_id: testId, reasons: ['fail'] }]);
  }
});

test('checkout observations distinguish absent, conflicting, moved and other targets', () => {
  for (const [starts, end, checkout] of [
    [[], A, 'missing_start'], [[A, M], A, 'conflicting_start'], [[M, A], M, 'conflicting_start'],
    [[A], M, 'head_moved'], [[M], A, 'head_moved'], [[A], null, 'missing_end'],
    [[M], M, 'target_mismatch'], [[B], B, 'target_mismatch'], [[M], null, 'target_mismatch'],
  ]) {
    assert.deepEqual(check({ start_shas: starts, end_sha: end }), { checkout, body: 'passed', result: null });
  }
});

test('matching checkout alone supplies neither a product failure nor a pass', () => {
  for (const body of ['not_run', 'unknown']) {
    assert.deepEqual(check({ body }), { checkout: 'matched', body, result: null });
  }
});

test('after the supervisor selects a different head, an earlier completed trial cannot supply its row', () => {
  const nextTarget = { ...snapshot, candidate_sha: B };
  assert.deepEqual(preflightCiTrial(nextTarget, testId, observation),
    { checkout: 'target_mismatch', body: 'passed', result: null });
});

test('another assignment, event metadata alone and malformed observations cannot supply a result', () => {
  for (const changes of [{ item: 'other' }, { attempt: 2 }, { trial_id: 'different' }]) {
    assert.throws(() => check(changes), error => error.report?.code === 'TRIAL_MISMATCH');
  }
  const { start_shas, ...withoutStart } = observation;
  assert.throws(() => preflightCiTrial(snapshot, testId, { ...withoutStart, head: A, base: B }),
    error => error.report?.code === 'MISSING_FIELD');
  assert.throws(() => check({ start_shas: ['A'] }), error => error.report?.code === 'INVALID_HASH');
  assert.throws(() => check({ body: 'job_failed' }), error => error.report?.code === 'INVALID_ENUM');
});
