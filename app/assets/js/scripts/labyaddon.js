/**
 * The ION Client addon for LabyMod (see labymod.js): a one-time offer to install it when Laby
 * Launcher is found, and its row in Settings → Launcher, which is there whenever LabyMod is.
 */
const LabyAddon = require('./assets/js/labymod')

const loggerLabyAddon = LoggerUtil.getLogger('LabyMod')

/** The addon release to install, or null when there is none; throws when GitHub can't be reached. */
async function labyAddonRelease(){
    const cache = ConfigManager.getLabyModReleaseCache()
    try {
        const { release, cache: next } = await LabyAddon.fetchRelease(ConfigManager.getAllowPrerelease(), cache)
        ConfigManager.setLabyModReleaseCache(next)
        return release
    } catch(err) {
        // Offline or rate limited: the last answer still says which jar to get.
        if(cache?.releases) return LabyAddon.pickRelease(cache.releases, ConfigManager.getAllowPrerelease())
        throw err
    }
}

/** Download the addon into every LabyMod profile it supports. Returns the profiles it went into. */
async function installLabyAddon(laby){
    const release = await labyAddonRelease()
    if(release == null) throw new Error(Lang.queryJS('labymod.statusNoRelease'))
    const { installed } = await LabyAddon.install(laby, release)
    if(installed.length === 0) throw new Error(Lang.queryJS('labymod.noProfiles'))
    loggerLabyAddon.info(`Installed the LabyMod addon ${release.tag} into ${installed.map(i => i.name).join(', ')}.`)
    return installed
}

/** The names of LabyMod profiles, for messages: "1.8.9 Laby Client, PvP". */
function labyProfileNames(instances){
    return instances.map(i => `“${i.name}”`).join(', ')
}

/** The profiles that have the addon, and its version (the first copy found). */
async function labyAddonInstalled(laby){
    const state = (await LabyAddon.installedState(laby)).filter(s => s.installed)
    return { instances: state.map(s => s.instance), version: state[0]?.installed.version ?? null }
}

/**
 * Offer the addon once, ever: only when LabyMod is installed, the addon isn't, and nothing else
 * is on screen. When something else is, the offer waits for the next start.
 */
async function offerLabyAddonOnce(){
    if(ConfigManager.getLabyModPrompted()) return
    const laby = await LabyAddon.findLabyMod()
    if(laby == null) return
    if(laby.instances.length === 0) return
    if((await labyAddonInstalled(laby)).instances.length > 0){
        ConfigManager.setLabyModPrompted()
        return
    }
    if(document.getElementById('main').hasAttribute('overlay') || getCurrentView() !== VIEWS.landing) return

    ConfigManager.setLabyModPrompted()
    setOverlayContent({
        tone: 'info',
        kicker: Lang.queryJS('labymod.offerKicker'),
        title: Lang.queryJS('labymod.offerTitle'),
        description: Lang.queryJS('labymod.offerDesc'),
        acknowledge: Lang.queryJS('labymod.offerInstall'),
        dismiss: Lang.queryJS('labymod.offerLater')
    })
    setOverlayHandler(async () => {
        const ack = document.getElementById('overlayAcknowledge')
        const dismiss = document.getElementById('overlayDismiss')
        ack.disabled = true
        dismiss.disabled = true
        try {
            const installed = await installLabyAddon(laby)
            setOverlayContent({
                tone: 'good',
                kicker: Lang.queryJS('labymod.offerKicker'),
                title: Lang.queryJS('labymod.installedTitle'),
                description: escapeLabyText(Lang.queryJS('labymod.installedDesc', { profiles: labyProfileNames(installed) })),
                acknowledge: Lang.queryJS('labymod.ok')
            })
        } catch(err) {
            loggerLabyAddon.warn('Could not install the LabyMod addon.', err)
            setOverlayContent({
                tone: 'danger',
                kicker: Lang.queryJS('labymod.offerKicker'),
                title: Lang.queryJS('labymod.failedTitle'),
                description: escapeLabyText(err.message),
                acknowledge: Lang.queryJS('labymod.ok')
            })
        } finally {
            ack.disabled = false
            dismiss.disabled = false
        }
        setOverlayHandler(null)
        $('#overlayDismiss').hide()
        prepareLabyAddonRow()
    })
    setDismissHandler(null)
    toggleOverlay(true, true)
}

function escapeLabyText(s){
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' })[c])
}

let labyRowBusy = false

/** Fill the LabyMod row of Settings → Launcher, or hide the section when there's no LabyMod. */
async function prepareLabyAddonRow(){
    const section = document.getElementById('settingsLabyModSection')
    if(section == null || labyRowBusy) return
    const laby = await LabyAddon.findLabyMod()
    section.style.display = laby == null ? 'none' : ''
    if(laby == null) return

    const status = document.getElementById('settingsLabyModStatus')
    const install = document.getElementById('settingsLabyModInstall')
    const remove = document.getElementById('settingsLabyModRemove')
    const found = await labyAddonInstalled(laby)
    const installed = found.instances.length > 0 ? found : null

    remove.style.display = installed ? '' : 'none'
    install.style.display = installed ? 'none' : ''
    install.textContent = Lang.queryJS('labymod.install')
    status.textContent = installed
        ? Lang.queryJS('labymod.statusInstalled', { version: installed.version ?? '?', profiles: labyProfileNames(installed.instances) })
        : Lang.queryJS('labymod.statusNotInstalled')

    // Offer an update when GitHub has a newer one; quietly skip when it can't be reached.
    if(installed){
        try {
            const release = await labyAddonRelease()
            if(release && LabyAddon.isNewer(release.version, installed.version)){
                status.textContent = Lang.queryJS('labymod.statusUpdate', { version: installed.version ?? '?', latest: release.version })
                install.textContent = Lang.queryJS('labymod.update')
                install.style.display = ''
            }
        } catch(err) {
            loggerLabyAddon.info('Could not check for a newer LabyMod addon.', err)
        }
    }

    install.onclick = () => runLabyRowAction(laby, () => installLabyAddon(laby))
    remove.onclick = () => runLabyRowAction(laby, () => LabyAddon.uninstall(laby))
}

async function runLabyRowAction(laby, action){
    const status = document.getElementById('settingsLabyModStatus')
    const buttons = [document.getElementById('settingsLabyModInstall'), document.getElementById('settingsLabyModRemove')]
    labyRowBusy = true
    buttons.forEach(b => { b.disabled = true })
    status.textContent = Lang.queryJS('labymod.statusWorking')
    let failure = null
    try {
        await action()
    } catch(err) {
        loggerLabyAddon.warn('LabyMod addon action failed.', err)
        failure = err
    } finally {
        labyRowBusy = false
        buttons.forEach(b => { b.disabled = false })
    }
    await prepareLabyAddonRow()
    if(failure) status.textContent = `${Lang.queryJS('labymod.failedTitle')}: ${failure.message}`
}
