/**
 * Worlds as zips, both ways, without ever holding one in memory.
 *
 * - `packWorld` writes a save as a zip of stored entries (region files are compressed already),
 *   for the build area's upload (worldshare.js). Zip64 only where the sizes need it.
 * - `extractWorld` unpacks a world the build server exported into a `saves` folder. The zip comes
 *   from the network, so nothing in it is trusted: no entry leaves the target folder, links are
 *   left out, sizes are capped and checked while unpacking, and a half-unpacked world is never
 *   left behind under the final name.
 *
 * No Electron dependencies, so it can be tested on its own.
 */

const fs       = require('fs')
const fsp      = require('fs/promises')
const path     = require('path')
const zlib     = require('zlib')
const { Transform } = require('stream')
const { pipeline }  = require('stream/promises')

class ZipError extends Error {
    /** @param {'bad_zip'|'too_large'|'aborted'} code */
    constructor(code, message){
        super(message || code)
        this.code = code
    }
}

const U32 = 0xFFFFFFFF
const U16 = 0xFFFF
const CHUNK = 1024 * 1024
/** The central directory is read in one piece; past this it is not a world. */
const MAX_DIRECTORY_BYTES = 64 * 1024 * 1024
const DEFAULT_MAX_ENTRIES = 200000
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024 * 1024

/* CRC-32: zlib's own where Node has it (22.2+), a table otherwise. */
let table = null
function crc32(buf, crc = 0){
    if(typeof zlib.crc32 === 'function') return zlib.crc32(buf, crc)
    if(table == null){
        table = new Uint32Array(256)
        for(let n = 0; n < 256; n++){
            let c = n
            for(let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1
            table[n] = c >>> 0
        }
    }
    let c = ~crc >>> 0
    for(let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xFF] ^ (c >>> 8)
    return ~c >>> 0
}

function dosTime(date){
    const d = date instanceof Date && !isNaN(date) && date.getFullYear() >= 1980 ? date : new Date(1980, 0, 1)
    return {
        time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
        date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
    }
}

function checkAbort(signal){
    if(signal?.aborted) throw new ZipError('aborted')
}

/* Packing */

function localHeader(entry){
    const zip64 = entry.zip64
    const extra = zip64 ? Buffer.alloc(20) : Buffer.alloc(0)
    if(zip64){
        extra.writeUInt16LE(0x0001, 0)
        extra.writeUInt16LE(16, 2)
        extra.writeBigUInt64LE(BigInt(entry.size), 4)
        extra.writeBigUInt64LE(BigInt(entry.size), 12)
    }
    const head = Buffer.alloc(30)
    head.writeUInt32LE(0x04034b50, 0)
    head.writeUInt16LE(zip64 ? 45 : 20, 4)
    head.writeUInt16LE(0x0800, 6)            // names are UTF-8
    head.writeUInt16LE(0, 8)                 // stored
    head.writeUInt16LE(entry.time, 10)
    head.writeUInt16LE(entry.date, 12)
    head.writeUInt32LE(entry.crc, 14)
    head.writeUInt32LE(zip64 ? U32 : entry.size, 18)
    head.writeUInt32LE(zip64 ? U32 : entry.size, 22)
    head.writeUInt16LE(entry.nameBytes.length, 26)
    head.writeUInt16LE(extra.length, 28)
    return Buffer.concat([head, entry.nameBytes, extra])
}

function centralHeader(entry, force){
    const bigSize = force || entry.size >= U32
    const bigOffset = force || entry.offset >= U32
    const fields = []
    if(bigSize) fields.push(BigInt(entry.size), BigInt(entry.size))
    if(bigOffset) fields.push(BigInt(entry.offset))
    const extra = Buffer.alloc(fields.length ? 4 + fields.length * 8 : 0)
    if(fields.length){
        extra.writeUInt16LE(0x0001, 0)
        extra.writeUInt16LE(fields.length * 8, 2)
        fields.forEach((v, i) => extra.writeBigUInt64LE(v, 4 + i * 8))
    }
    const head = Buffer.alloc(46)
    head.writeUInt32LE(0x02014b50, 0)
    head.writeUInt16LE(45, 4)
    head.writeUInt16LE(fields.length ? 45 : 20, 6)
    head.writeUInt16LE(0x0800, 8)
    head.writeUInt16LE(0, 10)
    head.writeUInt16LE(entry.time, 12)
    head.writeUInt16LE(entry.date, 14)
    head.writeUInt32LE(entry.crc, 16)
    head.writeUInt32LE(bigSize ? U32 : entry.size, 20)
    head.writeUInt32LE(bigSize ? U32 : entry.size, 24)
    head.writeUInt16LE(entry.nameBytes.length, 28)
    head.writeUInt16LE(extra.length, 30)
    head.writeUInt32LE(bigOffset ? U32 : entry.offset, 42)
    return Buffer.concat([head, entry.nameBytes, extra])
}

/**
 * Write the files as one zip of stored entries.
 *
 * @param {{rel: string, abs: string, size: number}[]} files `rel` with forward slashes (localworlds.js).
 * @param {string} outFile Where the zip goes. Deleted again when packing fails.
 * @param {Object} [opts]
 * @param {(done: number, total: number) => void} [opts.onProgress] Bytes of the save read so far.
 * @param {AbortSignal} [opts.signal]
 * @param {boolean} [opts.forceZip64] Write zip64 records whatever the sizes (for tests).
 * @returns {Promise<{size: number, entries: number}>} The zip's size in bytes.
 */
async function packWorld(files, outFile, { onProgress, signal, forceZip64 = false } = {}){
    const total = files.reduce((n, f) => n + f.size, 0)
    const out = await fsp.open(outFile, 'w')
    let position = 0
    let done = 0
    const entries = []
    const buf = Buffer.allocUnsafe(CHUNK)
    try {
        for(const file of files){
            checkAbort(signal)
            const src = await fsp.open(file.abs, 'r')
            try {
                const stat = await src.stat()
                const entry = {
                    nameBytes: Buffer.from(file.rel, 'utf8'),
                    ...dosTime(stat.mtime),
                    offset: position,
                    zip64: forceZip64 || stat.size >= U32,
                    size: 0,
                    crc: 0
                }
                // The header is written once the bytes are through: only then are its CRC and size known.
                const headerLength = localHeader(entry).length
                let at = position + headerLength
                for(;;){
                    checkAbort(signal)
                    const { bytesRead } = await src.read(buf, 0, CHUNK, null)
                    if(bytesRead === 0) break
                    entry.crc = crc32(buf.subarray(0, bytesRead), entry.crc)
                    entry.size += bytesRead
                    await out.write(buf, 0, bytesRead, at)
                    at += bytesRead
                    done += bytesRead
                    onProgress?.(Math.min(done, total), total)
                }
                // A file that grew past 4 GB while it was read has no room for its size in the header.
                if(!entry.zip64 && entry.size >= U32) throw new ZipError('too_large')
                await out.write(localHeader(entry), 0, headerLength, position)
                position = at
                entries.push(entry)
            } finally {
                await src.close()
            }
        }

        const dirOffset = position
        for(const entry of entries){
            const head = centralHeader(entry, forceZip64)
            await out.write(head, 0, head.length, position)
            position += head.length
        }
        const dirSize = position - dirOffset
        const zip64 = forceZip64 || entries.length >= U16 || dirOffset >= U32 || dirSize >= U32
        if(zip64){
            const rec = Buffer.alloc(56 + 20)
            rec.writeUInt32LE(0x06064b50, 0)
            rec.writeBigUInt64LE(44n, 4)
            rec.writeUInt16LE(45, 12)
            rec.writeUInt16LE(45, 14)
            rec.writeBigUInt64LE(BigInt(entries.length), 24)
            rec.writeBigUInt64LE(BigInt(entries.length), 32)
            rec.writeBigUInt64LE(BigInt(dirSize), 40)
            rec.writeBigUInt64LE(BigInt(dirOffset), 48)
            rec.writeUInt32LE(0x07064b50, 56)
            rec.writeBigUInt64LE(BigInt(position), 64)
            rec.writeUInt32LE(1, 72)
            await out.write(rec, 0, rec.length, position)
            position += rec.length
        }
        const end = Buffer.alloc(22)
        end.writeUInt32LE(0x06054b50, 0)
        end.writeUInt16LE(Math.min(entries.length, U16), 8)
        end.writeUInt16LE(Math.min(entries.length, U16), 10)
        end.writeUInt32LE(zip64 ? U32 : dirSize, 12)
        end.writeUInt32LE(zip64 ? U32 : dirOffset, 16)
        await out.write(end, 0, end.length, position)
        position += end.length
        await out.close()
    } catch(err) {
        await out.close().catch(() => {})
        await fsp.rm(outFile, { force: true }).catch(() => {})
        throw err
    }
    return { size: position, entries: entries.length }
}

/* Reading */

const big = (buf, o) => {
    const v = buf.readBigUInt64LE(o)
    if(v > BigInt(Number.MAX_SAFE_INTEGER)) throw new ZipError('bad_zip', 'size out of range')
    return Number(v)
}

async function readAt(fh, start, length){
    const buf = Buffer.alloc(length)
    const { bytesRead } = await fh.read(buf, 0, length, start)
    if(bytesRead !== length) throw new ZipError('bad_zip', 'short read')
    return buf
}

/**
 * The entries of a zip, from its central directory (zip64 included).
 *
 * @param {import('fs/promises').FileHandle} fh
 * @param {number} size The file's size.
 * @param {number} [maxEntries]
 */
async function readEntries(fh, size, maxEntries = DEFAULT_MAX_ENTRIES){
    if(size < 22) throw new ZipError('bad_zip', 'too small')
    const tailStart = Math.max(0, size - (22 + U16))
    const tail = await readAt(fh, tailStart, size - tailStart)
    let eocd = -1
    for(let i = tail.length - 22; i >= 0; i--){
        if(tail.readUInt32LE(i) === 0x06054b50){ eocd = i; break }
    }
    if(eocd < 0) throw new ZipError('bad_zip', 'no end of central directory')
    let count = tail.readUInt16LE(eocd + 10)
    let dirSize = tail.readUInt32LE(eocd + 12)
    let dirOffset = tail.readUInt32LE(eocd + 16)
    const loc = eocd - 20
    if(loc >= 0 && tail.readUInt32LE(loc) === 0x07064b50){
        const at = big(tail, loc + 8)
        if(at + 56 > size) throw new ZipError('bad_zip', 'bad zip64 locator')
        const rec = await readAt(fh, at, 56)
        if(rec.readUInt32LE(0) !== 0x06064b50) throw new ZipError('bad_zip', 'bad zip64 record')
        count = big(rec, 32)
        dirSize = big(rec, 40)
        dirOffset = big(rec, 48)
    }
    if(count > maxEntries) throw new ZipError('too_large', 'too many entries')
    if(dirSize > MAX_DIRECTORY_BYTES || dirOffset + dirSize > size) throw new ZipError('bad_zip', 'bad central directory')
    const dir = await readAt(fh, dirOffset, dirSize)
    const entries = []
    let p = 0
    for(let n = 0; n < count; n++){
        if(p + 46 > dir.length || dir.readUInt32LE(p) !== 0x02014b50) throw new ZipError('bad_zip', 'bad central directory entry')
        const flags = dir.readUInt16LE(p + 8)
        const nameLen = dir.readUInt16LE(p + 28)
        const extraLen = dir.readUInt16LE(p + 30)
        const commentLen = dir.readUInt16LE(p + 32)
        if(p + 46 + nameLen + extraLen + commentLen > dir.length) throw new ZipError('bad_zip', 'bad central directory entry')
        const entry = {
            name: dir.toString('utf8', p + 46, p + 46 + nameLen),
            encrypted: (flags & 1) !== 0,
            method: dir.readUInt16LE(p + 10),
            crc32: dir.readUInt32LE(p + 16),
            compressedSize: dir.readUInt32LE(p + 20),
            size: dir.readUInt32LE(p + 24),
            headerOffset: dir.readUInt32LE(p + 42),
            // The upper half holds the Unix mode when the zip was made on one.
            mode: dir.readUInt32LE(p + 38) >>> 16
        }
        // Zip64: the fields that did not fit follow in this order.
        let e = p + 46 + nameLen
        const extraEnd = e + extraLen
        while(e + 4 <= extraEnd){
            const id = dir.readUInt16LE(e)
            const len = dir.readUInt16LE(e + 2)
            if(e + 4 + len > extraEnd) break
            if(id === 0x0001){
                let q = e + 4
                const take = () => { if(q + 8 > e + 4 + len) throw new ZipError('bad_zip', 'bad zip64 field'); q += 8; return big(dir, q - 8) }
                if(entry.size === U32) entry.size = take()
                if(entry.compressedSize === U32) entry.compressedSize = take()
                if(entry.headerOffset === U32) entry.headerOffset = take()
            }
            e += 4 + len
        }
        entries.push(entry)
        p += 46 + nameLen + extraLen + commentLen
    }
    return entries
}

/* Unpacking */

/**
 * An entry's name as path segments inside the target, or null when it must not be written:
 * absolute, climbing out, or made of characters a file system would read as something else.
 */
function safeSegments(name){
    if(typeof name !== 'string' || name.length === 0 || name.length > 1024) return null
    if(/[\\<>:"|?*\u0000-\u001f]/.test(name) || name.startsWith('/')) return null
    const parts = name.split('/')
    if(parts[parts.length - 1] === '') parts.pop()   // a folder's own entry
    if(parts.length === 0) return null
    for(const part of parts){
        if(part === '' || part === '.' || part === '..' || part.endsWith(' ') || part.endsWith('.')) return null
    }
    return parts
}

/** A name a player gave a world, as a folder name every system takes. */
function folderName(name){
    const clean = String(name ?? '').replace(/[\\/<>:"|?*\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim().replace(/^\.+|[. ]+$/g, '').slice(0, 60).trim()
    return clean || 'World'
}

/** `name`, or `name (2)`, `name (3)`… : the first that is not in `dir` yet. */
async function freeFolder(dir, name){
    for(let n = 1; n < 1000; n++){
        const candidate = n === 1 ? name : `${name} (${n})`
        try {
            await fsp.access(path.join(dir, candidate))
        } catch {
            return candidate
        }
    }
    throw new Error('no free folder name')
}

/** Counts and checks what flows through against what the directory promised. */
function verify(entry, onBytes){
    let size = 0
    let crc = 0
    return new Transform({
        transform(chunk, _enc, cb){
            size += chunk.length
            if(size > entry.size) return cb(new ZipError('bad_zip', 'entry larger than declared'))
            crc = crc32(chunk, crc)
            onBytes(chunk.length)
            cb(null, chunk)
        },
        flush(cb){
            if(size !== entry.size || (crc >>> 0) !== entry.crc32) return cb(new ZipError('bad_zip', 'entry does not match its checksum'))
            cb()
        }
    })
}

/**
 * Unpack a world zip into a new folder under `savesDir`. The world may sit at the zip's root or in
 * one folder inside it. Nothing appears under the final name until the whole world is there.
 *
 * @param {string} zipFile
 * @param {string} savesDir The `saves` folder; created when missing.
 * @param {string} name What the player calls the world.
 * @param {Object} [opts]
 * @param {(done: number, total: number) => void} [opts.onProgress]
 * @param {AbortSignal} [opts.signal]
 * @param {number} [opts.maxBytes] Unpacked size past which the zip is refused.
 * @param {number} [opts.maxEntries]
 * @returns {Promise<{folder: string, dir: string, files: number, bytes: number}>}
 */
async function extractWorld(zipFile, savesDir, name, { onProgress, signal, maxBytes = DEFAULT_MAX_BYTES, maxEntries = DEFAULT_MAX_ENTRIES } = {}){
    const fh = await fsp.open(zipFile, 'r')
    let work = null
    try {
        const { size: zipSize } = await fh.stat()
        const entries = await readEntries(fh, zipSize, maxEntries)

        // Where the world starts: the shallowest level.dat.
        let prefix = null
        for(const entry of entries){
            const parts = safeSegments(entry.name)
            if(!parts || parts[parts.length - 1] !== 'level.dat' || entry.name.endsWith('/')) continue
            if(prefix == null || parts.length - 1 < prefix.length) prefix = parts.slice(0, -1)
        }
        if(prefix == null) throw new ZipError('bad_zip', 'no level.dat')

        const todo = []
        let total = 0
        for(const entry of entries){
            if(entry.name.endsWith('/')) continue
            const parts = safeSegments(entry.name)
            // Outside the world's folder, or a link (mode 012xxxx): not part of the world.
            if(!parts || parts.length <= prefix.length || !prefix.every((seg, i) => parts[i] === seg)) continue
            if((entry.mode & 0o170000) === 0o120000) continue
            if(entry.encrypted || (entry.method !== 0 && entry.method !== 8)) throw new ZipError('bad_zip', 'unsupported entry')
            if(entry.method === 0 && entry.compressedSize !== entry.size) throw new ZipError('bad_zip', 'bad stored entry')
            total += entry.size
            if(total > maxBytes) throw new ZipError('too_large')
            todo.push({ entry, rel: parts.slice(prefix.length) })
        }

        await fsp.mkdir(savesDir, { recursive: true })
        // Beside `saves`, on the same disk: the game lists nothing from here, and the move at the end is one rename.
        work = await fsp.mkdtemp(path.join(path.dirname(savesDir), '.ion-world-'))
        let done = 0
        for(const { entry, rel } of todo){
            checkAbort(signal)
            const target = path.join(work, ...rel)
            if(!path.resolve(target).startsWith(path.resolve(work) + path.sep)) throw new ZipError('bad_zip', 'entry outside the world')
            await fsp.mkdir(path.dirname(target), { recursive: true })
            const head = await readAt(fh, entry.headerOffset, 30)
            if(head.readUInt32LE(0) !== 0x04034b50) throw new ZipError('bad_zip', 'bad local header')
            const start = entry.headerOffset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28)
            if(start + entry.compressedSize > zipSize) throw new ZipError('bad_zip', 'entry past the end')
            const check = verify(entry, n => { done += n; onProgress?.(done, total) })
            if(entry.compressedSize === 0){
                await pipeline([Buffer.alloc(0)], check, fs.createWriteStream(target, { flags: 'wx' }), { signal })
            } else {
                const source = fs.createReadStream(zipFile, { start, end: start + entry.compressedSize - 1 })
                const steps = entry.method === 8 ? [source, zlib.createInflateRaw(), check] : [source, check]
                await pipeline(...steps, fs.createWriteStream(target, { flags: 'wx' }), { signal })
            }
        }

        const folder = await freeFolder(savesDir, folderName(name))
        const dir = path.join(savesDir, folder)
        await fsp.rename(work, dir)
        work = null
        return { folder, dir, files: todo.length, bytes: total }
    } catch(err) {
        if(err?.name === 'AbortError' || signal?.aborted) throw new ZipError('aborted')
        if(err instanceof ZipError) throw err
        // What inflate or a clashing file name says about a zip is the zip's fault.
        if(err?.code === 'EEXIST' || /^Z_|ERR_ZLIB/.test(err?.code ?? '')) throw new ZipError('bad_zip', err.message)
        throw err
    } finally {
        await fh.close().catch(() => {})
        if(work) await fsp.rm(work, { recursive: true, force: true }).catch(() => {})
    }
}

module.exports = { packWorld, readEntries, extractWorld, safeSegments, folderName, freeFolder, crc32, ZipError, DEFAULT_MAX_BYTES }
