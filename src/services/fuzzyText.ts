// src/services/fuzzyText.ts
// Lightweight bilingual Swahili / English / Swanglish typo & incomplete-word matcher

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}$]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

export function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > 2) return 99;
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j];
      if (a[i - 1] === b[j - 1]) {
        dp[j] = prev;
      } else {
        dp[j] = 1 + Math.min(prev, dp[j], dp[j - 1]);
      }
      prev = temp;
    }
  }
  return dp[n];
}

/**
 * Matches exact tokens, abbreviations, incomplete prefixes (e.g. "chumb", "hotl", "njir"),
 * and typos (edit distance <= 1 for 4-5 chars, <= 2 for >= 6 chars).
 */
export function fuzzyHas(
  tokens: string[],
  targets: string[],
  options: { allowPrefixFrom?: number; exactShort?: string[] } = {}
): boolean {
  const minPrefix = options.allowPrefixFrom ?? 5;
  const shortExact = new Set(options.exactShort ?? []);

  for (const tok of tokens) {
    if (shortExact.has(tok)) return true;

    for (const target of targets) {
      if (tok === target) return true;

      // Incomplete word / prefix typed by user (e.g. "chumb" -> "chumba", "ghorof" -> "ghorofa")
      if (tok.length >= minPrefix && target.startsWith(tok)) {
        return true;
      }

      // Typo tolerance: require matching first letter so unrelated words (e.g. habari vs bahari) never collide
      if (tok.length >= 4 && target.length >= 4 && tok[0] === target[0]) {
        const maxDist = tok.length >= 7 && target.length >= 7 ? 2 : 1;
        if (editDistance(tok, target) <= maxDist) return true;
      }
    }
  }
  return false;
}

const SWAHILI_STEMS = [
  'habari',
  'mambo',
  'vipi',
  'shikamoo',
  'hujambo',
  'asante',
  'karibu',
  'nina',
  'nataka',
  'natafuta',
  'naomba',
  'nahitaji',
  'ninahitaji',
  'tafuta',
  'nitafutie',
  'nipatie',
  'nipe',
  'niitie',
  'nipeleke',
  'peleka',
  'chumba',
  'vyumba',
  'nyumba',
  'kupangisha',
  'hoteli',
  'kiwanja',
  'viwanja',
  'ardhi',
  'shamba',
  'ghorofa',
  'bei',
  'nafuu',
  'rahisi',
  'shilingi',
  'elfu',
  'laki',
  'milioni',
  'buku',
  'usafiri',
  'uwanja',
  'ndege',
  'kwenda',
  'kutoka',
  'wapi',
  'malipo',
  'lipa',
  'mwenye',
  'dalali',
  'kuna',
  'ngapi',
  'gani',
  'msaada',
  'dereva',
  'fika',
  'muda',
  'popote',
  'picha',
  'kujitegemea',
  'usiku',
  'mwezi',
  'ghairi',
  'rudisha',
  'usalama',
  'uthibitisho',
  'sajili',
  'bwawa',
  'maji',
  'umeme',
  'badilisha',
  'mgahawa',
  'pesa',
  'fedha',
  'boda',
  'bajaji',
];

const ENGLISH_STEMS = [
  'hello',
  'find',
  'search',
  'show',
  'need',
  'want',
  'looking',
  'room',
  'rooms',
  'self',
  'hotel',
  'lodge',
  'apartment',
  'land',
  'plot',
  'cheap',
  'cheapest',
  'budget',
  'price',
  'cost',
  'under',
  'near',
  'where',
  'how',
  'what',
  'which',
  'book',
  'booking',
  'cancel',
  'refund',
  'payment',
  'accept',
  'driver',
  'ride',
  'airport',
  'pickup',
  'take',
  'floor',
  'owner',
  'broker',
  'contact',
  'verified',
  'safe',
  'available',
  'convert',
  'transfer',
  'register',
  'upload',
  'parking',
  'breakfast',
  'swimming',
];

export function detectLanguageProfile(text: string): {
  swScore: number;
  enScore: number;
  isMixed: boolean;
  isSwahili: boolean;
} {
  const tokens = tokenize(text);
  let swScore = 0;
  let enScore = 0;

  for (const tok of tokens) {
    if (tok === 'je' || tok.includes('ghair') || tok.includes('rudish')) {
      swScore++;
      continue;
    }
    if (
      SWAHILI_STEMS.some(
        (s) =>
          tok === s ||
          (tok.length >= 4 && s.startsWith(tok)) ||
          (tok.length >= 5 && tok[0] === s[0] && editDistance(tok, s) <= 1)
      )
    ) {
      swScore++;
    } else if (
      ENGLISH_STEMS.some(
        (s) =>
          tok === s ||
          (tok.length >= 4 && s.startsWith(tok)) ||
          (tok.length >= 5 && tok[0] === s[0] && editDistance(tok, s) <= 1)
      )
    ) {
      enScore++;
    }
  }

  const isMixed = swScore > 0 && enScore > 0;
  const isSwahili = swScore > enScore || (swScore > 0 && enScore === 0);

  return { swScore, enScore, isMixed, isSwahili };
}
