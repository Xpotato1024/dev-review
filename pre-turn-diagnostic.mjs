import { createHash } from 'node:crypto';
import { hash, identifier, objectShape, parseJson, reject } from './cli.mjs';
import { jsonlEvents, validateUsage } from './codex-events.mjs';
import { checkSize } from './replay-input.mjs';

function readRun(bytes) {
  checkSize(bytes, 'envelope');
  const run = parseJson(bytes, 'envelope', { exactIntegers: true, unicodeScalars: true });
  objectShape(run, ['profile', 'thread_id', 'log_sha256', 'process'], 'envelope');
  if (run.profile !== 'rust-v0.172.0') reject('UNSUPPORTED_EVENT_PROFILE', 'envelope');
  if (typeof run.thread_id !== 'string' ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(run.thread_id)) reject('INVALID_THREAD_ID', 'envelope');
  hash(run.log_sha256, 'envelope', 64);
  objectShape(run.process, ['exit_code', 'signal'], 'envelope');
  const { exit_code, signal } = run.process;
  const exited = Number.isInteger(exit_code) && exit_code >= 0 && exit_code <= 255 && signal === null;
  const signaled = exit_code === null && typeof signal === 'string' && /^SIG[A-Z0-9]+$/.test(signal);
  if (!exited && !signaled) reject('INVALID_PROCESS_RESULT', 'envelope');
  return run;
}

// The diagnostic recognizes only the synthetic no-tool sequence. It cannot produce exit evidence.
export function classifyPreTurn(runBytes, readLog) {
  const run = readRun(runBytes);
  const log = readLog();
  checkSize(log, 'events');
  if (createHash('sha256').update(log).digest('hex') !== run.log_sha256) reject('RUN_PIN_MISMATCH', 'events');
  const rows = jsonlEvents(log, true);
  function take(type, keys = []) {
    const next = rows.next();
    if (next.done) reject('INCOMPLETE_SEQUENCE', 'events');
    const { row, path } = next.value;
    objectShape(row, ['type', ...keys], path);
    if (row.type !== type) reject('UNEXPECTED_EVENT', path);
    return row;
  }
  const ids = new Set();
  function completedItem(type, field) {
    const { item } = take('item.completed', ['item']);
    objectShape(item, ['id', 'type', field], 'events');
    identifier(item.id, 'events');
    if (item.type !== type || typeof item[field] !== 'string') reject('UNEXPECTED_ITEM', 'events');
    if (ids.has(item.id)) reject('REUSED_ITEM_ID', 'events');
    ids.add(item.id);
    return item[field];
  }

  if (take('thread.started', ['thread_id']).thread_id !== run.thread_id) reject('THREAD_MISMATCH', 'events');
  for (let i = 0; i < 5; i++) completedItem('error', 'message');
  take('turn.started');
  if (completedItem('agent_message', 'text') !== 'SYNTHETIC_NO_TOOL_OK') reject('MARKER_MISMATCH', 'events');
  validateUsage(take('turn.completed', ['usage']).usage, true, 'events');
  if (!rows.next().done) reject('EVENT_AFTER_TERMINAL', 'events');
  return run.process.exit_code === 0 ? 'zero_exit_with_pre_turn_errors' : 'process_not_clean';
}
