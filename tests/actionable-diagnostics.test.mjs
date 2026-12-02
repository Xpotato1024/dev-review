import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { decide } from '../review-loop.mjs';

const root = new URL('../', import.meta.url);
const path = name => fileURLToPath(new URL(name, root));
const read = name => readFileSync(path(name));
const cli = path('loop-cli.mjs');
const pilot = name => ['snapshot', 'plan', 'evidence'].map(role => path('docs/pilots/' + name + '/' + role + '.json')).concat('-');

function invoke(...args) {
  const proc = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 10000 });
  assert.ifError(proc.error);
  assert.equal(proc.stderr, '');
  return { code: proc.status, stdout: proc.stdout, data: JSON.parse(proc.stdout) };
}

test('the Moon CLI keeps the legacy decision and reports simultaneous fail and missing on request', () => {
  const files = pilot('moon-sky-pr-1');
  const legacy = invoke(...files);
  const expected = { status: 'verify', reason: 'incomplete_evidence', proposal: {
    id: '400585a675c17eb19a29aac1a32cf30c4678ec1a20837b88780c4b824dd1efd6',
    action: 'verify', item: 'moon-sky-pr1-shadow',
  }, feedback: [] };
  assert.equal(legacy.code, 1);
  assert.equal(legacy.stdout, JSON.stringify(expected) + '\n');
  const detailed = invoke('--diagnostics', ...files);
  assert.equal(detailed.code, legacy.code);
  assert.deepEqual(detailed.data, { status: expected.status, reason: expected.reason, proposal: expected.proposal,
    diagnostics: { evidence: 'assessed', review: 'not_received', issues: [
      { test_id: 'signed-antipode', reasons: ['fail'] }, { test_id: 'manual-chart-ui', reasons: ['missing'] },
    ] } });
});

const names = ['snapshot', 'plan', 'evidence', 'review'].map(name => 'fixtures/review-loop/' + name + '.json');
const [snapshot, plan, evidence, review] = names.map(read);
const encode = value => Buffer.from(JSON.stringify(value));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const options = { diagnostics: true };

test('review receipt, accepted review, and an open counterexample keep their separate meanings', () => {
  const held = [path('fixtures/independent-counterexample/snapshot.json'), ...names.slice(1).map(path),
    path('fixtures/independent-counterexample/counterexamples.json')];
  for (const [files, status, reason, reviewState, code] of [
    [pilot('pr-7'), 'verify', 'independent_review_required', 'not_received', 1],
    [names.map(path), 'review_ready', 'awaiting_decision', 'accept', 0],
    [held, 'blocked', 'open_counterexample', 'accept', 1],
  ]) {
    const legacy = invoke(...files);
    const detailed = invoke('--diagnostics', ...files);
    assert.equal(detailed.code, code);
    assert.equal(legacy.code, code);
    const { feedback, ...decision } = legacy.data;
    assert.deepEqual(feedback, []);
    assert.equal(decision.status, status);
    assert.equal(decision.reason, reason);
    assert.deepEqual(detailed.data, { ...decision, diagnostics: { evidence: 'assessed', issues: [], review: reviewState } });
  }
});

test('an absent evidence packet is distinct from missing, skipped and unverified planned results', () => {
  const s = { ...JSON.parse(snapshot), review_sha256: null, evidence_sha256: null };
  const absent = decide(encode(s), plan, null, null, options);
  assert.deepEqual(absent.diagnostics, { evidence: 'not_received', issues: null, review: 'not_received' });
  for (const status of ['missing', 'skipped', 'unverified']) {
    const e = JSON.parse(evidence);
    if (status === 'missing') e.results = [];
    else Object.assign(e.results[0], { status, kind: 'official' });
    const bytes = encode(e);
    const result = decide(encode({ ...s, evidence_sha256: hash(bytes) }), plan, bytes, null, options);
    assert.equal(result.reason, 'incomplete_evidence');
    assert.deepEqual(result.diagnostics, { evidence: 'assessed', review: 'not_received',
      issues: [{ test_id: 'normalize', reasons: status === 'missing' ? ['missing'] : [status, 'kind_mismatch'] }] });
  }
});

test('a global stop does not assess unvalidated attachments; admitted findings expose only test IDs', () => {
  const s = JSON.parse(snapshot);
  const stopped = decide(encode({ ...s, gate: 'stop_all' }), Buffer.from('not-json'), null, null, options);
  assert.deepEqual(stopped, { status: 'blocked', reason: 'stop_all', proposal: null, diagnostics: null });
  const text = 'Do not echo synthetic /path/to/command --argument.';
  const edited = encode({ ...JSON.parse(review), outcome: 'changes',
    findings: [{ test_id: 'normalize', reproduction: [text], observed: text, acceptance: text }] });
  const args = [encode({ ...s, review_sha256: hash(edited) }), plan, evidence, edited];
  const legacy = decide(...args);
  assert.deepEqual(legacy.feedback[0].reproduction, [text]);
  const result = decide(...args, options);
  assert.equal(result.status, 'request_changes');
  assert.deepEqual(result.proposal, legacy.proposal);
  assert.deepEqual(result.diagnostics, { evidence: 'assessed', issues: [], review: 'changes',
    finding_test_ids: ['normalize'] });
  assert.ok(!Object.hasOwn(result, 'feedback'));
  assert.ok(!JSON.stringify(result).includes(text));
});

test('a review receipt cannot grant readiness on missing evidence', () => {
  const partial = encode({ ...JSON.parse(evidence), results: [] });
  const accepted = encode({ ...JSON.parse(review), evidence_sha256: hash(partial) });
  const s = { ...JSON.parse(snapshot), evidence_sha256: hash(partial), review_sha256: hash(accepted) };
  const args = [encode(s), plan, partial, accepted];
  const detailed = decide(...args, options);
  assert.equal(detailed.status, 'verify');
  assert.equal(detailed.reason, 'incomplete_evidence');
  assert.deepEqual(detailed.proposal, decide(...args).proposal);
  assert.deepEqual(detailed.diagnostics, { evidence: 'assessed', review: 'accept',
    issues: [{ test_id: 'normalize', reasons: ['missing'] }] });
});

test('only a valid global stop can preempt unreadable attachments in the diagnostic CLI', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-stop-'));
  const name = join(dir, 'snapshot.json');
  const absent = join(dir, 'absent.json');
  const stopped = { ...JSON.parse(snapshot), gate: 'stop_all' };
  try {
    for (const s of [stopped, { ...JSON.parse(read('fixtures/independent-counterexample/snapshot.json')), gate: 'stop_all' }]) {
      writeFileSync(name, encode(s));
      const files = [name, absent, absent, absent];
      if (s.schema_version === 2) files.push(absent);
      const detailed = invoke('--diagnostics', ...files);
      assert.equal(detailed.code, 1);
      assert.deepEqual(detailed.data, { status: 'blocked', reason: 'stop_all', proposal: null, diagnostics: null });
      const legacy = invoke(...files);
      assert.equal(legacy.code, 2);
      assert.equal(legacy.data.reason, 'READ_ERROR');
    }
    for (const [edits, reason] of [
      [{ schema_version: 17 }, 'UNSUPPORTED_SCHEMA'],
      [{ items: [] }, 'EXPECTED_NONEMPTY_LIST'],
    ]) {
      writeFileSync(name, encode({ ...stopped, ...edits }));
      const invalid = invoke('--diagnostics', name, absent, absent, absent);
      assert.equal(invalid.code, 2);
      assert.deepEqual(invalid.data, { status: 'blocked', reason, proposal: null, diagnostics: null });
    }
  } finally {
    rmSync(name, { force: true });
    rmdirSync(dir);
  }
});

test('policy denial from the gate or review hides diagnostics and still requires readable attachments', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-policy-'));
  const name = join(dir, 'snapshot.json');
  const reviewFile = join(dir, 'review.json');
  const s = JSON.parse(snapshot);
  try {
    for (const [gate, outcome] of [['policy_denied', 'accept'], ['open', 'policy_denied']]) {
      const record = encode({ ...JSON.parse(review), outcome });
      writeFileSync(reviewFile, record);
      writeFileSync(name, encode({ ...s, gate, review_sha256: hash(record) }));
      const files = [name, path(names[1]), path(names[2]), reviewFile];
      const legacy = invoke(...files);
      const detailed = invoke('--diagnostics', ...files);
      assert.equal(legacy.code, 1);
      assert.equal(detailed.code, 1);
      assert.equal(legacy.data.reason, 'policy_denied');
      assert.deepEqual(detailed.data, { status: 'blocked', reason: 'policy_denied',
        proposal: legacy.data.proposal, diagnostics: null });
      for (const [lastFile, reason] of [[join(dir, 'absent.json'), 'READ_ERROR'], [path(names[1]), 'ARTIFACT_PIN_MISMATCH']]) {
        for (const flags of [[], ['--diagnostics']]) {
          const rejected = invoke(...flags, ...files.slice(0, 3), lastFile);
          assert.equal(rejected.code, 2);
          assert.equal(rejected.data.reason, reason);
          assert.equal(rejected.data.proposal, null);
          if (flags.length) assert.equal(rejected.data.diagnostics, null);
        }
      }
    }
  } finally {
    rmSync(name, { force: true });
    rmSync(reviewFile, { force: true });
    rmdirSync(dir);
  }
});

test('diagnostic input errors reject the whole packet without reflecting field names or partial checks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-diagnostics-'));
  const name = join(dir, 'snapshot.json');
  const marker = 'synthetic/command --do-not-echo';
  const s = JSON.parse(snapshot);
  try {
    for (const [edits, reason] of [
      [{ candidate_sha: 'b'.repeat(40) }, 'PLAN_TARGET_MISMATCH'],
      [{ review_sha256: '0'.repeat(64) }, 'ARTIFACT_PIN_MISMATCH'],
      [{ schema_version: 17 }, 'UNSUPPORTED_SCHEMA'],
      [{ [marker]: 'unknown' }, 'UNKNOWN_FIELD'],
    ]) {
      writeFileSync(name, encode({ ...s, ...edits }));
      const result = invoke('--diagnostics', name, ...names.slice(1).map(path));
      assert.equal(result.code, 2);
      assert.equal(result.data.status, 'blocked');
      assert.equal(result.data.reason, reason);
      assert.equal(result.data.proposal, null);
      assert.equal(result.data.diagnostics, null);
      assert.ok(!Object.hasOwn(result.data, 'feedback'));
      assert.ok(!result.stdout.includes(marker));
      assert.ok(!result.stdout.includes(dir));
      assert.equal(result.data.error?.path, undefined);
    }
  } finally {
    unlinkSync(name);
    rmdirSync(dir);
  }
});
