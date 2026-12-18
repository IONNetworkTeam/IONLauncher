'use strict'
/**
 * The development feedback tool's store: comments pinned to elements of the launcher window
 * (scripts/devfeedback.js draws them; scripts/devfeedback.mjs is the developer's end).
 *
 * Off unless ION_DEV_FEEDBACK is set (1 / true / on). Everything is local: one JSON file and the
 * screenshots beside it, in `.devfeedback/` at the repository root, or ION_DEV_FEEDBACK_DIR.
 * A packaged build (inside app.asar) cannot write there and uses ~/.ionlauncher-devfeedback.
 */
const fs = require('fs')
const os = require('os')
const path = require('path')

const OFF = ['', '0', 'false', 'off', 'no']

function enabled(env = process.env){
    return !OFF.includes(String(env.ION_DEV_FEEDBACK ?? '').trim().toLowerCase())
}

function dir(env = process.env){
    if(env.ION_DEV_FEEDBACK_DIR) return path.resolve(env.ION_DEV_FEEDBACK_DIR)
    const root = path.join(__dirname, '..', '..', '..')
    return /\.asar([\\/]|$)/.test(root) ? path.join(os.homedir(), '.ionlauncher-devfeedback') : path.join(root, '.devfeedback')
}

function file(base = dir()){
    return path.join(base, 'comments.json')
}

function load(base = dir()){
    try {
        const data = JSON.parse(fs.readFileSync(file(base), 'utf8'))
        if(Array.isArray(data?.comments)) return { nextId: Number(data.nextId) || 1, comments: data.comments }
    } catch {
        // No file yet, or half written: start empty.
    }
    return { nextId: 1, comments: [] }
}

function save(data, base = dir()){
    fs.mkdirSync(base, { recursive: true })
    const target = file(base)
    const tmp = `${target}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2))
    fs.renameSync(tmp, target)
}

/** Adds a comment and answers it with its id. `shot`, a PNG buffer, is saved as shots/<id>.png. */
function create(entry, shot = null, base = dir()){
    const data = load(base)
    const now = new Date().toISOString()
    const comment = {
        id: data.nextId,
        view: entry.view ?? null,
        body: String(entry.body ?? ''),
        targets: Array.isArray(entry.targets) ? entry.targets : [],
        context: entry.context ?? null,
        screenshot: null,
        status: 'open',
        resolution: null,
        replies: [],
        createdAt: now,
        updatedAt: now
    }
    if(shot){
        fs.mkdirSync(path.join(base, 'shots'), { recursive: true })
        comment.screenshot = `shots/${comment.id}.png`
        fs.writeFileSync(path.join(base, comment.screenshot), shot)
    }
    data.nextId++
    data.comments.push(comment)
    save(data, base)
    return comment
}

/** Changes one comment with `change(comment)`; answers it, or null when there is no such id. */
function update(id, change, base = dir()){
    const data = load(base)
    const comment = data.comments.find(c => c.id === Number(id))
    if(!comment) return null
    change(comment)
    comment.updatedAt = new Date().toISOString()
    save(data, base)
    return comment
}

function reply(id, body, { name = 'You', dev = false } = {}, base = dir()){
    return update(id, c => c.replies.push({ name, body: String(body), at: new Date().toISOString(), dev }), base)
}

const STATUSES = ['open', 'done', 'wontfix']

function setStatus(id, status, resolution = null, base = dir()){
    if(!STATUSES.includes(status)) throw new Error(`Unknown status ${status}`)
    return update(id, c => {
        c.status = status
        c.resolution = status === 'open' ? null : (resolution || c.resolution || null)
    }, base)
}

function remove(id, base = dir()){
    const data = load(base)
    const comment = data.comments.find(c => c.id === Number(id))
    if(!comment) return false
    data.comments = data.comments.filter(c => c !== comment)
    save(data, base)
    if(comment.screenshot) fs.rmSync(path.join(base, comment.screenshot), { force: true })
    return true
}

module.exports = { enabled, dir, file, load, create, update, reply, setStatus, remove, STATUSES }
