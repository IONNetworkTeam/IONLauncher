/**
 * Laby Launcher's LabyMod profiles, and where each one keeps its files. Used to install the ION
 * addon (labymod.js) and to pair settings sync with a profile (externalmc.js).
 *
 * Laby Launcher keeps a data folder with `instances.json` (the player's profiles). A profile
 * either has a game folder of its own, or shares one (`.minecraft` unless told otherwise) with
 * the other profiles. Sharing profiles don't share everything:
 *
 * - options.txt, resourcepacks, shaderpacks and saves are those of the shared game folder,
 * - mods, config and logs are the profile's own, in `<game folder>/labymod-neo/instances/<uid>`.
 *
 * To make that work Laby Launcher starts the game in `<data folder>/instances/<uid>/overlay`, a
 * folder of links it builds before the start and takes away after the exit. Files the game
 * created there that belong to neither place (OptiFine's options, for one) are moved to
 * `<data folder>/instances/<uid>/kept` and linked in again the next time. The default profile
 * shares the game folder without an overlay, so everything of it is in the game folder.
 *
 * No Electron dependencies, so it can be tested on its own.
 */

const fs   = require('fs-extra')
const os   = require('os')
const path = require('path')

const INDEX_FILE = 'instances.json'

/**
 * Where Laby Launcher may keep its data. Linux is confirmed for the Flatpak (its XDG data home);
 * the native Linux, Windows and macOS folders follow the same naming and are only used when they
 * hold an `instances.json`.
 */
function labyDataCandidates(home = os.homedir(), env = process.env, platform = process.platform){
    switch(platform){
        case 'win32':
            return [
                path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'LabyMod'),
                path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'LabyMod')
            ]
        case 'darwin':
            return [path.join(home, 'Library', 'Application Support', 'LabyMod')]
        default:
            return [
                path.join(home, '.var', 'app', 'net.labymod.LabyMod', 'data', 'LabyMod'),
                path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'LabyMod')
            ]
    }
}

/** Minecraft's default game folder, which Laby Launcher uses unless told otherwise. */
function defaultGameDir(home, env, platform){
    switch(platform){
        case 'win32':
            return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), '.minecraft')
        case 'darwin':
            return path.join(home, 'Library', 'Application Support', 'minecraft')
        default:
            return path.join(home, '.minecraft')
    }
}

/**
 * Where LabyMod reads a profile's addons, as Laby Launcher decides it: a profile that doesn't
 * share addons (and has no folder of its own) keeps them in `instances/<uid>/addons`; every other
 * one reads `<game folder>/labymod-neo/addons`. Addon sharing is on unless switched off, so that
 * shared folder is the usual case.
 */
function addonsDirOf(instance, dataDir, gameDir){
    const ownAddons = instance.addonsInInstanceDir === true
        || (!instance.separateGameDirectory && instance.shareAddons === false)
    if(ownAddons) return path.join(dataDir, 'instances', instance.uid, 'addons')
    return path.join(gameDir, 'labymod-neo', 'addons')
}

/** When a profile was last played: the end of its last session, else its last start; 0 for never. */
function lastPlayedOf(instance){
    const sessions = Array.isArray(instance.analytics?.sessions) ? instance.analytics.sessions : []
    return Math.max(0, ...[instance.lastPlayedAt, ...sessions.map(s => s?.endTime)].filter(Number.isFinite))
}

function describeProfile(instance, dataDir, sharedGameDir){
    const own = path.join(dataDir, 'instances', instance.uid)
    const gameDir = typeof instance.gameDirectory === 'string' && instance.gameDirectory !== '' ? instance.gameDirectory : sharedGameDir
    const overlay = !instance.separateGameDirectory && instance.isDefault !== true
    // Where mods, config and logs are.
    const privateDir = overlay ? path.join(gameDir, 'labymod-neo', 'instances', instance.uid) : gameDir
    const components = Array.isArray(instance.components) ? instance.components : []
    return {
        id: instance.uid,
        name: typeof instance.name === 'string' && instance.name !== '' ? instance.name : instance.uid,
        /** As the profile says it: a release, or `latest-release` / `latest-snapshot`. */
        minecraftVersion: components.find(c => c?.uid === 'net.minecraft')?.version ?? null,
        /** Names the profile. It need not exist: Laby Launcher only creates it when it needs it. */
        path: own,
        gameDir,
        privateDir,
        overlayDir: overlay ? path.join(own, 'overlay') : null,
        keptDir: overlay ? path.join(own, 'kept') : null,
        loaderDirs: [path.join(own, 'loader'), path.join(gameDir, 'labymod-neo')],
        loader: typeof instance.labyModLoader === 'string' ? instance.labyModLoader : null,
        addonsDir: addonsDirOf(instance, dataDir, gameDir),
        iconFile: instance.customIcon ? path.join(dataDir, 'launchercache', 'instance-icons', `${instance.uid}.png`) : null,
        lastPlayed: lastPlayedOf(instance)
    }
}

/**
 * The LabyMod profiles of a Laby Launcher data folder, or null when it isn't one.
 *
 * @returns {Promise<Object[]|null>} See describeProfile.
 */
async function readProfiles(dataDir, { home = os.homedir(), env = process.env, platform = process.platform } = {}){
    let index
    try {
        index = JSON.parse(await fs.readFile(path.join(dataDir, INDEX_FILE), 'utf8'))
    } catch {
        return null
    }
    if(!Array.isArray(index?.instances)) return null
    let gameDir = defaultGameDir(home, env, platform)
    try {
        const config = JSON.parse(await fs.readFile(path.join(dataDir, 'launcher-config.json'), 'utf8'))
        if(typeof config?.gameDirectory === 'string' && config.gameDirectory !== '') gameDir = config.gameDirectory
    } catch {
        // No launcher config: Laby Launcher uses the default folder too.
    }
    return index.instances
        .filter(i => i?.type === 'labymod' && typeof i.uid === 'string' && /^[A-Za-z0-9-]+$/.test(i.uid))
        .map(i => describeProfile(i, dataDir, gameDir))
}

/**
 * Laby Launcher on this computer: its data folder and LabyMod profiles.
 *
 * @param {{home?: string, env?: Object, platform?: string}} [where]
 * @returns {Promise<{dataDir: string, profiles: Object[]}|null>}
 */
async function findLabyLauncher({ home = os.homedir(), env = process.env, platform = process.platform } = {}){
    for(const dataDir of labyDataCandidates(home, env, platform)){
        const profiles = await readProfiles(dataDir, { home, env, platform })
        if(profiles != null) return { dataDir, profiles }
    }
    return null
}

/**
 * The LabyMod profile a path names (`<data folder>/instances/<uid>`), or null.
 */
async function profileAt(folder, where){
    const dir = path.resolve(folder)
    const parent = path.dirname(dir)
    if(path.basename(parent) !== 'instances') return null
    const profiles = await readProfiles(path.dirname(parent), where)
    return profiles?.find(p => p.id === path.basename(dir)) ?? null
}

module.exports = { labyDataCandidates, readProfiles, findLabyLauncher, profileAt }
