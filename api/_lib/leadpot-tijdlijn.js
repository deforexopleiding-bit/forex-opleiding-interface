// api/_lib/leadpot-tijdlijn.js
//
// Gedeelde logica voor de leadpot-tijdlijn (wensen c + f). De tijdlijn van een
// lead is één leadpot-taak (opvolging_taken, lijst='leadpot') met daaronder
// append-only pogingen (opvolging_pogingen). Nooit overschrijven of wissen.
//
// Alle functies krijgen de db-client (supabaseAdmin) mee, zodat de endpoints
// testbaar blijven met een nep-db.

export const LIJST_LEADPOT = 'leadpot';
export const LOPEND = ['open', 'wacht_inplanning', 'ingepland'];

// Soorten die in de leadpot-tijdlijn geschreven worden (de rest komt uit de
// team-flow: call/whatsapp/...). Moet overeenkomen met de CHECK in
// 2026-12-24-leadpot-cf-tijdlijn.sql.
export const SOORT_NOTITIE = 'notitie';
export const SOORT_STATUS = 'status';
export const SOORT_AFSPRAAK = 'afspraak';
// Wens d: een 7-daagse verlenging is ook een append-only poging in de tijdlijn.
// Moet overeenkomen met de CHECK in 2026-12-25-leadpot-d-verlenging.sql.
export const SOORT_VERLENGING = 'verlenging';

// Hoeveel keer een mentor (niet-beheerder) één lead mag verlengen. Moet gelijk
// zijn aan de limiet in leadpot_verleng_reserveren (de DB is de echte poortwachter).
export const VERLENG_MAX = 2;

/** Naam voor op de taak: lead.naam, anders e-mail, anders 'onbekend'. */
function naamVan(lead) {
  return String(lead?.naam || lead?.email || 'onbekend').trim() || 'onbekend';
}

/**
 * Vind de lopende leadpot-taak van een lead, of maak er idempotent een aan.
 * De taak erft de eigenaar van de lead (lead.eigenaar_id), zodat hij in de
 * mentor-scope valt, ongeacht wie de actie uitvoert (mentor of Jeffrey/Maxim).
 *
 * @param {object} db supabaseAdmin
 * @param {{ lead: object }} args
 * @returns {Promise<object>} de taak-rij
 */
export async function zorgVoorLeadpotTaak(db, { lead }) {
  const leadId = lead.id;

  const bestaand = await db
    .from('opvolging_taken')
    .select('*')
    .eq('lijst', LIJST_LEADPOT)
    .eq('lead_id', leadId)
    .in('status', LOPEND)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (bestaand.error) throw new Error('leadpot-taak lezen: ' + bestaand.error.message);
  if (bestaand.data) return bestaand.data;

  const rij = {
    lijst: LIJST_LEADPOT,
    lead_id: leadId,
    eigenaar_id: lead.eigenaar_id || null,
    reden: 'leadpot_opvolgen',
    bron: 'lead',
    status: 'open',
    later: false,
    naam: naamVan(lead),
    telefoon: lead.telefoon || null,
    email: lead.email || null,
  };
  const ins = await db.from('opvolging_taken').insert(rij).select('*').maybeSingle();
  if (ins.error) {
    // Race: twee acties tegelijk botsen op opvolging_taken_leadpot_uniek. Lees
    // de taak die won.
    if (ins.error.code === '23505') {
      const opnieuw = await db
        .from('opvolging_taken').select('*')
        .eq('lijst', LIJST_LEADPOT).eq('lead_id', leadId).in('status', LOPEND)
        .order('created_at', { ascending: false }).limit(1).maybeSingle();
      if (!opnieuw.error && opnieuw.data) return opnieuw.data;
    }
    throw new Error('leadpot-taak aanmaken: ' + ins.error.message);
  }
  return ins.data;
}

/**
 * Schrijf één append-only poging in de tijdlijn.
 * @param {object} db supabaseAdmin
 * @param {{ taakId:string, soort:string, resultaat:string, actorUid?:string|null, actorNaam?:string|null }} args
 */
export async function logPoging(db, { taakId, soort, resultaat, actorUid = null, actorNaam = null }) {
  const ins = await db.from('opvolging_pogingen').insert({
    taak_id: taakId,
    soort,
    resultaat: resultaat || null,
    automatisch: false,
    richting: 'uit',
    door_user_id: actorUid || null,
    door_naam: actorNaam || null,
  }).select('*').maybeSingle();
  if (ins.error) throw new Error('poging schrijven: ' + ins.error.message);
  // Last-touch op de taak.
  await db.from('opvolging_taken').update({ updated_at: new Date().toISOString() }).eq('id', taakId);
  return ins.data;
}

/**
 * Lees de tijdlijn van een lead: alle leadpot-taken van de lead + hun pogingen,
 * samengevoegd en nieuwste eerst. Geeft ook de huidige "volgende stap"
 * (vervolgafspraak) terug van de lopende taak.
 *
 * @param {object} db supabaseAdmin
 * @param {{ leadId:string }} args
 * @returns {Promise<{ volgende_stap:string|null, items:Array }>}
 */
export async function leesTijdlijn(db, { leadId }) {
  const taken = await db
    .from('opvolging_taken')
    .select('id, status, leadpot_volgende_stap, created_at')
    .eq('lijst', LIJST_LEADPOT)
    .eq('lead_id', leadId)
    .order('created_at', { ascending: false });
  if (taken.error) throw new Error('taken lezen: ' + taken.error.message);
  const takenRijen = taken.data || [];
  if (takenRijen.length === 0) return { volgende_stap: null, items: [] };

  const ids = takenRijen.map((t) => t.id);
  const pog = await db
    .from('opvolging_pogingen')
    .select('id, soort, tijdstip, resultaat, door_user_id, door_naam')
    .in('taak_id', ids)
    .order('tijdstip', { ascending: false });
  if (pog.error) throw new Error('pogingen lezen: ' + pog.error.message);

  const items = (pog.data || []).map((p) => ({
    id: p.id,
    soort: p.soort,
    tijdstip: p.tijdstip,
    tekst: p.resultaat || '',
    auteur: p.door_naam || null,
  }));

  // De "volgende stap" van de lopende taak (hoogstens één dankzij de unieke index).
  const lopend = takenRijen.find((t) => LOPEND.includes(t.status));
  const volgendeStap = lopend ? (lopend.leadpot_volgende_stap || null) : null;

  return { volgende_stap: volgendeStap, items };
}

/**
 * Tel de verlengingen op een lead die meetellen voor de mentorlimiet: alle
 * 'verlenging'-pogingen over alle leadpot-taken van de lead, door auteurs die
 * GEEN beheerder (admin/manager) zijn. Spiegelt exact de WHERE in de DB-rpc
 * leadpot_verleng_reserveren, zodat de teller in de UI en de poortwachter in de
 * DB hetzelfde zeggen. Puur informatief: de DB-rpc blijft de echte grens.
 *
 * @param {object} db supabaseAdmin
 * @param {{ leadId:string, isBeheerder:(uid:string)=>Promise<boolean> }} args
 * @returns {Promise<number>}
 */
export async function telVerlengingen(db, { leadId, isBeheerder }) {
  const taken = await db
    .from('opvolging_taken')
    .select('id')
    .eq('lijst', LIJST_LEADPOT)
    .eq('lead_id', leadId);
  if (taken.error) throw new Error('taken tellen: ' + taken.error.message);
  const ids = (taken.data || []).map((t) => t.id);
  if (ids.length === 0) return 0;

  const pog = await db
    .from('opvolging_pogingen')
    .select('door_user_id')
    .in('taak_id', ids)
    .eq('soort', SOORT_VERLENGING);
  if (pog.error) throw new Error('verlengingen tellen: ' + pog.error.message);

  const rijen = (pog.data || []).filter((p) => p.door_user_id);
  if (rijen.length === 0) return 0;

  // Beheerders (Jeffrey/Maxim) tellen niet mee. Check elke unieke auteur één keer.
  const uniek = [...new Set(rijen.map((p) => p.door_user_id))];
  const beheerders = new Set();
  for (const uid of uniek) {
    if (await isBeheerder(uid)) beheerders.add(uid);
  }
  return rijen.filter((p) => !beheerders.has(p.door_user_id)).length;
}
