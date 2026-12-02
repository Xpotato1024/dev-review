import { InputError, reject } from './cli.mjs';
import { replay } from './exit-replay.mjs';
import { readInput } from './replay-input.mjs';

try {
  const names = process.argv.slice(2);
  const roles = ['envelope', 'events', 'snapshot', 'plan', 'evidence', 'review'];
  if (names.length === 7) roles.push('counterexamples');
  if (names.length !== roles.length) reject('ARGUMENT_COUNT', 'arguments');
  const inputs = roles.map((role, i) =>
    (role === 'evidence' || role === 'review') && names[i] === '-' ? null : readInput(names[i], role));
  const result = replay(...inputs);
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exitCode = result.decision.status === 'review_ready' ? 0 : 1;
} catch (error) {
  // Paths (including JSON field names) and native error messages may contain submitted secrets.
  const reason = error instanceof InputError ? error.report.code : 'REPLAY_ERROR';
  const location = error instanceof InputError ? error.report.path : 'replay';
  process.stdout.write(JSON.stringify({ exit_evidence: null, location,
    decision: { status: 'blocked', reason, proposal_id: null } }) + '\n');
  process.exitCode = 2;
}
