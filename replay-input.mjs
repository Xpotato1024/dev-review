import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { InputError, reject } from './cli.mjs';
import { maxLogBytes } from './codex-events.mjs';

export const byteLimits = Object.freeze({
  envelope: 16 * 1024, events: maxLogBytes,
  snapshot: 1024 * 1024, plan: 1024 * 1024, evidence: 1024 * 1024, review: 1024 * 1024, counterexamples: 1024 * 1024,
});

export function checkSize(bytes, role) {
  if (!(bytes instanceof Uint8Array)) reject('BYTES_REQUIRED', role);
  if (bytes.length > byteLimits[role]) reject('INPUT_TOO_LARGE', role);
}

// Read only the named regular file. A growing capture cannot allocate beyond the role's limit.
export function readInput(name, role) {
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
