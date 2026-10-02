'use strict';

// Rack Planner frontend. All working state lives in app.state, is saved to
// localStorage after every change, and the UI is re-rendered from it.

const STORAGE_KEY = 'rackplanner.session';
const MAX_IMPORT_BYTES = 5 * 1024 * 1024;

const app = {
  meta: { version: 1, limits: {}, categories: [], presets: [] }, // from GET /api/meta
  metaLoaded: false,
  state: emptyState(),
};

function emptyState() {
  return { version: 1, components: [], rack: null };
}

// ---- Persistence ----

function loadState() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (saved && typeof saved === 'object') {
      return {
        version: 1,
        components: Array.isArray(saved.components) ? saved.components : [],
        rack: sanitizeRack(saved.rack),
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
const hasRack = () => app.state.rack !== null;
const isEmpty = () => !hasUserComponents() && !hasRack();

const limit = (name, fallback) => app.meta.limits[name] ?? fallback;
const isPreset = (id) => app.meta.presets.some((c) => c.id === id);
const categoryColor = (id) => app.meta.categories.find((c) => c.id === id)?.color ?? '#4b5563';

// Stands in for a placement whose component can't be found (e.g. presets not loaded yet).
const UNKNOWN_COMPONENT = { name: 'Unknown component', category: 'other', color: '#4b5563', heightU: 1, nics: 0, psus: 0, powerW: 0 };

function findComponent(id) {
  return app.state.components.find((c) => c.id === id) ?? app.meta.presets.find((c) => c.id === id);
}

const componentOf = (p) => findComponent(p.componentId) ?? UNKNOWN_COMPONENT;
const heightOf = (p) => componentOf(p).heightU;
const topOf = (p) => p.startU + heightOf(p) - 1;
const placementsOf = (componentId) => app.state.rack?.placements.filter((p) => p.componentId === componentId) ?? [];

function placementName(p) {
  const { name } = componentOf(p);
  return p.label ? `${p.label} (${name})` : name;
}

function uRange(from, to) {
  return from === to ? `U${from}` : `U${from}–U${to}`;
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

// fitProblem explains why a component of heightU can't have its bottom at startU, or returns ''.
function fitProblem(rack, heightU, startU, ignoreId = null) {
  const top = startU + heightU - 1;
  if (startU < 1) return 'The bottom position must be U1 or higher.';
  if (top > rack.heightU) return `It would need ${uRange(startU, top)}, but the rack ends at U${rack.heightU}.`;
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

// firstConflict checks the whole layout using heightFn for each placement's
// height, and describes the first overlap or overflow, or returns ''.
function firstConflict(rack, heightFn) {
  const occ = new Array(rack.heightU + 1).fill(null);
  for (const p of [...rack.placements].sort((a, b) => a.startU - b.startU)) {
    const top = p.startU + heightFn(p) - 1;
    if (top > rack.heightU) return `${placementName(p)} would extend past the top of the rack (U${rack.heightU}).`;
    for (let u = p.startU; u <= top; u++) {
      if (occ[u]) return `${placementName(occ[u])} and ${placementName(p)} would overlap at U${u}.`;
      occ[u] = p;
    }
  }
  return '';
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

function iconButton(iconId, label, onclick, extraClass = '') {
  return el('button', { type: 'button', class: `icon-btn ${extraClass}`, 'aria-label': label, title: label, onclick },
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

// ---- Rendering ----

function render() {
  renderActions();
  renderLibrary();
  renderCanvas();
}

function renderActions() {
  setDisabled($('#btn-export'), isEmpty(), 'Nothing to export yet');
  setDisabled($('#btn-create-rack'), hasRack(), 'This prototype supports one rack');
  setDisabled($('#btn-clear'), isEmpty(), 'Nothing to clear');
  if (isEmpty()) closeExportMenu();
}

function setDisabled(button, disabled, reason) {
  button.disabled = disabled;
  button.title = disabled ? reason : '';
}

function renderLibrary() {
  $('#library').replaceChildren(
    hasRack() ? el('p', { class: 'lib-hint' }, 'Drag a component onto the rack to place it.') : null,
    libraryGroup('Built-in presets', app.meta.presets, true, app.metaLoaded ? 'No presets available.' : 'Loading…'),
    libraryGroup('Your components', app.state.components, false, 'None yet. Use Create Component to add one.'),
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
  const inRack = placementsOf(c.id).length;
  const actions = builtin
    ? [iconButton('i-copy', `Duplicate ${c.name}`, () => openComponentDialog('duplicate', c))]
    : [
      iconButton('i-edit', `Edit ${c.name}`, () => openComponentDialog('edit', c)),
      iconButton('i-copy', `Duplicate ${c.name}`, () => openComponentDialog('duplicate', c)),
      iconButton('i-trash', `Delete ${c.name}`, () => deleteComponent(c.id), 'danger'),
    ];
  return el('li', {
    class: 'lib-item',
    'data-drag': hasRack(),
    onpointerdown: (e) => {
      if (!e.target.closest('.icon-btn')) beginPress(e, { componentId: c.id, placementId: null });
    },
  },
    el('span', { class: 'swatch', style: { background: c.color }, 'aria-hidden': 'true' }),
    el('div', { class: 'lib-text' },
      el('div', { class: 'lib-name' }, c.name),
      el('div', { class: 'lib-specs' }, specLine(c), inRack ? ` · ${inRack} in rack` : ''),
    ),
    el('div', { class: 'lib-actions' }, actions),
  );
}

function renderCanvas() {
  const { rack } = app.state;
  $('#canvas-empty').hidden = rack !== null;
  $('#rack-view').replaceChildren(...(rack ? [rackView(rack)] : []));
}

function rackView(rack) {
  const stats = rackStats(rack);
  return el('div', { class: 'rack-wrap' },
    el('header', { class: 'rack-header' },
      el('div', {},
        el('h1', { class: 'rack-title' }, rack.name),
        el('p', { class: 'rack-stats' },
          `${stats.usedU} of ${rack.heightU}U used · ${stats.freeU}U free · ${stats.powerW.toLocaleString()} W`),
      ),
      el('button', { type: 'button', class: 'btn btn-outline btn-sm', onclick: () => openRackDialog(rack) },
        icon('i-edit'), 'Edit rack'),
    ),
    el('div', { class: 'rack-legend', 'aria-hidden': 'true' },
      el('span', {}, el('i', { class: 'nic' }), 'NIC'),
      el('span', {}, el('i', { class: 'psu' }), 'PSU'),
    ),
    rackGrid(rack),
  );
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
    if (!occ[u]) cells.push(emptySlot(u, gridRow));
  }
  for (const p of rack.placements) cells.push(mountedUnit(rack, p, rowOf));
  return el('div', {
    class: 'rack',
    role: 'group',
    'aria-label': `${rack.name}, ${rack.heightU}U`,
    style: { gridTemplateRows: `repeat(${rack.heightU}, var(--u))` },
  }, cells);
}

function emptySlot(u, gridRow) {
  return el('button', {
    type: 'button',
    class: 'slot',
    style: { gridColumn: '3', gridRow },
    'aria-label': `Add component at U${u}`,
    onclick: () => openPicker(u),
  }, icon('i-plus'), el('span', { class: 'slot-hint' }, `Add at U${u}`));
}

function mountedUnit(rack, p, rowOf) {
  const c = componentOf(p);
  const top = Math.min(topOf(p), rack.heightU);
  const where = uRange(p.startU, top);
  return el('button', {
    type: 'button',
    class: unitClass(c),
    style: { ...unitColors(c), gridColumn: '3', gridRow: `${rowOf(top)} / span ${top - p.startU + 1}` },
    title: `${placementName(p)} · ${where}\n${specLine(c)}`,
    'aria-label': `${placementName(p)}, ${where}. Edit placement.`,
    onclick: () => openPlacementDialog(p.id),
    onpointerdown: (e) => beginPress(e, { componentId: p.componentId, placementId: p.id }),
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
  const { components, rack } = app.state;
  return [
    {
      scope: 'components',
      label: 'Components',
      detail: components.length ? plural(components.length, 'custom component') : 'No custom components',
      enabled: components.length > 0,
    },
    {
      scope: 'rack',
      label: 'Rack',
      detail: rack ? `${rack.name} · ${rack.heightU}U` : 'No rack yet',
      enabled: rack !== null,
    },
    {
      scope: 'session',
      label: 'Full session',
      detail: 'Components and rack together',
      enabled: !isEmpty(),
    },
  ];
}

function openExportMenu() {
  const menu = $('#export-menu');
  menu.replaceChildren(...exportOptions().map((o) =>
    el('button', {
      type: 'button',
      class: 'menu-item',
      role: 'menuitem',
      disabled: !o.enabled,
      onclick: () => {
        closeExportMenu();
        exportScope(o.scope);
      },
    },
      el('span', {}, o.label),
      el('span', { class: 'menu-detail' }, o.detail),
    )));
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

// confirmDialog resolves to true when the user confirms.
function confirmDialog({ title, message, confirmLabel = 'Confirm', danger = false }) {
  const dialog = $('#confirm-dialog');
  $('#confirm-title').textContent = title;
  $('#confirm-message').textContent = message;
  const ok = $('#confirm-ok');
  ok.textContent = confirmLabel;
  ok.classList.toggle('btn-primary', !danger);
  ok.classList.toggle('btn-danger', danger);
  dialog.returnValue = '';
  dialog.showModal();
  // Resolve from the button press itself rather than waiting for the dialog's
  // 'close' event; 'close' still covers Escape. A promise settles only once.
  return new Promise((resolve) => {
    const form = dialog.querySelector('form');
    const onSubmit = (e) => resolve(e.submitter?.value === 'confirm');
    form.addEventListener('submit', onSubmit);
    dialog.addEventListener('close', () => {
      form.removeEventListener('submit', onSubmit);
      resolve(false);
    }, { once: true });
  });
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

// ---- Rack dialog ----

let editingRack = false;

function openRackDialog(rack = null) {
  editingRack = rack !== null;
  $('#rack-dialog-title').textContent = editingRack ? 'Edit rack' : 'Create rack';
  $('#rack-submit').textContent = editingRack ? 'Save' : 'Create rack';
  $('#rack-delete').hidden = !editingRack;
  $('#rack-name').value = rack?.name ?? 'Rack A';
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
  if (editingRack) {
    const top = Math.max(0, ...app.state.rack.placements.map(topOf));
    if (heightU < top) {
      return `Components are mounted up to U${top}. Move or remove them before shrinking the rack below ${top}U.`;
    }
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

  const editing = editingRack;
  update((s) => {
    if (editing) Object.assign(s.rack, { name, heightU });
    else s.rack = { id: newId('r'), name, heightU, placements: [] };
  });
  $('#rack-dialog').close();
  toast(editing ? 'Rack updated.' : `Created ${name} (${heightU}U).`);
}

async function deleteRack() {
  const { rack } = app.state;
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
    s.rack = null;
  });
  toast('Rack deleted.');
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
  $('#comp-note').textContent = placed ? `Changes apply to its ${plural(placed, 'placement')} in the rack.` : '';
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
  if (componentForm.mode === 'edit' && app.state.rack) {
    const { id } = componentForm;
    const conflict = firstConflict(app.state.rack, (p) => (p.componentId === id ? c.heightU : heightOf(p)));
    if (conflict) return `That height doesn't fit where it's placed: ${conflict}`;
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
  const ok = await confirmDialog({
    title: `Delete "${c.name}"?`,
    message: n
      ? `It's placed in the rack ${n === 1 ? 'once' : `${n} times`}. Deleting it also removes ${n === 1 ? 'that placement' : 'those placements'}.`
      : 'It will be removed from your library.',
    confirmLabel: 'Delete',
    danger: true,
  });
  if (!ok) return;
  update((s) => {
    s.components = s.components.filter((x) => x.id !== id);
    if (s.rack) s.rack.placements = s.rack.placements.filter((p) => p.componentId !== id);
  });
  toast(`Deleted ${c.name}.`);
}

// ---- Component picker (opened from an empty U) ----

let pickerU = 1;

function openPicker(u) {
  pickerU = u;
  const run = freeRunFrom(app.state.rack, u);
  $('#picker-title').textContent = `Add component at U${u}`;
  $('#picker-sub').textContent = `${run}U free from U${u} upward.`;
  $('#picker-label').value = '';
  renderPickerList(run);
  $('#picker-dialog').showModal();
  $('#picker-label').focus();
}

function renderPickerList(run) {
  const items = [
    ...app.meta.presets.map((c) => pickItem(c, run, true)),
    ...app.state.components.map((c) => pickItem(c, run, false)),
  ];
  if (!app.state.components.length) {
    items.push(el('p', { class: 'picker-empty' }, 'Want something else? Use Create Component in the sidebar.'));
  }
  $('#picker-list').replaceChildren(...items);
}

function pickItem(c, run, builtin) {
  const top = pickerU + c.heightU - 1;
  let reason = '';
  if (c.heightU > run) {
    reason = pickerU + run - 1 === app.state.rack.heightU
      ? `Needs ${c.heightU}U, only ${run}U left at the top of the rack`
      : `Needs ${c.heightU}U, only ${run}U free here`;
  }
  return el('button', { type: 'button', class: 'pick', disabled: Boolean(reason), onclick: () => placeComponent(c) },
    el('span', { class: 'swatch', style: { background: c.color }, 'aria-hidden': 'true' }),
    el('span', { class: 'pick-text' },
      el('span', { class: 'pick-name' }, c.name, builtin ? el('span', { class: 'badge' }, 'Built-in') : null),
      el('span', { class: 'pick-specs' }, specLine(c)),
    ),
    el('span', { class: 'pick-side' }, reason || uRange(pickerU, top)),
  );
}

function placeComponent(c) {
  $('#picker-dialog').close();
  addPlacement(c, pickerU, $('#picker-label').value.trim());
}

function addPlacement(c, startU, label) {
  update((s) => {
    s.rack.placements.push({ id: newId('p'), componentId: c.id, startU, ...(label && { label }) });
  });
  const where = uRange(startU, startU + c.heightU - 1);
  toast(label ? `Placed ${label} at ${where}.` : `Placed ${c.name} at ${where}. Click it to add a label.`);
}

function movePlacement(id, startU) {
  const p = app.state.rack.placements.find((x) => x.id === id);
  if (!p || p.startU === startU) return;
  update(() => {
    p.startU = startU;
  });
  toast(`Moved ${placementName(p)} to ${uRange(startU, topOf(p))}.`);
}

// ---- Placement dialog (label, move, remove) ----

let placementId = null;

const currentPlacement = () => app.state.rack.placements.find((p) => p.id === placementId);

function openPlacementDialog(id) {
  placementId = id;
  const p = currentPlacement();
  const c = componentOf(p);
  $('#placement-title').textContent = c.name;
  $('#placement-sub').textContent = specLine(c);
  $('#placement-label').value = p.label ?? '';
  $('#placement-start').value = p.startU;
  $('#placement-start').max = app.state.rack.heightU;
  showFormError('#placement-error', '');
  updatePlacementHint();
  $('#placement-dialog').showModal();
  $('#placement-label').focus();
}

function updatePlacementHint() {
  const p = currentPlacement();
  const h = heightOf(p);
  const start = Number($('#placement-start').value);
  const spots = formatRanges(validStarts(app.state.rack, h, p.id)) || 'none';
  const occupies = Number.isInteger(start) && start >= 1 ? `Occupies ${uRange(start, start + h - 1)}. ` : '';
  $('#placement-hint').textContent = `${occupies}Free bottom positions for this ${h}U unit: ${spots}.`;
}

function onPlacementSubmit(e) {
  e.preventDefault();
  const p = currentPlacement();
  const label = $('#placement-label').value.trim();
  const startU = Number($('#placement-start').value);
  const error = Number.isInteger(startU)
    ? fitProblem(app.state.rack, heightOf(p), startU, p.id)
    : 'The position must be a whole number.';
  showFormError('#placement-error', error);
  if (error) return;

  const moved = startU !== p.startU;
  update(() => {
    p.startU = startU;
    if (label) p.label = label;
    else delete p.label;
  });
  $('#placement-dialog').close();
  toast(moved ? `Moved ${placementName(p)} to ${uRange(startU, topOf(p))}.` : `Saved ${placementName(p)}.`);
}

function removePlacement() {
  const p = currentPlacement();
  const name = placementName(p);
  update((s) => {
    s.rack.placements = s.rack.placements.filter((x) => x.id !== p.id);
  });
  $('#placement-dialog').close();
  toast(`Removed ${name} from the rack.`);
}

// ---- Drag and drop ----
// Placed units can be dragged to a new position, and library components can be
// dragged onto the rack. Pointer events (rather than the HTML5 drag API) make
// mouse, pen and touch behave the same. A touch drag starts with a long press,
// so an ordinary swipe still scrolls the page.

const DRAG_THRESHOLD_PX = 5;
const LONG_PRESS_MS = 350;
const TOUCH_SLOP_PX = 10;
const AUTOSCROLL_EDGE_PX = 48;

let drag = null;
let autoScrollFrame = 0;

function beginPress(e, item) {
  if (e.button !== 0 || drag || !app.state.rack) return;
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
    scrollSpeed: 0,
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
  const p = drag.placementId ? app.state.rack.placements.find((x) => x.id === drag.placementId) : null;
  drag.active = true;
  drag.heightU = c.heightU;
  drag.originU = p?.startU ?? null;
  // Keep the grabbed spot under the pointer: how many Us above the unit's bottom it was picked up.
  drag.grabOffset = p ? Math.min(Math.max(pointerU(drag.startY) - p.startU, 0), c.heightU - 1) : 0;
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

// pointerU converts a viewport y coordinate to a rack U (it may fall outside 1..heightU).
function pointerU(y) {
  const { heightU } = app.state.rack;
  const bay = $('#rack-view .bay').getBoundingClientRect();
  return heightU - Math.floor((y - bay.top) / (bay.height / heightU));
}

function updateDragTarget() {
  const { rack } = app.state;
  const rackEl = $('#rack-view .rack');
  const box = rackEl.getBoundingClientRect();
  const margin = 24;
  const over = drag.x > box.left - margin && drag.x < box.right + margin
    && drag.y > box.top - margin && drag.y < box.bottom + margin;
  drag.target = null;
  if (over) {
    const h = drag.heightU;
    // Clamp so dragging past either end of the rack snaps to the end.
    const startU = Math.min(Math.max(pointerU(drag.y) - drag.grabOffset, 1), Math.max(rack.heightU - h + 1, 1));
    const problem = h > rack.heightU
      ? `It's ${h}U, taller than the ${rack.heightU}U rack.`
      : fitProblem(rack, h, startU, drag.placementId);
    drag.target = { startU, problem };
  }
  renderDragFeedback(rack, rackEl);
}

function renderDragFeedback(rack, rackEl) {
  const { target, ghost, preview } = drag;
  ghost.style.transform = `translate(${drag.x + 14}px, ${drag.y + 14}px)`;
  ghost.classList.toggle('invalid', Boolean(target?.problem));
  const status = ghost.querySelector('.drag-ghost-status');
  if (!target) {
    status.textContent = drag.placementId ? 'Release to cancel' : 'Drop on the rack to place it';
    preview.remove();
    return;
  }
  const top = Math.min(target.startU + drag.heightU - 1, rack.heightU);
  const where = uRange(target.startU, top);
  if (target.problem) status.textContent = target.problem;
  else status.textContent = target.startU === drag.originU ? 'Current position' : `Drop at ${where}`;
  preview.textContent = where;
  preview.classList.toggle('invalid', Boolean(target.problem));
  preview.style.gridRow = `${rack.heightU - top + 1} / span ${top - target.startU + 1}`;
  if (!preview.isConnected) rackEl.append(preview);
}

function onDragEnd(e) {
  if (e.pointerId !== drag.pointerId) return;
  const { active, cancelled, target, placementId, componentId } = drag;
  endDrag();
  if (!active) return; // a plain click or tap
  suppressNextClick();
  if (cancelled || !target) return;
  if (target.problem) toast(`Can't drop there. ${target.problem}`, 'error');
  else if (placementId) movePlacement(placementId, target.startU);
  else addPlacement(findComponent(componentId), target.startU, '');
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

// After a drag the browser still fires a click on the dragged unit; swallow it
// so the placement dialog doesn't open.
function suppressNextClick() {
  const swallow = (e) => {
    e.stopPropagation();
    e.preventDefault();
  };
  window.addEventListener('click', swallow, { capture: true, once: true });
  setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0);
}

// The canvas scrolls on wide screens; on narrow ones the page itself does.
function dragScroller() {
  const canvas = $('#canvas');
  return canvas.scrollHeight > canvas.clientHeight + 1 ? canvas : document.scrollingElement;
}

// Scroll while the pointer is near the top or bottom edge, faster the closer it gets.
function updateAutoScroll() {
  const scroller = dragScroller();
  const box = scroller === document.scrollingElement ? { top: 0, bottom: innerHeight } : scroller.getBoundingClientRect();
  const top = Math.max(box.top, 0) + AUTOSCROLL_EDGE_PX;
  const bottom = Math.min(box.bottom, innerHeight) - AUTOSCROLL_EDGE_PX;
  const overshoot = drag.y < top ? drag.y - top : drag.y > bottom ? drag.y - bottom : 0;
  drag.scroller = scroller;
  drag.scrollSpeed = Math.max(-24, Math.min(24, Math.round(overshoot / 3)));
  if (drag.scrollSpeed && !autoScrollFrame) autoScrollFrame = requestAnimationFrame(autoScrollStep);
}

function autoScrollStep() {
  autoScrollFrame = 0;
  if (!drag?.active || drag.cancelled || !drag.scrollSpeed) return;
  drag.scroller.scrollBy(0, drag.scrollSpeed);
  updateDragTarget();
  autoScrollFrame = requestAnimationFrame(autoScrollStep);
}

// ---- Import / export ----

const sessionFile = (s) => ({ type: 'session', version: 1, components: s.components, rack: s.rack });

async function postJSON(url, body) {
  return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
}

async function validateOnServer(text) {
  const res = await postJSON('/api/validate', text);
  if (!res.ok) throw new Error(`the server returned ${res.status}`);
  return res.json();
}

async function exportScope(scope) {
  try {
    const res = await postJSON(`/api/export?scope=${encodeURIComponent(scope)}`, JSON.stringify(sessionFile(app.state)));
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

async function importSession(f, fileName) {
  if (!isEmpty()) {
    const ok = await confirmDialog({
      title: 'Replace the current session?',
      message: `${fileName} will replace your rack and custom components. Built-in presets aren't affected.`,
      confirmLabel: 'Replace session',
      danger: true,
    });
    if (!ok) return;
  }
  update((s) => {
    s.components = f.components;
    s.rack = f.rack ?? null;
  });
  const parts = [plural(f.components.length, 'component')];
  if (f.rack) parts.push(`rack "${f.rack.name}"`);
  toast(`Imported session: ${parts.join(' and ')}.`);
}

async function importComponents(f, fileName) {
  if (!f.components.length) {
    toast(`${fileName} has no custom components to import (only built-in presets).`);
    return;
  }
  const { merged, added, updated } = mergeComponents(app.state.components, f.components);
  // Updated definitions may change heights of components already in the rack.
  const check = await validateOnServer(JSON.stringify(sessionFile({ components: merged, rack: app.state.rack })));
  if (!check.ok) {
    showErrors(`Can't import ${fileName}`, 'Importing these components would break the current rack:', check.errors);
    return;
  }
  update((s) => {
    s.components = merged;
  });
  toast(`Imported ${plural(f.components.length, 'component')}: ${added} new, ${updated} updated.`);
}

async function importRack(f, fileName) {
  const current = app.state.rack;
  if (current) {
    const n = current.placements.length;
    const ok = await confirmDialog({
      title: `Replace "${current.name}"?`,
      message: `${fileName} will replace the current rack${n ? ` and its ${plural(n, 'placed component')}` : ''} `
        + `with "${f.rack.name}" (${f.rack.heightU}U). Components it uses are added to your library.`,
      confirmLabel: 'Replace rack',
      danger: true,
    });
    if (!ok) return;
  }
  const { merged } = mergeComponents(app.state.components, f.components);
  update((s) => {
    s.components = merged;
    s.rack = f.rack;
  });
  toast(`Imported rack "${f.rack.name}" with ${plural(f.rack.placements.length, 'placed component')}.`);
}

// ---- Session ----

async function clearSession() {
  const parts = [];
  if (hasRack()) parts.push(`the rack "${app.state.rack.name}"`);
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
    s.rack = null;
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
