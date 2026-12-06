const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const MON = require('../monitor.js');

const DAY = 86400000;
const now = 1_700_000_000_000;

// --- diffBySrc ------------------------------------------------------------------
{
  const current = [
    { src: '/content/show/a.mkv' },
    { src: '/content/show/b.mkv' },
  ];
  const scanned = [
    { src: '/content/show/b.mkv' }, // still there
    { src: '/content/show/c.mkv' }, // new
  ];
  const d = MON.diffBySrc(current, scanned);
  assert.deepStrictEqual(d.added.map(e => e.src), ['/content/show/c.mkv'], 'diffBySrc added');
  assert.deepStrictEqual(d.removedSrc, ['/content/show/a.mkv'], 'diffBySrc removedSrc');
}

// --- stampAddedAt ----------------------------------------------------------------
{
  const added = [{ src: '/x.mkv' }, { src: '/y.mkv' }];
  const out = MON.stampAddedAt(added, now);
  assert.strictEqual(out[0].addedAt, now, 'stampAddedAt sets addedAt');
  assert.strictEqual(out[1].addedAt, now, 'stampAddedAt sets addedAt on all');
  // ignores a pre-existing addedAt (re-add counts as new)
  const stale = [{ src: '/z.mkv', addedAt: now - 5 * DAY }];
  assert.strictEqual(MON.stampAddedAt(stale, now)[0].addedAt, now, 'stampAddedAt overwrites old addedAt');
}

// --- windowFilter ----------------------------------------------------------------
{
  const eps = [
    { src: 'fresh', addedAt: now - 1 * DAY },
    { src: 'eight-days', addedAt: now - 8 * DAY },
    { src: 'no-addedAt' },
  ];
  assert.deepStrictEqual(
    MON.windowFilter(eps, now, 7).map(e => e.src),
    ['fresh', 'no-addedAt'],
    'windowFilter drops the 8-day-old, keeps fresh + untimestamped'
  );
  assert.deepStrictEqual(
    MON.windowFilter(eps, now, 14).map(e => e.src),
    ['fresh', 'eight-days', 'no-addedAt'],
    'windowFilter keeps the 8-day-old under a 14-day window'
  );
}

// --- sortNewestFirst ----------------------------------------------------------------
{
  const eps = [
    { src: 'old', addedAt: now - 5 * DAY },
    { src: 'new', addedAt: now },
    { src: 'mid', addedAt: now - 2 * DAY },
    { src: 'untimestamped' },
  ];
  assert.deepStrictEqual(
    MON.sortNewestFirst(eps).map(e => e.src),
    ['new', 'mid', 'old', 'untimestamped'],
    'sortNewestFirst orders by addedAt desc, untimestamped last'
  );
}

// --- episodeSetChanged ----------------------------------------------------------------
{
  const a = [{ src: 'x' }, { src: 'y' }];
  assert.strictEqual(MON.episodeSetChanged(a, [{ src: 'x' }, { src: 'y' }]), false, 'identical order');
  assert.strictEqual(MON.episodeSetChanged(a, [{ src: 'x' }, { src: 'y' }, { src: 'z' }]), true, 'added');
  assert.strictEqual(MON.episodeSetChanged(a, [{ src: 'y' }, { src: 'x' }]), true, 'reordered');
  assert.strictEqual(MON.episodeSetChanged(a, [{ src: 'x' }]), true, 'removed');
  // the collision case: ['ab','c'] vs ['a','bc'] must differ (NUL join, not '')
  assert.strictEqual(MON.episodeSetChanged([{ src: 'ab' }, { src: 'c' }], [{ src: 'a' }, { src: 'bc' }]), true, 'join collision differs');
}

// --- clock semantics (pinned) -------------------------------------------------
// First-seen, not mtime: a file that sat on disk long before monitoring is
// enabled is "new" from the moment dialarr adds it — its mtime is irrelevant.
{
  const ep = { src: '/content/old-mtime.mkv', mtime: now - 100 * DAY };
  const out = MON.stampAddedAt([ep], now);
  assert.strictEqual(out[0].addedAt, now, 'first-seen: addedAt is when dialarr added it, not mtime');
  assert.ok(
    MON.windowFilter([ep], now, 7).some(e => e.src === ep.src),
    'first-seen: fresh under a 7-day window'
  );
}

// Deleted then re-added = new: the re-added episode gets a fresh addedAt.
{
  const oldAddedAt = now - 3 * DAY;
  const readded = MON.stampAddedAt([{ src: '/content/readd.mkv' }], now)[0];
  assert.strictEqual(readded.addedAt, now, 're-add: fresh addedAt');
  assert.notStrictEqual(readded.addedAt, oldAddedAt, 're-add: differs from the removed episode\'s addedAt');
}

// Too-large still exists: the list ops key off addedAt only; the transcode
// "too_large" flag lives in the transcode store, not on the episode here.
{
  const eps = [
    { src: 'too-large', addedAt: now, tooLarge: true },
    { src: 'normal', addedAt: now - 1 * DAY },
  ];
  assert.deepStrictEqual(
    MON.sortNewestFirst(eps).map(e => e.src),
    ['too-large', 'normal'],
    'too-large: sorted purely by addedAt'
  );
  assert.ok(
    MON.windowFilter(eps, now, 7).some(e => e.src === 'too-large'),
    'too-large: kept by window, not by transcode status'
  );
}

// --- Task 3: applyNew window math (pure composition) -------------------------
// A re-scan sees the same files again: only genuinely new srcs get stamped, the
// old addedAt is NOT reset, and the kept set is windowFilter(sortNewestFirst(...)).
{
  const existing = [
    { src: '/content/a/S01E01.mkv', addedAt: now - 3 * DAY },
    { src: '/content/a/S01E02.mkv', addedAt: now - 1 * DAY },
  ];
  const scanned = [
    { src: '/content/a/S01E01.mkv' },
    { src: '/content/a/S01E02.mkv' },
    { src: '/content/a/S01E03.mkv' }, // landed since last scan
  ];
  const d = MON.diffBySrc(existing, scanned);
  assert.deepStrictEqual(d.added.map(e => e.src), ['/content/a/S01E03.mkv'], 'applyNew: only the new src is added');
  MON.stampAddedAt(d.added, now);
  const kept = MON.sortNewestFirst(MON.windowFilter(existing.concat(d.added), now, 7));
  assert.deepStrictEqual(
    kept.map(e => e.src),
    ['/content/a/S01E03.mkv', '/content/a/S01E02.mkv', '/content/a/S01E01.mkv'],
    'applyNew: newest-first after the scan'
  );
  assert.strictEqual(kept[0].addedAt, now, 'applyNew: new episode stamped now');
  assert.strictEqual(kept[2].addedAt, now - 3 * DAY, 'applyNew: re-scan does not reset the old clock');
}

// --- Task 3: scanFolder -------------------------------------------------------
// scanFolder lives in server.js (it needs CONTENT_DIR/MOVIES_DIR), so run it in a
// throwaway temp root, the same way test-live.js runs a server.
{
  const REPO = path.join(__dirname, '..');
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dialarr-mon-'));
  fs.mkdirSync(path.join(TMP, 'data'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'data', 'lineup.json'), JSON.stringify({ channels: [], settings: {}, users: [], bumps: [] }));
  const showDir = path.join(TMP, 'content', "Bob's Burgers");
  fs.mkdirSync(showDir, { recursive: true });
  fs.writeFileSync(path.join(showDir, 'S01E01.mkv'), 'x');
  fs.writeFileSync(path.join(showDir, 'S01E01.mp4'), 'x'); // same video, converted: mp4 wins
  fs.writeFileSync(path.join(showDir, 'S01E02.mkv'), 'x'); // mkv only: kept
  fs.writeFileSync(path.join(showDir, 'notes.txt'), 'x'); // not a video: ignored
  fs.copyFileSync(path.join(REPO, 'server.js'), path.join(TMP, 'server.js'));
  fs.copyFileSync(path.join(REPO, 'monitor.js'), path.join(TMP, 'monitor.js'));
  fs.copyFileSync(path.join(REPO, 'lockout.js'), path.join(TMP, 'lockout.js'));
  fs.cpSync(path.join(REPO, 'public'), path.join(TMP, 'public'), { recursive: true });
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(TMP, 'node_modules'));
  const code = `
    const s = require('${TMP}/server.js');
    console.log(JSON.stringify({
      missing: s.scanFolder('${TMP}/no-such-folder'),
      folder: s.scanFolder('${TMP}/content/Bob\\'s Burgers')
    }));
    process.exit(0);`;
  const out = execFileSync(process.execPath, ['-e', code], {
    cwd: TMP,
    env: {
      ...process.env,
      PORT: String(4499 + (process.pid % 400)),
      CONTENT_DIR: path.join(TMP, 'content'),
      MOVIES_DIR: path.join(TMP, 'movies'),
      ADMIN_PASSWORD: '',
    },
    encoding: 'utf8',
    timeout: 30000,
  });
  const r = JSON.parse(out.trim().split('\n').pop());
  assert.strictEqual(r.missing, null, 'scanFolder: unreadable folder → null (skip, never wipe)');
  assert.deepStrictEqual(r.folder, [
    { title: 'S01E01', src: "/content/Bob's Burgers/S01E01.mp4", abs: path.join(showDir, 'S01E01.mp4') },
    { title: 'S01E02', src: "/content/Bob's Burgers/S01E02.mkv", abs: path.join(showDir, 'S01E02.mkv') },
  ], 'scanFolder: natural order, mp4-over-mkv dedup, {title, src, abs} shape');
}

// --- Task 4: monitor config normalization (pure) ------------------------------
{
  assert.deepStrictEqual(
    MON.normalizeMonitor({}),
    { enabled: false, mode: 'grow', folders: [], windowDays: 7 },
    'normalizeMonitor: defaults (off, grow, no folders, 7 days)'
  );
  assert.strictEqual(MON.normalizeMonitor({ windowDays: 4000 }).windowDays, 3650, 'windowDays clamps high');
  assert.strictEqual(MON.normalizeMonitor({ windowDays: 0.4 }).windowDays, 1, 'windowDays clamps low to 1');
  assert.strictEqual(MON.normalizeMonitor({ windowDays: '14' }).windowDays, 14, 'windowDays coerces a string');
  assert.strictEqual(MON.normalizeMonitor({ windowDays: 'junk' }).windowDays, 7, 'junk windowDays → default 7');
  assert.strictEqual(MON.normalizeMonitor({ mode: 'new' }).mode, 'new', 'mode new is kept');
  assert.strictEqual(MON.normalizeMonitor({ mode: 'bogus' }).mode, 'grow', 'unknown mode → grow');
  assert.deepStrictEqual(MON.normalizeMonitor({ folders: '/content/One' }).folders, ['/content/One'], 'string folder → array');
  assert.deepStrictEqual(MON.normalizeMonitor({ folders: ['/content/A', '', 42] }).folders, ['/content/A', '42'], 'folders coerced, empties dropped');
  assert.strictEqual(MON.normalizeMonitor({ enabled: 'yes' }).enabled, true, 'truthy enabled → true');
}

// --- Task 4: config helpers + admin endpoints (throwaway server) --------------
{
  const REPO = path.join(__dirname, '..');
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dialarr-monapi-'));
  fs.mkdirSync(path.join(TMP, 'data'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'data', 'lineup.json'), JSON.stringify({
    channels: [
      { id: 'plain', name: 'Plain', shows: [] },
      { id: 'monnew', name: 'New box', shows: [], monitor: { enabled: true, mode: 'new', folders: ['/content/Box'], windowDays: 14 } },
    ],
    settings: {}, users: [], bumps: [],
  }));
  fs.copyFileSync(path.join(REPO, 'server.js'), path.join(TMP, 'server.js'));
  fs.copyFileSync(path.join(REPO, 'monitor.js'), path.join(TMP, 'monitor.js'));
  fs.copyFileSync(path.join(REPO, 'lockout.js'), path.join(TMP, 'lockout.js'));
  fs.cpSync(path.join(REPO, 'public'), path.join(TMP, 'public'), { recursive: true });
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(TMP, 'node_modules'));
  const PORT = 4599 + (process.pid % 300);
  const code = `
    const s = require('${TMP}/server.js');
    (async () => {
      const base = 'http://127.0.0.1:${PORT}';
      for (let i = 0; i < 100; i++) { try { await fetch(base + '/api/admin/monitor'); break; } catch (e) { await new Promise(r => setTimeout(r, 100)); } }
      const j = (r) => r.json();
      const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const get1 = await j(await fetch(base + '/api/admin/monitor'));
      const bad = await post('/api/admin/monitor', { channel: 'ghost', enabled: true });
      const postMon = await j(await post('/api/admin/monitor', { channel: 'plain', enabled: true, mode: 'new', folders: ['/content/Box'], windowDays: '14' }));
      const del = await j(await post('/api/admin/monitor/remove', { channel: 'monnew' }));
      const get2 = await j(await fetch(base + '/api/admin/monitor'));
      const plain = s.listMonitoredChannels().find((c) => c.id === 'plain');
      console.log(JSON.stringify({ get1, badStatus: bad.status, postMon, del, get2, listIds: s.listMonitoredChannels().map((c) => c.id), plainMon: s.getMonitor(plain) }));
      process.exit(0);
    })().catch((e) => { console.error('ERR', e.message); process.exit(1); });`;
  const out = execFileSync(process.execPath, ['-e', code], {
    cwd: TMP,
    env: { ...process.env, PORT: String(PORT), CONTENT_DIR: path.join(TMP, 'content'), MOVIES_DIR: path.join(TMP, 'movies'), ADMIN_PASSWORD: '' },
    encoding: 'utf8',
    timeout: 30000,
  });
  const r = JSON.parse(out.trim().split('\n').pop());
  const byId = (rows) => Object.fromEntries(rows.map((c) => [c.id, c.monitor]));
  assert.deepStrictEqual(
    byId(r.get1.channels),
    { plain: null, monnew: { enabled: true, mode: 'new', folders: ['/content/Box'], windowDays: 14 } },
    'GET: every channel, monitor config or null'
  );
  assert.strictEqual(r.badStatus, 404, 'POST: unknown channel → 404');
  assert.deepStrictEqual(
    r.postMon.monitor,
    { enabled: true, mode: 'new', folders: ['/content/Box'], windowDays: 14 },
    'POST: stored normalized (string days coerced)'
  );
  assert.strictEqual(r.del.ok, true, 'remove: ok');
  assert.deepStrictEqual(
    byId(r.get2.channels),
    { plain: { enabled: true, mode: 'new', folders: ['/content/Box'], windowDays: 14 }, monnew: null },
    'after POST + remove: plain monitored, monnew cleared'
  );
  assert.deepStrictEqual(r.listIds, ['plain'], 'listMonitoredChannels: only enabled');
  assert.deepStrictEqual(r.plainMon, { enabled: true, mode: 'new', folders: ['/content/Box'], windowDays: 14 }, 'getMonitor: normalized view');
}

// --- Task 5: epoch-safe republish (throwaway server) -------------------------
// The loop is "apply, then republish" — the test mirrors that order.
// grow: patch the live manifest (ads + order kept, new appended, epoch carried),
//       no new version when the set didn't change, removed episodes dropped.
// new:  fresh epoch on additions, preserved on drop-only, never publish an
//       empty window (the last good version stays on air).
{
  const REPO = path.join(__dirname, '..');
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dialarr-monrep-'));
  fs.mkdirSync(path.join(TMP, 'data'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'data', 'lineup.json'), JSON.stringify({
    channels: [
      { id: 'grow', name: 'Grow', versions: [],
        shows: [{ id: 'g1', name: 'Show', episodes: [
          { title: 'E1', src: '/content/Show/E1.mp4', duration: 60 },
          { title: 'E2', src: '/content/Show/E2.mp4', duration: 60 },
        ]}],
        monitor: { enabled: true, mode: 'grow', folders: [], windowDays: 7 } },
      { id: 'newbox', name: 'New box', versions: [], shows: [],
        monitor: { enabled: true, mode: 'new', folders: ['/content/Box'], windowDays: 7 } },
    ],
    settings: {}, users: [], bumps: [],
  }));
  fs.mkdirSync(path.join(TMP, 'content', 'Show'), { recursive: true });
  fs.mkdirSync(path.join(TMP, 'content', 'Box'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'content', 'Show', 'E1.mp4'), 'x');
  fs.writeFileSync(path.join(TMP, 'content', 'Show', 'E2.mp4'), 'x');
  fs.writeFileSync(path.join(TMP, 'content', 'Box', 'N1.mp4'), 'x');
  fs.writeFileSync(path.join(TMP, 'content', 'Box', 'N2.mp4'), 'x');
  fs.copyFileSync(path.join(REPO, 'server.js'), path.join(TMP, 'server.js'));
  fs.copyFileSync(path.join(REPO, 'monitor.js'), path.join(TMP, 'monitor.js'));
  fs.copyFileSync(path.join(REPO, 'lockout.js'), path.join(TMP, 'lockout.js'));
  fs.cpSync(path.join(REPO, 'public'), path.join(TMP, 'public'), { recursive: true });
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(TMP, 'node_modules'));
  const PORT = 4699 + (process.pid % 300);
  const code = `
    let __t = 1700000000000; Date.now = () => (__t += 1); // deterministic clock: a wall-clock run can stamp two "fresh" epochs in the same millisecond
    const fs = require('fs');
    const s = require('${TMP}/server.js');
    (async () => {
      const E = 1234567890123;
      const pub = s.publishChannel('grow', { items: [
        { title: 'E1', src: '/content/Show/E1.mp4', duration: 60 },
        { title: 'Ad', src: '/media/ad.mp4', duration: 10, isAd: true },
        { title: 'E2', src: '/content/Show/E2.mp4', duration: 60 },
      ], startIndex: 1, epochMs: E });
      let g = s.loadLineup().channels.find((c) => c.id === 'grow');
      fs.writeFileSync('${TMP}/content/Show/E3.mp4', 'x');
      s.applyGrow(g);
      const p1 = s.republishMonitorChannel(g);
      const P1 = Date.now(); // the instant of the switch: the loop offset must be continuous across it
      g = s.loadLineup().channels.find((c) => c.id === 'grow');
      const m2 = s.loadManifest('grow', g.versions[1].v);
      const p2 = s.republishMonitorChannel(g);
      fs.unlinkSync('${TMP}/content/Show/E1.mp4');
      s.applyGrow(g);
      const p3 = s.republishMonitorChannel(g);
      g = s.loadLineup().channels.find((c) => c.id === 'grow');
      const m3 = s.loadManifest('grow', g.versions[2].v);
      let n = s.loadLineup().channels.find((c) => c.id === 'newbox');
      s.applyNew(n);
      const pn1 = s.republishMonitorChannel(n);
      n = s.loadLineup().channels.find((c) => c.id === 'newbox');
      n.monitor.addedAt['/content/Box/N1.mp4'] = Date.now() - 8 * 86400000;
      s.applyNew(n);
      const pn2 = s.republishMonitorChannel(n);
      n = s.loadLineup().channels.find((c) => c.id === 'newbox');
      fs.unlinkSync('${TMP}/content/Box/N1.mp4'); // gone from disk: stays dropped, not re-added
      fs.writeFileSync('${TMP}/content/Box/N3.mp4', 'x');
      s.applyNew(n);
      const pn3 = s.republishMonitorChannel(n);
      n = s.loadLineup().channels.find((c) => c.id === 'newbox');
      for (const k of Object.keys(n.monitor.addedAt)) n.monitor.addedAt[k] = Date.now() - 8 * 86400000;
      s.applyNew(n);
      const pn4 = s.republishMonitorChannel(n);
      n = s.loadLineup().channels.find((c) => c.id === 'newbox');
      const items = (v) => (s.loadManifest('newbox', v).items || []).map((i) => i.src);
      const posAt = (list, epoch, X) => {
        const loop = list.reduce((a, i) => a + (i.duration || 0), 0);
        let t = ((X - epoch) % loop + loop) % loop;
        for (const i of list) { if (t < i.duration) return Math.floor(t); t -= i.duration; }
        return 0;
      };
      const posBefore = posAt(s.loadManifest('grow', g.versions[0].v).items, g.versions[0].epochMs, P1);
      const posAfter = posAt(m2.items, g.versions[1].epochMs, P1);
      console.log(JSON.stringify({
        pubV: pub.v,
        p1, p2, p3, pn1, pn2, pn3, pn4,
        growEpochs: g.versions.map((v) => v.epochMs),
        growLen: g.versions.length,
        posBefore, posAfter,
        m2: (m2.items || []).map((i) => i.src),
        m3: (m3.items || []).map((i) => i.src),
        newEpochs: n.versions.map((v) => v.epochMs),
        newLen: n.versions.length,
        newV1: items(n.versions[0].v),
        newV3: items(n.versions[2].v),
      }));
      process.exit(0);
    })().catch((e) => { console.error('ERR', e.message); process.exit(1); });`;
  const out = execFileSync(process.execPath, ['-e', code], {
    cwd: TMP,
    env: { ...process.env, PORT: String(PORT), CONTENT_DIR: path.join(TMP, 'content'), MOVIES_DIR: path.join(TMP, 'movies'), ADMIN_PASSWORD: '' },
    encoding: 'utf8',
    timeout: 30000,
  });
  const r = JSON.parse(out.trim().split('\n').pop());
  const E = 1234567890123;
  assert.strictEqual(r.pubV, 1, 'seed: v1 published');
  assert.deepStrictEqual(r.p1, { changed: true, published: true }, 'grow: add → republish');
  assert.ok(Math.abs(r.posAfter - r.posBefore) <= 10, 'grow: a re-publish does not move the viewer (loop offset stays continuous)');
  assert.deepStrictEqual(r.m2, [
    '/content/Show/E1.mp4', '/media/ad.mp4', '/content/Show/E2.mp4', '/content/Show/E3.mp4',
  ], 'grow: ads + order kept, new episode appended last');
  assert.deepStrictEqual(r.p2, { changed: false, published: false }, 'grow: unchanged set → no new version');
  assert.strictEqual(r.growLen, 3, 'grow: no-op did not add a version');
  assert.deepStrictEqual(r.p3, { changed: true, published: true }, 'grow: removal → republish');
  assert.deepStrictEqual(r.m3, [
    '/media/ad.mp4', '/content/Show/E2.mp4', '/content/Show/E3.mp4',
  ], 'grow: removed episode dropped, ad survives');
  assert.deepStrictEqual(r.pn1, { changed: true, published: true }, 'new: first publish');
  assert.notStrictEqual(r.newEpochs[0], E, 'new: fresh epoch on additions');
  assert.strictEqual(r.newV1.length, 2, 'new: both in-window episodes');
  assert.deepStrictEqual(r.pn2, { changed: true, published: true }, 'new: drop → republish');
  assert.strictEqual(r.newEpochs[1], r.newEpochs[0], 'new: drop-only preserves the epoch');
  assert.deepStrictEqual(r.pn3, { changed: true, published: true }, 'new: add → republish');
  assert.notStrictEqual(r.newEpochs[2], r.newEpochs[1], 'new: fresh epoch when N3 lands');
  assert.strictEqual(r.newV3[0], '/content/Box/N3.mp4', 'new: newest first');
  assert.deepStrictEqual(r.pn4, { changed: true, published: false }, 'new: empty window → do not publish');
  assert.strictEqual(r.newLen, 3, 'new: last good version kept on air');
}

// --- Task 6: per-channel isolation (runMonitorFor) ---------------------------
// One bad channel must not stop the others: the loop's per-channel try/catch
// lives in this helper, so it's testable without booting the server.
{
  const ch = { id: 'x' };
  let republished = 0;
  const rep = () => { republished++; };
  const r1 = MON.runMonitorFor(ch, () => { throw new Error('boom'); }, rep);
  assert.deepStrictEqual(r1, { ok: false, error: 'boom' }, 'runMonitorFor: apply throw → {ok:false, error}');
  assert.strictEqual(republished, 0, 'runMonitorFor: no republish after a throw');
  const r2 = MON.runMonitorFor(ch, () => ({ changed: true, added: 2, removed: 0 }), rep);
  assert.deepStrictEqual(r2, { ok: true, changed: true, added: 2, removed: 0 }, 'runMonitorFor: changed → ok + result spread');
  assert.strictEqual(republished, 1, 'runMonitorFor: republish runs when changed');
  const r3 = MON.runMonitorFor(ch, () => ({ changed: false }), rep);
  assert.deepStrictEqual(r3, { ok: true, changed: false }, 'runMonitorFor: unchanged → ok, no publish');
  assert.strictEqual(republished, 1, 'runMonitorFor: unchanged → republish not called');
}

// --- Task 6: watch wiring end-to-end (throwaway server) ----------------------
// The watch path must pick up a new file within seconds (the 3-minute interval is
// only the backstop); setMonitor watches a new folder instantly; removeMonitor
// drops the watch so a new file is NOT picked up.
{
  const REPO = path.join(__dirname, '..');
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dialarr-monwatch-'));
  fs.mkdirSync(path.join(TMP, 'data'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'data', 'lineup.json'), JSON.stringify({
    channels: [
      { id: 'box', name: 'Box', versions: [], shows: [],
        monitor: { enabled: true, mode: 'new', folders: ['/content/Box'], windowDays: 7 } },
      { id: 'late', name: 'Late', versions: [], shows: [] },
    ],
    settings: {}, users: [], bumps: [],
  }));
  fs.mkdirSync(path.join(TMP, 'content', 'Box'), { recursive: true });
  fs.mkdirSync(path.join(TMP, 'content', 'Late'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'content', 'Box', 'N1.mp4'), 'x');
  fs.writeFileSync(path.join(TMP, 'content', 'Late', 'L1.mp4'), 'x');
  fs.copyFileSync(path.join(REPO, 'server.js'), path.join(TMP, 'server.js'));
  fs.copyFileSync(path.join(REPO, 'monitor.js'), path.join(TMP, 'monitor.js'));
  fs.copyFileSync(path.join(REPO, 'lockout.js'), path.join(TMP, 'lockout.js'));
  fs.cpSync(path.join(REPO, 'public'), path.join(TMP, 'public'), { recursive: true });
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(TMP, 'node_modules'));
  const PORT = 4799 + (process.pid % 200);
  const code = `
    const fs = require('fs');
    const s = require('${TMP}/server.js');
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const eps = (id) => { const c = s.loadLineup().channels.find((x) => x.id === id); const s0 = (c.shows || [])[0]; return (s0 && s0.episodes || []).map((e) => e.src); };
    async function waitFor(id, src, ms) {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        if (eps(id).includes(src)) return true;
        await sleep(100);
      }
      return false;
    }
    (async () => {
      await sleep(300);
      fs.writeFileSync('${TMP}/content/Box/N2.mp4', 'x');
      const picked = await waitFor('box', '/content/Box/N2.mp4', 5000);
      s.setMonitor('late', { enabled: true, mode: 'new', folders: ['/content/Late'], windowDays: 7 });
      await sleep(300);
      fs.writeFileSync('${TMP}/content/Late/L2.mp4', 'x');
      const latePicked = await waitFor('late', '/content/Late/L2.mp4', 5000);
      s.removeMonitor('box');
      await sleep(300);
      fs.writeFileSync('${TMP}/content/Box/N3.mp4', 'x');
      await sleep(1500);
      const detached = !eps('box').includes('/content/Box/N3.mp4');
      console.log(JSON.stringify({ picked, latePicked, detached, boxEps: eps('box'), lateEps: eps('late'), boxVers: s.loadLineup().channels.find((c) => c.id === 'box').versions.length }));
      process.exit(0);
    })().catch((e) => { console.error('ERR', e.stack || e.message); process.exit(1); });`;
  const out = execFileSync(process.execPath, ['-e', code], {
    cwd: TMP,
    env: { ...process.env, PORT: String(PORT), CONTENT_DIR: path.join(TMP, 'content'), MOVIES_DIR: path.join(TMP, 'movies'), ADMIN_PASSWORD: '' },
    encoding: 'utf8',
    timeout: 30000,
  });
  const r = JSON.parse(out.trim().split('\n').pop());
  assert.strictEqual(r.picked, true, 'watch: new file picked up within seconds, not after the 3-min backstop');
  assert.ok(r.boxEps.includes('/content/Box/N1.mp4') && r.boxEps.includes('/content/Box/N2.mp4'), 'watch: pre-existing + new episode both on the channel');
  assert.ok(r.boxVers >= 1, 'watch: a version was published');
  assert.strictEqual(r.latePicked, true, 'setMonitor: a newly monitored folder is watched instantly');
  assert.strictEqual(r.detached, true, 'removeMonitor: watch dropped, a new file is not picked up');
}

// --- Final review: the "new" clock is per-file and persistent ------------------
// An episode that ages out of the window must STAY dropped (the clock must not be
// re-stamped "new" on the next tick); a file that left disk and came back is new
// again; and a folder that cannot be read must never wipe the clock of what it holds.
{
  const REPO = path.join(__dirname, '..');
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dialarr-monclk-'));
  fs.mkdirSync(path.join(TMP, 'data'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'data', 'lineup.json'), JSON.stringify({
    channels: [
      { id: 'sim', name: 'Sim', versions: [], shows: [],
        monitor: { enabled: true, mode: 'new', folders: ['/content/Box'], windowDays: 7 } },
      { id: 'readd', name: 'Readd', versions: [], shows: [],
        monitor: { enabled: true, mode: 'new', folders: ['/content/R'], windowDays: 7 } },
      { id: 'dead', name: 'Dead', versions: [], shows: [],
        monitor: { enabled: true, mode: 'new', folders: ['/content/D'], windowDays: 7 } },
    ],
    settings: {}, users: [], bumps: [],
  }));
  fs.mkdirSync(path.join(TMP, 'content', 'Box'), { recursive: true });
  fs.mkdirSync(path.join(TMP, 'content', 'R'), { recursive: true });
  fs.mkdirSync(path.join(TMP, 'content', 'D'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'content', 'Box', 'N1.mp4'), 'x');
  fs.writeFileSync(path.join(TMP, 'content', 'R', 'R1.mp4'), 'x');
  fs.writeFileSync(path.join(TMP, 'content', 'D', 'D1.mp4'), 'x');
  fs.copyFileSync(path.join(REPO, 'server.js'), path.join(TMP, 'server.js'));
  fs.copyFileSync(path.join(REPO, 'monitor.js'), path.join(TMP, 'monitor.js'));
  fs.copyFileSync(path.join(REPO, 'lockout.js'), path.join(TMP, 'lockout.js'));
  fs.cpSync(path.join(REPO, 'public'), path.join(TMP, 'public'), { recursive: true });
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(TMP, 'node_modules'));
  const PORT = 4849 + (process.pid % 200);
  const code = `
    let __t = 1700000000000; Date.now = () => (__t += 1);
    const fs = require('fs');
    const s = require('${TMP}/server.js');
    const L = 86400000;
    const ch = (id) => s.loadLineup().channels.find((x) => x.id === id);
    const eps = (id) => { const c = ch(id); const sh = (c.shows || []).find((x) => x.id === 'mon-new') || (c.shows || [])[0]; return (sh && sh.episodes || []).length; };
    s.applyNew(ch('sim'));
    const days = [eps('sim')];
    for (let d = 1; d <= 14; d++) { __t += L; s.applyNew(ch('sim')); days.push(eps('sim')); }
    s.applyNew(ch('readd'));
    const r0 = eps('readd');
    fs.unlinkSync('${TMP}/content/R/R1.mp4');
    s.applyNew(ch('readd'));
    const r1 = eps('readd');
    fs.writeFileSync('${TMP}/content/R/R1.mp4', 'x');
    s.applyNew(ch('readd'));
    const r2 = eps('readd');
    s.applyNew(ch('dead'));
    const clock0 = (ch('dead').monitor.addedAt || {})['/content/D/D1.mp4'] || null;
    fs.rmSync('${TMP}/content/D', { recursive: true });
    s.applyNew(ch('dead'));
    const clockDead = (ch('dead').monitor.addedAt || {})['/content/D/D1.mp4'] || null;
    fs.mkdirSync('${TMP}/content/D');
    fs.writeFileSync('${TMP}/content/D/D1.mp4', 'x');
    s.applyNew(ch('dead'));
    const clockBack = (ch('dead').monitor.addedAt || {})['/content/D/D1.mp4'] || null;
    console.log(JSON.stringify({ days, r0, r1, r2, clock0, clockDead, clockBack }));
    process.exit(0);`;
  const out = execFileSync(process.execPath, ['-e', code], {
    cwd: TMP,
    env: { ...process.env, PORT: String(PORT), CONTENT_DIR: path.join(TMP, 'content'), MOVIES_DIR: path.join(TMP, 'movies'), ADMIN_PASSWORD: '' },
    encoding: 'utf8',
    timeout: 30000,
  });
  const r = JSON.parse(out.trim().split('\n').pop());
  assert.strictEqual(r.days[6], 1, 'clock: day 6 is inside the 7-day window');
  assert.strictEqual(r.days[8], 0, 'clock: day 8 — expired, dropped');
  for (let d = 9; d <= 14; d++) assert.strictEqual(r.days[d], 0, 'clock: day ' + d + ' — an expired episode never comes back as new');
  assert.strictEqual(r.r0, 1, 're-add: on the channel before deletion');
  assert.strictEqual(r.r1, 0, 're-add: deleted from disk → off the channel');
  assert.strictEqual(r.r2, 1, 're-add: back on disk → new again');
  assert.strictEqual(r.clockDead, r.clock0, 'dead folder: an unreadable folder never wipes the clock');
  assert.strictEqual(r.clockBack, r.clock0, 'dead folder: after the remount the file keeps its original age');
}

// --- Final review: grow scans every folder a show lives in ---------------------
// A show whose episodes sit in two folders (two seasons, or a local + an
// archive.org copy) must not lose the episodes its first folder does not hold;
// a file that is really gone from a readable folder still drops off.
{
  const REPO = path.join(__dirname, '..');
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dialarr-monmulti-'));
  fs.mkdirSync(path.join(TMP, 'data'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'data', 'lineup.json'), JSON.stringify({
    channels: [
      { id: 'two', name: 'Two', versions: [], monitor: { enabled: true, mode: 'grow', folders: [], windowDays: 7 },
        shows: [{ id: 't1', name: 'T', episodes: [
          { title: 'E1', src: '/content/T/S01/E1.mp4', duration: 60 },
          { title: 'E2', src: '/content/T/S02/E2.mp4', duration: 60 },
        ]}] },
      { id: 'mix', name: 'Mix', versions: [], monitor: { enabled: true, mode: 'grow', folders: [], windowDays: 7 },
        shows: [{ id: 'm1', name: 'M', episodes: [
          { title: 'L1', src: '/content/M/L1.mp4', duration: 60 },
          { title: 'A1', src: 'https://archive.org/details/x', duration: 60 },
        ]}] },
      { id: 'gone', name: 'Gone', versions: [], monitor: { enabled: true, mode: 'grow', folders: [], windowDays: 7 },
        shows: [{ id: 'g1', name: 'G', episodes: [
          { title: 'F1', src: '/content/G/F1.mp4', duration: 60 },
          { title: 'F2', src: '/content/G/F2.mp4', duration: 60 },
        ]}] },
      { id: 'urlf', name: 'Urlf', versions: [], monitor: { enabled: true, mode: 'grow', folders: [], windowDays: 7 },
        shows: [{ id: 'u1', name: 'U', episodes: [
          { title: 'A1', src: 'https://archive.org/details/y', duration: 60 },
          { title: 'L1', src: '/content/U/L1.mp4', duration: 60 },
        ]}] },
    ],
    settings: {}, users: [], bumps: [],
  }));
  fs.mkdirSync(path.join(TMP, 'content', 'T', 'S01'), { recursive: true });
  fs.mkdirSync(path.join(TMP, 'content', 'T', 'S02'), { recursive: true });
  fs.mkdirSync(path.join(TMP, 'content', 'M'), { recursive: true });
  fs.mkdirSync(path.join(TMP, 'content', 'G'), { recursive: true });
  fs.mkdirSync(path.join(TMP, 'content', 'U'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'content', 'T', 'S01', 'E1.mp4'), 'x');
  fs.writeFileSync(path.join(TMP, 'content', 'T', 'S02', 'E2.mp4'), 'x');
  fs.writeFileSync(path.join(TMP, 'content', 'M', 'L1.mp4'), 'x');
  fs.writeFileSync(path.join(TMP, 'content', 'G', 'F1.mp4'), 'x');
  fs.writeFileSync(path.join(TMP, 'content', 'G', 'F2.mp4'), 'x');
  fs.writeFileSync(path.join(TMP, 'content', 'U', 'L1.mp4'), 'x');
  fs.copyFileSync(path.join(REPO, 'server.js'), path.join(TMP, 'server.js'));
  fs.copyFileSync(path.join(REPO, 'monitor.js'), path.join(TMP, 'monitor.js'));
  fs.copyFileSync(path.join(REPO, 'lockout.js'), path.join(TMP, 'lockout.js'));
  fs.cpSync(path.join(REPO, 'public'), path.join(TMP, 'public'), { recursive: true });
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(TMP, 'node_modules'));
  const PORT = 4859 + (process.pid % 200);
  const code = `
    const fs = require('fs');
    const s = require('${TMP}/server.js');
    const ch = (id) => s.loadLineup().channels.find((x) => x.id === id);
    const eps = (id) => ch(id).shows[0].episodes.map((e) => e.src);
    fs.unlinkSync('${TMP}/content/G/F1.mp4');
    s.applyGrow(ch('two'));
    s.applyGrow(ch('mix'));
    s.applyGrow(ch('gone'));
    s.applyGrow(ch('urlf'));
    console.log(JSON.stringify({ two: eps('two'), mix: eps('mix'), gone: eps('gone'), urlf: eps('urlf') }));
    process.exit(0);`;
  const out = execFileSync(process.execPath, ['-e', code], {
    cwd: TMP,
    env: { ...process.env, PORT: String(PORT), CONTENT_DIR: path.join(TMP, 'content'), MOVIES_DIR: path.join(TMP, 'movies'), ADMIN_PASSWORD: '' },
    encoding: 'utf8',
    timeout: 30000,
  });
  const r = JSON.parse(out.trim().split('\n').pop());
  assert.deepStrictEqual(r.two, ['/content/T/S01/E1.mp4', '/content/T/S02/E2.mp4'], 'grow: episodes from both folders are kept');
  assert.deepStrictEqual(r.mix, ['/content/M/L1.mp4', 'https://archive.org/details/x'], 'grow: a URL episode is never dropped by a folder scan');
  assert.deepStrictEqual(r.gone, ['/content/G/F2.mp4'], 'grow: a file really gone from a readable folder still drops off');
  assert.deepStrictEqual(r.urlf, ['https://archive.org/details/y', '/content/U/L1.mp4'], 'grow: a URL-first show keeps the URL; its local folder is still scanned');
}

// --- Final review: unwatchable folders must not multiply retry work ------------
// Every failed fs.watch used to re-run the whole reconciliation, and the failed
// path never registers the folder — so each retry re-tried every folder and
// scheduled more retries: the failed-watch count doubles every cycle. With one
// pending retry per folder the churn per cycle is flat.
{
  const REPO = path.join(__dirname, '..');
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dialarr-monretry-'));
  fs.mkdirSync(path.join(TMP, 'data'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'data', 'lineup.json'), JSON.stringify({
    channels: [
      { id: 'a', name: 'A', versions: [], shows: [],
        monitor: { enabled: true, mode: 'new', folders: ['/content/nopeA'], windowDays: 7 } },
      { id: 'b', name: 'B', versions: [], shows: [],
        monitor: { enabled: true, mode: 'new', folders: ['/content/nopeB'], windowDays: 7 } },
    ],
    settings: {}, users: [], bumps: [],
  }));
  fs.mkdirSync(path.join(TMP, 'content'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'server.js'), path.join(TMP, 'server.js'));
  fs.copyFileSync(path.join(REPO, 'monitor.js'), path.join(TMP, 'monitor.js'));
  fs.copyFileSync(path.join(REPO, 'lockout.js'), path.join(TMP, 'lockout.js'));
  fs.cpSync(path.join(REPO, 'public'), path.join(TMP, 'public'), { recursive: true });
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(TMP, 'node_modules'));
  const PORT = 4869 + (process.pid % 200);
  const code = `
    const fs = require('fs');
    let throws = 0;
    const realWatch = fs.watch;
    fs.watch = function (...a) { try { return realWatch.apply(fs, a); } catch (e) { throws++; throw e; } };
    require('${TMP}/server.js'); // boot starts the monitor; the retry storm (if any) runs on its own
    setTimeout(() => { console.log(JSON.stringify({ throws })); process.exit(0); }, 20000);`;
  const out = execFileSync(process.execPath, ['-e', code], {
    cwd: TMP,
    env: { ...process.env, PORT: String(PORT), CONTENT_DIR: path.join(TMP, 'content'), MOVIES_DIR: path.join(TMP, 'movies'), ADMIN_PASSWORD: '' },
    encoding: 'utf8',
    timeout: 30000,
  });
  const r = JSON.parse(out.trim().split('\n').pop());
  assert.ok(r.throws <= 22, 'watch: dead folders retry at a flat rate, not a doubling storm (failed watches in 20s: ' + r.throws + ')');
}

// --- Final review: mode "new" broadcasts only what its folder holds ------------
// A channel that already carries a curated show keeps that show untouched, and
// the curated episodes never leak into the "what's new" manifest.
{
  const REPO = path.join(__dirname, '..');
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dialarr-monleak-'));
  fs.mkdirSync(path.join(TMP, 'data'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'data', 'lineup.json'), JSON.stringify({
    channels: [
      { id: 'leak', name: 'Leak', versions: [], monitor: { enabled: true, mode: 'new', folders: ['/content/Box'], windowDays: 7 },
        shows: [{ id: 'cur', name: 'Curated', episodes: [
          { title: 'OLD', src: '/content/Old/OLD.mp4', duration: 60 },
        ]}] },
    ],
    settings: {}, users: [], bumps: [],
  }));
  fs.mkdirSync(path.join(TMP, 'content', 'Old'), { recursive: true });
  fs.mkdirSync(path.join(TMP, 'content', 'Box'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'content', 'Old', 'OLD.mp4'), 'x');
  fs.writeFileSync(path.join(TMP, 'content', 'Box', 'N1.mp4'), 'x');
  fs.copyFileSync(path.join(REPO, 'server.js'), path.join(TMP, 'server.js'));
  fs.copyFileSync(path.join(REPO, 'monitor.js'), path.join(TMP, 'monitor.js'));
  fs.copyFileSync(path.join(REPO, 'lockout.js'), path.join(TMP, 'lockout.js'));
  fs.cpSync(path.join(REPO, 'public'), path.join(TMP, 'public'), { recursive: true });
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(TMP, 'node_modules'));
  const PORT = 4879 + (process.pid % 200);
  const code = `
    const fs = require('fs');
    const s = require('${TMP}/server.js');
    const ch = s.loadLineup().channels.find((x) => x.id === 'leak');
    s.applyNew(ch);
    const r1 = s.republishMonitorChannel(ch);
    const ch2 = s.loadLineup().channels.find((x) => x.id === 'leak');
    const v = ch2.versions[ch2.versions.length - 1].v;
    const items = s.loadManifest('leak', v).items.map((i) => i.src);
    const cur = ch2.shows.find((x) => x.id === 'cur').episodes.map((e) => e.src);
    console.log(JSON.stringify({ items, cur, r1 }));
    process.exit(0);`;
  const out = execFileSync(process.execPath, ['-e', code], {
    cwd: TMP,
    env: { ...process.env, PORT: String(PORT), CONTENT_DIR: path.join(TMP, 'content'), MOVIES_DIR: path.join(TMP, 'movies'), ADMIN_PASSWORD: '' },
    encoding: 'utf8',
    timeout: 30000,
  });
  const r = JSON.parse(out.trim().split('\n').pop());
  assert.deepStrictEqual(r.items, ['/content/Box/N1.mp4'], 'new: the manifest holds only the watched folder');
  assert.deepStrictEqual(r.cur, ['/content/Old/OLD.mp4'], 'new: the curated show is left untouched');
}

// --- Final review: auto-added episodes get real durations ----------------------
// "new" reads the duration cache (and probes when it is missing) instead of
// always publishing the 1800s fallback; a "grow" re-publish carries a
// probe-corrected duration into the manifest.
{
  const REPO = path.join(__dirname, '..');
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dialarr-mondur-'));
  fs.mkdirSync(path.join(TMP, 'data'), { recursive: true });
  // a probe landing IS durPersist(): the real probe's .then writes this file, and the
  // lazy durs() cache reads it — so "the probe has landed" is seeded here, not in memory
  fs.writeFileSync(path.join(TMP, 'data', 'durations.json'), JSON.stringify({ '/content/G/G1.mp4': 1234, '/content/N/N1.mp4': 1234 }));
  fs.writeFileSync(path.join(TMP, 'data', 'lineup.json'), JSON.stringify({
    channels: [
      { id: 'gdur', name: 'Gdur', versions: [], monitor: { enabled: true, mode: 'grow', folders: [], windowDays: 7 },
        shows: [{ id: 'g1', name: 'G', episodes: [
          { title: 'G1', src: '/content/G/G1.mp4' },
        ]}] },
      { id: 'ndur', name: 'Ndur', versions: [], shows: [],
        monitor: { enabled: true, mode: 'new', folders: ['/content/N'], windowDays: 7 } },
    ],
    settings: {}, users: [], bumps: [],
  }));
  fs.mkdirSync(path.join(TMP, 'content', 'G'), { recursive: true });
  fs.mkdirSync(path.join(TMP, 'content', 'N'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'content', 'G', 'G1.mp4'), 'x');
  fs.writeFileSync(path.join(TMP, 'content', 'N', 'N1.mp4'), 'x');
  fs.copyFileSync(path.join(REPO, 'server.js'), path.join(TMP, 'server.js'));
  fs.copyFileSync(path.join(REPO, 'monitor.js'), path.join(TMP, 'monitor.js'));
  fs.copyFileSync(path.join(REPO, 'lockout.js'), path.join(TMP, 'lockout.js'));
  fs.cpSync(path.join(REPO, 'public'), path.join(TMP, 'public'), { recursive: true });
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(TMP, 'node_modules'));
  const PORT = 4889 + (process.pid % 200);
  const code = `
    const fs = require('fs');
    const s = require('${TMP}/server.js');
    const ch = (id) => s.loadLineup().channels.find((x) => x.id === id);
    s.publishChannel('gdur', { items: [{ title: 'G1', src: '/content/G/G1.mp4', duration: 1800 }] });
    fs.writeFileSync('${TMP}/content/G/G2.mp4', 'x'); // the probe for G1 has already landed in durations.json
    s.applyGrow(ch('gdur'));
    s.republishMonitorChannel(ch('gdur'));
    const gv = ch('gdur').versions[ch('gdur').versions.length - 1].v;
    const gitems = s.loadManifest('gdur', gv).items;
    const n = ch('ndur');
    s.applyNew(n);
    s.republishMonitorChannel(n);
    const nv = ch('ndur').versions[ch('ndur').versions.length - 1].v;
    const nitems = s.loadManifest('ndur', nv).items;
    const bySrc = (arr) => Object.fromEntries(arr.map((i) => [i.src, i.duration]));
    console.log(JSON.stringify({ g: bySrc(gitems), n: bySrc(nitems) }));
    process.exit(0);`;
  const out = execFileSync(process.execPath, ['-e', code], {
    cwd: TMP,
    env: { ...process.env, PORT: String(PORT), CONTENT_DIR: path.join(TMP, 'content'), MOVIES_DIR: path.join(TMP, 'movies'), ADMIN_PASSWORD: '' },
    encoding: 'utf8',
    timeout: 30000,
  });
  const r = JSON.parse(out.trim().split('\n').pop());
  assert.strictEqual(r.g['/content/G/G1.mp4'], 1234, 'grow: a probe-corrected duration reaches the manifest');
  assert.strictEqual(r.n['/content/N/N1.mp4'], 1234, 'new: the duration cache is used, not the 1800s fallback');
}

// --- Final review: pinning the library root is a legal folder ------------------
// The 📌 pin stores a bare '/content' (no trailing slash); it must resolve.
{
  const REPO = path.join(__dirname, '..');
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dialarr-monroot-'));
  fs.mkdirSync(path.join(TMP, 'data'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'data', 'lineup.json'), JSON.stringify({
    channels: [
      { id: 'root', name: 'Root', versions: [], shows: [],
        monitor: { enabled: true, mode: 'new', folders: ['/content'], windowDays: 7 } },
    ],
    settings: {}, users: [], bumps: [],
  }));
  fs.mkdirSync(path.join(TMP, 'content'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'content', 'rootvid.mp4'), 'x');
  fs.copyFileSync(path.join(REPO, 'server.js'), path.join(TMP, 'server.js'));
  fs.copyFileSync(path.join(REPO, 'monitor.js'), path.join(TMP, 'monitor.js'));
  fs.copyFileSync(path.join(REPO, 'lockout.js'), path.join(TMP, 'lockout.js'));
  fs.cpSync(path.join(REPO, 'public'), path.join(TMP, 'public'), { recursive: true });
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(TMP, 'node_modules'));
  const PORT = 4899 + (process.pid % 200);
  const code = `
    const fs = require('fs');
    const s = require('${TMP}/server.js');
    const ch = s.loadLineup().channels.find((x) => x.id === 'root');
    s.applyNew(ch);
    const eps = (ch.shows || []).flatMap((x) => (x.episodes || []).map((e) => e.src));
    console.log(JSON.stringify({ eps }));
    process.exit(0);`;
  const out = execFileSync(process.execPath, ['-e', code], {
    cwd: TMP,
    env: { ...process.env, PORT: String(PORT), CONTENT_DIR: path.join(TMP, 'content'), MOVIES_DIR: path.join(TMP, 'movies'), ADMIN_PASSWORD: '' },
    encoding: 'utf8',
    timeout: 30000,
  });
  const r = JSON.parse(out.trim().split('\n').pop());
  assert.deepStrictEqual(r.eps, ['/content/rootvid.mp4'], 'root: the bare "/content" folder (the pin) resolves and is scanned');
}

// --- Task 7: the admin console must carry the monitor block, and its JS must be valid ---
// The console is one big inline <script> in admin.html; a syntax error there takes the
// whole console down. Compile every inline block, and pin the monitor block's ids and
// endpoint wiring the way scripts/verify.js pins the rest of the console.
{
  const REPO = path.join(__dirname, '..');
  const vm = require('vm');
  const HTML = fs.readFileSync(path.join(REPO, 'public', 'admin.html'), 'utf8');
  const blocks = [...HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.ok(blocks.length >= 1, 'admin.html has an inline script');
  blocks.forEach((code, i) => { new vm.Script(code, { filename: 'admin-inline-' + i + '.js' }); }); // throws on syntax error
  for (const id of ['mon-on', 'mon-mode', 'mon-save', 'mon-off', 'mon-folders', 'mon-days', 'mon-status']) {
    assert.ok(HTML.includes('id="' + id + '"'), 'admin.html has #' + id);
  }
  assert.ok(HTML.includes("api('/api/admin/monitor',"), 'admin.html saves through POST /api/admin/monitor');
  assert.ok(HTML.includes("api('/api/admin/monitor/remove',"), 'admin.html turns the watch off through /api/admin/monitor/remove');
  assert.ok(HTML.includes('c.monitor && c.monitor.enabled'), 'the channel list marks monitored channels');
}

console.log('✓ monitor.js pure logic');
