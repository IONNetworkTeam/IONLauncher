/**
 * Tells which game folders a running Minecraft is using, so settings sync never writes into a
 * game that would overwrite the files again when it closes.
 *
 * - Linux: every Java process's working directory and `--gameDir` argument, from /proc.
 * - macOS and Windows: the `--gameDir` argument of running Java processes (the official launcher
 *   and this launcher pass it; Prism Launcher does not).
 * - Any game, Prism's included: whether a process holds the folder's logs/latest.log open, which
 *   Minecraft does for as long as it runs (isLogHeld): /proc on Linux, lsof on macOS, and on
 *   Windows a rename of the file, which Windows refuses while Java has it open.
 *
 * Detection fails open: when the processes cannot be read, no folder counts as in use.
 *
 * No Electron dependencies, so it can be tested on its own.
 */

const { execFile } = require('child_process')
const fs   = require('fs/promises')
const path = require('path')

const CACHE_MS = 3000

let cache = null

function norm(dir){
    const resolved = path.resolve(dir)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function run(cmd, args, timeout){
    return new Promise(resolve => {
        execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
            resolve(err != null ? '' : String(stdout))
        })
    })
}

/**
 * The value of `--gameDir` in a command line given as one string.
 */
function gameDirFromCommandLine(line){
    const m = /--gameDir\s+(?:"([^"]+)"|(\S+))/.exec(line)
    return m != null ? (m[1] || m[2]) : null
}

async function linuxDirs(){
    const dirs = new Set()
    let pids
    try {
        pids = (await fs.readdir('/proc')).filter(n => /^\d+$/.test(n))
    } catch {
        return dirs
    }
    await Promise.all(pids.map(async pid => {
        try {
            const args = (await fs.readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0')
            if(!/java/i.test(path.basename(args[0] || ''))){
                return
            }
            const i = args.indexOf('--gameDir')
            if(i !== -1 && args[i + 1]){
                dirs.add(norm(args[i + 1]))
            }
            dirs.add(norm(await fs.readlink(`/proc/${pid}/cwd`)))
        } catch {
            // The process ended or belongs to someone else.
        }
    }))
    return dirs
}

async function commandLineDirs(){
    let out
    if(process.platform === 'win32'){
        out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
            'Get-CimInstance Win32_Process -Filter "Name like \'java%\'" | ForEach-Object { $_.CommandLine }'], 6000)
    } else {
        out = await run('ps', ['-axww', '-o', 'command='], 3000)
    }
    const dirs = new Set()
    for(const line of out.split(/\r?\n/)){
        if(!/java/i.test(line)){
            continue
        }
        const dir = gameDirFromCommandLine(line)
        if(dir != null){
            dirs.add(norm(dir))
        }
    }
    return dirs
}

/**
 * Every game folder a running Minecraft uses right now. Cached for a few seconds.
 *
 * @returns {Promise<Set<string>>} Normalized absolute paths.
 */
async function dirsInUse(){
    if(cache != null && Date.now() - cache.at < CACHE_MS){
        return cache.dirs
    }
    let dirs
    try {
        dirs = process.platform === 'linux' ? await linuxDirs() : await commandLineDirs()
    } catch {
        dirs = new Set()
    }
    cache = { at: Date.now(), dirs }
    return dirs
}

/**
 * Whether a running Minecraft uses a game folder.
 *
 * @param {string} dir
 * @returns {Promise<boolean>}
 */
async function isInUse(dir){
    return (await dirsInUse()).has(norm(dir))
}

/**
 * Whether a process holds a game folder's logs/latest.log open, which means its game runs.
 *
 * @param {string} gameDir
 * @returns {Promise<boolean>}
 */
async function isLogHeld(gameDir){
    const log = path.join(gameDir, 'logs', 'latest.log')
    try {
        await fs.access(log)
    } catch {
        return false
    }
    try {
        if(process.platform === 'linux'){
            return await linuxFileHeld(log)
        }
        if(process.platform === 'darwin'){
            return (await run('lsof', ['-t', '--', log], 3000)).trim().length > 0
        }
        if(process.platform === 'win32'){
            return await windowsFileHeld(log)
        }
    } catch {
        // Fail open.
    }
    return false
}

/**
 * Whether a running Minecraft uses any of these folders, by its command line or by its log.
 *
 * @param {string[]} dirs
 * @returns {Promise<boolean>}
 */
async function isAnyInUse(dirs){
    for(const dir of dirs){
        if(await isInUse(dir) || await isLogHeld(dir)){
            return true
        }
    }
    return false
}

async function linuxFileHeld(file){
    const target = path.resolve(file)
    let pids
    try {
        pids = (await fs.readdir('/proc')).filter(n => /^\d+$/.test(n))
    } catch {
        return false
    }
    for(const pid of pids){
        let fds
        try {
            const argv0 = (await fs.readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0')[0] || ''
            if(!/java/i.test(path.basename(argv0))){
                continue
            }
            fds = await fs.readdir(`/proc/${pid}/fd`)
        } catch {
            continue
        }
        for(const fd of fds){
            try {
                if(await fs.readlink(`/proc/${pid}/fd/${fd}`) === target){
                    return true
                }
            } catch {
                // Closed meanwhile.
            }
        }
    }
    return false
}

/**
 * Windows lets nobody rename a file Java has open (Java opens files without sharing delete
 * access). Rename it aside and straight back: a refusal means the game runs.
 */
async function windowsFileHeld(file){
    const aside = `${file}.ionprobe`
    try {
        await fs.rename(file, aside)
    } catch(err) {
        return ['EBUSY', 'EPERM', 'EACCES'].includes(err.code)
    }
    for(let attempt = 0; attempt < 5; attempt++){
        try {
            await fs.rename(aside, file)
            break
        } catch {
            await new Promise(r => setTimeout(r, 50))
        }
    }
    return false
}

function clearCache(){
    cache = null
}

module.exports = { dirsInUse, isInUse, isLogHeld, isAnyInUse, gameDirFromCommandLine, clearCache }
