// api/_lib/leadpot-verlengingen.js
//
// B7 — de verlengingenlijst (studenten met 6 calls of minder) voor een mentor.
// PURE logica, los van auth/DB, zodat de regels los toetsbaar zijn. De student-
// objecten komen uit mapLmsStudentRow (api/_lib/mentorStudents.js).
//
// DRIE CATEGORIEEN (alleen ACTIEVE studenten: eind_datum leeg of >= vandaag en
// niet geannuleerd):
//   1. mentorship MET calls_totaal (>0): in de lijst als calls over <= 6,
//      oplopend gesorteerd op calls over.
//   2. membership (product_soort 'membership' OF calls_totaal = 0): in de lijst
//      als eind_datum binnen 90 dagen (vanaf vandaag) valt, label
//      "membership, eindigt <datum>".
//   3. mentorship ZONDER calls_totaal (onbekend): altijd tonen, label
//      "totaal onbekend", onderaan.
//
// calls over = max(0, calls_totaal - calls_1on1_done), met calls_1on1_done =
// startsaldo + koppel-bewust verbruik (zie mentorStudents.js).

export const VERLENG_DREMPEL = 6;      // <= 6 calls over
export const MEMBERSHIP_DAGEN = 90;    // membership tonen als het binnen 90 dagen eindigt

/** Kalender-datum (YYYY-MM-DD) + dagen, tijdzone-neutraal. PURE. */
export function datumPlusDagen(ymd, dagen) {
  const [y, m, d] = String(ymd).split('-').map(Number);
  if (!y || !m || !d) return ymd;
  return new Date(Date.UTC(y, m - 1, d + Number(dagen || 0))).toISOString().slice(0, 10);
}

/** De velden die per student in de lijst terugkomen (eigen studenten, dus naam mag). */
function basis(s) {
  return {
    student_id: s.student_id,
    lms_student_id: s.lms_student_id,
    name: s.name,
    email: s.email,
    telefoon: s.telefoon,
    program: s.program,
    membership: s.membership,
    eind_datum: s.eind_datum,
    calls_1on1_done: s.calls_1on1_done,
    calls_1on1_total: s.calls_1on1_total,
    calls_telling_ontbreekt: s.calls_telling_ontbreekt,
  };
}

/**
 * Bouw de verlengingenlijst. PURE.
 * @param {object[]} students  mapLmsStudentRow-vormen
 * @param {{ geannuleerd:Set<string>, vandaag:string }} ctx
 * @returns {object[]} gesorteerd: mentorship (<=6, oplopend) → membership (binnen 90d) → onbekend
 */
export function bouwVerlengingenlijst(students, { geannuleerd, vandaag }) {
  const grens90 = datumPlusDagen(vandaag, MEMBERSHIP_DAGEN);
  const mentorship = [];
  const membership = [];
  const onbekend = [];

  for (const s of students || []) {
    const eind = s.eind_datum ? String(s.eind_datum).slice(0, 10) : null;
    const actief = (!eind || eind >= vandaag) && !geannuleerd.has(String(s.lms_student_id));
    if (!actief) continue;

    const total = s.calls_total_raw; // null = onbekend, 0 = membership, >0 = mentorship
    const isMembership = s.program === 'membership' || total === 0;

    if (isMembership) {
      // Alleen tonen als het binnen 90 dagen eindigt (en nog niet voorbij is).
      if (eind && eind >= vandaag && eind <= grens90) {
        membership.push({ ...basis(s), categorie: 'membership', calls_over: null, label: 'membership, eindigt ' + eind });
      }
      continue;
    }
    if (total == null) {
      onbekend.push({ ...basis(s), categorie: 'mentorship_onbekend', calls_over: null, label: 'totaal onbekend' });
      continue;
    }
    // mentorship met een echt totaal (>0)
    const over = Math.max(0, total - Number(s.calls_1on1_done || 0));
    if (over <= VERLENG_DREMPEL) {
      mentorship.push({ ...basis(s), categorie: 'mentorship', calls_over: over, label: null });
    }
  }

  const opNaam = (a, b) => String(a.name || a.email || '').localeCompare(String(b.name || b.email || ''));
  mentorship.sort((a, b) => a.calls_over - b.calls_over || opNaam(a, b));
  membership.sort((a, b) => String(a.eind_datum).localeCompare(String(b.eind_datum)) || opNaam(a, b));
  onbekend.sort(opNaam);

  return [...mentorship, ...membership, ...onbekend];
}
