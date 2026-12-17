import assert from 'node:assert/strict';
import { test } from 'node:test';
import { visibleRanks } from '../src/standings.ts';

test('small field shows everyone', () => {
  assert.deepEqual(visibleRanks(4, 3), [0, 1, 2, 3]);
});

test('spectator sees only the top 3', () => {
  assert.deepEqual(visibleRanks(10, -1), [0, 1, 2, null]);
});

test('leader sees the podium and a gap', () => {
  assert.deepEqual(visibleRanks(10, 0), [0, 1, 2, null]);
});

test('mid-pack player sees top 3 and neighbours', () => {
  assert.deepEqual(visibleRanks(20, 10), [0, 1, 2, null, 9, 10, 11, null]);
});

test('single hidden row is shown instead of a gap', () => {
  assert.deepEqual(visibleRanks(20, 5), [0, 1, 2, 3, 4, 5, 6, null]);
});

test('last place has no trailing gap', () => {
  assert.deepEqual(visibleRanks(20, 19), [0, 1, 2, null, 18, 19]);
});
