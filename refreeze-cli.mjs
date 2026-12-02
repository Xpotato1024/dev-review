import { InputError, readLocalBytes, reject } from './cli.mjs';
import { refreeze, refreezeStop } from './refreeze.mjs';

function main(paths) {
  if (paths.length !== 9) reject('ARGUMENT_COUNT', 'arguments');
  const [transitionPath, oldSnapshot, oldPlan, oldEvidence, oldReview, counterexamples,
    newPlan, newEvidence, newReview] = paths;
  const optional = (name, role) => name === '-' ? null : readLocalBytes(name, role);
  const transition = readLocalBytes(transitionPath, 'transition');
  const stop = refreezeStop(transition);
  if (stop) return stop;
  const snapshot = readLocalBytes(oldSnapshot, 'predecessor.snapshot');
  const priorStop = refreezeStop(transition, snapshot);
  if (priorStop) return priorStop;
  return refreeze(transition, {
    snapshot, plan: readLocalBytes(oldPlan, 'predecessor.plan'),
    evidence: readLocalBytes(oldEvidence, 'predecessor.evidence'),
    review: optional(oldReview, 'predecessor.review'),
    counterexamples: readLocalBytes(counterexamples, 'predecessor.counterexamples'),
  }, {
    plan: readLocalBytes(newPlan, 'plan'), evidence: optional(newEvidence, 'evidence'),
    review: optional(newReview, 'review'),
  });
}

try {
  const result = main(process.argv.slice(2));
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exitCode = result.hold_released ? 0 : 1;
} catch (error) {
  const report = error instanceof InputError ? error.report : { code: 'INTERNAL_ERROR', path: 'refreeze-cli' };
  process.stdout.write(JSON.stringify({
    status: 'blocked', reason: report.code, hold_released: false, proposal: null, error: report,
  }) + '\n');
  process.exitCode = 2;
}
