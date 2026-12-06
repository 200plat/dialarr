// Trivia plugin — a question surfaces during a break slot with a shared on-air vote.
// Self-contained: the core has no trivia code. It (a) loads this manifest, (b) calls
// registerRoutes() when we're enabled, (c) exposes the break + quick-button hooks our
// client.js registers into, and (d) merges our viewerSettings into /api/settings so the
// viewer can read the answer emojis. Our own state lives in the core's data/plugins/trivia/.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_EMOJIS = ['✅', '❌', '🤔', '🎉', '🚀', '🎯', '🐻', '🍟'];

module.exports = {
  name: 'trivia',
  version: '1.0.0',
  description: 'A question during a break slot, with a shared on-air vote.',
  defaultEnabled: true,
  viewerSettings: { triviaEmojis: DEFAULT_EMOJIS },

  registerRoutes(app, ctx) {
    const TRIVIA_FILE = path.join(ctx.dataDir, 'trivia.json');
    const ANSWERS_FILE = path.join(ctx.dataDir, 'trivia-answers.json');
    function loadTrivia() {
      try { const j = JSON.parse(fs.readFileSync(TRIVIA_FILE, 'utf8')); if (Array.isArray(j)) return j; } catch (e) {}
      const seed = [
        { id: 't1', q: 'What does this channel run on?', a: 'rclone mount', b: 'Plex', c: 'Jellyfin', d: 'Emby', answer: 'a', tags: ['meta'], flagged: false, usedAt: 0 },
        { id: 't2', q: 'First year of commercial TV broadcasting?', a: '1926', b: '1939', c: '1953', d: '1971', answer: 'a', tags: ['tv'], flagged: false, usedAt: 0 }
      ];
      saveTrivia(seed); return seed;
    }
    function saveTrivia(list) { try { fs.writeFileSync(TRIVIA_FILE, JSON.stringify(list, null, 2)); } catch (e) {} }
    function loadAnswers() { try { const j = JSON.parse(fs.readFileSync(ANSWERS_FILE, 'utf8')); return j && typeof j === 'object' ? j : {}; } catch (e) { return {}; } }
    function saveAnswers(a) { try { fs.writeFileSync(ANSWERS_FILE, JSON.stringify(a, null, 2)); } catch (e) {} }

    const triviaHold = {};             // channel -> { id, until }: one shared question across a break window
    const TRIVIA_HOLD_MS = 60000;      // everyone breaking in this window sees the same question → one shared vote
    function triviaNext(channel, show) {
      const list = loadTrivia();
      const now = Date.now();
      // channel-scoped: a question only surfaces on the channel it's scoped to (no fall-through).
      // A channel with nothing scoped to it gets no trivia — its bump/ad card shows instead.
      const ok = (x) => x && !x.flagged && x.q && x.channel === channel;
      let pool = list.filter(ok);
      if (show) {
        const s = String(show).toLowerCase();
        const showHit = pool.filter(x => Array.isArray(x.shows) && x.shows.some(v => String(v).toLowerCase() === s));
        if (showHit.length) pool = showHit;
      }
      if (!pool.length) return null;
      const shape = (x) => { const { q, a, b, c, d, answer, tags, emojis, shows } = x; return { id: x.id, q, a, b, c, d, answer, tags, emojis, channel: x.channel, shows }; };
      const hold = triviaHold[channel];
      if (hold && hold.until > now) { const same = pool.find(x => x.id === hold.id); if (same) return shape(same); }
      const min = Math.min(...pool.map(x => x.usedAt || 0));
      const best = pool.filter(x => (x.usedAt || 0) <= min);
      const pick = best[Math.floor(Math.random() * best.length)];
      pick.usedAt = now; saveTrivia(list);
      triviaHold[channel] = { id: pick.id, until: now + TRIVIA_HOLD_MS };
      return shape(pick);
    }

    // Guard the viewer-facing routes: if toggled off at runtime, serve nothing.
    const live = () => ctx.isEnabled();

    app.get('/api/trivia/next', (req, res) => { if (!live()) return res.json({ error: 'disabled' }); res.json(triviaNext(req.query.channel, req.query.show) || { error: 'no trivia' }); });

    // Admin CRUD (stays open while disabled so questions can still be managed).
    app.get('/api/admin/trivia', (req, res) => res.json({ trivia: loadTrivia() }));
    app.post('/api/admin/trivia', (req, res) => {
      const b = req.body || {}; const list = loadTrivia();
      if (b.id && b.delete) { const i = list.findIndex(x => x.id === b.id); if (i >= 0) list.splice(i, 1); saveTrivia(list); res.json({ ok: true, trivia: list }); return; }
      const upd = {};
      for (const k of ['q','a','b','c','d','answer','tags','flagged','channel','shows','emojis']) if (b[k] !== undefined) upd[k] = b[k];
      if (typeof upd.tags === 'string') upd.tags = upd.tags.split(',').map(x => x.trim()).filter(Boolean);
      if (typeof upd.shows === 'string') upd.shows = upd.shows.split(',').map(x => x.trim()).filter(Boolean);
      if (typeof upd.emojis === 'string') upd.emojis = upd.emojis.split(/[ ,]+/).filter(Boolean).slice(0, 8);
      if (b.id) { const i = list.findIndex(x => x.id === b.id); if (i >= 0) list[i] = Object.assign({}, list[i], upd); }
      else { upd.id = crypto.randomBytes(4).toString('hex'); upd.usedAt = 0; list.push(upd); }
      saveTrivia(list); res.json({ ok: true, trivia: list });
    });

    app.post('/api/trivia/answer', (req, res) => {
      if (!live()) return res.json({ ok: false });
      const b = req.body || {};
      const id = String(b.id || ''); const viewer = String(b.viewer || 'anon');
      const ans = String(b.answer || '').toLowerCase();
      if (!id || !'abcd'.includes(ans)) return res.status(400).json({ error: 'need id and an answer a/b/c/d' });
      const a = loadAnswers();
      if (!a[id] || !a[id].viewers) a[id] = { a: (a[id] && a[id].a) || 0, b: (a[id] && a[id].b) || 0, c: (a[id] && a[id].c) || 0, d: (a[id] && a[id].d) || 0, viewers: {} };
      const prev = a[id].viewers[viewer];
      if (prev) a[id][prev]--;
      a[id][ans]++; a[id].viewers[viewer] = ans;
      if (Object.keys(a[id].viewers).length > 200) { const ks = Object.keys(a[id].viewers).slice(0, 100); for (const k of ks) { const v = a[id].viewers[k]; a[id][v]--; delete a[id].viewers[k]; } }
      saveAnswers(a);
      res.json({ ok: true, counts: { a: a[id].a, b: a[id].b, c: a[id].c, d: a[id].d } });
    });
    app.get('/api/trivia/answer', (req, res) => {
      const a = loadAnswers();
      const t = a[req.query.id];
      res.json({ counts: t ? { a: t.a || 0, b: t.b || 0, c: t.c || 0, d: t.d || 0 } : { a: 0, b: 0, c: 0, d: 0 }, voters: t ? Object.keys(t.viewers || {}).length : 0 });
    });
  },
};
