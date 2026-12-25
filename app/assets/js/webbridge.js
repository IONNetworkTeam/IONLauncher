/* global navigator, window */
/**
 * Preload for the web tabs: the launcher's side of the website bridge.
 *
 * Runs sandboxed and context-isolated. The page gets `window.ionLauncher`: fire-and-forget calls
 * (`report`, `toast`, `immersive`, `building`, `closeLocalWorld`, `closeDroppedFile`), two that take
 * nothing and answer once the launcher is done (`linkMinecraft`, `play`), and the worlds and
 * schematics on this computer (`localWorlds`, `openLocalWorld`, `saveWorld`, `takeDroppedFiles`,
 * `saveSchematic`); the host page (shell.js) checks that a message came from the configured
 * website before acting on it. See docs/website-integration.md.
 */
const { contextBridge, ipcRenderer } = require('electron')

// Images and links are not dragged (see the same guard in shell.js). Elements the site marks
// draggable still are.
window.addEventListener('dragstart', e => {
    const t = e.target
    if(t && t.closest && t.closest('img, a') && !t.closest('[draggable="true"]')) e.preventDefault()
}, true)

const version = (navigator.userAgent.match(/\bIONLauncher\/([0-9A-Za-z.+-]+)/) || [])[1] || null

/** linkMinecraft() calls waiting for the launcher's answer, by id. */
const linkWaiting = new Map()
let linkSeq = 0
ipcRenderer.on('web:linkMinecraftResult', (_e, result) => {
    const resolve = linkWaiting.get(result?.id)
    if(!resolve) return
    linkWaiting.delete(result.id)
    resolve(result.ok === true
        ? { ok: true, minecraftName: String(result.minecraftName ?? '') }
        : { ok: false, reason: ['cancelled', 'busy'].includes(result.reason) ? result.reason : 'failed', error: typeof result.error === 'string' ? result.error : undefined })
})

/** play() calls waiting for the launcher's answer, by id. */
const playWaiting = new Map()
let playSeq = 0
ipcRenderer.on('web:playResult', (_e, result) => {
    const resolve = playWaiting.get(result?.id)
    if(!resolve) return
    playWaiting.delete(result.id)
    resolve(['started', 'running'].includes(result.outcome) ? result.outcome : 'unavailable')
})

/** Questions to the launcher that wait for an answer, by id: the answer and, while it lasts, its progress. */
const asked = new Map()
let askSeq = 0
function ask(channel, payload, onProgress, fallback){
    return new Promise(resolve => {
        const id = ++askSeq
        asked.set(id, { resolve, onProgress: typeof onProgress === 'function' ? onProgress : null, fallback })
        ipcRenderer.sendToHost(channel, { ...payload, id })
    })
}
ipcRenderer.on('web:answer', (_e, msg) => {
    const waiting = asked.get(msg?.id)
    if(!waiting) return
    asked.delete(msg.id)
    waiting.resolve(msg.result ?? waiting.fallback)
})
ipcRenderer.on('web:progress', (_e, msg) => {
    const waiting = asked.get(msg?.id)
    if(!waiting?.onProgress) return
    // A page's callback that throws is the page's business, not the bridge's.
    try { waiting.onProgress(Number(msg.done) || 0, Number(msg.total) || 0) } catch { /* ignored */ }
})
const WORLD_ID = /^[0-9a-f]{24}$/
// Files arrived for a page that is already open: it asks for them with takeDroppedFiles().
ipcRenderer.on('web:filesDropped', () => window.dispatchEvent(new Event('ionlauncher:files')))

contextBridge.exposeInMainWorld('ionLauncher', {
    version,
    /**
     * Tell the launcher who is logged in on the site.
     *
     * @param {{loggedIn: boolean, username: ?string, minecraftName: ?string, minecraftUuid: ?string, balance: ?number, path: ?string}} state
     */
    report(state){
        if(!state || typeof state !== 'object') return
        ipcRenderer.sendToHost('web:report', {
            loggedIn: !!state.loggedIn,
            username: state.username ?? null,
            minecraftName: state.minecraftName ?? null,
            minecraftUuid: state.minecraftUuid ?? null,
            balance: typeof state.balance === 'number' ? state.balance : null,
            path: typeof state.path === 'string' ? state.path : null
        })
    },
    /**
     * Show a notification in the launcher, whichever tab is open.
     *
     * @param {{text: string, href: string}} note The text, and the site path it opens.
     */
    toast(note){
        if(!note || typeof note.text !== 'string' || typeof note.href !== 'string') return
        ipcRenderer.sendToHost('web:toast', { text: note.text.slice(0, 200), href: note.href.slice(0, 500) })
    },
    /**
     * Verify the launcher's Minecraft account for the ION account signed in on the site. The
     * launcher runs the exchange itself and asks the player in its own window; nothing from the
     * page goes into it.
     *
     * @returns {Promise<{ok: true, minecraftName: string} | {ok: false, reason: 'cancelled'|'busy'|'failed', error?: string}>}
     */
    linkMinecraft(){
        return new Promise(resolve => {
            const id = ++linkSeq
            linkWaiting.set(id, resolve)
            ipcRenderer.sendToHost('web:linkMinecraft', { id })
        })
    },
    /**
     * Start the game on the network with the launcher's selected account, as its Play button does.
     * Takes nothing, so a page cannot steer what is started.
     *
     * @returns {Promise<'started'|'running'|'unavailable'>} `running`: a game is running or
     *          starting already. `unavailable`: the launcher cannot start one right now.
     */
    play(){
        return new Promise(resolve => {
            const id = ++playSeq
            playWaiting.set(id, resolve)
            ipcRenderer.sendToHost('web:play', { id })
        })
    },
    /**
     * Ask for the whole launcher window (an editor), or give it back. It holds for this page: the
     * next page the tab loads is judged anew.
     *
     * @param {boolean} on
     */
    immersive(on){
        ipcRenderer.sendToHost('web:immersive', { on: on === true })
    },
    /**
     * The singleplayer worlds on this computer, last played first: the saves of the launcher's
     * releases and of a Minecraft outside it. Each goes by an opaque id; no path leaves the launcher.
     *
     * @returns {Promise<{id: string, name: string, instance: string, mcVersion: ?string, lastPlayed: number, sizeBytes: number, gameType: ?string, icon: ?string}[]>}
     */
    localWorlds(){
        return ask('web:localWorlds', {}, null, [])
    },
    /**
     * Pack one of those worlds and get an address the page can read it from, in byte ranges, as
     * long as this page lives or until closeLocalWorld().
     *
     * @param {string} id From localWorlds().
     * @param {(done: number, total: number) => void} [onProgress] Bytes packed so far.
     * @returns {Promise<{url: string, size: number, name: string} | {error: 'gone'|'in_use'|'busy'|'no_space'|'too_large'|'failed'}>}
     */
    openLocalWorld(id, onProgress){
        if(typeof id !== 'string' || !WORLD_ID.test(id)) return Promise.resolve({ error: 'gone' })
        return ask('web:openLocalWorld', { world: id }, onProgress, { error: 'failed' })
    },
    /**
     * Done with a world opened by openLocalWorld(): its address stops answering. One that is still
     * being packed is stopped, and its openLocalWorld() answers `failed`.
     *
     * @param {string} id
     */
    closeLocalWorld(id){
        if(typeof id === 'string' && WORLD_ID.test(id)) ipcRenderer.sendToHost('web:closeLocalWorld', { world: id })
    },
    /**
     * Save a world the build server exported into the player's singleplayer worlds. The launcher
     * asks the player where it goes, in its own window; the page names the download and the world.
     *
     * @param {{url: string, name: string, mcVersion: string}} world
     * @param {(done: number, total: number) => void} [onProgress] Bytes downloaded so far.
     * @returns {Promise<{ok: true, folder: string} | {ok: false, reason: 'cancelled'|'busy'|'bad_url'|'expired'|'no_space'|'too_large'|'bad_zip'|'failed'}>}
     */
    saveWorld(world, onProgress){
        if(!world || typeof world.url !== 'string' || world.url.length > 2000) return Promise.resolve({ ok: false, reason: 'bad_url' })
        return ask('web:saveWorld', {
            url: world.url,
            name: typeof world.name === 'string' ? world.name.slice(0, 120) : '',
            mcVersion: typeof world.mcVersion === 'string' ? world.mcVersion.slice(0, 40) : ''
        }, onProgress, { ok: false, reason: 'failed' })
    },
    /**
     * The world the player last built in, for the launcher's "Continue building". Call it when the
     * library loads or changes; null when there is none.
     *
     * @param {?{id: string, name: string, picture: ?string, editedAt: ?number}} world
     */
    building(world){
        if(world == null) return ipcRenderer.sendToHost('web:building', { world: null })
        if(typeof world !== 'object' || typeof world.id !== 'string' || typeof world.name !== 'string') return
        ipcRenderer.sendToHost('web:building', { world: {
            id: world.id.slice(0, 64),
            name: world.name.slice(0, 80),
            picture: typeof world.picture === 'string' ? world.picture.slice(0, 1000) : null,
            editedAt: Number.isFinite(world.editedAt) ? world.editedAt : null
        } })
    },
    /**
     * The files the player dropped onto the launcher for the build area (schematics), waiting for
     * a page. Taking them makes them this page's: each address answers until this page goes or
     * closeDroppedFile(). The window gets an `ionlauncher:files` event when more arrive.
     *
     * @returns {Promise<{id: string, name: string, size: number, url: string}[]>}
     */
    takeDroppedFiles(){
        return ask('web:takeDroppedFiles', {}, null, [])
    },
    /** @param {string} id From takeDroppedFiles(). */
    closeDroppedFile(id){
        if(typeof id === 'string' && WORLD_ID.test(id)) ipcRenderer.sendToHost('web:closeDroppedFile', { file: id })
    },
    /**
     * Save a schematic from the shelf into a Minecraft on this computer. The launcher asks the
     * player which one, in its own window.
     *
     * @param {{url: string, name: string}} file
     * @param {(done: number, total: number) => void} [onProgress]
     * @returns {Promise<{ok: true, file: string, folder: 'worldedit'|'litematica'} | {ok: false, reason: 'cancelled'|'busy'|'bad_url'|'expired'|'too_large'|'no_space'|'failed'}>}
     */
    saveSchematic(file, onProgress){
        if(!file || typeof file.url !== 'string' || file.url.length > 2000) return Promise.resolve({ ok: false, reason: 'bad_url' })
        return ask('web:saveSchematic', { url: file.url, name: typeof file.name === 'string' ? file.name.slice(0, 120) : '' }, onProgress, { ok: false, reason: 'failed' })
    }
})
