'use strict';
/* Pflegeansicht für GitHub-Issues. Alle Daten liegen in GitHub; hier liegt nur
   der Zugangsschlüssel und ein Zwischenspeicher im Browser. */

const API = 'https://api.github.com';
const STATUS = [ // [Label in GitHub, Anzeige, Punktfarbe]
  ['offen', 'Offen', '#c6443a'], ['in arbeit', 'In Arbeit', '#c98a00'],
  ['ausgearbeitet', 'Ausgearbeitet', '#6a50c4'], ['prüfung', 'Prüfung', '#2f6fb8'],
  ['wartet', 'Wartet', '#9a5a27'], ['zurückgestellt', 'Zurückgestellt', '#7d8a91'],
];
const DONE = 6, GROUP = 'gruppe', AI = 'für KI', DUE = 'fällig:', POS = 'pos:';

const store = {
  get(k, d) { try { const v = localStorage.getItem('aufgaben.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('aufgaben.' + k, JSON.stringify(v)); return true; } catch { return false; /* voll oder gesperrt */ } },
  clear() { try { Object.keys(localStorage).filter(k => k.startsWith('aufgaben.')).forEach(k => localStorage.removeItem(k)); } catch { /* egal */ } },
};

const S = {
  token: store.get('token', ''), me: store.get('me', ''), repos: store.get('repos', []),
  nodes: new Map(Object.entries(store.get('cache', {}))), stamp: store.get('stamp', 0),
  open: new Set(), filter: store.get('filter', 'alle'), repo: store.get('repo', ''), q: '',
  selected: null, last: store.get('last', ''), comments: new Map(), loading: false, error: '', writes: 0, gen: 0,
};

/* ---------- Hilfen ---------- */
function el(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k === 'class') n.className = v;
    else if (k === 'value') n.value = v;
    else if (k === 'checked' || k === 'disabled' || k === 'selected') n[k] = true;
    else n.setAttribute(k, v);
  }
  n.append(...kids.flat(Infinity).filter(x => x !== null && x !== undefined && x !== false));
  return n;
}
const $ = s => document.querySelector(s);
const wide = () => matchMedia('(min-width:900px)').matches;
const shortRepo = r => r.split('/')[1] || r;

function linked(text) { // Text mit anklickbaren https-Links, ohne HTML zu deuten
  return String(text).split(/(https?:\/\/[^\s<>"')\]]+)/).map((p, i) =>
    i % 2 ? el('a', { href: p, target: '_blank', rel: 'noopener noreferrer' }, p) : p);
}

let toastTimer;
function toast(msg, undo) {
  clearTimeout(toastTimer);
  const box = el('div', {}, el('span', {}, msg),
    undo && el('button', { onclick: () => { $('#toast').replaceChildren(); undo(); } }, 'Rückgängig'));
  $('#toast').replaceChildren(box);
  toastTimer = setTimeout(() => $('#toast').replaceChildren(), undo ? 8000 : 4000);
}

async function api(path, method = 'GET', body) {
  let res;
  try {
    res = await fetch(path.startsWith('http') ? path : API + path, {
      method, cache: 'no-store',
      headers: { Authorization: 'Bearer ' + S.token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch { throw new Error('Keine Verbindung zu GitHub.'); }
  if (!res.ok) {
    const why = { 401: 'Der Zugangsschlüssel ist ungültig oder abgelaufen.', 403: 'GitHub verweigert den Zugriff (Recht „Issues“ fehlt oder zu viele Anfragen).', 404: 'Nicht gefunden oder kein Zugriff.' }[res.status];
    const err = new Error(why || 'GitHub meldet Fehler ' + res.status + '.');
    err.status = res.status;
    throw err;
  }
  return res.status === 204 ? null : res.json();
}

async function pages(path) {
  const all = [];
  for (let p = 1; p <= 20; p++) {
    const part = await api(path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + p);
    all.push(...part);
    if (part.length < 100) break;
  }
  return all;
}

/* ---------- Daten ---------- */
function toNode(i, repo) {
  return {
    key: i.url, id: i.id, repo, number: i.number, title: i.title, body: i.body || '', html: i.html_url,
    state: i.state, labels: i.labels.map(l => l.name), parent: i.parent_issue_url || '',
    assignees: (i.assignees || []).map(a => a.login), comments: i.comments, updated: i.updated_at,
  };
}
const statusOf = n => n.state === 'closed' ? DONE : STATUS.findIndex(s => n.labels.includes(s[0]));
const dueOf = n => (n.labels.find(l => l.startsWith(DUE)) || '').slice(DUE.length).trim();
const isGroup = n => n.labels.includes(GROUP);
// Reihenfolge: Unteraufgaben wie in GitHub (order), oberste Ebene über das Label pos:N
const posOf = n => Number((n.labels.find(l => l.startsWith(POS)) || '').slice(POS.length)) || 1e9;
const byOrder = (a, b) => (a.order ?? 1e9) - (b.order ?? 1e9) || a.number - b.number;
const byPos = (a, b) => posOf(a) - posOf(b) || a.number - b.number;
const children = key => [...S.nodes.values()].filter(n => n.parent === key && n.state === 'open').sort(byOrder);
const hasParent = n => S.nodes.get(n.parent)?.state === 'open';
const isBig = n => children(n.key).length > 0 || isGroup(n);
const siblings = n => hasParent(n) ? children(n.parent)
  : [...S.nodes.values()].filter(x => x.repo === n.repo && x.state === 'open' && !hasParent(x) && isBig(x) === isBig(n)).sort(byPos);
// Baum der Ansicht „Alle“: Erledigte hängen unter ihrer Hauptaufgabe, hinter den offenen.
// Offenes unter einer erledigten Hauptaufgabe bleibt auf der obersten Ebene sichtbar.
const treeParent = n => { const p = S.nodes.get(n.parent); return p && (n.state === 'closed' || p.state === 'open') ? p : null; };
const doneChildren = key => [...S.nodes.values()].filter(n => n.parent === key && n.state === 'closed').sort(byOrder);
const treeChildren = n => [...(n.state === 'open' ? children(n.key) : []), ...doneChildren(n.key)];
const below = (n, seen = new Set()) => children(n.key).flatMap(c => seen.has(c.key) ? [] : (seen.add(c.key), [c, ...below(c, seen)]));

function persist() {
  if (!store.set('cache', Object.fromEntries(S.nodes))) // zu groß: wenigstens die offenen behalten
    store.set('cache', Object.fromEntries([...S.nodes].filter(([, n]) => n.state === 'open')));
  store.set('stamp', S.stamp);
}

async function refresh() {
  if (!S.token || !S.repos.length || S.loading) return;
  S.loading = true; render();
  const gen = S.gen;
  try {
    const lists = await Promise.all(S.repos.map(async r =>
      (await pages(`/repos/${r}/issues?state=all`)).filter(i => !i.pull_request).map(i => toNode(i, r))));
    const found = new Map(lists.flat().map(n => [n.key, n]));
    const parents = [...new Set(lists.flat().map(n => n.parent))].filter(k => found.get(k)?.state === 'open');
    await Promise.all(parents.map(async k => { // nur diese Liste kennt die Reihenfolge
      try {
        (await pages(k + '/sub_issues')).forEach((c, i) => { const n = found.get(c.url); if (n) n.order = i; });
      } catch { /* dann nach Nummer sortiert */ }
    }));
    if (gen === S.gen) { // nichts überschreiben, was inzwischen geändert wurde
      S.nodes = found;
      S.stamp = Date.now(); S.error = ''; persist();
    }
  } catch (e) { S.error = e.message; }
  S.loading = false; render();
  if (gen !== S.gen && !S.writes) refresh();
}

async function write(fn) { // alle Änderungen laufen hier durch
  if (!navigator.onLine) { toast('Kein Netz – Änderung nicht gespeichert.'); return false; }
  if (S.writes) { toast('Bitte kurz warten, es wird noch gespeichert.'); return false; }
  S.writes++; S.gen++; toast('Speichert …');
  let ok = true;
  try { await fn(); } catch (e) { ok = false; toast(e.message); }
  S.writes--; persist(); render();
  return ok;
}

async function patch(n, change) {
  const i = await api(n.key, 'PATCH', change);
  const next = toNode(i, n.repo);
  if (!i.parent_issue_url) next.parent = n.parent;
  next.order = n.order;
  S.nodes.set(next.key, next);
  return next;
}
async function changeLabels(n, fn) { // frisch lesen, damit fremde Änderungen bleiben
  const fresh = toNode(await api(n.key), n.repo);
  return patch(n, { labels: fn(fresh.labels) });
}

async function setStatus(targets, idx) {
  const before = [];
  const ok = await write(async () => {
    for (const t of targets) {
      const fresh = toNode(await api(t.key), t.repo);
      const rest = fresh.labels.filter(l => !STATUS.some(s => s[0] === l));
      await patch(t, idx === DONE
        ? { state: 'closed', state_reason: 'completed', labels: rest }
        : { state: 'open', labels: [...rest, STATUS[idx][0]] });
      before.push(fresh);
    }
  });
  if (!before.length) return;
  const undo = () => write(async () => {
    for (const b of before) await patch(b, { state: b.state, labels: b.labels });
  }).then(done => done && toast('Zurückgenommen.'));
  const what = idx === DONE ? 'Erledigt' : STATUS[idx][1];
  toast(ok ? `${before.length > 1 ? before.length + ' Einträge' : '#' + before[0].number}: ${what}` : `Nur ${before.length} von ${targets.length} geändert.`, undo);
}

async function createIssue({ repo, parent, title, body, group }) {
  return write(async () => {
    const i = await api(`/repos/${repo}/issues`, 'POST', { title, body, labels: [group ? GROUP : 'offen'] });
    const n = toNode(i, repo);
    S.nodes.set(n.key, n);
    if (parent) {
      const p = S.nodes.get(parent);
      try { await api(p.key + '/sub_issues', 'POST', { sub_issue_id: n.id, replace_parent: true }); }
      catch (e) { throw new Error(`#${n.number} ist angelegt, aber nicht zugeordnet: ${e.message}`); }
      n.parent = parent; S.open.add(parent);
    }
    toast(`#${n.number} angelegt.`);
  });
}

function move(n, parent) {
  return write(async () => {
    if (parent) await api(S.nodes.get(parent).key + '/sub_issues', 'POST', { sub_issue_id: n.id, replace_parent: true });
    else await api(n.parent + '/sub_issue', 'DELETE', { sub_issue_id: n.id });
    n.parent = parent; if (parent) S.open.add(parent);
    toast(`#${n.number} verschoben.`);
  });
}

// n vor oder hinter target (gleiche Ebene) einsortieren
async function reorder(n, target, after) {
  const list = siblings(n).filter(x => x.key !== n.key);
  const at = list.findIndex(x => x.key === target.key);
  if (at < 0) return;
  list.splice(at + (after ? 1 : 0), 0, n);
  if (list.every((x, i) => x.key === siblings(n)[i].key)) return;
  const ok = await write(async () => {
    if (hasParent(n)) {
      const i = list.indexOf(n);
      await api(n.parent + '/sub_issues/priority', 'PATCH', i > 0
        ? { sub_issue_id: n.id, after_id: list[i - 1].id } : { sub_issue_id: n.id, before_id: list[1].id });
      list.forEach((x, k) => { x.order = k; });
    } else {
      for (const [i, x] of list.entries())
        if (posOf(x) !== i + 1) await changeLabels(x, labels => [...labels.filter(l => !l.startsWith(POS)), POS + (i + 1)]);
    }
    toast('Reihenfolge gespeichert.');
  });
  if (!ok) refresh();
}
function step(n, dir) {
  const list = siblings(n), other = list[list.findIndex(x => x.key === n.key) + dir];
  if (other) reorder(n, other, dir > 0);
}

// Ziehen mit der Maus: am Rechner, auch mit Statusfilter, nicht in flachen Listen oder bei Suche
let dragKey = null;
const sortable = () => !['neu', 'fällig', '6'].includes(S.filter) && !S.q.trim();
function dropSpot(e, key) { // Zeile unter der Maus -> Ziel auf der Ebene des gezogenen Eintrags
  const moved = S.nodes.get(dragKey);
  if (!moved) return null;
  const peers = new Set(siblings(moved).map(x => x.key));
  let x = S.nodes.get(key), inside = false;
  while (x && !peers.has(x.key)) { x = hasParent(x) ? S.nodes.get(x.parent) : null; inside = true; }
  if (!x || x.key === moved.key) return null;
  const box = e.currentTarget.getBoundingClientRect();
  return { moved, target: x, after: inside || e.clientY > box.top + box.height / 2 };
}
const clearMarks = () => document.querySelectorAll('.before,.after').forEach(r => r.classList.remove('before', 'after'));
// Markiert wird bei einer Gruppe die ganze Karte, sonst die Zeile
const boxOf = row => row && (row.parentElement.dataset.group === row.dataset.key ? row.parentElement : row);
const rowOf = key => [...document.querySelectorAll('.line[data-key]')].find(r => r.dataset.key === key);
const frame = key => boxOf(rowOf(key))?.classList.add('moving');
const unframe = () => document.querySelectorAll('.moving').forEach(x => x.classList.remove('moving'));
const markSpot = spot => boxOf(rowOf(spot.target.key))?.classList.add(spot.after ? 'after' : 'before');
function dragging(row, n) {
  row.dataset.key = n.key;
  touchGrip(row, n);
  if (!wide()) return;
  row.draggable = true;
  row.addEventListener('dragstart', e => { dragKey = n.key; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', '#' + n.number); frame(n.key); });
  row.addEventListener('dragover', e => {
    const spot = dropSpot(e, n.key);
    clearMarks();
    if (!spot) return;
    e.preventDefault();
    markSpot(spot);
  });
  row.addEventListener('drop', e => {
    e.preventDefault();
    const spot = dropSpot(e, n.key);
    dragKey = null; clearMarks(); unframe();
    if (spot) reorder(spot.moved, spot.target, spot.after);
  });
  row.addEventListener('dragend', () => { dragKey = null; clearMarks(); unframe(); render(); });
}

// Mit dem Finger: Zeile an der Nummer greifen (nur dort scrollt die Seite nicht mit)
function touchGrip(row, n) {
  const grip = row.querySelector('.num');
  grip.classList.add('grip');
  let spot = null;
  const end = drop => {
    if (dragKey !== n.key) return;
    const s = spot;
    dragKey = null; spot = null; clearMarks(); unframe();
    if (drop && s) reorder(s.moved, s.target, s.after); else render();
  };
  grip.addEventListener('pointerdown', e => {
    if (e.pointerType === 'mouse') return;
    e.preventDefault(); grip.setPointerCapture(e.pointerId);
    dragKey = n.key; spot = null; frame(n.key);
  });
  grip.addEventListener('pointermove', e => {
    if (dragKey !== n.key) return;
    if (e.clientY < 70) scrollBy(0, -12); else if (e.clientY > innerHeight - 70) scrollBy(0, 12);
    const over = document.elementFromPoint(e.clientX, e.clientY)?.closest('.line[data-key]');
    spot = over ? dropSpot({ currentTarget: over, clientY: e.clientY }, over.dataset.key) : null;
    clearMarks();
    if (spot) markSpot(spot);
  });
  grip.addEventListener('pointerup', () => end(true));
  grip.addEventListener('pointercancel', () => end(false));
}

/* ---------- Ebenen (Zurück-Taste schließt) ---------- */
let sheetClose = null, skipPop = 0; // skipPop: selbst ausgelöstes Zurück ignorieren
function sheet(title, sub, ...content) {
  closeSheet(true);
  const shade = el('div', { class: 'shade', onclick: e => { if (e.target === shade) closeSheet(); } },
    el('div', { class: 'sheet col', role: 'dialog', 'aria-modal': 'true' },
      el('div', {}, sub && el('div', { class: 'muted' }, sub), el('h2', {}, title)), content));
  $('#layer').replaceChildren(shade);
  history[history.state?.layer === 'sheet' ? 'replaceState' : 'pushState']({ layer: 'sheet' }, '');
  sheetClose = () => { $('#layer').replaceChildren(); sheetClose = null; };
}
function closeSheet(keepHistory) {
  if (!sheetClose) return;
  sheetClose();
  if (!keepHistory && history.state?.layer === 'sheet') { skipPop++; history.back(); }
}
addEventListener('popstate', () => {
  if (skipPop) { skipPop--; return; }
  if (sheetClose) sheetClose();
  else if (S.selected) { S.selected = null; render(); }
});
addEventListener('keydown', e => { if (e.key === 'Escape') closeSheet(); });

function openDetail(key) {
  closeSheet(true);
  if (history.state?.layer === 'sheet') history.replaceState({ layer: 'detail' }, '');
  else if (!S.selected) history.pushState({ layer: 'detail' }, '');
  S.selected = key; S.last = key; render(); loadComments(key);
}
async function loadComments(key) {
  const n = S.nodes.get(key);
  if (!n) return;
  try {
    S.comments.set(key, await pages(n.key.replace(API, '') + '/comments'));
    if (S.selected === key) render();
  } catch (e) { toast(e.message); }
}

/* ---------- Dialoge ---------- */
function statusSheet(n) {
  const sub = below(n), group = sub.length > 0;
  const targets = idx => [n, ...sub].filter(t => idx === DONE ? t.state === 'open' : statusOf(t) !== idx);
  const pick = idx => {
    const list = targets(idx);
    if (!list.length) return closeSheet();
    if (!group) { closeSheet(); setStatus(list, idx); return; }
    const label = idx === DONE ? 'Erledigt' : STATUS[idx][1];
    sheet(`${label} für alle?`, n.title,
      el('p', {}, `${list.length} Einträge dieser Gruppe werden auf „${label}“ gesetzt.`),
      el('div', { class: 'row' },
        el('button', { class: 'grow', onclick: () => closeSheet() }, 'Abbrechen'),
        el('button', { class: 'grow primary', onclick: () => { closeSheet(); setStatus(list, idx); } }, 'Für alle setzen')),
      el('button', { onclick: () => { closeSheet(); setStatus([n], idx); } }, 'Nur die Hauptaufgabe'));
  };
  sheet(n.title, `#${n.number}` + (group ? ` · ${sub.length} offene Einträge darunter` : ''),
    el('div', {},
      [...STATUS, ['', 'Erledigt', '#2c7a3f']].map((s, i) => {
        const dot = el('span', { class: 'dot' }); dot.style.background = s[2];
        return el('button', { class: 'opt', onclick: () => pick(i) }, dot, s[1], statusOf(n) === i ? ' ✓' : '');
      })),
    el('button', { onclick: () => openDetail(n.key) }, 'Details öffnen'));
}

const field = (label, control) => el('label', { class: 'col', style: null }, el('span', { class: 'muted' }, label), control);
const parentChoices = (repo, exclude) => [...S.nodes.values()]
  .filter(x => x.repo === repo && x.state === 'open' && !exclude.has(x.key))
  .sort((a, b) => (children(b.key).length || isGroup(b) ? 1 : 0) - (children(a.key).length || isGroup(a) ? 1 : 0) || a.number - b.number);
const fillParents = (select, repo, chosen, exclude = new Set()) => select.replaceChildren(
  el('option', { value: '' }, '– keine (oberste Ebene) –'),
  ...parentChoices(repo, exclude).map(x => el('option', { value: x.key, selected: x.key === chosen }, `#${x.number} ${x.title}`)));

function newSheet(parentKey = '') {
  const p = S.nodes.get(parentKey);
  const repo = el('select', {}, S.repos.map(r => el('option', { value: r, selected: r === (p?.repo || S.repo) }, shortRepo(r))));
  const parent = el('select', {});
  const title = el('input', { maxlength: 250, placeholder: 'Was ist zu tun?' });
  const body = el('textarea', {});
  const group = el('input', { type: 'checkbox' });
  fillParents(parent, repo.value, parentKey);
  repo.addEventListener('change', () => fillParents(parent, repo.value, ''));
  const save = el('button', { class: 'primary', onclick: async () => {
    if (!title.value.trim()) return title.focus();
    save.disabled = true;
    const data = { repo: repo.value, parent: parent.value, title: title.value.trim(), body: body.value, group: group.checked };
    const before = S.nodes.size;
    const ok = await createIssue(data);
    if (ok || S.nodes.size > before) closeSheet(); else save.disabled = false;
  } }, 'Anlegen');
  sheet('Neue Aufgabe', '', field('Titel', title), field('Beschreibung', body), field('Repository', repo),
    field('Unter Hauptaufgabe', parent), el('label', { class: 'row' }, group, 'Als Hauptaufgabe (Gruppe) anlegen'), save);
  title.focus();
}

function moveSheet(n) {
  const parent = el('select', {});
  fillParents(parent, n.repo, n.parent, new Set([n.key, ...below(n).map(x => x.key)]));
  sheet('Verschieben', `#${n.number} ${n.title}`, field('Unter Hauptaufgabe', parent),
    el('button', { class: 'primary', onclick: () => { const to = parent.value; closeSheet(); if (to !== n.parent) move(n, to); } }, 'Übernehmen'));
}

function editSheet(n) {
  const title = el('input', { value: n.title, maxlength: 250 });
  const body = el('textarea', { value: n.body, rows: 10 });
  const due = el('input', { type: 'date', value: dueOf(n) });
  const others = n.labels.filter(l => l !== GROUP && l !== AI && !l.startsWith(DUE) && !l.startsWith(POS) && !STATUS.some(s => s[0] === l));
  const tags = el('input', { value: others.join(', ') });
  const ai = el('input', { type: 'checkbox', checked: n.labels.includes(AI) });
  const mine = el('input', { type: 'checkbox', checked: n.assignees.includes(S.me) });
  const save = el('button', { class: 'primary', onclick: async () => {
    if (!title.value.trim()) return title.focus();
    save.disabled = true;
    const ok = await write(async () => {
      const fresh = toNode(await api(n.key), n.repo);
      const change = {};
      if (title.value.trim() !== n.title) change.title = title.value.trim();
      if (body.value.replace(/\r/g, '') !== n.body.replace(/\r/g, '')) {
        if (fresh.body !== n.body) throw new Error('Die Beschreibung wurde inzwischen woanders geändert. Bitte neu öffnen.');
        change.body = body.value;
      }
      const keep = fresh.labels.filter(l => l === GROUP || l.startsWith(POS) || STATUS.some(s => s[0] === l));
      const extra = tags.value.split(',').map(t => t.trim()).filter(Boolean);
      change.labels = [...new Set([...keep, ...extra, ...(ai.checked ? [AI] : []), ...(due.value ? [DUE + due.value] : [])])];
      if (mine.checked !== fresh.assignees.includes(S.me))
        change.assignees = mine.checked ? [...fresh.assignees, S.me] : fresh.assignees.filter(a => a !== S.me);
      await patch(n, change);
      toast('Gespeichert.');
    });
    if (ok) closeSheet(); else save.disabled = false;
  } }, 'Speichern');
  sheet('Bearbeiten', `#${n.number}`, field('Titel', title), field('Beschreibung', body), field('Fällig am', due),
    field('Weitere Labels (mit Komma getrennt)', tags),
    el('label', { class: 'row' }, mine, 'Mir zugewiesen'), el('label', { class: 'row' }, ai, 'Für KI-Agent vorgemerkt'), save);
}

/* ---------- Ansicht ---------- */
function statusButton(n) {
  const i = statusOf(n);
  const name = i === DONE ? 'Erledigt' : i >= 0 ? STATUS[i][1] : isGroup(n) ? 'Status' : 'Ohne Status';
  return el('button', { class: 'status ' + (i >= 0 ? 's' + i : 'sn'), 'aria-label': `Status von #${n.number}: ${name}`, onclick: () => statusSheet(n) }, name + ' ▾');
}

function tagLine(n) {
  const due = dueOf(n), today = new Date().toLocaleDateString('sv'), parts = [];
  if (due) parts.push(el('span', { class: due < today && n.state === 'open' ? 'late' : '' }, 'fällig ' + due.split('-').reverse().join('.')));
  if (n.labels.includes(AI)) parts.push(' für KI ');
  if (n.comments) parts.push(` ${n.comments} Notiz${n.comments > 1 ? 'en' : ''}`);
  return parts.length ? el('span', { class: 'tags' }, parts.flatMap((p, i) => i ? [' · ', p] : [p])) : null;
}

function line(n, depth, kids, expanded, extra, count = kids) {
  const row = el('div', { class: 'line' + (kids || isGroup(n) ? ' parent' : '') + (n.state === 'closed' && S.filter !== '6' ? ' done' : '') + ((S.selected || S.last) === n.key ? ' sel' : '') },
    kids ? el('button', { class: 'twisty', 'aria-expanded': String(expanded), 'aria-label': (expanded ? 'Zuklappen' : 'Aufklappen') + ` #${n.number}`, onclick: () => toggle(n.key) }, expanded ? '▾' : '▸')
      : el('span', { class: 'twisty' }),
    el('span', { class: 'num' }, '#' + n.number),
    el('div', { class: 'title', role: 'button', tabindex: 0, onclick: () => openDetail(n.key),
      onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(n.key); } } }, n.title, extra && el('span', { class: 'tags' }, extra), tagLine(n)),
    count && !expanded ? el('span', { class: 'muted' }, String(count)) : null,
    statusButton(n));
  row.style.paddingLeft = 6 + depth * 18 + 'px';
  if (sortable() && n.state === 'open' && !extra && S.nodes.has(n.key)) dragging(row, n);
  return row;
}

function toggle(key) {
  S.open.has(key) ? S.open.delete(key) : S.open.add(key);
  render();
}

const FILTERS = [['alle', 'Alle'], ['1', 'In Arbeit'], ['3', 'Prüfung'], ['4', 'Wartet'], ['0', 'Offen'], ['2', 'Ausgearbeitet'],
  ['5', 'Zurückgestellt'], ['ki', 'Für KI'], ['fällig', 'Fällig'], ['neu', 'Zuletzt geändert'], ['6', 'Erledigt']];

function matches(n) {
  const q = S.q.trim().toLowerCase();
  if (q) {
    if (/^#\d+$/.test(q) ? '#' + n.number !== q : !(`#${n.number} ${n.title} ${n.body}`.toLowerCase().includes(q))) return false;
  }
  const f = S.filter;
  if (f === 'alle' || f === 'neu') return true;
  if (f === 'ki') return n.labels.includes(AI);
  if (f === 'fällig') return !!dueOf(n);
  return statusOf(n) === Number(f);
}

function listView() {
  const pool = [...S.nodes.values()].filter(n => (!S.repo || n.repo === S.repo) && (S.filter === 'alle' || n.state === (S.filter === '6' ? 'closed' : 'open')));
  if (['neu', 'fällig', '6'].includes(S.filter)) { // flache Listen
    const list = pool.filter(matches).sort((a, b) => S.filter === 'fällig' ? dueOf(a).localeCompare(dueOf(b)) : b.updated.localeCompare(a.updated)).slice(0, 60);
    return list.length ? el('div', { class: 'card' }, list.map(n => line(n, 0, 0, false, shortRepo(n.repo)))) : el('div', { class: 'empty' }, 'Nichts gefunden.');
  }
  const narrowed = S.filter !== 'alle' || S.q.trim();
  const show = new Set();
  if (narrowed) pool.filter(matches).forEach(n => {
    for (let x = n; x && !show.has(x.key); x = treeParent(x)) show.add(x.key);
  });
  const visible = n => !narrowed || show.has(n.key);
  const kidsOf = n => S.filter === 'alle' ? treeChildren(n) : children(n.key);
  const rows = (n, depth, seen) => {
    if (seen.has(n.key)) return [];
    seen.add(n.key);
    const kids = kidsOf(n).filter(visible);
    const expanded = kids.length > 0 && S.open.has(n.key);
    return [line(n, depth, kids.length, expanded, null, kids.filter(k => k.state === 'open').length), ...(expanded ? kids.flatMap(k => rows(k, depth + 1, seen)) : [])];
  };
  const out = [];
  for (const repo of S.repos.filter(r => !S.repo || r === S.repo)) {
    const roots = pool.filter(n => n.repo === repo && visible(n) && !treeParent(n))
      .sort((a, b) => (a.state === 'closed') - (b.state === 'closed') || isBig(b) - isBig(a) || byPos(a, b));
    if (!roots.length) continue;
    out.push(el('div', { class: 'repo muted' }, shortRepo(repo)));
    const loose = [], doneCards = []; // erledigte Gruppen ganz unten
    for (const n of roots) {
      if (isBig(n) || (n.state === 'closed' && kidsOf(n).length)) (n.state === 'open' ? out : doneCards).push(el('div', { class: 'card', 'data-group': n.key }, rows(n, 0, new Set())));
      else loose.push(...rows(n, 0, new Set()));
    }
    if (loose.length) out.push(el('div', { class: 'card' }, loose));
    out.push(...doneCards);
  }
  return out.length ? out : el('div', { class: 'empty' }, S.loading ? 'Lädt …' : 'Nichts gefunden.');
}

function detailView(n) {
  const parent = S.nodes.get(n.parent), comments = S.comments.get(n.key);
  const note = el('textarea', { id: 'note', placeholder: 'Neue Notiz', 'aria-label': 'Neue Notiz', value: store.get('draft.' + n.key, '') });
  note.style.minHeight = '70px';
  note.addEventListener('input', () => store.set('draft.' + n.key, note.value));
  const send = el('button', { class: 'primary', onclick: async () => {
    const text = note.value.trim();
    if (!text) return note.focus();
    send.disabled = true;
    const ok = await write(async () => {
      const c = await api(n.key + '/comments', 'POST', { body: text });
      S.comments.set(n.key, [...(S.comments.get(n.key) || []), c]);
      n.comments++; store.set('draft.' + n.key, ''); note.value = '';
      toast('Notiz gespeichert.');
    });
    if (!ok) send.disabled = false;
  } }, 'Notiz speichern');
  send.disabled = !comments; // erst senden, wenn die vorhandenen Notizen geladen sind
  return el('div', { class: 'detail' }, el('div', { class: 'detail-inner col' },
    el('div', { class: 'row' },
      el('button', { class: 'plain', 'aria-label': 'Schließen', onclick: () => history.back() }, '←'),
      el('span', { class: 'muted grow' }, shortRepo(n.repo) + (parent ? ` · #${parent.number} ${parent.title}` : ''))),
    el('h2', {}, `#${n.number} ${n.title}`),
    el('div', { class: 'row wrap' }, statusButton(n), tagLine(n)),
    el('span', { class: 'muted' }, 'Beschreibung'),
    el('div', { class: 'box' }, n.body ? linked(n.body) : 'Keine Beschreibung.'),
    children(n.key).length ? [el('span', { class: 'muted' }, 'Unteraufgaben'), el('div', { class: 'card' }, children(n.key).map(c => line(c, 0, 0, false)))] : null,
    el('span', { class: 'muted' }, 'Notizen'),
    !comments ? el('div', { class: 'muted' }, 'Lädt …') : comments.map(c =>
      el('div', { class: 'box' }, el('div', { class: 'muted' }, `${new Date(c.created_at).toLocaleDateString('de-DE')} · ${c.user.login}`), linked(c.body || ''))),
    note, send,
    el('div', { class: 'row wrap' },
      el('button', { class: 'grow', onclick: () => editSheet(n) }, 'Bearbeiten'),
      el('button', { class: 'grow', onclick: () => moveSheet(n) }, 'Verschieben'),
      el('button', { class: 'grow', onclick: () => newSheet(n.key) }, '+ Unteraufgabe')),
    n.state === 'open' && siblings(n).length > 1 ? el('div', { class: 'row' },
      el('button', { class: 'grow', onclick: () => step(n, -1) }, '↑ Nach oben'),
      el('button', { class: 'grow', onclick: () => step(n, 1) }, '↓ Nach unten')) : null,
    el('a', { href: n.html, target: '_blank', rel: 'noopener noreferrer' }, 'In GitHub öffnen')));
}

const expandAll = () => S.nodes.forEach(x => treeChildren(x).length && S.open.add(x.key));
function setFilter(f) { S.filter = f; S.open.clear(); render(); if (f === '6') refresh(); }

function mainView() {
  const open = [...S.nodes.values()].filter(n => n.state === 'open' && !isGroup(n)).length;
  const stamp = S.loading ? 'lädt …' : S.stamp ? 'Stand ' + new Date(S.stamp).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' }) : '';
  const search = el('input', { id: 'q', type: 'search', placeholder: 'Suchen oder #Nummer', 'aria-label': 'Suchen', value: S.q });
  search.addEventListener('input', () => { S.q = search.value; S.open.clear(); if (S.q.trim()) expandAll(); $('#list').replaceChildren(...[listView()].flat()); });
  const n = S.nodes.get(S.selected);
  const filterBar = el('div', { class: 'filters' }, FILTERS.map(([v, t]) => el('button', { class: S.filter === v ? 'on' : '', onclick: () => setFilter(v) }, t)));
  const repoBar = el('div', { class: 'filters' }, [['', 'Alle Repos'], ...S.repos.map(r => [r, shortRepo(r)])].map(([v, t]) =>
    el('button', { class: S.repo === v ? 'on' : '', onclick: () => { S.repo = v; S.open.clear(); render(); } }, t)));
  const head = el('div', { class: 'side' },
    el('div', { class: 'row' }, el('h1', { class: 'grow' }, 'Aufgaben'),
      el('button', { class: 'plain', 'aria-label': 'Einstellungen', onclick: settingsSheet }, '⚙')),
    el('div', { class: 'muted' }, `${open} offen · ${stamp}`), filterBar, repoBar);
  const main = el('div', { class: 'main' },
    search,
    S.error && el('p', { class: 'box' }, S.error + (S.nodes.size ? ' Angezeigt wird der letzte Stand.' : '')),
    el('div', { class: 'row' },
      el('button', { class: 'plain muted', onclick: () => { expandAll(); render(); } }, 'Alle aufklappen'),
      el('button', { class: 'plain muted', onclick: () => { S.open.clear(); render(); } }, 'Alle zuklappen')),
    el('div', { id: 'list' }, listView()));
  const pane = n ? (wide() ? el('div', { class: 'pane' }, detailView(n)) : detailView(n))
    : wide() ? el('div', { class: 'pane muted' }, 'Aufgabe antippen, um Beschreibung und Notizen zu sehen.') : null;
  return el('div', { class: 'shell' + (wide() ? ' three' : '') }, head, wide() && splitter('l'), main, wide() && splitter('r'), pane,
    el('button', { class: 'primary fab', 'aria-label': 'Neue Aufgabe', onclick: () => newSheet() }, '+'));
}

/* ---------- Spaltenbreiten am Rechner ---------- */
const COLS = { l: { def: 240, min: 180, max: 420 }, r: { def: 420, min: 300, max: 1100 } };
const widths = { l: store.get('wl', COLS.l.def), r: store.get('wr', COLS.r.def) };
function applyWidths() { // die mittlere Spalte behält mindestens 320px
  const c = COLS, l = Math.max(c.l.min, Math.min(widths.l, c.l.max, innerWidth - 320 - c.r.min - 12));
  const r = Math.max(c.r.min, Math.min(widths.r, c.r.max, innerWidth - 320 - l - 12));
  document.documentElement.style.setProperty('--l', l + 'px');
  document.documentElement.style.setProperty('--r', r + 'px');
  return { l, r };
}
function setWidth(side, px) {
  widths[side] = Math.max(COLS[side].min, Math.min(COLS[side].max, Math.round(px)));
  widths[side] = applyWidths()[side];
  store.set('w' + side, widths[side]);
}
function splitter(side) {
  const bar = el('div', { class: 'split', role: 'separator', tabindex: 0, 'aria-orientation': 'vertical',
    'aria-label': side === 'l' ? 'Breite der linken Spalte' : 'Breite der rechten Spalte', title: 'Ziehen zum Verbreitern, Doppelklick setzt zurück' });
  bar.addEventListener('pointerdown', e => { e.preventDefault(); bar.setPointerCapture(e.pointerId); });
  bar.addEventListener('pointermove', e => {
    if (bar.hasPointerCapture(e.pointerId)) setWidth(side, side === 'l' ? e.clientX : innerWidth - e.clientX);
  });
  bar.addEventListener('dblclick', () => setWidth(side, COLS[side].def));
  bar.addEventListener('keydown', e => {
    const step = { ArrowLeft: -20, ArrowRight: 20 }[e.key];
    if (step) { e.preventDefault(); setWidth(side, applyWidths()[side] + (side === 'l' ? step : -step)); }
  });
  return bar;
}
addEventListener('resize', applyWidths);
applyWidths();

/* ---------- Anmeldung und Einstellungen ---------- */
function loginView() {
  const input = el('input', { type: 'password', autocomplete: 'off', placeholder: 'github_pat_…', 'aria-label': 'Zugangsschlüssel' });
  const msg = el('p', { role: 'alert' });
  const go = el('button', { class: 'primary', onclick: async () => {
    S.token = input.value.trim();
    if (!S.token) return input.focus();
    go.disabled = true; msg.textContent = 'Prüfe …';
    try {
      S.me = (await api('/user')).login;
      store.set('token', S.token); store.set('me', S.me);
      await chooseRepos();
    } catch (e) { S.token = ''; msg.textContent = e.message; go.disabled = false; }
  } }, 'Verbinden');
  return el('div', { class: 'shell' }, el('div', { class: 'main col' },
    el('h1', {}, 'Aufgaben'),
    el('p', {}, 'Gib deinen GitHub-Zugangsschlüssel ein. Er bleibt in diesem Browser und geht nur an GitHub.'),
    input, go, msg,
    el('p', {}, el('a', { href: 'https://github.com/settings/personal-access-tokens/new', target: '_blank', rel: 'noopener noreferrer' }, 'Schlüssel bei GitHub erstellen')),
    el('p', { class: 'muted' }, 'Repository access: nur deine Aufgaben-Repos auswählen. Permissions: Issues auf „Read and write“, sonst nichts.')));
}

async function chooseRepos() {
  const all = (await pages('/user/repos?sort=full_name')).filter(r => r.has_issues && !r.archived);
  const boxes = all.map(r => ({ name: r.full_name, box: el('input', { type: 'checkbox', checked: S.repos.length ? S.repos.includes(r.full_name) : r.private }) }));
  render();
  sheet('Welche Repositories?', '', boxes.map(b => el('label', { class: 'row' }, b.box, b.name)),
    el('button', { class: 'primary', onclick: () => {
      const picked = boxes.filter(b => b.box.checked).map(b => b.name);
      if (!picked.length) return toast('Bitte mindestens eines auswählen.');
      S.repos = picked; store.set('repos', picked); S.repo = ''; S.gen++;
      closeSheet(); render(); refresh();
    } }, 'Übernehmen'));
}

function settingsSheet() {
  sheet('Einstellungen', 'Angemeldet als ' + S.me,
    el('button', { onclick: () => { closeSheet(); refresh(); } }, 'Jetzt neu laden'),
    el('button', { onclick: () => chooseRepos().catch(e => toast(e.message)) }, 'Repositories auswählen'),
    el('button', { onclick: () => {
      if (!confirm('Schlüssel und Zwischenspeicher auf diesem Gerät löschen?')) return;
      store.clear(); location.reload();
    } }, 'Abmelden'));
}

function remember() {
  store.set('filter', S.filter); store.set('repo', S.repo);
  store.set('sel', S.selected); store.set('last', S.last);
}
let scrollTimer;
addEventListener('scroll', e => { // Position der Liste merken
  if (e.target !== document && !e.target.classList?.contains('main')) return;
  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(() => store.set('scroll', wide() ? $('.main')?.scrollTop || 0 : scrollY), 200);
}, true);
function resume() { // dort weitermachen, wo zuletzt aufgehört wurde
  if (!S.token || !S.me) return;
  if (S.repo && !S.repos.includes(S.repo)) S.repo = '';
  const sel = store.get('sel', null), y = store.get('scroll', 0);
  for (let x = S.nodes.get(S.last), i = 0; x && i < 20; x = S.nodes.get(x.parent), i++) if (x.parent) S.open.add(x.parent);
  if (S.nodes.has(sel)) {
    if (history.state?.layer !== 'detail') history.pushState({ layer: 'detail' }, '');
    S.selected = sel; loadComments(sel);
  }
  render();
  if (wide()) { if ($('.main')) $('.main').scrollTop = y; } else scrollTo(0, y);
}

function render() {
  if (dragKey) return; // während des Ziehens nichts neu zeichnen
  const side = $('.main')?.scrollTop, y = scrollY, focused = document.activeElement?.id, caret = focused && document.activeElement.selectionStart; // Tippen nicht unterbrechen
  const det = $('.detail')?.scrollTop;
  $('#app').replaceChildren(S.token && S.me ? mainView() : loginView());
  if (side !== undefined && $('.main')) $('.main').scrollTop = side;
  if (det !== undefined && $('.detail')) $('.detail').scrollTop = det;
  scrollTo(0, y);
  if (focused === 'q' || focused === 'note') {
    const box = document.getElementById(focused);
    box?.focus();
    if (box && focused === 'note' && typeof caret === 'number') box.setSelectionRange(caret, caret);
  }
  if (S.token && S.me) remember();
}

addEventListener('online', refresh);
document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - S.stamp > 30000) refresh(); });
setInterval(() => { if (!document.hidden && !sheetClose && !S.selected && document.activeElement?.tagName !== 'INPUT') refresh(); }, 120000);
matchMedia('(min-width:900px)').addEventListener('change', render);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
resume();
if (!S.token || !S.me) render();
refresh();
