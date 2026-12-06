const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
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

// --- lockout on the three login endpoints (throwaway server) -------------------
{
  const REPO = path.join(__dirname, '..');
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dialarr-lock-'));
  fs.mkdirSync(path.join(TMP, 'data'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'data', 'lineup.json'), JSON.stringify({
    channels: [{ id: 'one', name: 'One', shows: [] }],
    settings: {}, users: [], bumps: [],
  }));
  fs.copyFileSync(path.join(REPO, 'server.js'), path.join(TMP, 'server.js'));
  fs.copyFileSync(path.join(REPO, 'lockout.js'), path.join(TMP, 'lockout.js'));
  fs.copyFileSync(path.join(REPO, 'monitor.js'), path.join(TMP, 'monitor.js'));
  fs.cpSync(path.join(REPO, 'public'), path.join(TMP, 'public'), { recursive: true });
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(TMP, 'node_modules'));
  const PORT = 5249 + (process.pid % 100); // above every other suite's range (≤ 5098)
  const code = `
    require('${TMP}/server.js'); // requiring starts the server (house pattern)
    (async () => {
      const base = 'http://127.0.0.1:${PORT}';
      for (let i = 0; i < 100; i++) { try { await fetch(base + '/api/admin/state'); break; } catch (e) { await new Promise(r => setTimeout(r, 100)); } }
      const j = (r) => r.json();
      const post = (p, b, ck) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(ck ? { cookie: ck } : {}) }, body: JSON.stringify(b) });
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));
      const round = async (p, b, ck) => { // 10 wrong guesses, then report what the 11th attempt gets
        let last = { status: 0, error: '' };
        for (let i = 0; i < 11; i++) {
          const r = await post(p, b, ck);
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
      // 4. remove the ban → correct login works again (remove via the mapped-IPv6 spelling)
      const del = await j(await fetch(base + '/api/admin/bans/::ffff:127.0.0.1', { method: 'DELETE', headers: { cookie: C } }));
      const delMissing = await fetch(base + '/api/admin/bans/8.8.8.8', { method: 'DELETE', headers: { cookie: C } });
      const again = await post('/api/admin/login', { password: 'secret' });
      // 5. the ban list is readable ONLY with the admin cookie
      const anon = await fetch(base + '/api/admin/bans');
      // 6. site login gets the same lockout: set a password, sign in once for a
      //    cookie (chat logins need one — siteGate), then 10 wrong
      await post('/api/admin/settings', { sitePassword: 'viewer' }, C);
      const sl = await post('/api/site/login', { password: 'viewer' });
      const S = (sl.headers.get('set-cookie') || '').split(';')[0];
      const s1 = await round('/api/site/login', { password: 'bad' });
      await sleep(250); // let s1's ban expire, or the chat round would trip on it
      // 7. chat login gets the same lockout (it rides the site cookie from step 6)
      await post('/api/admin/users', { username: 'zed', password: 'pw1234' }, C);
      const u1 = await round('/api/user/login', { username: 'zed', password: 'bad' }, S);
      // 8. a correct SITE login must not reset ADMIN strikes (per-endpoint scoping)
      await sleep(300); // let the chat ban from step 7 lapse
      let a9 = 0;
      for (let i = 0; i < 9; i++) if ((await post('/api/admin/login', { password: 'nope' })).status === 401) a9++;
      const sl2 = await post('/api/site/login', { password: 'viewer' });
      const a10 = await post('/api/admin/login', { password: 'nope' }); // 10th admin strike → temp ban
      const a11 = await post('/api/admin/login', { password: 'nope' }); // must be refused
      const a11j = { status: a11.status, error: (await a11.json().catch(() => ({}))).error || '' };
      console.log(JSON.stringify({ C: !!C, S: !!S, empty, zero400, r1, r2, r3, listed, bannedMsg, del, delMissingStatus: delMissing.status, againOk: again.status === 200, anonStatus: anon.status, s1, u1, a9, sl2Ok: sl2.status === 200, a10s: a10.status, a11: a11j }));
      process.exit(0);
    })().catch((e) => { console.error('ERR', e.message); process.exit(1); });`;
  const out = execFileSync(process.execPath, ['-e', code], {
    cwd: TMP,
    env: { ...process.env, PORT: String(PORT), CONTENT_DIR: path.join(TMP, 'content'), MOVIES_DIR: path.join(TMP, 'movies'), ADMIN_PASSWORD: 'secret', LOCK_BAN_MS: '200,400,600' },
    encoding: 'utf8',
    timeout: 30000,
  });
  const r = JSON.parse(out.trim().split('\n').pop());
  assert.ok(r.S, 'site login sets the site cookie (chat logins need it)');
  assert.ok(r.C, 'admin login sets the cookie');
  assert.deepStrictEqual(r.empty, { bans: {} }, 'ban list starts empty');
  assert.strictEqual(r.zero400, 15, '400 responses never count as strikes');
  assert.strictEqual(r.r1.status, 403, 'after 10 wrong: the 11th attempt is refused');
  assert.match(r.r1.error, /locked|banned/, 'refusal carries a lockout message');
  assert.strictEqual(r.r2.status, 403, 'ban 2: refused again after 10 more wrong');
  assert.strictEqual(r.r3.status, 403, 'ban 3: refused after 10 more wrong');
  assert.ok(r.listed.bans['127.0.0.1'], '3rd ban lands the IP on the persistent list');
  assert.match(r.bannedMsg, /banned/, 'listed IP refused even after the temp ban expired, correct password included');
  assert.match(r.bannedMsg, /bans\.json/, 'the banned message names the escape-hatch file');
  assert.deepStrictEqual(r.del, { ok: true }, 'admin removal (mapped-IPv6 spelling) is ok');
  assert.ok(r.againOk, 'after removal the correct password works again');
  assert.strictEqual(r.delMissingStatus, 404, 'removing an IP that is not banned is a 404');
  assert.strictEqual(r.anonStatus, 401, 'the ban list is admin-only');
  assert.strictEqual(r.s1.status, 403, 'site login: 10 wrong, then refused');
  assert.match(r.s1.error, /locked|banned/, 'site login lockout message');
  assert.strictEqual(r.u1.status, 403, 'chat login: 10 wrong, then refused');
  assert.match(r.u1.error, /locked|banned/, 'chat login lockout message');
  assert.strictEqual(r.a9, 9, 'nine admin strikes accumulate before the ban');
  assert.ok(r.sl2Ok, 'a correct site login succeeds between the admin strikes');
  assert.strictEqual(r.a10s, 401, 'the 10th admin strike — after a site success — triggers the temp ban');
  assert.strictEqual(r.a11.status, 403, 'a site success did not reset the admin strikes: the next attempt is refused');
  assert.match(r.a11.error, /locked|banned/, 'refusal carries a lockout message');
}

// --- admin.html page gate (two throwaway servers) -----------------------------
{
  const REPO = path.join(__dirname, '..');
  const seed = JSON.stringify({ channels: [{ id: 'one', name: 'One', shows: [] }], settings: {}, users: [], bumps: [] });
  const child = (port, adminPw, body) => {
    const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dialarr-gate-'));
    fs.mkdirSync(path.join(TMP, 'data'), { recursive: true });
    fs.writeFileSync(path.join(TMP, 'data', 'lineup.json'), seed);
    fs.copyFileSync(path.join(REPO, 'server.js'), path.join(TMP, 'server.js'));
    fs.copyFileSync(path.join(REPO, 'lockout.js'), path.join(TMP, 'lockout.js'));
    fs.copyFileSync(path.join(REPO, 'monitor.js'), path.join(TMP, 'monitor.js'));
    fs.cpSync(path.join(REPO, 'public'), path.join(TMP, 'public'), { recursive: true });
    fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(TMP, 'node_modules'));
    const code = `
      require('${TMP}/server.js');
      (async () => {
        const base = 'http://127.0.0.1:${port}';
        for (let i = 0; i < 100; i++) { try { await fetch(base + '/api/health'); break; } catch (e) { await new Promise(r => setTimeout(r, 100)); } }
        const post = (p, b) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
        ${body}
        process.exit(0);
      })().catch((e) => { console.error('ERR', e.message); process.exit(1); });`;
    return execFileSync(process.execPath, ['-e', code], {
      cwd: TMP,
      env: { ...process.env, PORT: String(port), CONTENT_DIR: path.join(TMP, 'content'), MOVIES_DIR: path.join(TMP, 'movies'), ADMIN_PASSWORD: adminPw },
      encoding: 'utf8',
      timeout: 30000,
    });
  };
  const g = JSON.parse(child(5299 + (process.pid % 100), 'secret', `
      const a1 = await (await fetch(base + '/admin.html')).text();
      // every other spelling of the path must be gated too — express.static would serve the console for these
      const leak = async (p) => (await (await fetch(base + p)).text()).includes('id="tab-channels"');
      const dbl = await leak('//admin.html');
      const enc = await leak('/%61dmin.html');
      const rawGet = (p) => new Promise((resolve, reject) => {
        const rq = require('http').request({ host: '127.0.0.1', port: Number(new URL(base).port), path: p }, (rs) => { let b = ''; rs.on('data', (c) => (b += c)); rs.on('end', () => resolve(b)); });
        rq.on('error', reject); rq.end();
      });
      const dot = (await rawGet('/./admin.html')).includes('id="tab-channels"');
      const updot = (await rawGet('/foo/../admin.html')).includes('id="tab-channels"');
      const login = await post('/api/admin/login', { password: 'secret' });
      const C = (login.headers.get('set-cookie') || '').split(';')[0];
      const a2 = await (await fetch(base + '/admin.html', { headers: { cookie: C } })).text();
      console.log(JSON.stringify({ noAuth: a1, authed: a2, dbl, enc, dot, updot }));`).trim().split('\n').pop());
  const o = JSON.parse(child(5349 + (process.pid % 100), '', `
      const open = await (await fetch(base + '/admin.html')).text();
      console.log(JSON.stringify({ open }));`).trim().split('\n').pop());
  assert.match(g.noAuth, /api\/admin\/login/, 'unauthenticated: the login gate is served');
  assert.doesNotMatch(g.noAuth, /id="tab-channels"/, 'unauthenticated: no console markup leaks');
  assert.doesNotMatch(g.noAuth, /admin-console/, 'unauthenticated: no console markup leaks (js hook)');
  assert.match(g.authed, /id="tab-channels"/, 'authenticated: the console page is served');
  assert.strictEqual(g.dbl, false, '//admin.html: no console leak');
  assert.strictEqual(g.enc, false, 'percent-encoded spelling: no console leak');
  assert.strictEqual(g.dot, false, 'dot-segment spelling: no console leak');
  assert.strictEqual(g.updot, false, 'parent-dir spelling: no console leak');
  assert.match(o.open, /id="tab-channels"/, 'no ADMIN_PASSWORD set: page is open, as today');
}

// --- when a site password is set, the admin page sits BEHIND the site login ------
{
  const REPO = path.join(__dirname, '..');
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dialarr-twogate-'));
  fs.mkdirSync(path.join(TMP, 'data'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'data', 'lineup.json'), JSON.stringify({ channels: [{ id: 'one', name: 'One', shows: [] }], settings: {}, users: [], bumps: [] }));
  fs.copyFileSync(path.join(REPO, 'server.js'), path.join(TMP, 'server.js'));
  fs.copyFileSync(path.join(REPO, 'lockout.js'), path.join(TMP, 'lockout.js'));
  fs.copyFileSync(path.join(REPO, 'monitor.js'), path.join(TMP, 'monitor.js'));
  fs.cpSync(path.join(REPO, 'public'), path.join(TMP, 'public'), { recursive: true });
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(TMP, 'node_modules'));
  const PORT = 5549 + (process.pid % 100);
  const code = `
    require('${TMP}/server.js');
    (async () => {
      const base = 'http://127.0.0.1:${PORT}';
      for (let i = 0; i < 100; i++) { try { await fetch(base + '/api/health'); break; } catch (e) { await new Promise(r => setTimeout(r, 100)); } }
      const post = (p, b, c) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(c ? { cookie: c } : {}) }, body: JSON.stringify(b) });
      const get = (p, c) => fetch(base + p, { headers: c ? { cookie: c } : {} }).then((r) => r.text());
      const before = await get('/admin.html'); // no site password yet: admin gate
      const login = await post('/api/admin/login', { password: 'secret' });
      const C = (login.headers.get('set-cookie') || '').split(';')[0];
      const setSite = (await post('/api/admin/settings', { sitePassword: 'viewer' }, C)).status;
      const anon = await get('/admin.html'); // site password now set, no site cookie
      const anonSpelling = await get('//admin.html');
      const sl = await post('/api/site/login', { password: 'viewer' });
      const S = (sl.headers.get('set-cookie') || '').split(';')[0];
      const siteOnly = await get('/admin.html', S); // site-logged-in, not admin
      const both = await get('/admin.html', S + '; ' + C); // both
      console.log(JSON.stringify({ before, setSite, anon, anonSpelling, siteOnly, both }));
      process.exit(0);
    })().catch((e) => { console.error('ERR', e.message); process.exit(1); });`;
  const out = execFileSync(process.execPath, ['-e', code], {
    cwd: TMP,
    env: { ...process.env, PORT: String(PORT), CONTENT_DIR: path.join(TMP, 'content'), MOVIES_DIR: path.join(TMP, 'movies'), ADMIN_PASSWORD: 'secret' },
    encoding: 'utf8',
    timeout: 30000,
  });
  const r = JSON.parse(out.trim().split('\n').pop());
  assert.match(r.before, /api\/admin\/login/, 'no site password set: the admin gate comes first');
  assert.strictEqual(r.setSite, 200, 'the admin can set a site password');
  assert.match(r.anon, /api\/site\/login/, 'site password set + not site-logged-in: the SITE gate is served');
  assert.doesNotMatch(r.anon, /api\/admin\/login/, 'site password set + not site-logged-in: the admin form is hidden');
  assert.doesNotMatch(r.anon, /id="tab-channels"/, 'site password set + not site-logged-in: no console leaks');
  assert.doesNotMatch(r.anonSpelling, /id="tab-channels"/, '//admin.html: site gate too, no console leak');
  assert.match(r.siteOnly, /api\/admin\/login/, 'after site login: the admin gate appears');
  assert.doesNotMatch(r.siteOnly, /id="tab-channels"/, 'site login alone does not open the console');
  assert.match(r.both, /id="tab-channels"/, 'site + admin: the console is served');
}

// --- escape hatch: an owner's edit of data/bans.json takes effect ----------------
{
  const REPO = path.join(__dirname, '..');
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dialarr-hatch-'));
  fs.mkdirSync(path.join(TMP, 'data'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'data', 'lineup.json'), JSON.stringify({ channels: [{ id: 'one', name: 'One', shows: [] }], settings: {}, users: [], bumps: [] }));
  fs.copyFileSync(path.join(REPO, 'server.js'), path.join(TMP, 'server.js'));
  fs.copyFileSync(path.join(REPO, 'lockout.js'), path.join(TMP, 'lockout.js'));
  fs.copyFileSync(path.join(REPO, 'monitor.js'), path.join(TMP, 'monitor.js'));
  fs.cpSync(path.join(REPO, 'public'), path.join(TMP, 'public'), { recursive: true });
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(TMP, 'node_modules'));
  const PORT = 5399 + (process.pid % 100);
  const code = `
    require('${TMP}/server.js');
    (async () => {
      const base = 'http://127.0.0.1:${PORT}';
      for (let i = 0; i < 100; i++) { try { await fetch(base + '/api/health'); break; } catch (e) { await new Promise(r => setTimeout(r, 100)); } }
      const post = (p, b) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));
      for (let r = 0; r < 3; r++) { for (let i = 0; i < 10; i++) await post('/api/admin/login', { password: 'nope' }); await sleep(450); }
      const listed = (await post('/api/admin/login', { password: 'secret' })).status; // refused: on the list
      require('fs').writeFileSync('data/bans.json', '{}'); // the owner deletes the line on the box
      const manual = (await post('/api/admin/login', { password: 'secret' })).status; // must let them back in
      console.log(JSON.stringify({ listed, manual }));
      process.exit(0);
    })().catch((e) => { console.error('ERR', e.message); process.exit(1); });`;
  const out = execFileSync(process.execPath, ['-e', code], {
    cwd: TMP,
    env: { ...process.env, PORT: String(PORT), CONTENT_DIR: path.join(TMP, 'content'), MOVIES_DIR: path.join(TMP, 'movies'), ADMIN_PASSWORD: 'secret', LOCK_BAN_MS: '200,400,600' },
    encoding: 'utf8',
    timeout: 30000,
  });
  const r = JSON.parse(out.trim().split('\n').pop());
  assert.strictEqual(r.listed, 403, 'three bans in a row land the IP on the list');
  assert.strictEqual(r.manual, 200, 'editing data/bans.json on the box lets the owner back in');
}

// --- a corrupt bans.json is preserved, not clobbered ------------------------------
{
  const REPO = path.join(__dirname, '..');
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dialarr-corrupt-'));
  fs.mkdirSync(path.join(TMP, 'data'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'data', 'lineup.json'), JSON.stringify({ channels: [{ id: 'one', name: 'One', shows: [] }], settings: {}, users: [], bumps: [] }));
  fs.writeFileSync(path.join(TMP, 'data', 'bans.json'), 'not json');
  fs.copyFileSync(path.join(REPO, 'server.js'), path.join(TMP, 'server.js'));
  fs.copyFileSync(path.join(REPO, 'lockout.js'), path.join(TMP, 'lockout.js'));
  fs.copyFileSync(path.join(REPO, 'monitor.js'), path.join(TMP, 'monitor.js'));
  fs.cpSync(path.join(REPO, 'public'), path.join(TMP, 'public'), { recursive: true });
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(TMP, 'node_modules'));
  const PORT = 5449 + (process.pid % 100);
  const code = `
    require('${TMP}/server.js');
    (async () => {
      const base = 'http://127.0.0.1:${PORT}';
      for (let i = 0; i < 100; i++) { try { await fetch(base + '/api/health'); break; } catch (e) { await new Promise(r => setTimeout(r, 100)); } }
      const login = await fetch(base + '/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'secret' }) });
      const C = (login.headers.get('set-cookie') || '').split(';')[0];
      await fetch(base + '/api/admin/bans/9.9.9.9', { method: 'DELETE', headers: { cookie: C } }); // any save must not destroy the file
      const bans = (await (await fetch(base + '/api/admin/bans', { headers: { cookie: C } })).json()).bans;
      console.log(JSON.stringify({ bans }));
      process.exit(0);
    })().catch((e) => { console.error('ERR', e.message); process.exit(1); });`;
  const out = execFileSync(process.execPath, ['-e', code], {
    cwd: TMP,
    env: { ...process.env, PORT: String(PORT), CONTENT_DIR: path.join(TMP, 'content'), MOVIES_DIR: path.join(TMP, 'movies'), ADMIN_PASSWORD: 'secret' },
    encoding: 'utf8',
    timeout: 30000,
  });
  const r = JSON.parse(out.trim().split('\n').pop());
  assert.deepStrictEqual(r.bans, {}, 'an unreadable ban list starts empty rather than guessing');
  assert.ok(fs.readdirSync(path.join(TMP, 'data')).some((f) => f.startsWith('bans.json.corrupt-')), 'the corrupt bans.json is moved aside, not overwritten');
}

// --- the locked message pluralises hours ------------------------------------------
{
  const REPO = path.join(__dirname, '..');
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dialarr-plural-'));
  fs.mkdirSync(path.join(TMP, 'data'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'data', 'lineup.json'), JSON.stringify({ channels: [{ id: 'one', name: 'One', shows: [] }], settings: {}, users: [], bumps: [] }));
  fs.copyFileSync(path.join(REPO, 'server.js'), path.join(TMP, 'server.js'));
  fs.copyFileSync(path.join(REPO, 'lockout.js'), path.join(TMP, 'lockout.js'));
  fs.copyFileSync(path.join(REPO, 'monitor.js'), path.join(TMP, 'monitor.js'));
  fs.cpSync(path.join(REPO, 'public'), path.join(TMP, 'public'), { recursive: true });
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(TMP, 'node_modules'));
  const PORT = 5499 + (process.pid % 100);
  const code = `
    require('${TMP}/server.js');
    (async () => {
      const base = 'http://127.0.0.1:${PORT}';
      for (let i = 0; i < 100; i++) { try { await fetch(base + '/api/health'); break; } catch (e) { await new Promise(r => setTimeout(r, 100)); } }
      const post = (p, b) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
      for (let i = 0; i < 10; i++) await post('/api/admin/login', { password: 'nope' });
      const r = await post('/api/admin/login', { password: 'nope' });
      const j = (await r.json().catch(() => ({})));
      console.log(JSON.stringify({ status: r.status, error: j.error || '' }));
      process.exit(0);
    })().catch((e) => { console.error('ERR', e.message); process.exit(1); });`;
  const out = execFileSync(process.execPath, ['-e', code], {
    cwd: TMP,
    env: { ...process.env, PORT: String(PORT), CONTENT_DIR: path.join(TMP, 'content'), MOVIES_DIR: path.join(TMP, 'movies'), ADMIN_PASSWORD: 'secret', LOCK_BAN_MS: '5400000' },
    encoding: 'utf8',
    timeout: 30000,
  });
  const r = JSON.parse(out.trim().split('\n').pop());
  assert.strictEqual(r.status, 403, 'after 10 wrong: refused');
  assert.match(r.error, /locked — try again in 2 hours/, 'a 90-minute ban says "2 hours", not "2 hour"');
}
