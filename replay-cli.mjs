import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { InputError, reject } from './cli.mjs';
import { byteLimits, replay } from './exit-replay.mjs';

// Read only the named regular file. A growing capture cannot allocate beyond the role's limit.
function readInput(name, role) {
  const path = name.replaceAll('\\', '/');
  if (!path || path.startsWith('//') || /^[a-z][a-z0-9+.-]*:\/\//i.test(path) ||
      (/^[a-z][a-z0-9+.-]*:/i.test(path) && !/^[a-z]:\//i.test(path))) {
    reject('LOCAL_FILE_REQUIRED', role);
  }
  let fd;
  try {
    fd = openSync(name, constants.O_RDONLY | constants.O_NONBLOCK);
    const file = fstatSync(fd);
    if (!file.isFile()) reject('LOCAL_FILE_REQUIRED', role);
    if (file.size > byteLimits[role]) reject('INPUT_TOO_LARGE', role);
    const buffer = Buffer.alloc(file.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length !== file.size) reject('FILE_SIZE_CHANGED', role);
    return buffer.subarray(0, length);
  } catch (error) {
    if (error instanceof InputError) throw error;
    reject('READ_ERROR', role);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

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
