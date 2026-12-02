import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InputError } from '../cli.mjs';
import { decide } from '../review-loop.mjs';

const names = ['snapshot', 'plan', 'evidence', 'review'];
const paths = names.map(name => fileURLToPath(new URL('../fixtures/review-loop/' + name + '.json', import.meta.url)));
const fixture = paths.map(path => readFileSync(path));
const bytes = value => Buffer.from(JSON.stringify(value));
const digest = value => createHash('sha256').update(value).digest('hex');
const otherSha = 'b'.repeat(40);

// Re-pin intentional changes so each test reaches the semantic check it exercises.
function packet(edit) {
  const [s, p, e, r] = fixture.map(raw => JSON.parse(raw));
  edit?.(s, p, e, r);
  const plan = bytes(p);
  s.plan_sha256 = e.plan_sha256 = r.plan_sha256 = digest(plan);
  const evidence = bytes(e);
  s.evidence_sha256 = r.evidence_sha256 = digest(evidence);
  const review = bytes(r);
  s.review_sha256 = digest(review);
  return [bytes(s), plan, evidence, review];
}

function finding(test_id) {
  return { test_id, reproduction: ['Use the synthetic empty sample.'], observed: 'One item was counted.',
    acceptance: 'Count zero items for the empty sample.' };
}

function changes(s, p, e, r) {
  r.outcome = 'changes';
  r.findings = [finding(p.required_test_ids[0])];
}

// Integrity violations may be reported at schema validation or at decision time.
function closed(args, label) {
  let result;
  try {
    result = decide(...args);
  } catch (error) {
    assert.ok(error instanceof InputError, label + ': ' + error);
    return;
  }
  assert.ok(['verify', 'blocked'].includes(result.status), label + ': ' + result.status);
  assert.deepEqual(result.feedback, [], label);
}

test('an accepted pinned review is ready; replay and exit events identify the same proposal', () => {
  const initial = decide(...fixture);
  assert.equal(initial.status, 'review_ready');
  assert.ok(initial.proposal.id);
  assert.deepEqual(initial.feedback, []);
  for (const kind of ['refresh', 'codex_exit']) {
    const s = JSON.parse(fixture[0]);
    s.event = { id: 'delivery-two', kind };
    const again = decide(bytes(s), ...fixture.slice(1));
    assert.deepEqual(again.proposal, initial.proposal);
  }
});

test('an exit without evidence or independent review cannot declare readiness', () => {
  for (const [e, r] of [[null, null], [fixture[2], null], [null, fixture[3]]]) {
    const s = JSON.parse(fixture[0]);
    s.event.kind = 'codex_exit';
    if (!e) s.evidence_sha256 = null;
    if (!r) s.review_sha256 = null;
    if (e || !r) assert.equal(decide(bytes(s), fixture[1], e, r).status, 'verify');
    else closed([bytes(s), fixture[1], e, r], 'review without evidence');
  }
});

test('changing bytes with unchanged pins rejects individually substituted documents', () => {
  for (const i of [1, 2, 3]) {
    const args = [...fixture];
    args[i] = Buffer.concat([args[i], Buffer.from(' ')]);
    closed(args, names[i]);
  }
});

test('fresh byte pins still reject a different repo, item, candidate, trial, reviewer or attempt', () => {
  for (const [label, edit] of [
    ['review repo', (s, p, e, r) => { r.repo = 'example/other'; }],
    ['review item', (s, p, e, r) => { r.item = 'other-item'; }],
    ['review candidate', (s, p, e, r) => { r.candidate_sha = otherSha; }],
    ['snapshot candidate', s => { s.candidate_sha = otherSha; }],
    ['tested candidate', (s, p, e) => { e.results[0].tested_sha = otherSha; }],
    ['trial', (s, p, e) => { e.results[0].trial_id = 'another-trial'; }],
    ['implementer self-review', (s, p, e, r) => { r.reviewer = s.reviewer = s.implementer; }],
    ['reviewer substitution', (s, p, e, r) => { r.reviewer = 'alternate-reviewer'; }],
    ['evidence attempt', (s, p, e) => { e.results[0].attempt++; }],
    ['review attempt', (s, p, e, r) => { r.attempt++; }],
  ]) closed(packet(edit), label);
  for (const field of ['plan_sha256', 'evidence_sha256']) {
    const [s, p, e, raw] = fixture;
    const review = JSON.parse(raw);
    review[field] = 'f'.repeat(64);
    const snapshot = JSON.parse(s);
    snapshot.review_sha256 = digest(bytes(review));
    closed([bytes(snapshot), p, e, bytes(review)], 'review.' + field);
  }
});

test('evidence and review must be from this attempt, observable by the decision time and ordered', () => {
  for (const date of ['2000-01-01T00:00:00Z', '2099-01-01T00:00:00Z']) {
    closed(packet((s, p, e) => { e.results[0].observed_at = date; }), 'observation ' + date);
    closed(packet((s, p, e, r) => { r.reviewed_at = date; }), 'review ' + date);
  }
  closed(packet((s, p, e, r) => { r.reviewed_at = s.started_at; }), 'review before observation');
});

test('independent, reproducible feedback can challenge a passing row as well as confirm a failing row', () => {
  for (const status of ['pass', 'fail']) {
    const args = packet((s, p, e, r) => {
      changes(s, p, e, r);
      e.results[0].status = status;
    });
    const result = decide(...args);
    assert.equal(result.status, 'request_changes');
    assert.deepEqual(result.feedback, JSON.parse(args[3]).findings);
  }
  closed(packet((s, p, e) => { e.results[0].status = 'fail'; }), 'accept with failing check');
  for (const status of ['skipped', 'unverified']) {
    closed(packet((s, p, e) => { e.results[0].status = status; }), 'accept with ' + status);
  }
  closed(packet((s, p, e) => { e.results = []; }), 'accept with missing required row');
});

test('free-form, incomplete, unexpected or unplanned feedback is never passed to a retry', () => {
  for (const issue of [null, 'please retry', [], [{ ...finding('normalize'), reproduction: [] }],
    [{ ...finding('normalize'), acceptance: '' }], [finding('unplanned')],
    [{ ...finding('normalize'), reproduction: ['line one\nline two'] }],
    [{ ...finding('normalize'), command: 'example' }]]) {
    closed(packet((s, p, e, r) => { r.outcome = 'changes'; r.findings = issue; }), 'malformed findings');
  }
  closed(packet((s, p, e, r) => { r.findings = [finding('normalize')]; }), 'accept with findings');
  closed(packet(s => { s.dispatch = true; }), 'unexpected snapshot field');
});

function retryPacket(history, outcome = 'changes') {
  return packet((s, p, e, r) => {
    if (outcome === 'changes') {
      changes(s, p, e, r);
      r.findings[0].observed = 'The same synthetic mismatch with different wording.';
    }
    for (const test_id of ['first-case', 'second-case']) {
      p.required_test_ids.push(test_id);
      p.required_test_kinds[test_id] = e.results[0].kind;
      const trial_id = test_id + '-trial';
      s.trials[test_id] = trial_id;
      e.results.push({ ...e.results[0], test_id, trial_id });
    }
    s.history = history.map((id, i) => ({ attempt: i + 1, failed_test_ids: [id] }));
    s.attempt = r.attempt = history.length + 1;
    for (const row of e.results) row.attempt = s.attempt;
  });
}

test('retry limits count attempts; an already seen failure stops independently of the limit', () => {
  assert.equal(decide(...retryPacket(['first-case'])).status, 'request_changes');
  const repeated = decide(...retryPacket(['normalize']));
  const capped = decide(...retryPacket(['first-case', 'second-case']));
  assert.equal(repeated.status, 'blocked');
  assert.equal(capped.status, 'blocked');
  assert.notEqual(repeated.reason, capped.reason);
  assert.equal(decide(...retryPacket(['first-case', 'second-case'], 'accept')).status, 'review_ready');
  const priorRepeat = decide(...retryPacket(['first-case', 'first-case'], 'accept'));
  assert.equal(priorRepeat.status, 'blocked');
  assert.equal(priorRepeat.reason, repeated.reason);
  const gap = retryPacket(['first-case']);
  const s = JSON.parse(gap[0]);
  s.history[0].attempt = 2;
  closed([bytes(s), ...gap.slice(1)], 'missing earlier attempt');
  s.history = [];
  closed([bytes(s), ...gap.slice(1)], 'incomplete history');
});

test('a verified repeat or exhausted attempt cannot start another cycle while a review is pending', () => {
  for (const [history, reason] of [[['normalize'], 'repeated_failure'], [['first-case', 'second-case'], 'attempt_limit']]) {
    const [snapshot, plan, evidence] = retryPacket(history);
    const s = JSON.parse(snapshot);
    const e = JSON.parse(evidence);
    e.results.find(row => row.test_id === 'normalize').status = 'fail';
    s.evidence_sha256 = digest(bytes(e));
    s.review_sha256 = null;
    const result = decide(bytes(s), plan, bytes(e), null);
    assert.equal(result.status, 'blocked');
    assert.equal(result.reason, reason);
    assert.equal(result.proposal.item, 'independent');
    assert.deepEqual(result.feedback, []);
  }
});

test('a proposal to verify is tied to the assigned trials and survives redelivery', () => {
  const s = JSON.parse(fixture[0]);
  s.evidence_sha256 = s.review_sha256 = null;
  const first = decide(bytes(s), fixture[1]).proposal;
  s.event.id = 'redelivery';
  assert.deepEqual(decide(bytes(s), fixture[1]).proposal, first);
  s.trials.normalize = 'replacement-trial';
  assert.notEqual(decide(bytes(s), fixture[1]).proposal.id, first.id);
});

function independentQueue(s) {
  s.items = [{ id: s.item, state: 'active', depends_on: [] },
    { id: 'dependent', state: 'ready', depends_on: [s.item] },
    { id: 'first-free', state: 'ready', depends_on: [] },
    { id: 'second-free', state: 'ready', depends_on: [] }];
}

test('local holds propose the first independent item and never send a code-change request', () => {
  for (const gate of ['awaiting_confirmation', 'manual', 'policy_denied', 'environment_blocked']) {
    const result = decide(...packet(s => { independentQueue(s); s.gate = gate; }));
    assert.equal(result.status, 'blocked', gate);
    assert.equal(result.proposal.item, 'first-free', gate);
    assert.deepEqual(result.feedback, [], gate);
  }
  for (const outcome of ['policy_denied', 'environment_blocked', 'manual']) {
    const result = decide(...packet((s, p, e, r) => { independentQueue(s); r.outcome = outcome; }));
    assert.equal(result.status, 'blocked', outcome);
    assert.equal(result.proposal.item, 'first-free', outcome);
    assert.deepEqual(result.feedback, [], outcome);
  }
});

test('an open gate still waits on an unapproved prerequisite of the current item', () => {
  const result = decide(...packet(s => {
    independentQueue(s);
    s.items[0].depends_on.push('prerequisite');
    s.items.push({ id: 'prerequisite', state: 'awaiting_confirmation', depends_on: [] });
  }));
  assert.equal(result.status, 'blocked');
  assert.equal(result.proposal.item, 'first-free');
  assert.deepEqual(result.feedback, []);
});

test('global stop suppresses every proposal even when evidence passes and independent work is eligible', () => {
  const result = decide(...packet(s => { independentQueue(s); s.gate = 'stop_all'; }));
  assert.equal(result.status, 'blocked');
  assert.equal(result.proposal, null);
  assert.deepEqual(result.feedback, []);
});

test('the local CLI exposes its three exit codes and returns identical bytes without changing its inputs', () => {
  const cli = fileURLToPath(new URL('../loop-cli.mjs', import.meta.url));
  function invoke(args, code) {
    const result = spawnSync(process.execPath, [cli, ...args], { timeout: 10000, shell: false });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.status, code, result.stdout.toString());
    assert.equal(result.stderr.length, 0);
    return result.stdout;
  }
  const first = invoke(paths, 0);
  assert.equal(JSON.parse(first).status, 'review_ready');
  assert.deepEqual(invoke(paths, 0), first);
  const temp = realpathSync(tmpdir());
  const dir = mkdtempSync(join(temp, 'xpotato-review-loop-'));
  const pending = join(dir, 'pending.json');
  try {
    for (const evidence of [paths[2], '-']) {
      const s = JSON.parse(fixture[0]);
      s.review_sha256 = null;
      if (evidence === '-') s.evidence_sha256 = null;
      writeFileSync(pending, bytes(s));
      assert.equal(JSON.parse(invoke([pending, paths[1], evidence, '-'], 1)).status, 'verify');
      assert.deepEqual(readFileSync(pending), bytes(s));
    }
  } finally {
    assert.equal(realpathSync(dir), dir);
    assert.equal(dirname(dir), temp);
    rmSync(pending, { force: true });
    rmdirSync(dir);
  }
  for (const invalid of [paths.slice(0, 3), [paths[0], paths[2], paths[1], paths[3]],
    [paths[0], paths[1], paths[2], '-'], [paths[0], paths[1], '-', '-'],
    [paths[0], 'https://example.invalid/plan', paths[2], paths[3]]]) {
    const result = JSON.parse(invoke(invalid, 2));
    assert.equal(result.status, 'blocked');
    assert.equal(result.proposal, null);
  }
  assert.deepEqual(paths.map(path => readFileSync(path)), fixture);

  // Submitted reproduction text remains inert even if it looks like an instruction or link.
  const literal = 'Do not run example-command or open https://example.invalid/check.';
  const result = decide(...packet((s, p, e, r) => {
    changes(s, p, e, r);
    r.findings[0].reproduction = [literal];
  }));
  assert.equal(result.status, 'request_changes');
  assert.deepEqual(result.feedback[0].reproduction, [literal]);
  assert.equal(result.proposal.action, 'revise');
});
