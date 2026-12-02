import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { InputError } from '../cli.mjs';
import { decide } from '../review-loop.mjs';
import { replay } from '../exit-replay.mjs';

const read = name => readFileSync(new URL('../fixtures/' + name, import.meta.url));
const json = value => Buffer.from(JSON.stringify(value));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const lines = events => Buffer.from(events.map(e => JSON.stringify(e)).join('\n') + '\n');
const envelope = read('codex-exit/envelope.json');
const log = read('codex-exit/events.jsonl');
const snapshot = read('codex-exit/snapshot.json');
const plan = read('review-loop/plan.json');
const evidence = read('review-loop/evidence.json');
const review = read('review-loop/review.json');
const canary = 'SYNTHETIC-PRIVATE-PAYLOAD';
const otherThread = '11111111-2222-4333-8444-555555555555';

function completeEvents(thread) {
  return [
    { type: 'thread.started', thread_id: thread },
    { type: 'turn.started' },
    { type: 'item.completed', item: { type: 'agent_message', id: 'item_0', text: canary } },
    { type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } },
  ];
}

// Update the supervisor's byte pins deliberately when testing semantic mismatches.
function packet({ snap = snapshot, events = log, proof = null, assessment = null, edit } = {}) {
  const run = JSON.parse(envelope);
  run.log_sha256 = digest(events);
  run.snapshot_sha256 = digest(snap);
  edit?.(run);
  return [json(run), events, snap, plan, proof, assessment];
}

function withReview(proof = evidence, assessment = review) {
  const s = JSON.parse(snapshot);
  s.evidence_sha256 = digest(proof);
  s.review_sha256 = digest(assessment);
  return { snap: json(s), proof, assessment };
}

test('a saved successful exit wakes the existing decision core; no proof means verify', () => {
  const input = [envelope, log, snapshot, plan];
  const before = input.map(digest);
  const result = replay(...input);
  const expected = decide(snapshot, plan);
  assert.equal(result.exit_evidence.kind, 'codex_exit');
  assert.equal(result.exit_evidence.terminal, 'turn.completed');
  assert.equal(result.exit_evidence.exit_code, 0);
  assert.ok(result.exit_evidence.id);
  assert.equal(result.decision.status, 'verify');
  assert.deepEqual(result.decision, {
    status: expected.status, reason: expected.reason, proposal_id: expected.proposal.id,
  });
  assert.deepEqual(replay(...input), result);
  assert.deepEqual(input.map(digest), before);
});

test('the same success needs separately pinned passing evidence and a matching independent review', () => {
  const args = packet(withReview());
  const direct = decide(args[2], plan, evidence, review);
  const result = replay(...args);
  assert.equal(result.decision.status, 'review_ready');
  assert.equal(result.decision.proposal_id, direct.proposal?.id ?? null);
  assert.equal(result.exit_evidence.id, replay(envelope, log, snapshot, plan).exit_evidence.id);
  assert.throws(() => replay(...args.slice(0, 4)), InputError);

  const stale = JSON.parse(evidence);
  stale.results[0].attempt++;
  const oldProof = json(stale);
  const oldReview = JSON.parse(review);
  oldReview.evidence_sha256 = digest(oldProof);
  assert.throws(() => replay(...packet(withReview(oldProof, json(oldReview)))), InputError);
});

test('a previously projected wake-up must refer to this same receipt', () => {
  const initial = replay(envelope, log, snapshot, plan);
  const s = JSON.parse(snapshot);
  s.event = { kind: 'codex_exit', id: initial.exit_evidence.id };
  assert.deepEqual(replay(...packet({ snap: json(s) })), initial);
  s.event.id = 'stale-delivery';
  assert.throws(() => replay(...packet({ snap: json(s) })), InputError);
});

test('the byte pins protect each input even if a substituted document still parses', () => {
  for (const position of [1, 2, 3]) {
    const args = [envelope, log, snapshot, plan];
    args[position] = Buffer.concat([Buffer.from(' '), args[position]]);
    assert.throws(() => replay(...args), InputError);
  }
});

test('a supervisor envelope cannot be used for a different revision, job, attempt, process or thread', () => {
  for (const [field, value] of Object.entries({
    source: 'desktop-app-server', repo: 'example/unrelated', job_id: 'another-job',
    candidate_sha: 'b'.repeat(40), plan_revision: 2, plan_sha256: 'f'.repeat(64),
    attempt: 2, thread_id: otherThread,
  })) {
    assert.throws(() => replay(...packet({ edit: run => { run[field] = value; } })), InputError, field);
  }
  const events = lines(completeEvents(otherThread));
  assert.throws(() => replay(...packet({ events })), InputError);
  const distinct = replay(...packet({ events, edit: run => { run.thread_id = otherThread; } }));
  assert.notEqual(distinct.exit_evidence.id, replay(envelope, log, snapshot, plan).exit_evidence.id);
  assert.ok(!JSON.stringify(distinct).includes(canary));
  assert.throws(() => replay(...packet({ events: lines([{ method: 'turn/completed', params: {} }]) })), InputError);
});

test('the queue stop still applies while the run and plan bindings remain mandatory', () => {
  const s = JSON.parse(snapshot);
  s.gate = 'stop_all';
  const held = packet({ snap: json(s) });
  const result = replay(...held);
  assert.equal(result.decision.status, 'blocked');
  assert.equal(result.decision.reason, 'stop_all');
  assert.equal(result.decision.proposal_id, null);
  assert.equal(result.exit_evidence.terminal, 'turn.completed');
  // The decision core normally short-circuits on stop_all. No foreign exit may be attributed here.
  assert.throws(() => replay(...packet({ snap: json(s), edit: run => { run.plan_revision++; } })), InputError);
  assert.throws(() => replay(...packet({ snap: json(s), proof: evidence })), InputError);
  s.evidence_sha256 = digest(evidence);
  s.review_sha256 = digest(review);
  for (const [proof, assessment] of [[null, review], [evidence, null],
    [Buffer.concat([evidence, Buffer.from(' ')]), review], [evidence, Buffer.concat([review, Buffer.from(' ')])]]) {
    assert.throws(() => replay(...packet({ snap: json(s), proof, assessment })), InputError);
  }
  // Fresh pins alone do not validate a different attempt or malformed review bytes.
  const staleProof = JSON.parse(evidence);
  staleProof.results[0].attempt++;
  const outdated = json(staleProof);
  const updatedReview = json({ ...JSON.parse(review), evidence_sha256: digest(outdated) });
  for (const [proof, assessment] of [[outdated, updatedReview], [evidence, Buffer.from([0xff])]]) {
    s.evidence_sha256 = digest(proof);
    s.review_sha256 = digest(assessment);
    assert.equal(decide(json(s), plan, proof, assessment).reason, 'stop_all');
    assert.throws(() => replay(...packet({ snap: json(s), proof, assessment })), InputError);
  }
});

test('an observed status and expected status must both agree with the one terminal event', () => {
  for (const edit of [
    run => { delete run.process; },
    run => { run.process.exit_code = null; },
    run => { run.process.signal = 'SIGTERM'; },
    run => { run.expected_exit_code = 1; },
    run => { run.process.exit_code = 1; },
    run => { run.expected_exit_code = run.process.exit_code = 1; },
  ]) assert.throws(() => replay(...packet({ edit })), InputError);
  const start = completeEvents(JSON.parse(envelope).thread_id).slice(0, 2);
  assert.throws(() => replay(...packet({ events: lines(start) })), InputError);
  const failed = lines([...start, { type: 'turn.failed', error: { message: canary } }]);
  assert.throws(() => replay(...packet({ events: failed })), InputError);
  const result = replay(...packet({
    ...withReview(), events: failed, edit: run => { run.expected_exit_code = run.process.exit_code = 1; },
  }));
  assert.equal(result.exit_evidence.terminal, 'turn.failed');
  assert.equal(result.exit_evidence.exit_code, 1);
  assert.equal(result.decision.status, 'blocked');
  assert.equal(result.decision.proposal_id, null);
  assert.ok(!JSON.stringify(result).includes(canary));
});

test('replayed output contains only receipt metadata and the projected decision, including on a repair', () => {
  const r = JSON.parse(review);
  r.outcome = 'changes';
  r.findings = [{ test_id: 'normalize', reproduction: [canary], observed: canary, acceptance: canary }];
  const events = lines(completeEvents(JSON.parse(envelope).thread_id));
  const result = replay(...packet({ ...withReview(evidence, json(r)), events }));
  assert.equal(result.decision.status, 'request_changes');
  assert.deepEqual(Object.keys(result).sort(), ['decision', 'exit_evidence']);
  assert.deepEqual(Object.keys(result.exit_evidence).sort(), ['exit_code', 'id', 'kind', 'terminal']);
  assert.deepEqual(Object.keys(result.decision).sort(), ['proposal_id', 'reason', 'status']);
  assert.ok(!JSON.stringify(result).includes(canary));
});

test('input diagnostics discard submitted property names and cap even the non-log inputs', () => {
  // Parsing and re-serializing first would silently convert this invalid digest to null.
  const overflow = Buffer.from(snapshot.toString().replace(/"evidence_sha256"\s*:\s*null/, '"evidence_sha256":1e999'));
  assert.notDeepEqual(overflow, snapshot);
  assert.throws(() => replay(...packet({ snap: overflow })), error =>
    error instanceof InputError && error.report.code === 'INVALID_INTEGER_LITERAL');
  for (const args of [
    packet({ edit: run => { run[canary] = canary; } }),
    packet({ snap: json({ ...JSON.parse(snapshot), [canary]: canary }) }),
    packet({ events: lines([{ type: canary, [canary]: canary }]) }),
  ]) {
    assert.throws(() => replay(...args), error =>
      error instanceof InputError && !JSON.stringify(error.report).includes(canary));
  }
  for (const [i, limit] of [[0, 16 * 1024], [2, 1024 * 1024], [3, 1024 * 1024],
    [4, 1024 * 1024], [5, 1024 * 1024]]) {
    const args = packet();
    args[i] = Buffer.alloc(limit + 1, 0x20);
    assert.throws(() => replay(...args), error => error instanceof InputError && error.report.code === 'INPUT_TOO_LARGE');
  }
});

test('terminal and process observations cannot match by JavaScript numeric rounding', () => {
  const raw = json(JSON.parse(envelope)).toString();
  for (const value of ['1e-999', '0.000', '-0', '9007199254740993']) {
    const altered = Buffer.from(raw.replace('"exit_code":0', '"exit_code":' + value));
    assert.notEqual(raw, altered.toString());
    assert.throws(() => replay(altered, log, snapshot, plan), error =>
      error instanceof InputError && error.report.code === 'INVALID_INTEGER_LITERAL');
  }
  const events = Buffer.from(log.toString().replace('"cached_input_tokens":0', '"cached_input_tokens":1e-999'));
  assert.notDeepEqual(events, log);
  assert.throws(() => replay(...packet({ events })), error =>
    error instanceof InputError && error.report.code === 'INVALID_INTEGER_LITERAL');
});
