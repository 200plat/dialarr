# Library Monitor — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a background library monitor that watches folders and grows channels automatically — mode 1 ("grow") appends new episodes to a normal channel; mode 2 ("new content") plays only recently-added items newest-first with a configurable drop-off window (default 7 days), where the clock starts when dialarr adds the episode.

**Architecture:** Monitor config lives on the channel (`ch.monitor`). A `setInterval` backstop (3 min) plus `fs.watch` (instant pickup) scans each watched folder, diffs against the channel's current episodes by `src`, and adds/removes them. Pure logic (diff, window, sort, stamp) lives in a new root-level `monitor.js` that both `server.js` and the test require — the `public/engine.js` precedent. Re-publish only when the episode set changes; grow-mode patches the live manifest (keeping its order + commercials) and preserves the on-air epoch so viewers aren't kicked.

**Tech Stack:** Node.js built-in `fs.watch` (no new deps), existing `rescanLocalEpisodes`/`probeDuration`/`publishChannel` primitives, `public/admin.html` for UI.

**Spec:** `docs/superpowers/specs/2026-12-05-library-monitor-design.md`

## Global Constraints

- No new npm dependencies — built-in `fs.watch` only.
- The monitor runs inside the existing `server.js` process (no new service/container).
- Episodes need a `duration` for the loop math — auto-added episodes get their duration from the existing `probeDuration` path; if the probe fails, fall back to 1800s (the existing `probeShow` fallback) and let the next build correct it.
- The transcode cache is keyed by `src`; auto-added episodes share it automatically.
- `saveLineup`/`publishChannel` are synchronous and emit socket events; the monitor must not block the event loop or spam `lineup:update`.
- The library lives on FUSE/network mounts (nzbdav/rclone, mergerfs). inotify **works** here (tested 2026-12-05: real events on both `/mnt/remote/nzbdav` and `/mnt/unionfs`), but FUSE delivery can be lossy — the watch is the fast path, the periodic rescan is the safety net.
- The clock starts **when dialarr adds the file to the channel** (`addedAt` epoch ms on the episode), not when the file appeared on disk, not per-scan.
- The drop-off window is **user-configurable in days**, defaulting to 7.
- A file deleted then re-added counts as new (fresh `addedAt`).
- A folder that cannot be read (unmounted/permissions) is skipped, never treated as "all episodes deleted."
- No Tunarr/model-bay names or attribution anywhere.
- Commit messages end with `Co-Authored-By: Claude Code <noreply@anthropic.com>`.

## Review Focus

- A file sitting on disk for days before monitoring is enabled counts as "new" from the moment dialarr first sees it (not its mtime). → pinned by Task 2 test.
- A file deleted then re-added counts as new. → pinned by Task 2 test.
- Re-publishing must not kick viewers or wipe a grow channel's commercials/order: grow-mode patches the live manifest and preserves the epoch; only re-publish when the episode set actually changes. → pinned by Task 5 test.
- A mode-2 channel with zero in-window episodes must not error or blank the channel — it holds the last good version. → pinned by Task 5 test.
- A folder that disappears (unmounted/deleted) must not crash the monitor, wipe the channel, or stop other channels. → pinned by Task 6 test.
- A file over `transcodeMaxSourceHeight` is still added to the channel (the transcode store flags it `too_large` later; the episode must exist). → pinned by Task 3 test.

---

### Task 1: Pure monitor logic module (`monitor.js`)

**Files:**
- Create: `monitor.js` (repo root, alongside `server.js`)
- Test: `scripts/test-monitor.js` (new)
- Modify: `package.json` (add `test-monitor` to the `test` script chain)

**Interfaces:**
- Consumes: nothing (pure functions).
- Produces (all exported via `module.exports`):
  - `diffBySrc(currentEpisodes, scanned) -> { added: Episode[], removedSrc: string[] }`
  - `stampAddedAt(added, now) -> Episode[]` (sets `addedAt = now` on each; returns the same objects)
  - `windowFilter(episodes, now, windowDays) -> Episode[]` (keeps those with `now - addedAt <= windowDays * 86400000`; episodes with no `addedAt` are kept)
  - `sortNewestFirst(episodes) -> Episode[]` (by `addedAt` desc; missing `addedAt` sorts last)
  - `episodeSetChanged(prevItems, nextItems) -> boolean` (true if the `src`-order sequences differ)

The module is the `engine.js` pattern: a plain CommonJS module, no FS, no server imports, so it requires cleanly in both `server.js` and the test.

- [ ] **Step 1: Write the failing test**

`scripts/test-monitor.js` — `require('../monitor.js')` and assert, with `assert`:
- `diffBySrc`: a scanned list with one new src and one removed src returns the right `added`/`removedSrc`.
- `stampAddedAt`: sets `addedAt` to the passed `now` on every added episode (and ignores any pre-existing `addedAt`/mtime).
- `windowFilter`: an episode with `addedAt = now - 8 days` is dropped when `windowDays = 7`, kept when `windowDays = 14`; an episode with no `addedAt` is kept.
- `sortNewestFirst`: orders by `addedAt` desc, missing-`addedAt` last.
- `episodeSetChanged`: `false` for identical src-order, `true` when an src is added/removed/reordered. Include the collision case: `['ab','c']` vs `['a','bc']` must compare **different** (this is why the join uses NUL, not `''`).

- [ ] **Step 2: Run test to verify it fails**

Run: `node scripts/test-monitor.js`
Expected: FAIL — `Cannot find module '../monitor.js'`.

- [ ] **Step 3: Implement `monitor.js`**

Plain CommonJS. Each function is a few lines:
- `diffBySrc`: build a `Set` of `currentEpisodes` srcs and of `scanned` srcs; `added = scanned.filter(e => !cur.has(e.src))`; `removedSrc = currentEpisodes.filter(e => !next.has(e.src)).map(e => e.src)`.
- `stampAddedAt`: `for (const e of added) e.addedAt = now; return added;`
- `windowFilter`: `episodes.filter(e => !e.addedAt || (now - e.addedAt) <= windowDays * 86400000)`
- `sortNewestFirst`: `episodes.slice().sort((a,b) => (b.addedAt||0) - (a.addedAt||0))`
- `episodeSetChanged`: compare `prevItems.map(i=>i.src).join('\u0000')` vs `nextItems.map(i=>i.src).join('\u0000')` — NUL cannot appear in a src, so the join is unambiguous.

- [ ] **Step 4: Run test to verify it passes**

Run: `node scripts/test-monitor.js`
Expected: PASS.

- [ ] **Step 5: Wire into `npm test`**

In `package.json`, append `&& node scripts/test-monitor.js` to the `test` script. Run `npm test` — all suites pass.

- [ ] **Step 6: Commit**

```bash
git add monitor.js scripts/test-monitor.js package.json
git commit -m "feat(monitor): pure monitor logic module (diff, window, sort, stamp)"
```

---

### Task 2: Clock semantics — first-seen, re-add, too-large

**Files:**
- Test: `scripts/test-monitor.js` (extend)

**Interfaces:**
- Consumes: Task 1's `stampAddedAt`, `windowFilter`, `sortNewestFirst`.
- Produces: nothing new — this task pins the *behavior* the user specified, using Task 1's functions. No server.js change.

This task is test-only: it locks the three clock behaviors the user called out, so a later refactor can't silently break them.

- [ ] **Step 1: Write the pinning tests**

Extend `scripts/test-monitor.js`:
- **First-seen, not mtime:** an episode object carrying an old `mtime` but no `addedAt`; `stampAddedAt([ep], Date.now())` sets `addedAt` to now (assert it equals the passed `now`, and that `windowFilter` with a 7-day window keeps it). Proves the clock is "when dialarr added it," not the file's mtime.
- **Deleted then re-added = new:** an episode with `addedAt = now - 3 days` is removed (simulating deletion), then the same src comes back; `stampAddedAt` on the re-added episode sets a fresh `addedAt = now`. Assert the new `addedAt` differs from the old.
- **Too-large still exists:** `windowFilter`/`sortNewestFirst` operate on the episode list regardless of transcode status — an episode is kept/sorted purely by `addedAt`. (The `too_large` flag lives in the transcode store, not here.)

- [ ] **Step 2: Run tests**

Run: `node scripts/test-monitor.js`
Expected: PASS (Task 1's functions already satisfy these; these tests pin the semantics so a refactor can't break them). If any fail, fix `monitor.js` until they pass.

- [ ] **Step 3: Commit**

```bash
git add scripts/test-monitor.js
git commit -m "test(monitor): pin clock semantics — first-seen, re-add, too-large"
```

---

### Task 3: Channel scan + apply (grow / new) in `server.js`

**Files:**
- Modify: `server.js` — add `scanFolder`, `applyGrow`, `applyNew` near `rescanLocalEpisodes` (~line 2914); require `monitor.js` at the top.
- Test: `scripts/test-monitor.js` (extend, for the pure composition) + manual on platti.

**Interfaces:**
- Consumes: `diffBySrc`/`stampAddedAt`/`windowFilter`/`sortNewestFirst` (Task 1), `VIDEO_EXT` (server.js:2647), `natural` (server.js:2648), `srcToAbs` (server.js:21), `probeDuration` (server.js:1094), `CONTENT_DIR`/`MOVIES_DIR`.
- Produces:
  - `scanFolder(absPath) -> { title, src, abs }[] | null` — list one folder non-recursively, `statSync` to follow symlinks (the nzbdav pattern), filter `VIDEO_EXT`, de-dupe mp4-over-mkv like `rescanLocalEpisodes`, return `{title, src, abs}` where `src` is the `/content/`- or `/movies/`-relative path. **Returns `null` (not `[]`) when the folder cannot be read** (unmounted/permissions) — the caller must treat `null` as "skip," never as "empty."
  - `applyGrow(ch) -> { changed, added, removed }` — for each show on `ch`, re-derive its folder from the first episode's `src`, `scanFolder` it; if the scan returns `null`, **skip that show** (do not touch its episodes). Otherwise `diffBySrc`; new episodes get `stampAddedAt(..., Date.now())` and are **appended** to the show's episodes; removed srcs are dropped. A file over `transcodeMaxSourceHeight` is still added.
  - `applyNew(ch) -> { changed, added, removed }` — collect every scanned episode across `ch.monitor.folders` into the channel's single new-content show; a folder that scans `null` is skipped; `stampAddedAt` only for srcs not already present (re-scan doesn't reset the clock); `windowFilter` drops episodes older than `ch.monitor.windowDays`; `sortNewestFirst`.

`applyGrow`/`applyNew` mutate `ch.shows[].episodes[]` in memory and return whether anything changed; the caller (Task 5) saves + publishes. Durations: set from the `durs()` cache if present, else leave `undefined` and probe async via `probeDuration` (do **not** block the loop); a failed probe leaves `undefined` and the next build's `probeShow` fills it.

- [ ] **Step 1: Write the failing test (pure composition)**

Extend `scripts/test-monitor.js`: add a test that simulates `applyNew`'s window math — given a folder scan result and an existing episode list with mixed `addedAt`, the kept set equals `windowFilter(sortNewestFirst(...))`. Also assert `scanFolder` on a missing/unreadable path returns `null` (this needs the FS; do it against a temp dir that doesn't exist).

- [ ] **Step 2: Run test to verify it fails**

Run: `node scripts/test-monitor.js`
Expected: FAIL — `scanFolder`/`applyNew` not defined.

- [ ] **Step 3: Implement `scanFolder` + `require('./monitor.js')` in `server.js`**

`scanFolder` mirrors the file-listing half of `rescanLocalEpisodes` for a single absolute path, returning `abs` too, and returning `null` when `readdirSync` throws. Add `const MON = require('./monitor.js');` near the top.

- [ ] **Step 4: Implement `applyGrow` + `applyNew` in `server.js`**

Follow the Interfaces block. `applyGrow` appends at the end (position-preserving) and skips a show whose scan is `null`; `applyNew` stamps only new srcs, filters the window, sorts newest-first, skips `null` scans. Both return `{changed, added, removed}`.

- [ ] **Step 5: Run tests**

Run: `node scripts/test-monitor.js && npm test`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add server.js scripts/test-monitor.js
git commit -m "feat(monitor): folder scan + grow/new apply logic"
```

---

### Task 4: Per-channel monitor config + admin endpoints

**Files:**
- Modify: `server.js` — config helpers near the lineup helpers (~line 498); admin endpoints near the channel endpoints (~line 2975).
- Test: `scripts/test-monitor.js` (extend).

**Interfaces:**
- Consumes: `loadLineup()`/`saveLineup(l)` (server.js:480/495), `channelById(l, id)` (server.js:502).
- Produces: `getMonitor(ch) -> {enabled, mode, folders[], windowDays} | null`, `setMonitor(channelId, cfg) -> ch`, `listMonitoredChannels() -> ch[]`, `normalizeMonitor(cfg) -> {enabled, mode, folders, windowDays}` (pure).

Channel shape gains `ch.monitor = { enabled: bool, mode: 'grow'|'new', folders: string[], windowDays: number }`. It lives **on the channel** (dies with the channel; the admin renders per-channel). `mode` is per-channel. `windowDays` clamps to `[1, 3650]`, default 7. `folders` is only used by mode `new` (mode `grow` watches the channel's own shows' source folders).

Admin endpoints (behind `adminAuth`): `GET /api/admin/monitor` (all channels' configs), `POST /api/admin/monitor` `{channel, enabled, mode, folders, windowDays}`, `POST /api/admin/monitor/remove` `{channel}`. **After any config change, call `syncWatchers()` (Task 6) so a newly-added folder gets an instant watch, not just the 3-min backstop.**

- [ ] **Step 1: Write the failing test**

Extend `scripts/test-monitor.js`: `normalizeMonitor` defaults `windowDays` to 7 and clamps to `[1, 3650]`, defaults `mode` to `'grow'`, coerces `folders` to an array of strings; `getMonitor` returns `null` when absent or `!enabled`; `listMonitoredChannels` returns only enabled channels. (Test `normalizeMonitor`/`getMonitor`/`listMonitoredChannels` as pure functions where possible; `setMonitor` writes the lineup — test it against a temp lineup file.)

- [ ] **Step 2: Run test to verify it fails**

Run: `node scripts/test-monitor.js`
Expected: FAIL — config helpers not defined.

- [ ] **Step 3: Implement config helpers + endpoints in `server.js`**

Follow the Interfaces block. `normalizeMonitor` is the pure clamping/defaults function (put it in `monitor.js` so it's testable); `getMonitor`/`setMonitor`/`listMonitoredChannels` read/write `ch.monitor` via the lineup.

- [ ] **Step 4: Run tests**

Run: `npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server.js scripts/test-monitor.js monitor.js
git commit -m "feat(monitor): per-channel monitor config + admin endpoints"
```

---

### Task 5: Epoch-safe re-publish

**Files:**
- Modify: `server.js` — add `republishMonitorChannel(ch)` near `publishChannel` (~line 650).
- Test: `scripts/test-monitor.js` (extend, pure comparison via `episodeSetChanged`).

**Interfaces:**
- Consumes: `applyGrow`/`applyNew` (Task 3), `episodeSetChanged` (Task 1), `publishChannel(channelId, {items, startIndex, epochMs, effectiveAtMs})` (server.js:651), `E.activeVersion`, `loadManifest(channelId, v)` (server.js:1709).
- Produces: `republishMonitorChannel(ch) -> { changed, published } | null`.

The correctness rule: **only publish when the episode set changed**, and **preserve the on-air position + the channel's existing shape**.
- **grow:** patch the *currently published manifest*, do not rebuild it. Read the active version's items (`loadManifest`); drop items whose `src` was removed and whose `isAd` is false; **keep every `isAd` item and the existing order**; append the newly-added episodes (from `ch.shows[].episodes`) at the end. Compare old vs new item src-order via `episodeSetChanged`; if unchanged, return `{changed:false}` and do **not** publish. If changed, publish with `epochMs` carried over from the current active version (position stays continuous; appended items land at the loop's end, so the current episode isn't interrupted). This keeps a grow channel's round-robin order and its commercials intact.
- **new:** build the windowed newest-first list (Task 3's `applyNew` output). If any src was *added*, publish with a **fresh** epoch (the channel restarts from the newest episode — "the new episode becomes what's running"). If only drops, publish preserving the epoch. **No commercials in v1** — a new-content channel is a clean rolling window of episodes (recorded decision; commercials on mode-2 are a future ask).
- **new with zero in-window episodes:** do **not** publish (keep the last good version) — a blank channel is worse than a stale one.

- [ ] **Step 1: Write the failing test**

Extend `scripts/test-monitor.js` (pure): assert `episodeSetChanged` returns false for identical src-order and true for an add/remove/reorder, including the `['ab','c']` vs `['a','bc']` collision. The epoch/fresh-epoch and manifest-patch behavior is server-side; pin it with a manual check on platti (Task 6 step 5).

- [ ] **Step 2: Run test to verify it fails**

Run: `node scripts/test-monitor.js`
Expected: FAIL until `episodeSetChanged`'s NUL join is in place (Task 1 already added it — if this passes immediately, the pin is doing its job).

- [ ] **Step 3: Implement `republishMonitorChannel` in `server.js`**

Follow the Interfaces block. Read the current active version's `epochMs` via `E.activeVersion` + `loadManifest`. Grow: patch the manifest (drop removed non-ad srcs, keep ads + order, append new), carry the epoch. New: fresh epoch on additions, preserve on drop-only, skip when the windowed list is empty or the set is unchanged.

- [ ] **Step 4: Run tests**

Run: `npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server.js
git commit -m "feat(monitor): epoch-safe channel re-publish on episode-set change"
```

---

### Task 6: Monitor loop + inotify watch

**Files:**
- Modify: `server.js` — add `monitorTick`, `startMonitor`, `syncWatchers` near `tcTick`'s `setInterval` (~line 3240); wire `startMonitor()` into `server.listen`.
- Test: `scripts/test-monitor.js` (extend) + manual on platti.

**Interfaces:**
- Consumes: `listMonitoredChannels` (Task 4), `applyGrow`/`applyNew` (Task 3), `republishMonitorChannel` (Task 5).
- Produces: `monitorTick() -> Promise<void>`, `startMonitor()`, `syncWatchers()`.

`monitorTick` iterates `listMonitoredChannels()`, runs `applyGrow`/`applyNew` by `ch.monitor.mode`, then `republishMonitorChannel`. Each channel is wrapped in try/catch so one bad folder doesn't stop the others. `startMonitor` sets `setInterval(monitorTick, 180000).unref()` and calls `syncWatchers()`. `syncWatchers` reconciles a module-level `watchers` Map against the current monitored folders: add a debounced (500ms) `fs.watch` for each folder not yet watched, close + drop watchers for folders no longer monitored. On a watch `error` (FUSE remount kills it), drop that watcher and re-register after 5s. `syncWatchers` is called from `startMonitor` and after every monitor config change (Task 4) so a newly-added folder is watched instantly.

- [ ] **Step 1: Write the failing test**

Extend `scripts/test-monitor.js`: assert the per-channel isolation — given two monitored channels where one's apply throws, the other still processes. Keep the per-channel try/catch in a tiny exported helper `runMonitorFor(ch, apply, republish)` in `monitor.js` (`try { const r = apply(ch); if (r && r.changed) republish(ch); return {ok:true,...r}; } catch(e){ return {ok:false, error:e.message}; }`) so it's testable without booting the server.

- [ ] **Step 2: Run test to verify it fails**

Run: `node scripts/test-monitor.js`
Expected: FAIL until `runMonitorFor` exists.

- [ ] **Step 3: Add `runMonitorFor(ch, apply, republish)` to `monitor.js`**

The pure-ish helper above. The loop calls it per channel.

- [ ] **Step 4: Implement `monitorTick`/`startMonitor`/`syncWatchers` in `server.js`**

Follow the Interfaces block. Wire `startMonitor()` into the `server.listen` callback next to `setInterval(tcTick, 60000)`.

- [ ] **Step 5: Manual test on platti**

Deploy to platti. Point a test channel's monitor at a real folder, drop a new file in, confirm it's picked up within seconds (watch) or ≤3 min (backstop); confirm a grow-channel's position isn't kicked and its commercials survive; confirm an episode older than the window drops off; confirm unmounting the folder doesn't wipe the channel.

- [ ] **Step 6: Commit**

```bash
git add server.js monitor.js scripts/test-monitor.js
git commit -m "feat(monitor): monitor loop + inotify watch with rescan backstop"
```

---

### Task 7: Admin UI

**Files:**
- Modify: `public/admin.html` — Channels tab (~line 294); monitor block in the per-channel detail; JS near the rescan-all handler (~line 1347); a monitor indicator in `renderChannelList` (~line 980).

**Interfaces:**
- Consumes: `GET/POST /api/admin/monitor`, `/api/admin/monitor/remove` (Task 4).
- Produces: a "Monitor" block in the channel detail panel; a small indicator on monitored channels in the list.

Idiot-proof per the project rule: one enable checkbox, a mode selector (grow / new content), a folder list with add (reuse the existing library browser) / remove (×), and a window-days field (default 7) shown only in new-content mode. No jargon.

- [ ] **Step 1: Add the monitor block to the channel detail panel**

A `#monitor-block` section: enable checkbox, mode selector, folder list (add via the existing library browser at ~line 1194, remove via ×), window-days input. Render from `GET /api/admin/monitor`.

- [ ] **Step 2: Wire controls to `POST /api/admin/monitor`**

Checkbox/mode/window/folder changes call `setMonitor`; show status via the existing `setStatus` pattern. Add a "monitored" tag in `renderChannelList` for channels with `monitor.enabled`.

- [ ] **Step 3: Manual browser test**

Open the admin, enable monitoring on a channel, add a folder, confirm it persists across reload; create a new-content channel and confirm the window field appears.

- [ ] **Step 4: Commit**

```bash
git add public/admin.html
git commit -m "feat(monitor): admin UI for folder monitoring + new-content channels"
```

---

### Task 8: README note + full integration pass

**Files:**
- Modify: `README.md` — a short "Library behind a remountable mount" section.
- Test: `scripts/test-monitor.js` (final pass) + `npm test`.

The repo's `docker-compose.yml` has no `/mnt` mount and platti's saltbox compose is hand-edited, so the rslave fix has no compose file to live in — document it in the README (the durable, shareable form) and point at `docker-compose.example.yml`.

- [ ] **Step 1: Add the README note**

Explain: if media is behind a FUSE/network mount that can be remounted, mount the parent with `rslave` (like Plex/Emby) so remounts propagate; otherwise the container keeps a stale view and every read fails. Reference `docker-compose.example.yml`.

- [ ] **Step 2: Run the full suite**

Run: `npm test`
Expected: all pass (including `test-monitor`).

- [ ] **Step 3: Deploy to platti (test box) and verify end-to-end**

rsync the changed files to platti, `docker compose up -d --build --force-recreate`, then: create a grow channel + a new-content channel, drop a file in, confirm pickup + drop-off + no viewer kick.

- [ ] **Step 4: Commit**

```bash
git add README.md docs/ docker-compose.example.yml
git commit -m "docs(monitor): rslave mount note + library monitor design/plan/example"
```

---

## Deployment (after platti verification + Adam's go)

1. **itsbutters (live):** rsync the same changed files, apply the `/mnt:/mnt:rslave` mount to itsbutters' live compose **by hand** (it is not a git checkout, same as platti), `docker compose up -d --build --force-recreate`, verify health.
2. **GitHub:** commit everything on `master`, then create a **clean orphan** commit of the full tree and force-push to the `public` remote's `main` (never push `master` — its history holds private channel ids). Confirm `data/`/`.env` are excluded.

## Self-Review

**1. Spec coverage:** clock semantics (Task 2), scan+apply (Task 3), config+endpoints (Task 4), epoch-safe republish (Task 5), loop+watch+backstop (Task 6), admin UI (Task 7), README/compose documentation (Task 8). The Monday→Thursday→7-day→drop-off→next-episode scenario is Tasks 3+5+6. "All episodes of a new show" = mode 2 on one folder. "20 favorite shows, keep it clean" = mode 1.

**2. Step scan:** each step is one action; test steps carry assertions, code steps carry signatures + the one non-obvious decision (append-at-end, addedAt-not-reset, manifest-patch for grow, epoch carry/fresh, duration-deferral, null-scan skip).

**3. Type consistency:** `normalizeMonitor`/`getMonitor`/`setMonitor`/`listMonitoredChannels` (Task 4) → `applyGrow`/`applyNew` (Task 3) → `republishMonitorChannel` (Task 5) → `monitorTick`/`startMonitor`/`syncWatchers` (Task 6). Tasks are in dependency order (config before loop). `ch.monitor` shape is consistent throughout; `addedAt` is epoch ms on the episode object; `scanFolder` returns `null` on unreadable folders.

**4. Review Focus:** each of the six lines is pinned to a task test (Task 2: first-seen/re-add/too-large; Task 5: no-kick + commercials + empty-window; Task 6: missing-folder + per-channel isolation).

**5. Proportion:** signatures, test assertions, and the handful of decisions the implementer can't make alone. Full bodies omitted.
