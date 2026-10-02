'use strict';

// Rack Planner frontend. All working state lives in app.state, is saved to
// localStorage after every change, and the UI is re-rendered from it.

const STORAGE_KEY = 'rackplanner.session';
const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
const FORMAT_VERSION = 2;

const app = {
  meta: { version: FORMAT_VERSION, limits: {}, categories: [], presets: [] }, // from GET /api/meta
  metaLoaded: false,
  state: emptyState(),
};

function emptyState() {
  return { version: FORMAT_VERSION, components: [], racks: [] };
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
      };
    }
  } catch {
    // Storage blocked or corrupt: start from a blank session.
  }
  return emptyState();
}

function sanitizeRack(rack) {
  if (!rack || typeof rack !== 'object' || !Number.isInteger(rack.heightU) || rack.heightU < 1) return null;
  return { ...rack, placements: Array.isArray(rack.placements) ? rack.placements : [] };
}

function saveState() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(app.state));
  } catch {
    // Storage full or blocked: the session still works, it just won't survive a reload.
  }
}

// update applies a change to the state, saves it, and re-renders.
function update(change) {
  change(app.state);
  saveState();
  render();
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
const UNKNOWN_COMPONENT = { name: 'Unknown component', category: 'other', color: '#4b5563', heightU: 1, nics: 0, psus: 0, powerW: 0 };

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
  let powerW = 0;
  for (const p of rack.placements) {
    usedU += heightOf(p);
    powerW += componentOf(p).powerW;
  }
  return { usedU, freeU: rack.heightU - usedU, powerW };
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

// copyRack gives a rack (and every placement in it) fresh IDs.
function copyRack(rack, name = rack.name) {
  return {
    id: newId('r'),
    name,
    heightU: rack.heightU,
    placements: rack.placements.map((p) => ({ ...p, id: newId('p') })),
  };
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

function specLine(c) {
  return `${c.heightU}U · ${c.nics} NIC · ${c.psus} PSU · ${c.powerW.toLocaleString()} W`;
}

// inkFor picks black or white text, whichever contrasts more with the hex color.
function inkFor(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(hex ?? '');
  if (!m) return '#ffffff';
  const n = parseInt(m[1], 16);
  const [r, g, b] = [n >> 16, (n >> 8) & 255, n & 255].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return (lum + 0.05) / 0.05 > 1.05 / (lum + 0.05) ? '#111827' : '#ffffff';
}

function scrollRackIntoView(id) {
  document.querySelector(`.rack-wrap[data-rack-id="${CSS.escape(id)}"]`)
    ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

// ---- Rendering ----

function render() {
  renderActions();
  renderLibrary();
  renderCanvas();
}

function renderActions() {
  setDisabled($('#btn-export'), isEmpty(), 'Nothing to export yet');
  setDisabled($('#btn-create-rack'), atRackLimit(), `A session can have up to ${maxRacks()} racks`);
  setDisabled($('#btn-clear'), isEmpty(), 'Nothing to clear');
  if (isEmpty()) closeExportMenu();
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
  $('#rack-view').replaceChildren(...(racks.length ? [
    canvasBar(),
    el('div', { class: 'rack-row' }, racks.map(rackView), addRackTile()),
  ] : []));
}

// canvasBar holds the NIC/PSU legend and, with several racks, totals across them.
function canvasBar() {
  const { racks } = app.state;
  let totals = null;
  if (racks.length > 1) {
    const sum = { heightU: 0, usedU: 0, freeU: 0, powerW: 0 };
    for (const r of racks) {
      const s = rackStats(r);
      sum.heightU += r.heightU;
      sum.usedU += s.usedU;
      sum.freeU += s.freeU;
      sum.powerW += s.powerW;
    }
    totals = el('span', { class: 'canvas-totals' },
      `${plural(racks.length, 'rack')} · ${sum.usedU} of ${sum.heightU}U used · ${sum.freeU}U free · ${sum.powerW.toLocaleString()} W`);
  }
  return el('div', { class: 'canvas-bar' },
    totals,
    el('span', { class: 'rack-legend', 'aria-hidden': 'true' },
      el('span', {}, el('i', { class: 'nic' }), 'NIC'),
      el('span', {}, el('i', { class: 'psu' }), 'PSU'),
    ),
  );
}

function rackView(rack, index, racks) {
  const stats = rackStats(rack);
  const many = racks.length > 1;
  return el('section', { class: 'rack-wrap', 'data-rack-id': rack.id, 'aria-label': rack.name },
    el('header', { class: 'rack-header' },
      el('div', { class: 'rack-heading' },
        el('h2', { class: 'rack-title' }, rack.name),
        el('p', { class: 'rack-stats' },
          `${stats.usedU} of ${rack.heightU}U used · ${stats.freeU}U free · ${stats.powerW.toLocaleString()} W`),
      ),
      el('div', { class: 'rack-actions' },
        many && iconButton('i-left', `Move ${rack.name} left`, () => moveRack(rack.id, -1), { disabled: index === 0 }),
        many && iconButton('i-right', `Move ${rack.name} right`, () => moveRack(rack.id, 1), { disabled: index === racks.length - 1 }),
        iconButton('i-copy', `Duplicate ${rack.name}`, () => duplicateRack(rack.id), { disabled: atRackLimit() }),
        el('button', { type: 'button', class: 'btn btn-outline btn-sm', 'aria-label': `Edit ${rack.name}`, onclick: () => openRackDialog(rack) },
          icon('i-edit'), 'Edit'),
      ),
    ),
    rackGrid(rack),
  );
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
  for (const p of rack.placements) cells.push(mountedUnit(rack, p, rowOf));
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
    style: { ...unitColors(c), gridColumn: '3', gridRow: `${rowOf(top)} / span ${top - p.startU + 1}` },
    title: `${placementName(p)} · ${at}\n${specLine(c)}`,
    'aria-label': `${placementName(p)}, ${rack.name} ${at}. Edit placement.`,
    onclick: () => openPlacementDialog(p.id),
    onpointerdown: (e) => beginPress(e, { componentId: p.componentId, placementId: p.id, rackId: rack.id }),
  }, unitFace(c, p.label));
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
  const psus = Math.max(0, c.psus);
  return el('div', { class: 'unit-face' },
    el('div', { class: 'unit-text' },
      el('span', { class: 'unit-primary' }, label || c.name),
      label ? el('span', { class: 'unit-secondary' }, c.name) : null,
    ),
    el('div', { class: 'unit-ports', 'aria-hidden': 'true' },
      nics > 0 && el('div', { class: 'nics', style: { gridTemplateColumns: `repeat(${Math.min(nics, NICS_PER_ROW)}, var(--port))` } },
        Array.from({ length: Math.min(nics, nicCap) }, () => el('i', { class: 'nic' }))),
      nics > nicCap && el('span', { class: 'more' }, `+${nics - nicCap}`),
      psus > 0 && el('div', { class: 'psus' },
        Array.from({ length: Math.min(psus, rows) }, () => el('i', { class: 'psu' }))),
      psus > rows && el('span', { class: 'more' }, `+${psus - rows}`),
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
    else s.racks.push({ id, name, heightU, placements: [] });
  });
  $('#rack-dialog').close();
  toast(rack ? `Saved ${name}.` : `Created ${name} (${heightU}U).`);
  scrollRackIntoView(id);
}

async function deleteRack() {
  const rack = rackById(editingRackId);
  const n = rack.placements.length;
  const ok = await confirmDialog({
    title: `Delete "${rack.name}"?`,
    message: n
      ? `This removes the rack and its ${plural(n, 'placed component')}. Your component library is kept.`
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
  const copy = copyRack(source, uniqueRackName(`${source.name} (copy)`));
  update((s) => {
    s.racks.splice(i + 1, 0, copy);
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

const componentForm = { mode: 'create', id: null, colorTouched: false };

function openComponentDialog(mode = 'create', source = null) {
  const c = source ?? { name: '', category: 'server', heightU: 1, nics: 2, psus: 2, powerW: 0 };
  componentForm.mode = mode;
  componentForm.id = mode === 'edit' ? c.id : null;

  $('#comp-category').replaceChildren(...app.meta.categories.map((cat) => el('option', { value: cat.id }, cat.label)));
  $('#comp-name').value = mode === 'duplicate' ? `${c.name} (copy)` : c.name;
  $('#comp-category').value = c.category;
  $('#comp-color').value = c.color ?? categoryColor(c.category);
  componentForm.colorTouched = $('#comp-color').value !== categoryColor(c.category);
  $('#comp-height').value = c.heightU;
  $('#comp-height').max = limit('maxRackU', 60);
  $('#comp-nics').value = c.nics;
  $('#comp-psus').value = c.psus;
  $('#comp-power').value = c.powerW;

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

function readComponentForm() {
  return {
    name: $('#comp-name').value.trim(),
    category: $('#comp-category').value,
    color: $('#comp-color').value.toLowerCase(),
    heightU: Number($('#comp-height').value),
    nics: Number($('#comp-nics').value),
    psus: Number($('#comp-psus').value),
    powerW: Number($('#comp-power').value),
  };
}

function componentFormError(c) {
  if (!c.name) return 'Give the component a name.';
  if (c.name.length > limit('maxNameLen', 100)) return `Keep the name under ${limit('maxNameLen', 100)} characters.`;
  if (!app.meta.categories.some((cat) => cat.id === c.category)) return 'Pick a category.';
  if (!/^#[0-9a-f]{6}$/.test(c.color)) return 'Pick a color.';
  const ranges = [
    ['Height', c.heightU, 1, limit('maxRackU', 60)],
    ['NICs', c.nics, 0, limit('maxNics', 1024)],
    ['PSUs', c.psus, 0, limit('maxPsus', 32)],
    ['Power', c.powerW, 0, limit('maxPowerW', 100000)],
  ];
  for (const [label, n, min, max] of ranges) {
    if (!Number.isInteger(n) || n < min || n > max) return `${label} must be a whole number from ${min} to ${max}.`;
  }
  if (componentForm.mode === 'edit') {
    const { id } = componentForm;
    for (const rack of app.state.racks) {
      const conflict = firstConflict(rack, (p) => (p.componentId === id ? c.heightU : heightOf(p)));
      if (conflict) return `That height doesn't fit where it's placed: ${conflict}`;
    }
  }
  return '';
}

function renderComponentPreview() {
  const c = readComponentForm();
  const count = (n) => (Number.isInteger(n) && n > 0 ? n : 0);
  const heightU = Number.isInteger(c.heightU) && c.heightU > 0 ? c.heightU : 1;
  const face = { ...c, name: c.name || 'Component name', heightU, nics: count(c.nics), psus: count(c.psus) };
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
  update((s) => {
    if (mode === 'edit') Object.assign(s.components.find((c) => c.id === id), data);
    else s.components.push({ id: newId('c'), ...data });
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
        + `Deleting it also removes ${n === 1 ? 'that placement' : 'those placements'}.`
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
  $('#placement-title').textContent = c.name;
  $('#placement-sub').textContent = specLine(c);
  $('#placement-label').value = p.label ?? '';
  $('#placement-rack').replaceChildren(...app.state.racks.map((r) => el('option', { value: r.id }, r.name)));
  $('#placement-rack').value = rack.id;
  $('#placement-rack-field').hidden = app.state.racks.length < 2;
  $('#placement-start').value = p.startU;
  showFormError('#placement-error', '');
  updatePlacementHint();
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

function onPlacementSubmit(e) {
  e.preventDefault();
  const { p } = locatePlacement(placementId);
  const target = rackById($('#placement-rack').value);
  const startU = Number($('#placement-start').value);
  const error = Number.isInteger(startU)
    ? fitProblem(target, heightOf(p), startU, p.id)
    : 'The position must be a whole number.';
  showFormError('#placement-error', error);
  if (error) return;
  $('#placement-dialog').close();
  movePlacement(p.id, target.id, startU, $('#placement-label').value.trim());
}

function removePlacement() {
  const { rack, p } = locatePlacement(placementId);
  update(() => {
    rack.placements = rack.placements.filter((x) => x !== p);
  });
  $('#placement-dialog').close();
  toast(`Removed ${placementName(p)} from ${rack.name}.`);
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

const sessionFile = (s) => ({ type: 'session', version: FORMAT_VERSION, components: s.components, racks: s.racks });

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
async function checkCandidate(components, racks, fileName, why) {
  const check = await validateOnServer(JSON.stringify(sessionFile({ components, racks })));
  if (!check.ok) showErrors(`Can't import ${fileName}`, why, check.errors);
  return check.ok;
}

async function importSession(f, fileName) {
  const racks = f.racks ?? [];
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
  });
  toast(`Imported session: ${plural(f.components.length, 'component')} and ${plural(racks.length, 'rack')}.`);
}

async function importComponents(f, fileName) {
  if (!f.components.length) {
    toast(`${fileName} has no custom components to import (only built-in presets).`);
    return;
  }
  const { merged, added, updated } = mergeComponents(app.state.components, f.components);
  // Updated definitions may change heights of components already in racks.
  const why = 'Importing these components would break your racks:';
  if (!await checkCandidate(merged, app.state.racks, fileName, why)) return;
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
  // Fresh IDs so the import can't clash with racks or placements already here.
  const incoming = copyRack(f.rack, mode === 'add' ? uniqueRackName(f.rack.name) : f.rack.name);
  const racks = mode === 'replace'
    ? app.state.racks.map((r) => (r === sameName ? { ...incoming, id: sameName.id } : r))
    : [...app.state.racks, incoming];
  const { merged } = mergeComponents(app.state.components, f.components);
  // The rack's component definitions may change heights in your other racks.
  if (!await checkCandidate(merged, racks, fileName, 'Importing this rack would break your other racks:')) return;
  update((s) => {
    s.components = merged;
    s.racks = racks;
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
    message: `This removes ${parts.join(' and ')}. Built-in presets stay. Export first if you want to keep anything.`,
    confirmLabel: 'Clear session',
    danger: true,
  });
  if (!ok) return;
  update((s) => {
    s.components = [];
    s.racks = [];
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
  $('#btn-create-component').addEventListener('click', () => openComponentDialog());
  $('#btn-clear').addEventListener('click', clearSession);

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

  $('#picker-form').addEventListener('submit', (e) => e.preventDefault());

  $('#placement-form').addEventListener('submit', onPlacementSubmit);
  $('#placement-form').addEventListener('input', () => {
    showFormError('#placement-error', '');
    updatePlacementHint();
  });
  $('#placement-remove').addEventListener('click', removePlacement);

  // Any [data-close] button closes the dialog it sits in.
  for (const button of document.querySelectorAll('dialog [data-close]')) {
    button.addEventListener('click', () => button.closest('dialog').close());
  }

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.menu-wrap')) closeExportMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (cancelDrag()) {
      e.preventDefault();
    } else if (!$('#export-menu').hidden) {
      closeExportMenu();
      $('#btn-export').focus();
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
}

async function init() {
  app.state = loadState();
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
