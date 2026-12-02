import test from 'node:test';
import assert from 'node:assert/strict';
import { InputError } from '../cli.mjs';
import { terminalEvent } from '../codex-events.mjs';

const id = 'synthetic-thread';
const thread = { type: 'thread.started', thread_id: id };
const turn = { type: 'turn.started' };
const done = { type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 2, output_tokens: 4 } };
const failed = { type: 'turn.failed', error: { message: 'synthetic private detail' } };
const encode = (rows, separator = '\n') => Buffer.from(rows.map(row => JSON.stringify(row)).join(separator) + separator);
const item = (action, value) => ({ type: 'item.' + action, item: value });
const message = (text, id = 'item_0') => ({ id, type: 'agent_message', text });
const command = (overrides = {}) => ({ id: 'item_1', type: 'command_execution', command: 'synthetic-command',
  aggregated_output: '', exit_code: null, status: 'in_progress', ...overrides });
const commandDone = command({ status: 'completed', exit_code: 0, aggregated_output: 'synthetic bytes' });
function rejected(bytes, code) {
  assert.throws(() => terminalEvent(bytes, id), error => {
    assert.ok(error instanceof InputError);
    if (code) assert.equal(error.report.code, code);
    assert.match(error.report.path, /^events(?:\[\d+\])?$/);
    return true;
  });
}

test('one complete turn returns only its terminal type with LF or CRLF records', () => {
  for (const end of [done, failed]) {
    for (const separator of ['\n', '\r\n']) {
      const bytes = encode([thread, turn, item('completed', message('turn.failed\nsynthetic secret')), end], separator);
      const before = Buffer.from(bytes);
      assert.equal(terminalEvent(bytes, id), end.type);
      assert.deepEqual(bytes, before);
    }
  }
});

test('command and message updates are opaque; a failed command is not a failed turn', () => {
  const rows = [thread, turn, item('started', command()), item('started', message('note')),
    item('updated', command({ aggregated_output: 'synthetic' })), item('updated', message('notes')),
    item('completed', { ...commandDone, status: 'failed', exit_code: 7 }),
    item('completed', message('notes end')), done];
  assert.equal(terminalEvent(encode(rows), id), done.type);
});

test('mismatched thread and missing, repeated, interleaved or trailing lifecycle events close replay', () => {
  for (const rows of [[turn, done], [thread], [thread, done], [thread, turn], [thread, thread, turn, done],
    [thread, turn, thread, done], [thread, turn, turn, done], [thread, turn, done, failed],
    [thread, turn, done, done], [thread, turn, failed, item('completed', message('late'))],
    [thread, turn, { type: 'error', message: 'unexpected' }, done],
    [{ thread_id: 'another-thread', type: 'thread.started' }, turn, done]]) rejected(encode(rows));
});

test('item lifecycles reject missing starts, duplicate identities, regressions and unfinished work', () => {
  const start = item('started', command());
  const update = item('updated', command({ aggregated_output: 'abc' }));
  const finish = item('completed', commandDone);
  const single = item('completed', message('complete'));
  for (const middle of [[start], [finish], [start, start, finish], [start, finish, finish], [single, single],
    [update, finish], [start, update, update, finish], [start, update, finish],
    [start, item('completed', { ...commandDone, command: 'substitution' })],
    [start, item('completed', message('different type', 'item_1'))],
    [start, item('completed', { ...commandDone, exit_code: 1 })],
    [item('started', command({ exit_code: 0 })), finish],
    [item('completed', { type: 'unknown', id: 'q' })]]) rejected(encode([thread, turn, ...middle, done]));
});

test('duplicate keys, unknown fields, wrong types and private values produce only safe diagnostics', () => {
  const sentinel = 'sensitive-field-or-value';
  const bad = [null, 42, [], { type: 'turn.completed', usage: { ...done.usage, input_tokens: -1 } },
    { type: 'turn.completed', usage: { ...done.usage, output_tokens: 1.5 } },
    { type: 'turn.completed', usage: { ...done.usage, cached_input_tokens: 11 } },
    { type: 'turn.completed', usage: { ...done.usage, [sentinel]: sentinel } },
    { type: 'turn.failed', error: { message: [sentinel] } },
    { ...done, thread_id: 'wrong-thread' }, item('completed', message({ text: sentinel }))];
  for (const row of bad) rejected(encode([thread, turn, row]));
  const duplicate = Buffer.from('{"type":"turn.failed","error":{"message":"first","m\\u0065ssage":"secret"}}\n');
  rejected(Buffer.concat([encode([thread, turn]), duplicate]), 'DUPLICATE_JSON_KEY');
});

test('unsafe physical record boundaries, missing final newline and malformed UTF-8/JSON fail closed', () => {
  const first = encode([thread, turn]);
  for (const bad of [Buffer.from(' \n'), Buffer.from('\n'), Buffer.from('{\n'), Buffer.from([0xff, 0x0a]),
    Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d, 0x0a]), Buffer.from('\r{}\n')]) {
    rejected(Buffer.concat([first, bad, encode([done])]));
  }
  rejected(encode([thread, turn, done]).subarray(0, -1), 'UNTERMINATED_LINE');
  rejected(Buffer.alloc(0), 'EMPTY_OR_INVALID_LOG');
});

test('enforces log bytes, physical line bytes and event count at their boundaries', () => {
  const lineSize = 64 * 1024;
  const maxSize = 1024 * 1024;
  const threadLine = JSON.stringify(thread);
  const paddedThread = length => Buffer.from(threadLine.padEnd(length) + '\r\n');
  assert.equal(terminalEvent(Buffer.concat([paddedThread(lineSize), encode([turn, done])]), id), done.type);
  rejected(Buffer.concat([paddedThread(lineSize + 1), encode([turn, done])]), 'EVENT_LINE_TOO_LARGE');

  const rows = Array.from({ length: 4093 }, (_, i) => item('completed', message('', 'm' + i)));
  assert.equal(terminalEvent(encode([thread, turn, ...rows, done]), id), done.type);
  rejected(encode([thread, turn, ...rows, item('completed', message('', 'last')), done]), 'TOO_MANY_EVENTS');

  const sixteenRows = [thread, turn, ...rows.slice(0, 13), done];
  const exactBytes = Buffer.from(sixteenRows.map(r => JSON.stringify(r).padEnd(lineSize - 1) + '\n').join(''));
  assert.equal(exactBytes.length, maxSize);
  assert.equal(terminalEvent(exactBytes, id), done.type);
  rejected(Buffer.concat([exactBytes, Buffer.from('\n')]), 'LOG_TOO_LARGE');
});
