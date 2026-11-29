#!/usr/bin/env node
'use strict';

// Synthetic catalogue data only. No source library or personal metadata is used.
// Examples:
//   node scripts/generate-fixture.cjs --count 10000 --seed 259 --output /tmp/books.json
//   node scripts/generate-fixture.cjs --count 50000 > /tmp/books-50k.json
//   node scripts/generate-fixture.cjs --count 100000 > /tmp/books-100k.json
const fs = require('node:fs');
const path = require('node:path');

const FIXTURE_VERSION = 1;
const DEFAULT_COUNT = 10000;
const DEFAULT_SEED = 259;
const TITLES = ['אור התורה', 'שַׁעֲרֵי הלכה', 'דרכי לימוד', 'באר הדעת', 'עיון בסוגיה', 'תורת אמת', 'יסודות העיון', 'גָּאוֹן יעקב'];
const AUTHORS = ['רבי יעקב הבודק', 'רבי משה הבודק', 'רבי אברהם הבודק', 'רבי דוד הבודק', 'רבי יצחק הבודק', 'רבי שלמה הבודק'];
const TOPICS = ['תורה', 'הלכה', 'תלמוד', 'מוסר', 'פרשנות', 'תפילה', 'דקדוק', 'מנהגים'];
const REPOSITORIES = ['מאגר בדיקה א', 'מאגר בדיקה ב', 'מאגר בדיקה ג', 'מאגר נסתר'];
const TYPES = ['pdf', 'text', 'epub'];
const NOTE = 'רשומה סינתטית לבדיקת קטלוג, חיפוש ומיון. אין כאן מידע אישי או תוכן של ספר אמיתי.';

function integer(value, name, minimum, maximum = Number.MAX_SAFE_INTEGER) {
  const result = typeof value === 'number' ? value : /^\d+$/.test(String(value)) ? Number(value) : NaN;
  if (!Number.isSafeInteger(result) || result < minimum || result > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return result;
}

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function generateFixture(options = {}) {
  const count = integer(options.count ?? DEFAULT_COUNT, 'count', 1);
  const seed = integer(options.seed ?? DEFAULT_SEED, 'seed', 0, 0xffffffff);
  const random = seededRandom(seed);
  const records = [];
  for (let i = 0; i < count; i += 1) {
    // Prefixes are independent of count: a 10k fixture is the first 10k rows of
    // the 50k/100k fixture with the same seed. Groups of four share title/author,
    // and the first 128 records form one deliberately large edition group.
    const group = Math.floor(i / 4);
    const topic = TOPICS[(group + seed) % TOPICS.length];
    const author = i < 128 ? AUTHORS[0] : AUTHORS[(group + seed) % AUTHORS.length];
    const title = i < 128 ? 'עיונים בסוגיה משותפת' : `${TITLES[(group + seed) % TITLES.length]} סדרה ${group + 1}`;
    const serial = String(i + 1).padStart(6, '0');
    const year = 1780 + Math.floor(random() * 245);
    const place = ['ירושלים', 'בני ברק', 'צפת', 'טבריה'][Math.floor(random() * 4)];
    const note = i % 97 === 0 ? `${NOTE} `.repeat(16).trim() : i % 23 === 0 ? `${NOTE} הערה נדירה` : NOTE;
    records.push({
      id: `synthetic-${seed}-${serial}`,
      bookUid: `fixture:${seed}:${serial}`,
      source: 'manual',
      title,
      author,
      additionalAuthors: i % 9 === 0 ? 'רבי אהרן הבודק' : '',
      topics: `${topic}, ${TOPICS[(group + seed + 3) % TOPICS.length]}`,
      type: TYPES[i % TYPES.length],
      repository: REPOSITORIES[i % REPOSITORIES.length],
      printingYear: i % 17 === 0 ? '' : String(year),
      printingPlace: place,
      publisher: i % 11 === 0 ? '' : `הוצאת בדיקה ${1 + (group % 7)}`,
      extraTitles: i % 29 === 0 ? `Reference ${serial}` : '',
      path: `קטלוג בדיקה / ${topic} / סדרה ${group + 1}`,
      note,
      serialNumber: serial,
      openLink: `https://example.invalid/catalog/${seed}/${serial}`,
    });
  }
  return records;
}

function parseArgs(args) {
  const options = { count: DEFAULT_COUNT, seed: DEFAULT_SEED, output: null, pretty: false };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (arg === '--pretty') { options.pretty = true; continue; }
    if (!['--count', '--seed', '--output'].includes(arg)) throw new Error(`Unknown option: ${arg}`);
    const value = args[++i];
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
    if (arg === '--count') options.count = integer(value, 'count', 1);
    else if (arg === '--seed') options.seed = integer(value, 'seed', 0, 0xffffffff);
    else options.output = path.resolve(value);
  }
  return options;
}

function main(args = process.argv.slice(2)) {
  const options = parseArgs(args);
  if (options.help) {
    process.stdout.write('Usage: node scripts/generate-fixture.cjs [--count 10000] [--seed 259] [--output FILE] [--pretty]\nWrites a deterministic JSON array of synthetic Hebrew catalogue records. Use 10000, 50000 or 100000 records for comparable size scenarios.\n');
    return;
  }
  const json = `${JSON.stringify(generateFixture(options), null, options.pretty ? 2 : 0)}\n`;
  if (options.output) fs.writeFileSync(options.output, json);
  else process.stdout.write(json);
}

module.exports = { FIXTURE_VERSION, DEFAULT_COUNT, DEFAULT_SEED, generateFixture, integer, parseArgs };
if (require.main === module) {
  try { main(); }
  catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}
