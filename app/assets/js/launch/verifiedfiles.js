/**
 * Remembers which game files were already checked, so a launch does not hash every asset, library
 * and mod again.
 *
 * Each entry stores a file's size, modification time and the hash it was verified against. As long
 * as all three still match, the file counts as valid without being read. A file that was replaced,
 * truncated or touched gets hashed again. A full repair (`force`) ignores the cache and re-hashes
 * everything.
 *
 * The cache is a JSON file in the launcher directory. A missing or broken one only means the next
 * check hashes everything once.
 *
 * No Electron dependencies, so it can be tested on its own.
 *
 * @module launch/verifiedfiles
 */

const crypto = require('crypto')
const fs     = require('fs')
const fsp    = require('fs/promises')
const path   = require('path')

const VERSION = 1

/** Hash a file as a stream. */
function hashFile(file, algo){
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash(algo)
        const input = fs.createReadStream(file)
        input.on('error', reject)
        input.on('data', chunk => hash.update(chunk))
        input.on('end', () => resolve(hash.digest('hex')))
    })
}

/**
 * @param {string} file Where the cache is kept.
 */
function createVerifiedFiles(file){
    /** @type {Map<string, [number, number, string, string]>} path → [size, mtimeMs, algo, hash] */
    let entries = new Map()
    let loaded = false
    let dirty = false
    let saving = null
    const stats = { cached: 0, hashed: 0 }

    function load(){
        if(loaded) return
        loaded = true
        try {
            const data = JSON.parse(fs.readFileSync(file, 'utf8'))
            if(data?.v === VERSION && data.files != null && typeof data.files === 'object'){
                entries = new Map(Object.entries(data.files))
            }
        } catch {
            // No cache yet, or a broken one: everything gets hashed once.
        }
    }

    function remember(p, st, algo, hash){
        entries.set(p, [st.size, st.mtimeMs, algo, String(hash).toLowerCase()])
        dirty = true
    }

    /**
     * Whether `p` exists and matches `hash`. The drop-in replacement for helios-core's
     * validateLocalFile.
     *
     * @param {string} p
     * @param {string} algo sha1, sha256 or md5.
     * @param {string|null|undefined} hash Without one, existing is enough.
     * @param {{ force?: boolean }} [opts] force: hash even when the cache says the file is fine.
     */
    async function check(p, algo, hash, opts = {}){
        load()
        let st
        try {
            st = await fsp.stat(p)
        } catch {
            entries.delete(p)
            return false
        }
        if(!st.isFile()) return false
        if(hash == null || hash === '') return true
        const want = String(hash).toLowerCase()
        const known = entries.get(p)
        if(!opts.force && known != null && known[0] === st.size && known[1] === st.mtimeMs && known[2] === algo && known[3] === want){
            stats.cached++
            return true
        }
        stats.hashed++
        let got
        try {
            got = await hashFile(p, algo)
        } catch {
            return false
        }
        if(got === want){
            remember(p, st, algo, want)
            return true
        }
        if(entries.delete(p)) dirty = true
        return false
    }

    /**
     * Record a file the launcher just wrote and verified itself (a finished download), so the next
     * check does not read it again.
     */
    async function record(p, algo, hash){
        if(hash == null || hash === '') return
        load()
        try {
            remember(p, await fsp.stat(p), algo, hash)
        } catch {
            // Gone already; the next check finds out.
        }
    }

    /** Forget a file, e.g. one that is about to be replaced. */
    function forget(p){
        load()
        if(entries.delete(p)) dirty = true
    }

    /** Write the cache if anything changed. Atomic, so a crash never leaves half a file. */
    async function save(){
        if(!dirty) return
        if(saving) return saving
        dirty = false
        const data = JSON.stringify({ v: VERSION, files: Object.fromEntries(entries) })
        const tmp = `${file}.${process.pid}.tmp`
        saving = (async () => {
            try {
                await fsp.mkdir(path.dirname(file), { recursive: true })
                await fsp.writeFile(tmp, data)
                await fsp.rename(tmp, file)
            } catch {
                dirty = true
                await fsp.rm(tmp, { force: true }).catch(() => {})
            } finally {
                saving = null
            }
        })()
        return saving
    }

    return {
        check,
        record,
        forget,
        save,
        /** How many checks the cache answered and how many needed hashing, since creation. */
        stats: () => ({ ...stats }),
        get size(){ load(); return entries.size }
    }
}

module.exports = { createVerifiedFiles, hashFile }
