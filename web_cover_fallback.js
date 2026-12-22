'use strict';
/*
 * Web Cover Fallback - album art panel for JSplitter / Spider Monkey Panel (foobar2000, 32/64-bit)
 *
 * Order of lookup for the playing track (or the focused track when stopped):
 *   1. Local art the normal foobar2000 way (embedded / folder files, per
 *      Preferences > Display > Album art > Front cover)
 *   2. This panel's own cache (covers it downloaded earlier)
 *   3. Web: Deezer, iTunes, Discogs, then MusicBrainz / Cover Art Archive
 *      (off by default: slow, and often busy).
 *      Only Discogs needs a key, a free personal access token: discogs.com >
 *      Settings > Developers > Generate new token, then right-click the panel >
 *      Web sources > Set Discogs token
 *
 * Downloaded covers go to <profile>\web_cover_cache\. Optionally (right-click menu)
 * they are also copied to the album folder as cover.jpg, so every foobar2000 panel
 * sees them as local art from then on.
 *
 * Requirements: Windows 10 1803+ (uses the built-in curl.exe for image downloads).
 * Right-click: panel menu. Shift + right-click: the host's default menu.
 * Errors and actions are logged to View > Console with the prefix [WebCover].
 */

try { window.DefineScript('Web Cover Fallback', { author: 'Claude', version: '1.5' }); } catch (e) { }

// ---------- settings (panel properties) ----------
const PROP = {
    saveToFolder: ['WCF.Save downloaded covers to album folder', false],
    deezer: ['WCF.Source: Deezer', true],
    itunes: ['WCF.Source: iTunes', true],
    discogs: ['WCF.Source: Discogs', true],
    musicbrainz: ['WCF.Source: MusicBrainz', false],
    discogsToken: ['WCF.Discogs personal access token', ''],
    itunesCountry: ['WCF.iTunes store country (2 letters)', 'US'],
    missRetryDays: ['WCF.Retry not-found albums after (days)', 7],
};
const props = {};
for (const k in PROP) props[k] = window.GetProperty(PROP[k][0], PROP[k][1]);
function setProp(k, v) { props[k] = v; window.SetProperty(PROP[k][0], v); }

// ---------- constants ----------
const UA = 'foobar2000-WebCoverFallback/1.5';
const HTTP_TIMEOUT_MS = 15000;
const DOWNLOAD_TIMEOUT_MS = 40000;
const PAUSE_MS = 600000; // after a failed search or download, leave the album alone for 10 minutes
const EXACT_SCORE = 4; // see score(): artist and album both match
const MIN_SCORE = 3;   // one of them matches, the other is contained. Used only if no source has an exact match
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
function cacheKey(artist, album) {
    const s = (artist + '\u0001' + cleanTitle(album)).toLowerCase().trim();
    return fnv(s, 0x811c9dc5) + fnv(s, 0x01234567);
}
function cachePath(key) { return CACHE_DIR + '\\' + key + '.jpg'; }

// ---------- matching ----------
const RU_DISC = '\u0434\u0438\u0441\u043a'; // "disc" in Russian
const EDITION_WORDS = 'editions?|remaster\\w*|deluxe|versions?|bonus|expanded|anniversary|mono|stereo|explicit|reissue|special|limited|collector\\w*|promo';
// A bracket with one of these words says nothing about which album it is: "(Deluxe Edition)", "(2CD)", "[FLAC]"
const RE_JUNK_WORD = new RegExp('\\b(' + EDITION_WORDS + '|\\d*\\s*cds?|cd\\s*\\d+|dis[ck]\\s*\\d+|flac|mp3|lossless|\\d+\\s*kbps)\\b|^\\s*(\\d+\\s*)?' + RU_DISC + '\\s*\\d', 'i');
// ...but these tell albums apart, so they stay: "(Part 2)", "(Live 1995)"
const RE_KEEP_WORD = /\b(vol|volume|part|pt|live|series|chapter|session|sessions|book|act|no)\b/i;
const RE_DASH_EDITION = /\s+-\s+([^-]*\b(edition|remaster\w*|version|reissue|deluxe|expanded)(\s+\d{4})?|mono|stereo)\s*$/i;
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

function norm(s) {
    return cleanTitle(s).toLowerCase()
        .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
        .replace(/&/g, ' and ')
        .replace(/^the\s+/, '')
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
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
    return parts.length > 0 && parts.every(p => VARIOUS.includes(norm(p)));
}

// Spaces are ignored, so "Album Name" equals "AlbumName"
function same(a, b) { return !!a && a.replace(/ /g, '') === b.replace(/ /g, ''); }
// One contains the other, whole words only
function contains(a, b) { return !!a && !!b && ((' ' + a + ' ').includes(' ' + b + ' ') || (' ' + b + ' ').includes(' ' + a + ' ')); }
// Numbers other than years. "Album 2" must not match "Album"
function numbers(s) { return (s.match(/\d+/g) || []).filter(n => !/^(19|20)\d\d$/.test(n)).join(' '); }

// 0 = reject. Album and artist each give 2 if they match, 1 if one contains the other.
function score(wantArtist, wantAlbum, gotArtist, gotAlbum, va) {
    const b1 = norm(wantAlbum), b2 = norm(gotAlbum);
    let s;
    if (same(b1, b2)) s = 2;
    else if (contains(b1, b2) && numbers(b1) === numbers(b2)) s = 1;
    else return 0;

    if (va) return s < 2 ? 0 : isVarious(gotArtist) ? EXACT_SCORE : MIN_SCORE; // compilations need the exact title
    const a1 = norm(wantArtist), a2 = norm(gotArtist);
    if (same(a1, a2)) return s + 2;
    if (contains(a1, a2)) return s + 1;
    return 0;
}

// Best result with its score, or null.
// onlyVarious: accept only compilations (used when the track has no Album Artist tag)
function pickBest(items, artist, album, va, onlyVarious) {
    let best = null, bestScore = 0;
    for (const it of items) {
        if (!it.url) continue;
        if (onlyVarious && !isVarious(it.artist)) continue;
        const s = score(artist, album, it.artist, it.album, va);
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
            xhr.open('GET', url, true);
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

// JSON or null. A busy server (429, 5xx) gets two more tries.
async function httpGetJson(url) {
    for (let attempt = 1; ; attempt++) {
        const r = await httpGet(url);
        if (r.json) return r.json;
        const busy = r.status === 429 || r.status >= 500;
        if (busy && attempt < 3) { await sleep(1500 * attempt); continue; }
        if (r.status) log('HTTP ' + r.status + ': ' + redact(url));
        if (busy || !r.status) netErrors++;
        return null;
    }
}

async function searchDeezer(artist, album, va, onlyVarious) {
    const q = s => s.replace(/"/g, '');
    const queries = va
        ? ['album:"' + q(album) + '"', album]
        : ['artist:"' + q(artist) + '" album:"' + q(album) + '"', artist + ' ' + album];
    let backup = null;
    for (const query of queries) {
        const j = await httpGetJson('https://api.deezer.com/search/album?limit=15&q=' + encodeURIComponent(query));
        const data = j && Array.isArray(j.data) ? j.data : [];
        const best = pickBest(data.map(x => ({
            artist: (x.artist && x.artist.name) || '',
            album: x.title || '',
            url: x.cover_xl || x.cover_big || '',
        })), artist, album, va, onlyVarious);
        if (best && best.score >= EXACT_SCORE) return best;
        backup = backup || best;
    }
    return backup;
}

async function searchItunes(artist, album, va, onlyVarious) {
    const country = (props.itunesCountry || 'US').toString().trim().slice(0, 2) || 'US';
    const term = va ? album : artist + ' ' + album;
    const j = await httpGetJson('https://itunes.apple.com/search?media=music&entity=album&limit=50&country=' +
        encodeURIComponent(country) + '&term=' + encodeURIComponent(term));
    const data = j && Array.isArray(j.results) ? j.results : [];
    return pickBest(data.map(x => ({
        artist: x.artistName || '',
        album: x.collectionName || '',
        url: (x.artworkUrl100 || '').replace(/\/\d+x\d+bb\.(jpg|png)$/i, '/1200x1200bb.jpg'),
    })), artist, album, va, onlyVarious);
}

function discogsToken() { return (props.discogsToken || '').toString().trim(); }

async function searchDiscogs(artist, album, va, onlyVarious) {
    const token = discogsToken();
    if (!token) return null;
    let url = 'https://api.discogs.com/database/search?type=release&per_page=25&release_title=' +
        encodeURIComponent(album) + '&token=' + encodeURIComponent(token);
    if (!va) url += '&artist=' + encodeURIComponent(artist);
    const j = await httpGetJson(url);
    const data = j && Array.isArray(j.results) ? j.results : [];
    return pickBest(data.map(x => {
        const t = x.title || '', i = t.indexOf(' - '); // Discogs titles are "Artist - Album"
        const img = x.cover_image || '';
        return {
            artist: i > 0 ? t.slice(0, i).replace(/\*/g, '').replace(/\s*\(\d+\)/g, '') : '', // "Band Name (2)" -> "Band Name"
            album: i > 0 ? t.slice(i + 3) : t,
            url: /\.(jpe?g|png)$/i.test(img) ? img : '', // skips the spacer.gif placeholder
        };
    }), artist, album, va, onlyVarious);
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
async function searchMusicBrainz(artist, album, va, onlyVarious) {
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
    }));
    for (let i = 0; i < 2; i++) {
        const best = pickBest(items, artist, album, va, onlyVarious);
        if (!best) return null;
        const r = await mbGetJson('release?fmt=json&limit=100&release-group=' + best.id);
        const releases = r && Array.isArray(r.releases) ? r.releases : [];
        if (releases.some(x => x['cover-art-archive'] && x['cover-art-archive'].front)) return best;
        items = items.filter(x => x.id !== best.id); // no picture there
    }
    return null;
}

function enabledSources() {
    const sources = [];
    if (props.deezer) sources.push(['Deezer', searchDeezer]);
    if (props.itunes) sources.push(['iTunes', searchItunes]);
    if (props.discogs && discogsToken()) sources.push(['Discogs', searchDiscogs]);
    if (props.musicbrainz) sources.push(['MusicBrainz', searchMusicBrainz]);
    return sources;
}

// The first exact match wins. A partial match is used only if no source has an exact one.
// Returns image URLs in the order to try them.
// noAlbumArtistTag: %album artist% fell back to the track artist, so the album may be a compilation
async function findCover(artist, album, noAlbumArtistTag) {
    const va = isVarious(artist);
    album = cleanTitle(album); // search for "Album Name", not "Album Name (2CD Deluxe) CD1"
    const sources = enabledSources();
    const passes = [[album, va, false]];
    if (!va && noAlbumArtistTag) passes.push([album, true, true]); // album title only, compilations only
    const short = looseTitle(album);
    if (short !== album) passes.push([short, va, false]);
    const use = (name, hit, note) => {
        log(name + ': "' + hit.artist + ' - ' + hit.album + '" for "' + artist + ' - ' + album + '"' + note);
        return hit.url;
    };
    let backup = null;
    for (const [title, passVa, onlyVarious] of passes) {
        const shortened = title !== album;
        if (shortened && backup) break;
        for (const [name, fn] of sources) {
            const hit = await fn(artist, title, passVa, onlyVarious);
            if (!hit) continue;
            if (shortened) return [use(name, hit, ' (closest match)')];
            if (hit.score >= EXACT_SCORE) return [use(name, hit, '')].concat(backup ? [backup[1].url] : []);
            backup = backup || [name, hit];
        }
    }
    return backup ? [use(backup[0], backup[1], ' (closest match)')] : [];
}

// URL goes into a command line, so only plain https URLs are allowed
const SAFE_URL = /^https:\/\/[A-Za-z0-9.\-]+\/[A-Za-z0-9\-._~\/:@+,=?]*$/;

function download(url, key) {
    return new Promise(resolve => {
        if (!SAFE_URL.test(url)) { log('refusing unusual URL: ' + url); resolve(false); return; }
        const jpg = key + '.jpg', part = key + '.part', fail = key + '.fail';
        const jpgPath = CACHE_DIR + '\\' + jpg, failPath = CACHE_DIR + '\\' + fail;
        try { if (fso.FileExists(failPath)) fso.DeleteFile(failPath, true); } catch (e) { }

        const inner = 'cd /d "' + CACHE_DIR + '" && curl.exe -sSfL --max-time 30 -A "' + UA + '" -o ' + part +
            ' "' + url + '" && move /y ' + part + ' ' + jpg + ' >nul || type nul > ' + fail;
        try { shell.Run('cmd /c "' + inner + '"', 0, false); }
        catch (e) { log('cannot start curl: ' + e.message); resolve(false); return; }

        const t0 = Date.now();
        const timer = setInterval(() => {
            const done = fso.FileExists(jpgPath);
            const failed = fso.FileExists(failPath);
            if (!done && !failed && Date.now() - t0 < DOWNLOAD_TIMEOUT_MS) return;
            clearInterval(timer);
            if (failed) { try { fso.DeleteFile(failPath, true); } catch (e) { } log('download failed: ' + url); }
            else if (!done) log('download timed out: ' + url);
            resolve(done);
        }, 200);
    });
}

// One lookup per album at a time, even if several tracks ask for it
function fetchToCache(artist, album, key, noAlbumArtistTag) {
    if (inflight.has(key)) return inflight.get(key);
    const p = (async () => {
        const errorsBefore = netErrors;
        const urls = await findCover(artist, album, noAlbumArtistTag);
        paused.delete(key);
        if (!urls.length && netErrors > errorsBefore) {
            log('search incomplete, will try again later: ' + artist + ' - ' + album);
            paused.set(key, Date.now());
            return 'offline';
        }
        if (!urls.length) { misses[key] = Date.now(); saveMisses(); log('not found: ' + artist + ' - ' + album); return 'miss'; }
        if (misses[key]) { delete misses[key]; saveMisses(); }
        for (const url of urls) if (await download(url, key)) return 'ok';
        paused.set(key, Date.now()); // a network failure is not remembered as a miss
        return 'fail';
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

function maybeSaveToFolder(h, file) {
    if (!props.saveToFolder) return;
    try {
        if (!/^file:\/\//i.test(h.RawPath)) return; // skip streams, archives etc.
        const dir = fso.GetParentFolderName(h.Path);
        const dest = dir + '\\cover.jpg';
        if (fso.FolderExists(dir) && !fso.FileExists(dest)) { fso.CopyFile(file, dest, false); log('saved ' + dest); }
    } catch (e) { log('could not save to album folder: ' + e.message); }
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

    const artist = uniqueArtists(tf('[%album artist%]', h));
    const album = tf('[%album%]', h);
    if (!album) { setImage(null, 'No cover'); return; }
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

    const result = await fetchToCache(artist, album, key, !tf('$meta(album artist)', h));
    if (result === 'ok') maybeSaveToFolder(h, cached); // even if the user has moved on
    if (my !== gen) return;

    if (result === 'miss') { setImage(null, 'No cover found'); return; }
    if (result === 'offline') { setImage(null, 'Search failed'); return; }
    if (result === 'fail') { setImage(null, 'Download failed'); return; }

    const img = await loadImage(cached);
    if (my !== gen) return;
    if (!img) {
        try { fso.DeleteFile(cached, true); } catch (e) { }
        setImage(null, 'Downloaded file is not an image');
        return;
    }
    setImage(img, '');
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
    s.AppendMenuItem(MF_STRING, 10, 'Deezer');
    s.CheckMenuItem(10, props.deezer);
    s.AppendMenuItem(MF_STRING, 11, 'iTunes');
    s.CheckMenuItem(11, props.itunes);
    s.AppendMenuItem(discogsToken() ? MF_STRING : MF_GRAYED, 12, discogsToken() ? 'Discogs' : 'Discogs (set token first)');
    s.CheckMenuItem(12, props.discogs && !!discogsToken());
    s.AppendMenuItem(MF_STRING, 14, 'MusicBrainz');
    s.CheckMenuItem(14, props.musicbrainz);
    s.AppendMenuSeparator();
    s.AppendMenuItem(MF_STRING, 13, 'Set Discogs token\u2026');
    s.AppendTo(m, MF_STRING, 'Web sources');
    m.AppendMenuSeparator();
    m.AppendMenuItem(MF_STRING, 20, 'Open cache folder');
    m.AppendMenuItem(MF_STRING, 21, "Forget 'not found' albums");
    m.AppendMenuSeparator();
    m.AppendMenuItem(MF_STRING, 30, 'Panel properties\u2026');

    switch (m.TrackPopupMenu(x, y)) {
        case 1: if (curHandle) show(curHandle, true).catch(e => log('error: ' + e.message)); break;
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
        case 21: misses = {}; paused.clear(); saveMisses(); curId = ''; refresh(); break;
        case 30: window.ShowProperties(); break;
    }
    return true;
}

// ---------- start ----------
updateUI();
ensureDir();
loadMisses();
refresh();
