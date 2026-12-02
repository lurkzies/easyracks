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
    const row = factorRow(d.cls, s, assumptions);

    let entered = d.enteredW;
    const hasPoe = d.poe && isWatts(d.poe.budgetW) && d.poe.budgetW > 0;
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

  return { DEFAULT_SETTINGS, defaultClass, deviceWatts };
})();

if (typeof module !== 'undefined') module.exports = Power;
