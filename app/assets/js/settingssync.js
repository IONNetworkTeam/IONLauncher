/**
 * Keeps Minecraft's settings the same across every instance of the launcher: options.txt,
 * OptiFine's option files, Iris / Oculus and Sodium / Embeddium settings, the enabled resource
 * packs and, if the player wants, the selected shader pack.
 *
 * One central store (settingssync.json in the data directory) holds the latest value of every
 * known option in a version independent form. For every instance file it also keeps a snapshot
 * of the values the launcher last read from or wrote into it. Changes are found per option by
 * comparing a file with its snapshot, so an instance only ever passes on the options that
 * actually changed there: two games changing different options never undo each other.
 *
 * Before a launch the store is pushed into the instance about to start; after the game exits
 * the instance's changes are read back into the store and pushed to every other instance.
 * See docs/superpowers/specs for the design.
 *
 * Besides the launcher's own instances, one folder outside the launcher can take part: a vanilla
 * .minecraft folder, a Prism Launcher / MultiMC instance or a LabyMod profile (see externalmc.js).
 * It joins as a participant with its own `dir` and a direction: `readFrom` lets its changes into the store,
 * `writeTo` lets the store write into it.
 *
 * Hardening:
 * - Nothing is written into an instance whose game is running (`running`).
 * - Every participant and file is synced on its own; one failing never stops the others.
 * - The store is written atomically, with a backup of the last good copy to fall back on.
 * - A lock file keeps two launcher processes from syncing at the same time.
 * - Every file the sync overwrites is backed up first; the last run can be undone.
 * - Options a modpack forces through its launch profile never leak into the store.
 * - An instance that changed most of its settings at once (Minecraft writes its defaults when it
 *   cannot read options.txt) is held back: its values are not spread, the player's settings are
 *   put back, and the player can take its values anyway.
 * - A file cut off mid-write loses its last line; values with control characters or of absurd
 *   length are never read.
 * - The distribution can switch sync (`ion.settingsSync: false`) or pack sharing
 *   (`ion.packSharing: false`) off for every player.
 *
 * The SettingsSync class only needs paths and never touches the launcher configuration, so it
 * can be tested on its own. The module level functions bind it to ConfigManager.
 */

const crypto = require('crypto')
const fs     = require('fs-extra')
const path   = require('path')

const mc = require('./mcoptions')
const ExternalMC = require('./externalmc')
const GameProcess = require('./gameprocess')
const { PackSync, PACK_KINDS, SHADER_LOADER_PATTERN, resourceFormatForMinecraft, resourceFormatFromVersionJson, modsDirHasShaderLoader, listPacks, reshare, listTrash, restoreFromTrash } = require('./packsync')

const STORE_VERSION = 2
/** Store entries of instances not seen for this long are dropped. */
const PRUNE_AFTER_MS = 180 * 24 * 60 * 60 * 1000
/** How many runs' file backups are kept for undo. */
const BACKUP_RUNS_KEPT = 5
/** How long to wait for another launcher process to finish syncing. */
const LOCK_WAIT_MS = 30000
/** A lock not refreshed for this long belongs to a process that died. */
const LOCK_STALE_MS = 60000
const LOCK_HEARTBEAT_MS = 10000
/** An instance changing at least this many settings, and more than this share of them, at once looks reset. */
const RESET_MIN_KEYS = 20
const RESET_SHARE = 0.5
/** Longest value read from a settings file. */
const MAX_VALUE_LENGTH = 32768
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/

/**
 * The files that are synchronized.
 *
 * - `name`: path in the game folder.
 * - `bucket`: the store entry the file shares its values with. Iris and Oculus use the same
 *   options, and so do Sodium and Embeddium.
 * - `format`: 'options' (options.txt, translated between Minecraft versions), 'plain'
 *   (`key<sep>value` lines copied as they are) or 'json' (flattened to dotted keys).
 * - `seed`: create the file from the store when an instance has none.
 * - `category`: the category of every option in the file; options.txt sorts by key.
 * - `exclude`: keys (or patterns) never synced.
 */
const SYNCED_FILES = [
    { name: 'options.txt', bucket: 'options.txt', format: 'options', seed: true },
    { name: 'optionsof.txt', bucket: 'optionsof.txt', format: 'plain', sep: ':', category: 'video' },
    // The selected shader pack is synced separately (see shader selection) or not at all.
    { name: 'optionsshaders.txt', bucket: 'optionsshaders.txt', format: 'plain', sep: '=', category: 'shaders', exclude: ['shaderPack'] },
    { name: 'config/iris.properties', bucket: 'iris.properties', format: 'plain', sep: '=', category: 'shaders', exclude: ['shaderPack', 'enableShaders'] },
    { name: 'config/oculus.properties', bucket: 'iris.properties', format: 'plain', sep: '=', category: 'shaders', exclude: ['shaderPack', 'enableShaders'] },
    { name: 'config/sodium-options.json', bucket: 'sodium-options.json', format: 'json', category: 'video', exclude: [/^notifications\./] },
    { name: 'config/embeddium-options.json', bucket: 'sodium-options.json', format: 'json', category: 'video', exclude: [/^notifications\./] },
    { name: 'config/sodium-extra-options.json', bucket: 'sodium-extra-options.json', format: 'json', category: 'video' }
]

/** Store key of the per instance snapshot of the selected shader pack. */
const SHADER_SELECTION = '#shaderSelection'

const EOL = process.platform === 'win32' ? '\r\n' : '\n'

function sha1(text){
    return crypto.createHash('sha1').update(text).digest('hex')
}

function emptyStore(){
    return { version: STORE_VERSION, files: {}, instances: {}, seen: {}, versions: {} }
}

function sleep(ms){
    return new Promise(r => setTimeout(r, ms))
}

/**
 * Write a file atomically: write a unique temporary file, flush it to disk, then rename it over
 * the target. Windows refuses the rename while another program has the target open, so it is
 * retried a few times.
 */
async function writeAtomic(file, text){
    const tmp = `${file}.${process.pid}-${crypto.randomBytes(4).toString('hex')}.ionsync.tmp`
    await fs.ensureDir(path.dirname(file))
    const fd = await fs.open(tmp, 'w')
    try {
        await fs.writeFile(fd, text, 'utf8')
        await fs.fsync(fd)
    } finally {
        await fs.close(fd)
    }
    for(let attempt = 0; ; attempt++){
        try {
            await fs.rename(tmp, file)
            return
        } catch(err) {
            if(attempt < 4 && ['EPERM', 'EBUSY', 'EACCES'].includes(err.code)){
                await sleep(50 * (attempt + 1))
                continue
            }
            await fs.remove(tmp).catch(() => {})
            throw err
        }
    }
}

function isValidStore(store){
    return store != null && typeof store === 'object' && [1, STORE_VERSION].includes(store.version)
        && typeof store.files === 'object' && store.files != null
        && typeof store.instances === 'object' && store.instances != null
}

function migrateStore(store){
    store.version = STORE_VERSION
    store.seen = store.seen || {}
    store.versions = store.versions || {}
    return store
}

/**
 * Drop the last line of a key/value file that does not end with a line break: a write cut off
 * there may have left a value half written (renderDistance:1 of renderDistance:12). A file of a
 * single line is kept, as some tools write one without a line break.
 */
function dropCutOffLine(text){
    if(text.length === 0 || /\r?\n$/.test(text)){
        return text
    }
    const idx = text.lastIndexOf('\n')
    return idx === -1 ? text : text.substring(0, idx + 1)
}

function isSaneValue(value){
    return typeof value === 'string' && value.length <= MAX_VALUE_LENGTH && !CONTROL_CHARS.test(value)
}

function isProcessAlive(pid){
    try {
        process.kill(pid, 0)
        return true
    } catch(err) {
        return err.code === 'EPERM'
    }
}

function excludedBy(spec, key){
    return (spec.exclude || []).some(e => typeof e === 'string' ? e === key : e.test(key))
}

/** Module wide cache of what each Minecraft release's jar says. */
const versionInfoCache = new Map()

class SettingsSync {

    /**
     * @param {Object} opts
     * @param {string} opts.instanceDir Directory holding one sub directory per server id.
     * @param {string} opts.commonDir The common directory, where version jars live.
     * @param {string} opts.storePath Path of the central store file.
     * @param {Object} [opts.logger] Logger with info/warn/error methods.
     * @param {{enabled: boolean, modes: Object<string, string>}} [opts.packs] Whether resource and
     *        shader packs are shared, and the per pack overrides ('everywhere' or 'off').
     * @param {string[]} [opts.excludedCategories] Categories kept apart in every instance.
     * @param {boolean} [opts.shaderSelection] Whether the selected shader pack is synced.
     */
    constructor({ instanceDir, commonDir, storePath, logger, packs, excludedCategories, shaderSelection, lockWaitMs }){
        this.instanceDir = instanceDir
        this.commonDir = commonDir
        this.storePath = storePath
        this.logger = logger || { info(){}, warn(){}, error(){} }
        this.packs = packs || { enabled: true, modes: {} }
        this.excludedCategories = excludedCategories || []
        this.shaderSelection = shaderSelection === true
        this.backupDir = path.join(path.dirname(storePath), 'settingssync-backup')
        this.lockPath = `${storePath}.lock`
        this.lockWaitMs = lockWaitMs != null ? lockWaitMs : LOCK_WAIT_MS
        this.trashDir = path.join(path.dirname(storePath), 'settingssync-trash')
        this.packSync = new PackSync({ instanceDir, trashDir: this.trashDir, logger: this.logger })
    }

    // Store

    async loadStore(){
        for(const file of [this.storePath, `${this.storePath}.bak`]){
            try {
                const store = await fs.readJson(file)
                if(isValidStore(store)){
                    if(file !== this.storePath){
                        this.logger.warn('Settings sync store is unreadable, using its backup.')
                    }
                    return migrateStore(store)
                }
                this.logger.warn(`Settings sync store ${file} is not valid.`)
            } catch(err) {
                if(err.code !== 'ENOENT'){
                    this.logger.warn(`Settings sync store ${file} is unreadable.`, err)
                }
            }
        }
        return emptyStore()
    }

    async saveStore(store){
        // Keep the last good store, so a store broken later (a full disk, a crash) is not the end.
        try {
            const current = await fs.readJson(this.storePath)
            if(isValidStore(current)){
                await writeAtomic(`${this.storePath}.bak`, JSON.stringify(current))
            }
        } catch {
            // Nothing good to keep.
        }
        await writeAtomic(this.storePath, JSON.stringify(store, null, 4))
    }

    // Lock

    /**
     * Run work while holding the store lock, so a second launcher process (a dev build next to
     * the installed one, or a second window) never syncs at the same time. A lock whose process
     * died, or that was not refreshed for a minute, is taken over.
     */
    async withLock(work){
        await fs.ensureDir(path.dirname(this.lockPath))
        const deadline = Date.now() + this.lockWaitMs
        const token = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`
        for(;;){
            try {
                await fs.writeFile(this.lockPath, JSON.stringify({ pid: process.pid, token, at: Date.now() }), { flag: 'wx' })
                break
            } catch(err) {
                if(err.code !== 'EEXIST'){
                    throw err
                }
            }
            if(await this.takeOverStaleLock()){
                continue
            }
            if(Date.now() > deadline){
                throw new Error('Settings sync is busy in another launcher process.')
            }
            await sleep(150)
        }
        const heartbeat = setInterval(() => {
            fs.utimes(this.lockPath, new Date(), new Date()).catch(() => {})
        }, LOCK_HEARTBEAT_MS)
        try {
            return await work()
        } finally {
            clearInterval(heartbeat)
            try {
                const held = JSON.parse(await fs.readFile(this.lockPath, 'utf8'))
                if(held.token === token){
                    await fs.remove(this.lockPath)
                }
            } catch {
                // Gone already.
            }
        }
    }

    /**
     * Remove the lock if its owner is gone. The lock is renamed away first and checked again,
     * so a lock another process created in the meantime is put back instead of being lost.
     *
     * @returns {Promise<boolean>} Whether a stale lock was removed.
     */
    async takeOverStaleLock(){
        let text
        let st
        try {
            [text, st] = await Promise.all([fs.readFile(this.lockPath, 'utf8'), fs.stat(this.lockPath)])
        } catch {
            return true // Released meanwhile; try again.
        }
        let held = null
        try {
            held = JSON.parse(text)
        } catch {
            // Half written by its owner, or garbage.
        }
        const age = Date.now() - st.mtimeMs
        const stale = age > LOCK_STALE_MS
            || (held != null && held.pid !== process.pid && !isProcessAlive(held.pid))
            || (held == null && age > 5000)
        if(!stale){
            return false
        }
        const aside = `${this.lockPath}.${crypto.randomBytes(4).toString('hex')}.stale`
        try {
            await fs.rename(this.lockPath, aside)
        } catch {
            return true
        }
        const moved = await fs.readFile(aside, 'utf8').catch(() => null)
        if(moved !== text){
            // Someone took the lock between the check and the rename: give it back.
            await fs.link(aside, this.lockPath).catch(() => {})
            await fs.remove(aside).catch(() => {})
            return false
        }
        await fs.remove(aside).catch(() => {})
        this.logger.warn(`Took over the settings sync lock of process ${held != null ? held.pid : 'unknown'}, which is gone.`)
        return true
    }

    // Paths and files

    /**
     * The game directory of a participant: its own `dir`, else its folder in the instance
     * directory.
     */
    gameDir(server){
        return server.dir != null ? server.dir : path.join(this.instanceDir, server.id)
    }

    /**
     * Where a participant keeps a settings file: in its game directory, unless it says otherwise
     * for that file (`files`) or for the whole config folder (`configDir`), as LabyMod does.
     */
    instanceFile(server, name){
        if(server.files != null && server.files[name] != null){
            return server.files[name]
        }
        if(server.configDir != null && name.startsWith('config/')){
            return path.join(server.configDir, name.slice('config/'.length))
        }
        return path.join(this.gameDir(server), name)
    }

    /**
     * Read an instance file, if it exists.
     *
     * @returns {Promise<{text: string, hash: string, mtimeMs: number}|null>}
     */
    async readInstanceFile(server, name){
        const file = this.instanceFile(server, name)
        try {
            const [text, stats] = await Promise.all([fs.readFile(file, 'utf8'), fs.stat(file)])
            return { text, hash: sha1(text), mtimeMs: stats.mtimeMs }
        } catch(err) {
            if(err.code === 'ENOENT'){
                return null
            }
            throw err
        }
    }

    /**
     * The values of a file, in the store's form.
     */
    valuesOf(spec, text, server){
        let values
        if(spec.format === 'options'){
            const entries = mc.entriesOf(mc.parseOptions(dropCutOffLine(text), ':'))
            values = mc.entriesToCanonical(entries, mc.detectFormat(entries, server.minecraftVersion))
        } else if(spec.format === 'json'){
            values = mc.flattenJson(text)
        } else {
            values = {}
            for(const [k, v] of Object.entries(mc.entriesOf(mc.parseOptions(dropCutOffLine(text), spec.sep)))){
                if(!k.startsWith('#') && !k.startsWith('!')){
                    values[k.trim()] = v
                }
            }
        }
        for(const [k, v] of Object.entries(values)){
            if(!isSaneValue(v) || !isSaneValue(k)){
                delete values[k]
            }
        }
        return values
    }

    fileRecord(store, serverId, name){
        const inst = store.instances[serverId]
        return inst != null && inst[name] != null ? inst[name] : null
    }

    recordedHash(store, serverId, name){
        const rec = this.fileRecord(store, serverId, name)
        return rec != null ? rec.hash : null
    }

    recordFile(store, serverId, name, hash, values){
        if(store.instances[serverId] == null){
            store.instances[serverId] = {}
        }
        store.instances[serverId][name] = { hash, syncedAt: Date.now(), values }
    }

    /**
     * Whether an option may travel between the store and an instance: not excluded by its file,
     * not in a category kept apart, not forced by the instance's launch profile.
     */
    allowed(spec, key, server){
        if(excludedBy(spec, key)){
            return false
        }
        const category = spec.category || mc.categoryOf(key)
        if(this.excludedCategories.includes(category) || (server.excludedCategories || []).includes(category)){
            return false
        }
        if(spec.format === 'options' && (server.forcedKeys || []).includes(key)){
            return false
        }
        return true
    }

    /**
     * The pack files installed in an instance's resourcepacks folder.
     */
    async availablePacks(server){
        const list = await listPacks(path.join(this.gameDir(server), 'resourcepacks'))
        return new Set((list || []).map(p => p.name))
    }

    // Minecraft versions

    /**
     * Resolve the data version of a Minecraft release. Known releases come from a table; for
     * anything newer the client jar's version.json is consulted.
     *
     * @returns {Promise<number|null>}
     */
    async resolveDataVersion(mcVersion, store){
        const known = mc.dataVersionForMinecraft(mcVersion)
        if(known != null){
            return known
        }
        const info = await this.versionInfo(mcVersion, store)
        return info.dataVersion
    }

    /**
     * Resolve the resource pack format of a Minecraft release, from the client jar when it is
     * there (it is authoritative and covers versions newer than the launcher), else from a table.
     *
     * @returns {Promise<number|null>}
     */
    async resolveResourceFormat(mcVersion, store){
        const info = await this.versionInfo(mcVersion, store)
        return info.resourceFormat != null ? info.resourceFormat : resourceFormatForMinecraft(mcVersion)
    }

    /**
     * What a release's client jar says about it, read once and remembered in the store (a jar of
     * a given release never changes), so the jar is not opened on every sync.
     *
     * @returns {Promise<{resourceFormat: number|null, dataVersion: number|null}>}
     */
    async versionInfo(mcVersion, store){
        const none = { resourceFormat: null, dataVersion: null }
        if(typeof mcVersion !== 'string'){
            return none // An outside folder whose version could not be told.
        }
        if(store != null && store.versions != null && store.versions[mcVersion] != null){
            return store.versions[mcVersion]
        }
        const jar = path.join(this.commonDir, 'versions', mcVersion, `${mcVersion}.jar`)
        if(versionInfoCache.has(jar)){
            return versionInfoCache.get(jar)
        }
        const json = await this.readVersionJson(mcVersion)
        if(json == null){
            return none // Maybe not downloaded yet; try again next time.
        }
        const info = {
            resourceFormat: resourceFormatFromVersionJson(json),
            dataVersion: Number.isInteger(json.world_version) ? json.world_version : null
        }
        versionInfoCache.set(jar, info)
        if(store != null){
            store.versions = store.versions || {}
            store.versions[mcVersion] = info
        }
        return info
    }

    /**
     * Read version.json from the client jar of a Minecraft release (present from 1.14).
     *
     * @returns {Promise<Object|null>}
     */
    async readVersionJson(mcVersion){
        if(typeof mcVersion !== 'string'){
            return null
        }
        const jar = path.join(this.commonDir, 'versions', mcVersion, `${mcVersion}.jar`)
        try {
            if(await fs.pathExists(jar)){
                const AdmZip = require('adm-zip')
                const entry = new AdmZip(jar).getEntry('version.json')
                if(entry != null){
                    return JSON.parse(entry.getData().toString('utf8'))
                }
            }
        } catch(err) {
            this.logger.warn(`Could not read version.json of Minecraft ${mcVersion} from its jar.`, err)
        }
        return null
    }

    /**
     * Complete the server descriptors with what pack sharing needs to know about each instance.
     */
    async describeForPacks(servers, store){
        const out = []
        for(const server of servers){
            out.push({
                ...server,
                excludedCategories: [...this.excludedCategories, ...(server.excludedCategories || [])],
                resourceFormat: await this.resolveResourceFormat(server.minecraftVersion, store),
                hasShaderLoader: server.hasShaderLoader === true || await modsDirHasShaderLoader(path.join(this.gameDir(server), 'mods'))
            })
        }
        return out
    }

    /**
     * List the packs the launcher knows about, for the settings UI.
     *
     * @param {Array<{id: string, dir?: string}>} [servers] Participants with their own folder, so
     *        `file` can point into them.
     * @returns {Promise<Array<{name: string, kind: string, dir: string, origin: string, linked: string[], excluded: string[], conflicts: string[], formats: Object|null, valid: boolean, mode: string, file: string|null}>>}
     *          `file` is a path the pack can be read from, null when no copy is left.
     */
    async listSharedPacks(servers = []){
        const store = await this.loadStore()
        const packs = []
        for(const { dir, kind } of PACK_KINDS){
            const records = store.packs != null && store.packs[dir] != null ? store.packs[dir] : {}
            for(const [name, rec] of Object.entries(records)){
                let file = null
                for(const id of [rec.origin, ...(rec.linked || [])]){
                    const candidate = path.join(this.gameDir(servers.find(s => s.id === id) || { id }), dir, name)
                    if(id != null && await fs.pathExists(candidate)){
                        file = candidate
                        break
                    }
                }
                packs.push({
                    name,
                    kind,
                    dir,
                    origin: rec.origin,
                    linked: rec.linked || [],
                    excluded: rec.excluded || [],
                    conflicts: rec.conflicts || [],
                    formats: rec.meta != null ? rec.meta.formats : null,
                    valid: rec.meta != null ? rec.meta.valid !== false : true,
                    mode: this.packs.modes[name] || 'compatible',
                    file
                })
            }
        }
        return packs.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name))
    }

    /**
     * Let a pack into the instances it was removed from by hand again. The next sync links it.
     */
    async resharePack(dir, name){
        return this.withLock(async () => {
            const store = await this.loadStore()
            if(reshare(store, dir, name)){
                await this.saveStore(store)
                return true
            }
            return false
        })
    }

    // Reading

    /**
     * Find the instances whose files were changed since the launcher last read or wrote them.
     * Instances the launcher has never looked at count as changed.
     *
     * @returns {Promise<Array<{server: Object, mtimeMs: number}>>} Sorted oldest change first.
     */
    async findChanged(store, servers){
        const changed = []
        for(const server of servers){
            if(server.readFrom === false){
                continue
            }
            let newest = null
            for(const spec of SYNCED_FILES){
                try {
                    const current = await this.readInstanceFile(server, spec.name)
                    if(current != null && current.hash !== this.recordedHash(store, server.id, spec.name)){
                        newest = newest == null ? current.mtimeMs : Math.max(newest, current.mtimeMs)
                    }
                } catch(err) {
                    this.logger.warn(`Could not read ${spec.name} of ${server.id}.`, err)
                }
            }
            if(newest != null){
                changed.push({ server, mtimeMs: newest })
            }
        }
        return changed.sort((a, b) => a.mtimeMs - b.mtimeMs)
    }

    /**
     * Read an instance's changes into the store. Only options whose value differs from the
     * instance's snapshot are taken; the others it merely still has from before.
     *
     * An instance seen for the first time passes on everything it has when the store holds
     * nothing yet, or when it is an outside folder just paired (pairing means "take my settings
     * from there"). A new modpack of the launcher instead takes the player's settings: it only
     * adds options the store does not know yet.
     *
     * @param {Object} ctx The run: `storeWasEmpty` per bucket, `run` summary.
     */
    async ingest(store, server, ctx){
        if(server.readFrom === false){
            return
        }
        for(const spec of SYNCED_FILES){
            try {
                await this.ingestFile(store, server, spec, ctx)
            } catch(err) {
                this.fail(ctx, server, spec.name, err)
            }
        }
        if(this.shaderSelection){
            try {
                await this.ingestShaderSelection(store, server, ctx)
            } catch(err) {
                this.fail(ctx, server, 'shader selection', err)
            }
        }
    }

    async ingestFile(store, server, spec, ctx){
        const current = await this.readInstanceFile(server, spec.name)
        const rec = this.fileRecord(store, server.id, spec.name)
        if(current == null || (rec != null && current.hash === rec.hash && rec.values != null)){
            return
        }
        const values = this.valuesOf(spec, current.text, server)
        if(Object.keys(values).length === 0){
            // An empty file (a modpack shipping a blank options.txt, or a truncated write)
            // carries no settings; never let it count as the newest state.
            this.recordFile(store, server.id, spec.name, current.hash, rec != null ? rec.values : null)
            return
        }
        // A store from before snapshots: an unchanged file is its own snapshot.
        const base = rec == null ? null : rec.values != null ? rec.values : (rec.hash === current.hash ? values : null)
        const bucket = store.files[spec.bucket] || { values: {} }
        store.files[spec.bucket] = bucket

        let mode = 'changes'
        if(rec == null){
            mode = server.external === true || ctx.storeWasEmpty[spec.bucket] ? 'all' : 'missing'
        } else if(base == null){
            mode = 'all'
        }

        if(mode === 'changes'){
            // Options the instance had before and now has with another value. Options it gained
            // (a new mod's key binds) do not count: they are no sign of a reset.
            const changedKeys = Object.keys(values).filter(k => this.allowed(spec, k, server)
                && Object.prototype.hasOwnProperty.call(base, k) && base[k] !== values[k])
            const known = Object.keys(base).length
            if(changedKeys.length >= RESET_MIN_KEYS && changedKeys.length > known * RESET_SHARE){
                this.holdBack(store, server, spec, values, changedKeys, ctx)
                this.recordFile(store, server.id, spec.name, current.hash, values)
                return
            }
        }

        let taken = 0
        for(const [key, value] of Object.entries(values)){
            if(!this.allowed(spec, key, server)){
                continue
            }
            if(mode === 'changes' && base[key] === value){
                continue
            }
            if(mode === 'missing' && Object.prototype.hasOwnProperty.call(bucket.values, key)){
                continue
            }
            if(spec.format === 'options' && key === mc.RESOURCE_PACKS_KEY){
                // Packs this instance does not have keep their place in the synced list.
                const available = await this.availablePacks(server)
                const previous = mc.parsePackList(bucket.values[key]) || []
                const own = mc.parsePackList(value) || []
                const merged = JSON.stringify(mc.mergeOrder(own, previous, name => !available.has(name)))
                if(merged !== bucket.values[key]){
                    bucket.values[key] = merged
                    taken++
                }
                continue
            }
            if(bucket.values[key] !== value){
                bucket.values[key] = value
                taken++
            }
        }
        if(taken > 0){
            bucket.updatedAt = Date.now()
            bucket.source = server.id
            ctx.run.read.push({ id: server.id, file: spec.name, count: taken })
            this.logger.info(`Read ${taken} changed settings from ${spec.name} of ${server.id}.`)
        }
        this.recordFile(store, server.id, spec.name, current.hash, values)
    }

    /**
     * Keep an instance's sweeping change out of the store: most likely Minecraft reset the file
     * to its defaults. The values are kept so the player can still take them.
     */
    holdBack(store, server, spec, values, changedKeys, ctx){
        const held = {}
        for(const k of changedKeys){
            held[k] = values[k]
        }
        store.held = store.held || {}
        store.held[server.id] = store.held[server.id] || {}
        store.held[server.id][spec.name] = { values: held, bucket: spec.bucket, count: changedKeys.length, at: Date.now() }
        ctx.run.held.push({ id: server.id, file: spec.name, count: changedKeys.length })
        this.logger.warn(`${server.id} changed ${changedKeys.length} settings in ${spec.name} at once, which looks like a reset; not spreading them and putting the synced settings back.`)
    }

    /**
     * The changes held back because they looked like a reset.
     *
     * @returns {Promise<Array<{id: string, file: string, count: number, at: number}>>}
     */
    async heldChanges(){
        const store = await this.loadStore()
        const out = []
        for(const [id, files] of Object.entries(store.held || {})){
            for(const [file, h] of Object.entries(files)){
                out.push({ id, file, count: h.count, at: h.at })
            }
        }
        return out.sort((a, b) => b.at - a.at)
    }

    /**
     * Take held back values after all (`accept`), or forget them.
     *
     * @returns {Promise<boolean>} Whether there was such a held change.
     */
    async resolveHeld(id, file, accept){
        return this.withLock(async () => {
            const store = await this.loadStore()
            const h = store.held != null && store.held[id] != null ? store.held[id][file] : null
            if(h == null){
                return false
            }
            if(accept){
                const bucket = store.files[h.bucket] || (store.files[h.bucket] = { values: {} })
                Object.assign(bucket.values, h.values)
                bucket.updatedAt = Date.now()
                bucket.source = id
                this.logger.info(`Took the ${h.count} held back settings of ${id} after all.`)
            }
            delete store.held[id][file]
            if(Object.keys(store.held[id]).length === 0){
                delete store.held[id]
            }
            await this.saveStore(store)
            return true
        })
    }

    // Writing

    /**
     * Write the store's values into an instance. Files that exist get only the options they
     * already contain updated. A missing options.txt is created from the store, so a new instance
     * starts with the player's settings.
     *
     * @returns {Promise<boolean>} Whether any file was written.
     */
    async push(store, server, ctx){
        if(server.writeTo === false || server.running === true){
            return false
        }
        let wrote = false
        for(const spec of SYNCED_FILES){
            try {
                wrote = await this.pushFile(store, server, spec, ctx) || wrote
            } catch(err) {
                this.fail(ctx, server, spec.name, err)
            }
        }
        if(this.shaderSelection){
            try {
                wrote = await this.pushShaderSelection(store, server, ctx) || wrote
            } catch(err) {
                this.fail(ctx, server, 'shader selection', err)
            }
        }
        return wrote
    }

    async pushFile(store, server, spec, ctx){
        const bucket = store.files[spec.bucket]
        if(bucket == null || Object.keys(bucket.values).length === 0){
            return false
        }
        const values = {}
        for(const [key, value] of Object.entries(bucket.values)){
            if(this.allowed(spec, key, server) && isSaneValue(value)){
                values[key] = value
            }
        }
        let current = await this.readInstanceFile(server, spec.name)
        if(current != null && spec.seed && Object.keys(this.valuesOf(spec, current.text, server)).length === 0){
            current = null // An empty options.txt is as good as none; seed it.
        }
        if(current != null){
            let result
            if(spec.format === 'options'){
                result = mc.applyCanonical(current.text, values, server.minecraftVersion, { availablePacks: await this.availablePacks(server) })
            } else if(spec.format === 'json'){
                result = mc.applyJson(current.text, values)
            } else {
                result = mc.applyPlain(current.text, values, spec.sep)
            }
            if(!result.changed){
                this.recordFile(store, server.id, spec.name, current.hash, this.valuesOf(spec, current.text, server))
                return false
            }
            await this.writeFile(server, spec.name, result.text, current.text, ctx)
            this.recordFile(store, server.id, spec.name, sha1(result.text), this.valuesOf(spec, result.text, server))
            this.logger.info(`Updated ${spec.name} of ${server.id}.`)
            return true
        }
        if(!spec.seed){
            return false
        }
        const format = {
            modern: mc.isModernMinecraft(server.minecraftVersion),
            dataVersion: await this.resolveDataVersion(server.minecraftVersion, store)
        }
        const text = mc.buildOptionsFile(values, format, EOL, { availablePacks: await this.availablePacks(server) })
        if(text == null){
            this.logger.warn(`Not creating ${spec.name} for ${server.id}: the data version of Minecraft ${server.minecraftVersion} is unknown.`)
            return false
        }
        await this.writeFile(server, spec.name, text, null, ctx)
        this.recordFile(store, server.id, spec.name, sha1(text), this.valuesOf(spec, text, server))
        this.logger.info(`Created ${spec.name} for ${server.id} from the synced settings.`)
        return true
    }

    /**
     * Write an instance file, backing up what it held before so the run can be undone.
     */
    async writeFile(server, name, text, previous, ctx){
        let backup = null
        if(previous != null){
            backup = path.join(ctx.backupRun, server.id, name)
            await fs.outputFile(backup, previous, 'utf8')
        }
        await writeAtomic(this.instanceFile(server, name), text)
        ctx.run.wrote.push({ id: server.id, file: this.instanceFile(server, name), name, backup, hash: sha1(text) })
    }

    // Shader selection

    /**
     * The shader pack selected in an instance, from Iris / Oculus or OptiFine, whichever wrote
     * last. Null when shaders are off, undefined when the instance has no shader settings.
     */
    async readShaderSelection(server){
        let best
        for(const name of ['config/iris.properties', 'config/oculus.properties', 'optionsshaders.txt']){
            const current = await this.readInstanceFile(server, name)
            if(current == null){
                continue
            }
            const entries = mc.entriesOf(mc.parseOptions(current.text, '='))
            const pack = entries.shaderPack != null ? entries.shaderPack.trim() : null
            let value
            if(name === 'optionsshaders.txt'){
                value = pack == null || pack === 'OFF' || pack === '(internal)' ? null : pack
            } else {
                value = entries.enableShaders === 'false' || !pack ? null : pack
            }
            if(best == null || current.mtimeMs > best.mtimeMs){
                best = { value, mtimeMs: current.mtimeMs }
            }
        }
        return best != null ? best.value : undefined
    }

    async ingestShaderSelection(store, server, ctx){
        if((server.excludedCategories || []).includes('shaders') || this.excludedCategories.includes('shaders')){
            return
        }
        const value = await this.readShaderSelection(server)
        if(value === undefined){
            return
        }
        const inst = store.instances[server.id] || (store.instances[server.id] = {})
        const base = inst[SHADER_SELECTION]
        const first = base == null
        if(first && store.shaderSelection != null && server.external !== true){
            inst[SHADER_SELECTION] = { value }
            return
        }
        if(first || base.value !== value){
            if(store.shaderSelection == null || store.shaderSelection.value !== value){
                store.shaderSelection = { value, updatedAt: Date.now(), source: server.id }
                ctx.run.read.push({ id: server.id, file: 'shader selection', count: 1 })
                this.logger.info(`Shader selection from ${server.id}: ${value == null ? 'off' : value}.`)
            }
        }
        inst[SHADER_SELECTION] = { value }
    }

    async pushShaderSelection(store, server, ctx){
        const sel = store.shaderSelection
        if(sel == null || (server.excludedCategories || []).includes('shaders') || this.excludedCategories.includes('shaders')){
            return false
        }
        if(sel.value != null){
            const packs = await listPacks(path.join(this.gameDir(server), 'shaderpacks'))
            if(packs == null || !packs.some(p => p.name === sel.value)){
                return false // Not installed there; keep its own choice.
            }
        }
        let wrote = false
        for(const name of ['config/iris.properties', 'config/oculus.properties', 'optionsshaders.txt']){
            const current = await this.readInstanceFile(server, name)
            if(current == null){
                continue
            }
            const values = name === 'optionsshaders.txt'
                ? { shaderPack: sel.value == null ? 'OFF' : sel.value }
                : (sel.value == null ? { enableShaders: 'false' } : { shaderPack: sel.value, enableShaders: 'true' })
            const result = mc.applyPlain(current.text, values, '=')
            if(result.changed){
                await this.writeFile(server, name, result.text, current.text, ctx)
                // Keep the generic snapshot in step, or the change would read as the player's.
                const spec = SYNCED_FILES.find(s => s.name === name)
                if(spec != null){
                    this.recordFile(store, server.id, name, sha1(result.text), this.valuesOf(spec, result.text, server))
                }
                wrote = true
            }
        }
        if(wrote){
            this.logger.info(`Set the shader pack of ${server.id} to ${sel.value == null ? 'off' : sel.value}.`)
        }
        const inst = store.instances[server.id] || (store.instances[server.id] = {})
        inst[SHADER_SELECTION] = { value: await this.readShaderSelection(server) ?? null }
        return wrote
    }

    // Bookkeeping

    fail(ctx, server, file, err){
        this.logger.warn(`Settings sync could not handle ${file} of ${server.id}.`, err)
        ctx.run.errors.push({ id: server.id, file, message: err != null && err.message ? err.message : String(err) })
    }

    /**
     * Whether the launcher has never read or written any file of a participant.
     */
    isFirstSight(store, server){
        const inst = store.instances[server.id]
        return inst == null || Object.keys(inst).length === 0
    }

    prune(store, servers){
        const now = Date.now()
        for(const server of servers){
            store.seen[server.id] = now
        }
        for(const id of Object.keys(store.instances)){
            const seen = store.seen[id]
            if(seen == null){
                store.seen[id] = now // Known from before the store kept track.
            } else if(now - seen > PRUNE_AFTER_MS){
                delete store.instances[id]
                delete store.seen[id]
            }
        }
    }

    async pruneBackups(){
        let runs
        try {
            runs = (await fs.readdir(this.backupDir)).sort()
        } catch {
            return
        }
        for(const run of runs.slice(0, Math.max(0, runs.length - BACKUP_RUNS_KEPT))){
            await fs.remove(path.join(this.backupDir, run)).catch(() => {})
        }
    }

    // Reconcile

    /**
     * Bring every instance up to date: read changed instances into the store, newest change
     * last so it wins, share packs, then write the store into every instance.
     *
     * An outside folder seen for the first time wins over the launcher's instances: linking one
     * means "take my settings from there".
     *
     * @param {Array<{id: string, minecraftVersion: string, dir?: string, external?: boolean, readFrom?: boolean, writeTo?: boolean, running?: boolean, forcedKeys?: string[], excludedCategories?: string[]}>} servers
     *        The instances taking part.
     * @param {{id: string}} [last] An instance whose changes must win regardless of file times,
     *        typically the one whose game just exited.
     * @param {{targets?: string[]}} [opts] Only write into these instances (the launch path);
     *        changes are still read from all.
     * @returns {Promise<Object>} A summary of the run.
     */
    async reconcile(servers, last, opts = {}){
        return this.withLock(() => this.reconcileLocked(servers, last, opts))
    }

    async reconcileLocked(servers, last, opts){
        const store = await this.loadStore()
        const targets = opts.targets != null ? new Set(opts.targets) : null
        const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`
        const ctx = {
            run: { at: Date.now(), read: [], wrote: [], errors: [], packs: [], held: [] },
            backupRun: path.join(this.backupDir, runId),
            storeWasEmpty: {}
        }
        for(const spec of SYNCED_FILES){
            const bucket = store.files[spec.bucket]
            ctx.storeWasEmpty[spec.bucket] = bucket == null || Object.keys(bucket.values || {}).length === 0
        }

        const changed = await this.findChanged(store, servers)
        const newcomers = changed.filter(c => c.server.external === true && this.isFirstSight(store, c.server))
        const isLast = server => last != null && server.id === last.id
        for(const { server } of changed){
            if(!isLast(server) && !newcomers.some(c => c.server.id === server.id)){
                await this.ingest(store, server, ctx)
            }
        }
        for(const { server } of newcomers){
            if(!isLast(server)){
                await this.ingest(store, server, ctx)
            }
        }
        if(last != null){
            const lastServer = servers.find(s => s.id === last.id)
            if(lastServer != null && changed.some(c => c.server.id === last.id)){
                await this.ingest(store, lastServer, ctx)
            }
        }

        // Packs first, so the enabled pack lists can refer to what is installed.
        if(this.packs.enabled){
            try {
                ctx.run.packs = await this.packSync.sync(store, await this.describeForPacks(servers, store), this.packs.modes, { targets })
            } catch(err) {
                this.logger.error('Sharing packs failed.', err)
                ctx.run.errors.push({ id: null, file: 'packs', message: err.message })
            }
        }

        for(const server of servers){
            if(targets != null && !targets.has(server.id)){
                continue
            }
            if(server.running === true){
                this.logger.info(`Not writing into ${server.id}: its game is running.`)
                continue
            }
            await this.push(store, server, ctx)
        }

        this.prune(store, servers)
        if(ctx.run.wrote.length > 0 || ctx.run.read.length > 0 || ctx.run.errors.length > 0 || ctx.run.packs.length > 0 || ctx.run.held.length > 0){
            store.lastRun = { id: runId, ...ctx.run, undone: false }
        }
        await this.saveStore(store)
        await this.pruneBackups()
        const r = ctx.run
        if(r.read.length + r.wrote.length + r.packs.length + r.errors.length > 0){
            this.logger.info(`Settings sync: read ${r.read.length} files, wrote ${r.wrote.length}, ${r.packs.length} pack changes, ${r.errors.length} errors.`)
        }
        return r
    }

    /**
     * Put back the files the last run wrote, as they were before it. Files changed again since
     * are left alone. The next reconcile then spreads the restored values like any other change.
     *
     * @returns {Promise<{restored: number, skipped: number}>}
     */
    async undoLastRun(){
        return this.withLock(() => this.undoLastRunLocked())
    }

    async undoLastRunLocked(){
        const store = await this.loadStore()
        const run = store.lastRun
        if(run == null || run.undone){
            return { restored: 0, skipped: 0 }
        }
        let restored = 0
        let skipped = 0
        for(const w of run.wrote){
            try {
                const current = await fs.readFile(w.file, 'utf8')
                if(sha1(current) !== w.hash){
                    skipped++
                    continue
                }
                if(w.backup == null){
                    // The run created the file; take it away again.
                    await fs.remove(w.file)
                } else {
                    await writeAtomic(w.file, await fs.readFile(w.backup, 'utf8'))
                }
                await fs.utimes(w.file, new Date(), new Date()).catch(() => {})
                restored++
            } catch(err) {
                this.logger.warn(`Could not undo the sync of ${w.file}.`, err)
                skipped++
            }
        }
        run.undone = true
        await this.saveStore(store)
        this.logger.info(`Undid the last settings sync: ${restored} files restored, ${skipped} left as they are.`)
        return { restored, skipped }
    }

    async lastRun(){
        return (await this.loadStore()).lastRun || null
    }

    listTrash(){
        return listTrash(this.trashDir)
    }

    restoreFromTrash(trashPath){
        return this.withLock(() => restoreFromTrash(this.trashDir, trashPath))
    }
}

// Binding to the launcher configuration.

let queue = Promise.resolve()

/**
 * Run sync work one operation at a time, and never let it fail the caller.
 */
function enqueue(label, work){
    const run = queue.then(work).catch(err => {
        getLogger().error(`Settings sync failed (${label}).`, err)
    })
    queue = run
    return run
}

let logger = null
function getLogger(){
    if(logger == null){
        logger = require('helios-core').LoggerUtil.getLogger('SettingsSync')
    }
    return logger
}

/**
 * What the distribution allows for every player: `ion.settingsSync: false` switches sync off,
 * `ion.packSharing: false` pack sharing. Meant for switching a broken release off remotely.
 *
 * @param {Object} [distro] The HeliosDistribution.
 * @returns {{sync: boolean, packs: boolean}}
 */
function distributionSwitches(distro){
    const ion = distro != null && distro.rawDistribution != null ? distro.rawDistribution.ion : null
    return {
        sync: ion == null || ion.settingsSync !== false,
        packs: ion == null || ion.packSharing !== false
    }
}

function fromConfig(distro){
    const ConfigManager = require('./configmanager')
    return new SettingsSync({
        instanceDir: ConfigManager.getInstanceDirectory(),
        commonDir: ConfigManager.getCommonDirectory(),
        storePath: path.join(ConfigManager.getDataDirectory(), 'settingssync.json'),
        logger: getLogger(),
        packs: { enabled: ConfigManager.getSharePacks() && distributionSwitches(distro).packs, modes: ConfigManager.getPackModes() },
        excludedCategories: ConfigManager.getSyncExcludedCategories(),
        shaderSelection: ConfigManager.getSyncShaderSelection()
    })
}

/**
 * Whether the distribution ships a shader loader (OptiFine, Iris, Oculus, Angelica) for a server.
 *
 * @param {Object} heliosServer The HeliosServer.
 */
function distributionHasShaderLoader(heliosServer){
    const walk = (modules) => modules.some(m => SHADER_LOADER_PATTERN.test(`${m.rawModule.id} ${m.rawModule.name}`) || walk(m.subModules || []))
    return walk(heliosServer.modules || [])
}

/**
 * Whether the distribution forbids syncing this server's settings. Set by modpack admins.
 *
 * @param {Object} rawServer The raw server object from the distribution.
 */
function isLockedByDistribution(rawServer){
    return rawServer != null && rawServer.ion != null && rawServer.ion.settingsSync === false
}

/**
 * Whether settings sync is active for a server, considering the global switch, the player's
 * per-server choice and the distribution.
 *
 * @param {Object} rawServer The raw server object from the distribution.
 */
function isEnabledFor(rawServer){
    const ConfigManager = require('./configmanager')
    return ConfigManager.getSettingsSyncEnabled()
        && !ConfigManager.isSettingsSyncExcluded(rawServer.id)
        && !isLockedByDistribution(rawServer)
}

/** Instances whose game this launcher started and that have not exited yet. */
const runningHere = new Set()

/**
 * The outside Minecraft folder the player paired with, as a participant. Null when none is set
 * or the folder is gone.
 *
 * @param {{path: string, direction: string}} [choice] A pairing to describe; the saved one when
 *        left out.
 */
async function externalParticipant(choice){
    const ConfigManager = require('./configmanager')
    try {
        const participant = await ExternalMC.participantFor(choice != null ? choice : ConfigManager.getExternalSync())
        if(participant != null){
            participant.excludedCategories = ConfigManager.getSyncServerCategories(participant.id)
        }
        return participant
    } catch(err) {
        getLogger().warn('Could not read the paired Minecraft folder.', err)
        return null
    }
}

/**
 * The canonical options.txt keys a server's launch profile forces on every launch.
 */
function forcedKeysOf(rawServer){
    const profile = require('./launchprofile').getLaunchProfile(rawServer)
    if(profile == null){
        return []
    }
    return Object.entries(profile.options).map(([key, value]) => {
        const c = mc.toCanonical(key, value, { modern: true })
        return c != null ? c.key : key
    })
}

function descriptor(heliosServer){
    const ConfigManager = require('./configmanager')
    const raw = heliosServer.rawServer
    return {
        id: raw.id,
        minecraftVersion: raw.minecraftVersion,
        hasShaderLoader: distributionHasShaderLoader(heliosServer),
        forcedKeys: forcedKeysOf(raw),
        excludedCategories: ConfigManager.getSyncServerCategories(raw.id),
        running: runningHere.has(raw.id)
    }
}

/**
 * The packs the launcher knows about, for the settings UI. Never throws.
 */
async function listSharedPacks(){
    try {
        const external = await externalParticipant()
        return await fromConfig().listSharedPacks(external != null ? [external] : [])
    } catch(err) {
        getLogger().warn('Could not list shared packs.', err)
        return []
    }
}

/**
 * Every place a shared pack can go, for the settings UI's pack table: each modpack of the
 * distribution and the paired outside folder. `takesPart` says whether sync runs for it at all;
 * `resourceFormat` and `hasShaderLoader` tell whether a pack in "compatible" mode fits it. Never
 * throws.
 *
 * @param {Object} distro The HeliosDistribution.
 * @param {{path: string, direction: string}} [externalChoice] The pairing to show, when the
 *        player changed it and has not saved yet.
 */
async function packTargets(distro, externalChoice){
    const switches = distributionSwitches(distro)
    const targets = distro.servers.map(s => ({
        id: s.rawServer.id,
        name: s.rawServer.name,
        icon: s.rawServer.icon,
        minecraftVersion: s.rawServer.minecraftVersion,
        resourceFormat: resourceFormatForMinecraft(s.rawServer.minecraftVersion),
        hasShaderLoader: distributionHasShaderLoader(s),
        takesPart: switches.sync && isEnabledFor(s.rawServer),
        external: false,
        writeTo: true
    }))
    const external = await externalParticipant(externalChoice)
    if(external != null){
        targets.push({
            id: external.id,
            name: null,
            icon: null,
            minecraftVersion: external.minecraftVersion,
            resourceFormat: external.minecraftVersion != null ? resourceFormatForMinecraft(external.minecraftVersion) : null,
            hasShaderLoader: external.hasShaderLoader,
            takesPart: switches.sync && targets.some(t => t.takesPart),
            external: true,
            writeTo: external.writeTo
        })
    }
    return targets
}

/**
 * The instances that take part in sync.
 *
 * @param {Object} distro The HeliosDistribution.
 */
function participatingServers(distro){
    return distro.servers.filter(s => isEnabledFor(s.rawServer)).map(descriptor)
}

/**
 * The instances that take part in sync, plus the paired outside folder. The outside folder
 * only joins when at least one instance takes part, since it has nothing to sync with
 * otherwise. Instances whose game runs (started here, or still running from an earlier session
 * of the launcher, or outside it) are marked `running`.
 *
 * @param {Object} distro The HeliosDistribution.
 * @param {{detect?: boolean}} [opts] Whether to look at the running processes.
 */
async function participants(distro, opts = { detect: true }){
    if(!distributionSwitches(distro).sync){
        return []
    }
    const servers = participatingServers(distro)
    if(servers.length === 0){
        return servers
    }
    const external = await externalParticipant()
    const all = external != null ? [...servers, external] : servers
    if(opts.detect){
        const ConfigManager = require('./configmanager')
        const inUse = await GameProcess.dirsInUse()
        for(const s of all){
            const dir = s.dir != null ? s.dir : path.join(ConfigManager.getInstanceDirectory(), s.id)
            const resolved = process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir)
            if(inUse.has(resolved)){
                s.running = true
            }
        }
        // LabyMod runs in a folder of its own, not in the game folder it shares. Prism Launcher does
        // not name the game folder on the command line; on macOS and Windows a game holding its
        // log open gives it away.
        if(external != null && external.running !== true && await GameProcess.isAnyInUse(external.runDirs)){
            external.running = true
        }
    }
    return all
}

/**
 * Bring all instances up to date. Runs in the background; errors are logged.
 *
 * @param {Object} distro The HeliosDistribution.
 */
function reconcileAll(distro){
    return enqueue('reconcile', async () => {
        const servers = await participants(distro)
        if(servers.length === 0){
            return
        }
        return fromConfig(distro).reconcile(servers)
    })
}

/**
 * Prepare an instance for launch: pull in changes from the other instances and write them into
 * this one only, creating its options.txt if it has none yet. The other instances are brought
 * up to date in the background once the game is on its way.
 *
 * @param {Object} distro The HeliosDistribution.
 * @param {Object} server The HeliosServer about to launch.
 */
async function beforeLaunch(distro, server){
    const id = server.rawServer.id
    await enqueue('before launch', async () => {
        if(!isEnabledFor(server.rawServer)){
            return
        }
        const servers = await participants(distro, { detect: false })
        if(servers.length === 0){
            return
        }
        getLogger().info(`Syncing settings before launching ${id}..`)
        return fromConfig(distro).reconcile(servers, null, { targets: [id] })
    })
    runningHere.add(id)
    reconcileAll(distro)
}

/**
 * The launch failed after beforeLaunch: the game is not running after all.
 *
 * @param {Object} server The HeliosServer.
 */
function launchFailed(server){
    runningHere.delete(server.rawServer.id)
}

/**
 * Read the settings the player changed during the game back into the store and spread them to
 * the other instances.
 *
 * @param {Object} distro The HeliosDistribution.
 * @param {Object} server The HeliosServer whose game exited.
 */
function afterExit(distro, server){
    runningHere.delete(server.rawServer.id)
    GameProcess.clearCache()
    return enqueue('after exit', async () => {
        if(!isEnabledFor(server.rawServer)){
            return
        }
        getLogger().info(`Syncing settings after ${server.rawServer.id} exited..`)
        const servers = await participants(distro)
        if(servers.length === 0){
            return
        }
        // The process may linger a moment after 'close'; it is not running any more.
        for(const s of servers){
            if(s.id === server.rawServer.id){
                s.running = false
            }
        }
        return fromConfig(distro).reconcile(servers, descriptor(server))
    })
}

/**
 * Let a pack into the modpacks it was removed from by hand again, then sync.
 *
 * @param {Object} distro The HeliosDistribution.
 * @param {string} dir 'resourcepacks' or 'shaderpacks'.
 * @param {string} name The pack's name.
 */
function resharePack(distro, dir, name){
    enqueue('reshare', () => fromConfig(distro).resharePack(dir, name))
    return reconcileAll(distro)
}

/**
 * Undo the files the last sync wrote, then spread the restored settings.
 *
 * @param {Object} distro The HeliosDistribution.
 * @returns {Promise<{restored: number, skipped: number}|undefined>}
 */
async function undoLastSync(distro){
    let result
    await enqueue('undo', async () => {
        result = await fromConfig(distro).undoLastRun()
    })
    await reconcileAll(distro)
    return result
}

/**
 * Changes held back because an instance seemed to reset its settings, for the settings UI.
 * Never throws.
 */
async function heldChanges(){
    try {
        return await fromConfig().heldChanges()
    } catch {
        return []
    }
}

/**
 * Take a held back change after all (`accept`), or dismiss it, then sync.
 *
 * @param {Object} distro The HeliosDistribution.
 */
async function resolveHeld(distro, id, file, accept){
    let done = false
    await enqueue('held change', async () => {
        done = await fromConfig(distro).resolveHeld(id, file, accept)
    })
    if(done && accept){
        await reconcileAll(distro)
    }
    return done
}

/**
 * Packs in the trash that can be put back. Never throws.
 */
async function listTrashedPacks(){
    try {
        return await fromConfig().listTrash()
    } catch {
        return []
    }
}

/**
 * Put a pack from the trash back where it was, then sync.
 *
 * @param {Object} distro The HeliosDistribution.
 * @param {string} trashPath
 */
async function restoreTrashedPack(distro, trashPath){
    let restoredTo
    let error = null
    await enqueue('restore pack', async () => {
        try {
            restoredTo = await fromConfig(distro).restoreFromTrash(trashPath)
        } catch(err) {
            error = err
        }
    })
    if(error != null){
        throw error
    }
    await reconcileAll(distro)
    return restoredTo
}

/**
 * What the last sync did, for the settings UI. Never throws.
 */
async function lastSync(){
    try {
        return await fromConfig().lastRun()
    } catch {
        return null
    }
}

module.exports = {
    SettingsSync,
    SYNCED_FILES,
    writeAtomic,
    isLockedByDistribution,
    isEnabledFor,
    participatingServers,
    participants,
    listSharedPacks,
    packTargets,
    reconcileAll,
    beforeLaunch,
    launchFailed,
    afterExit,
    resharePack,
    undoLastSync,
    lastSync,
    heldChanges,
    resolveHeld,
    listTrashedPacks,
    restoreTrashedPack,
    distributionSwitches
}
