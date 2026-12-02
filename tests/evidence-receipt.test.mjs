import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { InputError } from '../cli.mjs';
import { decide, receiveEvidence } from '../review-loop.mjs';

const path = name => fileURLToPath(new URL('../' + name, import.meta.url));
const files = ['fixtures/codex-exit/snapshot.json', 'fixtures/review-loop/plan.json',
  'fixtures/review-loop/evidence.json'].map(path);
const [template, plan, evidence] = files.map(name => readFileSync(name));
const bytes = value => Buffer.from(JSON.stringify(value));
const digest = raw => createHash('sha256').update(raw).digest('hex');
const receipt = (s, p, e) => receiveEvidence(s, () => [p, e]);
const hasCode = code => error => error instanceof InputError && error.report.code === code;

function run(args, cli = 'receipt-cli.mjs') {
  const result = spawnSync(process.execPath, [path(cli), ...args], { timeout: 10000 });
  assert.ifError(result.error);
  return result;
}

function expectRefusal(args, status, reason) {
  for (const flags of [[], ['--check']]) {
    const result = run([...flags, ...args]);
    assert.equal(result.status, status);
    assert.equal(result.stdout.length, 0);
    assert.deepEqual(result.stderr, Buffer.from(JSON.stringify({ reason }) + '\n'));
  }
}

test('the CLI emits only the reproducible first receipt, without changing any input', () => {
  const expected = { ...JSON.parse(template), evidence_sha256: digest(evidence) };
  assert.equal(expected.evidence_sha256, JSON.parse(readFileSync(path('fixtures/review-loop/snapshot.json'))).evidence_sha256);
  for (let i = 0; i < 2; i++) {
    const result = run(files);
    assert.equal(result.status, 0);
    assert.equal(result.stderr.length, 0);
    assert.deepEqual(result.stdout, Buffer.from(JSON.stringify(expected) + '\n'));
    assert.equal(decide(result.stdout, plan, evidence).reason, 'independent_review_required');
  }
  for (const [args, reason] of [
    [files.slice(0, 2), 'ARGUMENT_COUNT'],
    [[...files.slice(0, 2), '-'], 'EVIDENCE_REQUIRED'],
    [[path('fixtures/review-loop/snapshot.json'), ...files.slice(1)], 'RECEIPT_ALREADY_PINNED'],
    [[path('fixtures/independent-counterexample/snapshot.json'), ...files.slice(1)], 'UNSUPPORTED_SCHEMA'],
    [[files[0], files[1], path('fixtures/review-loop/no-such-evidence.json')], 'READ_ERROR'],
  ]) {
    expectRefusal(args, 2, reason);
  }
  assert.deepEqual(files.map(name => readFileSync(name)), [template, plan, evidence]);
});

test('the CLI emits only a hold reason when the supervisor closes the gate', () => {
  const dir = mkdtempSync(join(tmpdir(), 'evidence-receipt-'));
  const name = join(dir, 'snapshot.json');
  const absent = join(dir, 'absent.json');
  try {
    for (const gate of ['stop_all', 'policy_denied']) {
      writeFileSync(name, bytes({ ...JSON.parse(template), gate }));
      expectRefusal([name, absent, absent], 1, gate);
    }
  } finally {
    rmSync(name, { force: true });
    rmdirSync(dir);
  }
});

test('the digest covers the exact evidence bytes and a receipt preserves fail and missing', () => {
  const compact = bytes(JSON.parse(evidence));
  const spaced = Buffer.concat([compact, Buffer.from(' \r\n')]);
  assert.notEqual(digest(compact), digest(spaced));
  for (const raw of [compact, spaced]) {
    const { snapshot: candidate } = receipt(template, plan, raw);
    assert.deepEqual(candidate, { ...JSON.parse(template), evidence_sha256: digest(raw) });
    assert.throws(() => decide(bytes(candidate), plan, raw === compact ? spaced : compact),
      hasCode('ARTIFACT_PIN_MISMATCH'));
  }
  const [s, twoTests, raw] = partialPacket();
  const next = decide(bytes(receipt(s, twoTests, raw).snapshot), twoTests, raw, null, { diagnostics: true });
  assert.equal(next.status, 'verify');
  assert.equal(next.diagnostics.review, 'not_received');
  assert.deepEqual(next.diagnostics.issues, [
    { test_id: 'normalize', reasons: ['fail'] }, { test_id: 'manual-chart', reasons: ['missing'] },
  ]);
});

function partialPacket() {
  const p = JSON.parse(plan);
  p.required_test_ids.push('manual-chart');
  p.required_test_kinds['manual-chart'] = 'observed';
  const twoTests = bytes(p);
  const s = JSON.parse(template);
  s.plan_sha256 = digest(twoTests);
  s.trials['manual-chart'] = 'manual-chart-1';
  const e = JSON.parse(evidence);
  e.plan_sha256 = s.plan_sha256;
  e.results[0].status = 'fail';
  e.results[0].source = 'Synthetic raw log: example-run --dry-run';
  return [bytes(s), twoTests, bytes(e)];
}

test('--check emits the exact two-stage diagnostics, and stops when the receipt is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'receipt-check-'));
  const inputs = ['template.json', 'plan.json', 'evidence.json'].map(name => join(dir, name));
  const saved = join(dir, 'received.json');
  try {
    for (const [packet, reason] of [
      [[template, plan, evidence], 'independent_review_required'],
      [partialPacket(), 'incomplete_evidence'],
    ]) {
      packet.forEach((raw, i) => writeFileSync(inputs[i], raw));
      const checked = run(['--check', ...inputs]);
      assert.deepEqual(inputs.map(name => readFileSync(name)), packet);

      const staged = run(inputs);
      assert.equal(staged.status, 0);
      writeFileSync(saved, staged.stdout);
      const diagnostic = run(['--diagnostics', saved, ...inputs.slice(1), '-'], 'loop-cli.mjs');
      assert.equal(diagnostic.status, 1);
      assert.equal(checked.status, diagnostic.status);
      assert.deepEqual(checked.stdout, diagnostic.stdout);
      assert.equal(checked.stderr.length, 0);
      assert.ok(!checked.stdout.includes('receipt-check-'));
      assert.ok(!checked.stdout.includes('example-run'));
      const report = JSON.parse(checked.stdout);
      assert.equal(report.status, 'verify');
      assert.equal(report.reason, reason);
      assert.equal(report.diagnostics.review, 'not_received');
    }

    const s = JSON.parse(template);
    const p = JSON.parse(plan);
    const e = JSON.parse(evidence);
    p.candidate.sha = 'b'.repeat(40);
    s.candidate_sha = e.submitted_sha = p.candidate.sha;
    s.plan_sha256 = e.plan_sha256 = digest(bytes(p));
    [s, p, e].forEach((value, i) => writeFileSync(inputs[i], bytes(value)));
    expectRefusal(inputs, 2, 'TESTED_SHA_MISMATCH');
    writeFileSync(inputs[2], bytes({ ...e, results: [] }));
    expectRefusal(inputs, 2, 'EVIDENCE_WITHOUT_TRIAL');

    // This is a valid submission, but the receipt is held while its prerequisite is pending.
    const held = JSON.parse(template);
    held.items[0].depends_on = ['prerequisite'];
    held.items.push({ id: 'prerequisite', state: 'ready', depends_on: [] });
    [bytes(held), plan, evidence].forEach((raw, i) => writeFileSync(inputs[i], raw));
    expectRefusal(inputs, 1, 'unapproved_dependency');
  } finally {
    for (const name of [...inputs, saved]) rmSync(name, { force: true });
    rmdirSync(dir);
  }
});

test('a packet without a trial row cannot consume the first receipt of either attempt', () => {
  const s = JSON.parse(template);
  const raw = bytes({ ...JSON.parse(evidence), results: [] });
  const retry = { ...s, attempt: 2, trials: { normalize: 'normalize-2' },
    history: [{ attempt: 1, failed_test_ids: ['normalize'] }] };
  for (const input of [s, retry]) {
    assert.throws(() => receipt(bytes(input), plan, raw), hasCode('EVIDENCE_WITHOUT_TRIAL'));
  }
});
test('changing the plan or outer submission cannot reuse another candidate or trial', () => {
  const sha = 'b'.repeat(40);
  const p = JSON.parse(plan);
  p.candidate.sha = sha;
  const newPlan = bytes(p);
  const s = bytes({ ...JSON.parse(template), candidate_sha: sha, plan_sha256: digest(newPlan) });
  const e = JSON.parse(evidence);
  assert.throws(() => receipt(s, newPlan, evidence), hasCode('PLAN_SHA_MISMATCH'));
  e.plan_sha256 = digest(newPlan);
  assert.throws(() => receipt(s, newPlan, bytes(e)), hasCode('SUBMITTED_SHA_MISMATCH'));
  e.submitted_sha = sha;
  assert.throws(() => receipt(s, newPlan, bytes(e)), hasCode('TESTED_SHA_MISMATCH'));
  assert.throws(() => receipt(template, newPlan, evidence), hasCode('ARTIFACT_PIN_MISMATCH'));
  assert.throws(() => receipt(bytes({ ...JSON.parse(template), candidate_sha: sha }), plan, evidence),
    hasCode('PLAN_TARGET_MISMATCH'));
  const roundedAttempt = evidence.toString().replace('"attempt": 1', '"attempt": 1.0000000000000001');
  assert.throws(() => receipt(template, plan, Buffer.from(roundedAttempt)), hasCode('INVALID_INTEGER_LITERAL'));
  for (const [edits, reason] of [
    [{ trial_id: 'other-trial' }, 'TRIAL_MISMATCH'], [{ attempt: 2 }, 'TRIAL_MISMATCH'],
    [{ observed_at: '2026-01-01T09:04:01Z' }, 'OBSERVATION_OUTSIDE_ATTEMPT'],
  ]) {
    const submitted = JSON.parse(evidence);
    Object.assign(submitted.results[0], edits);
    assert.throws(() => receipt(template, plan, bytes(submitted)), hasCode(reason));
  }
});

test('a receipt cannot replace a pin, bypass a closed gate, or propose another item on a hold', () => {
  const s = JSON.parse(template);
  for (const pins of [{ evidence_sha256: digest(evidence) }, { review_sha256: '0'.repeat(64) },
    { evidence_sha256: digest(evidence), review_sha256: '0'.repeat(64) }]) {
    assert.throws(() => receipt(bytes({ ...s, ...pins }), plan, evidence), InputError);
  }
  const missingPin = { ...s };
  delete missingPin.evidence_sha256;
  assert.throws(() => receipt(bytes(missingPin), plan, evidence), hasCode('MISSING_FIELD'));
  assert.throws(() => receipt(template, plan, Buffer.from([0xff])), hasCode('INVALID_UTF8'));
  for (const gate of ['stop_all', 'policy_denied', 'manual', 'awaiting_confirmation', 'environment_blocked']) {
    const held = receiveEvidence(bytes({ ...s, gate }), () => assert.fail('read behind a closed gate'));
    assert.deepEqual(held, { reason: gate });
  }
  const items = [{ ...s.items[0], depends_on: ['prerequisite'] },
    { id: 'prerequisite', state: 'ready', depends_on: [] }];
  assert.deepEqual(receipt(bytes({ ...s, items }), plan, evidence), { reason: 'unapproved_dependency' });
  const repeat = { ...s, attempt: 2, history: [{ attempt: 1, failed_test_ids: ['normalize'] }] };
  const failed = JSON.parse(evidence);
  Object.assign(failed.results[0], { attempt: 2, status: 'fail' });
  assert.deepEqual(receipt(bytes(repeat), plan, bytes(failed)), { reason: 'repeated_failure' });
});
