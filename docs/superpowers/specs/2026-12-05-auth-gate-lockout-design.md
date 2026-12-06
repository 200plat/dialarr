# Admin page gate + brute-force lockout — Design

**Date:** 2026-12-05
**Status:** Approved 2026-12-05 (Adam)
**Author:** Claude Code

## Intent

Dialarr boxes sit on the open internet with a directly exposed port (platti,
itsbutters.uk). Three doors are wide open today:

1. `GET /admin.html` serves the admin console page to **anyone** — it is
   deliberately exempt from the site password (server.js:127). The *data*
   behind it is password-protected, but the page itself is public.
2. All three login endpoints — `/api/admin/login` (server.js:287),
   `/api/site/login` (:298), `/api/user/login` (:321) — accept **unlimited**
   wrong guesses. No counting, no waiting, no bans.
3. Consequence: any password on the box can be brute-forced from anywhere,
   forever, at any rate.

The goal, in the owner's words: *"I don't want people getting into the admin
page or main site when folks want them out."*

## Goals

- **Page gate:** `GET /admin.html` requires the admin password (the
  `ADMIN_PASSWORD` env, not the site password) before the console HTML is
  served. The gate page looks like the existing site gate (GATE_HTML,
  server.js:109-118) and says "admin password". If `ADMIN_PASSWORD` is not
  set, the page is open — exactly as today.
- **Strike lockout, per IP, on all three logins:** 10 wrong guesses → temp
  ban. Bans escalate: ban 1 = 10 min, ban 2 = 1 hr, ban 3 = 5 hrs. Three
  temp bans in a row (no successful login between) → the IP lands on a
  **persistent ban list**.
- **Ban list survives restarts** (a restart must not un-ban anyone) and the
  owner can remove entries from the admin console.

## Non-goals

- No CAPTCHA, no proxy/CDN fingerprinting, no "behind a proxy" IP trust —
  the box exposes the port directly; owner: "we dont have to get that
  complex atm".
- No kicking out already-logged-in sessions. A ban stops **new logins**; it
  does not evict existing tokens (tokens are in-memory Maps not tied to IPs;
  revocation is a separate job).
- `ADMIN_PASSWORD` stays a plaintext env comparison. The lockout caps the
  brute-force rate, which is the fix asked for; hashing the env password is
  a separate hardening and is skipped.
- No per-account (per-username) lockout for chat — the IP is the unit,
  matching "added to a ban list that I as admin can remove".

## Constraints

- No new npm dependencies (house rule).
- Direct port exposure, no reverse proxy → `req.ip` (≡
  `req.socket.remoteAddress`; no `trust proxy` set anywhere) is the real
  client IP, or the ISP's CGNAT address.
- Ban state that "the admin can remove" must be durable: `data/`, not
  memory.
- The three login handlers are the only brute-force surface; 400 responses
  ("no site password is set", "ADMIN_PASSWORD is not set") are server
  configuration, not attacks — they do not count as strikes.
- House test pattern: throwaway server child via `execFileSync`,
  `node --check`, and the pure-helper unit style monitor.js already set.

## Approaches considered

### A. Escalating waits (10 min → 1 hr → 5 hrs between tries)
The owner's first sketch. Simple, but the attacker always returns and there
is no state that means "told them out" — nothing to show in the console,
nothing to remove. Superseded by B, which keeps the same durations as the
ban lengths.

### B. Strikes + persistent ban list (chosen)
10 fails → temp ban; 3rd ban in a row → persistent list, admin-removable.
Matches the operator mental model ("a ban list I can remove"), gives a
durable "out" state visible in the console, and the escalating durations
(10 min / 1 hr / 5 hrs) already make the attacker's cost climb. Owner
picked this one.

### C. CAPTCHA / third-party (Cloudflare et al.)
No reverse proxy in front to put one on, new dependency (against the house
rule), and it changes the viewer experience of a TV page. Overkill for
"get this IP out".

### Page gate: login page vs 404
A 404 hides the console's existence but the owner *knows* the URL and wants
to log in, not to discover invisibility — and it loses the server's error
text ("locked — try again in 9 min"). A login page reuses the existing
GATE_HTML pattern one-for-one, including its built-in error display.
**Login page wins.**

## Design

### Data model

`data/bans.json` (new file, written atomically like the other data files):

```json
{ "1.2.3.4": 1764950000000, "9.9.9.9": 1764950100000 }
```

IP → millisecond timestamp it was added (the timestamp is for display in
the console: "since when"). Absent file = nobody banned.

In-memory strike state (per IP, lost on restart by design — a restart
clears *temp* strikes, never the ban list): `{ fails: n, bans: n, bannedUntil: ms }`.

### Lockout state machine (pure, in a new `lockout.js` like `monitor.js`)

- `check(ip, state, banned, now)` → `{ status: 'ok' | 'banned' | 'locked', bannedUntil }`
  - IP in `banned` → `banned` (hard, until removed — no expiry).
  - else `bannedUntil > now` → `locked` (temp ban still running).
  - else `ok`.
- `fail(ip, state, now, durations)` — on a wrong-credential login:
  `fails++`; when `fails >= 10`: `bans++`, `bannedUntil = now + durations[bans-1]`,
  `fails = 0`; when `bans` reaches 3 the caller adds the IP to the ban list
  and clears its in-memory state.
- `ok(ip, state)` — on success: clear `fails`, `bans`, `bannedUntil` (a
  success breaks the "in a row" streak).
- `purge(ip, state, banned)` — admin removal: delete from the ban list and
  clear in-memory state, fresh start.
- `durations` = `[10 min, 1 hr, 5 hrs]`, overridable for tests via one env
  var: `LOCK_BAN_MS=1,2,3` (comma-separated ms). Production never sets it.
- IP key: `req.ip` with a `::ffff:` prefix stripped (so `1.2.3.4` and its
  IPv6-mapped spelling are one key).

### server.js wiring

1. **Admin gate** — `app.get('/admin.html')` registered *before*
   `express.static` (which currently serves the file, server.js:140):
   - `!ADMIN_PASSWORD` → `next()` (open, as today).
   - valid admin cookie → `next()` (console HTML serves).
   - else → admin gate page: GATE_HTML with the endpoint/placeholder swapped
     to `/api/admin/login` / "admin password" (factor the two constants from
     one template — the page already renders the server's error text, so
     "locked — try again in 9 minutes" shows for free).
   - The `/admin.htm` redirect (server.js:137) lands on the gate — fine.
2. **Lockout on the three logins** — each handler: `check` first (403
   `{error: 'banned'}` or 403 `{error: 'locked — try again in N minutes'}`);
   on wrong credential → `fail` (and add-to-list on the 3rd ban); on
   success → `ok`. Only the wrong-credential 401 path counts a strike.
3. **Ban list API** (both behind the existing `adminAuth` — its exemptions
   are exact-match, server.js:245, so these are covered):
   - `GET /api/admin/bans` → `{ bans: { ip: addedAt } }`
   - `DELETE /api/admin/bans/:ip` → remove from `data/bans.json` + `purge`
4. `data/bans.json` load/save next to the other data-file helpers; the file
   is seeded as `{}` lazily, no migration.

### Admin UI (public/admin.html, Site tab)

A small "banned IPs" box next to the site password: the list (IP + "since
…"), one **remove** button per row, empty state "nobody's banned". Refresh
on open and after a remove. Two fetch calls, matching the tab's existing
pattern.

### Tests (house pattern)

- **`lockout.js` pure:** 10th fail locks with 10 min; 2nd ban 1 hr; 3rd ban
  → caller list + 5 hrs; success clears the streak; expiry → ok again;
  purge removes list entry and state. Fake `now` throughout.
- **Throwaway server child** (`ADMIN_PASSWORD` set, `LOCK_BAN_MS=1,2,3`):
  - `GET /admin.html` unauthenticated → gate page; authenticated → console
    HTML; `ADMIN_PASSWORD` unset → console HTML directly.
  - 10 wrong admin logins → 11th is 403 locked; after the 1 ms ban, fails
    again → ban 2 → ban 3 → IP appears in `data/bans.json`; attempts after
    "expiry" are still 403 banned; `DELETE /api/admin/bans/:ip` → next
    correct login works.
  - The same 10-fail lockout on `/api/site/login` and `/api/user/login`.
- Full `npm test` stays green.

## What this does NOT change

- The site password gate for viewers (siteGate, server.js:119-134) — the TV
  page still asks the site password; the *admin page* gets its own gate on
  top.
- `/api/lineup` and everything viewer-facing.
- Token/session handling, cookies, `SESSION_MS`.

## Size

Small: one new ~40-line pure module, ~60 lines of server wiring, a small
Site-tab box, tests. No new service, no new dependency.

## Approaches picked

B (strikes + persistent ban list) with login-page gate; durations 10 min /
1 hr / 5 hrs; threshold 10; streak 3 — as the owner specified.
