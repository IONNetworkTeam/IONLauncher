/**
 * Installs mods, resource packs and shader packs from a content source (modrinthsource.js) into a
 * release's instance folder, the way Prism Launcher's downloader does: the newest fitting version,
 * its required dependencies with it, nothing twice.
 *
 * "Nothing twice" covers two places. The instance's own folders (mods/, resourcepacks/,
 * shaderpacks/) are identified by file hash, so a mod the player already has, from the browser or
 * dropped in by hand, shows as installed. The release's own mods (distribution modules) count as
 * provided: a dependency such as Fabric API that the release already ships is never added again,
 * since two copies of a mod stop the game from starting. Release mods are matched by file hash
 * and, for builds Modrinth doesn't know, by the mod id inside the jar against the project's slug.
 *
 * Mods land in mods/ as drop-in mods; the settings Mods tab already lists, toggles and removes
 * them. Packs land in resourcepacks/ and shaderpacks/, where pack sharing (packsync.js) finds them.
 *
 * No Electron dependencies.
 */

const crypto = require('crypto')
const fs     = require('fs-extra')
const path   = require('path')

const { KINDS } = require('./modrinthsource')

const MOD_FILE = /\.(jar|zip|litemod)(\.disabled)?$/i
const PACK_FILE = /\.zip$/i
const VERSION_RANK = { release: 0, beta: 1, alpha: 2 }

/**
 * What a release can take: its Minecraft version and mod loader, from its distribution entry.
 *
 * @param {Object} rawServer A server from distribution.json.
 * @returns {{mcVersion: string, loader: 'fabric'|'forge'|'neoforge'|null}}
 */
function targetForServer(rawServer){
    let loader = null
    for(const mdl of rawServer.modules ?? []){
        if(mdl.type === 'Fabric'){
            loader = 'fabric'
            break
        }
        if(mdl.type === 'ForgeHosted' || mdl.type === 'Forge'){
            loader = /neoforged?[:.]/i.test(mdl.id) ? 'neoforge' : 'forge'
            break
        }
    }
    return { mcVersion: rawServer.minecraftVersion, loader }
}

function sha1File(file){
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha1')
        fs.createReadStream(file).on('error', reject).on('data', d => hash.update(d)).on('end', () => resolve(hash.digest('hex')))
    })
}

/**
 * The mod ids a jar declares: Fabric's and Quilt's id and "provides", Forge's and NeoForge's modId.
 * Unreadable jars give none.
 *
 * @param {string} jar
 * @returns {string[]}
 */
function readModIds(jar){
    const ids = new Set()
    try {
        const AdmZip = require('adm-zip')
        const zip = new AdmZip(jar)
        const json = name => {
            const entry = zip.getEntry(name)
            return entry != null ? JSON.parse(zip.readAsText(entry)) : null
        }
        const fabric = json('fabric.mod.json')
        if(fabric != null){
            if(fabric.id) ids.add(fabric.id)
            for(const p of fabric.provides ?? []) ids.add(typeof p === 'string' ? p : p?.id)
        }
        const quilt = json('quilt.mod.json')?.quilt_loader
        if(quilt != null){
            if(quilt.id) ids.add(quilt.id)
            for(const p of quilt.provides ?? []) ids.add(typeof p === 'string' ? p : p?.id)
        }
        for(const name of ['META-INF/mods.toml', 'META-INF/neoforge.mods.toml']){
            const entry = zip.getEntry(name)
            if(entry == null) continue
            for(const m of zip.readAsText(entry).matchAll(/^\s*modId\s*=\s*["']([^"']+)["']/gm)) ids.add(m[1])
        }
    } catch {
        // Not a readable jar: no ids.
    }
    ids.delete(undefined)
    ids.delete(null)
    return [...ids].map(id => String(id).toLowerCase())
}

/**
 * Whether the release ships a project: by file hash, or (mods only) by a release jar's mod id.
 */
function providedByRelease(project, state){
    if(state.provided.has(project.id)) return true
    return project.kind === 'mod' && project.slug != null && (state.releaseModIds ?? state.modIds).has(normalizeId(project.slug))
}

/** Ids compare without case, dashes or underscores: "fabric-api" equals "fabric_api". */
function normalizeId(id){
    return String(id).toLowerCase().replace(/[-_\s]/g, '')
}

/**
 * The files of one kind the instance already has. Mods are read from mods/ and its per-version
 * folder (mods/<mcVersion>/), disabled ones included.
 *
 * @returns {Promise<string[]>} Absolute paths.
 */
async function listInstanceFiles(instanceDir, kind, mcVersion){
    const dir = path.join(instanceDir, KINDS[kind].dir)
    const dirs = kind === 'mod' ? [dir, path.join(dir, mcVersion ?? '')] : [dir]
    const pattern = kind === 'mod' ? MOD_FILE : PACK_FILE
    const out = []
    for(const d of [...new Set(dirs)]){
        let names
        try {
            names = await fs.readdir(d)
        } catch {
            continue
        }
        for(const name of names){
            if(!pattern.test(name)) continue
            const full = path.join(d, name)
            try {
                if((await fs.stat(full)).isFile()) out.push(full)
            } catch {
                // Vanished while listing.
            }
        }
    }
    return out
}

/**
 * Hashes files, remembering results by path, size and modification time so reopening the browser
 * doesn't read every jar again.
 */
class HashCache {
    constructor(){
        this.entries = new Map()
    }

    async sha1(file){
        const st = await fs.stat(file)
        const stamp = `${st.size}:${st.mtimeMs}`
        const hit = this.entries.get(file)
        if(hit != null && hit.stamp === stamp) return hit.sha1
        const sha1 = await sha1File(file)
        this.entries.set(file, { stamp, sha1 })
        return sha1
    }
}

/**
 * What the instance already has, as project ids of the source.
 *
 * @param {Object} opts
 * @param {Object} opts.source A content source.
 * @param {string} opts.instanceDir
 * @param {'mod'|'resourcepack'|'shader'} opts.kind
 * @param {{mcVersion: string}} opts.target
 * @param {string[]} [opts.releaseFiles] The release's own mod files (distribution modules); those
 * not downloaded yet are skipped.
 * @param {string[]} [opts.releaseIds] Names the release's mods go by (their maven artifact ids), so
 * they count as provided before their files are downloaded.
 * @param {HashCache} [opts.hashes]
 * @returns {Promise<{installed: Map<string, string>, provided: Set<string>, modIds: Set<string>, releaseModIds: Set<string>}>}
 * installed: project id -> file name in the instance folder. provided: projects the release ships.
 * modIds: normalized mod ids found in the release's and the instance's jars; releaseModIds: the
 * release's alone.
 */
async function inspectInstance({ source, instanceDir, kind, target, releaseFiles = [], releaseIds = [], hashes = new HashCache() }){
    const own = await listInstanceFiles(instanceDir, kind, target.mcVersion)
    const release = kind === 'mod' ? (await Promise.all(releaseFiles.map(async f => (await fs.pathExists(f)) ? f : null))).filter(Boolean) : []

    const hashOf = new Map()
    for(const file of [...own, ...release]){
        try {
            hashOf.set(file, await hashes.sha1(file))
        } catch {
            // Unreadable: treated as unknown.
        }
    }
    let projectOf = {}
    try {
        projectOf = await source.identifyFiles([...new Set(hashOf.values())])
    } catch {
        // Offline or refused: only mod ids are left to go by.
    }

    const installed = new Map()
    for(const file of own){
        const project = projectOf[hashOf.get(file)]
        if(project != null) installed.set(project, path.basename(file))
    }
    const provided = new Set()
    for(const file of release){
        const project = projectOf[hashOf.get(file)]
        if(project != null) provided.add(project)
    }
    const modIds = new Set()
    const releaseModIds = new Set()
    if(kind === 'mod'){
        for(const id of releaseIds) releaseModIds.add(normalizeId(id))
        for(const file of release){
            for(const id of readModIds(file)) releaseModIds.add(normalizeId(id))
        }
        for(const file of own){
            for(const id of readModIds(file)) modIds.add(normalizeId(id))
        }
        for(const id of releaseModIds) modIds.add(id)
    }
    return { installed, provided, modIds, releaseModIds }
}

/**
 * The version to install from a list of fitting versions (newest first): the newest release,
 * else the newest beta, else the newest alpha.
 */
function pickVersion(versions){
    let best = null
    for(const v of versions){
        if(best == null || (VERSION_RANK[v.type] ?? 3) < (VERSION_RANK[best.type] ?? 3)) best = v
    }
    return best
}

function fits(version, kind, target){
    if(target.mcVersion && version.gameVersions.length > 0 && !version.gameVersions.includes(target.mcVersion)) return false
    if(kind === 'mod' && target.loader && !version.loaders.includes(target.loader)) return false
    return true
}

/**
 * Work out what installing a project means: the chosen (or best) version and every required
 * dependency that isn't installed or provided by the release, recursively.
 *
 * @param {Object} source
 * @param {Object} opts
 * @param {string} opts.projectId
 * @param {string} [opts.versionId] A specific version; the best fitting one when left out.
 * @param {'mod'|'resourcepack'|'shader'} opts.kind
 * @param {{mcVersion: string, loader: string|null}} opts.target
 * @param {{installed: Map, provided: Set, modIds: Set}} opts.state From inspectInstance.
 * @returns {Promise<{installs: Object[], skipped: Object[], missing: Object[], conflicts: Object[]}>}
 * installs: [{ project, version }] with the requested project first. skipped: dependencies already
 * there ({ project, reason: 'installed'|'provided' }). missing: required dependencies that are
 * not installed ({ project, reason }): 'version' has no version for the target, 'kind' is another
 * kind of content (a shader pack's mod), 'unknown' wasn't found. conflicts: installed or provided projects a version declares itself
 * incompatible with ({ project, by }).
 * @throws When the requested project has no version for the target.
 */
async function planInstall(source, { projectId, versionId, kind, target, state }){
    const installs = []
    const skipped = []
    const missing = []
    const conflicts = []
    const seen = new Set()

    const has = project => {
        if(state.installed.has(project.id)) return 'installed'
        if(state.provided.has(project.id)) return 'provided'
        if(kind === 'mod' && project.slug && state.modIds.has(normalizeId(project.slug))) return 'provided'
        return null
    }

    const queue = [{ projectId, versionId, root: true }]
    while(queue.length > 0){
        const item = queue.shift()
        const [project] = await source.getProjects([item.projectId])
        if(project == null){
            if(item.root) throw new Error(`Project ${item.projectId} was not found.`)
            missing.push({ project: { id: item.projectId, title: item.projectId }, reason: 'unknown' })
            continue
        }
        if(seen.has(project.id)) continue
        seen.add(project.id)

        if(!item.root){
            if(project.kind !== kind){
                // A shader pack that needs Iris, say: the player installs the mod from its own tab.
                missing.push({ project, reason: 'kind' })
                continue
            }
            const why = has(project)
            if(why != null){
                skipped.push({ project, reason: why })
                continue
            }
        }

        let version = null
        if(item.versionId){
            const pinned = await source.getVersion(item.versionId)
            if(pinned != null && pinned.file != null && fits(pinned, kind, target)) version = pinned
        }
        if(version == null){
            version = pickVersion(await source.listVersions(project.id, kind, target))
        }
        if(version == null){
            if(item.root) throw Object.assign(new Error(`${project.title} has no version for this release.`), { code: 'NO_VERSION' })
            missing.push({ project, reason: 'version' })
            continue
        }
        installs.push({ project, version })

        for(const dep of version.dependencies){
            if(dep.projectId == null && dep.versionId == null) continue
            if(dep.type === 'required'){
                let depProject = dep.projectId
                if(depProject == null){
                    const v = await source.getVersion(dep.versionId)
                    depProject = v?.projectId
                }
                if(depProject != null) queue.push({ projectId: depProject, versionId: dep.versionId, root: false })
            } else if(dep.type === 'incompatible' && dep.projectId != null){
                const [other] = await source.getProjects([dep.projectId])
                if(other != null && has(other) != null) conflicts.push({ project: other, by: project })
            }
        }
    }
    return { installs, skipped, missing, conflicts }
}

/** A file name from the source, safe to join to a folder. */
function safeFileName(name){
    const base = path.basename(String(name))
    if(base === '' || base === '.' || base === '..' || base !== String(name) || /[\\/:*?"<>|\u0000]/.test(base)){
        throw new Error(`Refusing the file name "${name}".`)
    }
    return base
}

/**
 * Download the planned files into the instance. Each file is checked against its SHA-1 before it
 * is put in place, so a broken download never leaves a half jar behind. A file of the same name
 * that is already there is kept.
 *
 * @param {Object[]} installs From planInstall.
 * @param {Object} opts
 * @param {string} opts.instanceDir
 * @param {'mod'|'resourcepack'|'shader'} opts.kind The kind of every planned install (the planner
 * only follows dependencies of the same kind).
 * @param {Function} [opts.download] `(url) => Promise<Buffer>`.
 * @param {Function} [opts.onProgress] `(done, total, install)`.
 * @returns {Promise<string[]>} The paths written.
 */
async function installFiles(installs, { instanceDir, kind, download = defaultDownload, onProgress }){
    const written = []
    let done = 0
    for(const install of installs){
        const { file } = install.version
        if(!/^https:\/\//i.test(file.url)) throw new Error(`Refusing to download ${file.url}.`)
        const dir = path.join(instanceDir, KINDS[kind].dir)
        const dest = path.join(dir, safeFileName(file.fileName))
        if(!await fs.pathExists(dest)){
            const data = await download(file.url)
            if(file.sha1 != null){
                const got = crypto.createHash('sha1').update(data).digest('hex')
                if(got !== file.sha1.toLowerCase()) throw new Error(`${file.fileName} did not download correctly.`)
            }
            await fs.ensureDir(dir)
            const part = `${dest}.part`
            await fs.writeFile(part, data)
            await fs.move(part, dest, { overwrite: true })
            written.push(dest)
        }
        onProgress?.(++done, installs.length, install)
    }
    return written
}

async function defaultDownload(url){
    const got = require('got')
    return got(url, {
        headers: { 'User-Agent': 'ION-Launcher (github.com/IONNetworkTeam/IONLauncher)' },
        responseType: 'buffer',
        timeout: { request: 120000 }
    }).buffer()
}

module.exports = {
    targetForServer,
    readModIds,
    normalizeId,
    providedByRelease,
    listInstanceFiles,
    HashCache,
    inspectInstance,
    pickVersion,
    planInstall,
    installFiles,
    safeFileName
}
