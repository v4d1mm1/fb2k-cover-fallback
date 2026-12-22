# Changelog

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
