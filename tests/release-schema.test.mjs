import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { InputError } from '../cli.mjs';
import { terminalEvent } from '../codex-events.mjs';
import { replay } from '../exit-replay.mjs';

const profile = 'rust-v0.173.0';
const read = name => readFileSync(new URL('../fixtures/' + name, import.meta.url));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const snapshot = read('codex-exit/snapshot.json');
const plan = read('review-loop/plan.json');
const legacy = JSON.parse(read('codex-exit/envelope.json'));
const tagEnvelope = { ...legacy, schema_version: 2, profile };
const thread = { type: 'thread.started', thread_id: legacy.thread_id };
const turn = { type: 'turn.started' };
const usage = { input_tokens: 18, cached_input_tokens: 5, cache_write_input_tokens: 1,
  output_tokens: 8, reasoning_output_tokens: 2 };
const done = { type: 'turn.completed', usage };
const canary = 'PRIVATE_SYNTHETIC_CONTENT';
const failed = { type: 'turn.failed', error: { message: canary } };
const file = { id: 'patch', type: 'file_change', changes: [{ path: canary, kind: 'update' }], status: 'completed' };
const phase = (name, item) => ({ type: 'item.' + name, item });
const rows = events => Buffer.from(events.map(event => JSON.stringify(event)).join('\n') + '\n');
const log = (...middle) => rows([thread, turn, ...middle, done]);
const terminal = bytes => terminalEvent(bytes, legacy.thread_id, profile);

function run(events, envelope = tagEnvelope) {
  const log_sha256 = digest(events);
  return replay(Buffer.from(JSON.stringify({ ...envelope, log_sha256 })), events, snapshot, plan);
}

function rejects(call) {
  assert.throws(call, error => {
    assert.ok(error instanceof InputError);
    assert.ok(!JSON.stringify(error.report).includes(canary));
    return true;
  });
}

test('the bundled release fixture needs independent evidence; the old receipt remains stable', () => {
  const envelope = read('codex-release/envelope.json');
  const events = read('codex-release/events.jsonl');
  const capture = replay(envelope, events, snapshot, plan);
  assert.equal(capture.exit_evidence.terminal, 'turn.completed');
  assert.equal(capture.decision.status, 'verify');
  assert.equal(capture.decision.reason, 'incomplete_evidence');
  assert.deepEqual(replay(envelope, events, snapshot, plan), capture);
  const evidence = read('review-loop/evidence.json');
  const pending = Buffer.from(JSON.stringify({ ...JSON.parse(snapshot), evidence_sha256: digest(evidence) }));
  const pinned = Buffer.from(JSON.stringify({ ...JSON.parse(envelope), snapshot_sha256: digest(pending) }));
  const waiting = replay(pinned, events, pending, plan, evidence);
  assert.equal(waiting.decision.status, 'verify');
  assert.equal(waiting.decision.reason, 'independent_review_required');
  assert.deepEqual(waiting.exit_evidence, capture.exit_evidence);
  const review = read('review-loop/review.json');
  const reviewed = Buffer.from(JSON.stringify({ ...JSON.parse(pending), review_sha256: digest(review) }));
  const complete = Buffer.from(JSON.stringify({ ...JSON.parse(envelope), snapshot_sha256: digest(reviewed) }));
  assert.equal(replay(complete, events, reviewed, plan, evidence, review).decision.status, 'review_ready');
  const oldLog = read('codex-exit/events.jsonl');
  assert.equal(run(oldLog, legacy).exit_evidence.id, '6991d7c9f5b9f0f9aef8a6355e45b98d46da6a8170720d41c8187e21e2762839');
  rejects(() => run(events, { ...JSON.parse(envelope), schema_version: 1, profile: undefined }));
  rejects(() => run(oldLog, tagEnvelope));
});

test('a shared failure record still requires explicit selection and produces profile-specific receipts', () => {
  const events = rows([thread, turn, failed]);
  const observedFailure = { expected_exit_code: 1, process: { exit_code: 1, signal: null } };
  const old = { ...legacy, ...observedFailure };
  const tagged = { ...tagEnvelope, ...observedFailure };
  const result = run(events, tagged);
  assert.equal(result.exit_evidence.terminal, 'turn.failed');
  const oldReceipt = run(events, old).exit_evidence.id;
  assert.notEqual(result.exit_evidence.id, oldReceipt);
  const projected = Buffer.from(JSON.stringify({ ...JSON.parse(snapshot), event: { kind: 'codex_exit', id: oldReceipt } }));
  const mismatched = Buffer.from(JSON.stringify({ ...tagged, snapshot_sha256: digest(projected), log_sha256: digest(events) }));
  assert.throws(() => replay(mismatched, events, projected, plan),
    error => error instanceof InputError && error.report.code === 'CONFLICTING_EXIT_EVENT');
  assert.deepEqual(result.decision, { status: 'blocked', reason: 'process_failed', proposal_id: null });
  assert.ok(!JSON.stringify(result).includes(canary));
  for (const bad of [{ ...old, profile }, { ...tagged, profile: undefined }, { ...tagged, profile: null },
    { ...tagged, profile: 'rust-v0.173.1' }, { ...tagged, schema_version: 3 }]) rejects(() => run(events, bad));
  rejects(() => terminalEvent(events, legacy.thread_id, 'latest'));
});

test('serialized usage requires every tagged counter with an exact nonnegative integer value', () => {
  assert.equal(terminal(log()), 'turn.completed');
  for (const name of Object.keys(usage)) {
    const missing = { ...usage };
    delete missing[name];
    for (const invalid of [missing, { ...usage, [name]: -1 }, { ...usage, [name]: '1' }]) {
      rejects(() => terminal(rows([thread, turn, { ...done, usage: invalid }])));
    }
  }
  for (const invalid of [{ ...usage, cache_write_input_tokens: 0.5 }, { ...usage, cached_input_tokens: 19 },
    { ...usage, reasoning_output_tokens: 2 ** 53 }, { ...usage, undocumented: 0 }]) {
    rejects(() => terminal(rows([thread, turn, { ...done, usage: invalid }])));
  }
});

test('file changes are completion-only, validate every change, and grant no review credit', () => {
  for (const status of ['completed', 'failed']) {
    const changes = ['add', 'update', 'delete'].map(kind => ({ path: kind + '/' + canary, kind }));
    const result = run(log(phase('completed', { ...file, status, changes })));
    assert.equal(result.decision.status, 'verify');
    assert.ok(!JSON.stringify(result).includes(canary));
  }
  const finish = phase('completed', file);
  for (const middle of [[phase('started', file), finish], [phase('updated', file), finish], [finish, finish],
    [finish, phase('completed', { type: 'reasoning', id: file.id, text: canary })]]) {
    rejects(() => terminal(log(...middle)));
  }
  for (const invalid of [{ ...file, status: 'in_progress' }, { ...file, changes: null },
    { ...file, changes: [...file.changes, { path: canary, kind: 'move' }] },
    { ...file, changes: [{ path: 1, kind: 'add' }] }, { ...file, changes: [{ kind: 'add' }] },
    { ...file, changes: [{ path: canary, kind: 'add', [canary]: true }] }]) {
    rejects(() => terminal(log(phase('completed', invalid))));
  }
});

test('message, reasoning, to-do and command lifecycles keep submitted content opaque', () => {
  const reason = { type: 'reasoning', id: 'r', text: canary };
  const message = { type: 'agent_message', id: 'm', text: canary + ' turn.completed' };
  const todo = { type: 'todo_list', id: 't', items: [{ text: canary, completed: false }] };
  const edited = { ...todo, items: [{ text: 'a revised synthetic task', completed: false }] };
  const cmd = { type: 'command_execution', id: 'c', command: canary, aggregated_output: '',
    status: 'in_progress', exit_code: null };
  const cmdEnd = { ...cmd, status: 'failed', exit_code: -2147483648, aggregated_output: canary };
  const result = run(log(phase('completed', reason), phase('started', todo), phase('started', cmd),
    phase('updated', edited), phase('updated', edited), phase('completed', cmdEnd),
    phase('completed', edited), phase('completed', message)));
  assert.equal(result.decision.status, 'verify');
  assert.ok(!JSON.stringify(result).includes(canary));

  for (const middle of [[phase('started', reason)], [phase('started', message), phase('completed', message)],
    [phase('updated', todo)], [phase('completed', todo)], [phase('started', todo)],
    [phase('started', todo), phase('completed', { ...edited, items: [{ text: canary, completed: 1 }] })],
    [phase('started', cmd), phase('completed', { ...cmdEnd, status: 'completed', exit_code: 1 })],
    [phase('started', cmd), phase('completed', { ...cmdEnd, exit_code: 2147483648 })],
    [phase('completed', cmdEnd)], [phase('completed', { id: 'tool', type: 'mcp_tool_call', name: canary })]]) {
    rejects(() => terminal(log(...middle)));
  }
});

test('a successful item cannot replace the matching turn, process result, revision or thread', () => {
  rejects(() => run(rows([thread, turn, phase('completed', file)])));
  rejects(() => run(rows([thread, turn, failed])));
  rejects(() => run(log(), { ...tagEnvelope, expected_exit_code: 1, process: { exit_code: 1, signal: null } }));
  rejects(() => run(log(), { ...tagEnvelope, plan_revision: legacy.plan_revision + 1 }));
  rejects(() => run(log(), { ...tagEnvelope, attempt: legacy.attempt + 1 }));
  rejects(() => run(log(), { ...tagEnvelope, candidate_sha: 'b'.repeat(40) }));
  rejects(() => run(log(), { ...tagEnvelope, thread_id: '11111111-2222-4333-8444-555555555555' }));
  rejects(() => terminal(rows([thread, turn, done, phase('completed', file)])));
});

test('tagged input uses the same bounded JSONL framing and rejects duplicate decoded keys', () => {
  const prefix = Buffer.from(JSON.stringify(thread).padEnd(64 * 1024) + '\n');
  assert.equal(terminal(Buffer.concat([prefix, rows([turn, done])])), 'turn.completed');
  rejects(() => terminal(Buffer.concat([Buffer.from(' '), prefix, rows([turn, done])])));
  rejects(() => terminal(Buffer.concat([rows([thread, turn]), Buffer.from([0xff, 0x0a]), rows([done])])));
  rejects(() => terminal(Buffer.from([0xef, 0xbb, 0xbf, ...log()])));
  rejects(() => terminal(log().subarray(0, -1)));
  rejects(() => terminal(Buffer.alloc(1024 * 1024 + 1, 10)));
  const duplicate = JSON.stringify(done).replace('"output_tokens":8', String.raw`"output_tokens":0,"outp\u0075t_tokens":8`);
  rejects(() => terminal(Buffer.concat([rows([thread, turn]), Buffer.from(duplicate + '\n')])));
});

test('release String fields accept escaped scalar pairs and reject isolated surrogate escapes', () => {
  const message = text => phase('completed', { type: 'agent_message', id: 'm', text });
  const pair = log(message('\u{20bb7}')).toString().replace('\u{20bb7}', String.raw`\ud842\udfb7`);
  assert.equal(terminal(Buffer.from(pair)), 'turn.completed');
  for (const text of ['\ud842', '\udfb7']) {
    rejects(() => terminal(log(message(text))));
    rejects(() => terminal(log(phase('completed', { ...file, changes: [{ path: text, kind: 'add' }] }))));
    rejects(() => terminal(rows([thread, turn, { type: 'turn.failed', error: { message: text } }])));
  }
});
