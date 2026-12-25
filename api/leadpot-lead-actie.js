// api/leadpot-lead-actie.js
//
// Fase B, wensen c + f — POST { lead_id, actie, ... }: één append-only
// gebeurtenis in de tijdlijn van een lead.
//   actie 'notitie'  { tekst }                       → vrije notitie
//   actie 'status'   { status }                       → leadstatus wijzigen + loggen
//   actie 'afspraak' { datum, tijd, omschrijving? }   → vervolgafspraak zetten + loggen
//
// Niets wordt ooit overschreven: elke gebeurtenis is een eigen poging-rij met
// datum/tijd en auteur. De vervolgafspraak staat als "volgende stap" op de
// lopende leadpot-taak (leadpot_volgende_stap) én als afspraak-regel in de tijdlijn.
//
// Gescopet: een mentor mag alleen een EIGEN lead muteren (eisLeadEigenaarschap).

import { supabaseAdmin } from './supabase.js';
import { leadpotScope, eisLeadEigenaarschap } from './_lib/leadpot-scope.js';
import {
  zorgVoorLeadpotTaak, logPoging,
  SOORT_NOTITIE, SOORT_STATUS, SOORT_AFSPRAAK,
} from './_lib/leadpot-tijdlijn.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATUM_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIJD_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const STATUSSEN = ['nieuw', 'opgevolgd', 'gewonnen', 'verloren'];
const STATUS_LABEL = { nieuw: 'Nieuw', opgevolgd: 'Opgevolgd', gewonnen: 'Gewonnen', verloren: 'Verloren' };

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');
  if (req.method !== 'POST') { res.status(405).json({ error: 'Methode niet toegestaan' }); return; }

  const { uid } = await leadpotScope(req);
  if (!uid) { res.status(401).json({ error: 'Niet ingelogd' }); return; }

  const b = req.body || {};
  const leadId = String(b.lead_id || '').trim();
  if (!UUID_RE.test(leadId)) { res.status(400).json({ error: 'lead_id ontbreekt of is ongeldig' }); return; }
  const actie = String(b.actie || '').trim();
  if (!['notitie', 'status', 'afspraak'].includes(actie)) { res.status(400).json({ error: 'onbekende actie' }); return; }

  // Vroege validatie per actie (vóór de eigendoms-check en elke schrijfactie).
  let nieuweStatus = null;
  let afspraakRegel = null;
  let afspraakDatum = null;
  if (actie === 'notitie') {
    if (!String(b.tekst || '').trim()) { res.status(400).json({ error: 'Lege notitie' }); return; }
  } else if (actie === 'status') {
    nieuweStatus = String(b.status || '').trim();
    if (!STATUSSEN.includes(nieuweStatus)) { res.status(400).json({ error: 'onbekende status' }); return; }
  } else if (actie === 'afspraak') {
    afspraakDatum = String(b.datum || '').trim();
    const tijd = String(b.tijd || '').trim();
    const omschrijving = String(b.omschrijving || '').trim();
    if (!DATUM_RE.test(afspraakDatum)) { res.status(400).json({ error: 'Ongeldige datum' }); return; }
    if (!TIJD_RE.test(tijd)) { res.status(400).json({ error: 'Ongeldige tijd' }); return; }
    afspraakRegel = afspraakDatum + ' ' + tijd + (omschrijving ? ' - ' + omschrijving : '');
  }

  if (!(await eisLeadEigenaarschap(req, res, leadId))) return;

  try {
    const leadRes = await supabaseAdmin
      .from('leads')
      .select('id, naam, email, telefoon, eigenaar_id, status')
      .eq('id', leadId)
      .is('verwijderd_op', null)
      .maybeSingle();
    if (leadRes.error) throw new Error('lead lezen: ' + leadRes.error.message);
    if (!leadRes.data) { res.status(404).json({ error: 'Deze lead bestaat niet (meer).' }); return; }
    const lead = leadRes.data;

    // Auteur-naam voor in de tijdlijn (denormaal, zoals trial_belpogingen).
    let actorNaam = null;
    const prof = await supabaseAdmin.from('profiles').select('full_name, email').eq('id', uid).maybeSingle();
    if (!prof.error && prof.data) actorNaam = prof.data.full_name || prof.data.email || null;

    const taak = await zorgVoorLeadpotTaak(supabaseAdmin, { lead });

    if (actie === 'notitie') {
      await logPoging(supabaseAdmin, {
        taakId: taak.id, soort: SOORT_NOTITIE, resultaat: String(b.tekst).trim(),
        actorUid: uid, actorNaam,
      });
    } else if (actie === 'status') {
      const up = await supabaseAdmin.from('leads')
        .update({ status: nieuweStatus, bijgewerkt: new Date().toISOString() })
        .eq('id', leadId);
      if (up.error) throw new Error('status wijzigen: ' + up.error.message);
      await logPoging(supabaseAdmin, {
        taakId: taak.id, soort: SOORT_STATUS,
        resultaat: 'Status gewijzigd naar ' + (STATUS_LABEL[nieuweStatus] || nieuweStatus),
        actorUid: uid, actorNaam,
      });
    } else if (actie === 'afspraak') {
      const up = await supabaseAdmin.from('opvolging_taken')
        .update({ leadpot_volgende_stap: afspraakRegel, due: afspraakDatum, status: 'ingepland', updated_at: new Date().toISOString() })
        .eq('id', taak.id);
      if (up.error) throw new Error('afspraak zetten: ' + up.error.message);
      await logPoging(supabaseAdmin, {
        taakId: taak.id, soort: SOORT_AFSPRAAK, resultaat: 'Vervolgafspraak: ' + afspraakRegel,
        actorUid: uid, actorNaam,
      });
    }

    res.status(200).json({ ok: true, taak_id: taak.id });
  } catch (e) {
    console.error('[leadpot-lead-actie]', actie, e?.message || e);
    res.status(500).json({ error: 'Kon de actie niet opslaan' });
  }
}
