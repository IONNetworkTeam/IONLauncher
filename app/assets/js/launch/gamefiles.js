/**
 * Checks a release's game files and downloads what is missing or broken.
 *
 * helios-core used to do this in a forked child (FullRepair) that re-read distribution.json from
 * disk, so the launcher had to write a pruned copy of the index before every launch and put the
 * full one back afterwards. Here the same index processors run in this process, on the
 * distribution object the launcher already holds, and the download engine is the launcher's own
 * (downloader.js: cancel, retries, speed).
 *
 * Every hash check helios-core makes goes through FileUtils.validateLocalFile. That export is read
 * at call time, so pointing it at the verified-file cache (verifiedfiles.js) makes a warm launch
 * stat the files instead of reading all of them. test/gamefiles.test.js fails if a helios-core
 * update stops honouring that hook.
 *
 * No Electron dependencies, so it can be tested on its own.
 *
 * @module launch/gamefiles
 */

const path = require('path')
const { MojangIndexProcessor, DistributionIndexProcessor } = require('helios-core/dl')
const { downloadAll } = require('./downloader')

// helios-core's package exports hide dist/; its own modules load this exact file.
const FileUtils = require(path.join(path.dirname(require.resolve('helios-core/common')), 'common', 'util', 'FileUtils.js'))
const heliosValidate = FileUtils.validateLocalFile

let active = null

/**
 * Route helios-core's hash checks through `cache` while `fn` runs.
 *
 * @param {ReturnType<import('./verifiedfiles').createVerifiedFiles>} cache
 * @param {{ force?: boolean }} opts
 */
async function withCache(cache, opts, fn){
    const prev = active
    active = { cache, opts }
    FileUtils.validateLocalFile = (p, algo, hash) => active ? active.cache.check(p, algo, hash, active.opts) : heliosValidate(p, algo, hash)
    try {
        return await fn()
    } finally {
        active = prev
        if(active == null) FileUtils.validateLocalFile = heliosValidate
    }
}

/**
 * @typedef {object} PrepareProgress
 * @property {'checking'|'downloading'|'finishing'} phase
 * @property {number} percent 0-100 within the phase.
 * @property {number} [received] Bytes, while downloading.
 * @property {number} [total]
 * @property {number} [rate] Bytes per second.
 * @property {number|null} [eta] Seconds.
 */

/**
 * Check, and fix, every file a release needs: Minecraft's client, libraries and assets, the mod
 * loader and the release's mods.
 *
 * @param {object} opts
 * @param {import('helios-core/common').HeliosDistribution} opts.distro The index to validate
 *   against (manual mods that are not in place already left out).
 * @param {string} opts.serverId
 * @param {string} opts.commonDir
 * @param {ReturnType<import('./verifiedfiles').createVerifiedFiles>} opts.cache
 * @param {boolean} [opts.repair] Hash every file, ignoring the cache.
 * @param {AbortSignal} [opts.signal]
 * @param {function(PrepareProgress): void} [opts.onProgress]
 * @param {function(Array): Promise<void>} [opts.beforeDownload] Runs once the files to fetch are
 *   known and before any is written (the player-state guard captures servers.dat and options.txt).
 * @param {object} [opts.logger]
 * @returns {Promise<{ invalid: number, downloaded: number, bytes: number }>}
 */
async function prepareGameFiles(opts){
    // One run at a time: the hook above is process-wide, and two runs writing the same files would
    // trip over each other's .part files.
    const run = lock.then(() => runPrepare(opts))
    lock = run.catch(() => {})
    return run
}

let lock = Promise.resolve()

async function runPrepare(opts){
    const { distro, serverId, commonDir, cache, repair = false, signal, onProgress = () => {}, beforeDownload, logger } = opts
    const server = distro.getServerById(serverId)
    if(server == null) throw new Error(`Unknown release ${serverId}.`)
    const throwIfAborted = () => {
        if(signal?.aborted){
            const err = new Error('Cancelled.')
            err.name = 'AbortError'
            throw err
        }
    }

    const mojang = new MojangIndexProcessor(commonDir, server.rawServer.minecraftVersion)
    const dist = new DistributionIndexProcessor(commonDir, distro, serverId)
    const processors = [mojang, dist]

    onProgress({ phase: 'checking', percent: 0 })
    const assets = await withCache(cache, { force: repair }, async () => {
        let stages = 0
        for(const p of processors){
            throwIfAborted()
            await p.init()
            stages += p.totalStages()
        }
        let done = 0
        const found = []
        for(const p of processors){
            throwIfAborted()
            const byStage = await p.validate(async () => {
                done++
                onProgress({ phase: 'checking', percent: Math.trunc(done / stages * 100) })
                throwIfAborted()
            })
            for(const list of Object.values(byStage)) found.push(...list)
        }
        return found
    }).finally(() => cache.save())
    throwIfAborted()

    // The same file can be listed twice (a library both Minecraft and the loader name).
    const unique = [...new Map(assets.map(a => [a.path, a])).values()]
    logger?.info(`Game files checked: ${unique.length} to download. Cache answered ${cache.stats().cached}, hashed ${cache.stats().hashed}.`)

    let bytes = 0
    if(unique.length > 0){
        for(const a of unique) logger?.debug?.(`Needs download: ${a.id}`)
        if(beforeDownload) await beforeDownload(unique)
        onProgress({ phase: 'downloading', percent: 0, received: 0, total: unique.reduce((t, a) => t + (a.size || 0), 0), rate: 0, eta: null })
        try {
            const res = await downloadAll(unique, {
                signal,
                onProgress: p => onProgress({
                    phase: 'downloading',
                    percent: p.total > 0 ? Math.min(100, p.received / p.total * 100) : p.filesDone / p.files * 100,
                    received: p.received,
                    total: p.total,
                    rate: p.rate,
                    eta: p.eta,
                    files: p.files,
                    filesDone: p.filesDone
                }),
                onFile: a => cache.record(a.path, a.algo, a.hash)
            })
            bytes = res.received
        } finally {
            await cache.save()
        }
    }

    // Unpack what needs unpacking (the Forge installer's version.json).
    throwIfAborted()
    onProgress({ phase: 'finishing', percent: 100 })
    for(const p of processors) await p.postDownload()

    return { invalid: unique.length, downloaded: unique.length, bytes }
}

module.exports = { prepareGameFiles, withCache, _FileUtils: FileUtils }
