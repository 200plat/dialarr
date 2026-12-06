// Browser smoke test for the admin monitor block — drives a real chromium through
// chromedriver (W3C WebDriver over plain HTTP, no deps). The console is one big
// inline <script>, so only a real browser proves the wiring:
//   switch to "what's new" → the folder + window area appears
//   → 📌 a folder from the library tree → auto-enabled + status line
//   → set 14 days → save → the channel list marks it "watching"
//   → the server stored {enabled, mode:new, folders, windowDays:14}
//   → reload → everything persists
//   → turn off → the server dropped the monitor, the tag is gone.
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const REPO = path.join(__dirname, '..');
const PORT = 4901 + (process.pid % 100);
const CDPORT = 4911 + (process.pid % 100);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dialarr-monui-'));
fs.mkdirSync(path.join(TMP, 'data'), { recursive: true });
fs.writeFileSync(path.join(TMP, 'data', 'lineup.json'), JSON.stringify({
  channels: [{ id: 'tv1', name: 'Test', versions: [], shows: [] }],
  settings: {}, users: [], bumps: [],
}));
fs.mkdirSync(path.join(TMP, 'content', 'Show (2011)'), { recursive: true });
fs.writeFileSync(path.join(TMP, 'content', 'Show (2011)', 'S01E01.mp4'), 'x');
fs.copyFileSync(path.join(REPO, 'server.js'), path.join(TMP, 'server.js'));
fs.copyFileSync(path.join(REPO, 'monitor.js'), path.join(TMP, 'monitor.js'));
fs.copyFileSync(path.join(REPO, 'lockout.js'), path.join(TMP, 'lockout.js'));
fs.cpSync(path.join(REPO, 'public'), path.join(TMP, 'public'), { recursive: true });
fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(TMP, 'node_modules'));

const cd = spawn('chromedriver', ['--port=' + CDPORT, '--allowed-ips=127.0.0.1'], { stdio: ['ignore', 'pipe', 'pipe'] });
let session = null;
async function wd(method, p, body) {
  const r = await fetch('http://127.0.0.1:' + CDPORT + p, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json();
  if (!r.ok || j.error) throw new Error(p + ' → ' + ((j.error && j.error.message) || 'driver HTTP ' + r.status));
  return j.value;
}
async function exec(expr) { return wd('POST', '/session/' + session + '/execute/sync', { script: 'return (' + expr + ')', args: [] }); }
async function click(css) {
  if (!(await exec(`(() => { const el = document.querySelector(${JSON.stringify(css)}); if (!el) return false; el.click(); return true; })()`))) throw new Error('no element: ' + css);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, what) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { const v = await fn(); if (v) return v; } catch (e) { /* not yet */ }
    await sleep(200);
  }
  throw new Error('timeout: ' + what);
}

(async () => {
  const server = spawn(process.execPath, ['server.js'], {
    cwd: TMP,
    env: { ...process.env, PORT: String(PORT), CONTENT_DIR: path.join(TMP, 'content'), MOVIES_DIR: path.join(TMP, 'movies'), ADMIN_PASSWORD: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', (d) => process.stderr.write(d));
  try {
    await until(async () => (await fetch('http://127.0.0.1:' + CDPORT + '/status')).ok, 8000, 'chromedriver up');
    const s = await wd('POST', '/session', {
      capabilities: {
        alwaysMatch: {
          browserName: 'chrome',
          'goog:chromeOptions': { binary: '/usr/bin/chromium', args: ['--headless=new', '--disable-gpu', '--disable-dev-shm-usage'] },
        },
      },
    });
    session = s.sessionId;
    await until(async () => (await fetch('http://127.0.0.1:' + PORT + '/api/health')).ok, 8000, 'server up');

    await wd('POST', '/session/' + session + '/url', { url: 'http://127.0.0.1:' + PORT + '/admin.html' });
    await until(async () => (await exec('document.getElementById("channel").options.length')) >= 1, 15000, 'channel dropdown filled');

    // over to the library pane and wait for the tree to render
    await click('#mode-lib');
    await until(async () => !(await exec('document.getElementById("lib-tree").textContent')).includes('loading'), 15000, 'library tree rendered');
    assert.ok(await exec("document.querySelector('#lib-tree .tree-head button[title^=\"add this folder\"]') !== null"), 'the 📌 pin is in the tree');

    // "what's new" behavior → the folder + drop-window area appears
    await exec('document.getElementById("mon-mode").value = "new"');
    await exec('document.getElementById("mon-mode").dispatchEvent(new Event("change"))');
    assert.strictEqual(await exec('document.getElementById("mon-new").style.display'), '', 'folder/window area visible in new mode');

    // 📌 the show's folder (not the library root) → auto-enabled, listed, status line
    await exec(`(() => {
      const dir = [...document.querySelectorAll('#lib-tree .tree-dir')].find((d) => { const l = d.querySelector('.tree-lbl'); return l && l.textContent === 'Show (2011)'; });
      if (!dir) throw new Error('no show dir in tree');
      const pin = dir.querySelector('button[title^="add this folder"]');
      if (!pin) throw new Error('no pin on the show dir');
      pin.click(); return true;
    })()`);
    assert.ok((await exec('document.getElementById("mon-folders").textContent')).includes('Show (2011)'), '📌 added the folder');
    assert.strictEqual(await exec('document.getElementById("mon-on").checked'), true, '📌 auto-enabled the watch');
    assert.ok((await exec('document.getElementById("mon-status").textContent')).includes('added'), 'status line confirms the add');

    // a 14-day window, then save
    await exec('document.getElementById("mon-days").value = "14"');
    await click('#mon-save');
    try {
      await until(async () => (await exec('document.getElementById("mon-status").textContent')).includes('watching'), 10000, 'x');
    } catch (e) {
      throw new Error('save not confirmed — status: ' + JSON.stringify(await exec('document.getElementById("mon-status").textContent')));
    }
    assert.ok((await exec('document.getElementById("ch-list").textContent')).includes('watching'), 'channel list marks the channel as watching');

    // the server stored exactly what the block showed
    const l = await (await fetch('http://127.0.0.1:' + PORT + '/api/admin/lineup')).json();
    const m = l.channels.find((c) => c.id === 'tv1').monitor;
    assert.strictEqual(m.enabled, true, 'server: enabled');
    assert.strictEqual(m.mode, 'new', 'server: mode new');
    assert.deepStrictEqual(m.folders, ['/content/Show (2011)'], 'server: the 📌 folder');
    assert.strictEqual(m.windowDays, 14, 'server: 14-day window');

    // reload → everything persists
    await wd('POST', '/session/' + session + '/url', { url: 'http://127.0.0.1:' + PORT + '/admin.html' });
    await until(async () => (await exec('document.getElementById("channel").options.length')) >= 1, 15000, 'reload filled');
    await click('#mode-lib');
    await until(async () => !(await exec('document.getElementById("lib-tree").textContent')).includes('loading'), 15000, 'tree after reload');
    assert.strictEqual(await exec('document.getElementById("mon-on").checked'), true, 'reload: still on');
    assert.strictEqual(await exec('document.getElementById("mon-mode").value'), 'new', 'reload: still new mode');
    assert.strictEqual(await exec('document.getElementById("mon-days").value'), '14', 'reload: window kept');
    assert.ok((await exec('document.getElementById("mon-folders").textContent')).includes('Show (2011)'), 'reload: folder kept');
    assert.ok((await exec('document.getElementById("ch-list").textContent')).includes('watching'), 'reload: tag kept');

    // easy reverse: turn it off — the channel keeps everything it has
    await exec('window.confirm = () => true');
    await click('#mon-off');
    await until(async () => !(await exec('document.getElementById("ch-list").textContent')).includes('watching'), 10000, 'off tag gone');
    assert.strictEqual(await exec('document.getElementById("mon-on").checked'), false, 'off: unchecked');
    assert.strictEqual(await exec('document.getElementById("mon-off").style.display'), 'none', 'off: the turn-off button hides');
    const l2 = await (await fetch('http://127.0.0.1:' + PORT + '/api/admin/lineup')).json();
    assert.strictEqual(l2.channels.find((c) => c.id === 'tv1').monitor, undefined, 'server: monitor removed');

    console.log('✓ admin monitor UI (real browser)');
  } finally {
    try { if (session) await wd('DELETE', '/session/' + session, {}); } catch (e) { /* session may already be gone */ }
    cd.kill();
    server.kill();
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* scratch dir */ }
  }
  process.exit(0);
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
