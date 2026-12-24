// tests/ci-check-baseline.mjs — poortwachter voor de test-CI.
//
// Vergelijkt de ACTUEEL falende testbestanden (geschreven door
// tests/ci-fail-reporter.mjs) met de vastgelegde BASELINE
// (tests/ci-baseline.txt: de bekende, nog niet gerepareerde fouten).
//
//   - Een NIEUW falend bestand (faalt nu, staat niet in de baseline) => CI faalt.
//   - Een bestand dat niet meer faalt maar nog in de baseline staat => alleen
//     een melding met het verzoek het uit de baseline te halen (geen faal).
//
// De baseline bouwen we los af in aparte PR's; deze gate zorgt alleen dat er
// geen NIEUWE kapotte tests bijkomen.
//
// Gebruik:
//   node tests/ci-check-baseline.mjs --actual ./failing.txt --baseline tests/ci-baseline.txt

import fs from 'node:fs';

function arg(naam, standaard) {
  const i = process.argv.indexOf(naam);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : standaard;
}

const actueelPad  = arg('--actual', './failing.txt');
const baselinePad = arg('--baseline', 'tests/ci-baseline.txt');

// Het actuele bestand MOET bestaan: de reporter schrijft het altijd (ook leeg).
// Ontbreekt het, dan is de testrun zelf misgegaan (infra-fout) => hard falen.
if (!fs.existsSync(actueelPad)) {
  console.error(`::error title=Test-CI::De testrun heeft geen resultaat weggeschreven (${actueelPad} ontbreekt). De run is waarschijnlijk gecrasht; bekijk het log hierboven.`);
  process.exit(1);
}

function lees(pad) {
  if (!fs.existsSync(pad)) return new Set();
  return new Set(
    fs.readFileSync(pad, 'utf8')
      .split(/\r?\n/)
      .map((r) => r.trim())
      .filter((r) => r && !r.startsWith('#'))
      .map((r) => r.split('\\').join('/')),
  );
}

const actueel  = lees(actueelPad);
const baseline = lees(baselinePad);

const nieuw   = [...actueel].filter((f) => !baseline.has(f)).sort();
const weg     = [...baseline].filter((f) => !actueel.has(f)).sort();

console.log('── Test-CI baseline-check ──────────────────────────────────────');
console.log(`Falend nu:     ${actueel.size}`);
console.log(`In baseline:   ${baseline.size}`);
console.log(`Nieuw kapot:   ${nieuw.length}`);
console.log(`Weer heel:     ${weg.length}`);

if (weg.length) {
  console.log('');
  console.log('Deze bestanden falen niet meer maar staan nog in de baseline.');
  console.log('Haal ze bij gelegenheid uit tests/ci-baseline.txt (losse PR):');
  for (const f of weg) {
    console.log(`  - ${f}`);
    console.log(`::notice title=Test weer heel::${f} faalt niet meer; verwijder uit tests/ci-baseline.txt.`);
  }
}

if (nieuw.length) {
  console.log('');
  console.log('NIEUW falende testbestanden (niet in de baseline):');
  for (const f of nieuw) {
    console.log(`  - ${f}`);
    console.error(`::error title=Nieuwe testfout::${f} faalt en staat niet in de baseline. Repareer de test of de code; voeg hem NIET zomaar aan de baseline toe.`);
  }
  console.log('');
  console.log('CI faalt: er zijn nieuwe kapotte tests bijgekomen.');
  process.exit(1);
}

console.log('');
console.log('OK — geen nieuwe testfouten t.o.v. de baseline.');
process.exit(0);
