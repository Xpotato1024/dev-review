import test from 'node:test';
import assert from 'node:assert/strict';
import { nextEligible } from '../queue.mjs';

const item = (id, state, depends_on = []) => ({ id, state, depends_on });
const current = item('current', 'active');
const ready = item('independent', 'ready');

test('selects the first eligible item in declared order; a repeated decision consumes nothing', () => {
  const items = [current, item('child', 'ready', ['current']), item('verified', 'approved', ['base']),
    item('first', 'ready', ['verified']), ready, item('base', 'approved')];
  for (const value of items) {
    Object.freeze(value.depends_on);
    Object.freeze(value);
  }
  Object.freeze(items);
  assert.equal(nextEligible(items, 'current'), 'first');
  assert.equal(nextEligible(items, 'current'), 'first');
});

test('waiting, denied and manual prerequisites hold their dependents but allow independent work', () => {
  for (const state of ['awaiting_confirmation', 'denied', 'manual', 'blocked']) {
    const items = [item('current', 'active', ['prerequisite']), item('descendant', 'ready', ['current']),
      item('prerequisite', state), item('sibling', 'ready', ['prerequisite'])];
    assert.equal(nextEligible(items, 'current'), null);
    assert.equal(nextEligible([...items, ready], 'current'), 'independent');
  }
});

test('rejects ambiguous current identity', () => {
  for (const items of [[ready], [current, item('other', 'active')], [item('other', 'active')]]) {
    assert.throws(() => nextEligible(items, 'current'), error => error.report.code === 'CURRENT_ITEM_MISMATCH');
  }
});

test('validates every item and dependency before proposing even an earlier eligible item', () => {
  const cases = [
    ['DUPLICATE_ITEM', [item('current', 'ready')]],
    ['DUPLICATE_DEPENDENCY', [item('other', 'ready', ['current', 'current'])]],
    ['UNKNOWN_DEPENDENCY', [item('other', 'ready', ['absent'])]],
    ['UNAPPROVED_PREREQUISITE', [item('closed', 'approved', ['current'])]],
    ['DEPENDENCY_CYCLE', [item('one', 'ready', ['two']), item('two', 'ready', ['one'])]],
    ['DEPENDENCY_CYCLE', [item('self', 'manual', ['self'])]],
    ['INVALID_ENUM', [item('other', 'complete')]],
    ['UNKNOWN_FIELD', [{ ...item('other', 'ready'), action: 'unexpected' }]],
    ['EXPECTED_LIST', [item('other', 'ready', 'current')]],
  ];
  for (const [code, tail] of cases) {
    assert.throws(() => nextEligible([current, ready, ...tail], 'current'), error => error.report.code === code, code);
  }
});
