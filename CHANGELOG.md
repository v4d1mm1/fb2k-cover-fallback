# Changelog

## 1.18

- Fixed: in rare cases foobar2000's window could freeze for about a second during a search. This happened when Discogs returned a release with thousands of tracks. Such releases are now skipped at once. You get the same covers as before

## 1.17

After a problem with a website or your internet connection, covers come sooner.

- If a website was busy or offline, or a picture couldn't be downloaded, the album is left alone for 1 minute instead of 10. So it's usually searched again with the next track
- If a website doesn't answer, the next one is asked after 5 seconds instead of 15
- If a website is busy, the next one is asked at once. Before, the script asked the same website twice more. If nobody else has the cover, the search is repeated once after 3 seconds
- If a website refuses because of too many requests, it isn't asked for 30 seconds, for any album. An album that isn't found because of that is searched again later, and no longer counts as *not found* for 7 days
- **If a picture can't be loaded, the next website is asked.** Before, the panel showed *Download failed*, even if another website had the cover. A title that's only similar doesn't count in this case, so you don't get a wrong cover because of a short problem
- If a picture server doesn't answer, the script gives up after 5 seconds instead of 30
- Fixed: if a website sent something else instead of the picture, such as a login page, and you changed tracks at that moment, it could be saved as `cover.jpg` in the album folder. This was only possible with *Save downloaded covers to album folder*

## 1.16

More covers for albums that weren't found, mostly because the title in the tags is odd or wrong. Of 912 albums that v1.15 couldn't find in a test, this version finds 74.

- **The whole track list**: if nearly all tracks of the album are on one release, it's the right one, whatever the album title in the tags says. This finds albums called `005`, abbreviations such as `A.N.`, or `Unknown album (date and time)` from a CD ripper. The files must be in foobar2000's media library, and at least four tracks need a real name. For live recordings the title must fit too
- **The same title is enough**, whoever the artist is, if the track you're playing is on that release: `Some Band - Album Name` finds `Other Name - Album Name`
- Remixes are recognised even if Discogs writes their name differently, such as `Some Song (Some Name Mix)` for `Some Song (Some Name Remix)`
- Track names that old MP3 tags cut off after 30 characters are found too

All of this needs a Discogs token, and it only runs if nothing else was found. For all other albums nothing changes.

Albums that weren't found before are searched again 7 days after the last try. To do it right away, use *Search web again for this album*, or *Forget 'not found' albums* for all of them.

## 1.15

More covers, and fewer wrong ones. In a test with 1,300 random albums, v1.14 found a cover for 75% of them, and this version for 86%.

- If nothing is found, Discogs is asked for releases with **the track you're playing**. The album title must still fit, but it can be written in another way. This needs a Discogs token. It finds:
  - single tracks of a compilation, if the tag names the artist of the track
  - releases by somebody else, such as a DJ or a remixer
  - titles with more or fewer words: `Some Series II - Album Name` for `Album Name`, `Some Film Soundtrack` for `Some Film (Music From The Motion Picture)`
  - small typing mistakes: `Albun Name` for `Album Name`
- Fewer wrong covers: a title that is only similar (*closest match*) now counts only if the track you're playing is on that release. So does a title that says nothing, such as `Remixes` or `Greatest Hits`
- `Album Name (Remixes)` no longer gets the cover of `Album Name`
- More catalogue numbers are looked up on Discogs: titles that are only a number (`ABC012`) or end with one (`Some Label: ABC-012`), numbers without letters (`(01234 56789 2)`), and those of compilations. If the artist is spelled differently, the track you're playing confirms the release
- Small differences in titles no longer matter: `The`, `and`, `&` and `'n'`, or `002` for `2`. `LP`, `CD`, `incl. Some Remix` and `(feat. Someone)` at the end are left out of the search. Backticks and curly apostrophes are searched as normal ones, because Discogs finds nothing otherwise
- `Unknown Album`, `No title` and similar names are no longer searched

Albums that weren't found before are searched again 7 days after the last try. To do it right away, use *Search web again for this album*, or *Forget 'not found' albums* for all of them. Covers that are already saved stay. To replace a wrong one, use *Search web again for this album*.

## 1.14

- More covers for albums with a catalogue number in brackets. Numbers in small or mixed letters are now recognised, so `Album Name (abccd4)` and `Album Name (Abcd012)` are searched as `Album Name`
- If no website has that title, Discogs can find the release by its number, even if the titles differ. This also works for `Album Name (AB1)`, `Album Name [Some Label ABC 12]` and `Album Name (ABC 12, 345 678-9)`, and each edition gets its own cover. The artist must be the same. This needs a Discogs token
- `Album Name (Part12)`, written without a space, no longer gets the cover of `Album Name`

Albums that weren't found before are searched again 7 days after the last try. To do it right away, use *Search web again for this album*, or *Forget 'not found' albums* for all of them.

## 1.13

- Fewer wrong covers for compilations. Many have the same title, so the track you're playing must now be on the release: its artist or its title. If it isn't, the next website is searched. Before, the same title was enough, even if it was an album by a single artist
- If Discogs has the title, it's also asked for the album and the track together. That finds the right one of several compilations with the same title
- The console says `the playing track is not on …` when a release was skipped

This applies to albums whose *Album Artist* tag is `Various Artists`. Without that tag, the track's artist must be on the compilation, as before. Normal albums are searched as before.

Covers that are already saved stay. To replace one, use *Search web again for this album*.

## 1.12

- New: a limit for saved covers, off by default. Right-click the panel → *Limit the cache to 5000 covers (deletes the oldest)*. The script then counts the covers one minute after foobar2000 starts. If there are too many, the ones saved the longest ago are deleted, at most 100 per start
- *Set cache limit…* in the same menu changes the number

When you play an album whose cover was deleted, it's downloaded again. Nothing in your music folders is ever deleted.

## 1.11

- You can now change the order in which the websites are searched: right-click the panel → *Web sources*, choose a website, then *Move up* or *Move down*. The numbers in the menu show the order. By default it stays iTunes, Deezer, Discogs, MusicBrainz
- Each website now has its own small menu, and *Use this website* turns it on or off

Covers that are already saved stay. To replace one, use *Search web again for this album*.

## 1.10

- Better covers from Discogs: if it has several copies of a release, normal copies now come before promos, test pressings and bootlegs, and square pictures before others. Before, the cover could be a blank promo sleeve or a photo of a DVD case or cassette

Covers that are already saved stay. To replace one, use *Search web again for this album*.

## 1.9

- Fixed: if the *Album Artist* tag held only a space, the script searched without any artist and found nothing. It now uses the track's artist

Affected albums are searched right away, even if they were saved as not found.

## 1.8

- *Save downloaded covers to album folder* now skips folders that hold several albums. Before, the first cover saved there appeared for every album in the folder
- It also skips folders that aren't in the media library, or where at least half of the tracks have no album tag
- Skipped covers still appear in the panel. The console says why a cover wasn't saved

A wrong `cover.jpg` that an earlier version saved stays there until you delete it.

## 1.7

- A barcode in the album title is looked up first, on iTunes and then on Discogs: `Title 1993-012345678905 Compilation`, `Title [Label, 0123 4 56789 0 5]`. A barcode belongs to one release, so this also tells releases with the same title apart. If nobody knows the barcode, the title is searched without it
- Any number right after a year now counts as a catalogue number and is looked up on Discogs: `Title 1990-AB123 Single`, `Title 1990-1234-56789-2 Album`. Before, a number outside brackets had to start with at least three capital letters

Albums that weren't found before are searched again 7 days after the last try. To do it right away, use *Search web again for this album*, or *Forget 'not found' albums* for all of them.

## 1.6

- More text is removed from album titles before searching:
  - single, EP, vinyl and promo words: `Title (CDS)`, `Title Vinyl`, `Title WEB`
  - more disc and edition text: `Title Disc Two`, `Title Bonus CD`, `Title Deluxe Edition`
  - brackets with only formats or a country: `Title (2 Vinyl, LP)`, `Title [Japan]`
  - `VA -` or the artist's name in front: `VA - Title`, `Artist - Title`
- Singles and EPs no longer get the cover of a full album with the same name. They have their own file in the cover cache
- Volume and part numbers match in any spelling: `Vol. 3`, `Volume Three` and `Vol III`, or `Part 2` and `Pt. II`
- `ae`, `oe` and `ue` match `æ`, `ä`, `ö` and `ü`
- Discogs finds more. If no source has an exact match, it is also searched by the catalogue number in the title and by all its text. This finds numbered series and artist names in another spelling
- For tracks without an *Album Artist* tag, a compilation is used only if the track's artist is on it, because many compilations have the same title (not checked on MusicBrainz)
- iTunes is now searched before Deezer. Its covers are usually larger
- Fixed: *Search web again for this album* showed the old cover instead of the new one
- Fixed: `Artist - Title Deluxe Edition` was searched as `Artist`

After the update, click *Forget 'not found' albums* once to search all missing albums again. Otherwise each one is searched again 7 days after the last try.

## 1.5

- Added MusicBrainz / Cover Art Archive as an optional fourth web source. No key needed. It is off by default because it is slow and often busy: turn it on under *Web sources*
- More text is removed from album titles before searching: catalogue numbers, years and formats in brackets (`Album (ABCD 121) (1997) [FLAC]`), disc names (`Album CD1 - Disc Name`) and release-style names (`Album-(ABC05CD)-1997-GROUP`)
- Soundtracks are also searched by their short title
- Spacing no longer matters: `Album Name` matches `AlbumName`
- Fixed: titles were cut when an edition or disc word was only part of another word, for example `Album - Monologues`
- Fixed: a partial match, such as an artist with a longer name, could win over an exact match from another source. It is now used only when no source has an exact match
- Fixed: an album was remembered as not found when a source was busy or offline. It is now searched again after 10 minutes
- If the best cover can't be downloaded, the next match is tried
- Albums that earlier versions didn't find are searched again

## 1.4

- Fixed: loading the script as a file in JSplitter failed with *invalid range in character class*. The file is now pure ASCII, so it loads the same whether it is pasted or loaded as a file
- Russian disc and Various Artists names now also work when the script is loaded as a file

## 1.3

- Repeated *Album Artist* values (`Various Artists; Various Artists`) are treated as one value, so such albums are searched as compilations again
- An *Album Artist* tag whose values are all Various Artists names counts as a compilation

## 1.2

- Added Discogs as a third web source (needs a free personal access token)
- Tracks without an *Album Artist* tag get a second, compilation-only search by album title
- Discogs token is hidden in console messages

## 1.1

- Album titles are cleaned before searching: edition text (`(2CD Deluxe)`, `(Remastered)`) and disc text (`CD1`, `- Disc 2`, `[CD2]`, `(Диск 1)`) are removed
- CD1 and CD2 of the same album share one cached cover

## 1.0

- First release: local art first, then cache, then Deezer and iTunes
- Optional saving of downloaded covers to the album folder as `cover.jpg`
- Not-found albums are remembered and searched again after 7 days
