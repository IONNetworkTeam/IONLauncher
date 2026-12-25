# Website integration

The launcher can show a community website in its **Challenges**, **Stats** and **News** tabs. The
tabs are `<webview>`s on a persistent session, so a user who signs in on the website stays signed in
across restarts. The **Play** tab is drawn by the launcher and reads a small feed from the same site.

This document describes what a website has to provide. Everything is optional: a site that
implements none of it still works in the tabs, it just looks like a browser page.

## Configuration

Set the website's address in `app/assets/lang/_custom.toml`:

```toml
[js.web]
url = "https://example.com"
```

For development, the `ION_WEB_URL` environment variable overrides it:

```console
> ION_WEB_URL=http://localhost:5173 npm start
```

Each tab opens a fixed path on the site:

| Tab        | Path                                                               |
| ---------- | ------------------------------------------------------------------ |
| Challenges | `/challenges`                                                      |
| Stats      | `/stats/<player>`, with the selected Minecraft account's name      |
| News       | `/blog`                                                            |
| Build      | `/build`, the player's worlds on the build server                  |

A link the launcher opens for the site (a toast, an inbox notice) goes to the tab its path belongs
to: `/build…` to Build, `/challenges…` to Challenges.

## Recognising the launcher

The web tabs append `IONLauncher/<version>` to the user agent, for example:

```
Mozilla/5.0 (X11; Linux x86_64) … Electron/39.2.7 Safari/537.36 IONLauncher/2.2.4
```

A site can use this to render a launcher view: no site header or footer (the launcher's window
provides the chrome), less top spacing, and a compact navigation for the section. If the same URL
renders differently for the launcher, send `Vary: User-Agent` so caches keep the two apart.

## The bridge

Pages in the web tabs get `window.ionLauncher`. `report` and `toast` are fire-and-forget,
`linkMinecraft` answers when it is over, and the launcher ignores messages from any origin other
than the configured website.

```ts
interface IonLauncher {
	/** The launcher's version, from the user agent. */
	version: string | null;

	/** Who is signed in on the site. Call it whenever any of this changes. */
	report(state: {
		loggedIn: boolean;
		username: string | null;
		minecraftName: string | null;
		minecraftUuid: string | null;
		/** The user's coin balance, shown in the title bar and on the Play tab. */
		balance: number | null;
		path: string;
	}): void;

	/** Show a notification in the launcher, whichever tab is open. `href` is a path on the site. */
	toast(note: { text: string; href: string }): void;

	/** Verify the selected Minecraft account for the signed-in ION account (see below). */
	linkMinecraft(): Promise<
		| { ok: true; minecraftName: string }
		| { ok: false; reason: 'cancelled' | 'busy' | 'failed'; error?: string }
	>;
}
```

Later launchers add calls, so check for each one before using it:

```ts
interface IonLauncher {
	/** Start the game on the network with the selected account, as the Play button does. */
	play(): Promise<'started' | 'running' | 'unavailable'>;

	/** Ask for the whole launcher window, or give it back (see "A page with the whole window"). */
	immersive(on: boolean): void;

	/** The singleplayer worlds on this computer (see "Worlds"). */
	localWorlds(): Promise<LocalWorld[]>;
	openLocalWorld(id: string, onProgress?: (done: number, total: number) => void):
		Promise<{ url: string; size: number; name: string } | { error: 'gone' | 'in_use' | 'busy' | 'no_space' | 'too_large' | 'failed' }>;
	closeLocalWorld(id: string): void;
	saveWorld(world: { url: string; name: string; mcVersion: string }, onProgress?: (done: number, total: number) => void):
		Promise<{ ok: true; folder: string } | { ok: false; reason: 'cancelled' | 'busy' | 'bad_url' | 'expired' | 'no_space' | 'too_large' | 'bad_zip' | 'failed' }>;

	/** The world the player last built in, for "Continue building" (see below). */
	building(world: { id: string; name: string; picture: string | null; editedAt: number | null } | null): void;

	/** Schematics (see "Schematics"). */
	takeDroppedFiles(): Promise<{ id: string; name: string; size: number; url: string }[]>;
	closeDroppedFile(id: string): void;
	saveSchematic(file: { url: string; name: string }, onProgress?: (done: number, total: number) => void):
		Promise<{ ok: true; file: string; folder: 'worldedit' | 'litematica' } | { ok: false; reason: 'cancelled' | 'busy' | 'bad_url' | 'expired' | 'too_large' | 'no_space' | 'failed' }>;
}
```

`play()` takes nothing, so a page cannot steer what is started. `running` means a game is running
or starting already; `unavailable` that the launcher cannot start one right now (no account, no
release), and the page should ask the player to press Play.

Check for the bridge before using it, so the same code runs in a normal browser:

```js
window.ionLauncher?.report({ loggedIn: false, username: null, minecraftName: null, minecraftUuid: null, balance: null, path: location.pathname })
```

## A page with the whole window

An editor wants the window to itself. While such a page shows, the title bar holds only a way back,
the page's title and a full screen button; the navigation, the coins, the inbox, settings, the
account and the friends strip make way. In full screen (the button, or F11) the bar is out of sight
and slides over the top 36 px while the pointer touches the top edge.

The launcher gives the whole window to `/build/<world>/edit` without being asked. Any other page
asks with `ionLauncher.immersive(true)`, and a page on that path can decline with
`immersive(false)`. What a page asked for holds for that page: the next one the tab shows is judged
by its own path. "Back" goes one step back in the tab's history, or to the page above
(`/build/<world>`) when there is none.

F11 is the only key the launcher takes from a focused web tab.

## Worlds

The build area can take a singleplayer world from this computer, and give one back.

### To the build server

```ts
interface LocalWorld {
	id: string;               // opaque; says nothing about where the world is
	name: string;             // the world's name from its level.dat, else its folder's name
	instance: string;         // the release it belongs to, or "Minecraft" for one outside the launcher
	mcVersion: string | null; // null: last played on 1.8 or older
	lastPlayed: number;       // ms since epoch
	sizeBytes: number;
	gameType: 'survival' | 'creative' | 'adventure' | 'spectator' | null;
	icon: string | null;      // data:image/png;base64,… of the save's icon
}
```

`localWorlds()` lists the saves of every release and of a Minecraft outside the launcher (the one
paired for settings sync, else the official launcher's), last played first. `name` is text a player
wrote; treat it as such.

`openLocalWorld(id)` packs that save into a zip and answers with an address the page can read it
from: `ionworld://local/<token>/world.zip`. Nothing is packed before this call. The zip is complete
when the call answers and does not change afterwards: stored entries, zip64 only when the sizes need
it, names relative to the save's folder (`level.dat`, `region/r.0.0.mca`), without `session.lock`
and without links. Refusals: `gone` (not there any more, or not from the last listing), `in_use`
(a game is running in that folder), `busy` (another world is being packed), `no_space`, `too_large`
(past 8 GB), `failed`.

The address answers `GET` with `Range: bytes=a-b` (end inclusive; `a-` and `-n` too) with 206, an
exact `Content-Length` and `Content-Range: bytes a-b/size`; without a range, the whole file; a range
past the end, 416. It is fetchable from the page and from its workers, and readable only by the
website's origin. It stops answering (404) on `closeLocalWorld(id)`, when the tab loads another
document, and when the launcher quits. The same three stop a world that is still being packed: its
`openLocalWorld()` answers `failed`, and the next world can be opened right away.

### From the build server

`saveWorld({url, name, mcVersion})` downloads a world zip and unpacks it into a `saves` folder. The
launcher asks the player which Minecraft gets it, in its own window, with the release made for
`mcVersion` picked to begin with; the page cannot choose the target.

- `url` must be on the website's host or one under its domain, over https (http only for a site on
  localhost), with the path `/media/build/download/<ticket>/<name>.zip`. Anything else: `bad_url`.
  Redirects are not followed.
- 403, 404 and 410 answer `expired`. One 429 with a `Retry-After` of up to 30 s is waited out.
- The world may sit at the zip's root or in one folder inside it. Nothing is written outside the
  new save, links are left out, and a zip with more than 200,000 entries or 16 GB is `too_large`.
- An existing save is never replaced: the new folder gets a number (`Castle (2)`), and `folder`
  in the answer is the name it got.

## Continue building

`building(world)` tells the launcher which world the player last built in; `null` says there is
none. Call it when the library loads or changes. The launcher keeps the last value across restarts
and shows it as the Build tab's hover card and as a page in the Play tab's pager; a click opens
`/build/<id>`. It forgets it when the site reports a signed-out reader.

`id` must match `[A-Za-z0-9_-]{1,64}`. `picture` is drawn only when it is an absolute https address
on the website's host or one under its domain; otherwise the launcher uses a picture of its own.
The launcher learns of a change only while a page of the build area is open.

## Schematics

### Dropped onto the launcher

A `.schem`, `.schematic` or `.litematic` file dropped onto the launcher (not onto a web tab, whose
page takes its own drops) goes to the build area rather than to the selected release. The launcher
keeps a copy (up to 64 MB a file, 20 files a drop), shows the Build tab, and waits for a page:

- `takeDroppedFiles()` answers with the files waiting and makes them that page's own. Call it when
  the library opens.
- The window gets an `ionlauncher:files` event (no detail) when files arrive while a page is open;
  call `takeDroppedFiles()` then.

Each file's `url` is `ionworld://local/<token>/<name>`, answered like a packed world (ranges, the
website's origin only) with `Content-Type: application/octet-stream`, from the moment a page has
taken it until `closeDroppedFile(id)`, the tab's next document, or the launcher's exit. Files no page
takes are let go after ten minutes. `name` is the file's own name: text from outside.

### From the shelf

`saveSchematic({url, name})` downloads a schematic into a Minecraft on this computer. The launcher
asks the player which one, in its own window, and writes the file to that game folder's
`config/worldedit/schematics/`, or to `schematics/` (Litematica) when that folder is there and
WorldEdit's is not; `folder` in the answer says which.

- `url` must be on the website's host or one under its domain, over https (http only for a site on
  localhost), with the path `/media/build/schematic/<16-128 characters>/<name>.schem` (or
  `.schematic`) and no query. Anything else: `bad_url`. Redirects are not followed.
- 403, 404 and 410 answer `expired`; a file past 64 MB, `too_large`.
- The file is named after `name`, with blanks as dashes and the link's extension. A file that is
  there is never replaced: `castle.schem` becomes `castle-2.schem`, and `file` is the name it got.

## The Play tab feed

The Play tab requests `GET /api/launcher/feed` and expects:

```json
{
	"articles": [
		{
			"title": "Patch notes",
			"slug": "patch-notes",
			"description": "What changed this week.",
			"cover": "https://example.com/uploads/cover.jpg",
			"publishedAt": "2026-10-01T12:00:00.000Z"
		}
	],
	"server": { "online": true, "players": 12, "maxPlayers": 100 }
}
```

The launcher shows up to three articles. Clicking one opens `/blog/<slug>` in the News tab. A 404
is treated as "this site has no feed yet", and the card links to the blog instead. The request is
made by the main process, so the endpoint does not need CORS headers.

## Navigation

The web tabs only load the configured site, the sign-in providers listed in `SIGN_IN_HOSTS`
(`index.js`), and other hosts under the site's domain (such as an API on a subdomain). Any other
link, and every new window, opens in the system browser.

## Signing in from the onboarding

After the Minecraft sign-in, the onboarding's last step creates or signs in to the player's ION
account with its own form (`app/ionaccount.ejs`); the Minecraft name becomes the account's name.
The main process (`web:account` in `index.js`) posts to the site:

```
POST /api/launcher/account/register   {minecraftName, email, password}
POST /api/launcher/account/login      {identifier, password}
POST /api/launcher/account/2fa        {tempToken, code}
POST /api/launcher/account/discord    {accessToken}
```

Each answers `{jwt, username}`, `{requires2fa: true, tempToken}`, `{jwt: null, confirmEmail: true}`
or `{error, code}`. The launcher writes the jwt into the web tabs' `ion_session` cookie and reloads
them; the site adopts that cookie into its `localStorage` when it has no session of its own. The
token never reaches the renderer.

Discord (`web:discord`) opens `/api/launcher/account/discord/start` in its own window and its own
short-lived session; the site sends it on to Strapi's Discord connect. When Strapi sends the window
back to `/auth/discord/callback?access_token=…`, the launcher takes the token from the address
before the page loads, closes the window and posts the token to `/api/launcher/account/discord`.

## Verifying the Minecraft account

The launcher can verify the selected Minecraft account for the ION account signed in on the site,
instead of the player running `/register` in game. The site's account page offers it through
`ionLauncher.linkMinecraft()`, and Settings › Account has a button for it. Either way the launcher
runs the whole exchange from the main process (`mclink.js`):

```
POST /api/launcher/account/link/start     {session}                                → {challenge, username}
     the launcher asks: link <Minecraft name> to the ION account <username>?
POST sessionserver.mojang.com/session/minecraft/join   {accessToken, selectedProfile, serverId}
POST /api/launcher/account/link/complete  {session, challenge, name, confirmTransfer} → {linked, minecraftName}
```

- `session` is the site login from the web tabs' `ion_session` cookie. It travels in the body
  because `Authorization` may already carry the basic-auth gate's credentials.
- `serverId` is `sha1("ion-website-link:" + challenge)` in hex. The launcher works it out itself and
  never takes a server id from the site, so a join made here is no good to a real server.
- Strapi asks Mojang `hasJoined` and links the account Mojang names, so the Minecraft account comes
  from Mojang, not from the launcher. The access token goes to Mojang only.
- The page only starts the exchange and gets the outcome. The challenge, the session and the
  confirmation all stay in the launcher, and the confirmation names the ION account as the site
  reports it to the main process, so a script on the page cannot link to someone else.
- A challenge lives two minutes and belongs to the ION account that asked for it. A 409
  (`LINKED_ELSEWHERE`, with `existingUser`) means the Minecraft account is linked to another ION
  account. The launcher asks again, then completes with `confirmTransfer: true`, using the proof
  Strapi kept, with no second join.

## HTTP basic authentication

A site that is not public yet can sit behind HTTP basic auth. The launcher asks for the username
and password once, checks them against `/api/launcher/feed`, and answers the challenges from every
tab with them. If the user ticks *Remember on this computer*, they are stored encrypted with
Electron's `safeStorage` in `web-auth.bin` in the launcher's data folder. `ION_WEB_AUTH=user:password`
provides them for development.

## Friends

The launcher can show the player's friends: a strip beside the Play view and a window of their own,
on by default and switched in Settings › Launcher › Friends (`settings.launcher.friends`, or `ION_FRIENDS=1` for a
development run). They read the site's `/api/launcher/friends/*` routes, from the main process like
the feed, and open one WebSocket at `wss://<site>/api/launcher/friends/ws`.

The launcher proves it holds the selected Minecraft account with Mojang's server-join handshake:

```
POST /api/launcher/friends/session/start      {uuid, name}        → {serverId}
      launcher → Mojang: POST sessionserver.mojang.com/session/minecraft/join
POST /api/launcher/friends/session/complete   {uuid, serverId}    → {token, expiresAt}
DELETE /api/launcher/friends/session          Authorization: Bearer <token>
```

The token (64 hex characters) is kept per account, encrypted with `safeStorage` in
`friends-session.bin`, and sent as `Authorization: Bearer` on every other friends route; a `401`
mints a new one. Sign-out and account switches call `DELETE`. The Minecraft access token goes to
Mojang only.

The routes, their bodies and answers, the 30 s presence heartbeat (`PUT …/me/presence`), the
socket protocol (`auth` with a ticket from `POST …/ws-ticket`, `subscribe user:notifications`,
`ping` every 30 s, frames whose `data.type` is `"friends"`) and the `FriendsView` shape are the
site's to document; `app/assets/js/friends/api.js` lists what the launcher calls. Everything
degrades: no session means an empty strip, a `503` keeps the last view with its actions greyed, and
the Play button never waits for any of it.

There is no messaging here, and there will not be: private messages and party chat live in
Minecraft only. The window's settings tab shows the in-game message policy, never a message.
Settings that only the ION social backend knows (`partyInvites`, `privateMessages`,
`onlineNotices`, `clanNotices`) are absent while the network still runs social on PAF; the window
says "available soon" for them, and for any `409 BACKEND_OFF` refusal. The window's sort is the
launcher's own (`settings.launcher.friendsSort`), not the in-game `friendSort`.

The friends texts also exist in German (`app/assets/lang/de_DE.toml`, friends only so far).
`langloader.js` loads it over `en_US.toml` when the system locale is German (`ION_LANG` overrides,
e.g. `ION_LANG=en`), so a key it lacks reads in English.

A site behind HTTP basic authentication cannot serve these routes to the launcher as they are:
`Authorization` carries either the site password or the bearer, and the launcher sends the bearer.
The gate has to let `/api/launcher/friends/*` through (the routes check the bearer themselves) or
read the password from somewhere else.

## Links from a browser

Outside the launcher, a page can start it with an `ionlauncher://` link. The only route today is the
build world's "Open in game" (`ionlauncher://build/open?map=<uuid>&player=<uuid>`); the link grants
nothing by itself. See [deep-links.md](deep-links.md).
