// Physical geometry for cable lengths. Pure functions, no DOM: loaded as a
// plain script by the app (global `Geometry`) and by Node for the tests.
//
// Coordinates are millimetres. Within a rack, x runs from the left outer edge
// and y up from the floor (U1 sits at the bottom). On the "floor", racks stand
// side by side along x. Positions come from the model, not from the page, so
// lengths don't change with the window size.
const Geometry = (() => {
  const U_MM = 44.45; // one rack unit
  const RACK_W_MM = 482.6; // 19-inch rack, outer edge to outer edge
  const PDU_W_MM = 60; // a PDU strip beside the rack
  const CHANNEL_MM = 40; // cable channel just outside the PDU strips
  const TRAY_MM = 100; // overhead tray above the tallest rack
  const PORT_PITCH_MM = 18;
  const GROUP_GAP_MM = 24;
  const PORTS_LEFT_MM = 60; // first port group starts here, clear of the PSUs
  const PSU_PITCH_MM = 22;
  const PSU_EDGE_MM = 30;
  const NICS_PER_ROW = 12; // as drawn in the rear view
  const PX_PER_U = 26; // the rear view's scale, for PDU strip dimensions
  const OUTLET_PITCH_PX = 12;
  const NUMBERED_PITCH_PX = 21;
  const PDU_NAME_PX = 56;
  const MM_PER_FOOT = 304.8;
  const EPS = 1e-9;

  // rowY is the height of row r (0 at the top) of a unit, two rows per U.
  const rowY = (startU, heightU, r) => (startU - 1 + heightU) * U_MM - (r + 0.5) * U_MM / 2;

  // rowsOf: rows a port group fills: up to 12 ports per row, two rows per U.
  const rowsOf = (heightU, count) => Math.min(2 * heightU, Math.ceil(count / NICS_PER_ROW));

  // portPoint: a data port, numbered from 1 down each column then across,
  // group after group from left to right.
  function portPoint({ heightU, startU, groups, port }) {
    let first = 1;
    let offset = PORTS_LEFT_MM;
    for (const count of groups) {
      if (port < first + count) {
        const rows = rowsOf(heightU, count);
        const i = port - first;
        const x = Math.min(offset + Math.floor(i / rows) * PORT_PITCH_MM, RACK_W_MM - PSU_EDGE_MM);
        return { x, y: rowY(startU, heightU, i % rows) };
      }
      first += count;
      offset += Math.ceil(count / rowsOf(heightU, count)) * PORT_PITCH_MM + GROUP_GAP_MM;
    }
    throw new RangeError(`no port ${port}`);
  }

  // psuPoint: PSUs (index from 0 in the unit's order) split between the two
  // ends: the first half on the left, the odd one out included.
  function psuPoint({ heightU, startU, total, index }) {
    const half = Math.ceil(total / 2);
    const left = index < half;
    const count = left ? half : total - half;
    const i = left ? index : index - half;
    const rows = Math.min(2 * heightU, count);
    const dx = Math.floor(i / rows) * PSU_PITCH_MM;
    return { x: left ? PSU_EDGE_MM + dx : RACK_W_MM - PSU_EDGE_MM - dx, y: rowY(startU, heightU, i % rows) };
  }

  // outletPoint: an outlet (index from 0, from the top) on a PDU strip. slot is
  // the strip's place among those on its side, 0 being the one nearest the rack.
  function outletPoint({ rackHeightU, side, slot, outlets, hideNumbers, index }) {
    const s = U_MM / PX_PER_U;
    const pitch = (hideNumbers ? OUTLET_PITCH_PX : NUMBERED_PITCH_PX) * s;
    const height = rackHeightU * U_MM;
    const room = Math.max(height - PDU_NAME_PX * s, pitch);
    const cols = Math.ceil(outlets * pitch / room);
    const rows = Math.ceil(outlets / cols);
    const row = index % rows;
    const x = side === 'left' ? -(slot + 0.5) * PDU_W_MM : RACK_W_MM + (slot + 0.5) * PDU_W_MM;
    return { x, y: height - PDU_NAME_PX * s - (row + 0.5) * room / rows };
  }

  // layout: racks standing in a row, rackGapMm between neighbouring outer
  // edges. A rack may say how many PDU strips it has per side: { pdus: {left, right} }.
  function layout(racks, { rackGapMm }) {
    const byId = new Map();
    let x = 0;
    racks.forEach((r) => {
      byId.set(r.id, { x, height: r.heightU * U_MM, left: r.pdus?.left ?? 0, right: r.pdus?.right ?? 0 });
      x += RACK_W_MM + rackGapMm;
    });
    return {
      rackX: (id) => byId.get(id)?.x,
      heightMm: (id) => byId.get(id)?.height,
      channel: (id, side) => {
        const r = byId.get(id);
        return side === 'left' ? -(r.left * PDU_W_MM + CHANNEL_MM) : RACK_W_MM + r.right * PDU_W_MM + CHANNEL_MM;
      },
      tray: () => Math.max(0, ...[...byId.values()].map((r) => r.height)) + TRAY_MM,
    };
  }

  // autoRoute: the path in floor coordinates between two rack positions {rack,
  // x, y}. Within a rack the cable leaves by the nearer side channel; between
  // racks it climbs the channel facing the other rack, crosses overhead and
  // comes down the matching channel.
  function autoRoute(a, b, lay) {
    const at = (end) => ({ x: lay.rackX(end.rack) + end.x, y: end.y });
    const pa = at(a);
    const pb = at(b);
    if (a.rack === b.rack) {
      const side = (a.x + b.x) / 2 < RACK_W_MM / 2 ? 'left' : 'right';
      const cx = lay.rackX(a.rack) + lay.channel(a.rack, side);
      return [pa, { x: cx, y: pa.y }, { x: cx, y: pb.y }, pb];
    }
    const east = lay.rackX(b.rack) > lay.rackX(a.rack);
    const ax = lay.rackX(a.rack) + lay.channel(a.rack, east ? 'right' : 'left');
    const bx = lay.rackX(b.rack) + lay.channel(b.rack, east ? 'left' : 'right');
    const top = lay.tray();
    return [pa, { x: ax, y: pa.y }, { x: ax, y: top }, { x: bx, y: top }, { x: bx, y: pb.y }, pb];
  }

  const toFloor = (p, lay) => {
    const x = lay.rackX(p.rack);
    return x === undefined ? null : { x: x + p.x, y: p.y };
  };
  const fromFloor = (p, rackId, lay) => ({ rack: rackId, x: p.x - lay.rackX(rackId), y: p.y });

  // routeLength: the polyline's length, plus slack at each end.
  function routeLength(points, slackMm) {
    let len = 0;
    for (let i = 1; i < points.length; i++) len += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
    return len + 2 * slackMm;
  }

  // cableLength: from a to b by the route, which is null for an automatic
  // cable, or { points } of rack-anchored waypoints for a manual one.
  function cableLength(a, b, route, lay, slackMm) {
    const pts = route
      ? [toFloor(a, lay), ...route.points.map((p) => toFloor(p, lay)).filter(Boolean), toFloor(b, lay)]
      : autoRoute(a, b, lay);
    return routeLength(pts, slackMm);
  }

  // formatLength rounds up to a whole meter and a whole foot, for ordering cable.
  function formatLength(mm) {
    const m = Math.ceil(mm / 1000 - EPS) || 0; // (|| 0 turns -0 into 0)
    const ft = Math.ceil(mm / MM_PER_FOOT - EPS) || 0;
    return { m, ft, text: `${m} m / ${ft} ft` };
  }

  return {
    U_MM, RACK_W_MM, PDU_W_MM, CHANNEL_MM, TRAY_MM,
    portPoint, psuPoint, outletPoint, layout, autoRoute, toFloor, fromFloor, routeLength, cableLength, formatLength,
  };
})();

if (typeof module !== 'undefined') module.exports = Geometry;
