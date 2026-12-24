// tests/ci-fail-reporter.mjs — custom test-reporter voor de CI-baseline.
//
// Waarom een eigen reporter?
// De TAP-uitvoer van `node --test` maakt het lastig om betrouwbaar te bepalen
// WELK BESTAND faalt: een module-laadfout (bijv. een ontbrekende import)
// verschijnt als losse falende tests binnen het bestand, niet als een
// top-level "not ok tests/foo.test.js". Grepen op bestandsnaam mist die dus.
//
// Elke test-gebeurtenis draagt wel `event.data.file` (het absolute pad van het
// testbestand). Deze reporter verzamelt de unieke set bestanden met minstens
// een falende test en schrijft die als relatieve paden (forward slashes, zodat
// Windows en Linux dezelfde regels geven), een per regel, naar de uitvoer.
//
// Gebruik:
//   node ... --test --test-reporter=./tests/ci-fail-reporter.mjs \
//            --test-reporter-destination=stdout tests/*.test.js
//
// De vergelijking met de baseline doet tests/ci-check-baseline.mjs.

import path from 'node:path';

const ROOT = process.cwd();

function naarRelatief(absoluutPad) {
  if (!absoluutPad) return null;
  // Relatief t.o.v. de repo-root, altijd met forward slashes.
  const rel = path.relative(ROOT, absoluutPad);
  return rel.split(path.sep).join('/');
}

export default async function* ciFailReporter(source) {
  const falend = new Set();

  for await (const event of source) {
    if (event.type === 'test:fail') {
      const rel = naarRelatief(event.data?.file);
      if (rel) falend.add(rel);
    }
  }

  // Sorteer voor stabiele, vergelijkbare uitvoer.
  const regels = [...falend].sort();
  yield regels.join('\n') + (regels.length ? '\n' : '');
}
