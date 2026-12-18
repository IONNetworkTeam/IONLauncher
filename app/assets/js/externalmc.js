/**
 * Minecraft installations outside the launcher that settings sync can pair with: the vanilla
 * .minecraft folder of the official launcher, or an instance of Prism Launcher or MultiMC.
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

const mc = require('./mcoptions')

const DIRECTIONS = ['import', 'both', 'export']
const DEFAULT_DIRECTION = 'import'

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

/**
 * Work out what a folder the player picked is: a Prism / MultiMC instance (or the game folder
 * inside one) or a plain game folder such as vanilla .minecraft.
 *
 * @param {string} folder
 * @returns {Promise<{kind: 'mmc'|'vanilla', gameDir: string, name: string, minecraftVersion: string|null, icon: string|null, exists: boolean}>}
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
 * @param {{kind: 'mmc'|'vanilla', path: string, gameDir: string, name: string, launcher: string|null, minecraftVersion: string|null, icon: string|null}} source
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
        lastPlayed: stat.mtimeMs
    }
}

/**
 * Every Minecraft on this computer that has been played and could be paired: the official
 * launcher's folder and each Prism / MultiMC instance, most recently played first.
 *
 * @returns {Promise<Array<{kind: 'mmc'|'vanilla', path: string, gameDir: string, name: string, launcher: string|null, minecraftVersion: string|null, icon: string|null, resourcePacks: number, shaderPacks: number, lastPlayed: number}>>}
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
    const found = (await Promise.all(candidates.map(withDetails))).filter(s => s != null)
    return found.sort((a, b) => b.lastPlayed - a.lastPlayed)
}

/**
 * A folder the player picked by hand, described like findSources does. Never null: a folder that
 * was not played yet still has nothing in it, which is shown as such.
 */
async function describeFolder(folder, home = os.homedir()){
    const info = await resolveFolder(folder, home)
    const source = { kind: info.kind, path: path.resolve(folder), gameDir: info.gameDir, name: info.name, launcher: null, minecraftVersion: info.minecraftVersion, icon: info.icon }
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
 * Whether a game folder runs shaders: a loader among its mods, or the settings OptiFine, Iris or
 * Oculus leave behind.
 */
async function hasShaderLoader(gameDir){
    try {
        if((await fs.readdir(path.join(gameDir, 'mods'))).some(f => /\.jar$/i.test(f) && /optifine|iris|oculus|angelica/i.test(f))){
            return true
        }
    } catch {
        // No mods folder.
    }
    for(const marker of ['optionsshaders.txt', path.join('config', 'iris.properties'), path.join('config', 'oculus.properties')]){
        if(await fs.pathExists(path.join(gameDir, marker))){
            return true
        }
    }
    return false
}

/**
 * Turn the player's choice into a settings sync participant.
 *
 * @param {{path: string, direction: string}} choice
 * @returns {Promise<{id: string, dir: string, minecraftVersion: string|null, external: true, readFrom: boolean, writeTo: boolean}|null>}
 *          Null when nothing is chosen or the folder is gone.
 */
async function participantFor(choice){
    if(choice == null || !choice.path){
        return null
    }
    const resolved = await resolveFolder(choice.path)
    if(!resolved.exists){
        return null
    }
    const direction = normalizeDirection(choice.direction)
    return {
        id: participantId(choice.path),
        dir: resolved.gameDir,
        minecraftVersion: resolved.minecraftVersion,
        hasShaderLoader: await hasShaderLoader(resolved.gameDir),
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
    findSources,
    describeFolder,
    resolveFolder,
    participantId,
    participantFor,
    normalizeDirection
}
