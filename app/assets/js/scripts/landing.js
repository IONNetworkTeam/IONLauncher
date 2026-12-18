/**
 * Script for landing.ejs
 */
// Requirements
const { URL }                 = require('url')
const {
    getServerStatus
}                             = require('helios-core/mojang')
const {
    RestResponseStatus,
    isDisplayableError,
    validateLocalFile
}                             = require('helios-core/common')
const {
    DistributionIndexProcessor,
    MojangIndexProcessor
}                             = require('helios-core/dl')
const {
    validateSelectedJvm,
    ensureJavaDirIsRoot
}                             = require('helios-core/java')

// Internal Requirements
const DiscordWrapper          = require('./assets/js/discordwrapper')
const ProcessBuilder          = require('./assets/js/processbuilder')
const { PlayerStateGuard }    = require('./assets/js/playerstate')
const { createVerifiedFiles } = require('./assets/js/launch/verifiedfiles')
const { prepareGameFiles }    = require('./assets/js/launch/gamefiles')
const { ensureJava, installManagedJava, findManagedJava, JavaUnavailableError } = require('./assets/js/launch/javaruntime')
const { createGameLog }       = require('./assets/js/launch/gamelog')
const { analyzeExit }         = require('./assets/js/launch/crashreport')
const { createStartDetector } = require('./assets/js/launch/startdetect')
const { isAbort, DownloadError } = require('./assets/js/launch/downloader')
const LaunchFormat            = require('./assets/js/launch/format')

// Launch Elements
const user_text               = document.getElementById('user_text')
const { createGameState }     = require('./assets/js/gamestate')

/** Whether a game is being prepared, started or played; the Play view locks the other releases while it is. */
const GameState = createGameState()

const loggerLanding = LoggerUtil.getLogger('Landing')

/* Launch Progress Wrapper Functions */

/**
 * The Play button shows progress itself (slices.js). Leaving the loading state while still
 * preparing means the launch was abandoned — a failure, or a cancelled Java download — so the
 * other releases unlock.
 *
 * @param {boolean} loading True when a launch starts, false when it ends without a game.
 */
function toggleLaunchArea(loading){
    if(!loading && GameState.state === 'preparing') GameState.failed()
}

/** @param {string} details The step the launch is on, under the Play button's label. */
function setLaunchDetails(details){
    document.getElementById('launch_details_text').innerHTML = details
}

/** @param {number} percent Percentage (0-100) */
function setLaunchPercentage(percent){
    if(typeof Slices !== 'undefined') Slices.setPercent(percent)
}

/** @param {number} percent Percentage (0-100), also shown on the taskbar. */
function setDownloadPercentage(percent){
    remote.getCurrentWindow().setProgressBar(percent/100)
    setLaunchPercentage(percent)
}

/** @param {string} text The speed and time left, in the caption row above the Play button. */
function setLaunchMeta(text){
    if(typeof Slices !== 'undefined') Slices.setMeta(text)
}

// Back to idle: the last step's text must not stay under the Play label.
GameState.subscribe(state => { if(state === 'idle') setLaunchDetails('') })

/** @param {boolean} val True to enable, false to disable. */
function setLaunchEnabled(val){
    document.getElementById('launch_button').disabled = !val || !GameState.canSwitch()
}

// The launch button is bound below, with the launch pipeline.

// Bind selected account
function updateSelectedAccount(authUser){
    let username = Lang.queryJS('landing.selectedAccount.noAccountSelected')
    if(authUser != null){
        if(authUser.displayName != null){
            username = authUser.displayName
        }
        if(authUser.uuid != null){
            const avatar = document.getElementById('avatarContainer')
            avatar.style.backgroundImage = `url('https://mc-heads.net/avatar/${authUser.uuid}/40')`
            avatar.style.backgroundSize = 'cover'
        }
    }
    user_text.innerHTML = username
    // The Play tab greets the account by name; shell.js may not have loaded yet on the first call.
    if(typeof onSelectedAccountChanged === 'function'){
        onSelectedAccountChanged(authUser)
    }
}
updateSelectedAccount(ConfigManager.getSelectedAccount())

// Bind selected server
function updateSelectedServer(serv){
    if(getCurrentView() === VIEWS.settings){
        fullSettingsSave()
    }
    ConfigManager.setSelectedServer(serv != null ? serv.rawServer.id : null)
    ConfigManager.save()
    if(typeof onSelectedServerChanged === 'function'){
        onSelectedServerChanged(serv)
    }
    if(getCurrentView() === VIEWS.settings){
        animateSettingsTabRefresh()
    }
    setLaunchEnabled(serv != null)
    if(serv != null && typeof BackgroundPrepare !== 'undefined') BackgroundPrepare.schedule()
}
// The open release's panel reads the server's status (panels.js); uibinder.js calls this after the
// distribution is indexed, so it keeps its name and signature.
const refreshServerStatus = async (fade = false) => {
    if(typeof Panels !== 'undefined') Panels.refresh()
}

// Server Status is refreshed in uibinder.js on distributionIndexDone.

// Set refresh rate to once every 5 minutes.
let serverStatusListener = setInterval(() => refreshServerStatus(true), 300000)

/**
 * Shows an error overlay, toggles off the launch area.
 * 
 * @param {string} title The overlay title.
 * @param {string} desc The overlay description.
 * @param {string} icon Optional. The dialog icon (see DIALOG_ICONS in overlay.js).
 * @param {{ label: string, run: function }} [secondary] Optional. A second button.
 */
function showLaunchFailure(title, desc, icon = 'error', secondary = null){
    GameState.failed()
    setOverlayContent({
        tone: 'danger',
        icon,
        kicker: Lang.queryJS('landing.launch.kicker'),
        title,
        description: desc,
        acknowledge: Lang.queryJS('landing.launch.okay'),
        ...(secondary ? { dismiss: secondary.label } : {})
    })
    setOverlayHandler(null)
    if(secondary){
        setDismissHandler(() => {
            toggleOverlay(false)
            secondary.run()
        })
    }
    toggleOverlay(true, secondary != null)
    toggleLaunchArea(false)
}

/* Force close */

/** Kills the game outright. Minecraft gets no chance to save, so this is only for a stuck game. */
function forceCloseGame(){
    if(proc == null || proc.exitCode !== null || proc.signalCode !== null) return
    loggerLanding.warn('Force closing the game.')
    forcedClose = true
    proc.kill('SIGKILL')
}

/**
 * The warning before a force close. Cancel has focus and Enter does not confirm, so the kill
 * always takes a deliberate click.
 */
const ForceCloseDialog = (() => {
    const root = document.getElementById('forceClose')
    const cancel = root.querySelector('[data-fc="cancel"]')

    function open(){
        root.hidden = false
        void root.offsetWidth  // start the entrance from the hidden state
        root.classList.add('is-open')
        cancel.focus()
    }
    function close(){
        if(root.hidden) return
        root.classList.remove('is-open')
        setTimeout(() => { if(!root.classList.contains('is-open')) root.hidden = true }, 220)
    }

    cancel.addEventListener('click', close)
    root.querySelector('[data-fc="kill"]').addEventListener('click', () => {
        forceCloseGame()
        close()
    })
    root.addEventListener('mousedown', e => { if(e.target === root) close() })
    document.addEventListener('keydown', e => {
        if(!root.hidden && e.key === 'Escape'){
            e.stopPropagation()
            close()
        }
    }, true)

    // The game closed on its own while the warning was up: nothing left to kill.
    GameState.subscribe(state => { if(state === 'idle') close() })

    return { open, close }
})()

// While files or Java are being prepared the same button cancels; once the game runs it force closes.
document.getElementById('launch_kill').addEventListener('click', () => {
    if(GameState.state === 'preparing') cancelLaunch()
    else ForceCloseDialog.open()
})


/* Launch pipeline */

// Keep reference to Minecraft Process
let proc = null
// Set right before the game is killed on the player's request, so its exit is not called a crash.
let forcedClose = false
// Is DiscordRPC enabled
let hasRPC = false
// Joined server regex
// Change this if your server uses something different.
const GAME_JOINED_REGEX = /\[.+\]: Sound engine started/

/** Which game files were already verified, so a launch only hashes what changed (launch/verifiedfiles.js). */
const VerifiedFiles = createVerifiedFiles(path.join(ConfigManager.getLauncherDirectory(), 'verified-files.json'))

/** The foreground launch's (or repair's) cancel handle. */
let launchController = null

/** Anyone who wants to follow a launch or repair (settings' repair button). */
const launchStatusListeners = new Set()

/** Thrown for failures that already have a message for the player. */
class LaunchFailure extends Error {
    constructor(title, text, icon = 'error', extra = {}){
        super(text)
        this.title = title
        this.icon = icon
        Object.assign(this, extra)
    }
}

/**
 * Show where a foreground launch is: the step under the Play button's label, the percentage, and
 * while downloading the size, speed and time left.
 *
 * @param {object} status `{ step, percent?, received?, total?, rate?, eta?, major? }`.
 */
function showLaunchStatus(status){
    const t = (key, vars) => Lang.queryJS(`landing.step.${key}`, vars)
    switch(status.step){
        case 'downloading': {
            setLaunchDetails(t('downloading', { received: LaunchFormat.bytes(status.received), total: LaunchFormat.bytes(status.total) }))
            setDownloadPercentage(status.percent)
            const left = LaunchFormat.eta(status.eta)
            setLaunchMeta(status.rate > 0 ? `${LaunchFormat.rate(status.rate)}${left ? ` · ${left}` : ''}` : '')
            break
        }
        case 'javaDownload': {
            setLaunchDetails(t('javaDownload', { major: status.major }))
            setDownloadPercentage(status.total > 0 ? status.received / status.total * 100 : 0)
            const left = LaunchFormat.eta(status.eta)
            setLaunchMeta(status.rate > 0 ? `${LaunchFormat.rate(status.rate)}${left ? ` · ${left}` : ''}` : '')
            break
        }
        case 'javaExtract':
            remote.getCurrentWindow().setProgressBar(2)  // indeterminate
            setLaunchDetails(t('javaExtract', { major: status.major }))
            setLaunchMeta('')
            break
        case 'checking':
            setLaunchDetails(t('checking'))
            setLaunchPercentage(status.percent ?? 0)
            setLaunchMeta('')
            break
        default:
            setLaunchDetails(t(status.step, status))
            setLaunchMeta('')
            if(status.percent != null) setLaunchPercentage(status.percent)
    }
    for(const fn of launchStatusListeners){
        try { fn(status) } catch { /* a listener must not break the launch */ }
    }
}

/**
 * Get a release ready to start: its index, its Java and every file it needs.
 *
 * @param {string} serverId
 * @param {object} opts
 * @param {boolean} [opts.background] Quiet: no distribution refresh, no dialogs.
 * @param {boolean} [opts.repair] Hash every file instead of trusting the verified-file cache.
 * @param {AbortSignal} opts.signal
 * @param {function(object): void} opts.onStatus
 * @returns {Promise<null|{ distro, serv, java, fixed: number }>} null when the player cancelled the
 * manual mod step.
 */
async function prepareRelease(serverId, { background = false, repair = false, signal, onStatus }){
    const loggerPrep = LoggerUtil.getLogger(background ? 'Prepare' : 'LaunchSuite')
    const throwIfAborted = () => {
        if(signal.aborted){
            const err = new Error('Cancelled.')
            err.name = 'AbortError'
            throw err
        }
    }

    let distro
    if(background){
        distro = await DistroAPI.getDistribution()
    } else {
        onStatus({ step: 'distro' })
        try {
            distro = await DistroAPI.refreshDistributionOrFallback()
            onDistroRefresh(distro)
        } catch(err) {
            loggerPrep.error('Unable to refresh distribution index.', err)
            throw new LaunchFailure(Lang.queryJS('landing.dlAsync.fatalError'), Lang.queryJS('landing.dlAsync.unableToLoadDistributionIndex'), 'offline')
        }
    }
    throwIfAborted()

    // ION: resolve GitHub mods and collect manual downloads before the files are checked.
    onStatus({ step: 'mods' })
    let ion
    try {
        ion = await prepareIonModules(distro, serverId, { interactive: !background })
    } catch(err) {
        loggerPrep.error('Error while preparing mods.', err)
        throw new LaunchFailure(Lang.queryJS('landing.dlAsync.errorDuringLaunchTitle'), Lang.queryJS('landing.dlAsync.seeConsoleForDetails'))
    }
    if(ion == null) return null
    distro = ion.distro
    const serv = distro.getServerById(serverId)
    throwIfAborted()

    // Java: the player's own choice if it fits, else the launcher's runtime, installed on demand.
    const javaOptions = serv.effectiveJavaOptions
    onStatus({ step: 'java' })
    let java
    try {
        java = await ensureJava({
            dataDir: ConfigManager.getDataDirectory(),
            javaOptions,
            custom: ConfigManager.getJavaExecutable(serverId),
            signal,
            logger: loggerPrep,
            onProgress: p => onStatus(p.phase === 'extracting'
                ? { step: 'javaExtract', major: javaOptions.suggestedMajor }
                : { step: 'javaDownload', major: javaOptions.suggestedMajor, ...p })
        })
    } catch(err) {
        if(isAbort(err)) throw err
        loggerPrep.error('No usable Java.', err)
        if(err instanceof JavaUnavailableError){
            throw new LaunchFailure(
                Lang.queryJS('landing.java.unavailableTitle', { major: javaOptions.suggestedMajor }),
                Lang.queryJS('landing.java.unavailableText', { major: javaOptions.suggestedMajor }),
                'java',
                { javaSettings: true })
        }
        throw err
    }
    loggerPrep.info(`Java: ${java.exec} (${java.version}, ${java.vendor}, ${java.source}).`)
    throwIfAborted()

    // Files. A modpack may ship servers.dat or options.txt; once the player has their own, keep theirs.
    const playerState = new PlayerStateGuard(path.join(ConfigManager.getInstanceDirectory(), serverId), loggerPrep)
    let captured = false
    let result
    try {
        result = await prepareGameFiles({
            distro: ion.filesDistro,
            serverId,
            commonDir: ConfigManager.getCommonDirectory(),
            cache: VerifiedFiles,
            repair,
            signal,
            logger: loggerPrep,
            onProgress: p => onStatus({ step: p.phase, ...p }),
            beforeDownload: async () => {
                await playerState.capture()
                captured = true
            }
        })
    } catch(err) {
        if(isAbort(err)) throw err
        loggerPrep.error('Error while preparing game files.', err)
        if(err instanceof DownloadError){
            throw new LaunchFailure(Lang.queryJS('landing.dlAsync.errorDuringFileDownloadTitle'), escapeHtml(err.message), 'download')
        }
        throw new LaunchFailure(Lang.queryJS('landing.dlAsync.errorDuringFileVerificationTitle'), err.displayable || Lang.queryJS('landing.dlAsync.seeConsoleForDetails'), 'file')
    } finally {
        if(captured) await playerState.restore()
    }

    if(result.downloaded > 0){
        const corrupted = await findCorruptedGithubFiles(serv)
        if(corrupted.length > 0){
            loggerPrep.error(`GitHub mods failed verification: ${corrupted.join(', ')}`)
            throw new LaunchFailure(Lang.queryJS('landing.dlAsync.errorDuringFileDownloadTitle'), Lang.queryJS('landing.dlAsync.githubModCorrupted', { mods: corrupted.join(', ') }), 'download')
        }
    }
    return { distro, serv, java, fixed: result.downloaded }
}

/**
 * Play (or, with `repair`, check every file of the selected release without starting it).
 *
 * @param {{ repair?: boolean }} [opts]
 */
async function launchSelected({ repair = false } = {}){
    if(!GameState.canSwitch()) return
    const serverId = ConfigManager.getSelectedServer()
    if(serverId == null) return
    GameState.begin(serverId)
    BackgroundPrepare.cancel()
    const controller = new AbortController()
    launchController = controller
    if(typeof Slices !== 'undefined') Slices.setCancellable(true)
    setLaunchPercentage(0)
    const loggerLaunchSuite = LoggerUtil.getLogger('LaunchSuite')
    loggerLaunchSuite.info(repair ? 'Repairing game files..' : 'Launching game..')

    try {
        // The account first: a dead token should not cost a whole download before the player hears.
        let accountCheckedAt = 0
        if(!repair){
            if(ConfigManager.getSelectedAccount() == null){
                loggerLaunchSuite.error('You must be logged into an account.')
                GameState.failed()
                return
            }
            showLaunchStatus({ step: 'account' })
            if(await validateSelectedAccount() !== true){
                loggerLaunchSuite.warn('The selected account could not be refreshed, not launching.')
                GameState.failed()
                return
            }
            accountCheckedAt = Date.now()
        }

        const prepared = await prepareRelease(serverId, { repair, signal: controller.signal, onStatus: showLaunchStatus })
        if(prepared == null){
            // The player cancelled the manual download step.
            GameState.failed()
            return
        }

        if(repair){
            loggerLaunchSuite.info(`Repair done, ${prepared.fixed} file(s) fixed.`)
            for(const fn of launchStatusListeners) fn({ step: 'repaired', fixed: prepared.fixed })
            GameState.failed()
            if(typeof showToast === 'function'){
                showToast(prepared.fixed > 0 ? Lang.queryJS('landing.repair.fixed', { count: prepared.fixed }) : Lang.queryJS('landing.repair.allGood'))
            }
            return
        }

        // A long download can outlast the token; refresh it again right before the game gets it.
        if(Date.now() - accountCheckedAt > 5 * 60000 && await validateSelectedAccount() !== true){
            GameState.failed()
            return
        }
        if(typeof Slices !== 'undefined') Slices.setCancellable(false)
        await startGame(prepared, loggerLaunchSuite)
    } catch(err) {
        if(isAbort(err)){
            loggerLaunchSuite.info('Launch cancelled.')
            for(const fn of launchStatusListeners) fn({ step: 'cancelled' })
            GameState.failed()
            return
        }
        for(const fn of launchStatusListeners) fn({ step: 'failed' })
        if(err instanceof LaunchFailure){
            showLaunchFailure(err.title, err.message, err.icon, err.javaSettings
                ? { label: Lang.queryJS('landing.java.openSettings'), run: () => Workspace.open('settingsNavJava') }
                : null)
        } else {
            loggerLaunchSuite.error('Unhandled error during the launch.', err)
            showLaunchFailure(Lang.queryJS('landing.launch.failureTitle'), Lang.queryJS('landing.launch.failureText'))
        }
    } finally {
        if(launchController === controller) launchController = null
        if(typeof Slices !== 'undefined') Slices.setCancellable(false)
        setLaunchMeta('')
        if(proc == null) remote.getCurrentWindow().setProgressBar(-1)
    }
}

/** Stop a launch or repair that is still preparing. Downloaded files and .part files stay. */
function cancelLaunch(){
    if(launchController != null && GameState.state === 'preparing'){
        launchController.abort()
    }
}

/**
 * Spawn the game and follow it until it closes: its log, when it is up, and how it ended.
 */
async function startGame({ distro, serv, java }, loggerLaunchSuite){
    const serverId = serv.rawServer.id
    showLaunchStatus({ step: 'starting' })

    const mojangIndexProcessor = new MojangIndexProcessor(ConfigManager.getCommonDirectory(), serv.rawServer.minecraftVersion)
    const distributionIndexProcessor = new DistributionIndexProcessor(ConfigManager.getCommonDirectory(), distro, serverId)
    const modLoaderData = await distributionIndexProcessor.loadModLoaderVersionJson(serv)
    const versionData = await mojangIndexProcessor.getVersionJson()

    const authUser = ConfigManager.getSelectedAccount()
    loggerLaunchSuite.info(`Sending selected account (${authUser.displayName}) to ProcessBuilder.`)
    const pb = new ProcessBuilder(serv, versionData, modLoaderData, authUser, remote.app.getVersion(), java.exec)

    // const SERVER_JOINED_REGEX = /\[.+\]: \[CHAT\] [a-zA-Z0-9_]{1,16} joined the game/
    const SERVER_JOINED_REGEX = new RegExp(`\\[.+\\]: \\[CHAT\\] ${authUser.displayName} joined the game`)

    // Carry settings from the other instances into this one (never fails the launch).
    await SettingsSync.beforeLaunch(distro, serv)

    const gameDir = path.join(ConfigManager.getInstanceDirectory(), serverId)
    let log
    try {
        proc = pb.build()
    } catch(err) {
        loggerLaunchSuite.error('Error during launch', err)
        SettingsSync.launchFailed(serv)
        throw new LaunchFailure(Lang.queryJS('landing.dlAsync.errorDuringLaunchTitle'), Lang.queryJS('landing.dlAsync.checkConsoleForDetails'))
    }
    const game = proc
    forcedClose = false
    GameState.spawned()
    setLaunchDetails(Lang.queryJS('landing.dlAsync.launchingGame'))

    try {
        log = createGameLog({
            root: path.join(ConfigManager.getLauncherDirectory(), 'logs', 'game'),
            serverId,
            header: {
                Launcher: remote.app.getVersion(),
                Release: `${serv.rawServer.name} (${serverId}) ${serv.rawServer.version ?? ''}`.trim(),
                Minecraft: serv.rawServer.minecraftVersion,
                Java: `${java.version} ${java.vendor} (${java.source}) ${java.exec}`,
                System: `${process.platform} ${process.arch}, ${Math.round(require('os').totalmem() / 1073741824)} GB RAM`,
                Memory: `${ConfigManager.getMinRAM(serverId)} - ${ConfigManager.getMaxRAM(serverId)}`,
                Arguments: (pb.loggableArgs ?? []).join(' ')
            }
        })
    } catch(err) {
        // A log that can't be written must not stop the game.
        loggerLaunchSuite.warn('Could not start the session log.', err)
        log = { file: null, startedAt: Date.now(), write(){}, note(){}, close: async () => {}, tail: () => [] }
    }

    let reachedWindow = false
    const detector = createStartDetector({
        onUp: () => {
            reachedWindow = true
            GameState.windowUp()
            remote.getCurrentWindow().setProgressBar(-1)
            if(hasRPC) DiscordWrapper.updateDetails(Lang.queryJS('landing.discord.loading'))
        }
    })

    const rpcLines = data => {
        if(!hasRPC) return
        for(const line of String(data).split('\n')){
            if(SERVER_JOINED_REGEX.test(line)){
                DiscordWrapper.updateDetails(Lang.queryJS('landing.discord.joined'))
            } else if(GAME_JOINED_REGEX.test(line)){
                DiscordWrapper.updateDetails(Lang.queryJS('landing.discord.joining'))
            }
        }
    }

    game.stdout.on('data', data => {
        log.write('out', data)
        detector.feed(data, 'out')
        rpcLines(data)
    })
    game.stderr.on('data', data => {
        log.write('err', data)
        detector.feed(data, 'err')
    })

    // Init Discord Hook
    if(distro.rawDistribution.discord != null && serv.rawServer.discord != null){
        DiscordWrapper.initRPC(distro.rawDistribution.discord, serv.rawServer.discord)
        hasRPC = true
    }

    let ended = false
    const onEnd = async (code, signal, spawnError) => {
        if(ended) return
        ended = true
        detector.stop()
        const forced = forcedClose
        forcedClose = false
        if(spawnError) log.note(`Could not start Java: ${spawnError.message}`)
        await log.close({ code, signal, forced })
        if(proc === game) proc = null
        GameState.exited()
        remote.getCurrentWindow().setProgressBar(-1)
        // Spread the settings changed during this session to the other instances.
        SettingsSync.afterExit(distro, serv)
        if(hasRPC){
            loggerLaunchSuite.info('Shutting down Discord Rich Presence..')
            DiscordWrapper.shutdownRPC()
            hasRPC = false
        }
        loggerLaunchSuite.info(`Game closed (${signal ? `signal ${signal}` : `code ${code}`}${forced ? ', force closed' : ''}).`)
        let result = null
        try {
            result = await analyzeExit({ code: spawnError ? -1 : code, signal, forced, reachedWindow, gameDir, startedAt: log.startedAt, tail: log.tail() })
        } catch(err) {
            loggerLaunchSuite.warn('Could not analyze the exit.', err)
        }
        if(result != null && typeof CrashDialog !== 'undefined'){
            CrashDialog.show({ result, logFile: log.file, tail: log.tail(60), serverId, spawnError, java, javaOptions: serv.effectiveJavaOptions })
        }
    }
    game.on('error', err => {
        loggerLaunchSuite.error('The game process failed.', err)
        onEnd(null, null, err)
    })
    game.on('close', (code, signal) => onEnd(code, signal, null))
}

document.getElementById('launch_button').addEventListener('click', () => {
    launchSelected().catch(err => {
        loggerLanding.error('Unhandled error during the launch process.', err)
        showLaunchFailure(Lang.queryJS('landing.launch.failureTitle'), Lang.queryJS('landing.launch.failureText'))
    })
})

/**
 * Gets the selected release ready while the player is still looking at it: checks its files and
 * downloads what changed, installs its Java. By the time Play is clicked there is usually nothing
 * left to do. Quiet: no dialogs, no errors shown; a manual mod is left for the launch to ask about.
 * Play cancels it and does its own pass, which then finds the work done (verified cache, .part
 * files continue).
 */
const BackgroundPrepare = (() => {
    const loggerBg = LoggerUtil.getLogger('Prepare')
    const RECENT_MS = 15 * 60000
    const done = new Map()   // serverId → when it last finished
    let running = null       // { serverId, controller }
    let timer = null

    function cancel(){
        clearTimeout(timer)
        if(running != null){
            running.controller.abort()
            running = null
            setLaunchMeta('')
        }
    }

    async function run(serverId){
        if(!GameState.canSwitch() || running != null) return
        if(ConfigManager.getSelectedServer() !== serverId) return
        if(Date.now() - (done.get(serverId) ?? 0) < RECENT_MS) return
        const controller = new AbortController()
        running = { serverId, controller }
        loggerBg.info(`Preparing ${serverId} in the background.`)
        try {
            await prepareRelease(serverId, {
                background: true,
                signal: controller.signal,
                onStatus: s => {
                    if(running?.controller !== controller || !GameState.canSwitch()) return
                    // Only a real download is worth a word; a quick check and small files are not.
                    if(s.step === 'downloading' && s.total > 1024 * 1024){
                        setLaunchMeta(Lang.queryJS('slices.updating', { percent: Math.floor(s.percent) }))
                    } else if(s.step === 'javaDownload' && s.total > 0){
                        setLaunchMeta(Lang.queryJS('slices.updating', { percent: Math.floor(s.received / s.total * 100) }))
                    }
                }
            })
            done.set(serverId, Date.now())
            loggerBg.info(`${serverId} is ready.`)
        } catch(err) {
            if(!isAbort(err)) loggerBg.warn(`Background prepare of ${serverId} failed; the launch will retry.`, err)
        } finally {
            if(running?.controller === controller){
                running = null
                if(GameState.canSwitch()) setLaunchMeta('')
            }
        }
    }

    /** Prepare the selected release after a short pause (the player may still be browsing). */
    function schedule(delay = 4000){
        clearTimeout(timer)
        const serverId = ConfigManager.getSelectedServer()
        if(serverId == null) return
        if(running != null && running.serverId !== serverId) cancel()
        timer = setTimeout(() => run(serverId).catch(() => {}), delay)
    }

    // A game that just closed may have been updated meanwhile; a new session checks again.
    GameState.subscribe(state => { if(state !== 'idle') cancel() })

    return { schedule, cancel, forget: id => done.delete(id) }
})()
