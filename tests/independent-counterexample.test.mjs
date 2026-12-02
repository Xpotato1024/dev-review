import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { InputError } from '../cli.mjs';
import { decide } from '../review-loop.mjs';
import { replay } from '../exit-replay.mjs';

const root = new URL('../', import.meta.url);
const read = path => readFileSync(new URL('fixtures/' + path, root));
const bytes = value => Buffer.from(JSON.stringify(value));
const digest = data => createHash('sha256').update(data).digest('hex');
const current = read('independent-counterexample/snapshot.json');
const record = read('independent-counterexample/counterexamples.json');
const legacy = read('review-loop/snapshot.json');
const plan = read('review-loop/plan.json');
const evidence = read('review-loop/evidence.json');
const accept = read('review-loop/review.json');

function withRecord(edit) {
  const r = JSON.parse(record);
  edit(r);
  const data = bytes(r);
  return [bytes({ ...JSON.parse(current), open_counterexamples_sha256: digest(data) }), plan, evidence, accept,
    { counterexampleBytes: data }];
}

function held(s = current, r = accept) {
  return decide(s, plan, evidence, r, { counterexampleBytes: record });
}

function rejects(call, code) {
  assert.throws(call, error => error instanceof InputError && error.report.code === code);
}

test('an admitted independent case holds only this item; v1 findings still need a planned test', () => {
  assert.equal(decide(legacy, plan, evidence, accept).status, 'review_ready');
  const { proposed_test_id, ...details } = JSON.parse(record).findings[0];
  const unplanned = bytes({ ...JSON.parse(accept), outcome: 'changes', findings: [{ test_id: proposed_test_id, ...details }] });
  const old = bytes({ ...JSON.parse(legacy), review_sha256: digest(unplanned) });
  rejects(() => decide(old, plan, evidence, unplanned), 'INVALID_FINDING_ID');
  const decision = held();
  assert.equal(decision.status, 'blocked');
  assert.equal(decision.reason, 'open_counterexample');
  assert.equal(decision.required_action, 'confirm_and_refreeze');
  assert.equal(decision.proposal.item, 'independent');
  assert.equal(decision.proposal.action, 'consider_item');
  assert.deepEqual(decision.feedback, []);
  const redelivery = { ...JSON.parse(current), event: { kind: 'refresh', id: 'later-delivery' } };
  assert.deepEqual(held(bytes(redelivery)), decision);
  assert.notEqual(decide(...withRecord(r => { r.findings[0].observed += ' Another observation.'; })).proposal.id,
    decision.proposal.id);
});

test('the current snapshot and the independently pinned record are both required', () => {
  rejects(() => decide(current, plan, evidence, accept), 'ARTIFACT_PRESENCE_MISMATCH');
  rejects(() => decide(current, plan, evidence, accept, { counterexampleBytes: Buffer.concat([record, Buffer.from(' ')]) }),
    'ARTIFACT_PIN_MISMATCH');
  rejects(() => held(legacy), 'COUNTEREXAMPLE_SNAPSHOT_REQUIRED');
  const s = JSON.parse(current);
  delete s.open_counterexamples_sha256;
  rejects(() => held(bytes(s)), 'MISSING_FIELD');
  s.open_counterexamples_sha256 = null;
  rejects(() => held(bytes(s)), 'INVALID_HASH');
  rejects(() => decide(current, plan, null, accept, { counterexampleBytes: record }), 'ARTIFACT_PRESENCE_MISMATCH');
  rejects(() => decide(...withRecord(r => { r.findings = []; })), 'EMPTY_COUNTEREXAMPLES');
  rejects(() => decide(...withRecord(r => { r.state = 'closed'; })), 'UNKNOWN_FIELD');
});

test('even newly pinned records must match the frozen target, evidence, assigned reviewer and observation window', () => {
  for (const [field, value] of Object.entries({
    repo: 'example/elsewhere', item: 'another-job', candidate_sha: 'b'.repeat(40),
    plan_sha256: 'd'.repeat(64), attempt: 2, evidence_sha256: 'c'.repeat(64), reviewer: 'someone-else',
  })) {
    rejects(() => decide(...withRecord(r => { r[field] = value; })), 'REVIEW_BINDING_MISMATCH');
  }
  rejects(() => decide(...withRecord(r => { r.plan_revision++; })), 'PLAN_REVISION_MISMATCH');
  rejects(() => decide(...withRecord(r => { r.reviewer = 'builder'; })), 'REVIEW_BINDING_MISMATCH');
  const args = withRecord(r => { r.reviewer = 'Builder'; });
  args[0] = bytes({ ...JSON.parse(args[0]), reviewer: 'Builder' });
  rejects(() => decide(...args), 'SELF_REVIEW');
  for (const time of ['2026-01-01T09:01:30Z', '2026-01-01T09:05:00Z']) {
    rejects(() => decide(...withRecord(r => { r.reviewed_at = time; })), 'INVALID_REVIEW_TIME');
  }
});

test('a record requires distinct proposed test names and structured reproducible observations', () => {
  for (const name of ['normalize', 'ＮＯＲＭＡＬＩＺＥ']) {
    rejects(() => decide(...withRecord(r => { r.findings[0].proposed_test_id = name; })), 'COUNTEREXAMPLE_ID_COLLISION');
  }
  for (const name of ['keyboard-correction', 'KEYBOARD-CORRECTION']) {
    rejects(() => decide(...withRecord(r => { r.findings.push({ ...r.findings[0], proposed_test_id: name }); })),
      'COUNTEREXAMPLE_ID_COLLISION');
  }
  assert.equal(decide(...withRecord(r => { r.findings.push({ ...r.findings[0], proposed_test_id: 'second-case' }); })).reason,
    'open_counterexample');
  rejects(() => decide(...withRecord(r => { r.findings[0].reproduction = []; })), 'MISSING_REPRODUCTION');
  rejects(() => decide(...withRecord(r => { r.findings[0].acceptance = ' '; })), 'EXPECTED_SINGLE_LINE');
  rejects(() => decide(...withRecord(r => { delete r.findings[0].observed; })), 'MISSING_FIELD');
  const duplicate = Buffer.from(record.toString().replace('"kind":', '"kind":"independent_counterexamples","kind":'));
  const s = bytes({ ...JSON.parse(current), open_counterexamples_sha256: digest(duplicate) });
  rejects(() => decide(s, plan, evidence, accept, { counterexampleBytes: duplicate }), 'DUPLICATE_JSON_KEY');
});

test('changing or withdrawing the ordinary review cannot clear the admitted counterexample', () => {
  const { reproduction, observed, acceptance } = JSON.parse(record).findings[0];
  const changes = bytes({ ...JSON.parse(accept), outcome: 'changes', findings: [{ test_id: 'normalize', reproduction, observed, acceptance }] });
  const s = { ...JSON.parse(current), review_sha256: digest(changes) };
  assert.equal(held(bytes(s), changes).reason, 'open_counterexample');
  rejects(() => held(bytes(s), accept), 'ARTIFACT_PIN_MISMATCH');
  for (const review of [accept, null]) {
    s.review_sha256 = review && digest(review);
    assert.equal(held(bytes(s), review).reason, 'open_counterexample');
  }
});

test('a new plan revision and passing rows cannot implicitly retire the old record', () => {
  const proposed = JSON.parse(record).findings[0].proposed_test_id;
  const p = JSON.parse(plan);
  p.revision++;
  p.required_test_ids.push(proposed);
  p.required_test_kinds[proposed] = 'synthetic';
  const revised = bytes(p);
  const e = JSON.parse(evidence);
  e.revision = p.revision;
  e.plan_sha256 = digest(revised);
  e.results.push({ ...e.results[0], test_id: proposed, trial_id: 'keyboard-1' });
  const proof = bytes(e);
  const r = bytes({ ...JSON.parse(accept), evidence_sha256: digest(proof), plan_sha256: digest(revised) });
  const s = { ...JSON.parse(current), plan_sha256: digest(revised), evidence_sha256: digest(proof), review_sha256: digest(r) };
  s.trials[proposed] = 'keyboard-1';
  rejects(() => decide(bytes(s), revised, proof, r, { counterexampleBytes: record }), 'REVIEW_BINDING_MISMATCH');
  const rewritten = bytes({ ...JSON.parse(record), plan_sha256: s.plan_sha256, plan_revision: p.revision,
    evidence_sha256: s.evidence_sha256 });
  s.open_counterexamples_sha256 = digest(rewritten);
  rejects(() => decide(bytes(s), revised, proof, r, { counterexampleBytes: rewritten }), 'COUNTEREXAMPLE_ID_COLLISION');
});

test('global stop, policy holds and queue prerequisites keep their authority', () => {
  const s = JSON.parse(current);
  s.gate = 'stop_all';
  assert.deepEqual(held(bytes(s)), { status: 'blocked', reason: 'stop_all', proposal: null, feedback: [] });
  for (const gate of ['policy_denied', 'environment_blocked', 'manual', 'awaiting_confirmation']) {
    s.gate = gate;
    assert.equal(held(bytes(s)).reason, gate);
  }
  s.gate = 'open';
  const denied = bytes({ ...JSON.parse(accept), outcome: 'policy_denied' });
  assert.equal(held(bytes({ ...s, review_sha256: digest(denied) }), denied).reason, 'policy_denied');
  s.items.find(i => i.id === 'independent').depends_on.push('dependent');
  assert.equal(held(bytes(s)).proposal, null);
  s.items.push({ id: 'root', state: 'approved', depends_on: [] }, { id: 'allowed', state: 'ready', depends_on: ['root'] });
  assert.equal(held(bytes(s)).proposal.item, 'allowed');
  s.items.push({ id: 'invalid', state: 'ready', depends_on: ['unknown'] });
  rejects(() => held(bytes(s)), 'UNKNOWN_DEPENDENCY');
});

test('an exit receipt wakes the same hold and cannot substitute an old snapshot or omit the record', () => {
  const env = JSON.parse(read('codex-release/envelope.json'));
  const events = read('codex-release/events.jsonl');
  env.snapshot_sha256 = digest(current);
  const go = (s, ...extra) => replay(bytes(env), events, s, plan, evidence, accept, ...extra);
  const result = go(current, record);
  assert.equal(result.exit_evidence.terminal, 'turn.completed');
  assert.deepEqual(result.decision, { status: 'blocked', reason: 'open_counterexample', proposal_id: held().proposal.id });
  rejects(() => go(current), 'ARTIFACT_PRESENCE_MISMATCH');
  rejects(() => go(legacy, record), 'RUN_PIN_MISMATCH');
  const old = bytes({ ...JSON.parse(legacy), event: JSON.parse(current).event });
  env.snapshot_sha256 = digest(old);
  rejects(() => go(old, record), 'COUNTEREXAMPLE_SNAPSHOT_REQUIRED');
});

test('the CLI rejects a downgraded snapshot in the admitted invocation', () => {
  const inputs = ['review-loop/plan.json', 'review-loop/evidence.json', 'review-loop/review.json'];
  const guard = 'independent-counterexample/counterexamples.json';
  function run(s, ...extra) {
    const files = [s, ...inputs, ...extra].map(path => fileURLToPath(new URL('fixtures/' + path, root)));
    const proc = spawnSync(process.execPath, [fileURLToPath(new URL('loop-cli.mjs', root)), ...files],
      { encoding: 'utf8', timeout: 10000 });
    assert.ifError(proc.error);
    assert.equal(proc.stderr, '');
    return [proc.status, JSON.parse(proc.stdout)];
  }
  const snapshot = 'independent-counterexample/snapshot.json';
  const [code, decision] = run(snapshot, guard);
  assert.equal(code, 1);
  assert.equal(decision.reason, 'open_counterexample');
  for (const invalid of [run('review-loop/snapshot.json', guard), run(snapshot)]) {
    assert.equal(invalid[0], 2);
    assert.equal(invalid[1].proposal, null);
  }
  assert.equal(run('review-loop/snapshot.json')[0], 0);
});
