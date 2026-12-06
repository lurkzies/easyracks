// Guards the visual polish pass: quiet labels, sentence case, the 4px grid and one icon per action.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const css = fs.readFileSync(path.join(__dirname, 'style.css'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const rule = (selector) => {
  const m = css.match(new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`));
  assert.ok(m, `rule ${selector} exists`);
  return m[1];
};

test('labels are sentence case with no tracking', () => {
  assert.doesNotMatch(css, /text-transform:\s*uppercase/);
  assert.doesNotMatch(css, /letter-spacing:\s*0\.0/);
});

test('only weights 400, 500 and 600 are used', () => {
  assert.doesNotMatch(css, /font-weight:\s*(550|650)/);
});

test('sidebar labels are sentence case', () => {
  for (const bad of ['Import Config', 'Export Config', 'Create Rack', 'Create Component', 'Cable Lengths', 'Power Settings', 'Clear Session']) {
    assert.ok(!html.includes(bad), `${bad} should be sentence case`);
  }
});

test('cable lengths and power settings have different icons', () => {
  const icon = (id) => html.match(new RegExp(`id="${id}"[^>]*>\\s*<svg[^>]*><use href="#([^"]+)"`))[1];
  assert.notStrictEqual(icon('btn-cables'), icon('btn-power'));
});

test('spacing on the sidebar rules sits on the 4px grid', () => {
  for (const sel of ['.brand', '.section-label', '.btn', '.lib-item', '.menu-item', '.lib-group-title']) {
    const body = rule(sel);
    for (const decl of body.match(/(?:padding|margin)[a-z-]*:[^;]+/g) ?? []) {
      for (const n of decl.split(':')[1].match(/-?\d+(?:\.\d+)?px/g) ?? []) {
        assert.strictEqual(parseFloat(n) % 4, 0, `${sel} ${decl} has ${n}`);
      }
    }
  }
});

test('buttons transition named properties on hover', () => {
  assert.match(rule('.btn'), /transition:\s*background-color/);
  assert.doesNotMatch(css, /transition:\s*all/);
});

test('focus rings use the accent token, not a stray blue', () => {
  assert.doesNotMatch(css, /outline:\s*2px solid #93c5fd/);
});

test('the failover status is a dot and quiet text, not an outlined pill', () => {
  assert.doesNotMatch(rule('.power-pill'), /border:\s*1px solid/);
});
