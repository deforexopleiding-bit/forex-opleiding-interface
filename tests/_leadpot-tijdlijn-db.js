// tests/_leadpot-tijdlijn-db.js
//
// Nep-Supabase voor de leadpot-tijdlijn-endpoints. Ondersteunt precies de
// ketens die api/_lib/leadpot-tijdlijn.js + de endpoints gebruiken. Legt
// inserts/updates vast in `cap` zodat tests ze kunnen controleren.

export function nepTijdlijnDb(cfg = {}) {
  const cap = { pogingInserts: [], leadUpdates: [], taakUpdates: [], taakInserts: [] };

  function single(c) {
    if (c._op === 'insert') {
      if (c._t === 'opvolging_taken') {
        cap.taakInserts.push(c._vals);
        return { data: cfg.taakNew || { id: 'TAAK-NEW', ...c._vals }, error: cfg.taakInsertError || null };
      }
      if (c._t === 'opvolging_pogingen') {
        cap.pogingInserts.push(c._vals);
        return { data: { id: 'POG-NEW', ...c._vals }, error: null };
      }
    }
    if (c._t === 'leads') return { data: cfg.lead ?? null, error: null };
    if (c._t === 'profiles') return { data: cfg.profile ?? null, error: null };
    if (c._t === 'opvolging_taken') return { data: cfg.taakLopend ?? null, error: null }; // find lopende
    return { data: null, error: null };
  }

  function list(c) {
    if (c._op === 'update') {
      if (c._t === 'leads') cap.leadUpdates.push(c._vals);
      if (c._t === 'opvolging_taken') cap.taakUpdates.push(c._vals);
      return { data: null, error: null };
    }
    if (c._t === 'opvolging_taken') return { data: cfg.takenList || [], error: null };
    if (c._t === 'opvolging_pogingen') return { data: cfg.pogingen || [], error: null };
    return { data: [], error: null };
  }

  function chain(table) {
    const c = {
      _t: table, _op: 'select', _f: {}, _vals: null,
      select() { return c; },
      eq(k, v) { c._f[k] = v; return c; },
      is(k, v) { c._f[k + '__is'] = v; return c; },
      in(k, v) { c._f[k + '__in'] = v; return c; },
      order() { return c; },
      limit() { return c; },
      update(vals) { c._op = 'update'; c._vals = vals; return c; },
      insert(vals) { c._op = 'insert'; c._vals = vals; return c; },
      maybeSingle() { return Promise.resolve(single(c)); },
      single() { return Promise.resolve(single(c)); },
      then(onF, onR) { return Promise.resolve(list(c)).then(onF, onR); },
    };
    return c;
  }

  return { from: (t) => chain(t), _cap: cap };
}
