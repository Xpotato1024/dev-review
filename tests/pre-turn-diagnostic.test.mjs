import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { InputError } from '../cli.mjs';
import { terminalEvent } from '../codex-events.mjs';
import { classifyPreTurn } from '../pre-turn-diagnostic.mjs';

const path = name => fileURLToPath(new URL('../' + name, import.meta.url));
const fixture = name => path('fixtures/pre-turn-0172/' + name);
const runBytes = readFileSync(fixture('run.json'));
const logBytes = readFileSync(fixture('events.jsonl'));
const run = JSON.parse(runBytes);
const rows = logBytes.toString().trimEnd().split('\n').map(line => JSON.parse(line));
const errors = rows.slice(1, 6);
const [turn, marker, done] = rows.slice(6);
const thread = rows[0];
const json = value => Buffer.from(JSON.stringify(value));
const lines = rows => Buffer.from(rows.map(row => JSON.stringify(row)).join('\n') + '\n');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const record = (log, edits) => json({ ...run, log_sha256: digest(log), ...edits });
const recognized = 'zero_exit_with_pre_turn_errors';
const classify = (meta, log) => classifyPreTurn(meta, () => log);

test('the pinned synthetic example is diagnostic only; strict replay still rejects it', () => {
  assert.equal(classify(runBytes, logBytes), recognized);
  const changed = errors.map(row => ({ ...row, item: { ...row.item, message: 'arbitrary synthetic text' } }));
  const log = lines([thread, ...changed, turn, marker, done]);
  assert.equal(classify(record(log), log), recognized);
  for (const profile of ['synthetic-v1', 'rust-v0.173.0', 'rust-v0.172.0']) {
    assert.throws(() => terminalEvent(logBytes, run.thread_id, profile), InputError);
  }
});

test('additional, misplaced, fatal, incomplete and ambiguous sequences are outside the diagnostic', () => {
  const fatal = { type: 'error', message: 'synthetic fatal' };
  const added = { ...errors[0], item: { ...errors[0].item, id: 'extra' } };
  for (const sequence of [
    [thread, turn, marker, done], [thread, ...errors, added, turn, marker, done],
    [thread, ...errors, turn, added, marker, done], [thread, ...errors, fatal, turn, marker, done],
    [thread, ...errors.slice(0, 4), turn, errors[4], marker, done],
    [thread, ...errors, turn, marker, { type: 'turn.failed', error: { message: 'synthetic' } }],
    [thread, ...errors, turn, { type: 'unknown.synthetic_event' }, marker, done],
    [thread, ...errors, turn, done], [thread, ...errors, turn, marker],
    [thread, ...errors, turn, { ...marker, item: { ...marker.item, text: 'different marker' } }, done],
    [thread, ...errors, turn, { ...marker, item: { ...marker.item, id: errors[0].item.id } }, done],
    [thread, ...errors, turn, marker, { ...done, usage: { input_tokens: 0 } }],
    [thread, ...errors, turn, marker, { ...done, usage: { ...done.usage, output_tokens: -1 } }],
    [...rows, turn, marker, done], [...rows, added],
  ]) {
    const log = lines(sequence);
    assert.throws(() => classify(record(log), log), InputError);
  }
});

test('the supervisor must select the exact profile, thread, raw log and process result', () => {
  for (const edits of [{ profile: undefined }, { profile: 'rust-v0.173.0' },
    { thread_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' }, { log_sha256: '0'.repeat(64) },
    { process: { exit_code: 0 } }, { process: { exit_code: null, signal: null } },
    { process: { exit_code: 0, signal: 'SIGTERM' } }]) {
    assert.throws(() => classify(record(logBytes, edits), logBytes), InputError);
  }
  assert.throws(() => classifyPreTurn(record(logBytes, { profile: 'latest' }), () => assert.fail('log read')),
    error => error instanceof InputError && error.report.code === 'UNSUPPORTED_EVENT_PROFILE');
  for (const process of [{ exit_code: 2, signal: null }, { exit_code: null, signal: 'SIGTERM' }]) {
    assert.equal(classify(record(logBytes, { process }), logBytes), 'process_not_clean');
    const mixed = lines([...rows, { type: 'unknown.synthetic_event' }]);
    assert.throws(() => classify(record(mixed, { process }), mixed), InputError);
  }
});

test('re-pinning cannot admit ambiguous bytes, invalid UTF-8, truncation or oversize records', () => {
  const encoded = lines(rows);
  const at = encoded.indexOf(Buffer.from('"message":"')) + '"message":"'.length;
  const duplicate = encoded.toString().replace('"thread_id":', '"thr\\u0065ad_id":"synthetic","thread_id":');
  const long = { ...errors[0], item: { ...errors[0].item, message: 'x'.repeat(64 * 1024) } };
  for (const log of [Buffer.from(duplicate), Buffer.concat([encoded.subarray(0, at), Buffer.from([0xff]), encoded.subarray(at)]),
    encoded.subarray(0, -1), lines([thread, long, ...errors.slice(1), turn, marker, done]), Buffer.alloc(1024 * 1024 + 1, 10)]) {
    assert.throws(() => classify(record(log), log), InputError);
  }
  const duplicateProfile = JSON.stringify(run).replace('"profile":', '"pr\\u006ffile":"ignored","profile":');
  assert.throws(() => classify(Buffer.from(duplicateProfile), logBytes), InputError);
  assert.throws(() => classify(Buffer.concat([runBytes, Buffer.alloc(16 * 1024, 32)]), logBytes), InputError);
});

test('the real CLI emits only a fixed classification and never returns success', () => {
  function check(args, classification, code) {
    const proc = spawnSync(process.execPath, [path('pre-turn-cli.mjs'), ...args], { encoding: 'utf8', timeout: 10000 });
    assert.ifError(proc.error);
    assert.equal(proc.status, code);
    assert.equal(proc.stderr, '');
    assert.deepEqual(JSON.parse(proc.stdout), { classification, evidence_eligible: false });
  }
  check([fixture('run.json'), fixture('events.jsonl')], recognized, 1);
  const dir = mkdtempSync(join(tmpdir(), 'pre-turn-diagnostic-'));
  const meta = join(dir, 'synthetic-run.json');
  const events = join(dir, 'synthetic-log.jsonl');
  try {
    writeFileSync(meta, record(logBytes, { process: { exit_code: 7, signal: null } }));
    check([meta, fixture('events.jsonl')], 'process_not_clean', 2);
    for (const log of [lines([...rows, { type: 'synthetic_do_not_echo' }]), Buffer.alloc(1024 * 1024 + 1, 10)]) {
      writeFileSync(meta, record(log));
      writeFileSync(events, log);
      check([meta, events], 'outside_profile', 2);
    }
    check([meta, join(dir, 'absent-do-not-echo')], 'outside_profile', 2);
  } finally {
    rmSync(events, { force: true });
    rmSync(meta, { force: true });
    rmdirSync(dir);
  }
});
