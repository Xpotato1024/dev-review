import { identifier, objectShape, reject } from './cli.mjs';

function validateFileChange(item, path) {
  objectShape(item, ['id', 'type', 'changes', 'status'], path);
  if (!['completed', 'failed'].includes(item.status) || !Array.isArray(item.changes)) {
    reject('INVALID_FILE_CHANGE', path);
  }
  for (const change of item.changes) {
    objectShape(change, ['path', 'kind'], path);
    if (typeof change.path !== 'string' || !['add', 'update', 'delete'].includes(change.kind)) {
      reject('INVALID_FILE_CHANGE', path);
    }
  }
}

function validateCommand(item, phase, previous, path) {
  objectShape(item, ['id', 'type', 'command', 'aggregated_output', 'exit_code', 'status'], path);
  if (typeof item.command !== 'string' || typeof item.aggregated_output !== 'string') reject('INVALID_COMMAND_ITEM', path);
  if (phase === 'item.started') {
    if (item.status !== 'in_progress' || item.exit_code !== null) reject('INVALID_COMMAND_ITEM', path);
    return;
  }
  if (phase !== 'item.completed' || item.command !== previous.command) reject('ITEM_MISMATCH', path);
  const code = item.exit_code;
  if (!Number.isInteger(code) || code < -2147483648 || code > 2147483647 ||
      item.status !== (code === 0 ? 'completed' : 'failed')) reject('INVALID_COMMAND_ITEM', path);
}

function validateTodos(item, path) {
  objectShape(item, ['id', 'type', 'items'], path);
  if (!Array.isArray(item.items)) reject('INVALID_TODO_LIST', path);
  for (const todo of item.items) {
    objectShape(todo, ['text', 'completed'], path);
    if (typeof todo.text !== 'string' || typeof todo.completed !== 'boolean') reject('INVALID_TODO_LIST', path);
  }
}

// This tagged subset uses separate lifecycles for one-shot reports and tracked operations.
export function validateReleaseItem(row, path, active, completed) {
  objectShape(row, ['type', 'item'], path);
  const { type: phase, item } = row;
  identifier(item?.id, path);
  const previous = active.get(item.id);
  if (completed.has(item.id) || (phase === 'item.started' && previous)) reject('REUSED_ITEM_ID', path);
  if (previous && previous.type !== item.type) reject('ITEM_MISMATCH', path);

  if (['agent_message', 'reasoning', 'file_change'].includes(item.type)) {
    if (phase !== 'item.completed') reject('UNEXPECTED_ITEM_PHASE', path);
    if (item.type === 'file_change') {
      validateFileChange(item, path);
    } else {
      objectShape(item, ['id', 'type', 'text'], path);
      if (typeof item.text !== 'string') reject('EVENT_SHAPE', path);
    }
  } else {
    if (!['command_execution', 'todo_list'].includes(item.type)) reject('UNSUPPORTED_ITEM_TYPE', path);
    if (!['item.started', 'item.updated', 'item.completed'].includes(phase)) reject('UNEXPECTED_ITEM_PHASE', path);
    if (phase !== 'item.started' && !previous) reject('MISSING_ITEM_START', path);
    if (item.type === 'command_execution') validateCommand(item, phase, previous, path);
    else validateTodos(item, path);
  }

  if (phase === 'item.completed') {
    active.delete(item.id);
    completed.add(item.id);
  } else if (item.type === 'command_execution') {
    active.set(item.id, { type: item.type, command: item.command });
  } else {
    active.set(item.id, { type: item.type });
  }
}
