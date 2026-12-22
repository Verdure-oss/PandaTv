/** Shared title vocabulary. A match only supplies a query for real metadata, never a film. */
export interface InitialsDictionary {
  version: number;
  ranges: Array<[number, string]>;
  variants: { [code: string]: string };
  readings?: Record<string, string[]>;
}
interface TitleEntry { title: string; key: string; variants: string }
export interface TitleMatch { score: number; offset: number; length: number }

/** Public suggestions are identity hints. Their generic "movie" type is not media metadata. */
export function suggestedSubjectIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== 'object' || item.type !== 'movie' || typeof item.url !== 'string') continue;
    try {
      const url = new URL(item.url);
      const id = /^\/subject\/(\d{1,16})\/?$/.exec(url.pathname)?.[1];
      if (id && (item.id === undefined || item.id === id) && url.protocol === 'https:' && url.hostname === 'movie.douban.com' && !url.username && !url.password) ids.add(id);
    } catch { /* Invalid identity hints do not become clickable results. */ }
    if (ids.size >= 8) break;
  }
  return [...ids];
}

export function initialQuery(value: string): string | undefined {
  const query = value.normalize('NFKC').toLowerCase().replace(/[\s'’]+/g, '').replace(/ü/g, 'v');
  return /^[a-z0-9]{2,100}$/.test(query) && /[a-z]/.test(query) ? query : undefined;
}

export function titleCharacters(title: string): string[] {
  return Array.from(title.normalize('NFKC').replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, '').replace(/[^\p{L}\p{N}]/gu, ''));
}

function characterLetters(character: string, dictionary: InitialsDictionary): string {
  if (/^[a-z0-9]$/i.test(character)) return character.toLowerCase();
  const code = character.codePointAt(0)!;
  if (dictionary.variants[String(code)]) return dictionary.variants[String(code)];
  for (const [start, letters] of dictionary.ranges) {
    const offset = code - start;
    if (offset >= 0 && offset < letters.length) return letters[offset];
  }
  return '?';
}

function variantExpression(query: string): RegExp {
  // One position per letter; polyphonic readings do not create a Cartesian product.
  return new RegExp('(?:^|\\|)' + [...query].map(letter => `[^|]*${letter}[^|]*`).join('\\|') + '(?=\\||$)');
}

function initialsMatch(entry: TitleEntry, query: string, expression: RegExp): TitleMatch | undefined {
  let offset = entry.key.indexOf(query);
  let alternate = false;
  if (offset < 0 && entry.variants) {
    const found = expression.exec(entry.variants);
    if (found) {
      offset = (entry.variants.slice(0, found.index).match(/\|/g)?.length ?? 0) + (found[0].startsWith('|') ? 1 : 0);
      alternate = true;
    }
  }
  if (offset < 0) return;
  const exact = offset === 0 && entry.key.length === query.length;
  return { score: (exact ? 0 : offset === 0 ? 10 : 40 + offset) + (alternate ? 2 : 0) + (entry.key.length - query.length) / 1000, offset, length: query.length };
}

function readings(character: string, dictionary: InitialsDictionary): string[] {
  return dictionary.readings?.[character] ?? (/^[a-z0-9]$/i.test(character) ? [character.toLowerCase()] : []);
}

// Keep reachable positions in the input, never all permutations of a polyphonic title.
function pinyinMatch(title: string, query: string, dictionary: InitialsDictionary): TitleMatch | undefined {
  if (!dictionary.readings || query.length < 3) return;
  for (let start = 0; start < title.length - 1; start++) {
    const first = readings(title[start], dictionary);
    if (!first.some(word => query.startsWith(word))) continue;
    let offsets = new Set([0]);
    for (let i = start; i < title.length && offsets.size; i++) {
      const next = new Set<number>();
      for (const word of readings(title[i], dictionary)) for (const at of offsets) {
        if (!query.startsWith(word, at)) continue;
        const end = at + word.length;
        if (end === query.length && i > start) {
          const length = i - start + 1;
          const base = start ? 35 + start : length === title.length ? -0.5 : 5;
          return { score: base + (title.length - length) / 1000, offset: start, length };
        }
        if (end < query.length) next.add(end);
      }
      offsets = next;
    }
  }
}

function entryMatch(entry: TitleEntry, query: string, expression: RegExp, dictionary: InitialsDictionary): TitleMatch | undefined {
  const initials = initialsMatch(entry, query, expression);
  const full = pinyinMatch(entry.title, query, dictionary);
  return full && (!initials || full.score < initials.score) ? full : initials;
}

/** Complete literal, full pinyin and initials matches precede partial matches. */
export function titleSearchScore(title: string, query: string, dictionary: InitialsDictionary): number {
  const characters = titleCharacters(title);
  const plain = characters.join('').toLowerCase();
  const literal = titleCharacters(query).join('').toLowerCase();
  const offset = literal ? plain.indexOf(literal) : -1;
  if (offset === 0 && plain === literal) return -2;
  const initials = initialQuery(query);
  if (!initials) return offset >= 0 ? -1 : Infinity;
  if (offset >= 0) return offset === 0 ? 3 : 4;
  const letters = characters.map(character => characterLetters(character, dictionary));
  const key = letters.map(group => group[0]).join('');
  return entryMatch({ title: plain, key, variants: letters.join('|') }, initials, variantExpression(initials), dictionary)?.score ?? Infinity;
}

export class TitleSearchIndex {
  private readonly pairs = new Map<string, TitleEntry[]>();
  readonly size: number;
  readonly generatedAt: string;
  constructor(readonly dictionary: InitialsDictionary, titles: string) {
    if (dictionary.version !== 1 || !Array.isArray(dictionary.ranges) || !dictionary.variants) throw new Error('Invalid initials dictionary');
    const lines = titles.replace(/\r\n?/g, '\n').split('\n');
    if (lines[0] !== '# Panda title index v1') throw new Error('Invalid title vocabulary');
    this.generatedAt = lines[1]?.replace(/^# /, '') ?? '';
    let size = 0;
    for (const line of lines.slice(2)) {
      const [key, variants, title] = line.split('\t');
      if (!title || !/^[a-z0-9]{2,160}$/.test(key)) continue;
      const plain = titleCharacters(title).join('');
      const entry = { title: plain, key, variants };
      const letters = variants ? variants.split('|') : key;
      const lower = plain.toLowerCase();
      const add = (pair: string) => {
        const bucket = this.pairs.get(pair);
        if (!bucket) this.pairs.set(pair, [entry]);
        else if (bucket[bucket.length - 1] !== entry) bucket.push(entry);
      };
      // Index adjacent initials and syllable starts, including internal title fragments.
      for (let i = 0; i < key.length - 1; i++) {
        add(key.slice(i, i + 2));
        for (const a of letters[i]) for (const b of letters[i + 1]) add(a + b);
        for (const word of readings(lower[i], dictionary)) {
          if (word.length > 1) add(word.slice(0, 2));
          else for (const next of readings(lower[i + 1], dictionary)) add(word + next[0]);
        }
      }
      size++;
    }
    this.size = size;
  }

  hints(input: string, limit = 8): string[] {
    return this.terms(input, limit);
  }

  terms(input: string, limit = 6): string[] {
    const query = initialQuery(input);
    if (!query || limit <= 0) return [];
    const expression = variantExpression(query);
    const found: Array<{ term: string; score: number }> = [];
    for (const entry of this.pairs.get(query.slice(0, 2)) ?? []) {
      const match = entryMatch(entry, query, expression, this.dictionary);
      if (!match || (found.length === limit && match.score >= found[limit - 1].score)) continue;
      const term = entry.title.slice(match.offset, match.offset + match.length);
      if (!/[〇\u3400-\u9FFF\uF900-\uFAFF]/.test(term)) continue;
      const previous = found.findIndex(row => row.term === term);
      if (previous >= 0) {
        if (found[previous].score <= match.score) continue;
        found.splice(previous, 1);
      }
      const insert = found.findIndex(row => row.score > match.score);
      found.splice(insert < 0 ? found.length : insert, 0, { term, score: match.score });
      if (found.length > limit) found.pop();
    }
    return found.map(row => row.term);
  }
  score(title: string, query: string) { return titleSearchScore(title, query, this.dictionary); }
  scoreTitles(titles: readonly (string | undefined)[], query: string) {
    return Math.min(...titles.flatMap(title => title ? [this.score(title, query)] : []));
  }
}
