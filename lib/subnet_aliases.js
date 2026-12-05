'use strict';

/**
 * Spoken-name / project-name → netuid resolution for Bittensor subnets.
 *
 * A regex anchored on a NUMBER ("SN53", "subnet 53") misses most real
 * mentions: people say "Chutes", "Score" or "Lium", not the netuid.
 *
 * Sources for the seed, in order of reliability:
 *   1. Opentensor weekly recaps, which write "[ @handle - SNn ]" explicitly.
 *   2. On-chain subnet names.
 *   3. Spoken/community names heard in podcasts and videos.
 *   4. The "Magellan" community map of SN0→128 (third party, undated snapshot).
 *      Recall only: it never overrides 1-3.
 *
 * ⚠ Netuids are RECYCLED: when a subnet is deregistered its number is resold to
 * an unrelated project. Treat this map as a dated snapshot (2026) and check
 * the on-chain identity before relying on a label.
 *
 * Keys are normalized (see `normalizeAlias`): lowercase, unaccented, no
 * punctuation, collapsed whitespace. Values are netuids.
 */

// Ambiguous or dangerous single words are deliberately NOT aliases: a wrong
// netuid attribution is worse than a missed mention, because it can move an
// editorial verdict onto the wrong subnet.
const ALIASES = {
  // ── From opentensor recaps (handle - SNn), highest confidence ──
  '404gen': 17, '404 gen': 17, '404': 17, 'four o four': 17,
  'redteam': 61, 'red team': 61, 'innerworks': 61,
  'lium': 51, 'lium io': 51, 'ilium': 51, 'celium': 51,
  'leadpoet': 71, 'leadpoetai': 71, 'lead poet': 71,
  'bitmind': 34, 'bit mind': 34,
  'chutes': 64, 'chutes ai': 64, 'chute': 64, 'shutes': 64,
  'say gm': 28, 'good morning': 28, 'gm subnet': 28,
  'score': 44, 'webuildscore': 44, 'we build score': 44,
  'beam': 105, 'b1m': 105, 'b1m ai': 105,
  'swarm': 124, 'swarmsubnet': 124, 'swarm subnet': 124,

  // ── On-chain names ──
  'apex': 1,
  'trishool': 23,
  'rec4ll': 31, 'recall': 31,
  'aurelius': 37,
  'almanac': 41,
  'gradients': 56, 'gradient': 56,
  'greevils': 58,
  'hippius': 75,
  'plaτform': 100, 'platform': 100,
  'soma': 114,
  'hashichain': 115, 'hashi chain': 115,
  'hodl etf': 118, 'ditto': 118, 'heyditto': 118, 'ditto ai': 118,
  'affine': 120,
  'bitrecs': 122,
  'astrid': 127,

  // ── Community / spoken names ──
  'targon': 4,
  'iota': 9,
  'templar': 3,
  'data universe': 13,
  'ridges': 62, 'ridges ai': 62,
  'actual computer': 95, 'actual ai': 95,
  'trajectoryrl': 11, 'trajectory rl': 11,

  // SN53: renamed. On-chain history still carries the old EfficientFrontier
  // identity; it is spoken as NGJ and listed as ENGY.
  'ngj': 53, 'engy': 53, 'efficientfrontier': 53, 'efficient frontier': 53,
  'energy subnet': 53,

  // ── Magellan community map (SN0→128), imported 2026-07-26 ──
  // Third-party directory (@CryptoZPunisher). Used ONLY to widen name recall. Names that are also ordinary words are registered here
  // but listed in AMBIGUOUS_ALIASES below, so a bare hit still needs
  // corroboration. Netuids the map leaves "Unknown" are deliberately absent,
  // and where the map disagrees with our on-chain identity (SN3, SN31, SN100,
  // SN122) our value wins — see the divergence note under DISPLAY_NAMES.
  'dsperse': 2,
  'hone': 5,
  'numinous': 6,
  'allways': 7,
  'vanta': 8,
  'pareton': 10,
  'compute horde': 12, 'computehorde': 12,
  'cacheon': 14,
  'oro': 15,
  'zeus': 18,
  'blockmachine': 19, 'block machine': 19,
  'chronoseek': 20, 'chrono seek': 20,
  'adtao': 21, 'ad tao': 21,
  'desearch': 22,
  'quasar': 24,
  'embryon': 25,
  'perturb': 26,
  'orion': 27,
  'hotfloat': 29, 'hot float': 29,
  'endure network': 30,
  'its ai': 32,
  'readyai': 33, 'ready ai': 33,
  'cartha': 35,
  'eirel': 36,
  'chronollm': 38, 'chrono llm': 38,
  'basilica': 39,
  'ralph': 40,
  'graphite': 43,
  'alpharidge': 45, 'alpha ridge': 45, 'alpharidge ai': 45,
  'resi labs': 46, 'resilabs': 46,
  'evolai': 47, 'evol ai': 47,
  'quantum compute': 48,
  'nepher': 49, 'nepher ai': 49,
  'synth subnet': 50, 'synth': 50,
  'yanez': 54, 'yanez miid': 54, 'miid': 54,
  'niome': 55,
  'babelbit': 59, 'babel bit': 59,
  'bitsec': 60, 'bitsec ai': 60,
  'enigma': 63,
  'tao private network': 65, 'tpn': 65,
  'tau coding agent': 66,
  'harnyx': 67, 'harnyx ai': 67,
  'nova': 68,
  'nexisgen': 70, 'nexis gen': 70,
  'streetvision': 72, 'street vision': 72, 'natix': 72,
  'metahash': 73, 'meta hash': 73,
  'gittensor': 74,
  'phylax': 76,
  'liquidity': 77,
  'vocence': 78,
  'mvtrx': 79,
  'reliquary': 81,
  'compelle': 82,
  'cliqueai': 83, 'clique ai': 83,
  'vidaio': 85,
  'investing': 88,
  'infinitehash': 89, 'infinite hash': 89,
  'cascade': 91,
  'bitcast': 93,
  'verathos': 96,
  'albedo': 97,
  'forevermoney': 98, 'forever money': 98,
  'base subnet': 100,
  'tag101': 101, 'tag 101': 101,
  'connito': 102, 'connito ai': 102,
  'djinn': 103,
  'voidai': 106, 'void ai': 106,
  'minos': 107,
  'talkhead': 108, 'talk head': 108,
  'academia': 109,
  'green compute': 110,
  'claims': 111,
  'minotaur': 112,
  'tensorusd': 113, 'tensor usd': 113,
  'satori': 119,
  'sundae bar': 121, 'sundaebar': 121,
  'mantis': 123,
  '8 ball': 125, 'eight ball': 125,
  'poker 44': 126,
  'byteleap': 128, 'byte leap': 128,
};

/**
 * Aliases that are also ordinary words, in English or in French. They fire on
 * sentences that have nothing to do with the subnet — observed in real
 * transcripts: "building a platform" (SN100), "injected via recall" (SN31),
 * "beating the score" (SN44), "give knowledge to the swarm" (SN124), and in
 * French "une chute" = a fall (SN64).
 *
 * A hit on one of these is reported with `ambiguous: true` and must be
 * corroborated (an explicit netuid nearby, or a human check) before it is
 * treated as a real mention. A wrong attribution is worse than a missed one:
 * it can move an editorial verdict onto the wrong subnet.
 */
const AMBIGUOUS_ALIASES = new Set([
  'apex', 'iota', 'recall', 'score', 'gradient', 'gradients', 'chute', 'chutes',
  'good morning', 'platform', 'beam', 'soma', 'ditto', 'affine', 'swarm',
  'astrid', 'almanac', '404', 'four o four', 'red team',

  // ── Magellan import 2026-07-26 ──
  // Same rule, applied to the new names: anything that is a plain English or
  // French word, a first name, or a generic trading/tech phrase. "on manque de
  // liquidity", "the claims are unverified", "nova a explosé", "il investit" —
  // all of these would otherwise mint a subnet mention out of thin air.
  'liquidity', 'claims', 'investing', 'cascade', 'academia', 'zeus', 'orion',
  'nova', 'quasar', 'enigma', 'graphite', 'ralph', 'synth', 'hone', 'oro',
  'embryon', 'perturb', 'its ai', 'ready ai', 'minos', 'djinn', 'albedo',
  'satori', 'compelle', 'allways', 'quantum compute', 'green compute',
  '8 ball', 'eight ball', 'tpn', 'miid',

  // SN100 is a RECYCLED netuid: our on-chain identity says Plaτform, the
  // Magellan snapshot says BASE. Until an identity epoch settles it, any hit on
  // the spoken form must be corroborated.
  'base subnet',
]);

/** Longest aliases first so "red team" wins over a hypothetical "red". */
const ALIAS_KEYS_BY_LENGTH = Object.keys(ALIASES).sort((a, b) => b.length - a.length);

function normalizeAlias(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')   // strip accents ("Récall" → "Recall")
    .toLowerCase()
    .replace(/[^a-z0-9τ\s]/g, ' ')     // keep τ: some on-chain names use it
    .replace(/\s+/g, ' ')
    .trim();
}

/** Exact-match a single token/phrase. Returns a netuid or null. */
function netuidForAlias(value) {
  const key = normalizeAlias(value);
  return Object.prototype.hasOwnProperty.call(ALIASES, key) ? ALIASES[key] : null;
}

/**
 * Find every aliased subnet named in a block of free text.
 * Matching is word-boundary aware so "score" does not fire inside "scoreboard".
 * Returns [{ netuid, alias, index }] ordered by position of first occurrence.
 */
function findAliasesInText(text) {
  const haystack = normalizeAlias(text);
  if (!haystack) return [];

  const seen = new Map();
  for (const alias of ALIAS_KEYS_BY_LENGTH) {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:^|\\s)${escaped}(?:$|\\s)`, 'g');
    const match = re.exec(haystack);
    if (!match) continue;
    const netuid = ALIASES[alias];
    const index = match.index;
    const ambiguous = AMBIGUOUS_ALIASES.has(alias);
    const prev = seen.get(netuid);
    // Keep the longest alias, and the earliest position, per netuid. An
    // unambiguous alias always wins: "chutes ai" beats a bare "chute".
    if (!prev || (prev.ambiguous && !ambiguous) || (prev.ambiguous === ambiguous && alias.length > prev.alias.length)) {
      seen.set(netuid, { netuid, alias, ambiguous, index: prev ? Math.min(prev.index, index) : index });
    } else if (index < prev.index) {
      prev.index = index;
    }
  }

  return [...seen.values()].sort((a, b) => a.index - b.index);
}

/**
 * Human display labels. On-chain names are frequently a placeholder tau glyph
 * or an emoji, so a curated label is the only reliable thing to show in the UI.
 */
const DISPLAY_NAMES = {
  1: 'Apex', 3: 'Templar', 4: 'Targon', 9: 'IOTA', 11: 'TrajectoryRL',
  13: 'Data Universe', 17: '404-GEN', 23: 'Trishool', 28: 'Good Morning',
  31: 'rec4ll', 34: 'BitMind', 37: 'Aurelius', 41: 'Almanac', 44: 'Score',
  51: 'Lium', 53: 'NGJ (ENGY)', 56: 'Gradients', 58: 'greevils', 61: 'RedTeam',
  62: 'Ridges AI', 64: 'Chutes', 71: 'Leadpoet', 75: 'Hippius', 95: 'Actual Computer',
  100: 'Plaτform', 105: 'Beam', 114: 'SOMA', 115: 'HashiChain', 118: 'Ditto',
  120: 'Affine', 122: 'Bitrecs', 124: 'Swarm', 127: 'Astrid',

  // ── Magellan community map, imported 2026-07-26 ──
  // Where the map and our own identity disagree, OURS wins and the map value is
  // noted, not applied:
  //   SN3   Templar   vs "Deprecated"  → consistent with the Covenant rug
  //   SN31  rec4ll    vs "Unknown"
  //   SN100 Plaτform  vs "BASE"        → recycled netuid, unresolved
  //   SN122 Bitrecs   vs "Unknown"
  2: 'DSperse', 5: 'Hone', 6: 'Numinous', 7: 'Allways', 8: 'Vanta',
  10: 'Pareton', 12: 'Compute Horde', 14: 'Cacheon', 15: 'Oro', 18: 'Zeus',
  19: 'Blockmachine', 20: 'ChronoSeek', 21: 'AdTAO', 22: 'Desearch',
  24: 'Quasar', 25: 'Embryon', 26: 'Perturb', 27: 'Orion', 29: 'Hotfloat',
  30: 'Endure Network', 32: 'Its AI', 33: 'ReadyAI', 35: 'Cartha', 36: 'Eirel',
  38: 'ChronoLLM', 39: 'basilica', 40: 'Ralph', 43: 'Graphite',
  45: 'AlphaRidge.ai', 46: 'Resi Labs', 47: 'EvolAI', 48: 'Quantum Compute',
  49: 'Nepher AI', 50: 'Synth', 54: 'Yanez MIID', 55: 'NIOME', 59: 'Babelbit',
  60: 'Bitsec.ai', 63: 'Enigma', 65: 'TAO Private Network',
  66: 'Tau coding agent', 67: 'Harnyx AI', 68: 'NOVA', 70: 'NexisGen',
  72: 'StreetVision (NATIX)', 73: 'MetaHash', 74: 'Gittensor', 76: 'Phylax',
  77: 'Liquidity', 78: 'Vocence', 79: 'MVTRX', 81: 'reliquary', 82: 'Compelle',
  83: 'CliqueAI', 85: 'Vidaio', 88: 'Investing', 89: 'InfiniteHash',
  91: 'Cascade', 93: 'Bitcast', 96: 'Verathos', 97: 'Albedo',
  98: 'ForeverMoney', 101: 'tag101', 102: 'ConnitoAI', 103: 'Djinn',
  106: 'VoidAI', 107: 'Minos', 108: 'TalkHead', 109: 'Academia',
  110: 'Green Compute', 111: 'Claims', 112: 'minotaur', 113: 'TensorUSD',
  119: 'Satori', 121: 'sundae_bar', 123: 'MANTIS', 125: '8 Ball',
  126: 'Poker 44', 128: 'ByteLeap',
};

/** Curated label for a netuid, or null when we have none. */
function displayNameForNetuid(netuid) {
  return DISPLAY_NAMES[Number(netuid)] || null;
}

/** Aliases registered for a netuid — used to build LLM prompts and UI labels. */
function aliasesForNetuid(netuid) {
  const nid = Number(netuid);
  return Object.keys(ALIASES).filter(k => ALIASES[k] === nid);
}

module.exports = {
  ALIASES,
  AMBIGUOUS_ALIASES,
  DISPLAY_NAMES,
  normalizeAlias,
  netuidForAlias,
  findAliasesInText,
  aliasesForNetuid,
  displayNameForNetuid,
};
