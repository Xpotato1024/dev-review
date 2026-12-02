import { InputError, parseJson } from './cli.mjs';
import { replay } from './exit-replay.mjs';
import { refreeze } from './refreeze.mjs';
import { decide } from './review-loop.mjs';

const encode = object => Buffer.from(JSON.stringify(object));
const parse = bytes => parseJson(bytes, 'demo', { exactIntegers: true, unicodeScalars: true });
const alternatives = new Set(['dependents_only', 'wrong_sha', 'stale_evidence', 'stop_all']);

// These two probes intentionally submit incompatible inputs. An unexpected acceptance
// remains visible as the decision actually returned by the validator.
function probe(check) {
  try {
    return check();
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    return { status: 'rejected', reason: error.report.code, proposal: null };
  }
}

// Read only bundled names. Keep original bytes for every pinned attachment.
export function runDemo(read) {
  const envelope = read('codex-release/envelope.json');
  const log = read('codex-release/events.jsonl');
  const initial = read('codex-exit/snapshot.json');
  const previous = {
    plan: read('review-loop/plan.json'), evidence: read('review-loop/evidence.json'),
    review: read('review-loop/review.json'), snapshot: read('independent-counterexample/snapshot.json'),
    counterexamples: read('independent-counterexample/counterexamples.json'),
  };
  const transition = read('refreeze/transition.json');
  const successor = {
    plan: read('refreeze/plan.json'), evidence: read('refreeze/evidence.json'), review: read('refreeze/review.json'),
  };
  const steps = [];
  function observe(stage, actual, status, reason, expected = {}) {
    const row = { stage, scenario: alternatives.has(stage) ? 'probe' : 'main', status: actual.status, reason: actual.reason };
    if (Object.hasOwn(actual, 'exit_code')) row.exit_code = actual.exit_code;
    if (Object.hasOwn(actual, 'hold_released')) row.hold_released = actual.hold_released;
    if (Object.hasOwn(actual, 'dependent_count')) row.dependent_count = actual.dependent_count;
    if (actual.proposal === null || actual.proposal?.action === 'consider_item') {
      const item = actual.proposal?.item ?? null;
      row.candidate = [null, 'independent', 'dependent', 'counter'].includes(item) ? item : 'other';
    }
    row.matches_expected = row.status === status && row.reason === reason &&
      Object.entries(expected).every(([key, value]) => row[key] === value);
    steps.push(row);
  }

  const exit = replay(envelope, log, initial, previous.plan);
  observe('exit', { ...exit.decision, exit_code: exit.exit_evidence.exit_code },
    'verify', 'incomplete_evidence', { exit_code: 0 });

  // Model the arrival of evidence for this same receipt. The admitted snapshot
  // supplies the byte pins without deriving a trusted pin from a submission.
  const admitted = parse(previous.snapshot);
  const received = { ...parse(initial), evidence_sha256: admitted.evidence_sha256 };
  const wake = { replayedExitId: exit.exit_evidence.id };
  observe('evidence', decide(encode(received), previous.plan, previous.evidence, null, wake),
    'verify', 'independent_review_required');
  observe('review', decide(encode({ ...received, review_sha256: admitted.review_sha256 }),
    previous.plan, previous.evidence, previous.review, wake), 'review_ready', 'awaiting_decision');

  const checkCase = snapshot => decide(snapshot, previous.plan, previous.evidence, previous.review,
    { ...wake, counterexampleBytes: previous.counterexamples });
  observe('counterexample', checkCase(previous.snapshot), 'blocked', 'open_counterexample',
    { candidate: 'independent' });
  const dependentsOnly = admitted.items.filter(item => item.id !== 'independent');
  const withoutIndependent = checkCase(encode({ ...admitted, items: dependentsOnly }));
  const dependentCount = dependentsOnly.filter(item => item.state === 'ready' && item.depends_on.includes(admitted.item)).length;
  observe('dependents_only', { ...withoutIndependent, dependent_count: dependentCount },
    'blocked', 'open_counterexample', { candidate: null, dependent_count: 1 });

  const next = parse(transition);
  const otherHead = encode({ ...parse(envelope), candidate_sha: next.candidate_sha });
  observe('wrong_sha', probe(() => replay(otherHead, log, initial, previous.plan).decision),
    'rejected', 'RUN_TARGET_MISMATCH');
  observe('stale_evidence', probe(() => refreeze(transition, previous, { ...successor, evidence: previous.evidence })),
    'rejected', 'ARTIFACT_PIN_MISMATCH');

  const noEvidence = encode({ ...next, evidence_sha256: null, review_sha256: null });
  observe('refrozen', refreeze(noEvidence, previous, { ...successor, evidence: null, review: null }),
    'blocked', 'incomplete_evidence', { hold_released: false, candidate: 'independent' });
  const noReview = encode({ ...next, review_sha256: null });
  observe('retested', refreeze(noReview, previous, { ...successor, review: null }),
    'blocked', 'independent_review_required', { hold_released: false, candidate: 'independent' });
  observe('stop_all', refreeze(encode({ ...next, gate: 'stop_all' }), previous, successor),
    'blocked', 'stop_all', { hold_released: false, candidate: null });
  observe('reverified', refreeze(transition, previous, successor), 'review_ready', 'independently_reverified',
    { hold_released: true, candidate: 'independent' });
  return { schema_version: 1, steps };
}
