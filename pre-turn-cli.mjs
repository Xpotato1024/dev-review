import { classifyPreTurn } from './pre-turn-diagnostic.mjs';
import { readInput } from './replay-input.mjs';

const args = process.argv.slice(2);
let classification = 'outside_profile';
if (args.length === 2) {
  try {
    classification = classifyPreTurn(readInput(args[0], 'envelope'), () => readInput(args[1], 'events'));
  } catch {
    // JSON contents and file errors can include submitted text. Emit only the fixed classification.
  }
}
process.stdout.write(JSON.stringify({ classification, evidence_eligible: false }) + '\n');
process.exitCode = classification === 'zero_exit_with_pre_turn_errors' ? 1 : 2;
