const MUTE_KEY = 'storm:muted';

let ctx: AudioContext | null = null;
let muted = localStorage.getItem(MUTE_KEY) === '1';

// Browsers only allow audio after a user gesture, so the context is created on the first one.
for (const type of ['pointerdown', 'keydown'] as const)
  addEventListener(type, () => {
    ctx ??= new AudioContext();
    if (ctx.state === 'suspended') void ctx.resume();
  }, { capture: true });

function tone(freq: number, ms: number, opts: { type?: OscillatorType; gain?: number; at?: number; slide?: number } = {}) {
  if (muted || !ctx || ctx.state !== 'running') return;
  const start = ctx.currentTime + (opts.at ?? 0) / 1000;
  const end = start + ms / 1000;
  const osc = ctx.createOscillator();
  const amp = ctx.createGain();
  osc.type = opts.type ?? 'sine';
  osc.frequency.setValueAtTime(freq, start);
  if (opts.slide) osc.frequency.exponentialRampToValueAtTime(opts.slide, end);
  amp.gain.setValueAtTime(opts.gain ?? 0.2, start);
  amp.gain.exponentialRampToValueAtTime(0.0001, end);
  osc.connect(amp).connect(ctx.destination);
  osc.start(start);
  osc.stop(end);
}

export const sound = {
  move: () => tone(420, 70, { type: 'triangle', gain: 0.25, slide: 260 }),
  capture: () => {
    tone(300, 90, { type: 'triangle', gain: 0.3, slide: 140 });
    tone(520, 50, { type: 'square', gain: 0.04 });
  },
  good: () => {
    tone(660, 110, { gain: 0.18 });
    tone(990, 160, { gain: 0.18, at: 90 });
  },
  bad: () => tone(170, 180, { type: 'square', gain: 0.06, slide: 120 }),
  tick: () => tone(880, 90, { gain: 0.2 }),
  go: () => tone(1320, 260, { gain: 0.22 }),
};

export function bindMuteButton(button: HTMLButtonElement) {
  const render = () => {
    button.classList.toggle('off', muted);
    button.setAttribute('aria-pressed', String(muted));
    button.title = muted ? 'Sound off' : 'Sound on';
  };
  button.addEventListener('click', () => {
    muted = !muted;
    localStorage.setItem(MUTE_KEY, muted ? '1' : '0');
    render();
  });
  render();
}
