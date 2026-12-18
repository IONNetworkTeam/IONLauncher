/**
 * Watches an instance's content folders (mods/, mods/<mcVersion>/, resourcepacks/, shaderpacks/)
 * so the launcher shows files added, removed or renamed outside it without F5 or a reopen.
 *
 * Uses the OS's own change notifications (fs.watch: inotify, FSEvents, ReadDirectoryChangesW),
 * never polling, one non-recursive watcher per folder plus one on the instance folder to see
 * content folders appear or vanish. Bursts (a download writing a jar, a folder of packs copied in)
 * are folded into one notification per quiet period. Watchers exist only while someone is
 * subscribed: the settings Mods tab or the mod browser.
 *
 * No Electron dependencies.
 */

const fs            = require('fs')
const path          = require('path')

const DIRS = { mod: 'mods', resourcepack: 'resourcepacks', shader: 'shaderpacks' }
const KIND_OF_DIR = Object.fromEntries(Object.entries(DIRS).map(([k, d]) => [d, k]))
const ALL_KINDS = Object.keys(DIRS)

/** Watches one instance folder for as long as it has listeners. */
class InstanceWatch {

    constructor(instanceDir, mcVersion, { quietMs = 250, maxWaitMs = 1500, watch = fs.watch } = {}){
        this.instanceDir = instanceDir
        this.mcVersion = mcVersion
        this.quietMs = quietMs
        this.maxWaitMs = maxWaitMs
        this.watchFn = watch
        this.listeners = new Set()
        this.watchers = new Map() // folder path -> FSWatcher
        this.pending = new Set()
        this.quietTimer = null
        this.maxTimer = null
        this.closed = false
    }

    /** The folders watched for each kind. */
    folders(){
        const mods = path.join(this.instanceDir, DIRS.mod)
        return [
            [this.instanceDir, null],
            [mods, 'mod'],
            ...(this.mcVersion ? [[path.join(mods, this.mcVersion), 'mod']] : []),
            [path.join(this.instanceDir, DIRS.resourcepack), 'resourcepack'],
            [path.join(this.instanceDir, DIRS.shader), 'shader']
        ]
    }

    start(){
        for(const [dir, kind] of this.folders()) this.arm(dir, kind)
    }

    /** Watch a folder, if it exists; a missing one is armed when its parent reports it. */
    arm(dir, kind){
        if(this.closed || this.watchers.has(dir)) return
        let w
        try {
            w = this.watchFn(dir, { persistent: false }, (event, name) => this.onEvent(dir, kind, name))
        } catch {
            return // Not there (yet).
        }
        w.on('error', () => this.disarm(dir))
        this.watchers.set(dir, w)
    }

    disarm(dir){
        const w = this.watchers.get(dir)
        if(w == null) return
        this.watchers.delete(dir)
        try { w.close() } catch { /* Already gone. */ }
    }

    /** Re-arm a folder that may have been created, deleted or replaced. */
    rearm(dir, kind){
        this.disarm(dir)
        this.arm(dir, kind)
    }

    onEvent(dir, kind, name){
        if(this.closed) return
        if(kind == null){
            // The instance folder: a content folder came or went. A null name (some platforms)
            // could be any of them.
            const hit = name == null ? Object.keys(KIND_OF_DIR) : (KIND_OF_DIR[String(name)] ? [String(name)] : [])
            for(const d of hit){
                const k = KIND_OF_DIR[d]
                for(const [fd, fk] of this.folders()) if(fk === k) this.rearm(fd, fk)
                this.queue(k)
            }
            return
        }
        if(kind === 'mod' && this.mcVersion && dir === path.join(this.instanceDir, DIRS.mod) && (name == null || String(name) === this.mcVersion)){
            this.rearm(path.join(dir, this.mcVersion), 'mod')
        }
        this.queue(kind)
    }

    queue(kind){
        this.pending.add(kind)
        clearTimeout(this.quietTimer)
        this.quietTimer = setTimeout(() => this.flush(), this.quietMs)
        if(this.maxTimer == null) this.maxTimer = setTimeout(() => this.flush(), this.maxWaitMs)
    }

    flush(){
        clearTimeout(this.quietTimer)
        clearTimeout(this.maxTimer)
        this.quietTimer = this.maxTimer = null
        if(this.closed || this.pending.size === 0) return
        const kinds = new Set(this.pending)
        this.pending.clear()
        this.emit(kinds)
    }

    emit(kinds){
        for(const fn of [...this.listeners]){
            try {
                const r = fn(kinds)
                if(r && typeof r.catch === 'function') r.catch(() => {})
            } catch {
                // A listener's failure is its own.
            }
        }
    }

    close(){
        this.closed = true
        clearTimeout(this.quietTimer)
        clearTimeout(this.maxTimer)
        for(const dir of [...this.watchers.keys()]) this.disarm(dir)
        this.pending.clear()
    }
}

const active = new Map() // key -> InstanceWatch

/**
 * Be told when an instance's mods, resource packs or shader packs change on disk.
 *
 * @param {string} instanceDir
 * @param {string} mcVersion For the per-version mods folder (mods/<mcVersion>/).
 * @param {(kinds: Set<'mod'|'resourcepack'|'shader'>) => void} listener
 * @param {Object} [opts] quietMs, maxWaitMs, watch (for tests).
 * @returns {() => void} Unsubscribe; the folder's watchers close with its last listener.
 */
function subscribe(instanceDir, mcVersion, listener, opts){
    const key = `${path.resolve(instanceDir)}\u0000${mcVersion ?? ''}`
    let iw = active.get(key)
    if(iw == null){
        iw = new InstanceWatch(instanceDir, mcVersion, opts)
        active.set(key, iw)
        iw.start()
    }
    iw.listeners.add(listener)
    let done = false
    return () => {
        if(done) return
        done = true
        iw.listeners.delete(listener)
        if(iw.listeners.size === 0){
            iw.close()
            if(active.get(key) === iw) active.delete(key)
        }
    }
}

/**
 * Tell every listener that everything may have changed, and re-arm the watchers: for when the
 * window comes back into focus, in case a change was missed (network drives notify unreliably).
 */
function poke(){
    for(const iw of active.values()){
        for(const [dir, kind] of iw.folders()) if(!iw.watchers.has(dir)) iw.arm(dir, kind)
        for(const k of ALL_KINDS) iw.queue(k)
    }
}

/** How many instance folders are watched (for tests). */
function watchedCount(){
    return active.size
}

module.exports = { subscribe, poke, watchedCount, DIRS }
