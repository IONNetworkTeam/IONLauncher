/**
 * Minecraft installations outside the launcher that settings sync can pair with: the vanilla
 * .minecraft folder of the official launcher, an instance of Prism Launcher or MultiMC, or a
 * LabyMod profile of Laby Launcher (labylauncher.js).
 *
 * Options and packs travel in the direction the player picks:
 * - `import` (default): from that folder into the launcher's modpacks, never back,
 * - `both`: both ways,
 * - `export`: from the launcher's modpacks into that folder, never back.
 *
 * No Electron dependencies, so it can be tested on its own.
 */

const crypto = require('crypto')
const fs     = require('fs-extra')
const os     = require('os')
const path   = require('path')

const LabyLauncher = require('./labylauncher')
const mc = require('./mcoptions')

const DIRECTIONS = ['import', 'both', 'export']
const DEFAULT_DIRECTION = 'import'
/** How far apart a game's last options.txt write and the end of its session may be. */
const SESSION_END_SLACK_MS = 60000

/**
 * Where the official launcher keeps .minecraft, most likely first.
 *
 * @param {string} [home] The home directory.
 * @returns {string[]}
 */
function vanillaCandidates(home = os.homedir()){
    switch(process.platform){
        case 'win32':
            return [path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), '.minecraft')]
        case 'darwin':
            return [path.join(home, 'Library', 'Application Support', 'minecraft')]
        default:
            return [
                path.join(home, '.minecraft'),
                path.join(home, '.var', 'app', 'com.mojang.Minecraft', '.minecraft')
            ]
    }
}

/**
 * The vanilla .minecraft folder, if there is one.
 *
 * @returns {Promise<string|null>}
 */
async function findVanillaDir(home = os.homedir()){
    for(const dir of vanillaCandidates(home)){
        if(await fs.pathExists(dir)){
            return dir
        }
    }
    return null
}

/**
 * Data directories of Prism Launcher and MultiMC, with the name of their config file.
 */
function launcherDataCandidates(home = os.homedir()){
    const out = []
    const add = (dir, cfg) => out.push({ dir, cfg })
    switch(process.platform){
        case 'win32': {
            const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
            add(path.join(appData, 'PrismLauncher'), 'prismlauncher.cfg')
            break
        }
        case 'darwin':
            add(path.join(home, 'Library', 'Application Support', 'PrismLauncher'), 'prismlauncher.cfg')
            break
        default:
            add(path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'PrismLauncher'), 'prismlauncher.cfg')
            add(path.join(home, '.var', 'app', 'org.prismlauncher.PrismLauncher', 'data', 'PrismLauncher'), 'prismlauncher.cfg')
            add(path.join(home, '.local', 'share', 'multimc'), 'multimc.cfg')
            add(path.join(home, '.local', 'share', 'MultiMC'), 'multimc.cfg')
    }
    return out
}

/**
 * Parse an INI-like file of `key=value` lines (instance.cfg, prismlauncher.cfg).
 */
function parseCfg(text){
    const out = {}
    for(const line of text.split(/\r?\n/)){
        const i = line.indexOf('=')
        if(i > 0 && !line.startsWith('[')){
            out[line.slice(0, i).trim()] = line.slice(i + 1).trim()
        }
    }
    return out
}

async function readCfg(file){
    try {
        return parseCfg(await fs.readFile(file, 'utf8'))
    } catch {
        return null
    }
}

/**
 * Whether a folder is a Prism Launcher / MultiMC instance (not its game folder).
 */
async function isMmcInstance(dir){
    return await fs.pathExists(path.join(dir, 'instance.cfg')) || await fs.pathExists(path.join(dir, 'mmc-pack.json'))
}

/**
 * The game folder inside a Prism / MultiMC instance. Prism uses .minecraft, older MultiMC
 * instances use minecraft.
 */
async function mmcGameDir(instanceDir){
    for(const name of ['.minecraft', 'minecraft']){
        if(await fs.pathExists(path.join(instanceDir, name))){
            return path.join(instanceDir, name)
        }
    }
    return path.join(instanceDir, '.minecraft')
}

/**
 * The Minecraft version of a Prism / MultiMC instance, from its component list.
 *
 * @returns {Promise<string|null>}
 */
async function mmcMinecraftVersion(instanceDir){
    try {
        const pack = await fs.readJson(path.join(instanceDir, 'mmc-pack.json'))
        const component = (pack.components || []).find(c => c.uid === 'net.minecraft')
        return component != null && typeof component.version === 'string' ? component.version : null
    } catch {
        return null
    }
}

/**
 * The Minecraft version that last wrote a game folder's options.txt.
 *
 * @returns {Promise<string|null>}
 */
async function optionsMinecraftVersion(gameDir){
    try {
        const entries = mc.entriesOf(mc.parseOptions(await fs.readFile(path.join(gameDir, 'options.txt'), 'utf8')))
        return mc.minecraftForDataVersion(Number(entries.version))
    } catch {
        return null
    }
}

/** Image types Prism Launcher and MultiMC take as instance icons. */
const ICON_EXTENSIONS = ['.png', '.svg', '.jpg', '.jpeg', '.gif', '.webp', '.ico']

/**
 * Where a Prism Launcher / MultiMC data directory keeps its instances and its custom icons;
 * both can be moved in the launcher's settings.
 *
 * @returns {Promise<{instancesDir: string, iconsDir: string}>}
 */
async function launcherFolders(dir, cfg){
    const settings = await readCfg(path.join(dir, cfg)) ?? {}
    const resolve = value => path.isAbsolute(value) ? value : path.join(dir, value)
    return {
        instancesDir: resolve(settings.InstanceDir || 'instances'),
        iconsDir: resolve(settings.IconsDir || 'icons')
    }
}

/**
 * Copies of Prism Launcher's built-in instance icons, which live inside Prism itself. Credits
 * and licences in images/instances/CREDITS.md; Prism's own logo and those of Modrinth and
 * NeoForge are not among them.
 */
const BUILTIN_ICONS_DIR = path.join(__dirname, '..', 'images', 'instances')
const BUILTIN_ICONS = {
    ...Object.fromEntries([
        'bee', 'brick', 'chicken', 'creeper', 'diamond', 'dirt', 'enderman', 'enderpearl', 'fabricmc',
        'flame', 'fox', 'ftb_logo', 'gear', 'gold', 'grass', 'herobrine', 'iron', 'magitech', 'meat',
        'netherstar', 'planks', 'quiltmc', 'skeleton', 'squarecreeper', 'steve', 'stone', 'tnt'
    ].map(key => [key, `${key}.svg`])),
    forge: 'forge.png',
    liteloader: 'liteloader.png'
}

/**
 * The image file of a Prism / MultiMC instance's icon: one the player added to the launcher's
 * icons folder, else the copy of the built-in icon of that name. Prism shows grass for
 * "default" and for keys it does not know, so its instances do the same; MultiMC's own default
 * is not among the copies, so there it is null.
 *
 * @param {string} iconsDir The launcher's icons folder.
 * @param {string|undefined} iconKey The instance's iconKey from instance.cfg.
 * @param {boolean} [prism] Whether the instance belongs to Prism Launcher.
 * @returns {Promise<string|null>}
 */
async function mmcIconFile(iconsDir, iconKey, prism = true){
    const key = iconKey || 'default'
    if(!/[\\/]/.test(key) && !key.startsWith('.')){
        for(const ext of ICON_EXTENSIONS){
            const file = path.join(iconsDir, key + ext)
            if(await fs.pathExists(file)){
                return file
            }
        }
    }
    const builtin = BUILTIN_ICONS[key] ?? (prism ? BUILTIN_ICONS.grass : null)
    return builtin != null ? path.join(BUILTIN_ICONS_DIR, builtin) : null
}

/**
 * The icons folder of the launcher an instance belongs to, for an instance known only by its
 * folder (picked by hand), and whether that launcher is Prism. Icons sit beside the instances
 * folder unless moved; an instance whose launcher is unknown is taken for Prism's.
 *
 * @returns {Promise<{iconsDir: string, prism: boolean}>}
 */
async function iconsDirFor(instanceDir, home = os.homedir()){
    const parent = path.dirname(instanceDir)
    for(const { dir, cfg } of launcherDataCandidates(home)){
        const folders = await launcherFolders(dir, cfg)
        if(path.resolve(folders.instancesDir) === parent){
            return { iconsDir: folders.iconsDir, prism: cfg !== 'multimc.cfg' }
        }
    }
    const dataDir = path.dirname(parent)
    for(const cfg of ['prismlauncher.cfg', 'multimc.cfg']){
        if(await fs.pathExists(path.join(dataDir, cfg))){
            return { iconsDir: (await launcherFolders(dataDir, cfg)).iconsDir, prism: cfg !== 'multimc.cfg' }
        }
    }
    return { iconsDir: path.join(dataDir, 'icons'), prism: true }
}

/**
 * List the Prism Launcher and MultiMC instances on this computer.
 *
 * @returns {Promise<Array<{name: string, path: string, minecraftVersion: string|null, launcher: string, icon: string|null}>>}
 */
async function listMmcInstances(home = os.homedir()){
    const found = []
    const seen = new Set()
    for(const { dir, cfg } of launcherDataCandidates(home)){
        if(!await fs.pathExists(dir)){
            continue
        }
        const { instancesDir, iconsDir } = await launcherFolders(dir, cfg)
        let names
        try {
            names = await fs.readdir(instancesDir)
        } catch {
            continue
        }
        for(const name of names){
            const instanceDir = path.join(instancesDir, name)
            if(name.startsWith('.') || name.startsWith('_') || seen.has(instanceDir) || !await isMmcInstance(instanceDir)){
                continue
            }
            seen.add(instanceDir)
            const info = await readCfg(path.join(instanceDir, 'instance.cfg'))
            found.push({
                name: info != null && info.name ? info.name : name,
                path: instanceDir,
                minecraftVersion: await mmcMinecraftVersion(instanceDir),
                launcher: cfg === 'multimc.cfg' ? 'MultiMC' : 'Prism Launcher',
                icon: await mmcIconFile(iconsDir, info?.iconKey, cfg !== 'multimc.cfg')
            })
        }
    }
    return found.sort((a, b) => a.name.localeCompare(b.name))
}

/** The release a LabyMod profile names, or null when it follows the latest one. */
function labyMinecraftVersion(profile){
    return /^\d/.test(profile.minecraftVersion ?? '') ? profile.minecraftVersion : null
}

async function labyIconFile(profile){
    return profile.iconFile != null && await fs.pathExists(profile.iconFile) ? profile.iconFile : null
}

/**
 * List the LabyMod profiles of Laby Launcher on this computer. Their `path` names the profile
 * rather than the game folder, as several profiles usually share .minecraft.
 *
 * @returns {Promise<Array<{name: string, path: string, gameDir: string, minecraftVersion: string|null, icon: string|null, lastPlayed: number}>>}
 */
async function listLabyProfiles(home = os.homedir()){
    const launcher = await LabyLauncher.findLabyLauncher({ home })
    const found = await Promise.all((launcher?.profiles ?? []).map(async profile => ({
        name: profile.name,
        path: profile.path,
        gameDir: profile.gameDir,
        minecraftVersion: labyMinecraftVersion(profile),
        icon: await labyIconFile(profile),
        lastPlayed: profile.lastPlayed
    })))
    return found.sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * Work out what a folder the player picked is: a Prism / MultiMC instance (or the game folder
 * inside one), a LabyMod profile, or a plain game folder such as vanilla .minecraft.
 *
 * @param {string} folder
 * @returns {Promise<{kind: 'mmc'|'laby'|'vanilla', gameDir: string, name: string, minecraftVersion: string|null, icon: string|null, exists: boolean, profile?: Object}>}
 */
async function resolveFolder(folder, home = os.homedir()){
    const dir = path.resolve(folder)
    let instanceDir = null
    if(await isMmcInstance(dir)){
        instanceDir = dir
    } else if(['.minecraft', 'minecraft'].includes(path.basename(dir)) && await isMmcInstance(path.dirname(dir))){
        instanceDir = path.dirname(dir)
    }
    if(instanceDir != null){
        const gameDir = instanceDir === dir ? await mmcGameDir(instanceDir) : dir
        const info = await readCfg(path.join(instanceDir, 'instance.cfg'))
        return {
            kind: 'mmc',
            gameDir,
            name: info != null && info.name ? info.name : path.basename(instanceDir),
            minecraftVersion: await mmcMinecraftVersion(instanceDir) || await optionsMinecraftVersion(gameDir),
            icon: await iconsDirFor(instanceDir, home).then(({ iconsDir, prism }) => mmcIconFile(iconsDir, info?.iconKey, prism)),
            exists: await fs.pathExists(gameDir)
        }
    }
    const profile = await LabyLauncher.profileAt(dir, { home })
    if(profile != null){
        return {
            kind: 'laby',
            gameDir: profile.gameDir,
            name: profile.name,
            minecraftVersion: labyMinecraftVersion(profile) || await optionsMinecraftVersion(profile.gameDir),
            icon: await labyIconFile(profile),
            exists: await fs.pathExists(profile.gameDir),
            profile
        }
    }
    return {
        kind: 'vanilla',
        gameDir: dir,
        name: path.basename(dir),
        minecraftVersion: await optionsMinecraftVersion(dir),
        icon: null,
        exists: await fs.pathExists(dir)
    }
}

/**
 * How many packs a game folder's resourcepacks or shaderpacks folder holds: zips and unpacked
 * folders, not the .txt settings Iris and OptiFine keep beside shader packs.
 */
async function countPacks(dir){
    let names
    try {
        names = await fs.readdir(dir, { withFileTypes: true })
    } catch {
        return 0
    }
    return names.filter(e => !e.name.startsWith('.') && (e.isDirectory() || e.name.toLowerCase().endsWith('.zip'))).length
}

/**
 * What the onboarding shows about a folder: its version, its packs and when it was last played.
 * Null when the game was never started there (no options.txt), as there is nothing to bring over.
 *
 * `lastPlayed` is only given by sources that know it better than their options.txt does.
 *
 * @param {{kind: 'mmc'|'laby'|'vanilla', path: string, gameDir: string, name: string, launcher: string|null, minecraftVersion: string|null, icon: string|null}} source
 */
async function withDetails(source){
    let stat
    try {
        stat = await fs.stat(path.join(source.gameDir, 'options.txt'))
    } catch {
        return null
    }
    return {
        ...source,
        minecraftVersion: source.minecraftVersion || await optionsMinecraftVersion(source.gameDir),
        resourcePacks: await countPacks(path.join(source.gameDir, 'resourcepacks')),
        shaderPacks: await countPacks(path.join(source.gameDir, 'shaderpacks')),
        lastPlayed: source.lastPlayed ?? stat.mtimeMs
    }
}

/**
 * Every Minecraft on this computer that has been played and could be paired: the official
 * launcher's folder, each Prism / MultiMC instance and each LabyMod profile, most recently played
 * first.
 *
 * @returns {Promise<Array<{kind: 'mmc'|'laby'|'vanilla', path: string, gameDir: string, name: string, launcher: string|null, minecraftVersion: string|null, icon: string|null, resourcePacks: number, shaderPacks: number, lastPlayed: number}>>}
 */
async function findSources(home = os.homedir()){
    const candidates = []
    const vanilla = await findVanillaDir(home)
    if(vanilla != null){
        candidates.push({ kind: 'vanilla', path: vanilla, gameDir: vanilla, name: path.basename(vanilla), launcher: null, minecraftVersion: null, icon: null })
    }
    for(const inst of await listMmcInstances(home)){
        candidates.push({ kind: 'mmc', path: inst.path, gameDir: await mmcGameDir(inst.path), name: inst.name, launcher: inst.launcher, minecraftVersion: inst.minecraftVersion, icon: inst.icon })
    }
    for(const profile of await listLabyProfiles(home)){
        // Its options.txt is usually shared, so only the profile itself knows whether it was played.
        if(profile.lastPlayed > 0){
            candidates.push({ kind: 'laby', launcher: 'LabyMod', ...profile })
        }
    }
    const found = (await Promise.all(candidates.map(withDetails))).filter(s => s != null)
    // An options.txt last written as a LabyMod session ended was written by LabyMod, not by the
    // official launcher's game in the same folder: list the profile first then.
    for(const laby of found.filter(s => s.kind === 'laby')){
        const shared = found.find(s => s.kind === 'vanilla' && path.resolve(s.gameDir) === path.resolve(laby.gameDir))
        if(shared != null && Math.abs(shared.lastPlayed - laby.lastPlayed) < SESSION_END_SLACK_MS){
            laby.lastPlayed = Math.max(laby.lastPlayed, shared.lastPlayed + 1)
        }
    }
    return found.sort((a, b) => b.lastPlayed - a.lastPlayed)
}

/**
 * A folder the player picked by hand, described like findSources does. Never null: a folder that
 * was not played yet still has nothing in it, which is shown as such.
 */
async function describeFolder(folder, home = os.homedir()){
    const info = await resolveFolder(folder, home)
    const source = { kind: info.kind, path: path.resolve(folder), gameDir: info.gameDir, name: info.name, launcher: info.kind === 'laby' ? 'LabyMod' : null, minecraftVersion: info.minecraftVersion, icon: info.icon }
    return await withDetails(source) ?? { ...source, resourcePacks: 0, shaderPacks: 0, lastPlayed: 0 }
}

/**
 * Sync id of an outside folder. It follows the folder, so pointing sync at a different folder
 * starts fresh instead of mixing up what was recorded for the old one.
 */
function participantId(folder){
    return `external-${crypto.createHash('sha1').update(path.resolve(folder)).digest('hex').slice(0, 10)}`
}

function normalizeDirection(direction){
    return DIRECTIONS.includes(direction) ? direction : DEFAULT_DIRECTION
}

/**
 * Whether a game runs shaders: a loader among its mods, or the settings OptiFine, Iris or Oculus
 * leave behind.
 *
 * @param {string} gameDir
 * @param {string} [configDir] Its config folder, when that is somewhere else.
 * @param {string[]} [modsDirs] Its mods folders, when they are somewhere else.
 */
async function hasShaderLoader(gameDir, configDir = path.join(gameDir, 'config'), modsDirs = [path.join(gameDir, 'mods')]){
    for(const dir of modsDirs){
        try {
            if((await fs.readdir(dir)).some(f => /\.jar$/i.test(f) && /optifine|iris|oculus|angelica/i.test(f))){
                return true
            }
        } catch {
            // No mods folder.
        }
    }
    for(const marker of [path.join(gameDir, 'optionsshaders.txt'), path.join(configDir, 'iris.properties'), path.join(configDir, 'oculus.properties')]){
        if(await fs.pathExists(marker)){
            return true
        }
    }
    return false
}

/** Settings files in the game folder that Laby Launcher sets aside when only the overlay had them. */
const KEPT_FILES = ['optionsof.txt', 'optionsshaders.txt']

/**
 * Where a LabyMod profile keeps what settings sync looks for outside its game folder.
 *
 * @param {Object} profile See labylauncher.js.
 * @returns {Promise<{configDir: string, files: Object<string, string>, hasShaderLoader: boolean}>}
 */
async function labyFiles(profile){
    const files = {}
    if(profile.keptDir != null){
        for(const name of KEPT_FILES){
            const kept = path.join(profile.keptDir, name)
            // Laby Launcher prefers the game folder's file when both exist.
            if(!await fs.pathExists(path.join(profile.gameDir, name)) && await fs.pathExists(kept)){
                files[name] = kept
            }
        }
    }
    const configDir = path.join(profile.privateDir, 'config')
    const modsDirs = [path.join(profile.privateDir, 'mods'), profile.addonsDir]
    const version = labyMinecraftVersion(profile)
    if(profile.loader != null && version != null){
        const loader = profile.loader === 'neoforged' ? 'neoforge' : profile.loader
        modsDirs.push(...profile.loaderDirs.map(dir => path.join(dir, loader, version, 'mods')))
    }
    return {
        configDir,
        files,
        hasShaderLoader: files['optionsshaders.txt'] != null || await hasShaderLoader(profile.gameDir, configDir, modsDirs)
    }
}

/**
 * Every folder a game could be running in that uses a game folder's options.txt: the folder
 * itself, and those of the LabyMod profiles that share it. LabyMod starts in a folder of its own
 * and logs to another one, so the shared folder alone looks unused while it runs.
 */
async function foldersUsing(gameDir, home){
    const dirs = [gameDir]
    const launcher = await LabyLauncher.findLabyLauncher({ home })
    for(const profile of launcher?.profiles ?? []){
        if(profile.overlayDir != null && path.resolve(profile.gameDir) === path.resolve(gameDir)){
            dirs.push(profile.overlayDir, profile.privateDir)
        }
    }
    return dirs
}

/**
 * Turn the player's choice into a settings sync participant.
 *
 * `configDir` and `files` say where settings files are that are not in `dir`; `runDirs` are the
 * folders to check for a running game.
 *
 * @param {{path: string, direction: string}} choice
 * @returns {Promise<{id: string, dir: string, configDir?: string, files?: Object<string, string>, runDirs: string[], minecraftVersion: string|null, external: true, readFrom: boolean, writeTo: boolean}|null>}
 *          Null when nothing is chosen or the folder is gone.
 */
async function participantFor(choice, home = os.homedir()){
    if(choice == null || !choice.path){
        return null
    }
    const resolved = await resolveFolder(choice.path, home)
    if(!resolved.exists){
        return null
    }
    const direction = normalizeDirection(choice.direction)
    return {
        id: participantId(choice.path),
        dir: resolved.gameDir,
        minecraftVersion: resolved.minecraftVersion,
        ...(resolved.profile != null
            ? await labyFiles(resolved.profile)
            : { hasShaderLoader: await hasShaderLoader(resolved.gameDir) }),
        runDirs: await foldersUsing(resolved.gameDir, home),
        external: true,
        readFrom: direction !== 'export',
        writeTo: direction !== 'import'
    }
}

module.exports = {
    DIRECTIONS,
    DEFAULT_DIRECTION,
    vanillaCandidates,
    BUILTIN_ICONS,
    findVanillaDir,
    listMmcInstances,
    listLabyProfiles,
    findSources,
    describeFolder,
    resolveFolder,
    participantId,
    participantFor,
    normalizeDirection
}
