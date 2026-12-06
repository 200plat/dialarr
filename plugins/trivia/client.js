// Trivia plugin — client side. Self-contained: it builds its own DOM + CSS, holds its
// own state, and registers into the DIAL registry (break / content / quickbuttons).
// The core has zero trivia code — it only fires the hooks and hands us settings via DIAL.
(function () {
  if (!window.DIAL) return;
  const $ = DIAL.$;

  // Settings live off DIAL.settings (the core populates it from /api/settings, where the
  // server merges our viewerSettings). Fall back so a settings hiccup never breaks the box.
  const FALLBACK_EMOJIS = ['✅', '❌', '🤔', '🎉'];
  function emojis() {
    const s = DIAL.settings && DIAL.settings.plugins && DIAL.settings.plugins.trivia;
    return (s && Array.isArray(s.triviaEmojis) && s.triviaEmojis.length) ? s.triviaEmojis : FALLBACK_EMOJIS;
  }

  // Build the box + styles once (guarded, so a double load never duplicates them).
  if (!document.getElementById('trivia')) {
    const st = document.createElement('style');
    st.textContent = [
      /* occupies the break card's slot (same full-stage bg as .card, which it replaces),
         not an overlay on top of it. Left-aligned: Q runs long, answers indented one per
         row with the answer emoji standing in for the A–D letter, small + subtle. */
      '.trivia{position:absolute;inset:0;background:var(--bg);z-index:6;display:flex;flex-direction:column;justify-content:center;text-align:left;padding:clamp(1.5rem,5vw,4rem)}',
      '.trivia .trivia-inner{width:min(72ch,100%)}',
      '.trivia .trivia-kicker{font-size:0.66rem;letter-spacing:0.42em;text-transform:uppercase;color:var(--orange);font-weight:700;margin-bottom:0.9rem}',
      '.trivia .trivia-q{font-size:clamp(1.1rem,2.5vw,1.6rem);color:var(--text);line-height:1.4;font-weight:600;margin-bottom:1.5rem;max-width:60ch}',
      '.trivia .trivia-answers{display:flex;flex-direction:column;gap:0.35rem;padding-left:clamp(0.5rem,2vw,1.4rem);margin-bottom:1.4rem}',
      '.trivia .trivia-opt{display:flex;align-items:center;gap:0.8rem;text-align:left;background:transparent;color:var(--text);font:inherit;font-size:0.98rem;border:0;border-left:2px solid rgba(255,255,255,0.2);border-radius:0.35rem;padding:0.4rem 0.55rem;cursor:pointer;transition:background .12s ease,border-color .12s ease}',
      '.trivia .trivia-opt:hover{background:rgba(255,255,255,0.08)}',
      '.trivia .trivia-opt:focus-visible{outline:2px solid var(--orange);outline-offset:1px}',
      '.trivia .trivia-opt.picked{border-left-color:var(--yellow);background:rgba(255,255,255,0.11)}',
      '.trivia .trivia-emoji{font-size:1.12rem;line-height:1;flex:none;width:1.5em;text-align:center}',
      '.trivia .trivia-text{opacity:0.92}',
      '.trivia .trivia-foot{display:flex;align-items:baseline;gap:1rem;flex-wrap:wrap}',
      '.trivia .trivia-tally{font-size:0.82rem;color:rgba(255,255,255,0.62);letter-spacing:0.08em;min-height:1.1em}',
      '.trivia .trivia-hint{font-size:0.68rem;letter-spacing:0.16em;text-transform:uppercase;color:rgba(255,255,255,0.5)}'
    ].join('\n');
    document.head.appendChild(st);

    const box = document.createElement('div');
    box.id = 'trivia'; box.className = 'trivia hidden';
    box.innerHTML =
      '<div class="trivia-inner">' +
        '<div class="trivia-kicker">TRIVIA</div>' +
        '<div class="trivia-q"></div>' +
        '<div class="trivia-answers"></div>' +
        '<div class="trivia-foot">' +
          '<div class="trivia-tally"></div>' +
          '<div class="trivia-hint">tap an answer &middot; or press its emoji in chat</div>' +
        '</div>' +
      '</div>';
    const card = $('card');
    if (card) card.insertAdjacentElement('afterend', box); // sits in the card's slot, so it replaces it
    else (document.querySelector('section') || document.body).appendChild(box);
  }

  // --- state (owned by the plugin, not the core) ---
  let triviaCurrent = null, triviaLoading = false, triviaTallyTimer = null;

  function triviaShow(ch) {
    if (!ch || triviaCurrent || triviaLoading) return;
    triviaLoading = true;
    fetch('/api/trivia/next?channel=' + encodeURIComponent(ch.id))
      .then((r) => r.json())
      .then((t) => {
        triviaLoading = false;
        if (!t || t.error || !t.q || !t.id) return; // no question → leave the fallback card (bump / ad) up
        const q = $('trivia'); if (!q) return;
        triviaCurrent = t.id;
        const em = emojis().slice(0, 4);
        q.querySelector('.trivia-q').textContent = t.q;
        const list = q.querySelector('.trivia-answers'); if (list) list.innerHTML = '';
        'abcd'.split('').forEach((ans, i) => {
          if (!list) return;
          const b = document.createElement('button'); b.type = 'button'; b.className = 'trivia-opt'; b.dataset.slot = ans;
          const e2 = document.createElement('span'); e2.className = 'trivia-emoji'; e2.textContent = em[i] || ans;
          const tx = document.createElement('span'); tx.className = 'trivia-text'; tx.textContent = t[ans] || '';
          b.appendChild(e2); b.appendChild(tx);
          b.onclick = () => triviaVote(ans);
          list.appendChild(b);
        });
        const card = $('card'); if (card) card.classList.add('hidden'); // the trivia box IS the card for this slot
        q.classList.remove('hidden');
        triviaRenderTally(null);
        triviaRefreshTally(t.id);
        triviaTallyTimer = setInterval(() => triviaRefreshTally(t.id), 2000);
      })
      .catch(() => { triviaLoading = false; });
  }

  function triviaHide() {
    triviaCurrent = null;
    if (triviaTallyTimer) { clearInterval(triviaTallyTimer); triviaTallyTimer = null; }
    const q = $('trivia'); if (!q) return;
    q.classList.add('hidden');
    const qq = q.querySelector('.trivia-q'); if (qq) qq.textContent = '';
    const list = q.querySelector('.trivia-answers'); if (list) list.innerHTML = '';
    triviaRenderTally(null);
  }

  // One vote per question per viewer (re-picking just moves the vote); no-op off-break.
  function triviaVote(slot) {
    if (!triviaCurrent || !'abcd'.includes(slot)) return;
    const id = triviaCurrent; let counts;
    fetch('/api/trivia/answer', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, answer: slot, viewer: DIAL.identity() })
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => { counts = j ? j.counts : null; })
      .catch(() => {})
      .then(() => {
        document.querySelectorAll('.trivia-opt').forEach((b) => b.classList.toggle('picked', b.dataset.slot === slot));
        triviaRenderTally(counts);
      });
  }

  function triviaRefreshTally(id) {
    if (!id) return;
    fetch('/api/trivia/answer?id=' + encodeURIComponent(id))
      .then((r) => r.json())
      .then((j) => triviaRenderTally(j.counts))
      .catch(() => {});
  }

  function triviaRenderTally(counts) {
    const t = $('trivia-tally'); if (!t) return;
    if (!counts) { t.textContent = 'no votes yet'; return; }
    const em = emojis().slice(0, 4);
    const total = (counts.a || 0) + (counts.b || 0) + (counts.c || 0) + (counts.d || 0);
    if (!total) { t.textContent = 'no votes yet'; return; }
    t.textContent = ['a', 'b', 'c', 'd'].map((s, i) => (em[i] || s) + ' ' + (counts[s] || 0)).join('   ');
  }

  // --- DIAL hooks ---
  // break: take a break slot when we have (or can pull) a question; hide on non-final
  //        commercial slots so the ad slides play; a "true" return tells the core to skip
  //        its fallback card (used when a Q is already on screen for this break).
  DIAL.break.push(function (ctx) {
    if (ctx.kind === 'commercial' && !ctx.isLast) { triviaHide(); return false; }
    if (triviaCurrent) return true;
    triviaShow(ctx.ch); // fetches; on success hides the fallback card + shows the box
    return false;
  });
  // content: any real video / off-air means the break is over → hide.
  DIAL.content.push(function () { triviaHide(); });
  // quickbuttons: the 4 answer emojis double as vote buttons (and chat reacts).
  DIAL.quickbuttons.push(function () {
    return emojis().slice(0, 4).map((e, i) => ({
      emoji: e,
      title: 'vote ' + 'abcd'[i].toUpperCase() + ' (and react)',
      cls: 'vote',
      onclick: () => { DIAL.chatPost(e); triviaVote('abcd'[i]); }
    }));
  });
})();
