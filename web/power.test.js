// Run with: node --test web/
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const P = require('./power.js');

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'testdata', 'power', 'fixture-208v.json'), 'utf8'));
const near = (a, b, eps, what = '') => assert.ok(Math.abs(a - b) <= eps, `${what} ${a} is not within ${eps} of ${b}`);
const settings = { ...P.DEFAULT_SETTINGS, ...fixture.settings };
const W = fixture.expect.tolerance.watts;

test('every device in the reference fixture gets the expected W_max, W_typ and confidence', () => {
  for (const d of fixture.devices) {
    const r = P.deviceWatts(d, settings);
    near(r.wMax, d.expect.wMax, W, `${d.id} wMax`);
    near(r.wTyp, d.expect.wTyp, W, `${d.id} wTyp`);
    assert.equal(r.confidence, d.expect.confidence, `${d.id} confidence`);
  }
});

test('the PoE switch matches the spec to a tenth of a watt', () => {
  const r = P.deviceWatts(fixture.devices.find((d) => d.id === 'poe'), settings);
  near(r.wMax, 597.9, 0.1);
  near(r.wTyp, 425.7, 0.1);
});

test('redundant PSUs use one PSU rating and are never multiplied by the PSU count', () => {
  const one = P.deviceWatts({ cls: 'server', enteredW: 750, enteredType: 'nameplate', psuMode: 'single' }, settings);
  for (const psuMode of ['1+1', 'N+N', 'N+1']) {
    const r = P.deviceWatts({ cls: 'server', enteredW: 750, enteredType: 'nameplate', psuMode, psuCount: 4 }, settings);
    assert.equal(r.wMax, one.wMax, psuMode);
    assert.equal(r.wMax, 750);
  }
});

test('passive devices are 0 W whatever was entered', () => {
  const r = P.deviceWatts({ cls: 'passive', enteredW: 500, enteredType: 'nameplate', typicalW: 200 }, settings);
  assert.deepEqual([r.wMax, r.wTyp, r.confidence, r.source], [0, 0, 'n/a', 'passive']);
});

test('typical watts follow the priority order', () => {
  // 1. an override (measured or datasheet typical) beats any factor
  const override = P.deviceWatts({ cls: 'server', enteredW: 674, enteredType: 'datasheet-max', typicalW: 501, typicalSource: 'measured' }, settings);
  assert.equal(override.wTyp, 501);
  assert.equal(override.confidence, 'measured');
  assert.equal(override.source, 'override');
  assert.notEqual(override.wTyp, settings.factors.server.kMax * 674);
  // a typical value with no stated source is treated as datasheet
  assert.equal(P.deviceWatts({ cls: 'server', enteredW: 674, enteredType: 'datasheet-max', typicalW: 501 }, settings).confidence, 'datasheet');
  // 2. k_max x W_max when a datasheet maximum was entered
  const dm = P.deviceWatts({ cls: 'server', enteredW: 800, enteredType: 'datasheet-max' }, settings);
  near(dm.wTyp, 0.75 * 800, 1e-9);
  assert.equal(dm.source, 'kMax');
  assert.equal(dm.confidence, 'derated');
  // 3. k_np x entered W when a nameplate was entered
  const np = P.deviceWatts({ cls: 'switch', enteredW: 100, enteredType: 'nameplate' }, settings);
  near(np.wTyp, 0.4 * 100, 1e-9);
  assert.equal(np.source, 'kNp');
});

test('PoE: capped at the PSU input rating, and an override still beats the formula', () => {
  const poe = { budgetW: 437, baseMaxW: 128, baseTypW: 116, expectedPdW: 288 };
  const capped = P.deviceWatts({ cls: 'poe-switch', enteredW: 500, enteredType: 'nameplate', poe }, settings);
  assert.equal(capped.wMax, 500, 'W_max cannot exceed the PSU input rating');
  const free = P.deviceWatts({ cls: 'poe-switch', enteredType: 'datasheet-max', poe }, settings);
  assert.ok(free.wMax > 500);
  const over = P.deviceWatts({ cls: 'poe-switch', enteredType: 'datasheet-max', poe, typicalW: 400, typicalSource: 'measured' }, settings);
  assert.equal(over.wTyp, 400);
  assert.equal(over.source, 'override');
});

test('PoE with no expected PD load assumes half the budget and says so', () => {
  const r = P.deviceWatts({ cls: 'poe-switch', enteredType: 'datasheet-max', poe: { budgetW: 400, baseMaxW: 100, baseTypW: 90 } }, settings);
  near(r.wTyp, 90 + (400 * 0.5) / settings.poeEta, 1e-9);
  assert.equal(r.confidence, 'derated');
  assert.ok(r.assumptions.some((a) => /expected PD load assumed at 50% of budget/.test(a)), r.assumptions.join('|'));
});

test('a PoE-class device with no PoE block falls back to the switch factors', () => {
  const r = P.deviceWatts({ cls: 'poe-switch', enteredW: 100, enteredType: 'nameplate' }, settings);
  near(r.wTyp, 40, 1e-9);
});

test('a typical-only entry derives W_max from the typical and flags it', () => {
  const r = P.deviceWatts({ cls: 'server', enteredW: 187, enteredType: 'typical' }, settings);
  assert.equal(r.wTyp, 187);
  near(r.wMax, 187 / 0.75, 1e-9);
  assert.equal(r.confidence, 'datasheet');
  assert.ok(r.assumptions.some((a) => /max derived from typical/.test(a)));
});

test('a class without a published factor row uses the server row and says so', () => {
  const r = P.deviceWatts({ cls: 'other', enteredW: 100, enteredType: 'nameplate' }, settings);
  near(r.wTyp, 67, 1e-9);
  assert.ok(r.assumptions.some((a) => /server row/.test(a)));
  const unknown = P.deviceWatts({ cls: 'toaster', enteredW: 100, enteredType: 'nameplate' }, settings);
  near(unknown.wTyp, 67, 1e-9);
});

test('missing, negative or NaN input gives a defined result and an assumption, never an exception', () => {
  for (const bad of [undefined, NaN, -5, '12', Infinity]) {
    const r = P.deviceWatts({ cls: 'server', enteredW: bad, enteredType: 'nameplate' }, settings);
    assert.equal(r.wMax, 0, String(bad));
    assert.equal(r.wTyp, 0, String(bad));
    assert.ok(r.assumptions.length > 0, String(bad));
  }
  assert.doesNotThrow(() => P.deviceWatts({}, settings));
  assert.doesNotThrow(() => P.deviceWatts({ cls: 'server', enteredW: 100 }, settings));
  assert.doesNotThrow(() => P.deviceWatts({ cls: 'poe-switch', poe: {} }, settings));
});

test('an unknown entered type is treated as nameplate', () => {
  const r = P.deviceWatts({ cls: 'server', enteredW: 100, enteredType: 'bogus' }, settings);
  assert.equal(r.wMax, 100);
  near(r.wTyp, 67, 1e-9);
});

test('deviceWatts does not mutate its inputs', () => {
  const d = JSON.parse(JSON.stringify(fixture.devices[2]));
  const s = JSON.parse(JSON.stringify(settings));
  const before = JSON.stringify([d, s]);
  P.deviceWatts(d, s);
  assert.equal(JSON.stringify([d, s]), before);
});

test('legacy components (only a wattage) keep their old figure as W_max', () => {
  // Format <= 4 components have no power object: nameplate, with a class from the category.
  for (const [cat, cls] of [['server', 'server'], ['switch', 'switch'], ['router', 'switch'], ['patch-panel', 'passive'], ['pdu', 'passive'], ['other', 'other'], ['nope', 'other']]) {
    assert.equal(P.defaultClass(cat), cls, cat);
  }
  const r = P.deviceWatts({ cls: P.defaultClass('server'), enteredW: 800 }, settings);
  assert.equal(r.wMax, 800);
});
