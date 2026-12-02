import { InputError, readLocalBytes, reject } from './cli.mjs';
import { receiveEvidence } from './review-loop.mjs';

try {
  const paths = process.argv.slice(2);
  if (paths.length !== 3) reject('ARGUMENT_COUNT', 'arguments');
  const [snapshot, plan, evidence] = paths;
  const result = receiveEvidence(readLocalBytes(snapshot, 'snapshot'), () => [
    readLocalBytes(plan, 'plan'), evidence === '-' ? null : readLocalBytes(evidence, 'evidence'),
  ]);
  if (result.snapshot) {
    process.stdout.write(JSON.stringify(result.snapshot) + '\n');
  } else {
    process.stderr.write(JSON.stringify({ reason: result.reason }) + '\n');
    process.exitCode = 1;
  }
} catch (error) {
  const reason = error instanceof InputError ? error.report.code : 'INTERNAL_ERROR';
  process.stderr.write(JSON.stringify({ reason }) + '\n');
  process.exitCode = 2;
}
