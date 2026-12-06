# Plugins

Drop a folder here to add a plugin. The core discovers it at boot, shows it in the
**PLUGINS** tab of the admin console (with an on/off switch), and loads its client
files on the viewer page when it's enabled. `trivia/` is the reference plugin —
start from it.

## A plugin is a folder

```
plugins/<name>/
  index.js       required — the manifest + server routes
  client.js      optional — browser code, runs on the viewer page
  admin.html     optional — a settings page, shown under the PLUGINS tab
  styles.css     optional — extra CSS for client.js / admin.html
```

Only `index.js` is required. `client.js`/`admin.html`/`styles.css` are the only files
served to the browser (whitelisted); everything else in the folder stays on the server.

## `index.js` — the manifest

```js
module.exports = {
  name: 'trivia',                       // must match the folder name
  version: '1.0.0',
  description: 'one line shown in the admin',
  defaultEnabled: true,                 // on until the admin flips it off
  viewerSettings: { triviaEmojis: ['✅', '❌', '🤔', '🎉'] }, // merged into /api/settings
  registerRoutes(app, ctx) { /* optional: define server routes */ },
};
```

`viewerSettings` is the plugin's public settings. For each enabled plugin the core puts
an entry under `settings.plugins.<name>` in `/api/settings`, filled from the admin's
choice (see below) or these defaults. Read them in `client.js` off `DIAL.settings`.

## `registerRoutes(app, ctx)` — server side

Express routes you add here are registered at boot for enabled plugins only. `ctx` gives
you:

| `ctx` field        | what it is                                                        |
|--------------------|-------------------------------------------------------------------|
| `io`               | the socket.io server (emit events to viewers)                     |
| `dataDir`          | `data/plugins/<name>/` — put the plugin's state files here         |
| `isEnabled()`      | live: is the plugin on right now? Gate viewer-facing routes on it  |
| `setting(k, dflt)` | read one admin-set setting                                        |
| `setSetting(k, v)` | write one admin-set setting (persisted to `data/plugins.json`)    |

Routes under `/api/admin/` are password-gated automatically. A viewer-facing route should
check `isEnabled()` and serve nothing when the plugin is off, so a mid-session toggle stops
it immediately. Toggling *routes* live is a v1 limit (routes register at boot), but the
`isEnabled()` guard handles the "off" case with no restart.

## `client.js` — the DIAL registry

`client.js` is a self-contained IIFE. It registers into `window.DIAL` (created by the core)
and reads core services off it. No build step, no shared imports.

```js
(function () {
  if (!window.DIAL) return;
  const $ = DIAL.$;                       // $ = element-by-id helper

  // hooks — push handlers; the core calls them at the right moments
  DIAL.break.push((ctx) => { /* ctx: {kind, ch, ...} — return true to own the break slot */ });
  DIAL.content.push((ctx) => { /* kind: 'video' | 'offair' — break is over */ });
  DIAL.quickbuttons.push(() => [          // answer/react buttons for the bottom row
    { emoji: '✅', title: 'vote A', cls: 'vote', onclick: () => {} },
  ]);

  // core services
  DIAL.settings;                          // the live /api/settings object
  DIAL.identity();                        // the viewer's stable id (name or anon id)
  DIAL.chatPost(text);                    // put text in chat and send it
})();
```

- **`break`** — the core fires this for each break slot. `ctx.kind` is `'bump'` or
  `'commercial'` (with `ch`, and for commercials `si`/`total`/`isLast`). Return `true` to
  own the slot (the core skips its fallback card); return `false` to let the core draw the
  bump/ad card (then you may overlay it, e.g. swap the card for your box).
- **`content`** — fired when real video starts or the channel goes off air (`ctx.kind`).
  Hide anything a break showed here.
- **`quickbuttons`** — return an array of `{emoji, title, cls, onclick}`; they're prepended
  to the react row, in front of the generic reacts.

Make the client self-contained: build your own DOM/CSS and state, and guard with
`if (!window.DIAL) return;` so it no-ops if the core isn't there.

## `admin.html` — the settings page

A standalone HTML page shown in an **iframe** under the PLUGINS tab when the admin clicks a
plugin's "settings" button. Because it's an iframe it's its own document — use the core's REST
API (`/api/admin/...`, which the admin's session cookie reaches) and link `/style.css` for the
theme. Anything the plugin exposes via `/api/plugins` settings is editable here with
`POST /api/plugins { name, settings: { ... } }`.

## Enabling, settings, state

- **Enable/disable + settings** live in `data/plugins.json` (managed by the admin; not by hand).
- **Plugin state** (like trivia's questions) goes in the plugin's own `dataDir`
  (`data/plugins/<name>/`).
- A plugin's `client.js` is only loaded by the viewer when it's **enabled** *and* has a
  `client.js` — the core asks `/api/plugins` and loads the enabled ones.
