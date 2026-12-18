# Ideas

Future improvements, not yet planned.

## Leaderboard

- **Catch-up hint:** next to the player's own row, show how many solves separate them from the player above (e.g. "−3 to #10").

## Scoring

- **Combos:** count correct moves in a row; a wrong move or a skip resets it. The server can recompute it from the move log it already replays, so it can't be faked.
- **Time bonus:** reaching combo 5 / 12 / 20 / 30 adds +3 / +5 / +7 / +10 s. Ranking stays "most solved", but runs end at different times, so the server's time-up check and the leaderboard's `done` state must include the bonus.
- **Score multiplier (alternative):** fixed clock, each solve scores points × combo multiplier. Ranking moves from "solved" to "points".
- **Wrong-move time penalty:** e.g. −5 s or −10 s. Today a wrong move only counts as a mistake (the tiebreaker), so guessing is cheap.

## Admin

- **Guest invite button:** the admin page could make guest join links for people outside Slack. Today that is only possible through `POST /admin/storms/{code}/invites`.
