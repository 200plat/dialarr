// Brute-force lockout, pure — server.js owns the state object, the ban list and
// the clock; this only decides what a given (ip, state, banned, now) means.
// Strikes are per-IP wrong-credential logins: 10 → temp ban, durations escalate,
// the 3rd ban in a row is flagged for the caller's persistent list.

function normIp(raw) {
  const s = String(raw || '');
  return s.startsWith('::ffff:') ? s.slice(7) : s;
}

function check(ip, state, banned, now) {
  if (banned && banned[ip] != null) return { status: 'banned', bannedUntil: 0 };
  const rec = (state || {})[ip];
  if (rec && rec.bannedUntil > now) return { status: 'locked', bannedUntil: rec.bannedUntil };
  return { status: 'ok', bannedUntil: 0 };
}

function fail(ip, state, now, durations) {
  const rec = state[ip] || (state[ip] = { fails: 0, bans: 0, bannedUntil: 0 });
  rec.fails += 1;
  if (rec.fails < 10) return { ban: 0, bannedUntil: rec.bannedUntil };
  rec.bans += 1;
  rec.bannedUntil = now + durations[Math.min(rec.bans, durations.length) - 1];
  rec.fails = 0;
  return { ban: rec.bans, bannedUntil: rec.bannedUntil };
}

function clear(ip, state) {
  delete state[ip];
}

module.exports = { normIp, check, fail, clear };
