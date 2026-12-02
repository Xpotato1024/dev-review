import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runDemo } from '../whole-flow.mjs';

const fixtures = new URL('../fixtures/', import.meta.url);
const read = name => readFileSync(new URL(name, fixtures));
const encode = object => Buffer.from(JSON.stringify(object));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const scenario = (edits = {}) => runDemo(name => edits[name] ?? read(name));

test('one synthetic case reaches human review only after its counterexample is independently reverified', () => {
  const report = scenario();
  assert.equal(report.schema_version, 1);
  assert.deepEqual(report.steps.map(({ stage, status, reason }) => [stage, status, reason]), [
    ['exit', 'verify', 'incomplete_evidence'],
    ['evidence', 'verify', 'independent_review_required'],
    ['review', 'review_ready', 'awaiting_decision'],
    ['counterexample', 'blocked', 'open_counterexample'],
    ['dependents_only', 'blocked', 'open_counterexample'],
    ['wrong_sha', 'rejected', 'RUN_TARGET_MISMATCH'],
    ['stale_evidence', 'rejected', 'ARTIFACT_PIN_MISMATCH'],
    ['refrozen', 'blocked', 'incomplete_evidence'],
    ['retested', 'blocked', 'independent_review_required'],
    ['stop_all', 'blocked', 'stop_all'],
    ['reverified', 'review_ready', 'independently_reverified'],
  ]);
  const byStage = Object.fromEntries(report.steps.map(row => [row.stage, row]));
  assert.equal(byStage.exit.exit_code, 0);
  assert.equal(byStage.counterexample.candidate, 'independent');
  assert.equal(byStage.dependents_only.candidate, null);
  assert.equal(byStage.dependents_only.dependent_count, 1);
  assert.deepEqual(report.steps.filter(row => row.scenario === 'probe').map(row => row.stage),
    ['dependents_only', 'wrong_sha', 'stale_evidence', 'stop_all']);
  assert.ok(report.steps.every(row => row.matches_expected === true));
  assert.equal(byStage.stop_all.candidate, null);
  for (const stage of ['refrozen', 'retested', 'stop_all']) assert.equal(byStage[stage].hold_released, false);
  assert.equal(byStage.reverified.hold_released, true);
  assert.ok(report.steps.every(row => row.candidate !== 'dependent'));
});

test('a properly re-pinned successor review can withhold release in the demonstration', () => {
  const review = encode({ ...JSON.parse(read('refreeze/review.json')), outcome: 'manual' });
  const transition = encode({ ...JSON.parse(read('refreeze/transition.json')), review_sha256: hash(review) });
  const { steps } = scenario({ 'refreeze/review.json': review, 'refreeze/transition.json': transition });
  const final = steps.find(row => row.stage === 'reverified');
  assert.equal(final.status, 'blocked');
  assert.equal(final.reason, 'manual');
  assert.equal(final.hold_released, false);
  assert.equal(final.matches_expected, false);
});

test('opaque command, path, and message fields never enter the report', () => {
  const logName = 'codex-release/events.jsonl';
  const runName = 'codex-release/envelope.json';
  const sentinel = 'FICTIONAL-LOG-CANARY';
  const events = read(logName).toString('utf8').trimEnd().split('\n').map(row => JSON.parse(row));
  events.find(row => row.item?.type === 'agent_message').item.text = sentinel + '-message';
  events.find(row => row.item?.type === 'file_change').item.changes[0].path = 'example/' + sentinel;
  const command = { type: 'command_execution', id: 'synthetic-cli', command: sentinel + '-command',
    aggregated_output: '', status: 'in_progress', exit_code: null };
  events.splice(-1, 0, { type: 'item.started', item: command },
    { type: 'item.completed', item: { ...command, status: 'completed', exit_code: 0, aggregated_output: sentinel } });
  const log = Buffer.from(events.map(row => JSON.stringify(row)).join('\n') + '\n');
  const envelope = encode({ ...JSON.parse(read(runName)), log_sha256: hash(log) });
  const report = scenario({ [logName]: log, [runName]: envelope });
  assert.equal(report.steps[0].exit_code, 0);
  assert.equal(report.steps.at(-1).hold_released, true);
  assert.ok(!JSON.stringify(report).includes(sentinel));
});

test('the single CLI gives repeatable Japanese and JSON output and does not echo invalid arguments', () => {
  const cli = fileURLToPath(new URL('../demo.mjs', import.meta.url));
  const invoke = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: fileURLToPath(fixtures), encoding: 'utf8', timeout: 10000, shell: false,
    });
    assert.ifError(result.error);
    return result;
  };
  const text = invoke();
  assert.equal(text.status, 0);
  assert.match(text.stdout, /[ぁ-んァ-ヶ一-龯]/u);
  assert.equal(text.stdout, invoke().stdout);
  assert.doesNotMatch(text.stdout, /Synthetic change recorded|example\/counter\.txt/);
  const json = invoke('--json');
  assert.equal(json.status, 0);
  assert.deepEqual(JSON.parse(json.stdout), scenario());
  assert.equal(json.stdout, invoke('--json').stdout);
  for (const args of [['--json', '--json'], ['--json', 'FICTIONAL-ARG-CANARY']]) {
    const invalid = invoke(...args);
    assert.equal(invalid.status, 2);
    assert.doesNotMatch(invalid.stdout + invalid.stderr, /FICTIONAL-ARG-CANARY|at file:/);
  }
});
