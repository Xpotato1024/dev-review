import { identifier, parseJson, reject } from './cli.mjs';

export const maxLogBytes = 1024 * 1024;
const maxLineBytes = 64 * 1024;
const maxEvents = 4096;

function objectShape(value, keys, path) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) {
    // Keys, values and parser exception messages may contain private log data.
    reject('EVENT_SHAPE', path);
  }
}

function* events(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) reject('EMPTY_OR_INVALID_LOG', 'events');
  if (bytes.length > maxLogBytes) reject('LOG_TOO_LARGE', 'events');
  if (bytes.at(-1) !== 10) reject('UNTERMINATED_LINE', 'events');
  let start = 0;
  for (let n = 1; start < bytes.length; n++) {
    const path = 'events[' + n + ']';
    if (n > maxEvents) reject('TOO_MANY_EVENTS', path);
    const lf = bytes.indexOf(10, start);
    const end = lf > start && bytes[lf - 1] === 13 ? lf - 1 : lf;
    if (end - start > maxLineBytes) reject('EVENT_LINE_TOO_LARGE', path);
    const row = bytes.subarray(start, end);
    if (row.includes(13) || (row[0] === 0xef && row[1] === 0xbb && row[2] === 0xbf)) {
      reject('INVALID_LINE_FRAMING', path);
    }
    yield { row: parseJson(row, path, { exactIntegers: true }), path };
    start = lf + 1;
  }
}

function validateItem(row, path, active, completed) {
  objectShape(row, ['type', 'item'], path);
  const item = row.item;
  let content;
  const finishing = row.type === 'item.completed';
  if (item?.type === 'agent_message') {
    objectShape(item, ['id', 'type', 'text'], path);
    content = item.text;
  } else if (item?.type === 'command_execution') {
    objectShape(item, ['id', 'type', 'command', 'aggregated_output', 'exit_code', 'status'], path);
    if (typeof item.command !== 'string' || !item.command.length) reject('INVALID_COMMAND_ITEM', path);
    const validStatus = finishing
      ? (item.status === 'completed' && item.exit_code === 0) ||
        (item.status === 'failed' && Number.isSafeInteger(item.exit_code) && item.exit_code !== 0)
      : item.status === 'in_progress' && item.exit_code === null;
    if (!validStatus) reject('INVALID_COMMAND_ITEM', path);
    content = item.aggregated_output;
  } else {
    reject('UNSUPPORTED_ITEM_TYPE', path);
  }
  identifier(item.id, path);
  if (typeof content !== 'string') reject('EVENT_SHAPE', path);
  const previous = active.get(item.id);
  if (completed.has(item.id)) reject('REUSED_ITEM_ID', path);
  if (row.type === 'item.started') {
    if (previous) reject('REUSED_ITEM_ID', path);
  } else if (previous) {
    if (previous.type !== item.type || previous.command !== item.command || !content.startsWith(previous.content)) {
      reject('ITEM_MISMATCH', path);
    }
    if (!finishing && content === previous.content) reject('DUPLICATE_ITEM_UPDATE', path);
  } else if (!finishing || item.type !== 'agent_message') {
    reject('MISSING_ITEM_START', path);
  }
  if (finishing) {
    active.delete(item.id);
    completed.add(item.id);
  } else {
    active.set(item.id, { type: item.type, command: item.command, content });
  }
}

// A complete, single-turn transcript. Item contents never become commands or diagnostics.
export function terminalEvent(bytes, expectedThread) {
  identifier(expectedThread, 'expected_thread');
  let state = 'thread';
  const active = new Map();
  const completed = new Set();
  for (const { row, path } of events(bytes)) {
    if (state === 'thread') {
      objectShape(row, ['type', 'thread_id'], path);
      if (row.type !== 'thread.started') reject('EXPECTED_THREAD_START', path);
      if (row.thread_id !== expectedThread) reject('THREAD_MISMATCH', path);
      state = 'turn';
    } else if (state === 'turn') {
      objectShape(row, ['type'], path);
      if (row.type !== 'turn.started') reject('EXPECTED_TURN_START', path);
      state = 'running';
    } else if (state !== 'running') {
      reject('EVENT_AFTER_TERMINAL', path);
    } else if (['item.started', 'item.updated', 'item.completed'].includes(row?.type)) {
      validateItem(row, path, active, completed);
    } else if (row?.type === 'turn.completed' || row?.type === 'turn.failed') {
      if (active.size) reject('UNFINISHED_ITEM', path);
      if (row.type === 'turn.completed') {
        objectShape(row, ['type', 'usage'], path);
        objectShape(row.usage, ['input_tokens', 'cached_input_tokens', 'output_tokens'], path);
        if (!Object.values(row.usage).every(n => Number.isSafeInteger(n) && n >= 0) ||
            row.usage.cached_input_tokens > row.usage.input_tokens) reject('INVALID_USAGE', path);
      } else {
        objectShape(row, ['type', 'error'], path);
        objectShape(row.error, ['message'], path);
        if (typeof row.error.message !== 'string') reject('EVENT_SHAPE', path);
      }
      state = row.type;
    } else {
      reject('UNEXPECTED_EVENT', path);
    }
  }
  if (state !== 'turn.completed' && state !== 'turn.failed') reject('MISSING_TERMINAL_EVENT', 'events');
  return state;
}
