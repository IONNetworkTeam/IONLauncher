/**
 * Keeps the game's output of each session in a file, so a player can send it and a crash can be
 * explained. Helios only printed it to the DevTools console, where it was gone with the next start.
 *
 * Layout: `<launcher>/logs/game/<release id>/<yyyy-mm-dd_hh-mm-ss>.log`, with a `.json` beside it
 * holding the session's outcome (start, end, exit code). The newest KEEP sessions per release stay.
 *
 * No Electron dependencies.
 *
 * @module launch/gamelog
 */

const fs   = require('fs')
const fsp  = require('fs/promises')
const path = require('path')

const KEEP = 15
const TAIL_LINES = 400

function pad(n){
    return String(n).padStart(2, '0')
}

function stampOf(date){
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`
}

/** A release id as a folder name (ids look like `ion-1.21.1`, but never trust an index). */
function safeName(id){
    return String(id).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'release'
}

function releaseDir(root, serverId){
    return path.join(root, safeName(serverId))
}

/**
 * Start a session log.
 *
 * @param {object} opts
 * @param {string} opts.root `<launcher>/logs/game`.
 * @param {string} opts.serverId
 * @param {Object<string, string>} [opts.header] Lines written first ("Launcher: 2.3.0").
 * @param {Date} [opts.now]
 */
function createGameLog({ root, serverId, header = {}, now = new Date() }){
    const dir = releaseDir(root, serverId)
    fs.mkdirSync(dir, { recursive: true })
    let stamp = stampOf(now)
    let file = path.join(dir, `${stamp}.log`)
    for(let i = 2; fs.existsSync(file); i++){
        // Two launches in the same second (a quick crash and retry).
        stamp = `${stampOf(now)}-${i}`
        file = path.join(dir, `${stamp}.log`)
    }
    const meta = path.join(dir, `${stamp}.json`)
    const out = fs.createWriteStream(file, { flags: 'a' })
    out.on('error', () => {})  // a full disk must never take the game down with it
    const startedAt = now.getTime()
    const tail = []
    const partial = { out: '', err: '' }

    const lines = Object.entries(header).map(([k, v]) => `${k}: ${v}`)
    out.write(`${lines.join('\n')}\n${'-'.repeat(60)}\n`)
    fs.writeFileSync(meta, JSON.stringify({ serverId, startedAt, endedAt: null, code: null, signal: null }))

    function pushLine(line){
        tail.push(line)
        if(tail.length > TAIL_LINES) tail.shift()
    }

    /** @param {'out'|'err'} stream */
    function write(stream, chunk){
        const text = partial[stream] + String(chunk)
        const parts = text.split(/\r?\n/)
        partial[stream] = parts.pop()
        for(const line of parts){
            pushLine(line)
            out.write(stream === 'err' ? `[stderr] ${line}\n` : `${line}\n`)
        }
    }

    /** A line from the launcher itself. */
    function note(text){
        const line = `[launcher] ${text}`
        pushLine(line)
        out.write(`${line}\n`)
    }

    let closed = null
    function close({ code = null, signal = null, forced = false, end = new Date() } = {}){
        if(closed) return closed
        for(const s of ['out', 'err']){
            if(partial[s]) write(s, '\n')
        }
        const secs = Math.round((end.getTime() - startedAt) / 1000)
        out.write(`${'-'.repeat(60)}\n${forced ? 'Force closed' : `Exited ${signal ? `by signal ${signal}` : `with code ${code}`}`} after ${secs}s\n`)
        closed = new Promise(resolve => out.end(resolve)).then(async () => {
            await fsp.writeFile(meta, JSON.stringify({ serverId, startedAt, endedAt: end.getTime(), code, signal, forced })).catch(() => {})
            await prune(root, serverId).catch(() => {})
        })
        return closed
    }

    return {
        file,
        startedAt,
        write,
        note,
        close,
        /** The last lines seen, oldest first. */
        tail: (n = TAIL_LINES) => tail.slice(-n)
    }
}

/**
 * The sessions kept for a release, newest first.
 *
 * @returns {Promise<Array<{ file: string, startedAt: number, endedAt: number|null, code: number|null, signal: string|null, forced: boolean, size: number }>>}
 */
async function listSessions(root, serverId){
    const dir = releaseDir(root, serverId)
    let names
    try {
        names = await fsp.readdir(dir)
    } catch {
        return []
    }
    const sessions = []
    for(const name of names.filter(n => n.endsWith('.log'))){
        const file = path.join(dir, name)
        let meta = {}
        try {
            meta = JSON.parse(await fsp.readFile(file.replace(/\.log$/, '.json'), 'utf8'))
        } catch {
            // A log without its outcome (the launcher was killed mid-session).
        }
        let st
        try {
            st = await fsp.stat(file)
        } catch {
            continue
        }
        sessions.push({
            file,
            startedAt: meta.startedAt ?? st.birthtimeMs ?? st.mtimeMs,
            endedAt: meta.endedAt ?? null,
            code: meta.code ?? null,
            signal: meta.signal ?? null,
            forced: meta.forced === true,
            size: st.size
        })
    }
    return sessions.sort((a, b) => b.startedAt - a.startedAt)
}

/** Delete all but the newest `keep` sessions of a release. */
async function prune(root, serverId, keep = KEEP){
    const sessions = await listSessions(root, serverId)
    for(const s of sessions.slice(keep)){
        await fsp.rm(s.file, { force: true })
        await fsp.rm(s.file.replace(/\.log$/, '.json'), { force: true })
    }
}

/** Whether a finished session ended badly. */
function sessionFailed(s){
    if(s.endedAt == null || s.forced) return false
    return s.signal != null ? s.signal !== 'SIGTERM' : s.code !== 0
}

/**
 * Upload a log to mclo.gs, the paste site Minecraft communities use, and return its link.
 * Only ever called on the player's click. mclo.gs takes up to 25 000 lines, so the start of a
 * longer log is cut.
 *
 * @param {string} content
 * @param {function} [post] For tests: `(url, form) => Promise<object>`.
 */
async function uploadLog(content, post){
    const lines = content.split('\n')
    const text = lines.length > 25000 ? lines.slice(-25000).join('\n') : content
    const send = post ?? (async (url, form) => {
        const got = require('got')
        return got.post(url, { form, timeout: { request: 30000 }, retry: { limit: 1 } }).json()
    })
    const res = await send('https://api.mclo.gs/1/log', { content: text })
    if(res?.success !== true || typeof res.url !== 'string') throw new Error(res?.error || 'mclo.gs refused the log.')
    return res.url
}

module.exports = { createGameLog, listSessions, prune, sessionFailed, uploadLog, safeName, KEEP }
