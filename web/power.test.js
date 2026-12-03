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

// ---- Step 2: amps, cord allocation, failover and status ----

const rackInput = (over = {}) => ({
  devices: JSON.parse(JSON.stringify(fixture.devices)),
  pdus: JSON.parse(JSON.stringify(fixture.pdus)),
  ...over,
});
const analyze = (input = rackInput(), over = {}) => P.analyzeRack(input, { ...settings, ...over });
const A = fixture.expect.tolerance.amps;
const pdu = (report, id) => report.pdus.find((p) => p.id === id);

test('amps: single-phase and balanced three-phase', () => {
  near(P.amps(3021.9, { voltageV: 208, phase: 'single', pf: 0.95 }), 15.29, 0.01);
  near(P.amps(3021.9, { voltageV: 120, phase: 'single', pf: 0.95 }), 26.51, 0.01);
  near(P.amps(3021.9, { voltageV: 208, phase: 'three-wye', pf: 0.95 }), 8.83, 0.01);
  near(P.amps(3021.9, { voltageV: 208, phase: 'three', pf: 0.95 }), 8.83, 0.01);
  assert.equal(P.amps(0, { voltageV: 208, phase: 'single', pf: 0.95 }), 0);
  assert.equal(P.amps(100, { voltageV: 0, phase: 'single', pf: 0.95 }), 0, 'no voltage is not a division by zero');
  assert.equal(P.amps(100, { voltageV: 208, phase: 'single', pf: 0 }), 0, 'no power factor is not a division by zero');
});

test('amps: the delta bank formula', () => {
  // Balanced legs: the line current is sqrt(3) times a leg.
  near(P.deltaLegAmps(10, 10), 10 * Math.sqrt(3), 1e-9);
  // One loaded leg: the line current is just that leg.
  near(P.deltaLegAmps(12, 0), 12, 1e-9);
  near(P.deltaLegAmps(0, 7), 7, 1e-9);
  near(P.deltaLegAmps(6, 8), Math.sqrt(36 + 64 + 48), 1e-9);
});

test('cord shares: the surviving cords split the load equally', () => {
  assert.deepEqual(P.cordShares(2, []), [0.5, 0.5]);
  assert.deepEqual(P.cordShares(2, [1]), [1, 0]);
  assert.deepEqual(P.cordShares(1, []), [1]);
  near(P.cordShares(3, []).reduce((a, b) => a + b, 0), 1, 1e-12);
  assert.deepEqual(P.cordShares(2, [0, 1]), [0, 0], 'nothing survives');
  assert.deepEqual(P.cordShares(0, []), []);
});

test('rack totals in W and A match the reference fixture', () => {
  const r = analyze();
  const t = fixture.expect.totals;
  near(r.totals.wMax, t.wMax, W);
  near(r.totals.wTyp, t.wTyp, W);
  near(r.totals.aMax, t.aMax, A);
  near(r.totals.aTyp, t.aTyp, A);
  assert.equal(r.devices.length, fixture.devices.length);
});

test('the same rack at 120 V and on balanced 208 V three-phase', () => {
  near(analyze(rackInput(), { voltageV: 120 }).totals.aMax, fixture.expect.at120V.aMax, A);
  near(analyze(rackInput(), { phase: 'three-wye' }).totals.aMax, fixture.expect.threePhase208.aMaxLine, A);
});

test('normal load: dual-corded devices split between the feeds, the single-corded one sits on A', () => {
  const r = analyze();
  for (const id of ['pduA', 'pduB']) {
    const n = fixture.expect.normal[id];
    near(pdu(r, id).normal.aMax, n.aMax, A, id);
    near(pdu(r, id).normal.pctOfRating, n.pctOfRating, 0.2, id);
  }
});

test('failover: the survivor carries every cord, plus its own single-corded load', () => {
  const r = analyze();
  const bFails = fixture.expect.failover.bFails.pduA;
  near(pdu(r, 'pduA').byFailedFeed.B.aMax, bFails.aMax, A);
  near(pdu(r, 'pduA').byFailedFeed.B.pctOfRating, bFails.pctOfRating, 0.2);
  const aFails = fixture.expect.failover.aFails.pduB;
  near(pdu(r, 'pduB').byFailedFeed.A.aMax, aFails.aMax, A);
  near(pdu(r, 'pduB').byFailedFeed.A.pctOfRating, aFails.pctOfRating, 0.2);
  assert.equal(pdu(r, 'pduA').byFailedFeed.A, undefined, 'a PDU on the failed feed carries nothing to report');
});

test('the worst failover is reported per PDU and for the rack', () => {
  const r = analyze();
  near(pdu(r, 'pduA').failover.aMax, 15.29, A);
  assert.equal(pdu(r, 'pduA').failover.scenario, 'B');
  near(pdu(r, 'pduB').failover.aMax, 14.03, A);
  assert.equal(pdu(r, 'pduB').failover.scenario, 'A');
  assert.equal(r.worst.pduId, 'pduA');
  near(r.worst.aMax, 15.29, A);
});

test('usable capacity is 80% of the rating; status is judged on the failover load', () => {
  const r = analyze();
  near(pdu(r, 'pduA').usableA, 24, 1e-9);
  assert.equal(pdu(r, 'pduA').status, fixture.expect.status.pduA);
  // At 120 V the same rack: W_max 26.5 A is over 24 A, W_typ 18.0 A is under it.
  const amber = analyze(rackInput(), { voltageV: 120 });
  assert.equal(pdu(amber, 'pduA').status, 'amber');
  near(pdu(amber, 'pduA').failover.pctOfRating, 88.4, 0.2);
  // Smaller PDUs push typical over the limit too.
  const red = analyze(rackInput({ pdus: [{ id: 'pduA', feed: 'A', ratingA: 20 }, { id: 'pduB', feed: 'B', ratingA: 20 }] }), { voltageV: 120 });
  assert.equal(pdu(red, 'pduA').status, 'red');
});

test('statusOf: the three states and their boundaries', () => {
  assert.equal(P.statusOf({ failoverMaxA: 24, failoverTypA: 10, usableA: 24 }), 'green', 'exactly at the limit is fine');
  assert.equal(P.statusOf({ failoverMaxA: 24.01, failoverTypA: 10, usableA: 24 }), 'amber');
  assert.equal(P.statusOf({ failoverMaxA: 30, failoverTypA: 24, usableA: 24 }), 'amber', 'typical exactly at the limit is still amber');
  assert.equal(P.statusOf({ failoverMaxA: 30, failoverTypA: 24.01, usableA: 24 }), 'red');
});

test('an explicit 100%-rated override moves the usable limit; the default does not', () => {
  const r = analyze(rackInput({ pdus: [
    { id: 'pduA', feed: 'A', ratingA: 16, usableFraction: 1 },
    { id: 'pduB', feed: 'B', ratingA: 16 },
  ] }));
  near(pdu(r, 'pduA').usableA, 16, 1e-9);
  near(pdu(r, 'pduB').usableA, 12.8, 1e-9);
  assert.equal(pdu(r, 'pduA').status, 'green');
  assert.notEqual(pdu(r, 'pduB').status, 'green');
});

test('the 40% normal-load guideline is flagged for A/B feeds only', () => {
  const heavy = rackInput();
  heavy.devices.push({ id: 'big', cls: 'server', enteredW: 6000, enteredType: 'nameplate', cords: ['pduA'] });
  const r = analyze(heavy);
  assert.equal(pdu(r, 'pduA').normalGuidelineExceeded, true);
  assert.equal(pdu(analyze(), 'pduA').normalGuidelineExceeded, false);
  // a lone PDU with no feed has no A/B guideline
  const lone = analyze({ devices: [{ id: 'x', cls: 'server', enteredW: 6000, enteredType: 'nameplate', cords: ['p'] }], pdus: [{ id: 'p', feed: null, ratingA: 30 }] });
  assert.equal(pdu(lone, 'p').normalGuidelineExceeded, false);
});

test('a single-corded device on a failed feed loses power and raises a warning', () => {
  const r = analyze();
  assert.ok(r.warnings.some((w) => /fw/.test(w) && /feed A/.test(w)), r.warnings.join('|'));
  // and its load is not carried by the survivor when A fails
  near(pdu(r, 'pduB').byFailedFeed.A.wMax, 2771.9, W);
});

test('devices with no cord on a known PDU are unassigned but still counted in the totals', () => {
  const input = rackInput();
  input.devices.push({ id: 'loose', cls: 'server', enteredW: 400, enteredType: 'nameplate', cords: [] });
  input.devices.push({ id: 'ghost', cls: 'server', enteredW: 100, enteredType: 'nameplate', cords: ['nope'] });
  const r = analyze(input);
  assert.equal(r.unassigned.count, 2);
  near(r.unassigned.wMax, 500, W);
  near(r.totals.wMax, fixture.expect.totals.wMax + 500, W);
  near(pdu(r, 'pduA').normal.aMax, fixture.expect.normal.pduA.aMax, A, 'PDU loads are unaffected');
  assert.ok(r.warnings.some((w) => /loose/.test(w)));
});

test('passive devices are never "unassigned"', () => {
  const r = analyze();
  assert.equal(r.unassigned.count, 0);
});

test('a non-redundant PDU has failover equal to normal', () => {
  const r = analyze({ devices: [{ id: 'x', cls: 'server', enteredW: 1000, enteredType: 'nameplate', cords: ['p'] }], pdus: [{ id: 'p', feed: null, ratingA: 30 }] });
  assert.equal(pdu(r, 'p').failover.aMax, pdu(r, 'p').normal.aMax);
});

test('mixed power factors are summed per device', () => {
  const input = {
    devices: [
      { id: 'a', cls: 'server', enteredW: 1000, enteredType: 'nameplate', cords: ['p'], pf: 0.95 },
      { id: 'b', cls: 'server', enteredW: 100, enteredType: 'nameplate', cords: ['p'], pf: 0.65 },
    ],
    pdus: [{ id: 'p', feed: null, ratingA: 30 }],
  };
  const r = analyze(input);
  near(r.totals.aMax, 1000 / (208 * 0.95) + 100 / (208 * 0.65), 1e-9);
  near(pdu(r, 'p').normal.aMax, r.totals.aMax, 1e-9);
});

test('a PDU can override voltage and phase', () => {
  const input = rackInput({ pdus: [{ id: 'pduA', feed: 'A', ratingA: 30, voltageV: 120 }, { id: 'pduB', feed: 'B', ratingA: 30 }] });
  const r = analyze(input);
  assert.ok(pdu(r, 'pduA').normal.aMax > fixture.expect.normal.pduA.aMax * 1.5);
  near(pdu(r, 'pduB').normal.aMax, fixture.expect.normal.pduB.aMax, A);
});

test('the legacy total (sum of entered watts) is kept beside the new figures', () => {
  const r = analyze();
  assert.equal(r.totals.legacyW, 750 + 750 + 250 + 674);
});

test('analyzeRack copes with an empty rack and bad input without throwing', () => {
  const empty = analyze({ devices: [], pdus: [] });
  assert.equal(empty.totals.wMax, 0);
  assert.deepEqual(empty.pdus, []);
  assert.equal(empty.worst, null);
  assert.doesNotThrow(() => P.analyzeRack({}, settings));
  assert.doesNotThrow(() => P.analyzeRack(undefined, settings));
  assert.doesNotThrow(() => analyze({ devices: [{ id: 'z', cls: 'server', cords: ['p'] }], pdus: [{ id: 'p', ratingA: 0 }] }));
});

test('analyzeRack does not mutate its input', () => {
  const input = rackInput();
  const before = JSON.stringify(input);
  analyze(input);
  assert.equal(JSON.stringify(input), before);
});

// ---- Step 3: stored data ----

const legacy = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'testdata', 'legacy', 'session-v4.json'), 'utf8'));
const presets = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'core', 'presets', 'components.json'), 'utf8')).components;
const defs = new Map([...presets, ...legacy.components].map((c) => [c.id, c]));

test('deviceFromComponent: a component with only a wattage is a nameplate figure of its category class', () => {
  const d = P.deviceFromComponent({ category: 'server', powerW: 800, psus: 2, psusC19: 0 });
  assert.deepEqual([d.cls, d.enteredW, d.enteredType, d.psuMode], ['server', 800, 'nameplate', '1+1']);
  assert.equal(P.deviceFromComponent({ category: 'switch', powerW: 50, psus: 1 }).psuMode, 'single');
  assert.equal(P.deviceFromComponent({ category: 'switch', powerW: 50, psus: 0, psusC19: 1 }).psuMode, 'single');
  assert.equal(P.deviceFromComponent({ category: 'switch', powerW: 50, psus: 1, psusC19: 1 }).psuMode, '1+1');
});

test('deviceFromComponent: stored power details win, and a placement can override the typical', () => {
  const c = { category: 'other', powerW: 674, psus: 2, power: { class: 'storage', type: 'datasheet-max', typicalW: 501, typicalSource: 'datasheet', psuMode: 'N+N', pf: 0.9 } };
  const d = P.deviceFromComponent(c);
  assert.deepEqual([d.cls, d.enteredType, d.typicalW, d.typicalSource, d.psuMode, d.pf], ['storage', 'datasheet-max', 501, 'datasheet', 'N+N', 0.9]);
  const o = P.deviceFromComponent(c, { typicalW: 480, typicalSource: 'measured' });
  assert.deepEqual([o.typicalW, o.typicalSource], [480, 'measured']);
  const poe = P.deviceFromComponent({ category: 'switch', powerW: 0, power: { class: 'poe-switch', poe: { budgetW: 400, baseMaxW: 100, baseTypW: 90, expectedPdW: 200 } } }, { expectedPdW: 100 });
  assert.equal(poe.poe.expectedPdW, 100);
  assert.equal(c.power.typicalW, 501, 'the stored component is not changed');
});

test('legacy version 4 session: every rack keeps its old total, and user components keep it as W_max', () => {
  for (const rack of legacy.racks) {
    const devices = rack.placements.map((p) => ({ id: p.id, ...P.deviceFromComponent(defs.get(p.componentId)), cords: [] }));
    const r = P.analyzeRack({ devices, pdus: [] }, P.DEFAULT_SETTINGS);
    assert.equal(r.totals.legacyW, legacy._expectLegacyTotals[rack.name], `${rack.name} legacy total`);
    // user components are nameplate figures, so W_max is exactly the old number
    rack.placements.forEach((p, i) => {
      const c = defs.get(p.componentId);
      if (!c.id.startsWith('preset:')) assert.equal(r.devices[i].wMax, c.powerW, `${p.id} wMax`);
    });
  }
});

test('the presets are typical figures: W_typ is the old number and W_max is derived from it', () => {
  const dl380 = P.deviceFromComponent(defs.get('preset:hp-dl380-g6'));
  const r = P.deviceWatts(dl380, P.DEFAULT_SETTINGS);
  assert.equal(r.wTyp, 187);
  assert.equal(r.confidence, 'measured');
  near(r.wMax, 187 / 0.75, 1e-9);
  assert.ok(r.assumptions.some((a) => /max derived from typical/.test(a)));
  const router = P.deviceWatts(P.deviceFromComponent(defs.get('preset:cisco-isr4331')), P.DEFAULT_SETTINGS);
  assert.equal(router.wTyp, 42);
  assert.equal(router.confidence, 'datasheet');
  near(router.wMax, 42 / 0.65, 1e-9);
});

// ---- Step 4: settings ----

test('sanitizeSettings: nothing given gives the defaults, which reproduce the fixture', () => {
  const s = P.sanitizeSettings(undefined);
  assert.deepEqual(s, P.DEFAULT_SETTINGS);
  const r = P.analyzeRack({ devices: fixture.devices.map((d) => ({ ...d })), pdus: fixture.pdus }, { ...s, poeEta: 0.93 });
  near(r.totals.wMax, fixture.expect.totals.wMax, W);
  assert.notEqual(s.factors, P.DEFAULT_SETTINGS.factors, 'a copy, not the shared defaults');
});

test('sanitizeSettings: keeps good values, fills gaps, clamps or replaces bad ones', () => {
  const s = P.sanitizeSettings({ voltageV: 120, phase: 'three-wye', pf: 0.9, usableFraction: 1, defaultPduRatingA: 20,
    factors: { server: { kNp: 0.5 }, firewall: { kMax: 0.9, source: ' my lab ' } } });
  assert.equal(s.voltageV, 120);
  assert.equal(s.phase, 'three-wye');
  assert.equal(s.pf, 0.9);
  assert.equal(s.usableFraction, 1);
  assert.equal(s.defaultPduRatingA, 20);
  assert.equal(s.poeEta, P.DEFAULT_SETTINGS.poeEta, 'missing value falls back to the default');
  assert.equal(s.factors.server.kNp, 0.5);
  assert.equal(s.factors.server.kMax, P.DEFAULT_SETTINGS.factors.server.kMax, 'a partial row keeps the other default');
  assert.equal(s.factors.firewall.source, 'my lab');
  assert.equal(s.factors.storage.kNp, P.DEFAULT_SETTINGS.factors.storage.kNp, 'untouched rows stay');
  const bad = P.sanitizeSettings({ voltageV: 5, phase: 'two', pf: 0, usableFraction: 3, poeEta: -1, factors: { toaster: { kNp: 1, kMax: 1 }, server: { kNp: 9, kMax: 'x' } } });
  assert.equal(bad.voltageV, P.DEFAULT_SETTINGS.voltageV);
  assert.equal(bad.phase, 'single');
  assert.equal(bad.pf, P.DEFAULT_SETTINGS.pf);
  assert.equal(bad.usableFraction, P.DEFAULT_SETTINGS.usableFraction);
  assert.equal(bad.poeEta, P.DEFAULT_SETTINGS.poeEta);
  assert.equal(bad.factors.toaster, undefined, 'unknown classes are dropped');
  assert.equal(bad.factors.server.kNp, P.DEFAULT_SETTINGS.factors.server.kNp);
  assert.equal(bad.factors.server.kMax, P.DEFAULT_SETTINGS.factors.server.kMax);
});

test('sanitizeSettings: the passive row is locked at zero', () => {
  const s = P.sanitizeSettings({ factors: { passive: { kNp: 0.9, kMax: 0.9 } } });
  assert.deepEqual([s.factors.passive.kNp, s.factors.passive.kMax], [0, 0]);
});

test('sanitizeSettings does not change its input and is idempotent', () => {
  const raw = { voltageV: 230, factors: { server: { kNp: 0.6, kMax: 0.7, source: 'x' } } };
  const before = JSON.stringify(raw);
  const once = P.sanitizeSettings(raw);
  assert.equal(JSON.stringify(raw), before);
  assert.deepEqual(P.sanitizeSettings(once), once);
});

test('every class has a factor row, and each row has a source note', () => {
  for (const cls of ['server', 'switch', 'firewall', 'storage', 'passive']) {
    const row = P.DEFAULT_SETTINGS.factors[cls];
    assert.ok(row, cls);
    assert.ok(row.source && row.source.length > 0, `${cls} source`);
  }
});

test('changing a factor changes the typical estimate, and only that', () => {
  const dev = { cls: 'server', enteredW: 1000, enteredType: 'nameplate' };
  const s = P.sanitizeSettings({ factors: { server: { kNp: 0.5 } } });
  const r = P.deviceWatts(dev, s);
  assert.equal(r.wTyp, 500);
  assert.equal(r.wMax, 1000);
});

test('settingsProblem: a message for the first bad field, or null', () => {
  assert.equal(P.settingsProblem(P.DEFAULT_SETTINGS), null);
  assert.match(P.settingsProblem({ ...P.DEFAULT_SETTINGS, voltageV: 50 }), /Voltage/);
  assert.match(P.settingsProblem({ ...P.DEFAULT_SETTINGS, pf: 0 }), /power factor/i);
  assert.match(P.settingsProblem({ ...P.DEFAULT_SETTINGS, usableFraction: 1.5 }), /Usable/);
  assert.match(P.settingsProblem({ ...P.DEFAULT_SETTINGS, defaultPduRatingA: 0 }), /rating/i);
  assert.match(P.settingsProblem({ ...P.DEFAULT_SETTINGS, factors: { ...P.DEFAULT_SETTINGS.factors, server: { kNp: 3, kMax: 0.5, source: '' } } }), /server/i);
  assert.match(P.settingsProblem({ ...P.DEFAULT_SETTINGS, factors: { ...P.DEFAULT_SETTINGS.factors, server: { kNp: 0.5, kMax: 0.5, source: 'x'.repeat(201) } } }), /source/i);
});

// ---- Step 5: PDUs, cords and the state adapter ----

// Rebuild the reference rack as app state: components, one rack with two PDUs, and cords.
function fixtureState() {
  const components = [];
  const placements = [];
  const powerLinks = [];
  const outletNext = { pduA: 1, pduB: 1 };
  fixture.devices.forEach((d, i) => {
    const c = {
      id: `c_${d.id}`, name: d.id, category: d.cls === 'passive' ? 'patch-panel' : 'other', powerW: d.enteredW ?? 0, psus: Math.max(1, d.cords.length), psusC19: 0,
      power: { class: d.cls, type: d.enteredType, typicalW: d.typicalW, typicalSource: d.typicalSource, psuMode: d.psuMode, poe: d.poe },
    };
    components.push(c);
    placements.push({ id: d.id, componentId: c.id, startU: i + 1 });
    d.cords.forEach((pduId, k) => powerLinks.push({
      id: `w_${d.id}_${k}`, psu: { placementId: d.id, kind: 'c13', index: k + 1 }, outlet: { pduId, index: outletNext[pduId]++ },
    }));
  });
  return {
    components,
    racks: [{ id: 'r1', name: 'Rack A', heightU: 42, placements,
      pdus: [{ id: 'pduA', side: 'left', c13: 12, c19: 0, feed: 'A', ratingA: 30 }, { id: 'pduB', side: 'right', c13: 12, c19: 0, feed: 'B', ratingA: 30 }] }],
    powerLinks,
  };
}

test('buildRackInput turns app state into the analysis input, and the fixture rack gives the fixture results', () => {
  const state = fixtureState();
  const input = P.buildRackInput(state, 'r1', []);
  assert.equal(input.devices.length, fixture.devices.length);
  assert.deepEqual(input.pdus.map((p) => [p.id, p.feed, p.ratingA]), [['pduA', 'A', 30], ['pduB', 'B', 30]]);
  assert.deepEqual(input.devices.find((d) => d.id === 'fw').cords, ['pduA']);
  assert.deepEqual(input.devices.find((d) => d.id === 'srv1').cords, ['pduA', 'pduB']);
  const r = P.analyzeRack(input, settings);
  near(r.totals.wMax, fixture.expect.totals.wMax, W);
  near(r.totals.aMax, fixture.expect.totals.aMax, A);
  near(r.pdus.find((p) => p.id === 'pduA').normal.aMax, fixture.expect.normal.pduA.aMax, A);
  near(r.pdus.find((p) => p.id === 'pduA').failover.aMax, 15.29, A);
});

test('buildRackInput: names, library lookup (user components and presets) and unknown components', () => {
  const state = {
    components: [{ id: 'c1', name: 'My box', category: 'server', powerW: 500, psus: 2 }],
    racks: [{ id: 'r1', name: 'A', heightU: 10, pdus: [], placements: [
      { id: 'p1', componentId: 'c1', startU: 1, label: 'web-01' },
      { id: 'p2', componentId: 'preset:hp-dl380-g6', startU: 3 },
      { id: 'p3', componentId: 'gone', startU: 6 },
    ] }],
    powerLinks: [],
  };
  const input = P.buildRackInput(state, 'r1', presets);
  assert.equal(input.devices[0].name, 'web-01');
  assert.equal(input.devices[0].enteredW, 500);
  assert.equal(input.devices[1].name, 'HP ProLiant DL380 G6');
  assert.equal(input.devices[1].enteredType, 'typical');
  assert.deepEqual([input.devices[2].enteredW, input.devices[2].cls], [0, 'other'], 'an unknown component counts as 0 W');
});

test('buildRackInput: PDU feed, rating and overrides pass through; a missing rating is left for the settings default', () => {
  const state = { components: [], powerLinks: [], racks: [{ id: 'r1', name: 'A', heightU: 10, placements: [], pdus: [
    { id: 'd1', side: 'left', c13: 4, c19: 0 },
    { id: 'd2', side: 'right', c13: 4, c19: 0, feed: 'B', ratingA: 16, voltageV: 120, phase: 'single', usableFraction: 1 },
  ] }] };
  const [d1, d2] = P.buildRackInput(state, 'r1', []).pdus;
  assert.deepEqual([d1.feed, d1.ratingA, d1.voltageV, d1.usableFraction], [null, undefined, undefined, undefined]);
  assert.deepEqual([d2.feed, d2.ratingA, d2.voltageV, d2.phase, d2.usableFraction], ['B', 16, 120, 'single', 1]);
});

test('buildRackInput: a cord to an outlet outside the plan, or from an outside PSU, is not on a PDU', () => {
  const state = fixtureState();
  state.powerLinks = [
    { id: 'x1', psu: { placementId: 'fw', kind: 'c13', index: 1 }, outlet: { external: 'UPS 3' } },
    { id: 'x2', psu: { external: 'rack PDU' }, outlet: { pduId: 'pduA', index: 1 } },
  ];
  const input = P.buildRackInput(state, 'r1', []);
  assert.deepEqual(input.devices.find((d) => d.id === 'fw').cords, []);
});

test('cross-rack cords: a device plugged into another rack\'s PDU loads that PDU, but only its own rack counts it', () => {
  const state = {
    components: [{ id: 'c1', name: 'srv', category: 'server', powerW: 1000, psus: 1 }],
    racks: [
      { id: 'r1', name: 'A', heightU: 10, pdus: [{ id: 'dA', side: 'left', c13: 2, c19: 0, feed: 'A', ratingA: 30 }], placements: [{ id: 'mine', componentId: 'c1', startU: 1 }] },
      { id: 'r2', name: 'B', heightU: 10, pdus: [{ id: 'dB', side: 'left', c13: 2, c19: 0, feed: 'A', ratingA: 30 }], placements: [{ id: 'guest', componentId: 'c1', startU: 1 }] },
    ],
    powerLinks: [
      { id: 'w1', psu: { placementId: 'mine', kind: 'c13', index: 1 }, outlet: { pduId: 'dA', index: 1 } },
      { id: 'w2', psu: { placementId: 'guest', kind: 'c13', index: 1 }, outlet: { pduId: 'dA', index: 2 } }, // rack B's server on rack A's PDU
    ],
  };
  const a = P.analyzeRack(P.buildRackInput(state, 'r1', []), settings);
  near(a.totals.wMax, 1000, W, 'rack A counts only its own server');
  near(a.pdus.find((p) => p.id === 'dA').normal.wMax, 2000, W, 'but its PDU carries the guest too');
  const b = P.analyzeRack(P.buildRackInput(state, 'r2', []), settings);
  near(b.totals.wMax, 1000, W);
  assert.deepEqual(b.pdus.map((p) => p.id), ['dB'], 'a PDU from another rack is used for the load but not listed');
  assert.equal(b.unassigned.count, 0, 'the guest is on a PDU, so it is not unassigned');
  near(b.pdus[0].normal.wMax, 0, W, 'rack B own PDU carries nothing');
});

// ---- Step 6: input forms ----

test('specProblem: a message for the first bad field of a component power object, or null', () => {
  assert.equal(P.specProblem(null), null);
  assert.equal(P.specProblem({}), null);
  assert.equal(P.specProblem({ class: 'server', type: 'typical', typicalW: 500, typicalSource: 'measured', psuMode: '1+1', pf: 0.95 }), null);
  assert.match(P.specProblem({ typicalW: -1 }), /typical/i);
  assert.match(P.specProblem({ typicalW: 200000 }), /typical/i);
  assert.match(P.specProblem({ pf: 1.5 }), /power factor/i);
  assert.match(P.specProblem({ pf: -1 }), /power factor/i);
  assert.match(P.specProblem({ class: 'poe-switch', poe: { budgetW: 0 } }), /budget/i);
  assert.match(P.specProblem({ class: 'poe-switch', poe: { budgetW: 100, baseMaxW: -2 } }), /base/i);
  assert.match(P.specProblem({ class: 'poe-switch', poe: { budgetW: 100, expectedPdW: -2 } }), /expected/i);
  assert.equal(P.specProblem({ class: 'poe-switch', poe: { budgetW: 100, expectedPdW: 0 } }), null, 'zero expected load is allowed');
  assert.match(P.specProblem({ class: 'server', poe: { budgetW: 100 } }), /PoE/);
});

test('compactSpec drops everything that is just the default, so stored data stays minimal', () => {
  const comp = { category: 'server', psus: 2, psusC19: 0 };
  // everything at its default: nothing to store
  assert.equal(P.compactSpec({ class: 'server', type: 'nameplate', psuMode: '1+1' }, comp), null);
  // a class that differs from the category's default is kept
  assert.deepEqual(P.compactSpec({ class: 'storage', type: 'nameplate', psuMode: '1+1' }, comp), { class: 'storage' });
  assert.deepEqual(P.compactSpec({ class: 'server', type: 'datasheet-max', psuMode: 'N+N', typicalW: 501, typicalSource: 'measured', pf: 0.9 }, comp),
    { type: 'datasheet-max', typicalW: 501, typicalSource: 'measured', psuMode: 'N+N', pf: 0.9 });
  // single-PSU component: 'single' is its default
  assert.equal(P.compactSpec({ psuMode: 'single' }, { category: 'other', psus: 1, psusC19: 0 }), null);
  // a typical source with no typical value is meaningless
  assert.equal(P.compactSpec({ typicalSource: 'measured' }, comp), null);
  // poe is kept only for the poe-switch class, and zero expected PD load survives
  assert.deepEqual(P.compactSpec({ class: 'poe-switch', poe: { budgetW: 400, baseMaxW: 100, baseTypW: 90, expectedPdW: 0 } }, { category: 'switch', psus: 1 }),
    { class: 'poe-switch', poe: { budgetW: 400, baseMaxW: 100, baseTypW: 90, expectedPdW: 0 } });
  assert.equal(P.compactSpec({ class: 'server', poe: { budgetW: 400 } }, comp), null);
});

test('describeResult: the one-line summary shown next to the wattage', () => {
  const r = P.deviceWatts({ cls: 'server', enteredW: 750, enteredType: 'nameplate' }, settings);
  assert.equal(P.describeResult(r), 'W_max 750 W · W_typ 503 W · Derated');
  const m = P.deviceWatts({ cls: 'server', enteredW: 750, enteredType: 'nameplate', typicalW: 1234, typicalSource: 'measured' }, settings);
  assert.equal(P.describeResult(m), 'W_max 750 W · W_typ 1,234 W · Measured');
  assert.equal(P.describeResult(P.deviceWatts({ cls: 'passive' }, settings)), 'Passive: 0 W');
});

test('a PoE switch with PoE details does not claim it fell back to the switch row', () => {
  const r = P.deviceWatts({ cls: 'poe-switch', enteredType: 'datasheet-max', poe: { budgetW: 437, baseMaxW: 128, baseTypW: 116, expectedPdW: 288 } }, settings);
  assert.deepEqual(r.assumptions, []);
  assert.equal(P.deviceWatts({ cls: 'poe-switch', enteredW: 100, enteredType: 'nameplate' }, settings).assumptions.length, 1);
});

// ---- Step 7: report formatting ----

test('formatting: watts to the nearest watt, amps to two decimals, percent to a whole number', () => {
  assert.equal(P.formatW(3021.89), '3,022 W');
  assert.equal(P.formatW(0), '0 W');
  assert.equal(P.formatW(0.4), '0 W');
  assert.equal(P.formatAmps(15.2874), '15.29 A');
  assert.equal(P.formatAmps(0), '0.00 A');
  assert.equal(P.formatAmps(8.275), '8.28 A');
  assert.equal(P.formatPct(50.97), '51%');
  assert.equal(P.formatPct(27.6), '28%');
  assert.equal(P.formatPct(null), '–');
  assert.equal(P.formatPct(undefined), '–');
  assert.equal(P.formatPct(Infinity), '–');
});

test('labels for scenarios and statuses', () => {
  assert.equal(P.scenarioLabel(null), 'normal');
  assert.equal(P.scenarioLabel('B'), 'if feed B fails');
  assert.deepEqual(['green', 'amber', 'red'].map(P.statusLabel), ['Green', 'Amber', 'Red']);
  assert.equal(P.statusLabel('weird'), 'weird');
});

test('rack headline: the figures shown in a rack header, from an analysis', () => {
  const r = P.analyzeRack({ devices: fixture.devices.map((d) => ({ ...d })), pdus: fixture.pdus }, settings);
  assert.equal(P.headline(r), 'W_max 3,022 W · W_typ 2,057 W · 15.29 A');
  const quiet = P.analyzeRack({ devices: [], pdus: [] }, settings);
  assert.equal(P.headline(quiet), 'W_max 0 W · W_typ 0 W · 0.00 A');
});

test('legacyNote: the entered watts are shown only when they differ from W_max', () => {
  const same = P.analyzeRack({ devices: [{ id: 'a', cls: 'server', enteredW: 800, enteredType: 'nameplate', cords: [] }], pdus: [] }, settings);
  assert.equal(P.legacyNote(same), '');
  const diff = P.analyzeRack({ devices: [{ id: 'a', cls: 'server', enteredW: 187, enteredType: 'typical', cords: [] }], pdus: [] }, settings);
  assert.equal(P.legacyNote(diff), 'entered 187 W');
});

test('worstStatus ranks red over amber over green, and none for no PDUs', () => {
  assert.equal(P.worstStatus([{ status: 'green' }, { status: 'amber' }]), 'amber');
  assert.equal(P.worstStatus([{ status: 'green' }, { status: 'red' }, { status: 'amber' }]), 'red');
  assert.equal(P.worstStatus([{ status: 'green' }]), 'green');
  assert.equal(P.worstStatus([]), null);
});
