# fb2k-cover-fallback

An album art panel script for [foobar2000](https://www.foobar2000.org/) that shows your **local** cover art first and only goes to the **web** when there is none.

1. **Local art**: embedded art, or image files in the album folder, using your own *Preferences → Display → Album art → Front cover* settings
2. **Cache**: covers this panel downloaded before
3. **Web**: iTunes → Deezer → Discogs (optional) → MusicBrainz (optional). You can [change this order](#order-of-the-websites)

Downloaded covers can also be saved to the album folder as `cover.jpg`, if the folder holds a single album. foobar2000 then treats them as local art from then on, and so does every other player.

## Features

- No API keys needed for iTunes, Deezer and MusicBrainz (Discogs needs a free personal token)
- Large covers: 1200 px (iTunes), 1000 px (Deezer), ~600 px (Discogs), up to 1200 px (MusicBrainz)
- Looks up a barcode in the album title first, so `Album Name 1993-012345678905` finds exactly that release (iTunes and Discogs)
- Matching that tolerates common tag variations:
  - ignores edition and disc text, so `Album Name (2CD Deluxe) CD1` → `Album Name`
  - ignores catalogue numbers, years and formats, so `Album Name (ABCD 121) (1997) [FLAC]` or `Album Name (abccd4)` → `Album Name`
  - ignores single, EP, vinyl and promo words, so `Title (CDS)` or `Title Vinyl` → `Title`
  - ignores `VA -` or the artist's name in front, so `VA - Album Name` → `Album Name`
  - ignores `LP`, `CD`, `incl. Some Remix` and `(feat. Someone)` at the end
  - keeps text that tells albums apart, such as `(Part 2)`, `(Remixes)` or `(Live 1995)`
  - treats `Vol. 3`, `Volume Three` and `Vol III` as the same, and `Part 2` and `Pt. II` too
  - uses a partial match only when no source has an exact one, and only if the track you play is on that release
  - handles `- Disc 1`, `Disc Two`, `[CD2]`, `(Диск 1)`, diacritics, and `ae`, `oe`, `ue` for `æ`, `ä`, `ö`, `ü`
  - ignores `The`, and treats `and`, `&` and `'n'` as the same, also `002` and `2`, or a backtick and an apostrophe
  - a single or an EP doesn't get the cover of a full album with the same name
  - compilations (Various Artists) are matched by album title, even if the *Album Artist* tag has the value twice. The track you play must be on the release, see [Compilations](#compilations)
  - tracks without an *Album Artist* tag get a second, compilation-only search
- Finds many albums whose title or artist is written differently, with the help of [the track you play](#the-track-you-play) (Discogs)
- Finds albums with a useless title, such as `005` or `Unknown album (date and time)`, by [the whole track list](#the-whole-track-list) (Discogs)
- CD1 and CD2 of the same album share one download
- Albums it couldn't find are remembered, and it searches again after 7 days (configurable)
- Optional limit for the cache: if there are too many covers, the oldest ones are deleted (off by default)
- Lookups run in the background, and skipping tracks mid-search never shows the wrong cover
- Follows the playing track, or the focused track when playback is stopped
- Uses your Default UI / Columns UI font and colours

## Requirements

- foobar2000 v2 (32- or 64-bit)
- A script panel host with the Spider Monkey Panel API:
  - [JSplitter](https://github.com/dima-lur/jsplitter/releases), or
  - the original [Spider Monkey Panel](https://github.com/TheQwertiest/foo_spider_monkey_panel) (32-bit only)
- Windows 10 1803 or later, because images are downloaded with the built-in `curl.exe`

## Installation

1. Add a JSplitter / Spider Monkey Panel to your layout.
2. Open the panel's script editor and paste in the contents of `web_cover_fallback.js` (or point the panel at the file).
3. Play something. Albums with no local art show *Searching web…* and then the cover.

## Usage

Right-click the panel:

| Menu item | What it does |
|---|---|
| Search web again for this album | Ignores the cache and the not-found list for the current album |
| Save downloaded covers to album folder (cover.jpg) | Off by default. Never overwrites an existing `cover.jpg`, and skips folders with several albums. See below |
| Web sources → a website → Use this website | Turns the website on or off. The numbers show the order of the search |
| Web sources → a website → Move up / Move down | Changes the order. See below |
| Web sources → Set Discogs token… | See below |
| Open cache folder | Opens `<foobar2000 profile>\web_cover_cache\` |
| Forget 'not found' albums | Searches all previously missed albums again |
| Limit the cache to 5000 covers (deletes the oldest) | Off by default. See below |
| Set cache limit… | Changes the number of covers |
| Panel properties… | All settings, including the iTunes store country and the retry interval |

**Shift + right-click** opens the host's own menu.

### Saving covers to the album folder

foobar2000 shows a `cover.jpg` for every track in its folder. So before saving one, the script looks up the folder in your media library. It saves the cover only if:

- the folder is in the media library
- it holds a single album. `Album Name CD1` and `Album Name CD2` count as one album, `Album Name` and `Album Name (Single)` as two
- more than half of its tracks have an album tag. The others are ignored

If a cover isn't saved, the panel still shows it from its own cache.

### Limiting the cache

Normally every downloaded cover stays in the cache. 5000 covers take up about 1 GB. To set a limit, right-click the panel → **Limit the cache to 5000 covers (deletes the oldest)**. **Set cache limit…** changes the number.

If the limit is on, the script counts the covers once, one minute after foobar2000 starts. If there are too many, it deletes the ones that were saved the longest ago, at most 100 per start. When you play one of those albums again, its cover is downloaded again.

Only covers in the script's own cache folder are deleted, never anything in your music folders. They don't go to the Recycle Bin. To protect a cover from this, make its file in the cache folder read-only.

### Order of the websites

The first website with an exact match wins. So the order decides which cover you get, but not whether one is found. iTunes comes first by default, because its covers are usually the largest.

To put Discogs first, right-click the panel → **Web sources → 3. Discogs → Move up**, then do it once more. Covers that are already saved stay. To replace one, use *Search web again for this album*.

Two things don't depend on the order. A barcode in the album title is always looked up first, on iTunes and then on Discogs. The extra searches on Discogs (see below) always come last.

### Compilations

Many compilations have the same title. So the script also looks at the track you're playing, and reads the track list of the release it found:

- If the *Album Artist* tag is `Various Artists`, the artist **or** the title of the track must be on it. One of them is enough, because tags are often spelled differently. Text in brackets after the title is ignored, such as `(Some Remix)`.
- If there's no *Album Artist* tag, the artist must be on it. It could also be a normal album, and then the title alone isn't enough.

If the track isn't on the release, the script goes on with the next website. If none has the right one, you see *No cover found*. If your tags are spelled very differently, try *Search web again for this album* during another track of the album.

MusicBrainz results aren't checked this way.

### The track you play

The script never searches by track alone, because the same track is on many releases. But the track helps in two ways.

**It confirms a release.** For most albums, the same artist and title are enough. The title of the track must be on the release if:

- the album title is only similar, for example `Album Name` and `Album Name Live`
- the album title says nothing, such as `Remixes`, `Untitled` or `Greatest Hits`

**It finds releases under another title.** If no website has the album, Discogs is asked for all releases with this track by this artist, then for the track on a release with this title, whoever the artist is. The album title must still fit, but it may differ:

| In your tags | On Discogs |
|---|---|
| *Some Band - Big Race Game* | *Various - Big Race Game* |
| *Some Band - Some Series II - Album Name* | *Some Band - Album Name* |
| *Some Band - Night Lights 09 (Mixed by Someone)* | *Someone - Night Lights 9* |
| *Some Band - Albun Name* | *Some Band - Album Name* |
| *Some Band - Album Name* | *Other Name - Album Name* |

The numbers must be the same, so `Vol. 5` never gets the cover of `Vol. 6`. If only one of the two titles says `Live` or `Remixes`, or if there's a typing mistake, the whole name of the track must be on the release, such as `Some Song (Some Name Remix)`. A different spelling is fine, for example `Some Song (Some Name Mix)`.

If the release is by somebody else, the artist of the track must be on it too, unless the title is exactly the same. A track named like the album, or `Intro`, proves nothing then.

All of this needs a Discogs token.

### The whole track list

If still nothing is found, the script compares the names of all tracks. It takes them from foobar2000's media library: the files in the same folder with the same album title. If at least 80% of them are on a release on Discogs, and it has about as many tracks, it's the right one, whatever the album title in your tags says.

- At least four tracks need a real name, not `Track 1` or `Untitled`.
- The release can have more tracks if your title says `CD2` or `Disc 1`.
- For live recordings the title must fit as well, because many concerts have the same songs.
- Files that aren't in the media library are skipped.

This needs a Discogs token too.

### Discogs

Discogs has the widest catalogue (budget compilations, regional releases, rarities) but its API requires a token:

1. On discogs.com go to **Settings → Developers → Generate new token**.
2. Right-click the panel → **Web sources → Set Discogs token…** and paste it.

The token is stored in the panel properties and hidden in console messages. It isn't encrypted, so a layout or foobar2000 profile you share can contain it. To remove it first, choose **Set Discogs token…** again, empty the box and click OK.

If no source has an exact match, the script searches Discogs in four more ways:

- by the catalogue number in the album title, for example `Album Name (ABCD 121)`, `Album Name 1990-AB123 Single` or just `ABCD121`
- by all text on Discogs, which also finds artist names in another spelling and numbered series
- by the track you play, but only if nothing else was found. See [The track you play](#the-track-you-play)
- last of all, by [the whole track list](#the-whole-track-list)

Discogs also knows the catalogue numbers of a release. So if the title in your tags has the right number in brackets, the rest of the title can differ. For example, `Album Name (ABC 12, 345 678-9)` or `Album Name [Some Label ABC 12]` finds exactly that edition. The artist must be the same, or the track you play must be on it.

Discogs often has several copies of a release. Normal copies come before promos, test pressings and bootlegs, and square pictures before others. That usually avoids blank promo sleeves and photos of DVD cases or cassettes.

### MusicBrainz

MusicBrainz with the Cover Art Archive has many albums that iTunes and Deezer don't, and needs no key. It is off by default because its servers are slow and often busy. Turn it on with right-click → **Web sources → MusicBrainz → Use this website**.

### iTunes store country

If most of your music is from one region, set *WCF.iTunes store country* in Panel properties (e.g. `RU`, `KZ`, `DE`). Each store has a different catalogue.

## Troubleshooting

Open **View → Console**. Every line from this script starts with `[WebCover]`:

- `iTunes: "Artist - Album" for "Artist - Album"`: found, shows which result was used. The end of the line can say how:
  - *(barcode 012345678905)*: found by the barcode in the album title
  - *(closest match)*: only part of the name matched
  - *(catalogue number ABCD 121)*, *(text search)* or *(title and track)*: found by one of the extra Discogs searches
  - *(track list, 10 of 10)*: 10 of the 10 track names are on this release, see [The whole track list](#the-whole-track-list)
  - *(series)*: a numbered compilation that has more words in front on Discogs
- `comparing the track list of the album: 10 tracks …`: nothing else was found, so all tracks are compared
- `a website was busy, searching once more`: nobody else has the cover, so the search is repeated after 3 seconds
- `too many requests, … gets a break of 30 seconds`: this website limits how often it can be asked. The other ones are used as usual
- `search incomplete, will try again`: a source was busy or offline, or a picture couldn't be loaded, so the album is searched again with the next track, after a minute at the earliest
- `not found: Artist - Album`: no source had a match. Check the tags
- `the playing track is not on "Artist - Album"`: a release with this or a similar title was found, but it's another one. See [Compilations](#compilations) and [The track you play](#the-track-you-play)
- `HTTP 401 …discogs…`: the Discogs token is wrong or was revoked
- `download failed` / `not a picture`: the picture couldn't be loaded, or the website sent something else, such as a login page. This website gets a break of 30 seconds, and the next one is asked
- `cannot start curl`, or every download fails: check that `curl.exe` runs from a command prompt
- `cover.jpg not saved, …`: the folder holds several albums, has too many tracks without an album tag, or isn't in the media library. The panel shows the cover anyway
- `cannot delete …`: the old cover is in use, so it can't be replaced. Close foobar2000 and delete the file named in that line
- `cache: 5003 covers, limit 5000` and `deleted …`: the cache limit is on, and these files were deleted because there were too many

If an album is not found, look at the exact artist and album in the `not found` line. Extra text in the tag is the usual cause.

## How it works

- Local art is requested with `utils.GetAlbumArtAsyncV2`, so it follows foobar2000's own embedded-vs-external preferences.
- Web searches use `Msxml2.ServerXMLHTTP.6.0` asynchronously.
- Images are downloaded by `curl.exe` into the cache folder under ASCII-only file names (a hash of artist + album), so non-Latin paths are never passed on a command line. Image URLs are checked against a strict pattern before use.
- The optional copy to the album folder uses `Scripting.FileSystemObject`, which handles Unicode paths. Before that, one search in the media library checks what the folder holds. This is done once per folder until foobar2000 is closed, and only if the option is on.
- If an album isn't found, one search in the media library collects its track names. Nothing is read from the disk.
- The cache limit deletes files one by one, only in the cache folder, and only if the name is 16 characters from 0-9 and a-f plus `.jpg`, like the script's own covers. Files that are read-only or in use stay.

## License

[MIT](LICENSE)
