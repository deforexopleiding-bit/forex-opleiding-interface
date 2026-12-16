// api/_lib/brief-pdf-links.js
//
// PDF-LINKS VOOR EEN LIJST BRIEVEN IN ÉÉN KEER (16 dec 2026, Maxim).
//
// Wanbetalers › Brieven liep in de client-timeout van 8 s: de lijst maakte per
// brief een eigen signed URL, de ene na de andere (106 brieven = 106 aanroepen
// naar Storage). Hier: één `createSignedUrls` per 100 paden. Lukt een stuk niet,
// dan per pad, maar parallel en begrensd (nooit meer de lange rij na elkaar).
//
// Fail-soft zoals vroeger: een pad zonder link geeft gewoon geen link (de rij
// blijft in de lijst). Puur op de storage-client: makkelijk te toetsen.

const STUK = 100;
const PARALLEL = 8;

/**
 * @param {object} storageBucket  supabase.storage.from(bucket)
 * @param {string[]} paden
 * @param {number} ttl  seconden
 * @returns {Promise<Map<string,string>>} pad → signed URL
 */
export async function tekenPdfLinks(storageBucket, paden, ttl) {
  const uniek = Array.from(new Set((paden || []).filter((p) => typeof p === 'string' && p)));
  const uit = new Map();
  for (let i = 0; i < uniek.length; i += STUK) {
    const stuk = uniek.slice(i, i + STUK);
    let gelukt = false;
    try {
      const { data, error } = await storageBucket.createSignedUrls(stuk, ttl);
      if (!error && Array.isArray(data)) {
        for (const r of data) {
          if (r && r.path && r.signedUrl && !r.error) uit.set(r.path, r.signedUrl);
        }
        gelukt = true;
      } else if (error) {
        console.warn('[brief-pdf-links] batch mislukt, per pad verder:', error.message || error);
      }
    } catch (e) {
      console.warn('[brief-pdf-links] batch gooide, per pad verder:', e?.message || e);
    }
    if (gelukt) continue;
    for (let j = 0; j < stuk.length; j += PARALLEL) {
      await Promise.all(stuk.slice(j, j + PARALLEL).map(async (pad) => {
        try {
          const { data } = await storageBucket.createSignedUrl(pad, ttl);
          if (data?.signedUrl) uit.set(pad, data.signedUrl);
        } catch (_) { /* fail-soft: geen link */ }
      }));
    }
  }
  return uit;
}
