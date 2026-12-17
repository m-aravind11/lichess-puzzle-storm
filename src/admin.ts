import './style.css';
import './admin.css';

type Phase = 'waiting' | 'countdown' | 'live' | 'over';

interface Storm {
  code: string;
  name: string;
  url: string;
  phase: Phase;
  startsAt: number | null;
  durationSec: number;
  joinWindowSec: number;
  players: number;
  now: number;
}

interface Standing {
  id: string;
  name: string;
  solved: number;
  mistakes: number;
  skipped: number;
  bestRating: number;
  state: 'joined' | 'playing' | 'done';
}

const STORAGE_KEY = 'storm:admin-secret';
const LIST_POLL_MS = 5000;
const BOARD_POLL_MS = 2000;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const ui = {
  barActions: $('bar-actions'),
  unlock: $<HTMLFormElement>('unlock'),
  secret: $<HTMLInputElement>('secret'),
  app: $('app'),
  create: $<HTMLFormElement>('create'),
  storms: $('storms'),
  noStorms: $('no-storms'),
  detail: $('detail'),
  detailName: $('detail-name'),
  detailStatus: $('detail-status'),
  open: $<HTMLAnchorElement>('open'),
  startGroup: $('start-group'),
  countdown: $<HTMLInputElement>('countdown'),
  players: $('players'),
  noPlayers: $('no-players'),
  toast: $('toast'),
};

let secret = sessionStorage.getItem(STORAGE_KEY);
let storms: Storm[] = [];
let selected: string | null = new URLSearchParams(location.search).get('storm');
let offset = 0;
let listTimer: ReturnType<typeof setTimeout> | undefined;
let boardTimer: ReturnType<typeof setTimeout> | undefined;

const serverNow = () => Date.now() + offset;
const current = () => storms.find((s) => s.code === selected);

let toastTimer: ReturnType<typeof setTimeout> | undefined;
function toast(message: string, isError = false) {
  ui.toast.textContent = message;
  ui.toast.classList.toggle('error', isError);
  ui.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (ui.toast.hidden = true), isError ? 5000 : 2200);
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: (Node | string)[]) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { authorization: `Bearer ${secret}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (res.status === 401) {
    lock();
    throw new Error('Wrong admin secret');
  }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.message ?? `Request failed (${res.status})`);
  return data as T;
}

async function run(action: () => Promise<unknown>, done?: string) {
  try {
    await action();
    if (done) toast(done);
  } catch (e) {
    toast(e instanceof Error ? e.message : String(e), true);
  }
}

function lock() {
  secret = null;
  sessionStorage.removeItem(STORAGE_KEY);
  clearTimeout(listTimer);
  clearTimeout(boardTimer);
  ui.app.hidden = true;
  ui.barActions.hidden = true;
  ui.unlock.hidden = false;
  ui.secret.value = '';
  ui.secret.focus();
}

function clockText(ms: number) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(s % 60).padStart(2, '0')}`;
}

function statusText(s: Storm) {
  const t = serverNow();
  if (s.startsAt === null) return 'Waiting for you to start';
  if (t < s.startsAt) {
    const at = new Date(s.startsAt).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
    return `Starts in ${clockText(s.startsAt - t)} (${at})`;
  }
  const end = s.startsAt + (s.joinWindowSec + s.durationSec) * 1000;
  if (t < end) {
    const joinLeft = s.startsAt + s.joinWindowSec * 1000 - t;
    return joinLeft > 0 ? `Live · joining closes in ${clockText(joinLeft)}` : `Live · ends in ${clockText(end - t)}`;
  }
  return `Over · ${new Date(s.startsAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`;
}

function parseClock(text: string) {
  const [m, s = '0'] = text.trim().split(':');
  return Number(m) * 60 + Number(s);
}

const canStart = (s: Storm) => s.startsAt === null || serverNow() < s.startsAt;

function renderList() {
  ui.noStorms.hidden = storms.length > 0;
  ui.storms.replaceChildren(
    ...storms.map((s) => {
      const tr = el(
        'tr',
        { className: s.code === selected ? 'selected' : '' },
        el('td', {}, el('strong', { textContent: s.name }), el('span', { className: 'code', textContent: ` /s/${s.code} · ${clockText(s.durationSec * 1000)}` })),
        el('td', { className: `phase-${s.phase}`, textContent: statusText(s) }),
        el('td', { className: 'num', textContent: String(s.players) }),
        el('td', { className: 'num' }, el('button', { type: 'button', textContent: 'Manage' })),
      );
      tr.addEventListener('click', () => select(s.code));
      return tr;
    }),
  );
}

function renderDetail() {
  const s = current();
  ui.detail.hidden = !s;
  if (!s) return;
  ui.detailName.textContent = s.name;
  ui.detailStatus.textContent = statusText(s);
  ui.open.href = s.url;
  ui.startGroup.hidden = !canStart(s);
}

async function loadList() {
  clearTimeout(listTimer);
  try {
    storms = await api<Storm[]>('GET', '/admin/storms');
    if (storms.length) offset = storms[0].now - Date.now();
    if (selected && !current()) select(null);
    renderList();
    renderDetail();
  } catch (e) {
    if (secret) toast(e instanceof Error ? e.message : String(e), true);
  }
  if (secret) listTimer = setTimeout(loadList, LIST_POLL_MS);
}

let etag: string | null = null;
async function loadBoard() {
  clearTimeout(boardTimer);
  const code = selected;
  if (!code) return;
  try {
    const res = await fetch(`/api/storms/${code}/leaderboard`, { headers: etag ? { 'if-none-match': etag } : {} });
    if (res.ok && code === selected) {
      etag = res.headers.get('etag');
      renderPlayers(code, (await res.json()).players);
    }
  } catch {}
  if (code === selected) boardTimer = setTimeout(loadBoard, BOARD_POLL_MS);
}

function renderPlayers(code: string, players: Standing[]) {
  ui.noPlayers.hidden = players.length > 0;
  ui.players.replaceChildren(
    ...players.map((p, i) => {
      const rename = el('button', { type: 'button', textContent: 'Rename' });
      rename.addEventListener('click', () => {
        const name = prompt(`Rename ${p.name} to`, p.name);
        if (name && name !== p.name)
          run(async () => {
            await api('PUT', `/admin/storms/${code}/players/${p.id}`, { name });
            refreshBoard();
          }, 'Renamed');
      });
      const remove = el('button', { type: 'button', className: 'danger', textContent: 'Remove' });
      remove.addEventListener('click', () => {
        if (confirm(`Remove ${p.name} and their score from this storm?`))
          run(async () => {
            await api('DELETE', `/admin/storms/${code}/players/${p.id}`);
            refreshBoard();
            loadList();
          }, 'Removed');
      });
      const started = p.state !== 'joined';
      return el(
        'tr',
        {},
        el('td', { className: 'num', textContent: String(i + 1) }),
        el('td', { textContent: p.name }),
        el('td', { className: 'num strong', textContent: started ? String(p.solved) : '–' }),
        el('td', { className: 'num', textContent: started ? String(p.mistakes) : '–' }),
        el('td', { className: 'num', textContent: started ? String(p.skipped) : '–' }),
        el('td', { className: 'num', textContent: p.bestRating ? String(p.bestRating) : '–' }),
        el('td', { className: `state-${p.state}`, textContent: { joined: 'Joined', playing: 'Playing', done: 'Done' }[p.state] }),
        el('td', { className: 'num row-actions' }, rename, remove),
      );
    }),
  );
}

function refreshBoard() {
  etag = null;
  loadBoard();
}

function select(code: string | null) {
  selected = code;
  const url = new URL(location.href);
  if (code) url.searchParams.set('storm', code);
  else url.searchParams.delete('storm');
  history.replaceState(null, '', url);
  ui.players.replaceChildren();
  ui.noPlayers.hidden = true;
  renderList();
  renderDetail();
  refreshBoard();
  if (code) ui.detail.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function unlocked() {
  ui.unlock.hidden = true;
  ui.app.hidden = false;
  ui.barActions.hidden = false;
  loadList();
  if (selected) refreshBoard();
}

ui.unlock.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  secret = ui.secret.value;
  try {
    await api('GET', '/admin/storms');
    sessionStorage.setItem(STORAGE_KEY, secret);
    unlocked();
  } catch (e) {
    toast(e instanceof Error ? e.message : String(e), true);
  }
});

$('lock').addEventListener('click', lock);

$('migrate').addEventListener('click', () =>
  run(async () => {
    const { applied } = await api<{ applied: string[] }>('POST', '/admin/migrations:run');
    toast(applied.length ? `Applied ${applied.join(', ')}` : 'Already up to date');
  }),
);

const form = ui.create;
const startsAtInput = form.elements.namedItem('startsAt') as HTMLInputElement;
form.addEventListener('change', () => {
  startsAtInput.disabled = (form.elements.namedItem('mode') as RadioNodeList).value !== 'scheduled';
  startsAtInput.required = !startsAtInput.disabled;
});

form.addEventListener('submit', (ev) => {
  ev.preventDefault();
  const data = new FormData(form);
  const num = (k: string) => Number(data.get(k));
  const body: Record<string, unknown> = {
    count: num('count'),
    minRating: num('minRating'),
    maxRating: num('maxRating'),
    durationSec: parseClock(String(data.get('clock'))),
    joinWindowSec: num('joinWindowSec'),
  };
  const name = String(data.get('name') ?? '').trim();
  if (name) body.name = name;
  if (data.get('mode') === 'scheduled') body.startsAt = new Date(String(data.get('startsAt'))).toISOString();
  run(async () => {
    const storm = await api<Storm>('POST', '/admin/storms', body);
    await loadList();
    select(storm.code);
    const copied = await navigator.clipboard?.writeText(storm.url).then(() => true, () => false);
    toast(copied ? 'Storm created, link copied' : 'Storm created');
  });
});

$('copy').addEventListener('click', () => {
  const s = current();
  if (s) run(() => navigator.clipboard.writeText(s.url), 'Link copied');
});

$('start').addEventListener('click', () => {
  const s = current();
  if (!s) return;
  run(async () => {
    await api('POST', `/admin/storms/${s.code}:start`, { countdownSec: Number(ui.countdown.value) || 0 });
    await loadList();
  }, 'Started');
});

$('delete').addEventListener('click', () => {
  const s = current();
  if (!s || !confirm(`Delete “${s.name}” and all its scores? This cannot be undone.`)) return;
  run(async () => {
    await api('DELETE', `/admin/storms/${s.code}`);
    select(null);
    await loadList();
  }, 'Deleted');
});

setInterval(() => {
  if (!storms.length) return;
  for (const [i, s] of storms.entries()) {
    const cell = ui.storms.children[i]?.children[1];
    if (cell) cell.textContent = statusText(s);
  }
  renderDetail();
}, 1000);

if (secret) unlocked();
else lock();
