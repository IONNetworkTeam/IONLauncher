# Deep links: "Open in game" from the website

Status: built 2026-12-24 (launcher + website). Needs a launcher release before anyone can use it.

## The problem

A build world's page on the website has **Open in game**. When the player is on the network, IONNexus
moves them into the world. When they are not, IONNexus answers `launch` and the website could only say
"join the server address". This adds a link that starts the launcher, and the launcher starts the game.

## What already existed (server side, IONPlugins)

`POST /worlds/{id}/open` (IONNexus `buildapi/BuildOpenService`) runs for the **signed-in website user**,
after IONNexus has checked they may open that world. For a player who is not online it writes a
`BuildOpenIntent` to Redis under `ion:build:open:<minecraft uuid>` (TTL 300 s, `BuildOpenIntentKeys`).
The lobby the player logs into reads and deletes it at pre-login and requests the build session as if
the player had clicked the world (`BuildOpenIntentListener`). The build node checks the player's role
on the map again.

So the "pending web-open keyed by player, short TTL, consumed once on join" is already built, and it
is already minted only for the logged-in user and only for worlds they may open. Nothing changes there.

## The link

```
ionlauncher://build/open?map=<map uuid>&player=<minecraft uuid>
```

- `map`: the world, for logging and so the link is about something specific. Required, a uuid.
- `player`: the Minecraft account the intent was written for (the website user's linked account).
  Optional, a uuid.
- Anything else (another route, a non-uuid value, over 300 characters) is ignored.

### Why there is no ticket

The original idea was a short-lived signed ticket in the link. It is left out on purpose:

- **The link grants nothing.** The intent is written server side, by an authenticated request, before
  the link is shown. The link only starts the launcher. A forged link with someone else's map id opens
  nothing, because no intent exists for the clicking player; at worst it starts their game.
- **A ticket would have nothing to check it.** The launcher does not open worlds, the lobby does,
  and the lobby already trusts only the Redis intent. A ticket would be a bearer token that travels
  through the OS's URL handler, shell history and process lists for no gain.
- If a future link ever *does* something on its own (opens a world without a prior website click),
  it needs a ticket minted by IONNexus and redeemed by IONNexus, never by the launcher alone.

## Launcher

- `app/assets/js/deeplink.js` (pure, tested in `test/deeplink.test.js`): `parseLink`, `linkFromArgv`,
  `accountMatches`.
- `index.js`:
  - **single instance lock**. A second start (how Windows and Linux hand a link to a running launcher)
    passes its argv to the first through `second-instance` and exits. Side effect: a development run
    (`npm start`) exits if a launcher with the same user data directory is already running.
  - macOS delivers links through `open-url`, registered in `will-finish-launching`.
  - a link that arrives before the Play view is up waits in `pendingLink`; the view takes it with
    `deeplink:take`, and a later one is announced with `deeplink:arrived`.
  - `app.setAsDefaultProtocolClient('ionlauncher')` for a packaged launcher only, so a development
    run never takes the links from the installed one.
- Registration per platform:
  - Windows (NSIS): `setAsDefaultProtocolClient` writes the per-user registry key at runtime. The
    launcher must have run once after the update.
  - macOS: `protocols` in `electron-builder.yml` puts the scheme in Info.plist.
  - Linux (AppImage): the desktop entry `desktopentry.js` writes now carries `Exec=… %u` and
    `MimeType=x-scheme-handler/ionlauncher;`, and `setAsDefaultProtocolClient` makes it the default
    (`xdg-settings`). The embedded AppImage entry gets the same MimeType. An entry written by
    AppImageLauncher / Gear Lever ("foreign") is left alone and may lack the MimeType.
- `app/assets/js/scripts/deeplinkview.js` (Play view): waits up to two minutes for the Play view,
  the network release and a signed-in account, then:
  - game already running: a note to close it first (a running game on the network was moved by the
    website already, so this is only a pack game);
  - `player` differs from the selected account: switches to that account if the launcher has it,
    otherwise a note to add it, and no launch (launching with the wrong account would land the player
    in the lobby with no world);
  - otherwise picks the network release and presses Play, as the friends list's Join does.
- Texts: `[js.deepLink]` in `en_US.toml` only. The launcher keeps German for the social surfaces only
  (`test/friends-lang.test.js` enforces it).

## Website

`src/lib/components/build/library/OpenInGame.svelte`, on `launch` in a browser:

- on a computer: "Open ION Launcher" (the link above, with the signed-in user's `minecraftUuid`),
  "No launcher? Download it" (`/launcher`) and the server address. If the page keeps focus two
  seconds after the click, it says the launcher probably isn't installed;
- on a phone: the world opens on a computer.

Inside the launcher's web tab nothing changes: the bridge path still applies.

## Open points

- The intent's 300 s TTL also covers the launcher's update check, a first modpack download and the
  game's start. A first-time install will usually miss it; the player then presses Open in game again
  once the game runs (it is a `moved` then). Raising the TTL is a one-line change in two places
  (`BuildOpenIntentKeys` and the lobby's copy) if this proves common.
- A ticket, if ever wanted for other link types: see above.
