import { fields, hash, identifier, oneOf, reject } from './cli.mjs';
import { validateSnapshot } from './review-loop.mjs';

function classifyCheckout(candidate, starts, end) {
  if (!Array.isArray(starts)) reject('EXPECTED_ARRAY', 'ci.start_shas');
  for (const sha of starts) hash(sha, 'ci.start_shas', 40);
  if (end !== null) hash(end, 'ci.end_sha', 40);

  if (!starts.length) return 'missing_start';
  const [start] = starts;
  if (starts.some(sha => sha !== start)) return 'conflicting_start';
  if (end !== null && end !== start) return 'head_moved';
  if (start !== candidate) return 'target_mismatch';
  return end === null ? 'missing_end' : 'matched';
}

// One supervisor-selected trial in one job attempt. Attribution precedes evidence assembly.
export function preflightCiTrial(snapshot, testId, observation) {
  validateSnapshot(snapshot);
  identifier(testId, 'test_id');
  fields(observation, 'ci', 'repo item attempt trial_id start_shas end_sha body');
  const { repo, item, attempt, trial_id, start_shas, end_sha, body } = observation;
  identifier(trial_id, 'ci.trial_id');
  if (repo !== snapshot.repo || item !== snapshot.item || attempt !== snapshot.attempt ||
      !Object.hasOwn(snapshot.trials, testId) || trial_id !== snapshot.trials[testId]) {
    reject('TRIAL_MISMATCH', 'ci');
  }
  oneOf(body, 'ci.body', ['passed', 'assertion_failed', 'not_run', 'unknown']);
  const checkout = classifyCheckout(snapshot.candidate_sha, start_shas, end_sha);
  let result = null;
  if (checkout === 'matched' && (body === 'passed' || body === 'assertion_failed')) {
    result = {
      test_id: testId, trial_id, attempt, tested_sha: start_shas[0],
      status: body === 'passed' ? 'pass' : 'fail',
    };
  }
  return { checkout, body, result };
}
