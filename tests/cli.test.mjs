import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const cli = join(root, 'cli.mjs');
const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const parse = path => JSON.parse(readFileSync(path, 'utf8'));
const save = (path, value) => writeFileSync(path, JSON.stringify(value) + '\n', 'utf8');

function fixture(name, run) {
  const tempRoot = realpathSync(tmpdir());
  const prefix = join(tempRoot, 'xpotato-harness-');
  const dir = mkdtempSync(prefix);
  try {
    const p = join(dir, 'plan.json');
    const e = join(dir, 'evidence.json');
    for (const file of ['plan.json', 'evidence.json']) copyFileSync(join(root, 'fixtures', name, file), join(dir, file));
    run({ dir, p, e, plan: parse(p), evidence: parse(e) });
  } finally {
    const target = realpathSync(dir);
    assert.equal(dirname(target), tempRoot);
    assert.ok(target.startsWith(prefix));
    assert.equal(target, dir);
    rmSync(target, { recursive: true, force: true });
  }
}

function run(command, p, ...other) {
  const result = spawnSync(process.execPath, [cli, command, p, ...other], { encoding: 'utf8', cwd: dirname(p), timeout: 10000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function ok(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  return result.stdout;
}

function bad(result, code, path) {
  assert.equal(result.status, code === 'HOLD' ? 1 : 2, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr.trimEnd().split('\n').length, 1);
  const report = JSON.parse(result.stderr);
  assert.equal(report.code, code);
  assert.equal(report.path, path);
  return report;
}

function invalidEvidence(p, e, code, path) {
  for (const cmd of ['validate-evidence', 'render-review']) bad(run(cmd, p, e), code, path);
}

test('1. A frozen plan has complete, typed conditions and a real UTC instant', () => {
  fixture('thermal', ({ p, plan }) => {
    assert.equal(JSON.parse(ok(run('validate-plan', p))).plan_sha256, digest(p));
    const variants = [
      [v => { v.state = 'draft'; }, 'PLAN_NOT_FROZEN', 'state'],
      [v => { delete v.primary_metric; }, 'MISSING_FIELD', 'primary_metric'],
      [v => { v.frozen_at = null; }, 'INVALID_UTC', 'frozen_at'],
      [v => { v.frozen_at = '2026-02-29T00:00:00Z'; }, 'INVALID_UTC', 'frozen_at'],
      [v => { v.frozen_at = '2026-12-01T00:00:00+00:00'; }, 'INVALID_UTC', 'frozen_at'],
      [v => { v.baseline.ref = ' '; }, 'EXPECTED_SINGLE_LINE', 'baseline.ref'],
      [v => { v.steps = []; }, 'EXPECTED_NONEMPTY_LIST', 'steps'],
      [v => { v.guardrails[0] += '\n追加'; }, 'EXPECTED_SINGLE_LINE', 'guardrails[0]'],
      [v => { v.required_test_ids.push(v.required_test_ids[0]); }, 'DUPLICATE_REQUIRED_TEST_ID', 'required_test_ids[1]'],
      [v => { delete v.required_test_kinds; }, 'MISSING_FIELD', 'required_test_kinds'],
      [v => { v.required_test_kinds = []; }, 'EXPECTED_OBJECT', 'required_test_kinds'],
      [v => { v.required_test_kinds = {}; }, 'MISSING_FIELD', 'required_test_kinds.thermal-oracle'],
      [v => { v.required_test_kinds.extra = 'synthetic'; }, 'UNKNOWN_FIELD', 'required_test_kinds.extra'],
      [v => { v.required_test_kinds['thermal-oracle'] = 'toString'; }, 'INVALID_ENUM', 'required_test_kinds.thermal-oracle'],
      [v => { v.candidate.extra = true; }, 'UNKNOWN_FIELD', 'candidate.extra'],
      [v => { v.extra = true; }, 'UNKNOWN_FIELD', 'extra']
    ];
    for (const [mutate, code, field] of variants) {
      const value = structuredClone(plan);
      mutate(value);
      save(p, value);
      bad(run('validate-plan', p), code, `plan.${field}`);
    }
  });
});

test('2. Every unmet required check holds validation and is named on the card', () => {
  fixture('trial-order', ({ p, e, evidence }) => {
    const id = 'matched-workflow';
    const check = evidence.results.find(r => r.test_id === id);
    assert.equal(check.status, 'unverified');
    assert.ok(evidence.results.some(r => r.kind === 'synthetic' && r.status === 'pass'));
    assert.equal(check.kind, 'synthetic');
    assert.deepEqual(bad(run('validate-evidence', p, e), 'HOLD', 'evidence.results').issues,
      [{ test_id: id, reasons: ['unverified', 'kind_mismatch'] }]);
    check.status = 'pass';
    save(e, evidence);
    assert.deepEqual(bad(run('validate-evidence', p, e), 'HOLD', 'evidence.results').issues,
      [{ test_id: id, reasons: ['kind_mismatch'] }]);
    const mismatchCard = ok(run('render-review', p, e));
    assert.match(mismatchCard, /審査状態 HOLD/);
    assert.match(mismatchCard, /matched-workflow[^\n]*算入せず（計画と証拠の種類が不一致 \/ kind_mismatch）/);
    check.kind = 'observed';
    save(e, evidence);
    assert.equal(JSON.parse(ok(run('validate-evidence', p, e))).status, 'REVIEWING');
    for (const reason of ['unverified', 'skipped', 'fail', 'missing', 'pre_freeze']) {
      const value = structuredClone(evidence);
      const row = value.results.find(r => r.test_id === id);
      if (reason === 'missing') value.results = value.results.filter(r => r !== row);
      else if (reason === 'pre_freeze') Object.assign(row, { status: 'pass', observed_at: '2000-01-01T00:00:00Z' });
      else row.status = reason;
      save(e, value);
      const report = bad(run('validate-evidence', p, e), 'HOLD', 'evidence.results');
      assert.deepEqual(report.issues, [{ test_id: id, reasons: [reason] }]);
      const card = ok(run('render-review', p, e));
      assert.match(card, /審査状態 HOLD/);
      assert.ok(card.split('\n').some(line => line.includes(id) && line.includes('算入せず') && line.includes(reason)));
      assert.doesNotMatch(card, /REVIEWING/);
    }
    save(e, { ...evidence, results: [] });
    const held = bad(run('validate-evidence', p, e), 'HOLD', 'evidence.results');
    assert.deepEqual(held.issues.map(i => i.test_id), parse(p).required_test_ids);
  });
});

test('3. Evidence binds to the exact plan bytes, revision and candidate throughout', () => {
  fixture('thermal', ({ p, e, evidence }) => {
    const variants = [
      [v => { v.id += '-old'; }, 'PLAN_ID_MISMATCH', 'id'],
      [v => { v.revision++; }, 'REVISION_MISMATCH', 'revision'],
      [v => { v.submitted_sha = '0'.repeat(40); }, 'SUBMITTED_SHA_MISMATCH', 'submitted_sha'],
      [v => { Object.assign(v.results[0], { tested_sha: '0'.repeat(40), observed_at: '2000-01-01T00:00:00Z', status: 'skipped' }); }, 'TESTED_SHA_MISMATCH', 'results[0].tested_sha'],
      [v => { v.results[0].artifact_sha256 = 'bad'; }, 'INVALID_HASH', 'results[0].artifact_sha256'],
      [v => { delete v.unverified_summary; }, 'MISSING_FIELD', 'unverified_summary']
    ];
    for (const [mutate, code, field] of variants) {
      const value = structuredClone(evidence);
      mutate(value);
      save(e, value);
      invalidEvidence(p, e, code, `evidence.${field}`);
    }
    save(e, evidence);
    appendFileSync(p, ' ');
    assert.notEqual(digest(p), evidence.plan_sha256);
    invalidEvidence(p, e, 'PLAN_SHA_MISMATCH', 'evidence.plan_sha256');
  });
});

test('4. Duplicate trial attempts and reuse of a check have distinct errors', () => {
  fixture('thermal', ({ p, e, evidence }) => {
    const first = evidence.results[0];
    save(e, { ...evidence, results: [first, first] });
    invalidEvidence(p, e, 'DUPLICATE_TRIAL_ATTEMPT', 'evidence.results[1].attempt');
    save(e, { ...evidence, results: [first, { ...first, attempt: 2, status: 'fail' }] });
    invalidEvidence(p, e, 'DUPLICATE_TEST_RESULT', 'evidence.results[1].test_id');
    save(e, { ...evidence, results: [{ ...first, test_id: 'extra' }] });
    invalidEvidence(p, e, 'UNPLANNED_TEST_ID', 'evidence.results[0].test_id');
  });
});

test('5. Storage, preview and production are independent submitted states', () => {
  fixture('thermal', ({ p, e, evidence }) => {
    const localCard = ok(run('render-review', p, e));
    assert.match(localCard, /保存　ローカル保存（local_saved）/);
    evidence.storage.status = 'not_saved';
    save(e, evidence);
    const card = ok(run('render-review', p, e));
    assert.match(card, /保存　未保存（not_saved）/);
    assert.match(card, /プレビュー　限定公開（private）/);
    assert.match(card, /本番　未配備（not_deployed）/);
    for (const status of ['local_saved', 'not_saved']) {
      save(e, { ...evidence, storage: { status, remote_sha: evidence.submitted_sha } });
      invalidEvidence(p, e, 'UNEXPECTED_REMOTE_SHA', 'evidence.storage.remote_sha');
    }
    for (const [remote_sha, code] of [[null, 'INVALID_HASH'], ['0'.repeat(40), 'REMOTE_SHA_MISMATCH']]) {
      save(e, { ...evidence, storage: { status: 'remote_verified', remote_sha } });
      invalidEvidence(p, e, code, 'evidence.storage.remote_sha');
    }
    save(e, { ...evidence, storage: { status: 'local_saved' } });
    invalidEvidence(p, e, 'MISSING_FIELD', 'evidence.storage.remote_sha');
    evidence.storage = { status: 'remote_verified', remote_sha: evidence.submitted_sha };
    evidence.results[0].status = 'fail';
    save(e, evidence);
    const held = ok(run('render-review', p, e));
    assert.match(held, /審査状態 HOLD/);
    assert.match(held, /remote_verified/);
    assert.match(held, /本番　未配備（not_deployed）/);
  });
});

test('6. The CLI uses local read APIs and renders identical bytes without changing inputs', () => {
  const source = readFileSync(cli, 'utf8');
  const imports = [...source.matchAll(/^import\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]/gm)];
  assert.deepEqual(imports.map(m => m[2]).sort(), ['node:crypto', 'node:fs']);
  assert.deepEqual(imports.find(m => m[2] === 'node:fs')[1].split(',').map(s => s.trim()).sort(), ['readFileSync', 'statSync']);
  assert.doesNotMatch(source, /child_process|node:(?:https?|net|tls|dgram|dns|worker_threads)|\b(?:fetch|WebSocket|XMLHttpRequest|require|import)\s*\(/);
  fixture('thermal', ({ dir, p, e, evidence }) => {
    const valid = JSON.parse(ok(run('validate-evidence', p, e)));
    assert.equal(valid.status, 'REVIEWING');
    assert.equal(valid.proposed_decision, 'continue');
    assert.equal(valid.plan_sha256, digest(p));
    evidence.results[0].source = '参照するようにとの記述 `private-input.json` [資料](https://example.invalid/a)';
    save(e, evidence);
    const before = [digest(p), digest(e), readdirSync(dir).sort()];
    const first = ok(run('render-review', p, e));
    assert.ok(first.includes(evidence.results[0].source));
    assert.match(first, /審査状態 REVIEWING/);
    assert.match(first, /採否は未承認/);
    assert.deepEqual(Buffer.from(ok(run('render-review', p, e))), Buffer.from(first));
    assert.deepEqual([digest(p), digest(e), readdirSync(dir).sort()], before);
  });
});

test('7. Duplicate decoded keys are rejected within each JSON object', () => {
  fixture('thermal', ({ p, e, plan, evidence }) => {
    evidence.results[0].source = '例 {"status": ["}", "a:b"], "status": "{"}';
    const escapedStatus = String.raw`"\u0073tatus":"pass"`;
    const sample = JSON.stringify(evidence).replace('"status":"pass"', escapedStatus);
    writeFileSync(e, sample);
    assert.equal(JSON.parse(ok(run('validate-evidence', p, e))).status, 'REVIEWING');

    writeFileSync(e, sample.replace(escapedStatus, `"status":"fail",${escapedStatus}`));
    invalidEvidence(p, e, 'DUPLICATE_JSON_KEY', 'evidence');

    const duplicatePlan = JSON.stringify(plan).replace('"thermal-oracle":"synthetic"',
      String.raw`"thermal\u002doracle":"observed","thermal-oracle":"synthetic"`);
    writeFileSync(p, duplicatePlan);
    bad(run('validate-plan', p), 'DUPLICATE_JSON_KEY', 'plan');
    invalidEvidence(p, e, 'DUPLICATE_JSON_KEY', 'plan');
  });
});
