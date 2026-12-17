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
  joinable: boolean;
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
  unlockView: $('unlock-view'),
  unlock: $<HTMLFormElement>('unlock'),
  secret: $<HTMLInputElement>('secret'),
  app: $('app'),
  listView: $('list-view'),
  storms: $('storms'),
  stormsLoading: $('storms-loading'),
  noStorms: $('no-storms'),
  detailView: $('detail-view'),
  detailName: $('detail-name'),
  detailPill: $('detail-pill'),
  detailMeta: $('detail-meta'),
  startGroup: $('start-group'),
  countdown: $<HTMLSelectElement>('countdown'),
  start: $<HTMLButtonElement>('start'),
  shareUrl: $<HTMLInputElement>('share-url'),
  postSlack: $<HTMLButtonElement>('post-slack'),
  open: $<HTMLAnchorElement>('open'),
  players: $('players'),
  playerCount: $('player-count'),
  noPlayers: $('no-players'),
  dialog: $<HTMLDialogElement>('create-dialog'),
  create: $<HTMLFormElement>('create'),
  createSubmit: $<HTMLButtonElement>('create-submit'),
  toast: $('toast'),
};

let secret = sessionStorage.getItem(STORAGE_KEY);
let storms: Storm[] | null = null;
let selected: string | null = new URLSearchParams(location.search).get('storm');
let offset = 0;
let listTimer: ReturnType<typeof setTimeout> | undefined;
let boardTimer: ReturnType<typeof setTimeout> | undefined;

const serverNow = () => Date.now() + offset;
const current = () => storms?.find((s) => s.code === selected);
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

let toastTimer: ReturnType<typeof setTimeout> | undefined;
function toast(message: string, isError = false) {
  ui.toast.textContent = message;
  ui.toast.classList.toggle('error', isError);
  ui.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (ui.toast.hidden = true), isError ? 5000 : 2200);
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: (Node | string)[]
) {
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

/** Disables the button with a spinner until the action settles, so it can't fire twice. */
async function busy(button: HTMLButtonElement, label: string, action: () => Promise<unknown>) {
  if (button.disabled) return;
  const original = button.textContent;
  button.disabled = true;
  button.replaceChildren(el('span', { className: 'spinner' }), label);
  try {
    await action();
  } catch (e) {
    toast(errorText(e), true);
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

function lock() {
  secret = null;
  sessionStorage.removeItem(STORAGE_KEY);
  clearTimeout(listTimer);
  clearTimeout(boardTimer);
  ui.app.hidden = true;
  ui.unlockView.hidden = false;
  ui.secret.value = '';
  ui.secret.focus();
}

function clockText(ms: number) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(s % 60).padStart(2, '0')}`;
}

const durationText = (sec: number) => (sec % 60 ? clockText(sec * 1000) : `${sec / 60} min`);

function livePhase(s: Storm): Phase {
  const t = serverNow();
  if (s.startsAt === null) return 'waiting';
  if (t < s.startsAt) return 'countdown';
  return s.phase === 'over' ? 'over' : 'live';
}

function pillText(s: Storm) {
  switch (livePhase(s)) {
    case 'waiting':
      return 'Not started';
    case 'countdown':
      return `Starts in ${clockText(s.startsAt! - serverNow())}`;
    case 'live':
      return 'Live';
    case 'over':
      return 'Finished';
  }
}

function detailText(s: Storm) {
  const t = serverNow();
  const clock = `${durationText(s.durationSec)} clock`;
  if (s.startsAt === null) return `${clock} · starts when you press Start`;
  if (t < s.startsAt)
    return `${clock} · ${new Date(s.startsAt).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}`;
  const joinLeft = s.startsAt + s.joinWindowSec * 1000 - t;
  if (joinLeft > 0) return `${clock} · late joins close in ${clockText(joinLeft)}`;
  const end = s.startsAt + (s.joinWindowSec + s.durationSec) * 1000;
  if (t < end) return `${clock} · last runs end in ${clockText(end - t)}`;
  return `${clock} · ${new Date(s.startsAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`;
}

const canStart = (s: Storm) => s.startsAt === null || serverNow() < s.startsAt;

function pill(node: HTMLElement, s: Storm) {
  node.className = `pill phase-${livePhase(s)}`;
  node.textContent = pillText(s);
}

function renderList() {
  ui.stormsLoading.hidden = storms !== null;
  ui.noStorms.hidden = storms === null || storms.length > 0;
  ui.storms.replaceChildren(
    ...(storms ?? []).map((s) => {
      const status = el('span');
      pill(status, s);
      const row = el(
        'a',
        { className: `storm-row${s.phase === 'over' ? ' over' : ''}`, href: `?storm=${s.code}` },
        el(
          'div',
          { className: 'storm-main' },
          el('strong', { textContent: s.name }),
          el('span', { className: 'muted', textContent: `${durationText(s.durationSec)} clock` }),
        ),
        status,
        el('span', { className: 'storm-players muted', textContent: plural(s.players, 'player') }),
        el('span', { className: 'chev', textContent: '›' }),
      );
      row.addEventListener('click', (ev) => {
        ev.preventDefault();
        select(s.code);
      });
      return row;
    }),
  );
}

function renderDetail() {
  const s = current();
  if (!s) return;
  ui.detailName.textContent = s.name;
  pill(ui.detailPill, s);
  ui.detailMeta.textContent = detailText(s);
  if (ui.shareUrl.value !== s.url) ui.shareUrl.value = s.url;
  ui.open.href = s.url;
  ui.startGroup.hidden = !canStart(s);
  ui.postSlack.hidden = !s.joinable;
}

function renderView() {
  const s = current();
  ui.listView.hidden = !!s;
  ui.detailView.hidden = !s;
  if (s) renderDetail();
  else renderList();
}

async function loadList() {
  clearTimeout(listTimer);
  try {
    storms = await api<Storm[]>('GET', '/admin/storms');
    if (storms.length) offset = storms[0].now - Date.now();
    if (selected && !current()) select(null);
    renderView();
  } catch (e) {
    if (secret) toast(errorText(e), true);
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

const STATE_LABEL = { joined: 'Waiting', playing: 'Playing', done: 'Done' };

function renderPlayers(code: string, players: Standing[]) {
  ui.noPlayers.hidden = players.length > 0;
  ui.players.closest('table')!.hidden = !players.length;
  ui.playerCount.textContent = players.length ? plural(players.length, 'player') : '';
  ui.players.replaceChildren(
    ...players.map((p, i) => {
      const rename = el('button', { type: 'button', className: 'btn ghost small', textContent: 'Rename' });
      rename.addEventListener('click', () => {
        const name = prompt(`Rename ${p.name} to`, p.name)?.trim();
        if (name && name !== p.name)
          busy(rename, '', async () => {
            await api('PUT', `/admin/storms/${code}/players/${p.id}`, { name });
            toast('Renamed');
            refreshBoard();
          });
      });
      const remove = el('button', { type: 'button', className: 'btn ghost small danger-text', textContent: 'Remove' });
      remove.addEventListener('click', () => {
        if (confirm(`Remove ${p.name} and their score from this storm?`))
          busy(remove, '', async () => {
            await api('DELETE', `/admin/storms/${code}/players/${p.id}`);
            toast('Removed');
            refreshBoard();
            loadList();
          });
      });
      const started = p.state !== 'joined';
      const score = (n: number) => (started ? String(n) : '–');
      return el(
        'tr',
        {},
        el('td', { className: 'num muted', textContent: String(i + 1) }),
        el('td', { className: 'player', textContent: p.name }),
        el('td', { className: 'num strong', textContent: score(p.solved) }),
        el('td', { className: 'num', textContent: score(p.mistakes) }),
        el('td', { className: 'num', textContent: score(p.skipped) }),
        el('td', { className: 'num', textContent: p.bestRating ? String(p.bestRating) : '–' }),
        el('td', {}, el('span', { className: `state state-${p.state}`, textContent: STATE_LABEL[p.state] })),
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
  ui.playerCount.textContent = '';
  renderView();
  refreshBoard();
  scrollTo({ top: 0 });
}

function unlocked() {
  ui.unlockView.hidden = true;
  ui.app.hidden = false;
  renderView();
  loadList();
  refreshBoard();
}

ui.unlock.addEventListener('submit', (ev) => {
  ev.preventDefault();
  busy(ui.unlock.querySelector('button')!, 'Unlocking…', async () => {
    secret = ui.secret.value;
    await api('GET', '/admin/storms');
    sessionStorage.setItem(STORAGE_KEY, secret);
    unlocked();
  });
});

$('lock').addEventListener('click', lock);
$('back').addEventListener('click', () => select(null));

const migrate = $<HTMLButtonElement>('migrate');
migrate.addEventListener('click', () =>
  busy(migrate, 'Running…', async () => {
    const { applied } = await api<{ applied: string[] }>('POST', '/admin/migrations:run');
    toast(applied.length ? `Applied ${applied.join(', ')}` : 'Database is up to date');
  }),
);

const field = (name: string) => ui.create.elements.namedItem(name) as HTMLInputElement;
const radio = (name: string) => (ui.create.elements.namedItem(name) as RadioNodeList).value;

function syncCreateForm() {
  const custom = field('customClock');
  custom.hidden = radio('clock') !== 'custom';
  custom.required = !custom.hidden;
  const startsAt = field('startsAt');
  startsAt.hidden = radio('mode') !== 'scheduled';
  startsAt.required = !startsAt.hidden;
}

function openCreate() {
  ui.create.reset();
  syncCreateForm();
  ui.dialog.showModal();
  field('name').focus();
}

$('new-storm').addEventListener('click', openCreate);
$('new-storm-empty').addEventListener('click', openCreate);
$('cancel-create').addEventListener('click', () => {
  if (!ui.createSubmit.disabled) ui.dialog.close();
});
ui.create.addEventListener('change', syncCreateForm);
ui.dialog.addEventListener('cancel', (ev) => {
  if (ui.createSubmit.disabled) ev.preventDefault();
});

function clockSeconds(): number {
  const choice = radio('clock');
  if (choice !== 'custom') return Number(choice);
  const [m, s = '0'] = field('customClock').value.trim().split(':');
  return Number(m) * 60 + Number(s);
}

ui.create.addEventListener('submit', (ev) => {
  ev.preventDefault();
  const minRating = Number(field('minRating').value);
  const maxRating = Number(field('maxRating').value);
  if (minRating >= maxRating) {
    toast('The lowest rating must be below the highest', true);
    return;
  }
  const body: Record<string, unknown> = {
    durationSec: clockSeconds(),
    joinWindowSec: Number(field('joinWindowSec').value),
    minRating,
    maxRating,
  };
  const name = field('name').value.trim();
  if (name) body.name = name;
  if (radio('mode') === 'scheduled') body.startsAt = new Date(field('startsAt').value).toISOString();

  busy(ui.createSubmit, 'Creating…', async () => {
    const storm = await api<Storm>('POST', '/admin/storms', body);
    ui.dialog.close();
    await loadList();
    select(storm.code);
    const copied = await navigator.clipboard?.writeText(storm.url).then(
      () => true,
      () => false,
    );
    toast(copied ? 'Storm created, link copied' : 'Storm created');
  });
});

$('copy').addEventListener('click', () => {
  const s = current();
  if (!s) return;
  navigator.clipboard.writeText(s.url).then(
    () => toast('Link copied'),
    () => {
      ui.shareUrl.select();
      toast('Press ⌘C to copy', true);
    },
  );
});

ui.shareUrl.addEventListener('focus', () => ui.shareUrl.select());

ui.postSlack.addEventListener('click', () => {
  const s = current();
  if (!s) return;
  busy(ui.postSlack, 'Posting…', async () => {
    await api('POST', `/admin/storms/${s.code}:announce`);
    toast('Posted to Slack');
  });
});

ui.start.addEventListener('click', () => {
  const s = current();
  if (!s) return;
  busy(ui.start, 'Starting…', async () => {
    await api('POST', `/admin/storms/${s.code}:start`, { countdownSec: Number(ui.countdown.value) });
    await loadList();
    toast('Storm started');
  });
});

const deleteButton = $<HTMLButtonElement>('delete');
deleteButton.addEventListener('click', () => {
  const s = current();
  if (!s || !confirm(`Delete “${s.name}” and all its scores? This cannot be undone.`)) return;
  busy(deleteButton, 'Deleting…', async () => {
    await api('DELETE', `/admin/storms/${s.code}`);
    select(null);
    await loadList();
    toast('Deleted');
  });
});

setInterval(() => {
  if (!storms) return;
  if (current()) renderDetail();
  else
    for (const [i, s] of storms.entries()) {
      const status = ui.storms.children[i]?.children[1] as HTMLElement | undefined;
      if (status) pill(status, s);
    }
}, 1000);

if (secret) unlocked();
else lock();
