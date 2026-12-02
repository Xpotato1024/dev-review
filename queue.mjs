import { fields, identifier, oneOf, reject } from './cli.mjs';

const states = ['ready', 'active', 'approved', 'awaiting_confirmation', 'denied', 'manual', 'blocked'];

// Input order is the owner's priority order. Validate the entire graph before proposing a job.
export function nextEligible(items, currentId) {
  if (!Array.isArray(items) || items.length === 0) reject('EXPECTED_NONEMPTY_LIST', 'items');
  identifier(currentId, 'current_id');
  const graph = new Map();
  for (const [i, item] of items.entries()) {
    const path = `items[${i}]`;
    fields(item, path, 'id state depends_on');
    identifier(item.id, `${path}.id`);
    oneOf(item.state, `${path}.state`, states);
    if (graph.has(item.id)) reject('DUPLICATE_ITEM', `${path}.id`);
    if (!Array.isArray(item.depends_on)) reject('EXPECTED_LIST', `${path}.depends_on`);
    graph.set(item.id, { item, path, remaining: item.depends_on.length, dependents: [] });
  }
  const active = items.filter(item => item.state === 'active');
  if (active.length !== 1 || active[0].id !== currentId) reject('CURRENT_ITEM_MISMATCH', 'current_id');

  const roots = [];
  for (const node of graph.values()) {
    const seen = new Set();
    for (const [i, id] of node.item.depends_on.entries()) {
      const path = `${node.path}.depends_on[${i}]`;
      identifier(id, path);
      if (seen.has(id)) reject('DUPLICATE_DEPENDENCY', path);
      seen.add(id);
      const parent = graph.get(id);
      if (!parent) reject('UNKNOWN_DEPENDENCY', path);
      if (node.item.state === 'approved' && parent.item.state !== 'approved') {
        reject('UNAPPROVED_PREREQUISITE', path);
      }
      parent.dependents.push(node);
    }
    if (node.remaining === 0) roots.push(node);
  }

  // A finite acyclic graph is exhausted by removing nodes with no remaining prerequisites.
  for (let i = 0; i < roots.length; i++) {
    for (const child of roots[i].dependents) {
      child.remaining--;
      if (child.remaining === 0) roots.push(child);
    }
  }
  if (roots.length !== graph.size) reject('DEPENDENCY_CYCLE', 'items');
  const first = items.find(item => item.state === 'ready' &&
    item.depends_on.every(id => graph.get(id).item.state === 'approved'));
  return first?.id ?? null;
}
