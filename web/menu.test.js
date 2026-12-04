// Run with: node --test web/
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('./menu.js');

test('menuPosition keeps the menu inside the viewport, with a margin', () => {
  assert.deepEqual(M.menuPosition(100, 200, 220, 160, 1000, 800), { left: 100, top: 200 });
  assert.deepEqual(M.menuPosition(950, 200, 220, 160, 1000, 800), { left: 772, top: 200 }, 'flush right: 1000 - 220 - 8');
  assert.deepEqual(M.menuPosition(100, 750, 220, 160, 1000, 800), { left: 100, top: 632 }, 'flush bottom: 800 - 160 - 8');
  assert.deepEqual(M.menuPosition(-5, -5, 220, 160, 1000, 800), { left: 8, top: 8 });
  assert.deepEqual(M.menuPosition(0, 0, 220, 160, 1000, 800, 0), { left: 0, top: 0 });
  // a menu bigger than the window sticks to the top-left margin instead of going negative
  assert.deepEqual(M.menuPosition(50, 50, 2000, 2000, 1000, 800), { left: 8, top: 8 });
});

test('nextIndex moves through enabled items and wraps', () => {
  const off = [false, true, false, false]; // item 1 is disabled
  assert.equal(M.nextIndex(0, 'ArrowDown', 4, off), 2, 'skips the disabled one');
  assert.equal(M.nextIndex(3, 'ArrowDown', 4, off), 0, 'wraps');
  assert.equal(M.nextIndex(2, 'ArrowUp', 4, off), 0, 'skips the disabled one going up');
  assert.equal(M.nextIndex(0, 'ArrowUp', 4, off), 3, 'wraps');
  assert.equal(M.nextIndex(2, 'Home', 4, off), 0);
  assert.equal(M.nextIndex(0, 'End', 4, off), 3);
  assert.equal(M.nextIndex(-1, 'ArrowDown', 4, off), 0, 'nothing focused yet: first item');
  assert.equal(M.nextIndex(-1, 'ArrowUp', 4, off), 3, 'nothing focused yet: last item');
  assert.equal(M.nextIndex(1, 'ArrowDown', 4, off), 2, 'from a disabled position');
  assert.equal(M.nextIndex(0, 'ArrowDown', 3, [true, true, true]), -1, 'nothing can be focused');
  assert.equal(M.nextIndex(0, 'ArrowDown', 0, []), -1);
  assert.equal(M.nextIndex(0, 'x', 3, []), 0, 'other keys leave it');
  assert.equal(M.nextIndex(0, 'ArrowDown', 1, []), 0, 'a single item stays put');
});

test('cleanEntries drops hidden items and stray separators', () => {
  const e = (label) => ({ label, run() {} });
  assert.deepEqual(M.cleanEntries(['sep', e('a'), 'sep', 'sep', e('b'), 'sep']).map((x) => x.label ?? x), ['a', 'sep', 'b']);
  assert.deepEqual(M.cleanEntries([e('a'), false, null, undefined, e('b')]).map((x) => x.label), ['a', 'b']);
  assert.deepEqual(M.cleanEntries([e('a'), 'sep', false, 'sep', e('b')]).map((x) => x.label ?? x), ['a', 'sep', 'b'], 'a separator left doubled by a hidden item collapses');
  assert.deepEqual(M.cleanEntries(['sep', 'sep']), []);
  assert.deepEqual(M.cleanEntries([]), []);
  assert.deepEqual(M.cleanEntries(undefined), []);
  const input = [e('a'), 'sep'];
  M.cleanEntries(input);
  assert.equal(input.length, 2, 'the input is not changed');
});

test('nearestStart picks the free spot closest to where the unit is, preferring the one above', () => {
  assert.equal(M.nearestStart([1, 2, 10, 11], 5), 2);
  assert.equal(M.nearestStart([1, 2, 10, 11], 8), 10);
  assert.equal(M.nearestStart([3, 7], 5), 7, 'a tie goes to the higher U (above)');
  assert.equal(M.nearestStart([5], 5), 5);
  assert.equal(M.nearestStart([], 5), null);
  assert.equal(M.nearestStart(undefined, 5), null);
});

test('copyLabel names a duplicate, counting up, within the label limit', () => {
  assert.equal(M.copyLabel(''), '');
  assert.equal(M.copyLabel(undefined), '');
  assert.equal(M.copyLabel('web-01'), 'web-01 (copy)');
  assert.equal(M.copyLabel('web-01 (copy)'), 'web-01 (copy 2)');
  assert.equal(M.copyLabel('web-01 (copy 2)'), 'web-01 (copy 3)');
  assert.equal(M.copyLabel('web-01 (copy 9)'), 'web-01 (copy 10)');
  assert.equal(M.copyLabel('  web-01  '), 'web-01 (copy)');
  const long = 'x'.repeat(64);
  const out = M.copyLabel(long);
  assert.equal(out.length, 64);
  assert.ok(out.endsWith(' (copy)'));
  assert.equal(M.copyLabel(long, 20).length, 20);
});
