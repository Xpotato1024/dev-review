import { InputError, readLocalBytes, reject } from './cli.mjs';
import { decide } from './review-loop.mjs';

try {
  const paths = process.argv.slice(2);
  if (paths.length !== 4 && paths.length !== 5) reject('ARGUMENT_COUNT', 'arguments');
  const optional = (name, path) => name === '-' ? null : readLocalBytes(name, path);
  const result = decide(readLocalBytes(paths[0], 'snapshot'), readLocalBytes(paths[1], 'plan'),
    optional(paths[2], 'evidence'), optional(paths[3], 'review'),
    { counterexampleBytes: paths.length === 5 ? readLocalBytes(paths[4], 'counterexamples') : undefined });
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exitCode = result.status === 'review_ready' ? 0 : 1;
} catch (error) {
  const diagnostic = error instanceof InputError ? error.report : { code: 'INTERNAL_ERROR', path: 'loop-cli' };
  process.stdout.write(JSON.stringify({
    status: 'blocked', reason: diagnostic.code, error: diagnostic, proposal: null, feedback: [],
  }) + '\n');
  process.exitCode = 2;
}
