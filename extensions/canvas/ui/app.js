'use strict';
/* Canvas UI. Plain JS, no framework. All state text goes through createElement/textContent. */
(() => {
  const TOKEN = new URLSearchParams(location.search).get('t') || '';
  const PANE = new URLSearchParams(location.search).get('pane') || '';
  const HOST_TOKEN = (document.querySelector('meta[name="pi-canvas-host-token"]') || {}).content || '';
  const HOST_PORT = (document.querySelector('meta[name="pi-canvas-host-port"]') || {}).content || '';
  const HOST_BASE = HOST_PORT ? ('http://127.0.0.1:' + HOST_PORT) : '';
  const STATES = ['running', 'waiting-review', 'waiting-user', 'blocked', 'landed', 'done'];
  const STATE_LABEL = {
    'running': 'running', 'waiting-review': 'waiting review', 'waiting-user': 'waiting on you',
    'blocked': 'blocked', 'landed': 'landed', 'done': 'done',
  };
  const reducedMq = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };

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
  // path embedded in a sentence or list doesn't swallow a trailing period, comma or bracket.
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
  let doneCollapsed = false;
  let groupMode = true;
  try { groupMode = localStorage.getItem('canvas.group') !== 'flat'; } catch (e) { /* storage may be blocked */ }
  const f = { states: new Set(), q: '' };
  const expanded = new Set();
  const expandedThreads = new Set(); // 'card:ID' or 'todo:tN'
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
  function inline(parent, s, noBold) {
    const re = /(\*\*([^*\n]+)\*\*|`([^`\n]+)`|https?:\/\/[^\s<>"']+)/g;
    let last = 0;
    let m;
    while ((m = re.exec(s)) !== null) {
      if (m.index > last) parent.appendChild(document.createTextNode(s.slice(last, m.index)));
      if (m[2] !== undefined && !noBold) {
        const b = el('strong');
        inline(b, m[2], true);
        parent.appendChild(b);
      } else if (m[3] !== undefined) {
        parent.appendChild(el('code', null, m[3]));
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
  function renderMd(text) {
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
    constructor(container) { this.c = container; this.m = new Map(); }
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
        if (!seen.has(k)) { leave(r.el); this.m.delete(k); }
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
      headers: { 'X-Canvas-Token': TOKEN, 'Content-Type': 'application/json' },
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
    const row = el('div', 'textbox-row');
    const send = el('button', 'tb-send', opts.submitLabel || 'Send');
    send.type = 'button';
    const cancel = el('button', 'tb-cancel', 'Cancel');
    cancel.type = 'button';
    row.append(send, cancel);
    box.append(ta, row);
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
      opts.onSubmit(v);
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
  function addNoteOptimistic(arr, text) {
    const next = arr.slice();
    next.push({ t: new Date().toISOString(), who: 'user', text });
    return next.slice(-50);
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
  function noteOnCard(c, text) {
    c.thread = addNoteOptimistic(Array.isArray(c.thread) ? c.thread : [], text);
    expandedThreads.add('card:' + c.id);
    renderAll();
    if (demo) return;
    post({ type: 'note', target: 'card', id: c.id, text }).then((d) => {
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
      if (t.kind === 'decision') {
        const b = selEl.querySelector('.opt');
        if (b) b.focus();
      } else toggleTodo(t);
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
    toggleCard(id, true);
    select(r.el, false);
    scrollTo(r.el);
    highlight(r.el);
  }
  function jumpToTodo(id) {
    let r = listOpen.m.get(id) || listDone.m.get(id);
    if (!r) { clearFilters(); r = listOpen.m.get(id) || listDone.m.get(id); }
    if (!r) { toast('To-do ' + id + ' not found', true); return; }
    if (listDone.m.has(id) && doneCollapsed) { doneCollapsed = false; renderTodoSection(); }
    select(r.el, false);
    scrollTo(r.el);
    highlight(r.el);
  }

  // ---------- todo nodes ----------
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
    const textRow = el('div', 'todo-text');
    const text = el('span');
    const watchChip = el('span', 'chip watching-chip', 'watching');
    watchChip.hidden = true;
    const editBtn = el('button', 'icon-sm edit-btn', 'Edit');
    editBtn.type = 'button';
    editBtn.title = 'Edit this to-do (or double-click the text)';
    // Text row holds only the text: anything else in this flex row (the chip, the Edit button)
    // reserved its width on every wrapped line and squeezed the text into a narrow strip.
    textRow.append(text);
    const meta = el('div', 'todo-meta');
    // The chip lives beside meta in a wrapper of its own because updateTodo rebuilds meta with
    // replaceChildren whenever the linked cards change.
    const metaRow = el('div', 'todo-meta-row');
    metaRow.append(watchChip, meta);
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
    body.append(textRow, metaRow, actions, noteRow, threadList, boxSlot);
    root.append(mark, body);
    const r = {
      el: root, cb, text, watchChip, meta, actions, noteBtn, ownerBtn, threadToggle, threadList, boxSlot, editBtn,
      t: null, sigMeta: '', sigAct: '', sigThread: '', editing: false, ctx,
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
    setAttr(r.text, 'title', t.id + '\ncreated ' + fullTime(t.createdAt) + '\nupdated ' + fullTime(t.updatedAt));
    if (!fresh && prevState && prevState !== t.state) flash(r.el);

    r.editBtn.hidden = t.kind !== 'todo';
    const watching = t.kind === 'todo' && t.owner === 'cos';
    toggleCls(r.el, 'watching', watching);
    r.watchChip.hidden = !watching;
    r.ownerBtn.hidden = t.kind === 'decision';
    setText(r.ownerBtn, watching ? 'Needs me' : 'Watching');
    setAttr(r.ownerBtn, 'title', watching ? 'Mark this as something you must do' : 'Mark this as a chief-of-staff watch item, not something you must do');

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
        thread.forEach((entry) => {
          const row = el('div', 'thread-entry');
          row.dataset.who = entry.who;
          const metaRow = el('div', 'thread-meta');
          metaRow.append(el('span', 'thread-who', entry.who === 'lead' ? 'Lead' : 'You'), timeEl(entry.t, 'clock'));
          row.append(metaRow, el('div', 'thread-text', entry.text));
          r.threadList.appendChild(row);
        });
      }
    }

    const metaSig = t.cardIds.map((id) => { const c = cardMap.get(id); return id + ':' + (c ? c.state : '?'); }).join(',');
    if (metaSig !== r.sigMeta) {
      r.sigMeta = metaSig;
      r.meta.replaceChildren();
      t.cardIds.forEach((id) => {
        const c = cardMap.get(id);
        if (!c) { r.meta.appendChild(el('span', 'chip card-chip missing', id)); return; }
        const b = el('button', 'chip card-chip', id);
        b.type = 'button';
        b.dataset.state = c.state;
        b.title = 'Jump to ' + id + ' - ' + c.title;
        b.addEventListener('click', () => jumpToCard(id));
        r.meta.appendChild(b);
      });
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
        } else {
          r.actions.appendChild(el('span', 'chip answer', '\u2713 ' + (t.answer == null ? 'answered' : t.answer)));
        }
      }
    }
  }
  const todoKey = (t) => t.id;

  // ---------- cards ----------
  function createCard() {
    const root = el('article', 'card');
    root.dataset.nav = 'card';
    const toggle = el('button', 'card-toggle');
    toggle.type = 'button';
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
    toggle.append(id, title, chip, time, caret);
    const status = el('p', 'card-status');
    const prSlot = el('span', 'pr-slot');
    const line2 = el('div', 'card-line2');
    line2.append(status, prSlot);

    const agentsBox = el('div', 'card-agents');

    const wrap = el('div', 'detail-wrap');
    const detail = el('div', 'detail');
    const inner = el('div', 'detail-inner');
    const md = el('div', 'md');
    const links = el('div', 'detail-links');
    const btns = el('div', 'detail-buttons');
    const todosBox = el('div', 'linked-todos');
    todosBox.appendChild(el('h4', null, 'Linked to-dos'));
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
    inner.append(md, links, btns, todosBox, notesBox, historyBox);
    detail.appendChild(inner);
    wrap.appendChild(detail);
    root.append(toggle, line2, agentsBox, wrap);

    const r = {
      el: root, toggle, id, title, chip, chipText, status, prSlot, time, md, links, btns, todosBox, noteBtn, threadToggle, threadList, boxSlot, historyList, agentsBox,
      todoList: new KeyedList(todoList), c: null, sigDetail: '', sigPr: '', sigBtn: '', sigThread: '', state: null,
    };
    toggle.addEventListener('click', () => toggleCard(r.c.id));
    chatBtn.addEventListener('click', (ev) => { ev.stopPropagation(); chatAbout(r.c.id, r.c.title); });
    noteBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (r.boxSlot.firstChild) { r.boxSlot.firstChild.close(); return; }
      const box = makeTextBox({ placeholder: 'Add a note…', submitLabel: 'Add note', onSubmit: (txt) => noteOnCard(r.c, txt) });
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
    const sigDetail = (c.detail || '') + '\u0001' + JSON.stringify(links);
    if (sigDetail !== r.sigDetail) {
      r.sigDetail = sigDetail;
      r.md.replaceChildren(renderMd(c.detail || ''));
      linkifyPathsInDom(r.md);
      r.md.hidden = !c.detail;
      r.links.replaceChildren();
      links.forEach((l) => r.links.appendChild(mkLink(l.url, l.label || l.url, 'chip')));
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

    const linked = snap.todos.filter((t) => t.cardIds.includes(c.id));
    r.todosBox.hidden = linked.length === 0;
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
        thread.forEach((entry) => {
          const row = el('div', 'thread-entry');
          row.dataset.who = entry.who;
          const metaRow = el('div', 'thread-meta');
          metaRow.append(el('span', 'thread-who', entry.who === 'lead' ? 'Lead' : 'You'), timeEl(entry.t, 'clock'));
          row.append(metaRow, el('div', 'thread-text', entry.text));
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
    const res = await fetch('/api/history?card=' + encodeURIComponent(cardId), { headers: { 'X-Canvas-Token': TOKEN }, cache: 'no-store' });
    if (!res.ok) { const e = new Error('HTTP ' + res.status); e.status = res.status; throw e; }
    return res.json();
  }
  function renderHistoryList(container, events) {
    container.replaceChildren();
    if (!events || events.length === 0) {
      container.appendChild(el('div', 'history-empty', 'No history yet.'));
      return;
    }
    events.forEach((ev) => {
      const row = el('div', 'history-entry');
      const metaRow = el('div', 'history-meta');
      metaRow.append(timeEl(ev.t, 'clock'), el('span', 'history-kind', ev.kind));
      row.append(metaRow, el('div', 'history-text', ev.text));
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
  const listOpen = new KeyedList($('todo-open'));
  const listDone = new KeyedList($('todo-done'));
  const cards = new KeyedList(null);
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
  function renderNeeds() {
    const items = snap.todos.filter((t) => t.state === 'open' && t.owner !== 'cos' && todoMatches(t));
    // decisions first, then newest first
    items.sort((a, b) => (a.kind === b.kind ? Date.parse(b.createdAt) - Date.parse(a.createdAt) : a.kind === 'decision' ? -1 : 1));
    needsList.sync(items, todoKey, () => createTodo('needs'), updateTodo);
    setText($('needs-sec-count'), snap.needsCount);
    $('needs-empty').hidden = items.length > 0;
    $('needs-empty').textContent = snap.needsCount > 0 && items.length === 0 ? 'Open items are hidden by the filter.' : 'Nothing is waiting for you.';
    toggleCls($('needs'), 'has-items', snap.needsCount > 0);
  }
  function renderTodoSection() {
    const all = snap.todos.filter(todoMatches);
    const open = sortTodos(all.filter((t) => t.state === 'open'));
    const done = sortTodos(all.filter((t) => t.state !== 'open'));
    listOpen.sync(open, todoKey, () => createTodo('list'), updateTodo);
    listDone.sync(done, todoKey, () => createTodo('list'), updateTodo);
    setText($('todos-count'), open.length + '/' + all.length);
    const tg = $('done-toggle');
    setText(tg, (doneCollapsed ? 'Show done (' : 'Hide done (') + done.length + ')');
    setAttr(tg, 'aria-expanded', doneCollapsed ? 'false' : 'true');
    tg.hidden = done.length === 0;
    toggleCls($('todo-done'), 'collapsed', doneCollapsed);
    $('todos-empty').hidden = all.length > 0;
    $('todos-empty').textContent = snap.todos.length > 0 && all.length === 0 ? 'No to-dos match the filter.' : 'No to-dos.';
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
      box.appendChild(g);
      groups.set(s, { g, count: head.lastChild, list });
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
        const mine = sorted.filter((c) => c.state === s);
        place(gr.list, mine.map((c) => nodesById.get(c.id)));
        setText(gr.count, mine.length);
        gr.g.hidden = mine.length === 0;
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
  // Every asset on this server needs ?t= (see server.ts: pages, assets and SSE use the query
  // token); a bare import('./sanitize.js') got a 401 and the sketch panel hung re-rendering.
  const sanitizeLoading = import('./sanitize.js?t=' + encodeURIComponent(TOKEN))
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
  /** Same as renderMd, plus GFM-ish pipe tables (used only by the Sketch panel). */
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
        frag.appendChild(table);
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
  function renderSketch() {
    if (!snap) return;
    const sheets = Array.isArray(snap.sketches) ? snap.sketches : [];
    const tabsBox = $('sketch-tabs');
    const contentBox = $('sketch-content');
    const copyBtn = $('sketch-copy-btn');
    if (sheets.length === 0) {
      tabsBox.replaceChildren();
      contentBox.replaceChildren();
      $('sketch-empty').hidden = false;
      copyBtn.hidden = true;
      return;
    }
    $('sketch-empty').hidden = true;
    if (!sheets.some((s) => s.name === activeSketch)) activeSketch = sheets[0].name;
    tabsBox.replaceChildren();
    sheets.forEach((s) => {
      const b = el('button', 'sketch-tab', s.name);
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', s.name === activeSketch ? 'true' : 'false');
      b.addEventListener('click', () => setActiveSketch(s.name));
      tabsBox.appendChild(b);
    });
    copyBtn.hidden = false;
    renderSketchSheet(contentBox, sheets.find((s) => s.name === activeSketch));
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
    renderNeeds();
    renderTodoSection();
    renderFeed();
    renderLab();
    renderSketch();
    renderAgentsBadge();
    renderUsageMeters();
    if (selEl && !selEl.isConnected) selEl = null;
  }

  // ---------- network ----------
  async function fetchState() {
    const res = await fetch('/api/state', { headers: { 'X-Canvas-Token': TOKEN }, cache: 'no-store' });
    if (!res.ok) { const e = new Error('HTTP ' + res.status); e.status = res.status; throw e; }
    return res.json();
  }
  function scheduleRetry() {
    clearTimeout(retryTimer);
    const delay = backoff + Math.floor(Math.random() * 400);
    backoff = Math.min(backoff * 2, 30000);
    retryTimer = setTimeout(connect, delay);
  }
  // A stale token (e.g. the PWA's install-time start_url after a pi restart minted a new one)
  // is permanent until the page is reloaded from a fresh URL; retrying forever would just spin
  // the "reconnecting" badge on a blank page, so show a one-line message instead.
  function showTokenExpired() {
    setConn('reconnecting');
    const banner = $('token-expired');
    if (banner) banner.hidden = false;
    const layout = $('layout');
    if (layout) layout.hidden = true;
  }
  async function connect() {
    clearTimeout(retryTimer);
    if (es) { es.close(); es = null; }
    rev = -1;
    try {
      applySnapshot(await fetchState());
      demo = false;
    } catch (err) {
      if (location.hash === '#demo') { enterDemo(); return; }
      if (err && err.status === 401) { showTokenExpired(); return; }
      setConn('reconnecting');
      scheduleRetry();
      return;
    }
    es = new EventSource('/api/events?t=' + encodeURIComponent(TOKEN));
    es.addEventListener('snapshot', (ev) => {
      try { applySnapshot(JSON.parse(ev.data)); } catch (e) { /* ignore malformed frame */ }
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
        { id: 'ABC-101', title: 'Worker pool token cleanup repro', state: 'running', status: 'Swapping build tag v3 into the lab; waiting on postflight=done.', pr: { repo: 'web', id: '251', reviewer: 'Alex Rivera', url: 'https://git.example.com/web/pull-requests/251' }, updatedAt: ago(3), detail: 'Repro plan:\n- Install **v2** build (pass)\n- Install **v3** build (fail)\n- Compare `worker` token handles\n\nEvidence lives in `C:\\lab-deploy\\evidence`.\n\n```\nGet-Process worker | Select Id,Handles\n```\nSee https://example.com/runbook.', links: [{ label: 'Runbook', url: 'https://example.com/runbook' }, { label: 'Bad link', url: 'javascript:alert(1)' }], buttons: ['Retry', 'Collect logs'] },
        { id: 'API-7', title: 'Database upgrade script for 7.0', state: 'waiting-review', status: 'PR open, waiting on review.', pr: { repo: 'api', id: '612', reviewer: 'Sam Lee', url: 'https://git.example.com/api/pull-requests/612' }, updatedAt: ago(42), detail: 'One script per release: **Script2100**.\n\nNo edits to shipped migrations.', links: [], buttons: [] },
        { id: 'XYZ-7', title: 'Auth service hotfix', state: 'waiting-user', status: 'Needs a decision on the rollout proof.', pr: null, updatedAt: ago(125), detail: 'Diff ready. Rollout proof staged.', links: [], buttons: ['Run proof'] },
        { id: 'WEB-12', title: 'CI link for test migration', state: 'blocked', status: 'Blocked: signing prompt on the build agent.', pr: { repo: 'web', id: '117', reviewer: 'Alex Rivera' }, updatedAt: ago(60 * 26), detail: '', links: [], buttons: [] },
        { id: 'ABC-102', title: 'Parked draft PR', state: 'landed', status: 'Merged to release/6.9.8.', pr: { repo: 'web', id: '249' }, updatedAt: ago(60 * 24 * 3), detail: 'Landed.', links: [], buttons: [] },
        { id: 'XYZ-8', title: 'Rotation decision', state: 'done', status: 'No rotation (VPN).', pr: null, updatedAt: ago(60 * 24 * 9), detail: '', links: [], buttons: [] },
      ],
      todos: [
        { id: 't1', text: 'Pick the rollout proof option for XYZ-7', kind: 'decision', options: ['Run now', 'Wait for Sam', 'Skip'], state: 'open', answer: null, createdAt: ago(130), updatedAt: ago(130), cardIds: ['XYZ-7'] },
        { id: 't2', text: 'Review Sam\'s comments on the migration PR', kind: 'todo', options: [], state: 'open', answer: null, createdAt: ago(50), updatedAt: ago(50), cardIds: ['API-7'] },
        { id: 't3', text: 'Open the WEB CI ticket', kind: 'todo', options: [], state: 'open', answer: null, createdAt: ago(300), updatedAt: ago(300), cardIds: ['WEB-12'] },
        { id: 't4', text: 'Approve the v3 tag swap', kind: 'decision', options: ['Approve', 'Reject'], state: 'answered', answer: 'Approve', createdAt: ago(400), updatedAt: ago(380), cardIds: ['ABC-101'] },
        { id: 't5', text: 'Write QA steps for ABC-101', kind: 'todo', options: [], state: 'done', answer: null, createdAt: ago(900), updatedAt: ago(700), cardIds: ['ABC-101'] },
      ],
      feed: [
        { t: ago(600), ticket: 'XYZ-8', text: 'Marked done.' },
        { t: ago(130), ticket: 'XYZ-7', text: 'Waiting on you: decision on the rollout proof.' },
        { t: ago(42), ticket: 'API-7', text: 'PR 612 opened.' },
        { t: ago(10), ticket: null, text: 'Canvas server restarted.' },
        { t: ago(3), ticket: 'ABC-101', text: 'v3 build installed on test-vm-01.' },
      ],
      lab: { owner: 'You', baseline: 'Baseline v6', notes: 'test-vm-01 on the lab switch.\nClock skew is expected.', updatedAt: ago(15) },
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
  $('done-toggle').addEventListener('click', () => { doneCollapsed = !doneCollapsed; if (snap) renderTodoSection(); });
  $('group-toggle').addEventListener('click', () => {
    groupMode = !groupMode;
    try { localStorage.setItem('canvas.group', groupMode ? 'state' : 'flat'); } catch (e) { /* storage may be blocked */ }
    if (snap) renderCards();
  });
  $('needs-pill').addEventListener('click', (ev) => {
    ev.preventDefault();
    scrollTo($('needs'));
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

  // ---------- panel reorder (drag on the panel head, or the ⋮ Move menu) ----------
  // Order is a flat list of panel ids; CSS applies it as .ord-N (order) on each panel and lets
  // the responsive grid (grid-auto-flow: dense) place them, so column count stays driven by
  // the existing breakpoints while position within them is the user's choice.
  const PANEL_IDS = ['needs', 'todos', 'workstreams', 'activity', 'lab', 'sketch'];
  const PANEL_ORDER_KEY = 'workhub.panelOrder';
  const ORD_CLASSES = ['ord-1', 'ord-2', 'ord-3', 'ord-4', 'ord-5', 'ord-6'];
  function loadPanelOrder() {
    let order = PANEL_IDS.slice();
    try {
      const raw = JSON.parse(localStorage.getItem(PANEL_ORDER_KEY) || 'null');
      if (Array.isArray(raw)) {
        const valid = raw.filter((id) => PANEL_IDS.indexOf(id) !== -1);
        const missing = PANEL_IDS.filter((id) => valid.indexOf(id) === -1);
        if (valid.length) order = valid.concat(missing);
      }
    } catch (e) { /* storage may be blocked or the saved value malformed */ }
    return order;
  }
  let panelOrder = loadPanelOrder();
  function applyPanelOrder() {
    panelOrder.forEach((id, i) => {
      const panel = $(id);
      if (!panel) return;
      ORD_CLASSES.forEach((c) => panel.classList.remove(c));
      if (ORD_CLASSES[i]) panel.classList.add(ORD_CLASSES[i]);
    });
    // With the default order the CSS pins Workstreams and Sketch to their classic tall slots
    // (Sketch gets the full column at 3+ columns); any custom order falls back to plain spans.
    const isDefault = panelOrder.length === PANEL_IDS.length && panelOrder.every((id, i) => id === PANEL_IDS[i]);
    const main = document.querySelector('.main');
    if (main) main.classList.toggle('default-order', isDefault);
  }
  function setPanelOrder(next) {
    panelOrder = next;
    applyPanelOrder();
    try { localStorage.setItem(PANEL_ORDER_KEY, JSON.stringify(panelOrder)); } catch (e) { /* storage may be blocked */ }
  }
  function resetPanelOrder() {
    // Clear, do not re-save: a stored copy of today's default would pin the layout even if the
    // default order changes in a later version.
    try { localStorage.removeItem(PANEL_ORDER_KEY); } catch (e) { /* storage may be blocked */ }
    panelOrder = PANEL_IDS.slice();
    applyPanelOrder();
  }
  // The Move menu has no notion of grid geometry, so left/up and right/down both just mean
  // "swap with the previous/next id in the order list"; that is enough to reach any position.
  function movePanel(id, dir) {
    const idx = panelOrder.indexOf(id);
    if (idx === -1) return;
    const swapWith = (dir === 'left' || dir === 'up') ? idx - 1 : idx + 1;
    if (swapWith < 0 || swapWith >= panelOrder.length) return;
    const next = panelOrder.slice();
    const tmp = next[idx]; next[idx] = next[swapWith]; next[swapWith] = tmp;
    setPanelOrder(next);
  }
  applyPanelOrder();

  if (!PANE) {
    function closeAllMoveMenus() {
      document.querySelectorAll('.move-menu').forEach((m) => { m.hidden = true; });
      document.querySelectorAll('.move-btn[aria-expanded="true"]').forEach((b) => b.setAttribute('aria-expanded', 'false'));
    }
    function buildMoveMenu(id) {
      const menu = el('div', 'move-menu');
      menu.hidden = true;
      menu.setAttribute('role', 'menu');
      const addItem = (label, fn) => {
        const b = el('button', null, label);
        b.type = 'button';
        b.setAttribute('role', 'menuitem');
        b.addEventListener('click', (ev) => { ev.stopPropagation(); closeAllMoveMenus(); fn(); });
        menu.appendChild(b);
      };
      addItem('Move left', () => movePanel(id, 'left'));
      addItem('Move right', () => movePanel(id, 'right'));
      addItem('Move up', () => movePanel(id, 'up'));
      addItem('Move down', () => movePanel(id, 'down'));
      menu.appendChild(document.createElement('hr'));
      addItem('Reset layout', resetPanelOrder);
      return menu;
    }
    document.addEventListener('click', (ev) => { if (!ev.target.closest('.panel-move')) closeAllMoveMenus(); });
    document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') closeAllMoveMenus(); });

    let draggingId = null;
    let dropTargetPanel = null;
    function setDropIndicator(panel, edge) {
      if (dropTargetPanel && dropTargetPanel !== panel) delete dropTargetPanel.dataset.dropEdge;
      dropTargetPanel = panel;
      panel.dataset.dropEdge = edge;
    }
    function clearDropIndicator() {
      if (dropTargetPanel) delete dropTargetPanel.dataset.dropEdge;
      dropTargetPanel = null;
    }
    function reorderByDrop(dragId, targetId, before) {
      const next = panelOrder.filter((x) => x !== dragId);
      let idx = next.indexOf(targetId);
      if (idx === -1) idx = next.length;
      if (!before) idx += 1;
      next.splice(idx, 0, dragId);
      setPanelOrder(next);
    }
    const main = $('main');
    function mainColumnCount() {
      const cols = getComputedStyle(main).gridTemplateColumns.split(' ').filter(Boolean);
      return cols.length || 1;
    }

    PANEL_IDS.forEach((id) => {
      const panel = $(id);
      const head = panel && panel.querySelector('.panel-head');
      if (!head) return;
      const wrap = el('div', 'panel-move');
      const moveBtn = el('button', 'ghost-btn move-btn', '\u22ee');
      moveBtn.type = 'button';
      moveBtn.title = 'Move panel';
      moveBtn.setAttribute('aria-haspopup', 'true');
      moveBtn.setAttribute('aria-expanded', 'false');
      const menu = buildMoveMenu(id);
      moveBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const willOpen = menu.hidden;
        closeAllMoveMenus();
        menu.hidden = !willOpen;
        moveBtn.setAttribute('aria-expanded', String(willOpen));
      });
      wrap.appendChild(moveBtn);
      wrap.appendChild(menu);
      head.appendChild(wrap);

      // Drag handle: the whole head, except its buttons (Pop out, Move, etc.) which must keep
      // taking plain clicks instead of starting a drag.
      head.draggable = true;
      head.addEventListener('dragstart', (ev) => {
        if (ev.target.closest('button, input, a')) { ev.preventDefault(); return; }
        draggingId = id;
        ev.dataTransfer.effectAllowed = 'move';
        try { ev.dataTransfer.setData('text/plain', id); } catch (e) { /* Firefox requires a successful setData to permit the drag */ }
        head.classList.add('dragging');
      });
      head.addEventListener('dragend', () => {
        head.classList.remove('dragging');
        draggingId = null;
        clearDropIndicator();
      });
    });

    main.addEventListener('dragover', (ev) => {
      if (!draggingId) return;
      const panel = ev.target.closest('.panel');
      if (!panel || panel.id === draggingId) { clearDropIndicator(); return; }
      ev.preventDefault();
      ev.dataTransfer.dropEffect = 'move';
      const rect = panel.getBoundingClientRect();
      const horizontal = mainColumnCount() > 1;
      const edge = horizontal
        ? ((ev.clientX - rect.left) < rect.width / 2 ? 'left' : 'right')
        : ((ev.clientY - rect.top) < rect.height / 2 ? 'top' : 'bottom');
      setDropIndicator(panel, edge);
    });
    main.addEventListener('dragleave', (ev) => {
      const panel = ev.target.closest('.panel');
      if (panel && panel === dropTargetPanel && !panel.contains(ev.relatedTarget)) clearDropIndicator();
    });
    main.addEventListener('drop', (ev) => {
      if (!draggingId) return;
      const panel = ev.target.closest('.panel');
      const edge = panel && panel.dataset.dropEdge;
      clearDropIndicator();
      if (!panel || panel.id === draggingId) return;
      ev.preventDefault();
      reorderByDrop(draggingId, panel.id, edge === 'left' || edge === 'top');
    });
  }

  // ---------- pop-out (part 2): BroadcastChannel (localStorage fallback), heartbeat, pane mode ----------
  const POPOUT_PANES = ['needs', 'todos', 'workstreams', 'activity', 'lab', 'sketch'];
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
    const url = location.origin + '/?pane=' + encodeURIComponent(id) + '&t=' + encodeURIComponent(TOKEN);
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
      headers: { 'X-Canvas-Token': TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: url.href }),
    }).then((r) => { if (!r.ok) window.open(url.href, '_blank', 'noopener'); })
      .catch(() => window.open(url.href, '_blank', 'noopener'));
  }, true);
  // Local file/folder paths linkified above (card status/detail, to-do text, feed, sketch):
  // open them on this PC via the server, which never executes the target.
  document.addEventListener('click', (ev) => {
    if (ev.defaultPrevented || ev.button !== 0) return;
    const a = ev.target instanceof Element ? ev.target.closest('a.local-path') : null;
    if (!a) return;
    ev.preventDefault();
    fetch('/api/open', {
      method: 'POST',
      headers: { 'X-Canvas-Token': TOKEN, 'Content-Type': 'application/json' },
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
          headers: { 'X-Canvas-Token': TOKEN, 'Content-Type': 'application/json' },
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
        headers: { 'X-Canvas-Token': TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pane }),
      });
      if (res.ok) return;
    } catch (e) { /* network error: fall back to a normal tab */ }
    const url = location.origin + '/?pane=' + encodeURIComponent(pane) + '&t=' + encodeURIComponent(TOKEN);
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
  // solid tint so the moving canvas never forces a re-blur. Toggle lives in the settings popover, localStorage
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
    const COLORS = ['255, 95, 210', '157, 107, 255', '87, 184, 255'];
    let w = 0, h = 0, particles = [], rafId = 0, running = false, lastFrame = 0, resizeTimer = 0, gridBuf = null;
    function makeParticle() {
      return {
        x: Math.random() * w, y: Math.random() * h,
        vx: (Math.random() - 0.5) * 6, vy: (Math.random() - 0.5) * 6,
        r: 1 + Math.random() * 1.6, a: 0.15 + Math.random() * 0.25,
        c: COLORS[(Math.random() * COLORS.length) | 0],
      };
    }
    function resize() {
      const dpr = Math.min(window.devicePixelRatio || 1, DPR_CAP);
      w = window.innerWidth; h = window.innerHeight;
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const count = Math.round((w * h) / 26000);
      particles = Array.from({ length: Math.max(18, Math.min(70, count)) }, makeParticle);
      gridBuf = document.createElement('canvas');
      gridBuf.width = canvas.width; gridBuf.height = canvas.height;
      const g = gridBuf.getContext('2d');
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawGrid(g);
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
    function draw() {
      if (!running) return;
      rafId = setTimeout(() => requestAnimationFrame(draw), FRAME_MS);
      const ts = performance.now();
      const dtSec = lastFrame ? Math.min((ts - lastFrame) / 1000, 0.25) : 1 / 15;
      lastFrame = ts;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (gridBuf) ctx.drawImage(gridBuf, 0, 0);
      const dpr = canvas.width / (w || 1);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      for (const p of particles) {
        ctx.beginPath();
        ctx.fillStyle = 'rgba(' + p.c + ', ' + p.a + ')';
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fill();
        p.x += p.vx * dtSec; p.y += p.vy * dtSec;
        if (p.x < -10) p.x = w + 10; else if (p.x > w + 10) p.x = -10;
        if (p.y < -10) p.y = h + 10; else if (p.y > h + 10) p.y = -10;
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
    return function setEnabled(on) {
      try { localStorage.setItem('workhub.bgAnim', on ? 'on' : 'off'); } catch (e) { /* storage may be blocked */ }
      apply();
    };
  })();

  buildFilterChips();
  buildGroups();
  setInterval(() => { if (snap) { tickTimes(); renderLab(); renderUsageMeters(); } }, 30000);
  // ---------- header settings: model / thinking / default (talks to the chat host's /api/options) ----------
  (function settingsPopover() {
    const btn = $('settings-btn'), pop = $('settings-pop');
    if (!btn || PANE) return;
    const modelSel = $('set-model'), thinkSel = $('set-thinking'), defText = $('set-default-text'), defBtn = $('set-default-btn'), note = $('settings-note'), bgAnim = $('set-bg-anim');
    try { bgAnim.checked = localStorage.getItem('workhub.bgAnim') !== 'off'; } catch (e) { bgAnim.checked = true; }
    bgAnim.addEventListener('change', () => initBgCanvas(bgAnim.checked));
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
