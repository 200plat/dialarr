# Library Monitor — Design

**Date:** 2026-12-05
**Status:** Approved 2026-12-05 (Adam)
**Author:** Claude Code

## Intent

Dialarr should be able to **watch folders and grow channels automatically**, the way Plex/Emby watch library folders — but for a linear-TV model where channels are finite playlists that loop from a fixed timestamp.

Two modes:

1. **Auto-grow a normal channel.** A checkbox on any channel: "monitor folder and update automatically." When new episodes of a watched show land on disk, they're added to that channel and the lineup grows on its own. The admin adds a show once; from then on it keeps itself current.

2. **"New content" channels.** A channel that watches a set of folders and plays *only* recently-added content, newest-first. Anything older than a configurable window (default **7 days**, user-configurable in days: 7, 14, 30, 60, …) drops off the lineup, and the next new episode sweeps in to take its place. This is the "channel 777 monitors Bob's Burgers" case: Monday the channel is set up; Thursday a new episode lands; it's picked up immediately, plays for exactly 7 days from when dialarr added it, then drops off.

The user's "all" idea fits mode 2: point a channel at a brand-new show's folder and it grabs every episode, then keeps only the fresh ones.

## Goals

- New episodes appear on a channel **without manual re-scan**, within seconds-to-minutes of landing on disk.
- "New content" channels maintain a rolling window of the newest items, newest-first.
- The drop-off window is **user-configurable in days**, defaulting to 7.
- The clock starts **when dialarr adds the file to the channel** (stored `addedAt` per episode), not when the file appeared on disk, not per-scan.
- Reuse the existing publish/loop machinery — no new player code, no new item type.
- Works on FUSE/network mounts (nzbdav/rclone, mergerfs) where inotify may be lossy.

## Non-goals

- Not a replacement for the manual "rescan" button (that stays).
- Not a general-purpose file sync tool (no moving/renaming/deleting user files).
- Not a "new content" channel that plays *live* streams (this is still finite-file linear TV).
- Not per-episode user-facing "new" badges (that's a UI follow-on, not in this design).

## Constraints

- The library lives on FUSE mounts (rclone/nzbdav at `/mnt/remote/nzbdav`, mergerfs at `/mnt/unionfs`). inotify **works** on both (tested 2026-12-05: events delivered), but FUSE event delivery can be lossy under load or across remounts.
- Episodes need a `duration` to participate in the loop math. The existing `probeDuration` / `durations.json` cache handles this; auto-added episodes must go through the same probe path.
- The transcode cache is keyed by `src`; auto-added episodes share the cache with manually-added ones automatically.
- `saveLineup` / `publishChannel` are synchronous and emit socket events; the monitor must not block the event loop or spam `lineup:update`.
- The monitor runs inside the existing `server.js` process (no new service/container).

## Approaches considered

### A. Pure inotify watch (fs.watch)
Register `fs.watch` on each monitored folder; react to `rename`/`unlink` events by rescanning that folder.

**Trade-off:** Fastest (events fire in ms). inotify **does** work on platti's mounts — verified 2026-12-05: event delivery tested on both `/mnt/remote/nzbdav` (rclone FUSE) and `/mnt/unionfs` (mergerfs), both returned real events. But FUSE event delivery can be lossy under load or across remounts, and a remount (which happens on platti when nzbdav crashes) can silently drop a watch with no error. So a watch alone is too fragile to trust as the only signal. Rejected as the *sole* mechanism; kept as the fast path paired with a poll.

### B. Periodic rescan only (poll every N minutes)
A `setInterval` that re-lists each monitored folder and diffs against the current episode list.

**Trade-off:** Simple, robust across remounts, no inotify dependency. But "every N minutes" is coarse — the user wants "immediately" when a new episode lands. A 5-minute poll means up to 5 minutes of lag. Rejected as the sole mechanism (too slow for the stated UX).

### C. inotify + periodic rescan backstop (recommended)
`fs.watch` on each monitored folder for instant reaction; a periodic rescan (every 2–5 minutes) as a backstop that catches missed events, survives remounts, and reconciles state. The watch is the fast path; the poll is the safety net.

**Trade-off:** Slightly more code (two mechanisms), but it's the only one that's both fast *and* robust. This is what Plex/Emby effectively do (watch + periodic library scan). **Recommended.**

### D. Filesystem event daemon (fanotify/inotify kernel module)
Out of scope — requires kernel modules, doesn't work on FUSE, overkill.

## Design

### Data model

The monitor config lives **on the channel** (`ch.monitor`), not a top-level block — it's a property of the channel, dies with the channel, and the admin already renders per-channel. A channel is either a **grow** channel or a **new-content** channel (`mode`), matching the user's two use cases.

```json
{
  "id": "bob777",
  "name": "Bob's Burgers — New",
  "dial": 777,
  "monitor": {
    "enabled": true,
    "mode": "new",
    "folders": ["/content/Bob's Burgers (2011)"],
    "windowDays": 7
  }
}
```

- `mode: "grow"` — mode 1 (auto-grow a normal channel). Watches the channel's own shows' source folders; no window; new episodes are appended and the channel is re-published.
- `mode: "new"` — mode 2 (new content channel). Watches `folders`; `windowDays` is the drop-off window. Episodes carry `addedAt` (epoch ms) set when dialarr adds them.
- The backstop poll interval is a fixed 3 minutes (not user-facing).

### Per-episode `addedAt`

Each episode in a monitored channel's show gets an `addedAt` field (epoch ms) set when the monitor adds it. For mode 1 (`grow`), `addedAt` is recorded but not used for drop-off — it's informational. For mode 2 (`new`), `addedAt` is the drop-off clock.

Stored in the episode object itself (`{ id, title, src, duration, addedAt }`) so it survives lineup saves and is visible in the admin.

### Monitor loop

```
every 3 minutes (backstop) + on inotify event (debounced 500ms):
  for each channel with monitor.enabled:
    if mode == "grow":
      for each show on the channel:
        re-derive the show's folder from its first episode's src
        scan the folder (reuse rescanLocalEpisodes logic)
        diff against the show's current episodes by src
        for each NEW src: add episode with addedAt = now (append at the end)
        for each src no longer on disk: remove the episode
      if the episode set changed: re-publish (grow: preserve the epoch)
    if mode == "new":
      scan every folder in monitor.folders
      collect all scanned episodes into the channel's new-content show
      stamp addedAt = now only for srcs not already present (re-scan doesn't reset the clock)
      drop episodes whose addedAt is older than windowDays
      sort newest-first by addedAt
      if the episode set changed: re-publish
        (new: fresh epoch when episodes were added — the newest becomes what's running;
         preserve the epoch on drop-only — don't kick the current episode;
         if the windowed list is empty, do NOT publish — keep the last good version)
```

### inotify watch

On monitor start (and on folder add), register `fs.watch(folder, { recursive: false })`. On any event, debounce (500ms) and trigger an immediate rescan of that folder. If the watch throws (FUSE remount, permission), fall back to the next periodic rescan and re-register the watch.

### "New content" channel publishing

A mode-2 channel is re-published on every monitor cycle (or on any change to its episode set). The published playlist is ordered **newest-first** by `addedAt`. The loop math is unchanged — it's still a finite playlist that loops from a fixed timestamp. The "newest-first" order means the most recently added episode plays first, then the next, etc. When an episode drops off (older than `windowDays`), the channel is re-published without it.

### Admin UI

- **Channels tab:** a new "Monitor" section per channel. A checkbox "Monitor folder and update automatically" + a folder picker (browse the library). For mode 1, that's it.
- **New channel type:** a "New content" channel option in the channel-add flow. Asks for: name, dial, folders to watch, window (days, default 7). Creates a mode-2 monitor entry.
- **Monitor status:** in the admin, show which folders are being watched, when the last rescan ran, and how many episodes are in each monitored channel.

### What this does NOT change

- The player, engine, guide, or transcode logic — untouched.
- The manual "rescan" button — stays, still works.
- The publish/loop/position machinery — reused as-is.
- The transcode cache — auto-added episodes share it automatically (keyed by src).

## Decisions recorded during planning

These were open in the draft and are settled in the implementation plan (`docs/superpowers/plans/2026-12-05-library-monitor.md`):

- **Folder picker UI** — reuse the existing library browser tree (plan Task 7).
- **`addedAt` in the admin episode list** — skipped for v1 (YAGNI); the monitor block shows folders + window, not per-episode timestamps.
- **Probe failure on auto-added episodes** — fall back to 1800s and let the next build's `probeShow` correct it; never block the monitor loop (plan Global Constraints).
- **Commercials on mode-2 ("new content") channels** — none in v1; a new-content channel is a clean rolling window of episodes. Grow channels keep whatever commercials their existing manifest already had (the grow re-publish patches the live manifest, it does not rebuild it).
- **inotify debounce** — 500ms (plan Task 6).

## Size

This is a **project** (not a small change): new data model, new monitor loop, new admin UI, new channel type. Estimated ~400–600 lines of new server.js code, ~150 lines of admin.html, plus tests.

## Approaches picked

**C (inotify + periodic rescan backstop)** — the only approach that's both fast (watch) and robust (poll survives remounts and missed events). A and B each fail in one direction; D is out of scope.
