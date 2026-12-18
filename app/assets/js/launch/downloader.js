/**
 * Downloads game files: several at once, with retries, a cancel signal and real speed and time
 * left. Replaces helios-core's DownloadEngine, which could not be cancelled, retried only requests
 * that got no answer, and reported a bare percentage.
 *
 * - Each file is written to `<path>.part` and only renamed into place once it is complete and,
 *   when the asset carries a hash, matches it. A half-written file never looks like a real one.
 * - A `.part` left by a cancelled or failed download is continued with an HTTP Range request
 *   (the Java download is ~200 MB). A server that ignores the range just sends the whole file.
 * - Network errors, timeouts, HTTP 5xx/429/408 and hash mismatches are retried with backoff.
 *
 * No Electron dependencies, so it can be tested on its own.
 *
 * @module launch/downloader
 */

const crypto = require('crypto')
const fs     = require('fs')
const fsp    = require('fs/promises')
const path   = require('path')

const RETRYABLE_CODES = new Set(['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE'])

class DownloadError extends Error {
    constructor(message, { asset, cause, status } = {}){
        super(message)
        this.name = 'DownloadError'
        this.asset = asset
        this.cause = cause
        this.status = status
    }
}

function abortError(){
    const err = new Error('The download was cancelled.')
    err.name = 'AbortError'
    return err
}

function isAbort(err){
    return err?.name === 'AbortError'
}

function statusOf(err){
    return err?.response?.statusCode ?? err?.status
}

/** Whether trying again could help. */
function isRetryable(err){
    if(err == null || isAbort(err)) return false
    if(err.hashMismatch) return true
    const status = statusOf(err)
    if(status != null) return status >= 500 || status === 429 || status === 408
    return RETRYABLE_CODES.has(err.code) || err.name === 'TimeoutError' || err.name === 'ReadError' || err.name === 'RequestError'
}

/**
 * Bytes per second over a sliding window, so the speed shown follows the connection without
 * jumping on every chunk.
 */
function createRateMeter(windowMs = 4000){
    const samples = []
    let sum = 0
    function trim(now){
        while(samples.length > 1 && now - samples[0][0] > windowMs){
            sum -= samples.shift()[1]
        }
    }
    return {
        add(bytes, now = Date.now()){
            samples.push([now, bytes])
            sum += bytes
            trim(now)
        },
        rate(now = Date.now()){
            trim(now)
            if(samples.length === 0) return 0
            // At least a second, so the first chunk does not read as an absurd speed.
            const span = Math.max(1000, now - samples[0][0])
            return Math.max(0, sum) / (span / 1000)
        }
    }
}

/** Default transport: got's stream API (Node http, so no CORS in the renderer). */
function defaultOpen(url, { start }){
    const got = require('got')
    return got.stream(url, {
        headers: start > 0 ? { range: `bytes=${start}-` } : {},
        retry: { limit: 0 },
        timeout: { lookup: 15000, connect: 15000, secureConnect: 15000, response: 30000, socket: 30000 },
        decompress: start === 0
    })
}

async function sizeOf(p){
    try {
        return (await fsp.stat(p)).size
    } catch {
        return 0
    }
}

async function hashExisting(file, algo){
    const hash = crypto.createHash(algo)
    await new Promise((resolve, reject) => {
        fs.createReadStream(file).on('data', c => hash.update(c)).on('end', resolve).on('error', reject)
    })
    return hash
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
    if(signal?.aborted) return reject(abortError())
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    function onAbort(){ clearTimeout(t); reject(abortError()) }
    signal?.addEventListener('abort', onAbort, { once: true })
})

/**
 * One attempt at one file. Resolves once `<path>.part` holds the whole file and matches the hash.
 *
 * @param {Asset} asset
 * @param {object} io
 * @param {function(number): void} io.setReceived The bytes of this file received so far.
 */
function attempt(asset, { open, signal, setReceived }){
    const part = `${asset.path}.part`
    return (async () => {
        await fsp.mkdir(path.dirname(asset.path), { recursive: true })
        let start = await sizeOf(part)
        if(asset.size > 0 && start >= asset.size) start = 0  // a complete-looking .part that failed before: start over
        let hash = asset.hash ? (start > 0 ? await hashExisting(part, asset.algo) : crypto.createHash(asset.algo)) : null
        setReceived(start)
        if(signal.aborted) throw abortError()

        await new Promise((resolve, reject) => {
            let settled = false
            let out = null
            const stream = open(asset.url, { start })
            const finish = err => {
                if(settled) return
                settled = true
                signal.removeEventListener('abort', onAbort)
                if(err){
                    stream.destroy?.()
                    if(out) out.destroy()
                    reject(err)
                } else {
                    resolve()
                }
            }
            const onAbort = () => finish(abortError())
            signal.addEventListener('abort', onAbort, { once: true })

            stream.once('response', res => {
                let flags = 'w'
                if(start > 0 && res.statusCode === 206){
                    flags = 'a'
                } else if(start > 0){
                    // The server ignored the range and sends everything.
                    start = 0
                    if(asset.hash) hash = crypto.createHash(asset.algo)
                    setReceived(0)
                }
                out = fs.createWriteStream(part, { flags })
                out.on('error', finish)
                out.on('finish', () => finish())
                let received = start
                stream.on('data', chunk => {
                    if(settled) return
                    hash?.update(chunk)
                    received += chunk.length
                    setReceived(received)
                    if(!out.write(chunk)){
                        stream.pause()
                        out.once('drain', () => stream.resume())
                    }
                })
                stream.on('end', () => { if(!settled) out.end() })
            })
            stream.on('error', finish)
        })

        if(hash != null){
            const got = hash.digest('hex')
            if(got !== String(asset.hash).trim().toLowerCase()){
                await fsp.rm(part, { force: true })
                setReceived(0)
                const err = new DownloadError(`${asset.id} arrived damaged (its checksum doesn't match).`, { asset })
                err.hashMismatch = true
                throw err
            }
        } else if(asset.size > 0){
            const size = await sizeOf(part)
            if(size !== asset.size){
                await fsp.rm(part, { force: true })
                setReceived(0)
                const err = new DownloadError(`${asset.id} arrived incomplete (${size} of ${asset.size} bytes).`, { asset })
                err.hashMismatch = true
                throw err
            }
        }
        await fsp.rename(part, asset.path)
    })()
}

/**
 * Download every asset.
 *
 * @param {Array<{id: string, url: string, path: string, size: number, hash?: string, algo?: string}>} assets
 * @param {object} [opts]
 * @param {AbortSignal} [opts.signal] Cancels everything; `.part` files stay for the next try.
 * @param {number} [opts.concurrency=8]
 * @param {number} [opts.retries=4] Extra attempts per file.
 * @param {function(object): void} [opts.onProgress] `{ received, total, files, filesDone, rate, eta }`,
 *   at most ten times a second and once more at the end. `eta` is in seconds, null until known.
 * @param {function(object): (void|Promise<void>)} [opts.onFile] Called for each finished asset.
 * @param {function} [opts.open] Transport, for tests: `(url, { start }) => readable` that emits
 *   'response' with `{ statusCode }`.
 * @param {function(number): number} [opts.backoff] Delay before retry n (1-based), in ms.
 */
async function downloadAll(assets, opts = {}){
    const {
        signal: outer,
        concurrency = 8,
        retries = 4,
        onProgress,
        onFile,
        open = defaultOpen,
        backoff = n => Math.min(8000, 750 * 2 ** (n - 1))
    } = opts
    const total = assets.reduce((t, a) => t + (a.size > 0 ? a.size : 0), 0)
    const controller = new AbortController()
    const onOuterAbort = () => controller.abort()
    if(outer?.aborted) throw abortError()
    outer?.addEventListener('abort', onOuterAbort, { once: true })
    const signal = controller.signal

    const meter = createRateMeter()
    let received = 0
    let filesDone = 0
    let lastEmit = 0
    const started = Date.now()

    function emit(force){
        if(onProgress == null) return
        const now = Date.now()
        if(!force && now - lastEmit < 100) return
        lastEmit = now
        const rate = meter.rate(now)
        const left = Math.max(0, total - received)
        const eta = rate > 0 && now - started > 1500 ? left / rate : null
        onProgress({ received: Math.min(received, total), total, files: assets.length, filesDone, rate, eta })
    }

    const queue = assets.slice()
    let failure = null

    async function worker(){
        while(queue.length > 0 && failure == null && !signal.aborted){
            const asset = queue.shift()
            let mine = 0
            const setReceived = n => {
                const delta = n - mine
                mine = n
                received += delta
                if(delta > 0) meter.add(delta)
                emit(false)
            }
            for(let n = 0; ; n++){
                try {
                    await attempt(asset, { open, signal, setReceived })
                    break
                } catch(err) {
                    if(isAbort(err) || signal.aborted) throw err.name === 'AbortError' ? err : abortError()
                    if(n < retries && isRetryable(err)){
                        await sleep(backoff(n + 1), signal)
                        continue
                    }
                    throw err instanceof DownloadError ? err : new DownloadError(describe(err, asset), { asset, cause: err, status: statusOf(err) })
                }
            }
            // Count the file by its declared size, so the total adds up even when a server sent a
            // different number of bytes than the index says.
            if(asset.size > 0 && mine !== asset.size) setReceived(asset.size)
            filesDone++
            emit(false)
            if(onFile) await onFile(asset)
        }
    }

    try {
        const workers = Array.from({ length: Math.max(1, Math.min(concurrency, assets.length)) }, () => worker().catch(err => {
            if(failure == null) failure = err
            controller.abort()
        }))
        await Promise.all(workers)
        if(failure != null){
            throw outer?.aborted ? abortError() : failure
        }
        if(signal.aborted) throw abortError()
        emit(true)
        return { received, total, files: assets.length }
    } finally {
        outer?.removeEventListener('abort', onOuterAbort)
    }
}

/** A sentence for the player about why a file could not be downloaded. */
function describe(err, asset){
    const status = statusOf(err)
    const name = asset?.id ?? 'A file'
    if(status === 404) return `${name} is missing on the server (HTTP 404).`
    if(status != null) return `The server refused ${name} (HTTP ${status}).`
    if(err?.code === 'ENOTFOUND' || err?.code === 'EAI_AGAIN') return `Couldn't reach the download server for ${name}. Check your connection.`
    if(err?.name === 'TimeoutError' || err?.code === 'ETIMEDOUT') return `Downloading ${name} timed out.`
    if(err?.code === 'ENOSPC') return 'Your disk is full.'
    if(err?.code === 'EACCES' || err?.code === 'EPERM') return `The launcher isn't allowed to write ${asset?.path ?? 'a game file'}.`
    return `Couldn't download ${name}${err?.message ? `: ${err.message}` : '.'}`
}

module.exports = { downloadAll, createRateMeter, isRetryable, isAbort, DownloadError, describe }
