import { createHash } from 'node:crypto';
import { fields, parseJson, reject, validatePlan } from './cli.mjs';
import { nextEligible } from './queue.mjs';
import {
  checkPresence, decide, maxAttempts, pinned, queueHoldReason, validateReview,
  validateSnapshot, validateTrialAssignment, validateTrials,
} from './review-loop.mjs';

const strict = { exactIntegers: true, unicodeScalars: true };
const nameKey = id => id.normalize('NFKC').toLowerCase();

function preflight(transitionBytes, predecessorBytes) {
  const s = parseJson(transitionBytes, 'transition', strict);
  validateSnapshot(s, { refreeze: true });
  let old = null;
  if (s.gate !== 'stop_all' && predecessorBytes !== undefined) {
    old = pinned(predecessorBytes, s.predecessor_snapshot_sha256, 'predecessor.snapshot', strict);
    validateSnapshot(old);
    if (old.schema_version !== 2) reject('COUNTEREXAMPLE_SNAPSHOT_REQUIRED', 'predecessor.snapshot');
  }
  const stopped = s.gate === 'stop_all' || old?.gate === 'stop_all';
  return { s, old, stop: stopped
    ? { status: 'blocked', reason: 'stop_all', hold_released: false, proposal: null }
    : null };
}

// The CLI can honor a global stop before opening any remaining attachment.
export function refreezeStop(transitionBytes, predecessorBytes) {
  return preflight(transitionBytes, predecessorBytes).stop;
}

function validateCarryover(oldPlan, findings, plan) {
  const required = new Set(plan.required_test_ids);
  if (new Set([...required].map(nameKey)).size !== required.size) {
    reject('TEST_ID_COLLISION', 'plan.required_test_ids');
  }
  for (const id of oldPlan.required_test_ids) {
    if (!required.has(id) || oldPlan.required_test_kinds[id] !== plan.required_test_kinds[id]) {
      reject('PREDECESSOR_TEST_CHANGED', 'plan.required_test_kinds');
    }
  }

  const pending = new Map(findings.map(f => [f.proposed_test_id, f]));
  if (!Array.isArray(plan.counterexample_tests)) reject('EXPECTED_LIST', 'plan.counterexample_tests');
  for (const [i, test] of plan.counterexample_tests.entries()) {
    const path = 'plan.counterexample_tests[' + i + ']';
    fields(test, path, 'test_id reproduction acceptance');
    const finding = pending.get(test.test_id);
    if (!finding || !required.has(test.test_id)) reject('COUNTEREXAMPLE_MAPPING_MISMATCH', path + '.test_id');
    if (test.acceptance !== finding.acceptance || !Array.isArray(test.reproduction) ||
        test.reproduction.length !== finding.reproduction.length ||
        test.reproduction.some((step, j) => step !== finding.reproduction[j])) {
      reject('COUNTEREXAMPLE_CONDITIONS_CHANGED', path);
    }
    pending.delete(test.test_id);
  }
  if (pending.size) reject('UNMAPPED_COUNTEREXAMPLE', 'plan.counterexample_tests');
}

// Only the supervisor selects transitionBytes. All other inputs are pinned attachments.
export function refreeze(transitionBytes, previous, successor) {
  const { s, old, stop } = preflight(transitionBytes, previous.snapshot ?? null);
  if (stop) return stop;
  const alternative = nextEligible(s.items, s.item);
  const prior = decide(previous.snapshot, previous.plan, previous.evidence, previous.review,
    { counterexampleBytes: previous.counterexamples });
  if (prior.reason !== 'open_counterexample') reject('OPEN_PREDECESSOR_REQUIRED', 'predecessor.snapshot');
  const oldPlan = parseJson(previous.plan, 'predecessor.plan', strict);
  const record = parseJson(previous.counterexamples, 'predecessor.counterexamples', strict);
  const plan = pinned(successor.plan, s.plan_sha256, 'plan', strict);
  validatePlan(plan, { refreeze: true });
  validateTrialAssignment(s, plan);
  if (s.repo !== old.repo || s.item !== old.item) reject('PREDECESSOR_TARGET_MISMATCH', 'transition');
  if (s.attempt !== old.attempt + 1 || plan.revision !== oldPlan.revision + 1) {
    reject('NONCONSECUTIVE_REFREEZE', 'transition');
  }
  if (plan.frozen_at <= old.as_of) reject('REFREEZE_BEFORE_PREDECESSOR', 'plan.frozen_at');
  if (nameKey(s.reviewer) === nameKey(old.implementer)) reject('SELF_REVIEW', 'transition.reviewer');
  validateCarryover(oldPlan, record.findings, plan);

  checkPresence(successor.evidence, s.evidence_sha256, 'evidence');
  checkPresence(successor.review, s.review_sha256, 'review');
  let checks = null;
  let review = null;
  if (successor.evidence !== null) {
    const evidence = pinned(successor.evidence, s.evidence_sha256, 'evidence', strict);
    checks = validateTrials(s, plan, evidence);
    const oldEvidence = parseJson(previous.evidence, 'predecessor.evidence', strict);
    const oldArtifacts = new Set(oldEvidence.results.map(row => row.artifact_sha256));
    if (evidence.results.some(row => row.status === 'pass' && oldArtifacts.has(row.artifact_sha256))) {
      reject('PREDECESSOR_ARTIFACT_REUSED', 'evidence.results');
    }
  }
  if (successor.review !== null) {
    review = pinned(successor.review, s.review_sha256, 'review', strict);
    validateReview(review, s, checks);
  }

  function decision(status, reason) {
    let proposal = null;
    if (alternative !== null) {
      const key = [s.kind, s.predecessor_snapshot_sha256, s.repo, s.item, s.candidate_sha, s.plan_sha256,
        s.attempt, s.started_at, Object.keys(s.trials).sort().map(id => [id, s.trials[id]]),
        s.implementer, s.reviewer, s.evidence_sha256, s.review_sha256, status, reason, alternative];
      proposal = { id: createHash('sha256').update(JSON.stringify(key)).digest('hex'),
        action: 'consider_item', item: alternative };
    }
    return { status, reason, hold_released: status === 'review_ready', proposal };
  }
  const hold = reason => decision('blocked', reason);
  const queueHold = queueHoldReason(s);
  if (queueHold) return hold(queueHold);
  if (s.attempt > maxAttempts) return hold('attempt_limit');
  if (review && !['changes', 'accept'].includes(review.outcome)) return hold(review.outcome);
  if (checks?.some(check => check.reasons.includes('fail'))) return hold('required_test_failed');
  if (!checks || checks.some(check => check.reasons.length)) return hold('incomplete_evidence');
  if (!review) return hold('independent_review_required');
  if (review.outcome !== 'accept') return hold('changes_requested');
  return { ...decision('review_ready', 'independently_reverified'),
    verified_transition_sha256: createHash('sha256').update(transitionBytes).digest('hex') };
}
