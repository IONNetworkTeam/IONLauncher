/**
 * Drag and drop onto the launcher: works out what each dropped file is (a mod, a resource pack or
 * a shader pack) and copies it into the selected release's instance folder where Minecraft looks
 * for it (mods/, resourcepacks/, shaderpacks/). The file the player dropped stays where it was.
 *
 * What a file is comes from its contents, not only its name: a .jar is a mod; a .zip is a mod when
 * it carries mod metadata, a shader pack when it has shaders/ at its top, a resource pack when it
 * has pack.mcmeta (or the old pack.txt) and assets. A folder is read the same way. Data packs and
 * modpacks are recognised and turned away with a reason, as are packs zipped inside an extra
 * folder, which Minecraft would not load.
 *
 * A mod has to be one the release can load (modinfo.js reads its metadata): it must carry mod
 * metadata for the release's loader (very old Forge releases excepted), accept the release's
 * Minecraft version, not be server-only, and find every mod it requires, in the release, among the
 * instance's enabled mods, bundled in a jar, or in the same drop. A server plugin (ViaVersion and
 * its add-ons ship as plugins that double as library mods for ViaFabric) is turned away unless
 * what it needs is there. A mod missing one requirement would stop the game from starting.
 *
 * Nothing twice, as in the mod browser (contentinstall.js): a file the instance already has (same
 * SHA-1) is skipped, and so is a mod the release itself ships, matched by hash, by the mod id
 * inside the jar, or by the release mod's maven artifact id. A dropped mod whose mod id matches
 * one already in mods/ replaces it, since two copies of a mod stop the game from starting.
 *
 * No Electron dependencies.
 */

const fs   = require('fs-extra')
const path = require('path')

const ContentInstall = require('./contentinstall')
const ModInfo = require('./modinfo')
const { KINDS } = require('./modrinthsource')

const MOD_META = ['fabric.mod.json', 'quilt.mod.json', 'META-INF/mods.toml', 'META-INF/neoforge.mods.toml', 'mcmod.info', 'litemod.json']
const LOADER_NAMES = { fabric: 'Fabric', quilt: 'Quilt', forge: 'Forge', neoforge: 'NeoForge' }

/**
 * The mod loaders a mod's metadata names. Empty when it names none (old or unusual mods), which
 * counts as "might fit".
 *
 * @param {Set<string>} names Entry names at the top of the archive.
 * @returns {string[]}
 */
function loadersOf(names){
    const out = []
    if(names.has('fabric.mod.json')) out.push('fabric')
    if(names.has('quilt.mod.json')) out.push('quilt')
    if(names.has('META-INF/neoforge.mods.toml')) out.push('neoforge')
    if(names.has('META-INF/mods.toml') || names.has('mcmod.info')) out.push('forge')
    return out
}

/**
 * Whether a mod made for `loaders` runs on a release using `loader`. NeoForge still loads
 * mods.toml mods (its 1.20.x builds used that file, and many Forge mods of that era load).
 */
function loaderFits(loaders, loader){
    if(loaders.length === 0) return true
    if(loader === 'neoforge') return loaders.includes('neoforge') || loaders.includes('forge')
    return loaders.includes(loader)
}

/**
 * What a set of archive or folder entries is.
 *
 * @param {string[]} entries Relative paths with forward slashes; folders may end in '/'.
 * @param {boolean} isJar
 * @returns {{kind: 'mod'|'resourcepack'|'shader'|null, loaders?: string[], reason?: string}}
 */
function classifyEntries(entries, isJar){
    const top = new Set()
    const dirs = new Set()
    const firstSegments = new Set()
    for(const raw of entries){
        const name = raw.replace(/\\/g, '/').replace(/^\.\//, '')
        if(name === '') continue
        const parts = name.split('/')
        firstSegments.add(parts[0])
        if(parts.length > 1) dirs.add(parts[0])
        if(!name.endsWith('/')) top.add(name)
    }
    const has = name => top.has(name)

    if(has('modrinth.index.json') || (has('manifest.json') && dirs.has('overrides'))){
        return { kind: null, reason: 'modpack' }
    }
    if(isJar || MOD_META.some(has)){
        return { kind: 'mod', loaders: loadersOf(top) }
    }
    if(dirs.has('shaders')){
        return { kind: 'shader' }
    }
    if(has('pack.mcmeta') || has('pack.txt')){
        if(!dirs.has('assets') && dirs.has('data')) return { kind: null, reason: 'datapack' }
        return { kind: 'resourcepack' }
    }
    // A pack zipped with its folder: pack.mcmeta or shaders/ one level down. Minecraft and Iris
    // only read them at the top.
    if(firstSegments.size === 1){
        const [folder] = firstSegments
        const inner = entries.map(e => e.replace(/\\/g, '/')).filter(e => e.startsWith(`${folder}/`)).map(e => e.slice(folder.length + 1))
        const nested = classifyEntries(inner, false)
        if(nested.kind === 'shader' || nested.kind === 'resourcepack') return { kind: null, reason: 'nested', nestedKind: nested.kind }
    }
    return { kind: null, reason: 'unknown' }
}

/** Every entry of a folder, relative and with forward slashes, folders ending in '/'. */
async function listFolder(dir, prefix = '', depth = 0, out = []){
    if(depth > 2) return out
    for(const ent of await fs.readdir(dir, { withFileTypes: true })){
        const rel = `${prefix}${ent.name}`
        if(ent.isDirectory()){
            out.push(`${rel}/`)
            // Two levels are enough to tell shaders/ or assets/ apart; don't walk whole packs.
            if(depth < 1) await listFolder(path.join(dir, ent.name), `${rel}/`, depth + 1, out)
        } else {
            out.push(rel)
        }
    }
    return out
}

/**
 * What a dropped path is.
 *
 * @param {string} file Absolute path of a file or folder.
 * @returns {Promise<{kind: 'mod'|'resourcepack'|'shader'|null, isDir: boolean, loaders?: string[], reason?: string, nestedKind?: string}>}
 */
async function classify(file){
    let st
    try {
        st = await fs.stat(file)
    } catch {
        return { kind: null, isDir: false, reason: 'unreadable' }
    }
    if(st.isDirectory()){
        let entries
        try {
            entries = await listFolder(file)
        } catch {
            return { kind: null, isDir: true, reason: 'unreadable' }
        }
        const res = classifyEntries(entries, false)
        // A folder of mod sources is not something Minecraft loads.
        if(res.kind === 'mod') return { kind: null, isDir: true, reason: 'unknown' }
        return { ...res, isDir: true }
    }
    const ext = path.extname(file).toLowerCase()
    if(ext === '.mrpack') return { kind: null, isDir: false, reason: 'modpack' }
    if(ext === '.litemod') return { kind: 'mod', isDir: false, loaders: [] }
    if(ext !== '.jar' && ext !== '.zip') return { kind: null, isDir: false, reason: 'unsupported' }
    let entries
    try {
        const AdmZip = require('adm-zip')
        entries = new AdmZip(file).getEntries().map(e => e.entryName)
    } catch {
        return { kind: null, isDir: false, reason: 'unreadable' }
    }
    const res = { ...classifyEntries(entries, ext === '.jar'), isDir: false }
    if(res.kind !== 'mod') return res
    const info = await infoOf(file)
    // A plugin for Bukkit, Velocity and the like, with nothing in it a mod loader reads.
    if(!info.hasMeta && info.plugin) return { kind: null, isDir: false, reason: 'plugin' }
    return { ...res, loaders: info.loaders, info }
}

const infoCache = new Map()

/** readModInfo, remembered by path, size and modification time. */
async function infoOf(file){
    let stamp = null
    try {
        const st = await fs.stat(file)
        stamp = `${st.size}:${st.mtimeMs}`
    } catch {
        return ModInfo.readModInfo(Buffer.alloc(0))
    }
    const hit = infoCache.get(file)
    if(hit != null && hit.stamp === stamp) return hit.info
    const info = ModInfo.readModInfo(file)
    infoCache.set(file, { stamp, info })
    return info
}

/** Fabric API's own modules ("fabric-networking-api-v1", "fabric-api-base"), which it bundles. */
function isFabricApiModule(id){
    return id === 'fabric' || id === 'fabric-api' || id === 'fabric-api-base' || /^fabric-[a-z0-9-]+-v\d+$/.test(id)
}

/** Whether Minecraft is older than 1.13, when Forge mods didn't have to carry metadata. */
function legacyForge(target){
    if(target.loader !== 'forge') return false
    const v = ModInfo.parseVersion(target.mcVersion)
    return v != null && (v.nums[0] < 1 || (v.nums[0] === 1 && (v.nums[1] ?? 0) < 13))
}

/**
 * Plan what dropping these paths onto a release does.
 *
 * @param {string[]} paths Absolute paths of the dropped files and folders.
 * @param {Object} opts
 * @param {string} opts.instanceDir The release's instance folder.
 * @param {{mcVersion: string, loader: string|null}} opts.target From contentinstall.targetForServer.
 * @param {string[]} [opts.releaseFiles] The release's own mod files (missing ones are skipped).
 * @param {string[]} [opts.releaseIds] The release mods' maven artifact ids.
 * @param {ContentInstall.HashCache} [opts.hashes]
 * @returns {Promise<Object[]>} One entry per path: { path, name, kind, isDir, action, reason?,
 * loaders?, dest?, replaces: string[] }. action is 'install', 'replace' or 'skip'; reason says why
 * a file is skipped ('installed', 'provided', 'noLoader', 'wrongLoader', 'notAMod', 'plugin',
 * 'serverOnly', 'wrongVersion', 'missingDeps', 'datapack', 'modpack', 'nested', 'unknown',
 * 'unsupported', 'unreadable', 'duplicate'). wrongVersion entries carry `wants` (the mod's
 * Minecraft requirement); missingDeps entries carry `missing` (mod ids) and `plugin`.
 */
async function planDrop(paths, { instanceDir, target, releaseFiles = [], releaseIds = [], hashes = new ContentInstall.HashCache() }){
    const plan = []
    const seen = new Set()
    const own = {}
    let release = null
    const norm = ContentInstall.normalizeId

    const ownOf = async kind => {
        if(own[kind] == null){
            const files = await ContentInstall.listInstanceFiles(instanceDir, kind, target.mcVersion)
            own[kind] = await Promise.all(files.map(async f => {
                const info = kind === 'mod' ? await infoOf(f) : null
                return {
                    file: f,
                    sha1: await hashes.sha1(f).catch(() => null),
                    ids: info ? info.ids.map(norm) : [],
                    provides: info ? info.provides.map(norm) : [],
                    enabled: !/\.disabled$/i.test(f)
                }
            }))
        }
        return own[kind]
    }
    const releaseOf = async () => {
        if(release == null){
            const present = (await Promise.all(releaseFiles.map(async f => (await fs.pathExists(f)) ? f : null))).filter(Boolean)
            const shas = new Set()
            const ids = new Set(releaseIds.map(norm))
            for(const f of present){
                const sha = await hashes.sha1(f).catch(() => null)
                if(sha) shas.add(sha)
                for(const id of (await infoOf(f)).provides) ids.add(norm(id))
            }
            release = { shas, ids }
        }
        return release
    }
    const skip = (entry, reason, extra = {}) => Object.assign(entry, { action: 'skip', reason, replaces: [] }, extra)

    for(const p of paths){
        const name = path.basename(p)
        const entry = { path: p, name, kind: null, isDir: false, action: 'skip', replaces: [] }
        plan.push(entry)
        const resolved = path.resolve(p)
        if(seen.has(resolved)){
            entry.reason = 'duplicate'
            continue
        }
        seen.add(resolved)

        const what = await classify(p)
        Object.assign(entry, { kind: what.kind, isDir: what.isDir })
        if(what.kind == null){
            entry.reason = what.reason
            if(what.nestedKind) entry.nestedKind = what.nestedKind
            continue
        }
        const dir = path.join(instanceDir, KINDS[what.kind].dir)
        entry.dest = path.join(dir, name)
        // Never write into the folder the file came from onto itself.
        if(path.resolve(entry.dest) === resolved){
            entry.reason = 'installed'
            continue
        }

        const info = what.info
        if(what.kind === 'mod'){
            entry.loaders = what.loaders
            entry.info = info
            if(target.loader == null){
                entry.reason = 'noLoader'
                continue
            }
            // A .jar with nothing a loader reads is a library or a program, not a mod; only Forge
            // before 1.13 loaded such jars. .litemod files are LiteLoader's own.
            if(info != null && !info.hasMeta && !legacyForge(target)){
                entry.reason = 'notAMod'
                continue
            }
            if(!loaderFits(what.loaders, target.loader)){
                entry.reason = 'wrongLoader'
                continue
            }
            if(target.loader === 'fabric' && info?.environment === 'server'){
                entry.reason = 'serverOnly'
                continue
            }
            // Forge before 1.13 reads only mcmod.info; a mods.toml in the same jar is for newer
            // Minecraft versions and says nothing about this one.
            if(info != null && !legacyForge(target) && !ModInfo.acceptsMinecraft(info, target.mcVersion, target.loader)){
                entry.reason = 'wrongVersion'
                entry.wants = ModInfo.describeMinecraft(info, target.loader)
                continue
            }
        }

        const sha = what.isDir ? null : await hashes.sha1(p).catch(() => null)
        const ids = info ? info.ids.map(norm) : []

        if(what.kind === 'mod'){
            const rel = await releaseOf()
            if((sha && rel.shas.has(sha)) || ids.some(id => rel.ids.has(id))){
                entry.reason = 'provided'
                continue
            }
        }

        const existing = what.isDir ? [] : await ownOf(what.kind)
        if(sha && existing.some(e => e.sha1 === sha)){
            entry.reason = 'installed'
            continue
        }
        const replaces = new Set()
        if(ids.length > 0){
            for(const e of existing){
                if(e.ids.some(id => ids.includes(id))) replaces.add(e.file)
            }
        }
        if(await fs.pathExists(entry.dest)) replaces.add(entry.dest)
        entry.replaces = [...replaces]
        entry.action = replaces.size > 0 ? 'replace' : 'install'
    }

    // Two dropped jars of the same mod: only the first goes in.
    const claimed = new Map()
    for(const entry of plan){
        if(entry.action === 'skip' || entry.dest == null) continue
        const key = entry.dest
        if(claimed.has(key)){
            skip(entry, 'duplicate')
        } else {
            claimed.set(key, entry)
        }
    }

    // Every mod going in must find what it requires once the drop is done: in the release, among
    // the instance's enabled mods that stay, built into the loader, or in another mod going in.
    // Turning one away can leave another without its requirement, so repeat until nothing changes.
    const mods = legacyForge(target) ? [] : plan.filter(e => e.kind === 'mod' && e.action !== 'skip' && e.info != null)
    if(mods.length > 0){
        const rel = await releaseOf()
        const replaced = new Set(mods.flatMap(e => e.replaces.map(r => path.resolve(r))))
        const base = new Set([...rel.ids, ...(ModInfo.BUILT_IN[target.loader] ?? []).map(norm)])
        for(const e of await ownOf('mod')){
            if(e.enabled && !replaced.has(path.resolve(e.file))) for(const id of e.provides) base.add(id)
        }
        let changed = true
        while(changed){
            changed = false
            const available = new Set(base)
            for(const e of mods) if(e.action !== 'skip') for(const id of e.info.provides) available.add(norm(id))
            const fabricApi = available.has(norm('fabric-api')) || available.has(norm('fabric'))
            for(const e of mods){
                if(e.action === 'skip') continue
                const missing = ModInfo.requirementsFor(e.info, target.loader).requires
                    .map(r => r.id)
                    .filter(id => !available.has(norm(id)) && !(fabricApi && isFabricApiModule(id)))
                if(missing.length > 0){
                    skip(e, 'missingDeps', { missing: [...new Set(missing)], plugin: e.info.plugin })
                    changed = true
                }
            }
        }
    }
    for(const e of plan) delete e.info
    return plan
}

/**
 * Carry out a plan: copy each file in (through a .part file, so a failed copy leaves nothing half
 * written), then remove the files it replaces. Entries get `done: true` or `error`.
 *
 * @param {Object[]} plan From planDrop.
 * @returns {Promise<Object[]>} The same entries.
 */
async function applyDrop(plan){
    for(const entry of plan){
        if(entry.action === 'skip') continue
        try {
            await fs.ensureDir(path.dirname(entry.dest))
            const part = `${entry.dest}.part`
            await fs.remove(part)
            await fs.copy(entry.path, part, { overwrite: true, errorOnExist: false, dereference: true })
            if(entry.isDir) await fs.remove(entry.dest)
            await fs.move(part, entry.dest, { overwrite: true })
            for(const old of entry.replaces){
                if(path.resolve(old) !== path.resolve(entry.dest)) await fs.remove(old)
            }
            entry.done = true
        } catch(err) {
            entry.error = err
        }
    }
    return plan
}

module.exports = {
    LOADER_NAMES,
    classify,
    classifyEntries,
    loaderFits,
    planDrop,
    applyDrop
}
