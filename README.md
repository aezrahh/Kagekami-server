# Kage Kami multiplayer server

The online lobby and matches for Kage Kami, without claude.ai.

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy)

After deploying, everyone enters `wss://<your-service>.onrender.com` as the Server address in the launcher's Online card.
On Render's free plan the server sleeps after about 15 minutes with nobody connected; the first player to connect after
that waits up to a minute while it wakes (the game keeps retrying by itself).

## Security and privacy (server 2.0)

- **Player IDs come from the server.** Each game sends a private token; other players only see a keyed hash of it, so
  nobody can claim someone else's ID or seat. The desktop app replaces its token after 6 hours without play, so players
  can't be recognised from one day to the next.
- **Rooms are guarded.** A player's `cid` can't be reused by another connection, only the room's host can publish host
  state (seats, the match, turns) and another player can take over only when the host is hidden or gone, and while a
  match is being set up or running only its players can join.
- **Limits.** 16 connections per address, 300 in total, 30 members per room, 20 room joins a minute, 120 messages and
  96 KiB a second per connection, and 10 minutes locked out after 5 wrong passwords.
- **Nothing about players is logged or stored.** Rooms, names and presence live in memory and vanish when a room empties.
  Addresses are held in memory only for the limits above.
- **Encryption.** Render serves `wss://` for you. On your own server, use `install-linux.sh --domain` (Caddy and a free
  certificate). The desktop app refuses unencrypted `ws://` addresses outside your local network.

## Stability (server 2.1)

- **Restarts and deploys don't end matches.** Before stopping, the server tells every game it is restarting and closes
  with the "service restart" code; the games reconnect to the new server within about a second and carry on, because
  the matches themselves run in the players' games. Players keep their IDs (and seats) as long as the secret stays the
  same: Render generates `KK_SECRET` for new deploys, and an existing Render service without it uses one derived from
  the service's own id.
- **One bad message can't take the server down.** Each message, and each HTTP request, is handled behind an error
  guard; any other unexpected error is logged and the server keeps running.
- **Slow clients are dropped** when more than 1 MiB is waiting to be sent to them, instead of filling the server's memory.

## Accounts and the ranked leaderboard (server 2.2)

Optional, and on only when the server has a database. Players get an **anonymous account**: the launcher makes a random
account code (like `KK-7F3Q-92XM-AB4C-DE5F`) and keeps it; there is no email and no password. The server stores only a
SHA-256 of the code, plus the account's cloud save (64 KiB at most), its ranked standing per mode and, for Village War, how many results it
added this week and when the last one came (one row per account, replaced each week; no older weeks are kept). Writing the code
down lets a player sign in on another computer. The leaderboard shows nicknames and short public ids, never the code.

1. Make a Postgres database. Neon's free plan (neon.tech) doesn't expire; Render's own free Postgres is deleted after
   30 days, its paid plan doesn't.
2. Copy its connection address (`postgresql://…`) into the Render service's Environment as `DATABASE_URL` and save.
   The server creates its tables (`kk_acct`, `kk_save`, `kk_rank`, and `kk_vw`, `kk_vwa` for Village War) by itself; `/status` then shows `"accounts":"postgres"`.

Without `DATABASE_URL` everything works as before and each game keeps its saves and ranks on the player's computer.
Ranked results are reported by the players' games, so a modified game could post a fake rank.

## Top 500 Kage (server 2.3)

The players at the top rank, Kage, get their own list: the 500 best of each ranked mode (`ffa` Five Villages, `duel` Two
Villages), ordered by Mission Seals and then rating, with the same names and short public ids as the leaderboard. Games
ask for it with `{t:"kage", mode}`; web pages can read `GET /kage?mode=duel` (read-only, kept for 30 seconds). Ranks
above Kage can't be posted any more: a row is held to Kage at most.

## Village War (server 2.4)

A weekly server-wide score: every signed-in player's online match adds a game, and a win when they won, to their
village (`leaf`, `sand`, `mist`, `cloud`, `stone`). Games send `{t:"vw", v, win}` when an online match ends and read
`{t:"vwar"}` for this week's and last week's totals (`GET /vwar` for web pages, kept for 30 seconds). Weeks are ISO weeks
in UTC, starting on Monday. To keep one player from swinging it, an account adds at most 40 results a week and at most one
every 10 minutes. Only village totals are public; nothing ties a result to a player.

## Chūnin Exam Arena online (server 2.5)

The arena (`arena`, 2v2v2v2: 8 players in 4 cells of two) runs in an ordinary match room: the host publishes `set` with
`mode:"arena"` and 8 seats `[[pid, slot, by]]` (slot 0..7, cell = slot >> 1), and the match lock, reconnects and host
hand-over work as in the other modes. It never counts for ranked (`{t:"rank"}` with mode `arena` is refused, and there is no
arena leaderboard) or for Village War (`{t:"vw", v, win, mode:"arena"}` answers `counted:false, skip:"mode"`; games should
send `mode` with every result). `welcome` and `/status` carry `feat` (`["acct","kage","vwar","arena"]`), so a game offers
the arena online only on a server that lists `arena`.

## Security pass (server 2.6)

- Addresses: behind Render the per-address limits use `True-Client-IP` / `CF-Connecting-IP` (set by Cloudflare in front of
  Render, which players can't change). Before, the first `X-Forwarded-For` entry was used, and a player could make it up.
- Every message has its `"__proto__"` keys dropped, so a presence can't hide fields (a host claim, a cid, a match lock)
  from the checks, and games never receive one.
- Per address: at most 30 new connections a minute and 20 new accounts a day (signing in to a known account always works).
- Ranked rows are held to the game's own rules: games go up by at most one per 2 minutes since the account's last row, and
  rank and seals can't exceed what that many games can earn (placement at Chūnin with 80 seals at most, then 30 seals a
  win at most). Anything beyond is cut back, never refused; the reply says `held:true`. Ranked results are still reported
  by the games, so this makes a forged Kage cost real time per account rather than making it impossible.
- Village War: results from accounts made in the last 10 minutes answer `counted:false, skip:"new"`, and one address adds
  at most 12 counted results an hour (`skip:"address"`).

## Security pass 2 (server 2.7)

- Match rooms stay locked after the host drops. Before, a running match whose host disconnected was open to anyone for a
  moment: an outsider could join and claim host, then publish the match's turns. Now only the match's seated players can
  rejoin or take over until a host says the match is over.
- Ranked and Village War count only matches the server saw: a room whose host published a running match (`st:"run"`,
  `mt.id`) with two or more different players seated, running for at least 8 minutes. Each match counts once per account,
  and all but one of its seated players at most can claim a win from it, so both players of a duel can't both take the
  win. A placed player's seals rise by at most 30 per counted win. As in 2.6, extra games, wins and seals are cut back,
  never refused (`held:true`); Village War answers `counted:false` with `skip:"match"` or `skip:"win"`.
  The server keeps this in memory only: a match running while the server restarts doesn't count.
- The lobby passes on each player's presence at most 4 times a second (the newest always arrives), so one client can't
  flood everyone in the lobby.
- `KK_DB_VERIFY=1` checks the database's TLS certificate (recommended with Neon).

## Server 2.7.1

- `ws` 8.18.0 → 8.23.1: fixes three published advisories (memory exhaustion from tiny fragments, unbounded pong replies,
  and uninitialized memory disclosure) that let one client slow down or crash the server.
- Match rooms pass on each player's presence at most 40 times a second (games send 30 at most), so one client can't
  flood a room. The newest update always arrives.
- A match counts for ranked and Village War only with two or more different accounts seated (one account in two tabs
  is not a match), and each seat's games go to one account: signing in to another account on the same connection after a
  match doesn't count it again.

## Server 2.7.3

- `/status` now also reports `rankWinSeals`: the cap in force from `KK_RANK_WIN_SEALS` (1 to 30, default 30), so the
  setting can be checked without opening the host's dashboard. It is a public tuning number, not a secret.

## Server 2.7.2

- New setting `KK_RANK_WIN_SEALS` (1 to 30, default 30): the most seals one counted ranked win may add. Game 30.4 split each
  rank into three divisions and an honest win now adds at most 10 saved seals, so a modified game could still climb three
  times faster than anyone playing fairly under the old cap of 30. Set it to `10` once desktop players run game 30.4 or newer
  (older games still give up to 30 a win, and the lower cap would slow them down).

Settings (environment variables): `DATABASE_URL` (accounts, above), `KK_PASSWORD`, `PORT`, `KK_HOST` (address to listen on, for example `127.0.0.1` behind
Caddy), `KK_TRUST_PROXY=1` (on by itself on Render; set it behind another proxy that sets `X-Forwarded-For`), `KK_SECRET` (keeps player IDs
the same across restarts, so matches survive them), `KK_MAX_CONNECTIONS`, `KK_MAX_PER_ADDRESS`, `KK_DB_VERIFY=1`, `KK_RANK_WIN_SEALS`.

Tests: `npm test`.

## Website

The game's website lives in `docs/` (plain HTML, no build). It is served by GitHub Pages:
Settings > Pages > Deploy from a branch > `main` / `/docs`. Address: https://aezrahh.github.io/Kagekami-server/
