// Pure library-monitor logic. Shared by server.js and the node self-test.
'use strict';

function diffBySrc(currentEpisodes, scanned) {
  const cur = new Set(currentEpisodes.map(e => e.src));
  const next = new Set(scanned.map(e => e.src));
  const added = scanned.filter(e => !cur.has(e.src));
  const removedSrc = currentEpisodes.filter(e => !next.has(e.src)).map(e => e.src);
  return { added, removedSrc };
}

function stampAddedAt(added, now) {
  for (const e of added) e.addedAt = now;
  return added;
}

function windowFilter(episodes, now, windowDays) {
  return episodes.filter(e => !e.addedAt || (now - e.addedAt) <= windowDays * 86400000);
}

function sortNewestFirst(episodes) {
  return episodes.slice().sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
}

// NUL cannot appear in a src, so the join is unambiguous (['ab','c'] != ['a','bc']).
function episodeSetChanged(prevItems, nextItems) {
  return prevItems.map(i => i.src).join('\u0000') !== nextItems.map(i => i.src).join('\u0000');
}

// The one place a monitor setting gets clamped to what it means, shared by the
// server and the admin UI.
function normalizeMonitor(cfg) {
  cfg = cfg || {};
  let w = Number(cfg.windowDays);
  if (!Number.isFinite(w) || w <= 0) w = 7;
  w = Math.min(3650, Math.max(1, Math.round(w)));
  const list = Array.isArray(cfg.folders) ? cfg.folders : (cfg.folders != null ? [cfg.folders] : []);
  const folders = list.map((f) => String(f).trim()).filter((f) => f.length > 0).slice(0, 100);
  return { enabled: !!cfg.enabled, mode: cfg.mode === 'new' ? 'new' : 'grow', folders, windowDays: w };
}

// Per-channel isolation for the monitor loop: one throwing channel must not stop
// the others. Only republishes when the apply reported a change.
function runMonitorFor(ch, apply, republish) {
  try {
    const r = apply(ch);
    if (r && r.changed) republish(ch);
    return { ok: true, ...(r || {}) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

module.exports = { diffBySrc, stampAddedAt, windowFilter, sortNewestFirst, episodeSetChanged, normalizeMonitor, runMonitorFor };
