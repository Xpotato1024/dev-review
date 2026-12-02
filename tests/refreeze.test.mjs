import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { InputError } from '../cli.mjs';
import { refreeze } from '../refreeze.mjs';
import { decide } from '../review-loop.mjs';

const read = path => readFileSync(new URL('../fixtures/' + path + '.json', import.meta.url));
const encode = value => Buffer.from(JSON.stringify(value));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const previous = {
  snapshot: read('independent-counterexample/snapshot'),
  plan: read('review-loop/plan'),
  evidence: read('review-loop/evidence'),
  review: read('review-loop/review'),
  counterexamples: read('independent-counterexample/counterexamples'),
};
const successor = {
  plan: read('refreeze/plan'), evidence: read('refreeze/evidence'), review: read('refreeze/review'),
};
const transition = read('refreeze/transition');
const firstId = 'keyboard-correction';

function scenario() {
  return {
    t: JSON.parse(transition), old: { ...previous }, plan: JSON.parse(successor.plan),
    evidence: JSON.parse(successor.evidence), review: JSON.parse(successor.review),
  };
}

// Recompute byte pins so semantic tests can reach the checks behind them.
function packet(s) {
  const plan = encode(s.plan);
  const planPin = digest(plan);
  const evidence = s.evidence && encode({ ...s.evidence, plan_sha256: planPin });
  const evidencePin = evidence && digest(evidence);
  const review = s.review && encode({ ...s.review, plan_sha256: planPin, evidence_sha256: evidencePin });
  return [encode({ ...s.t, predecessor_snapshot_sha256: digest(s.old.snapshot),
    plan_sha256: planPin, evidence_sha256: evidencePin, review_sha256: review && digest(review) }),
    s.old, { plan, evidence, review }];
}

function run(edit) {
  const s = scenario();
  edit(s);
  return refreeze(...packet(s));
}

function held(result, item = 'independent') {
  assert.equal(result.status, 'blocked');
  assert.equal(result.hold_released, false);
  if (item === null) assert.equal(result.proposal, null);
  else {
    assert.equal(result.proposal.item, item);
    assert.equal(result.proposal.action, 'consider_item');
  }
}

test('a genuine v2 hold reaches human review only through the complete successor packet', () => {
  const oldDecision = () => decide(previous.snapshot, previous.plan, previous.evidence, previous.review,
    { counterexampleBytes: previous.counterexamples });
  assert.equal(oldDecision().reason, 'open_counterexample');
  const result = refreeze(transition, previous, successor);
  assert.equal(result.status, 'review_ready');
  assert.equal(result.hold_released, true);
  assert.equal(result.verified_transition_sha256, digest(transition));
  assert.deepEqual(refreeze(transition, previous, successor), result);
  assert.equal(oldDecision().reason, 'open_counterexample');
  assert.throws(() => decide(transition, successor.plan, successor.evidence, successor.review), InputError);
  assert.throws(() => run(s => { s.old.snapshot = read('review-loop/snapshot'); }), InputError);
});

test('retaining an outer pin while omitting or replacing any pinned input fails closed', () => {
  for (const [side, fixtures] of [['old', previous], ['new', successor]]) {
    for (const [name, data] of Object.entries(fixtures)) {
      for (const replacement of [null, Buffer.concat([data, Buffer.from('\n')])]) {
        const changed = { ...fixtures, [name]: replacement };
        assert.throws(() => refreeze(transition, side === 'old' ? changed : previous,
          side === 'new' ? changed : successor), InputError, side + '.' + name);
      }
    }
  }
});

test('repinning an invalid predecessor cannot establish a historical hold', () => {
  for (const edit of [
    r => { r.evidence_sha256 = '0'.repeat(64); },
    r => { r.candidate_sha = '0'.repeat(40); },
    r => { r.attempt++; },
    r => { r.reviewed_at = '2099-01-01T00:00:00Z'; },
    r => { r.reviewer = 'builder'; },
    r => { r.findings = []; },
  ]) {
    assert.throws(() => run(s => {
      const record = JSON.parse(s.old.counterexamples);
      edit(record);
      s.old.counterexamples = encode(record);
      s.old.snapshot = encode({ ...JSON.parse(s.old.snapshot), open_counterexamples_sha256: digest(s.old.counterexamples) });
    }), InputError);
  }
});

test('repinning cannot transfer the hold to another subject or release stale evidence', () => {
  const wrong = 'c'.repeat(40);
  const cases = [
    s => { s.t.repo = s.review.repo = 'example/other'; },
    s => {
      s.t.item = s.plan.id = s.evidence.id = s.review.item = 'replacement';
      for (const item of s.t.items) {
        if (item.id === 'counter') item.id = 'replacement';
        item.depends_on = item.depends_on.map(id => id === 'counter' ? 'replacement' : id);
      }
    },
    s => { s.plan.candidate.sha = wrong; },
    s => { s.evidence.submitted_sha = wrong; },
    s => { s.evidence.results[0].tested_sha = wrong; },
    s => { s.evidence.results[0].trial_id += '-other'; },
    s => { s.evidence.results[0].attempt--; },
    s => { s.review.candidate_sha = wrong; },
    s => { s.review.reviewer += '-other'; },
    s => { s.t.reviewer = s.review.reviewer = s.t.implementer.toUpperCase(); },
    s => { s.t.implementer = 'successor-builder'; s.t.reviewer = s.review.reviewer = JSON.parse(s.old.snapshot).implementer; },
    s => { s.evidence.results[0].artifact_sha256 = JSON.parse(s.old.evidence).results[0].artifact_sha256; },
    s => { s.t.attempt = s.review.attempt = 1; s.evidence.results.forEach(row => { row.attempt = 1; }); },
    s => { s.plan.revision = s.evidence.revision = 1; },
    s => { s.plan.frozen_at = JSON.parse(s.old.snapshot).as_of; },
    s => { s.t.started_at = JSON.parse(s.old.snapshot).as_of; },
    s => { s.evidence.results[0].observed_at = JSON.parse(s.old.snapshot).as_of; },
    s => { s.review.reviewed_at = s.t.started_at; },
    s => { s.review.reviewed_at = '2099-01-01T00:00:00Z'; },
  ];
  for (const edit of cases) assert.throws(() => run(edit), InputError);
  // The reviewer hash can be re-pinned independently of its internal evidence binding.
  const review = encode({ ...JSON.parse(successor.review), evidence_sha256: digest(previous.evidence) });
  const t = encode({ ...JSON.parse(transition), review_sha256: digest(review) });
  assert.throws(() => refreeze(t, previous, { ...successor, review }), InputError);
});

function addSecond(s) {
  const record = JSON.parse(s.old.counterexamples);
  const id = 'second-case';
  const reproduction = ['Open a synthetic second field.'];
  const acceptance = 'The second field retains its value.';
  record.findings.push({ proposed_test_id: id, reproduction, observed: 'The second field was empty.', acceptance });
  s.old.counterexamples = encode(record);
  s.old.snapshot = encode({ ...JSON.parse(s.old.snapshot), open_counterexamples_sha256: digest(s.old.counterexamples) });
  s.plan.counterexample_tests.push({ test_id: id, reproduction, acceptance });
  s.plan.required_test_ids.push(id);
  s.plan.required_test_kinds[id] = 'synthetic';
  s.t.trials[id] = 'second-2';
  s.evidence.results.push({ ...s.evidence.results[0], test_id: id, trial_id: 'second-2',
    artifact_sha256: digest(encode('Synthetic second field retained its value.')) });
}

test('all admitted cases map one-to-one into required tests with the original reproduction and acceptance', () => {
  assert.equal(run(addSecond).hold_released, true);
  const cases = [
    s => s.plan.counterexample_tests.pop(),
    s => s.plan.counterexample_tests.push({ ...s.plan.counterexample_tests[0] }),
    s => { s.plan.counterexample_tests[0].test_id = 'another-test'; },
    s => { s.plan.counterexample_tests[0].reproduction.reverse(); },
    s => { s.plan.counterexample_tests[0].acceptance = s.plan.counterexample_tests[1].acceptance; },
    s => {
      s.plan.required_test_ids = s.plan.required_test_ids.filter(id => id !== 'second-case');
      delete s.plan.required_test_kinds['second-case'];
      delete s.t.trials['second-case'];
      s.evidence.results = s.evidence.results.filter(row => row.test_id !== 'second-case');
    },
  ];
  for (const edit of cases) {
    assert.throws(() => run(s => { addSecond(s); edit(s); }), InputError);
  }
});

test('the successor keeps the old mandatory test and its evidence kind', () => {
  assert.throws(() => run(s => {
    s.plan.required_test_ids = s.plan.required_test_ids.filter(id => id !== 'normalize');
    delete s.plan.required_test_kinds.normalize;
    delete s.t.trials.normalize;
    s.evidence.results = s.evidence.results.filter(row => row.test_id !== 'normalize');
  }), InputError);
  assert.throws(() => run(s => {
    s.plan.required_test_kinds.normalize = 'official';
    s.evidence.results.find(row => row.test_id === 'normalize').kind = 'official';
  }), InputError);
});

test('a corrected head stays held while a test, observation, permission or independent acceptance is pending', () => {
  for (const edit of [
    s => { s.evidence = s.review = null; },
    s => { s.review = null; },
    s => { s.evidence.results = s.evidence.results.filter(row => row.test_id !== firstId); },
    s => { s.evidence.results.find(row => row.test_id === firstId).status = 'skipped'; },
    s => { s.evidence.results.find(row => row.test_id === firstId).status = 'unverified'; },
    s => { s.evidence.results.find(row => row.test_id === firstId).kind = 'official'; },
    s => { s.evidence.results = s.evidence.results.filter(row => row.test_id === firstId); },
    s => {
      s.evidence.results.find(row => row.test_id === firstId).status = 'fail';
      const { reproduction, observed, acceptance } = JSON.parse(s.old.counterexamples).findings[0];
      s.review.outcome = 'changes';
      s.review.findings = [{ test_id: firstId, reproduction, observed, acceptance }];
    },
    s => {
      const { reproduction, observed, acceptance } = JSON.parse(s.old.counterexamples).findings[0];
      s.review.outcome = 'changes';
      s.review.findings = [{ test_id: firstId, reproduction, observed, acceptance }];
    },
    s => { s.review.outcome = 'policy_denied'; },
    s => { s.t.gate = 'awaiting_confirmation'; },
  ]) held(run(edit));
});

test('either global stop suppresses all proposals before incomplete proof can become a release', () => {
  for (const which of ['old', 'new']) {
    const result = run(s => {
      if (which === 'old') s.old.snapshot = encode({ ...JSON.parse(s.old.snapshot), gate: 'stop_all' });
      else s.t.gate = 'stop_all';
      s.old.counterexamples = null;
      s.evidence = s.review = null;
    });
    held(result, null);
    assert.equal(result.reason, 'stop_all');
  }
});

test('a held item can propose only the first ready item whose prerequisites are approved', () => {
  const decision = addReady => run(s => {
    s.review = null;
    s.t.items.find(item => item.id === 'independent').depends_on = ['dependent'];
    if (addReady) s.t.items.push(
      { id: 'root', state: 'approved', depends_on: [] },
      { id: 'allowed', state: 'ready', depends_on: ['root'] },
      { id: 'later', state: 'ready', depends_on: [] });
  });
  held(decision(false), null);
  held(decision(true), 'allowed');
  assert.deepEqual(decision(true), decision(true));
  held(run(s => {
    s.t.items.push({ id: 'paused-root', state: 'denied', depends_on: [] });
    s.t.items.find(item => item.id === s.t.item).depends_on.push('paused-root');
  }));
});

test('a valid hold on attempt three cannot grant a fourth attempt a fresh budget', () => {
  const decision = run(s => {
    const oldPlan = JSON.parse(s.old.plan);
    const oldSnapshot = JSON.parse(s.old.snapshot);
    const oldEvidence = JSON.parse(s.old.evidence);
    const oldReview = JSON.parse(s.old.review);
    const record = JSON.parse(s.old.counterexamples);
    for (const [plan, snapshot, evidence, attempt] of [
      [oldPlan, oldSnapshot, oldEvidence, 3], [s.plan, s.t, s.evidence, 4],
    ]) {
      plan.required_test_ids.push('other');
      plan.required_test_kinds.other = 'synthetic';
      snapshot.attempt = attempt;
      snapshot.trials.other = 'other-' + attempt;
      evidence.results.push({ ...evidence.results[0], test_id: 'other', trial_id: snapshot.trials.other,
        artifact_sha256: digest(encode('Other synthetic capture ' + attempt)) });
      evidence.results.forEach(row => { row.attempt = attempt; });
    }
    oldSnapshot.history = [{ attempt: 1, failed_test_ids: ['normalize'] }, { attempt: 2, failed_test_ids: ['other'] }];
    s.old.plan = encode(oldPlan);
    oldSnapshot.plan_sha256 = oldEvidence.plan_sha256 = oldReview.plan_sha256 = record.plan_sha256 = digest(s.old.plan);
    s.old.evidence = encode(oldEvidence);
    oldSnapshot.evidence_sha256 = oldReview.evidence_sha256 = record.evidence_sha256 = digest(s.old.evidence);
    oldReview.attempt = record.attempt = oldSnapshot.attempt;
    s.old.review = encode(oldReview);
    s.old.counterexamples = encode(record);
    oldSnapshot.review_sha256 = digest(s.old.review);
    oldSnapshot.open_counterexamples_sha256 = digest(s.old.counterexamples);
    s.old.snapshot = encode(oldSnapshot);
    s.review.attempt = s.t.attempt;
  });
  held(decision);
  assert.equal(decision.reason, 'attempt_limit');
});

test('the local CLI follows a refreeze through re-observation, independent acceptance and global stop', () => {
  const cli = fileURLToPath(new URL('../refreeze-cli.mjs', import.meta.url));
  const paths = ['refreeze/transition', 'independent-counterexample/snapshot', 'review-loop/plan',
    'review-loop/evidence', 'review-loop/review', 'independent-counterexample/counterexamples',
    'refreeze/plan', 'refreeze/evidence', 'refreeze/review']
    .map(p => fileURLToPath(new URL('../fixtures/' + p + '.json', import.meta.url)));
  function invoke(files) {
    const proc = spawnSync(process.execPath, [cli, ...files], { encoding: 'utf8', timeout: 10000 });
    assert.ifError(proc.error);
    assert.equal(proc.stderr, '');
    return [proc.status, JSON.parse(proc.stdout)];
  }
  const [success, ready] = invoke(paths);
  assert.equal(success, 0);
  assert.equal(ready.status, 'review_ready');
  assert.equal(ready.hold_released, true);
  const [invalid, refused] = invoke([...paths.slice(0, -1), '-']);
  assert.equal(invalid, 2);
  held(refused, null);
  assert.equal(refused.reason, 'ARTIFACT_PRESENCE_MISMATCH');

  const dir = mkdtempSync(join(tmpdir(), 'refreeze-cli-'));
  const file = join(dir, 'transition.json');
  try {
    const t = JSON.parse(transition);
    writeFileSync(file, encode({ ...t, evidence_sha256: null, review_sha256: null }));
    const [refrozen, waiting] = invoke([file, ...paths.slice(1, 7), '-', '-']);
    assert.equal(refrozen, 1);
    held(waiting);
    assert.equal(waiting.reason, 'incomplete_evidence');
    writeFileSync(file, encode({ ...t, review_sha256: null }));
    const [observed, awaitingReview] = invoke([file, ...paths.slice(1, 8), '-']);
    assert.equal(observed, 1);
    held(awaitingReview);
    assert.equal(awaitingReview.reason, 'independent_review_required');
    writeFileSync(file, transition);
    assert.deepEqual(invoke([file, ...paths.slice(1)]), [success, ready]);
    writeFileSync(file, encode({ ...t, gate: 'stop_all' }));
    const [stopped, stop] = invoke([file, ...Array(8).fill(join(dir, 'absent'))]);
    assert.equal(stopped, 1);
    held(stop, null);
    assert.equal(stop.reason, 'stop_all');
  } finally {
    unlinkSync(file);
    rmdirSync(dir);
  }
});
