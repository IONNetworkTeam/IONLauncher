/**
 * The ION Client addon for LabyMod 4.
 *
 * LabyMod only runs from Laby Launcher, so ION can't start it. What ION can do is put its addon
 * where LabyMod looks for addons, which LabyMod reads on its next start. No LabyMod review is
 * involved.
 *
 * Laby Launcher keeps a data folder with `instances.json` (the player's profiles) and one folder
 * per profile. Profiles share `<.minecraft>/labymod-neo/addons` by default; only those with addon
 * sharing switched off use `instances/<uid>/addons` (see addonsDirOf). The addon goes into every LabyMod profile whose Minecraft
 * version it supports (its `addon.json` says which). Older setups without Laby Launcher's data
 * folder use one shared `<.minecraft>/labymod-neo/addons`, which is used as a fallback.
 *
 * The addon is a release asset of IONClientMod (`ionclient-<version>-labymod.jar`). Addons are
 * recognised by the namespace in their `addon.json`, not by file name, so a copy installed from
 * LabyMod's addon store counts as installed too.
 *
 * No Electron dependencies, so it can be tested on its own.
 */

const AdmZip = require('adm-zip')
const crypto = require('crypto')
const fs     = require('fs-extra')
const got    = require('got')
const os     = require('os')
const path   = require('path')

const ExternalMC = require('./externalmc')

const REPO = 'Juli0q/IONClientMod'
const NAMESPACE = 'ionclient'
const ASSET_PATTERN = /^ionclient-.+-labymod\.jar$/i
/** The name ION installs the addon under. */
const ADDON_FILE = 'ionnetwork-ionclient.jar'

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
    const dir = typeof instance.gameDirectory === 'string' && instance.gameDirectory !== '' ? instance.gameDirectory : gameDir
    return path.join(dir, 'labymod-neo', 'addons')
}

/**
 * The LabyMod profiles of a Laby Launcher data folder, or null when it isn't one.
 *
 * @returns {Promise<{id: string, name: string, minecraftVersion: string|null, addonsDir: string}[]|null>}
 */
async function readInstances(dataDir, { home = os.homedir(), env = process.env, platform = process.platform } = {}){
    let index
    try {
        index = JSON.parse(await fs.readFile(path.join(dataDir, 'instances.json'), 'utf8'))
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
        .map(i => ({
            id: i.uid,
            name: typeof i.name === 'string' ? i.name : i.uid,
            minecraftVersion: (i.components || []).find(c => c?.uid === 'net.minecraft')?.version ?? null,
            addonsDir: addonsDirOf(i, dataDir, gameDir)
        }))
}

/**
 * LabyMod on this computer: Laby Launcher's data folder and its LabyMod profiles, or the shared
 * `labymod-neo` folder of older setups (one profile, any version).
 *
 * @param {{home?: string, env?: Object, platform?: string}} [where]
 * @returns {Promise<{dataDir: string, instances: Object[]}|null>}
 */
async function findLabyMod({ home = os.homedir(), env = process.env, platform = process.platform } = {}){
    for(const dataDir of labyDataCandidates(home, env, platform)){
        const instances = await readInstances(dataDir, { home, env, platform })
        if(instances != null) return { dataDir, instances }
    }
    for(const minecraftDir of ExternalMC.vanillaCandidates(home)){
        const labyDir = path.join(minecraftDir, 'labymod-neo')
        if(await isDirectory(labyDir)){
            return { dataDir: labyDir, instances: [{ id: 'labymod-neo', name: 'LabyMod', minecraftVersion: null, addonsDir: path.join(labyDir, 'addons') }] }
        }
    }
    return null
}

async function isDirectory(p){
    try {
        return (await fs.stat(p)).isDirectory()
    } catch {
        return false
    }
}

/** Compare dotted versions numerically (1.21.1 > 1.8.9). */
function compareVersions(a, b){
    const pa = String(a).split('.').map(n => parseInt(n, 10) || 0)
    const pb = String(b).split('.').map(n => parseInt(n, 10) || 0)
    for(let i = 0; i < Math.max(pa.length, pb.length); i++){
        const d = (pa[i] ?? 0) - (pb[i] ?? 0)
        if(d !== 0) return d
    }
    return 0
}

/**
 * Whether an addon's `compatibleMinecraftVersions` (LabyMod's syntax: `*`, `1.8.9`, ranges like
 * `1.16.5<1.19.2` or `1.18.2<*`, separated by commas) covers a Minecraft version. A profile of
 * unknown version (the old shared folder) takes the addon; `latest-release` and the like don't.
 */
function supportsVersion(spec, minecraftVersion){
    if(minecraftVersion == null) return true
    if(spec == null || String(spec).trim() === '*') return true
    if(!/^\d+(\.\d+)*$/.test(minecraftVersion)) return false
    return String(spec).split(',').map(s => s.trim()).filter(Boolean).some(part => {
        if(part === '*') return true
        const [from, to] = part.split('<')
        if(to === undefined) return compareVersions(from, minecraftVersion) === 0
        return compareVersions(minecraftVersion, from) >= 0 && (to === '*' || compareVersions(minecraftVersion, to) <= 0)
    })
}

/**
 * The `addon.json` of a LabyMod addon jar, or null when the file isn't one.
 *
 * @param {string} file
 * @returns {Object|null}
 */
function readAddonInfo(file){
    try {
        const entry = new AdmZip(file).getEntry('addon.json')
        return entry ? JSON.parse(entry.getData().toString('utf8')) : null
    } catch {
        return null
    }
}

/**
 * Every copy of the ION addon in an addons folder (normally one).
 *
 * @param {string} addonsDir
 * @returns {Promise<{file: string, version: string|null}[]>}
 */
async function findInstalled(addonsDir){
    let names
    try {
        names = await fs.readdir(addonsDir)
    } catch {
        return []
    }
    const found = []
    for(const name of names.filter(n => n.toLowerCase().endsWith('.jar')).sort()){
        const file = path.join(addonsDir, name)
        const info = readAddonInfo(file)
        if(info?.namespace === NAMESPACE){
            found.push({ file, version: typeof info.version === 'string' ? info.version : null })
        }
    }
    return found
}

/**
 * The release to install from a list of GitHub releases (newest first): the newest stable one
 * that carries the addon, or with `allowPrerelease` the newest of any kind. When no stable
 * release carries it yet, the newest pre-release that does is used anyway, since the addon may
 * only exist in pre-releases at first.
 *
 * @param {Object[]} releases As the GitHub API returns them.
 * @param {boolean} allowPrerelease
 * @returns {{tag: string, version: string, asset: Object}|null}
 */
function pickRelease(releases, allowPrerelease){
    const candidates = []
    for(const r of releases || []){
        if(r.draft) continue
        const asset = (r.assets || []).find(a => ASSET_PATTERN.test(a.name))
        if(asset) candidates.push({ release: r, asset })
    }
    const chosen = (allowPrerelease ? candidates[0] : null)
        ?? candidates.find(c => !c.release.prerelease)
        ?? candidates[0]
    if(chosen == null) return null
    const tag = chosen.release.tag_name
    return {
        tag,
        version: String(tag).replace(/^v/, ''),
        asset: {
            name: chosen.asset.name,
            size: chosen.asset.size,
            url: chosen.asset.browser_download_url,
            sha256: typeof chosen.asset.digest === 'string' && chosen.asset.digest.startsWith('sha256:')
                ? chosen.asset.digest.slice('sha256:'.length) : null
        }
    }
}

/**
 * The addon release to install, from IONClientMod's releases. Uses a conditional request so
 * repeated checks don't eat GitHub's hourly limit; `cache` is what a previous call returned.
 *
 * @returns {Promise<{release: Object|null, cache: Object}>}
 */
async function fetchRelease(allowPrerelease, cache = null, request = got){
    const headers = {
        'User-Agent': 'ION-Launcher',
        'Accept': 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28'
    }
    if(cache?.etag) headers['If-None-Match'] = cache.etag
    const res = await request(`https://api.github.com/repos/${REPO}/releases?per_page=20`,
        { headers, responseType: 'json', throwHttpErrors: false, timeout: 8000 })
    let releases
    if(res.statusCode === 304 && cache?.releases){
        releases = cache.releases
    } else if(res.statusCode === 200 && Array.isArray(res.body)){
        // Keep only what pickRelease reads, so the cache in the config stays small.
        releases = res.body.map(r => ({
            tag_name: r.tag_name,
            draft: !!r.draft,
            prerelease: !!r.prerelease,
            assets: (r.assets || []).filter(a => ASSET_PATTERN.test(a.name))
                .map(a => ({ name: a.name, size: a.size, browser_download_url: a.browser_download_url, digest: a.digest ?? null }))
        }))
    } else {
        throw new Error(`GitHub answered ${res.statusCode} for ${REPO}`)
    }
    return {
        release: pickRelease(releases, allowPrerelease),
        cache: { etag: res.headers?.etag || cache?.etag || null, releases, fetchedAt: Date.now() }
    }
}

/**
 * The addon in each LabyMod profile.
 *
 * @returns {Promise<{instance: Object, installed: {file: string, version: string|null}|null}[]>}
 */
async function installedState(laby){
    const out = []
    for(const instance of laby?.instances || []){
        out.push({ instance, installed: (await findInstalled(instance.addonsDir))[0] ?? null })
    }
    return out
}

/**
 * Download the addon and put it into every LabyMod profile it supports, replacing any other copy
 * there so LabyMod never sees two. The jar is checked (size, SHA-256 when GitHub publishes one,
 * and that it really is the ION addon) before anything is replaced.
 *
 * @param {{instances: Object[]}} laby As findLabyMod returns it.
 * @param {{asset: Object}} release As pickRelease returns it.
 * @returns {Promise<{installed: Object[], skipped: Object[]}>} The profiles it went into, and those
 * whose Minecraft version it doesn't support.
 */
async function install(laby, release, request = got){
    const { asset } = release
    const res = await request(asset.url, { responseType: 'buffer', throwHttpErrors: false, timeout: 30000 })
    if(res.statusCode !== 200) throw new Error(`Download failed (${res.statusCode})`)
    const bytes = res.body
    if(asset.size != null && bytes.length !== asset.size){
        throw new Error(`Download is ${bytes.length} bytes, expected ${asset.size}`)
    }
    if(asset.sha256 && crypto.createHash('sha256').update(bytes).digest('hex') !== asset.sha256){
        throw new Error('Download does not match its SHA-256')
    }
    let info = null
    try {
        const entry = new AdmZip(bytes).getEntry('addon.json')
        info = entry ? JSON.parse(entry.getData().toString('utf8')) : null
    } catch {
        info = null
    }
    if(info?.namespace !== NAMESPACE) throw new Error('The download is not the ION LabyMod addon')

    const installed = []
    const skipped = []
    for(const instance of laby.instances){
        if(!supportsVersion(info.compatibleMinecraftVersions, instance.minecraftVersion)){
            skipped.push(instance)
            continue
        }
        await fs.mkdirp(instance.addonsDir)
        const target = path.join(instance.addonsDir, ADDON_FILE)
        const tmp = `${target}.${process.pid}.tmp`
        await fs.writeFile(tmp, bytes)
        for(const old of await findInstalled(instance.addonsDir)){
            if(old.file !== target) await fs.remove(old.file)
        }
        await fs.rename(tmp, target)
        installed.push(instance)
    }
    return { installed, skipped }
}

/**
 * Remove every copy of the addon from every LabyMod profile.
 *
 * @returns {Promise<number>} How many files were removed.
 */
async function uninstall(laby){
    let removed = 0
    for(const instance of laby?.instances || []){
        const copies = await findInstalled(instance.addonsDir)
        for(const { file } of copies) await fs.remove(file)
        removed += copies.length
    }
    return removed
}

/**
 * Whether `latest` is newer than `installed`, for versions like 1.2.0 and 1.2.0-beta.4
 * (a release is newer than its own pre-releases).
 */
function isNewer(latest, installed){
    if(latest == null) return false
    if(installed == null) return true
    const parse = v => {
        const [core, pre] = String(v).replace(/^v/, '').split('-', 2)
        return { nums: core.split('.').map(n => parseInt(n, 10) || 0), pre: pre ?? null }
    }
    const a = parse(latest)
    const b = parse(installed)
    for(let i = 0; i < Math.max(a.nums.length, b.nums.length); i++){
        const d = (a.nums[i] ?? 0) - (b.nums[i] ?? 0)
        if(d !== 0) return d > 0
    }
    if(a.pre === b.pre) return false
    if(a.pre == null) return true
    if(b.pre == null) return false
    return a.pre.localeCompare(b.pre, undefined, { numeric: true }) > 0
}

module.exports = {
    REPO,
    NAMESPACE,
    ADDON_FILE,
    labyDataCandidates,
    findLabyMod,
    supportsVersion,
    readAddonInfo,
    findInstalled,
    installedState,
    pickRelease,
    fetchRelease,
    install,
    uninstall,
    isNewer
}
