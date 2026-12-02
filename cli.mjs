import { readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';

class InputError extends Error {
  constructor(code, path, details = {}) {
    super(code);
    this.report = { code, path, ...details };
  }
}

function reject(code, path, details) {
  throw new InputError(code, path, details);
}

function readLocalBytes(name, path) {
  const spelling = name.replaceAll('\\', '/');
  if (spelling.startsWith('//') || /^[a-z][a-z0-9+.-]*:\/\//i.test(spelling)) reject('LOCAL_FILE_REQUIRED', path);
  try {
    if (!statSync(name).isFile()) reject('LOCAL_FILE_REQUIRED', path);
    return readFileSync(name);
  } catch (error) {
    if (error instanceof InputError) throw error;
    reject('READ_ERROR', path);
  }
}

function parseJson(bytes, path, { exactIntegers = false, unicodeScalars = false } = {}) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    reject('INVALID_UTF8', path);
  }
  let data;
  try {
    // A captured exit code or revision must not round to a different integer during decoding.
    const checkLiteral = (key, value, context) => {
      if (exactIntegers && typeof value === 'number' && (!Number.isSafeInteger(value) || context?.source !== String(value))) {
        reject('INVALID_INTEGER_LITERAL', path);
      }
      if (unicodeScalars && (!key.isWellFormed() || (typeof value === 'string' && !value.isWellFormed()))) {
        reject('INVALID_UNICODE_SCALAR', path);
      }
      return value;
    };
    data = JSON.parse(text, exactIntegers || unicodeScalars ? checkLiteral : undefined);
  } catch (error) {
    if (error instanceof InputError) throw error;
    reject('INVALID_JSON', path);
  }
  checkObjectKeys(text, path);
  return data;
}

function readJson(name, path) {
  const bytes = readLocalBytes(name, path);
  return { data: parseJson(bytes, path), bytes };
}

function checkObjectKeys(text, path) {
  // In valid JSON, only an object key can be a string followed by a colon.
  const objects = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{') {
      objects.push(new Set());
    } else if (text[i] === '}') {
      objects.pop();
    } else if (text[i] === '"') {
      const start = i;
      i++;
      while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      let next = i + 1;
      while (next < text.length && /\s/.test(text[next])) next++;
      if (text[next] !== ':') continue;
      const key = JSON.parse(text.slice(start, i + 1));
      const keys = objects.at(-1);
      if (keys.has(key)) reject('DUPLICATE_JSON_KEY', path);
      keys.add(key);
    }
  }
}

// Log keys can contain private data. Report only the supplied record location.
export function objectShape(value, keys, path) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) {
    reject('EVENT_SHAPE', path);
  }
}

function fields(value, path, names) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) reject('EXPECTED_OBJECT', path);
  const keys = typeof names === 'string' ? new Set(names.split(' ')) : names;
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) reject('MISSING_FIELD', `${path}.${key}`);
  }
  for (const key of Object.keys(value)) {
    if (!keys.has(key)) reject('UNKNOWN_FIELD', `${path}.${key}`);
  }
}

function line(value, path) {
  if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value)) reject('EXPECTED_SINGLE_LINE', path);
}

function lines(object, path, names) {
  for (const key of names.split(' ')) line(object[key], `${path}.${key}`);
}

function identifier(value, path) {
  line(value, path);
  if (!/^[\p{L}\p{N}_][\p{L}\p{M}\p{N}._-]*$/u.test(value)) reject('INVALID_ID', path);
}

function positive(value, path) {
  if (!Number.isSafeInteger(value) || value < 1) reject('EXPECTED_POSITIVE_INTEGER', path);
}

function oneOf(value, path, options) {
  if (!options.includes(value)) reject('INVALID_ENUM', path);
}

function hash(value, path, length) {
  if (typeof value !== 'string' || value.length !== length || /[^0-9a-f]/.test(value)) reject('INVALID_HASH', path);
}

function utc(value, path) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) reject('INVALID_UTC', path);
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString().replace('.000Z', 'Z') !== value) reject('INVALID_UTC', path);
}

function list(value, path, check) {
  if (!Array.isArray(value) || !value.length) reject('EXPECTED_NONEMPTY_LIST', path);
  value.forEach((item, i) => check(item, `${path}[${i}]`));
}

function identity(value, path, version = 1) {
  if (value.schema_version !== version) reject('UNSUPPORTED_SCHEMA', `${path}.schema_version`);
  identifier(value.id, `${path}.id`);
  positive(value.revision, `${path}.revision`);
}

function validatePlan(p, { refreeze = false } = {}) {
  const keys = 'schema_version id revision state kind owner frozen_at audience job workaround hypothesis counterevidence baseline candidate fixture environment steps primary_metric success_rule guardrails required_test_ids required_test_kinds proposed_decision';
  fields(p, 'plan', refreeze ? keys + ' counterexample_tests' : keys);
  identity(p, 'plan', refreeze ? 2 : 1);
  oneOf(p.state, 'plan.state', ['frozen', 'draft']);
  if (p.state !== 'frozen') reject('PLAN_NOT_FROZEN', 'plan.state');
  oneOf(p.kind, 'plan.kind', ['product_comparison', 'regression']);
  utc(p.frozen_at, 'plan.frozen_at');
  lines(p, 'plan', 'owner audience job workaround hypothesis counterevidence environment success_rule');
  fields(p.baseline, 'plan.baseline', 'label ref');
  lines(p.baseline, 'plan.baseline', 'label ref');
  fields(p.candidate, 'plan.candidate', 'label sha');
  line(p.candidate.label, 'plan.candidate.label');
  hash(p.candidate.sha, 'plan.candidate.sha', 40);
  fields(p.fixture, 'plan.fixture', 'id sha256');
  identifier(p.fixture.id, 'plan.fixture.id');
  hash(p.fixture.sha256, 'plan.fixture.sha256', 64);
  fields(p.primary_metric, 'plan.primary_metric', 'id unit');
  identifier(p.primary_metric.id, 'plan.primary_metric.id');
  line(p.primary_metric.unit, 'plan.primary_metric.unit');
  list(p.steps, 'plan.steps', line);
  list(p.guardrails, 'plan.guardrails', line);
  const required = new Set();
  list(p.required_test_ids, 'plan.required_test_ids', (id, path) => {
    identifier(id, path);
    if (required.has(id)) reject('DUPLICATE_REQUIRED_TEST_ID', path);
    required.add(id);
  });
  fields(p.required_test_kinds, 'plan.required_test_kinds', required);
  for (const id of required) {
    oneOf(p.required_test_kinds[id], `plan.required_test_kinds.${id}`, evidenceKinds);
  }
  oneOf(p.proposed_decision, 'plan.proposed_decision', ['continue', 'retest', 'hold', 'reject']);
}

function validateStorage(storage, sha) {
  fields(storage, 'evidence.storage', 'status remote_sha');
  oneOf(storage.status, 'evidence.storage.status', ['not_saved', 'local_saved', 'remote_verified']);
  const path = 'evidence.storage.remote_sha';
  if (storage.status === 'remote_verified') {
    hash(storage.remote_sha, path, 40);
    if (storage.remote_sha !== sha) reject('REMOTE_SHA_MISMATCH', path);
  } else if (storage.remote_sha !== null) {
    reject('UNEXPECTED_REMOTE_SHA', path);
  }
}

function validateEvidence(p, digest, e) {
  fields(e, 'evidence', 'schema_version id revision plan_sha256 submitted_sha results observed_summary unverified_summary next_action storage preview production');
  identity(e, 'evidence');
  if (e.id !== p.id) reject('PLAN_ID_MISMATCH', 'evidence.id');
  if (e.revision !== p.revision) reject('REVISION_MISMATCH', 'evidence.revision');
  hash(e.plan_sha256, 'evidence.plan_sha256', 64);
  if (e.plan_sha256 !== digest) reject('PLAN_SHA_MISMATCH', 'evidence.plan_sha256');
  hash(e.submitted_sha, 'evidence.submitted_sha', 40);
  if (e.submitted_sha !== p.candidate.sha) reject('SUBMITTED_SHA_MISMATCH', 'evidence.submitted_sha');
  lines(e, 'evidence', 'observed_summary unverified_summary next_action');
  validateStorage(e.storage, e.submitted_sha);
  fields(e.preview, 'evidence.preview', 'status');
  oneOf(e.preview.status, 'evidence.preview.status', ['not_published', 'private', 'public']);
  fields(e.production, 'evidence.production', 'status');
  oneOf(e.production.status, 'evidence.production.status', ['not_deployed', 'deployed']);
  if (!Array.isArray(e.results)) reject('EXPECTED_LIST', 'evidence.results');
  const planned = new Set(p.required_test_ids);
  const attempts = new Set();
  const outcomes = new Map();
  for (const [i, r] of e.results.entries()) {
    const path = `evidence.results[${i}]`;
    fields(r, path, 'trial_id attempt test_id observed_at kind status tested_sha artifact_sha256 source');
    identifier(r.trial_id, `${path}.trial_id`);
    positive(r.attempt, `${path}.attempt`);
    identifier(r.test_id, `${path}.test_id`);
    utc(r.observed_at, `${path}.observed_at`);
    oneOf(r.kind, `${path}.kind`, evidenceKinds);
    oneOf(r.status, `${path}.status`, ['pass', 'fail', 'skipped', 'unverified']);
    hash(r.tested_sha, `${path}.tested_sha`, 40);
    if (r.tested_sha !== e.submitted_sha) reject('TESTED_SHA_MISMATCH', `${path}.tested_sha`);
    hash(r.artifact_sha256, `${path}.artifact_sha256`, 64);
    line(r.source, `${path}.source`);
    if (!planned.has(r.test_id)) reject('UNPLANNED_TEST_ID', `${path}.test_id`);
    const pair = JSON.stringify([r.trial_id, r.attempt]);
    if (attempts.has(pair)) reject('DUPLICATE_TRIAL_ATTEMPT', `${path}.attempt`);
    if (outcomes.has(r.test_id)) reject('DUPLICATE_TEST_RESULT', `${path}.test_id`);
    attempts.add(pair);
    outcomes.set(r.test_id, r);
  }
  return outcomes;
}

function assess(p, outcomes) {
  return p.required_test_ids.map(test_id => {
    const result = outcomes.get(test_id);
    const reasons = [];
    if (!result) {
      reasons.push('missing');
    } else {
      if (result.status !== 'pass') reasons.push(result.status);
      if (result.observed_at < p.frozen_at) reasons.push('pre_freeze');
      if (result.kind !== p.required_test_kinds[test_id]) reasons.push('kind_mismatch');
    }
    return { test_id, result, reasons };
  });
}

export function evidenceIssues(checks) {
  return checks.filter(check => check.reasons.length > 0).map(({ test_id, reasons }) => ({ test_id, reasons }));
}

// CommonMark code spans keep submitted prose literal, including embedded backticks.
function literal(value) {
  let width = 1;
  for (const run of value.matchAll(/`+/g)) width = Math.max(width, run[0].length + 1);
  const fence = '`'.repeat(width);
  return `${fence} ${value} ${fence}`;
}

const decisions = { continue: '継続', retest: '再試験', hold: '保留', reject: '不採用' };
const reasonsJa = { missing: '記録なし', unverified: '未確認', skipped: 'スキップ', fail: '失敗', pre_freeze: '計画固定前の探索記録', kind_mismatch: '計画と証拠の種類が不一致' };
const kinds = { synthetic: '合成試験', observed: '実操作', official: '公式記載', post: '投稿' };
const evidenceKinds = Object.keys(kinds);
const storageLabels = { not_saved: '未保存', local_saved: 'ローカル保存', remote_verified: 'リモート保存の申告・提出SHA一致' };
const previewLabels = { not_published: '未公開', private: '限定公開', public: '一般公開' };
const productionLabels = { not_deployed: '未配備', deployed: '配備済み' };

function render(p, digest, e, checks, status) {
  const card = [
    `# 実験レビュー ${literal(p.id)}（第${p.revision}版）`, '',
    `**審査状態 ${status}**　${status === 'HOLD' ? '必須試験に保留理由があります。' : '必須試験の記録が揃い、担当者の判断を待っています。'}`,
    `計画上の提案は「${decisions[p.proposed_decision]}」（${p.proposed_decision}）。採否は未承認です。`,
    'この審査の範囲は必須試験の記録確認までです。採用、マージ、公開、配備の承認、公開品質や市場価値の認定は含みません。', '',
    '## 何を比べたか', '',
    `- 対象と課題　${literal(p.audience)} ／ ${literal(p.job)}`,
    `- 現在の手段　${literal(p.workaround)}`,
    `- 仮説　${literal(p.hypothesis)}`,
    `- 反証・比較の限界　${literal(p.counterevidence)}`,
    `- 比較元　${literal(p.baseline.label)} ／ ${literal(p.baseline.ref)}`,
    `- 候補　${literal(p.candidate.label)} ／ ${literal(e.submitted_sha)}`,
    `- 計画固定　${p.frozen_at} ／ SHA-256 ${literal(digest)}`,
    `- 固定入力　${literal(p.fixture.id)} ／ SHA-256 ${literal(p.fixture.sha256)}`,
    `- 環境　${literal(p.environment)}`,
    `- 主指標　${literal(p.primary_metric.id)}（${literal(p.primary_metric.unit)}）`,
    `- 判定条件　${literal(p.success_rule)}`
  ];
  p.steps.forEach((step, i) => card.push(`- 手順 ${i + 1}　${literal(step)}`));
  for (const guardrail of p.guardrails) card.push(`- 維持する条件　${literal(guardrail)}`);
  card.push('', '## 必須試験', '');
  for (const { test_id, result, reasons } of checks) {
    const credit = reasons.length ? `算入せず（${reasons.map(reason => `${reasonsJa[reason]} / ${reason}`).join('、')}）` : '算入';
    card.push(`- ${literal(test_id)}　${credit}`);
    if (result) {
      card.push(`  - ${kinds[result.kind]}（${result.kind}）／ ${result.status} ／ ${result.observed_at} ／ 試行 ${literal(result.trial_id)}（${result.attempt}回目）`,
        `  - 出典　${literal(result.source)} ／ 成果物 SHA-256 ${literal(result.artifact_sha256)}`);
    }
  }
  card.push('', '## 結果と次の判断', '',
    `- 提出者が記録した結果　${literal(e.observed_summary)}`,
    `- 未検証の点　${literal(e.unverified_summary)}`,
    `- 次の担当と作業　${literal(p.owner)} ／ ${literal(e.next_action)}`,
    '- 利用者への効果と需要は別の判断事項です。証拠の種類や必須試験の合否からは確定しません。', '',
    '## 保存・公開の提出記録', '',
    `- 保存　${storageLabels[e.storage.status]}（${e.storage.status}）`,
    `- リモート SHA　${e.storage.remote_sha === null ? '記録なし' : literal(e.storage.remote_sha)}`,
    `- プレビュー　${previewLabels[e.preview.status]}（${e.preview.status}）`,
    `- 本番　${productionLabels[e.production.status]}（${e.production.status}）`, '',
    '計画ファイルのバイト列を照合しました。固定入力と成果物の SHA-256 は形式のみ確認し、参照先のバイト列と稼働状態は照会していません。');
  return card.join('\n') + '\n';
}

function main([command, ...paths]) {
  oneOf(command, 'command', ['validate-plan', 'validate-evidence', 'render-review']);
  if (paths.length !== (command === 'validate-plan' ? 1 : 2)) reject('ARGUMENT_COUNT', 'arguments');
  const { data: plan, bytes } = readJson(paths[0], 'plan');
  validatePlan(plan);
  const plan_sha256 = createHash('sha256').update(bytes).digest('hex');
  const snapshot = { id: plan.id, revision: plan.revision, plan_sha256 };
  if (command === 'validate-plan') return JSON.stringify({ status: 'FROZEN', ...snapshot }) + '\n';
  const { data: evidence } = readJson(paths[1], 'evidence');
  const checks = assess(plan, validateEvidence(plan, plan_sha256, evidence));
  const issues = evidenceIssues(checks);
  const status = issues.length ? 'HOLD' : 'REVIEWING';
  if (command === 'render-review') return render(plan, plan_sha256, evidence, checks, status);
  if (issues.length) reject('HOLD', 'evidence.results', { issues });
  return JSON.stringify({ status, ...snapshot, submitted_sha: evidence.submitted_sha, proposed_decision: plan.proposed_decision }) + '\n';
}

export {
  InputError, reject, fields, line, identifier, positive, oneOf, hash, utc,
  validatePlan, validateEvidence, assess, parseJson, readLocalBytes,
};

function isEntryPoint() {
  if (typeof import.meta.main === 'boolean') return import.meta.main;
  // Earlier Node 22 versions resolve the module's symlinks but keep the launch spelling in argv.
  const entry = process.argv[1];
  if (entry === import.meta.filename) return true;
  if (!entry || !/^(?:[a-z]:[\\/]|\/(?!\/))/i.test(entry)) return false;
  const options = { bigint: true, throwIfNoEntry: false };
  const launched = statSync(entry, options);
  if (!launched?.isFile() || launched.ino === 0n) return false;
  const moduleFile = statSync(import.meta.filename, options);
  return moduleFile && launched.dev === moduleFile.dev && launched.ino === moduleFile.ino;
}

if (isEntryPoint()) {
  try {
    process.stdout.write(main(process.argv.slice(2)));
  } catch (error) {
    const report = error instanceof InputError ? error.report : { code: 'INTERNAL_ERROR', path: 'cli' };
    process.stderr.write(JSON.stringify(report) + '\n');
    process.exitCode = report.code === 'HOLD' ? 1 : 2;
  }
}
