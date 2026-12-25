const remoteMain = require('@electron/remote/main')
remoteMain.initialize()

// Requirements
const { app, BrowserWindow, ipcMain, Menu, nativeImage, net, Notification, protocol, safeStorage, screen, session, shell } = require('electron')
const autoUpdater                       = require('electron-updater').autoUpdater
const ejse                              = require('ejs-electron')
const fs                                = require('fs')
const isDev                             = require('./app/assets/js/isdev')
const path                              = require('path')
const semver                            = require('semver')
const { pathToFileURL }                 = require('url')
const { AZURE_CLIENT_ID, MSFT_OPCODE, MSFT_REPLY_TYPE, MSFT_ERROR, SHELL_OPCODE } = require('./app/assets/js/ipcconstants')
const LangLoader                        = require('./app/assets/js/langloader')
const Web                               = require('./app/assets/js/weburl')
const WebAuth                           = require('./app/assets/js/webauth')
const MinecraftLink                     = require('./app/assets/js/mclink')
const Friends                           = require('./app/assets/js/friends')
const { createWallStore }               = require('./app/assets/js/wallstore')
const DesktopEntry                      = require('./app/assets/js/desktopentry')
const DeepLink                          = require('./app/assets/js/deeplink')
const WorldShare                        = require('./app/assets/js/worldshare')
const GameProcess                       = require('./app/assets/js/gameprocess')

/*
 * ionlauncher:// links (deeplink.js, docs/deep-links.md). One launcher at a time: a second start,
 * which is how Windows and Linux deliver a link to a running launcher, hands its command line to
 * the first and quits. macOS delivers links through open-url instead.
 */
if(!app.requestSingleInstanceLock()){
    // Exit, not quit: the link has been handed over, and nothing below may open a second window.
    app.exit(0)
}
/** A link that arrived before the Play view could take it. */
let pendingLink = DeepLink.parseLink(DeepLink.linkFromArgv(process.argv))
function receiveLink(raw){
    const request = DeepLink.parseLink(raw)
    if(!request) return
    if(win){
        if(win.isMinimized()) win.restore()
        win.show()
        win.focus()
    }
    pendingLink = request
    // The Play view asks for it on load (deeplink:take); one that is already up hears it now.
    if(win && !win.isDestroyed()) win.webContents.send('deeplink:arrived')
}
app.on('second-instance', (_e, argv) => {
    const raw = DeepLink.linkFromArgv(argv)
    if(raw) receiveLink(raw)
    else if(win){
        if(win.isMinimized()) win.restore()
        win.focus()
    }
})
app.on('will-finish-launching', () => {
    app.on('open-url', (e, raw) => {
        e.preventDefault()
        receiveLink(raw)
    })
})
ipcMain.handle('deeplink:take', () => {
    const request = pendingLink
    pendingLink = null
    return request
})
// Registered only by an installed launcher: a development run must not take the links from it.
// Linux reads the scheme from the desktop entry (desktopentry.js), set as the default here.
app.on('ready', () => {
    if(!app.isPackaged) return
    // After the other ready handlers, so the desktop entry it names exists on a first start.
    setTimeout(() => {
        try {
            if(!app.isDefaultProtocolClient(DeepLink.PROTOCOL)) app.setAsDefaultProtocolClient(DeepLink.PROTOCOL)
        } catch(err) {
            LoggerUtil.getLogger('DeepLink').warn('Could not register the ionlauncher:// links.', err)
        }
    }, 0)
})

// A development run names its windows apart from an installed launcher (desktopentry.js).
if(process.platform === 'linux' && !app.isPackaged) app.setDesktopName(`${DesktopEntry.DEV_ID}.desktop`)
const { LoggerUtil }                    = require('helios-core')

// Setup Lang
LangLoader.setupLanguage()

let betaChannel = null

/**
 * Choose the update channel. Betas are published as GitHub pre-releases (e.g. 2.3.0-beta.1).
 *
 * @param {boolean} beta True to receive beta versions, false for stable releases only.
 * @returns {boolean} Whether the channel changed.
 */
function setUpdateChannel(beta){
    const changed = betaChannel !== null && betaChannel !== beta
    betaChannel = beta
    autoUpdater.allowPrerelease = beta
    // Leaving the beta means installing the latest stable release, which is an older version.
    autoUpdater.allowDowngrade = !beta && semver.prerelease(app.getVersion()) != null
    return changed
}

// Setup auto updater.
function initAutoUpdater(event, data) {

    setUpdateChannel(!!data)

    if(isDev){
        autoUpdater.autoInstallOnAppQuit = false
        autoUpdater.updateConfigPath = path.join(__dirname, 'dev-app-update.yml')
    }
    if(process.platform === 'darwin'){
        autoUpdater.autoDownload = false
    }
    autoUpdater.on('update-available', (info) => {
        event.sender.send('autoUpdateNotification', 'update-available', info)
    })
    autoUpdater.on('update-downloaded', (info) => {
        event.sender.send('autoUpdateNotification', 'update-downloaded', info)
    })
    autoUpdater.on('update-not-available', (info) => {
        event.sender.send('autoUpdateNotification', 'update-not-available', info)
    })
    autoUpdater.on('checking-for-update', () => {
        event.sender.send('autoUpdateNotification', 'checking-for-update')
    })
    autoUpdater.on('download-progress', (progress) => {
        const { percent, bytesPerSecond, transferred, total } = progress
        event.sender.send('autoUpdateNotification', 'download-progress', { percent, bytesPerSecond, transferred, total })
    })
    autoUpdater.on('error', (err) => {
        event.sender.send('autoUpdateNotification', 'realerror', updateErrorInfo(err))
    })
}

/**
 * An Error loses its code when it crosses IPC, so send the fields the renderer reads.
 */
function updateErrorInfo(err){
    return { code: err?.code ?? null, message: err?.message ?? String(err) }
}

// Open channel to listen for update actions.
ipcMain.on('autoUpdateAction', (event, arg, data) => {
    switch(arg){
        case 'initAutoUpdater':
            console.log('Initializing auto updater.')
            initAutoUpdater(event, data)
            event.sender.send('autoUpdateNotification', 'ready')
            break
        case 'checkForUpdate':
            autoUpdater.checkForUpdates()
                .then(result => {
                    // Null means the updater skipped the check (e.g. not a packaged build) and
                    // fires no event, which would leave the button on "Checking..".
                    if(result == null){
                        event.sender.send('autoUpdateNotification', 'update-not-available')
                    }
                })
                .catch(err => {
                    event.sender.send('autoUpdateNotification', 'realerror', updateErrorInfo(err))
                })
            break
        case 'allowPrereleaseChange':
            // Sent on every settings save; check for updates only when the channel changed.
            if(setUpdateChannel(!!data) && !isDev){
                autoUpdater.checkForUpdates()
                    .catch(err => {
                        event.sender.send('autoUpdateNotification', 'realerror', updateErrorInfo(err))
                    })
            }
            break
        case 'installUpdateNow':
            autoUpdater.quitAndInstall()
            break
        default:
            console.log('Unknown argument', arg)
            break
    }
})
// Redirect distribution index event from preloader to renderer.
ipcMain.on('distributionIndexDone', (event, res) => {
    event.sender.send('distributionIndexDone', res)
})

// Handle trash item.
ipcMain.handle(SHELL_OPCODE.TRASH_ITEM, async (event, ...args) => {
    try {
        await shell.trashItem(args[0])
        return {
            result: true
        }
    } catch(error) {
        return {
            result: false,
            error: error
        }
    }
})

// Hardware acceleration stays on: the web tabs are far too expensive to draw in software.
// Chromium falls back to software rendering by itself if the GPU process fails; set
// ION_DISABLE_GPU=1 to force it on a machine whose driver misdraws instead of crashing.
if(process.env.ION_DISABLE_GPU === '1'){
    app.disableHardwareAcceleration()
}


const REDIRECT_URI_PREFIX = 'https://login.microsoftonline.com/common/oauth2/nativeclient?'

// Microsoft Auth Login
let msftAuthWindow
let msftAuthSuccess
let msftAuthViewSuccess
let msftAuthViewOnClose
ipcMain.on(MSFT_OPCODE.OPEN_LOGIN, (ipcEvent, ...arguments_) => {
    if (msftAuthWindow) {
        ipcEvent.reply(MSFT_OPCODE.REPLY_LOGIN, MSFT_REPLY_TYPE.ERROR, MSFT_ERROR.ALREADY_OPEN, msftAuthViewOnClose)
        return
    }
    msftAuthSuccess = false
    msftAuthViewSuccess = arguments_[0]
    msftAuthViewOnClose = arguments_[1]
    msftAuthWindow = new BrowserWindow({
        title: LangLoader.queryJS('index.microsoftLoginTitle'),
        backgroundColor: '#222222',
        width: 520,
        height: 600,
        frame: true,
        icon: getPlatformIcon('SealCircle')
    })

    msftAuthWindow.on('closed', () => {
        msftAuthWindow = undefined
    })

    msftAuthWindow.on('close', () => {
        if(!msftAuthSuccess) {
            ipcEvent.reply(MSFT_OPCODE.REPLY_LOGIN, MSFT_REPLY_TYPE.ERROR, MSFT_ERROR.NOT_FINISHED, msftAuthViewOnClose)
        }
    })

    msftAuthWindow.webContents.on('did-navigate', (_, uri) => {
        if (uri.startsWith(REDIRECT_URI_PREFIX)) {
            let queryMap = {}
            
            new URL(uri).searchParams.forEach((v, k) => {
                queryMap[k] = v
            })

            ipcEvent.reply(MSFT_OPCODE.REPLY_LOGIN, MSFT_REPLY_TYPE.SUCCESS, queryMap, msftAuthViewSuccess)

            msftAuthSuccess = true
            msftAuthWindow.close()
            msftAuthWindow = null
        }
    })

    msftAuthWindow.removeMenu()
    msftAuthWindow.loadURL(`https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize?prompt=select_account&client_id=${AZURE_CLIENT_ID}&response_type=code&scope=XboxLive.signin%20offline_access&redirect_uri=https://login.microsoftonline.com/common/oauth2/nativeclient`)
})

// Microsoft Auth Logout
let msftLogoutWindow
let msftLogoutSuccess
let msftLogoutSuccessSent
ipcMain.on(MSFT_OPCODE.OPEN_LOGOUT, (ipcEvent, uuid, isLastAccount) => {
    if (msftLogoutWindow) {
        ipcEvent.reply(MSFT_OPCODE.REPLY_LOGOUT, MSFT_REPLY_TYPE.ERROR, MSFT_ERROR.ALREADY_OPEN)
        return
    }

    msftLogoutSuccess = false
    msftLogoutSuccessSent = false
    msftLogoutWindow = new BrowserWindow({
        title: LangLoader.queryJS('index.microsoftLogoutTitle'),
        backgroundColor: '#222222',
        width: 520,
        height: 600,
        frame: true,
        icon: getPlatformIcon('SealCircle')
    })

    msftLogoutWindow.on('closed', () => {
        msftLogoutWindow = undefined
    })

    msftLogoutWindow.on('close', () => {
        if(!msftLogoutSuccess) {
            ipcEvent.reply(MSFT_OPCODE.REPLY_LOGOUT, MSFT_REPLY_TYPE.ERROR, MSFT_ERROR.NOT_FINISHED)
        } else if(!msftLogoutSuccessSent) {
            msftLogoutSuccessSent = true
            ipcEvent.reply(MSFT_OPCODE.REPLY_LOGOUT, MSFT_REPLY_TYPE.SUCCESS, uuid, isLastAccount)
        }
    })
    
    msftLogoutWindow.webContents.on('did-navigate', (_, uri) => {
        if(uri.startsWith('https://login.microsoftonline.com/common/oauth2/v2.0/logoutsession')) {
            msftLogoutSuccess = true
            setTimeout(() => {
                if(!msftLogoutSuccessSent) {
                    msftLogoutSuccessSent = true
                    ipcEvent.reply(MSFT_OPCODE.REPLY_LOGOUT, MSFT_REPLY_TYPE.SUCCESS, uuid, isLastAccount)
                }

                if(msftLogoutWindow) {
                    msftLogoutWindow.close()
                    msftLogoutWindow = null
                }
            }, 5000)
        }
    })
    
    msftLogoutWindow.removeMenu()
    msftLogoutWindow.loadURL('https://login.microsoftonline.com/common/oauth2/v2.0/logout')
})

// Keep a global reference of the window object, if you don't, the window will
// be closed automatically when the JavaScript object is garbage collected.
let win

/**
 * The wallpaper cache (wallstore.js). Created with the first window; the IPC handler is registered
 * once here because createWindow can run again (macOS re-opens a window on activate).
 */
let walls = null
let wallsReady = Promise.resolve()
ipcMain.handle('wallpapers:list', async () => {
    await wallsReady
    return walls ? walls.list() : { releases: {} }
})

function startWallpapers(win){
    if(!walls){
        walls = createWallStore({
            dir: path.join(app.getPath('userData'), 'wallpapers'),
            fetchJson: async (p) => {
                const res = await WebAuth.fetchWeb(p)
                return res.ok ? res.json() : null
            },
            fetchBytes: async (p) => {
                const res = await WebAuth.fetchWeb(p)
                return res.ok ? Buffer.from(await res.arrayBuffer()) : null
            },
            onChange: (list) => {
                for(const w of BrowserWindow.getAllWindows()){
                    if(!w.isDestroyed()) w.webContents.send('wallpapers:changed', list)
                }
            },
            logger: LoggerUtil.getLogger('WallStore')
        })
        wallsReady = walls.open().catch(err => LoggerUtil.getLogger('WallStore').error('Wallpaper cache unavailable.', err))
        setInterval(() => walls.sync(), 30 * 60 * 1000)
    }
    win.webContents.once('did-finish-load', () => {
        setTimeout(() => wallsReady.then(() => walls.sync()), 4000)
    })
}

/**
 * Whether the windows use the system's title bar and borders (settings.launcher.nativeFrame).
 * Read from config.json here because ConfigManager lives in the renderer; it is read once,
 * at window creation, so a change applies after a restart.
 */
function readNativeFrame(){
    return readLauncherFlag('nativeFrame')
}

/** A true/false setting under settings.launcher in config.json; false when it cannot be read. */
function readLauncherFlag(key){
    try {
        const config = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'config.json'), 'utf-8'))
        return config?.settings?.launcher?.[key] === true
    } catch {
        return false
    }
}

/*
 * No animations (settings.launcher.reduceMotion). The pages render with it from the ejs data, so
 * there is no flash of motion on load; a change in settings comes here and goes to every open
 * window (motion.js), and to the ejs data for windows opened later.
 */
ipcMain.on('app:reduceMotion', (_e, on) => {
    ejse.data('reduceMotion', !!on)
    for(const w of BrowserWindow.getAllWindows()){
        if(!w.isDestroyed()) w.webContents.send('app:reduceMotion', !!on)
    }
})

ipcMain.on('app:relaunch', () => {
    app.relaunch()
    app.quit()
})

function createWindow() {

    const nativeFrame = readNativeFrame()

    win = new BrowserWindow({
        width: 1180,
        height: 740,
        minWidth: 980,
        minHeight: 620,
        icon: getPlatformIcon('SealCircle'),
        frame: nativeFrame,
        webPreferences: {
            preload: path.join(__dirname, 'app', 'assets', 'js', 'preloader.js'),
            nodeIntegration: true,
            contextIsolation: false,
            // The web tabs; see "Web tabs" below.
            webviewTag: true
        },
        backgroundColor: '#1E212B'
    })
    remoteMain.enable(win.webContents)
    WebAuth.init(win)
    // The friends system (app/assets/js/friends): registers its IPC handlers once.
    Friends.init({ app, ipcMain, BrowserWindow, safeStorage, webAuth: WebAuth, web: Web, appDir: path.join(__dirname, 'app'), host: win, nativeFrame, logger: LoggerUtil.getLogger('Friends'), Notification })
    startWallpapers(win)

    const data = {
        bkid: Math.floor((Math.random() * fs.readdirSync(path.join(__dirname, 'app', 'assets', 'images', 'backgrounds')).length)),
        lang: (str, placeHolders) => LangLoader.queryEJS(str, placeHolders),
        // The system draws the title bar and its buttons; the launcher's bar keeps only its navigation.
        nativeFrame,
        // Every page starts with animations off (motion.css) when the player turned them off.
        reduceMotion: readLauncherFlag('reduceMotion')
    }
    Object.entries(data).forEach(([key, val]) => ejse.data(key, val))

    win.loadURL(pathToFileURL(path.join(__dirname, 'app', 'app.ejs')).toString())

    /*win.once('ready-to-show', () => {
        win.show()
    })*/

    win.removeMenu()

    win.resizable = true

    // Full screen (F11, or the button a full-window page gets): the renderer draws its title bar to match.
    const tellFullScreen = () => {
        if(win && !win.isDestroyed()) win.webContents.send('window:fullscreenChanged', win.isFullScreen())
    }
    win.on('enter-full-screen', tellFullScreen)
    win.on('leave-full-screen', tellFullScreen)

    win.on('closed', () => {
        win = null
    })
}

/** @param {boolean|'toggle'} want */
function setFullScreen(want){
    if(!win || win.isDestroyed()) return
    win.setFullScreen(want === 'toggle' ? !win.isFullScreen() : want === true)
}
ipcMain.on('window:fullscreen', (e, want) => {
    if(win && e.sender === win.webContents) setFullScreen(want)
})

function createMenu() {
    
    if(process.platform === 'darwin') {

        // Extend default included application menu to continue support for quit keyboard shortcut
        let applicationSubMenu = {
            label: 'Application',
            submenu: [{
                label: 'About Application',
                selector: 'orderFrontStandardAboutPanel:'
            }, {
                type: 'separator'
            }, {
                label: 'Quit',
                accelerator: 'Command+Q',
                click: () => {
                    app.quit()
                }
            }]
        }

        // New edit menu adds support for text-editing keyboard shortcuts
        let editSubMenu = {
            label: 'Edit',
            submenu: [{
                label: 'Undo',
                accelerator: 'CmdOrCtrl+Z',
                selector: 'undo:'
            }, {
                label: 'Redo',
                accelerator: 'Shift+CmdOrCtrl+Z',
                selector: 'redo:'
            }, {
                type: 'separator'
            }, {
                label: 'Cut',
                accelerator: 'CmdOrCtrl+X',
                selector: 'cut:'
            }, {
                label: 'Copy',
                accelerator: 'CmdOrCtrl+C',
                selector: 'copy:'
            }, {
                label: 'Paste',
                accelerator: 'CmdOrCtrl+V',
                selector: 'paste:'
            }, {
                label: 'Select All',
                accelerator: 'CmdOrCtrl+A',
                selector: 'selectAll:'
            }]
        }

        // Bundle submenus into a single template and build a menu object with it
        let menuTemplate = [applicationSubMenu, editSubMenu]
        let menuObject = Menu.buildFromTemplate(menuTemplate)

        // Assign it to the application
        Menu.setApplicationMenu(menuObject)

    }

}

function getPlatformIcon(filename){
    let ext
    switch(process.platform) {
        case 'win32':
            ext = 'ico'
            break
        case 'darwin':
        case 'linux':
        default:
            ext = 'png'
            break
    }

    return path.join(__dirname, 'app', 'assets', 'images', `${filename}.${ext}`)
}

/*
 * Web tabs.
 *
 * Some tabs show the configured website (see weburl.js) in <webview>s. Whatever a page asks for,
 * a webview gets only our preload and no Node.js, may only load the website and the sign-in
 * providers it redirects through, and sends every other link and new window to the system
 * browser. The website recognises the launcher by the `IONLauncher/<version>` token in the user
 * agent. See docs/website-integration.md.
 */
const WEBBRIDGE_PRELOAD = path.join(__dirname, 'app', 'assets', 'js', 'webbridge.js')
/** OAuth providers whose sign-in pages may open inside a web tab. */
const SIGN_IN_HOSTS = ['discord.com']

function isLocalHost(hostname){
    return hostname === 'localhost' || hostname === '127.0.0.1'
}

const MAP_PARTITION = 'persist:ionmap'
/** Origins of the releases' live maps, handed over by the renderer when a map tab opens. */
const mapOrigins = new Set()
// Synchronous: the renderer attaches the map's webview right after, and the origin must be known by then.
ipcMain.on('web:allowMap', (e, url) => {
    try {
        const u = new URL(url)
        if(u.protocol === 'https:' || u.protocol === 'http:') mapOrigins.add(u.origin)
    } catch { /* not a URL */ }
    e.returnValue = true
})
const isMapUrl = url => { try { return mapOrigins.has(new URL(url).origin) } catch { return false } }

function allowedInWebview(url){
    let u
    try { u = new URL(url) } catch { return false }
    if(u.origin === Web.origin) return true
    if(u.protocol === 'https:' && SIGN_IN_HOSTS.some(h => u.hostname === h || u.hostname.endsWith('.' + h))) return true
    // The site's own subdomains (an API host, for example), or any local port in development.
    const site = new URL(Web.url).hostname
    if(isLocalHost(site)) return isLocalHost(u.hostname)
    const base = site.split('.').slice(-2).join('.')
    return u.hostname === base || u.hostname.endsWith('.' + base)
}

app.on('ready', () => {
    const web = session.fromPartition(Web.partition)
    web.setUserAgent(`${web.getUserAgent()} IONLauncher/${app.getVersion()}`)
})

/*
 * Worlds between this computer and the build server (worldshare.js). A packed save is served to
 * the website's pages as ionworld://local/<token>/world.zip, on the web tabs' session only. The
 * scheme has to be fetchable from an https page and its workers, with byte ranges, hence the
 * privileges. The handlers below answer the launcher's own window only (shell.js), which has
 * already checked that the asking page is the website.
 */
protocol.registerSchemesAsPrivileged([
    { scheme: WorldShare.SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }
])
let worldShare = null
app.on('ready', () => {
    worldShare = WorldShare.createWorldShare({
        // On a disk, not in the system's temp folder, which is memory on many Linux systems.
        tempDir: path.join(app.getPath('userData'), 'worldshare'),
        siteOrigin: () => Web.origin,
        siteUrl: () => Web.url,
        fetch: (url, init) => net.fetch(url, init),
        dirsInUse: () => GameProcess.dirsInUse(),
        logger: LoggerUtil.getLogger('WorldShare')
    })
    session.fromPartition(Web.partition).protocol.handle(WorldShare.SCHEME, request => worldShare.respond(request))
})
app.on('will-quit', () => worldShare?.dispose())

const fromLauncher = e => win != null && !win.isDestroyed() && e.sender === win.webContents
/** Progress to the launcher's window, a few times a second at most, and always the last step. */
function progressTo(request){
    let last = 0
    return (done, total) => {
        const now = Date.now()
        if(done < total && now - last < 120) return
        last = now
        if(win && !win.isDestroyed()) win.webContents.send('worlds:progress', { request, done, total })
    }
}
ipcMain.handle('worlds:list', (e, sources) => fromLauncher(e) ? worldShare.list(Array.isArray(sources) ? sources : []) : [])
ipcMain.handle('worlds:open', (e, key, owner, request) => fromLauncher(e) ? worldShare.openWorld(String(key), owner, progressTo(request)) : { error: 'failed' })
ipcMain.on('worlds:close', (e, key, owner) => { if(fromLauncher(e)) worldShare.closeWorld(String(key), owner) })
ipcMain.handle('worlds:save', (e, world, gameDir, request) => fromLauncher(e) ? worldShare.saveWorld(world, String(gameDir), progressTo(request)) : { ok: false, reason: 'failed' })
// Schematics: files dropped onto the launcher for the shelf, and one from the shelf into a game folder.
ipcMain.handle('worlds:offerFiles', (e, paths) => fromLauncher(e) ? worldShare.offerFiles(paths) : { taken: 0, refused: [] })
ipcMain.handle('worlds:takeFiles', (e, owner) => fromLauncher(e) ? worldShare.takeFiles(owner) : [])
ipcMain.on('worlds:closeFile', (e, id, owner) => { if(fromLauncher(e)) worldShare.closeFile(String(id), owner) })
ipcMain.handle('worlds:saveSchematic', (e, file, gameDir, request) => fromLauncher(e) ? worldShare.saveSchematic(file, String(gameDir), progressTo(request)) : { ok: false, reason: 'failed' })

// Sign out of the website: it keeps its login in localStorage, mirrored into the ion_session
// cookie (the site's src/lib/auth/session.ts). The web tabs are reloaded by the renderer after.
// Whether the website's session cookie is there at all. Without it the site is signed out; with
// it, who is signed in is left to the site's own report (shell.js).
ipcMain.handle('web:hasSession', async () => {
    const cookies = await session.fromPartition(Web.partition).cookies.get({ url: Web.url, name: 'ion_session' })
    return cookies.some(c => c.value)
})

ipcMain.handle('web:signOut', async () => {
    const web = session.fromPartition(Web.partition)
    await web.cookies.remove(Web.url, 'ion_session')
    await web.clearStorageData({ origin: Web.origin, storages: ['localstorage', 'cookies'] })
})

// Sign in to the website from the onboarding's own forms (ionaccount.js) through the site's
// /api/launcher/account/* routes. A session is handed to the web tabs as the ion_session cookie,
// which the site adopts into its localStorage; the token itself never reaches the renderer.
const ACCOUNT_ROUTES = {
    login: '/api/launcher/account/login',
    register: '/api/launcher/account/register',
    twoFactor: '/api/launcher/account/2fa',
    discord: '/api/launcher/account/discord'
}

async function accountRequest(action, body){
    let res
    try {
        res = await WebAuth.fetchJson(ACCOUNT_ROUTES[action], { method: 'POST', body })
    } catch {
        return { ok: false, code: 'UNAVAILABLE' }
    }
    const data = res.data || {}
    if(!res.ok) return { ok: false, status: res.status, error: res.error, code: res.code, gate: res.gate }
    if(data.requires2fa) return { ok: true, requires2fa: true, tempToken: data.tempToken }
    if(typeof data.jwt !== 'string') return { ok: true, confirmEmail: !!data.confirmEmail }
    await session.fromPartition(Web.partition).cookies.set({
        url: Web.url,
        name: 'ion_session',
        value: encodeURIComponent(data.jwt),
        path: '/',
        secure: Web.url.startsWith('https:'),
        sameSite: 'lax',
        // Thirty days, as the site writes it (src/lib/auth/session.ts).
        expirationDate: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30
    })
    return { ok: true, username: data.username || null }
}

ipcMain.handle('web:account', (_e, action, body) => {
    if(!ACCOUNT_ROUTES[action] || action === 'discord' || body == null || typeof body !== 'object') return { ok: false, error: 'Unknown request.' }
    return accountRequest(action, body)
})

// Verify the selected Minecraft account for the website's signed-in account (mclink.js). The
// renderer asks the player in between and hands over the account; the website session it reads
// from the cookie and the challenge never leave this process.
/** The website sign-in (the web tabs' `ion_session` JWT), or null when signed out. Never sent to the renderer. */
async function readWebSession(){
    const cookies = await session.fromPartition(Web.partition).cookies.get({ url: Web.url, name: 'ion_session' })
    const value = cookies.find(c => c.value)?.value
    if(!value) return null
    try { return decodeURIComponent(value) } catch { return null }
}

const mcLink = MinecraftLink.createMinecraftLink({
    fetchJson: WebAuth.fetchJson,
    fetchMojang: (url, init) => fetch(url, init),
    readSession: readWebSession
})

// A slice's live panel (panels.js). Signed in, the site answers with the player's own challenge
// goals instead of the day's shared board, so the session goes along; the renderer passes only
// the query.
ipcMain.handle('web:live', async (_e, query) => {
    if(typeof query !== 'string' || query.length > 512) return { ok: false, status: 400 }
    const ionSession = await readWebSession().catch(() => null)
    return WebAuth.fetchJson(`/api/launcher/live?${new URLSearchParams(query)}`, ionSession ? { session: ionSession } : {})
})
ipcMain.handle('web:linkStart', () => mcLink.start())
ipcMain.handle('web:linkConfirm', (_e, account) => mcLink.confirm(account))
ipcMain.handle('web:linkTransfer', () => mcLink.transfer())
ipcMain.handle('web:linkCancel', () => mcLink.cancel())

/**
 * Sign in with Discord: a window runs Strapi's Discord connect, started by the site's
 * /api/launcher/account/discord/start. Strapi sends the window back to the site's
 * /auth/discord/callback?access_token=…; the token is taken from that address before the page
 * loads, and traded for a session like the password sign-in.
 */
let discordWindow = null
ipcMain.handle('web:discord', () => new Promise(resolve => {
    if(discordWindow){
        discordWindow.focus()
        return resolve({ ok: false, code: 'ALREADY_OPEN' })
    }
    const callback = Web.url + '/auth/discord/callback'
    let settled = false
    // Set once the callback is caught: closing the window then is not a cancel.
    let handedOff = false
    const settle = result => {
        if(settled) return
        settled = true
        resolve(result)
    }
    discordWindow = new BrowserWindow({
        parent: win,
        title: LangLoader.queryJS('index.discordLoginTitle'),
        backgroundColor: '#1E1F22',
        width: 520,
        height: 760,
        icon: getPlatformIcon('SealCircle'),
        // Its own short-lived session: Discord's login is not kept, and the site's tabs are not touched.
        webPreferences: { partition: 'ionlauncher-discord', sandbox: true, contextIsolation: true, nodeIntegration: false }
    })
    discordWindow.removeMenu()
    const catchCallback = (event, url) => {
        if(!url.startsWith(callback)) return
        event.preventDefault()
        const params = new URL(url).searchParams
        const token = params.get('access_token')
        handedOff = true
        discordWindow.close()
        if(!token){
            settle({ ok: false, code: params.get('error') === 'access_denied' ? 'CANCELLED' : 'NO_TOKEN' })
            return
        }
        accountRequest('discord', { accessToken: token }).then(settle)
    }
    discordWindow.webContents.on('will-redirect', catchCallback)
    discordWindow.webContents.on('will-navigate', catchCallback)
    discordWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    discordWindow.on('closed', () => {
        discordWindow = null
        if(!handedOff) settle({ ok: false, code: 'CANCELLED' })
    })
    discordWindow.loadURL(Web.url + '/api/launcher/account/discord/start')
}))

// Basic auth challenges from the website are answered by webauth.js.
app.on('login', (event, _webContents, details, authInfo, callback) => {
    if(authInfo.isProxy || authInfo.scheme.toLowerCase() !== 'basic') return
    let origin
    try { origin = new URL(details.url).origin } catch { return }
    if(origin !== Web.origin) return
    event.preventDefault()
    WebAuth.onLogin(details, callback)
})

app.on('web-contents-created', (_event, contents) => {
    // F11 is full screen in the launcher's window and in its web tabs (a focused webview keeps its keys).
    contents.on('before-input-event', (event, input) => {
        if(input.type !== 'keyDown' || input.key !== 'F11' || input.control || input.alt || input.meta) return
        if(!win || win.isDestroyed()) return
        if(contents !== win.webContents && contents.hostWebContents !== win.webContents) return
        event.preventDefault()
        setFullScreen('toggle')
    })
    contents.on('will-attach-webview', (event, webPreferences, params) => {
        // A release's live map: its own partition, no site login, no bridge, its own origin only.
        if(params.partition === MAP_PARTITION){
            delete webPreferences.preload
            delete webPreferences.preloadURL
            webPreferences.nodeIntegration = false
            webPreferences.nodeIntegrationInSubFrames = false
            webPreferences.contextIsolation = true
            webPreferences.sandbox = true
            webPreferences.webSecurity = true
            if(!isMapUrl(params.src)) event.preventDefault()
            return
        }
        delete webPreferences.preloadURL
        webPreferences.preload = WEBBRIDGE_PRELOAD
        webPreferences.nodeIntegration = false
        webPreferences.nodeIntegrationInSubFrames = false
        webPreferences.contextIsolation = true
        webPreferences.sandbox = true
        webPreferences.webSecurity = true
        if(params.partition !== Web.partition || !params.src.startsWith(Web.origin + '/')){
            event.preventDefault()
        }
    })
    if(contents.getType() !== 'webview') return
    // A packed world lives as long as the page that asked for it.
    const id = contents.id
    contents.on('did-navigate', () => worldShare?.closeOwner(id))
    contents.on('destroyed', () => worldShare?.closeOwner(id))
    contents.setWindowOpenHandler(({ url }) => {
        if(/^https?:/.test(url)) shell.openExternal(url)
        return { action: 'deny' }
    })
    const isMapView = contents.session === session.fromPartition(MAP_PARTITION)
    contents.on('will-navigate', (event, url) => {
        if(isMapView ? isMapUrl(url) : allowedInWebview(url)) return
        event.preventDefault()
        if(/^https?:/.test(url)) shell.openExternal(url)
    })
    contents.on('will-redirect', (event, url) => {
        if(!(isMapView ? isMapUrl(url) : allowedInWebview(url))) event.preventDefault()
    })
})

/*
 * Chromium sizes a page's tile memory from the screen it believes the window opened on, and on
 * Wayland that is not always the largest one: at 4K the Play view then exceeds the 512 MB it gets
 * and the compositor stops drawing the opening slice's wallpaper during a switch (the same page
 * through X11 gets 874 MB). Give it what it computes itself for a large screen, double the default
 * (cc's GetGpuMemoryPolicy), before the first renderer starts.
 */
app.on('ready', () => {
    if(app.commandLine.hasSwitch('force-gpu-mem-available-mb')) return
    const widest = Math.max(0, ...screen.getAllDisplays().map(d => d.size.width * d.scaleFactor))
    if(widest >= 3500) app.commandLine.appendSwitch('force-gpu-mem-available-mb', '1024')
})
// Linux: install the desktop entry before the window opens, so the taskbar finds its icon (and
// later its download progress) from the first frame (desktopentry.js).
app.on('ready', () => {
    try {
        DesktopEntry.syncDesktopEntry({
            platform: process.platform,
            env: process.env,
            isPackaged: app.isPackaged,
            execPath: process.execPath,
            appPath: app.getAppPath(),
            name: 'ION Launcher',
            comment: 'Play the ION Network modpacks',
            iconPng: () => nativeImage.createFromPath(getPlatformIcon('SealCircle')).resize({ width: DesktopEntry.ICON_SIZE, height: DesktopEntry.ICON_SIZE, quality: 'best' }).toPNG(),
            logger: LoggerUtil.getLogger('DesktopEntry')
        })
    } catch(err) {
        LoggerUtil.getLogger('DesktopEntry').warn('Could not install the desktop entry.', err)
    }
})
app.on('ready', createWindow)
app.on('ready', createMenu)


app.on('window-all-closed', () => {
    // On macOS it is common for applications and their menu bar
    // to stay active until the user quits explicitly with Cmd + Q
    if (process.platform !== 'darwin') {
        app.quit()
    }
})

app.on('activate', () => {
    // On macOS it's common to re-create a window in the app when the
    // dock icon is clicked and there are no other windows open.
    if (win === null) {
        createWindow()
    }
})
