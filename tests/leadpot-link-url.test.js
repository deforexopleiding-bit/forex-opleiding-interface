// tests/leadpot-link-url.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bouwLinkUrl, leadpotLinkBasis } from '../api/_lib/leadpot-link-url.js';

test('basis + code → ?m=code', () => {
  assert.equal(bouwLinkUrl('https://site.nl', 'ABC23XY'), 'https://site.nl?m=ABC23XY');
});

test('bron wordt toegevoegd', () => {
  assert.equal(bouwLinkUrl('https://site.nl', 'ABC', 'kaart'), 'https://site.nl?m=ABC&bron=kaart');
});

test('basis met bestaande query → & i.p.v. ?', () => {
  assert.equal(bouwLinkUrl('https://site.nl/aan?x=1', 'ABC'), 'https://site.nl/aan?x=1&m=ABC');
});

test('geen code → null', () => {
  assert.equal(bouwLinkUrl('https://site.nl', ''), null);
  assert.equal(bouwLinkUrl('https://site.nl', null), null);
});

test('code wordt ge-encodeerd', () => {
  assert.equal(bouwLinkUrl('https://site.nl', 'A B'), 'https://site.nl?m=A%20B');
});

test('leadpotLinkBasis: trailing slash eraf + env', () => {
  const oud = process.env.LEADPOT_LINK_BASE;
  process.env.LEADPOT_LINK_BASE = 'https://atticus.test/';
  assert.equal(leadpotLinkBasis(), 'https://atticus.test');
  process.env.LEADPOT_LINK_BASE = '';
  assert.match(leadpotLinkBasis(), /^https:\/\//);
  if (oud === undefined) delete process.env.LEADPOT_LINK_BASE; else process.env.LEADPOT_LINK_BASE = oud;
});
