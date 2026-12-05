'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const aliases = require('../lib/subnet_aliases');

test('aliases are normalized (case, accents, punctuation)', () => {
  assert.equal(aliases.netuidForAlias('Chutes-AI'), 64);
  assert.equal(aliases.netuidForAlias('  LÉADPOET '), 71);
  assert.equal(aliases.netuidForAlias('not a subnet'), null);
});

test('matching respects word boundaries', () => {
  assert.deepEqual(aliases.findAliasesInText('the scoreboard is up'), []);
});

test('an unambiguous alias wins over an ambiguous one for the same netuid', () => {
  const [hit] = aliases.findAliasesInText('chute then Chutes AI');
  assert.equal(hit.netuid, 64);
  assert.equal(hit.ambiguous, false);
  assert.equal(hit.alias, 'chutes ai');
});

test('ordinary words are flagged ambiguous', () => {
  const hits = aliases.findAliasesInText('liquidity dried up');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].ambiguous, true);
});

test('every ambiguous alias is a registered alias', () => {
  for (const alias of aliases.AMBIGUOUS_ALIASES) {
    assert.ok(Object.prototype.hasOwnProperty.call(aliases.ALIASES, alias), alias);
  }
});

test('display names and reverse lookup', () => {
  assert.equal(aliases.displayNameForNetuid(64), 'Chutes');
  assert.ok(aliases.aliasesForNetuid(51).includes('lium'));
});
