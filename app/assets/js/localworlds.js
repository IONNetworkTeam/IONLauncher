/**
 * The singleplayer worlds on this computer: the `saves` of the launcher's instances and of a
 * Minecraft outside it (externalmc.js). The build area lists them so a player can copy one to the
 * build server (docs/website-integration.md).
 *
 * A world is named to the website by an opaque key, never by its path. Reading is all this does:
 * nothing here writes into a save.
 *
 * No Electron dependencies, so it can be tested on its own.
 */

const crypto = require('crypto')
const fs     = require('fs-extra')
const path   = require('path')
const zlib   = require('zlib')

/** A level.dat past this is not read: a real one is a few hundred kilobytes at most. */
const MAX_LEVEL_BYTES = 16 * 1024 * 1024
/** Minecraft writes this while the world is open; it is never part of a copy. */
const SKIPPED_FILES = new Set(['session.lock'])
/** A save with more files than this is not measured or packed: it is not a world a player made by playing. */
const MAX_FILES = 200000

/* NBT */

class NbtError extends Error {}

/**
 * Read an uncompressed, big-endian NBT document (Java Edition) into plain values. Longs become
 * BigInt, arrays typed arrays, compounds objects, lists arrays.
 *
 * @param {Buffer} buf
 * @returns {Object} The root compound.
 */
function readNbt(buf){
    let p = 0
    const need = n => { if(p + n > buf.length) throw new NbtError('truncated') }
    const str = () => {
        need(2)
        const len = buf.readUInt16BE(p); p += 2
        need(len)
        const s = buf.toString('utf8', p, p + len); p += len
        return s
    }
    const count = (size) => {
        need(4)
        const n = buf.readInt32BE(p); p += 4
        if(n < 0 || n * size > buf.length - p) throw new NbtError('bad length')
        return n
    }
    const value = (type, depth) => {
        if(depth > 64) throw new NbtError('too deep')
        switch(type){
            case 1: need(1); return buf.readInt8(p++)
            case 2: need(2); p += 2; return buf.readInt16BE(p - 2)
            case 3: need(4); p += 4; return buf.readInt32BE(p - 4)
            case 4: need(8); p += 8; return buf.readBigInt64BE(p - 8)
            case 5: need(4); p += 4; return buf.readFloatBE(p - 4)
            case 6: need(8); p += 8; return buf.readDoubleBE(p - 8)
            case 7: { const n = count(1); p += n; return buf.subarray(p - n, p) }
            case 8: return str()
            case 9: {
                need(1)
                const of = buf.readUInt8(p++)
                const n = count(of === 0 ? 0 : 1)
                const list = []
                for(let i = 0; i < n; i++) list.push(value(of, depth + 1))
                return list
            }
            case 10: {
                const out = {}
                for(;;){
                    need(1)
                    const t = buf.readUInt8(p++)
                    if(t === 0) return out
                    const name = str()
                    out[name] = value(t, depth + 1)
                }
            }
            case 11: { const n = count(4); const a = new Int32Array(n); for(let i = 0; i < n; i++, p += 4) a[i] = buf.readInt32BE(p); return a }
            case 12: { const n = count(8); const a = new BigInt64Array(n); for(let i = 0; i < n; i++, p += 8) a[i] = buf.readBigInt64BE(p); return a }
            default: throw new NbtError(`unknown tag ${type}`)
        }
    }
    need(1)
    if(buf.readUInt8(p++) !== 10) throw new NbtError('no root compound')
    str()
    return value(10, 0)
}

/* level.dat */

const GAME_TYPES = ['survival', 'creative', 'adventure', 'spectator']

/**
 * What a level.dat says about its world.
 *
 * @param {Buffer} file The file as it is on disk (gzip).
 * @returns {{name: ?string, lastPlayed: ?number, mcVersion: ?string, dataVersion: ?number, gameType: ?string, hardcore: boolean}|null}
 *          null when it is not a level.dat.
 */
function readLevel(file){
    let data
    try {
        const raw = file[0] === 0x1f && file[1] === 0x8b ? zlib.gunzipSync(file, { maxOutputLength: MAX_LEVEL_BYTES * 4 }) : file
        data = readNbt(raw).Data
    } catch {
        return null
    }
    if(data == null || typeof data !== 'object') return null
    const lastPlayed = typeof data.LastPlayed === 'bigint' ? Number(data.LastPlayed) : null
    return {
        name: typeof data.LevelName === 'string' && data.LevelName.trim() ? data.LevelName : null,
        lastPlayed: lastPlayed != null && lastPlayed > 0 ? lastPlayed : null,
        // Written since 1.9; a world without it was last played on 1.8 or older.
        mcVersion: typeof data.Version?.Name === 'string' ? data.Version.Name : null,
        dataVersion: Number.isInteger(data.DataVersion) ? data.DataVersion : null,
        gameType: GAME_TYPES[data.GameType] ?? null,
        hardcore: data.hardcore === 1
    }
}

/* Worlds */

/** The key a world goes by outside the launcher: says nothing about where it is. */
function worldKey(dir){
    return crypto.createHash('sha256').update(path.resolve(dir)).digest('hex').slice(0, 24)
}

/**
 * The files of a save, relative to it with forward slashes, in a stable order.
 *
 * @param {string} dir The save's folder.
 * @returns {Promise<{rel: string, abs: string, size: number}[]>}
 */
async function worldFiles(dir){
    const out = []
    const walk = async (abs, rel) => {
        const entries = await fs.readdir(abs, { withFileTypes: true })
        entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        for(const e of entries){
            const childAbs = path.join(abs, e.name)
            const childRel = rel ? `${rel}/${e.name}` : e.name
            if(e.isDirectory()){
                await walk(childAbs, childRel)
            } else if(e.isFile() && !SKIPPED_FILES.has(e.name)){
                // Links are left out: a save must not be able to point a copy at files outside itself.
                const { size } = await fs.stat(childAbs)
                out.push({ rel: childRel, abs: childAbs, size })
                if(out.length > MAX_FILES) throw new Error('too many files')
            }
        }
    }
    await walk(dir, '')
    return out
}

/**
 * One save, or null when the folder is not a world.
 *
 * @param {{id: string, label: string}} source Where it was found.
 * @param {string} dir The save's folder.
 */
async function readWorld(source, dir){
    let levelFile, levelStat
    try {
        levelStat = await fs.stat(path.join(dir, 'level.dat'))
        if(!levelStat.isFile() || levelStat.size > MAX_LEVEL_BYTES) return null
        levelFile = await fs.readFile(path.join(dir, 'level.dat'))
    } catch {
        return null
    }
    const level = readLevel(levelFile)
    if(!level) return null
    const folder = path.basename(dir)
    return {
        key: worldKey(dir),
        dir,
        folder,
        source: source.id,
        sourceLabel: source.label,
        name: level.name ?? folder,
        lastPlayed: level.lastPlayed ?? Math.round(levelStat.mtimeMs),
        mcVersion: level.mcVersion,
        dataVersion: level.dataVersion,
        gameType: level.gameType,
        hardcore: level.hardcore,
        hasIcon: await fs.pathExists(path.join(dir, 'icon.png'))
    }
}

/**
 * Every world in the `saves` of the given game folders, last played first.
 *
 * @param {{id: string, label: string, dir: string}[]} sources Game folders (an instance, a .minecraft).
 * @returns {Promise<Object[]>}
 */
async function listWorlds(sources){
    const worlds = []
    const seen = new Set()
    for(const source of sources){
        const saves = path.join(source.dir, 'saves')
        let entries
        try {
            entries = await fs.readdir(saves, { withFileTypes: true })
        } catch {
            continue
        }
        for(const e of entries){
            if(!e.isDirectory()) continue
            const dir = path.join(saves, e.name)
            // Two sources can be the same folder (an instance paired with itself): list it once.
            const real = await fs.realpath(dir).catch(() => dir)
            if(seen.has(real)) continue
            seen.add(real)
            const world = await readWorld(source, dir)
            if(world) worlds.push(world)
        }
    }
    return worlds.sort((a, b) => b.lastPlayed - a.lastPlayed)
}

/** How many bytes a copy of the save holds. */
async function worldSize(dir){
    const files = await worldFiles(dir)
    return files.reduce((sum, f) => sum + f.size, 0)
}

module.exports = { readNbt, readLevel, worldKey, worldFiles, readWorld, listWorlds, worldSize, NbtError, MAX_FILES }
