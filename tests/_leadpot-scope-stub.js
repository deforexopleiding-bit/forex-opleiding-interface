// tests/_leadpot-scope-stub.js
//
// Stubt api/_lib/leadpot-scope.js voor endpoint-tests die de leadpot-privacy
// NIET testen (dat doet tests/leadpot-scope.test.js met de echte code).
//
// Sinds Fase A roepen veel opvolging-/lead-endpoints leadpotScope() en de
// eigendoms-checks aan. Die lezen de rol uit een Bearer-token; een test die
// geen token meestuurt valt fail-closed terug op "mentor" en krijgt dan 403.
// Deze stub zet de beller op een niet-mentor (manager/beheerder), zodat de
// endpoints zich gedragen zoals vóór Fase A en de bestaande tests weer kloppen.
//
// Gebruik, vlak vóór de dynamische import van de handler (in de laad-helper):
//   import { stubLeadpotScope } from './_leadpot-scope-stub.js';
//   stubLeadpotScope(mock);
//
// Belangrijk: geef hetzelfde `mock`-object door dat node:test aan het
// testbestand geeft. Alle exports van de echte module worden nagebootst, zodat
// niets undefined wordt als een handler er een importeert.

import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCOPE_URL = pathToFileURL(join(ROOT, 'api/_lib/leadpot-scope.js')).href;

export const GEEN_EIGENAAR = '00000000-0000-0000-0000-000000000000';

/**
 * @param {import('node:test').MockTracker} mock  het mock-object van node:test
 * @param {{ uid?: string }} [opzet]
 */
export function stubLeadpotScope(mock, { uid = 'u1' } = {}) {
  mock.module(SCOPE_URL, {
    namedExports: {
      GEEN_EIGENAAR,
      // Niet-mentor: geen eigenaar-filter (ziet alles), zoals de echte functie.
      scopeFilterEigenaar: ({ mentorScoped }) => (mentorScoped ? uid : null),
      leadpotScope: async () => ({ uid, mentorScoped: false }),
      weigerVoorMentor: async () => false,          // niet-mentor: ga door
      eisLeadEigenaarschap: async () => true,        // niet-mentor: toegestaan
      eisTaakEigenaarschap: async () => true,
      leadpotAdmin: async () => ({ uid, isAdmin: true }),
      leadpotBeheerder: async () => ({ uid, isBeheerder: true }),
    },
  });
}
