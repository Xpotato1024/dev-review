import { createHash } from 'node:crypto';
import {
  assess, evidenceIssues, fields, hash, identifier, line, oneOf, parseJson, positive, reject,
  utc, validateEvidence, validatePlan,
} from './cli.mjs';
import { nextEligible } from './queue.mjs';

export const maxAttempts = 3;
const localHolds = ['policy_denied', 'environment_blocked', 'manual'];

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function pinned(bytes, expected, path, jsonOptions) {
  if (!(bytes instanceof Uint8Array) || expected === null || digest(bytes) !== expected) {
    reject('ARTIFACT_PIN_MISMATCH', path);
  }
  return parseJson(bytes, path, jsonOptions);
}

export function checkPresence(bytes, expected, path) {
  if ((bytes === null) !== (expected === null)) reject('ARTIFACT_PRESENCE_MISMATCH', path);
}

export function validateSnapshot(s, { refreeze = false } = {}) {
  const common = 'schema_version repo item candidate_sha plan_sha256 attempt started_at as_of implementer reviewer evidence_sha256 review_sha256 trials event gate';
  if (refreeze) {
    fields(s, 'snapshot', common + ' items kind predecessor_snapshot_sha256');
    if (s.schema_version !== 3) reject('UNSUPPORTED_SCHEMA', 'snapshot.schema_version');
    oneOf(s.kind, 'snapshot.kind', ['counterexample_refreeze']);
    hash(s.predecessor_snapshot_sha256, 'snapshot.predecessor_snapshot_sha256', 64);
  } else {
    fields(s, 'snapshot', common + ' history items' + (s?.schema_version === 2 ? ' open_counterexamples_sha256' : ''));
    if (![1, 2].includes(s.schema_version)) reject('UNSUPPORTED_SCHEMA', 'snapshot.schema_version');
  }
  if (s.schema_version === 2) {
    hash(s.open_counterexamples_sha256, 'snapshot.open_counterexamples_sha256', 64);
    if (s.evidence_sha256 === null) reject('COUNTEREXAMPLE_WITHOUT_EVIDENCE', 'snapshot.evidence_sha256');
  }
  if (typeof s.repo !== 'string' || !/^[A-Za-z0-9_-]+\/[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(s.repo)) {
    reject('INVALID_REPO', 'snapshot.repo');
  }
  identifier(s.item, 'snapshot.item');
  hash(s.candidate_sha, 'snapshot.candidate_sha', 40);
  hash(s.plan_sha256, 'snapshot.plan_sha256', 64);
  for (const key of ['evidence_sha256', 'review_sha256']) {
    if (s[key] !== null) hash(s[key], 'snapshot.' + key, 64);
  }
  if (s.review_sha256 !== null && s.evidence_sha256 === null) reject('REVIEW_WITHOUT_EVIDENCE', 'snapshot.review_sha256');
  positive(s.attempt, 'snapshot.attempt');
  utc(s.started_at, 'snapshot.started_at');
  utc(s.as_of, 'snapshot.as_of');
  if (s.started_at > s.as_of) reject('INVALID_ATTEMPT_WINDOW', 'snapshot.as_of');
  identifier(s.implementer, 'snapshot.implementer');
  identifier(s.reviewer, 'snapshot.reviewer');
  if (s.implementer.normalize('NFKC').toLowerCase() === s.reviewer.normalize('NFKC').toLowerCase()) {
    reject('SELF_REVIEW', 'snapshot.reviewer');
  }
  fields(s.event, 'snapshot.event', 'kind id');
  oneOf(s.event.kind, 'snapshot.event.kind', ['codex_exit', 'refresh']);
  identifier(s.event.id, 'snapshot.event.id');
  oneOf(s.gate, 'snapshot.gate', ['open', 'awaiting_confirmation', ...localHolds, 'stop_all']);
}

export function validateTrialAssignment(s, plan) {
  if (plan.id !== s.item || plan.candidate.sha !== s.candidate_sha) reject('PLAN_TARGET_MISMATCH', 'plan');
  if (plan.frozen_at > s.started_at) reject('ATTEMPT_BEFORE_FREEZE', 'snapshot.started_at');
  const checks = new Set(plan.required_test_ids);
  fields(s.trials, 'snapshot.trials', checks);
  const trialIds = new Set();
  for (const id of checks) {
    const trial = s.trials[id];
    identifier(trial, 'snapshot.trials.' + id);
    if (trialIds.has(trial)) reject('DUPLICATE_TRIAL', 'snapshot.trials.' + id);
    trialIds.add(trial);
  }
  return checks;
}

function validateAttempt(s, plan) {
  const checks = validateTrialAssignment(s, plan);
  if (!Array.isArray(s.history) || s.history.length !== s.attempt - 1) reject('INCOMPLETE_HISTORY', 'snapshot.history');
  const previous = new Set();
  let repeated = false;
  for (const [i, entry] of s.history.entries()) {
    const path = 'snapshot.history[' + i + ']';
    fields(entry, path, 'attempt failed_test_ids');
    if (entry.attempt !== i + 1) reject('NONCONSECUTIVE_ATTEMPT', path + '.attempt');
    const ids = entry.failed_test_ids;
    if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length ||
        ids.some(id => !checks.has(id))) reject('INVALID_FAILURE_IDS', path + '.failed_test_ids');
    for (const id of ids) {
      if (previous.has(id)) repeated = true;
      previous.add(id);
    }
  }
  return { previous, repeated };
}

export function validateTrials(s, plan, evidence) {
  const outcomes = validateEvidence(plan, s.plan_sha256, evidence);
  for (const [id, row] of outcomes) {
    if (row.attempt !== s.attempt || row.trial_id !== s.trials[id]) reject('TRIAL_MISMATCH', 'evidence.results.' + id);
    if (row.observed_at < s.started_at || row.observed_at > s.as_of) {
      reject('OBSERVATION_OUTSIDE_ATTEMPT', 'evidence.results.' + id);
    }
  }
  return assess(plan, outcomes);
}

function validateReviewBinding(r, s, checks, path) {
  if (r.schema_version !== 1) reject('REVIEW_BINDING_MISMATCH', path + '.schema_version');
  for (const key of ['repo', 'item', 'candidate_sha', 'plan_sha256', 'attempt', 'evidence_sha256', 'reviewer']) {
    if (r[key] !== s[key]) reject('REVIEW_BINDING_MISMATCH', path + '.' + key);
  }
  utc(r.reviewed_at, path + '.reviewed_at');
  if (r.reviewed_at < s.started_at || r.reviewed_at > s.as_of ||
      checks.some(c => c.result && c.result.observed_at > r.reviewed_at)) reject('INVALID_REVIEW_TIME', path + '.reviewed_at');
}

function validateReproduction(f, path) {
  if (!Array.isArray(f.reproduction) || !f.reproduction.length) reject('MISSING_REPRODUCTION', path + '.reproduction');
  f.reproduction.forEach((step, j) => line(step, path + '.reproduction[' + j + ']'));
  line(f.observed, path + '.observed');
  line(f.acceptance, path + '.acceptance');
}

export function validateReview(r, s, checks) {
  fields(r, 'review', 'schema_version repo item candidate_sha plan_sha256 attempt evidence_sha256 reviewer reviewed_at outcome findings');
  validateReviewBinding(r, s, checks, 'review');
  oneOf(r.outcome, 'review.outcome', ['accept', 'changes', ...localHolds]);
  if (!Array.isArray(r.findings) || (r.outcome === 'changes') !== (r.findings.length > 0)) {
    reject('INCONSISTENT_FINDINGS', 'review.findings');
  }
  const planned = new Set(checks.map(c => c.test_id));
  const findings = new Map();
  for (const [i, f] of r.findings.entries()) {
    const path = 'review.findings[' + i + ']';
    fields(f, path, 'test_id reproduction observed acceptance');
    if (!planned.has(f.test_id) || findings.has(f.test_id)) reject('INVALID_FINDING_ID', path + '.test_id');
    validateReproduction(f, path);
    findings.set(f.test_id, f);
  }
  if (r.outcome === 'accept' || r.outcome === 'changes') {
    if (checks.some(c => c.reasons.includes('fail') && !findings.has(c.test_id))) {
      reject('UNACCOUNTED_TEST_FAILURE', 'review');
    }
  }
  return checks.filter(c => findings.has(c.test_id)).map(c => findings.get(c.test_id));
}

function validateCounterexamples(record, s, plan, checks) {
  const path = 'counterexamples';
  fields(record, path, 'schema_version kind repo item candidate_sha plan_revision plan_sha256 attempt evidence_sha256 reviewer reviewed_at findings');
  oneOf(record.kind, path + '.kind', ['independent_counterexamples']);
  validateReviewBinding(record, s, checks, path);
  if (record.plan_revision !== plan.revision) reject('PLAN_REVISION_MISMATCH', path + '.plan_revision');
  if (!Array.isArray(record.findings) || !record.findings.length) reject('EMPTY_COUNTEREXAMPLES', path + '.findings');
  const nameKey = id => id.normalize('NFKC').toLowerCase();
  const used = new Set(plan.required_test_ids.map(nameKey));
  for (const [i, finding] of record.findings.entries()) {
    const at = path + '.findings[' + i + ']';
    fields(finding, at, 'proposed_test_id reproduction observed acceptance');
    identifier(finding.proposed_test_id, at + '.proposed_test_id');
    const key = nameKey(finding.proposed_test_id);
    if (used.has(key)) reject('COUNTEREXAMPLE_ID_COLLISION', at + '.proposed_test_id');
    used.add(key);
    validateReproduction(finding, at);
  }
}

// Called after nextEligible has validated the entire queue.
export function queueHoldReason(s) {
  if (s.gate !== 'open') return s.gate;
  const current = s.items.find(item => item.id === s.item);
  const approved = new Set(s.items.filter(item => item.state === 'approved').map(item => item.id));
  return current.depends_on.some(id => !approved.has(id)) ? 'unapproved_dependency' : null;
}

// All inputs are caller-supplied bytes. The snapshot is the supervisor's trust boundary.
export function decide(snapshotBytes, planBytes, evidenceBytes = null, reviewBytes = null,
  { replayedExitId = null, counterexampleBytes, diagnostics = false } = {}) {
  const readCounterexamples = counterexampleBytes === undefined ? undefined : () => counterexampleBytes;
  return decideWithAttachments(snapshotBytes, () => [planBytes, evidenceBytes, reviewBytes],
    { replayedExitId, readCounterexamples, diagnostics });
}

function readSnapshot(snapshotBytes, jsonOptions) {
  const s = parseJson(snapshotBytes, 'snapshot', jsonOptions);
  validateSnapshot(s);
  return s;
}

export function receiveEvidence(snapshotBytes, readAttachments) {
  const jsonOptions = { exactIntegers: true };
  const template = readSnapshot(snapshotBytes, jsonOptions);
  if (template.schema_version !== 1) reject('UNSUPPORTED_SCHEMA', 'snapshot.schema_version');
  if (template.evidence_sha256 !== null || template.review_sha256 !== null) reject('RECEIPT_ALREADY_PINNED', 'snapshot');
  if (template.gate !== 'open') {
    nextEligible(template.items, template.item);
    return { reason: template.gate };
  }

  const [planBytes, evidenceBytes] = readAttachments();
  if (!(evidenceBytes instanceof Uint8Array)) reject('EVIDENCE_REQUIRED', 'evidence');
  const snapshot = { ...template, evidence_sha256: digest(evidenceBytes) };
  const decision = decideSnapshot(snapshot, () => [planBytes, evidenceBytes, null], jsonOptions, { firstReceipt: true });
  return decision.status === 'verify' ? { snapshot } : { reason: decision.reason };
}

export function decideWithAttachments(snapshotBytes, readAttachments,
  { replayedExitId = null, readCounterexamples, diagnostics = false } = {}) {
  const jsonOptions = { exactIntegers: replayedExitId !== null || readCounterexamples !== undefined };
  return decideSnapshot(readSnapshot(snapshotBytes, jsonOptions), readAttachments, jsonOptions,
    { replayedExitId, readCounterexamples, diagnostics });
}

function decideSnapshot(s, readAttachments, jsonOptions,
  { replayedExitId = null, readCounterexamples, diagnostics = false, firstReceipt = false }) {
  if (readCounterexamples !== undefined && s.schema_version !== 2) reject('COUNTEREXAMPLE_SNAPSHOT_REQUIRED', 'snapshot.schema_version');
  if (replayedExitId !== null) {
    hash(replayedExitId, 'replayed_exit_id', 64);
    if (s.event.kind === 'codex_exit' && s.event.id !== replayedExitId) reject('CONFLICTING_EXIT_EVENT', 'snapshot.event');
    s.event = { kind: 'codex_exit', id: replayedExitId };
  }
  const alternative = nextEligible(s.items, s.item);
  let assessment = null;
  function result(status, reason, action, item, feedback = []) {
    let proposal = null;
    if (item !== null) {
      const key = [s.schema_version, s.repo, s.item, s.candidate_sha, s.plan_sha256, s.attempt, s.started_at,
        Object.keys(s.trials).sort().map(id => [id, s.trials[id]]),
        s.implementer, s.reviewer, s.evidence_sha256, s.review_sha256, status, reason, action, item];
      if (s.schema_version === 2) key.push(s.open_counterexamples_sha256);
      proposal = { id: digest(JSON.stringify(key)), action, item };
    }
    if (!diagnostics) return { status, reason, proposal, feedback };
    return { status, reason, proposal, diagnostics: feedback.length
      ? { ...assessment, finding_test_ids: feedback.map(f => f.test_id) }
      : assessment };
  }
  const hold = reason => result('blocked', reason, 'consider_item', alternative);
  const stopped = () => result('blocked', 'stop_all', null, null);
  // Replay validates the supplied packet before attributing an exit, even for a stopped queue.
  if (s.gate === 'stop_all' && replayedExitId === null) return stopped();

  const [planBytes, evidenceBytes, reviewBytes] = readAttachments();
  const counterexampleBytes = readCounterexamples?.();
  const plan = pinned(planBytes, s.plan_sha256, 'plan', jsonOptions);
  validatePlan(plan);
  const history = validateAttempt(s, plan);
  checkPresence(evidenceBytes, s.evidence_sha256, 'evidence');
  checkPresence(reviewBytes, s.review_sha256, 'review');
  let checks = null;
  if (evidenceBytes !== null) {
    const evidence = pinned(evidenceBytes, s.evidence_sha256, 'evidence', jsonOptions);
    checks = validateTrials(s, plan, evidence);
    // Only result rows bind a v1 evidence packet to a particular attempt and trial.
    if (firstReceipt && evidence.results.length === 0) reject('EVIDENCE_WITHOUT_TRIAL', 'evidence.results');
  }
  let review = null;
  let feedback = [];
  if (reviewBytes !== null) {
    if (checks === null) reject('REVIEW_WITHOUT_EVIDENCE', 'review');
    review = pinned(reviewBytes, s.review_sha256, 'review', jsonOptions);
    feedback = validateReview(review, s, checks);
  }
  if (s.schema_version === 2) {
    checkPresence(counterexampleBytes ?? null, s.open_counterexamples_sha256, 'counterexamples');
    const record = pinned(counterexampleBytes, s.open_counterexamples_sha256, 'counterexamples', jsonOptions);
    validateCounterexamples(record, s, plan, checks);
  }
  if (s.gate === 'stop_all') return stopped();
  // Publish observations only after every supplied artifact has passed its binding checks.
  if (diagnostics && s.gate !== 'policy_denied' && review?.outcome !== 'policy_denied') {
    assessment = {
      evidence: checks === null ? 'not_received' : 'assessed',
      issues: checks === null ? null : evidenceIssues(checks),
      review: review?.outcome ?? 'not_received',
    };
  }
  const queueHold = queueHoldReason(s);
  if (queueHold) return hold(queueHold);
  if (s.attempt > maxAttempts) return hold('attempt_limit');
  if (history.repeated) return hold('repeated_failure');
  if (review && localHolds.includes(review.outcome)) return hold(review.outcome);
  if (s.schema_version === 2) {
    return { ...hold('open_counterexample'), required_action: 'confirm_and_refreeze' };
  }
  const failed = checks?.filter(c => c.reasons.length === 1 && c.reasons[0] === 'fail')
    .map(c => c.test_id) ?? [];
  const issues = [...failed, ...feedback.map(f => f.test_id)];
  if (issues.some(id => history.previous.has(id))) return hold('repeated_failure');
  if (issues.length && s.attempt === maxAttempts) return hold('attempt_limit');
  if (!checks || checks.some(c => c.reasons.some(reason => reason !== 'fail'))) {
    return result('verify', 'incomplete_evidence', 'verify', s.item);
  }
  if (!review) return result('verify', 'independent_review_required', 'obtain_review', s.item);
  if (review.outcome === 'accept') return result('review_ready', 'awaiting_decision', 'consider_item', alternative);
  return result('request_changes', 'reproduced_finding', 'revise', s.item, feedback);
}
