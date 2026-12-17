import './style.css';

const stormCode = /^\/s\/([a-z0-9]{6})\/?$/.exec(location.pathname)?.[1];

if (stormCode) {
  const { runStorm } = await import('./storm');
  await runStorm(stormCode);
} else {
  location.replace('/');
}
