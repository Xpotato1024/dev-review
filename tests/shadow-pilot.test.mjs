import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { InputError } from '../cli.mjs';
import { decide } from '../review-loop.mjs';

const read = name => readFileSync(new URL('../docs/pilots/pr-7/' + name + '.json', import.meta.url));
const encode = value => Buffer.from(JSON.stringify(value));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const planBytes = read('plan');
const evidenceBytes = read('evidence');
const snapshotBytes = read('snapshot');
const snapshot = JSON.parse(snapshotBytes);
const evidence = JSON.parse(evidenceBytes);

test('PR 7 native evidence refers to the saved observations for the frozen candidate and trial', () => {
  const bytes = read('observations');
  const receipt = JSON.parse(bytes);
  assert.equal(receipt.tested_sha, 'b18f7937fb3fb78d4c128116e8e60841c0f31416');
  assert.equal(receipt.plan_sha256, 'd3b7e5064c0f87186a90a6445e6f62e1ca22edbc5ecfdd60b31321fc5d485dec');
  assert.equal(receipt.repo, snapshot.repo);
  assert.equal(receipt.tested_sha, snapshot.candidate_sha);
  assert.equal(receipt.tested_tree, '068563818823bb44bd3dd090b0bdd408ef3255c7');
  assert.equal(receipt.plan_sha256, digest(planBytes));
  assert.equal(receipt.attempt, snapshot.attempt);
  assert.equal(receipt.started_at, snapshot.started_at);
  assert.ok(receipt.finished_at <= snapshot.as_of);
  assert.deepEqual(Object.keys(receipt.observations).sort(), JSON.parse(planBytes).required_test_ids.sort());
  for (const row of evidence.results) {
    const observation = receipt.observations[row.test_id];
    const last = row.test_id === 'demo-repeat' ? observation.runs.at(-1) : observation;
    assert.equal(row.observed_at, last.observed_at);
    assert.equal(row.artifact_sha256, digest(bytes));
  }
  const suite = receipt.observations['node-suite'];
  assert.equal(suite.exit_code, 0);
  assert.equal(suite.tests, 74);
  assert.equal(suite.pass, 74);
  for (const key of ['fail', 'cancelled', 'skipped', 'todo']) assert.equal(suite[key], 0);
  const independent = receipt.observations['independent-suite'];
  assert.equal(independent.exit_code, 0);
  assert.equal(independent.independentPass, 33);
  assert.equal(independent.pass_lines, 33);
  assert.equal(independent.unchanged, true);
  const repeat = receipt.observations['demo-repeat'];
  assert.equal(repeat.runs.length, 2);
  for (const run of repeat.runs) {
    assert.equal(run.exit_code, 0);
    assert.equal(run.expected_stage_order, true);
    assert.deepEqual([run.stages, run.main, run.probes, run.mismatches, run.premature_ready], [11, 7, 4, 0, 0]);
  }
  assert.equal(repeat.identical_stdout, true);
  assert.equal(repeat.runs[0].stdout_sha256, repeat.runs[1].stdout_sha256);
});

test('complete shadow observations still require an independent review', () => {
  assert.equal(snapshot.review_sha256, null);
  assert.equal(snapshot.event.kind, 'refresh');
  const decision = decide(snapshotBytes, planBytes, evidenceBytes, null);
  assert.equal(decision.status, 'verify');
  assert.equal(decision.reason, 'independent_review_required');
});

test('a missing required observation remains incomplete even when the reduced submission is pinned', () => {
  const partial = encode({ ...evidence, results: evidence.results.filter(row => row.test_id !== 'demo-repeat') });
  const decision = decide(encode({ ...snapshot, evidence_sha256: digest(partial) }), planBytes, partial, null);
  assert.equal(decision.status, 'verify');
  assert.equal(decision.reason, 'incomplete_evidence');
});

function checkRetarget(otherSha) {
  const plan = JSON.parse(planBytes);
  assert.notEqual(otherSha, snapshot.candidate_sha);
  const otherPlan = encode({ ...plan, candidate: { ...plan.candidate, sha: otherSha } });
  const otherPlanHash = digest(otherPlan);
  const relabelledPlan = { ...evidence, plan_sha256: otherPlanHash };
  for (const [submission, reason] of [
    [evidenceBytes, 'PLAN_SHA_MISMATCH'],
    [encode(relabelledPlan), 'SUBMITTED_SHA_MISMATCH'],
    [encode({ ...relabelledPlan, submitted_sha: otherSha }), 'TESTED_SHA_MISMATCH'],
  ]) {
    const target = encode({ ...snapshot, candidate_sha: otherSha, plan_sha256: otherPlanHash,
      evidence_sha256: digest(submission) });
    assert.throws(() => decide(target, otherPlan, submission, null),
      error => error instanceof InputError && error.report.code === reason);
  }
}

test('the parent candidate cannot reuse the captured bytes or relabel the outer submission', () => {
  checkRetarget(JSON.parse(planBytes).baseline.ref);
});

test('tree equivalence does not turn this local observation into a run on the public commit', () => {
  checkRetarget('f96d8a1e4682868c76e4d2aa6531f1be291da443');
});
