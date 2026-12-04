// Small pure helpers behind the right-click menus. No DOM, storage or network:
// loaded as a plain script by the app (global `Menu`) and by Node for the tests.
const Menu = (() => {
  // menuPosition places a w x h menu opened at (x, y) inside a vw x vh window,
  // keeping `margin` pixels from every edge. A menu bigger than the window
  // sticks to the top-left margin.
  function menuPosition(x, y, w, h, vw, vh, margin = 8) {
    const clamp = (v, hi) => Math.max(margin, Math.min(v, hi));
    return { left: clamp(x, vw - w - margin), top: clamp(y, vh - h - margin) };
  }

  // nextIndex is the item to focus after a key press: ArrowDown/ArrowUp move to
  // the next/previous enabled item and wrap, Home/End go to the first/last
  // enabled one. `from` is -1 when nothing is focused yet; `disabled[i]` says
  // item i can't be focused. Returns -1 when no item can be, and `from` for any
  // other key.
  function nextIndex(from, key, count, disabled = []) {
    const enabled = [];
    for (let i = 0; i < count; i++) if (!disabled[i]) enabled.push(i);
    if (enabled.length === 0) return -1;
    switch (key) {
      case 'Home': return enabled[0];
      case 'End': return enabled[enabled.length - 1];
      case 'ArrowDown': return enabled.find((i) => i > from) ?? enabled[0];
      case 'ArrowUp': return [...enabled].reverse().find((i) => i < from) ?? enabled[enabled.length - 1];
      default: return from;
    }
  }

  // cleanEntries returns the entries to show: hidden ones (false, null,
  // undefined) are dropped, and separators ('sep') at the start or end, or
  // doubled, are removed. The input is not changed.
  function cleanEntries(entries) {
    const out = [];
    for (const e of entries ?? []) {
      if (!e) continue;
      if (e === 'sep' && (out.length === 0 || out[out.length - 1] === 'sep')) continue;
      out.push(e);
    }
    if (out[out.length - 1] === 'sep') out.pop();
    return out;
  }

  // nearestStart picks the free start nearest `from` (a tie goes to the higher
  // U, which is above), or null if there is none.
  function nearestStart(starts, from) {
    let best = null;
    for (const s of starts ?? []) {
      if (best === null || Math.abs(s - from) < Math.abs(best - from) || (Math.abs(s - from) === Math.abs(best - from) && s > best)) best = s;
    }
    return best;
  }

  // copyLabel names a duplicate of a unit: "web-01" -> "web-01 (copy)" -> "web-01 (copy 2)"
  // and so on, cut to fit `max` characters. An empty label stays empty.
  function copyLabel(label, max = 64) {
    const base = (label ?? '').trim();
    if (!base) return '';
    const m = base.match(/^(.*) \(copy(?: (\d+))?\)$/);
    const stem = m ? m[1] : base;
    const suffix = m ? ` (copy ${(m[2] ? Number(m[2]) : 1) + 1})` : ' (copy)';
    return stem.slice(0, Math.max(0, max - suffix.length)) + suffix;
  }

  return { menuPosition, nextIndex, cleanEntries, nearestStart, copyLabel };
})();

if (typeof module !== 'undefined') module.exports = Menu;
