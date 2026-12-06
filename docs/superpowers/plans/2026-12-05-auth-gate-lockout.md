# Auth gate + brute-force lockout — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `admin.html` is served only to a logged-in admin (or when no admin password is set), and all three login endpoints get per-IP strike lockout — 10 wrong guesses → temp ban (10 min / 1 hr / 5 hrs escalating), 3rd ban in a row → persistent ban list the admin can remove from the Site tab.

**Architecture:** One new pure module `lockout.js` (state machine, same shape as `monitor.js` — pure functions, no fs). `server.js` owns the in-memory strike map, `data/bans.json` (the `durs()`/`durPersist()` pattern), the lockout wiring in the three login handlers, two ban-list API routes, and the `/admin.html` gate route in front of `express.static`. `public/admin.html` gains a small banned-IPs box in the Site tab.

**Tech Stack:** Node + Express, zero new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-05-auth-gate-lockout-design.md`

## Global Constraints

- No new npm dependencies (house rule).
- Pinned numbers (spec): **10 fails per ban**; durations **10 min / 1 hr / 5 hrs**; **3rd ban in a row** → persistent list. `LOCK_BAN_MS` env (comma-separated ms) is a **test-only** override of the durations; production never sets it.
- Ban list is durable: `data/bans.json`, shape `{ "<ip>": <addedAtMs> }`. Strike state is in-memory only (a restart clears temp strikes, never the list).
- Only **wrong-credential 401s** count as strikes. 400s ("no site password is set", "ADMIN_PASSWORD is not set") are configuration, not attacks — they never count.
- IP key: `req.ip` with a `::ffff:` prefix stripped (no `trust proxy` is set; the box exposes the port directly).
- A successful login clears that IP's strike state ("in a row" streak).
- House test style: `scripts/test-*.js`, plain `node` + `assert`, top-to-bottom; endpoint tests use the throwaway-server child (copy `server.js` + deps into a mkdtemp dir, symlink `node_modules`, `require()` the copied server, poll until it answers, print one JSON line, parent parses the last line and asserts).
- New test script is appended to the `npm test` chain in `package.json`.
- Commit messages end with the trailer: `Co-Authored-By: Claude Code <noreply@anthropic.com>`.
- Do NOT touch: `siteGate` behavior for viewers, token/session handling, `/api/lineup`, or any monitor code.

## Review Focus

Input classes the spec implies but no task's tests exercise, most-likely-to-bite first:

1. **Owner self-lockout** — the admin mistypes their own password 10× from home → their IP is on the ban list → they cannot log in to remove it (removal requires an admin login). Expected: no backdoor, but the recovery path is *visible* — the UI copy and README name `data/bans.json` on the box as the escape hatch. Pinned in Task 4 (copy asserts the recovery text is present).
2. **CGNAT collateral** — ISP shared NAT: one abuser's 10 fails locks out everyone behind that IP. Expected: owner removes the entry and everyone behind the IP is free; temp bans max at 5 hrs. Inherent to IP-keying (spec non-goal), no test possible.
3. **Strike-map growth** — a rotating-IP scanner leaves one in-memory record per IP that failed 1–9×; the ban list grows by one entry per 30 fails. Expected: bounded in practice (a restart clears strikes; the owner prunes the list). No cap code — the cost of an entry is a few dozen bytes.
4. **Ban list read without auth** — `GET /api/admin/bans` must not leak the list to anonymous callers. Pinned in Task 2 (unauthenticated GET → 401 test).
5. **Locked-owner message quality** — a locked IP must get "locked — try again in N …", not "wrong password", so the gate page (which renders the server's `error` verbatim) tells them when to try. Pinned in Task 2 (403 body message assertions).

---

### Task 1: `lockout.js` — pure strike state machine

**Files:**
- Create: `lockout.js` (repo root, next to `monitor.js`)
- Test: `scripts/test-lockout.js` (pure section only for now — endpoint sections land in Tasks 2–3)
- Modify: `package.json` (append the new script to the `test` chain)

**Interfaces:**
- Consumes: nothing.
- Produces (all tasks rely on these exact names/signatures):
  - `LOCK.normIp(raw) → string` — `::ffff:` prefix stripped, otherwise unchanged.
  - `LOCK.check(ip, state, banned, now) → { status: 'ok'|'locked'|'banned', bannedUntil: number }`
  - `LOCK.fail(ip, state, now, durations) → { ban: number, bannedUntil: number }` — mutates `state`; `ban` is that IP's ban count after this fail (0 = no ban yet). Caller persists the list entry when `ban === durations.length`.
  - `LOCK.clear(ip, state)` — deletes the IP's record (success and admin-purge both use this).
  - Shapes: `state = { [ip]: { fails: number, bans: number, bannedUntil: ms } }`; `banned = { [ip]: addedAtMs }`. Both are plain objects the caller passes in.
  - Note: `data/bans.json` load/save is **server.js's job** (house split — `monitor.js` is pure, `server.js` owns data files, see `durs()`/`durPersist()` at server.js:2802-2814).

- [ ] **Step 1: Write the failing tests** — create `scripts/test-lockout.js`:

```js
const assert = require('assert');
const LOCK = require('../lockout.js');

const now = 1_700_000_000_000;
const DUR = [600_000, 3_600_000, 18_000_000]; // 10 min, 1 hr, 5 hrs

// --- normIp ---
{
  assert.strictEqual(LOCK.normIp('1.2.3.4'), '1.2.3.4', 'plain IPv4 unchanged');
  assert.strictEqual(LOCK.normIp('::ffff:1.2.3.4'), '1.2.3.4', 'IPv4-mapped IPv6 → IPv4 form');
  assert.strictEqual(LOCK.normIp('2001:db8::1'), '2001:db8::1', 'pure IPv6 unchanged');
}

// --- check ---
{
  const st = {}, banned = {};
  assert.strictEqual(LOCK.check('1.1.1.1', st, banned, now).status, 'ok', 'clean state is ok');
  st['1.1.1.1'] = { fails: 3, bans: 1, bannedUntil: now + 1000 };
  assert.strictEqual(LOCK.check('1.1.1.1', st, banned, now).status, 'locked', 'bannedUntil in the future → locked');
  assert.strictEqual(LOCK.check('1.1.1.1', st, banned, now + 2000).status, 'ok', 'after bannedUntil → ok again');
  delete st['1.1.1.1'];
  banned['1.1.1.1'] = now;
  assert.strictEqual(LOCK.check('1.1.1.1', st, banned, now + 10 * 3600e3).status, 'banned', 'list entry never expires');
}

// --- fail: 10th strike is ban 1 at the first duration ---
{
  const st = {};
  let r;
  for (let i = 0; i < 9; i++) r = LOCK.fail('9.9.9.9', st, now, DUR);
  assert.strictEqual(r.ban, 0, 'no ban before the 10th fail');
  assert.strictEqual(st['9.9.9.9'].fails, 9, 'strikes accumulate');
  r = LOCK.fail('9.9.9.9', st, now, DUR);
  assert.strictEqual(r.ban, 1, '10th fail is ban 1');
  assert.strictEqual(r.bannedUntil, now + DUR[0], 'ban 1 = first duration');
  assert.strictEqual(st['9.9.9.9'].fails, 0, 'strike count resets after a ban');
}

// --- fail: durations escalate; the 3rd ban is flagged for the list ---
{
  const st = {};
  const F = (t) => { for (let i = 0; i < 10; i++) LOCK.fail('8.8.8.8', st, t, DUR); };
  const t2 = now + DUR[0] + 1, t3 = t2 + DUR[1] + 1;
  F(now);
  assert.strictEqual(st['8.8.8.8'].bannedUntil, now + DUR[0], 'ban 1 = 10 min');
  F(t2);
  assert.strictEqual(st['8.8.8.8'].bannedUntil, t2 + DUR[1], 'ban 2 = 1 hr');
  let r; for (let i = 0; i < 9; i++) r = LOCK.fail('8.8.8.8', st, t3, DUR);
  r = LOCK.fail('8.8.8.8', st, t3, DUR);
  assert.strictEqual(r.ban, 3, '3rd ban flagged (=== durations.length → caller lists it)');
  assert.strictEqual(st['8.8.8.8'].bannedUntil, t3 + DUR[2], 'ban 3 = 5 hrs');
}

// --- clear: a success breaks the streak ---
{
  const st = {};
  for (let i = 0; i < 9; i++) LOCK.fail('7.7.7.7', st, now, DUR);
  LOCK.clear('7.7.7.7', st);
  for (let i = 0; i < 9; i++) LOCK.fail('7.7.7.7', st, now, DUR);
  assert.strictEqual(st['7.7.7.7'].bans, 0, 'success in between resets the streak');
  assert.strictEqual(st['7.7.7.7'].fails, 9, 'strikes resume from zero');
}
```

- [ ] **Step 2: Run the tests and watch them fail**

Run: `node scripts/test-lockout.js`
Expected: FAIL — `Cannot find module '../lockout.js'` (the module does not exist yet, so this fails for the right reason).

- [ ] **Step 3: Implement `lockout.js`**

Four exported functions matching the Interfaces block. Approach: `fail` does `rec.fails += 1`; on `rec.fails >= 10` → `rec.bans += 1`, `rec.bannedUntil = now + durations[Math.min(rec.bans, durations.length) - 1]`, `rec.fails = 0`. `check` order: list first, then `bannedUntil > now`, else ok. `clear` = `delete state[ip]`.

- [ ] **Step 4: Run the tests and watch them pass**

Run: `node scripts/test-lockout.js`
Expected: PASS (no output on success, exit 0 — same as `test-monitor.js`).

- [ ] **Step 5: Register in `npm test`**

In `package.json` the `test` script, append ` && node scripts/test-lockout.js` after `node scripts/test-monitor.js`.

Run: `node -e "require('./package.json')"` (JSON still parses) and `npm test`
Expected: full suite green (10 existing + new suite).

- [ ] **Step 6: Commit**

```bash
git add lockout.js scripts/test-lockout.js package.json
git commit -m "$(cat <<'EOF'
feat(security): pure strike state machine (lockout.js)

10 fails per ban, escalating durations, 3rd ban flagged for the
persistent list, success clears the streak. Test-only.

Co-Authored-By: Claude Code <noreply@anthropic.com>
EOF
)"
```

---

### Task 2: server.js — lockout on the three logins + ban-list API

**Files:**
- Modify: `server.js:135-137` (lockout block after the `app.use(siteGate)` line, before the `/admin.htm` redirect), `server.js:287-291` (admin login), `server.js:298-303` (site login), `server.js:321-329` (user login), and after `server.js:297` (ban-list routes)
- Test: `scripts/test-lockout.js` (append endpoint section)

**Interfaces:**
- Consumes: Task 1's `LOCK.*` (exact signatures above).
- Produces:
  - `bans() → object` / `bansPersist()` — `data/bans.json` load/save (mirrors `durs()`/`durPersist()`).
  - `LOCK_STATE` — the in-memory strike map (module-scoped in server.js).
  - `LOCK_DUR` — durations array (env-overridable).
  - `GET /api/admin/bans` → `{ bans: { ip: addedAtMs } }` (behind `adminAuth`).
  - `DELETE /api/admin/bans/:ip` → `{ ok: true }` (behind `adminAuth`; the `:ip` param is echoed verbatim from the list, so no re-normalization).
  - Login endpoints now answer 403 `{ error: 'banned — ask the admin to remove this IP' }` or 403 `{ error: 'locked — try again in N …' }` while locked/banned.

- [ ] **Step 1: Write the failing endpoint test** — append to `scripts/test-lockout.js`. Same throwaway pattern as `scripts/test-monitor.js:211-261`, with these differences: env `ADMIN_PASSWORD: 'secret'` and `LOCK_BAN_MS: '200,400,600'`; the child also copies `lockout.js`; port `5049 + (process.pid % 100)`. Timing contract: each test ban (200/400/600 ms) outlasts a localhost POST round-trip (so the attempt right after a ban is refused) but is shorter than the between-round sleep (so the next round's fails count again). The child script (run in the `execFileSync` child, asserting nothing — the parent asserts from the printed JSON):

```js
require('<TMP>/server.js'); // requiring starts the server (house pattern)
(async () => {
  const base = 'http://127.0.0.1:<PORT>';
  for (let i = 0; i < 100; i++) { try { await fetch(base + '/api/admin/state'); break; } catch (e) { await new Promise(r => setTimeout(r, 100)); } }
  const j = (r) => r.json();
  const post = (p, b, ck) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(ck ? { cookie: ck } : {}) }, body: JSON.stringify(b) });
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const round = async (p, b) => { // 10 wrong guesses, then report what the 11th attempt gets
    let last = { status: 0, error: '' };
    for (let i = 0; i < 11; i++) {
      const r = await post(p, b);
      last = { status: r.status, error: (await r.json().catch(() => ({}))).error || '' };
      if (r.status !== 401) break;
    }
    return last;
  };
  // 1. correct admin login first → cookie C (needed for the admin-gated calls below)
  const login = await post('/api/admin/login', { password: 'secret' });
  const C = (login.headers.get('set-cookie') || '').split(';')[0];
  const empty = await j(await fetch(base + '/api/admin/bans', { headers: { cookie: C } }));
  // 2. 400s must not count: 15 wrong site logins before any site password exists
  let zero400 = 0;
  for (let i = 0; i < 15; i++) if ((await post('/api/site/login', { password: 'x' })).status === 400) zero400++;
  // 3. admin lockout: ban 1, ban 2, then ban 3 which also lands the IP on the list
  const r1 = await round('/api/admin/login', { password: 'nope' });
  await sleep(250);
  const r2 = await round('/api/admin/login', { password: 'nope' });
  await sleep(450);
  const r3 = await round('/api/admin/login', { password: 'nope' });
  const listed = await j(await fetch(base + '/api/admin/bans', { headers: { cookie: C } }));
  await sleep(650); // ban 3's 600 ms temp is over — the LIST must still refuse…
  const bannedMsg = (await j(await post('/api/admin/login', { password: 'secret' }))).error; // …even with the correct password
  // 4. remove the ban → correct login works again
  const del = await j(await fetch(base + '/api/admin/bans/127.0.0.1', { method: 'DELETE', headers: { cookie: C } }));
  const again = await post('/api/admin/login', { password: 'secret' });
  // 5. the ban list is readable ONLY with the admin cookie
  const anon = await fetch(base + '/api/admin/bans');
  // 6. site login gets the same lockout: set a password, then 10 wrong
  await post('/api/admin/settings', { sitePassword: 'viewer' }, C);
  const s1 = await round('/api/site/login', { password: 'bad' });
  await sleep(250); // let s1's ban expire, or the chat round would trip on it
  // 7. chat login gets the same lockout
  await post('/api/admin/users', { username: 'zed', password: 'pw1234' }, C);
  const u1 = await round('/api/user/login', { username: 'zed', password: 'bad' });
  console.log(JSON.stringify({ C: !!C, empty, zero400, r1, r2, r3, listed, bannedMsg, del, againOk: again.status === 200, anonStatus: anon.status, s1, u1 }));
  process.exit(0);
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
```

Parent assertions (after parsing the last line, `r`):

```js
assert.ok(r.C, 'admin login sets the cookie');
assert.deepStrictEqual(r.empty, { bans: {} }, 'ban list starts empty');
assert.strictEqual(r.zero400, 15, '400 responses never count as strikes');
assert.strictEqual(r.r1.status, 403, 'after 10 wrong: the 11th attempt is refused');
assert.match(r.r1.error, /locked|banned/, 'refusal carries a lockout message');
assert.strictEqual(r.r2.status, 403, 'ban 2: refused again after 10 more wrong');
assert.strictEqual(r.r3.status, 403, 'ban 3: refused after 10 more wrong');
assert.ok(r.listed.bans['127.0.0.1'], '3rd ban lands the IP on the persistent list');
assert.match(r.bannedMsg, /banned/, 'listed IP refused even after the temp ban expired, correct password included');
assert.deepStrictEqual(r.del, { ok: true }, 'admin removal is ok');
assert.ok(r.againOk, 'after removal the correct password works again');
assert.strictEqual(r.anonStatus, 401, 'the ban list is admin-only');
assert.strictEqual(r.s1.status, 403, 'site login: 10 wrong, then refused');
assert.match(r.s1.error, /locked|banned/, 'site login lockout message');
assert.strictEqual(r.u1.status, 403, 'chat login: 10 wrong, then refused');
assert.match(r.u1.error, /locked|banned/, 'chat login lockout message');
```

Why the sequence works: `round` counts fails until one lands a ban (its response is still the 401 the design intends — the ban applies to the *next* attempt), then reports the 11th attempt's 403. The sleeps (250/450/650 ms) expire exactly the ban that was just handed out — 10 ms more is enough because the bans are 200/400/600 ms — without expiring the next round's ban, because rounds only start after a sleep. If a round lands on a 401 instead of a 403 at the 11th attempt, a round-trip took longer than the ban: lengthen `LOCK_BAN_MS` (e.g. `500,800,1100`) and the sleeps by the same delta — a test-timing fix, never a product change.

- [ ] **Step 2: Run the tests and watch them fail**

Run: `node scripts/test-lockout.js`
Expected: PASS for the Task 1 pure section, then FAIL/timeout in the child (logins never lock out — `wrong` would be 30, `listed.bans` empty). That is the correct failure.

- [ ] **Step 3: Wire the lockout into `server.js`**

Insert after `app.use(siteGate);` (server.js:135), before the `/admin.htm` redirect:

```js
// --- brute-force lockout: strikes per IP on the login endpoints; the 3rd ban
// --- is persistent (data/bans.json) so a restart never un-bans anyone
const LOCK = require('./lockout.js');
const BAN_STORE = path.join(DATA, 'bans.json');
const LOCK_STATE = {};
let BANS = null;
function bans() { if (BANS === null) { try { BANS = JSON.parse(fs.readFileSync(BAN_STORE, 'utf8')); } catch (e) { BANS = {}; } } return BANS; }
function bansPersist() { try { fs.writeFileSync(BAN_STORE, JSON.stringify(bans())); } catch (e) { console.error('ban list save failed:', e.message); } }
const LOCK_DUR = process.env.LOCK_BAN_MS ? String(process.env.LOCK_BAN_MS).split(',').map((v) => parseInt(v, 10)) : [10 * 60e3, 3600e3, 5 * 3600e3];
const clientIp = (req) => LOCK.normIp(req.ip);
function lockDeny(req, res) {
  const c = LOCK.check(clientIp(req), LOCK_STATE, bans(), Date.now());
  if (c.status === 'banned') { res.status(403).json({ error: 'banned — ask the admin to remove this IP' }); return true; }
  if (c.status === 'locked') {
    const mins = Math.max(1, Math.ceil((c.bannedUntil - Date.now()) / 60000));
    const when = mins < 60 ? mins + ' minute' + (mins > 1 ? 's' : '') : Math.round(mins / 60) + ' hour' + (mins >= 120 ? 's' : '');
    res.status(403).json({ error: 'locked — try again in ' + when });
    return true;
  }
  return false;
}
function lockFail(req) {
  const ip = clientIp(req);
  if (LOCK.fail(ip, LOCK_STATE, Date.now(), LOCK_DUR).ban === LOCK_DUR.length) { bans()[ip] = Date.now(); bansPersist(); LOCK.clear(ip, LOCK_STATE); }
}
const lockOk = (req) => LOCK.clear(clientIp(req), LOCK_STATE);
```

`DATA` is defined at server.js:14, so this placement is safe. Then modify the three handlers — the pattern is identical in each, shown for the admin login (server.js:287-291):

```js
app.post('/api/admin/login', (req, res) => {
  if (lockDeny(req, res)) return;
  if (!ADMIN_PASSWORD) return res.status(400).json({ error: 'ADMIN_PASSWORD is not set' });
  if (String((req.body && req.body.password) || '') === ADMIN_PASSWORD) { lockOk(req); setCookie(res, 'admin', newToken(adminTokens), false); return res.json({ ok: true }); }
  lockFail(req);
  res.status(401).json({ error: 'wrong password' });
});
```

Site login (server.js:298-303): `lockDeny` first; `lockOk(req)` on the `checkPassword` success branch; `lockFail(req)` before the 401.
User login (server.js:321-329): `lockDeny` first; `lockOk(req)` before `setCookie(res, 'user', …)`; `lockFail(req)` before the 401 (the wrong-username and wrong-password paths share that one 401 line — both count, which is correct: username enumeration is part of the brute-force surface).

Add the ban-list routes after the `/api/admin/logout` route (server.js:297):

```js
app.get('/api/admin/bans', (req, res) => res.json({ bans: bans() }));
app.delete('/api/admin/bans/:ip', (req, res) => {
  delete bans()[req.params.ip];
  bansPersist();
  LOCK.clear(req.params.ip, LOCK_STATE);
  res.json({ ok: true });
});
```

Both sit under the existing `app.use('/api/admin', adminAuth)` (server.js:249) — its exemptions are exact-match (server.js:245), so both are protected.

- [ ] **Step 4: Run the tests and watch them pass**

Run: `node scripts/test-lockout.js`
Expected: PASS — pure section + endpoint section, no `ERR` line.

Run: `npm test`
Expected: full suite green.

- [ ] **Step 5: Commit**

```bash
git add server.js scripts/test-lockout.js
git commit -m "$(cat <<'EOF'
feat(security): per-IP strike lockout on all logins + ban list API

10 wrong guesses -> temp ban (10min/1hr/5hrs); 3rd ban in a row ->
persistent data/bans.json list. GET/DELETE /api/admin/bans. 400
responses never count; a success resets the streak.

Co-Authored-By: Claude Code <noreply@anthropic.com>
EOF
)"
```

---

### Task 3: server.js — the `admin.html` page gate

**Files:**
- Modify: `server.js:109-118` (factor `GATE_HTML` into `gateHtml()`), `server.js:137-140` (gate route before `express.static`)
- Test: `scripts/test-lockout.js` (append gate section)

**Interfaces:**
- Consumes: `liveToken`, `cookie`, `adminTokens` (server.js:80-92), `ADMIN_PASSWORD` (server.js:78).
- Produces: `ADMIN_GATE_HTML` (the admin login page); `gateHtml(endpoint, placeholder, heading)` — the two existing gates become `gateHtml('/api/site/login','site password','🔒 PASSWORD REQUIRED')` (byte-identical output to today's `GATE_HTML`) and `gateHtml('/api/admin/login','admin password','🔒 ADMIN — PASSWORD REQUIRED')`.

- [ ] **Step 1: Check nothing pins the gate's exact markup**

Run: `grep -rn "PASSWORD REQUIRED\|GATE_HTML" scripts/ server.js public/ | grep -v "server.js:1[01][0-9]:"`
Expected: if a test asserts on the gate HTML, the refactor must keep the *site* gate's output byte-identical (it does — same template, same args). If `test-perf.js` or similar pins the page weight of the gate, note the exact budget before editing.

- [ ] **Step 2: Write the failing tests** — append to `scripts/test-lockout.js`. Two throwaway children, same harness as Task 2 (copy `server.js`, `lockout.js`, `public`; seed `data/lineup.json` with `{ channels: [{ id: 'one', name: 'One', shows: [] }], settings: {}, users: [], bumps: [] }`):

Child A (`ADMIN_PASSWORD: 'secret'`, port `4949 + (process.pid % 100)`):

```js
const a1 = await (await fetch(base + '/admin.html')).text();
const login = await post('/api/admin/login', { password: 'secret' });
const C = (login.headers.get('set-cookie') || '').split(';')[0];
const a2 = await (await fetch(base + '/admin.html', { headers: { cookie: C } })).text();
console.log(JSON.stringify({ noAuth: a1, authed: a2 }));
```

Child B (`ADMIN_PASSWORD: ''`, port `4999 + (process.pid % 100)`):

```js
const open = await (await fetch(base + '/admin.html')).text();
console.log(JSON.stringify({ open }));
```

Parent assertions (children A/B results as `g` / `o`):

```js
assert.match(g.noAuth, /api\/admin\/login/, 'unauthenticated: the login gate is served');
assert.doesNotMatch(g.noAuth, /id="tab-channels"/, 'unauthenticated: no console markup leaks');
assert.doesNotMatch(g.noAuth, /admin-console/, 'unauthenticated: no console markup leaks (js hook)');
assert.match(g.authed, /id="tab-channels"/, 'authenticated: the console page is served');
assert.match(o.open, /id="tab-channels"/, 'no ADMIN_PASSWORD set: page is open, as today');
```

- [ ] **Step 3: Run the tests and watch them fail**

Run: `node scripts/test-lockout.js`
Expected: the new gate assertions FAIL — `noAuth` currently contains the console markup (the page is served to everyone).

- [ ] **Step 4: Implement the gate**

Replace the `GATE_HTML` constant (server.js:109-118) with `gateHtml(endpoint, placeholder, heading)` returning the same single template (the `<h1>`, `placeholder="…"` and `fetch('…')` become the three parameters; keep every other byte — styles, the error-rendering script — identical), then:

```js
const GATE_HTML = gateHtml('/api/site/login', 'site password', '🔒 PASSWORD REQUIRED');
const ADMIN_GATE_HTML = gateHtml('/api/admin/login', 'admin password', '🔒 ADMIN — PASSWORD REQUIRED');
```

Insert the route after the `/admin.htm` redirect (server.js:137) and before `express.static` (server.js:140) — a route registered before the static middleware wins:

```js
app.get('/admin.html', (req, res, next) => {
  if (!ADMIN_PASSWORD || liveToken(adminTokens, cookie(req, 'admin'))) return next();
  res.type('html').send(ADMIN_GATE_HTML);
});
```

- [ ] **Step 5: Run the tests and watch them pass**

Run: `node scripts/test-lockout.js`
Expected: PASS — all three sections (pure, lockout, gate).

Run: `npm test`
Expected: full suite green (this also re-proves the site gate still renders, via any existing gate coverage and the perf suite's page checks).

- [ ] **Step 6: Commit**

```bash
git add server.js scripts/test-lockout.js
git commit -m "$(cat <<'EOF'
feat(security): gate the admin.html page itself on the admin password

Unauthenticated GET /admin.html now gets a login page (same look as the
site gate) instead of the console markup. ADMIN_PASSWORD unset leaves
the page open, as before.

Co-Authored-By: Claude Code <noreply@anthropic.com>
EOF
)"
```

---

### Task 4: Site-tab banned-IPs box + README

**Files:**
- Modify: `public/admin.html:79-82` (inside the SITE ACCESS section, after `#site-pw-state`) and the JS near `loadSitePw` (admin.html:1523)
- Modify: `README.md:154` (the Site tab line)

**Interfaces:**
- Consumes: Task 2's `GET /api/admin/bans` → `{ bans: {ip: addedAtMs} }` and `DELETE /api/admin/bans/:ip` → `{ ok: true }`.
- Produces: DOM ids `banned-list` and `banned-help`; `loadBanned()` (admin.html local).

- [ ] **Step 1: Add the UI block** — inside the SITE ACCESS `<section>`, after the `#site-pw-state` line (admin.html:81):

```html
      <div style="margin-top:1rem">
        <h2>banned IPs — locked out after repeated wrong passwords</h2>
        <div id="banned-list" style="font-size:.85rem"></div>
        <div class="status" id="banned-help" style="margin-top:.4rem">removing one lets it back in — locked yourself out? edit <code>data/bans.json</code> on the box and delete the line</div>
      </div>
```

(The recovery line is the Review-Focus #1 pin: it must be in the copy.)

JS — next to `loadSitePw()` (admin.html:1523), following that block's existing pattern (`fetch`, `setStatus`, `$()`):

```js
  async function loadBanned() {
    const box = $('banned-list');
    try {
      const b = (await (await fetch('/api/admin/bans')).json()).bans;
      const ips = Object.keys(b).sort();
      if (!ips.length) { box.innerHTML = '<span class="status">nobody’s banned</span>'; return; }
      box.innerHTML = ips.map((ip) =>
        '<div class="row" style="margin-top:.3rem;align-items:center"><code style="flex:1">' + ip + '</code>' +
        '<span class="status">since ' + new Date(b[ip]).toLocaleString() + '</span>' +
        '<button data-ban="' + ip + '">remove</button></div>').join('');
      box.querySelectorAll('button[data-ban]').forEach((btn) => { btn.onclick = async () => { try { await fetch('/api/admin/bans/' + btn.dataset.ban, { method: 'DELETE' }); } catch (e) { /* offline */ } loadBanned(); }; });
    } catch (e) { box.innerHTML = ''; }
  }
  loadBanned();
```

- [ ] **Step 2: Update the README Site-tab line** (README.md:154)

Old: `| **Site** | the site name, the site password, the theme, and the four boxes at the bottom of the TV page |`
New: `| **Site** | the site name, the site password, the theme, the banned IPs, and the four boxes at the bottom of the TV page |`

- [ ] **Step 3: Verify the suite still passes and the page renders**

Run: `node --check server.js && npm test`
Expected: full suite green (the page-weight suite sees the new block — if it trips a hard budget, the block is the cause; trim the markup, not the budget).

Then verify in a browser (local `npm start` with `ADMIN_PASSWORD` set): Site tab shows "nobody's banned"; after 10 wrong admin logins from the browser, refresh the tab and the IP appears with a working remove button; after removing, the admin login succeeds again. This is the one step no test covers — the copy and the click path.

- [ ] **Step 4: Commit**

```bash
git add public/admin.html README.md
git commit -m "$(cat <<'EOF'
feat(security): banned-IPs list with removal in the Site tab

Shows who is locked out and since when, one remove button per IP, and
the self-lockout escape hatch (edit data/bans.json on the box).

Co-Authored-By: Claude Code <noreply@anthropic.com>
EOF
)"
```

---

## After the plan (owner gates — not tasks)

- Platti deploy for Adam's hands-on test: only on his explicit go (house rule).
- itsbutters.uk live deploy + the public GitHub orphan push: only on his explicit go.
