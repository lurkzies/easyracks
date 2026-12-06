'use strict';

// Rack Planner frontend. All working state lives in app.state, is saved to
// localStorage after every change, and the UI is re-rendered from it.
//
// One file, no build step; the pure logic lives in geometry.js, power.js and
// menu.js, which have their own tests. Sections, in order (search for
// "// ---- <name>"):
//   state:      Persistence, Undo and redo, Lookups and rack geometry
//   model:      Network links, Power cords, Cable lengths, PDUs
//   power:      Power settings, estimate fields, per-unit power, Power report
//   rendering:  DOM helpers, Network ports, Rendering, Cables, Manual routes
//   menus:      Context menus, The menus, Export menu, Quick actions
//   dialogs:    Racks, Component, Picker, Placement, Connections, PDU
//   gestures:   Linking, Plugging in, Rearranging outlets, Dragging cables, Drag and drop
//   files:      Import / export, Session, Startup

const STORAGE_KEY = 'rackplanner.session';
const VIEW_KEY = 'rackplanner.view';
const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
const FORMAT_VERSION = 5;
const DEFAULT_SLACK_MM = 300; // extra cable at each end
const DEFAULT_RACK_GAP_MM = 1000; // between neighbouring racks
const MAX_SLACK_MM = 5000; // as in the Go limits
const MAX_RACK_GAP_MM = 50000

const app = {
  meta: { version: FORMAT_VERSION, limits: {}, categories: [], presets: [] }, // from GET /api/meta
  metaLoaded: false,
  state: emptyState(),
  // How racks are drawn ('front' or 'rear') and which cables show in the rear view.
  view: { side: 'front', cables: true, power: true },
};

function emptyState() {
  return {
    version: FORMAT_VERSION, components: [], racks: [], links: [], powerLinks: [],
    settings: sanitizeSettings(null),
  };
}

// ---- Persistence ----

function loadState() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (saved && typeof saved === 'object') {
      // Before multiple racks, the session held a single "rack".
      const racks = Array.isArray(saved.racks) ? saved.racks : saved.rack ? [saved.rack] : [];
      return {
        version: FORMAT_VERSION,
        components: Array.isArray(saved.components) ? saved.components : [],
        racks: racks.map(sanitizeRack).filter(Boolean),
        links: Array.isArray(saved.links) ? saved.links : [],
        powerLinks: Array.isArray(saved.powerLinks) ? saved.powerLinks : [],
        settings: sanitizeSettings(saved.settings),
      };
    }
  } catch {
    // Storage blocked or corrupt: start from a blank session.
  }
  return emptyState();
}

// sanitizeSettings fills in whatever the session settings (cable lengths and
// power) are missing or have wrong. Every field of the result is always present.
function sanitizeSettings(s) {
  const ok = (v, max) => Number.isFinite(v) && v >= 0 && v <= max;
  return {
    slackMm: ok(s?.slackMm, MAX_SLACK_MM) ? Math.round(s.slackMm) : DEFAULT_SLACK_MM,
    rackGapMm: ok(s?.rackGapMm, MAX_RACK_GAP_MM) ? Math.round(s.rackGapMm) : DEFAULT_RACK_GAP_MM,
    power: Power.sanitizeSettings(s?.power),
  };
}

function sanitizeRack(rack) {
  if (!rack || typeof rack !== 'object' || !Number.isInteger(rack.heightU) || rack.heightU < 1) return null;
  return {
    ...rack,
    placements: Array.isArray(rack.placements) ? rack.placements : [],
    pdus: Array.isArray(rack.pdus) ? rack.pdus : [],
  };
}

function saveState() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(app.state));
  } catch {
    // Storage full or blocked: the session still works, it just won't survive a reload.
  }
}

function loadView() {
  try {
    const saved = JSON.parse(localStorage.getItem(VIEW_KEY));
    return { side: saved?.side === 'rear' ? 'rear' : 'front', cables: saved?.cables !== false, power: saved?.power !== false };
  } catch {
    return { side: 'front', cables: true, power: true };
  }
}

function setView(change) {
  Object.assign(app.view, change);
  if (app.view.side !== 'rear') linking = powering = null;
  try {
    localStorage.setItem(VIEW_KEY, JSON.stringify(app.view));
  } catch {
    // Storage blocked: the view just won't be remembered.
  }
  render();
}

// update applies a change to the state, drops links and power cords whose
// ends no longer exist, saves it, and re-renders.
function update(change) {
  const entry = recordHistory();
  change(app.state);
  pruneLinks(app.state);
  // A change that changed nothing isn't worth an undo step.
  if (entry && !undoHistory.group && entry.state === JSON.stringify(app.state)) dropHistory(entry);
  saveState();
  render();
}

// ---- Undo and redo ----
// Each change to the session (each call to update, or each batch of them)
// saves a snapshot of the session before it, up to HISTORY_LIMIT of them.
// Undo puts the last snapshot back; redo reverses that. A step is named after
// the message that announced the change, so the buttons and toasts can say
// what they'll undo. History lasts until the page is reloaded.

const HISTORY_LIMIT = 100;

// pending is the newest step until the current task ends: the toast that
// announces a change comes right after it, and names it.
const undoHistory = { undo: [], redo: [], group: 0, grouped: null, pending: null };

function recordHistory() {
  if (undoHistory.group && undoHistory.grouped) return null;
  const entry = { state: JSON.stringify(app.state), label: '' };
  undoHistory.undo.push(entry);
  if (undoHistory.undo.length > HISTORY_LIMIT) undoHistory.undo.shift();
  undoHistory.redo = [];
  if (undoHistory.group) undoHistory.grouped = entry;
  undoHistory.pending = entry;
  queueMicrotask(() => {
    if (undoHistory.pending === entry) undoHistory.pending = null;
  });
  return entry;
}

function dropHistory(entry) {
  undoHistory.undo = undoHistory.undo.filter((x) => x !== entry);
  if (undoHistory.pending === entry) undoHistory.pending = null;
}

// batch makes every change fn makes one undo step.
function batch(fn) {
  undoHistory.group++;
  try {
    fn();
  } finally {
    if (--undoHistory.group === 0) {
      const entry = undoHistory.grouped;
      undoHistory.grouped = null;
      if (entry && entry.state === JSON.stringify(app.state)) dropHistory(entry);
    }
  }
}

// nameHistory gives the newest step the message announcing it.
function nameHistory(message) {
  const entry = undoHistory.pending;
  if (!entry) return;
  entry.label = entry.label ? `${entry.label} ${message}` : message;
  renderActions(); // so the Undo button's tooltip names it
}

const canUndo = () => undoHistory.undo.length > 0;
const canRedo = () => undoHistory.redo.length > 0;

function undo() {
  stepHistory(undoHistory.undo, undoHistory.redo, 'Undid');
}

function redo() {
  stepHistory(undoHistory.redo, undoHistory.undo, 'Redid');
}

// stepHistory moves the session to the newest snapshot in from, keeping the
// current one in to so the step can be reversed.
function stepHistory(from, to, verb) {
  const entry = from.pop();
  if (!entry) return;
  to.push({ state: JSON.stringify(app.state), label: entry.label });
  app.state = JSON.parse(entry.state);
  linking = powering = null;
  saveState();
  render();
  toast(entry.label ? `${verb}: ${entry.label}` : `${verb} the last change.`);
}

const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);
const shortcut = (keys) => (IS_MAC ? keys.replace('Ctrl+', '⌘') : keys);

// Ctrl+Z (⌘Z on a Mac) undoes; Ctrl+Shift+Z, ⌘⇧Z or Ctrl+Y redoes. Text
// fields keep their own undo, and nothing happens while a dialog is open or
// something is being dragged.
function onUndoKey(e) {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  const key = e.key.toLowerCase();
  const isUndo = key === 'z' && !e.shiftKey;
  const isRedo = (key === 'z' && e.shiftKey) || (key === 'y' && !e.shiftKey && e.ctrlKey);
  if (!isUndo && !isRedo) return;
  if (e.target.closest?.('input, textarea, select, [contenteditable]')) return;
  if (document.querySelector('dialog[open]') || drag || wire || outletDrag) return;
  e.preventDefault();
  if (isUndo) undo();
  else redo();
}

// ---- Lookups and rack geometry ----

const hasUserComponents = () => app.state.components.length > 0;
const hasRacks = () => app.state.racks.length > 0;
const isEmpty = () => !hasUserComponents() && !hasRacks();

const limit = (name, fallback) => app.meta.limits[name] ?? fallback;
const maxRacks = () => limit('maxRacks', 50);
const atRackLimit = () => app.state.racks.length >= maxRacks();
const categoryColor = (id) => app.meta.categories.find((c) => c.id === id)?.color ?? '#4b5563';

// Stands in for a placement whose component can't be found (e.g. presets not loaded yet).
const UNKNOWN_COMPONENT = { name: 'Unknown component', category: 'other', color: '#4b5563', heightU: 1, nics: 0, psus: 0, psusC19: 0, powerW: 0 };

function findComponent(id) {
  return app.state.components.find((c) => c.id === id) ?? app.meta.presets.find((c) => c.id === id);
}

const rackById = (id) => app.state.racks.find((r) => r.id === id);
const componentOf = (p) => findComponent(p.componentId) ?? UNKNOWN_COMPONENT;
const heightOf = (p) => componentOf(p).heightU;
const topOf = (p) => p.startU + heightOf(p) - 1;
const placementsOf = (componentId) =>
  app.state.racks.flatMap((r) => r.placements).filter((p) => p.componentId === componentId);

// locatePlacement finds a placement by ID (IDs are unique across racks) and its rack.
function locatePlacement(id) {
  for (const rack of app.state.racks) {
    const p = rack.placements.find((x) => x.id === id);
    if (p) return { rack, p };
  }
  return null;
}

function placementName(p) {
  const { name } = componentOf(p);
  return p.label ? `${p.label} (${name})` : name;
}

function uRange(from, to) {
  return from === to ? `U${from}` : `U${from}–U${to}`;
}

// where describes a position, naming the rack when there's more than one.
function where(rack, startU, topU) {
  const us = uRange(startU, topU);
  return app.state.racks.length > 1 ? `${rack.name}, ${us}` : us;
}

function rackStats(rack) {
  let usedU = 0;
  for (const p of rack.placements) usedU += heightOf(p);
  return { usedU, freeU: rack.heightU - usedU };
}

// rackPower is the power analysis of a rack (see power.js), worked out once per render.
let powerCache = new Map();
function rackPower(rack) {
  if (!powerCache.has(rack.id)) {
    powerCache.set(rack.id, Power.analyzeRack(Power.buildRackInput(app.state, rack.id, app.meta.presets), powerSettings()));
  }
  return powerCache.get(rack.id);
}

// occupancy maps each U (index 1..heightU) to the placement mounted there, or null.
function occupancy(rack) {
  const occ = new Array(rack.heightU + 1).fill(null);
  for (const p of rack.placements) {
    for (let u = Math.max(p.startU, 1); u <= Math.min(topOf(p), rack.heightU); u++) occ[u] = p;
  }
  return occ;
}

// freeRunFrom counts the empty Us from u upward.
function freeRunFrom(rack, u) {
  const occ = occupancy(rack);
  let n = 0;
  while (u + n <= rack.heightU && !occ[u + n]) n++;
  return n;
}

// fitProblem explains why a component of heightU can't have its bottom at
// startU in rack, or returns ''. ignoreId skips the placement being moved.
function fitProblem(rack, heightU, startU, ignoreId = null) {
  const top = startU + heightU - 1;
  if (startU < 1) return 'The bottom position must be U1 or higher.';
  if (heightU > rack.heightU) return `It's ${heightU}U, taller than ${rack.name} (${rack.heightU}U).`;
  if (top > rack.heightU) return `It would need ${uRange(startU, top)}, but ${rack.name} ends at U${rack.heightU}.`;
  const other = rack.placements.find((p) => p.id !== ignoreId && p.startU <= top && topOf(p) >= startU);
  if (!other) return '';
  return `It would overlap ${placementName(other)} at ${uRange(Math.max(other.startU, startU), Math.min(topOf(other), top))}.`;
}

// validStarts lists every bottom U where a component of heightU fits.
function validStarts(rack, heightU, ignoreId = null) {
  const starts = [];
  for (let u = 1; u + heightU - 1 <= rack.heightU; u++) {
    if (!fitProblem(rack, heightU, u, ignoreId)) starts.push(u);
  }
  return starts;
}

// formatRanges turns [1, 2, 3, 7] into "U1–U3, U7".
function formatRanges(us) {
  const parts = [];
  for (let i = 0; i < us.length; i++) {
    const start = us[i];
    while (us[i + 1] === us[i] + 1) i++;
    parts.push(uRange(start, us[i]));
  }
  return parts.join(', ');
}

// firstConflict checks one rack's layout using heightFn for each placement's
// height, and describes the first overlap or overflow, or returns ''.
function firstConflict(rack, heightFn) {
  const occ = new Array(rack.heightU + 1).fill(null);
  for (const p of [...rack.placements].sort((a, b) => a.startU - b.startU)) {
    const top = p.startU + heightFn(p) - 1;
    if (top > rack.heightU) return `${placementName(p)} would extend past the top of ${rack.name} (U${rack.heightU}).`;
    for (let u = p.startU; u <= top; u++) {
      if (occ[u]) return `${placementName(occ[u])} and ${placementName(p)} would overlap at U${u} in ${rack.name}.`;
      occ[u] = p;
    }
  }
  return '';
}

// ---- Network links ----
// A link joins two NICs: { id, a: { placementId, port }, b: { placementId, port } },
// with ports numbered from 1. Each NIC takes at most one link.

let linking = null; // the first end picked while making a link, or null
let linkByEnd = new Map(); // endKey -> link, rebuilt on every render

const endKey = (e) => `${e.placementId}#${e.port}`;
const sameEnd = (x, y) => x.placementId === y.placementId && x.port === y.port;
const linkAt = (e) => linkByEnd.get(endKey(e));
const otherEnd = (link, e) => (sameEnd(link.a, e) ? link.b : link.a);
const linksOf = (placementIds) => app.state.links.filter((l) => placementIds.has(l.a.placementId) || placementIds.has(l.b.placementId));

function indexLinks() {
  linkByEnd = new Map();
  for (const l of app.state.links) {
    for (const e of [l.a, l.b]) if (!isOutside(e)) linkByEnd.set(endKey(e), l);
  }
  const cords = app.state.powerLinks;
  cordByPsu = new Map(cords.filter((w) => !isOutside(w.psu)).map((w) => [psuKey(w.psu), w]));
  cordByOutlet = new Map(cords.filter((w) => !isOutside(w.outlet)).map((w) => [outletKey(w.outlet), w]));
}

// An end of a link or power cord can be { external: 'ISP handoff' }: text
// naming something outside the plan. At most one end of each can be.
const isOutside = (e) => typeof e?.external === 'string' && e.external.trim() !== '';
const outsideName = (e) => `"${e.external}" (outside the plan)`;

// endName describes a port, e.g. "web-01 (Dell R750) port 2" or "web-01 (Dell R750) iDRAC",
// naming the rack when there's more than one.
function endName(e) {
  if (isOutside(e)) return outsideName(e);
  const found = locatePlacement(e.placementId);
  if (!found) return `port ${e.port}`;
  const inRack = app.state.racks.length > 1 ? ` in ${found.rack.name}` : '';
  return `${placementName(found.p)} ${portName(componentOf(found.p), e.port)}${inRack}`;
}

// endSpec returns the port group a link end's port belongs to, if known.
function endSpec(e) {
  const found = locatePlacement(e.placementId);
  return found && portSpecs(componentOf(found.p))[e.port];
}

// linkNotes points out ends that don't match: serial to Ethernet, copper to
// fiber, or different speeds. Ends without a given medium or speed match anything.
function linkNotes(a, b) {
  const x = endSpec(a);
  const y = endSpec(b);
  if (!x || !y) return [];
  if ((x.oob === 'serial') !== (y.oob === 'serial')) return ['A serial console port is linked to an Ethernet port.'];
  const notes = [];
  if (x.medium && y.medium && x.medium !== y.medium) notes.push('Copper to fiber: this needs a media converter or a copper transceiver.');
  if (x.speed && y.speed && x.speed !== y.speed) {
    notes.push(`The ports' speeds differ (${optionLabel('speeds', x.speed)} and ${optionLabel('speeds', y.speed)}).`);
  }
  return notes;
}

// endExists says whether a NIC is still there. A placement whose component
// isn't known (e.g. presets failed to load) keeps its links, since its port
// count can't be checked.
function endExists(e, placements) {
  if (isOutside(e)) return true;
  const p = placements.get(e?.placementId);
  if (!p || !Number.isInteger(e.port) || e.port < 1) return false;
  const c = findComponent(p.componentId);
  return !c || e.port <= c.nics;
}

// linksAmong keeps the links whose NICs all exist in racks.
function linksAmong(links, racks) {
  const placements = new Map(racks.flatMap((r) => r.placements).map((p) => [p.id, p]));
  return links.filter((l) => endExists(l.a, placements) && endExists(l.b, placements)
    && !(isOutside(l.a) && isOutside(l.b)));
}

// Waypoints on a rack that's gone are dropped; the cable stays manually routed.
function pruneRoutes(s) {
  const ids = new Set(s.racks.map((r) => r.id));
  for (const item of [...s.links, ...s.powerLinks]) {
    if (item.route?.points.some((p) => !ids.has(p.rack))) {
      item.route = { points: item.route.points.filter((p) => ids.has(p.rack)) };
    }
  }
}

function pruneLinks(s) {
  s.links = linksAmong(s.links, s.racks);
  if (linking && !linksAmong([{ a: linking, b: linking }], s.racks).length) linking = null;
  s.powerLinks = cordsAmong(s.powerLinks, s.racks);
  pruneRoutes(s);
  if (powering) {
    const { placements, pdus } = rackContents(s.racks);
    const ok = powering.psu ? psuExists(powering.psu, placements) : outletKindIn(powering.outlet, pdus);
    if (!ok) powering = null;
  }
}

// ---- Power cords ----
// A power cord joins a PSU to a PDU outlet of the same type:
// { id, psu: { placementId, kind: 'c13' | 'c19', index }, outlet: { pduId, index } },
// numbered from 1. An outlet is named by its position from the top, so when
// outlets are rearranged their cords are renumbered to follow them.

let powering = null; // { psu } or { outlet }: the first end picked while plugging in, or null
let cordByPsu = new Map(); // psuKey -> cord, rebuilt on every render
let cordByOutlet = new Map(); // outletKey -> cord

const psuKey = (r) => `${r.placementId}#${r.kind}#${r.index}`;
const outletKey = (r) => `${r.pduId}#${r.index}`;
const cordAtPsu = (r) => cordByPsu.get(psuKey(r));
const cordAtOutlet = (r) => cordByOutlet.get(outletKey(r));
const cordsOf = (ids) => app.state.powerLinks.filter((w) => ids.has(w.psu.placementId) || ids.has(w.outlet.pduId));
const DEFAULT_CORD_COLOR = '#94a3b8'; // a darker gray than network cables
// A cord takes its PDU's color, lightened if need be to show up on the dark rack.
const cordColor = (w) => cableTone(locatePdu(w.outlet.pduId)?.d.color ?? DEFAULT_CORD_COLOR);

function locatePdu(id) {
  for (const rack of app.state.racks) {
    const d = rack.pdus.find((x) => x.id === id);
    if (d) return { rack, d };
  }
  return null;
}

const outletKind = (r) => outletKindIn(r, rackContents(app.state.racks).pdus);

function rackContents(racks) {
  return {
    placements: new Map(racks.flatMap((r) => r.placements).map((p) => [p.id, p])),
    pdus: new Map(racks.flatMap((r) => r.pdus).map((d) => [d.id, d])),
  };
}

// psuExists says whether a PSU is still there. As with NICs, a placement whose
// component isn't known keeps its cords.
function psuExists(r, placements) {
  const p = placements.get(r?.placementId);
  if (!p || !Number.isInteger(r.index) || r.index < 1) return false;
  const c = findComponent(p.componentId);
  return !c || r.index <= (r.kind === 'c19' ? c19Psus(c) : r.kind === 'c13' ? c.psus : 0);
}

// outletKindIn returns an outlet's type, or undefined if it isn't there.
function outletKindIn(r, pdus) {
  const d = pdus.get(r?.pduId);
  return d && Number.isInteger(r.index) && r.index >= 1 ? pduOutlets(d)[r.index - 1] : undefined;
}

// cordsAmong keeps the cords whose PSU and outlet exist in racks and match.
// An end outside the plan matches anything.
function cordsAmong(cords, racks) {
  const { placements, pdus } = rackContents(racks);
  return cords.filter((w) => {
    if (isOutside(w.psu) && isOutside(w.outlet)) return false;
    if (isOutside(w.outlet)) return psuExists(w.psu, placements);
    const kind = outletKindIn(w.outlet, pdus);
    return kind !== undefined && (isOutside(w.psu) || (psuExists(w.psu, placements) && kind === w.psu.kind));
  });
}

// psuName describes a PSU, e.g. "web-01 (Dell R750) C13 PSU 2".
function psuName(r) {
  if (isOutside(r)) return outsideName(r);
  const found = locatePlacement(r.placementId);
  const psu = `${r.kind.toUpperCase()} PSU ${r.index}`;
  if (!found) return psu;
  const inRack = app.state.racks.length > 1 ? ` in ${found.rack.name}` : '';
  return `${placementName(found.p)} ${psu}${inRack}`;
}

// outletName describes an outlet, e.g. "Left PDU 1 outlet 3 (C13)".
function outletName(r) {
  if (isOutside(r)) return outsideName(r);
  const found = locatePdu(r.pduId);
  if (!found) return `outlet ${r.index}`;
  const inRack = app.state.racks.length > 1 ? ` in ${found.rack.name}` : '';
  return `${pduName(found.rack, found.d)} outlet ${outletNumber(found.d, r.index)} (${outletKind(r)?.toUpperCase()})${inRack}`;
}

// matchOutlets maps each position in from (an outlet order) to the position
// of the same outlet in to, pairing the nth outlet of each type: -1 if gone.
function matchOutlets(from, to) {
  const slots = { c13: [], c19: [] };
  to.forEach((k, j) => slots[k].push(j));
  const seen = { c13: 0, c19: 0 };
  return from.map((k) => slots[k][seen[k]++] ?? -1);
}

// renumberCords moves the cords on a PDU to follow its outlets: moved[i] is
// the new position of the outlet at position i (from 0), or -1 if it's gone.
function renumberCords(s, pduId, moved) {
  s.powerLinks = s.powerLinks.flatMap((w) => {
    if (w.outlet.pduId !== pduId) return [w];
    const j = moved[w.outlet.index - 1] ?? -1;
    return j >= 0 ? [{ ...w, outlet: { pduId, index: j + 1 } }] : [];
  });
}

// hoverLink highlights a link or cord, its ends and its cable while a port is
// hovered or focused, and shows what the cable joins and how long it must be.
function hoverLink(id) {
  if (!id) return {};
  return {
    onpointerenter: (e) => { highlightLink(id, true); showCableTip(id, e); },
    onpointermove: (e) => moveCableTip(e),
    onpointerleave: () => { highlightLink(id, false); hideCableTip(); },
    onfocus: (e) => { highlightLink(id, true); showCableTip(id, e); },
    onblur: () => { highlightLink(id, false); hideCableTip(); },
    oncontextmenu: (e) => openCableMenu(e, id),
  };
}

// ---- Cable lengths ----
// Lengths are estimated from the model (see geometry.js), not from the page.

const cableSettings = () => sanitizeSettings(app.state.settings);

function geometryLayout() {
  const racks = app.state.racks.map((r) => ({
    id: r.id, heightU: r.heightU, pdus: { left: pdusOn(r, 'left').length, right: pdusOn(r, 'right').length },
  }));
  return Geometry.layout(racks, { rackGapMm: cableSettings().rackGapMm });
}

// A position is { rack, x, y } in mm; null when the end isn't in the plan.
function portPosition(e) {
  const found = locatePlacement(e.placementId);
  const c = found && componentOf(found.p);
  if (!c || !(e.port >= 1)) return null;
  const groups = portGroups(c).filter((g) => g.count > 0).map((g) => g.count);
  if (e.port > groups.reduce((a, b) => a + b, 0)) return null;
  const at = Geometry.portPoint({ heightU: c.heightU, startU: found.p.startU, groups, port: e.port });
  return { rack: found.rack.id, ...at };
}

function psuPosition(r) {
  const found = locatePlacement(r.placementId);
  const c = found && componentOf(found.p);
  if (!c) return null;
  const kinds = psuKinds(c);
  const index = r.kind === 'c13' ? r.index - 1 : c.psus + r.index - 1;
  if (!(r.index >= 1) || index >= kinds.length) return null;
  const at = Geometry.psuPoint({ heightU: c.heightU, startU: found.p.startU, total: kinds.length, index });
  return { rack: found.rack.id, ...at };
}

function outletPosition(r) {
  const found = locatePdu(r.pduId);
  if (!found || !(r.index >= 1)) return null;
  const { rack, d } = found;
  const outlets = pduOutlets(d).length;
  if (r.index > outlets) return null;
  const at = Geometry.outletPoint({
    rackHeightU: rack.heightU, side: d.side, slot: pdusOn(rack, d.side).indexOf(d),
    outlets, hideNumbers: !!d.hideNumbers, index: r.index - 1,
  });
  return { rack: rack.id, ...at };
}

// findCable looks up a network link or power cord by ID: { link } or { cord },
// with its two ends, each { name, at }: at is a position in mm, or null for an
// end outside the plan (or one that can't be placed).
function findCable(id) {
  const link = app.state.links.find((l) => l.id === id);
  const cord = !link && app.state.powerLinks.find((w) => w.id === id);
  if (!link && !cord) return null;
  const ends = link
    ? [{ name: endName(link.a), at: isOutside(link.a) ? null : portPosition(link.a) },
      { name: endName(link.b), at: isOutside(link.b) ? null : portPosition(link.b) }]
    : [{ name: psuName(cord.psu), at: isOutside(cord.psu) ? null : psuPosition(cord.psu) },
      { name: outletName(cord.outlet), at: isOutside(cord.outlet) ? null : outletPosition(cord.outlet) }];
  return { link, cord, ends };
}

// cableInfo describes a network link or power cord by ID: what it joins, its
// type, and its length. An end outside the plan can't be placed, so the cable
// is measured to the overhead tray above the rack at the other end.
function cableInfo(id) {
  const found = findCable(id);
  if (!found) return null;
  const { link, cord, ends } = found;
  const spec = link && !isOutside(link.a) ? endSpec(link.a) : link && endSpec(link.b);
  const type = link
    ? `Network cable${spec ? ` (${portKind(spec) || 'ethernet'})` : ''}`
    : `Power cord (${(cord.psu.kind ?? outletKind(cord.outlet) ?? '').toUpperCase()})`;
  const lay = geometryLayout();
  const [a, b] = ends.map((e) => e.at);
  let length = null;
  let partial = false;
  if (a || b) {
    const known = a ?? b;
    const other = a && b ? b : { rack: known.rack, x: known.x, y: lay.tray() };
    partial = !(a && b);
    const route = (link ?? cord).route ?? null;
    length = Geometry.formatLength(Geometry.cableLength(a ?? other, a ? other : known, route, lay, cableSettings().slackMm));
  }
  return { ends, type, length, partial, manual: !!(link ?? cord).route };
}

// The rack nearest a point on the floor, to anchor a waypoint to.
function nearestRack(lay, floorX) {
  let best = null;
  for (const r of app.state.racks) {
    const d = Math.abs(floorX - (lay.rackX(r.id) + Geometry.RACK_W_MM / 2));
    if (!best || d < best.d) best = { id: r.id, d };
  }
  return best?.id;
}

// seedRoute is the route a cable starts with when it's switched to manual: the
// bends of its automatic path, so nothing moves until it's edited.
function seedRoute(id) {
  const { ends } = findCable(id);
  const [a, b] = ends.map((e) => e.at);
  if (!a || !b) return { points: [] };
  const lay = geometryLayout();
  const path = Geometry.autoRoute(a, b, lay);
  return { points: path.slice(1, -1).map((p) => Geometry.fromFloor(p, nearestRack(lay, p.x), lay)) };
}

// setCableRoute switches a cable between automatic (manual = false) and manual routing.
function setCableRoute(id, manual) {
  const route = manual ? seedRoute(id) : null;
  update((s) => {
    const item = s.links.find((l) => l.id === id) ?? s.powerLinks.find((w) => w.id === id);
    if (!item) return;
    if (route) item.route = route;
    else delete item.route;
  });
  toast(manual ? 'Cable is now routed by hand.' : 'Cable is now routed automatically.');
}

let cableTip = null;

function showCableTip(id, e) {
  hideCableTip();
  const info = cableInfo(id);
  if (!info) return;
  const row = (label, text) => el('div', { class: 'cable-tip-row' }, el('span', { class: 'cable-tip-end' }, label), text);
  cableTip = el('div', { class: 'cable-tip', role: 'tooltip' },
    el('div', { class: 'cable-tip-type' }, info.type),
    row('A', info.ends[0].name),
    row('B', info.ends[1].name),
    el('div', { class: 'cable-tip-length' },
      info.length ? `${info.length.text}${info.partial ? ' (to the top of the rack; the outside end isn\u2019t measured)' : ''}` : 'Length unknown',
      el('span', { class: 'cable-tip-mode' }, info.manual ? 'manual route · click to edit its points · right-click for options' : 'automatic route · click or right-click for options')),
  );
  document.body.append(cableTip);
  moveCableTip(e);
}

function moveCableTip(e) {
  if (!cableTip) return;
  const box = e.currentTarget?.getBoundingClientRect?.();
  const x = e.clientX || (box ? box.left + box.width / 2 : 0);
  const y = e.clientY || (box ? box.bottom : 0);
  const w = cableTip.offsetWidth;
  const h = cableTip.offsetHeight;
  cableTip.style.left = `${Math.max(8, Math.min(x + 14, window.innerWidth - w - 8))}px`;
  cableTip.style.top = `${y + 18 + h > window.innerHeight ? Math.max(8, y - h - 14) : y + 18}px`;
}

function hideCableTip() {
  cableTip?.remove();
  cableTip = null;
}

// Network cables are all one neutral color; only power cords are colored (by their PDU).
const NETWORK_CABLE_COLOR = '#e2e8f0';

// ---- PDUs ----
// Vertical (0U) power strips on either side of a rack, as seen from the rear:
// { id, side: 'left' | 'right', label?, color?, c13, c19, outlets? }. Within a
// side, PDUs are listed from the rack outward. outlets, when set, is a custom
// top-to-bottom order of 'c13' and 'c19'; otherwise the C19s come first.

const maxPdusPerSide = () => limit('maxPdusPerSide', 3);
const pdusOn = (rack, side) => rack.pdus.filter((d) => d.side === side);
const sideName = (side) => (side === 'left' ? 'Left' : 'Right');

function pduName(rack, d) {
  if (d.label) return d.label;
  return `${sideName(d.side)} PDU ${pdusOn(rack, d.side).indexOf(d) + 1}`;
}

const DEFAULT_PDU_COLOR = '#23272e'; // matches --pdu-body in style.css (light theme)

const defaultOutlets = (c13, c19) => [...Array(c19).fill('c19'), ...Array(c13).fill('c13')];

// pduOutlets returns a PDU's outlets from top to bottom.
function pduOutlets(d) {
  const o = d.outlets;
  const fits = Array.isArray(o)
    && o.filter((k) => k === 'c13').length === d.c13 && o.filter((k) => k === 'c19').length === d.c19
    && o.length === d.c13 + d.c19;
  return fits ? o : defaultOutlets(d.c13, d.c19);
}

// fitOutlets keeps a custom order through a change of counts: outlets beyond
// the new counts go from the bottom, and new ones are added at the bottom.
function fitOutlets(order, c13, c19) {
  const want = { c13, c19 };
  const have = { c13: 0, c19: 0 };
  const out = order.filter((k) => have[k] < want[k] && ++have[k]);
  for (const k of ['c19', 'c13']) while (have[k]++ < want[k]) out.push(k);
  return out;
}

// outletNumber is the number an outlet at position index (from 1, counting
// from the top) goes by: the same, or counted from the bottom if the PDU
// numbers its outlets descending.
function outletNumber(d, index) {
  return d?.numbering === 'descending' ? d.c13 + d.c19 - index + 1 : index;
}

function pduSpec(d) {
  return [d.c13 && `${d.c13} × C13`, d.c19 && `${d.c19} × C19`].filter(Boolean).join(' · ');
}

// nextRackName suggests "Rack A" through "Rack Z", then "Rack 27" and up.
function nextRackName() {
  const taken = new Set(app.state.racks.map((r) => r.name));
  for (let i = 0; ; i++) {
    const name = i < 26 ? `Rack ${String.fromCharCode(65 + i)}` : `Rack ${i + 1}`;
    if (!taken.has(name)) return name;
  }
}

// uniqueRackName returns name, or "name (2)", "name (3)", … if it's taken.
function uniqueRackName(name) {
  const taken = new Set(app.state.racks.map((r) => r.name));
  if (!taken.has(name)) return name;
  for (let n = 2; ; n++) {
    if (!taken.has(`${name} (${n})`)) return `${name} (${n})`;
  }
}

// copyRack gives a rack (and every placement and PDU in it) fresh IDs. Of
// links and power cords, it copies those with both ends in the rack, onto the
// new IDs.
function copyRack(rack, name = rack.name, links = [], cords = []) {
  const ids = new Map(rack.placements.map((p) => [p.id, newId('p')]));
  const pduIds = new Map((rack.pdus ?? []).map((d) => [d.id, newId('d')]));
  const newRackId = newId('r');
  const reroute = (item) => (item.route ? { route: { points: item.route.points.map((p) => ({ ...p, rack: newRackId })) } } : {});
  const remap = (e) => (isOutside(e) ? { ...e } : { placementId: ids.get(e.placementId), port: e.port });
  const inRack = (e) => isOutside(e) || ids.has(e.placementId);
  return {
    rack: {
      id: newRackId,
      name,
      heightU: rack.heightU,
      placements: rack.placements.map((p) => ({ ...p, id: ids.get(p.id) })),
      pdus: (rack.pdus ?? []).map((d) => ({ ...d, id: pduIds.get(d.id) })),
    },
    links: links
      .filter((l) => inRack(l.a) && inRack(l.b))
      .map((l) => ({ id: newId('l'), a: remap(l.a), b: remap(l.b), ...reroute(l) })),
    powerLinks: cords
      .filter((w) => inRack(w.psu) && (isOutside(w.outlet) || pduIds.has(w.outlet.pduId)))
      .map((w) => ({
        id: newId('w'),
        psu: isOutside(w.psu) ? { ...w.psu } : { ...w.psu, placementId: ids.get(w.psu.placementId) },
        outlet: isOutside(w.outlet) ? { ...w.outlet } : { ...w.outlet, pduId: pduIds.get(w.outlet.pduId) },
        ...reroute(w),
      })),
  };
}

// ---- Cable lengths dialog ----
// Settings (slack per end, gap between racks) and a summary of the cable to buy.

// cableRows lists every cable with its type, ends and rounded length.
function cableRows() {
  const ids = [...app.state.links, ...app.state.powerLinks].map((c) => c.id);
  return ids.map((id) => {
    const info = cableInfo(id);
    return {
      id,
      type: info.type,
      from: info.ends[0].name,
      to: info.ends[1].name,
      routing: info.manual ? 'manual' : 'automatic',
      length: info.length,
      partial: info.partial,
    };
  });
}

// summarizeCables groups cables of one type and length, longest last, with totals.
function summarizeCables(rows) {
  const groups = new Map();
  let m = 0;
  let ft = 0;
  for (const r of rows) {
    if (!r.length) continue;
    const key = `${r.type}|${r.length.m}|${r.length.ft}`;
    const g = groups.get(key) ?? { type: r.type, length: r.length, count: 0 };
    g.count++;
    groups.set(key, g);
    m += r.length.m;
    ft += r.length.ft;
  }
  const list = [...groups.values()].sort((a, b) => a.type.localeCompare(b.type) || a.length.m - b.length.m);
  return { groups: list, count: list.reduce((n, g) => n + g.count, 0), totalM: m, totalFt: ft };
}

const csvCell = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replaceAll('"', '""')}"` : String(v));

function cablesCsv(rows) {
  const head = ['Cable', 'Type', 'From', 'To', 'Routing', 'Length (m)', 'Length (ft)', 'Note'];
  const lines = rows.map((r) => [
    r.id, r.type, r.from, r.to, r.routing, r.length?.m ?? '', r.length?.ft ?? '',
    r.partial ? 'one end is outside the plan: measured to the top of the rack' : '',
  ]);
  return `${[head, ...lines].map((l) => l.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

function renderCablesDialog() {
  const { slackMm, rackGapMm } = cableSettings();
  const active = document.activeElement;
  if (active?.id !== 'cables-slack') $('#cables-slack').value = slackMm;
  if (active?.id !== 'cables-gap') $('#cables-gap').value = rackGapMm;
  const rows = cableRows();
  const sum = summarizeCables(rows);
  $('#cables-empty').hidden = rows.length > 0;
  $('#cables-table').hidden = rows.length === 0;
  $('#cables-csv').disabled = rows.length === 0;
  $('#cables-body').replaceChildren(
    ...sum.groups.map((g) => el('tr', {}, el('td', {}, g.type), el('td', {}, g.length.text), el('td', { class: 'num' }, String(g.count)))),
  );
  $('#cables-total').textContent = `${plural(sum.count, 'cable')} · ${sum.totalM} m / ${sum.totalFt} ft in total`;
}

function openCablesDialog() {
  showFormError('#cables-error', '');
  renderCablesDialog();
  $('#cables-dialog').showModal();
}

function onCableSetting(input, key, max, label) {
  const value = Number(input.value);
  if (input.value.trim() === '' || !Number.isInteger(value) || value < 0 || value > max) {
    showFormError('#cables-error', `${label} must be a whole number of millimetres from 0 to ${max.toLocaleString()}.`);
    return;
  }
  showFormError('#cables-error', '');
  if (value === cableSettings()[key]) return;
  update((s) => {
    s.settings = { ...sanitizeSettings(s.settings), [key]: value };
  });
}

// ---- Power settings dialog ----
// Voltage, phase, power factor, the usable share of a rating, PDU defaults and
// the derating table behind the typical-watts estimate. Changes apply as you type.

const powerSettings = () => sanitizeSettings(app.state.settings).power;
const POWER_FIELDS = [
  // [input id, setting key, scale: how the form shows it relative to the stored number]
  ['pw-voltage', 'voltageV', 1], ['pw-pf', 'pf', 1], ['pw-usable', 'usableFraction', 100], ['pw-guideline', 'normalFeedGuideline', 100],
  ['pw-pdu', 'defaultPduRatingA', 1], ['pw-eta', 'poeEta', 1], ['pw-poe-share', 'poeUnknownFraction', 100],
];

function renderPowerDialog() {
  const p = powerSettings();
  const active = document.activeElement?.id;
  for (const [id, key, scale] of POWER_FIELDS) {
    if (active !== id) $(`#${id}`).value = Math.round(p[key] * scale * 1000) / 1000;
  }
  if (active !== 'pw-phase') $('#pw-phase').value = p.phase;
  const label = (cls) => app.meta.power?.classes?.find((c) => c.id === cls)?.label ?? cls;
  const entries = Object.entries(p.factors);
  const body = $('#pw-factors');
  if (body.children.length !== entries.length) {
    body.replaceChildren(...entries.map(([cls]) => {
      const locked = cls === 'passive';
      const input = (field, extra) => el('input', {
        class: 'input', disabled: locked, 'aria-label': `${label(cls)} ${field}`,
        'data-class': cls, 'data-field': field, id: `pwf-${cls}-${field}`, ...extra,
      });
      const number = { type: 'number', min: '0', max: '1.5', step: '0.01' };
      return el('tr', {},
        el('td', {}, label(cls)),
        el('td', {}, input('kNp', number)),
        el('td', {}, input('kMax', number)),
        el('td', {}, input('source', { type: 'text', maxlength: '200' })));
    }));
  }
  // Update the values in place, so a field being typed in keeps its cursor.
  for (const [cls, f] of entries) {
    for (const field of ['kNp', 'kMax', 'source']) {
      const input = $(`#pwf-${cls}-${field}`);
      if (input && document.activeElement !== input) input.value = f[field] ?? '';
    }
  }
}

function openPowerDialog() {
  showFormError('#pw-error', '');
  renderPowerDialog();
  $('#power-dialog').showModal();
}

// onPowerSetting applies a change made in the dialog if the result is valid, and says what's wrong if not.
function onPowerSetting(change) {
  const candidate = structuredClone(powerSettings());
  change(candidate);
  const problem = Power.settingsProblem(candidate);
  showFormError('#pw-error', problem ?? '');
  if (problem || JSON.stringify(candidate) === JSON.stringify(powerSettings())) return;
  update((s) => {
    s.settings = { ...sanitizeSettings(s.settings), power: candidate };
  });
}

function onPowerField(e) {
  const input = e.target;
  const value = input.type === 'number' ? Number(input.value) : input.value;
  if (input.type === 'number' && input.value.trim() === '') {
    showFormError('#pw-error', 'Enter a number.');
    return;
  }
  const field = POWER_FIELDS.find(([id]) => id === input.id);
  if (field) {
    onPowerSetting((p) => { p[field[1]] = value / field[2]; });
  } else if (input.id === 'pw-phase') {
    onPowerSetting((p) => { p.phase = input.value; });
  } else if (input.dataset.class) {
    onPowerSetting((p) => {
      p.factors[input.dataset.class][input.dataset.field] = input.dataset.field === 'source' ? input.value : value;
    });
  }
}

function resetPowerSettings() {
  update((s) => {
    s.settings = { ...sanitizeSettings(s.settings), power: Power.sanitizeSettings(null) };
  });
  showFormError('#pw-error', '');
  toast('Power settings reset to the defaults.');
}

// ---- Power estimate fields of the component dialog ----
// What the form shows: the wattage, how to read it, and a live W_max / W_typ.
// Only what differs from the defaults is stored (see Power.compactSpec).

const powerChoices = () => app.meta.power ?? { classes: [], types: [], sources: [] };

function fillOptions(select, options) {
  select.replaceChildren(...options.map((o) => el('option', { value: o.id }, o.label)));
}

function fillPowerForm(c) {
  const p = c.power ?? {};
  const choices = powerChoices();
  fillOptions($('#comp-ptype'), choices.types);
  fillOptions($('#comp-pclass'), choices.classes);
  fillOptions($('#comp-psource'), choices.sources);
  componentForm.classTouched = !!p.class;
  $('#comp-ptype').value = p.type ?? 'nameplate';
  $('#comp-pclass').value = p.class ?? Power.defaultClass(c.category);
  $('#comp-ptypical').value = p.typicalW ?? '';
  $('#comp-psource').value = p.typicalSource ?? 'datasheet';
  $('#comp-ppf').value = p.pf ?? '';
  $('#comp-poe-budget').value = p.poe?.budgetW ?? '';
  $('#comp-poe-expected').value = p.poe?.expectedPdW ?? '';
  $('#comp-poe-basemax').value = p.poe?.baseMaxW ?? '';
  $('#comp-poe-basetyp').value = p.poe?.baseTypW ?? '';
  // Open the section when the component already has details worth seeing.
  $('#comp-power-details').open = !!c.power;
  syncPowerForm();
}

const powerFormLocked = () => $('#comp-pclass').value === 'passive';

const optionalNumber = (selector) => {
  const raw = $(selector).value.trim();
  return raw === '' ? undefined : Number(raw);
};

// readPowerSpec reads the power fields as typed, with nothing dropped, so they can be checked.
function readPowerSpec() {
  const poeOn = $('#comp-pclass').value === 'poe-switch' && $('#comp-poe-budget').value.trim() !== '';
  const spec = {
    class: $('#comp-pclass').value,
    type: $('#comp-ptype').value,
    typicalW: optionalNumber('#comp-ptypical'),
    typicalSource: $('#comp-psource').value,
    pf: optionalNumber('#comp-ppf'),
    poe: poeOn ? {
      budgetW: Number($('#comp-poe-budget').value),
      baseMaxW: optionalNumber('#comp-poe-basemax'),
      baseTypW: optionalNumber('#comp-poe-basetyp'),
      expectedPdW: optionalNumber('#comp-poe-expected'),
    } : undefined,
  };
  for (const key of Object.keys(spec)) if (spec[key] === undefined) delete spec[key];
  if (spec.poe) for (const key of Object.keys(spec.poe)) if (spec.poe[key] === undefined) delete spec.poe[key];
  return spec;
}

// readPowerForm returns the power object to store, or null when everything is at its default.
function readPowerForm() {
  return Power.compactSpec(readPowerSpec(), {
    category: $('#comp-category').value,
    psus: Number($('#comp-psus').value) || 0,
    psusC19: Number($('#comp-psus-c19').value) || 0,
  });
}

// syncPowerForm keeps the form consistent: the class and PSU mode follow the
// category and PSU count until they're chosen by hand, PoE fields show for PoE
// switches, passive gear is locked at 0 W, and the result line is current.
function syncPowerForm() {
  if (!componentForm.classTouched) $('#comp-pclass').value = Power.defaultClass($('#comp-category').value);
  const passive = powerFormLocked();
  $('#comp-poe').hidden = $('#comp-pclass').value !== 'poe-switch';
  for (const id of ['comp-ptype', 'comp-ptypical', 'comp-psource', 'comp-ppf', 'comp-power']) $(`#${id}`).disabled = passive;
  if (passive) $('#comp-power').value = 0;
  updatePowerResult();
}

function updatePowerResult() {
  const c = readComponentFormSafe();
  const result = Power.deviceWatts(Power.deviceFromComponent(c), powerSettings());
  const text = Power.describeResult(result);
  $('#comp-power-summary').textContent = `· ${text}`;
  $('#comp-power-result').textContent = [text, ...result.assumptions.map((a) => `Assumption: ${a}.`)].join(' ');
}

// The same as the power part of readComponentForm, but never throws on half-typed input.
function readComponentFormSafe() {
  const n = (selector) => {
    const v = Number($(selector).value);
    return Number.isFinite(v) ? v : 0;
  };
  return {
    category: $('#comp-category').value,
    psus: n('#comp-psus'),
    psusC19: n('#comp-psus-c19'),
    powerW: powerFormLocked() ? 0 : n('#comp-power'),
    power: readPowerForm() ?? undefined,
  };
}

function onPowerFormInput(e) {
  if (e.target.id === 'comp-pclass') componentForm.classTouched = true;
  syncPowerForm();
}

// ---- Power for one placement ----

function fillPlacementPower(p, c) {
  fillOptions($('#placement-psource'), powerChoices().sources);
  $('#placement-ptypical').value = p.power?.typicalW ?? '';
  $('#placement-psource').value = p.power?.typicalSource ?? 'datasheet';
  const poe = Power.deviceFromComponent(c).poe;
  $('#placement-pd-field').hidden = !poe;
  $('#placement-ppd').value = p.power?.expectedPdW ?? '';
  $('#placement-power').open = !!p.power;
  $('#placement-power').hidden = (c.power?.class || Power.defaultClass(c.category)) === 'passive';
}

// readPlacementPower returns the override to store for the placement dialog, or null.
function readPlacementPower() {
  const typical = optionalNumber('#placement-ptypical');
  const pd = $('#placement-pd-field').hidden ? undefined : optionalNumber('#placement-ppd');
  const out = {};
  if (typical !== undefined) {
    out.typicalW = typical;
    out.typicalSource = $('#placement-psource').value;
  }
  if (pd !== undefined) out.expectedPdW = pd;
  return Object.keys(out).length ? out : null;
}

function placementPowerProblem(po) {
  const max = limit('maxPowerW', 100000);
  for (const [key, label] of [['typicalW', 'typical draw'], ['expectedPdW', 'expected PoE load']]) {
    if (po?.[key] !== undefined && !(Number.isFinite(po[key]) && po[key] >= 0 && po[key] <= max)) {
      return `The ${label} must be between 0 and ${max.toLocaleString()} W.`;
    }
  }
  return '';
}

function setPlacementPower(id, po) {
  const { p } = locatePlacement(id);
  if (JSON.stringify(p.power ?? null) === JSON.stringify(po)) return;
  update(() => {
    if (po) p.power = po;
    else delete p.power;
  });
}

// ---- Power report ----
// Per rack: totals, then each PDU's normal and failover load against its
// usable capacity, then every device with how sure its estimate is.

// powerPill is the rack's most serious PDU status, as a button that opens the report.
function powerPill(rack) {
  const pw = rackPower(rack);
  const status = Power.worstStatus(pw.pdus);
  if (!status) return null;
  const pct = Power.formatPct(Math.max(...pw.pdus.map((p) => p.failover.pctOfRating ?? 0)));
  return el('button', {
    type: 'button',
    class: `power-pill status-${status}`,
    title: 'Open the power report',
    onclick: () => openPowerReport(rack.id),
  }, el('span', { class: 'dot', 'aria-hidden': 'true' }), ` ${Power.statusLabel(status)} · ${pct} on failover`);
}

let powerReportRackId = null;

function openPowerReport(rackId) {
  powerReportRackId = rackId;
  renderPowerReport();
  $('#power-report').showModal();
}

function renderPowerReport() {
  const rack = rackById(powerReportRackId);
  if (!rack) {
    $('#power-report').close();
    return;
  }
  const pw = rackPower(rack);
  const p = powerSettings();
  $('#pr-title').textContent = `Power: ${rack.name}`;
  const phase = p.phase === 'single' ? 'single-phase' : p.phase === 'three-wye' ? 'three-phase (wye)' : 'three-phase (delta)';
  $('#pr-basis').textContent = `Amps at ${p.voltageV} V ${phase}, power factor ${p.pf}. Usable capacity is ${Math.round(p.usableFraction * 100)}% of a PDU's rating unless set otherwise.`;
  const row = (label, value, note) => el('div', { class: 'pr-row' }, el('dt', {}, label), el('dd', {}, value, note && el('span', { class: 'pr-note' }, ` ${note}`)));
  const legacy = Power.legacyNote(pw);
  $('#pr-summary').replaceChildren(
    row('W_max (worst case)', `${Power.formatW(pw.totals.wMax)} · ${Power.formatAmps(pw.totals.aMax)}`, legacy ? `(${legacy})` : ''),
    row('W_typ (estimate)', `${Power.formatW(pw.totals.wTyp)} · ${Power.formatAmps(pw.totals.aTyp)}`),
    row('Entered wattages', Power.formatW(pw.totals.legacyW), 'the sum as entered, before the estimates'),
  );

  const pduName2 = (id) => {
    const d = rack.pdus.find((x) => x.id === id);
    return d ? pduName(rack, d) : id;
  };
  const pills = (status) => el('span', { class: `power-pill status-${status}` }, el('span', { class: 'dot', 'aria-hidden': 'true' }), ` ${Power.statusLabel(status)}`);
  $('#pr-pdus-empty').hidden = pw.pdus.length > 0;
  $('#pr-pdus').hidden = pw.pdus.length === 0;
  $('#pr-pdu-body').replaceChildren(...pw.pdus.map((d) => el('tr', {},
    el('td', {}, pduName2(d.id)),
    el('td', {}, d.feed ?? '–'),
    el('td', { class: 'num' }, `${d.ratingA} A`, el('span', { class: 'pr-note' }, ` (${Power.formatAmps(d.usableA)} usable)`)),
    el('td', { class: 'num' }, `${Power.formatAmps(d.normal.aMax)} · ${Power.formatPct(d.normal.pctOfRating)}`,
      d.normalGuidelineExceeded && el('span', { class: 'stat-warn' }, ` over ${Math.round(p.normalFeedGuideline * 100)}%`)),
    el('td', { class: 'num' }, `${Power.formatAmps(d.failover.aMax)} · ${Power.formatPct(d.failover.pctOfRating)}`,
      el('span', { class: 'pr-note' }, ` ${Power.scenarioLabel(d.failover.scenario)}; typ ${Power.formatAmps(d.failover.aTyp)}`)),
    el('td', {}, pills(d.status)))));

  $('#pr-warnings').replaceChildren(...pw.warnings.map((w) => el('li', {}, w)));
  $('#pr-warnings').hidden = pw.warnings.length === 0;
  const names = new Map(rack.placements.map((pl) => [pl.id, placementName(pl)]));
  $('#pr-devices').hidden = pw.devices.length === 0;
  $('#pr-device-body').replaceChildren(...pw.devices.map((d) => el('tr', {},
    el('td', {}, names.get(d.id) ?? d.id),
    el('td', { class: 'num' }, Power.formatW(d.wMax)),
    el('td', { class: 'num' }, Power.formatW(d.wTyp)),
    el('td', {}, Power.CONFIDENCE_LABELS[d.confidence] ?? d.confidence),
    el('td', { class: 'pr-note' }, d.assumptions.join('; ')))));
}

// Free ports, PSUs and outlets (linked ones show their cable's menu instead).
// They start, or finish, the same click-to-connect flow as a left-click.

function portMenu(button) {
  const key = button.dataset.end;
  const end = { placementId: key.slice(0, key.lastIndexOf('#')), port: Number(key.slice(key.lastIndexOf('#') + 1)) };
  const { p } = locatePlacement(end.placementId);
  const c = componentOf(p);
  const pick = !linking
    ? { label: 'Link to another port\u2026', detail: 'Then click the other end', run: () => onPortClick(end) }
    : sameEnd(linking, end)
      ? { label: 'Cancel linking', run: () => onPortClick(end) }
      : { label: 'Link here', detail: `from ${endName(linking)}`, run: () => onPortClick(end) };
  return {
    title: `${placementName(p)} ${portName(c, end.port)}`,
    detail: portKind(portSpecs(c)[end.port] ?? {}) || 'Free',
    entries: [pick, 'sep', { label: 'Edit unit and connections\u2026', run: () => openPlacementDialog(end.placementId) }],
  };
}

function psuMenu(button) {
  const [placementId, kind, index] = button.dataset.psu.split('#');
  const ref = { placementId, kind, index: Number(index) };
  const { p } = locatePlacement(placementId);
  const same = powering?.psu && psuKey(powering.psu) === psuKey(ref);
  const pick = powering?.outlet
    ? { label: 'Plug in here', detail: `into ${outletName(powering.outlet)}`, run: () => onPsuClick(ref) }
    : same
      ? { label: 'Cancel plugging in', run: () => onPsuClick(ref) }
      : { label: 'Plug into an outlet\u2026', detail: 'Then click an outlet of the same type', run: () => onPsuClick(ref) };
  return {
    title: `${placementName(p)} ${kind.toUpperCase()} PSU ${ref.index}`,
    detail: 'Unplugged',
    entries: [pick, 'sep', { label: 'Edit unit and connections\u2026', run: () => openPlacementDialog(placementId) }],
  };
}

function outletMenu(button) {
  const pdu = button.closest('.pdu[data-pdu-id]');
  const rack = rackById(pdu.dataset.rackId);
  const d = rack.pdus.find((x) => x.id === pdu.dataset.pduId);
  const index = Number(button.dataset.outlet.slice(button.dataset.outlet.lastIndexOf('#') + 1));
  const ref = { pduId: d.id, index };
  const same = powering?.outlet && outletKey(powering.outlet) === outletKey(ref);
  const pick = powering?.psu
    ? { label: 'Plug in here', detail: `${psuName(powering.psu)}`, run: () => onOutletClick(ref) }
    : same
      ? { label: 'Cancel plugging in', run: () => onOutletClick(ref) }
      : { label: 'Plug in a PSU\u2026', detail: 'Then click a PSU of the same type', run: () => onOutletClick(ref) };
  return {
    title: `${pduName(rack, d)} outlet ${outletNumber(d, index)}`,
    detail: `${(button.dataset.kind ?? '').toUpperCase()} \u00b7 free`,
    entries: [pick, 'sep', { label: 'Edit PDU\u2026', run: () => openPduDialog(rack.id, d.id) }],
  };
}

function libraryMenu(componentId) {
  const c = findComponent(componentId);
  const placed = placementsOf(componentId).length;
  const readOnly = isBuiltin(c) ? 'Built-in components are read-only.' : '';
  return {
    title: c.name,
    detail: `${specLine(c)}${placed ? ` \u00b7 ${placed} placed` : ''}`,
    entries: [
      { label: 'Edit\u2026', disabled: readOnly, run: () => openComponentDialog('edit', c) },
      { label: 'Duplicate\u2026', detail: 'Make an editable copy', run: () => openComponentDialog('duplicate', c) },
      'sep',
      { label: 'Delete\u2026', danger: true, disabled: readOnly, run: () => deleteComponent(componentId) },
    ],
  };
}

function canvasMenu() {
  const rear = isRear();
  return {
    title: 'Rack Planner',
    detail: plural(app.state.racks.length, 'rack'),
    entries: [
      { label: 'Create rack\u2026', disabled: atRackLimit() ? `A session can have up to ${maxRacks()} racks.` : '', run: () => openRackDialog() },
      { label: 'Create component\u2026', run: () => openComponentDialog('create') },
      'sep',
      hasRacks() && { label: rear ? 'Show front view' : 'Show rear view', run: () => setView({ side: rear ? 'front' : 'rear' }) },
      hasRacks() && 'sep',
      { label: 'Undo', disabled: canUndo() ? '' : 'Nothing to undo.', run: undo },
      { label: 'Redo', disabled: undoHistory.redo.length ? '' : 'Nothing to redo.', run: redo },
      'sep',
      { label: 'Cable Lengths\u2026', run: openCablesDialog },
      { label: 'Power Settings\u2026', run: openPowerDialog },
    ],
  };
}

// ---- Quick actions (used by the right-click menus) ----
// Each is one update() with a toast, so it is one undo step with a readable name.

// duplicateProblem says why a unit can't be duplicated, or ''.
function duplicateProblem(id) {
  const { rack, p } = locatePlacement(id);
  const h = heightOf(p);
  return validStarts(rack, h).length ? '' : `No free U for a ${h}U unit in ${rack.name}.`;
}

// duplicatePlacement adds another unit of the same component in the free spot
// nearest the original, with its label counted up and its power override, but
// none of its cables.
function duplicatePlacement(id) {
  const { rack, p } = locatePlacement(id);
  const startU = Menu.nearestStart(validStarts(rack, heightOf(p)), p.startU);
  if (startU === null) return;
  const label = Menu.copyLabel(p.label, limit('maxLabelLen', 64));
  const copy = {
    id: newId('p'), componentId: p.componentId, startU,
    ...(label && { label }), ...(p.power && { power: structuredClone(p.power) }),
  };
  update(() => {
    rack.placements.push(copy);
  });
  toast(`Duplicated ${placementName(p)} at ${where(rack, startU, startU + heightOf(p) - 1)}.`);
}

// nudgeProblem says why a unit can't move one U up (delta 1) or down (-1), or ''.
function nudgeProblem(id, delta) {
  const { rack, p } = locatePlacement(id);
  const to = p.startU + delta;
  if (to < 1) return 'Already at the bottom of the rack.';
  if (to + heightOf(p) - 1 > rack.heightU) return 'Already at the top of the rack.';
  return fitProblem(rack, heightOf(p), to, p.id);
}

function nudgePlacement(id, delta) {
  const { rack, p } = locatePlacement(id);
  if (!nudgeProblem(id, delta)) movePlacement(id, rack.id, p.startU + delta);
}

// setPduFeed puts a PDU on feed 'A' or 'B', or on none ('').
function setPduFeed(rackId, pduId, feed) {
  const rack = rackById(rackId);
  const d = rack.pdus.find((x) => x.id === pduId);
  update(() => {
    if (feed) d.feed = feed;
    else delete d.feed;
  });
  toast(feed ? `${pduName(rack, d)} is now on feed ${feed}.` : `${pduName(rack, d)} is no longer on a feed.`);
}

function removeLinksOf(placementId) {
  const { p } = locatePlacement(placementId);
  const n = linksOf(new Set([placementId])).length;
  update((s) => {
    s.links = s.links.filter((l) => l.a.placementId !== placementId && l.b.placementId !== placementId);
  });
  toast(`Removed ${plural(n, 'network link')} from ${placementName(p)}.`);
}

// unplugCordsOf unplugs every power cord of a unit (its PSUs) or of a PDU (its outlets); ids holds that one ID.
function unplugCordsOf(ids, name) {
  const n = cordsOf(ids).length;
  update((s) => {
    s.powerLinks = s.powerLinks.filter((w) => !ids.has(w.psu.placementId) && !ids.has(w.outlet.pduId));
  });
  toast(`Unplugged ${plural(n, 'power cord')} from ${name}.`);
}

// ---- DOM helpers ----

const $ = (selector) => document.querySelector(selector);

// el builds an element. Strings among children become text nodes, never HTML.
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue;
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key === 'style') {
      for (const [prop, v] of Object.entries(value)) {
        if (prop.startsWith('--')) node.style.setProperty(prop, v);
        else node.style[prop] = v;
      }
    } else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.flat().filter((c) => c != null && c !== false));
  return node;
}

function icon(id) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#${id}`);
  svg.append(use);
  return svg;
}

function iconButton(iconId, label, onclick, { extraClass = '', disabled = false } = {}) {
  return el('button', { type: 'button', class: `icon-btn ${extraClass}`, 'aria-label': label, title: label, disabled, onclick },
    icon(iconId));
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function newId(prefix) {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return `${prefix}_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function showFormError(selector, message) {
  const node = $(selector);
  node.textContent = message;
  node.hidden = !message;
}

// ---- Network ports ----
// A component's ports come in groups: { count, role: 'downlink' | 'uplink' | 'oob',
// oob?: 'idrac' | 'ilo' | 'bmc' | 'mgmt' | 'serial', speed?, medium?: 'copper' | 'fiber' }.
// Ports are numbered from 1 through the groups in order; nics is their total.

// portGroups returns a component's port groups. Components saved before port
// groups only have a count, of downlinks.
function portGroups(c) {
  if (c.ports?.length) return c.ports;
  return c.nics > 0 ? [{ count: c.nics, role: 'downlink' }] : [];
}

// portSpecs lists the port group of each port, indexed by port number, with
// n, the port's number within its group.
function portSpecs(c) {
  const specs = [null];
  for (const g of portGroups(c)) {
    for (let n = 1; n <= g.count; n++) specs.push({ ...g, n });
  }
  return specs;
}

// optionLabel finds the label of a port field's value, e.g. '1G' -> '1 GbE'.
const optionLabel = (field, id) => app.meta.ports?.[field]?.find((o) => o.id === id)?.label ?? id;

// portName names a port: "port 3" for data ports, "iLO" or "Serial console 2" for out-of-band ones.
function portName(c, port) {
  const g = portSpecs(c)[port];
  if (g?.role !== 'oob') return `port ${port}`;
  return `${optionLabel('oob', g.oob)}${g.count > 1 ? ` ${g.n}` : ''}`;
}

// portKind describes a port group beyond what portName says, e.g. "1 GbE
// copper downlink", or for an out-of-band port just "100 Mb/s copper".
function portKind(g) {
  const phys = [g.speed && optionLabel('speeds', g.speed), g.medium && optionLabel('media', g.medium).toLowerCase()]
    .filter(Boolean).join(' ');
  return g.role === 'oob' ? phys : [phys, g.role].filter(Boolean).join(' ');
}

// A component's PSUs: psus plug into C13 outlets, psusC19 need C19 outlets.
// Components saved before C19 PSUs existed have no psusC19.
const c19Psus = (c) => Math.max(0, c.psusC19 ?? 0);
const psuKinds = (c) => [...Array(Math.max(0, c.psus)).fill('c13'), ...Array(c19Psus(c)).fill('c19')];

function psuSpec(c) {
  if (!c19Psus(c)) return `${c.psus} PSU`;
  return c.psus ? `${c.psus} C13 + ${c19Psus(c)} C19 PSU` : `${c19Psus(c)} C19 PSU`;
}

function specLine(c) {
  const r = Power.deviceWatts(Power.deviceFromComponent(c), powerSettings());
  const watts = r.confidence === 'n/a' ? '0 W' : `${Power.formatW(r.wMax)} max · ${Power.formatW(r.wTyp)} typ`;
  return `${c.heightU}U · ${plural(c.nics, 'port')} · ${psuSpec(c)} · ${watts}`;
}

// psuIcons draws up to rows PSUs, C13s then C19s, and "+N" for the rest.
function psuIcons(c, rows) {
  const kinds = psuKinds(c);
  return [
    kinds.length > 0 && el('div', { class: 'psus', 'aria-hidden': 'true' },
      kinds.slice(0, rows).map((k) => el('i', { class: `psu ${k}` }))),
    kinds.length > rows && el('span', { class: 'more', 'aria-hidden': 'true' }, `+${kinds.length - rows}`),
  ];
}

// inkFor picks black or white text, whichever contrasts more with the hex color.
function inkFor(hex) {
  const rgb = hexRgb(hex);
  if (!rgb) return '#ffffff';
  const lum = luminance(rgb);
  return (lum + 0.05) / 0.05 > 1.05 / (lum + 0.05) ? '#111827' : '#ffffff';
}

function hexRgb(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(hex ?? '');
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [n >> 16, (n >> 8) & 255, n & 255];
}

// luminance is a color's relative luminance, from 0 (black) to 1 (white).
function luminance(rgb) {
  const [r, g, b] = rgb.map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// MIN_CABLE_LUMINANCE keeps cables clear of the dark rack (about 4:1 against it).
const MIN_CABLE_LUMINANCE = 0.25;

// cableTone mixes a color toward white, a step at a time, until it's light
// enough to see as a cable on the dark rack, keeping its hue.
function cableTone(hex) {
  const rgb = hexRgb(hex);
  if (!rgb) return hex;
  for (let t = 0; t <= 1; t += 0.05) {
    const mixed = rgb.map((v) => Math.round(v + (255 - v) * t));
    if (luminance(mixed) >= MIN_CABLE_LUMINANCE) return `#${mixed.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
  }
  return '#ffffff';
}

function scrollRackIntoView(id) {
  document.querySelector(`.rack-wrap[data-rack-id="${CSS.escape(id)}"]`)
    ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

// ---- Rendering ----

function render() {
  powerCache = new Map();
  hideCableTip();
  closeContextMenu();
  if ($('#cables-dialog')?.open) renderCablesDialog();
  if ($('#power-dialog')?.open) renderPowerDialog();
  if ($('#power-report')?.open) renderPowerReport();
  indexLinks();
  renderActions();
  renderLibrary();
  renderCanvas();
  fitRearLabels();
  drawCables();
}

// MIN_LABEL_PX is the narrowest a rear-view name is shown at: when ports and
// PSUs leave less room, the name is hidden (it's still the unit's tooltip).
const MIN_LABEL_PX = 40;

function fitRearLabels() {
  for (const label of document.querySelectorAll('#rack-view .unit-rear .unit-label')) {
    label.classList.remove('cramped');
    label.classList.toggle('cramped', label.getBoundingClientRect().width < MIN_LABEL_PX);
  }
}

const isRear = () => app.view.side === 'rear';

function renderActions() {
  setDisabled($('#btn-export'), isEmpty(), 'Nothing to export yet');
  setDisabled($('#btn-create-rack'), atRackLimit(), `A session can have up to ${maxRacks()} racks`);
  setDisabled($('#btn-clear'), isEmpty(), 'Nothing to clear');
  if (isEmpty()) closeExportMenu();
  setDisabled($('#btn-undo'), !canUndo(), 'Nothing to undo');
  setDisabled($('#btn-redo'), !canRedo(), 'Nothing to redo');
  const describe = (stack, verb, keys) => {
    const label = stack.at(-1)?.label;
    return `${verb}${label ? `: ${label}` : ''} (${shortcut(keys)})`;
  };
  if (canUndo()) $('#btn-undo').title = describe(undoHistory.undo, 'Undo', 'Ctrl+Z');
  if (canRedo()) $('#btn-redo').title = describe(undoHistory.redo, 'Redo', IS_MAC ? 'Ctrl+⇧Z' : 'Ctrl+Y');
}

function setDisabled(button, disabled, reason) {
  button.disabled = disabled;
  button.title = disabled ? reason : '';
}

function renderLibrary() {
  $('#library').replaceChildren(
    ...[
      hasRacks() ? el('p', { class: 'lib-hint' }, 'Drag a component onto a rack to place it.') : null,
      libraryGroup('Built-in presets', app.meta.presets, true, app.metaLoaded ? 'No presets available.' : 'Loading…'),
      libraryGroup('Your components', app.state.components, false, 'None yet. Use Create Component to add one.'),
    ].filter(Boolean),
  );
}

function libraryGroup(title, components, builtin, emptyText) {
  return el('div', { class: 'lib-group' },
    el('h3', { class: 'lib-group-title' }, title),
    components.length
      ? el('ul', { class: 'lib-list' }, components.map((c) => libraryItem(c, builtin)))
      : el('p', { class: 'lib-empty' }, emptyText),
  );
}

function libraryItem(c, builtin) {
  const placed = placementsOf(c.id).length;
  const actions = builtin
    ? [iconButton('i-copy', `Duplicate ${c.name}`, () => openComponentDialog('duplicate', c))]
    : [
      iconButton('i-edit', `Edit ${c.name}`, () => openComponentDialog('edit', c)),
      iconButton('i-copy', `Duplicate ${c.name}`, () => openComponentDialog('duplicate', c)),
      iconButton('i-trash', `Delete ${c.name}`, () => deleteComponent(c.id), { extraClass: 'danger' }),
    ];
  return el('li', {
    class: 'lib-item',
    'data-component-id': c.id,
    'data-drag': hasRacks(),
    onpointerdown: (e) => {
      if (!e.target.closest('.icon-btn')) beginPress(e, { componentId: c.id, placementId: null, rackId: null });
    },
  },
    el('span', { class: 'swatch', style: { background: c.color }, 'aria-hidden': 'true' }),
    el('div', { class: 'lib-text' },
      el('div', { class: 'lib-name' }, c.name),
      el('div', { class: 'lib-specs' }, specLine(c), placed ? ` · ${placed} placed` : ''),
    ),
    el('div', { class: 'lib-actions' }, actions),
  );
}

function renderCanvas() {
  const { racks } = app.state;
  $('#canvas-empty').hidden = racks.length > 0;
  $('#rack-view').classList.toggle('rear', isRear());
  $('#rack-view').replaceChildren(...(racks.length ? [
    canvasBar(),
    el('div', { class: 'rack-row' }, racks.map(rackView), addRackTile()),
  ] : []));
}

// canvasBar holds the front/rear switch, the legend and, with several racks,
// totals across them. While a link is being made, it says what to do next.
function canvasBar() {
  const { racks, links, powerLinks } = app.state;
  const rear = isRear();
  let totals = null;
  if (racks.length > 1) {
    const sum = { heightU: 0, usedU: 0, freeU: 0, wMax: 0, wTyp: 0 };
    for (const r of racks) {
      const s = rackStats(r);
      sum.heightU += r.heightU;
      sum.usedU += s.usedU;
      sum.freeU += s.freeU;
      sum.wMax += rackPower(r).totals.wMax;
      sum.wTyp += rackPower(r).totals.wTyp;
    }
    totals = el('span', { class: 'canvas-totals' },
      `${plural(racks.length, 'rack')} · ${sum.usedU} of ${sum.heightU}U used · ${sum.freeU}U free · W_max ${Power.formatW(sum.wMax)} · W_typ ${Power.formatW(sum.wTyp)}`);
  }
  const viewButton = (side, label) => el('button', {
    type: 'button',
    class: 'seg-btn',
    'aria-pressed': String(app.view.side === side),
    onclick: () => setView({ side }),
  }, label);
  return el('div', { class: 'canvas-bar' },
    el('span', { class: 'seg', role: 'group', 'aria-label': 'Rack view' }, viewButton('front', 'Front'), viewButton('rear', 'Rear')),
    totals,
    rear && links.length > 0 && el('span', {}, plural(links.length, 'link')),
    rear && powerLinks.length > 0 && el('span', {}, plural(powerLinks.length, 'power cord')),
    pickingStatus()
      ? el('span', { class: 'link-status', role: 'status' },
        pickingStatus(),
        el('button', { type: 'button', class: 'link-cancel', onclick: cancelLinking }, 'Cancel'))
      : el('span', { class: 'rack-legend', 'aria-hidden': 'true' },
        el('span', {}, el('i', { class: 'nic' }), 'Port'),
        rear && el('span', {}, el('i', { class: 'nic linked-sample' }), 'In use'),
        el('span', {}, el('i', { class: 'psu' }), 'C13 PSU'),
        el('span', {}, el('i', { class: 'psu c19' }), 'C19 PSU'),
        rear && el('span', {}, el('i', { class: 'outlet c13' }), 'C13'),
        rear && el('span', {}, el('i', { class: 'outlet c19' }), 'C19'),
      ),
    rear && links.length > 0 && el('label', { class: 'cable-toggle' },
      el('input', { type: 'checkbox', checked: app.view.cables, onchange: (e) => setView({ cables: e.target.checked }) }),
      'Network cables'),
    rear && powerLinks.length > 0 && el('label', { class: 'cable-toggle' },
      el('input', { type: 'checkbox', checked: app.view.power, onchange: (e) => setView({ power: e.target.checked }) }),
      'Power cords'),
  );
}

// pickingStatus says what to click next while a link or power cord is being made, or ''.
function pickingStatus() {
  if (linking) return `Linking ${endName(linking)}: pick the other port.`;
  if (powering?.psu) return `Plugging in ${psuName(powering.psu)}: pick a ${powering.psu.kind.toUpperCase()} outlet.`;
  if (powering?.outlet) return `Plugging into ${outletName(powering.outlet)}: pick a ${outletKind(powering.outlet).toUpperCase()} PSU.`;
  return '';
}

function rackView(rack, index, racks) {
  const stats = rackStats(rack);
  const many = racks.length > 1;
  return el('section', { class: 'rack-wrap', 'data-rack-id': rack.id, 'aria-label': rack.name },
    el('header', { class: 'rack-header' },
      el('div', { class: 'rack-heading' },
        el('h2', { class: 'rack-title' }, rack.name),
        el('p', { class: 'rack-stats' },
          `${stats.usedU} of ${rack.heightU}U used · ${stats.freeU}U free · ${Power.headline(rackPower(rack))}`,
          Power.legacyNote(rackPower(rack)) && el('span', { class: 'stat-note', title: 'The sum of the wattages as entered, before the estimates' }, ` (${Power.legacyNote(rackPower(rack))})`),
          powerPill(rack)),
        isRear() && powerStats(rack),
      ),
      el('div', { class: 'rack-actions' },
        many && iconButton('i-left', `Move ${rack.name} left`, () => moveRack(rack.id, -1), { disabled: index === 0 }),
        many && iconButton('i-right', `Move ${rack.name} right`, () => moveRack(rack.id, 1), { disabled: index === racks.length - 1 }),
        el('button', { type: 'button', class: 'btn btn-outline btn-sm', 'aria-label': `Power report for ${rack.name}`, onclick: () => openPowerReport(rack.id) }, 'Power'),
        iconButton('i-copy', `Duplicate ${rack.name}`, () => duplicateRack(rack.id), { disabled: atRackLimit() }),
        el('button', { type: 'button', class: 'btn btn-outline btn-sm', 'aria-label': `Edit ${rack.name}`, onclick: () => openRackDialog(rack) },
          icon('i-edit'), 'Edit'),
      ),
    ),
    isRear()
      ? el('div', { class: 'rack-body' }, pduSide(rack, 'left'), rackGrid(rack), pduSide(rack, 'right'))
      : rackGrid(rack),
  );
}

// powerStats compares the PSUs in a rack with the outlets on its PDUs, by
// outlet type: a C13 PSU needs a C13 outlet, and a C19 PSU a C19 outlet.
function powerStats(rack) {
  const sum = (items, f) => items.reduce((n, x) => n + f(x), 0);
  const psus13 = sum(rack.placements, (p) => Math.max(0, componentOf(p).psus));
  const psus19 = sum(rack.placements, (p) => c19Psus(componentOf(p)));
  const c13 = sum(rack.pdus, (d) => d.c13);
  const c19 = sum(rack.pdus, (d) => d.c19);
  const parts = rack.pdus.length
    ? [plural(rack.pdus.length, 'PDU'), `${c13} C13 + ${c19} C19 outlets`]
    : ['No PDUs'];
  const psus = psus19 ? `${psus13} C13 + ${psus19} C19 PSUs` : plural(psus13, 'PSU');
  const short = [psus13 > c13 && `${psus13 - c13} C13`, psus19 > c19 && `${psus19 - c19} C19`].filter(Boolean);
  return el('p', { class: 'rack-stats' },
    `${parts.join(' · ')} · ${psus}`,
    short.length > 0 && el('span', { class: 'stat-warn' }, ` · ${short.join(' and ')} short`));
}

function addRackTile() {
  const full = atRackLimit();
  return el('button', {
    type: 'button',
    class: 'add-rack',
    disabled: full,
    title: full ? `A session can have up to ${maxRacks()} racks` : null,
    onclick: () => openRackDialog(),
  }, icon('i-plus'), 'Add rack');
}

// The rack is a CSS grid with one row per U; the top row is the highest U.
function rackGrid(rack) {
  const rowOf = (u) => rack.heightU - u + 1;
  const occ = occupancy(rack);
  const cells = [
    el('div', { class: 'rail', style: { gridColumn: '2', gridRow: '1 / -1' } }),
    el('div', { class: 'bay', style: { gridColumn: '3', gridRow: '1 / -1' } }),
    el('div', { class: 'rail', style: { gridColumn: '4', gridRow: '1 / -1' } }),
  ];
  for (let u = rack.heightU; u >= 1; u--) {
    const gridRow = String(rowOf(u));
    cells.push(
      el('span', { class: 'u-num', 'aria-hidden': 'true', style: { gridColumn: '1', gridRow } }, String(u)),
      el('span', { class: 'u-num', 'aria-hidden': 'true', style: { gridColumn: '5', gridRow } }, String(u)),
    );
    if (!occ[u]) cells.push(emptySlot(rack, u, gridRow));
  }
  for (const p of rack.placements) cells.push(isRear() ? rearUnit(rack, p, rowOf) : mountedUnit(rack, p, rowOf));
  return el('div', {
    class: 'rack',
    role: 'group',
    'data-rack-id': rack.id,
    'aria-label': `${rack.name}, ${rack.heightU}U`,
    style: { gridTemplateRows: `repeat(${rack.heightU}, var(--u))` },
  }, cells);
}

function emptySlot(rack, u, gridRow) {
  return el('button', {
    type: 'button',
    class: 'slot',
    style: { gridColumn: '3', gridRow },
    'aria-label': `Add component to ${rack.name} at U${u}`,
    'data-rack-id': rack.id,
    'data-u': String(u),
    onclick: () => openPicker(rack.id, u),
  }, icon('i-plus'), el('span', { class: 'slot-hint' }, `Add at U${u}`));
}

function mountedUnit(rack, p, rowOf) {
  const c = componentOf(p);
  const top = Math.min(topOf(p), rack.heightU);
  const at = uRange(p.startU, top);
  return el('button', {
    type: 'button',
    class: unitClass(c),
    'data-placement-id': p.id,
    style: { ...unitColors(c), gridColumn: '3', gridRow: `${rowOf(top)} / span ${top - p.startU + 1}` },
    title: `${placementName(p)} · ${at}\n${specLine(c)}`,
    'aria-label': `${placementName(p)}, ${rack.name} ${at}. Edit placement.`,
    onclick: () => openPlacementDialog(p.id),
    onpointerdown: (e) => beginPress(e, { componentId: p.componentId, placementId: p.id, rackId: rack.id }),
  }, unitFace(c, p.label));
}

// rearUnit draws a component's back: its PSUs split between its two ends, its
// name (which opens the placement dialog, and gives way to the ports when
// space is short), and every network port. It isn't a button itself, so the
// ports inside it can be.
function rearUnit(rack, p, rowOf) {
  const c = componentOf(p);
  const top = Math.min(topOf(p), rack.heightU);
  const at = uRange(p.startU, top);
  const [psusLeft, psusRight] = psuPorts(p, c);
  return el('div', {
    class: `${unitClass(c)} unit-rear`,
    'data-placement-id': p.id,
    role: 'group',
    'aria-label': `${placementName(p)}, ${rack.name} ${at}, rear`,
    title: `${placementName(p)} · ${at}`,
    style: { ...unitColors(c), gridColumn: '3', gridRow: `${rowOf(top)} / span ${top - p.startU + 1}` },
    onclick: (e) => {
      if (!e.target.closest('.port, .psu-port, .unit-label')) openPlacementDialog(p.id);
    },
    onpointerdown: (e) => {
      if (!e.target.closest('.port, .psu-port')) beginPress(e, { componentId: p.componentId, placementId: p.id, rackId: rack.id });
    },
  },
    el('div', { class: 'unit-face' },
      psusLeft,
      el('button', {
        type: 'button',
        class: 'unit-text unit-label',
        title: `${placementName(p)} · ${at}\n${specLine(c)}`,
        'aria-label': `${placementName(p)}, ${rack.name} ${at}. Edit placement.`,
        onclick: () => openPlacementDialog(p.id),
      },
        el('span', { class: 'unit-primary' }, p.label || c.name),
        p.label ? el('span', { class: 'unit-secondary' }, c.name) : null,
      ),
      el('div', { class: 'unit-ports' }, nicPorts(p, c)),
      psusRight,
    ),
  );
}

// nicPorts lays out every network port, a block per port group. Within a
// block, ports are numbered down each column then across, as on most
// switches: up to 12 per row, and up to two rows per U.
function nicPorts(p, c) {
  const groups = portGroups(c).filter((g) => g.count > 0);
  if (!groups.length) return null;
  let port = 0;
  return el('div', { class: 'port-groups' }, groups.map((g) => {
    const rows = Math.min(2 * c.heightU, Math.ceil(g.count / NICS_PER_ROW));
    const first = port + 1;
    port += g.count;
    return el('div', { class: 'ports', style: { gridTemplateRows: `repeat(${rows}, var(--port-h))` } },
      Array.from({ length: g.count }, (_, i) => portButton(p, c, first + i, { ...g, n: i + 1 })));
  }));
}

function portButton(p, c, port, g) {
  const end = { placementId: p.id, port };
  const link = linkAt(end);
  const selected = linking && sameEnd(linking, end);
  const state = link ? `linked to ${endName(otherEnd(link, end))}` : selected ? 'selected, pick the other end' : 'free';
  const kind = portKind(g);
  const label = `${placementName(p)} ${portName(c, port)}${kind ? ` (${kind})` : ''}, ${state}`;
  const classes = ['port', g.role, g.medium === 'fiber' && 'fiber', g.oob && `oob-${g.oob}`, link && 'linked', selected && 'selected'];
  return el('button', {
    type: 'button',
    class: classes.filter(Boolean).join(' '),
    'data-end': endKey(end),
    'data-link-id': link?.id,
    'aria-label': label,
    title: link ? null : label, // a linked port gets the cable tooltip instead
    onclick: () => onPortClick(end),
    onpointerdown: (e) => beginWire(e, e.currentTarget),
    ...hoverLink(link?.id),
  });
}

// psuPorts lays out every PSU, each of which can be plugged into a PDU
// outlet, split evenly between the unit's two ends: the first half (C13s
// first, then C19s, with the odd one out on the left) and the rest. Each end
// fills down each column then across, up to two rows per U.
function psuPorts(p, c) {
  const n = { c13: 0, c19: 0 };
  const refs = psuKinds(c).map((kind) => ({ placementId: p.id, kind, index: ++n[kind] }));
  const half = Math.ceil(refs.length / 2);
  const side = (list) => list.length > 0 && el('div', {
    class: 'psu-ports',
    style: { gridTemplateRows: `repeat(${Math.min(2 * c.heightU, list.length)}, var(--psu-h))` },
  }, list.map((r) => psuButton(p, r)));
  return [side(refs.slice(0, half)), side(refs.slice(half))];
}

function psuButton(p, ref) {
  const cord = cordAtPsu(ref);
  const selected = powering?.psu && psuKey(powering.psu) === psuKey(ref);
  const state = cord ? `plugged into ${outletName(cord.outlet)}` : selected ? 'selected, pick an outlet' : 'unplugged';
  const label = `${placementName(p)} ${ref.kind.toUpperCase()} PSU ${ref.index}, ${state}`;
  return el('button', {
    type: 'button',
    class: `psu psu-port ${ref.kind}${cord ? ' linked' : ''}${selected ? ' selected' : ''}`,
    'data-psu': psuKey(ref),
    'data-link-id': cord?.id,
    'aria-label': label,
    title: cord ? null : label,
    onclick: () => onPsuClick(ref),
    onpointerdown: (e) => beginWire(e, e.currentTarget),
    ...hoverLink(cord?.id),
  });
}

// pduSide draws the PDUs on one side of a rack, nearest first, plus an add
// button on the outside while there's room for another.
function pduSide(rack, side) {
  const strips = pdusOn(rack, side).map((d) => pduStrip(rack, d));
  const add = strips.length < maxPdusPerSide() && el('button', {
    type: 'button',
    class: 'pdu-add',
    title: `Add a PDU on the ${side} of ${rack.name}`,
    'aria-label': `Add a PDU on the ${side} of ${rack.name}`,
    onclick: () => openPduDialog(rack.id, null, side),
  }, icon('i-plus'));
  return el('div', { class: `pdu-side pdu-side-${side}` },
    side === 'left' ? [add, ...strips.reverse()] : [...strips, add]);
}

const U_PX = 26; // matches --u in style.css
const OUTLET_PITCH_PX = 12; // the tallest outlet (C19) plus a little air
const NUMBERED_PITCH_PX = 21; // the same, plus room for its number above it

// pduStrip draws a PDU running the full height of its rack, with its outlets
// spread evenly down it. When they don't fit in one column they wrap into
// more, so every outlet is always shown (and can be dragged).
function pduStrip(rack, d) {
  const name = pduName(rack, d);
  const order = pduOutlets(d);
  const pitch = d.hideNumbers ? OUTLET_PITCH_PX : NUMBERED_PITCH_PX;
  const room = Math.max(rack.heightU * U_PX - 56, pitch); // less the name
  const cols = Math.ceil(order.length * pitch / room);
  const rows = Math.ceil(order.length / cols);
  const edit = () => openPduDialog(rack.id, d.id);
  return el('div', {
    class: ['pdu', d.color && 'pdu-custom', !d.hideNumbers && 'numbered'].filter(Boolean).join(' '),
    role: 'group',
    'data-pdu-id': d.id,
    'data-rack-id': rack.id,
    'aria-label': `${name}, ${pduSpec(d)}`,
    style: d.color ? { '--pdu-c': d.color, '--pdu-ink-c': inkFor(d.color) } : null,
    onclick: (e) => {
      if (!e.target.closest('button')) edit();
    },
  },
    el('button', {
      type: 'button',
      class: 'pdu-name',
      title: `${name}\n${pduSpec(d)}`,
      'aria-label': `${name}, ${pduSpec(d)}. Edit PDU.`,
      onclick: edit,
    }, name),
    el('div', {
      class: 'outlets',
      'data-numbering': d.numbering === 'descending' ? 'descending' : 'ascending',
      style: { gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))` },
    },
      order.map((kind, i) => outletButton(rack, d, name, kind, i, order.length))),
  );
}

function outletButton(rack, d, name, kind, i, count) {
  const ref = { pduId: d.id, index: i + 1 };
  const cord = cordAtOutlet(ref);
  const selected = powering?.outlet && outletKey(powering.outlet) === outletKey(ref);
  const state = cord ? `powering ${psuName(cord.psu)}` : selected ? 'selected, pick a PSU' : 'free';
  const what = `${kind.toUpperCase()} outlet ${outletNumber(d, i + 1)} of ${count}, ${state}`;
  return el('button', {
    type: 'button',
    class: `outlet ${kind}${cord ? ' linked' : ''}${selected ? ' selected' : ''}`,
    'data-kind': kind,
    'data-index': String(i),
    'data-num': String(outletNumber(d, i + 1)),
    'data-outlet': outletKey(ref),
    'data-link-id': cord?.id,
    title: cord ? null : `${what}\nClick to plug in a PSU · drag to move`,
    'aria-label': `${name}, ${what}. Enter plugs in a PSU; arrow keys move it.`,
    onclick: () => onOutletClick(ref),
    onpointerdown: (e) => beginOutletDrag(e, rack.id, d.id),
    onkeydown: (e) => onOutletKey(e, rack.id, d.id, i),
    ...hoverLink(cord?.id),
  });
}

// ---- Cables ----
// In the rear view, links are drawn as hanging cables on an SVG layer over the
// row of racks, between the centers of their ports.

function svgEl(tag, attrs = {}, ...children) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  node.append(...children);
  return node;
}

// ---- Manual routes ----
// A manually routed cable shows round handles on its waypoints once it's
// clicked. Drag a handle to move it, drag the cable itself to add one, and
// double-click (or press Delete on) a handle to remove it. Escape cancels a drag.

let selectedCable = null; // ID of the cable showing handles
let routeDrag = null; // { id, index, points, insert, start, moved }: a waypoint being dragged

// rackFrame is where a rack's mm coordinates land on screen (client pixels):
// x runs across its frame from `left`, y up from `floor`.
function rackFrame(rackId) {
  const rack = rackElement(rackId);
  if (!rack) return null;
  const box = rack.getBoundingClientRect();
  const css = getComputedStyle(rack);
  const padL = parseFloat(css.paddingLeft);
  return {
    left: box.left + padL,
    width: box.width - padL - parseFloat(css.paddingRight),
    floor: box.bottom - parseFloat(css.paddingBottom),
  };
}

// waypointToClient maps { rack, x, y } in mm to client pixels, or null if the rack isn't on screen.
function waypointToClient(p) {
  const f = rackFrame(p.rack);
  if (!f) return null;
  return { x: f.left + (p.x * f.width) / Geometry.RACK_W_MM, y: f.floor - (p.y * U_PX) / Geometry.U_MM };
}

// clientToWaypoint is the reverse, anchoring to the rack nearest the point sideways.
function clientToWaypoint(x, y) {
  let best = null;
  for (const r of app.state.racks) {
    const f = rackFrame(r.id);
    if (!f) continue;
    const d = x < f.left ? f.left - x : x > f.left + f.width ? x - f.left - f.width : 0;
    if (!best || d < best.d) best = { d, f, id: r.id };
  }
  if (!best) return null;
  const round = (v) => Math.round(v * 10) / 10;
  return {
    rack: best.id,
    x: round(((x - best.f.left) * Geometry.RACK_W_MM) / best.f.width),
    y: round(((best.f.floor - y) * Geometry.U_MM) / U_PX),
  };
}

const cableItem = (id) => app.state.links.find((l) => l.id === id) ?? app.state.powerLinks.find((w) => w.id === id);

// ---- Context menus ----
// One menu for the whole app, opened by right-click (or the ContextMenu key).
// A spec is { title, detail?, entries }, and an entry is { label, detail?, run,
// danger?, disabled? } where `disabled` is the reason the item can't be used, or
// the string 'sep' for a separator. Falsy entries are skipped, so a spec can
// say `cond && {...}`. contextMenuFor() below decides what each thing offers.

let contextMenu = null; // { node, opener }

// closeContextMenu removes the menu. Focus goes back to what opened it when the
// menu is closed from the keyboard or an item was chosen, not on a click away.
function closeContextMenu(restoreFocus = false) {
  if (!contextMenu) return;
  const { node, opener } = contextMenu;
  contextMenu = null;
  node.remove();
  if (restoreFocus && opener?.isConnected) opener.focus({ preventScroll: true });
}

function openContextMenu(e, { title, detail, entries }) {
  e.preventDefault();
  hideCableTip();
  closeContextMenu();
  const list = Menu.cleanEntries(entries);
  if (!list.length) return;
  const opener = e.target?.closest?.('button, [tabindex]') ?? document.activeElement;
  const items = [];
  const itemNode = (entry) => {
    const off = typeof entry.disabled === 'string' && entry.disabled !== '';
    const node = el('button', {
      type: 'button',
      class: `menu-item${entry.danger ? ' danger' : ''}${off ? ' is-disabled' : ''}`,
      role: 'menuitem',
      'aria-disabled': off ? 'true' : null,
      title: off ? entry.disabled : null,
      onclick: () => {
        if (off) return;
        closeContextMenu(true);
        entry.run();
      },
    }, entry.label, (off || entry.detail) && el('span', { class: 'menu-detail' }, off ? entry.disabled : entry.detail));
    items.push({ node, off });
    return node;
  };
  const node = el('div', { class: 'menu context-menu', role: 'menu', 'aria-label': title, onkeydown: (ev) => onContextMenuKey(ev, items) },
    el('div', { class: 'context-menu-title' }, title, detail && el('span', { class: 'menu-detail' }, detail)),
    el('div', { class: 'menu-sep', role: 'separator' }),
    ...list.map((entry) => (entry === 'sep' ? el('div', { class: 'menu-sep', role: 'separator' }) : itemNode(entry))));
  contextMenu = { node, opener };
  document.body.append(node);
  // A menu opened from the keyboard has no pointer position: put it under the thing it opened on.
  const keyboard = e.clientX === 0 && e.clientY === 0 && e.target?.getBoundingClientRect;
  const anchor = keyboard ? e.target.getBoundingClientRect() : null;
  const { left, top } = Menu.menuPosition(anchor ? anchor.left : e.clientX, anchor ? anchor.bottom : e.clientY,
    node.offsetWidth, node.offsetHeight, window.innerWidth, window.innerHeight);
  node.style.left = `${left}px`;
  node.style.top = `${top}px`;
  items[Menu.nextIndex(-1, 'ArrowDown', items.length, items.map((x) => x.off))]?.node.focus();
}

function onContextMenuKey(ev, items) {
  if (ev.key === 'Tab') {
    closeContextMenu();
    return;
  }
  if (ev.key === 'Escape') {
    ev.preventDefault();
    ev.stopPropagation();
    closeContextMenu(true);
    return;
  }
  const from = items.findIndex((x) => x.node === document.activeElement);
  const to = Menu.nextIndex(from, ev.key, items.length, items.map((x) => x.off));
  if (to >= 0 && to !== from) {
    ev.preventDefault();
    items[to].node.focus();
  } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(ev.key)) {
    ev.preventDefault();
  }
}

// onContextMenu is the one listener for right-clicks. Cables and their ports
// handle their own (and call preventDefault first). The browser's own menu is
// left for text fields, dialogs, and when Shift is held.
function onContextMenu(e) {
  if (e.defaultPrevented || e.shiftKey || drag) return;
  if (document.querySelector('dialog[open]') || e.target.closest?.('input, textarea, select, [contenteditable="true"], dialog')) return;
  const spec = contextMenuFor(e.target);
  if (spec) openContextMenu(e, spec);
}

// contextMenuFor works out what menu a right-clicked element gets, most specific first.
function contextMenuFor(target) {
  const at = (selector) => target.closest?.(selector);
  const port = at('button.port[data-end]');
  if (port) return portMenu(port);
  const psu = at('button.psu-port[data-psu]');
  if (psu) return psuMenu(psu);
  const outlet = at('button.outlet[data-outlet]');
  if (outlet) return outletMenu(outlet);
  const item = at('.lib-item[data-component-id]');
  if (item) return libraryMenu(item.dataset.componentId);
  const unit = at('.unit[data-placement-id]');
  if (unit) return unitMenu(unit.dataset.placementId);
  const slot = at('.slot[data-rack-id]');
  if (slot) return slotMenu(slot.dataset.rackId, Number(slot.dataset.u));
  const pdu = at('.pdu[data-pdu-id]');
  if (pdu) return pduMenu(pdu.dataset.rackId, pdu.dataset.pduId);
  const rack = at('.rack-wrap[data-rack-id]');
  if (rack) return rackMenu(rack.dataset.rackId);
  if (at('#canvas')) return canvasMenu();
  return null;
}

// ---- The menus ----

const isBuiltin = (c) => app.meta.presets.some((p) => p.id === c.id);

function unitMenu(id) {
  const { rack, p } = locatePlacement(id);
  const c = componentOf(p);
  const ids = new Set([id]);
  const links = linksOf(ids).length;
  const cords = cordsOf(ids).length;
  const known = c !== UNKNOWN_COMPONENT;
  return {
    title: placementName(p),
    detail: `${p.label ? `${c.name} \u00b7 ` : ''}${where(rack, p.startU, topOf(p))}`,
    entries: [
      { label: 'Edit unit\u2026', detail: 'Label, position and connections', run: () => openPlacementDialog(id) },
      known && (isBuiltin(c)
        ? { label: 'Duplicate component\u2026', detail: 'Built-in components are read-only', run: () => openComponentDialog('duplicate', c) }
        : { label: 'Edit component\u2026', detail: c.name, run: () => openComponentDialog('edit', c) }),
      'sep',
      { label: 'Duplicate unit', disabled: duplicateProblem(id), run: () => duplicatePlacement(id) },
      { label: 'Move up 1U', disabled: nudgeProblem(id, 1), run: () => nudgePlacement(id, 1) },
      { label: 'Move down 1U', disabled: nudgeProblem(id, -1), run: () => nudgePlacement(id, -1) },
      (links > 0 || cords > 0) && 'sep',
      links > 0 && { label: `Remove all links (${links})`, run: () => removeLinksOf(id) },
      cords > 0 && { label: `Unplug all power cords (${cords})`, run: () => unplugCordsOf(ids, placementName(p)) },
      'sep',
      { label: 'Power report\u2026', run: () => openPowerReport(rack.id) },
      'sep',
      { label: 'Remove from rack', danger: true, run: () => removePlacementById(id) },
    ],
  };
}

function rackMenu(rackId, { title, detail, lead = [], short = false } = {}) {
  const rack = rackById(rackId);
  const i = app.state.racks.indexOf(rack);
  const many = app.state.racks.length > 1;
  const sideFull = (side) => (pdusOn(rack, side).length >= maxPdusPerSide() ? `The ${side} side already has ${maxPdusPerSide()} PDUs.` : '');
  const stats = rackStats(rack);
  return {
    title: title ?? rack.name,
    detail: detail ?? `${stats.usedU} of ${rack.heightU}U used`,
    entries: [
      ...lead,
      { label: 'Edit rack\u2026', detail: 'Name and height', run: () => openRackDialog(rack) },
      !short && { label: 'Duplicate rack', disabled: atRackLimit() ? `A session can have up to ${maxRacks()} racks.` : '', run: () => duplicateRack(rack.id) },
      !short && many && { label: 'Move left', disabled: i === 0 ? 'This is already the first rack.' : '', run: () => moveRack(rack.id, -1) },
      !short && many && { label: 'Move right', disabled: i === app.state.racks.length - 1 ? 'This is already the last rack.' : '', run: () => moveRack(rack.id, 1) },
      'sep',
      { label: 'Power report\u2026', run: () => openPowerReport(rack.id) },
      !short && 'sep',
      !short && { label: 'Add PDU on the left\u2026', disabled: sideFull('left'), run: () => openPduDialog(rack.id, null, 'left') },
      !short && { label: 'Add PDU on the right\u2026', disabled: sideFull('right'), run: () => openPduDialog(rack.id, null, 'right') },
      !short && 'sep',
      !short && { label: 'Delete rack\u2026', danger: true, run: () => deleteRackById(rack.id) },
    ],
  };
}

function slotMenu(rackId, u) {
  const rack = rackById(rackId);
  return rackMenu(rackId, {
    title: `${rack.name}, U${u}`,
    detail: 'Empty',
    short: true,
    lead: [{ label: 'Add component here\u2026', detail: 'Pick from the library', run: () => openPicker(rackId, u) }, 'sep'],
  });
}

function pduMenu(rackId, pduId) {
  const rack = rackById(rackId);
  const d = rack.pdus.find((x) => x.id === pduId);
  const cords = cordsOf(new Set([pduId])).length;
  const full = pdusOn(rack, d.side).length >= maxPdusPerSide();
  return {
    title: pduName(rack, d),
    detail: `${pduSpec(d)}${d.feed ? ` \u00b7 feed ${d.feed}` : ''}`,
    entries: [
      { label: 'Edit PDU\u2026', detail: 'Side, outlets and rating', run: () => openPduDialog(rackId, pduId) },
      'sep',
      d.feed !== 'A' && { label: 'Set feed A', detail: 'Part of an A/B pair', run: () => setPduFeed(rackId, pduId, 'A') },
      d.feed !== 'B' && { label: 'Set feed B', detail: 'Part of an A/B pair', run: () => setPduFeed(rackId, pduId, 'B') },
      d.feed && { label: 'Remove from its feed', run: () => setPduFeed(rackId, pduId, '') },
      'sep',
      { label: `Add PDU on the ${d.side}\u2026`, disabled: full ? `The ${d.side} side already has ${maxPdusPerSide()} PDUs.` : '', run: () => openPduDialog(rackId, null, d.side) },
      cords > 0 && { label: `Unplug all cords (${cords})`, run: () => unplugCordsOf(new Set([pduId]), pduName(rack, d)) },
      'sep',
      { label: 'Delete PDU', danger: true, run: () => deletePduById(rackId, pduId) },
    ],
  };
}

// openCableMenu is the menu of a cable (or one of its handles, ports, PSUs or outlets).
function openCableMenu(e, id) {
  const item = cableItem(id);
  const info = cableInfo(id);
  if (!item || !info) return;
  const isCord = app.state.powerLinks.some((w) => w.id === id);
  openContextMenu(e, {
    title: info.type,
    detail: info.length ? `${info.length.text} \u00b7 ${info.manual ? 'manual' : 'automatic'} route` : 'Length unknown',
    entries: [
      { label: 'Cable details\u2026', detail: 'Ends, length and remove', run: () => (isCord ? openCordDialog(id) : openLinkDialog(id)) },
      item.route
        ? { label: 'Route automatically', detail: 'Go back to the automatic path', run: () => setCableRoute(id, false) }
        : { label: 'Route by hand', detail: 'Move its path with handles', run: () => { setCableRoute(id, true); selectCable(id); } },
      item.route && selectedCable !== id && { label: 'Edit points', detail: 'Show its handles', run: () => selectCable(id) },
    ],
  });
}

function selectCable(id) {
  if (selectedCable === id) return;
  selectedCable = id;
  drawCables();
}

// The route being drawn: the dragged copy while a waypoint is in the air.
const routeOf = (item) => (routeDrag?.id === item.id ? { points: routeDrag.points } : item.route);

// beginRouteDrag starts dragging waypoint `index` of a cable, or (insert) a
// new waypoint that goes in at `index` once the pointer has moved.
function beginRouteDrag(e, id, index, insert) {
  const item = cableItem(id);
  if (e.button !== 0 || !item?.route || routeDrag || wire || drag || outletDrag) return;
  e.preventDefault();
  e.stopPropagation();
  hideCableTip();
  routeDrag = { id, index, points: item.route.points.map((p) => ({ ...p })), insert, start: { x: e.clientX, y: e.clientY }, moved: false };
  document.addEventListener('pointermove', onRouteMove);
  document.addEventListener('pointerup', onRouteEnd);
  document.addEventListener('pointercancel', cancelRouteDrag);
}

function onRouteMove(e) {
  const r = routeDrag;
  if (!r) return;
  if (!r.moved) {
    if (Math.hypot(e.clientX - r.start.x, e.clientY - r.start.y) < DRAG_THRESHOLD_PX) return;
    r.moved = true;
    if (r.insert) r.points.splice(r.index, 0, { ...r.points[r.index - 1] ?? r.points[0] ?? { rack: app.state.racks[0].id, x: 0, y: 0 } });
    document.body.classList.add('routing');
  }
  const p = clientToWaypoint(e.clientX, e.clientY);
  if (p) r.points[r.index] = p;
  drawCables();
}

function endRouteDrag() {
  document.removeEventListener('pointermove', onRouteMove);
  document.removeEventListener('pointerup', onRouteEnd);
  document.removeEventListener('pointercancel', cancelRouteDrag);
  document.body.classList.remove('routing');
  const r = routeDrag;
  routeDrag = null;
  return r;
}

function onRouteEnd() {
  const r = endRouteDrag();
  if (!r?.moved) return;
  suppressCableClick = true;
  setTimeout(() => { suppressCableClick = false; });
  setRoutePoints(r.id, r.points, r.insert ? 'Added a point to the cable route.' : 'Moved a point of the cable route.');
}

// cancelRouteDrag (Escape) puts the waypoint back.
function cancelRouteDrag() {
  if (!routeDrag) return false;
  endRouteDrag();
  drawCables();
  return true;
}

let suppressCableClick = false;

function setRoutePoints(id, points, message) {
  update((s) => {
    const item = s.links.find((l) => l.id === id) ?? s.powerLinks.find((w) => w.id === id);
    if (item?.route) item.route = { points };
  });
  toast(message);
}

function removeRoutePoint(id, index) {
  const item = cableItem(id);
  if (!item?.route) return;
  setRoutePoints(id, item.route.points.filter((_, i) => i !== index), 'Removed a point from the cable route.');
}

// segmentToward finds where a new waypoint goes: the index in the route's
// points after the segment of the drawn path (end A, points, end B) nearest the pointer.
function nearestSegment(path, x, y) {
  let best = { i: 0, d: Infinity };
  for (let i = 0; i < path.length - 1; i++) {
    const [a, b] = [path[i], path[i + 1]];
    const len2 = (b.x - a.x) ** 2 + (b.y - a.y) ** 2;
    const t = len2 ? Math.max(0, Math.min(1, ((x - a.x) * (b.x - a.x) + (y - a.y) * (b.y - a.y)) / len2)) : 0;
    const d = Math.hypot(x - (a.x + t * (b.x - a.x)), y - (a.y + t * (b.y - a.y)));
    if (d < best.d) best = { i, d };
  }
  return best.i;
}

function drawCables() {
  if (selectedCable && !cableItem(selectedCable)?.route) selectedCable = null;
  const row = document.querySelector('#rack-view .rack-row');
  row?.querySelector('.cables')?.remove();
  if (!row || !isRear()) return;
  const links = app.view.cables ? app.state.links : [];
  const cords = app.view.power ? app.state.powerLinks : [];
  if (!links.length && !cords.length) return;
  const origin = row.getBoundingClientRect();
  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
  // A port is clipped when it doesn't fit its unit or PDU; pin its cable to the edge.
  const pointOf = (selector) => {
    const port = row.querySelector(selector);
    if (!port) return null;
    const box = port.getBoundingClientRect();
    const frame = port.closest('.unit, .pdu').getBoundingClientRect();
    return {
      x: clamp(box.left + box.width / 2, frame.left, frame.right) - origin.left,
      y: clamp(box.top + box.height / 2, frame.top, frame.bottom) - origin.top,
    };
  };
  const svg = svgEl('svg', { class: 'cables', 'aria-hidden': 'true' });
  const waypoint = (p) => {
    const c = waypointToClient(p);
    return c && { x: c.x - origin.left, y: c.y - origin.top };
  };
  const handles = [];
  const cable = (item, a, b, color, kind) => {
    if (!a || !b) return;
    const { id } = item;
    const route = routeOf(item);
    let d;
    if (route) {
      const via = route.points.map(waypoint).filter(Boolean);
      d = `M${[a, ...via, b].map((p) => `${p.x},${p.y}`).join(' L')}`;
      if (id === selectedCable) {
        via.forEach((p, i) => {
          const h = svgEl('circle', { class: 'route-handle', cx: p.x, cy: p.y, r: 6, tabindex: 0, 'aria-label': `Waypoint ${i + 1} of the cable route. Drag to move, Delete to remove.` });
          h.addEventListener('pointerdown', (e) => beginRouteDrag(e, id, i, false));
          h.addEventListener('dblclick', () => removeRoutePoint(id, i));
          h.addEventListener('contextmenu', (e) => openCableMenu(e, id));
          h.addEventListener('keydown', (e) => {
            if (e.key === 'Delete' || e.key === 'Backspace') {
              e.preventDefault();
              removeRoutePoint(id, i);
            }
          });
          handles.push(h);
        });
      }
    } else {
      const sag = Math.min(90, 14 + Math.hypot(b.x - a.x, b.y - a.y) * 0.18);
      d = `M${a.x},${a.y} C${a.x},${a.y + sag} ${b.x},${b.y + sag} ${b.x},${b.y}`;
    }
    // Each cable has a dark edge, so it shows on colored units and on the light canvas.
    const g = svgEl('g', { class: `cable ${kind}`, 'data-link-id': id, style: `--cable: ${color}` },
      svgEl('path', { class: 'cable-casing', d }),
      svgEl('path', { class: 'cable-wire', d }),
      svgEl('path', { class: 'cable-hit', d }), // a wider, invisible target, so the cable is easy to hit
    );
    if (route && id === selectedCable) g.classList.add('selected');
    g.addEventListener('pointerenter', (e) => { if (!routeDrag) { highlightLink(id, true); showCableTip(id, e); } });
    g.addEventListener('pointermove', moveCableTip);
    g.addEventListener('pointerleave', () => { highlightLink(id, false); hideCableTip(); });
    // Dragging a selected manual cable adds a waypoint; clicking one selects it.
    // Clicking an automatic cable opens its dialog, where it can be switched to manual.
    g.addEventListener('pointerdown', (e) => {
      if (!route || id !== selectedCable) return;
      const path = [a, ...route.points.map(waypoint).filter(Boolean), b];
      beginRouteDrag(e, id, nearestSegment(path, e.clientX - origin.left, e.clientY - origin.top), true);
    });
    g.addEventListener('contextmenu', (e) => openCableMenu(e, id));
    g.addEventListener('click', () => {
      if (suppressCableClick) return;
      if (route) selectCable(id);
      else if (kind === 'power') openCordDialog(id);
      else openLinkDialog(id);
    });
    svg.append(g);
  };
  const at = (attr, key) => pointOf(`[${attr}="${CSS.escape(key)}"]`);
  for (const l of links) cable(l, at('data-end', endKey(l.a)), at('data-end', endKey(l.b)), NETWORK_CABLE_COLOR, 'network');
  for (const w of cords) cable(w, at('data-psu', psuKey(w.psu)), at('data-outlet', outletKey(w.outlet)), cordColor(w), 'power');
  svg.append(...handles); // above every cable
  row.append(svg);
}

function highlightLink(id, on) {
  for (const node of document.querySelectorAll(`#rack-view [data-link-id="${CSS.escape(id)}"]`)) {
    node.classList.toggle('hot', on);
  }
}

const unitClass = (c) => `unit${c.heightU === 1 ? ' unit-1u' : ''}`;
const unitColors = (c) => ({ '--c': c.color, '--ink': inkFor(c.color) });

const NICS_PER_ROW = 12;

// unitFace draws a component's front: its name, then NIC and PSU icons.
// Each U fits two rows of icons, up to four rows; the rest show as "+N".
function unitFace(c, label) {
  const rows = Math.min(2 * c.heightU, 4);
  const nicCap = NICS_PER_ROW * rows;
  const nics = Math.max(0, c.nics);
  return el('div', { class: 'unit-face' },
    el('div', { class: 'unit-text' },
      el('span', { class: 'unit-primary' }, label || c.name),
      label ? el('span', { class: 'unit-secondary' }, c.name) : null,
    ),
    el('div', { class: 'unit-ports', 'aria-hidden': 'true' },
      nics > 0 && el('div', { class: 'nics', style: { gridTemplateColumns: `repeat(${Math.min(nics, NICS_PER_ROW)}, var(--port))` } },
        Array.from({ length: Math.min(nics, nicCap) }, () => el('i', { class: 'nic' }))),
      nics > nicCap && el('span', { class: 'more' }, `+${nics - nicCap}`),
      psuIcons(c, rows),
    ),
  );
}

// ---- Export menu ----

function exportOptions() {
  const { components, racks } = app.state;
  return [
    {
      scope: 'components',
      label: 'Components',
      detail: components.length ? plural(components.length, 'custom component') : 'No custom components',
      enabled: components.length > 0,
    },
    'separator',
    ...racks.map((r) => ({
      scope: 'rack',
      rackId: r.id,
      label: r.name,
      detail: `Rack · ${r.heightU}U · ${r.placements.length} placed`,
      enabled: true,
    })),
    racks.length ? 'separator' : null,
    {
      scope: 'session',
      label: 'Full session',
      detail: 'All components and racks together',
      enabled: !isEmpty(),
    },
  ].filter(Boolean);
}

function openExportMenu() {
  const menu = $('#export-menu');
  menu.replaceChildren(...exportOptions().map((o) => (o === 'separator'
    ? el('div', { class: 'menu-sep', role: 'separator' })
    : el('button', {
      type: 'button',
      class: 'menu-item',
      role: 'menuitem',
      disabled: !o.enabled,
      onclick: () => {
        closeExportMenu();
        exportScope(o.scope, o.rackId);
      },
    },
      el('span', {}, o.label),
      el('span', { class: 'menu-detail' }, o.detail),
    ))));
  menu.hidden = false;
  $('#btn-export').setAttribute('aria-expanded', 'true');
  menu.querySelector('.menu-item:not(:disabled)')?.focus();
}

function closeExportMenu() {
  $('#export-menu').hidden = true;
  $('#btn-export').setAttribute('aria-expanded', 'false');
}

function toggleExportMenu() {
  if ($('#export-menu').hidden) openExportMenu();
  else closeExportMenu();
}

// Arrow keys move between the enabled menu items.
function onExportMenuKeydown(e) {
  const items = [...$('#export-menu').querySelectorAll('.menu-item:not(:disabled)')];
  const i = items.indexOf(document.activeElement);
  const next = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: items.length - 1 }[e.key];
  if (next === undefined || !items.length) return;
  e.preventDefault();
  items[(next + items.length) % items.length].focus();
}

// ---- Dialogs and toasts ----

// choiceDialog shows a message with Cancel plus the given choices
// ({ value, label, danger }) and resolves to the chosen value, or null.
function choiceDialog({ title, message, choices }) {
  const dialog = $('#confirm-dialog');
  $('#confirm-title').textContent = title;
  $('#confirm-message').textContent = message;
  $('#confirm-actions').replaceChildren(
    el('button', { class: 'btn btn-outline', value: 'cancel', autofocus: true }, 'Cancel'),
    ...choices.map((c) => el('button', { class: `btn ${c.danger ? 'btn-danger' : 'btn-primary'}`, value: c.value }, c.label)),
  );
  dialog.returnValue = '';
  dialog.showModal();
  // Resolve from the button press itself rather than waiting for the dialog's
  // 'close' event; 'close' still covers Escape. A promise settles only once.
  return new Promise((resolve) => {
    const form = dialog.querySelector('form');
    const onSubmit = (e) => {
      const value = e.submitter?.value;
      resolve(value && value !== 'cancel' ? value : null);
    };
    form.addEventListener('submit', onSubmit);
    dialog.addEventListener('close', () => {
      form.removeEventListener('submit', onSubmit);
      resolve(null);
    }, { once: true });
  });
}

// confirmDialog resolves to true when the user confirms.
async function confirmDialog({ title, message, confirmLabel = 'Confirm', danger = false }) {
  const choice = await choiceDialog({ title, message, choices: [{ value: 'confirm', label: confirmLabel, danger }] });
  return choice === 'confirm';
}

function showErrors(title, message, errors = []) {
  $('#errors-title').textContent = title;
  $('#errors-message').textContent = message;
  $('#errors-list').replaceChildren(...errors.map((e) => el('li', {}, e)));
  $('#errors-dialog').showModal();
}

function toast(message, kind = 'info') {
  if (kind !== 'error') nameHistory(message);
  const node = el('div', { class: `toast toast-${kind}`, role: kind === 'error' ? 'alert' : 'status' }, message);
  $('#toasts').append(node);
  setTimeout(() => node.remove(), kind === 'error' ? 6000 : 3500);
}

// ---- Racks: dialog, duplicate, reorder ----

let editingRackId = null;

function openRackDialog(rack = null) {
  editingRackId = rack?.id ?? null;
  $('#rack-dialog-title').textContent = rack ? `Edit ${rack.name}` : 'Create rack';
  $('#rack-submit').textContent = rack ? 'Save' : 'Create rack';
  $('#rack-delete').hidden = !rack;
  $('#rack-name').value = rack?.name ?? nextRackName();
  $('#rack-height').value = rack?.heightU ?? 42;
  $('#rack-height').max = limit('maxRackU', 60);
  showFormError('#rack-error', '');
  syncHeightChips();
  $('#rack-dialog').showModal();
  $('#rack-name').select();
}

function syncHeightChips() {
  const value = $('#rack-height').value;
  for (const chip of document.querySelectorAll('#rack-form .chip')) {
    chip.setAttribute('aria-pressed', String(chip.dataset.height === value));
  }
}

function rackFormError(name, heightU) {
  const maxU = limit('maxRackU', 60);
  if (!name) return 'Give the rack a name.';
  if (name.length > limit('maxNameLen', 100)) return `Keep the name under ${limit('maxNameLen', 100)} characters.`;
  if (!Number.isInteger(heightU) || heightU < 1 || heightU > maxU) {
    return `Height must be a whole number from 1 to ${maxU}.`;
  }
  const rack = rackById(editingRackId);
  if (rack) {
    const top = Math.max(0, ...rack.placements.map(topOf));
    if (heightU < top) {
      return `Components are mounted up to U${top}. Move or remove them before shrinking the rack below ${top}U.`;
    }
  } else if (atRackLimit()) {
    return `A session can have up to ${maxRacks()} racks.`;
  }
  return '';
}

function onRackSubmit(e) {
  e.preventDefault();
  const name = $('#rack-name').value.trim();
  const heightU = Number($('#rack-height').value);
  const error = rackFormError(name, heightU);
  showFormError('#rack-error', error);
  if (error) return;

  const rack = rackById(editingRackId);
  const id = rack?.id ?? newId('r');
  update((s) => {
    if (rack) Object.assign(rack, { name, heightU });
    else s.racks.push({ id, name, heightU, placements: [], pdus: [] });
  });
  $('#rack-dialog').close();
  toast(rack ? `Saved ${name}.` : `Created ${name} (${heightU}U).`);
  scrollRackIntoView(id);
}

async function deleteRack() {
  return deleteRackById(editingRackId);
}

async function deleteRackById(id) {
  const rack = rackById(id);
  const n = rack.placements.length;
  const links = linksOf(new Set(rack.placements.map((p) => p.id))).length;
  const cords = cordsOf(new Set([...rack.placements, ...rack.pdus].map((x) => x.id))).length;
  const contents = [n && plural(n, 'placed component'), rack.pdus.length && plural(rack.pdus.length, 'PDU'),
    links && plural(links, 'network link'), cords && plural(cords, 'power cord')].filter(Boolean);
  const ok = await confirmDialog({
    title: `Delete "${rack.name}"?`,
    message: contents.length
      ? `This removes the rack and its ${contents.join(', ')}. Your component library is kept.`
      : 'This removes the rack. Your component library is kept.',
    confirmLabel: 'Delete rack',
    danger: true,
  });
  if (!ok) return;
  $('#rack-dialog').close();
  update((s) => {
    s.racks = s.racks.filter((r) => r.id !== rack.id);
  });
  toast(`Deleted ${rack.name}.`);
}

function duplicateRack(id) {
  if (atRackLimit()) return;
  const i = app.state.racks.findIndex((r) => r.id === id);
  const source = app.state.racks[i];
  const { rack: copy, links, powerLinks } = copyRack(
    source, uniqueRackName(`${source.name} (copy)`), app.state.links, app.state.powerLinks);
  update((s) => {
    s.racks.splice(i + 1, 0, copy);
    s.links.push(...links);
    s.powerLinks.push(...powerLinks);
  });
  toast(`Duplicated ${source.name} as ${copy.name}.`);
  scrollRackIntoView(copy.id);
}

function moveRack(id, delta) {
  const i = app.state.racks.findIndex((r) => r.id === id);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= app.state.racks.length) return;
  update((s) => {
    [s.racks[i], s.racks[j]] = [s.racks[j], s.racks[i]];
  });
  // Re-rendering replaced the button; keep keyboard focus on the moved rack.
  document.querySelector(`.rack-wrap[data-rack-id="${CSS.escape(id)}"] .icon-btn[aria-label^="Move"]:not(:disabled)`)?.focus();
  scrollRackIntoView(id);
}

// ---- Component dialog (create / edit / duplicate) ----

// ports holds the port group rows being edited. When editing, each row that
// was already there remembers where its ports started (from) and how many
// there were (was), so links can follow their ports when groups change.
const componentForm = { mode: 'create', id: null, colorTouched: false, ports: [], classTouched: false };

const NEW_COMPONENT = {
  name: '', category: 'server', heightU: 1, nics: 2, psus: 2, psusC19: 0, powerW: 0,
  ports: [{ count: 2, role: 'downlink', speed: '1G', medium: 'copper' }],
};

function openComponentDialog(mode = 'create', source = null) {
  const c = source ?? NEW_COMPONENT;
  componentForm.mode = mode;
  componentForm.id = mode === 'edit' ? c.id : null;
  let start = 0;
  componentForm.ports = portGroups(c).map((g) => {
    const row = { ...g, ...(mode === 'edit' && { from: start, was: g.count }) };
    start += g.count;
    return row;
  });
  renderPortRows();

  $('#comp-category').replaceChildren(...app.meta.categories.map((cat) => el('option', { value: cat.id }, cat.label)));
  $('#comp-name').value = mode === 'duplicate' ? `${c.name} (copy)` : c.name;
  $('#comp-category').value = c.category;
  $('#comp-color').value = c.color ?? categoryColor(c.category);
  componentForm.colorTouched = $('#comp-color').value !== categoryColor(c.category);
  $('#comp-height').value = c.heightU;
  $('#comp-height').max = limit('maxRackU', 60);
  $('#comp-psus').value = c.psus;
  $('#comp-psus-c19').value = c19Psus(c);
  $('#comp-power').value = c.powerW;
  fillPowerForm(c);

  const titles = { create: 'Create component', edit: 'Edit component', duplicate: 'Duplicate component' };
  const submits = { create: 'Create component', edit: 'Save', duplicate: 'Create copy' };
  $('#component-dialog-title').textContent = titles[mode];
  $('#comp-submit').textContent = submits[mode];
  const placed = mode === 'edit' ? placementsOf(c.id).length : 0;
  $('#comp-note').textContent = placed === 1
    ? 'Changes apply to its placement too.'
    : `Changes apply to all ${placed} of its placements.`;
  $('#comp-note').hidden = !placed;

  showFormError('#comp-error', '');
  renderComponentPreview();
  $('#component-dialog').showModal();
  $('#comp-name').select();
}

// renderPortRows draws a row per port group: count, type (role, or the kind of
// out-of-band port), speed and medium. A serial console has no speed or medium.
function renderPortRows() {
  const { roles = [], oob = [], speeds = [], media = [] } = app.meta.ports ?? {};
  const option = (o, value) => el('option', { value: o.id, selected: o.id === value }, o.label);
  const rows = componentForm.ports.map((g, i) => {
    const n = i + 1;
    const serial = g.oob === 'serial';
    const type = g.role === 'oob' ? `oob:${g.oob}` : g.role;
    return el('div', { class: 'port-row' },
      el('input', {
        class: 'input', type: 'number', min: '1', step: '1', value: String(g.count),
        'aria-label': `Ports in group ${n}`,
        oninput: (e) => { g.count = Number(e.target.value); },
      }),
      el('select', {
        class: 'input', 'aria-label': `Type of group ${n}`,
        onchange: (e) => {
          const [role, kind] = e.target.value.split(':');
          Object.assign(g, { role, oob: kind ?? '' });
          if (kind === 'serial') Object.assign(g, { speed: '', medium: '' });
          renderPortRows();
        },
      },
        el('optgroup', { label: 'Data' }, roles.filter((r) => r.id !== 'oob').map((r) => option(r, type))),
        el('optgroup', { label: 'Out-of-band management' }, oob.map((o) => option({ ...o, id: `oob:${o.id}` }, type))),
      ),
      el('select', {
        class: 'input', 'aria-label': `Speed of group ${n}`, disabled: serial,
        onchange: (e) => { g.speed = e.target.value; },
      }, el('option', { value: '' }, serial ? '—' : 'Speed'), speeds.map((o) => option(o, g.speed))),
      el('select', {
        class: 'input', 'aria-label': `Medium of group ${n}`, disabled: serial,
        onchange: (e) => { g.medium = e.target.value; },
      }, el('option', { value: '' }, serial ? '—' : 'Medium'), media.map((o) => option(o, g.medium))),
      iconButton('i-trash', `Remove port group ${n}`, () => {
        componentForm.ports.splice(i, 1);
        renderPortRows();
        showFormError('#comp-error', '');
        renderComponentPreview();
      }, { extraClass: 'danger' }),
    );
  });
  $('#comp-ports').replaceChildren(...rows);
  $('#comp-ports-add').disabled = componentForm.ports.length >= limit('maxPortGroups', 16);
  updatePortsNote();
}

function updatePortsNote() {
  const total = componentForm.ports.reduce((n, g) => n + (Number.isInteger(g.count) && g.count > 0 ? g.count : 0), 0);
  const placed = componentForm.mode === 'edit' && placementsOf(componentForm.id).length > 0;
  $('#comp-ports-note').textContent = componentForm.ports.length
    ? `${plural(total, 'port')} in all, numbered in this order.${placed ? ' Links stay on their ports as you change the groups.' : ''}`
    : '';
}

function addPortRow() {
  const last = componentForm.ports.at(-1);
  const like = last && last.role !== 'oob' ? last : { speed: '1G', medium: 'copper' };
  componentForm.ports.push({ count: 1, role: 'downlink', speed: like.speed ?? '', medium: like.medium ?? '' });
  renderPortRows();
  renderComponentPreview();
  $('#comp-ports .port-row:last-child input')?.select();
}

// portMoves maps each port that survives the edit, by its old number, to its new number.
function portMoves() {
  const moves = new Map();
  let start = 0;
  for (const g of componentForm.ports) {
    if (g.from != null) {
      for (let k = 0; k < Math.min(g.was, g.count); k++) moves.set(g.from + k + 1, start + k + 1);
    }
    start += g.count;
  }
  return moves;
}

function readComponentForm() {
  const ports = componentForm.ports.map((g) => {
    const group = { count: g.count, role: g.role };
    for (const key of ['oob', 'speed', 'medium']) if (g[key]) group[key] = g[key];
    return group;
  });
  return {
    name: $('#comp-name').value.trim(),
    category: $('#comp-category').value,
    color: $('#comp-color').value.toLowerCase(),
    heightU: Number($('#comp-height').value),
    nics: ports.reduce((n, g) => n + (Number.isInteger(g.count) && g.count > 0 ? g.count : 0), 0),
    ports,
    psus: Number($('#comp-psus').value),
    psusC19: Number($('#comp-psus-c19').value),
    powerW: powerFormLocked() ? 0 : Number($('#comp-power').value),
    power: readPowerForm(),
  };
}

function componentFormError(c) {
  if (!c.name) return 'Give the component a name.';
  if (c.name.length > limit('maxNameLen', 100)) return `Keep the name under ${limit('maxNameLen', 100)} characters.`;
  if (!app.meta.categories.some((cat) => cat.id === c.category)) return 'Pick a category.';
  const powerProblem = Power.specProblem(readPowerSpec(), limit('maxPowerW', 100000));
  if (powerProblem) return powerProblem;
  if (!/^#[0-9a-f]{6}$/.test(c.color)) return 'Pick a color.';
  const ranges = [
    ['Height', c.heightU, 1, limit('maxRackU', 60)],
    ['C13 PSUs', c.psus, 0, limit('maxPsus', 32)],
    ['C19 PSUs', c.psusC19, 0, limit('maxPsus', 32)],
    ['Power', c.powerW, 0, limit('maxPowerW', 100000)],
  ];
  for (const [label, n, min, max] of ranges) {
    if (!Number.isInteger(n) || n < min || n > max) return `${label} must be a whole number from ${min} to ${max}.`;
  }
  if (c.psus + c.psusC19 > limit('maxPsus', 32)) return `A component can have up to ${limit('maxPsus', 32)} PSUs in all.`;
  const maxPorts = limit('maxNics', 1024);
  const bad = c.ports.findIndex((g) => !Number.isInteger(g.count) || g.count < 1 || g.count > maxPorts);
  if (bad >= 0) return `Port group ${bad + 1} needs a whole number of ports from 1 to ${maxPorts}.`;
  if (c.nics > maxPorts) return `A component can have up to ${maxPorts} network ports in all.`;
  if (componentForm.mode === 'edit') {
    const { id } = componentForm;
    for (const rack of app.state.racks) {
      const conflict = firstConflict(rack, (p) => (p.componentId === id ? c.heightU : heightOf(p)));
      if (conflict) return `That height doesn't fit where it's placed: ${conflict}`;
    }
    const moves = portMoves();
    const cut = app.state.links.flatMap((l) => [l.a, l.b])
      .find((e) => !moves.has(e.port) && locatePlacement(e.placementId)?.p.componentId === id);
    if (cut) return `${endName(cut)} is linked, and this change removes it. Remove its link first.`;
    const count = { c13: c.psus, c19: c.psusC19 };
    const unplug = app.state.powerLinks.map((w) => w.psu)
      .filter((r) => r.index > count[r.kind] && locatePlacement(r.placementId)?.p.componentId === id)
      .sort((x, y) => y.index - x.index)[0];
    if (unplug) {
      return `${psuName(unplug)} is plugged in. Unplug it before cutting ${unplug.kind.toUpperCase()} PSUs to ${count[unplug.kind]}.`;
    }
  }
  return '';
}

function renderComponentPreview() {
  const c = readComponentForm();
  const count = (n) => (Number.isInteger(n) && n > 0 ? n : 0);
  const heightU = Number.isInteger(c.heightU) && c.heightU > 0 ? c.heightU : 1;
  const face = { ...c, name: c.name || 'Component name', heightU, nics: count(c.nics), psus: count(c.psus), psusC19: count(c.psusC19) };
  const rows = Math.min(heightU, 4);
  $('#comp-preview').replaceChildren(
    el('div', { class: unitClass(face), style: { ...unitColors(face), '--rows': String(rows) } }, unitFace(face, '')),
  );
  $('#comp-preview-note').textContent = heightU > rows ? `Showing 4 of ${heightU}U.` : '';
  $('#comp-preview-note').hidden = heightU <= rows;
}

function onComponentSubmit(e) {
  e.preventDefault();
  const data = readComponentForm();
  const error = componentFormError(data);
  showFormError('#comp-error', error);
  if (error) return;

  const { mode, id } = componentForm;
  const moves = mode === 'edit' ? portMoves() : null;
  const { power, ...fields } = data;
  update((s) => {
    if (mode !== 'edit') {
      s.components.push({ id: newId('c'), ...fields, ...(power ? { power } : {}) });
      return;
    }
    const comp = s.components.find((c) => c.id === id);
    Object.assign(comp, fields);
    if (power) comp.power = power;
    else delete comp.power;
    // Links stay on their ports, whose numbers may have changed.
    const ours = new Set(placementsOf(id).map((p) => p.id));
    const follow = (e) => (ours.has(e.placementId) ? { ...e, port: moves.get(e.port) } : e);
    s.links = s.links.map((l) => ({ ...l, a: follow(l.a), b: follow(l.b) }));
  });
  $('#component-dialog').close();
  toast(mode === 'edit' ? `Saved ${data.name}.` : `Added ${data.name} to your library.`);
}

function onComponentCategoryChange() {
  if (!componentForm.colorTouched) $('#comp-color').value = categoryColor($('#comp-category').value);
}

async function deleteComponent(id) {
  const c = app.state.components.find((x) => x.id === id);
  const n = placementsOf(id).length;
  const rackCount = app.state.racks.filter((r) => r.placements.some((p) => p.componentId === id)).length;
  const times = n === 1 ? 'once' : `${n} times`;
  const ok = await confirmDialog({
    title: `Delete "${c.name}"?`,
    message: n
      ? `It's placed ${times}${rackCount > 1 ? ` across ${rackCount} racks` : ''}. `
        + `Deleting it also removes ${n === 1 ? 'that placement' : 'those placements'}, with their links and power cords.`
      : 'It will be removed from your library.',
    confirmLabel: 'Delete',
    danger: true,
  });
  if (!ok) return;
  update((s) => {
    s.components = s.components.filter((x) => x.id !== id);
    for (const r of s.racks) r.placements = r.placements.filter((p) => p.componentId !== id);
  });
  toast(`Deleted ${c.name}.`);
}

// ---- Component picker (opened from an empty U) ----

const picker = { rackId: null, u: 1 };

function openPicker(rackId, u) {
  Object.assign(picker, { rackId, u });
  const rack = rackById(rackId);
  const run = freeRunFrom(rack, u);
  $('#picker-title').textContent = app.state.racks.length > 1 ? `Add to ${rack.name} at U${u}` : `Add component at U${u}`;
  $('#picker-sub').textContent = `${run}U free from U${u} upward.`;
  $('#picker-label').value = '';
  renderPickerList(rack, run);
  $('#picker-dialog').showModal();
  $('#picker-label').focus();
}

function renderPickerList(rack, run) {
  const items = [
    ...app.meta.presets.map((c) => pickItem(rack, c, run, true)),
    ...app.state.components.map((c) => pickItem(rack, c, run, false)),
  ];
  if (!app.state.components.length) {
    items.push(el('p', { class: 'picker-empty' }, 'Want something else? Use Create Component in the sidebar.'));
  }
  $('#picker-list').replaceChildren(...items);
}

function pickItem(rack, c, run, builtin) {
  let reason = '';
  if (c.heightU > run) {
    reason = picker.u + run - 1 === rack.heightU
      ? `Needs ${c.heightU}U, only ${run}U left at the top of the rack`
      : `Needs ${c.heightU}U, only ${run}U free here`;
  }
  return el('button', { type: 'button', class: 'pick', disabled: Boolean(reason), onclick: () => placeComponent(c) },
    el('span', { class: 'swatch', style: { background: c.color }, 'aria-hidden': 'true' }),
    el('span', { class: 'pick-text' },
      el('span', { class: 'pick-name' }, c.name, builtin ? el('span', { class: 'badge' }, 'Built-in') : null),
      el('span', { class: 'pick-specs' }, specLine(c)),
    ),
    el('span', { class: 'pick-side' }, reason || uRange(picker.u, picker.u + c.heightU - 1)),
  );
}

function placeComponent(c) {
  $('#picker-dialog').close();
  addPlacement(picker.rackId, c, picker.u, $('#picker-label').value.trim());
}

function addPlacement(rackId, c, startU, label) {
  const rack = rackById(rackId);
  update(() => {
    rack.placements.push({ id: newId('p'), componentId: c.id, startU, ...(label && { label }) });
  });
  const at = where(rack, startU, startU + c.heightU - 1);
  toast(label ? `Placed ${label} at ${at}.` : `Placed ${c.name} at ${at}. Click it to add a label.`);
}

// movePlacement moves a placement to startU in rack toRackId (possibly another rack),
// optionally changing its label too.
function movePlacement(id, toRackId, startU, label = undefined) {
  const { rack: from, p } = locatePlacement(id);
  const to = rackById(toRackId);
  const moved = from !== to || p.startU !== startU;
  if (!moved && (label === undefined || label === (p.label ?? ''))) return;
  update(() => {
    p.startU = startU;
    if (label !== undefined) {
      if (label) p.label = label;
      else delete p.label;
    }
    if (from !== to) {
      from.placements = from.placements.filter((x) => x !== p);
      to.placements.push(p);
    }
  });
  toast(moved ? `Moved ${placementName(p)} to ${where(to, startU, topOf(p))}.` : `Saved ${placementName(p)}.`);
}

// ---- Placement dialog (label, move, remove) ----

let placementId = null;

function openPlacementDialog(id) {
  placementId = id;
  const { rack, p } = locatePlacement(id);
  const c = componentOf(p);
  const linked = linksOf(new Set([id])).reduce((n, l) => n + (l.a.placementId === id) + (l.b.placementId === id), 0);
  $('#placement-title').textContent = c.name;
  const plugged = cordsOf(new Set([id])).length;
  $('#placement-sub').textContent = [
    specLine(c),
    linked && `${linked} of ${plural(c.nics, 'port')} linked`,
    plugged && `${plugged} of ${psuKinds(c).length} PSUs plugged in`,
  ].filter(Boolean).join(' · ');
  $('#placement-label').value = p.label ?? '';
  $('#placement-rack').replaceChildren(...app.state.racks.map((r) => el('option', { value: r.id }, r.name)));
  $('#placement-rack').value = rack.id;
  $('#placement-rack-field').hidden = app.state.racks.length < 2;
  $('#placement-start').value = p.startU;
  fillPlacementPower(p, c);
  showFormError('#placement-error', '');
  updatePlacementHint();
  openConnections($('#placement-conn'), placementConnections(p), freeFor(p.id));
  $('#placement-dialog').showModal();
  $('#placement-label').focus();
}

function updatePlacementHint() {
  const { p } = locatePlacement(placementId);
  const target = rackById($('#placement-rack').value);
  const h = heightOf(p);
  const start = Number($('#placement-start').value);
  $('#placement-start').max = target.heightU;
  const spots = formatRanges(validStarts(target, h, p.id)) || 'none';
  const occupies = Number.isInteger(start) && start >= 1 ? `Occupies ${uRange(start, start + h - 1)}. ` : '';
  const inRack = app.state.racks.length > 1 ? ` in ${target.name}` : '';
  $('#placement-hint').textContent = `${occupies}Free bottom positions for this ${h}U unit${inRack}: ${spots}.`;
}

async function onPlacementSubmit(e) {
  e.preventDefault();
  const { p } = locatePlacement(placementId);
  const target = rackById($('#placement-rack').value);
  const startU = Number($('#placement-start').value);
  const error = Number.isInteger(startU)
    ? fitProblem(target, heightOf(p), startU, p.id)
    : 'The position must be a whole number.';
  const powerOverride = readPlacementPower();
  showFormError('#placement-error', error || placementPowerProblem(powerOverride));
  if (error || placementPowerProblem(powerOverride)) return;
  const plan = await confirmConnections('#placement-error');
  if (!plan) return;
  $('#placement-dialog').close();
  batch(() => {
    applyConnections(plan, placementName(p));
    movePlacement(p.id, target.id, startU, $('#placement-label').value.trim());
    setPlacementPower(p.id, powerOverride);
  });
}

// removePlacement is the placement dialog's Remove button; removePlacementById
// does the work, so a right-click menu can use it too.
function removePlacement() {
  removePlacementById(placementId);
}

function removePlacementById(id) {
  const { rack, p } = locatePlacement(id);
  const links = linksOf(new Set([p.id])).length;
  const cords = cordsOf(new Set([p.id])).length;
  update(() => {
    rack.placements = rack.placements.filter((x) => x !== p);
  });
  $('#placement-dialog').close();
  const also = [links && plural(links, 'link'), cords && plural(cords, 'power cord')].filter(Boolean).join(' and ');
  toast(`Removed ${placementName(p)} from ${rack.name}${also ? ` with its ${also}` : ''}.`);
}

// ---- Linking (rear view) ----
// Click a free port to start a link, then another to finish it. Clicking a
// linked port shows that link.

function onPortClick(end) {
  const link = linkAt(end);
  if (!linking) {
    if (link) openLinkDialog(link.id);
    else {
      linking = end;
      powering = null;
      render();
    }
  } else if (sameEnd(linking, end)) {
    linking = null;
    render();
  } else if (link) {
    toast(`${endName(end)} is already linked to ${endName(otherEnd(link, end))}.`, 'error');
    return;
  } else {
    const a = linking;
    linking = null;
    update((s) => {
      s.links.push({ id: newId('l'), a, b: end });
    });
    toast([`Linked ${endName(a)} to ${endName(end)}.`, ...linkNotes(a, end)].join(' '));
  }
  // Rendering replaced the port; keep keyboard focus on it.
  document.querySelector(`#rack-view .port[data-end="${CSS.escape(endKey(end))}"]`)?.focus();
}

// ---- Plugging in (rear view) ----
// Click a PSU and then an outlet of the same type, or the other way round, to
// connect them with a power cord. Clicking a plugged-in PSU or outlet shows its cord.

function onPsuClick(ref) {
  const cord = cordAtPsu(ref);
  if (powering?.outlet) {
    if (cord) {
      toast(`${psuName(ref)} is already plugged into ${outletName(cord.outlet)}.`, 'error');
      return;
    }
    plugIn(ref, powering.outlet);
  } else if (powering?.psu && psuKey(powering.psu) === psuKey(ref)) {
    cancelLinking();
  } else if (cord) {
    openCordDialog(cord.id);
  } else {
    powering = { psu: ref };
    linking = null;
    render();
  }
  document.querySelector(`#rack-view [data-psu="${CSS.escape(psuKey(ref))}"]`)?.focus();
}

function onOutletClick(ref) {
  const cord = cordAtOutlet(ref);
  if (powering?.psu) {
    if (cord) {
      toast(`${outletName(ref)} is already powering ${psuName(cord.psu)}.`, 'error');
      return;
    }
    plugIn(powering.psu, ref);
  } else if (powering?.outlet && outletKey(powering.outlet) === outletKey(ref)) {
    cancelLinking();
  } else if (cord) {
    openCordDialog(cord.id);
  } else {
    powering = { outlet: ref };
    linking = null;
    render();
  }
  document.querySelector(`#rack-view [data-outlet="${CSS.escape(outletKey(ref))}"]`)?.focus();
}

function plugIn(psu, outlet) {
  const kind = outletKind(outlet);
  if (kind !== psu.kind) {
    toast(`${psuName(psu)} needs a ${psu.kind.toUpperCase()} outlet, and ${outletName(outlet)} isn't one.`, 'error');
    return;
  }
  powering = null;
  update((s) => {
    s.powerLinks.push({ id: newId('w'), psu, outlet });
  });
  toast(`Plugged ${psuName(psu)} into ${outletName(outlet)}.`);
}

// cancelLinking stops making a link or power cord.
function cancelLinking() {
  if (!linking && !powering) return false;
  linking = powering = null;
  render();
  return true;
}

// The link dialog shows a network link or a power cord: its two ends, and a
// button to remove it.
let removeShownLink = null;

// refreshRouteControls shows how the cable in the link dialog is routed, and its length.
function refreshRouteControls(id) {
  const info = cableInfo(id);
  $('#link-auto').checked = !info?.manual;
  $('#link-length').textContent = info?.length
    ? `${info.length.text}${info.partial ? ' (to the top of the rack; the outside end isn\u2019t measured)' : ''}`
    : 'Length unknown';
}

function showLinkDialog(title, color, ends, remove, notes = [], id = null) {
  shownCableId = id;
  $('#link-route').hidden = !id;
  if (id) refreshRouteControls(id);
  $('#link-title').textContent = title;
  $('#link-notes').replaceChildren(...notes.map((n) => el('li', {}, n)));
  $('#link-ends').replaceChildren(...ends.map(([name, place]) => el('li', {},
    el('span', { class: 'link-end-name' }, name),
    el('span', { class: 'link-end-where' }, place))));
  $('#link-ends').style.setProperty('--cable', color);
  $('#link-remove').textContent = title === 'Power cord' ? 'Unplug' : 'Remove link';
  removeShownLink = remove;
  $('#link-dialog').showModal();
}

let shownCableId = null;

function openLinkDialog(id) {
  const link = app.state.links.find((l) => l.id === id);
  const describe = (e) => {
    if (isOutside(e)) return [e.external, 'Outside the plan'];
    const { rack, p } = locatePlacement(e.placementId);
    const c = componentOf(p);
    const kind = portKind(portSpecs(c)[e.port] ?? {});
    return [`${placementName(p)} · ${portName(c, e.port)}`, [`${rack.name}, ${uRange(p.startU, topOf(p))}`, kind].filter(Boolean).join(' · ')];
  };
  showLinkDialog('Network link', NETWORK_CABLE_COLOR, [describe(link.a), describe(link.b)], () => {
    update((s) => {
      s.links = s.links.filter((l) => l.id !== id);
    });
    toast(`Removed the link between ${endName(link.a)} and ${endName(link.b)}.`);
  }, linkNotes(link.a, link.b), id);
}

function openCordDialog(id) {
  const cord = app.state.powerLinks.find((w) => w.id === id);
  const kind = (isOutside(cord.psu) ? outletKind(cord.outlet) : cord.psu.kind).toUpperCase();
  const psuEnd = () => {
    if (isOutside(cord.psu)) return [cord.psu.external, 'Outside the plan'];
    const { rack, p } = locatePlacement(cord.psu.placementId);
    return [`${placementName(p)} · ${kind} PSU ${cord.psu.index}`, `${rack.name}, ${uRange(p.startU, topOf(p))}`];
  };
  const outletEnd = () => {
    if (isOutside(cord.outlet)) return [cord.outlet.external, 'Outside the plan'];
    const { rack, d } = locatePdu(cord.outlet.pduId);
    return [`${pduName(rack, d)} · outlet ${outletNumber(d, cord.outlet.index)} (${kind})`, `${rack.name}, ${d.side} side`];
  };
  showLinkDialog('Power cord', cordColor(cord), [psuEnd(), outletEnd()], () => {
    update((s) => {
      s.powerLinks = s.powerLinks.filter((w) => w.id !== id);
    });
    toast(`Unplugged ${psuName(cord.psu)} from ${outletName(cord.outlet)}.`);
  }, [], id);
}

function removeLink() {
  $('#link-dialog').close();
  removeShownLink?.();
  removeShownLink = null;
}

// ---- Connections (placement and PDU dialogs) ----
// The dialogs list a unit's ports and PSUs, or a PDU's outlets, each with what
// it connects to as text. One interface shows at a time, picked from a
// dropdown, or all of them at once. The text is matched against the names of
// the ports, outlets and PSUs it could connect to (offered as suggestions),
// and saving turns the changes into links and power cords.

// conn is the editor in the open dialog: its section element, the interfaces
// ({ key, group, name, detail, current, list, end, kind }), and the text being
// edited for each, by key.
const conn = { root: null, items: [], draft: new Map(), selected: null, all: false };

const normText = (s) => s.trim().replace(/\s+/g, ' ').toLowerCase();

// unitRef names a placement for connection text: its label, or else its
// component's name, adding where it is when another placement shares the name.
const shortName = (p) => p.label || componentOf(p).name;

function unitRef(p) {
  const name = shortName(p);
  const twins = app.state.racks.flatMap((r) => r.placements).filter((x) => shortName(x) === name).length;
  if (twins < 2) return name;
  const { rack } = locatePlacement(p.id);
  return `${name} [${rack.name} U${p.startU}]`;
}

function pduRef(rack, d) {
  const name = pduName(rack, d);
  const twins = app.state.racks.flatMap((r) => r.pdus.map((x) => pduName(r, x))).filter((n) => n === name).length;
  return twins < 2 ? name : `${name} [${rack.name}]`;
}

const portRef = (p, port) => `${unitRef(p)} · ${portName(componentOf(p), port)}`;
const psuRef = (p, r) => `${unitRef(p)} · ${r.kind.toUpperCase()} PSU ${r.index}`;
const outletRef = (rack, d, index) => `${pduRef(rack, d)} · outlet ${outletNumber(d, index)}`;

// Everything a connection can reach, by type, each { text, ref }: network
// ports ('port'), PSUs ('psu-c13', 'psu-c19') and outlets ('outlet-c13', 'outlet-c19').
function connectionTargets() {
  const targets = { port: [], 'psu-c13': [], 'psu-c19': [], 'outlet-c13': [], 'outlet-c19': [] };
  for (const rack of app.state.racks) {
    for (const p of rack.placements) {
      const c = componentOf(p);
      for (let port = 1; port <= c.nics; port++) {
        targets.port.push({ text: portRef(p, port), ref: { placementId: p.id, port } });
      }
      const n = { c13: 0, c19: 0 };
      for (const kind of psuKinds(c)) {
        const ref = { placementId: p.id, kind, index: ++n[kind] };
        targets[`psu-${kind}`].push({ text: psuRef(p, ref), ref });
      }
    }
    for (const d of rack.pdus) {
      pduOutlets(d).forEach((kind, i) => {
        targets[`outlet-${kind}`].push({ text: outletRef(rack, d, i + 1), ref: { pduId: d.id, index: i + 1 } });
      });
    }
  }
  return targets;
}

// openConnections fills a dialog's connections section. free(type, ref) says
// whether a target can be offered as a suggestion.
function openConnections(root, items, free) {
  const targets = connectionTargets();
  Object.assign(conn, {
    root, items, targets, all: false,
    selected: items[0]?.key ?? null,
    draft: new Map(items.map((i) => [i.key, i.current])),
  });
  root.hidden = items.length === 0;
  const lists = [...new Set(items.map((i) => i.list))];
  root.querySelector('.conn-lists').replaceChildren(...lists.map((type) => el('datalist', { id: `conn-${type}` },
    targets[type].filter((t) => free(type, t.ref)).map((t) => el('option', { value: t.text })))));
  renderConnections();
}

function renderConnections() {
  const { root, items, all } = conn;
  if (!items.length) return;
  const toggle = root.querySelector('.conn-toggle');
  toggle.textContent = all ? 'Show one' : `Edit all (${items.length})`;
  toggle.setAttribute('aria-expanded', String(all));
  const field = (item) => el('input', {
    class: 'input',
    list: `conn-${item.list}`,
    value: conn.draft.get(item.key),
    placeholder: 'Not connected',
    autocomplete: 'off',
    spellcheck: 'false',
    'data-key': item.key,
    'aria-label': `${item.name} connects to`,
    oninput: (e) => {
      conn.draft.set(item.key, e.target.value);
      e.target.classList.remove('invalid');
      const option = root.querySelector(`.conn-one option[value="${CSS.escape(item.key)}"]`);
      if (option) option.textContent = optionText(item);
    },
  });
  const groups = [...new Set(items.map((i) => i.group))];
  if (all) {
    root.querySelector('.conn-body').replaceChildren(el('div', { class: 'conn-all' }, groups.flatMap((g) => [
      el('h4', { class: 'conn-group-title' }, g),
      ...items.filter((i) => i.group === g).map((i) => el('div', { class: 'conn-row' },
        el('span', { class: 'conn-name' }, i.name, i.detail && el('span', { class: 'conn-detail', title: i.detail }, i.detail)),
        field(i))),
    ])));
    return;
  }
  const item = items.find((i) => i.key === conn.selected);
  root.querySelector('.conn-body').replaceChildren(el('div', { class: 'conn-one' },
    el('select', {
      class: 'input',
      'aria-label': 'Interface',
      onchange: (e) => {
        conn.selected = e.target.value;
        renderConnections();
        root.querySelector('.conn-one input').focus();
      },
    }, groups.map((g) => el('optgroup', { label: g }, items.filter((i) => i.group === g)
      .map((i) => el('option', { value: i.key, selected: i.key === conn.selected }, optionText(i)))))),
    field(item)));
}

// optionText labels an interface in the dropdown, marking those connected.
function optionText(i) {
  return `${i.name}${i.detail ? ` (${i.detail})` : ''}${conn.draft.get(i.key).trim() ? ' — connected' : ''}`;
}

function toggleAllConnections() {
  conn.all = !conn.all;
  renderConnections();
  conn.root.querySelector(conn.all ? '.conn-all input' : '.conn-one select')?.focus();
}

// planConnections works out the links and power cords after the edits, or
// the first problem. Each changed interface loses what it was connected to,
// then gets what its text names, if that's free. Text that names nothing in
// the plan connects it to something outside the plan; those are listed in
// outside, for the dialog to confirm.
function planConnections() {
  let links = app.state.links;
  let cords = app.state.powerLinks;
  const changed = conn.items.filter((i) => normText(conn.draft.get(i.key)) !== normText(i.current));
  const drop = (i) => {
    if (i.end.port) links = links.filter((l) => !sameEnd(l.a, i.end) && !sameEnd(l.b, i.end));
    else if (i.end.kind) cords = cords.filter((w) => psuKey(w.psu) !== psuKey(i.end));
    else cords = cords.filter((w) => outletKey(w.outlet) !== outletKey(i.end));
  };
  changed.forEach(drop);
  const fail = (i, message) => {
    conn.selected = i.key;
    return { error: `${i.name}: ${message}`, key: i.key };
  };
  const outside = [];
  for (const i of changed) {
    const text = conn.draft.get(i.key);
    if (!normText(text)) continue;
    const match = conn.targets[i.list].find((t) => normText(t.text) === normText(text));
    if (!match) {
      const other = Object.values(conn.targets).flat().find((t) => normText(t.text) === normText(text));
      const want = { port: 'a network port', 'outlet-c13': 'a C13 outlet', 'outlet-c19': 'a C19 outlet',
        'psu-c13': 'a C13 PSU', 'psu-c19': 'a C19 PSU' }[i.list];
      if (other) return fail(i, `${text.trim()} isn't ${want}.`);
      const maxLen = limit('maxNameLen', 100);
      if (text.trim().length > maxLen) return fail(i, `keep it under ${maxLen} characters.`);
      const there = { external: text.trim().replace(/\s+/g, ' ') };
      outside.push({ item: i, text: there.external });
      if (i.list === 'port') links = [...links, { id: newId('l'), a: i.end, b: there }];
      else if (i.end.kind) cords = [...cords, { id: newId('w'), psu: i.end, outlet: there }];
      else cords = [...cords, { id: newId('w'), psu: there, outlet: i.end }];
      continue;
    }
    const t = match.ref;
    if (i.list === 'port') {
      if (sameEnd(t, i.end)) return fail(i, "a port can't be linked to itself.");
      const taken = links.find((l) => sameEnd(l.a, t) || sameEnd(l.b, t));
      if (taken) return fail(i, `${match.text} is already linked to ${endName(otherEnd(taken, t))}.`);
      links = [...links, { id: newId('l'), a: i.end, b: t }];
    } else if (i.end.kind) {
      const taken = cords.find((w) => outletKey(w.outlet) === outletKey(t));
      if (taken) return fail(i, `${match.text} is already powering ${psuName(taken.psu)}.`);
      cords = [...cords, { id: newId('w'), psu: i.end, outlet: t }];
    } else {
      const taken = cords.find((w) => psuKey(w.psu) === psuKey(t));
      if (taken) return fail(i, `${match.text} is already plugged into ${outletName(taken.outlet)}.`);
      cords = [...cords, { id: newId('w'), psu: t, outlet: i.end }];
    }
  }
  return { links, powerLinks: cords, count: changed.length, outside };
}

// checkConnections plans the edits, showing the first problem in errorSelector
// and on its interface. It returns the plan, or null.
function checkConnections(errorSelector) {
  if (!conn.items.length) return { count: 0 };
  const plan = planConnections();
  if (plan.error) {
    renderConnections();
    showFormError(errorSelector, plan.error);
    const input = conn.root.querySelector(`input[data-key="${CSS.escape(plan.key)}"]`);
    input?.classList.add('invalid');
    input?.focus();
    return null;
  }
  return plan;
}

// confirmConnections checks the edits like checkConnections, then asks before
// saving any that name nothing in the plan. It resolves to the plan, or null.
async function confirmConnections(errorSelector) {
  const plan = checkConnections(errorSelector);
  if (!plan?.outside?.length) return plan;
  const [first] = plan.outside;
  const many = plan.outside.length > 1;
  const ok = await confirmDialog({
    title: many ? 'These aren\'t in the plan' : 'That isn\'t in the plan',
    message: many
      ? `These don't match any port, PSU or outlet in the plan: ${plan.outside.map((o) => `${o.item.name} to "${o.text}"`).join('; ')}. `
        + 'Save them as connections to things outside the plan?'
      : `${first.item.name}: "${first.text}" doesn't match any port, PSU or outlet in the plan. `
        + 'Save it as a connection to something outside the plan?',
    confirmLabel: 'Save anyway',
  });
  if (ok) return plan;
  conn.selected = first.item.key;
  renderConnections();
  conn.root.querySelector(`input[data-key="${CSS.escape(first.item.key)}"]`)?.focus();
  return null;
}

function applyConnections(plan, what) {
  if (!plan.count) return;
  update((s) => {
    s.links = plan.links;
    s.powerLinks = plan.powerLinks;
  });
  toast(`Updated ${plural(plan.count, 'connection')} on ${what}.`);
}

// placementConnections lists a placed unit's network ports and PSUs.
function placementConnections(p) {
  const c = componentOf(p);
  const specs = portSpecs(c);
  const ports = specs.slice(1).map((g, i) => {
    const end = { placementId: p.id, port: i + 1 };
    const link = linkAt(end);
    const other = link && otherEnd(link, end);
    const found = other && !isOutside(other) && locatePlacement(other.placementId);
    return {
      key: `port-${end.port}`, group: 'Network ports', name: portName(c, end.port).replace(/^port/, 'Port'), detail: portKind(g),
      current: found ? portRef(found.p, other.port) : isOutside(other) ? other.external : '', list: 'port', end,
    };
  });
  const n = { c13: 0, c19: 0 };
  const psus = psuKinds(c).map((kind) => {
    const end = { placementId: p.id, kind, index: ++n[kind] };
    const cord = cordAtPsu(end);
    const pdu = cord && !isOutside(cord.outlet) && locatePdu(cord.outlet.pduId);
    return {
      key: `psu-${kind}-${end.index}`, group: 'PSUs', name: `${kind.toUpperCase()} PSU ${end.index}`, detail: '',
      current: pdu ? outletRef(pdu.rack, pdu.d, cord.outlet.index) : isOutside(cord?.outlet) ? cord.outlet.external : '',
      list: `outlet-${kind}`, end,
    };
  });
  return [...ports, ...psus];
}

// pduConnections lists a PDU's outlets, in number order.
function pduConnections(d) {
  return pduOutlets(d).map((kind, i) => {
    const end = { pduId: d.id, index: i + 1 };
    const cord = cordAtOutlet(end);
    const unit = cord && !isOutside(cord.psu) && locatePlacement(cord.psu.placementId);
    const number = outletNumber(d, end.index);
    return {
      key: `outlet-${end.index}`, group: 'Outlets', name: `Outlet ${number}`, detail: kind.toUpperCase(), number,
      current: unit ? psuRef(unit.p, cord.psu) : isOutside(cord?.psu) ? cord.psu.external : '', list: `psu-${kind}`, end,
    };
  }).sort((a, b) => a.number - b.number);
}

// A target is offered when it's free, or already connected to the unit or PDU being edited.
function freeFor(ownerId) {
  return (type, ref) => {
    if (type === 'port') {
      const link = linkAt(ref);
      return !link || link.a.placementId === ownerId || link.b.placementId === ownerId;
    }
    if (type.startsWith('outlet')) {
      const cord = cordAtOutlet(ref);
      return !cord || cord.psu.placementId === ownerId;
    }
    const cord = cordAtPsu(ref);
    return !cord || cord.outlet.pduId === ownerId;
  };
}

// ---- PDU dialog (add / edit / delete) ----

const pduForm = { rackId: null, pduId: null, color: null, resetOrder: false };

function openPduDialog(rackId, pduId, side = 'left') {
  const rack = rackById(rackId);
  const d = rack.pdus.find((x) => x.id === pduId);
  Object.assign(pduForm, {
    rackId, pduId, color: d?.color ?? null, resetOrder: false,
    numbering: d?.numbering === 'descending' ? 'descending' : 'ascending',
  });
  syncPduColor();
  syncPduNumbering();
  $('#pdu-show-numbers').checked = !d?.hideNumbers; // numbers show unless turned off
  $('#pdu-order-note').hidden = !d?.outlets;
  $('#pdu-title').textContent = d ? `Edit ${pduName(rack, d)}` : 'Add PDU';
  $('#pdu-sub').textContent = `${rack.name} · mounted vertically on the side, taking no rack units.`;
  $('#pdu-submit').textContent = d ? 'Save' : 'Add PDU';
  $('#pdu-delete').hidden = !d;
  $('#pdu-label').value = d?.label ?? '';
  for (const option of $('#pdu-side').options) {
    const full = pdusOn(rack, option.value).filter((x) => x !== d).length >= maxPdusPerSide();
    option.disabled = full;
    option.textContent = `${sideName(option.value)}${full ? ' (full)' : ''}`;
  }
  $('#pdu-side').value = d?.side ?? side;
  $('#pdu-c13').value = d?.c13 ?? 20;
  $('#pdu-c19').value = d?.c19 ?? 4;
  $('#pdu-feed').value = d?.feed ?? '';
  $('#pdu-rating').value = d?.ratingA ?? '';
  $('#pdu-continuous').checked = d?.usableFraction === 1;
  for (const input of [$('#pdu-c13'), $('#pdu-c19')]) input.max = limit('maxOutlets', 64);
  showFormError('#pdu-error', '');
  openConnections($('#pdu-conn'), d ? pduConnections(d) : [], freeFor(d?.id));
  $('#pdu-dialog').showModal();
  $('#pdu-label').focus();
}

// syncPduNumbering shows the chosen numbering direction.
function syncPduNumbering() {
  for (const b of document.querySelectorAll('#pdu-form [data-numbering]')) {
    b.setAttribute('aria-pressed', String(b.dataset.numbering === pduForm.numbering));
  }
  $('#pdu-numbering-hint').textContent = pduForm.numbering === 'descending'
    ? 'Outlet 1 is at the bottom, counting up toward the top.'
    : 'Outlet 1 is at the top, counting up toward the bottom.';
}

// syncPduColor shows the chosen color, or the default one, in the picker.
function syncPduColor() {
  $('#pdu-color').value = pduForm.color ?? DEFAULT_PDU_COLOR;
  $('#pdu-color-default').setAttribute('aria-pressed', String(!pduForm.color));
}

function pduFormError(rack, d) {
  const maxOutlets = limit('maxOutlets', 64);
  if (d.label.length > limit('maxLabelLen', 64)) return `Keep the label under ${limit('maxLabelLen', 64)} characters.`;
  const others = pdusOn(rack, d.side).filter((x) => x.id !== pduForm.pduId);
  if (others.length >= maxPdusPerSide()) return `The ${d.side} side already has ${maxPdusPerSide()} PDUs.`;
  for (const [label, n] of [['C13 outlets', d.c13], ['C19 outlets', d.c19]]) {
    if (!Number.isInteger(n) || n < 0 || n > maxOutlets) return `${label} must be a whole number from 0 to ${maxOutlets}.`;
  }
  if (d.c13 + d.c19 === 0) return 'A PDU needs at least one outlet.';
  if (d.ratingA !== 0 && !(d.ratingA > 0 && d.ratingA <= 1000)) return 'The input rating must be above 0 and at most 1000 A, or empty for the session default.';
  return '';
}

async function onPduSubmit(e) {
  e.preventDefault();
  const rack = rackById(pduForm.rackId);
  const data = {
    side: $('#pdu-side').value,
    label: $('#pdu-label').value.trim(),
    c13: Number($('#pdu-c13').value),
    c19: Number($('#pdu-c19').value),
    feed: $('#pdu-feed').value,
    ratingA: $('#pdu-rating').value.trim() === '' ? 0 : Number($('#pdu-rating').value),
    continuous: $('#pdu-continuous').checked,
  };
  const error = pduFormError(rack, data);
  showFormError('#pdu-error', error);
  if (error) return;
  const plan = await confirmConnections('#pdu-error');
  if (!plan) return;

  const existing = rack.pdus.find((x) => x.id === pduForm.pduId);
  batch(() => savePdu(rack, existing, data, plan));
}

function savePdu(rack, existing, data, plan) {
  // Connections name outlets as they are now, so they go in before any change of counts or order.
  if (existing) applyConnections(plan, pduName(rack, existing));
  const { label, feed, ratingA, continuous, ...rest } = data;
  const keptUsable = existing?.usableFraction !== undefined && existing.usableFraction !== 1 ? existing.usableFraction : null;
  const outlets = existing?.outlets && !pduForm.resetOrder && fitOutlets(pduOutlets(existing), data.c13, data.c19);
  const custom = outlets && outlets.some((k, i) => k !== defaultOutlets(data.c13, data.c19)[i]);
  const fields = {
    ...rest,
    ...(label && { label }),
    ...(pduForm.color && { color: pduForm.color }),
    ...(custom && { outlets }),
    ...(pduForm.numbering === 'descending' && { numbering: 'descending' }),
    ...(!$('#pdu-show-numbers').checked && { hideNumbers: true }),
    ...(feed && { feed }),
    ...(ratingA > 0 && { ratingA }),
    ...(keptUsable ? { usableFraction: keptUsable } : continuous && { usableFraction: 1 }),
  };
  update((s) => {
    if (!existing) {
      rack.pdus.push({ id: newId('d'), ...fields });
      return;
    }
    const before = pduOutlets(existing);
    delete existing.label;
    delete existing.color;
    delete existing.outlets;
    delete existing.numbering;
    delete existing.hideNumbers;
    delete existing.feed;
    delete existing.ratingA;
    delete existing.usableFraction;
    if (existing.side !== fields.side) {
      // Moving sides: it goes on the outside of its new side.
      rack.pdus = [...rack.pdus.filter((x) => x !== existing), Object.assign(existing, fields)];
    } else Object.assign(existing, fields);
    renumberCords(s, existing.id, matchOutlets(before, pduOutlets(existing)));
  });
  $('#pdu-dialog').close();
  const d = rack.pdus.find((x) => x.id === pduForm.pduId) ?? rack.pdus.at(-1);
  toast(existing ? `Saved ${pduName(rack, d)}.` : `Added ${pduName(rack, d)} to ${rack.name}.`);
}

function deletePdu() {
  deletePduById(pduForm.rackId, pduForm.pduId);
}

function deletePduById(rackId, pduId) {
  const rack = rackById(rackId);
  const d = rack.pdus.find((x) => x.id === pduId);
  const name = pduName(rack, d);
  const cords = cordsOf(new Set([d.id])).length;
  update(() => {
    rack.pdus = rack.pdus.filter((x) => x !== d);
  });
  $('#pdu-dialog').close();
  toast(`Deleted ${name} from ${rack.name}${cords ? `, unplugging ${plural(cords, 'power cord')}` : ''}.`);
}

// ---- Rearranging PDU outlets ----
// An outlet can be dragged to another spot on its PDU (the others shift to
// make room), or moved one step at a time with the arrow keys. Power cords
// move with their outlets.

let outletDrag = null;

// setOutlets rearranges a PDU's outlets: from lists, in the new order, the
// old position of each outlet (from 0). It returns whether anything moved.
function setOutlets(rackId, pduId, from) {
  const d = rackById(rackId).pdus.find((x) => x.id === pduId);
  if (from.every((i, j) => i === j)) return false;
  const old = pduOutlets(d);
  const order = from.map((i) => old[i]);
  const moved = [];
  from.forEach((i, j) => {
    moved[i] = j;
  });
  update((s) => {
    if (order.every((k, i) => k === defaultOutlets(d.c13, d.c19)[i])) delete d.outlets;
    else d.outlets = order;
    renumberCords(s, pduId, moved);
  });
  return true;
}

const outletButtons = (pduId) =>
  [...document.querySelectorAll(`#rack-view .pdu[data-pdu-id="${CSS.escape(pduId)}"] .outlet`)];

function onOutletKey(e, rackId, pduId, i) {
  const step = { ArrowUp: -1, ArrowDown: 1 }[e.key];
  if (!step) return;
  e.preventDefault();
  const count = pduOutlets(rackById(rackId).pdus.find((x) => x.id === pduId)).length;
  const j = i + step;
  if (j < 0 || j >= count) return;
  const from = [...Array(count).keys()];
  [from[i], from[j]] = [from[j], from[i]];
  setOutlets(rackId, pduId, from);
  outletButtons(pduId)[j]?.focus();
}

function beginOutletDrag(e, rackId, pduId) {
  if (e.button !== 0 || outletDrag || drag) return;
  const node = e.currentTarget;
  outletDrag = {
    rackId, pduId, node,
    grid: node.parentElement,
    from: [...node.parentElement.children].indexOf(node),
    pointerId: e.pointerId,
    startX: e.clientX,
    startY: e.clientY,
    active: false,
  };
  document.addEventListener('pointermove', onOutletDragMove);
  document.addEventListener('pointerup', onOutletDragEnd);
  document.addEventListener('pointercancel', onOutletDragEnd);
}

// While dragging, the outlet itself moves to the spot nearest the pointer, so
// the PDU always shows the order a drop would give.
function onOutletDragMove(e) {
  const od = outletDrag;
  if (e.pointerId !== od.pointerId) return;
  if (!od.active) {
    if (Math.hypot(e.clientX - od.startX, e.clientY - od.startY) < DRAG_THRESHOLD_PX) return;
    od.active = true;
    od.node.classList.add('lifted');
    document.body.classList.add('dragging');
  }
  e.preventDefault();
  // Leaving the strip runs a cord from the outlet instead of moving it.
  const strip = od.node.closest('.pdu').getBoundingClientRect();
  if (e.clientX < strip.left - OUTLET_LEAVE_PX || e.clientX > strip.right + OUTLET_LEAVE_PX
    || e.clientY < strip.top - OUTLET_LEAVE_PX || e.clientY > strip.bottom + OUTLET_LEAVE_PX) {
    const { node, grid, from } = od;
    node.remove();
    grid.insertBefore(node, grid.children[from] ?? null);
    endOutletDrag();
    beginWire(e, node, true);
    return;
  }
  const outlets = [...od.grid.children];
  let nearest = od.node;
  let best = Infinity;
  for (const o of outlets) {
    const box = o.getBoundingClientRect();
    const dist = Math.hypot(box.left + box.width / 2 - e.clientX, box.top + box.height / 2 - e.clientY);
    if (dist < best) [nearest, best] = [o, dist];
  }
  if (nearest === od.node) return;
  const ahead = outlets.indexOf(nearest) > outlets.indexOf(od.node);
  nearest[ahead ? 'after' : 'before'](od.node);
  // Numbers go with positions, not outlets.
  const all = [...od.grid.children];
  const descending = od.grid.dataset.numbering === 'descending';
  all.forEach((n, j) => {
    n.dataset.num = String(descending ? all.length - j : j + 1);
  });
}

function onOutletDragEnd(e) {
  const od = outletDrag;
  if (e.pointerId !== od.pointerId) return;
  endOutletDrag();
  if (!od.active) return; // a plain click: it plugs in a PSU
  suppressNextClick();
  if (e.type === 'pointercancel') {
    render();
    return;
  }
  const from = [...od.grid.children].map((n) => Number(n.dataset.index));
  const to = [...od.grid.children].indexOf(od.node);
  const d = rackById(od.rackId).pdus.find((x) => x.id === od.pduId);
  const [was, now] = [outletNumber(d, od.from + 1), outletNumber(d, to + 1)];
  if (setOutlets(od.rackId, od.pduId, from)) {
    toast(`Moved ${od.node.dataset.kind.toUpperCase()} outlet ${was} to outlet ${now}.`);
  } else render();
}

function endOutletDrag() {
  outletDrag.node.classList.remove('lifted');
  document.body.classList.remove('dragging');
  document.removeEventListener('pointermove', onOutletDragMove);
  document.removeEventListener('pointerup', onOutletDragEnd);
  document.removeEventListener('pointercancel', onOutletDragEnd);
  outletDrag = null;
}

// cancelOutletDrag (Escape) puts the outlets back where they were.
function cancelOutletDrag() {
  if (!outletDrag?.active) return false;
  endOutletDrag();
  suppressNextClick();
  render();
  toast('Drag cancelled.');
  return true;
}

// ---- Dragging cables (rear view) ----
// Dragging from a free port, PSU or outlet runs a new cable from it: drop it
// on a free port (for a network link) or on an outlet or PSU of the same type
// (for a power cord). Dragging from one that's connected picks up that end of
// its cable, to plug it in somewhere else; the far end stays where it is.
// Dropping anywhere else, or Escape, leaves everything as it was.

const OUTLET_LEAVE_PX = 12; // how far past its PDU an outlet drag turns into running a cord

let wire = null;
let wireScrollFrame = 0;

// endOf reads which port, PSU or outlet a button is: { type, ref }.
function endOf(node) {
  if (node.matches('.port')) {
    const key = node.dataset.end;
    const i = key.lastIndexOf('#');
    return { type: 'port', ref: { placementId: key.slice(0, i), port: Number(key.slice(i + 1)) } };
  }
  if (node.matches('.psu-port')) {
    const key = node.dataset.psu;
    const j = key.lastIndexOf('#');
    const i = key.lastIndexOf('#', j - 1);
    return { type: 'psu', ref: { placementId: key.slice(0, i), kind: key.slice(i + 1, j), index: Number(key.slice(j + 1)) } };
  }
  const key = node.dataset.outlet;
  const i = key.lastIndexOf('#');
  return { type: 'outlet', ref: { pduId: key.slice(0, i), index: Number(key.slice(i + 1)) } };
}

const endKeyOf = (t) => ({ port: endKey, psu: psuKey, outlet: outletKey }[t.type](t.ref));
const sameWireEnd = (x, y) => x.type === y.type && endKeyOf(x) === endKeyOf(y);
const wireEndName = (t) => ({ port: endName, psu: psuName, outlet: outletName }[t.type](t.ref));

function wireNode(t) {
  const attr = { port: 'data-end', psu: 'data-psu', outlet: 'data-outlet' }[t.type];
  return document.querySelector(`#rack-view [${attr}="${CSS.escape(endKeyOf(t))}"]`);
}

// connectionAt returns the link or cord at a port, PSU or outlet, if any.
function connectionAt(t) {
  return { port: linkAt, psu: cordAtPsu, outlet: cordAtOutlet }[t.type](t.ref);
}

// farEnd returns the other end of the link or cord at t.
function farEnd(item, t) {
  if (t.type === 'port') return { type: 'port', ref: otherEnd(item, t.ref) };
  return t.type === 'psu' ? { type: 'outlet', ref: item.outlet } : { type: 'psu', ref: item.psu };
}

// planWire says what dropping on t would do: { text } if it's fine, { same }
// if it changes nothing, or { problem }.
function planWire(w, t) {
  const { fixed } = w;
  if (w.item && sameWireEnd(t, w.src)) return { same: true, text: 'Where it is now' };
  if (fixed.type === 'port') {
    if (t.type !== 'port') return { problem: 'A network cable goes to a network port.' };
    if (sameEnd(t.ref, fixed.ref)) return { problem: "A port can't be linked to itself." };
    const taken = linkAt(t.ref);
    if (taken) return { problem: `${endName(t.ref)} is already linked to ${endName(otherEnd(taken, t.ref))}.` };
    return { text: `Link to ${endName(t.ref)}` };
  }
  const psu = fixed.type === 'psu' ? fixed.ref : t.ref;
  const outlet = fixed.type === 'psu' ? t.ref : fixed.ref;
  const want = fixed.type === 'psu' ? 'outlet' : 'psu';
  const kind = fixed.ref.kind ?? outletKind(fixed.ref);
  if (t.type !== want) {
    return { problem: want === 'outlet' ? 'A PSU plugs into a PDU outlet.' : 'An outlet powers a PSU.' };
  }
  if (kind && (t.ref.kind ?? outletKind(t.ref)) !== kind) {
    return { problem: `A ${kind.toUpperCase()} ${fixed.type === 'psu' ? 'PSU needs a' : 'outlet takes a'} ${kind.toUpperCase()} ${want === 'outlet' ? 'outlet' : 'PSU'}.` };
  }
  const taken = connectionAt(t);
  if (taken) {
    return { problem: want === 'outlet'
      ? `${outletName(outlet)} is already powering ${psuName(taken.psu)}.`
      : `${psuName(psu)} is already plugged into ${outletName(taken.outlet)}.` };
  }
  return { text: want === 'outlet' ? `Plug into ${outletName(outlet)}` : `Power ${psuName(psu)}` };
}

// applyWire makes the change a drop on t stands for.
function applyWire(w, t) {
  const { fixed, item, src } = w;
  if (fixed.type === 'port') {
    if (item) {
      update((s) => {
        const l = s.links.find((x) => x.id === item.id);
        if (sameEnd(l.a, src.ref)) l.a = t.ref;
        else l.b = t.ref;
      });
      toast([`Moved the link from ${endName(src.ref)} to ${endName(t.ref)}.`, ...linkNotes(fixed.ref, t.ref)].join(' '));
    } else {
      update((s) => {
        s.links.push({ id: newId('l'), a: fixed.ref, b: t.ref });
      });
      toast([`Linked ${endName(fixed.ref)} to ${endName(t.ref)}.`, ...linkNotes(fixed.ref, t.ref)].join(' '));
    }
    return;
  }
  if (!item) {
    if (fixed.type === 'psu') plugIn(fixed.ref, t.ref);
    else plugIn(t.ref, fixed.ref);
    return;
  }
  update((s) => {
    const cord = s.powerLinks.find((x) => x.id === item.id);
    if (src.type === 'psu') cord.psu = t.ref;
    else cord.outlet = t.ref;
  });
  toast(`Moved the power cord from ${wireEndName(src)} to ${wireEndName(t)}.`);
}

function beginWire(e, node, now = false) {
  hideCableTip();
  // An outlet drag that leaves its PDU hands over mid-move (now), when there's no button to check.
  if ((!now && e.button !== 0) || wire || drag || outletDrag || !isRear()) return;
  wire = {
    node,
    src: endOf(node),
    pointerId: e.pointerId,
    startX: e.clientX,
    startY: e.clientY,
    x: e.clientX,
    y: e.clientY,
    active: false,
  };
  document.addEventListener('pointermove', onWireMove);
  document.addEventListener('pointerup', onWireEnd);
  document.addEventListener('pointercancel', onWireEnd);
  if (now) {
    activateWire();
    updateWire();
  }
}

function onWireMove(e) {
  if (e.pointerId !== wire.pointerId) return;
  wire.x = e.clientX;
  wire.y = e.clientY;
  if (!wire.active) {
    if (Math.hypot(wire.x - wire.startX, wire.y - wire.startY) < DRAG_THRESHOLD_PX) return;
    activateWire();
  }
  e.preventDefault();
  updateWire();
  updateWireScroll();
}

function activateWire() {
  const w = wire;
  w.active = true;
  w.item = connectionAt(w.src);
  w.fixed = w.item ? farEnd(w.item, w.src) : w.src;
  linking = powering = null;
  // The cable being moved is hidden while its end is carried around.
  if (w.item) {
    for (const node of document.querySelectorAll(`#rack-view .cable[data-link-id="${CSS.escape(w.item.id)}"]`)) {
      node.classList.add('moving');
    }
  }
  const color = !w.item ? (w.fixed.type === 'port' ? NETWORK_CABLE_COLOR : DEFAULT_CORD_COLOR)
    : w.fixed.type === 'port' ? NETWORK_CABLE_COLOR : cordColor(w.item);
  w.casing = svgEl('path', { class: 'wire-casing' });
  w.core = svgEl('path', { class: 'wire-core' });
  w.layer = svgEl('svg', { class: 'wire-layer', 'aria-hidden': 'true', style: `--cable: ${color}` }, w.casing, w.core);
  w.ghost = el('div', { class: 'drag-ghost', 'aria-hidden': 'true' },
    el('span', { class: 'swatch', style: { background: color } }),
    el('span', { class: 'drag-ghost-text' },
      el('span', { class: 'drag-ghost-name' }, w.item ? `Moving the end at ${wireEndName(w.src)}` : `From ${wireEndName(w.fixed)}`),
      el('span', { class: 'drag-ghost-status' }),
    ),
  );
  document.body.append(w.layer, w.ghost);
  document.body.classList.add('dragging');
}

function updateWire() {
  const w = wire;
  const anchor = wireNode(w.fixed)?.getBoundingClientRect();
  if (anchor) {
    const a = { x: anchor.left + anchor.width / 2, y: anchor.top + anchor.height / 2 };
    const sag = Math.min(90, 14 + Math.hypot(w.x - a.x, w.y - a.y) * 0.18);
    const d = `M${a.x},${a.y} C${a.x},${a.y + sag} ${w.x},${w.y + sag} ${w.x},${w.y}`;
    w.casing.setAttribute('d', d);
    w.core.setAttribute('d', d);
  }
  w.hover?.classList.remove('wire-ok', 'wire-bad');
  const node = document.elementFromPoint(w.x, w.y)?.closest('#rack-view button.port, #rack-view button.psu-port, #rack-view button.outlet');
  w.target = node ? endOf(node) : null;
  w.plan = w.target ? planWire(w, w.target) : null;
  w.hover = node;
  node?.classList.add(w.plan.problem ? 'wire-bad' : 'wire-ok');
  w.ghost.style.transform = `translate(${w.x + 14}px, ${w.y + 14}px)`;
  w.ghost.classList.toggle('invalid', Boolean(w.plan?.problem));
  w.ghost.querySelector('.drag-ghost-status').textContent = w.plan
    ? (w.plan.problem ?? w.plan.text)
    : w.item ? 'Drop on a port to move it, or release to leave it' : 'Drop on what it connects to';
}

function onWireEnd(e) {
  const w = wire;
  if (e.pointerId !== w.pointerId) return;
  endWire();
  if (!w.active) return; // a plain click: it's handled as one
  suppressNextClick();
  if (e.type === 'pointercancel' || !w.plan || w.plan.same) {
    render();
  } else if (w.plan.problem) {
    render();
    toast(w.plan.problem, 'error');
  } else {
    applyWire(w, w.target);
  }
}

function endWire() {
  const w = wire;
  cancelAnimationFrame(wireScrollFrame);
  wireScrollFrame = 0;
  w.layer?.remove();
  w.ghost?.remove();
  w.hover?.classList.remove('wire-ok', 'wire-bad');
  document.body.classList.remove('dragging');
  document.removeEventListener('pointermove', onWireMove);
  document.removeEventListener('pointerup', onWireEnd);
  document.removeEventListener('pointercancel', onWireEnd);
  wire = null;
}

// cancelWire (Escape) puts the cable back.
function cancelWire() {
  if (!wire?.active) return false;
  endWire();
  suppressNextClick();
  render();
  toast('Drag cancelled.');
  return true;
}

// While a cable is carried near the canvas's edge, the canvas scrolls.
function updateWireScroll() {
  const canvas = $('#canvas');
  const box = canvas.getBoundingClientRect();
  wire.scrollX = edgeSpeed(wire.x, Math.max(box.left, 0), Math.min(box.right, innerWidth));
  wire.scrollY = edgeSpeed(wire.y, Math.max(box.top, 0), Math.min(box.bottom, innerHeight));
  if ((wire.scrollX || wire.scrollY) && !wireScrollFrame) wireScrollFrame = requestAnimationFrame(wireScrollStep);
}

function wireScrollStep() {
  wireScrollFrame = 0;
  if (!wire?.active || !(wire.scrollX || wire.scrollY)) return;
  $('#canvas').scrollBy(wire.scrollX, wire.scrollY);
  updateWire();
  wireScrollFrame = requestAnimationFrame(wireScrollStep);
}

// ---- Drag and drop ----
// Placed units can be dragged to a new position, in the same rack or another,
// and library components can be dragged onto a rack. Pointer events (rather
// than the HTML5 drag API) make mouse, pen and touch behave the same. A touch
// drag starts with a long press, so an ordinary swipe still scrolls the page.

const DRAG_THRESHOLD_PX = 5;
const LONG_PRESS_MS = 350;
const TOUCH_SLOP_PX = 10;
const DROP_MARGIN_PX = 16;
const AUTOSCROLL_EDGE_PX = 48;

let drag = null;
let autoScrollFrame = 0;

function beginPress(e, item) {
  if (e.button !== 0 || drag || !hasRacks()) return;
  drag = {
    ...item,
    source: e.currentTarget,
    pointerId: e.pointerId,
    touch: e.pointerType === 'touch',
    startX: e.clientX,
    startY: e.clientY,
    x: e.clientX,
    y: e.clientY,
    active: false,
    cancelled: false,
    target: null,
    scrollX: 0,
    scrollY: 0,
  };
  if (drag.touch) drag.pressTimer = setTimeout(activateDrag, LONG_PRESS_MS);
  document.addEventListener('pointermove', onDragMove);
  document.addEventListener('pointerup', onDragEnd);
  document.addEventListener('pointercancel', onDragCancel);
}

function onDragMove(e) {
  if (e.pointerId !== drag.pointerId || drag.cancelled) return;
  drag.x = e.clientX;
  drag.y = e.clientY;
  if (!drag.active) {
    const moved = Math.hypot(drag.x - drag.startX, drag.y - drag.startY);
    if (drag.touch) {
      if (moved > TOUCH_SLOP_PX) endDrag(); // a swipe, not a long press: let the page scroll
      return;
    }
    if (moved < DRAG_THRESHOLD_PX) return;
    activateDrag();
  }
  e.preventDefault();
  updateDragTarget();
  updateAutoScroll();
}

function activateDrag() {
  const c = findComponent(drag.componentId) ?? UNKNOWN_COMPONENT;
  const p = drag.placementId ? locatePlacement(drag.placementId)?.p : null;
  drag.active = true;
  drag.heightU = c.heightU;
  drag.originU = p?.startU ?? null;
  // Keep the grabbed spot under the pointer: how many Us above the unit's bottom it was picked up.
  if (p) {
    const rackEl = rackElement(drag.rackId);
    drag.grabOffset = Math.min(Math.max(pointerU(rackEl, rackById(drag.rackId), drag.startY) - p.startU, 0), c.heightU - 1);
  } else {
    drag.grabOffset = 0;
  }
  try {
    drag.source.setPointerCapture(drag.pointerId);
  } catch {
    // The pointer is already gone; pointerup/cancel will clean up.
  }
  drag.source.classList.add('drag-source');
  document.body.classList.add('dragging');
  drag.ghost = el('div', { class: 'drag-ghost', 'aria-hidden': 'true' },
    el('span', { class: 'swatch', style: { background: c.color } }),
    el('span', { class: 'drag-ghost-text' },
      el('span', { class: 'drag-ghost-name' }, p ? placementName(p) : c.name),
      el('span', { class: 'drag-ghost-status' }),
    ),
  );
  drag.preview = el('div', { class: 'drop-preview', 'aria-hidden': 'true' });
  document.body.append(drag.ghost);
  updateDragTarget();
}

const rackElement = (id) => document.querySelector(`#rack-view .rack[data-rack-id="${CSS.escape(id)}"]`);

// pointerU converts a viewport y coordinate to a U in rack (it may fall outside 1..heightU).
function pointerU(rackEl, rack, y) {
  const bay = rackEl.querySelector('.bay').getBoundingClientRect();
  return rack.heightU - Math.floor((y - bay.top) / (bay.height / rack.heightU));
}

// rackUnderPointer returns the rack element the pointer is over (with a small margin), or null.
function rackUnderPointer() {
  for (const rackEl of document.querySelectorAll('#rack-view .rack')) {
    const box = rackEl.getBoundingClientRect();
    if (drag.x > box.left - DROP_MARGIN_PX && drag.x < box.right + DROP_MARGIN_PX
      && drag.y > box.top - DROP_MARGIN_PX && drag.y < box.bottom + DROP_MARGIN_PX) return rackEl;
  }
  return null;
}

function updateDragTarget() {
  const rackEl = rackUnderPointer();
  const rack = rackEl && rackById(rackEl.dataset.rackId);
  drag.target = null;
  if (rack) {
    const h = drag.heightU;
    // Clamp so dragging past either end of the rack snaps to the end.
    const startU = Math.min(Math.max(pointerU(rackEl, rack, drag.y) - drag.grabOffset, 1), Math.max(rack.heightU - h + 1, 1));
    drag.target = { rackId: rack.id, startU, problem: fitProblem(rack, h, startU, drag.placementId) };
  }
  renderDragFeedback(rack, rackEl);
}

function renderDragFeedback(rack, rackEl) {
  const { target, ghost, preview } = drag;
  ghost.style.transform = `translate(${drag.x + 14}px, ${drag.y + 14}px)`;
  ghost.classList.toggle('invalid', Boolean(target?.problem));
  const status = ghost.querySelector('.drag-ghost-status');
  if (!target) {
    status.textContent = drag.placementId ? 'Release to cancel' : 'Drop on a rack to place it';
    preview.remove();
    return;
  }
  const top = Math.min(target.startU + drag.heightU - 1, rack.heightU);
  const unchanged = target.rackId === drag.rackId && target.startU === drag.originU;
  if (target.problem) status.textContent = target.problem;
  else status.textContent = unchanged ? 'Current position' : `Drop at ${where(rack, target.startU, top)}`;
  preview.textContent = uRange(target.startU, top);
  preview.classList.toggle('invalid', Boolean(target.problem));
  preview.style.gridRow = `${rack.heightU - top + 1} / span ${top - target.startU + 1}`;
  if (preview.parentElement !== rackEl) rackEl.append(preview);
}

function onDragEnd(e) {
  if (e.pointerId !== drag.pointerId) return;
  const { active, cancelled, target, placementId, componentId } = drag;
  endDrag();
  if (!active) return; // a plain click or tap
  suppressNextClick();
  if (cancelled || !target) return;
  if (target.problem) toast(`Can't drop there. ${target.problem}`, 'error');
  else if (placementId) movePlacement(placementId, target.rackId, target.startU);
  else addPlacement(target.rackId, findComponent(componentId), target.startU, '');
}

function onDragCancel(e) {
  if (e.pointerId === drag.pointerId) endDrag();
}

// cancelDrag (Escape) drops the drag but keeps listening until the pointer is
// released, so the release doesn't count as a click.
function cancelDrag() {
  if (!drag?.active || drag.cancelled) return false;
  drag.cancelled = true;
  clearDragFeedback();
  toast('Drag cancelled.');
  return true;
}

function clearDragFeedback() {
  cancelAnimationFrame(autoScrollFrame);
  autoScrollFrame = 0;
  drag.ghost?.remove();
  drag.preview?.remove();
  drag.source.classList.remove('drag-source');
  document.body.classList.remove('dragging');
}

function endDrag() {
  clearTimeout(drag.pressTimer);
  clearDragFeedback();
  document.removeEventListener('pointermove', onDragMove);
  document.removeEventListener('pointerup', onDragEnd);
  document.removeEventListener('pointercancel', onDragCancel);
  drag = null;
}

// After a drag the browser may still fire a click on the dragged element;
// swallow it so the placement dialog doesn't open. If no click comes, the next
// press ends the suppression, so a later, real click is never eaten.
function suppressNextClick() {
  const stop = () => {
    window.removeEventListener('click', swallow, true);
    window.removeEventListener('pointerdown', stop, true);
  };
  const swallow = (e) => {
    e.stopPropagation();
    e.preventDefault();
    stop();
  };
  window.addEventListener('click', swallow, true);
  window.addEventListener('pointerdown', stop, true);
}

// edgeSpeed returns a signed scroll speed (px per frame) when pos is inside
// [start, end] but within the edge zone, faster closer to the edge; else 0.
function edgeSpeed(pos, start, end) {
  if (pos < start || pos > end) return 0;
  if (pos < start + AUTOSCROLL_EDGE_PX) return -Math.ceil((start + AUTOSCROLL_EDGE_PX - pos) / 3);
  if (pos > end - AUTOSCROLL_EDGE_PX) return Math.ceil((pos - (end - AUTOSCROLL_EDGE_PX)) / 3);
  return 0;
}

// Scroll while the pointer is near an edge: sideways along the row of racks,
// and up/down within the canvas (or the page, on narrow screens).
function updateAutoScroll() {
  const canvas = $('#canvas');
  const box = canvas.getBoundingClientRect();
  const left = Math.max(box.left, 0);
  const right = Math.min(box.right, innerWidth);
  const canvasScrollsY = canvas.scrollHeight > canvas.clientHeight + 1;
  drag.yScroller = canvasScrollsY ? canvas : document.scrollingElement;
  const [top, bottom] = canvasScrollsY ? [Math.max(box.top, 0), Math.min(box.bottom, innerHeight)] : [0, innerHeight];
  const insideX = drag.x >= left && drag.x <= right;
  drag.scrollX = canvas.scrollWidth > canvas.clientWidth + 1 ? edgeSpeed(drag.x, left, right) : 0;
  drag.scrollY = insideX ? edgeSpeed(drag.y, top, bottom) : 0;
  if ((drag.scrollX || drag.scrollY) && !autoScrollFrame) autoScrollFrame = requestAnimationFrame(autoScrollStep);
}

function autoScrollStep() {
  autoScrollFrame = 0;
  if (!drag?.active || drag.cancelled || !(drag.scrollX || drag.scrollY)) return;
  if (drag.scrollX) $('#canvas').scrollBy(drag.scrollX, 0);
  if (drag.scrollY) drag.yScroller.scrollBy(0, drag.scrollY);
  updateDragTarget();
  autoScrollFrame = requestAnimationFrame(autoScrollStep);
}

// ---- Import / export ----

const sessionFile = (s) => ({
  type: 'session', version: FORMAT_VERSION, components: s.components, racks: s.racks, links: s.links, powerLinks: s.powerLinks,
  settings: s.settings,
});

async function postJSON(url, body) {
  return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
}

async function validateOnServer(text) {
  const res = await postJSON('/api/validate', text);
  if (!res.ok) throw new Error(`the server returned ${res.status}`);
  return res.json();
}

async function exportScope(scope, rackId = null) {
  const query = new URLSearchParams({ scope });
  if (rackId) query.set('rack', rackId);
  try {
    const res = await postJSON(`/api/export?${query}`, JSON.stringify(sessionFile(app.state)));
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      showErrors("Can't export", 'The current session has problems:', body?.errors ?? [`The server returned ${res.status}.`]);
      return;
    }
    const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1]
      ?? `rack-planner-${scope}.json`;
    downloadBlob(await res.blob(), name);
    toast(`Exported ${name}.`);
  } catch (err) {
    toast(`Export failed: ${err.message}.`, 'error');
  }
}

function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = el('a', { href: url, download: name, hidden: true });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function importFile(file) {
  if (file.size > MAX_IMPORT_BYTES) {
    showErrors(`Can't import ${file.name}`, 'The file is larger than 5 MB.');
    return;
  }
  let result;
  try {
    result = await validateOnServer(await file.text());
  } catch (err) {
    toast(`Import failed: ${err.message}.`, 'error');
    return;
  }
  if (!result.ok) {
    showErrors(`Can't import ${file.name}`, 'The file has these problems:', result.errors);
    return;
  }
  const f = result.normalized;
  if (f.type === 'session') await importSession(f, file.name);
  else if (f.type === 'components') await importComponents(f, file.name);
  else await importRack(f, file.name);
}

// mergeComponents adds incoming components to the library; incoming wins on matching IDs.
function mergeComponents(existing, incoming) {
  const merged = existing.map((c) => ({ ...c }));
  let updated = 0;
  for (const c of incoming) {
    const i = merged.findIndex((x) => x.id === c.id);
    if (i >= 0) {
      merged[i] = c;
      updated++;
    } else merged.push(c);
  }
  return { merged, added: incoming.length - updated, updated };
}

// checkCandidate validates a would-be session on the server before it's applied.
async function checkCandidate(components, racks, links, powerLinks, fileName, why) {
  const check = await validateOnServer(JSON.stringify(sessionFile({ components, racks, links, powerLinks })));
  if (!check.ok) showErrors(`Can't import ${fileName}`, why, check.errors);
  return check.ok;
}

async function importSession(f, fileName) {
  const racks = (f.racks ?? []).map(sanitizeRack);
  if (!isEmpty()) {
    const ok = await confirmDialog({
      title: 'Replace the current session?',
      message: `${fileName} will replace your racks and custom components. Built-in presets aren't affected.`,
      confirmLabel: 'Replace session',
      danger: true,
    });
    if (!ok) return;
  }
  update((s) => {
    s.components = f.components;
    s.racks = racks;
    s.links = f.links ?? [];
    s.powerLinks = f.powerLinks ?? [];
    s.settings = sanitizeSettings(f.settings);
  });
  toast(`Imported session: ${plural(f.components.length, 'component')} and ${plural(racks.length, 'rack')}.`);
}

async function importComponents(f, fileName) {
  if (!f.components.length) {
    toast(`${fileName} has no custom components to import (only built-in presets).`);
    return;
  }
  const { merged, added, updated } = mergeComponents(app.state.components, f.components);
  // Updated definitions may change heights, ports or PSUs of components already in racks.
  const why = 'Importing these components would break your racks:';
  if (!await checkCandidate(merged, app.state.racks, app.state.links, app.state.powerLinks, fileName, why)) return;
  update((s) => {
    s.components = merged;
  });
  toast(`Imported ${plural(f.components.length, 'component')}: ${added} new, ${updated} updated.`);
}

async function importRack(f, fileName) {
  const sameName = app.state.racks.find((r) => r.name === f.rack.name);
  let mode = 'add';
  if (sameName) {
    const n = sameName.placements.length;
    mode = await choiceDialog({
      title: `"${f.rack.name}" already exists`,
      message: `${fileName} has a rack with the same name. Replace the existing rack`
        + `${n ? ` and its ${plural(n, 'placed component')}` : ''}, or add the import as a new rack?`,
      choices: [
        { value: 'replace', label: 'Replace', danger: true },
        { value: 'add', label: 'Add as new rack' },
      ],
    });
    if (!mode) return;
  }
  if (mode === 'add' && atRackLimit()) {
    showErrors(`Can't import ${fileName}`, `A session can have up to ${maxRacks()} racks.`);
    return;
  }
  // Fresh IDs so the import can't clash with racks, placements or links already here.
  const { rack: incoming, links: incomingLinks, powerLinks: incomingCords } = copyRack(
    sanitizeRack(f.rack), mode === 'add' ? uniqueRackName(f.rack.name) : f.rack.name, f.links ?? [], f.powerLinks ?? []);
  const racks = mode === 'replace'
    ? app.state.racks.map((r) => (r === sameName ? { ...incoming, id: sameName.id } : r))
    : [...app.state.racks, incoming];
  // Replacing a rack drops the links and power cords to what it had.
  const links = [...linksAmong(app.state.links, racks), ...incomingLinks];
  const powerLinks = [...cordsAmong(app.state.powerLinks, racks), ...incomingCords];
  const { merged } = mergeComponents(app.state.components, f.components);
  // The rack's component definitions may change heights in your other racks.
  if (!await checkCandidate(merged, racks, links, powerLinks, fileName, 'Importing this rack would break your other racks:')) return;
  update((s) => {
    s.components = merged;
    s.racks = racks;
    s.links = links;
    s.powerLinks = powerLinks;
  });
  const verb = mode === 'replace' ? 'Replaced' : 'Added';
  toast(`${verb} rack "${incoming.name}" with ${plural(incoming.placements.length, 'placed component')}.`);
  scrollRackIntoView(mode === 'replace' ? sameName.id : incoming.id);
}

// ---- Session ----

async function clearSession() {
  const parts = [];
  if (hasRacks()) parts.push(plural(app.state.racks.length, 'rack'));
  if (hasUserComponents()) parts.push(plural(app.state.components.length, 'custom component'));
  const ok = await confirmDialog({
    title: 'Clear session?',
    message: `This removes ${parts.join(' and ')}. Built-in presets stay. You can undo this until you reload the page.`,
    confirmLabel: 'Clear session',
    danger: true,
  });
  if (!ok) return;
  update((s) => {
    s.components = [];
    s.racks = [];
    s.links = [];
    s.powerLinks = [];
  });
  toast('Session cleared.');
}

// ---- Startup ----

function wireEvents() {
  $('#btn-import').addEventListener('click', () => $('#import-file').click());
  $('#import-file').addEventListener('change', (e) => {
    const [file] = e.target.files;
    e.target.value = ''; // so picking the same file again still fires 'change'
    if (file) importFile(file);
  });
  $('#btn-export').addEventListener('click', toggleExportMenu);
  $('#export-menu').addEventListener('keydown', onExportMenuKeydown);
  $('#btn-create-rack').addEventListener('click', () => openRackDialog());
  $('#btn-cables').addEventListener('click', openCablesDialog);
  $('#btn-power').addEventListener('click', openPowerDialog);
  $('#comp-power-details').addEventListener('input', onPowerFormInput);
  $('#comp-power-details').addEventListener('change', onPowerFormInput);
  for (const id of ['comp-power', 'comp-psus', 'comp-psus-c19', 'comp-category']) {
    $(`#${id}`).addEventListener('input', () => syncPowerForm());
    $(`#${id}`).addEventListener('change', () => syncPowerForm());
  }
  $('#power-form').addEventListener('input', onPowerField);
  $('#power-form').addEventListener('change', (e) => { if (e.target.id === 'pw-phase') onPowerField(e); });
  $('#pw-reset').addEventListener('click', resetPowerSettings);
  $('#cables-slack').addEventListener('input', (e) => onCableSetting(e.target, 'slackMm', MAX_SLACK_MM, 'Slack'));
  $('#cables-gap').addEventListener('input', (e) => onCableSetting(e.target, 'rackGapMm', MAX_RACK_GAP_MM, 'The gap between racks'));
  $('#cables-csv').addEventListener('click', () => {
    downloadBlob(new Blob([cablesCsv(cableRows())], { type: 'text/csv' }), `rack-planner-cables-${new Date().toISOString().slice(0, 10)}.csv`);
  });
  $('#btn-create-component').addEventListener('click', () => openComponentDialog());
  $('#btn-clear').addEventListener('click', clearSession);
  $('#btn-undo').addEventListener('click', undo);
  $('#btn-redo').addEventListener('click', redo);
  document.addEventListener('keydown', onUndoKey);

  $('#rack-form').addEventListener('submit', onRackSubmit);
  $('#rack-form').addEventListener('input', () => showFormError('#rack-error', ''));
  $('#rack-height').addEventListener('input', syncHeightChips);
  $('#rack-delete').addEventListener('click', deleteRack);
  for (const chip of document.querySelectorAll('#rack-form .chip')) {
    chip.addEventListener('click', () => {
      $('#rack-height').value = chip.dataset.height;
      syncHeightChips();
      showFormError('#rack-error', '');
    });
  }

  $('#component-form').addEventListener('submit', onComponentSubmit);
  $('#component-form').addEventListener('input', () => {
    showFormError('#comp-error', '');
    renderComponentPreview();
  });
  $('#comp-category').addEventListener('change', () => {
    onComponentCategoryChange();
    renderComponentPreview();
  });
  $('#comp-color').addEventListener('input', () => {
    componentForm.colorTouched = true;
  });
  $('#comp-ports-add').addEventListener('click', addPortRow);
  $('#comp-ports').addEventListener('input', updatePortsNote);

  $('#picker-form').addEventListener('submit', (e) => e.preventDefault());

  $('#placement-form').addEventListener('submit', onPlacementSubmit);
  $('#placement-form').addEventListener('input', () => {
    showFormError('#placement-error', '');
    updatePlacementHint();
  });
  $('#placement-remove').addEventListener('click', removePlacement);

  $('#pdu-form').addEventListener('submit', onPduSubmit);
  $('#pdu-form').addEventListener('input', () => showFormError('#pdu-error', ''));
  $('#pdu-delete').addEventListener('click', deletePdu);
  for (const toggle of document.querySelectorAll('.conn-toggle')) toggle.addEventListener('click', toggleAllConnections);
  $('#pdu-color').addEventListener('input', () => {
    pduForm.color = $('#pdu-color').value.toLowerCase();
    syncPduColor();
  });
  for (const b of document.querySelectorAll('#pdu-form [data-numbering]')) {
    b.addEventListener('click', () => {
      pduForm.numbering = b.dataset.numbering;
      syncPduNumbering();
    });
  }
  $('#pdu-color-default').addEventListener('click', () => {
    pduForm.color = null;
    syncPduColor();
  });
  $('#pdu-order-reset').addEventListener('click', () => {
    pduForm.resetOrder = true;
    $('#pdu-order-note').hidden = true;
  });
  $('#link-remove').addEventListener('click', removeLink);
  $('#link-auto').addEventListener('change', (e) => {
    if (!shownCableId) return;
    setCableRoute(shownCableId, !e.target.checked);
    refreshRouteControls(shownCableId);
  });

  // Any [data-close] button closes the dialog it sits in.
  for (const button of document.querySelectorAll('dialog [data-close]')) {
    button.addEventListener('click', () => button.closest('dialog').close());
  }

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.menu-wrap')) closeExportMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (contextMenu) {
      closeContextMenu(true);
      e.preventDefault();
      return;
    }
    if (cancelDrag() || cancelOutletDrag() || cancelWire() || cancelRouteDrag()) {
      e.preventDefault();
    } else if (!document.querySelector('dialog[open]') && cancelLinking()) {
      e.preventDefault();
    } else if (!$('#export-menu').hidden) {
      closeExportMenu();
      $('#btn-export').focus();
    } else if (selectedCable && !document.querySelector('dialog[open]')) {
      selectedCable = null;
      drawCables();
    }
  });
  document.addEventListener('pointerdown', (e) => {
    if (contextMenu && !e.target.closest?.('.context-menu')) closeContextMenu();
    if (selectedCable && !routeDrag && !e.target.closest?.('.cable, .route-handle')) {
      selectedCable = null;
      drawCables();
    }
  });
  // Once a touch drag is under way, keep the page from scrolling under the finger,
  // and keep a long press from opening the context menu.
  document.addEventListener('touchmove', (e) => {
    if (drag?.active) e.preventDefault();
  }, { passive: false });
  document.addEventListener('contextmenu', (e) => {
    if (drag) e.preventDefault();
  });
  document.addEventListener('contextmenu', onContextMenu);
  window.addEventListener('blur', () => closeContextMenu());
  document.addEventListener('scroll', () => closeContextMenu(), true);
  // Cables follow their ports, which move when the canvas resizes (rack bays
  // scale with it) or once web fonts settle.
  new ResizeObserver(() => {
    fitRearLabels();
    drawCables();
  }).observe($('#canvas'));
  document.fonts?.ready.then(() => drawCables());
}

async function init() {
  app.state = loadState();
  app.view = loadView();
  wireEvents();
  render(); // draw from local state right away; presets fill in when meta arrives

  try {
    const res = await fetch('/api/meta');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    app.meta = await res.json();
  } catch (err) {
    toast(`Couldn't load presets from the server (${err.message}).`, 'error');
  }
  app.metaLoaded = true;
  render();
}

init();
