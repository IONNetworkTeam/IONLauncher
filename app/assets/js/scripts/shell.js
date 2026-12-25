/**
 * The launcher shell: tabs, web tabs, the Play tab and the website bridge.
 *
 * The Play tab is drawn by the launcher. The Challenges, Stats, News and Build tabs show the
 * configured website (weburl.js) in webviews on a persistent session, so a website login survives
 * restarts. A web tab's webview is created the first time the tab opens and kept afterwards. The
 * Challenges tab is opened in the background shortly after start, since it reports the user's coins.
 *
 * The website talks to the launcher through webbridge.js: `web:report`, `web:toast`,
 * `web:linkMinecraft`, `web:play`, `web:immersive`, `web:building`, and the worlds and schematics
 * on this computer (`web:localWorlds`, `web:openLocalWorld`, `web:closeLocalWorld`,
 * `web:saveWorld`, `web:takeDroppedFiles`, `web:closeDroppedFile`, `web:saveSchematic`); see
 * docs/website-integration.md.
 *
 * A page can have the whole window (the build area's web editor does): the title bar then holds
 * only a way back, the page's title and full screen, and in full screen it is out of sight.
 */
const Web = require('./assets/js/weburl')

const loggerShell = LoggerUtil.getLogger('Shell')

const WEBBRIDGE_PRELOAD = require('url').pathToFileURL(require('path').join(__dirname, 'assets', 'js', 'webbridge.js')).href

/** What the website last reported, or null until it has. */
let webState = null
let currentTab = 'home'
/** A release's live map runs in its own partition: no site login, no bridge (index.js). */
const MAP_PARTITION = 'persist:ionmap'
let currentMapUrl = null
const webviews = {}
/** Each web tab's curtain setter: `(state, message)`, state one of none, loading, failed, locked. */
const curtains = {}
/** The user cancelled the website's password prompt; web tabs wait behind a curtain. */
let webLocked = false

function escapeHtml(s){
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' })[c])
}

/* Tabs */

/** Where a web tab opens. Stats opens on the selected player's own page. */
function tabRoot(tab){
    if(tab === 'map') return currentMapUrl
    if(tab === 'stats'){
        const name = webState?.minecraftName || ConfigManager.getSelectedAccount()?.displayName
        if(name) return `/stats/${encodeURIComponent(name)}`
    }
    return document.querySelector(`[data-tab-panel="${tab}"]`)?.dataset.webPath ?? '/'
}

/**
 * The tab a path on the website opens in: the build area in Build, the rest where it always did.
 *
 * @param {string} href A path on the website.
 * @param {string} [fallback] The tab for everything that has no tab of its own.
 */
function webTabFor(href, fallback = 'challenges'){
    if(/^\/build(?:[/?#]|$)/.test(href)) return 'build'
    if(/^\/challenges(?:[/?#]|$)/.test(href)) return 'challenges'
    return fallback
}

/**
 * Show a tab. Selecting the tab that is already showing returns it to its start page.
 *
 * @param {string} tab One of home, challenges, stats, news or build.
 * @param {string=} path A path on the website to open in that tab.
 */
function showTab(tab, path){
    if(tab === 'map' && path){
        currentMapUrl = path
        ipcRenderer.sendSync('web:allowMap', path)
    }
    const again = tab === currentTab
    currentTab = tab
    document.getElementById('stage').classList.toggle('away', tab !== 'home')
    if(typeof TitleBar !== 'undefined') TitleBar.setCurrent(tab)
    // Hidden by visibility rather than display:none, which can stop a webview from painting.
    document.querySelectorAll('[data-tab-panel]').forEach(el => {
        el.toggleAttribute('data-tab-hidden', el.dataset.tabPanel !== tab)
    })
    if(tab === 'news'){
        if(typeof TitleBar !== 'undefined') TitleBar.setBadge('news', '')
        if(window.ionNewestArticle) localStorage.setItem('ion.lastSeenArticle', window.ionNewestArticle.slug)
    }
    renderImmersive()
    if(tab === 'home') return

    // A tab opened for the first time starts on the path itself: a second address set while the
    // first is still loading is dropped.
    const fresh = !webviews[tab]
    const view = ensureWebview(tab, path)
    if(path){
        if(!fresh) navigateWebview(view, path)
    } else if(again){
        navigateWebview(view, tabRoot(tab))
    }
}

function navigateWebview(view, path){
    const url = new URL(path, Web.url).toString()
    if(view.dataset.ready === 'true') view.loadURL(url)
    else view.setAttribute('src', url)
}

/* Web tabs */

function createCurtain(panel){
    const curtain = document.createElement('div')
    curtain.className = 'absolute inset-0 z-10 flex flex-col items-center justify-center gap-4 bg-ionGrayer text-sm text-neutral-400'
    curtain.innerHTML = `
        <span class="h-6 w-6 animate-spin rounded-full border-2 border-[#6E8CF0] border-t-transparent" data-curtain="spin"></span>
        <p data-curtain="text">${escapeHtml(Lang.queryJS('shell.loading', { host: Web.host }))}</p>
        <button data-curtain="retry" class="hidden rounded-lg bg-white/10 px-4 py-2 text-white hover:bg-white/20"></button>`
    panel.appendChild(curtain)

    return (state, message) => {
        curtain.classList.toggle('hidden', state === 'none')
        curtain.querySelector('[data-curtain="spin"]').classList.toggle('hidden', state !== 'loading')
        const retry = curtain.querySelector('[data-curtain="retry"]')
        retry.classList.toggle('hidden', state !== 'failed' && state !== 'locked')
        retry.textContent = Lang.queryJS(state === 'locked' ? 'shell.enterPassword' : 'shell.retry')
        if(message) curtain.querySelector('[data-curtain="text"]').textContent = message
    }
}

function lockCurtain(setCurtain){
    setCurtain('locked', Lang.queryJS('shell.locked', { host: Web.host }))
}

function ensureWebview(tab, path){
    if(webviews[tab]) return webviews[tab]
    const panel = document.querySelector(`[data-tab-panel="${tab}"]`)
    const setCurtain = createCurtain(panel)
    curtains[tab] = setCurtain
    if(webLocked) lockCurtain(setCurtain)

    const view = document.createElement('webview')
    view.setAttribute('partition', tab === 'map' ? MAP_PARTITION : Web.partition)
    if(tab !== 'map') view.setAttribute('preload', WEBBRIDGE_PRELOAD)
    view.setAttribute('webpreferences', 'contextIsolation=yes, sandbox=yes')
    view.setAttribute('src', new URL(path || tabRoot(tab), Web.url).toString())
    panel.appendChild(view)
    webviews[tab] = view

    view.addEventListener('dom-ready', () => {
        view.dataset.ready = 'true'
        // The first page of a tab can be one that has the whole window.
        renderImmersive()
    })
    // A locked tab has loaded the auth gate's 401 page, so it stays behind its curtain.
    view.addEventListener('did-stop-loading', () => { if(!webLocked) setCurtain('none') })
    view.addEventListener('did-fail-load', e => {
        // -3 (ERR_ABORTED) is a load replaced by another navigation, not a failure.
        if(!e.isMainFrame || e.errorCode === -3) return
        loggerShell.warn(`The ${tab} tab could not load ${e.validatedURL}: ${e.errorDescription}`)
        setCurtain('failed', Lang.queryJS('shell.unreachable', { host: Web.host }))
    })
    panel.querySelector('[data-curtain="retry"]').onclick = () => {
        webLocked = false
        ipcRenderer.send('web:authRetry')
        setCurtain('loading', Lang.queryJS('shell.loading', { host: Web.host }))
        view.reload()
    }
    view.addEventListener('ipc-message', e => onBridgeMessage(view, e.channel, e.args[0]))
    if(tab !== 'map'){
        // What a page asked for holds for that page only: the next one is judged by its own path.
        const moved = e => {
            if(e.isMainFrame === false) return
            const path = pathOf(view)
            if(path !== view.dataset.path) delete immersiveAsked[tab]
            view.dataset.path = path
            renderImmersive()
        }
        view.addEventListener('did-navigate', moved)
        view.addEventListener('did-navigate-in-page', moved)
        view.addEventListener('page-title-updated', () => renderImmersive())
    }
    return view
}

/* The whole window for one page */

/** The web editor (/build/<world>/edit) has the whole window without asking for it. */
const IMMERSIVE_PATH = /^\/build\/[^/]+\/edit\/?$/
/** What a tab's page asked for with ionLauncher.immersive(): true or false. Absent: go by its path. */
const immersiveAsked = {}
let immersive = false

function pathOf(view){
    try {
        const url = new URL(view.getURL())
        return url.origin === Web.origin ? url.pathname : ''
    } catch { return '' }
}

function wantsImmersive(tab){
    const view = webviews[tab]
    if(!view || tab === 'map' || view.dataset.ready !== 'true') return false
    const path = pathOf(view)
    if(!path) return false
    return immersiveAsked[tab] ?? IMMERSIVE_PATH.test(path)
}

/** Give the showing tab the whole window, or take it back. Leaving also leaves full screen. */
function renderImmersive(){
    const on = getCurrentView() === VIEWS.landing && currentTab !== 'home' && wantsImmersive(currentTab)
    if(on){
        // The site's titles end on its own name ("Castle · ION Network"); the window is the launcher's.
        const title = webviews[currentTab].getTitle().split(/\s[·|–—-]\s/)[0]
        document.getElementById('immersiveTitle').textContent = /^https?:/.test(title) ? '' : title
    }
    if(on === immersive) return
    immersive = on
    document.body.classList.toggle('is-immersive', on)
    document.body.classList.remove('tb-show')
    if(on) return
    // The navigation is back: its lit segment was last placed while it was out of sight.
    if(typeof TitleBar !== 'undefined') TitleBar.setCurrent(currentTab)
    if(document.body.classList.contains('is-fullscreen')) ipcRenderer.send('window:fullscreen', false)
}

/** Out of a page that has the whole window: one step back in its history, or up to the page above it. */
function leaveImmersive(){
    const view = webviews[currentTab]
    if(!view) return
    if(view.canGoBack()) return view.goBack()
    navigateWebview(view, pathOf(view).replace(/\/[^/]+\/?$/, '') || tabRoot(currentTab))
}

document.getElementById('immersiveBack').addEventListener('click', leaveImmersive)
document.getElementById('immersiveFull').addEventListener('click', () => ipcRenderer.send('window:fullscreen', 'toggle'))
ipcRenderer.on('window:fullscreenChanged', (_e, on) => {
    document.body.classList.toggle('is-fullscreen', !!on)
    document.body.classList.remove('tb-show')
    document.getElementById('immersiveFull').setAttribute('aria-pressed', String(!!on))
})
// In full screen the bar of a page that has the whole window slides away; the top edge brings it back.
{
    let hide = null
    const bar = document.getElementById('frameBar')
    const show = () => { clearTimeout(hide); document.body.classList.add('tb-show') }
    document.getElementById('frameReveal').addEventListener('mouseenter', show)
    bar.addEventListener('mouseenter', show)
    bar.addEventListener('mouseleave', () => { hide = setTimeout(() => document.body.classList.remove('tb-show'), 600) })
}

/* Play, asked for by the website */

/** The pause the friends list's Join leaves between picking a release and pressing Play. */
const PLAY_DELAY_MS = 900

/**
 * Start the network's release with the selected account, as the Play button does. Never over a
 * running or starting game.
 *
 * @returns {Promise<'started'|'running'|'unavailable'>}
 */
async function startNetworkRelease(){
    if(getCurrentView() !== VIEWS.landing) return 'unavailable'
    if(!GameState.canSwitch()) return 'running'
    const release = (typeof Slices !== 'undefined' ? Slices.releases() : []).find(r => r.net)
    if(!release || ConfigManager.getSelectedAccount() == null) return 'unavailable'
    await Slices.libraryPick(release.id)
    setTimeout(() => {
        if(GameState.canSwitch() && ConfigManager.getSelectedServer() === release.id) document.getElementById('launch_button').click()
    }, PLAY_DELAY_MS)
    return 'started'
}

/**
 * The website's `play()` (the world library's "Open in game" for a player who is offline: IONNexus
 * has left the join intent, the login lands them in the world). The Play tab shows the start.
 */
async function playFromWebsite(){
    const outcome = await startNetworkRelease()
    if(outcome === 'started') showTab('home')
    else showNote(Lang.queryJS(outcome === 'running' ? 'shell.play.running' : 'shell.play.unavailable'), false)
    return outcome
}

/** A short line from the launcher itself, beside the website's toasts. */
function showNote(text, good = true){
    const el = document.createElement('div')
    el.className = `ion-rise pointer-events-auto flex max-w-sm items-center gap-3 rounded-lg border px-4 py-3 text-left text-sm text-white shadow-[0_18px_40px_-14px_rgba(0,0,0,0.75)] ${good ? 'border-white/10 bg-ionGray' : 'border-red-400/40 bg-ionGray'}`
    el.setAttribute('role', 'status')
    el.innerHTML = `<span>${escapeHtml(text)}</span>`
    document.getElementById('ionToasts')?.appendChild(el)
    setTimeout(() => el.remove(), 10000)
}

/* The website bridge */

function onBridgeMessage(view, channel, payload){
    // Only the configured website may talk to the launcher.
    let origin
    try { origin = new URL(view.getURL()).origin } catch { return }
    if(origin !== Web.origin || payload == null || typeof payload !== 'object') return

    if(channel === 'web:report'){
        webState = {
            loggedIn: !!payload.loggedIn,
            username: typeof payload.username === 'string' ? payload.username : null,
            minecraftName: typeof payload.minecraftName === 'string' ? payload.minecraftName : null,
            balance: Number.isFinite(payload.balance) ? payload.balance : null
        }
        if(!webState.loggedIn) setBuildLast(null)
        renderWebState()
        promptForAccount()
    } else if(channel === 'web:toast' && typeof payload.text === 'string' && typeof payload.href === 'string'){
        showToast(payload.text, payload.href)
    } else if(channel === 'web:linkMinecraft' && Number.isInteger(payload.id)){
        linkMinecraftAccount().then(outcome => {
            view.send('web:linkMinecraftResult', { id: payload.id, ...outcome })
            // The asking page refreshes itself; the other tabs reload to show the linked account.
            if(outcome.ok) reloadWebTabs(view)
        })
    } else if(channel === 'web:play' && Number.isInteger(payload.id)){
        playFromWebsite()
            .catch(err => { loggerShell.warn('Could not start the game for the website.', err); return 'unavailable' })
            .then(outcome => view.send('web:playResult', { id: payload.id, outcome }))
    } else if(channel === 'web:immersive'){
        const tab = Object.keys(webviews).find(t => webviews[t] === view)
        if(!tab || tab === 'map') return
        immersiveAsked[tab] = payload.on === true
        renderImmersive()
    } else if(channel === 'web:closeLocalWorld' && typeof payload.world === 'string'){
        ipcRenderer.send('worlds:close', payload.world, view.getWebContentsId())
    } else if(channel === 'web:closeDroppedFile' && typeof payload.file === 'string'){
        ipcRenderer.send('worlds:closeFile', payload.file, view.getWebContentsId())
    } else if(channel === 'web:building'){
        setBuildLast(payload.world)
    } else if(Number.isInteger(payload.id) && Object.hasOwn(WORLD_QUESTIONS, channel)){
        // Progress finds its way back to the asking page by this name.
        const request = `${view.getWebContentsId()}:${payload.id}`
        worldRequests.set(request, { view, id: payload.id })
        WORLD_QUESTIONS[channel](view, payload, request)
            .catch(err => { loggerShell.warn(`Could not answer ${channel}.`, err); return undefined })
            .then(result => {
                worldRequests.delete(request)
                view.send('web:answer', { id: payload.id, result })
            })
    }
}

/* Worlds between this computer and the build server (worldshare.js in the main process) */

/** request name → the page waiting for it. */
const worldRequests = new Map()
ipcRenderer.on('worlds:progress', (_e, p) => {
    const waiting = worldRequests.get(p?.request)
    if(waiting) waiting.view.send('web:progress', { id: waiting.id, done: p.done, total: p.total })
})

/**
 * The game folders whose `saves` are the player's singleplayer worlds: every release's instance,
 * and a Minecraft outside the launcher (the one paired for settings sync, else the official one).
 *
 * @returns {Promise<{id: string, label: string, dir: string, version: ?string}[]>}
 */
async function gameFolders(){
    const path = require('path')
    const ExternalMC = require('./assets/js/externalmc')
    const folders = (typeof Slices !== 'undefined' ? Slices.releases() : []).map(r => ({
        id: r.id, label: r.name, version: r.version ?? null, dir: path.join(ConfigManager.getInstanceDirectory(), r.id)
    }))
    try {
        const paired = await ExternalMC.participantFor(ConfigManager.getExternalSync())
        const dir = paired?.dir ?? await ExternalMC.findVanillaDir()
        if(dir) folders.push({ id: 'outside', label: Lang.queryJS('shell.worlds.outside'), version: paired?.minecraftVersion ?? null, dir })
    } catch(err) {
        loggerShell.warn('Could not look for a Minecraft outside the launcher.', err)
    }
    return folders
}

const WORLD_QUESTIONS = {
    'web:takeDroppedFiles': view => ipcRenderer.invoke('worlds:takeFiles', view.getWebContentsId()),
    'web:saveSchematic': (_view, payload, request) => saveSchematicFromWebsite(payload, request),
    'web:localWorlds': async () => ipcRenderer.invoke('worlds:list', (await gameFolders()).map(({ id, label, dir }) => ({ id, label, dir }))),
    'web:openLocalWorld': async (view, payload, request) => {
        if(typeof payload.world !== 'string') return { error: 'gone' }
        return ipcRenderer.invoke('worlds:open', payload.world, view.getWebContentsId(), request)
    },
    'web:saveWorld': (_view, payload, request) => saveWorldFromWebsite(payload, request)
}

let savingWorld = false

/**
 * The website's `saveWorld()`: a world the build server exported, into the singleplayer worlds.
 * The page names the download and the world; where it goes the player says here.
 */
async function saveWorldFromWebsite(payload, request){
    if(typeof payload.url !== 'string') return { ok: false, reason: 'bad_url' }
    if(savingWorld) return { ok: false, reason: 'busy' }
    savingWorld = true
    try {
        const name = typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : Lang.queryJS('shell.worlds.unnamed')
        const version = typeof payload.mcVersion === 'string' ? payload.mcVersion.trim() : ''
        const folders = await gameFolders()
        if(folders.length === 0) return { ok: false, reason: 'failed' }
        const first = folders.find(f => version && f.version === version) ?? folders.find(f => f.id === 'outside') ?? folders[0]
        const target = await askWhereToSave(folders, first, {
            title: Lang.queryJS('shell.worlds.title', { name }),
            body: Lang.queryJS(version ? 'shell.worlds.bodyVersion' : 'shell.worlds.body', { version }),
            note: Lang.queryJS('shell.worlds.note'),
            save: Lang.queryJS('shell.worlds.save')
        })
        if(!target) return { ok: false, reason: 'cancelled' }
        const res = await ipcRenderer.invoke('worlds:save', { url: payload.url, name }, target.dir, request)
        if(res?.ok) showNote(Lang.queryJS('shell.worlds.saved', { name, where: target.label }))
        return res
    } finally {
        savingWorld = false
    }
}

/**
 * The website's `saveSchematic()`: a schematic from the shelf into a game folder's schematics.
 * The release that is selected is picked to begin with: it is the one the player is about to play.
 */
async function saveSchematicFromWebsite(payload, request){
    if(typeof payload.url !== 'string') return { ok: false, reason: 'bad_url' }
    if(savingWorld) return { ok: false, reason: 'busy' }
    savingWorld = true
    try {
        const name = typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : 'schematic'
        const folders = await gameFolders()
        if(folders.length === 0) return { ok: false, reason: 'failed' }
        const first = folders.find(f => f.id === ConfigManager.getSelectedServer()) ?? folders[0]
        const target = await askWhereToSave(folders, first, {
            title: Lang.queryJS('shell.worlds.schematicTitle', { name }),
            body: Lang.queryJS('shell.worlds.schematicBody'),
            note: Lang.queryJS('shell.worlds.schematicNote'),
            save: Lang.queryJS('shell.worlds.schematicSave')
        })
        if(!target) return { ok: false, reason: 'cancelled' }
        const res = await ipcRenderer.invoke('worlds:saveSchematic', { url: payload.url, name }, target.dir, request)
        if(res?.ok) showNote(Lang.queryJS('shell.worlds.schematicSaved', { file: res.file, where: target.label }))
        return res
    } finally {
        savingWorld = false
    }
}

/**
 * Schematics dropped onto the launcher (droptarget.js) go to the build area's shelf: the launcher
 * keeps a copy for the page, shows the Build tab and tells a page that is already there.
 *
 * @param {string[]} paths
 */
async function offerToBuildArea(paths){
    const res = await ipcRenderer.invoke('worlds:offerFiles', paths)
    if(res.refused?.length) showNote(Lang.queryJS('shell.worlds.dropRefused', { names: res.refused.map(r => r.name).join(', ') }), false)
    if(!res.taken) return
    showNote(res.taken === 1 ? Lang.queryJS('shell.worlds.dropTakenOne') : Lang.queryJS('shell.worlds.dropTaken', { n: res.taken }))
    // A page that is up hears of it; one that opens now asks for the files when it is there.
    const view = webviews.build
    if(getCurrentView() === VIEWS.settings && typeof Workspace !== 'undefined') Workspace.close('build')
    else if(getCurrentView() === VIEWS.landing && currentTab !== 'build') showTab('build')
    if(view?.dataset.ready === 'true') view.send('web:filesDropped')
}

/* Continue building */

const BUILD_LAST_KEY = 'ion.build.last'
/** The world the website last reported as the one being built, or null. Read by panels.js. */
window.ionBuildLast = null

/** A picture is drawn only from the website's own hosts. */
function sitePicture(url){
    try {
        const u = new URL(url)
        const site = new URL(Web.url)
        const local = h => h === 'localhost' || h === '127.0.0.1'
        if(local(site.hostname)) return local(u.hostname) && /^https?:$/.test(u.protocol) ? u.href : null
        const base = site.hostname.split('.').slice(-2).join('.')
        return u.protocol === 'https:' && (u.hostname === base || u.hostname.endsWith('.' + base)) ? u.href : null
    } catch {
        return null
    }
}

/**
 * Take what the build area reported (`ionLauncher.building`), keep it for the next start, and show
 * it: the Build tab's peek and a page in the Play tab's pager.
 *
 * @param {?{id: string, name: string, picture: ?string, editedAt: ?number}} world
 * @param {boolean} [keep] Write it down for the next start.
 */
function setBuildLast(world, keep = true){
    const ok = world != null && typeof world === 'object' && typeof world.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(world.id) && typeof world.name === 'string' && world.name.trim() !== ''
    const next = ok ? {
        id: world.id,
        name: world.name.trim().slice(0, 80),
        picture: typeof world.picture === 'string' ? sitePicture(world.picture) : null,
        editedAt: Number.isFinite(world.editedAt) && world.editedAt > 0 ? world.editedAt : null
    } : null
    if(JSON.stringify(next) === JSON.stringify(window.ionBuildLast)) return
    window.ionBuildLast = next
    if(keep){
        if(next) localStorage.setItem(BUILD_LAST_KEY, JSON.stringify(next))
        else localStorage.removeItem(BUILD_LAST_KEY)
    }
    renderBuildLast()
}

function renderBuildLast(){
    const b = window.ionBuildLast
    if(typeof TitleBar !== 'undefined'){
        TitleBar.setPeek('build', b ? {
            img: b.picture || (typeof Slices !== 'undefined' ? Slices.wallsFor(Slices.releases()[0]?.id)[0] : '') || '',
            kicker: Lang.queryJS('shell.worlds.buildKicker'),
            title: b.name,
            meta: b.editedAt ? Lang.queryJS('shell.worlds.buildMeta', { when: new Date(b.editedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) }) : '',
            path: `/build/${encodeURIComponent(b.id)}`
        } : null)
    }
    if(typeof Panels !== 'undefined') Panels.render()
}

/**
 * Ask which Minecraft gets a world or a schematic.
 *
 * @param {{id: string, label: string, dir: string, version: ?string}[]} folders
 * @param {Object} first The one picked to begin with.
 * @param {{title: string, body: string, note: string, save: string}} words
 * @returns {Promise<?{id: string, label: string, dir: string}>} null: the player said no.
 */
function askWhereToSave(folders, first, words){
    const t = (key, vars) => escapeHtml(Lang.queryJS(`shell.worlds.${key}`, vars))
    const root = document.createElement('div')
    root.className = 'dlg'
    root.hidden = true
    root.innerHTML = `
        <div class="dlg-card is-wide" role="dialog" aria-modal="true" aria-labelledby="saveWorldTitle">
            ${dialogHead('star', t('kicker'))}
            <h2 id="saveWorldTitle" class="dlg-title">${escapeHtml(words.title)}</h2>
            <p class="dlg-body">${escapeHtml(words.body)}</p>
            <ul class="dlg-list" role="radiogroup" aria-label="${t('pick')}">
                ${folders.map(f => `
                    <li><button type="button" class="dlg-row" role="radio" data-folder="${escapeHtml(f.id)}" aria-checked="${f === first}"${f === first ? ' selected' : ''}>
                        <span class="dlg-row-main">
                            <span class="dlg-row-title">${escapeHtml(f.label)}</span>
                            <span class="dlg-row-sub">${f.version ? t('folderVersion', { version: f.version }) : t('folderAny')}</span>
                        </span>
                        <svg class="dlg-row-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>
                    </button></li>`).join('')}
            </ul>
            <p class="dlg-note">${escapeHtml(words.note)}</p>
            <div class="dlg-actions">
                <button type="button" data-save="cancel" class="dlg-btn dlg-ghost">${t('cancel')}</button>
                <button type="button" data-save="go" class="dlg-btn dlg-primary">${escapeHtml(words.save)}</button>
            </div>
        </div>`
    return new Promise(resolve => {
        let picked = first
        const done = answer => {
            document.removeEventListener('keydown', onKey, true)
            closeDialog(root, () => root.remove())
            resolve(answer)
        }
        const onKey = e => { if(e.key === 'Escape'){ e.stopPropagation(); done(null) } }
        root.addEventListener('click', e => {
            const row = e.target.closest('[data-folder]')
            if(row){
                picked = folders.find(f => f.id === row.dataset.folder) ?? picked
                root.querySelectorAll('[data-folder]').forEach(el => {
                    el.toggleAttribute('selected', el === row)
                    el.setAttribute('aria-checked', String(el === row))
                })
            } else if(e.target.closest('[data-save="go"]')) done(picked)
            else if(e.target.closest('[data-save="cancel"]')) done(null)
        })
        document.addEventListener('keydown', onKey, true)
        document.body.appendChild(root)
        openDialog(root)
        root.querySelector('[data-save="go"]').focus()
    })
}

function renderWebState(){
    const coins = document.getElementById('frameCoins')
    const hasBalance = webState?.balance != null
    coins.classList.toggle('hidden', !hasBalance)
    coins.classList.toggle('flex', hasBalance)
    if(hasBalance) document.getElementById('frameCoinsValue').textContent = webState.balance.toLocaleString()
    if(typeof renderIonAccountTab === 'function') renderIonAccountTab()
}

/**
 * Settle a missing report: with no session cookie the site is signed out, whatever it says later.
 * A site that is signed in reports for itself.
 */
async function checkWebSession(){
    if(webState != null) return
    if(await ipcRenderer.invoke('web:hasSession') || webState != null) return
    webState = { loggedIn: false, username: null, minecraftName: null, balance: null }
    renderWebState()
}

/** Sign out of the website, then reload the open web tabs so they show the signed-out site. */
async function signOutOfWebsite(){
    await ipcRenderer.invoke('web:signOut')
    webState = { loggedIn: false, username: null, minecraftName: null, balance: null }
    renderWebState()
    for(const [tab, view] of Object.entries(webviews)){
        if(tab !== 'map' && view.dataset.ready === 'true') view.reload()
    }
}

/**
 * The onboarding signed in to the website with its own forms (ionaccount.js), which left the
 * session in the web tabs' cookie: reload the open tabs so they pick it up.
 *
 * @param {string|null} username The ION account's name.
 */
function signedInToWebsite(username){
    webState = { ...(webState || { balance: null, minecraftName: null }), loggedIn: true, username }
    renderWebState()
    reloadWebTabs()
}

/** Reload the open web tabs (not the live map), except `skip`. */
function reloadWebTabs(skip = null){
    for(const [tab, view] of Object.entries(webviews)){
        if(tab !== 'map' && view !== skip && view.dataset.ready === 'true') view.reload()
    }
}

/* Verifying the Minecraft account (mclink.js) */

let linking = null

/**
 * Verify the selected Minecraft account for the ION account signed in on the website. The
 * launcher asks the player first, in its own window, naming both accounts as the website and the
 * launcher know them; a page can start this, but not steer it.
 *
 * @returns {Promise<{ok: true, minecraftName: string} | {ok: false, reason: 'cancelled'|'busy'|'failed', error?: string}>}
 */
function linkMinecraftAccount(){
    if(linking) return Promise.resolve({ ok: false, reason: 'busy' })
    linking = runMinecraftLink()
        .catch(err => {
            loggerShell.error('Could not verify the Minecraft account.', err)
            ipcRenderer.invoke('web:linkCancel').catch(() => {})
            return linkFailed({ code: 'UNAVAILABLE' })
        })
        .finally(() => { linking = null })
    return linking
}

/** Show a two-button message card; resolves true for its acknowledge button, false for dismiss or Escape. */
function askInLauncher(content){
    return new Promise(resolve => {
        setOverlayContent(content)
        setOverlayHandler(() => { toggleOverlay(false); resolve(true) })
        setDismissHandler(() => { toggleOverlay(false); resolve(false) })
        toggleOverlay(true, true)
    })
}

function showLinkMessage(content){
    setOverlayContent({ kicker: Lang.queryJS('shell.link.kicker'), icon: 'account', acknowledge: Lang.queryJS('shell.link.ok'), ...content })
    setOverlayHandler(null)
    toggleOverlay(true)
}

/** Tell the player why it did not work: the website's own sentence, else the launcher's for the code. */
function linkFailed(res){
    const codes = ['SIGNED_OUT', 'NO_ACCOUNT', 'MOJANG', 'OFFLINE', 'RATE_LIMITED', 'EXPIRED']
    const error = res.error || Lang.queryJS(`shell.link.error.${codes.includes(res.code) ? res.code : 'UNAVAILABLE'}`)
    showLinkMessage({ tone: 'warn', title: Lang.queryJS('shell.link.failedTitle'), description: escapeHtml(error) })
    return { ok: false, reason: 'failed', error }
}

function linkAccount(){
    const a = ConfigManager.getSelectedAccount()
    return a?.uuid && a.accessToken ? { uuid: a.uuid, displayName: a.displayName, accessToken: a.accessToken } : null
}

async function runMinecraftLink(){
    if(!linkAccount()) return linkFailed({ code: 'NO_ACCOUNT' })
    // A login near its expiry is refreshed first. One that cannot be shows its own dialog (uibinder.js).
    if(typeof validateSelectedAccount === 'function' && await validateSelectedAccount() !== true){
        return { ok: false, reason: 'failed', error: Lang.queryJS('shell.link.error.MOJANG') }
    }
    const account = linkAccount()
    if(!account) return linkFailed({ code: 'NO_ACCOUNT' })

    const start = await ipcRenderer.invoke('web:linkStart')
    if(!start.ok) return linkFailed(start)
    const names = { minecraft: escapeHtml(account.displayName), ion: escapeHtml(start.username) }
    const kicker = Lang.queryJS('shell.link.kicker')
    const agreed = await askInLauncher({
        icon: 'account',
        kicker,
        title: Lang.queryJS('shell.link.title'),
        description: Lang.queryJS('shell.link.description', names),
        acknowledge: Lang.queryJS('shell.link.confirm'),
        dismiss: Lang.queryJS('shell.link.cancel')
    })
    if(!agreed){
        await ipcRenderer.invoke('web:linkCancel')
        return { ok: false, reason: 'cancelled' }
    }

    let res = await ipcRenderer.invoke('web:linkConfirm', account)
    if(res.code === 'LINKED_ELSEWHERE'){
        const move = await askInLauncher({
            tone: 'warn',
            icon: 'account',
            kicker,
            title: Lang.queryJS('shell.link.transferTitle'),
            description: res.existingUser
                ? Lang.queryJS('shell.link.transferDescription', { ...names, other: escapeHtml(res.existingUser) })
                : Lang.queryJS('shell.link.transferDescriptionUnnamed', names),
            acknowledge: Lang.queryJS('shell.link.transfer'),
            dismiss: Lang.queryJS('shell.link.cancel'),
            destructive: true
        })
        if(!move){
            await ipcRenderer.invoke('web:linkCancel')
            return { ok: false, reason: 'cancelled' }
        }
        res = await ipcRenderer.invoke('web:linkTransfer')
    }
    if(!res.ok) return linkFailed(res)

    webState = { ...(webState || { balance: null }), loggedIn: true, username: start.username, minecraftName: res.minecraftName || account.displayName }
    renderWebState()
    showLinkMessage({ tone: 'good', icon: 'check', title: Lang.queryJS('shell.link.doneTitle'), description: Lang.queryJS('shell.link.done', names) })
    return { ok: true, minecraftName: webState.minecraftName }
}

/* The ION account prompt */

/** Set once the user dismisses the prompt; it never shows again. */
const ACCOUNT_PROMPT_KEY = 'ion.accountPromptDismissed'
let accountPrompt = null
/** The prompt is offered at most once per start. */
let accountPromptOffered = false

/**
 * Invite a signed-out user to sign in to or create their ION account. Asked on the first report
 * from the website after start, and again on later starts until the user dismisses it.
 */
function promptForAccount(){
    if(webState?.loggedIn){
        accountPrompt?.remove()
        accountPrompt = null
        return
    }
    if(accountPromptOffered || localStorage.getItem(ACCOUNT_PROMPT_KEY)) return
    // Wait for the Play view, and for the website's password prompt to be answered.
    if(getCurrentView() !== VIEWS.landing || (authDialog && !authDialog.hidden)){
        setTimeout(promptForAccount, 2000)
        return
    }
    accountPromptOffered = true

    const t = key => escapeHtml(Lang.queryJS(`shell.account.${key}`))
    accountPrompt = document.createElement('div')
    accountPrompt.className = 'dlg'
    accountPrompt.hidden = true
    accountPrompt.innerHTML = `
        <div class="dlg-card is-wide" role="dialog" aria-modal="true" aria-labelledby="accountPromptTitle">
            ${dialogHead('star', t('kicker'))}
            <h2 id="accountPromptTitle" class="dlg-title">${t('title')}</h2>
            <p class="dlg-body">${t('description')}</p>
            <p class="dlg-note">${t('later')}</p>
            <div class="dlg-actions">
                <button type="button" data-account="dismiss" class="dlg-btn dlg-quiet">${t('dismiss')}</button>
                <span class="dlg-spacer"></span>
                <button type="button" data-account="register" class="dlg-btn dlg-ghost">${t('register')}</button>
                <button type="button" data-account="login" class="dlg-btn dlg-primary">${t('login')}</button>
            </div>
        </div>`
    const prompt = accountPrompt
    const close = () => {
        accountPrompt = null
        closeDialog(prompt, () => prompt.remove())
    }
    accountPrompt.querySelector('[data-account="dismiss"]').onclick = () => {
        localStorage.setItem(ACCOUNT_PROMPT_KEY, new Date().toISOString())
        close()
    }
    accountPrompt.querySelector('[data-account="register"]').onclick = () => { close(); showTab('challenges', '/auth/register') }
    accountPrompt.querySelector('[data-account="login"]').onclick = () => { close(); showTab('challenges', '/auth/login') }
    document.body.appendChild(accountPrompt)
    openDialog(accountPrompt)
}

function showToast(text, href){
    const toast = document.createElement('button')
    toast.className = 'ion-rise pointer-events-auto flex max-w-sm items-center gap-3 rounded-lg border border-white/10 bg-ionGray px-4 py-3 text-left text-sm text-white shadow-[0_18px_40px_-14px_rgba(0,0,0,0.75)] transition hover:border-white/30'
    toast.innerHTML = `<img src="assets/images/ion/gold_ingot.png" alt="" class="h-[18px] w-[18px]" style="image-rendering:pixelated"><span>${escapeHtml(text)}</span>`
    toast.onclick = () => {
        toast.remove()
        showTab(webTabFor(href), href)
    }
    document.getElementById('ionToasts').appendChild(toast)
    setTimeout(() => toast.remove(), 8000)
}

/* The Play view (slices.js) and the feed */

/** Called by landing.js when the selected server changes. */
function onSelectedServerChanged(){
    if(typeof Slices !== 'undefined') Slices.update()
    if(typeof Workspace !== 'undefined') Workspace.refreshGround()
}

/**
 * The newest blog posts (the game servers' announcement, the News badge and the News peek) and the
 * launcher news (the info panel's pager, panels.js).
 */
async function loadFeed(){
    try {
        // Fetched by the main process, which handles the website's basic auth (webauth.js).
        const res = await ipcRenderer.invoke('web:fetchJson', '/api/launcher/feed')
        if(!res.ok) throw new Error(`HTTP ${res.status}`)
        const articles = res.data?.articles ?? []
        window.ionNewestArticle = articles[0] ?? null
        // The approved launcher news, which takes turns with today's challenges in the info panel.
        window.ionLauncherNews = res.data?.launcherNews ?? null
        if(typeof Panels !== 'undefined') Panels.render()
        if(typeof Slices !== 'undefined') Slices.refill()
        if(articles.length === 0) return
        const seen = localStorage.getItem('ion.lastSeenArticle')
        const unread = seen ? articles.findIndex(a => a.slug === seen) : articles.length
        const n = unread < 0 ? articles.length : unread
        TitleBar.setBadge('news', n > 0 ? Lang.queryJS('shell.newCount', { n }) : '')
        const a = articles[0]
        TitleBar.setPeek('news', {
            img: a.cover || Slices.wallsFor(Slices.releases()[0]?.id)[0],
            kicker: Lang.queryJS('shell.newsKicker', { date: a.publishedAt ? new Date(a.publishedAt).toLocaleDateString(undefined, { day: '2-digit', month: 'short' }).toUpperCase() : '' }),
            title: a.title,
            meta: n > 0 ? Lang.queryJS('shell.unreadCount', { n }) : ''
        })
    } catch(err) {
        loggerShell.warn('Could not load the launcher feed.', err)
    }
}

/* The website's password prompt (see webauth.js) */

let authDialog = null

function showAuthDialog({ host, failed }){
    if(!authDialog){
        const t = key => escapeHtml(Lang.queryJS(`shell.auth.${key}`))
        authDialog = document.createElement('div')
        authDialog.className = 'dlg'
        authDialog.hidden = true
        authDialog.innerHTML = `
            <form class="dlg-card" role="dialog" aria-modal="true" aria-labelledby="authDialogTitle" autocomplete="off">
                ${dialogHead('lock', t('kicker'))}
                <h2 id="authDialogTitle" class="dlg-title" data-auth="title"></h2>
                <p class="dlg-body">${t('description')}</p>
                <p data-auth="error" class="dlg-alert" hidden>${t('error')}</p>
                <label class="dlg-field">${t('username')}<input name="username" required class="dlg-input"></label>
                <label class="dlg-field">${t('password')}<input name="password" type="password" class="dlg-input"></label>
                <label class="dlg-check"><input name="remember" type="checkbox" checked> ${t('remember')}</label>
                <div class="dlg-actions">
                    <button type="button" data-auth="cancel" class="dlg-btn dlg-ghost">${t('cancel')}</button>
                    <button type="submit" data-auth="submit" class="dlg-btn dlg-primary">${t('submit')}</button>
                </div>
            </form>`
        const form = authDialog.querySelector('form')
        form.onsubmit = e => {
            e.preventDefault()
            authDialog.querySelector('[data-auth="submit"]').disabled = true
            ipcRenderer.send('web:authSubmit', {
                username: form.username.value,
                password: form.password.value,
                remember: form.remember.checked
            })
        }
        authDialog.querySelector('[data-auth="cancel"]').onclick = () => ipcRenderer.send('web:authSubmit', null)
        document.body.appendChild(authDialog)
    }
    authDialog.querySelector('[data-auth="title"]').textContent = Lang.queryJS('shell.auth.title', { host })
    authDialog.querySelector('[data-auth="error"]').hidden = !failed
    authDialog.querySelector('[data-auth="submit"]').disabled = false
    openDialog(authDialog)
    const form = authDialog.querySelector('form')
    if(failed) form.password.select()
    else (form.username.value ? form.password : form.username).focus()
}

function hideAuthDialog(){
    if(authDialog && !authDialog.hidden) closeDialog(authDialog)
}

ipcRenderer.on('web:authRequest', (_e, request) => showAuthDialog(request))
ipcRenderer.on('web:authAccepted', () => {
    hideAuthDialog()
    webLocked = false
    loadFeed()
})
ipcRenderer.on('web:authCancelled', () => {
    hideAuthDialog()
    webLocked = true
    Object.values(curtains).forEach(lockCurtain)
})

/* Wiring */

// Any element can open a tab, optionally at a path: <button data-tab-link="news" data-tab-path="/blog/x">.
document.addEventListener('click', e => {
    const link = e.target.closest('[data-tab-link]')
    if(!link) return
    e.preventDefault()
    if(getCurrentView() !== VIEWS.landing) return
    showTab(link.dataset.tabLink, link.dataset.tabPath)
})

// Images and links are not meant to be dragged, and on some Linux systems a drag-and-drop the
// compositor never completes leaves the window ignoring the mouse. Dropping files into the
// Settings drop zones is unaffected.
document.addEventListener('dragstart', e => {
    if(e.target instanceof Element && e.target.closest('img, a') && !e.target.closest('[draggable="true"]')){
        e.preventDefault()
    }
}, true)

// Ctrl/Cmd + 1..5 switch tabs.
document.addEventListener('keydown', e => {
    if(!(e.ctrlKey || e.metaKey) || getCurrentView() !== VIEWS.landing) return
    const tab = ['home', 'challenges', 'stats', 'news', 'build'][parseInt(e.key, 10) - 1]
    if(tab){
        e.preventDefault()
        showTab(tab)
    }
})

// The world last built in, as it was when the launcher closed; the build area corrects it when it opens.
setTimeout(() => {
    try { setBuildLast(JSON.parse(localStorage.getItem(BUILD_LAST_KEY) ?? 'null'), false) } catch { /* nothing kept */ }
}, 0)

loadFeed()
// Open the Challenges tab in the background so the coin balance shows from the start.
setTimeout(() => ensureWebview('challenges'), 1500)
