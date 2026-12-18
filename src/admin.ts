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
const HOUR_MS = 3_600_000;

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
  back: $<HTMLAnchorElement>('back'),
  menu: $<HTMLDetailsElement>('menu'),
  detailMeta: $('detail-meta'),
  startGroup: $('start-group'),
  countdown: $<HTMLSelectElement>('countdown'),
  start: $<HTMLButtonElement>('start'),
  postSlack: $<HTMLButtonElement>('post-slack'),
  postResults: $<HTMLButtonElement>('post-results'),
  downloadCsv: $<HTMLButtonElement>('download-csv'),
  players: $('players'),
  noPlayers: $('no-players'),
  dialog: $<HTMLDialogElement>('create-dialog'),
  create: $<HTMLFormElement>('create'),
  createSubmit: $<HTMLButtonElement>('create-submit'),
  toast: $('toast'),
};

let secret = sessionStorage.getItem(STORAGE_KEY);
let storms: Storm[] | null = null;
let selected: string | null = new URLSearchParams(location.search).get('storm');
let standings: Standing[] = [];
let offset = 0;
let listTimer: ReturnType<typeof setTimeout> | undefined;
let boardTimer: ReturnType<typeof setTimeout> | undefined;
let listRows: { storm: Storm; pill: HTMLElement; when: HTMLElement }[] = [];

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
  const original = [...button.childNodes];
  button.disabled = true;
  button.replaceChildren(el('span', { className: 'spinner' }), label);
  try {
    await action();
  } catch (e) {
    toast(errorText(e), true);
  } finally {
    button.disabled = false;
    button.replaceChildren(...original);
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
const endsAt = (s: Storm) => s.startsAt! + (s.joinWindowSec + s.durationSec) * 1000;

function dayText(ms: number) {
  const day = new Date(ms).toDateString();
  if (day === new Date(serverNow()).toDateString()) return 'Today';
  if (day === new Date(serverNow() + 24 * HOUR_MS).toDateString()) return 'Tomorrow';
  return new Date(ms).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
}

const timeOfDay = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const whenText = (ms: number) => `${dayText(ms)}, ${timeOfDay(ms)}`;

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
    case 'countdown': {
      const left = s.startsAt! - serverNow();
      return left < HOUR_MS ? `Starts in ${clockText(left)}` : 'Scheduled';
    }
    case 'live':
      return 'Live';
    case 'over':
      return 'Finished';
  }
}

function pill(node: HTMLElement, s: Storm) {
  node.className = `status phase-${livePhase(s)}`;
  node.textContent = pillText(s);
}

function rowWhen(s: Storm) {
  switch (livePhase(s)) {
    case 'waiting':
      return 'Starts when you press Start';
    case 'countdown':
      return `Starts ${whenText(s.startsAt!)}`;
    case 'live':
      return `Started ${timeOfDay(s.startsAt!)}`;
    case 'over':
      return whenText(s.startsAt!);
  }
}

const canStart = (s: Storm) => s.startsAt === null || serverNow() < s.startsAt;

function stormRow(s: Storm) {
  const status = el('span');
  pill(status, s);
  const when = el('span', { textContent: rowWhen(s) });
  const row = el(
    'a',
    { className: `storm-row phase-${livePhase(s)}`, href: `?storm=${s.code}` },
    el(
      'div',
      { className: 'storm-main' },
      el('span', { className: 'storm-name', textContent: s.name }),
      el('span', { className: 'storm-sub' }, `${durationText(s.durationSec)} clock · `, when),
    ),
    el('span', { className: 'storm-players', textContent: plural(s.players, 'player') }),
    status,
  );
  row.addEventListener('click', (ev) => {
    if (ev.metaKey || ev.ctrlKey || ev.shiftKey) return;
    ev.preventDefault();
    select(s.code);
  });
  listRows.push({ storm: s, pill: status, when });
  return row;
}

function renderList() {
  ui.stormsLoading.hidden = storms !== null;
  ui.noStorms.hidden = storms === null || storms.length > 0;
  listRows = [];
  const active = (storms ?? []).filter((s) => livePhase(s) !== 'over');
  const finished = (storms ?? []).filter((s) => livePhase(s) === 'over');
  const group = (title: string, list: Storm[]) =>
    list.length
      ? [el('section', { className: 'storm-group' }, el('h2', { className: 'eyebrow', textContent: title }), el('div', { className: 'card storm-list' }, ...list.map(stormRow)))]
      : [];
  ui.storms.replaceChildren(...group('Active', active), ...group('Finished', finished));
}

function tickList() {
  if (listRows.some(({ storm, pill }) => !pill.classList.contains(`phase-${livePhase(storm)}`))) return renderList();
  for (const { storm, pill: node, when } of listRows) {
    pill(node, storm);
    when.textContent = rowWhen(storm);
  }
}

function detailText(s: Storm) {
  const t = serverNow();
  const parts = [`${durationText(s.durationSec)} clock`];
  switch (livePhase(s)) {
    case 'waiting':
      parts.push('starts when you press Start');
      break;
    case 'countdown':
      parts.push(`starts ${whenText(s.startsAt!)}`);
      break;
    case 'live': {
      const joinLeft = s.startsAt! + s.joinWindowSec * 1000 - t;
      parts.push(joinLeft > 0 ? `late joins close in ${clockText(joinLeft)}` : `ends in ${clockText(endsAt(s) - t)}`);
      break;
    }
    case 'over':
      parts.push(`ended ${whenText(endsAt(s))}`);
  }
  const played = standings.filter((p) => p.state !== 'joined').length;
  if (livePhase(s) === 'over') parts.push(`${played} played`);
  else if (standings.length) parts.push(plural(standings.length, 'player'));
  return parts.join(' · ');
}

function renderDetail() {
  const s = current();
  if (!s) return;
  const over = livePhase(s) === 'over';
  ui.detailName.textContent = s.name;
  pill(ui.detailPill, s);
  ui.detailMeta.textContent = detailText(s);
  ui.startGroup.hidden = !canStart(s);
  if (!ui.start.disabled) ui.start.textContent = livePhase(s) === 'countdown' ? 'Start now' : 'Start storm';
  ui.postSlack.hidden = !s.joinable;
  ui.postResults.hidden = !over;
  ui.downloadCsv.hidden = !over || !standings.length;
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
      const players: Standing[] = (await res.json()).players;
      standings = [...players.filter((p) => p.state !== 'joined'), ...players.filter((p) => p.state === 'joined')];
      renderPlayers(code);
      renderDetail();
    }
  } catch {}
  if (code === selected) boardTimer = setTimeout(loadBoard, BOARD_POLL_MS);
}

function stateLabel(p: Standing, over: boolean) {
  if (p.state === 'joined') return over ? "Didn't play" : 'Waiting';
  return p.state === 'playing' ? 'Playing' : 'Done';
}

function iconButton(label: string, icon: string, extra = '') {
  return el('button', { type: 'button', className: `btn icon ${extra}`, title: label, ariaLabel: label, textContent: icon });
}

function renderPlayers(code: string) {
  const over = current() ? livePhase(current()!) === 'over' : false;
  ui.noPlayers.hidden = standings.length > 0;
  ui.players.closest('table')!.hidden = !standings.length;
  ui.players.replaceChildren(
    ...standings.map((p, i) => {
      const rename = iconButton(`Rename ${p.name}`, '✎');
      rename.addEventListener('click', () => {
        const name = prompt(`Rename ${p.name} to`, p.name)?.trim();
        if (name && name !== p.name)
          busy(rename, '', async () => {
            await api('PUT', `/admin/storms/${code}/players/${p.id}`, { name });
            toast('Renamed');
            refreshBoard();
          });
      });
      const remove = iconButton(`Remove ${p.name}`, '✕', 'danger-text');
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
      const score = (n: number) => (started ? String(n) : '');
      const label = stateLabel(p, over);
      return el(
        'tr',
        { className: started ? '' : 'idle' },
        el('td', { className: 'num rank', textContent: started ? String(i + 1) : '' }),
        el(
          'td',
          { className: 'player' },
          el(
            'div',
            { className: 'player-cell' },
            el('span', { className: `dot state-${p.state}`, title: label }),
            el('span', { className: 'player-name', textContent: p.name }),
            started ? '' : el('span', { className: 'idle-label', textContent: label }),
          ),
        ),
        el('td', { className: 'num solved', textContent: score(p.solved) }),
        el('td', { className: 'num', textContent: score(p.mistakes) }),
        el('td', { className: 'num wide', textContent: score(p.skipped) }),
        el('td', { className: 'row-actions' }, rename, remove),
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
  standings = [];
  ui.players.replaceChildren();
  ui.noPlayers.hidden = true;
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
  busy(ui.unlock.querySelector('button')!, 'Signing in…', async () => {
    secret = ui.secret.value;
    await api('GET', '/admin/storms');
    sessionStorage.setItem(STORAGE_KEY, secret);
    unlocked();
  });
});

$('lock').addEventListener('click', () => {
  ui.menu.open = false;
  lock();
});
for (const link of [ui.back, $('home')])
  link.addEventListener('click', (ev) => {
    ev.preventDefault();
    select(null);
  });
document.addEventListener('click', (ev) => {
  if (ui.menu.open && !ui.menu.contains(ev.target as Node)) ui.menu.open = false;
});

const migrate = $<HTMLButtonElement>('migrate');
migrate.addEventListener('click', () =>
  busy(migrate, 'Running…', async () => {
    const { applied } = await api<{ applied: string[] }>('POST', '/admin/migrations:run');
    toast(applied.length ? `Applied ${applied.join(', ')}` : 'Database is up to date');
    ui.menu.open = false;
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
    toast('Storm created');
  });
});

ui.postSlack.addEventListener('click', () => {
  const s = current();
  if (!s) return;
  busy(ui.postSlack, 'Posting…', async () => {
    await api('POST', `/admin/storms/${s.code}:announce`);
    toast('Posted to Slack');
  });
});

ui.postResults.addEventListener('click', () => {
  const s = current();
  if (!s) return;
  busy(ui.postResults, 'Posting…', async () => {
    await api('POST', `/admin/storms/${s.code}:results`);
    toast('Results posted to Slack');
  });
});

function csvCell(value: string | number) {
  let s = String(value);
  // Spreadsheet apps run cells that start with these as formulas.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

ui.downloadCsv.addEventListener('click', () => {
  const s = current();
  if (!s) return;
  const header = ['Rank', 'Player', 'Solved', 'Mistakes', 'Skipped', 'Best rating', 'Status'];
  const rows = standings.map((p, i) => {
    const started = p.state !== 'joined';
    return [started ? i + 1 : '', p.name, p.solved, p.mistakes, p.skipped, p.bestRating || '', stateLabel(p, true)];
  });
  const csv = [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n');
  const link = el('a', {
    href: URL.createObjectURL(new Blob([csv], { type: 'text/csv' })),
    download: `${s.name.replace(/[^\w-]+/g, '-').replace(/^-|-$/g, '') || 'storm'}-results.csv`,
  });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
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
  else tickList();
}, 1000);

if (secret) unlocked();
else lock();
