import { InputError, readLocalBytes, reject } from './cli.mjs';
import { decide, decideWithAttachments } from './review-loop.mjs';

const paths = process.argv.slice(2);
const diagnostics = paths[0] === '--diagnostics';
if (diagnostics) paths.shift();
try {
  if (paths.length !== 4 && paths.length !== 5) reject('ARGUMENT_COUNT', 'arguments');
  const optional = (name, path) => name === '-' ? null : readLocalBytes(name, path);
  const snapshot = readLocalBytes(paths[0], 'snapshot');
  const readAttachments = () => [readLocalBytes(paths[1], 'plan'), optional(paths[2], 'evidence'), optional(paths[3], 'review')];
  const readCounterexamples = paths.length === 5 ? () => readLocalBytes(paths[4], 'counterexamples') : undefined;
  // The default CLI reports unreadable files before evaluating the snapshot.
  const result = diagnostics
    ? decideWithAttachments(snapshot, readAttachments, { diagnostics, readCounterexamples })
    : decide(snapshot, ...readAttachments(), { counterexampleBytes: readCounterexamples?.() });
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exitCode = result.status === 'review_ready' ? 0 : 1;
} catch (error) {
  const diagnostic = error instanceof InputError ? error.report : { code: 'INTERNAL_ERROR', path: 'loop-cli' };
  const result = diagnostics
    ? { status: 'blocked', reason: diagnostic.code, proposal: null, diagnostics: null }
    : { status: 'blocked', reason: diagnostic.code, error: diagnostic, proposal: null, feedback: [] };
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exitCode = 2;
}
