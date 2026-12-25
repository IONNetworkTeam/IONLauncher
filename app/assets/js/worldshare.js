/**
 * Worlds between this computer and the build server (docs/website-integration.md, "Worlds").
 *
 * To the build server: the website's upload sheet lists the player's singleplayer worlds
 * (`ionLauncher.localWorlds()`), and for the one they pick the launcher packs the save into a zip
 * in its temp folder and serves it to the page under `ionworld://local/<token>/world.zip`, with
 * byte ranges, so the page reads it like a chosen file. Scanning, the area picker and the upload
 * stay the website's.
 *
 * From the build server: the page hands over the link of an export it started
 * (`ionLauncher.saveWorld()`), and the launcher downloads and unpacks it into a `saves` folder the
 * player picked in the launcher's own window.
 *
 * What the page can and cannot do here: it names a world only by an opaque key from the last
 * listing; nothing is packed before it asks; a zip is answered only to the website's own origin
 * (never to a page of another) and only while its token lives; a download is fetched only from the website's own hosts and
 * its export path, and never written over a save that is there.
 *
 * Electron is handed in (index.js), so this can be tested on its own.
 */

const crypto = require('crypto')
const fs     = require('fs')
const fsp    = require('fs/promises')
const path   = require('path')
const { Readable, Transform } = require('stream')
const { pipeline } = require('stream/promises')

const LocalWorlds = require('./localworlds')
const WorldZip    = require('./worldzip')

const SCHEME = 'ionworld'
/** A save past this is not packed. */
const MAX_PACK_BYTES = 8 * 1024 * 1024 * 1024
/** An export past this is not downloaded. */
const MAX_DOWNLOAD_BYTES = 8 * 1024 * 1024 * 1024
/** Room that has to stay on the disk after a zip is written. */
const SPACE_MARGIN = 64 * 1024 * 1024
const MAX_ICON_BYTES = 256 * 1024
const MAX_WORLDS = 300
/** The longest the launcher waits when the download says "later" (429). */
const MAX_RETRY_AFTER_MS = 30000
const EXPORT_PATH = /^\/media\/build\/download\/[^/]+\/[^/]+\.zip$/

/* Pure parts */

/**
 * The bytes a Range header asks for.
 *
 * @param {?string} header The request's Range header.
 * @param {number} size The file's size.
 * @returns {{start: number, end: number}|null|false} null: no range, the whole file. false: not satisfiable.
 */
function parseRange(header, size){
    if(header == null || header === '') return null
    const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
    if(!m || (m[1] === '' && m[2] === '')) return false
    if(m[1] === ''){
        const n = Number(m[2])
        if(n === 0) return false
        return { start: Math.max(0, size - n), end: size - 1 }
    }
    const start = Number(m[1])
    const end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1)
    if(!Number.isSafeInteger(start) || start >= size || end < start) return false
    return { start, end }
}

function isLocalHost(hostname){
    return hostname === 'localhost' || hostname === '127.0.0.1'
}

/**
 * Whether an export may be downloaded from this address: the website's own host or one under its
 * domain (its API), over https (plain http only for a local site), on the export path.
 *
 * @param {string} url
 * @param {string} siteUrl The configured website.
 */
function isExportUrl(url, siteUrl){
    let u, site
    try { u = new URL(url); site = new URL(siteUrl) } catch { return false }
    if(u.username || u.password || !EXPORT_PATH.test(u.pathname)) return false
    if(isLocalHost(site.hostname)) return isLocalHost(u.hostname) && (u.protocol === 'http:' || u.protocol === 'https:')
    if(u.protocol !== 'https:') return false
    const base = site.hostname.split('.').slice(-2).join('.')
    return u.hostname === site.hostname || u.hostname === base || u.hostname.endsWith('.' + base)
}

/** Seconds or a date, as milliseconds to wait; null when it says neither. */
function retryAfterMs(header, now = Date.now()){
    if(!header) return null
    if(/^\d+$/.test(header.trim())) return Number(header.trim()) * 1000
    const at = Date.parse(header)
    return Number.isNaN(at) ? null : Math.max(0, at - now)
}

/* The service */

/**
 * @param {Object} deps
 * @param {string} deps.tempDir A folder of the launcher's own for the zips. Emptied here.
 * @param {() => string} deps.siteOrigin The website's origin.
 * @param {() => string} deps.siteUrl The website's address.
 * @param {typeof fetch} deps.fetch
 * @param {() => Promise<Set<string>>} [deps.dirsInUse] Game folders with a running game (gameprocess.js).
 * @param {Object} [deps.logger]
 */
function createWorldShare({ tempDir, siteOrigin, siteUrl, fetch: fetchImpl, dirsInUse = async () => new Set(), logger = { info(){}, warn(){} } }){
    /** key → world, from the last listing. */
    const known = new Map()
    /** token → { key, owner, file, size, name } */
    const open = new Map()
    /** save folder → { mtime, size }: measuring a world means touching every file of it. */
    const sizes = new Map()
    let packing = false
    let saving = false

    const ready = fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {}).then(() => fsp.mkdir(tempDir, { recursive: true }))

    const corsHeaders = () => ({
        'Access-Control-Allow-Origin': siteOrigin(),
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': 'Range',
        'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
        'Access-Control-Max-Age': '600',
        'Vary': 'Origin'
    })

    async function freeBytes(dir){
        try {
            const s = await fsp.statfs(dir)
            return s.bavail * s.bsize
        } catch {
            return Infinity
        }
    }

    async function sizeOf(world){
        let mtime = 0
        try { mtime = (await fsp.stat(path.join(world.dir, 'level.dat'))).mtimeMs } catch { /* measured anyway */ }
        const cached = sizes.get(world.dir)
        if(cached && cached.mtime === mtime) return cached.size
        const size = await LocalWorlds.worldSize(world.dir).catch(() => 0)
        sizes.set(world.dir, { mtime, size })
        return size
    }

    async function iconOf(world){
        if(!world.hasIcon) return null
        try {
            const file = path.join(world.dir, 'icon.png')
            if((await fsp.stat(file)).size > MAX_ICON_BYTES) return null
            const png = await fsp.readFile(file)
            // Only what starts as a PNG is passed on as one.
            if(png.readUInt32BE(0) !== 0x89504E47) return null
            return `data:image/png;base64,${png.toString('base64')}`
        } catch {
            return null
        }
    }

    /**
     * The worlds in the given game folders, as the website gets them.
     *
     * @param {{id: string, label: string, dir: string}[]} sources
     */
    async function list(sources){
        const worlds = (await LocalWorlds.listWorlds(sources)).slice(0, MAX_WORLDS)
        known.clear()
        const out = []
        for(const world of worlds){
            known.set(world.key, world)
            out.push({
                id: world.key,
                name: world.name,
                instance: world.sourceLabel,
                mcVersion: world.mcVersion,
                lastPlayed: world.lastPlayed,
                sizeBytes: await sizeOf(world),
                gameType: world.gameType,
                icon: await iconOf(world)
            })
        }
        return out
    }

    const answerFor = (token, entry) => ({ url: `${SCHEME}://local/${token}/world.zip`, size: entry.size, name: entry.name })

    /**
     * Pack a listed world and give it an address.
     *
     * @param {string} key
     * @param {number} owner The web tab that asked (its webContents id): the zip lives as long as its page.
     * @param {(done: number, total: number) => void} [onProgress]
     * @returns {Promise<{url: string, size: number, name: string}|{error: 'gone'|'in_use'|'busy'|'no_space'|'too_large'|'failed'}>}
     */
    async function openWorld(key, owner, onProgress){
        const world = known.get(key)
        if(!world) return { error: 'gone' }
        for(const [token, entry] of open){
            if(entry.key === key && entry.owner === owner) return answerFor(token, entry)
        }
        // One at a time: packing reads a whole save.
        if(packing) return { error: 'busy' }
        packing = true
        let file = null
        try {
            await ready
            try {
                if(!(await fsp.stat(path.join(world.dir, 'level.dat'))).isFile()) return { error: 'gone' }
            } catch {
                return { error: 'gone' }
            }
            // A running game writes chunks as it goes: a copy now could hold halves of them.
            const gameDir = path.resolve(world.dir, '..', '..')
            const inUse = await dirsInUse().catch(() => new Set())
            if(inUse.has(process.platform === 'win32' ? gameDir.toLowerCase() : gameDir)) return { error: 'in_use' }

            const files = await LocalWorlds.worldFiles(world.dir)
            const total = files.reduce((n, f) => n + f.size, 0)
            if(total > MAX_PACK_BYTES) return { error: 'too_large' }
            if(await freeBytes(tempDir) < total + SPACE_MARGIN) return { error: 'no_space' }

            const token = crypto.randomBytes(24).toString('hex')
            file = path.join(tempDir, `${token}.zip`)
            const packed = await WorldZip.packWorld(files, file, { onProgress })
            const entry = { key, owner, file, size: packed.size, name: world.name }
            open.set(token, entry)
            file = null
            return answerFor(token, entry)
        } catch(err) {
            logger.warn('Could not pack a world.', err)
            if(err?.code === 'ENOSPC') return { error: 'no_space' }
            if(err?.code === 'too_large' || err?.message === 'too many files') return { error: 'too_large' }
            return { error: 'failed' }
        } finally {
            packing = false
            if(file) await fsp.rm(file, { force: true }).catch(() => {})
        }
    }

    function drop(token){
        const entry = open.get(token)
        if(!entry) return
        open.delete(token)
        fsp.rm(entry.file, { force: true }).catch(() => {})
    }

    /** The page is done with a world: its zip goes. */
    function closeWorld(key, owner){
        for(const [token, entry] of open){
            if(entry.key === key && entry.owner === owner) drop(token)
        }
    }

    /** A tab went to another page, or away: everything it had open goes. */
    function closeOwner(owner){
        for(const [token, entry] of open){
            if(entry.owner === owner) drop(token)
        }
    }

    /** On exit. */
    function dispose(){
        open.clear()
        try { fs.rmSync(tempDir, { recursive: true, force: true }) } catch { /* the next start empties it */ }
    }

    /**
     * Whether a request comes from the website's pages. Chromium sends no Origin to a scheme of the
     * launcher's own; what it does pass on is the page the request came from. A request that names
     * no page at all (the site may tell the browser not to) is let through: the handler exists on
     * the web tabs' session only, another origin there cannot read the answer (it is allowed for
     * the website's origin alone), and the token cannot be guessed.
     */
    function fromSite(request){
        const from = request.headers.get('origin') || request.headers.get('referer') || (/^https?:/.test(request.referrer ?? '') ? request.referrer : '')
        if(!from) return true
        try { return new URL(from).origin === siteOrigin() } catch { return false }
    }

    /**
     * Answer a request for `ionworld://…` (protocol.handle).
     *
     * @param {Request} request
     * @returns {Response}
     */
    function respond(request){
        const cors = corsHeaders()
        const refuse = (status) => new Response(null, { status, headers: cors })
        if(!fromSite(request)) return new Response(null, { status: 403 })
        if(request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors })
        if(request.method !== 'GET' && request.method !== 'HEAD') return refuse(405)

        let url
        try { url = new URL(request.url) } catch { return refuse(404) }
        const m = /^\/([0-9a-f]{48})\/world\.zip$/.exec(url.pathname)
        const entry = url.hostname === 'local' && m ? open.get(m[1]) : null
        if(!entry) return refuse(404)

        const headers = { ...cors, 'Accept-Ranges': 'bytes', 'Content-Type': 'application/zip', 'Cache-Control': 'no-store' }
        const range = parseRange(request.headers.get('range'), entry.size)
        if(range === false){
            return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${entry.size}` } })
        }
        const start = range ? range.start : 0
        const end = range ? range.end : entry.size - 1
        headers['Content-Length'] = String(end - start + 1)
        if(range) headers['Content-Range'] = `bytes ${start}-${end}/${entry.size}`
        const status = range ? 206 : 200
        if(request.method === 'HEAD') return new Response(null, { status, headers })
        return new Response(Readable.toWeb(fs.createReadStream(entry.file, { start, end })), { status, headers })
    }

    /**
     * Download an export and unpack it into a game folder's saves.
     *
     * @param {{url: string, name: string}} world What the page handed over.
     * @param {string} gameDir The game folder the player picked.
     * @param {(done: number, total: number) => void} [onProgress] Bytes downloaded.
     * @returns {Promise<{ok: true, folder: string}|{ok: false, reason: 'busy'|'bad_url'|'expired'|'no_space'|'too_large'|'bad_zip'|'failed'}>}
     */
    async function saveWorld(world, gameDir, onProgress){
        if(!isExportUrl(world?.url, siteUrl())) return { ok: false, reason: 'bad_url' }
        if(saving) return { ok: false, reason: 'busy' }
        saving = true
        const file = path.join(tempDir, `download-${crypto.randomBytes(12).toString('hex')}.zip`)
        try {
            await ready
            // No redirects: the address was checked, where it leads to was not.
            let res = await fetchImpl(world.url, { redirect: 'error', credentials: 'omit' })
            if(res.status === 429){
                const wait = retryAfterMs(res.headers.get('retry-after'))
                if(wait == null || wait > MAX_RETRY_AFTER_MS) return { ok: false, reason: 'failed' }
                await res.body?.cancel().catch(() => {})
                await new Promise(resolve => setTimeout(resolve, wait))
                res = await fetchImpl(world.url, { redirect: 'error', credentials: 'omit' })
            }
            if([403, 404, 410].includes(res.status)) return { ok: false, reason: 'expired' }
            if(res.status !== 200 || !res.body) return { ok: false, reason: 'failed' }

            const declared = Number(res.headers.get('content-length'))
            const total = Number.isFinite(declared) && declared > 0 ? declared : 0
            if(total > MAX_DOWNLOAD_BYTES){
                await res.body.cancel().catch(() => {})
                return { ok: false, reason: 'too_large' }
            }
            // The zip, and the world out of it, on the same disk or not: ask for room for both where each goes.
            await fsp.mkdir(gameDir, { recursive: true })
            if(await freeBytes(tempDir) < total + SPACE_MARGIN || await freeBytes(gameDir) < total + SPACE_MARGIN){
                await res.body.cancel().catch(() => {})
                return { ok: false, reason: 'no_space' }
            }

            let done = 0
            const count = new Transform({
                transform(chunk, _enc, cb){
                    done += chunk.length
                    if(done > MAX_DOWNLOAD_BYTES) return cb(new WorldZip.ZipError('too_large'))
                    onProgress?.(done, Math.max(total, done))
                    cb(null, chunk)
                }
            })
            await pipeline(Readable.fromWeb(res.body), count, fs.createWriteStream(file))
            if(total && done !== total) return { ok: false, reason: 'failed' }

            const { folder } = await WorldZip.extractWorld(file, path.join(gameDir, 'saves'), world.name)
            return { ok: true, folder }
        } catch(err) {
            logger.warn('Could not save a world from the build server.', err)
            if(err?.code === 'ENOSPC') return { ok: false, reason: 'no_space' }
            if(err?.code === 'too_large' || err?.code === 'bad_zip') return { ok: false, reason: err.code }
            return { ok: false, reason: 'failed' }
        } finally {
            saving = false
            await fsp.rm(file, { force: true }).catch(() => {})
        }
    }

    return { list, openWorld, closeWorld, closeOwner, dispose, respond, saveWorld, openCount: () => open.size }
}

module.exports = { SCHEME, createWorldShare, parseRange, isExportUrl, retryAfterMs }
