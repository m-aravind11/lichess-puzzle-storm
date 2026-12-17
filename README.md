# lichess-puzzle-storm
A custom web-app implementation of the PuzzleStorm feature with real-time leaderboard tracking

## Run

```sh
npm install
npm run dev        # http://localhost:5173
npm test           # unit + API tests
npm run test:e2e   # browser test of a full storm (first: npx playwright install chromium)
```

CI runs both on every pull request.

## Puzzles

Puzzles come from the [Lichess puzzle database](https://database.lichess.org/#puzzles) (CC0).
`data/` is gitignored; grab a sample (first 400k rows, no full download needed):

```sh
mkdir -p data
curl -sL https://database.lichess.org/lichess_db_puzzle.csv.zst | zstd -dc | head -n 400001 > data/puzzles-sample.csv
```

Then load it with `npm run import-puzzles` (see Setup below). Quality filters:
`--max-player-moves` (3), `--min-popularity` (80), `--min-plays` (300), `--max-rd` (90).
Each storm picks a rating-ramped set from these; the same seed gives the same set.

## Live storms

An admin creates a storm and shares its link (`/s/<code>`) in Slack. Everyone opens the same
link and picks a name; there is no sign-in.

- **Identity.** Joining returns a random token kept in the browser's `localStorage`. Reopening
  the link in the same browser resumes the same player and the same clock. Names are unique per
  storm (case-insensitive), first come first served. A new browser or cleared storage means a
  new player; the admin can rename or remove players.
- **Start.** Per storm: give `startsAt` when creating it, or leave it out and start it from the
  admin API (with a short countdown). A scheduled storm can also be started early.
- **Clock.** Set per storm (`durationSec`, default 300, minimum 30 for quick demos). Each player's
  clock starts when the storm starts, or when they arrive within the join window
  (`joinWindowSec`, default 60). One run per player.
- **Scoring.** Each finished or skipped puzzle is posted with the moves tried; the server replays
  them, so the leaderboard counts only real solves. Ranked by solved, then fewer mistakes.
- **Leaderboard.** Clients poll every 2s; responses are CDN-cached for 1s, so load does not grow
  with the number of players.

### Setup

```sh
cp .env.example .env   # TURSO_DATABASE_URL, TURSO_AUTH_TOKEN, ADMIN_SECRET
npm run import-puzzles -- --in data/puzzles-sample.csv
```

`import-puzzles` applies migrations, then loads puzzles that pass the quality filters (same
options as above). The 400k-row sample gives ~173k puzzles, plenty for storms. To load the full
database, stream it: `curl -sL https://database.lichess.org/lichess_db_puzzle.csv.zst | zstd -dc | npm run import-puzzles -- --in -`.
Without `TURSO_DATABASE_URL`, everything uses `data/local.db`, and `npm run dev` serves the API too.

Deploy on Vercel with the same three env vars. Run migrations after deploys that add one.

### Admin

The admin page at `/admin` asks for `ADMIN_SECRET` and covers everything below: creating and
starting storms, copying links, live leaderboards, renaming or removing players, and migrations.
The same actions are available as an API. All take `Authorization: Bearer $ADMIN_SECRET`.

| Method | Path | Body |
|---|---|---|
| POST | `/admin/migrations:run` | |
| POST | `/admin/storms` | `name`, `startsAt` (ISO), `count` (150), `minRating` (700), `maxRating` (2400), `durationSec` (300), `joinWindowSec` (60), `seed` |
| GET | `/admin/storms` | |
| POST | `/admin/storms/{code}:start` | `countdownSec` (10) |
| DELETE | `/admin/storms/{code}` | |
| PUT | `/admin/storms/{code}/players/{id}` | `name` |
| DELETE | `/admin/storms/{code}/players/{id}` | |

```sh
curl -X POST https://<host>/admin/storms -H "Authorization: Bearer $ADMIN_SECRET" -d '{"name":"Friday storm"}'
curl -X POST "https://<host>/admin/storms/<code>:start" -H "Authorization: Bearer $ADMIN_SECRET"
```
