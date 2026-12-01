// Run with: node --test web/
const test = require('node:test');
const assert = require('node:assert/strict');
const G = require('./geometry.js');

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} is not within ${eps} of ${b}`);

test('routeLength sums the segments and adds slack at both ends', () => {
  near(G.routeLength([{ x: 0, y: 0 }, { x: 300, y: 400 }], 0), 500);
  near(G.routeLength([{ x: 0, y: 0 }, { x: 300, y: 0 }, { x: 300, y: 400 }], 0), 700);
  near(G.routeLength([{ x: 0, y: 0 }, { x: 300, y: 400 }], 300), 1100);
  near(G.routeLength([{ x: 5, y: 5 }], 300), 600);
  near(G.routeLength([], 300), 600);
});

test('formatLength rounds up to a whole meter and a whole foot', () => {
  assert.deepEqual(G.formatLength(1000), { m: 1, ft: 4, text: '1 m / 4 ft' });
  assert.deepEqual(G.formatLength(1000.5), { m: 2, ft: 4, text: '2 m / 4 ft' });
  assert.deepEqual(G.formatLength(304.8), { m: 1, ft: 1, text: '1 m / 1 ft' });
  assert.deepEqual(G.formatLength(305), { m: 1, ft: 2, text: '1 m / 2 ft' });
  assert.deepEqual(G.formatLength(2500), { m: 3, ft: 9, text: '3 m / 9 ft' });
  assert.equal(G.formatLength(0).m, 0);
});

test('rackX places racks side by side with the gap between outer edges', () => {
  const layout = G.layout([{ id: 'a', heightU: 42 }, { id: 'b', heightU: 24 }], { rackGapMm: 1000 });
  near(layout.rackX('a'), 0);
  near(layout.rackX('b'), G.RACK_W_MM + 1000);
  near(layout.heightMm('b'), 24 * G.U_MM);
  const wide = G.layout([{ id: 'a', heightU: 42 }, { id: 'b', heightU: 42 }], { rackGapMm: 2000 });
  near(wide.rackX('b'), G.RACK_W_MM + 2000);
});

test('unit height: U1 is at the floor and a unit spans its heightU', () => {
  const lo = G.portPoint({ heightU: 1, startU: 1, groups: [4], port: 1 });
  const hi = G.portPoint({ heightU: 1, startU: 3, groups: [4], port: 1 });
  assert.ok(lo.y > 0 && lo.y < G.U_MM);
  near(hi.y - lo.y, 2 * G.U_MM);
});

test('ports number down each column then across, and groups go left to right', () => {
  // 1U, 24 ports in one group: 2 rows x 12 columns.
  const p1 = G.portPoint({ heightU: 1, startU: 1, groups: [24], port: 1 });
  const p2 = G.portPoint({ heightU: 1, startU: 1, groups: [24], port: 2 });
  const p3 = G.portPoint({ heightU: 1, startU: 1, groups: [24], port: 3 });
  near(p1.x, p2.x);
  assert.notEqual(p1.y, p2.y);
  assert.ok(p3.x > p1.x);
  near(p3.y, p1.y);
  // port 5 of a 4-port group followed by a second group sits to the right.
  const a = G.portPoint({ heightU: 1, startU: 1, groups: [4, 4], port: 4 });
  const b = G.portPoint({ heightU: 1, startU: 1, groups: [4, 4], port: 5 });
  assert.ok(b.x > a.x);
  for (const port of [1, 24]) {
    const p = G.portPoint({ heightU: 1, startU: 1, groups: [24], port });
    assert.ok(p.x > 0 && p.x < G.RACK_W_MM);
  }
});

test('PSUs split between the two ends, the odd one on the left', () => {
  const at = (index, total) => G.psuPoint({ heightU: 2, startU: 1, total, index });
  assert.ok(at(0, 2).x < G.RACK_W_MM / 2);
  assert.ok(at(1, 2).x > G.RACK_W_MM / 2);
  assert.ok(at(0, 3).x < G.RACK_W_MM / 2 && at(1, 3).x < G.RACK_W_MM / 2);
  assert.ok(at(2, 3).x > G.RACK_W_MM / 2);
  assert.ok(at(0, 1).x < G.RACK_W_MM / 2);
});

test('outlets sit beside the rack, nearest strip first, and run down from the top', () => {
  const o = (over) => G.outletPoint({ rackHeightU: 42, side: 'left', slot: 0, outlets: 8, hideNumbers: true, index: 0, ...over });
  assert.ok(o({ side: 'left' }).x < 0);
  assert.ok(o({ side: 'right' }).x > G.RACK_W_MM);
  assert.ok(o({ side: 'left', slot: 1 }).x < o({ side: 'left', slot: 0 }).x);
  assert.ok(o({ side: 'right', slot: 1 }).x > o({ side: 'right', slot: 0 }).x);
  assert.ok(o({ index: 1 }).y < o({ index: 0 }).y);
  assert.ok(o({ index: 0 }).y < 42 * G.U_MM);
  assert.ok(o({ index: 7 }).y > 0);
});

test('a same-rack automatic route uses the nearer side channel', () => {
  const layout = G.layout([{ id: 'a', heightU: 42 }], { rackGapMm: 1000 });
  const a = { rack: 'a', x: 100, y: 200 };
  const b = { rack: 'a', x: 120, y: 900 };
  const pts = G.autoRoute(a, b, layout);
  assert.deepEqual(pts[0], { x: 100, y: 200 });
  assert.deepEqual(pts[pts.length - 1], { x: 120, y: 900 });
  const channel = pts[1].x;
  assert.ok(channel < 0, 'the left side is nearer');
  near(pts[2].x, channel);
  near(pts[1].y, 200);
  near(pts[2].y, 900);
  const far = G.autoRoute({ rack: 'a', x: 400, y: 200 }, { rack: 'a', x: 420, y: 900 }, layout);
  assert.ok(far[1].x > G.RACK_W_MM, 'the right side is nearer');
});

test('a cross-rack automatic route climbs to the overhead tray and across', () => {
  const layout = G.layout([{ id: 'a', heightU: 42 }, { id: 'b', heightU: 24 }], { rackGapMm: 1000 });
  const a = { rack: 'a', x: 400, y: 200 };
  const b = { rack: 'b', x: 100, y: 300 };
  const pts = G.autoRoute(a, b, layout);
  const tray = Math.max(...pts.map((p) => p.y));
  assert.ok(tray > 42 * G.U_MM, 'the tray is above the tallest rack');
  assert.deepEqual(pts[0], { x: 400, y: 200 });
  assert.deepEqual(pts[pts.length - 1], { x: G.RACK_W_MM + 1000 + 100, y: 300 });
  assert.equal(pts.filter((p) => p.y === tray).length, 2);
  // A longer gap means a longer cable.
  const far = G.layout([{ id: 'a', heightU: 42 }, { id: 'b', heightU: 24 }], { rackGapMm: 3000 });
  assert.ok(G.routeLength(G.autoRoute(a, b, far), 0) > G.routeLength(pts, 0) + 1900);
});

test('manual waypoints are anchored to their rack', () => {
  const layout = G.layout([{ id: 'a', heightU: 42 }, { id: 'b', heightU: 42 }], { rackGapMm: 1000 });
  assert.deepEqual(G.toFloor({ rack: 'b', x: 10, y: 20 }, layout), { x: G.RACK_W_MM + 1000 + 10, y: 20 });
  assert.deepEqual(G.fromFloor({ x: G.RACK_W_MM + 1010, y: 20 }, 'b', layout), { rack: 'b', x: 10, y: 20 });
  // A rack that is gone has nowhere to anchor to.
  assert.equal(G.toFloor({ rack: 'zzz', x: 1, y: 1 }, layout), null);
});

test('a manual route measures through its waypoints, auto route measures its own path', () => {
  const layout = G.layout([{ id: 'a', heightU: 42 }], { rackGapMm: 1000 });
  const a = { rack: 'a', x: 0, y: 0 };
  const b = { rack: 'a', x: 300, y: 400 };
  near(G.cableLength(a, b, { points: [] }, layout, 0), 500);
  near(G.cableLength(a, b, { points: [{ rack: 'a', x: 300, y: 0 }] }, layout, 0), 700);
  near(G.cableLength(a, b, { points: [{ rack: 'a', x: 300, y: 0 }] }, layout, 300), 1300);
  near(G.cableLength(a, b, null, layout, 0), G.routeLength(G.autoRoute(a, b, layout), 0));
});
