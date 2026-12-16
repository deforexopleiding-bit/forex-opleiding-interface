import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tekenPdfLinks } from '../api/_lib/brief-pdf-links.js';

function nepBucket({ batchFout = false, ontbreekt = [] } = {}) {
  const tel = { batch: 0, los: 0, lopend: 0, maxTegelijk: 0 };
  return {
    tel,
    async createSignedUrls(paden, ttl) {
      tel.batch++;
      assert.equal(ttl, 3600);
      if (batchFout) return { data: null, error: { message: 'kapot' } };
      return { data: paden.map((p) => (ontbreekt.includes(p) ? { path: p, signedUrl: null, error: 'Object not found' } : { path: p, signedUrl: `https://x/${p}?t`, error: null })), error: null };
    },
    async createSignedUrl(pad) {
      tel.los++; tel.lopend++; tel.maxTegelijk = Math.max(tel.maxTegelijk, tel.lopend);
      await new Promise((r) => setTimeout(r, 2));
      tel.lopend--;
      return { data: { signedUrl: `https://los/${pad}` } };
    },
  };
}

test('106 brieven = twee batch-aanroepen (100 + 6), geen aanroep per brief', async () => {
  const b = nepBucket();
  const paden = Array.from({ length: 106 }, (_, i) => `brieven/${i}.pdf`);
  const links = await tekenPdfLinks(b, paden, 3600);
  assert.equal(links.size, 106);
  assert.equal(b.tel.batch, 2);
  assert.equal(b.tel.los, 0);
  assert.equal(links.get('brieven/5.pdf'), 'https://x/brieven/5.pdf?t');
});

test('een ontbrekend bestand geeft geen link, de rest wel; lege en dubbele paden tellen niet', async () => {
  const b = nepBucket({ ontbreekt: ['b.pdf'] });
  const links = await tekenPdfLinks(b, ['a.pdf', 'b.pdf', 'a.pdf', null, ''], 3600);
  assert.deepEqual([...links.keys()], ['a.pdf']);
  assert.equal(b.tel.batch, 1);
});

test('batch mislukt: per pad, parallel maar begrensd op 8', async () => {
  const b = nepBucket({ batchFout: true });
  const paden = Array.from({ length: 20 }, (_, i) => `p${i}.pdf`);
  const links = await tekenPdfLinks(b, paden, 3600);
  assert.equal(links.size, 20);
  assert.equal(b.tel.los, 20);
  assert.ok(b.tel.maxTegelijk > 1 && b.tel.maxTegelijk <= 8, `max tegelijk ${b.tel.maxTegelijk}`);
});

test('geen paden: geen aanroep', async () => {
  const b = nepBucket();
  assert.equal((await tekenPdfLinks(b, [], 3600)).size, 0);
  assert.equal(b.tel.batch, 0);
});
