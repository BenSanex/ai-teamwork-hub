'use strict';
/* Canvas UI. Plain JS, no framework. All state text goes through createElement/textContent. */
(() => {
  // Theme must land on <html> before the stylesheet paints anything: this is the first thing
  // the script does, ahead of every other lookup below, so there is no flash of the other theme.
  try {
    { const t = localStorage.getItem('workhub.theme'); if (t === 'zen' || t === 'washi') document.documentElement.setAttribute('data-theme', 'zen'); if (t === 'washi') document.documentElement.classList.add('washi'); if (t === 'frost') document.documentElement.setAttribute('data-theme', 'frost'); if (t === 'autumn') document.documentElement.setAttribute('data-theme', 'autumn'); if (t === 'rain') document.documentElement.setAttribute('data-theme', 'rain'); }
  } catch (e) { /* storage may be blocked */ }
  const PANE = new URLSearchParams(location.search).get('pane') || '';
  const HOST_TOKEN = (document.querySelector('meta[name="pi-canvas-host-token"]') || {}).content || '';
  // "/chat" through the supervisor's public port, the chat host's own origin when run standalone, '' when it is down.
  const HOST_BASE = (document.querySelector('meta[name="pi-canvas-host-base"]') || {}).content || '';
  const STATES = ['running', 'waiting-review', 'waiting-user', 'blocked', 'landed', 'done'];
  const STATE_LABEL = {
    'running': 'running', 'waiting-review': 'waiting review', 'waiting-user': 'waiting on you',
    'blocked': 'blocked', 'landed': 'landed', 'done': 'done',
  };
  const reducedMq = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  function currentTheme() {
    const t = document.documentElement.getAttribute('data-theme');
    return t === 'zen' ? 'zen' : t === 'frost' ? 'frost' : t === 'autumn' ? 'autumn' : t === 'rain' ? 'rain' : 'neon';
  }

  // ---------- tiny DOM helpers ----------
  const $ = (id) => document.getElementById(id);
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function setText(n, t) { t = String(t == null ? '' : t); if (n.textContent !== t) n.textContent = t; }
  function setAttr(n, k, v) { if (n.getAttribute(k) !== v) n.setAttribute(k, v); }

  // ---------- local file paths ----------
  // Windows drive path, ~-relative path, or UNC path. Stops at whitespace/quotes/brackets so a
  // path embedded in a sentence or list doesn't swallow trailing punctuation.
  const PATH_RE = /(?:[A-Za-z]:\\|~[\\/]|\\\\(?=[^\s\\]))[^\s`"'()[\],;]*/g;
  function mkPathLink(text) {
    const a = document.createElement('a');
    a.className = 'local-path';
    a.href = '#';
    a.title = 'Open on this PC';
    a.dataset.path = text;
    a.textContent = text;
    return a;
  }
  /** Appends `text` to `parent` as text + <a class="local-path"> nodes for any paths found. No markdown. */
  function appendPaths(parent, text) {
    PATH_RE.lastIndex = 0;
    let last = 0;
    let m;
    while ((m = PATH_RE.exec(text)) !== null) {
      if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
      let p = m[0];
      const trail = /[.:]+$/.exec(p);
      if (trail) p = p.slice(0, p.length - trail[0].length);
      parent.appendChild(mkPathLink(p));
      if (trail) parent.appendChild(document.createTextNode(trail[0]));
      last = m.index + m[0].length;
    }
    if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
  }
  /** Same as setText, but local paths become clickable <a> nodes instead of plain text. */
  function setTextLinkified(n, t) {
    t = String(t == null ? '' : t);
    if (n.dataset.rawText === t) return;
    n.dataset.rawText = t;
    n.replaceChildren();
    appendPaths(n, t);
  }
  /** Walks already-rendered DOM (markdown output, sanitized sketch HTML) and linkifies local paths in place. */
  function linkifyPathsInDom(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const p = node.parentNode;
        if (!p || p.nodeName === 'A' || p.nodeName === 'SCRIPT' || p.nodeName === 'STYLE') return NodeFilter.FILTER_REJECT;
        PATH_RE.lastIndex = 0;
        return PATH_RE.test(node.nodeValue) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      },
    });
    const targets = [];
    let node;
    while ((node = walker.nextNode())) targets.push(node);
    targets.forEach((n) => {
      const frag = document.createDocumentFragment();
      appendPaths(frag, n.nodeValue);
      n.parentNode.replaceChild(frag, n);
    });
  }
  function toggleCls(n, c, on) { if (n.classList.contains(c) !== !!on) n.classList.toggle(c, !!on); }

  // ---------- state ----------
  let snap = null;
  let rev = -1;
  let demo = false;
  let es = null;
  let backoff = 1000;
  let retryTimer = 0;
  let selEl = null;
  // Done to-dos older than a day sit behind the "Done (N)" fold line, which always starts folded.
  let doneCollapsed = true;
  const DONE_RECENT_MS = 24 * 3600 * 1000;
  // Persisted fold states: the "I'm watching" sub-list and the Landed workstream group start closed.
  const LS_WATCH_OPEN = 'workhub.watching.open';
  const LS_LANDED_OPEN = 'workhub.landed.open';
  const LANDED_MAX_AGE_MS = 3 * 24 * 3600 * 1000; // older landed cards sit behind "Show older"
  let watchOpen = false;
  let landedOpen = false;
  let landedOlder = false;
  try {
    watchOpen = localStorage.getItem(LS_WATCH_OPEN) === '1';
    landedOpen = localStorage.getItem(LS_LANDED_OPEN) === '1';
  } catch (e) { /* storage may be blocked */ }
  function saveFlag(key, on) {
    try { localStorage.setItem(key, on ? '1' : '0'); } catch (e) { /* storage may be blocked */ }
  }
  let groupMode = true;
  try { groupMode = localStorage.getItem('canvas.group') !== 'flat'; } catch (e) { /* storage may be blocked */ }
  const f = { states: new Set(), q: '' };
  const expanded = new Set();
  const expandedThreads = new Set(); // 'card:ID' or 'todo:tN'
  const expandedTodos = new Set(); // to-do ids whose context panel is open
  const sentButtons = new Map(); // "cardId|label" -> expiry ms
  let cardMap = new Map();

  // ---------- time ----------
  function fmtAgo(iso) {
    const t = Date.parse(iso);
    if (!iso || isNaN(t)) return '';
    const s = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (s < 45) return 'just now';
    const m = Math.round(s / 60);
    if (m < 60) return m + 'm ago';
    const h = Math.round(m / 60);
    if (h < 48) return h + 'h ago';
    return Math.round(h / 24) + 'd ago';
  }
  function fmtClock(iso) {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    const now = new Date();
    const same = d.toDateString() === now.toDateString();
    return same
      ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      : d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }
  function fullTime(iso) {
    const d = new Date(iso);
    return isNaN(d.getTime()) ? String(iso || '') : iso + ' (' + d.toLocaleString() + ')';
  }
  function timeEl(iso, mode, prefix) {
    const t = el('time');
    t.dataset.mode = mode;
    t.dataset.prefix = prefix || '';
    refreshTime(t, iso);
    return t;
  }
  function refreshTime(t, iso) {
    t.dataset.ts = iso || '';
    setAttr(t, 'title', fullTime(iso));
    if (iso) setAttr(t, 'datetime', iso);
    setText(t, t.dataset.mode === 'ago' ? (t.dataset.prefix || '') + fmtAgo(iso) : fmtClock(iso));
  }
  function tickTimes() {
    document.querySelectorAll('time[data-mode="ago"]').forEach((t) => refreshTime(t, t.dataset.ts));
  }

  // ---------- safe links + markdown-ish ----------
  function safeUrl(u) {
    try {
      const p = new URL(String(u));
      return (p.protocol === 'http:' || p.protocol === 'https:') ? p.href : null;
    } catch (e) { return null; }
  }
  function mkLink(url, label, cls) {
    const href = safeUrl(url);
    if (!href) return el('span', cls, label == null ? String(url) : label);
    const a = el('a', cls, label == null ? href : label);
    a.href = href;
    a.rel = 'noopener noreferrer';
    a.target = '_blank';
    return a;
  }
  // The hub's own image route; mirrors IMAGE_SRC_RE in images.ts. Nothing else renders as an image.
  const IMAGE_SRC_RE = /^\/images\/[0-9a-f]{64}\.(png|jpg|gif|webp)$/;
  function mkImg(src, caption) {
    const img = el('img', 'hub-img');
    img.src = src;
    img.alt = caption;
    img.title = caption;
    img.loading = 'lazy';
    return img;
  }
  function inline(parent, s, noBold) {
    // Groups: 2/3 = ![caption](/images/...), 4/5 = [label](url), 6 = bold, 7 = code, else a bare URL.
    const re = /(!\[([^\]\n]*)\]\((\/images\/[0-9a-f]{64}\.(?:png|jpg|gif|webp))\)|\[([^\]\n]+)\]\((https?:\/\/[^\s)<>"']+)\)|\*\*([^*\n]+)\*\*|`([^`\n]+)`|https?:\/\/[^\s<>"']+)/g;
    let last = 0;
    let m;
    while ((m = re.exec(s)) !== null) {
      if (m.index > last) parent.appendChild(document.createTextNode(s.slice(last, m.index)));
      if (m[3] !== undefined) {
        parent.appendChild(mkImg(m[3], m[2]));
      } else if (m[4] !== undefined) {
        parent.appendChild(mkLink(m[5], m[4]));
      } else if (m[6] !== undefined && !noBold) {
        const b = el('strong');
        inline(b, m[6], true);
        parent.appendChild(b);
      } else if (m[7] !== undefined) {
        parent.appendChild(el('code', null, m[7]));
      } else if (m[0].charAt(0) === 'h') {
        let url = m[0];
        const trail = /[.,;:!?)\]}]+$/.exec(url);
        if (trail) url = url.slice(0, url.length - trail[0].length);
        parent.appendChild(mkLink(url, url));
        if (trail) parent.appendChild(document.createTextNode(trail[0]));
      } else {
        parent.appendChild(document.createTextNode(m[0]));
      }
      last = m.index + m[0].length;
    }
    if (last < s.length) parent.appendChild(document.createTextNode(s.slice(last)));
  }
  /** Card detail markdown. Shares the Sketch renderer (headings, lists, code, pipe tables). */
  function renderMd(text) { return renderSketchMd(text); }

  // ---------- image lightbox ----------
  let lightbox = null;
  function closeLightbox() { if (lightbox) lightbox.hidden = true; }
  function openLightbox(img) {
    if (!lightbox) {
      lightbox = el('div', 'lightbox');
      lightbox.hidden = true;
      lightbox.setAttribute('role', 'dialog');
      lightbox.setAttribute('aria-modal', 'true');
      lightbox.append(el('img', 'lightbox-img'), el('div', 'lightbox-cap'));
      lightbox.addEventListener('click', closeLightbox);
      document.body.appendChild(lightbox);
    }
    lightbox.firstChild.src = img.getAttribute('src');
    lightbox.firstChild.alt = img.alt || '';
    lightbox.lastChild.textContent = img.alt || '';
    lightbox.lastChild.hidden = !img.alt;
    lightbox.hidden = false;
  }
  document.addEventListener('click', (ev) => {
    const t = ev.target;
    if (t instanceof Element && t.matches('img.hub-img') && IMAGE_SRC_RE.test(t.getAttribute('src') || '')) openLightbox(t);
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && lightbox && !lightbox.hidden) { ev.stopPropagation(); closeLightbox(); }
  }, true);

  // ---------- pages: sandboxed frames + modal ----------
  const PAGE_FRAMES = new Map();   // iframe element -> page id
  const PAGE_MAX_ANSWER = 32768;
  function pageTheme() {
    const probe = el('div');
    probe.style.cssText = 'position:absolute;visibility:hidden;width:0;height:0;background:var(--bg0)';
    document.body.appendChild(probe);
    const m = /rgba?\(\s*(\d+)[ ,]+(\d+)[ ,]+(\d+)/.exec(getComputedStyle(probe).backgroundColor || '');
    probe.remove();
    if (!m) return 'dark';
    return (0.2126 * +m[1] + 0.7152 * +m[2] + 0.0722 * +m[3]) / 255 > 0.5 ? 'light' : 'dark';
  }
  function pruneFrames() {
    PAGE_FRAMES.forEach((id, f) => { if (!f.isConnected) PAGE_FRAMES.delete(f); });
  }
  function releasePageFrame(f) { PAGE_FRAMES.delete(f); }
  // Board theme tokens -> the frame's own variable names. The frame keeps its sandbox (no
  // same-origin), so the values travel by postMessage and the frame sets them as custom properties.
  const PAGE_THEME_VARS = {
    bg: '--glass-solid', fg: '--text', muted: '--muted', line: '--line-strong', field: '--bg1', accent: '--accent',
    ok: '--ok', warn: '--warn', bad: '--bad', radius: '--radius-sm', font: '--font', 'font-head': '--font-head', mono: '--mono',
  };
  function pageThemeMessage() {
    const cs = getComputedStyle(document.documentElement);
    const vars = {};
    Object.keys(PAGE_THEME_VARS).forEach((k) => { const v = cs.getPropertyValue(PAGE_THEME_VARS[k]).trim(); if (v) vars[k] = v; });
    return { type: 'workhub-theme', scheme: pageTheme(), vars };
  }
  function sendPageTheme(f, msg) {
    if (f.contentWindow) f.contentWindow.postMessage(msg || pageThemeMessage(), '*');
  }
  new MutationObserver(() => {
    pruneFrames();
    if (PAGE_FRAMES.size === 0) return;
    const msg = pageThemeMessage();
    PAGE_FRAMES.forEach((id, f) => sendPageTheme(f, msg));
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class'] });
  // autosize: the frame takes its content height (CSS caps it at 70vh, the page scrolls past that).
  function createPageFrame(id, autosize) {
    pruneFrames();
    const f = document.createElement('iframe');
    f.className = autosize ? 'page-frame autosize' : 'page-frame';
    f.addEventListener('load', () => sendPageTheme(f));
    f.setAttribute('sandbox', 'allow-scripts allow-forms');
    f.setAttribute('referrerpolicy', 'no-referrer');
    f.setAttribute('loading', 'lazy');
    f.setAttribute('title', 'Page ' + id);
    f.src = '/page-frame/' + encodeURIComponent(id) + '?theme=' + pageTheme();
    PAGE_FRAMES.set(f, id);
    return f;
  }
  function pageById(id) { return snap && Array.isArray(snap.pages) ? snap.pages.find((p) => p.id === id) || null : null; }
  function cardPage(cardId) {
    const all = snap && Array.isArray(snap.pages) ? snap.pages : [];
    let best = null;
    all.forEach((p) => {
      if (p.kind === 'report' && p.cardId === cardId && (!best || String(p.updatedAt) > String(best.updatedAt))) best = p;
    });
    return best;
  }
  function pageTodo(id) {
    if (!snap) return null;
    return snap.todos.find((t) => t.pageId === id && t.state === 'open') || snap.todos.find((t) => t.pageId === id) || null;
  }
  async function handlePageSubmit(frame, id, answer) {
    let text;
    try { text = JSON.stringify(answer); } catch (e) { text = undefined; }
    if (typeof text !== 'string' || !answer || typeof answer !== 'object' || Array.isArray(answer)) { toast('That answer could not be sent.', true); return; }
    if (new TextEncoder().encode(text).length > PAGE_MAX_ANSWER) { toast('Answer is too large (32 KB limit).', true); return; }
    const meta = pageById(id);
    if (meta && meta.answeredAt) { toast('Already answered'); return; }
    try {
      await post({ type: 'page_submit', id, answer });
      if (frame.contentWindow) frame.contentWindow.postMessage({ type: 'workhub-answered' }, '*');
    } catch (err) {
      const msg = String((err && err.message) || err);
      if (/409|already/i.test(msg)) toast('Already answered');
      else if (/413|large/i.test(msg)) toast('Answer is too large (32 KB limit).', true);
      else toast('Answer failed: ' + msg, true);
    }
  }
  window.addEventListener('message', (ev) => {
    if (ev.origin !== 'null' || !ev.source) return;
    let frame = null;
    PAGE_FRAMES.forEach((id, f) => { if (f.isConnected && f.contentWindow === ev.source) frame = f; });
    if (!frame) return;
    const d = ev.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'workhub-height') {
      const h = typeof d.height === 'number' ? d.height : NaN;
      // border-box frame: add its border so content that fits exactly does not scroll.
      if (Number.isFinite(h) && frame.classList.contains('autosize')) frame.style.height = Math.max(24, Math.min(20000, Math.ceil(h))) + (frame.offsetHeight - frame.clientHeight) + 'px';
    } else if (d.type === 'workhub-submit') {
      // Activation in the frame propagates up to the board: a page script cannot answer on load,
      // only within a few seconds of the user clicking or typing.
      if (navigator.userActivation && !navigator.userActivation.isActive) { toast('Ignored an answer the page sent without a click.', true); return; }
      handlePageSubmit(frame, PAGE_FRAMES.get(frame), d.answer);
    } else if (d.type === 'workhub-jump') {
      // Scrolls the chat to a message (an evidence link on a skill-audit page); click-only, like submit.
      if (navigator.userActivation && !navigator.userActivation.isActive) return;
      if (typeof d.anchor !== 'string' || !/^(user|custom|assistant):\d{1,16}$/.test(d.anchor)) return;
      closePageModal();
      jumpToConversation({ sourceMessageId: d.anchor });
    }
  });

  let pageModal = null;
  function closePageModal() {
    if (!pageModal) return;
    const m = pageModal;
    pageModal = null;
    if (m.frame) releasePageFrame(m.frame);
    m.root.remove();
    if (m.opener && m.opener.isConnected && typeof m.opener.focus === 'function') m.opener.focus();
  }
  function modalBtn(label, title, fn) {
    const b = el('button', 'icon-sm', label);
    b.type = 'button';
    b.title = title;
    b.addEventListener('click', fn);
    return b;
  }
  // Header follows the snapshot (title, Answered chip, jump buttons); the frame is kept as is.
  function updatePageModal() {
    if (!pageModal) return;
    const m = pageModal;
    const p = pageById(m.id);
    if (!p) { closePageModal(); return; }
    const t = pageTodo(m.id);
    const card = t ? firstExistingCard(t) : null;
    const ag = t && t.agentSession ? t.agentSession : null;
    const sig = [p.title, p.kind, p.answeredAt || '', t ? t.id : '', (t && t.sourceMessageId) || '', card || '', ag ? 1 : 0].join('\u0001');
    if (sig === m.sig) return;
    m.sig = sig;
    m.title.textContent = p.title;
    m.kind.textContent = p.kind;
    m.chip.hidden = !p.answeredAt;
    m.jump.replaceChildren();
    if (t && t.sourceMessageId) m.jump.appendChild(modalBtn('Jump to chat', 'Scroll the chat to the message this came from', () => { closePageModal(); jumpToConversation(t); }));
    if (card) m.jump.appendChild(modalBtn('Open workstream', 'Jump to ' + card, () => { closePageModal(); jumpToCard(card); }));
    if (ag) m.jump.appendChild(modalBtn('Open agent', ag.name || 'agent run', () => { closePageModal(); openTodoAgent(t); }));
  }
  function openPage(id) {
    if (!pageById(id)) { toast('Page ' + id + ' not found', true); return; }
    if (pageModal && pageModal.id === id) { updatePageModal(); return; }
    const opener = pageModal ? pageModal.opener : document.activeElement;
    closePageModal();
    const root = el('div', 'page-modal');
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.setAttribute('aria-label', 'Page');
    const box = el('div', 'page-modal-box');
    const head = el('div', 'page-modal-head');
    const title = el('h2', 'page-modal-title');
    const kind = el('span', 'chip page-kind');
    const chip = el('span', 'chip state-note answer', 'Answered');
    chip.hidden = true;
    const jump = el('div', 'page-modal-jump');
    const closeBtn = modalBtn('Close', 'Close (Esc)', () => closePageModal());
    head.append(title, kind, chip, jump, closeBtn);
    const body = el('div', 'page-modal-body');
    const frame = createPageFrame(id);
    body.appendChild(frame);
    box.append(head, body);
    root.appendChild(box);
    root.addEventListener('mousedown', (ev) => { if (ev.target === root) closePageModal(); });
    document.body.appendChild(root);
    pageModal = { id, root, frame, title, kind, chip, jump, opener, sig: '' };
    updatePageModal();
    closeBtn.focus();
  }
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && pageModal && !(lightbox && !lightbox.hidden)) { ev.stopPropagation(); closePageModal(); }
  }, true);

  // ---------- keyed list with diff render ----------
  const rm = () => reducedMq.matches;
  // Staggers cards/rows that appear together in one renderAll() pass (~30ms apart, capped at
  // 600ms); reset at the top of renderAll so an unrelated item appearing later isn't delayed by it.
  let enterSeq = 0;
  function enter(node) {
    if (rm()) return;
    const delayMs = Math.min(enterSeq * 30, 600);
    enterSeq++;
    node.style.setProperty('--enter-delay', delayMs + 'ms');
    node.classList.add('enter');
    const done = () => { node.classList.remove('enter'); node.style.removeProperty('--enter-delay'); };
    node.addEventListener('animationend', done, { once: true });
    setTimeout(done, 700 + delayMs);
  }
  function flash(node) {
    if (rm()) return;
    node.classList.remove('flash');
    void node.offsetWidth;
    node.classList.add('flash');
    setTimeout(() => node.classList.remove('flash'), 1000);
  }
  /** Reveals changed card status text left-to-right over ~400ms. Not used on first render. */
  function typeReveal(node) {
    if (rm()) return;
    node.classList.remove('type-in');
    void node.offsetWidth;
    node.classList.add('type-in');
    setTimeout(() => node.classList.remove('type-in'), 450);
  }
  function leave(node) {
    if (node.classList.contains('leaving')) return;
    if (selEl === node) selEl = null;
    if (rm() || !node.isConnected) { node.remove(); return; }
    node.style.height = node.offsetHeight + 'px';
    void node.offsetHeight;
    node.classList.add('leaving');
    setTimeout(() => node.remove(), 320);
  }
  function place(container, nodes) {
    const skip = (n) => { while (n && n.classList.contains('leaving')) n = n.nextElementSibling; return n; };
    let cur = skip(container.firstElementChild);
    for (const n of nodes) {
      if (cur === n) cur = skip(cur.nextElementSibling);
      else container.insertBefore(n, cur);
    }
  }
  class KeyedList {
    constructor(container, onRemove) { this.c = container; this.m = new Map(); this.onRemove = onRemove || null; }
    sync(items, key, create, update) {
      const seen = new Set();
      const nodes = [];
      for (const it of items) {
        const k = key(it);
        seen.add(k);
        let r = this.m.get(k);
        let fresh = false;
        if (!r) { r = create(it); this.m.set(k, r); fresh = true; }
        update(r, it, fresh);
        if (fresh) enter(r.el);
        nodes.push(r.el);
      }
      for (const [k, r] of this.m) {
        if (!seen.has(k)) { if (this.onRemove) this.onRemove(r); leave(r.el); this.m.delete(k); }
      }
      if (this.c) place(this.c, nodes);
      return nodes;
    }
  }

  // ---------- connection / header ----------
  function setConn(state) {
    const b = $('conn');
    setAttr(b, 'data-state', state);
    setText($('conn-text'), state === 'live' ? 'live' : state === 'demo' ? 'demo data' : 'reconnecting');
  }
  let lastCount = -1;
  function renderHeader() {
    const n = snap.needsCount;
    const pill = $('needs-pill');
    setText($('needs-count'), n);
    toggleCls(pill, 'has-items', n > 0);
    if (lastCount !== -1 && n > lastCount && !rm()) {
      pill.classList.remove('bump');
      void pill.offsetWidth;
      pill.classList.add('bump');
    }
    lastCount = n;
    if (!PANE) {
      const title = n > 0 ? '(' + n + ') Workhub' : 'Workhub';
      if (document.title !== title) document.title = title;
    }
  }

  // ---------- filters ----------
  function cardMatches(c) {
    if (f.states.size && !f.states.has(c.state)) return false;
    if (!f.q) return true;
    return (c.id + ' ' + c.title + ' ' + c.status).toLowerCase().includes(f.q);
  }
  function todoMatches(t) {
    if (f.states.size) {
      const ok = t.cardIds.some((id) => { const c = cardMap.get(id); return c && f.states.has(c.state); });
      if (!ok) return false;
    }
    if (!f.q) return true;
    return (t.id + ' ' + t.text + ' ' + (t.answer || '') + ' ' + t.cardIds.join(' ')).toLowerCase().includes(f.q);
  }
  function feedMatches(e) {
    if (f.states.size) {
      const c = e.ticket ? cardMap.get(e.ticket) : null;
      if (!c || !f.states.has(c.state)) return false;
    }
    if (!f.q) return true;
    return ((e.ticket || '') + ' ' + e.text).toLowerCase().includes(f.q);
  }
  const filterChips = new Map();
  function buildFilterChips() {
    const box = $('state-filters');
    STATES.forEach((s) => {
      const b = el('button', 'fchip');
      b.type = 'button';
      b.dataset.state = s;
      b.setAttribute('aria-pressed', 'false');
      b.title = 'Show only ' + STATE_LABEL[s] + ' items (click again to remove)';
      const label = el('span', null, STATE_LABEL[s]);
      const n = el('span', 'n', '0');
      b.append(label, n);
      b.addEventListener('click', () => {
        if (f.states.has(s)) f.states.delete(s); else f.states.add(s);
        renderAll();
      });
      box.appendChild(b);
      filterChips.set(s, { b, n });
    });
  }
  function renderFilterChips() {
    const counts = {};
    snap.workstreams.forEach((c) => { counts[c.state] = (counts[c.state] || 0) + 1; });
    STATES.forEach((s) => {
      const r = filterChips.get(s);
      setAttr(r.b, 'aria-pressed', f.states.has(s) ? 'true' : 'false');
      setText(r.n, counts[s] || 0);
    });
    const any = f.states.size > 0 || f.q !== '';
    $('clear-filter').hidden = !any;
  }
  function setQuery(q, focusInput) {
    const inp = $('filter');
    inp.value = q;
    f.q = q.trim().toLowerCase();
    if (focusInput) inp.focus();
    renderAll();
  }
  function clearFilters() {
    f.states.clear();
    $('filter').value = '';
    f.q = '';
    renderAll();
  }

  // ---------- optimistic actions ----------
  function toast(msg, isErr) {
    const box = $('toasts');
    const t = el('div', 'toast' + (isErr ? ' err' : ''), msg);
    box.appendChild(t);
    setTimeout(() => {
      t.classList.add('out');
      setTimeout(() => t.remove(), 350);
    }, isErr ? 5000 : 2500);
  }
  async function post(body) {
    const res = await fetch('/api/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    let data = null;
    try { data = await res.json(); } catch (e) { /* non-JSON error body */ }
    if (!res.ok || !data || data.ok === false) {
      throw new Error((data && (data.error || data.message)) || ('HTTP ' + res.status));
    }
    return data;
  }
  function recount() {
    const open = snap.todos.filter((t) => t.state === 'open');
    snap.openCount = open.length;
    snap.needsCount = open.filter((t) => t.owner !== 'cos').length;
  }
  function todoAction(id, patch, body) {
    const t = snap.todos.find((x) => x.id === id);
    if (!t) return;
    const prev = { state: t.state, answer: t.answer, owner: t.owner, updatedAt: t.updatedAt };
    patch(t);
    const stamp = new Date().toISOString();
    t.updatedAt = stamp;
    recount();
    renderAll();
    if (demo) return;
    post(body).then((d) => {
      if (d.snapshot) applySnapshot(d.snapshot);
    }).catch((err) => {
      const cur = snap.todos.find((x) => x.id === id);
      if (cur && cur.updatedAt === stamp) { Object.assign(cur, prev); recount(); renderAll(); }
      toast('Action failed: ' + err.message, true);
    });
  }
  function toggleTodo(t) {
    if (t.kind === 'decision') return;
    const done = t.state === 'done';
    todoAction(t.id, (x) => { x.state = done ? 'open' : 'done'; },
      { type: done ? 'todo_reopen' : 'todo_done', id: t.id });
  }
  function toggleOwner(t) {
    if (t.kind === 'decision') return;
    const owner = t.owner === 'cos' ? 'user' : 'cos';
    todoAction(t.id, (x) => { x.owner = owner; }, { type: 'todo_owner', id: t.id, owner });
  }
  function decide(t, answer) {
    todoAction(t.id, (x) => { x.state = 'answered'; x.answer = answer; },
      { type: 'decision', id: t.id, answer });
  }
  function sendButton(cardId, label, btn) {
    const key = cardId + '|' + label;
    sentButtons.set(key, Date.now() + 1600);
    btn.classList.add('sent');
    setTimeout(() => {
      sentButtons.delete(key);
      btn.classList.remove('sent');
    }, 1600);
    if (demo) return;
    post({ type: 'button', cardId, label }).then((d) => {
      if (d.snapshot) applySnapshot(d.snapshot);
    }).catch((err) => {
      sentButtons.delete(key);
      btn.classList.remove('sent');
      toast('Button "' + label + '" failed: ' + err.message, true);
    });
  }

  // ---------- free text: decision "other", notes, inline edit ----------
  function makeTextBox(opts) {
    const box = el('div', 'textbox');
    const ta = document.createElement('textarea');
    ta.placeholder = opts.placeholder || '';
    ta.maxLength = 1000;
    box.appendChild(ta);
    // Per-note toggle (e.g. "Send to lead" vs "Send to chief of staff"): only shown when the
    // caller passes opts.toggle, which noteOnCard does when the card has a running lead.
    let toggleInput = null;
    if (opts.toggle) {
      const toggleRow = el('div', 'textbox-toggle');
      const label = document.createElement('label');
      toggleInput = document.createElement('input');
      toggleInput.type = 'checkbox';
      toggleInput.checked = !!opts.toggle.defaultOn;
      label.append(toggleInput, document.createTextNode(' ' + opts.toggle.label));
      toggleRow.appendChild(label);
      box.appendChild(toggleRow);
    }
    const row = el('div', 'textbox-row');
    const send = el('button', 'tb-send', opts.submitLabel || 'Send');
    send.type = 'button';
    const cancel = el('button', 'tb-cancel', 'Cancel');
    cancel.type = 'button';
    row.append(send, cancel);
    box.append(row);
    let closed = false;
    function close() {
      if (closed) return;
      closed = true;
      box.remove();
      if (opts.onClose) opts.onClose();
    }
    function submit() {
      const v = ta.value.trim();
      if (!v) { close(); return; }
      opts.onSubmit(v, toggleInput ? toggleInput.checked : undefined);
      close();
    }
    send.addEventListener('click', submit);
    cancel.addEventListener('click', close);
    ta.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') { ev.stopPropagation(); close(); }
      else if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); ev.stopPropagation(); submit(); }
    });
    box.close = close;
    setTimeout(() => ta.focus(), 0);
    return box;
  }
  function decideOther(t, text) {
    const prev = { state: t.state, answer: t.answer, updatedAt: t.updatedAt };
    t.state = 'answered';
    t.answer = text;
    t.updatedAt = new Date().toISOString();
    recount();
    renderAll();
    if (demo) return;
    post({ type: 'decision', id: t.id, answer: text, other: true }).then((d) => {
      if (d.snapshot) applySnapshot(d.snapshot);
    }).catch((err) => {
      const cur = snap.todos.find((x) => x.id === t.id);
      if (cur) Object.assign(cur, prev);
      recount();
      renderAll();
      toast('Decision failed: ' + err.message, true);
    });
  }
  function addNoteOptimistic(arr, text, sentTo) {
    const next = arr.slice();
    const entry = { t: new Date().toISOString(), who: 'user', text };
    if (sentTo) entry.sentTo = sentTo;
    next.push(entry);
    return next.slice(-50);
  }
  /** A running top-level lead for this card (tier lead, matched by label), or null. Drives the note composer's "Send to lead" toggle. */
  function findRunningLeadForCard(cardId) {
    return (snap.agents || []).find((a) => a.label === cardId && a.tier === 'lead' && a.status === 'running') || null;
  }
  function noteOnTodo(t, text) {
    t.thread = addNoteOptimistic(Array.isArray(t.thread) ? t.thread : [], text);
    expandedThreads.add('todo:' + t.id);
    renderAll();
    if (demo) return;
    post({ type: 'note', target: 'todo', id: t.id, text }).then((d) => {
      if (d.snapshot) applySnapshot(d.snapshot);
    }).catch((err) => { toast('Note failed: ' + err.message, true); });
  }
  function noteOnCard(c, text, toLead, leadSessionName) {
    c.thread = addNoteOptimistic(Array.isArray(c.thread) ? c.thread : [], text, toLead ? leadSessionName : null);
    expandedThreads.add('card:' + c.id);
    renderAll();
    if (demo) return;
    post({ type: 'note', target: 'card', id: c.id, text, toLead }).then((d) => {
      if (d.snapshot) applySnapshot(d.snapshot);
    }).catch((err) => { toast('Note failed: ' + err.message, true); });
  }
  function editTodoText(t, newText) {
    const prev = { text: t.text, updatedAt: t.updatedAt };
    t.text = newText;
    t.updatedAt = new Date().toISOString();
    renderAll();
    if (demo) return;
    post({ type: 'todo_edit', id: t.id, text: newText }).then((d) => {
      if (d.snapshot) applySnapshot(d.snapshot);
    }).catch((err) => {
      const cur = snap.todos.find((x) => x.id === t.id);
      if (cur) Object.assign(cur, prev);
      renderAll();
      toast('Edit failed: ' + err.message, true);
    });
  }

  // ---------- selection ----------
  function select(node, scroll) {
    if (selEl && selEl !== node) selEl.classList.remove('sel');
    selEl = node;
    if (node) {
      node.classList.add('sel');
      if (scroll) node.scrollIntoView({ block: 'nearest', behavior: rm() ? 'auto' : 'smooth' });
    }
  }
  function navItems() {
    return Array.from(document.querySelectorAll('[data-nav]'))
      .filter((n) => !n.classList.contains('leaving') && n.getClientRects().length > 0);
  }
  function move(dir) {
    const items = navItems();
    if (!items.length) return;
    const i = selEl ? items.indexOf(selEl) : -1;
    let ni;
    if (i < 0) ni = dir > 0 ? 0 : items.length - 1;
    else ni = Math.min(items.length - 1, Math.max(0, i + dir));
    select(items[ni], true);
  }
  function activateSelected() {
    if (!selEl || !selEl.isConnected) return;
    const nav = selEl.dataset.nav;
    if (nav === 'card') toggleCard(selEl.dataset.id);
    else if (nav === 'todo') {
      const t = snap.todos.find((x) => x.id === selEl.dataset.id);
      if (!t) return;
      toggleTodoOpen(t.id);
      if (t.kind === 'decision' && expandedTodos.has(t.id)) {
        const b = selEl.querySelector('.opt');
        if (b) b.focus();
      }
    }
  }

  // ---------- cross links ----------
  function highlight(node) {
    node.classList.remove('hl');
    void node.offsetWidth;
    node.classList.add('hl');
    setTimeout(() => node.classList.remove('hl'), 1800);
  }
  function scrollTo(node) {
    node.scrollIntoView({ block: 'center', behavior: rm() ? 'auto' : 'smooth' });
  }
  function toggleCard(id, force) {
    const open = force != null ? force : !expanded.has(id);
    if (open) expanded.add(id); else expanded.delete(id);
    const r = cards.m.get(id);
    if (r) {
      applyOpen(r, open);
      if (open && r.c) loadCardHistory(r, r.c);
    }
  }
  function applyOpen(r, open) {
    toggleCls(r.el, 'open', open);
    setAttr(r.toggle, 'aria-expanded', open ? 'true' : 'false');
  }
  function jumpToCard(id) {
    let r = cards.m.get(id);
    if (!r && cardMap.has(id)) { clearFilters(); r = cards.m.get(id); }
    if (!r) { toast('Card ' + id + ' not found', true); return; }
    if (!r.el.isConnected && r.c && r.c.state === 'landed') {
      // Folded away (Landed group closed, or the card is older than 3 days): open it up first.
      landedOpen = true; landedOlder = true;
      saveFlag(LS_LANDED_OPEN, true);
      renderCards();
    }
    toggleCard(id, true);
    select(r.el, false);
    scrollTo(r.el);
    highlight(r.el);
  }
  function jumpToTodo(id) {
    const find = () => needsList.m.get(id) || listWatch.m.get(id) || listDone.m.get(id);
    let r = find();
    if (!r) { clearFilters(); r = find(); }
    if (!r) { toast('To-do ' + id + ' not found', true); return; }
    if (listDone.m.has(id) && doneCollapsed && r.el.classList.contains('old-done')) { doneCollapsed = false; renderQueue(); }
    if (listWatch.m.has(id) && !watchOpen) { watchOpen = true; saveFlag(LS_WATCH_OPEN, true); renderQueue(); }
    select(r.el, false);
    scrollTo(r.el);
    highlight(r.el);
  }

  // ---------- todo nodes ----------
  function toggleTodoOpen(id, force) {
    const open = force != null ? force : !expandedTodos.has(id);
    if (open) expandedTodos.add(id); else expandedTodos.delete(id);
    renderAll();
  }
  // Opens the chat drawer if needed and waits for its first transcript render. Resolves to the
  // chat instance, or null (after a toast) when the host is not running or does not answer.
  async function chatReady() {
    if (!HOST_BASE) { toast('Chat host not running.', true); return null; }
    if (chatMode === 'closed') openChat();
    await ensureChatMounted();
    if (!chatInstance) { toast('Chat host not running.', true); return null; }
    const ok = await Promise.race([chatInstance.ready.then(() => true), new Promise((res) => setTimeout(() => res(false), 8000))]);
    if (!ok) { toast('Chat host is not answering.', true); return null; }
    return chatInstance;
  }
  async function jumpToConversation(t) {
    if (!t.sourceMessageId) return;
    const chat = await chatReady();
    if (!chat) return;
    hostApi('/api/jump', { method: 'POST', body: JSON.stringify({ anchor: t.sourceMessageId }) })
      .catch((err) => toast('Jump failed: ' + err.message, true));
  }
  async function openTodoAgent(t) {
    const s = t.agentSession;
    if (!s) return;
    let id = s.id || '';
    if (!id) {
      const run = (snap.agents || []).find((a) => a.sessionName === s.name);
      if (run) id = run.id;
    }
    if (!id) { toast('That agent run is no longer on record.', true); return; }
    const chat = await chatReady();
    if (chat) chat.openAgent(id);
  }
  function firstExistingCard(t) {
    for (let i = 0; i < t.cardIds.length; i++) if (cardMap.has(t.cardIds[i])) return t.cardIds[i];
    return null;
  }
  function startEditTodo(r) {
    if (!r.t || r.t.kind !== 'todo' || r.editing) return;
    r.editing = true;
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'todo-edit-input';
    input.maxLength = 500;
    input.value = r.t.text;
    r.text.replaceWith(input);
    input.focus();
    input.select();
    const finish = (save) => {
      if (!r.editing) return;
      r.editing = false;
      input.replaceWith(r.text);
      if (save) {
        const v = input.value.trim();
        if (v && v !== r.t.text) editTodoText(r.t, v);
      }
    };
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') { ev.preventDefault(); ev.stopPropagation(); finish(true); }
      else if (ev.key === 'Escape') { ev.stopPropagation(); finish(false); }
    });
    input.addEventListener('blur', () => finish(false));
  }
  function createTodo(ctx) {
    const root = el('div', 'todo');
    root.dataset.ctx = ctx;
    if (ctx !== 'card') root.dataset.nav = 'todo';
    const mark = el('div', 'mark');
    const label = el('label', 'check');
    const cb = el('input');
    cb.type = 'checkbox';
    label.appendChild(cb);
    const dia = el('span', 'dia', '\u25C6');
    mark.append(label, dia);
    const body = el('div', 'todo-body');
    const line = el('div', 'todo-line');
    const textRow = el('div', 'todo-text');
    const text = el('span');
    const ownerChip = el('span', 'chip owner-chip');
    const stateChip = el('span', 'chip state-note');
    stateChip.hidden = true;
    const editBtn = el('button', 'icon-sm edit-btn', 'Edit');
    editBtn.type = 'button';
    editBtn.title = 'Edit this to-do (or double-click the text)';
    // Text row holds only the text so the headline can take the whole line and ellipsize.
    textRow.append(text);
    const meta = el('div', 'todo-meta');
    // The chip lives beside meta in a wrapper of its own because updateTodo rebuilds meta with
    // replaceChildren whenever the linked cards change.
    const metaRow = el('div', 'todo-meta-row');
    const pageChip = el('span', 'chip page-chip', 'page');
    pageChip.hidden = true;
    pageChip.title = 'Opens a page';
    metaRow.append(ownerChip, stateChip, pageChip, meta);
    line.append(textRow, metaRow);
    // Context panel: hidden until the row is expanded (grid 0fr -> 1fr, same trick as card detail).
    const panel = el('div', 'todo-panel');
    const panelInner = el('div', 'todo-panel-inner');
    const jumpRow = el('div', 'todo-jump');
    const actions = el('div', 'todo-actions');
    const noteRow = el('div', 'note-row');
    const chatBtn = el('button', 'icon-sm chat-about-btn', 'Chat');
    chatBtn.type = 'button';
    chatBtn.title = 'Chat about this to-do';
    const noteBtn = el('button', 'icon-sm note-btn', 'Note');
    noteBtn.type = 'button';
    noteBtn.title = 'Add a note';
    const ownerBtn = el('button', 'icon-sm owner-btn');
    ownerBtn.type = 'button';
    const threadToggle = el('button', 'icon-sm thread-toggle');
    threadToggle.type = 'button';
    threadToggle.hidden = true;
    noteRow.append(ownerBtn, chatBtn, noteBtn, editBtn, threadToggle);
    const threadList = el('div', 'thread');
    threadList.hidden = true;
    const boxSlot = el('div', 'box-slot');
    // Padding lives on the inner body: the clipping wrapper must be able to shrink to zero height.
    const panelBody = el('div', 'todo-panel-body');
    const pageBox = el('div', 'todo-page');
    pageBox.hidden = true;
    panelBody.append(pageBox, jumpRow, actions, noteRow, threadList, boxSlot);
    panelInner.appendChild(panelBody);
    panel.appendChild(panelInner);
    body.append(line, panel);
    root.append(mark, body);
    const r = {
      el: root, cb, text, ownerChip, stateChip, meta, actions, noteBtn, ownerBtn, threadToggle, threadList, boxSlot, editBtn,
      pageChip, jumpRow, pageBox,
      t: null, sigMeta: '', sigAct: '', sigThread: '', sigCtx: '', sigPage: '', pageFrame: null, editing: false, ctx,
    };
    cb.addEventListener('change', () => { if (r.t) toggleTodo(r.t); });
    text.addEventListener('dblclick', () => startEditTodo(r));
    editBtn.addEventListener('click', (ev) => { ev.stopPropagation(); startEditTodo(r); });
    chatBtn.addEventListener('click', (ev) => { ev.stopPropagation(); chatAbout(r.t.id, r.t.text); });
    noteBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (r.boxSlot.firstChild) { r.boxSlot.firstChild.close(); return; }
      const box = makeTextBox({ placeholder: 'Add a note\u2026', submitLabel: 'Add note', onSubmit: (txt) => noteOnTodo(r.t, txt) });
      r.boxSlot.appendChild(box);
    });
    ownerBtn.addEventListener('click', (ev) => { ev.stopPropagation(); if (r.t) toggleOwner(r.t); });
    threadToggle.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const key = 'todo:' + r.t.id;
      if (expandedThreads.has(key)) expandedThreads.delete(key); else expandedThreads.add(key);
      renderAll();
    });
    line.addEventListener('click', (ev) => {
      if (ev.target.closest('button, a, input, label')) return;
      if (!r.t) return;
      toggleTodoOpen(r.t.id);
    });
    if (ctx !== 'card') {
      root.addEventListener('click', (ev) => {
        if (ev.target.closest('button, a, input, label')) return;
        select(root, false);
      });
    }
    return r;
  }
  function updateTodo(r, t, fresh) {
    const prevState = r.t ? r.t.state : null;
    r.t = t;
    r.el.dataset.id = t.id;
    toggleCls(r.el, 'is-decision', t.kind === 'decision');
    toggleCls(r.el, 'done', t.state !== 'open');
    if (r.cb.checked !== (t.state === 'done')) r.cb.checked = t.state === 'done';
    setAttr(r.cb, 'aria-label', t.text);
    setTextLinkified(r.text, t.text);
    setAttr(r.text, 'title', t.text + '\n\n' + t.id + '\ncreated ' + fullTime(t.createdAt) + '\nupdated ' + fullTime(t.updatedAt));
    toggleCls(r.el, 'open', expandedTodos.has(t.id));
    setAttr(r.el, 'aria-expanded', expandedTodos.has(t.id) ? 'true' : 'false');
    if (!fresh && prevState && prevState !== t.state) flash(r.el);

    r.editBtn.hidden = t.kind !== 'todo';
    const watching = t.kind === 'todo' && t.owner === 'cos';
    toggleCls(r.el, 'watching', watching);
    setText(r.ownerChip, watching ? 'watching' : 'you');
    setAttr(r.ownerChip, 'title', watching ? 'The chief of staff is watching this' : 'Waiting on you');
    const stateText = t.state === 'open' ? '' : t.kind === 'decision' ? '\u2713 answered' + (t.answer == null ? '' : ': ' + t.answer) : t.state;
    r.stateChip.hidden = stateText === '';
    setText(r.stateChip, stateText);
    toggleCls(r.stateChip, 'answer', t.kind === 'decision' && t.state !== 'open');
    r.pageChip.hidden = !t.pageId;
    updateTodoPage(r, t);
    updateTodoContext(r, t);
    r.ownerBtn.hidden = t.kind === 'decision';
    setText(r.ownerBtn, watching ? 'Needs me' : 'Watching');
    setAttr(r.ownerBtn, 'title', watching ? 'Mark this as something the user must do' : 'Mark this as a chief-of-staff watch item, not something the user must do');

    const threadKey = 'todo:' + t.id;
    const thread = Array.isArray(t.thread) ? t.thread : [];
    const threadOpen = expandedThreads.has(threadKey);
    const threadSig = thread.length + '|' + (thread.length ? thread[thread.length - 1].t : '') + '|' + threadOpen;
    if (threadSig !== r.sigThread) {
      r.sigThread = threadSig;
      r.threadToggle.hidden = thread.length === 0;
      setText(r.threadToggle, (threadOpen ? 'Hide notes (' : 'Notes (') + thread.length + ')');
      setAttr(r.threadToggle, 'aria-expanded', threadOpen ? 'true' : 'false');
      r.threadList.hidden = !threadOpen || thread.length === 0;
      r.threadList.replaceChildren();
      if (threadOpen) {
        thread.slice().reverse().forEach((entry) => {
          const row = el('div', 'thread-entry');
          row.dataset.who = entry.who;
          const metaRow = el('div', 'thread-meta');
          metaRow.append(el('span', 'thread-who', entry.who === 'lead' ? 'Lead' : 'You'), timeEl(entry.t, 'clock'));
          row.append(metaRow, el('div', 'thread-text', entry.text));
          if (entry.sentTo) row.append(el('div', 'thread-sentto', '→ sent to ' + entry.sentTo));
          r.threadList.appendChild(row);
        });
      }
    }

    const metaSig = t.cardIds.map((id) => { const c = cardMap.get(id); return id + ':' + (c ? c.state : '?'); }).join(',');
    if (metaSig !== r.sigMeta) {
      r.sigMeta = metaSig;
      r.meta.replaceChildren();
      t.cardIds.slice(0, 2).forEach((id) => {
        const c = cardMap.get(id);
        if (!c) { r.meta.appendChild(el('span', 'chip card-chip missing', id)); return; }
        const b = el('button', 'chip card-chip', id);
        b.type = 'button';
        b.dataset.state = c.state;
        b.title = 'Jump to ' + id + ' - ' + c.title;
        b.addEventListener('click', () => jumpToCard(id));
        r.meta.appendChild(b);
      });
      if (t.cardIds.length > 2) {
        const more = el('span', 'chip card-chip more-chip', '+' + (t.cardIds.length - 2));
        more.title = t.cardIds.slice(2).join(', ');
        r.meta.appendChild(more);
      }
    }
    const actSig = t.kind + '|' + t.state + '|' + (t.answer || '') + '|' + (t.options || []).join('\u0001');
    if (actSig !== r.sigAct) {
      r.sigAct = actSig;
      r.actions.replaceChildren();
      if (t.kind === 'decision') {
        if (t.state === 'open') {
          (t.options || []).forEach((o) => {
            const b = el('button', 'opt', o);
            b.type = 'button';
            b.addEventListener('click', () => decide(r.t, o));
            r.actions.appendChild(b);
          });
          const otherBtn = el('button', 'opt other-opt', 'Other\u2026');
          otherBtn.type = 'button';
          otherBtn.addEventListener('click', () => {
            if (r.boxSlot.firstChild) return;
            const box = makeTextBox({ placeholder: 'Type your answer\u2026', submitLabel: 'Submit', onSubmit: (txt) => decideOther(r.t, txt) });
            r.boxSlot.appendChild(box);
          });
          r.actions.appendChild(otherBtn);
        }
      }
    }
  }
  // The jump part of the panel. Rebuilt only when its inputs change, so a snapshot re-render
  // never disturbs a note box open further down the panel.
  // The page shows inline only while the row is expanded; a collapsed row holds no frame.
  function updateTodoPage(r, t) {
    const page = t.pageId && expandedTodos.has(t.id) ? pageById(t.pageId) : null;
    const sig = page ? [page.id, page.updatedAt, page.answeredAt || ''].join('\u0001') : '';
    if (sig === r.sigPage) return;
    r.sigPage = sig;
    if (r.pageFrame) { releasePageFrame(r.pageFrame); r.pageFrame = null; }
    r.pageBox.replaceChildren();
    r.pageBox.hidden = !page;
    if (!page) return;
    r.pageFrame = createPageFrame(page.id, true);
    r.pageBox.appendChild(r.pageFrame);
  }
  function updateTodoContext(r, t) {
    const src = t.sourceMessageId || '';
    const ag = t.agentSession || null;
    const card = firstExistingCard(t) || '';
    const pageId = t.pageId && pageById(t.pageId) ? t.pageId : '';
    const sig = [src, ag ? (ag.name || '') + '/' + (ag.id || '') : '', card, pageId].join('\u0001');
    if (sig === r.sigCtx) return;
    r.sigCtx = sig;
    r.jumpRow.replaceChildren();
    if (pageId) {
      const b = el('button', 'icon-sm', 'Open large');
      b.type = 'button';
      b.title = 'Open this page in a large window';
      b.addEventListener('click', (ev) => { ev.stopPropagation(); openPage(pageId); });
      r.jumpRow.appendChild(b);
    }
    if (src) {
      const b = el('button', 'icon-sm', 'Jump to conversation');
      b.type = 'button';
      b.title = 'Scroll the chat to the message this came from';
      b.addEventListener('click', (ev) => { ev.stopPropagation(); jumpToConversation(r.t); });
      r.jumpRow.appendChild(b);
    }
    if (card) {
      const b = el('button', 'icon-sm', 'Open workstream');
      b.type = 'button';
      b.title = 'Jump to ' + card;
      b.addEventListener('click', (ev) => { ev.stopPropagation(); const id = firstExistingCard(r.t); if (id) jumpToCard(id); });
      r.jumpRow.appendChild(b);
    }
    if (ag) {
      const b = el('button', 'icon-sm', 'Open agent');
      b.type = 'button';
      b.title = ag.name || 'agent run';
      b.addEventListener('click', (ev) => { ev.stopPropagation(); openTodoAgent(r.t); });
      r.jumpRow.appendChild(b);
    }
    r.jumpRow.hidden = r.jumpRow.children.length === 0;
  }
  const todoKey = (t) => t.id;

  // ---------- cards ----------
  function createCard() {
    const root = el('article', 'card');
    root.dataset.nav = 'card';
    // The whole header is one line: id, title, state chip, status, updated time, caret. It is a
    // div (not a button) because the status can hold path links, and a link cannot sit in a button.
    const toggle = el('div', 'card-toggle');
    toggle.setAttribute('role', 'button');
    toggle.tabIndex = 0;
    toggle.setAttribute('aria-expanded', 'false');
    const id = el('span', 'card-id');
    const title = el('span', 'card-title');
    const chip = el('span', 'chip state-chip');
    const pdot = el('span', 'pdot');
    const chipText = el('span');
    chip.append(pdot, chipText);
    const caret = el('span', 'caret', '\u25B8');
    caret.setAttribute('aria-hidden', 'true');
    const time = timeEl('', 'ago', 'updated ');
    const status = el('span', 'card-status');
    toggle.append(id, title, chip, status, time, caret);
    const prSlot = el('span', 'pr-slot');
    const pageBox = el('div', 'card-page');
    pageBox.hidden = true;

    const agentsBox = el('div', 'card-agents');

    const wrap = el('div', 'detail-wrap');
    const detail = el('div', 'detail');
    const inner = el('div', 'detail-inner');
    const md = el('div', 'md');
    const links = el('div', 'detail-links');
    const imgs = el('div', 'detail-images');
    const btns = el('div', 'detail-buttons');
    const todosBox = el('div', 'linked-todos');
    const todosHead = el('h4', null, 'Open to-dos');
    todosBox.appendChild(todosHead);
    const todoList = el('div', 'list');
    todosBox.appendChild(todoList);
    const notesBox = el('div', 'notes-box');
    notesBox.appendChild(el('h4', null, 'Notes'));
    const noteRow = el('div', 'note-row');
    const chatBtn = el('button', 'icon-sm chat-about-btn', 'Chat');
    chatBtn.type = 'button';
    chatBtn.title = 'Chat about this card';
    const noteBtn = el('button', 'icon-sm note-btn', 'Note');
    noteBtn.type = 'button';
    noteBtn.title = 'Add a note';
    const threadToggle = el('button', 'icon-sm thread-toggle');
    threadToggle.type = 'button';
    threadToggle.hidden = true;
    noteRow.append(chatBtn, noteBtn, threadToggle);
    const threadList = el('div', 'thread');
    threadList.hidden = true;
    const boxSlot = el('div', 'box-slot');
    notesBox.append(noteRow, threadList, boxSlot);
    const historyBox = el('div', 'history-box');
    historyBox.appendChild(el('h4', null, 'History'));
    const historyList = el('div', 'history-list');
    historyBox.appendChild(historyList);
    inner.append(pageBox, md, prSlot, agentsBox, links, imgs, btns, todosBox, notesBox, historyBox);
    detail.appendChild(inner);
    wrap.appendChild(detail);
    root.append(toggle, wrap);

    const r = {
      el: root, toggle, id, title, chip, chipText, status, prSlot, time, pageBox, md, links, imgs, btns, todosBox, todosHead, noteBtn, threadToggle, threadList, boxSlot, historyList, agentsBox,
      todoList: new KeyedList(todoList), c: null, sigDetail: '', sigPr: '', sigBtn: '', sigThread: '', state: null,
      sigPage: '', pageFrame: null,
    };
    r.dropPage = () => {
      if (r.pageFrame) { releasePageFrame(r.pageFrame); r.pageFrame = null; }
      r.sigPage = '';
      r.pageBox.replaceChildren();
      r.pageBox.hidden = true;
    };
    toggle.addEventListener('click', (ev) => {
      if (ev.target.closest('a, button')) return;
      toggleCard(r.c.id);
    });
    toggle.addEventListener('keydown', (ev) => {
      if (ev.target !== toggle || (ev.key !== 'Enter' && ev.key !== ' ')) return;
      ev.preventDefault();
      toggleCard(r.c.id);
    });
    chatBtn.addEventListener('click', (ev) => { ev.stopPropagation(); chatAbout(r.c.id, r.c.title); });
    noteBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (r.boxSlot.firstChild) { r.boxSlot.firstChild.close(); return; }
      const lead = findRunningLeadForCard(r.c.id);
      const box = makeTextBox({
        placeholder: 'Add a note…',
        submitLabel: 'Add note',
        toggle: lead ? { label: 'Send to lead (' + lead.sessionName + ')', defaultOn: true } : null,
        onSubmit: (txt, sendToLead) => noteOnCard(r.c, txt, lead ? sendToLead !== false : false, lead ? lead.sessionName : null),
      });
      r.boxSlot.appendChild(box);
    });
    threadToggle.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const key = 'card:' + r.c.id;
      if (expandedThreads.has(key)) expandedThreads.delete(key); else expandedThreads.add(key);
      renderAll();
    });
    root.addEventListener('click', (ev) => {
      if (ev.target.closest('button, a, input, label')) return;
      select(root, false);
    });
    return r;
  }
  function updateCard(r, c, fresh) {
    const prevState = r.state;
    r.c = c;
    r.state = c.state;
    r.el.dataset.id = c.id;
    setAttr(r.el, 'data-state', c.state);
    setText(r.id, c.id);
    setText(r.title, c.title);
    setAttr(r.title, 'title', c.title);
    setAttr(r.chip, 'data-state', c.state);
    setText(r.chipText, STATE_LABEL[c.state] || c.state);
    const prevStatus = r.status.dataset.rawText;
    setTextLinkified(r.status, c.status);
    setAttr(r.status, 'title', c.status);
    if (!fresh && prevStatus != null && prevStatus !== r.status.dataset.rawText) typeReveal(r.status);
    refreshTime(r.time, c.updatedAt);
    if (!fresh && prevState && prevState !== c.state) flash(r.el);
    applyOpen(r, expanded.has(c.id));

    const pr = c.pr || null;
    const prSig = pr ? [pr.repo, pr.id, pr.reviewer, pr.url].join('|') : '';
    if (prSig !== r.sigPr) {
      r.sigPr = prSig;
      r.prSlot.replaceChildren();
      if (pr && (pr.repo || pr.id || pr.reviewer || pr.url)) {
        const parts = [];
        if (pr.repo) parts.push(pr.repo);
        if (pr.id) parts.push('#' + pr.id);
        let txt = parts.join(' ');
        if (pr.reviewer) txt += (txt ? ' \u00B7 ' : '') + pr.reviewer;
        const chip = pr.url ? mkLink(pr.url, 'PR ' + txt, 'chip pr') : el('span', 'chip pr', 'PR ' + txt);
        chip.title = chip.tagName === 'A' ? 'Open pull request' : 'Pull request';
        r.prSlot.appendChild(chip);
      }
    }

    const links = Array.isArray(c.links) ? c.links : [];
    const buttons = Array.isArray(c.buttons) ? c.buttons : [];
    const images = (Array.isArray(c.images) ? c.images : []).filter((i) => i && typeof i.src === 'string' && IMAGE_SRC_RE.test(i.src));
    const page = cardPage(c.id);
    const pageSig = page ? [page.id, page.updatedAt, page.answeredAt || ''].join('\u0001') : '';
    if (pageSig !== r.sigPage) {
      r.dropPage();
      r.sigPage = pageSig;
      if (page) {
        const bar = el('div', 'card-page-bar');
        bar.appendChild(modalBtn('Open large', 'Open this page in a large window', () => openPage(page.id)));
        r.pageFrame = createPageFrame(page.id, true);
        r.pageBox.append(bar, r.pageFrame);
        r.pageBox.hidden = false;
      }
    }
    const sigDetail = (page ? 'P' : '') + (c.detail || '') + '\u0001' + JSON.stringify(links) + '\u0001' + JSON.stringify(images);
    if (sigDetail !== r.sigDetail) {
      r.sigDetail = sigDetail;
      r.md.replaceChildren(renderMd(c.detail || ''));
      linkifyPathsInDom(r.md);
      r.md.hidden = !c.detail || !!page;
      r.links.replaceChildren();
      links.forEach((l) => r.links.appendChild(mkLink(l.url, l.label || l.url, 'chip')));
      r.imgs.replaceChildren();
      r.imgs.hidden = images.length === 0;
      images.forEach((i) => {
        const cap = String(i.caption || '');
        const fig = el('figure', 'hub-figure');
        fig.appendChild(mkImg(i.src, cap));
        if (cap) fig.appendChild(el('figcaption', null, cap));
        r.imgs.appendChild(fig);
      });
    }
    const sigBtn = buttons.join('\u0001');
    if (sigBtn !== r.sigBtn) {
      r.sigBtn = sigBtn;
      r.btns.replaceChildren();
      buttons.forEach((label) => {
        const b = el('button', 'cbtn', label);
        b.type = 'button';
        const exp = sentButtons.get(c.id + '|' + label);
        if (exp && exp > Date.now()) b.classList.add('sent');
        b.addEventListener('click', () => sendButton(r.c.id, label, b));
        r.btns.appendChild(b);
      });
    }

    const linked = snap.todos.filter((t) => t.cardIds.includes(c.id) && t.state === 'open');
    r.todosBox.hidden = linked.length === 0;
    setText(r.todosHead, 'Open to-dos (' + linked.length + ')');
    r.todoList.sync(sortTodos(linked), todoKey, () => createTodo('card'), updateTodo);

    const threadKey = 'card:' + c.id;
    const thread = Array.isArray(c.thread) ? c.thread : [];
    const threadOpen = expandedThreads.has(threadKey);
    const threadSig = thread.length + '|' + (thread.length ? thread[thread.length - 1].t : '') + '|' + threadOpen;
    if (threadSig !== r.sigThread) {
      r.sigThread = threadSig;
      r.threadToggle.hidden = thread.length === 0;
      setText(r.threadToggle, (threadOpen ? 'Hide notes (' : 'Notes (') + thread.length + ')');
      setAttr(r.threadToggle, 'aria-expanded', threadOpen ? 'true' : 'false');
      r.threadList.hidden = !threadOpen || thread.length === 0;
      r.threadList.replaceChildren();
      if (threadOpen) {
        thread.slice().reverse().forEach((entry) => {
          const row = el('div', 'thread-entry');
          row.dataset.who = entry.who;
          const metaRow = el('div', 'thread-meta');
          metaRow.append(el('span', 'thread-who', entry.who === 'lead' ? 'Lead' : 'You'), timeEl(entry.t, 'clock'));
          row.append(metaRow, el('div', 'thread-text', entry.text));
          if (entry.sentTo) row.append(el('div', 'thread-sentto', '→ sent to ' + entry.sentTo));
          r.threadList.appendChild(row);
        });
      }
    }

    renderCardAgents(r, (snap.agents || []).filter((a) => a.label === c.id));
    loadCardHistory(r, c);
  }

  // ---------- card history (lazy per-card timeline, fetched on expand) ----------
  const cardHistoryCache = new Map(); // cardId -> { sig, loading, events }
  async function fetchHistory(cardId) {
    const res = await fetch('/api/history?card=' + encodeURIComponent(cardId), { cache: 'no-store' });
    if (!res.ok) { const e = new Error('HTTP ' + res.status); e.status = res.status; throw e; }
    return res.json();
  }
  // Kinds logged from extensions/subagent via the Symbol.for('pi.canvas') registry (dispatch,
  // resume, steer, report_up, result) get a friendlier label than the raw kind; anything else
  // (feed, note, reply, decision, todo...) falls back to its own kind string.
  const HISTORY_KIND_LABELS = {
    dispatch: 'Dispatched', resume: 'Resumed', steer: 'Steered', report_up: 'Progress note', result: 'Result',
  };
  const HISTORY_COLLAPSE_AT = 300;
  function renderHistoryList(container, events) {
    container.replaceChildren();
    if (!events || events.length === 0) {
      container.appendChild(el('div', 'history-empty', 'No history yet.'));
      return;
    }
    // The server returns events oldest-first; show the newest on top.
    events.slice().reverse().forEach((ev) => {
      const row = el('div', 'history-entry');
      row.dataset.kind = ev.kind;
      const metaRow = el('div', 'history-meta');
      metaRow.append(timeEl(ev.t, 'clock'), el('span', 'history-kind', HISTORY_KIND_LABELS[ev.kind] || ev.kind));
      row.append(metaRow);
      const text = ev.text || '';
      const long = text.length > HISTORY_COLLAPSE_AT;
      const textEl = el('div', 'history-text', long ? text.slice(0, HISTORY_COLLAPSE_AT) + '…' : text);
      row.append(textEl);
      if (long) {
        const moreBtn = el('button', 'icon-sm history-more', 'Show more');
        moreBtn.type = 'button';
        let open = false;
        moreBtn.addEventListener('click', () => {
          open = !open;
          setText(textEl, open ? text : text.slice(0, HISTORY_COLLAPSE_AT) + '…');
          setText(moreBtn, open ? 'Show less' : 'Show more');
        });
        row.append(moreBtn);
      }
      container.appendChild(row);
    });
  }
  function loadCardHistory(r, c) {
    if (!expanded.has(c.id)) return;
    const sig = String(snap.rev);
    const cached = cardHistoryCache.get(c.id);
    if (cached && cached.sig === sig) {
      if (!cached.loading) renderHistoryList(r.historyList, cached.events);
      return;
    }
    cardHistoryCache.set(c.id, { sig, loading: true, events: cached ? cached.events : null });
    fetchHistory(c.id).then((data) => {
      cardHistoryCache.set(c.id, { sig, loading: false, events: data.events });
      const row = cards.m.get(c.id);
      if (row) renderHistoryList(row.historyList, data.events);
    }).catch((err) => {
      cardHistoryCache.set(c.id, { sig, loading: false, events: cached ? cached.events : null });
      const row = cards.m.get(c.id);
      if (row) {
        row.historyList.replaceChildren();
        row.historyList.appendChild(el('div', 'history-error', 'Could not load history: ' + err.message));
      }
    });
  }

  // ---------- live agents (subagent runs) ----------
  const AGENT_STATUS_LABEL = { running: 'running', lost: 'lost', done: 'done', failed: 'failed', interrupted: 'interrupted' };
  const expandedAgentCards = new Set();
  function orderAgentsForDisplay(agents) {
    const byName = new Map(agents.map((a) => [a.sessionName, a]));
    const ordered = [];
    const seen = new Set();
    agents.forEach((a) => {
      if (a.tier === 'lead' || !a.parent || !byName.has(a.parent)) { ordered.push(a); seen.add(a.sessionName); }
    });
    agents.forEach((a) => { if (!seen.has(a.sessionName)) { ordered.push(a); seen.add(a.sessionName); } });
    return ordered;
  }
  function createAgentRow() {
    const row = el('div', 'agent-row');
    const dot = el('span', 'agent-dot');
    const name = el('span', 'agent-name');
    const elapsed = timeEl('', 'ago', '');
    const activity = timeEl('', 'ago', 'active ');
    const status = el('span', 'agent-status');
    const watchBtn = el('button', 'agent-watch-btn', 'Watch');
    watchBtn.type = 'button';
    watchBtn.title = "Watch this run's live transcript";
    row.append(dot, name, elapsed, activity, status, watchBtn);
    const r = { el: row, dot, name, elapsed, activity, status, watchBtn, id: null };
    row.addEventListener('click', (ev) => { ev.stopPropagation(); if (r.id) openAgentWatch(r.id); });
    return r;
  }
  function updateAgentRow(r, a) {
    r.id = a.id;
    toggleCls(r.el, 'indent', a.tier === 'worker');
    setAttr(r.el, 'data-finished', a.status === 'running' ? 'false' : 'true');
    setAttr(r.dot, 'data-status', a.stalled ? 'stalled' : a.status);
    setText(r.name, a.agent);
    setAttr(r.name, 'title', a.sessionName);
    refreshTime(r.elapsed, a.startedAt);
    const showActivity = a.status === 'running' && !!a.lastActivityAt;
    r.activity.hidden = !showActivity;
    if (showActivity) refreshTime(r.activity, a.lastActivityAt);
    const label = a.stalled ? 'stalled' : (a.status === 'running' ? '' : (AGENT_STATUS_LABEL[a.status] || a.status));
    r.status.hidden = !label;
    setText(r.status, label);
  }
  function renderCardAgents(r, agents) {
    const box = r.agentsBox;
    if (!agents.length) { box.replaceChildren(); return; }
    const runningCount = agents.filter((a) => a.status === 'running').length;
    const expandedRow = expandedAgentCards.has(r.c.id);
    box.replaceChildren();
    if (agents.length > 2 && !expandedRow) {
      const label = runningCount + (runningCount === 1 ? ' agent' : ' agents') + (runningCount === agents.length ? ' running' : ' active');
      const summary = el('button', 'agent-summary-btn', label);
      summary.type = 'button';
      summary.addEventListener('click', (ev) => { ev.stopPropagation(); expandedAgentCards.add(r.c.id); renderAll(); });
      box.appendChild(summary);
      return;
    }
    if (agents.length > 2) {
      const collapse = el('button', 'agent-summary-btn', 'Collapse');
      collapse.type = 'button';
      collapse.addEventListener('click', (ev) => { ev.stopPropagation(); expandedAgentCards.delete(r.c.id); renderAll(); });
      box.appendChild(collapse);
    }
    orderAgentsForDisplay(agents).forEach((a) => {
      const row = createAgentRow();
      updateAgentRow(row, a);
      box.appendChild(row.el);
    });
  }
  function renderUnlinkedAgents() {
    const box = $('ws-unlinked');
    const list = $('ws-unlinked-list');
    const cardIds = new Set(snap.workstreams.map((c) => c.id));
    const unlinked = (snap.agents || []).filter((a) => !cardIds.has(a.label));
    box.hidden = unlinked.length === 0;
    if (unlinked.length === 0) { list.replaceChildren(); return; }
    unlinked.sort((a, b) => (a.label === b.label ? (a.startedAt < b.startedAt ? -1 : 1) : a.label.localeCompare(b.label)));
    setText($('ws-unlinked-count'), unlinked.length);
    list.replaceChildren();
    unlinked.forEach((a) => {
      const row = createAgentRow();
      updateAgentRow(row, a);
      const label = el('span', 'agent-unlinked-label', a.label);
      row.el.prepend(label);
      list.appendChild(row.el);
    });
  }
  function renderAgentsBadge() {
    const badge = $('agents-badge');
    const running = (snap.agents || []).filter((a) => a.status === 'running').length;
    setAttr(badge, 'data-state', running > 0 ? 'live' : 'idle');
    setText($('agents-badge-text'), running + (running === 1 ? ' agent' : ' agents'));
  }

  // ---------- usage meters (5h / week subscription limits) ----------
  // Mirrors budget-guard's PI_BUDGET_WARN/PI_BUDGET_BLOCK defaults; the UI has no access to that
  // Node-side extension, so these are the hardcoded fallback the brief calls for.
  const USAGE_WARN_PCT = 80;
  const USAGE_BLOCK_PCT = 92;
  const usageMeterRows = new Map(); // label -> { el, meter, pct }
  function usageLevel(pct) {
    if (pct >= USAGE_BLOCK_PCT) return 'block';
    if (pct >= USAGE_WARN_PCT) return 'warn';
    return 'normal';
  }
  function fmtResetTitle(w) {
    const t = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
    if (!Number.isFinite(t)) return Math.round(w.percent) + '% used';
    return Math.round(w.percent) + '% used, resets ' + new Date(t).toLocaleString();
  }
  const USAGE_WINDOW_MS = { '5h': 5 * 3600e3, week: 7 * 24 * 3600e3 };
  function usageElapsed(w) {
    const len = USAGE_WINDOW_MS[w.label];
    const reset = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
    if (!len || !Number.isFinite(reset)) return null;
    return Math.max(0, Math.min(1, 1 - (reset - Date.now()) / len));
  }
  function createUsageRow(label) {
    const row = el('div', 'usage-meter');
    row.dataset.label = label;
    const lbl = el('span', 'usage-meter-label', label);
    const meter = document.createElement('meter');
    meter.min = 0; meter.max = 100; meter.value = 0;
    const pct = el('span', 'usage-meter-pct', '0%');
    // Pacing marker: how much of the window has elapsed. Fill past it = ahead of pace.
    // SVG attributes, not inline styles, so the CSP stays strict.
    const track = el('span', 'usage-track');
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', 'usage-pace'); svg.setAttribute('aria-hidden', 'true');
    const tick = document.createElementNS(NS, 'line');
    tick.setAttribute('y1', '0'); tick.setAttribute('y2', '100%');
    svg.appendChild(tick);
    track.append(meter, svg);
    row.append(lbl, track, pct);
    return { el: row, meter, pct, svg, tick };
  }
  function renderUsageMeters() {
    const box = $('usage-meters');
    const windows = Array.isArray(snap.usage) ? snap.usage : null;
    if (!windows || windows.length === 0) {
      box.hidden = true;
      box.replaceChildren();
      usageMeterRows.clear();
      return;
    }
    box.hidden = false;
    const seen = new Set();
    windows.forEach((w) => {
      if (!w || typeof w.percent !== 'number') return;
      seen.add(w.label);
      let row = usageMeterRows.get(w.label);
      if (!row) {
        row = createUsageRow(w.label);
        usageMeterRows.set(w.label, row);
        box.appendChild(row.el);
      }
      const pct = Math.max(0, Math.min(100, w.percent));
      row.meter.value = pct;
      const elapsed = usageElapsed(w);
      row.svg.hidden = elapsed === null;
      if (elapsed !== null) {
        const x = (elapsed * 100).toFixed(1) + '%';
        row.tick.setAttribute('x1', x); row.tick.setAttribute('x2', x);
        // Distance from the pacing tick, in points of the window: on pace (within 10) is the goal;
        // well under means allowance going unused, over means it runs out before the reset.
        const gap = pct - elapsed * 100;
        setAttr(row.el, 'data-pace', gap > 25 ? 'over' : gap > 10 ? 'ahead' : gap < -25 ? 'under' : gap < -10 ? 'behind' : 'on');
        row.el.title = fmtResetTitle(w) + ' · ' + (gap >= 0 ? Math.round(gap) + ' pts ahead of pace' : Math.round(-gap) + ' pts behind pace');
      }
      setText(row.pct, Math.round(pct) + '%');
      setAttr(row.el, 'data-level', usageLevel(pct));
      if (elapsed === null) row.el.title = fmtResetTitle(w);
    });
    for (const [label, row] of [...usageMeterRows]) {
      if (!seen.has(label)) { row.el.remove(); usageMeterRows.delete(label); }
    }
  }

  // ---------- section renderers ----------
  const needsList = new KeyedList($('needs-list'));
  const listWatch = new KeyedList($('todo-watch'));
  const listDone = new KeyedList($('todo-done'));
  const cards = new KeyedList(null, (r) => { if (r.dropPage) r.dropPage(); });
  const feedList = new KeyedList($('feed'));
  const groups = new Map();

  function sortTodos(arr) {
    return arr.slice().sort((a, b) => {
      const ao = a.state === 'open' ? 0 : 1;
      const bo = b.state === 'open' ? 0 : 1;
      if (ao !== bo) return ao - bo;
      return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    });
  }
  // "Your queue": open items that need the user (decisions first, then to-dos), then a collapsible
  // list of items the chief of staff is only watching, then done items.
  function renderQueue() {
    const all = snap.todos.filter(todoMatches);
    const mine = all.filter((t) => t.state === 'open' && t.owner !== 'cos');
    mine.sort((a, b) => (a.kind === b.kind ? Date.parse(b.createdAt) - Date.parse(a.createdAt) : a.kind === 'decision' ? -1 : 1));
    const watching = sortTodos(all.filter((t) => t.state === 'open' && t.owner === 'cos'));
    const done = sortTodos(all.filter((t) => t.state !== 'open'));
    needsList.sync(mine, todoKey, () => createTodo('needs'), updateTodo);
    listWatch.sync(watching, todoKey, () => createTodo('list'), updateTodo);
    listDone.sync(done, todoKey, () => createTodo('list'), updateTodo);
    // Done in the last day stays listed under the fold line; older ones only show unfolded.
    done.forEach((t) => {
      const r = listDone.m.get(t.id);
      if (r) toggleCls(r.el, 'old-done', Date.now() - Date.parse(t.updatedAt) >= DONE_RECENT_MS);
    });
    setText($('needs-sec-count'), snap.needsCount);
    const empty = $('needs-empty');
    empty.hidden = mine.length > 0;
    empty.textContent = snap.needsCount > 0 && mine.length === 0 ? 'Open items are hidden by the filter.' : 'Nothing is waiting for you.';
    toggleCls($('queue'), 'has-items', snap.needsCount > 0);
    const wg = $('watch-group');
    wg.hidden = watching.length === 0;
    setText($('watch-toggle-text'), 'Watching (' + watching.length + ')');
    setAttr($('watch-toggle'), 'aria-expanded', watchOpen ? 'true' : 'false');
    toggleCls($('todo-watch'), 'collapsed', !watchOpen);
    $('done-group').hidden = done.length === 0;
    setText($('done-toggle-text'), 'Done (' + done.length + ')');
    setAttr($('done-toggle'), 'aria-expanded', doneCollapsed ? 'false' : 'true');
    toggleCls($('todo-done'), 'folded', doneCollapsed);
  }
  function buildGroups() {
    const box = $('ws-groups');
    STATES.forEach((s) => {
      const g = el('section', 'group');
      g.dataset.state = s;
      const head = el('h3', 'group-head');
      head.append(el('span', null, STATE_LABEL[s]), el('span', 'count', '0'));
      const list = el('div', 'list');
      g.append(head, list);
      const gr = { g, count: head.lastChild, label: head.firstChild, list, older: null };
      if (s === 'landed') {
        // Collapsed by default: the head becomes one clickable "Landed (N)" line, and cards
        // older than LANDED_MAX_AGE_MS hide behind a "Show older" link below the list.
        const fold = el('button', 'group-fold');
        fold.type = 'button';
        fold.append(gr.label, gr.count);
        head.replaceChildren(fold);
        fold.addEventListener('click', () => { landedOpen = !landedOpen; saveFlag(LS_LANDED_OPEN, landedOpen); if (snap) renderCards(); });
        const older = el('button', 'link-btn older-btn');
        older.type = 'button';
        older.addEventListener('click', () => { landedOlder = !landedOlder; if (snap) renderCards(); });
        g.appendChild(older);
        gr.fold = fold;
        gr.older = older;
      }
      box.appendChild(g);
      groups.set(s, gr);
    });
  }
  function renderCards() {
    renderUnlinkedAgents();
    const vis = snap.workstreams.filter(cardMatches);
    const byUpdated = (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    const nodesById = new Map();
    const sorted = vis.slice().sort(byUpdated);
    const nodes = cards.sync(sorted, (c) => c.id, createCard, updateCard);
    sorted.forEach((c, i) => nodesById.set(c.id, nodes[i]));
    $('ws-groups').hidden = !groupMode;
    $('ws-flat').hidden = groupMode;
    if (groupMode) {
      STATES.forEach((s) => {
        const gr = groups.get(s);
        let mine = sorted.filter((c) => c.state === s);
        if (s === 'landed') {
          // An active filter shows everything that matches; otherwise stale landed cards fold away.
          const filtering = f.q !== '' || f.states.size > 0;
          const fresh = mine.filter((c) => Date.now() - Date.parse(c.updatedAt) < LANDED_MAX_AGE_MS);
          const olderCount = mine.length - fresh.length;
          const open = landedOpen || filtering;
          const showOlder = landedOlder || filtering;
          const shown = showOlder ? mine : fresh;
          setText(gr.label, 'Landed');
          setText(gr.count, fresh.length);
          setAttr(gr.fold, 'aria-expanded', open ? 'true' : 'false');
          toggleCls(gr.g, 'folded', !open);
          gr.older.hidden = !open || filtering || olderCount === 0;
          setText(gr.older, landedOlder ? 'Hide older' : 'Show older (' + olderCount + ')');
          const wanted = new Set(shown.map((c) => nodesById.get(c.id)));
          Array.from(gr.list.children).forEach((n) => { if (!wanted.has(n) && !n.classList.contains('leaving')) n.remove(); });
          place(gr.list, shown.map((c) => nodesById.get(c.id)));
          gr.g.hidden = mine.length === 0;
          return;
        }
        place(gr.list, mine.map((c) => nodesById.get(c.id)));
        setText(gr.count, mine.length);
        // Done cards prune themselves after 24h; keep them out of the way unless a filter asks for them.
        gr.g.hidden = mine.length === 0 || (s === 'done' && f.q === '' && f.states.size === 0);
      });
    } else {
      place($('ws-flat'), nodes);
    }
    setText($('ws-count'), vis.length === snap.workstreams.length ? vis.length : vis.length + '/' + snap.workstreams.length);
    $('ws-empty').hidden = vis.length > 0;
    const gt = $('group-toggle');
    setAttr(gt, 'aria-pressed', groupMode ? 'true' : 'false');
    setText(gt, groupMode ? 'Grouped by state' : 'Flat, newest first');
  }
  function renderFeed() {
    const seen = new Map();
    const items = [];
    for (let i = snap.feed.length - 1; i >= 0; i--) {
      const e = snap.feed[i];
      if (!feedMatches(e)) continue;
      const base = e.t + '|' + (e.ticket || '') + '|' + e.text;
      const n = (seen.get(base) || 0) + 1;
      seen.set(base, n);
      items.push({ e, key: base + '|' + n });
    }
    feedList.sync(items, (x) => x.key, () => {
      const row = el('div', 'feed-item');
      const time = timeEl('', 'clock');
      const slot = el('span', 'ticket-slot');
      const text = el('span', 'feed-text');
      row.append(time, slot, text);
      return { el: row, time, slot, text, sigT: null };
    }, (r, x) => {
      const e = x.e;
      refreshTime(r.time, e.t);
      setTextLinkified(r.text, e.text);
      const c = e.ticket ? cardMap.get(e.ticket) : null;
      const sig = (e.ticket || '') + '|' + (c ? c.state : '');
      if (sig !== r.sigT) {
        r.sigT = sig;
        r.slot.replaceChildren();
        if (e.ticket) {
          const b = el('button', 'chip ticket-chip', e.ticket);
          b.type = 'button';
          if (c) b.dataset.state = c.state;
          b.title = 'Filter the page to ' + e.ticket;
          b.addEventListener('click', () => setQuery(e.ticket, false));
          r.slot.appendChild(b);
        }
      }
    });
    setText($('act-count'), items.length);
    $('feed-empty').hidden = items.length > 0;
  }
  function renderLab() {
    const lab = snap.lab || {};
    setText($('lab-owner'), lab.owner || '-');
    setText($('lab-baseline'), lab.baseline || '-');
    setText($('lab-notes'), lab.notes || '-');
    const u = $('lab-updated');
    if (lab.updatedAt) {
      setText(u, fmtClock(lab.updatedAt) + ' (' + fmtAgo(lab.updatedAt) + ')');
      setAttr(u, 'title', fullTime(lab.updatedAt));
    } else { setText(u, '-'); u.removeAttribute('title'); }
  }

  // ---------- sketch (part 3) ----------
  let sanitizeFragmentFn = null;
  let sanitizeFailed = false;
  const sanitizeLoading = import('./sanitize.js')
    .then((m) => { sanitizeFragmentFn = m.sanitizeFragment; })
    .catch(() => { sanitizeFailed = true; });
  let activeSketch = '';
  try { activeSketch = localStorage.getItem('workhub.sketch.active') || ''; } catch (e) { /* storage may be blocked */ }

  function isTableRow(line) { return /^\s*\|.*\|\s*$/.test(line); }
  function isTableSep(line) { return /^\s*\|?(\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/.test(line); }
  function splitTableRow(line) {
    let s = line.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|')) s = s.slice(0, -1);
    return s.split('|').map((c) => c.trim());
  }
  /** Markdown-ish renderer with GFM-ish pipe tables (Sketch panel and card detail). */
  function renderSketchMd(text) {
    const frag = document.createDocumentFragment();
    const lines = String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n');
    let i = 0;
    let para = [];
    let list = null;
    const flushPara = () => {
      if (!para.length) return;
      const p = el('p');
      para.forEach((ln, idx) => { if (idx) p.appendChild(document.createElement('br')); inline(p, ln); });
      frag.appendChild(p);
      para = [];
    };
    while (i < lines.length) {
      const ln = lines[i];
      if (isTableRow(ln) && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        flushPara(); list = null;
        const header = splitTableRow(ln);
        i += 2;
        const rows = [];
        while (i < lines.length && isTableRow(lines[i])) { rows.push(splitTableRow(lines[i])); i++; }
        const table = el('table');
        const thead = el('thead');
        const htr = el('tr');
        header.forEach((c) => { const th = el('th'); inline(th, c); htr.appendChild(th); });
        thead.appendChild(htr);
        const tbody = el('tbody');
        rows.forEach((row) => {
          const tr = el('tr');
          row.forEach((c) => { const td = el('td'); inline(td, c); tr.appendChild(td); });
          tbody.appendChild(tr);
        });
        table.append(thead, tbody);
        const wrap = el('div', 'table-wrap');
        wrap.appendChild(table);
        frag.appendChild(wrap);
        continue;
      }
      if (/^\s*```/.test(ln)) {
        flushPara(); list = null;
        const buf = [];
        i++;
        while (i < lines.length && !/^\s*```/.test(lines[i])) { buf.push(lines[i]); i++; }
        i++;
        const pre = el('pre');
        pre.appendChild(el('code', null, buf.join('\n')));
        frag.appendChild(pre);
        continue;
      }
      const h = /^\s*(#{1,6})\s+(.*?)\s*#*\s*$/.exec(ln);
      if (h) {
        flushPara(); list = null;
        const hd = el('h' + h[1].length);
        inline(hd, h[2]);
        frag.appendChild(hd);
        i++;
        continue;
      }
      const m = /^\s*[-*]\s+(.*)$/.exec(ln);
      if (m) {
        flushPara();
        if (!list) { list = el('ul'); frag.appendChild(list); }
        const li = el('li');
        inline(li, m[1]);
        list.appendChild(li);
        i++;
        continue;
      }
      list = null;
      if (!ln.trim()) { flushPara(); i++; continue; }
      para.push(ln);
      i++;
    }
    flushPara();
    return frag;
  }

  function setActiveSketch(name) {
    activeSketch = name;
    try { localStorage.setItem('workhub.sketch.active', name); } catch (e) { /* storage may be blocked */ }
    renderSketch();
  }
  function renderSketchSheet(box, sheet) {
    if (!sheet) { box.replaceChildren(); box.dataset.sig = ''; return; }
    // Every live update re-renders the page; rebuilding an unchanged sheet would restart any
    // SVG animation from zero each time, so riders with a delayed start never appeared.
    const sig = sheet.name + '\u0000' + sheet.format + '\u0000' + sheet.content;
    if (box.dataset.sig === sig && box.childNodes.length) return;
    box.dataset.sig = sig;
    if (sheet.format === 'markdown') {
      box.replaceChildren(renderSketchMd(sheet.content));
      linkifyPathsInDom(box);
      return;
    }
    // html / svg: always sanitized before insertion. Until the sanitizer has loaded, show
    // nothing rather than risk a flash of unsanitized markup.
    if (!sanitizeFragmentFn) {
      if (sanitizeFailed) { setText(box, 'Sanitizer failed to load; html/svg sheets are not shown.'); return; }
      box.dataset.sig = ''; // not rendered yet; the retry below must not be skipped
      setText(box, 'Loading\u2026');
      // Re-render exactly once when the import settles. Scheduling this on every render used to
      // spin forever once the import had failed (settled promise -> renderSketch -> schedule...).
      if (!renderSketchSheet.pending) {
        renderSketchSheet.pending = true;
        sanitizeLoading.then(() => { renderSketchSheet.pending = false; if (snap) renderSketch(); });
      }
      return;
    }
    box.innerHTML = sanitizeFragmentFn(sheet.content);
    linkifyPathsInDom(box);
  }
  // A set or appended sheet marks the drawer button with a dot; the first change after page
  // load also opens the drawer on the Sketch tab (once, never on later updates). The first
  // render only records the baseline, so reloading the page never counts as a change.
  let sketchSig = null;
  let sketchAutoOpened = false;
  function noteSketchChange(sheets, pageSheets) {
    const sig = (pageSheets || []).map((p) => p.id + '|' + p.updatedAt).join(',') + sheets.map((sh) => sh.name + ' ' + sh.format + ' ' + sh.content).join('');
    const prev = sketchSig;
    sketchSig = sig;
    if (prev === null || prev === sig || PANE) return;
    if (drawerOpen && drawerTab === 'sketch') return;
    if (!sketchAutoOpened && !drawerOpen) { sketchAutoOpened = true; setDrawer(true, 'sketch'); return; }
    $('drawer-dot').hidden = false;
    $('sketch-tab-dot').hidden = false;
  }
  function deleteSketch(name) {
    if (!window.confirm("Delete sketch '" + name + "'?")) return;
    post({ type: 'sketch_delete', sheet: name }).then((r) => {
      if (r && r.snapshot) applySnapshot(r.snapshot);
      toast('Sketch deleted.');
    }).catch((e) => toast('Delete failed: ' + e.message, true));
  }
  function renderSketch() {
    if (!snap) return;
    // A cleared sheet (no content) gets no tab: a cleared sheet stays stored but hidden.
    const sheets = (Array.isArray(snap.sketches) ? snap.sketches : []).filter((sh) => sh && String(sh.content || '').trim());
    const pageSheets = (Array.isArray(snap.pages) ? snap.pages : []).filter((p) => p.kind === 'sheet');
    const tabsBox = $('sketch-tabs');
    const contentBox = $('sketch-content');
    const copyBtn = $('sketch-copy-btn');
    if (sheets.length === 0 && pageSheets.length === 0) {
      dropSketchFrame();
      tabsBox.replaceChildren();
      contentBox.replaceChildren();
      contentBox.dataset.sig = '';
      $('sketch-empty').hidden = false;
      copyBtn.hidden = true;
      noteSketchChange(sheets, pageSheets);
      return;
    }
    $('sketch-empty').hidden = true;
    if (!sheets.some((s) => s.name === activeSketch) && !pageSheets.some((p) => 'page:' + p.id === activeSketch)) {
      activeSketch = sheets.length ? sheets[0].name : 'page:' + pageSheets[0].id;
    }
    tabsBox.replaceChildren();
    sheets.forEach((s) => {
      const b = el('button', 'sketch-tab', s.name);
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', s.name === activeSketch ? 'true' : 'false');
      b.addEventListener('click', () => setActiveSketch(s.name));
      const x = el('button', 'sketch-tab-x', '×');
      x.type = 'button';
      x.title = 'Delete sketch';
      x.setAttribute('aria-label', 'Delete sketch ' + s.name);
      x.addEventListener('click', () => deleteSketch(s.name));
      const wrap = el('span', 'sketch-tab-wrap');
      wrap.append(b, x);
      tabsBox.appendChild(wrap);
    });
    pageSheets.forEach((p) => {
      const key = 'page:' + p.id;
      const b = el('button', 'sketch-tab sketch-tab-page', p.title);
      b.type = 'button';
      b.title = p.title;
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', key === activeSketch ? 'true' : 'false');
      b.addEventListener('click', () => setActiveSketch(key));
      tabsBox.appendChild(b);
    });
    const activePage = pageSheets.find((p) => 'page:' + p.id === activeSketch);
    if (activePage) {
      copyBtn.hidden = true;
      const sig = 'page|' + activePage.id + '|' + activePage.updatedAt + '|' + (activePage.answeredAt || '');
      if (!sketchFrame || contentBox.dataset.sig !== sig) {
        dropSketchFrame();
        contentBox.replaceChildren();
        contentBox.dataset.sig = sig;
        sketchFrame = createPageFrame(activePage.id);
        contentBox.appendChild(sketchFrame);
      }
    } else {
      if (sketchFrame) { dropSketchFrame(); contentBox.replaceChildren(); contentBox.dataset.sig = ''; }
      copyBtn.hidden = false;
      renderSketchSheet(contentBox, sheets.find((s) => s.name === activeSketch));
    }
    noteSketchChange(sheets, pageSheets);
  }
  let sketchFrame = null;
  function dropSketchFrame() {
    if (sketchFrame) { releasePageFrame(sketchFrame); sketchFrame = null; }
  }
  $('sketch-copy-btn').addEventListener('click', () => {
    const sheets = (snap && Array.isArray(snap.sketches)) ? snap.sketches : [];
    const sheet = sheets.find((s) => s.name === activeSketch);
    if (!sheet || !navigator.clipboard || !navigator.clipboard.writeText) return;
    const text = sheet.format === 'markdown' ? sheet.content : ('```' + sheet.format + '\n' + sheet.content + '\n```');
    navigator.clipboard.writeText(text).then(() => toast('Copied as markdown.')).catch(() => toast('Copy failed.', true));
  });

  function normalize(s) {
    const o = {
      rev: s.rev, serverTime: s.serverTime,
      workstreams: Array.isArray(s.workstreams) ? s.workstreams : [],
      todos: Array.isArray(s.todos) ? s.todos : [],
      feed: Array.isArray(s.feed) ? s.feed : [],
      lab: s.lab || {},
      sketches: Array.isArray(s.sketches) ? s.sketches : [],
      agents: Array.isArray(s.agents) ? s.agents : [],
      pages: Array.isArray(s.pages) ? s.pages : [],
      usage: Array.isArray(s.usage) ? s.usage : undefined,
    };
    o.todos.forEach((t) => {
      if (!Array.isArray(t.cardIds)) t.cardIds = [];
      if (!Array.isArray(t.options)) t.options = [];
      if (!Array.isArray(t.thread)) t.thread = [];
      if (t.owner !== 'cos' || t.kind === 'decision') t.owner = 'user';
    });
    o.workstreams.forEach((c) => { if (!STATE_LABEL[c.state]) c.state = 'running'; if (!Array.isArray(c.thread)) c.thread = []; });
    const open = o.todos.filter((t) => t.state === 'open');
    o.openCount = open.length;
    o.needsCount = open.filter((t) => t.owner !== 'cos').length;
    return o;
  }
  function applySnapshot(s) {
    if (!s || typeof s !== 'object' || !Array.isArray(s.workstreams)) return;
    if (typeof s.rev === 'number') {
      if (s.rev < rev) return;
      rev = s.rev;
    }
    snap = normalize(s);
    renderAll();
  }
  function renderAll() {
    if (!snap) return;
    enterSeq = 0;
    cardMap = new Map(snap.workstreams.map((c) => [c.id, c]));
    renderHeader();
    renderFilterChips();
    renderCards();      // cards first so the todo chips can resolve card state
    renderQueue();
    renderFeed();
    renderLab();
    renderSketch();
    renderAgentsBadge();
    renderUsageMeters();
    updatePageModal();
    if (selEl && !selEl.isConnected) selEl = null;
  }

  // ---------- network ----------
  async function fetchState() {
    const res = await fetch('/api/state', { cache: 'no-store' });
    if (!res.ok) { const e = new Error('HTTP ' + res.status); e.status = res.status; throw e; }
    return res.json();
  }
  function scheduleRetry() {
    clearTimeout(retryTimer);
    const delay = backoff + Math.floor(Math.random() * 400);
    backoff = Math.min(backoff * 2, 30000);
    retryTimer = setTimeout(connect, delay);
  }
  let pageWanted = false;
  async function connect() {
    clearTimeout(retryTimer);
    if (es) { es.close(); es = null; }
    rev = -1;
    try {
      applySnapshot(await fetchState());
      demo = false;
      const want = new URLSearchParams(location.search).get('page');
      if (want && !pageWanted) { pageWanted = true; openPage(want); }
    } catch (err) {
      if (location.hash === '#demo') { enterDemo(); return; }
      setConn('reconnecting');
      scheduleRetry();
      return;
    }
    es = new EventSource('/api/events');
    es.addEventListener('snapshot', (ev) => {
      try { applySnapshot(JSON.parse(ev.data)); } catch (e) { /* ignore malformed frame */ }
    });
    es.addEventListener('open_page', (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (d && typeof d.id === 'string') openPage(d.id);
      } catch (e) { /* ignore malformed frame */ }
    });
    es.onopen = () => { setConn('live'); backoff = 1000; };
    es.onerror = () => {
      setConn('reconnecting');
      if (es) { es.close(); es = null; }
      scheduleRetry();
    };
  }
  function enterDemo() {
    demo = true;
    setConn('demo');
    applySnapshot(sampleData());
  }

  // ---------- demo data ----------
  function sampleData() {
    const now = Date.now();
    const ago = (m) => new Date(now - m * 60000).toISOString();
    return {
      rev: 1, serverTime: ago(0), openCount: 3,
      workstreams: [
        { id: 'TASK-2498', title: 'APM cmdservice token cleanup repro', state: 'running', status: 'Swapping app tag a3 into the HV lab; waiting on postflight=done.', pr: { repo: 'app', id: '251', reviewer: 'Pat Morgan', url: 'https://bitbucket.org/example/app/pull-requests/251' }, updatedAt: ago(3), detail: 'Repro plan:\n- Install **a2** build (pass)\n- Install **a3** build (fail)\n- Compare `cmdservice` token handles\n\nEvidence lives in `C:\\App-Deploy\\evidence`.\n\n```\nGet-Process cmdservice | Select Id,Handles\n```\nSee https://example.com/runbook.', links: [{ label: 'Runbook', url: 'https://example.com/runbook' }, { label: 'Bad link', url: 'javascript:alert(1)' }], buttons: ['Retry', 'Collect logs'] },
        { id: 'TASK-4216', title: 'Database upgrade script for 7.0', state: 'waiting-review', status: 'PR open, waiting on Sam.', pr: { repo: 'app', id: '612', reviewer: 'Sam Rivera', url: 'https://bitbucket.org/example/server/pull-requests/612' }, updatedAt: ago(42), detail: 'One script per release: **Script2100**.\n\nNo edits to shipped migrations.', links: [], buttons: [] },
        { id: 'TASK-85', title: 'License server hotfix', state: 'waiting-user', status: 'Needs a decision on the Node3 proof.', pr: null, updatedAt: ago(125), detail: 'Diff ready. Node3 proof staged.', links: [], buttons: ['Run proof'] },
        { id: 'build-1085', title: 'CI link for MSTest migration', state: 'blocked', status: 'Blocked: 1Password signing prompt on the build agent.', pr: { repo: 'app', id: '117', reviewer: 'Pat Morgan' }, updatedAt: ago(60 * 26), detail: '', links: [], buttons: [] },
        { id: 'TASK-2408', title: 'Parked draft PR', state: 'landed', status: 'Merged to release/6.9.8.', pr: { repo: 'app', id: '249' }, updatedAt: ago(60 * 24 * 3), detail: 'Landed.', links: [], buttons: [] },
        { id: 'TASK-91', title: 'Rotation decision', state: 'done', status: 'No rotation (VPN).', pr: null, updatedAt: ago(60 * 24 * 9), detail: '', links: [], buttons: [] },
      ],
      todos: [
        { id: 't1', text: 'Pick the Node3 proof option for TASK-85', kind: 'decision', options: ['Run now', 'Wait for Alex', 'Skip'], state: 'open', answer: null, createdAt: ago(130), updatedAt: ago(130), cardIds: ['TASK-85'] },
        { id: 't2', text: 'Review Sam\'s comments on the migration PR', kind: 'todo', options: [], state: 'open', answer: null, createdAt: ago(50), updatedAt: ago(50), cardIds: ['TASK-4216'] },
        { id: 't3', text: 'Open the build CI ticket', kind: 'todo', options: [], state: 'open', answer: null, createdAt: ago(300), updatedAt: ago(300), cardIds: ['build-1085'] },
        { id: 't4', text: 'Approve the a3 tag swap', kind: 'decision', options: ['Approve', 'Reject'], state: 'answered', answer: 'Approve', createdAt: ago(400), updatedAt: ago(380), cardIds: ['TASK-2498'] },
        { id: 't5', text: 'Write QA steps for TASK-2498', kind: 'todo', options: [], state: 'done', answer: null, createdAt: ago(900), updatedAt: ago(700), cardIds: ['TASK-2498'] },
      ],
      feed: [
        { t: ago(600), ticket: 'TASK-91', text: 'Marked done.' },
        { t: ago(130), ticket: 'TASK-85', text: 'Waiting for the user: decision on the Node3 proof.' },
        { t: ago(42), ticket: 'TASK-4216', text: 'PR 612 opened.' },
        { t: ago(10), ticket: null, text: 'Canvas server restarted.' },
        { t: ago(3), ticket: 'TASK-2498', text: 'a3 build installed in lab-vm.' },
      ],
      lab: { owner: 'You', baseline: 'Baseline v6', notes: 'lab-vm on LabNAT.\nClock skew is expected.', updatedAt: ago(15) },
    };
  }

  // ---------- keyboard + wiring ----------
  function isTyping(t) {
    if (!t || !t.tagName) return false;
    const n = t.tagName;
    return n === 'INPUT' || n === 'TEXTAREA' || n === 'SELECT' || t.isContentEditable;
  }
  function toggleHelp(force) {
    const h = $('help');
    const show = force != null ? force : h.hidden;
    h.hidden = !show;
  }
  document.addEventListener('keydown', (ev) => {
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (ev.key === 'Escape') {
      if (!$('help').hidden) { toggleHelp(false); return; }
      if (drawerOpen) { setDrawer(false); if (isTyping(ev.target)) ev.target.blur(); return; }
      if (f.q || f.states.size) clearFilters();
      if (isTyping(ev.target)) ev.target.blur();
      return;
    }
    if (isTyping(ev.target)) return;
    switch (ev.key) {
      case '/': ev.preventDefault(); $('filter').focus(); $('filter').select(); break;
      case 'j': move(1); break;
      case 'k': move(-1); break;
      case '?': toggleHelp(); break;
      case 'b': setDrawer(!drawerOpen); break;
      case 'Enter':
      case ' ': {
        const inter = ev.target && ev.target.closest && ev.target.closest('button, a, input, summary');
        if (inter) return;
        if (selEl) { ev.preventDefault(); activateSelected(); }
        break;
      }
      default:
    }
  });
  $('filter').addEventListener('input', (ev) => {
    f.q = ev.target.value.trim().toLowerCase();
    renderAll();
  });
  $('clear-filter').addEventListener('click', clearFilters);
  $('help-btn').addEventListener('click', () => toggleHelp());
  $('help').addEventListener('click', (ev) => { if (ev.target === $('help')) toggleHelp(false); });
  $('done-toggle').addEventListener('click', () => { doneCollapsed = !doneCollapsed; if (snap) renderQueue(); });
  $('watch-toggle').addEventListener('click', () => {
    watchOpen = !watchOpen;
    saveFlag(LS_WATCH_OPEN, watchOpen);
    if (snap) renderQueue();
  });
  $('group-toggle').addEventListener('click', () => {
    groupMode = !groupMode;
    try { localStorage.setItem('canvas.group', groupMode ? 'state' : 'flat'); } catch (e) { /* storage may be blocked */ }
    if (snap) renderCards();
  });
  $('needs-pill').addEventListener('click', (ev) => {
    ev.preventDefault();
    scrollTo($('queue'));
  });

  // ---------- chat drawer ----------
  let chatInstance = null;
  let chatLoading = null;
  let chatMode = 'closed'; // 'closed' | 'overlay' | 'docked'
  try {
    const saved = localStorage.getItem('canvas.chat.mode');
    if (saved === 'overlay' || saved === 'docked') chatMode = saved;
  } catch (e) { /* storage may be blocked */ }

  function saveChatMode(mode) {
    try { localStorage.setItem('canvas.chat.mode', mode); } catch (e) { /* storage may be blocked */ }
  }
  function applyChatLayout() {
    const layout = $('layout');
    toggleCls(layout, 'chat-docked', chatMode === 'docked');
    toggleCls(layout, 'chat-overlay', chatMode === 'overlay');
    $('chat-slot').hidden = chatMode === 'closed';
    setAttr($('chat-toggle-btn'), 'aria-pressed', chatMode === 'closed' ? 'false' : 'true');
    setAttr($('chat-pin-btn'), 'aria-pressed', chatMode === 'docked' ? 'true' : 'false');
  }
  function ensureChatStylesLoaded() {
    if (document.getElementById('chat-host-styles')) return;
    const link = document.createElement('link');
    link.id = 'chat-host-styles';
    link.rel = 'stylesheet';
    link.href = HOST_BASE + '/chat.css';
    document.head.appendChild(link);
  }
  async function ensureChatMounted(initialContext) {
    if (!HOST_BASE) {
      $('chat-unavailable').hidden = false;
      $('chat-mount').hidden = true;
      return;
    }
    ensureChatStylesLoaded();
    $('chat-unavailable').hidden = true;
    $('chat-mount').hidden = false;
    if (chatInstance) return;
    if (!chatLoading) {
      chatLoading = import(/* webpackIgnore: true */ HOST_BASE + '/chat.js')
        .then((mod) => {
          chatInstance = mod.mountChat({
            root: $('chat-mount'),
            baseUrl: HOST_BASE,
            token: HOST_TOKEN,
            isPopout: false,
            initialContext: initialContext && initialContext.text,
            initialContextNonce: initialContext && initialContext.nonce,
          });
        })
        .catch(() => {
          $('chat-unavailable').hidden = false;
          $('chat-mount').hidden = true;
        })
        .finally(() => { chatLoading = null; });
    }
    return chatLoading;
  }
  function openChat(mode) {
    chatMode = mode || (chatMode === 'closed' ? 'overlay' : chatMode);
    saveChatMode(chatMode);
    applyChatLayout();
    ensureChatMounted();
  }
  function closeChat() {
    chatMode = 'closed';
    saveChatMode(chatMode);
    applyChatLayout();
    if (chatInstance) { chatInstance.destroy(); chatInstance = null; }
  }
  function chatAbout(idLabel, title) {
    const text = 'Re: ' + idLabel + ' ' + title;
    const nonce = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now()) + Math.random();
    const wasClosed = chatMode === 'closed';
    if (wasClosed) {
      chatMode = (chatMode === 'docked') ? 'docked' : 'overlay';
      saveChatMode(chatMode);
      applyChatLayout();
    }
    ensureChatMounted(wasClosed ? { text, nonce } : undefined).then(() => {
      if (!HOST_BASE) return;
      fetch(HOST_BASE + '/api/context', {
        method: 'POST',
        headers: { 'X-Canvas-Host-Token': HOST_TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, nonce }),
      }).catch(() => { /* host not reachable: the drawer already shows 'not running' */ });
    });
  }
  $('chat-toggle-btn').addEventListener('click', () => {
    if (chatMode === 'closed') openChat(); else closeChat();
  });
  $('chat-popout-head-btn').addEventListener('click', () => {
    if (!HOST_BASE) { toast('Chat host not running.', true); return; }
    window.open(HOST_BASE + '/?t=' + encodeURIComponent(HOST_TOKEN), 'pi-chat-popout', 'width=480,height=720');
  });
  $('chat-close-btn').addEventListener('click', closeChat);
  $('chat-pin-btn').addEventListener('click', () => {
    openChat(chatMode === 'docked' ? 'overlay' : 'docked');
  });
  applyChatLayout();
  if (chatMode !== 'closed') ensureChatMounted();

  // ---------- board drawer (Sketch | Activity | Lab) ----------
  // Slides in from the right over the content. Only transform/opacity animate (see .drawer in
  // app.css). Esc or the "b" key closes it; the header "Board" button toggles it.
  const DRAWER_TABS = ['sketch', 'activity', 'lab'];
  const LS_DRAWER_TAB = 'workhub.drawer.tab';
  let drawerOpen = false;
  let drawerTab = 'sketch';
  try {
    const saved = localStorage.getItem(LS_DRAWER_TAB);
    if (DRAWER_TABS.indexOf(saved) !== -1) drawerTab = saved;
  } catch (e) { /* storage may be blocked */ }
  // The drawer starts below the sticky header, whose height changes as its chips wrap.
  function syncBarHeight() {
    document.documentElement.style.setProperty('--bar-h', $('topbar').offsetHeight + 'px');
  }
  window.addEventListener('resize', () => { if (drawerOpen) syncBarHeight(); });
  function applyDrawer() {
    if (drawerOpen) syncBarHeight();
    toggleCls($('drawer'), 'open', drawerOpen);
    setAttr($('drawer-btn'), 'aria-pressed', drawerOpen ? 'true' : 'false');
    document.querySelectorAll('.drawer-tab').forEach((b) => setAttr(b, 'aria-selected', b.dataset.tab === drawerTab ? 'true' : 'false'));
    DRAWER_TABS.forEach((id) => toggleCls($(id), 'on', id === drawerTab));
    if (drawerOpen && drawerTab === 'sketch') { $('drawer-dot').hidden = true; $('sketch-tab-dot').hidden = true; }
  }
  function setDrawer(open, tab) {
    if (tab && DRAWER_TABS.indexOf(tab) !== -1) {
      drawerTab = tab;
      try { localStorage.setItem(LS_DRAWER_TAB, tab); } catch (e) { /* storage may be blocked */ }
    }
    drawerOpen = !!open;
    applyDrawer();
  }
  $('drawer-btn').addEventListener('click', () => setDrawer(!drawerOpen));
  $('drawer-close-btn').addEventListener('click', () => setDrawer(false));
  document.querySelectorAll('.drawer-tab').forEach((b) => b.addEventListener('click', () => setDrawer(true, b.dataset.tab)));
  applyDrawer();

  // ---------- pop-out (part 2): BroadcastChannel (localStorage fallback), heartbeat, pane mode ----------
  const POPOUT_PANES = ['queue', 'workstreams', 'activity', 'lab', 'sketch'];
  const POPOUT_STORAGE_KEY = 'workhub.popout.msg';
  const POPOUT_LAST_PREFIX = 'workhub.popout.last.';
  const POPOUT_STALE_MS = 7000;
  const POPOUT_HEARTBEAT_MS = 2500;
  const popChannel = ('BroadcastChannel' in window) ? new BroadcastChannel('workhub-popout') : null;
  const poppedSince = new Map(); // pane id -> last heartbeat (ms)
  const popoutHandles = new Map(); // pane id -> Window, only when opened from this tab

  function applyPopoutUI(id, popped) {
    const body = $(id + '-body');
    const banner = $(id + '-popout-banner');
    if (body) body.hidden = popped;
    if (banner) banner.hidden = !popped;
  }
  function setPopped(id, ts) {
    const wasPopped = poppedSince.has(id);
    poppedSince.set(id, ts);
    if (!wasPopped) applyPopoutUI(id, true);
  }
  function clearPopped(id) {
    if (!poppedSince.has(id)) return;
    poppedSince.delete(id);
    applyPopoutUI(id, false);
    try { localStorage.removeItem(POPOUT_LAST_PREFIX + id); } catch (e) { /* storage may be blocked */ }
  }
  function handlePopoutMsg(msg) {
    if (!msg || typeof msg !== 'object' || POPOUT_PANES.indexOf(msg.pane) === -1) return;
    if (msg.type === 'open' || msg.type === 'heartbeat') {
      setPopped(msg.pane, Date.now());
      try { localStorage.setItem(POPOUT_LAST_PREFIX + msg.pane, String(Date.now())); } catch (e) { /* storage may be blocked */ }
    } else if (msg.type === 'close') {
      clearPopped(msg.pane);
    }
  }
  if (popChannel) popChannel.onmessage = (ev) => handlePopoutMsg(ev.data);
  // localStorage fallback for browsers without BroadcastChannel: the 'storage' event never
  // fires in the tab that called setItem, only in other same-origin tabs/windows.
  window.addEventListener('storage', (ev) => {
    if (ev.key === POPOUT_STORAGE_KEY && ev.newValue) {
      try { handlePopoutMsg(JSON.parse(ev.newValue)); } catch (e) { /* malformed frame */ }
    }
  });
  // A force-closed pop-out window stops heartbeating but never gets to send 'close'; this
  // watchdog is what guarantees its panel does not stay hidden forever on the main page.
  setInterval(() => {
    const now = Date.now();
    poppedSince.forEach((ts, id) => { if (now - ts > POPOUT_STALE_MS) clearPopped(id); });
  }, 2000);

  function openPopout(id) {
    if (PANE) return; // a popped-out window never opens another pop-out
    const url = location.origin + '/?pane=' + encodeURIComponent(id);
    const w = window.open(url, 'workhub-pane-' + id, 'width=560,height=760');
    if (!w) { toast('Pop-out blocked by the browser.', true); return; }
    popoutHandles.set(id, w);
  }
  // Prefer a borderless app window (Chrome/Edge --app, launched by the server) over a plain
  // browser tab. Falls back to window.open when no supported browser is found (or the request
  // fails outright). Hold Shift to skip straight to the window.open tab.
  // Off-site links go to the default browser via the server (the app window itself is Chrome).
  document.addEventListener('click', (ev) => {
    if (ev.defaultPrevented || ev.button !== 0) return;
    const a = ev.target instanceof Element ? ev.target.closest('a[href]') : null;
    if (!a) return;
    let url;
    try { url = new URL(a.href, location.href); } catch (e) { return; }
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.origin === location.origin) return;
    ev.preventDefault();
    fetch('/api/open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: url.href }),
    }).then((r) => { if (!r.ok) window.open(url.href, '_blank', 'noopener'); })
      .catch(() => window.open(url.href, '_blank', 'noopener'));
  }, true);
  // A chat message's /?page=<id> link (ui/markdown.js) opens the page here instead of reloading.
  document.addEventListener('click', (ev) => {
    if (ev.defaultPrevented || ev.button !== 0 || ev.ctrlKey || ev.metaKey || ev.shiftKey) return;
    const a = ev.target instanceof Element ? ev.target.closest('a.hub-page-link') : null;
    if (!a || !a.dataset.page) return;
    ev.preventDefault();
    openPage(a.dataset.page);
  }, true);
  // Local file/folder paths linkified above (card status/detail, to-do text, feed, sketch) and in
  // the chat drawer: a file is downloaded through the chat host (GET /api/file), so it reaches
  // whichever browser clicked it; a folder, or a file outside the shareable roots, still opens on
  // the host's own machine via the server, which never executes the target.
  async function downloadViaHost(p) {
    if (!HOST_BASE || !HOST_TOKEN) return false;
    const q = HOST_BASE + '/api/file?path=' + encodeURIComponent(p);
    let info;
    try {
      const r = await fetch(q + '&check=1', { headers: { 'X-Canvas-Host-Token': HOST_TOKEN } });
      info = await r.json().catch(() => ({}));
      if (!r.ok) {
        if (/not shareable/.test(info.error || '')) return false;
        toast("can't download: " + (info.error || 'HTTP ' + r.status), true);
        return true;
      }
    } catch (e) { return false; }
    if (info.isDirectory) return false;
    // A navigation, not a scripted <a download> click: Firefox drops the latter once the click's
    // activation has passed the await above. The attachment header keeps this page in place.
    window.location.assign(q + '&t=' + encodeURIComponent(HOST_TOKEN));
    return true;
  }
  document.addEventListener('click', async (ev) => {
    if (ev.defaultPrevented || ev.button !== 0) return;
    const a = ev.target instanceof Element ? ev.target.closest('a.local-path') : null;
    if (!a) return;
    ev.preventDefault();
    if (await downloadViaHost(a.dataset.path)) return;
    fetch('/api/open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: a.dataset.path }),
    }).then(async (r) => {
      if (r.ok) return;
      let msg = 'HTTP ' + r.status;
      try { const data = await r.json(); if (data && data.error) msg = data.error; } catch (e) { /* non-JSON error body */ }
      toast("can't open: " + msg, true);
    }).catch((err) => toast("can't open: " + err.message, true));
  }, true);
  async function popoutPane(id, forceTab) {
    if (PANE) return;
    if (!forceTab) {
      try {
        const res = await fetch('/api/popout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pane: id }),
        });
        if (res.ok) return;
      } catch (e) { /* network error: fall back to a normal tab */ }
    }
    openPopout(id);
  }
  // A card's agent row (or its Watch button): opens that run's live transcript in its own
  // window, dynamic pane id "agent:<sessionId>" (see AGENT_PANE_RE on the server). One window
  // per run: a tracked window.open handle is refocused instead of spawned again; the chrome
  // --app path has no such handle to check, same limitation popoutPane already lives with.
  async function openAgentWatch(id) {
    if (PANE) return;
    const pane = 'agent:' + id;
    const existing = popoutHandles.get(pane);
    if (existing && !existing.closed) { existing.focus(); return; }
    try {
      const res = await fetch('/api/popout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pane }),
      });
      if (res.ok) return;
    } catch (e) { /* network error: fall back to a normal tab */ }
    const url = location.origin + '/?pane=' + encodeURIComponent(pane);
    const w = window.open(url, 'workhub-pane-' + pane, 'width=720,height=760');
    if (!w) { toast('Pop-out blocked by the browser.', true); return; }
    popoutHandles.set(pane, w);
  }
  function bringBack(id) {
    const w = popoutHandles.get(id);
    if (w && !w.closed) { w.focus(); return; }
    // No live handle (opened in a different tab or a past session): there is nothing this
    // page can close, so just drop the popped state and let the panel reappear here; a
    // stray window, if one still exists, is harmless once its own heartbeat lapses.
    clearPopped(id);
  }
  document.querySelectorAll('.pop-btn').forEach((b) => b.addEventListener('click', (ev) => popoutPane(b.dataset.pane, ev.shiftKey)));
  document.querySelectorAll('.bring-back').forEach((b) => b.addEventListener('click', () => bringBack(b.dataset.pane)));

  if (!PANE) {
    // Remember docked/popped state across reloads: optimistically show the banner for a pane
    // that heartbeated recently; the stale watchdog above corrects it within POPOUT_STALE_MS
    // if that window is actually gone.
    POPOUT_PANES.forEach((id) => {
      try {
        const last = Number(localStorage.getItem(POPOUT_LAST_PREFIX + id) || 0);
        if (last && Date.now() - last < POPOUT_STALE_MS) setPopped(id, last);
      } catch (e) { /* storage may be blocked */ }
    });
  }

  // ---------- pane mode: a popped-out window renders exactly one panel, full window ----------
  function announcePopout(id) {
    const send = (type) => {
      const msg = { type, pane: id, t: Date.now() };
      if (popChannel) { try { popChannel.postMessage(msg); } catch (e) { /* ignore */ } }
      try { localStorage.setItem(POPOUT_STORAGE_KEY, JSON.stringify(msg)); } catch (e) { /* storage may be blocked */ }
    };
    send('open');
    const hb = setInterval(() => send('heartbeat'), POPOUT_HEARTBEAT_MS);
    window.addEventListener('pagehide', () => { clearInterval(hb); send('close'); });
  }
  // A "Watch" pane shows one run's live transcript full-window, reusing the chat host's own
  // ui/agents.js viewer (P3) rather than a second renderer: dynamic-imported from the host origin
  // (its static files carry no token, see src/server.ts) and pointed at the host's own
  // /api/agents/* endpoints, which read the shared subagent-runs registry regardless of which
  // host process spawned the run.
  const AGENT_PANE_RE = /^agent:[A-Za-z0-9-]{8,100}$/;
  function hostApi(path, options) {
    options = options || {};
    const headers = Object.assign({}, options.headers || {}, { 'X-Canvas-Host-Token': HOST_TOKEN });
    if (options.body) headers['Content-Type'] = 'application/json';
    return fetch(HOST_BASE + path, Object.assign({}, options, { headers })).then(async (res) => {
      if (!res.ok) {
        const body = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(body.error || ('HTTP ' + res.status));
      }
      return res.json();
    });
  }
  async function mountAgentWatch(runId) {
    const container = $('agent-watch-container');
    if (!HOST_BASE) { setText(container, 'Chat host not running.'); return; }
    ensureChatStylesLoaded();
    try {
      const [agentsMod, markdownMod] = await Promise.all([
        import(/* webpackIgnore: true */ HOST_BASE + '/agents.js'),
        import(/* webpackIgnore: true */ HOST_BASE + '/markdown.js'),
      ]);
      const agents = agentsMod.mountAgents({ container, api: hostApi, renderMarkdown: markdownMod.renderMarkdown, onCountChange: () => {} });
      agents.open(runId);
    } catch (e) {
      setText(container, 'Could not load the agent viewer: ' + e.message);
    }
  }
  if (PANE && AGENT_PANE_RE.test(PANE)) {
    document.body.dataset.pane = PANE;
    const panel = $('agent-watch');
    if (panel) { panel.hidden = false; panel.setAttribute('data-pane-active', ''); }
    const runId = PANE.slice('agent:'.length);
    document.title = 'Agent ' + runId.slice(0, 8) + ' \u2013 Workhub';
    mountAgentWatch(runId);
  } else if (PANE && POPOUT_PANES.indexOf(PANE) !== -1) {
    document.body.dataset.pane = PANE;
    const target = $(PANE);
    if (target) target.setAttribute('data-pane-active', '');
    const head = $(PANE + '-h');
    document.title = (head ? head.textContent : PANE) + ' \u2013 Workhub';
    announcePopout(PANE);
  }

  // ---------- pointer-follow glow on .card/.panel: --mx/--my track the cursor (CSS vars, not
  // style attributes the CSP would block — see app.css ".panel, .card" rules). One delegated
  // listener, coalesced to one write per frame; a no-op whenever the pointer is still or outside
  // a card/panel, and :hover in CSS (not this code) decides whether the glow is visible at all. ----------
  (function hoverGlow() {
    let raf = 0, pending = null;
    function apply() {
      raf = 0;
      const { el, x, y } = pending;
      if (!el || !el.isConnected) return;
      const rect = el.getBoundingClientRect();
      el.style.setProperty('--mx', (((x - rect.left) / rect.width) * 100).toFixed(1) + '%');
      el.style.setProperty('--my', (((y - rect.top) / rect.height) * 100).toFixed(1) + '%');
    }
    document.addEventListener('pointermove', (ev) => {
      if (rm()) return;
      const el = ev.target.closest('.card, .panel');
      if (!el) return;
      pending = { el, x: ev.clientX, y: ev.clientY };
      if (!raf) raf = requestAnimationFrame(apply);
    });
  })();

  // ---------- animated grid backdrop: faint drifting particles over a static grid, theme colours
  // at low alpha. Max 15fps (frame-time gate below), capped devicePixelRatio, paused when the tab
  // is hidden (kept running on blur — the point is to look alive while the user glances at another
  // window). When enabled, body[data-bg=canvas] (app.css) drops panel/header backdrop-filter for a
  // solid tint so the moving canvas never forces a re-blur; that was the whole point of the
  // 2026-11-04 perf fix this skips around. Toggle lives in the settings popover, localStorage
  // 'workhub.bgAnim', default on. ----------
  const initBgCanvas = (function () {
    const canvas = $('bg-canvas');
    // Pop-out windows (body[data-pane]) get none of the backdrop: each is a single panel with
    // its own small viewport, so the drifting canvas would just be a distraction, not a backdrop.
    if (!canvas || PANE) { if (canvas) canvas.hidden = true; return () => {}; }
    const ctx = canvas.getContext('2d', { alpha: true });
    const DPR_CAP = 1.5;
    // 8fps via setTimeout (particles drift a few px/s, so 8fps reads as smooth), not a 60Hz rAF loop that skips frames: each skipped rAF still woke
    // the main thread. The grid is drawn once per resize into its own buffer and blitted.
    const FRAME_MS = 1000 / 8;
    // rain streaks move hundreds of px/s, so 8fps would read as stuttering jumps; rain alone runs the same loop at 20fps
    const RAIN_FRAME_MS = 1000 / 20;
    const COLORS = ['255, 95, 210', '157, 107, 255', '87, 184, 255'];
    // Zen swaps the drifting dust for a few slow cherry blossom petals falling with a gentle sway,
    // and frost swaps it for a few slow, sparse snowflakes falling with a slight sideways sway;
    // same loop, same perf budget, just a different makeParticle/draw pair chosen by theme.
    const PETAL_COLORS = ['217, 138, 160', '232, 176, 191', '201, 118, 144'];
    const SNOW_COLOR = '255, 255, 255';
    // autumn swaps the drifting dust for falling leaves: small maple/oak/oval shapes that tumble
    // (rotate) and sway side to side as they fall; same loop, same perf budget.
    const LEAF_COLORS = ['184, 69, 47', '217, 119, 43', '214, 168, 58', '110, 74, 46'];
    // rain: thin slanted streaks (~8deg wind), batched into one stroked path per pass (far and near
    // as two paths), plus a few tiny splash ripples at the bottom edge (max 6 alive).
    const RAIN_SLANT = Math.tan(8 * Math.PI / 180);
    const MAX_RIPPLES = 6;
    let ripples = [];
    let w = 0, h = 0, particles = [], rafId = 0, running = false, lastFrame = 0, resizeTimer = 0, gridBuf = null, theme = currentTheme();
    function makeDust() {
      return {
        x: Math.random() * w, y: Math.random() * h,
        vx: (Math.random() - 0.5) * 6, vy: (Math.random() - 0.5) * 6,
        r: 1 + Math.random() * 1.6, a: 0.15 + Math.random() * 0.25,
        c: COLORS[(Math.random() * COLORS.length) | 0],
      };
    }
    function makePetal(seed) {
      return {
        x: Math.random() * w, y: seed ? Math.random() * h : -10 - Math.random() * h * 0.4,
        vy: 6 + Math.random() * 8, swayAmp: 10 + Math.random() * 18, swayFreq: 0.3 + Math.random() * 0.4, swayPhase: Math.random() * Math.PI * 2,
        rot: Math.random() * Math.PI * 2, rotSpeed: (Math.random() - 0.5) * 0.6,
        r: 3 + Math.random() * 2.5, a: 0.3 + Math.random() * 0.3,
        c: PETAL_COLORS[(Math.random() * PETAL_COLORS.length) | 0],
      };
    }
    function makeSnow(seed) {
      // ~20% are "near" flakes: bigger, softer (radial-gradient fill instead of a flat circle)
      // and faster, for a tiny parallax read. Same loop, same per-frame cost either way.
      const near = Math.random() < 0.2;
      return {
        x: Math.random() * w, y: seed ? Math.random() * h : -10 - Math.random() * h * 0.4,
        vy: near ? 14 + Math.random() * 12 : 8 + Math.random() * 10,
        swayAmp: 6 + Math.random() * 10, swayFreq: 0.15 + Math.random() * 0.2, swayPhase: Math.random() * Math.PI * 2,
        r: near ? 3 + Math.random() * 2.5 : 1.5 + Math.random() * 2,
        a: near ? 0.18 + Math.random() * 0.18 : 0.25 + Math.random() * 0.25,
        soft: near,
      };
    }
    function makeLeaf(seed) {
      // ~25% are "near" leaves: bigger and faster, for a tiny parallax read. Same loop, same
      // per-frame cost either way.
      const near = Math.random() < 0.25;
      return {
        x: Math.random() * w, y: seed ? Math.random() * h : -10 - Math.random() * h * 0.4,
        vy: near ? 16 + Math.random() * 14 : 9 + Math.random() * 10,
        swayAmp: 14 + Math.random() * 16, swayFreq: 0.2 + Math.random() * 0.25, swayPhase: Math.random() * Math.PI * 2,
        rot: Math.random() * Math.PI * 2, rotSpeed: (Math.random() - 0.5) * 1.4,
        r: near ? 6 + Math.random() * 3 : 3.5 + Math.random() * 3,
        a: near ? 0.55 + Math.random() * 0.25 : 0.35 + Math.random() * 0.3,
        shape: (Math.random() * 3) | 0,
        c: LEAF_COLORS[(Math.random() * LEAF_COLORS.length) | 0],
      };
    }
    function makeDrop(seed) {
      // ~12% are "near" drops: longer, brighter and faster, for a tiny parallax read
      const near = Math.random() < 0.12;
      return {
        x: Math.random() * (w + 60) - 10, y: seed ? Math.random() * h : -30 - Math.random() * h * 0.3,
        vy: near ? 900 + Math.random() * 300 : 520 + Math.random() * 280,
        len: near ? 20 + Math.random() * 8 : 10 + Math.random() * 12,
        near,
      };
    }
    function drawRain(dtSec) {
      for (let pass = 0; pass < 2; pass++) {
        const near = pass === 1;
        ctx.lineWidth = near ? 1.4 : 1;
        ctx.strokeStyle = near ? 'rgba(225, 236, 245, 0.6)' : 'rgba(220, 232, 242, 0.4)';
        ctx.beginPath();
        for (const p of particles) {
          if (p.near !== near) continue;
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(p.x + p.len * RAIN_SLANT, p.y + p.len);
        }
        ctx.stroke();
      }
      for (const p of particles) {
        p.y += p.vy * dtSec; p.x += p.vy * RAIN_SLANT * dtSec;
        if (p.y > h) {
          if (p.near && ripples.length < MAX_RIPPLES) ripples.push({ x: p.x, t: 0 });
          Object.assign(p, makeDrop(false));
        }
      }
      if (ripples.length) {
        ctx.lineWidth = 1;
        for (const rp of ripples) {
          rp.t += dtSec;
          const k = Math.min(rp.t / 0.5, 1);
          ctx.strokeStyle = 'rgba(220, 232, 242, ' + (0.5 * (1 - k)).toFixed(3) + ')';
          ctx.beginPath();
          ctx.ellipse(rp.x, h - 2, 2 + 10 * k, 1 + 3 * k, 0, 0, Math.PI * 2);
          ctx.stroke();
        }
        ripples = ripples.filter((rp) => rp.t < 0.5);
      }
    }
    function makeParticle(seed) { return theme === 'zen' ? makePetal(seed) : theme === 'frost' ? makeSnow(seed) : theme === 'autumn' ? makeLeaf(seed) : theme === 'rain' ? makeDrop(seed) : makeDust(); }
    function resize() {
      theme = currentTheme();
      const dpr = Math.min(window.devicePixelRatio || 1, DPR_CAP);
      w = window.innerWidth; h = window.innerHeight;
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (theme === 'zen') {
        const count = Math.round((w * h) / 90000);
        particles = Array.from({ length: Math.max(6, Math.min(22, count)) }, () => makePetal(true));
        gridBuf = null;
      } else if (theme === 'frost') {
        const count = Math.round((w * h) / 110000);
        particles = Array.from({ length: Math.max(25, Math.min(40, count)) }, () => makeSnow(true));
        gridBuf = null;
      } else if (theme === 'autumn') {
        const count = Math.round((w * h) / 95000);
        particles = Array.from({ length: Math.max(18, Math.min(30, count)) }, () => makeLeaf(true));
        gridBuf = null;
      } else if (theme === 'rain') {
        const count = Math.round((w * h) / 18000);
        particles = Array.from({ length: Math.max(60, Math.min(110, count)) }, () => makeDrop(true));
        ripples = [];
        gridBuf = null;
      } else {
        const count = Math.round((w * h) / 26000);
        particles = Array.from({ length: Math.max(18, Math.min(70, count)) }, makeDust);
        gridBuf = document.createElement('canvas');
        gridBuf.width = canvas.width; gridBuf.height = canvas.height;
        const g = gridBuf.getContext('2d');
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
        drawGrid(g);
      }
    }
    function drawGrid(g) {
      const step = 64;
      g.strokeStyle = 'rgba(157, 107, 255, 0.05)';
      g.lineWidth = 1;
      g.beginPath();
      for (let x = 0; x <= w; x += step) { g.moveTo(x + 0.5, 0); g.lineTo(x + 0.5, h); }
      for (let y = 0; y <= h; y += step) { g.moveTo(0, y + 0.5); g.lineTo(w, y + 0.5); }
      g.stroke();
    }
    function drawDust(p, dtSec) {
      ctx.beginPath();
      ctx.fillStyle = 'rgba(' + p.c + ', ' + p.a + ')';
      ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
      ctx.fill();
      p.x += p.vx * dtSec; p.y += p.vy * dtSec;
      if (p.x < -10) p.x = w + 10; else if (p.x > w + 10) p.x = -10;
      if (p.y < -10) p.y = h + 10; else if (p.y > h + 10) p.y = -10;
    }
    function drawSnow(p, dtSec, ts) {
      const sway = Math.sin(ts / 1000 * p.swayFreq + p.swayPhase) * p.swayAmp;
      const x = p.x + sway, y = p.y;
      if (p.soft) {
        const g = ctx.createRadialGradient(x, y, 0, x, y, p.r);
        g.addColorStop(0, 'rgba(' + SNOW_COLOR + ', ' + p.a + ')');
        g.addColorStop(1, 'rgba(' + SNOW_COLOR + ', 0)');
        ctx.fillStyle = g;
      } else {
        ctx.fillStyle = 'rgba(' + SNOW_COLOR + ', ' + p.a + ')';
      }
      ctx.beginPath();
      ctx.arc(x, y, p.r, 0, Math.PI * 2);
      ctx.fill();
      p.y += p.vy * dtSec;
      if (p.y > h + 10) Object.assign(p, makeSnow(false));
    }
    function drawLeaf(p, dtSec, ts) {
      const sway = Math.sin(ts / 1000 * p.swayFreq + p.swayPhase) * p.swayAmp;
      ctx.save();
      ctx.translate(p.x + sway, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = 'rgba(' + p.c + ', ' + p.a + ')';
      ctx.beginPath();
      if (p.shape === 0) {
        // maple-ish: a lobed diamond via quadratic curves, cheaper than a multi-point path
        ctx.moveTo(0, -p.r);
        ctx.quadraticCurveTo(p.r * 0.9, -p.r * 0.3, p.r * 0.7, p.r * 0.5);
        ctx.quadraticCurveTo(0, p.r * 0.2, -p.r * 0.7, p.r * 0.5);
        ctx.quadraticCurveTo(-p.r * 0.9, -p.r * 0.3, 0, -p.r);
      } else {
        ctx.ellipse(0, 0, p.r, p.r * (p.shape === 1 ? 0.65 : 0.5), 0, 0, Math.PI * 2);
      }
      ctx.fill();
      ctx.restore();
      p.y += p.vy * dtSec;
      p.rot += p.rotSpeed * dtSec;
      if (p.y > h + 10) Object.assign(p, makeLeaf(false));
    }
    function drawPetal(p, dtSec, ts) {
      const sway = Math.sin(ts / 1000 * p.swayFreq + p.swayPhase) * p.swayAmp;
      ctx.save();
      ctx.translate(p.x + sway, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = 'rgba(' + p.c + ', ' + p.a + ')';
      ctx.beginPath();
      ctx.ellipse(0, 0, p.r, p.r * 0.6, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      p.y += p.vy * dtSec;
      p.rot += p.rotSpeed * dtSec;
      if (p.y > h + 10) Object.assign(p, makePetal(false));
    }
    function draw() {
      if (!running) return;
      rafId = setTimeout(() => requestAnimationFrame(draw), theme === 'rain' ? RAIN_FRAME_MS : FRAME_MS);
      const ts = performance.now();
      const dtSec = lastFrame ? Math.min((ts - lastFrame) / 1000, 0.25) : 1 / 15;
      lastFrame = ts;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (gridBuf) ctx.drawImage(gridBuf, 0, 0);
      const dpr = canvas.width / (w || 1);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (theme === 'rain') { drawRain(dtSec); return; }
      for (const p of particles) {
        if (theme === 'zen') drawPetal(p, dtSec, ts); else if (theme === 'frost') drawSnow(p, dtSec, ts); else if (theme === 'autumn') drawLeaf(p, dtSec, ts); else drawDust(p, dtSec);
      }
    }
    function start() { if (running) return; running = true; lastFrame = 0; requestAnimationFrame(draw); }
    function stop() {
      running = false;
      if (rafId) clearTimeout(rafId);
      rafId = 0;
      if (w && h) ctx.clearRect(0, 0, w, h);
    }
    function wantAnim() {
      if (rm()) return false;
      try { return localStorage.getItem('workhub.bgAnim') !== 'off'; } catch (e) { return true; }
    }
    function apply() {
      const on = wantAnim();
      canvas.hidden = !on;
      if (on) { document.body.setAttribute('data-bg', 'canvas'); resize(); start(); } else { document.body.removeAttribute('data-bg'); stop(); }
    }
    window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { if (running) resize(); }, 150); });
    document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); else if (wantAnim()) start(); });
    if (reducedMq.addEventListener) reducedMq.addEventListener('change', apply);
    apply();
    const setEnabled = function setEnabled(on) {
      try { localStorage.setItem('workhub.bgAnim', on ? 'on' : 'off'); } catch (e) { /* storage may be blocked */ }
      apply();
    };
    // Called by the theme picker so switching neon<->zen swaps the dust for petals (or back)
    // immediately, without waiting on a resize event.
    setEnabled.setTheme = function setTheme() { if (w && h) resize(); };
    return setEnabled;
  })();

  buildFilterChips();
  buildGroups();
  setInterval(() => { if (snap) { tickTimes(); renderLab(); renderUsageMeters(); } }, 30000);
  // ---------- header settings: model / thinking / default (talks to the chat host's /api/options) ----------
  (function settingsPopover() {
    const btn = $('settings-btn'), pop = $('settings-pop');
    if (!btn || PANE) return;
    const modelSel = $('set-model'), thinkSel = $('set-thinking'), defText = $('set-default-text'), defBtn = $('set-default-btn'), note = $('settings-note'), bgAnim = $('set-bg-anim'), themeSel = $('set-theme');
    try { bgAnim.checked = localStorage.getItem('workhub.bgAnim') !== 'off'; } catch (e) { bgAnim.checked = true; }
    bgAnim.addEventListener('change', () => initBgCanvas(bgAnim.checked));
    themeSel.value = document.documentElement.classList.contains('washi') ? 'washi' : currentTheme();
    themeSel.addEventListener('change', () => {
      // washi is zen with painted assets: same data-theme, plus the washi class
      if (themeSel.value === 'zen' || themeSel.value === 'washi') document.documentElement.setAttribute('data-theme', 'zen');
      else if (themeSel.value === 'frost') document.documentElement.setAttribute('data-theme', 'frost');
      else if (themeSel.value === 'autumn') document.documentElement.setAttribute('data-theme', 'autumn');
      else if (themeSel.value === 'rain') document.documentElement.setAttribute('data-theme', 'rain');
      else document.documentElement.removeAttribute('data-theme');
      document.documentElement.classList.toggle('washi', themeSel.value === 'washi');
      try { localStorage.setItem('workhub.theme', themeSel.value); } catch (e) { /* storage may be blocked */ }
      initBgCanvas.setTheme();
    });
    const SEP = '';
    let opts = null;
    async function hostApi(method, body) {
      const res = await fetch(HOST_BASE + '/api/options', {
        method, headers: Object.assign({ 'X-Canvas-Host-Token': HOST_TOKEN }, body ? { 'Content-Type': 'application/json' } : {}),
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      return data.options || data;
    }
    function render() {
      modelSel.replaceChildren(); thinkSel.replaceChildren();
      const groups = new Map();
      opts.models.forEach((m) => {
        if (!groups.has(m.provider)) { const g = document.createElement('optgroup'); g.label = m.provider; groups.set(m.provider, g); modelSel.appendChild(g); }
        const o = document.createElement('option'); o.value = m.provider + SEP + m.id; o.textContent = m.name || m.id;
        if (opts.model && opts.model.provider === m.provider && opts.model.id === m.id) o.selected = true;
        groups.get(m.provider).appendChild(o);
      });
      opts.thinkingLevels.forEach((l) => { const o = document.createElement('option'); o.value = l; o.textContent = l; if (l === opts.thinkingLevel) o.selected = true; thinkSel.appendChild(o); });
      thinkSel.disabled = opts.thinkingLevels.length === 0;
      const d = opts.defaults;
      if (d) {
        const isDef = !!opts.model && d.provider === opts.model.provider && d.model === opts.model.id && (d.thinkingLevel || null) === (opts.thinkingLevel || null);
        defText.textContent = d.model ? ('Default: ' + d.model + (d.thinkingLevel ? ' · ' + d.thinkingLevel : '')) : 'No default set';
        defBtn.disabled = isDef; defBtn.textContent = isDef ? 'Is default' : 'Make default';
        defBtn.parentElement.hidden = false;
      } else defBtn.parentElement.hidden = true;
    }
    async function load() {
      note.hidden = true;
      if (!HOST_BASE) { note.textContent = 'Chat host not running.'; note.hidden = false; return; }
      try { opts = await hostApi('GET'); render(); } catch (e) { note.textContent = 'Could not load: ' + e.message; note.hidden = false; }
    }
    async function post(body, el) {
      el.disabled = true;
      try { opts = await hostApi('POST', body); render(); } catch (e) { toast(e.message, true); if (opts) render(); } finally { el.disabled = false; if (opts) render(); }
    }
    function close() { pop.hidden = true; setAttr(btn, 'aria-expanded', 'false'); }
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (!pop.hidden) { close(); return; }
      pop.hidden = false; setAttr(btn, 'aria-expanded', 'true'); load();
    });
    pop.addEventListener('click', (ev) => ev.stopPropagation());
    document.addEventListener('click', () => { if (!pop.hidden) close(); });
    document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && !pop.hidden) close(); });
    modelSel.addEventListener('change', () => { const [provider, id] = modelSel.value.split(SEP); post({ model: { provider, id } }, modelSel); });
    thinkSel.addEventListener('change', () => post({ thinkingLevel: thinkSel.value }, thinkSel));
    defBtn.addEventListener('click', () => post({ saveDefaults: true }, defBtn));
  })();

  connect();
})();
