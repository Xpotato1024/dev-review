import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { assess, validateEvidence } from '../cli.mjs';
import { compareBoundary } from '../docs/pilots/moon-sky-pr-1/boundary.mjs';
import { decide } from '../review-loop.mjs';

const read = name => readFileSync(new URL('../docs/pilots/moon-sky-pr-1/' + name, import.meta.url));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const planBytes = read('plan.json');
const evidenceBytes = read('evidence.json');
const snapshotBytes = read('snapshot.json');
const receiptBytes = read('observations.json');
const casesBytes = read('cases.json');
const plan = JSON.parse(planBytes);
const evidence = JSON.parse(evidenceBytes);
const snapshot = JSON.parse(snapshotBytes);
const receipt = JSON.parse(receiptBytes);

test('the archived trials bind the frozen plan, inputs, reference and exact Moon Sky candidate', () => {
  assert.equal(sha256(planBytes), '532074d264a348a1879c2e815ec7b1b0e0bd79c6e84d53ea0b001bbf33d42219');
  assert.equal(receipt.plan_sha256, sha256(planBytes));
  assert.equal(receipt.cases_sha256, sha256(casesBytes));
  assert.equal(plan.fixture.sha256, receipt.cases_sha256);
  assert.equal(receipt.oracle_sha256, sha256(read('boundary.mjs')));
  assert.equal(receipt.repo, 'xpotato-site/xpotato-moon-sky');
  assert.equal(receipt.pr, 1);
  assert.equal(receipt.repo, snapshot.repo);
  assert.equal(receipt.tested_sha, 'ec4f2162a74aefa601500d2511c7fa316e979053');
  assert.equal(receipt.tested_sha, plan.candidate.sha);
  assert.equal(receipt.tested_tree, 'ebbad889d86d8ba792d2bcf4e60b42372eba4283');
  assert.equal(receipt.base_sha, plan.baseline.ref);
  assert.equal(receipt.attempt, snapshot.attempt);
  assert.equal(receipt.started_at, snapshot.started_at);
  assert.ok(receipt.finished_at <= snapshot.as_of);
  for (const row of evidence.results) {
    assert.equal(row.artifact_sha256, sha256(receiptBytes));
    assert.equal(row.observed_at, receipt.observations[row.test_id].observed_at);
  }
  const suite = receipt.observations['geometry-suite'];
  assert.deepEqual([suite.exit_code, suite.tests, suite.pass, suite.fail, suite.cancelled, suite.skipped, suite.todo],
    [0, 5, 5, 0, 0, 0, 0]);
});

test('the integer reference reproduces two signed-direction disagreements one tick from the antipode', () => {
  const cases = JSON.parse(casesBytes);
  const boundary = receipt.observations['signed-antipode'];
  const replay = compareBoundary(cases, (from, to) =>
    boundary.rows.find(row => row.from === from && row.to === to).actual);
  assert.equal(replay.length, 11);
  assert.equal(boundary.checked, replay.length);
  assert.deepEqual(replay, boundary.rows);
  const failures = replay.filter(row => !row.pass);
  assert.equal(boundary.disagreements, failures.length);
  assert.deepEqual(failures.map(row => row.id), ['ulp-below', 'reverse-ulp-above']);
  for (const row of failures) {
    assert.equal(row.expected, 180 - 2 ** -45);
    assert.equal(row.actual, -180);
    assert.equal(row.circular_error_deg, 2 ** -45);
  }
});

test('the existing assessment reports both failed geometry and missing UI evidence and grants no review', () => {
  const outcomes = validateEvidence(plan, sha256(planBytes), evidence);
  const issues = assess(plan, outcomes).map(({ test_id, reasons }) => [test_id, reasons]);
  assert.deepEqual(issues, [
    ['geometry-suite', []], ['signed-antipode', ['fail']], ['manual-chart-ui', ['missing']],
  ]);
  assert.equal(snapshot.review_sha256, null);
  assert.equal(snapshot.event.kind, 'refresh');
  const result = decide(snapshotBytes, planBytes, evidenceBytes, null);
  assert.equal(result.status, 'verify');
  assert.equal(result.reason, 'incomplete_evidence');
});
