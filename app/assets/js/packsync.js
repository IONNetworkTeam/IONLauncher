/**
 * Shares resource packs and shader packs between instances.
 *
 * Every participating instance's resourcepacks/ and shaderpacks/ directories are scanned. A pack
 * first seen in one instance (its origin) is linked into every other instance where it works:
 * resource packs when their pack format fits the instance's Minecraft version, shader packs when
 * the instance has a shader loader (OptiFine, Iris, Oculus or Angelica). Zip packs are hard
 * linked so they take no extra disk space; folder packs are symlinked. Copying is the fallback
 * when linking is impossible. A pack can be forced into every instance ("everywhere") or kept out
 * of sharing ("off") per pack. Removing a linked copy by hand keeps that pack out of that
 * instance until the player shares it again.
 *
 * Safety rules:
 * - A folder that is missing, or that lost every shared pack at once (a reinstall), tells
 *   nothing: no pack counts as deleted from it.
 * - When the origin is gone that way, or no longer takes part, a linked copy takes over as the
 *   origin instead of the pack disappearing from everywhere.
 * - A copy that is the last one of its pack is moved to a trash folder, never deleted outright.
 * - Instances whose game is running are not changed.
 * - Packs are told apart by content (SHA-1), not only by name: an identical copy the player
 *   already has is linked, a different pack with the same name is reported as a conflict.
 *
 * Shader packs bring their settings: `shaderpacks/<pack>.txt` (OptiFine and Iris keep each pack's
 * options there) follows the most recent change to every instance that has the pack.
 *
 * A participant may live outside the launcher (a vanilla .minecraft folder or another launcher's
 * instance): it then gives its own folder as `dir`, and `readFrom: false` keeps its packs from
 * being shared while `writeTo: false` keeps packs from being linked into it.
 *
 * No Electron dependencies; the SettingsSync module owns the store and drives this.
 */

const crypto = require('crypto')
const fs     = require('fs-extra')
const path   = require('path')

/** How long removed packs stay in the trash. */
const TRASH_RETENTION_MS = 14 * 24 * 60 * 60 * 1000

const PACK_KINDS = [
    { dir: 'resourcepacks', kind: 'resource' },
    { dir: 'shaderpacks', kind: 'shader' }
]

/**
 * Resource pack format of Minecraft releases. 1.14+ jars carry the value in version.json; this
 * table covers older releases and serves as a fallback.
 */
const RESOURCE_FORMATS = [
    ['1.21.9', 69], ['1.21.7', 64], ['1.21.6', 63], ['1.21.5', 55], ['1.21.4', 46], ['1.21.2', 42], ['1.21', 34],
    ['1.20.5', 32], ['1.20.3', 22], ['1.20.2', 18], ['1.20', 15],
    ['1.19.4', 13], ['1.19.3', 12], ['1.19', 9],
    ['1.18', 8], ['1.17', 7], ['1.16.2', 6], ['1.15', 5], ['1.13', 4], ['1.11', 3], ['1.9', 2], ['1.6', 1]
]

const SHADER_LOADER_PATTERN = /optifine|iris|oculus|angelica/i

function parseVersion(v){
    return String(v).split('.').map(n => Number.parseInt(n, 10) || 0)
}

function compareVersions(a, b){
    const pa = parseVersion(a)
    const pb = parseVersion(b)
    for(let i = 0; i < Math.max(pa.length, pb.length); i++){
        const d = (pa[i] || 0) - (pb[i] || 0)
        if(d !== 0){
            return d
        }
    }
    return 0
}

/**
 * Resource pack format of a Minecraft release, from the built-in table.
 *
 * @param {string} mcVersion
 * @returns {number|null}
 */
function resourceFormatForMinecraft(mcVersion){
    for(const [since, format] of RESOURCE_FORMATS){
        if(compareVersions(mcVersion, since) >= 0){
            return format
        }
    }
    return null
}

/**
 * Resource pack format from a client jar's version.json. The shape changed twice: a number up to
 * 1.20.1, {resource, data} up to 1.21.8, {resource_major, resource_minor, ...} from 1.21.9.
 *
 * @param {Object} versionJson Parsed version.json.
 * @returns {number|null}
 */
function resourceFormatFromVersionJson(versionJson){
    const pv = versionJson != null ? versionJson.pack_version : undefined
    if(typeof pv === 'number'){
        return pv
    }
    if(pv != null && typeof pv === 'object'){
        if(typeof pv.resource_major === 'number'){
            return pv.resource_major
        }
        if(typeof pv.resource === 'number'){
            return pv.resource
        }
        if(Array.isArray(pv.resource) && typeof pv.resource[0] === 'number'){
            return pv.resource[0]
        }
    }
    return null
}

/** Major part of a pack format, which may be a number or a [major, minor] pair. */
function majorOf(value){
    if(typeof value === 'number'){
        return value
    }
    if(Array.isArray(value) && typeof value[0] === 'number'){
        return value[0]
    }
    return null
}

/**
 * Work out the range of resource pack formats a pack.mcmeta declares support for.
 *
 * @param {Object} mcmeta Parsed pack.mcmeta.
 * @returns {{min: number, max: number}|null} Null when the file declares nothing usable.
 */
function formatRangeOf(mcmeta){
    const pack = mcmeta != null ? mcmeta.pack : undefined
    if(pack == null || typeof pack !== 'object'){
        return null
    }
    // 1.21.9+: min_format / max_format, each a number or [major, minor].
    const minF = majorOf(pack.min_format)
    const maxF = majorOf(pack.max_format)
    if(minF != null || maxF != null){
        const base = majorOf(pack.pack_format)
        return { min: minF != null ? minF : (base != null ? base : maxF), max: maxF != null ? maxF : (base != null ? base : minF) }
    }
    // 1.20.2+: supported_formats as a number, [min, max] or {min_inclusive, max_inclusive}.
    const sf = pack.supported_formats
    if(typeof sf === 'number'){
        return { min: sf, max: sf }
    }
    if(Array.isArray(sf) && sf.length >= 2 && typeof sf[0] === 'number' && typeof sf[1] === 'number'){
        return { min: sf[0], max: sf[1] }
    }
    if(sf != null && typeof sf === 'object' && typeof sf.min_inclusive === 'number' && typeof sf.max_inclusive === 'number'){
        return { min: sf.min_inclusive, max: sf.max_inclusive }
    }
    const pf = majorOf(pack.pack_format)
    return pf != null ? { min: pf, max: pf } : null
}

function parseMcmeta(text){
    // Minecraft is lenient about pack.mcmeta; so are we (BOM, trailing commas).
    const cleaned = text.replace(/^\uFEFF/, '').replace(/,\s*([}\]])/g, '$1')
    return JSON.parse(cleaned)
}

/**
 * Read what a pack declares about itself.
 *
 * @param {string} packPath Path of the zip file or folder.
 * @param {'resource'|'shader'} kind
 * @returns {Promise<{formats: {min: number, max: number}|null, description: string|null, valid: boolean}>}
 *          `valid` is false when the pack does not look like a pack of that kind at all.
 */
async function readPackMeta(packPath, kind){
    const stats = await fs.stat(packPath)
    const isDir = stats.isDirectory()
    const readEntry = async (name) => {
        if(isDir){
            const file = path.join(packPath, name)
            return await fs.pathExists(file) ? await fs.readFile(file, 'utf8') : null
        }
        const AdmZip = require('adm-zip')
        const zip = new AdmZip(packPath)
        // Some packs are zipped with a top level folder; accept one level of nesting.
        const entry = zip.getEntry(name) || zip.getEntries().find(e => e.entryName.replace(/^[^/]+\//, '') === name)
        return entry != null ? entry.getData().toString('utf8') : null
    }
    const hasEntryPrefix = async (prefix) => {
        if(isDir){
            return fs.pathExists(path.join(packPath, prefix))
        }
        const AdmZip = require('adm-zip')
        return new AdmZip(packPath).getEntries().some(e => e.entryName === prefix || e.entryName.startsWith(prefix + '/') || e.entryName.replace(/^[^/]+\//, '').startsWith(prefix + '/'))
    }

    if(kind === 'shader'){
        const valid = await hasEntryPrefix('shaders')
        return { formats: null, description: null, valid }
    }
    const text = await readEntry('pack.mcmeta')
    if(text == null){
        return { formats: null, description: null, valid: false }
    }
    let mcmeta
    try {
        mcmeta = parseMcmeta(text)
    } catch {
        return { formats: null, description: null, valid: true }
    }
    const desc = mcmeta.pack != null ? mcmeta.pack.description : null
    return {
        formats: formatRangeOf(mcmeta),
        description: typeof desc === 'string' ? desc : (desc != null && typeof desc.text === 'string' ? desc.text : null),
        valid: true
    }
}

/**
 * Whether a pack works in an instance, going by what the pack and the instance declare.
 *
 * @param {'resource'|'shader'} kind
 * @param {{formats: {min: number, max: number}|null}} meta The pack's metadata.
 * @param {{resourceFormat: number|null, hasShaderLoader: boolean}} instance
 * @returns {boolean}
 */
function isCompatible(kind, meta, instance){
    if(kind === 'shader'){
        return instance.hasShaderLoader === true
    }
    if(meta.formats == null || instance.resourceFormat == null){
        return false
    }
    return instance.resourceFormat >= meta.formats.min && instance.resourceFormat <= meta.formats.max
}

/**
 * Whether a mods directory contains a shader loader (drop-in Iris, Oculus, Angelica or OptiFine).
 */
async function modsDirHasShaderLoader(modsDir){
    try {
        return (await fs.readdir(modsDir)).some(f => /\.jar(\.disabled)?$/i.test(f) && SHADER_LOADER_PATTERN.test(f))
    } catch {
        return false
    }
}

/**
 * Put a copy of a pack into an instance, preferring links over copies.
 *
 * @returns {Promise<'hardlink'|'symlink'|'copy'>} How the copy was made.
 */
async function linkPack(src, dest, isDir){
    await fs.ensureDir(path.dirname(dest))
    if(isDir){
        try {
            await fs.symlink(src, dest, process.platform === 'win32' ? 'junction' : 'dir')
            return 'symlink'
        } catch {
            await fs.copy(src, dest, { preserveTimestamps: true })
            return 'copy'
        }
    }
    try {
        await fs.link(src, dest)
        return 'hardlink'
    } catch {
        // Keep the origin's times, or copyIsCurrent would see the copy as stale every time.
        await fs.copy(src, dest, { preserveTimestamps: true })
        return 'copy'
    }
}

/**
 * A cheap fingerprint of a folder: file count, total size and newest modification (to the
 * second, as copies may lose finer precision).
 */
async function dirFingerprint(dir, limit = 20000){
    let count = 0
    let size = 0
    let newest = 0
    const walk = async (d) => {
        for(const entry of await fs.readdir(d, { withFileTypes: true })){
            if(++count > limit){
                return
            }
            const p = path.join(d, entry.name)
            if(entry.isDirectory()){
                await walk(p)
            } else {
                const st = await fs.stat(p)
                size += st.size
                newest = Math.max(newest, Math.floor(st.mtimeMs / 1000))
            }
        }
    }
    await walk(dir)
    return `${count}:${size}:${newest}`
}

/**
 * Whether a linked copy still matches its origin.
 */
async function copyIsCurrent(originPath, destPath, isDir){
    try {
        const [o, d] = await Promise.all([fs.stat(originPath), fs.lstat(destPath)])
        if(isDir){
            if(d.isSymbolicLink()){
                return path.resolve(path.dirname(destPath), await fs.readlink(destPath)) === path.resolve(originPath)
            }
            return d.isDirectory() && await dirFingerprint(originPath) === await dirFingerprint(destPath)
        }
        if(o.ino === d.ino && o.dev === d.dev){
            return true
        }
        return o.size === d.size && Math.abs(o.mtimeMs - d.mtimeMs) < 1000
    } catch {
        return false
    }
}

/**
 * SHA-1 of a file, streamed.
 */
function sha1File(file){
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha1')
        fs.createReadStream(file)
            .on('error', reject)
            .on('data', chunk => hash.update(chunk))
            .on('end', () => resolve(hash.digest('hex')))
    })
}

/**
 * The packs in a folder.
 *
 * @returns {Promise<Array<{name: string, isDir: boolean}>|null>} Null when the folder is missing.
 */
async function listPacks(dir){
    let names
    try {
        names = await fs.readdir(dir)
    } catch {
        return null
    }
    const packs = []
    for(const name of names){
        if(name.startsWith('.') || name.endsWith('.ionsync.tmp')){
            continue
        }
        let stats
        try {
            stats = await fs.lstat(path.join(dir, name))
            if(stats.isSymbolicLink()){
                stats = await fs.stat(path.join(dir, name))
            }
        } catch {
            continue
        }
        const isDir = stats.isDirectory()
        if(isDir || /\.zip$/i.test(name)){
            packs.push({ name, isDir })
        }
    }
    return packs
}

class PackSync {

    /**
     * @param {Object} opts
     * @param {string} opts.instanceDir Directory holding one sub directory per server id.
     * @param {string} [opts.trashDir] Where removed packs that have no other copy are moved.
     * @param {Object} [opts.logger]
     */
    constructor({ instanceDir, trashDir, logger }){
        this.instanceDir = instanceDir
        this.trashDir = trashDir || null
        this.logger = logger || { info(){}, warn(){}, error(){} }
        this.dirs = new Map()
        this.events = []
        this.trashRun = null
    }

    gameDir(serverId){
        return this.dirs.get(serverId) || path.join(this.instanceDir, serverId)
    }

    packPath(serverId, dir, name){
        return path.join(this.gameDir(serverId), dir, name)
    }

    event(action, name, id, extra = {}){
        this.events.push({ action, name, id, ...extra })
    }

    /**
     * Share packs between the participating instances.
     *
     * @param {Object} store The settings sync store; `store.packs` is created and updated.
     * @param {Array<{id: string, resourceFormat: number|null, hasShaderLoader: boolean, dir?: string, readFrom?: boolean, writeTo?: boolean, running?: boolean, excludedCategories?: string[]}>} servers
     * @param {Object<string, 'compatible'|'everywhere'|'off'>} modes Per pack name overrides.
     * @param {{targets?: Set<string>|null}} [opts] `targets` limits which instances get packs
     *        added or taken away in this run; the others are only read.
     * @returns {Promise<Array<Object>>} What was done, for the sync summary.
     */
    async sync(store, servers, modes = {}, opts = {}){
        this.dirs = new Map(servers.filter(s => s.dir != null).map(s => [s.id, s.dir]))
        this.events = []
        this.trashRun = null
        this.targets = opts.targets || null
        await this.emptyOldTrash()
        if(store.packs == null){
            store.packs = {}
        }
        for(const { dir, kind } of PACK_KINDS){
            if(store.packs[dir] == null){
                store.packs[dir] = {}
            }
            await this.syncKind(store.packs[dir], dir, kind, servers, modes)
        }
        return this.events
    }

    /**
     * Whether this run may add or take away packs in an instance.
     */
    mayChange(server){
        return server.writeTo !== false && server.running !== true && (this.targets == null || this.targets.has(server.id))
    }

    /**
     * What each instance's pack folder shows. `known` is false when the folder cannot tell what
     * the player removed: it is missing, or every shared pack vanished from it at once.
     * `writable` is false when the instance's game folder itself is missing.
     */
    async scan(records, dir, servers){
        const state = {}
        for(const server of servers){
            const gameDirExists = await fs.pathExists(this.gameDir(server.id))
            const list = gameDirExists ? await listPacks(path.join(this.gameDir(server.id), dir)) : null
            state[server.id] = {
                names: new Map((list || []).map(p => [p.name, p])),
                known: list != null,
                writable: gameDirExists
            }
        }
        for(const server of servers){
            const st = state[server.id]
            if(!st.known){
                continue
            }
            const expected = Object.entries(records)
                .filter(([, rec]) => rec.origin === server.id || (rec.linked || []).includes(server.id))
                .map(([name]) => name)
            if(expected.length >= 2 && expected.every(name => !st.names.has(name))){
                st.known = false
                this.logger.warn(`Every shared pack is gone from ${dir} of ${server.id} at once; taking that as a reinstall, not as the player removing them.`)
            }
        }
        return state
    }

    async syncKind(records, dir, kind, servers, modes){
        const state = await this.scan(records, dir, servers)
        const has = (id, name) => state[id] != null && state[id].names.has(name)

        // Adopt packs the launcher has not seen yet.
        for(const server of servers){
            if(server.readFrom === false){
                continue
            }
            for(const [name, info] of state[server.id].names){
                if(records[name] == null){
                    records[name] = { origin: server.id, isDir: info.isDir, linked: [], excluded: [], conflicts: [], meta: null, size: 0, mtimeMs: 0, sha1: null }
                }
            }
        }

        for(const [name, rec] of Object.entries(records)){
            try {
                await this.syncPack(records, name, rec, dir, kind, servers, modes, state, has)
            } catch(err) {
                this.logger.warn(`Could not share ${name}.`, err)
                this.event('error', name, rec.origin, { message: err.message })
            }
        }
    }

    async syncPack(records, name, rec, dir, kind, servers, modes, state, has){
        rec.linked = rec.linked || []
        rec.excluded = rec.excluded || []
        rec.conflicts = rec.conflicts || []

        // Copies removed by the player stay removed in that instance.
        for(const id of [...rec.linked]){
            if(state[id] != null && state[id].known && !has(id, name)){
                rec.linked = rec.linked.filter(x => x !== id)
                if(!rec.excluded.includes(id)){
                    rec.excluded.push(id)
                }
                this.logger.info(`${name} was removed from ${id}; it stays out of that instance.`)
                this.event('excluded', name, id)
            }
        }

        // Make sure the origin still has the pack and may share it.
        const originServer = servers.find(s => s.id === rec.origin)
        const originState = state[rec.origin]
        const ownCopy = () => servers.find(s => s.id !== rec.origin && s.readFrom !== false && has(s.id, name) && !rec.linked.includes(s.id))
        const linkedCopy = () => servers.find(s => s.readFrom !== false && has(s.id, name) && rec.linked.includes(s.id))

        if(originServer == null || !originState.known){
            // The origin left sync or cannot be seen: a linked copy carries on.
            if(!has(rec.origin, name) || originServer == null){
                const heir = linkedCopy()
                if(heir == null){
                    return
                }
                rec.linked = rec.linked.filter(x => x !== heir.id)
                this.logger.info(`${name}: ${rec.origin} is not available, ${heir.id} carries the pack on.`)
                rec.origin = heir.id
            }
        } else if(originServer.readFrom === false){
            const other = ownCopy()
            if(other == null){
                await this.removeLinks(rec, dir, name, servers)
                this.logger.info(`${name} of ${rec.origin} is no longer shared; removed it from the other instances.`)
                this.event('unshared', name, rec.origin)
                delete records[name]
                return
            }
            rec.origin = other.id
            rec.isDir = state[other.id].names.get(name).isDir
        } else if(!has(rec.origin, name)){
            const other = ownCopy()
            if(other == null){
                await this.removeLinks(rec, dir, name, servers)
                this.logger.info(`${name} was deleted from ${rec.origin}; removed it from the other instances.`)
                this.event('deleted', name, rec.origin)
                delete records[name]
                return
            }
            rec.origin = other.id
            rec.isDir = state[other.id].names.get(name).isDir
        }

        const originPath = this.packPath(rec.origin, dir, name)
        let originStats
        try {
            originStats = await fs.stat(originPath)
        } catch {
            return
        }
        if(rec.meta == null || rec.size !== originStats.size || rec.mtimeMs !== originStats.mtimeMs){
            try {
                rec.meta = await readPackMeta(originPath, kind)
            } catch(err) {
                this.logger.warn(`Could not read ${name} in ${rec.origin}.`, err)
                rec.meta = { formats: null, description: null, valid: false }
            }
            rec.sha1 = rec.isDir ? null : await sha1File(originPath).catch(() => null)
            rec.size = originStats.size
            rec.mtimeMs = originStats.mtimeMs
        }

        const mode = modes[name] || 'compatible'
        if(mode === 'off' || !rec.meta.valid){
            await this.removeLinks(rec, dir, name, servers)
            return
        }

        for(const server of servers){
            if(server.id === rec.origin || rec.excluded.includes(server.id)){
                continue
            }
            const destPath = this.packPath(server.id, dir, name)
            const linkedByUs = rec.linked.includes(server.id)
            if(server.writeTo === false){
                if(linkedByUs && server.running !== true){
                    await this.removeCopy(server.id, dir, name)
                    rec.linked = rec.linked.filter(x => x !== server.id)
                    this.logger.info(`Removed ${name} from ${server.id}: packs are no longer synced into it.`)
                    this.event('removed', name, server.id)
                }
                continue
            }
            if(!this.mayChange(server) || !state[server.id].writable){
                continue
            }
            const exists = has(server.id, name)
            if(exists && !linkedByUs){
                await this.adoptOwnCopy(rec, server, name, originPath, originStats, destPath)
                continue
            }
            const fits = mode === 'everywhere' || isCompatible(kind, rec.meta, server)
            if(!fits){
                if(linkedByUs){
                    if(exists){
                        await this.removeCopy(server.id, dir, name)
                    }
                    rec.linked = rec.linked.filter(x => x !== server.id)
                    this.logger.info(`Removed ${name} from ${server.id}: it does not fit Minecraft ${server.minecraftVersion}.`)
                    this.event('removed', name, server.id)
                }
                continue
            }
            if(linkedByUs && exists && await copyIsCurrent(originPath, destPath, rec.isDir)){
                continue
            }
            if(linkedByUs && exists){
                await this.removeCopy(server.id, dir, name)
            }
            const how = await linkPack(originPath, destPath, rec.isDir)
            if(!linkedByUs){
                rec.linked.push(server.id)
            }
            this.logger.info(`Shared ${name} with ${server.id} (${how}).`)
            this.event('linked', name, server.id, { how })
        }

        if(kind === 'shader'){
            await this.syncShaderSettings(rec, name, dir, servers, state)
        }
    }

    /**
     * A pack of the same name the player has in an instance already. The very same file, or an
     * identical one, becomes a linked copy; a different pack is left alone and reported.
     */
    async adoptOwnCopy(rec, server, name, originPath, originStats, destPath){
        const id = server.id
        const markConflict = (conflict) => {
            rec.conflicts = rec.conflicts.filter(x => x !== id)
            if(conflict){
                rec.conflicts.push(id)
            }
        }
        const d = await fs.lstat(destPath)
        if(rec.isDir){
            if(d.isSymbolicLink() && path.resolve(path.dirname(destPath), await fs.readlink(destPath)) === path.resolve(originPath)){
                rec.linked.push(id)
                markConflict(false)
            }
            return
        }
        if(d.isSymbolicLink() || d.isDirectory()){
            markConflict(true)
            return
        }
        if(d.ino === originStats.ino && d.dev === originStats.dev){
            rec.linked.push(id)
            markConflict(false)
            return
        }
        if(d.size !== originStats.size || rec.sha1 == null){
            markConflict(true)
            return
        }
        rec.copies = rec.copies || {}
        let seen = rec.copies[id]
        if(seen == null || seen.size !== d.size || seen.mtimeMs !== d.mtimeMs){
            seen = { size: d.size, mtimeMs: d.mtimeMs, sha1: await sha1File(destPath) }
            rec.copies[id] = seen
        }
        if(seen.sha1 !== rec.sha1){
            markConflict(true)
            return
        }
        // Identical content: replace the copy with a link to save the space.
        const tmp = `${destPath}.ionsync.tmp`
        await fs.remove(tmp)
        const how = await linkPack(originPath, tmp, false)
        await fs.rename(tmp, destPath)
        delete rec.copies[id]
        rec.linked.push(id)
        markConflict(false)
        this.logger.info(`${id} already had ${name}; linked it (${how}).`)
        this.event('deduplicated', name, id)
    }

    /**
     * Keep each shader pack's settings file (`<pack>.txt`) the same in every instance that has
     * the pack. The most recent change wins.
     */
    async syncShaderSettings(rec, name, dir, servers, state){
        const holders = servers.filter(s => (s.id === rec.origin || rec.linked.includes(s.id)) && state[s.id] != null && state[s.id].names.has(name)
            && !(s.excludedCategories || []).includes('shaders'))
        if(holders.length === 0){
            return
        }
        const fileName = `${name}.txt`
        rec.settingsSeen = rec.settingsSeen || {}
        let newest = null
        for(const server of holders){
            if(server.readFrom === false){
                continue
            }
            const file = this.packPath(server.id, dir, fileName)
            try {
                const [text, st] = await Promise.all([fs.readFile(file, 'utf8'), fs.stat(file)])
                const hash = crypto.createHash('sha1').update(text).digest('hex')
                if(hash !== rec.settingsSeen[server.id] && (newest == null || st.mtimeMs > newest.mtimeMs)){
                    newest = { id: server.id, text, hash, mtimeMs: st.mtimeMs }
                }
            } catch {
                // No settings saved for this pack there yet.
            }
        }
        if(newest != null && (rec.settings == null || rec.settings.hash !== newest.hash)){
            rec.settings = { text: newest.text, hash: newest.hash, source: newest.id }
            this.logger.info(`Took the settings of ${name} from ${newest.id}.`)
        }
        if(newest != null){
            rec.settingsSeen[newest.id] = newest.hash
        }
        if(rec.settings == null){
            return
        }
        for(const server of holders){
            if(!this.mayChange(server)){
                continue
            }
            const file = this.packPath(server.id, dir, fileName)
            let current = null
            try {
                current = await fs.readFile(file, 'utf8')
            } catch {
                // Missing: written below.
            }
            const hash = current != null ? crypto.createHash('sha1').update(current).digest('hex') : null
            if(hash !== rec.settings.hash){
                await fs.outputFile(`${file}.ionsync.tmp`, rec.settings.text, 'utf8')
                await fs.rename(`${file}.ionsync.tmp`, file)
                this.event('shaderSettings', name, server.id)
            }
            rec.settingsSeen[server.id] = rec.settings.hash
        }
    }

    /**
     * Take a pack copy out of an instance. Links are removed; a copy that may be the last one of
     * its pack goes to the trash.
     */
    async removeCopy(serverId, dir, name){
        const p = this.packPath(serverId, dir, name)
        let st
        try {
            st = await fs.lstat(p)
        } catch {
            return
        }
        if(st.isSymbolicLink() || (st.isFile() && st.nlink > 1) || this.trashDir == null){
            await fs.remove(p)
            return
        }
        if(this.trashRun == null){
            this.trashRun = path.join(this.trashDir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`)
        }
        const dest = path.join(this.trashRun, serverId, dir, name)
        await fs.move(p, dest, { overwrite: true })
        await addToTrashManifest(this.trashRun, { id: serverId, dir, name, from: p, trash: dest, at: Date.now() })
        this.logger.info(`Moved ${name} of ${serverId} to the trash (${dest}).`)
        this.event('trashed', name, serverId, { trash: dest })
    }

    async removeLinks(rec, dir, name, servers){
        for(const server of servers){
            if(rec.linked.includes(server.id)){
                if(server.running === true){
                    continue
                }
                await this.removeCopy(server.id, dir, name)
                rec.linked = rec.linked.filter(x => x !== server.id)
                this.event('removed', name, server.id)
            }
        }
    }

    async emptyOldTrash(){
        if(this.trashDir == null){
            return
        }
        let names
        try {
            names = await fs.readdir(this.trashDir)
        } catch {
            return
        }
        for(const n of names){
            const p = path.join(this.trashDir, n)
            try {
                if(Date.now() - (await fs.stat(p)).mtimeMs > TRASH_RETENTION_MS){
                    await fs.remove(p)
                }
            } catch {
                // Gone already.
            }
        }
    }
}

const TRASH_MANIFEST = 'manifest.json'

async function addToTrashManifest(runDir, entry){
    const file = path.join(runDir, TRASH_MANIFEST)
    const entries = await fs.readJson(file).catch(() => [])
    entries.push(entry)
    await fs.outputJson(file, entries)
}

/**
 * The packs in the trash that can still be put back, newest first.
 *
 * @param {string} trashDir
 * @returns {Promise<Array<{id: string, dir: string, name: string, from: string, trash: string, at: number}>>}
 */
async function listTrash(trashDir){
    let runs
    try {
        runs = await fs.readdir(trashDir)
    } catch {
        return []
    }
    const out = []
    for(const run of runs){
        const entries = await fs.readJson(path.join(trashDir, run, TRASH_MANIFEST)).catch(() => [])
        for(const e of Array.isArray(entries) ? entries : []){
            if(e != null && typeof e.trash === 'string' && await fs.pathExists(e.trash)){
                out.push(e)
            }
        }
    }
    return out.sort((a, b) => b.at - a.at)
}

/**
 * Put a pack from the trash back where it was.
 *
 * @param {string} trashDir
 * @param {string} trashPath The entry's `trash` path.
 * @returns {Promise<string>} Where the pack was put.
 * @throws When the entry is unknown or a pack of that name is back in its place already.
 */
async function restoreFromTrash(trashDir, trashPath){
    const resolved = path.resolve(trashPath)
    if(!resolved.startsWith(path.resolve(trashDir) + path.sep)){
        throw new Error('Not a path in the pack trash.')
    }
    const entry = (await listTrash(trashDir)).find(e => path.resolve(e.trash) === resolved)
    if(entry == null){
        throw new Error('That pack is no longer in the trash.')
    }
    if(await fs.pathExists(entry.from)){
        throw new Error(`${entry.name} is already back in its place.`)
    }
    await fs.move(entry.trash, entry.from)
    const manifest = path.join(path.dirname(entry.trash), '..', '..', TRASH_MANIFEST)
    const entries = await fs.readJson(manifest).catch(() => [])
    await fs.outputJson(manifest, entries.filter(e => path.resolve(e.trash) !== resolved))
    return entry.from
}

/**
 * Let a pack into instances it was removed from by hand again.
 *
 * @param {Object} store The settings sync store.
 * @param {string} dir 'resourcepacks' or 'shaderpacks'.
 * @param {string} name The pack's file or folder name.
 * @returns {boolean} Whether anything changed.
 */
function reshare(store, dir, name){
    const rec = store.packs != null && store.packs[dir] != null ? store.packs[dir][name] : null
    if(rec == null || (rec.excluded || []).length === 0){
        return false
    }
    rec.excluded = []
    return true
}

module.exports = {
    PACK_KINDS,
    PackSync,
    SHADER_LOADER_PATTERN,
    TRASH_RETENTION_MS,
    resourceFormatForMinecraft,
    resourceFormatFromVersionJson,
    formatRangeOf,
    readPackMeta,
    isCompatible,
    modsDirHasShaderLoader,
    linkPack,
    listPacks,
    reshare,
    listTrash,
    restoreFromTrash
}
