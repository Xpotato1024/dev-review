import { InputError, readLocalBytes, reject } from './cli.mjs';
import { decide, receiveEvidence } from './review-loop.mjs';

try {
  const paths = process.argv.slice(2);
  const check = paths[0] === '--check';
  if (check) paths.shift();
  if (paths.length !== 3) reject('ARGUMENT_COUNT', 'arguments');
  const [snapshot, plan, evidence] = paths;
  let attachments;
  const result = receiveEvidence(readLocalBytes(snapshot, 'snapshot'), () => {
    attachments = [readLocalBytes(plan, 'plan'), evidence === '-' ? null : readLocalBytes(evidence, 'evidence')];
    return attachments;
  });
  if (result.snapshot) {
    const candidate = JSON.stringify(result.snapshot) + '\n';
    if (check) {
      const [planBytes, evidenceBytes] = attachments;
      const report = decide(Buffer.from(candidate), planBytes, evidenceBytes, null, { diagnostics: true });
      process.stdout.write(JSON.stringify(report) + '\n');
      process.exitCode = report.status === 'review_ready' ? 0 : 1;
    } else {
      process.stdout.write(candidate);
    }
  } else {
    process.stderr.write(JSON.stringify({ reason: result.reason }) + '\n');
    process.exitCode = 1;
  }
} catch (error) {
  const reason = error instanceof InputError ? error.report.code : 'INTERNAL_ERROR';
  process.stderr.write(JSON.stringify({ reason }) + '\n');
  process.exitCode = 2;
}
