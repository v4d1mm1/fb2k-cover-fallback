'use strict';
/*
 * Web Cover Fallback - album art panel for JSplitter / Spider Monkey Panel (foobar2000, 32/64-bit)
 *
 * Order of lookup for the playing track (or the focused track when stopped):
 *   1. Local art the normal foobar2000 way (embedded / folder files, per
 *      Preferences > Display > Album art > Front cover)
 *   2. This panel's own cache (covers it downloaded earlier)
 *   3. Web: iTunes, Deezer, Discogs, then MusicBrainz / Cover Art Archive
 *      (off by default: slow, and often busy). To change the order: right-click
 *      the panel > Web sources > a website > Move up / Move down.
 *      Only Discogs needs a key, a free personal access token: discogs.com >
 *      Settings > Developers > Generate new token, then right-click the panel >
 *      Web sources > Set Discogs token
 *
 * Downloaded covers go to <profile>\web_cover_cache\. Optionally (right-click menu)
 * they are also copied to the album folder as cover.jpg, so every foobar2000 panel
 * sees them as local art from then on. Folders with several albums are skipped.
 * The menu can also limit the cache (off by default): a minute after the start, the
 * oldest covers above the limit are deleted.
 *
 * Requirements: Windows 10 1803+ (uses the built-in curl.exe for image downloads).
 * Right-click: panel menu. Shift + right-click: the host's default menu.
 * Errors and actions are logged to View > Console with the prefix [WebCover].
 */

try { window.DefineScript('Web Cover Fallback', { author: 'Claude', version: '1.18' }); } catch (e) { }

// ---------- settings (panel properties) ----------
const PROP = {
    saveToFolder: ['WCF.Save downloaded covers to album folder', false],
    deezer: ['WCF.Source: Deezer', true],
    itunes: ['WCF.Source: iTunes', true],
    discogs: ['WCF.Source: Discogs', true],
    musicbrainz: ['WCF.Source: MusicBrainz', false],
    sourceOrder: ['WCF.Source order', 'iTunes, Deezer, Discogs, MusicBrainz'],
    discogsToken: ['WCF.Discogs personal access token', ''],
    itunesCountry: ['WCF.iTunes store country (2 letters)', 'US'],
    missRetryDays: ['WCF.Retry not-found albums after (days)', 7],
    limitCache: ['WCF.Limit the cache (deletes the oldest covers)', false],
    maxCovers: ['WCF.Cache limit (covers)', 5000],
};
const props = {};
for (const k in PROP) props[k] = window.GetProperty(PROP[k][0], PROP[k][1]);
function setProp(k, v) { props[k] = v; window.SetProperty(PROP[k][0], v); }

// ---------- constants ----------
const UA = 'foobar2000-WebCoverFallback/1.12';
const HTTP_TIMEOUT_MS = 5000;
const DOWNLOAD_TIMEOUT_MS = 40000;
const PAUSE_MS = 60000; // after a failed search or download, leave the album alone for a minute
const BREAK_MS = 30000; // after "too many requests" or a picture that can't be loaded, don't ask this website for 30 seconds
const EXACT_SCORE = 4; // see score(): artist and album both match
const MIN_SCORE = 3;   // one of them matches, the other is contained. Used only if no source has an exact match
const BIG_RELEASE = 10; // tracks. A single or an EP is smaller
const MATCH_RULES = 5; // raise when matching or sources change: old "not found" entries are then dropped
const DT_FLAGS = 0x00000001 | 0x00000004 | 0x00000020 | 0x00008000; // CENTER | VCENTER | SINGLELINE | END_ELLIPSIS
const MF_STRING = 0, MF_GRAYED = 1;
const VK_SHIFT = 0x10;

const fso = new ActiveXObject('Scripting.FileSystemObject');
const shell = new ActiveXObject('WScript.Shell');
const CACHE_DIR = fb.ProfilePath.replace(/\\+$/, '') + '\\web_cover_cache';
const MISSES_FILE = CACHE_DIR + '\\misses.json';

function log(msg) { console.log('[WebCover] ' + msg); }

// ---------- state ----------
let gen = 0;            // bumps on every track change; stale async results are dropped
let curId = '';
let curHandle = null;
let hasLocal = false;
let src = null, scaled = null, imgX = 0, imgY = 0;
let status = '';
let misses = {};
const paused = new Map(); // cache key -> time of the last failed search or download
const inflight = new Map(); // cache key -> Promise<'ok'|'miss'|'fail'|'offline'>
let font = null, colours = { text: 0xFFC0C0C0 | 0, bg: 0xFF202020 | 0 };

// ---------- title formatting ----------
const tfCache = {};
function tf(expr, h) {
    if (!tfCache[expr]) tfCache[expr] = fb.TitleFormat(expr);
    return tfCache[expr].EvalWithMetadb(h).trim();
}

// ---------- files / cache ----------
function ensureDir() {
    try { if (!fso.FolderExists(CACHE_DIR)) fso.CreateFolder(CACHE_DIR); }
    catch (e) { log('cannot create cache folder ' + CACHE_DIR + ': ' + e.message); }
}

function loadMisses() {
    try {
        if (fso.FileExists(MISSES_FILE)) misses = JSON.parse(fso.OpenTextFile(MISSES_FILE, 1).ReadAll()) || {};
        if (misses.rules !== MATCH_RULES) misses = {}; // saved by a version that searched differently
    } catch (e) { misses = {}; }
}

function saveMisses() {
    try { const f = fso.CreateTextFile(MISSES_FILE, true); f.Write(JSON.stringify(Object.assign({}, misses, { rules: MATCH_RULES }))); f.Close(); }
    catch (e) { log('cannot write ' + MISSES_FILE + ': ' + e.message); }
}

function isRecentMiss(key) {
    const t = misses[key];
    return !!t && (Date.now() - t) < props.missRetryDays * 864e5;
}

function isPaused(key) { return paused.has(key) && Date.now() - paused.get(key) < PAUSE_MS; }

function fnv(str, seed) {
    let h = seed >>> 0;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return ('0000000' + h.toString(16)).slice(-8);
}

// ASCII-only file name, so curl and cmd never see non-Latin characters
// Uses the cleaned title, so CD1 and CD2 of the same album share one download
// A single gets its own name, so it never shares a cover with the album of the same name
function cacheKey(artist, album) {
    const mark = shortTitle(album, artist).small ? '\u0001single' : '';
    const s = (artist + '\u0001' + cleanTitle(album) + mark).toLowerCase().trim();
    return fnv(s, 0x811c9dc5) + fnv(s, 0x01234567);
}
// Every path that is deleted comes from here: only our own folder, and only our own kind of file name
function cachePath(key) {
    if (!/^[0-9a-f]{16}$/.test(key)) throw new Error('not a cover of ours: ' + key);
    return CACHE_DIR + '\\' + key + '.jpg';
}

// How many covers the cache may hold. A setting that makes no sense counts as the default
function maxCovers() { const n = Math.floor(props.maxCovers); return n >= 1 ? n : PROP.maxCovers[1]; }

// Once, a minute after the start, and only if the limit is on: the covers saved the longest ago go, at most 100
// Only our own folder and our own kind of file name. Files that are read-only or in use stay
function trimCache() {
    if (!props.limitCache) return;
    const saved = k => { try { return +new Date(fso.GetFile(cachePath(k)).DateLastModified) || Math.random(); } catch (e) { return Math.random(); } };
    try {
        const keys = utils.Glob(CACHE_DIR + '\\*.jpg').map(p => (/[\\/]([0-9a-f]{16})\.jpg$/.exec(p) || [])[1]).filter(k => k);
        log('cache: ' + keys.length + ' covers, limit ' + maxCovers());
        let extra = Math.min(100, keys.length - maxCovers());
        if (extra <= 0) return; // nothing to do, so don't read the dates
        for (const [, old] of keys.map(k => [saved(k), k]).sort((a, b) => a[0] - b[0])) {
            if (extra <= 0) break;
            try { fso.DeleteFile(cachePath(old)); extra--; log('deleted ' + old + '.jpg'); } catch (e) { }
        }
    } catch (e) { log('cannot clean the cache: ' + e.message); }
}

// ---------- matching ----------
const RU_DISC = '\u0434\u0438\u0441\u043a'; // "disc" in Russian
const EDITION_WORDS = 'editions?|remaster\\w*|deluxe|versions?|bonus|expanded|anniversary|mono|stereo|explicit|reissue|special|limited|collector\\w*|promo';
// A bracket with one of these words says nothing about which album it is: "(Deluxe Edition)", "(2CD)", "[FLAC]"
const RE_JUNK_WORD = new RegExp('\\b(' + EDITION_WORDS + '|\\d*\\s*cds?|cd\\s*\\d+|dis[ck]\\s*\\d+|flac|mp3|lossless|\\d+\\s*kbps)\\b|^\\s*(\\d+\\s*)?' + RU_DISC + '\\s*\\d', 'i');
// ...but these tell albums apart, so they stay: "(Part 2)", "(Live 1995)", "(Live95)"
const RE_KEEP_WORD = /\b(vol|volume|part|pt|live|series|chapter|session|sessions|book|act|no)(?![a-z])/i;
// " - 2011 Remaster", " - Deluxe Edition". Only edition words may follow the dash: "Artist - Title Deluxe Edition" keeps its title
const EDITION = "(?:special|limited|ltd\\.?|deluxe|expanded|extended|collector'?s|anniversary|\\d+(?:st|nd|rd|th)|(?:19|20)\\d\\d|\\d+ years?|remaster(?:ed)?|digital(?:ly)?|bonus|tracks?|original|super|ultimate|definitive|japan(?:ese)?|european?|uk|us|gold|platinum|silver|exclusive|and|&|the)";
const EDITION_END = '(?:edition|version|re-?issue|remaster(?:ed)?)';
const RE_DASH_EDITION = new RegExp('\\s+-\\s+(?:' + EDITION + '\\s+)*(?:' + EDITION_END + '|deluxe|expanded|mono|stereo)(?:\\s+\\d{4})?\\s*$', 'i');
// trailing "CD1", "- Disc 2", ", CD 1", "CD2 - Name of the disc", "Disc 2" in Russian. Whole words only.
const RE_DISC_TAIL = new RegExp('[\\s\\-,:]+(cd|dis[ck]|' + RU_DISC + ')\\s*\\d+(\\s*[-:]\\s.*)?\\s*$', 'i');

// Text inside a bracket that is not part of the title
function isJunk(text) {
    const t = text.trim();
    if (/\b(live|vol|volume|part|pt)\b/i.test(t)) return false; // even in "(Live, 2CD)"
    if (RE_JUNK_WORD.test(t) || /^(19|20)\d\d$/.test(t) || /^(web|vinyl|lp)$/i.test(t)) return true;
    if (RE_KEEP_WORD.test(t) || /(^|\s)(19|20)\d\d$/.test(t) || /^(19|20)\d\d\s*-/.test(t)) return false;
    // catalogue numbers: "ABCD 121", "ABCCD5", "01234-56789-2", "abcd14cd"
    if (/^[A-Z0-9 .\/_-]+$/.test(t)) {
        const digits = t.replace(/\D/g, '').length;
        return t.length >= 5 && (/[A-Z]/.test(t) ? digits >= 2 || (digits === 1 && t.length >= 6 && !/\s/.test(t)) : digits >= 6);
    }
    return /^[a-z]{3,}[ -]?\d{2,}(cd)?$/.test(t);
}

// Album title without edition/disc/release decorations, original case kept (used for web queries and cache keys)
function cleanTitle(s) {
    const full = (s || '').replace(/_+/g, ' ').trim();
    // release-style names: "Album-(ABC05CD)-1997-GROUP"
    let t = full.replace(/\s*-\s*\(([^)]*)\)-.*$/, (m, inner) => isJunk(inner) ? '' : m), prev;
    do {
        prev = t;
        t = t.replace(/\s*[(\[]([^)\]]*)[)\]]/g, (m, inner) => isJunk(inner) ? ' ' : m)
            .replace(RE_DISC_TAIL, '')
            .replace(RE_DASH_EDITION, '')
            .replace(/\s+-\s+(single|ep)$/i, '')
            .replace(/\s+(flac|mp3)$/i, '')
            .replace(/\s+/g, ' ')
            .trim();
    } while (t !== prev && t);
    return t || full;
}

// Shorter title for a second try: no soundtrack wording, no brackets unless they tell albums apart
function looseTitle(s) {
    const t = s.replace(/\s*[(\[]([^)\]]*)[)\]]/g, (m, inner) =>
        RE_KEEP_WORD.test(inner) || /\d|\b(re)?mix(es|ed)?\b|\bacoustic\b|\binstrumentals?\b/i.test(inner) ? m : '')
        .replace(/\s*[-:,]?\s+(original\s+(motion\s+picture\s+)?(soundtrack|score)|(the\s+)?soundtrack|ost)\s*$/i, '')
        .replace(/^ost\s+/i, '')
        .trim();
    return t || s;
}

// German letters can be written with two: "Traume" and "Traeume" both match "Tr\u00e4ume"
const TWO_LETTERS = { '\u00e4': 'ae', '\u00f6': 'oe', '\u00fc': 'ue' };
function spellOut(s) { return s.normalize('NFC').toLowerCase().replace(/[\u00e4\u00f6\u00fc]/g, c => TWO_LETTERS[c]); }

function norm(s) { return simplify(cleanTitle(s)); }

// "Vol. 3", "Volume Three" and "Vol III" count as "3", and "Pt. 2" and "Part II" as "part 2"
const COUNT = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
const COUNTED = '\\b(volume|vol|part|pt)(?=[\\s.:#\\d])[\\s.:#]*(\\d+|[ivxl]+|' + COUNT.join('|') + ')\\b';
const RE_COUNTED = new RegExp(COUNTED, 'gi'), RE_COUNTED_TEXT = new RegExp('[\\s\\-,:(\\[]*' + COUNTED + '[)\\]]?', 'gi');
function toNumber(text) {
    const n = text.toLowerCase(), VALUE = { i: 1, v: 5, x: 10, l: 50 };
    if (/^\d/.test(n)) return +n;
    if (COUNT.includes(n)) return COUNT.indexOf(n) + 1;
    if (!/^(xl|l?x{0,3})(ix|iv|v?i{0,3})$/.test(n)) return 0; // not a Roman number
    return n.split('').reduce((sum, c, i) => sum + (VALUE[c] < VALUE[n[i + 1]] ? -VALUE[c] : VALUE[c]), 0);
}
function sameNumbers(s) {
    return s.replace(RE_COUNTED, (m, word, n, at) => {
        if (!toNumber(n)) return m;
        return (/^p/.test(word) ? 'part ' : /\d\s*$/.test(s.slice(0, at)) ? 'vol ' : '') + toNumber(n); // "Album 2 Vol. 3" is not "Album 23"
    });
}

function simplify(s) {
    return sameNumbers(s.toLowerCase()
        .replace(/\u00e6/g, 'ae')
        .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
        .replace(/&/g, ' and ')
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim().replace(/\bthe (?=.)/g, '').replace(/([^\s\d]{2}) (?:and|n) (?=[^\s\d]{2})/g, '$1 ').replace(/\b0+(?=\d)/g, ''));
}

// The last two are Russian for "various artists" and "compilation".
// Non-ASCII text is written as \u escapes: the file must stay pure ASCII, because
// a host that loads it as a file may read it in the ANSI code page, not UTF-8.
const VARIOUS = ['various artists', 'various', 'va', 'v a', '\u0440\u0430\u0437\u043d\u044b\u0435 \u0438\u0441\u043f\u043e\u043b\u043d\u0438\u0442\u0435\u043b\u0438', '\u0441\u0431\u043e\u0440\u043d\u0438\u043a'];

// A multi-value tag comes back from %album artist% joined with ", ".
// Drop repeated values: "Various Artists, Various Artists" -> "Various Artists".
// Names that contain a comma are kept as they are, because only exact repeats are removed.
function uniqueArtists(s) {
    const seen = new Set(), out = [];
    for (const p of (s || '').split(', ')) {
        const v = p.trim(), k = v.toLowerCase();
        if (v && !seen.has(k)) { seen.add(k); out.push(v); }
    }
    return out.join(', ');
}

// True if every value is a Various Artists name: "Various Artists", "VA; Various"
function isVarious(artist) {
    const parts = (artist || '').split(/\s*[;,]\s*/).filter(p => p);
    return parts.every(p => VARIOUS.includes(norm(p)));
}

// Titles made of such words can be many releases: "Remixes", "Untitled", "Live 2005"
const RE_SAYS_NOTHING = /\b(?:(?:re)?mix(?:e[sd]|tapes?)?|live|albums?|singles?|eps?|the|a|best of|greatest|hits|collection|bootleg|demos?|unreleased|promo|soundtrack|vol|part|untitled|unknown|title|various|tracks?|rarities|b sides|dubplates?|cd|lp)\b|[\d ]/g;
const RE_LABEL = /^(?:\S+ ){1,2}(?:records|recordings|music)(?: ltd)?$/; // often just the name of the label

// Spaces are ignored, so "Album Name" equals "AlbumName"
function same(a, b) { return !!a && a.replace(/ /g, '') === b.replace(/ /g, ''); }
// One contains the other, whole words only
function contains(a, b) { return !!a && !!b && ((' ' + a + ' ').includes(' ' + b + ' ') || (' ' + b + ' ').includes(' ' + a + ' ')); }
// Numbers other than years. "Album 2" must not match "Album"
function numbers(s) { return (s.match(/\d+/g) || []).filter(n => !/^(19|20)\d\d$/.test(n)).join(' '); }

// ---------- release words ----------
// Words that describe the release and not the music. A bracket with nothing else in it is dropped: "(CD Single)", "[Vinyl, 12"]", "(German CDM)"
const INCH = '(?:\\d+ ?x ?)?(?:7|10|12) ?(?:"|\'\'|\\u201d|\\u2033|-?inch)';
const RE_RELEASE_WORDS = new RegExp('^(?:[\\s,;/+&-]*(?:' + INCH + '|(?:\\d+ ?x? ?)?(?:cds?|lps?|eps?|dvds?|vinyls?)(?![a-z\\d])|(?:e\\.p\\.?|cd[smr5]"?|cdep|mcd|vls|maxi|singles?|web|digital|download|promo|retail|digipak|album|mixed|unmixed|exclusive|comp|compilation|uk|usa?|eu|europe(?:an)?|germany?|japan(?:ese)?|french|france|dutch|australian?|import|limited|ltd\\.?|edition|version|release|the)(?![a-z\\d])))+[\\s,]*$', 'i');
// The same without a bracket: "Title Vinyl", "Title CDM", "Title - Promo CD", 'Title 12" EP'
const RE_RELEASE_TAIL = new RegExp('(?:\\s*[-,]\\s*|\\s+)(?:(?:(?:uk|us|cd|web|digital|promo|maxi)[ -])*single|(?:(?:uk|us|cd|maxi)[ -])*promo(?: cd)?|maxi(?: cd)?|retail(?: cd)?|cd[smr5]?|lp|(?:digital|uk|us) release|cdep|mcd|vls|ep|e\\.p\\.?|vin(?:yl?)?|' + INCH + ')$', 'i');
const RE_WEB_TAIL = /(\s+|\s*-\s*)WEB$|-\s*web$/;
// These mean a single or an EP. "Title Vinyl" is one too: a 12" single, in practice
const RE_SMALL = /\b(single|ep|cd[sm5]|cdep|mcd|vls|maxi)\b|\be\.p\b|(^|[^\dx])(7|10|12) ?("|''|\u201d|\u2033|-?inch)|[\s-]vinyl\s*$/i;
// "Disc Two", "(CD 2 of 2)", "CD1 Name of the disc", "Bonus CD". "CD2 Mixed by Someone" stays: that name tells compilations apart
const RE_DISC_ANY = /[\s\-,:;.|\/(\[]+((cd|dis[ck]|dvd)\s*[-#]?\s*(\d+(?!\/\d\d)|one|two|three|four|i{1,3}|iv|[ab])|((us|uk|eu)\s+)?bonus[ -]*(cd|dis[ck]|dvd))\b(?!.*\b(mixed|compiled)\b.*\bby\b).*$/i;
const RE_VA_FIRST = /^\W*(VA|Va|va|V\.A\.?|[Vv]arious([ _][Aa]rtists?)?)\s*[-_:\u2013](\s+|(?![a-z]))(?=\S)/; // not the French "Va-t-il"
const RE_CATALOG_TAIL = /(\s*[-|]\s*|\s+)(?!VOL|PART|DISC)[A-Z]{3,}\d{2,}[A-Z]{0,4}$/;
// "Title 1993-012345678905 Compilation": the barcode, the year in front of it and the release words after it
const RE_BARCODE_TAIL = /(?:\s+(?:19|20)\d\d(?=-))?[\s,-]+\d(?:[ -]?\d){11,12}(?!\d)(.*)$/;
const RE_EDITION_TAIL = new RegExp('(?:\\s*[:.,-]\\s*(?!\\d)|\\s+)(?!(?:and|&)\\s)(?:' + EDITION + '\\s+)+' + EDITION_END + '\\W*$', 'i');

// Takes everything off a title that only describes the release: "VA - Title", "Artist - Title", "Title (single)", "Title Vinyl", "Title Disc Two".
// small: it says single or EP, so the album of the same name is not a match. va: it says compilation.
function shortTitle(title, artist) {
    let t = cleanTitle(title), va = false, prev;
    const cut = (re, ok) => {
        const m = t.match(re), rest = m && t.replace(re, '').replace(/[\s\-:,|]+$/, '');
        if (rest && !/^(the|an?|cd)$/i.test(rest) && (!ok || ok(m[1] || '', rest, m[0]))) t = rest;
    };
    do {
        prev = t;
        cut(/ at discogs$/i);
        t = t.replace(RE_VA_FIRST, () => { va = true; return ''; });
        const m = t.match(/^(.+?)(?:\s+[-\u2013]|:)\s+(\S.*)$/);
        if (m && artist && same(norm(m[1]), norm(artist))) t = m[2];
        cut(RE_DISC_ANY, (x, rest, all) => !/^(19|20)\d\d$/.test(rest) && !(isVarious(artist) && /\d\s+[a-z]{3}/i.test(all))); // not "1991 CD1 Album Name"
        cut(/\s*[(\[{]([^()\[\]{}]*)[)\]}]\s*$/, inner => RE_RELEASE_WORDS.test(inner));
        cut(/\s*[(\[]([^()\[\]]*)$/, inner => RE_RELEASE_WORDS.test(inner) || isJunk(inner) || /^[A-Z]{2,}\d*$/.test(inner)); // cut off by an old tag format
        cut(/\s*[(\[]([^()\[\]]*)[)\]]\s*$/, inner => barcode(inner) || RE_NUMBER_WORD.test(inner) && !RE_KEEP_WORD.test(inner)); // "[Some Label, 012345678905]", "(abccd4)"
        cut(RE_BARCODE_TAIL, (after, rest, all) => barcode(all) && (!after.trim() || RE_RELEASE_WORDS.test(after)));
        cut(RE_RELEASE_TAIL);
        cut(/(?:[\s(\[]+incl|\s*[(\[]\s*inc(?:luding)?)(?:\.\s*|\s+)[^()\[\]]*[)\]]?$/i);
        cut(/\s*[(\[]\s*(?:feat|ft|featuring)\b[^()\[\]]*[)\]]?\s*$/i);
        cut(RE_WEB_TAIL);
        cut(RE_CATALOG_TAIL, (sep, rest) => /[a-z]/.test(rest) && !same(norm(rest), norm(artist)));
        cut(RE_EDITION_TAIL, (x, rest) => !/\b(the|an?|of|and|for|with|from|in|on)$/i.test(rest));
        t = cleanTitle(t);
    } while (t !== prev);
    return { title, text: t, small: RE_SMALL.test(title) && !RE_SMALL.test(t), va };
}

function isShortened(s) { return s.small || s.text !== cleanTitle(s.title); }

const RE_ARTISTS = /\s*[,;+\/]\s*|\s+(?:&|and|vs\.?|feat\.?|ft\.?|featuring|pres\.?|presents|with|x)\s+/i; // between two artists
const RE_GUEST = /\s*[,;\/]\s*|\s+(?:vs\.?|feat\.?|ft\.?|featuring|pres\.?|presents|with)\s+/i; // keeps "Artist A & Artist B" together
const firstArtist = a => a.split(RE_ARTISTS)[0];
// True if the two tags have an artist in common
function shareArtist(a, b) {
    const names = s => s.split(RE_ARTISTS).map(norm).filter(Boolean), others = names(b);
    return names(a).some(x => others.some(y => same(x, y)));
}

// The label's catalogue number: "Album Name (ABCD 012)", "Album Name-ABCD012 Vinyl"
const RE_NUMBER_BRACKET = /[(\[]\s*((?=[^)\]]*[A-Z]{2})(?=[^)\]]*\d\d)[A-Z\d][A-Z\d .-]{3,15})\s*(?:[)\]]|$)/;
// One word in capitals or not, with two digits or "cd4": "abccd4", "Abcd012CD". Clear enough to take it off the title
const RE_NUMBER_WORD = /^\s*(?=\S{5})[a-z]{2,}([.-]?\d{2,}|cd\d)[a-z\d-]*\s*$/i;
// Any such word, also "(AB1)" or "(01234 56789 2)". It stays in the title and is only looked up on Discogs
const RE_NUMBER_ANY = /[(\[]\s*([a-z]{2,}[.-]?\d+[a-z\d-]*|(?!(?:19|20)\d\d\D|\d\d\D\d\d\D)\d[\d .-]{5,}\d)\s*[)\]]/i;
const RE_NUMBER_BARE = /(?:[-|]\s*|\s)((?!VOL|PART|DISC)[A-Z]{3,}\d{2,}[A-Z]{0,4})(?![A-Za-z\d])/;
// Right after a year it can look like anything: "Album Name 1990-AB123 Single". "1992-2012" and "2007-08-11" are dates
const RE_NUMBER_YEAR = /\s(?:19|20)\d\d-(?!(?:(?:19|20)\d\d|\d\d-\d\d)(?:\s|$))((?=\S*\d\d)[A-Z\d][A-Z\d.\/-]{3,})(?=\s|$)/;
function catalogNumber(title) {
    const m = title.match(RE_NUMBER_YEAR) || title.match(RE_NUMBER_BRACKET) || title.match(RE_NUMBER_ANY) || title.match(RE_NUMBER_BARE), n = m ? m[1].trim() : '';
    return /^(cds?|dvd|disc|disk|vol|part|pt|mp3?|vbr|cbr)[ .-]?\d+$/i.test(n) ? '' : n;
}

// The barcode of a release, also with spaces or dashes: "Album Name 1993-012345678905", "Album Name (0123 4 56789 0 5)"
function barcode(title) {
    const m = title.match(/(?:^|\D)(?!(?:19|20)\d\d[ -])(\d(?:[ -]?\d){11,12})(?!\d)/);
    return m && /\d{5}/.test(m[1]) ? m[1].replace(/\D/g, '') : ''; // "93 94 95 96 97 98" is not a barcode
}

// score() for a title that shortTitle() changed. A single or an EP never takes a full album (big)
function scoreShort(want, artist, it, va) {
    const sameFull = same(simplify(want.title), simplify(it.album));
    if (want.small && it.big && !sameFull) return 0;
    const got = sameFull ? want.text : shortTitle(it.album, it.artist).text;
    const s = score(artist, want.text, it.artist, got, va);
    if (s) return s + (sameFull && s >= EXACT_SCORE ? 1 : 0);
    const first = !va && (same(norm(firstArtist(artist)), norm(it.artist)) || same(norm(artist), norm(firstArtist(it.artist))));
    return first && same(norm(want.text), norm(got)) ? MIN_SCORE : 0;
}

// 0 = reject. Album and artist each give 2 if they match, 1 if one contains the other.
function score(wantArtist, wantAlbum, gotArtist, gotAlbum, va) {
    const b1 = norm(wantAlbum), b2 = norm(gotAlbum), [r1, r2] = [b1, b2].map(b => b.replace(/\b(?:remix(?:es|ed)?|rmx(?:es)?)\b/g, '').trim());
    let s;
    if (same(b1, b2)) s = 2;
    else if (contains(r1, r2) && (r1 === b1) === (r2 === b2) && numbers(b1) === numbers(b2)) s = 1;
    else return 0;

    if (va) return s < 2 ? 0 : isVarious(gotArtist) ? EXACT_SCORE : MIN_SCORE; // compilations need the exact title
    const a1 = norm(wantArtist), a2 = norm(gotArtist);
    if (same(a1, a2)) return s + 2;
    if (contains(a1, a2)) return s + 1;
    return 0;
}

// Best result with its score, or null.
// onlyVarious: accept only compilations (used when the track has no Album Artist tag)
// want: result of shortTitle(), if it changed the title
function pickBest(items, artist, album, va, onlyVarious, want) {
    let best = null, bestScore = 0;
    for (const it of items) {
        if (!it.url) continue;
        if (onlyVarious && !isVarious(it.artist)) continue;
        const rate = f => want ? scoreShort(Object.assign({}, want, { title: f(want.title), text: f(want.text) }), f(artist), Object.assign({}, it, { artist: f(it.artist), album: f(it.album) }), va)
            : score(f(artist), f(album), f(it.artist), f(it.album), va);
        const s = Math.max(rate(x => x), rate(spellOut));
        if (s > bestScore) { best = it; bestScore = s; }
    }
    return bestScore >= MIN_SCORE ? Object.assign({ score: bestScore }, best) : null;
}

// ---------- web ----------
function redact(url) { return url.replace(/token=[^&]+/i, 'token=***'); }

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

// Resolves to { status, json }. Status 0 = no usable answer.
function httpGet(url) {
    return new Promise(resolve => {
        let xhr;
        try {
            xhr = new ActiveXObject('Msxml2.ServerXMLHTTP.6.0');
            xhr.open('GET', url.replace(/%60|%C2%B4|%E2%80%9[89]/g, "'"), true); // Discogs finds nothing for "Don`t"
            xhr.setRequestHeader('User-Agent', UA);
            xhr.send();
        } catch (e) { log('request failed: ' + e.message); resolve({ status: 0, json: null }); return; }

        const t0 = Date.now();
        const timer = setInterval(() => {
            let state;
            try { state = xhr.readyState; } catch (e) { state = -1; }
            if (state !== 4 && Date.now() - t0 < HTTP_TIMEOUT_MS) return;
            clearInterval(timer);
            if (state !== 4) { try { xhr.abort(); } catch (e) { } log('timeout: ' + redact(url)); resolve({ status: 0, json: null }); return; }
            try {
                if (xhr.status !== 200) { resolve({ status: xhr.status, json: null }); return; }
                resolve({ status: 200, json: JSON.parse(xhr.responseText) });
            } catch (e) { log('bad response: ' + e.message); resolve({ status: 0, json: null }); }
        }, 100);
    });
}

let netErrors = 0; // searches that got no answer; such an album must not be remembered as "not found"
let busy = 0;      // answers "I'm busy" (5xx), usually over in a moment
let refused = 0;   // iTunes: too many requests. The search goes on, but the album must not be remembered as "not found" either
let failedPictures = 0; // the album exists, but its picture could not be loaded
const breaks = new Map(); // website -> until when no album asks it, because it got too many requests or its picture could not be loaded

// Every website says "too many requests" in its own way: Discogs with 429, iTunes with 403, MusicBrainz with 503, Deezer with a message in a normal answer
function tooMany(url, r) {
    return r.status === 429 || r.status === 403 && url.includes('//itunes.') || r.status === 503 && url.includes('//musicbrainz.') || /quota/i.test(r.json && r.json.error && r.json.error.message);
}

function giveBreak(site, why) {
    log(why + ', ' + WEBSITES[site][0] + ' gets a break of 30 seconds');
    breaks.set(site, Date.now() + BREAK_MS);
}

// JSON or null. After any failure the next website is asked at once
async function httpGetJson(url) {
    const site = /itunes|deezer|discogs|musicbrainz/.exec(url)[0], r = Date.now() < breaks.get(site) ? null : await httpGet(url), limit = !r || tooMany(url, r);
    if (r && limit) giveBreak(site, 'too many requests');
    if (limit) { if (url.includes('//itunes.')) refused++; else netErrors++; return null; }
    if (r.json) return r.json;
    if (r.status) log('HTTP ' + r.status + ': ' + redact(url));
    if (!r.status || r.status >= 500) netErrors++;
    if (r.status >= 500) busy++;
    return null;
}

// The playing track as [artist, title], without "04 ", "B1-" or "Artist - " in front of the title. Some compilations have "Various Artists" as the artist and "Artist / Title" as the title
function trackOf(h) { return splitTrack(tf('[%artist%]', h), tf('[%title%]', h)); }
function splitTrack(by, tag) {
    const [artist, name] = [by, tag].map(x => x.replace(/_+/g, ' ').trim()), all = name.replace(/^\W*(?:[a-d]\d{1,2}|0\d|\d{1,2}(?=\s*[-._)]\s))[-._)\s]+(?=\D)/i, '');
    const title = artist && all.toLowerCase().startsWith(artist.toLowerCase() + ' - ') ? all.slice(artist.length + 3) : all, both = isVarious(artist) && /^(.+?) [\/-] (.+)$/.exec(title);
    return both ? [both[1], both[2]] : [isVarious(artist) ? '' : artist, title];
}
function withoutBrackets(title) { return title.replace(/\s*[(\[].*$|\s+(?:feat|ft|featuring)\b.*$|\s+[-\u2013]\s[^-]*\b(?:mix|remix|edit|version|dub)$/i, '') || title; }
const wholeWords = name => name.length === 30 ? name.replace(/\s+\S*$/, '') : name; // old MP3 tags hold only 30 characters, so the last word can be cut off
const RE_NO_NAME = /^(?:(?:track|untitled|unknown|intro|outro|part|side)\b.*|.{0,2}|[\d ]*)$/; // after norm(): names that many tracks have
const RE_MIX_WORDS = /\b(?:original|extended|(?:re)?mix(?:ed|es)?|rmx|version|edit|dub|vocal|radio|club|instrumental|album|single|short|long|full|main|inch|from|the|and|feat|with|for|by|vs|part|live)\b/g;

// The name in the last bracket of "Track (Some Name Remix)", without the words that say nothing
function remixer(title) { return norm((/[(\[]([^()[\]]*)[)\]]?\s*$/.exec(title) || ['', ''])[1]).replace(RE_MIX_WORDS, ' ').split(' ').filter(w => w.length > 2); }
function sameRemixer(a, b) { return remixer(a).some(x => remixer(b).some(y => x === y || almost(x, y))); }

// "Title Some Remix" is "Title (Some Remix)", and "01 Title" or "A1 - Title" is "Title". A title that is cut off can be longer there
function sameTrack(mine, there) {
    const text = s => norm(s).replace(/^[a-d]?\d\d? (?=\D)/, '').replace(/\brmx\b/g, 'remix');
    return same(text(mine), text(there)) || same(text(withoutBrackets(mine)), text(withoutBrackets(there))) || /^.{28,30}$/.test(mine.trim()) && norm(there).startsWith(norm(mine));
}

// Many compilations have the same title, and so do albums by a single artist. So the playing track must be on the release: its artist or its title.
// track: from trackOf(), or null for a normal album. trackList: gets [artists, titles] of the release
async function ifOnRelease(hit, track, trackList) {
    if (!hit || !track) return hit;
    const [artist, title, rule] = track;
    const mine = [artist].concat(artist.split(RE_GUEST), artist.split(RE_ARTISTS)).map(norm);
    if (!rule && (' ' + norm(hit.album) + ' ').includes(' ' + mine[0] + ' ')) return hit; // the series name as the artist
    const [artists, titles] = await trackList(Number(hit.id));
    const byArtist = artists.filter(Boolean).map(norm).some(n => mine.some(a => same(a, n) || contains(a, n) || almost(a, n)));
    const byTitle = titles.filter(Boolean).some(x => sameTrack(title, x));
    if (rule === 'both' ? byArtist && byTitle : byTitle || !rule && byArtist) return hit;
    log('the playing track is not on "' + hit.artist + ' - ' + hit.album + '"');
    return null;
}

async function searchDeezer(artist, album, va, onlyVarious, want, track) {
    const q = s => s.replace(/"/g, '');
    const queries = va
        ? ['album:"' + q(album) + '"', album]
        : ['artist:"' + q(artist) + '" album:"' + q(album) + '"', artist.split(RE_ARTISTS).join(' ') + ' ' + album];
    let backup = null;
    for (const query of queries) {
        const j = await httpGetJson('https://api.deezer.com/search/album?limit=15&q=' + encodeURIComponent(query));
        const data = j && Array.isArray(j.data) ? j.data : [];
        const best = pickBest(data.map(x => ({
            artist: (x.artist && x.artist.name) || '',
            album: x.title || '',
            url: x.cover_xl || x.cover_big || '',
            big: x.nb_tracks >= BIG_RELEASE,
            id: x.id,
        })), artist, album, va, onlyVarious, want);
        if (best && best.score >= EXACT_SCORE) return ifOnRelease(best, track, deezerTracks);
        backup = backup || best;
    }
    return ifOnRelease(backup, track, deezerTracks);
}

async function deezerTracks(id) {
    const j = await httpGetJson('https://api.deezer.com/album/' + id + '/tracks?limit=200');
    const all = j && j.data || [];
    return [all.map(t => t.artist && t.artist.name), all.map(t => t.title)];
}

function itunesCountry() { return encodeURIComponent((props.itunesCountry || 'US').toString().trim().slice(0, 2) || 'US'); }

async function searchItunes(artist, album, va, onlyVarious, want, track) {
    const term = va ? album : artist + ' ' + album;
    const j = await httpGetJson('https://itunes.apple.com/search?media=music&entity=album&limit=50&country=' +
        itunesCountry() + '&term=' + encodeURIComponent(term));
    return ifOnRelease(pickBest(itunesItems(j), artist, album, va, onlyVarious, want), track, itunesTracks);
}

function itunesItems(j) {
    return (j && Array.isArray(j.results) ? j.results : []).map(x => ({
        artist: x.artistName || '',
        album: x.collectionName || '',
        url: (x.artworkUrl100 || '').replace(/\/\d+x\d+bb\.(jpg|png)$/i, '/1200x1200bb.jpg'),
        big: x.trackCount >= BIG_RELEASE,
        id: x.collectionId,
    }));
}

async function itunesTracks(id) {
    const j = await httpGetJson('https://itunes.apple.com/lookup?entity=song&limit=200&country=' + itunesCountry() + '&id=' + id);
    const all = j && j.results || [];
    return [all.map(t => t.artistName), all.map(t => t.trackName)];
}

function discogsToken() { return (props.discogsToken || '').toString().trim(); }

// Discogs puts the size in the picture address (/h:600/w:437/). DVDs, cassettes and photos of CD cases are often not square
function isSquare(url) {
    const m = /\/h:(\d+)\/w:(\d+)\//.exec(url);
    return !m || Math.abs(m[1] - m[2]) <= 0.15 * Math.max(m[1], m[2]);
}

// Of equally good matches the first one is taken. So normal copies go before promos, which often have a plain sleeve,
// and square pictures before others
async function discogsItems(query) {
    const token = discogsToken();
    if (!token) return [];
    query = query.replace(/&track=.*/, t => t.replace(/'|%60|%C2%B4|%E2%80%9[89]/g, '')); // in the names of tracks Discogs finds "I've" only as "Ive"
    const j = await httpGetJson('https://api.discogs.com/database/search?type=release&' + query + '&token=' + encodeURIComponent(token));
    const data = j && Array.isArray(j.results) ? j.results : [];
    return data.map(x => {
        const t = x.title || '', i = t.indexOf(' - '); // Discogs titles are "Artist - Album"
        const is = re => (x.format || []).some(f => re.test(f));
        const kind = is(/^(ep|single|maxi-single)$/i) ? 'small' : is(/^(album|lp|compilation)$/i) ? 'big' : '';
        const img = x.cover_image || '';
        return {
            artist: i > 0 ? t.slice(0, i).replace(/\*/g, '').replace(/\s*\(\d+\)/g, '') : '', // "Band Name (2)" -> "Band Name"
            album: i > 0 ? t.slice(i + 3) : t,
            url: /\.(jpe?g|png)$/i.test(img) && !is(/^(betacam|u-?matic)/i) ? img : '', // skips the spacer.gif placeholder and promo video tapes
            kind, big: kind !== 'small', numbers: x.catno || '', id: x.id,
            promo: is(/^(promo|test pressing|white label|unofficial release)$/i),
            square: isSquare(img),
        };
    }).sort((a, b) => a.promo - b.promo || b.square - a.square);
}

async function searchDiscogs(artist, album, va, onlyVarious, want, track) {
    const search = async more => pickDiscogs(await discogsItems('per_page=' + (want && want.small ? 100 : 25) + '&release_title=' + encodeURIComponent(album) +
        (va ? '' : '&artist=' + encodeURIComponent(artist)) + more), artist, album, va, onlyVarious, want);
    const hit = await search('');
    if (!hit || !track) return hit;
    // Discogs can also look for the album and the playing track together. That finds the right one of several with the same title
    const both = track[1] && await search('&track=' + encodeURIComponent(withoutBrackets(track[1])));
    return both && !track[2] ? both : ifOnRelease(both || hit, track, discogsTracks); // the words can be in different tracks, so if the title says nothing, the list is read
}

// True if a bracket in the title holds one of these catalogue numbers: "Album Name (ABC 12, 345 678-9)", "Album Name [Some Label abc4]"
function hasNumber(title, numbers) {
    const bare = s => s.toLowerCase().replace(/[^a-z\d]/g, ''), brackets = title.match(/[(\[][^)\]]*\d[^)\]]*/g) || [];
    const mine = brackets.join().split(',').map(bare);
    return numbers.split(',').map(bare).some(n => n.length > 2 && /\d{5}|[a-z].*\d|\d.*[a-z]/.test(n) && mine.some(m => m.endsWith(n)));
}

// The artist field of Discogs misses "Artist A & Artist B" and names spelled differently on the release, and "Volume 1" misses "Volume One".
// So this searches all its text, with the plain number and without it. The names are compared as strictly as before
async function searchDiscogsText(artist, album, va, onlyVarious, want, track, texts) {
    const text = f => album.replace(RE_COUNTED_TEXT, (m, word, n) => toNumber(n) ? ' ' + f(toNumber(n)) + ' ' : m).replace(/\s+/g, ' ').trim() || album;
    let series = null;
    for (const t of new Set(va ? [text(n => n), text(n => '')] : [text(n => '')])) {
        const items = await discogsItems('per_page=100&q=' + encodeURIComponent((va ? '' : artist.split(RE_ARTISTS).join(' ') + ' ') + t));
        texts.push(...items);
        const hit = pickDiscogs(items, artist, album, va, va, want);
        if (hit && hit.score >= EXACT_SCORE) return ifOnRelease(hit, track, discogsTracks);
        // Discogs also searches the catalogue numbers. If the number in the title is right, the titles may differ
        const own = items.find(x => x.url && hasNumber(album, x.numbers) && (va ? contains(norm(album), norm(x.album)) : shareArtist(x.artist, artist)));
        if (own) return own;
        series = series || va && pickSeries(items, album);
        if (series) break;
    }
    return ifOnRelease(series, track, discogsTracks);
}

async function discogsTracks(id) { // the third value is the number of tracks
    const r = await httpGetJson('https://api.discogs.com/releases/' + id + '?token=' + encodeURIComponent(discogsToken()));
    let count = 0;
    const names = [], titles = [], add = t => {
        if (t.type_ === 'track') count++;
        titles.push(...(t.title || '').split(' = ')); // two languages
        for (const a of (t.artists || []).concat(t.extraartists || [])) names.push(a.name, a.anv);
        (t.sub_tracks || []).forEach(add);
    };
    [{ artists: r && r.artists }].concat(r && r.tracklist || []).forEach(add); // the usual name of the artist too, not only "Some Nam*"
    return [names.filter(n => n && !isVarious(n)).map(n => n.replace(/\s*\(\d+\)$/, '').replace(/^(.*), The$/, '$1')), titles, count]; // "Name (2)", "Name, The"
}

// Discogs can have more words in front: "Magazine Name Series Name Vol. 5" for "Series Name Vol. 5".
// This needs a number and at least three words, and all releases found must have the same words in front
function pickSeries(items, album) {
    const want = ' ' + norm(album) + ' ', n = numbers(want);
    if (!n || want.trim().split(' ').length < 4) return null;
    const name = x => ' ' + norm(x.album) + ' ', front = x => name(x).split(want)[0];
    const hits = items.filter(x => x.url && isVarious(x.artist) && name(x).includes(want) && numbers(name(x)) === n);
    if (!hits.length || hits.some(x => front(x) !== front(hits[0]))) return null;
    return Object.assign({ score: MIN_SCORE, series: true }, hits.find(x => name(x).endsWith(want)) || hits[0]);
}

function pickDiscogs(items, artist, album, va, onlyVarious, want) {
    if (want && !want.small) items.sort((a, b) => (b.kind === 'big') - (a.kind === 'big')); // the album before a single with the same name
    const best = pickBest(items, artist, album, va, onlyVarious, want);
    if (best || !want || !want.small) return best;
    // A single or an EP: a release without a label counts only if there is no album of that name
    const again = k => pickBest(items.filter(x => x.kind === k).map(x => Object.assign({}, x, { big: false, url: k ? 'x' : x.url })), artist, album, va, onlyVarious, want);
    const big = again('big');
    return big && big.score >= EXACT_SCORE ? null : again('');
}

// A catalogue number belongs to one release. Other labels can use the same number, so the artist must match too, or the playing track must be on it
async function searchDiscogsNumber(artist, number, track) {
    const bare = s => s.toLowerCase().replace(/[^a-z\d]/g, '');
    const find = async more => (await discogsItems('per_page=100&catno=' + encodeURIComponent(number) + more)).filter(x => x.url && x.numbers.split(',').some(n => bare(n) === bare(number)));
    const items = await find(''), own = !isVarious(artist) && items.find(x => shareArtist(x.artist, artist));
    if (own || !items.length || !track || !track[1]) return own || null;
    return ifOnRelease(items.length > 2 ? (await find('&track=' + encodeURIComponent(withoutBrackets(track[1]))))[0] : items[0], [track[0], track[1], 'both'], discogsTracks);
}

// A barcode belongs to one release, so this is safer than any title. The artist or the title must match too, in case the tag is wrong
async function searchBarcode(artist, album, code) {
    const title = a => norm(shortTitle(a, artist).text);
    const pick = items => items.find(x => x.url && (shareArtist(x.artist, artist) || isVarious(x.artist) && isVarious(artist) || same(title(x.album), title(album))));
    const onItunes = props.itunes && pick(itunesItems(await httpGetJson('https://itunes.apple.com/lookup?country=' + itunesCountry() + '&upc=' + code)));
    if (onItunes) return ['iTunes', onItunes];
    const onDiscogs = props.discogs && pick(await discogsItems('per_page=100&barcode=' + code));
    return onDiscogs ? ['Discogs', onDiscogs] : null;
}

// MusicBrainz allows one request per second
let mbNext = 0;
async function mbGetJson(path) {
    const now = Date.now(), at = Math.max(now, mbNext);
    mbNext = at + 1100;
    if (at > now) await sleep(at - now);
    return httpGetJson('https://musicbrainz.org/ws/2/' + path);
}

// Finds the album on MusicBrainz; the picture comes from the Cover Art Archive
async function searchMusicBrainz(artist, album, va, onlyVarious, want) {
    const q = s => '"' + s.replace(/["\\]/g, ' ') + '"';
    const j = await mbGetJson('release-group?fmt=json&limit=15&query=' + encodeURIComponent(
        'artist:' + q(va ? 'Various Artists' : artist) + ' AND releasegroup:' + q(album)));
    const groups = j && Array.isArray(j['release-groups']) ? j['release-groups'] : [];
    // the album before a single or a live album of the same name
    const rank = g => (g['primary-type'] === 'Album' ? 0 : g['primary-type'] === 'EP' ? 2 : 4) + ((g['secondary-types'] || []).length ? 1 : 0);
    let items = groups.slice().sort((a, b) => rank(a) - rank(b)).map(g => ({
        artist: (g['artist-credit'] || []).map(c => (c.name || '') + (c.joinphrase || '')).join(''),
        album: g.title || '',
        url: /^[0-9a-f-]{36}$/.test(g.id) ? 'https://coverartarchive.org/release-group/' + g.id + '/front-1200' : '',
        id: g.id,
        big: g['primary-type'] === 'Album',
    }));
    for (let i = 0; i < 2; i++) {
        const best = pickBest(items, artist, album, va, onlyVarious, want);
        if (!best) return null;
        const r = await mbGetJson('release?fmt=json&limit=100&release-group=' + best.id);
        const releases = r && Array.isArray(r.releases) ? r.releases : [];
        if (releases.some(x => x['cover-art-archive'] && x['cover-art-archive'].front)) return best;
        items = items.filter(x => x.id !== best.id); // no picture there
    }
    return null;
}

// name, search function, number in the menu (+ 100: move up, + 200: move down)
const WEBSITES = {
    itunes: ['iTunes', searchItunes, 11],
    deezer: ['Deezer', searchDeezer, 10],
    discogs: ['Discogs', searchDiscogs, 12],
    musicbrainz: ['MusicBrainz', searchMusicBrainz, 14],
};
const isOn = k => props[k] && (k !== 'discogs' || !!discogsToken());

// The order in the settings. Unknown names are ignored, missing websites come last
function sourceOrder() {
    const known = Object.keys(WEBSITES);
    const typed = (props.sourceOrder || '').toString().toLowerCase().split(/[^a-z]+/).filter(k => known.includes(k));
    return [...new Set(typed.concat(known))];
}
const TRACK_LISTS = { iTunes: itunesTracks, Deezer: deezerTracks, Discogs: discogsTracks };
function enabledSources() { return sourceOrder().filter(isOn).map(k => WEBSITES[k]); }

// If nothing is found, the release can have another title there. All forms to compare: "Title (Mixed by Someone)", "Title (Vinyl, 33 RPM)",
// "Someone - Title", "Box CD 3 - Title", "Title Vol. 1"
const RE_MIXED_BY = /[\s(\[,:-]+(?:(?:un)?mixed|compiled|selected)(?:\s*(?:&|and|,|\/)\s*(?:mixed|compiled|selected))?\s+by\s+.*$/i;
function otherTitles(artist, title, tag) {
    let part = ''; // "Title (Part 2)" without the bracket is still part 2
    const plain = shortTitle(title.replace(RE_MIXED_BY, ''), artist).text;
    const short = looseTitle(plain.replace(/\s*[(\[][^)\]]*(?:[)\]]|$)/g, m => { part += ' ' + (m.match(RE_COUNTED_TEXT) || ''); return ''; }));
    const last = short.split(/\s+(?:[-\u2013]|pres(?:\.|ents)?)\s+|:\s+/i).filter(x => !same(norm(x), norm(artist))).pop() || short;
    const disc = /\b(?:cd|dis[ck]) ?\d+[\s:-]+([^\W\d][^()\[\]]{4,})/i.exec(tag.replace(RE_MIXED_BY, '')) || [];
    const all = [title, plain, short, last, disc[1]].map((album, i) => ({ album, numbered: album + (i > 1 ? part : ''), whole: i > 2 && album !== short, cut: i < 3 && /^.{28,30}$/.test(tag) })); // whole: a part of the title must be the whole title there
    for (const [t, numbered] of [[plain, plain], [short, short + part]]) all.push({ album: t.replace(RE_COUNTED_TEXT, ' ').replace(/\s+(?:vol|volume|part|pt)\W*$/i, '').trim(), numbered }); // the volume can be written in another way there, so only its number is compared
    return [all.filter(x => norm(x.album || '').length > 1), last.replace(RE_COUNTED_TEXT, ' ').trim().replace(/\s\d{1,2}$/, '')];
}

// True if only one or two letters differ
function almost(a, b, left) {
    const [x, y] = [a, b].map(t => t.replace(/ /g, ''));
    if (left === undefined) return x.length > 4 && almost(x, y, x.length < 10 ? 1 : 2);
    let i = 0;
    while (i < x.length && x[i] === y[i]) i++;
    const [p, q] = [x.slice(i), y.slice(i)], swap = p[0] === q[1] && p[1] === q[0] ? 2 : 1; // "Fasle" for "False" is one mistake
    return p === q || left > 0 && [[swap, swap], [1, 0], [0, 1]].some(([m, n]) => almost(p.slice(m), q.slice(n), left - 1));
}
const RE_ANY_NUMBER = new RegExp('\\d+|\\b(?:[ivx]+|[b-mo-tw-z]|' + COUNT.join('|') + ')\\b', 'g'); // also "Title V", "Title Nine" and "Side B"

// Does the release have this title? 2 = the same, between 1 and 2 = similar (the nearer, the higher), 1 = with typing mistakes, 0 = no
function titleFits(x, { album, numbered, whole, cut }) {
    // "Title XI" is "Title 11", and a first volume often has no number. A title without a number can be any volume: the playing track decides
    const digits = t => t.replace(/\b(?=[ivx]{2})x{0,3}(?:ix|iv|v?i{0,3})\b/g, n => toNumber(n)), number = t => numbers(t).replace(/^1$/, '');
    const [want, mine, got, there] = [album, numbered, shortTitle(x.album, x.artist).text, x.album].map(t => digits(norm(t)));
    if (same(got, want) && number(there) === number(mine)) return 2;
    // "Remixes" alone is part of too many titles
    const general = t => t.replace(RE_SAYS_NOTHING, '').length < 3 || RE_LABEL.test(t), near = 1 + 1 / (2 + Math.abs(got.length - want.length));
    if ([looseTitle(x.album), got.replace(/ \d+$/, '')].some(t => same(digits(norm(t)), want)) && number(there) === number(mine)) return 1.9; // "Some Title II" for "Some Title Pt. 2", "Some Film Soundtrack", "Some Film (Music From The Motion Picture)"
    if (cut && !general(want) && got.startsWith(want) && (!numbers(mine) || number(there) === number(mine))) return near; // old MP3 tags hold 30 characters
    if (same(got, want) && numbers(mine) && !numbers(there) && !general(want)) return near; // all volumes are just called "Title" there: the playing track decides
    if ([got, there].some(t => almost(t, want) && `${t.match(RE_ANY_NUMBER)}` === `${want.match(RE_ANY_NUMBER)}`) && number(there) === number(mine)) return 1; // "Millenium"
    return !whole && !general(want) && [got, digits(simplify(x.album))].some(t => contains(t, want) && !general(t) && !(t.length > want.length && same(want, norm(x.artist))) && (!numbers(mine) || number(t) === number(mine) || numbers(want) === numbers(mine) && (' ' + t).includes(' ' + want + ' '))) ? near : 0;
}

const RE_TAKE = /\b(?:live|unplugged|acoustic|instrumentals?)\b|@/i; // not the recordings of the normal album

// Which release has the playing track and one of these titles? Discogs is asked for the track by this artist, then for the track on a release
// with this title, whoever the artist is. Often the artist there is another one, or it's a compilation
async function searchDiscogsTrack(artist, s, track, texts) {
    const bare = withoutBrackets(track[1]), by = firstArtist(track[0] || (isVarious(artist) ? '' : artist)), [forms, ask] = otherTitles(artist, s.text, s.title), seen = [], named = forms.some(f => same(norm(f.album), norm(bare)));
    const version = t => /\b(?:live|remix(?:es|ed)?|rmx|mixes|demos?|unplugged|acoustic|instrumentals?|bootleg)\b/i.test(t), own = x => !isVarious(x.artist) && shareArtist(x.artist, artist + ', ' + track[0]);
    // With exactly this title the track is enough, whoever the artist is. But not if its name says nothing or is nearly the title ("Masters Of X" and "Master Of X"), and not for concerts
    const proof = !RE_NO_NAME.test(norm(bare)) && !RE_TAKE.test(s.title) && !forms.some(f => (norm(bare) + ' ').startsWith(norm(f.album) + ' ') || almost(norm(f.album), norm(bare)));
    const ownMix = norm(track[1]).startsWith(norm(s.title)) && !same(norm(s.title), norm(bare)); // the album itself is called "Track (Some Mix)" or "Track (Some M"
    const fitting = items => items.map(x => {
        const form = forms.find(f => titleFits(x, f) === 2) || forms.find(f => titleFits(x, f)), fit = form && titleFits(x, form), there = version(x.album);
        if (!form || fit < 1.5 && !own(x) && !norm(form.album).includes(' ') || fit === 1 && named) return null; // for somebody else's release one word of a longer title is not enough. "Title" and "Titles" can be a single and an album
        return { x, fit, sure: fit + (own(x) ? 2 : 0), needsMix: there !== version(s.text) || bare !== track[1] && titleFits(x, forms[0]) < 2 && (fit === 1 || there || ownMix || !numbers(norm(form.numbered)) !== !numbers(norm(x.album))) };
    }).filter(Boolean).sort((a, b) => (b.fit === 2) - (a.fit === 2) || b.sure - a.sure);
    const questions = [by && 'q=' + encodeURIComponent(by), norm(ask).length > 1 && 'release_title=' + encodeURIComponent(ask)].filter(Boolean);
    for (const q of questions) {
        const find = async name => {
            const items = await discogsItems('per_page=100&' + q + '&track=' + encodeURIComponent(name === track[1] ? wholeWords(name) : name)), more = items.filter(x => x.url && !(s.small && x.kind === 'big') && !seen.some(y => y.id === x.id));
            return [more, items.length];
        };
        const [items, count] = await find(bare), hits = fitting(items);
        // Is "Track (Some Mix)" on it? Asked if there are too many releases or if several fit. A must if only one title has a number or says "Live" or "Remixes", or for ownMix
        const mix = bare !== track[1] && (count > 99 || hits.length > 1 || hits.some(h => h.needsMix)) ? (await find(track[1]))[0] : [];
        const best = fitting(mix).concat(hits.filter(h => !h.needsMix && !mix.some(x => x.id === h.x.id)));
        for (const { x, sure } of best.slice(0, 3)) {
            const rare = norm(x.album).includes(' ') && norm(x.album).replace(RE_SAYS_NOTHING, '').length > 4; // two words that say something
            const rule = sure > 2 || sure === 2 && !named && by && q === questions[0] ? 'title' : sure === 2 && isVarious(artist) && !named ? '' : sure === 2 && proof && rare ? 'title' : 'both'; // a compilation with exactly this title: as in every search. A title track proves nothing
            // The words of the track can be spread over several tracks, so for a title that says nothing the list is read
            if (sure === 4 && norm(s.text).replace(RE_SAYS_NOTHING, '') || await ifOnRelease(x, [track[0], track[1], rule], discogsTracks)) return x;
        }
        // "Track (Some Remix)" can be "Track (Some Mix)" there, or its name is cut off or spelled differently. So the track lists are read
        for (const { x } of remixer(track[1]).length ? hits.filter(h => h.needsMix && !mix.some(x => x.id === h.x.id)).slice(0, 3) : []) {
            const [, titles] = await discogsTracks(Number(x.id));
            if (titles.some(t => same(norm(withoutBrackets(t)), norm(bare)) && sameRemixer(track[1], t)) && (own(x) || await ifOnRelease(x, [track[0], track[1], 'both'], discogsTracks))) return x;
        }
        seen.push(...items, ...mix);
    }
    // Discogs doesn't know the tracks of every release. If the text search has returned one with this title, its track list is read
    const others = fitting(texts.filter(x => x.url && !(s.small && x.kind === 'big') && !seen.some(y => y.id === x.id))).filter(h => !h.needsMix);
    for (const { x } of others.slice(0, 3)) if (await ifOnRelease(x, [track[0], track[1], own(x) ? 'title' : 'both'], discogsTracks)) return x;
    // Last of all: a part of the title ("Label presents: Title") is in a longer title there, but that isn't the single of the playing track
    const longer = seen.filter(x => version(x.album) === version(s.text) && !norm(x.album).startsWith(norm(bare)) && forms.some(f => f.whole && titleFits(x, { album: f.album, numbered: f.numbered })));
    for (const x of longer.slice(0, 3)) if (await ifOnRelease(x, [track[0], track[1], own(x) ? 'title' : 'both'], discogsTracks)) return x;
    return null;
}

const RE_RIPPED = /[(\[]\d+\D\d+\D\d+ \d+:\d\d:\d\d(?: [AP]M)?[)\]]\s*$/i; // "Unknown album (date and time)" by a CD ripper

// The last chance: nearly all tracks of the album on one release prove more than any title. Discogs is asked for the three longest names,
// and the best releases are compared with the whole list. tracks: from albumTracks()
async function searchDiscogsList(artist, album, tracks) {
    const names = new Map(), found = new Map(), mix = t => /mix\b|\b(?:rmx|edit|version|dub)\b/i.test(t) && remixer(t).length > 0;
    for (const [by, title] of tracks) {
        const who = firstArtist(by || (isVarious(artist) ? '' : artist)), bare = withoutBrackets(title), key = norm(bare);
        if (who && !RE_NO_NAME.test(key) && !names.has(key)) names.set(key, [title, 'per_page=100&q=' + encodeURIComponent(who) + '&track=' + encodeURIComponent(bare === title ? wholeWords(bare) : bare)]);
    }
    const size = new Set(tracks.map(t => t[1].toLowerCase())).size; // the album can be in the folder twice
    if (names.size < 4 || names.size > 100) return null; // a hundred: comparing takes too long, and it's no album
    for (const key of [...names.keys()].sort((a, b) => b.length - a.length).slice(0, 3)) {
        const items = await discogsItems(names.get(key)[1]); // the fewer releases have this name, the more it says
        for (const x of items) found.set(x.id, [x, (found.has(x.id) ? found.get(x.id)[1] : 0) + 1 / items.length]);
    }
    // A concert often has the songs of an album or of another concert, so there the title must fit too
    const take = RE_TAKE.test(album), words = norm(album).split(' '), near = x => norm(x.album).split(' ').filter(w => words.includes(w)).length;
    const fits = x => take === RE_TAKE.test(x.album) && (!take || norm(album).replace(RE_SAYS_NOTHING, '').length > 2 && contains(norm(album), norm(x.album)));
    for (const [x] of [...found.values()].filter(([x]) => x.url && fits(x)).sort((a, b) => b[1] - a[1] || near(b[0]) - near(a[0])).slice(0, 3)) {
        const [, titles, count] = await discogsTracks(Number(x.id)), remixes = /mix/i.test(x.album);
        // About as many tracks, or "Title CD2" is a part of it. Checked first: comparing the names with a release of 6000 tracks takes a second
        if (count < 0.6 * size || count > (RE_DISC_ANY.test(album) ? 4 * size : 1.5 * size + 1)) continue;
        // The same names can be other recordings: "Track (Live)" on a collection of B-sides, or the album of the remixes
        const isSame = (a, b) => sameTrack(a, b) && (take || RE_TAKE.test(a) === RE_TAKE.test(b)) && (sameRemixer(a, b) || !mix(a) && !(remixes && mix(b)));
        const on = [...names.values()].filter(([title]) => titles.some(t => isSame(title, t))).length;
        if (on >= 0.8 * names.size && (count <= 1.5 * size + 1 || on >= names.size - 1)) return [x, on + ' of ' + names.size];
    }
    return null;
}

// A barcode in the title is looked up first. Then the first exact match wins. A partial match is used only if no source has an exact one.
// If a picture can't be loaded, the search goes on. Returns true as soon as one was loaded.
// noAlbumArtistTag: %album artist% fell back to the track artist, so the album may be a compilation
// track: the playing track from trackOf(). It tells whether a compilation is the right one
// getTracks: returns all tracks of the album, only called if nothing else is found
// first: the search is repeated if a website is busy, so a title that is only similar has to wait
async function findCover(artist, album, noAlbumArtistTag, track, getTracks, load, first) {
    const va = isVarious(artist);
    const s = shortTitle(album, artist), want = isShortened(s) ? s : null;
    const number = !props.discogs ? '' : catalogNumber(album) || (/(?:^|[\s:|\/])([A-Z]{2,}[A-Z\d]*[ .-]?\d{2,}(?:-\d+)?[A-Z]{0,4})\W*$/.exec(s.text) || ['', ''])[1], code = barcode(album);
    album = want ? s.text : cleanTitle(album); // search for "Album Name", not "Album Name (2CD Deluxe) CD1"
    const sources = enabledSources();
    const passes = [[album, va, false]];
    if (!va && (noAlbumArtistTag || s.va)) passes.push([album, true, true]); // album title only, compilations only
    const short = looseTitle(album);
    if (short !== album) passes.push([short, va, false]);
    // Its title proves nothing if the track is named like the album, or if this can be a normal album. Then only the artist counts
    const playing = track, named = track && [album, short].some(t => same(norm(withoutBrackets(track[1])), norm(t)));
    const proof = playing && playing[1] && !named && (/[a-z]/.test(norm(album)) && !norm(album).replace(RE_SAYS_NOTHING, '') || RE_LABEL.test(norm(album))) ? [playing[0], playing[1], 'title'] : null;
    const errors = netErrors, busyBefore = busy, failedBefore = failedPictures;
    if (track && !va && proof) track = [track[0], track[1], 'both'];
    else if (track && (!va || named)) track = [track[0], ''];
    const use = async (name, hit, note) => {
        log(name + ': "' + hit.artist + ' - ' + hit.album + '" for "' + artist + ' - ' + album + '"' + note);
        const ok = await load(hit.url);
        if (!ok) { failedPictures++; giveBreak(name.toLowerCase(), 'picture not loaded'); }
        return ok;
    };
    const byList = async () => {
        const list = getTracks && props.discogs && discogsToken() && await searchDiscogsList(artist, s.title, getTracks());
        return !!list && use('Discogs', list[0], ' (track list, ' + list[1] + ')');
    };
    if (RE_RIPPED.test(s.title)) return byList(); // there is nothing else to search for
    const exact = code && await searchBarcode(artist, s.title, code);
    if (exact && await use(exact[0], exact[1], ' (barcode ' + code + ')')) return true;
    let backup = null;
    search: for (const [title, passVa, onlyVarious] of passes) {
        const shortened = title !== album;
        if (shortened && backup) break;
        for (const [name, fn] of sources) {
            const hit = await fn(artist, title, passVa, onlyVarious, want, passVa ? track : proof);
            if (!hit) continue;
            if (!shortened && hit.score >= EXACT_SCORE) {
                if (await use(name, hit, '')) return true;
                continue;
            }
            if (backup || TRACK_LISTS[name] && !passVa && !same(norm(shortTitle(hit.album, hit.artist).text), norm(album)) && playing && playing[1] && !await ifOnRelease(hit, [playing[0], playing[1], 'title'], TRACK_LISTS[name])) continue;
            backup = [name, hit];
            if (shortened) break search;
        }
    }
    // The catalogue number is safer than a title that is only similar
    const hit = number && await searchDiscogsNumber(artist, number, playing);
    if (hit && await use('Discogs', hit, ' (catalogue number ' + number + ')')) return true;
    const texts = []; // all releases that the text search returns
    if (props.discogs && discogsToken()) {
        for (const [, passVa, onlyVarious] of passes.filter(p => p[0] === album)) {
            const wide = await searchDiscogsText(artist, album, passVa, onlyVarious, want, passVa ? track : proof, texts);
            if (wide && !(wide.series && backup) && await use('Discogs', wide, wide.series ? ' (series)' : ' (text search)')) return true;
        }
    }
    // If the picture of the right title could not be loaded, a title that is only similar would be the wrong cover
    if (backup && failedPictures === failedBefore && !(first && busy > busyBefore) && await use(backup[0], backup[1], ' (closest match)')) return true;
    if (!playing || !playing[1] || netErrors !== errors || !props.discogs || !discogsToken()) return false;
    const other = await searchDiscogsTrack(artist, s, playing, texts);
    if (other && await use('Discogs', other, ' (title and track)')) return true;
    return netErrors === errors && byList();
}

// URL goes into a command line, so only plain https URLs are allowed
const SAFE_URL = /^https:\/\/[A-Za-z0-9.\-]+\/[A-Za-z0-9\-._~\/:@+,=?]*$/;

function download(url, key) {
    return new Promise(resolve => {
        if (!SAFE_URL.test(url)) { log('refusing unusual URL: ' + url); resolve(false); return; }
        const jpg = key + '.jpg', part = key + '.part', fail = key + '.fail';
        const jpgPath = cachePath(key), failPath = CACHE_DIR + '\\' + fail;
        // An old cover must go first ("Search web again"), or it would look like the finished download
        for (const p of [jpgPath, failPath]) {
            try { if (fso.FileExists(p)) fso.DeleteFile(p, true); }
            catch (e) { log('cannot delete ' + p + ': ' + e.message); }
        }

        const inner = 'cd /d "' + CACHE_DIR + '" && curl.exe -sSfL --connect-timeout 5 --speed-time 5 --speed-limit 1 --max-time 30 -A "' + UA + '" -o ' + part +
            ' "' + url + '" && move /y ' + part + ' ' + jpg + ' >nul || (del ' + part + ' 2>nul & type nul > ' + fail + ')';
        try { shell.Run('cmd /c "' + inner + '"', 0, false); }
        catch (e) { log('cannot start curl: ' + e.message); resolve(false); return; }

        const t0 = Date.now();
        const timer = setInterval(async () => {
            let done = fso.FileExists(jpgPath);
            const failed = fso.FileExists(failPath);
            if (!done && !failed && Date.now() - t0 < DOWNLOAD_TIMEOUT_MS) return;
            clearInterval(timer);
            if (failed) { try { fso.DeleteFile(failPath, true); } catch (e) { } log('download failed: ' + url); }
            else if (!done) log('download timed out: ' + url);
            else if (!await loadImage(jpgPath)) { // such as a login page
                done = false;
                log('not a picture: ' + url);
                try { fso.DeleteFile(jpgPath, true); } catch (e) { }
            }
            resolve(done);
        }, 200);
    });
}

// One lookup per album at a time, even if several tracks ask for it
function fetchToCache(artist, album, key, noAlbumArtistTag, track, getTracks) {
    if (inflight.has(key)) return inflight.get(key);
    const p = (async () => {
        const failures = () => netErrors + refused, busyBefore = busy, failedBefore = failedPictures, lost = () => failedPictures > failedBefore;
        const search = first => findCover(artist, album, noAlbumArtistTag, track, getTracks, url => download(url, key), first);
        let before = failures(), found = await search(true);
        if (!found && !lost() && busy > busyBefore) { // nobody else has the cover
            log('a website was busy, searching once more: ' + artist + ' - ' + album);
            await sleep(3000);
            before = failures();
            found = await search();
        }
        paused.delete(key);
        if ((found || lost()) && misses[key]) { delete misses[key]; saveMisses(); }
        if (found) return 'ok';
        if (lost() || failures() > before) { // not remembered as a miss
            log('search incomplete, will try again later: ' + artist + ' - ' + album);
            paused.set(key, Date.now());
            return lost() ? 'fail' : 'offline';
        }
        misses[key] = Date.now(); saveMisses(); log('not found: ' + artist + ' - ' + album);
        return 'miss';
    })();
    inflight.set(key, p);
    p.then(() => inflight.delete(key), () => inflight.delete(key));
    return p;
}

// ---------- images ----------
async function getLocalArt(h) {
    try {
        if (utils.GetAlbumArtAsyncV2) {
            const r = await utils.GetAlbumArtAsyncV2(window.ID, h, 0, false);
            return (r && r.image) || null;
        }
        return utils.GetAlbumArtV2(h, 0, false);
    } catch (e) { return null; }
}

async function loadImage(path) {
    try {
        if (gdi.LoadImageAsyncV2) return await gdi.LoadImageAsyncV2(window.ID, path);
        return gdi.Image(path);
    } catch (e) { return null; }
}

// All files of this folder that are in the media library. Nothing is read from the disk
function folderTracks(h, dir) { return fb.IsMetadbInMediaLibrary(h) && fb.GetQueryItems(fb.GetLibraryItems(), '"$directory_path(%path%)" IS "' + dir + '"'); }

// All tracks of the album as [artist, title]: the files in the same folder with the same album title
function albumTracks(h) {
    try {
        const start = Date.now(), album = tf('[%album%]', h), files = folderTracks(h, fso.GetParentFolderName(h.Path));
        const [albums, artists, titles] = ['[%album%]', '[%artist%]', '[%title%]'].map(x => files ? fb.TitleFormat(x).EvalWithMetadbs(files) : []);
        const tracks = titles.map((t, i) => splitTrack(artists[i], t)).filter((t, i) => albums[i].trim() === album);
        log('comparing the track list of the album: ' + tracks.length + ' tracks in the media library (' + (Date.now() - start) + ' ms)');
        return tracks;
    } catch (e) { log('cannot read the tracks of the album: ' + e.message); return []; }
}

// foobar2000 shows a cover.jpg for every track in its folder, so it is saved only if the folder holds a single album.
// If in doubt it is not saved: the panel shows the cover from the cache anyway.
const oneAlbum = new Map(); // folder -> true or false, until foobar2000 is closed

function isOneAlbumFolder(h, dir) {
    if (oneAlbum.has(dir)) return oneAlbum.get(dir);
    const start = Date.now();
    const tracks = folderTracks(h, dir);
    const titles = tracks ? fb.TitleFormat('[%album%]').EvalWithMetadbs(tracks) : [];
    if (!titles.length) { // not remembered, the library may still be loading
        log('cover.jpg not saved, the folder is not in the media library: ' + dir);
        return false;
    }
    const artists = fb.TitleFormat('[%album artist%]').EvalWithMetadbs(tracks);
    const albums = new Set();
    let tagged = 0;
    titles.forEach((title, i) => {
        if (!title) return;
        const s = shortTitle(title, uniqueArtists(artists[i])); // CD1 and CD2 are one album, a single is not
        albums.add((norm(s.text) || title) + (s.small ? '\u0001single' : ''));
        tagged++;
    });
    // Some tracks without an album tag are fine, often it is the whole CD in one file
    const ok = albums.size === 1 && tagged * 2 > titles.length;
    oneAlbum.set(dir, ok);
    log((ok ? 'one album in the folder: '
        : albums.size > 1 ? 'cover.jpg not saved, the folder holds ' + albums.size + ' albums: '
        : 'cover.jpg not saved, too many tracks without an album tag: ') +
        dir + ' (' + titles.length + ' tracks, checked in ' + (Date.now() - start) + ' ms)');
    return ok;
}

function maybeSaveToFolder(h, file) {
    if (!props.saveToFolder) return;
    setTimeout(() => { // the cover comes on screen first, the check can take a moment
        try {
            if (!/^file:\/\//i.test(h.RawPath)) return; // skip streams, archives etc.
            const dir = fso.GetParentFolderName(h.Path);
            const dest = dir + '\\cover.jpg';
            if (!fso.FolderExists(dir) || fso.FileExists(dest) || !fso.FileExists(file)) return;
            if (!isOneAlbumFolder(h, dir)) return;
            fso.CopyFile(file, dest, false);
            log('saved ' + dest);
        } catch (e) { log('could not save to album folder: ' + e.message); }
    }, 200);
}

function setImage(img, msg) {
    src = img || null;
    status = msg || '';
    rescale();
    window.Repaint();
}

function rescale() {
    scaled = null;
    const w = window.Width, h = window.Height;
    if (!src || w <= 0 || h <= 0) return;
    const r = Math.min(w / src.Width, h / src.Height);
    const nw = Math.max(1, Math.round(src.Width * r)), nh = Math.max(1, Math.round(src.Height * r));
    try { scaled = src.Resize(nw, nh, 7); } catch (e) { scaled = src; }
    imgX = Math.floor((w - nw) / 2);
    imgY = Math.floor((h - nh) / 2);
}

// ---------- main flow ----------
function currentHandle() {
    try { return fb.IsPlaying ? fb.GetNowPlaying() : fb.GetFocusItem(); } catch (e) { return null; }
}

function refresh(force) { show(currentHandle(), !!force).catch(e => log('error: ' + e.message)); }

async function show(h, forceWeb) {
    const id = h ? h.RawPath + '|' + h.SubSong : '';
    if (!forceWeb && id === curId) return;
    curId = id;
    curHandle = h;
    const my = ++gen;
    if (!h) { hasLocal = false; setImage(null, ''); return; }

    // 1. local art (embedded / folder, per foobar2000 preferences)
    if (!forceWeb) {
        const local = await getLocalArt(h);
        if (my !== gen) return;
        hasLocal = !!local;
        if (local) { setImage(local, ''); return; }
    }

    const artist = uniqueArtists(tf('[%album artist%]', h) || tf('[%artist%]', h)); // the album artist tag can hold only a space
    const album = tf('[%album%]', h);
    if (!album || /^\W*(?:unknown (?:album|title)|no title|n\/a)\W*$/i.test(album.trim())) { setImage(null, 'No cover'); return; } // nothing to search for
    const key = cacheKey(artist, album);
    const cached = cachePath(key);

    // 2. our cache
    if (!forceWeb && fso.FileExists(cached)) {
        const img = await loadImage(cached);
        if (my !== gen) return;
        if (img) { maybeSaveToFolder(h, cached); setImage(img, ''); return; }
    }

    // 3. web
    if (!forceWeb && (isRecentMiss(key) || isPaused(key))) { setImage(null, 'No cover'); return; }
    if (enabledSources().length) setImage(null, 'Searching web\u2026');
    else { setImage(null, 'No cover (web sources off)'); return; }

    const result = await fetchToCache(artist, album, key, !tf('$meta(album artist)', h), trackOf(h), () => albumTracks(h));
    if (result === 'ok') maybeSaveToFolder(h, cached); // even if the user has moved on
    if (my !== gen) return;

    if (result === 'miss') { setImage(null, 'No cover found'); return; }
    if (result === 'offline') { setImage(null, 'Search failed'); return; }
    if (result === 'fail') { setImage(null, 'Download failed'); return; }

    const img = await loadImage(cached);
    if (my !== gen) return;
    setImage(img, img ? '' : 'No cover');
}

// ---------- UI ----------
function updateUI() {
    const dui = window.InstanceType === 1;
    try { font = dui ? window.GetFontDUI(0) : window.GetFontCUI(0); } catch (e) { font = null; }
    if (!font) font = gdi.Font('Segoe UI', 12);
    try {
        colours = dui
            ? { text: window.GetColourDUI(0), bg: window.GetColourDUI(1) }
            : { text: window.GetColourCUI(0), bg: window.GetColourCUI(3) };
    } catch (e) { }
}

function on_paint(gr) {
    const w = window.Width, h = window.Height;
    gr.FillSolidRect(0, 0, w, h, colours.bg);
    if (scaled) gr.DrawImage(scaled, imgX, imgY, scaled.Width, scaled.Height, 0, 0, scaled.Width, scaled.Height);
    else if (status) gr.GdiDrawText(status, font, colours.text, 4, 0, w - 8, h, DT_FLAGS);
}

function on_size() { rescale(); }
function on_font_changed() { updateUI(); window.Repaint(); }
function on_colours_changed() { updateUI(); window.Repaint(); }

function on_playback_new_track(h) { show(h, false).catch(e => log('error: ' + e.message)); }
function on_playback_stop(reason) { if (reason !== 2) refresh(); } // 2 = starting another track
function on_item_focus_change() { if (!fb.IsPlaying) refresh(); }
function on_playlist_switch() { if (!fb.IsPlaying) refresh(); }

function on_mouse_rbtn_up(x, y) {
    if (utils.IsKeyPressed(VK_SHIFT)) return false; // host's default menu

    const m = window.CreatePopupMenu();
    const s = window.CreatePopupMenu();
    m.AppendMenuItem(curHandle && !hasLocal ? MF_STRING : MF_GRAYED, 1, 'Search web again for this album');
    m.AppendMenuSeparator();
    m.AppendMenuItem(MF_STRING, 2, 'Save downloaded covers to album folder (cover.jpg)');
    m.CheckMenuItem(2, props.saveToFolder);
    const order = sourceOrder(), on = order.filter(isOn);
    for (const k of on.concat(order.filter(x => !on.includes(x)))) { // websites that are off come last
        const [name, , id] = WEBSITES[k], place = on.indexOf(k);
        if (k === 'discogs' && !discogsToken()) { s.AppendMenuItem(MF_GRAYED, id, 'Discogs (set token first)'); continue; }
        const w = window.CreatePopupMenu();
        w.AppendMenuItem(MF_STRING, id, 'Use this website');
        w.CheckMenuItem(id, place >= 0);
        w.AppendMenuSeparator();
        w.AppendMenuItem(place > 0 ? MF_STRING : MF_GRAYED, id + 100, 'Move up');
        w.AppendMenuItem(place >= 0 && place < on.length - 1 ? MF_STRING : MF_GRAYED, id + 200, 'Move down');
        w.AppendTo(s, MF_STRING, place >= 0 ? (place + 1) + '. ' + name : name + ' (off)');
    }
    s.AppendMenuSeparator();
    s.AppendMenuItem(MF_STRING, 13, 'Set Discogs token\u2026');
    s.AppendTo(m, MF_STRING, 'Web sources');
    m.AppendMenuSeparator();
    m.AppendMenuItem(MF_STRING, 20, 'Open cache folder');
    m.AppendMenuItem(MF_STRING, 21, "Forget 'not found' albums");
    m.AppendMenuItem(MF_STRING, 22, 'Limit the cache to ' + maxCovers() + ' covers (deletes the oldest)');
    m.CheckMenuItem(22, props.limitCache);
    m.AppendMenuItem(MF_STRING, 23, 'Set cache limit\u2026');
    m.AppendMenuSeparator();
    m.AppendMenuItem(MF_STRING, 30, 'Panel properties\u2026');

    const pick = m.TrackPopupMenu(x, y);
    if (pick > 100) { // trades places with the nearest website that is on
        const a = on.find(k => WEBSITES[k][2] === pick % 100), b = on[on.indexOf(a) + (pick > 200 ? 1 : -1)];
        setProp('sourceOrder', order.map(k => WEBSITES[k === a ? b : k === b ? a : k][0]).join(', '));
    }
    switch (pick) {
        case 1: breaks.clear(); if (curHandle) show(curHandle, true).catch(e => log('error: ' + e.message)); break;
        case 2:
            setProp('saveToFolder', !props.saveToFolder);
            if (props.saveToFolder && curHandle && !hasLocal) { curId = ''; refresh(); }
            break;
        case 10: setProp('deezer', !props.deezer); break;
        case 11: setProp('itunes', !props.itunes); break;
        case 12: setProp('discogs', !props.discogs); break;
        case 14:
            setProp('musicbrainz', !props.musicbrainz);
            if (props.musicbrainz) { misses = {}; saveMisses(); curId = ''; refresh(); } // retry albums not found before
            break;
        case 13: {
            let t = null;
            try {
                t = utils.InputBox(window.ID,
                    'Discogs personal access token\n(discogs.com > Settings > Developers > Generate new token)',
                    'Web Cover Fallback', discogsToken(), false);
            } catch (e) { t = null; }
            if (t !== null && t !== undefined && t.trim() !== discogsToken()) {
                setProp('discogsToken', t.trim());
                if (t.trim()) { setProp('discogs', true); misses = {}; saveMisses(); curId = ''; refresh(); } // retry albums not found before
            }
            break;
        }
        case 20: try { shell.Run('explorer.exe "' + CACHE_DIR + '"', 1, false); } catch (e) { log(e.message); } break;
        case 21: misses = {}; paused.clear(); breaks.clear(); saveMisses(); curId = ''; refresh(); break;
        case 22: setProp('limitCache', !props.limitCache); break;
        case 23: {
            let n = '';
            try {
                n = utils.InputBox(window.ID, 'Maximum number of covers in the cache\n(5000 covers take up about 1 GB)',
                    'Web Cover Fallback', String(maxCovers()), false).replace(/[\s.,]/g, ''); // "5,000" is 5000, not 5
            } catch (e) { }
            if (/^[1-9]\d{0,8}$/.test(n)) setProp('maxCovers', +n);
            break;
        }
        case 30: window.ShowProperties(); break;
    }
    return true;
}

// ---------- start ----------
updateUI();
ensureDir();
loadMisses();
refresh();
setTimeout(trimCache, 60000); // not at once, foobar2000 is busy while it starts
