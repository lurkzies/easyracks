// Power estimates for racks. Pure functions, no DOM, storage or network: loaded
// as a plain script by the app (global `Power`) and by Node for the tests.
//
// Every device gets two figures:
//   wMax  the worst case, used for pass/fail checks
//   wTyp  an estimated typical draw, informational, with a confidence label
// All factors are local data (DEFAULT_SETTINGS) that the user can edit.
const Power = (() => {
  // Power classes, and the factor row each one uses. The factors derate a
  // rated wattage to a typical one: kNp for a nameplate (PSU rating), kMax for
  // a datasheet maximum. `source` is a note shown next to the editable row.
  const DEFAULT_SETTINGS = {
    voltageV: 208,
    phase: 'single',
    pf: 0.95,
    poeEta: 0.92, // PoE supply efficiency (0.90 to 0.93)
    poeUnknownFraction: 0.5, // expected PoE load as a share of the budget, when not given
    usableFraction: 0.8, // continuous-load limit: usable capacity as a share of a rating
    normalFeedGuideline: 0.4, // with A/B feeds, normal load per feed should stay under this share of the rating
    defaultPduRatingA: 30, // for a PDU with no rating of its own
    factors: {
      server: { kNp: 0.67, kMax: 0.75, source: 'Typical server draw as a share of PSU nameplate / datasheet max (editable).' },
      switch: { kNp: 0.4, kMax: 0.65, source: 'Non-PoE switch and router (editable).' },
      firewall: { kNp: 0.5, kMax: 0.7, source: 'Firewall and appliance. Low confidence: extrapolated (editable).' },
      storage: { kNp: 0.67, kMax: 0.75, source: 'Storage arrays (editable).' },
      passive: { kNp: 0, kMax: 0, source: 'Passive gear draws no power; locked.' },
    },
  };

  // Classes that have no row of their own borrow another one, and say so.
  const BORROWED_ROW = { 'poe-switch': 'switch', other: 'server' };
  const ENTERED_TYPES = ['nameplate', 'datasheet-max', 'typical'];

  // defaultClass is the power class of a component saved with only a display
  // category (every component before this feature existed).
  function defaultClass(category) {
    switch (category) {
      case 'server': return 'server';
      case 'switch':
      case 'router': return 'switch';
      case 'patch-panel':
      case 'pdu': return 'passive';
      default: return 'other';
    }
  }

  // A usable number: finite and not negative. Anything else is reported by the caller.
  const isWatts = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0;

  // factorRow finds the kNp/kMax row for a class, noting when it had to borrow one.
  function factorRow(cls, settings, assumptions) {
    const factors = settings.factors ?? DEFAULT_SETTINGS.factors;
    if (factors[cls]) return factors[cls];
    const lender = BORROWED_ROW[cls] ?? 'server';
    if (cls === 'poe-switch') assumptions.push('no PoE details given: used the switch row');
    else assumptions.push(`no factor row for class "${cls ?? ''}": used the ${lender} row`);
    return factors[lender] ?? DEFAULT_SETTINGS.factors[lender];
  }

  // deviceWatts estimates one device.
  //
  // device = {
  //   cls, enteredW, enteredType: 'nameplate' | 'datasheet-max' | 'typical',
  //   typicalW?, typicalSource?: 'measured' | 'datasheet',
  //   poe?: { budgetW, baseMaxW, baseTypW, expectedPdW? }
  // }
  // Redundant PSUs make no difference: enteredW is the rating of ONE PSU, and
  // it is never multiplied by a PSU count.
  //
  // Returns { wMax, wTyp, confidence: 'measured' | 'datasheet' | 'derated' | 'n/a',
  //           source: 'passive' | 'override' | 'poe' | 'kMax' | 'kNp' | 'derived', assumptions: string[] }
  function deviceWatts(device, settings = DEFAULT_SETTINGS) {
    const d = device ?? {};
    const s = { ...DEFAULT_SETTINGS, ...settings };
    const assumptions = [];

    if (d.cls === 'passive') return { wMax: 0, wTyp: 0, confidence: 'n/a', source: 'passive', assumptions };

    const type = ENTERED_TYPES.includes(d.enteredType) ? d.enteredType : 'nameplate';
    if (d.enteredType !== undefined && type !== d.enteredType) assumptions.push(`unknown wattage type "${d.enteredType}": treated as nameplate`);
    const hasPoe = d.poe && isWatts(d.poe.budgetW) && d.poe.budgetW > 0;
    // A PoE switch with PoE details doesn't use a factor row for its estimate.
    const row = factorRow(d.cls, s, hasPoe ? [] : assumptions);

    let entered = d.enteredW;
    if (!isWatts(entered)) {
      if (!hasPoe) assumptions.push('no usable wattage entered: counted as 0 W');
      entered = 0;
    }

    // ---- W_max
    let wMax;
    if (hasPoe) {
      const eta = s.poeEta > 0 ? s.poeEta : DEFAULT_SETTINGS.poeEta;
      wMax = (isWatts(d.poe.baseMaxW) ? d.poe.baseMaxW : 0) + d.poe.budgetW / eta;
      // The supply cannot deliver more than its input rating.
      if (type === 'nameplate' && entered > 0 && wMax > entered) wMax = entered;
    } else if (type === 'typical') {
      // Only a typical figure is known, so the worst case is estimated from it.
      wMax = row.kMax > 0 ? entered / row.kMax : entered;
      assumptions.push('max derived from typical');
    } else {
      wMax = entered;
    }

    // ---- W_typ: the first rule that applies wins
    let wTyp;
    let confidence;
    let source;
    if (isWatts(d.typicalW) && d.typicalW > 0) {
      wTyp = d.typicalW;
      confidence = d.typicalSource === 'measured' ? 'measured' : 'datasheet';
      source = 'override';
    } else if (type === 'typical') {
      wTyp = entered;
      confidence = d.typicalSource === 'measured' ? 'measured' : 'datasheet';
      source = 'override';
    } else if (hasPoe) {
      const eta = s.poeEta > 0 ? s.poeEta : DEFAULT_SETTINGS.poeEta;
      const known = isWatts(d.poe.expectedPdW);
      const pd = known ? d.poe.expectedPdW : d.poe.budgetW * s.poeUnknownFraction;
      if (!known) assumptions.push(`expected PD load assumed at ${Math.round(s.poeUnknownFraction * 100)}% of budget`);
      wTyp = (isWatts(d.poe.baseTypW) ? d.poe.baseTypW : 0) + pd / eta;
      confidence = known ? 'datasheet' : 'derated';
      source = 'poe';
    } else if (type === 'datasheet-max') {
      wTyp = row.kMax * entered;
      confidence = 'derated';
      source = 'kMax';
    } else {
      wTyp = row.kNp * entered;
      confidence = 'derated';
      source = 'kNp';
    }
    return { wMax, wTyp, confidence, source, assumptions };
  }

  // ---- Amps ----

  // amps converts watts to current: single-phase I = W / (V x PF); balanced
  // three-phase I(line) = W / (sqrt(3) x V(LL) x PF). Without a voltage or power
  // factor there is nothing to divide by, so the answer is 0.
  function amps(watts, { voltageV, phase = 'single', pf }) {
    if (!(voltageV > 0) || !(pf > 0) || !(watts > 0)) return 0;
    const threePhase = typeof phase === 'string' && phase.startsWith('three');
    return watts / ((threePhase ? Math.sqrt(3) : 1) * voltageV * pf);
  }

  // deltaLegAmps is the line current of a 208 V delta bank loaded between two
  // pairs of legs: I_A = sqrt(I_AB^2 + I_CA^2 + I_AB x I_CA).
  const deltaLegAmps = (iAB, iCA) => Math.sqrt(iAB * iAB + iCA * iCA + iAB * iCA);

  // ---- Cords and failover ----

  // cordShares splits a device's load over its cords: the cords that are still
  // live share it equally, the lost ones (by index) carry nothing. If none
  // survive, every share is 0 (the device has lost power).
  function cordShares(count, lost = []) {
    const live = [];
    for (let i = 0; i < count; i++) if (!lost.includes(i)) live.push(i);
    return Array.from({ length: count }, (_, i) => (live.includes(i) ? 1 / live.length : 0));
  }

  // statusOf judges a PDU on its failover load against its usable capacity.
  // Green: even the worst case fits. Amber: the typical load fits but the
  // worst case does not. Red: even the typical load does not fit.
  function statusOf({ failoverMaxA, failoverTypA, usableA }) {
    if (failoverTypA > usableA) return 'red';
    if (failoverMaxA > usableA) return 'amber';
    return 'green';
  }

  const pct = (a, rating) => (rating > 0 ? (a / rating) * 100 : null);

  // analyzeRack works out the load on every PDU, normally and when each feed
  // fails, from plain objects:
  //   input.devices = [{ id, name?, cls, ...deviceWatts inputs, pf?, cords: [pduId, ...] }]
  //   input.pdus    = [{ id, feed: 'A' | 'B' | null, ratingA?, voltageV?, phase?, usableFraction? }]
  // Each device's load is shared equally by its cords that are still live. When
  // a feed fails its PDUs carry nothing and the survivors pick up the shares.
  function analyzeRack(input, settings = DEFAULT_SETTINGS) {
    const s = { ...DEFAULT_SETTINGS, ...settings };
    const devices = Array.isArray(input?.devices) ? input.devices : [];
    const pdus = Array.isArray(input?.pdus) ? input.pdus : [];
    const pduById = new Map(pdus.map((p) => [p.id, p]));
    const warnings = [];
    const label = (d) => d.name ?? d.id;

    const electrical = (p) => ({ voltageV: p?.voltageV ?? s.voltageV, phase: p?.phase ?? s.phase });
    const rows = devices.map((d) => {
      const w = deviceWatts(d, s);
      const pf = d.pf > 0 ? d.pf : s.pf;
      return { d, w, pf, pduIds: (Array.isArray(d.cords) ? d.cords : []).filter((id) => pduById.has(id)) };
    });

    // Visitors (devices of other racks plugged into this rack's PDUs) load the
    // PDUs but are not part of this rack's totals.
    const totals = { wMax: 0, wTyp: 0, aMax: 0, aTyp: 0, legacyW: 0 };
    const unassigned = { count: 0, wMax: 0, wTyp: 0 };
    for (const { d, w, pf, pduIds } of rows) {
      if (d.visitor) continue;
      totals.wMax += w.wMax;
      totals.wTyp += w.wTyp;
      totals.aMax += amps(w.wMax, { ...electrical(), pf });
      totals.aTyp += amps(w.wTyp, { ...electrical(), pf });
      if (isWatts(d.enteredW)) totals.legacyW += d.enteredW;
      if (d.cls !== 'passive' && pduIds.length === 0) {
        unassigned.count++;
        unassigned.wMax += w.wMax;
        unassigned.wTyp += w.wTyp;
        warnings.push(`${label(d)} is not plugged into any PDU in this rack`);
      }
    }

    // One load table per scenario: nothing failed (null), or one feed failed.
    const feeds = [...new Set(pdus.map((p) => p.feed).filter(Boolean))];
    const scenarios = [null, ...feeds];
    const loads = new Map(); // scenario -> Map(pduId -> { wMax, wTyp, aMax, aTyp })
    const lostWarned = new Set();
    for (const failed of scenarios) {
      const table = new Map(pdus.map((p) => [p.id, { wMax: 0, wTyp: 0, aMax: 0, aTyp: 0 }]));
      for (const { d, w, pf, pduIds } of rows) {
        if (pduIds.length === 0) continue;
        const lost = pduIds.map((id, i) => (failed && pduById.get(id).feed === failed ? i : -1)).filter((i) => i >= 0);
        if (lost.length === pduIds.length) {
          const key = `${d.id}|${failed}`;
          if (!lostWarned.has(key)) {
            lostWarned.add(key);
            warnings.push(`${label(d)} loses power if feed ${failed} fails`);
          }
          continue;
        }
        cordShares(pduIds.length, lost).forEach((share, i) => {
          if (share === 0) return;
          const cell = table.get(pduIds[i]);
          const e = electrical(pduById.get(pduIds[i]));
          cell.wMax += w.wMax * share;
          cell.wTyp += w.wTyp * share;
          cell.aMax += amps(w.wMax * share, { ...e, pf });
          cell.aTyp += amps(w.wTyp * share, { ...e, pf });
        });
      }
      loads.set(failed, table);
    }

    const redundant = feeds.length >= 2;
    const report = pdus.filter((p) => !p.foreign).map((p) => {
      const ratingA = p.ratingA > 0 ? p.ratingA : p.ratingA === undefined ? s.defaultPduRatingA : 0;
      const usableA = ratingA * (p.usableFraction > 0 ? p.usableFraction : s.usableFraction);
      const view = (cell) => ({ ...cell, pctOfRating: pct(cell.aMax, ratingA), pctTypOfRating: pct(cell.aTyp, ratingA) });
      const normal = view(loads.get(null).get(p.id));
      const byFailedFeed = {};
      let worst = { scenario: null, cell: loads.get(null).get(p.id) };
      let typA = normal.aTyp;
      for (const f of feeds) {
        if (f === p.feed) continue; // this PDU is the one that failed
        const cell = loads.get(f).get(p.id);
        byFailedFeed[f] = view(cell);
        typA = Math.max(typA, cell.aTyp);
        if (cell.aMax > worst.cell.aMax) worst = { scenario: f, cell };
      }
      const failover = { ...view(worst.cell), scenario: worst.scenario, aTyp: typA, pctTypOfRating: pct(typA, ratingA) };
      return {
        id: p.id,
        feed: p.feed ?? null,
        ratingA,
        usableA,
        normal,
        failover,
        byFailedFeed,
        status: statusOf({ failoverMaxA: failover.aMax, failoverTypA: failover.aTyp, usableA }),
        normalGuidelineExceeded: redundant && p.feed != null && normal.aMax > ratingA * s.normalFeedGuideline,
      };
    });

    let worst = null;
    for (const p of report) {
      if (!worst || p.failover.aMax > worst.aMax) {
        worst = { pduId: p.id, scenario: p.failover.scenario, aMax: p.failover.aMax, pctOfRating: p.failover.pctOfRating };
      }
    }
    return {
      totals,
      devices: rows.filter(({ d }) => !d.visitor).map(({ d, w }) => ({ id: d.id, ...w })),
      pdus: report,
      worst,
      unassigned,
      warnings,
    };
  }

  // deviceFromComponent turns a stored component (and, optionally, a
  // placement's power overrides) into the input deviceWatts takes. Defaults
  // live here, in code: a component with no power object is a nameplate figure
  // of the class its category implies, so its old wattage is its W_max.
  function deviceFromComponent(c, placementPower) {
    const p = c?.power ?? {};
    const o = placementPower ?? {};
    const psuTotal = Math.max(0, c?.psus ?? 0) + Math.max(0, c?.psusC19 ?? 0);
    const device = {
      cls: p.class || defaultClass(c?.category),
      enteredW: c?.powerW,
      enteredType: p.type || 'nameplate',
      psuMode: p.psuMode || (psuTotal > 1 ? '1+1' : 'single'),
    };
    if (p.typicalW > 0) device.typicalW = p.typicalW;
    if (p.typicalSource) device.typicalSource = p.typicalSource;
    if (p.pf > 0) device.pf = p.pf;
    if (p.poe) device.poe = { ...p.poe };
    if (o.typicalW > 0) device.typicalW = o.typicalW;
    if (o.typicalSource) device.typicalSource = o.typicalSource;
    if (o.expectedPdW !== undefined && o.expectedPdW !== null && device.poe) device.poe.expectedPdW = o.expectedPdW;
    return device;
  }

  // ---- Settings ----

  const CLASSES = ['server', 'switch', 'poe-switch', 'firewall', 'storage', 'passive', 'other'];
  const PHASES = ['single', 'three-wye', 'three-delta'];
  const MAX_SOURCE_LEN = 200; // as in the Go limits
  const clone = (x) => JSON.parse(JSON.stringify(x));
  const inRange = (n, lo, hi, loOpen = false) => typeof n === 'number' && Number.isFinite(n) && (loOpen ? n > lo : n >= lo) && n <= hi;

  // sanitizeSettings turns whatever was stored (or nothing) into a complete,
  // valid settings object: good values are kept, missing or bad ones fall back
  // to the defaults, unknown classes are dropped, and the passive row stays 0.
  // It returns a new object and does not change its input.
  function sanitizeSettings(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const d = DEFAULT_SETTINGS;
    const pick = (key, lo, hi, loOpen) => (inRange(r[key], lo, hi, loOpen) ? r[key] : d[key]);
    const out = {
      voltageV: pick('voltageV', 100, 600),
      phase: PHASES.includes(r.phase) ? r.phase : d.phase,
      pf: pick('pf', 0, 1, true),
      poeEta: pick('poeEta', 0, 1, true),
      poeUnknownFraction: pick('poeUnknownFraction', 0, 1),
      usableFraction: pick('usableFraction', 0, 1, true),
      normalFeedGuideline: pick('normalFeedGuideline', 0, 1, true),
      defaultPduRatingA: pick('defaultPduRatingA', 0, 1000, true),
      factors: clone(d.factors),
    };
    const given = r.factors && typeof r.factors === 'object' ? r.factors : {};
    for (const cls of CLASSES) {
      const g = given[cls];
      if (!g || typeof g !== 'object') continue;
      const base = out.factors[cls] ?? { kNp: d.factors.server.kNp, kMax: d.factors.server.kMax, source: '' };
      out.factors[cls] = {
        kNp: inRange(g.kNp, 0, 1.5) ? g.kNp : base.kNp,
        kMax: inRange(g.kMax, 0, 1.5) ? g.kMax : base.kMax,
        source: typeof g.source === 'string' ? g.source.trim().slice(0, MAX_SOURCE_LEN) : base.source,
      };
    }
    out.factors.passive = { ...out.factors.passive, kNp: 0, kMax: 0 };
    return out;
  }

  // settingsProblem describes the first thing wrong with a settings object, in
  // words for a form, or returns null. Unlike sanitizeSettings it doesn't repair.
  function settingsProblem(s) {
    if (!inRange(s?.voltageV, 100, 600)) return 'Voltage must be between 100 and 600 V.';
    if (!PHASES.includes(s.phase)) return 'Pick a phase.';
    if (!inRange(s.pf, 0, 1, true)) return 'The power factor must be above 0 and at most 1.';
    if (!inRange(s.usableFraction, 0, 1, true)) return 'Usable capacity must be above 0% and at most 100%.';
    if (!inRange(s.normalFeedGuideline, 0, 1, true)) return 'The normal-load guideline must be above 0% and at most 100%.';
    if (!inRange(s.defaultPduRatingA, 0, 1000, true)) return 'The default PDU rating must be above 0 and at most 1000 A.';
    if (!inRange(s.poeEta, 0, 1, true)) return 'PoE efficiency must be above 0 and at most 1.';
    if (!inRange(s.poeUnknownFraction, 0, 1)) return 'The assumed PoE load must be between 0% and 100% of the budget.';
    for (const [cls, f] of Object.entries(s.factors ?? {})) {
      const name = cls.charAt(0).toUpperCase() + cls.slice(1);
      if (!inRange(f.kNp, 0, 1.5)) return `${name}: the nameplate factor must be between 0 and 1.5.`;
      if (!inRange(f.kMax, 0, 1.5)) return `${name}: the datasheet-max factor must be between 0 and 1.5.`;
      if (typeof f.source === 'string' && f.source.length > MAX_SOURCE_LEN) return `${name}: the source note is longer than ${MAX_SOURCE_LEN} characters.`;
    }
    return null;
  }

  // ---- From app state to analysis input ----

  const UNKNOWN_COMPONENT = { name: 'Unknown component', category: 'other', powerW: 0, psus: 0, psusC19: 0 };

  // buildRackInput gathers what analyzeRack needs for one rack from the app
  // state ({ components, racks, powerLinks }) and the built-in presets.
  //   devices: the rack's placements, each with the PDUs its cords go to, plus
  //            "visitors": placements of other racks plugged into this rack's PDUs
  //   pdus:    the rack's PDUs, plus "foreign" PDUs of other racks that its own
  //            devices (or visitors) are plugged into; those carry load in the
  //            analysis but are not listed in its report
  // A cord whose outlet is outside the plan does not reach any PDU here.
  function buildRackInput(state, rackId, presets = []) {
    const racks = state?.racks ?? [];
    const rack = racks.find((r) => r.id === rackId);
    if (!rack) return { devices: [], pdus: [] };
    const library = new Map([...(state.components ?? []), ...presets].map((c) => [c.id, c]));
    const cordsByPlacement = new Map();
    for (const w of state.powerLinks ?? []) {
      const id = w?.psu?.placementId;
      const pduId = w?.outlet?.pduId;
      if (!id || !pduId) continue;
      if (!cordsByPlacement.has(id)) cordsByPlacement.set(id, []);
      cordsByPlacement.get(id).push(pduId);
    }
    const pduById = new Map();
    for (const r of racks) for (const d of r.pdus ?? []) pduById.set(d.id, { d, rackId: r.id });
    const ownPdus = new Set((rack.pdus ?? []).map((d) => d.id));

    const deviceOf = (p, extra) => {
      const c = library.get(p.componentId) ?? UNKNOWN_COMPONENT;
      return { id: p.id, name: p.label || c.name, ...deviceFromComponent(c, p.power), cords: cordsByPlacement.get(p.id) ?? [], ...extra };
    };
    const devices = (rack.placements ?? []).map((p) => deviceOf(p));
    for (const r of racks) {
      if (r.id === rackId) continue;
      for (const p of r.placements ?? []) {
        if ((cordsByPlacement.get(p.id) ?? []).some((id) => ownPdus.has(id))) devices.push(deviceOf(p, { visitor: true }));
      }
    }

    const wanted = new Set(ownPdus);
    for (const d of devices) for (const id of d.cords) if (pduById.has(id)) wanted.add(id);
    const pdus = [];
    for (const [id, { d }] of pduById) {
      if (!wanted.has(id)) continue;
      const pdu = { id, feed: d.feed || null, foreign: !ownPdus.has(id) };
      for (const key of ['ratingA', 'voltageV', 'phase', 'usableFraction']) if (d[key] !== undefined) pdu[key] = d[key];
      pdus.push(pdu);
    }
    // The rack's own PDUs first, in order, as the rack shows them.
    pdus.sort((a, b) => Number(a.foreign) - Number(b.foreign));
    return { devices, pdus };
  }

  // ---- Forms ----

  // specProblem describes the first thing wrong with a component's power object,
  // in words for a form, or returns null.
  function specProblem(p, maxW = 100000) {
    if (!p) return null;
    if (p.typicalW !== undefined && !inRange(p.typicalW, 0, maxW)) return `The typical wattage must be between 0 and ${maxW.toLocaleString('en-US')} W.`;
    if (p.pf !== undefined && !inRange(p.pf, 0, 1, true)) return 'The power factor must be above 0 and at most 1.';
    if (p.poe) {
      if (p.class !== 'poe-switch') return 'PoE details only apply to the PoE switch class.';
      if (!inRange(p.poe.budgetW, 0, maxW, true)) return `The PoE budget must be above 0 and at most ${maxW.toLocaleString('en-US')} W.`;
      for (const [key, name] of [['baseMaxW', 'base maximum'], ['baseTypW', 'base typical']]) {
        if (p.poe[key] !== undefined && !inRange(p.poe[key], 0, maxW)) return `The PoE switch's ${name} wattage must be between 0 and ${maxW.toLocaleString('en-US')} W.`;
      }
      if (p.poe.expectedPdW !== undefined && !inRange(p.poe.expectedPdW, 0, maxW)) return `The expected PoE load must be between 0 and ${maxW.toLocaleString('en-US')} W.`;
    }
    return null;
  }

  // compactSpec returns the power object to store for a form's values: just
  // what differs from the defaults (see deviceFromComponent), or null for none.
  function compactSpec(spec, comp) {
    const s = spec ?? {};
    const out = {};
    const defaultCls = defaultClass(comp?.category);
    if (s.class && s.class !== defaultCls) out.class = s.class;
    if (s.type && s.type !== 'nameplate') out.type = s.type;
    if (s.typicalW > 0) {
      out.typicalW = s.typicalW;
      if (s.typicalSource) out.typicalSource = s.typicalSource;
    }
    const psuTotal = Math.max(0, comp?.psus ?? 0) + Math.max(0, comp?.psusC19 ?? 0);
    if (s.psuMode && s.psuMode !== (psuTotal > 1 ? '1+1' : 'single')) out.psuMode = s.psuMode;
    if (s.pf > 0) out.pf = s.pf;
    if ((s.class || defaultCls) === 'poe-switch' && s.poe && s.poe.budgetW > 0) {
      out.poe = { budgetW: s.poe.budgetW };
      for (const key of ['baseMaxW', 'baseTypW', 'expectedPdW']) if (typeof s.poe[key] === 'number') out.poe[key] = s.poe[key];
    }
    return Object.keys(out).length ? out : null;
  }

  const CONFIDENCE_LABELS = { measured: 'Measured', datasheet: 'Datasheet', derated: 'Derated' };

  // describeResult is the one-line summary of a deviceWatts result.
  function describeResult(r) {
    if (r.confidence === 'n/a') return 'Passive: 0 W';
    const w = (n) => `${Math.round(n).toLocaleString('en-US')} W`;
    return `W_max ${w(r.wMax)} · W_typ ${w(r.wTyp)} · ${CONFIDENCE_LABELS[r.confidence] ?? r.confidence}`;
  }

  // ---- Report text ----
  // Numbers are shown to the nearest watt, two decimals of an amp, and a whole
  // percent. Nothing is rounded before this point.

  const formatW = (w) => `${Math.round(w).toLocaleString('en-US')} W`;
  const formatAmps = (a) => `${a.toFixed(2)} A`;
  const formatPct = (p) => (typeof p === 'number' && Number.isFinite(p) ? `${Math.round(p)}%` : '–');
  const scenarioLabel = (scenario) => (scenario ? `if feed ${scenario} fails` : 'normal');
  const statusLabel = (status) => ({ green: 'Green', amber: 'Amber', red: 'Red' })[status] ?? status;

  // headline is the one line shown in a rack's header.
  const headline = (r) => `W_max ${formatW(r.totals.wMax)} · W_typ ${formatW(r.totals.wTyp)} · ${formatAmps(r.totals.aMax)}`;

  // legacyNote keeps the old figure, the sum of the wattages as entered, in
  // view when it isn't the same as W_max (as it is for typical-figure presets).
  const legacyNote = (r) => (Math.round(r.totals.legacyW) === Math.round(r.totals.wMax) ? '' : `entered ${formatW(r.totals.legacyW)}`);

  // worstStatus is the most serious status among PDU reports, or null with none.
  function worstStatus(pdus) {
    for (const s of ['red', 'amber', 'green']) if (pdus.some((p) => p.status === s)) return s;
    return null;
  }

  return { DEFAULT_SETTINGS, formatW, formatAmps, formatPct, scenarioLabel, statusLabel, headline, legacyNote, worstStatus, specProblem, compactSpec, describeResult, buildRackInput, sanitizeSettings, settingsProblem, CLASSES, PHASES, defaultClass, deviceFromComponent, deviceWatts, amps, deltaLegAmps, cordShares, statusOf, analyzeRack };
})();

if (typeof module !== 'undefined') module.exports = Power;
