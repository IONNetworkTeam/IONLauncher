/**
 * Works out why Minecraft stopped. Helios returned to the Play button whatever the exit code, so a
 * crash looked exactly like quitting.
 *
 * Looks at the exit code, a crash report Minecraft wrote during the session (crash-reports/), a
 * JVM crash log (hs_err_pid*.log) and the last lines of output, and matches a few well-known
 * causes to a hint the player can act on.
 *
 * No Electron dependencies.
 *
 * @module launch/crashreport
 */

const fsp  = require('fs/promises')
const path = require('path')

/**
 * Known causes, most specific first. `key` names the hint in the language file
 * (js.landing.crash.hint.<key>).
 */
const HINTS = [
    { key: 'memory', re: /java\.lang\.OutOfMemoryError|Java heap space|GC overhead limit exceeded|Could not reserve enough space|There is insufficient memory for the Java Runtime/i },
    { key: 'jvmArgs', re: /Unrecognized VM option|Could not create the Java Virtual Machine|Invalid (?:maximum|initial) heap size|Unrecognized option:/i },
    { key: 'javaVersion', re: /UnsupportedClassVersionError|has been compiled by a more recent version of the Java Runtime|class file version \d+/i },
    { key: 'mods', re: /Incompatible mods? found|Mod Loading has failed|ModResolutionException|Missing or unsupported mandatory dependencies|DuplicateModsFoundException|Found duplicate mods|requires (?:version|any version) .* of|Mixin apply for mod \S+ failed|MixinApplyError/i },
    { key: 'graphics', re: /EXCEPTION_ACCESS_VIOLATION|GLFW error 6554[0-9]|WGL: The driver does not appear to support OpenGL|Pixel format not accelerated|OpenGL 3\.2 core|Failed to create window|Couldn't set pixel format|atio6axx|ig[0-9a-z]{2,6}icd(?:32|64)|nvoglv(?:32|64)|libnvidia-glcore/i },
    { key: 'files', re: /ClassNotFoundException: net\.minecraft|Could not find or load main class|NoClassDefFoundError: net\/minecraft|ZipException|invalid LOC header|zip END header not found/i }
]

/** Windows' "access violation", which Java reports for a crash in native code (drivers, mostly). */
const WIN_ACCESS_VIOLATION = -1073741819
/** 128 + SIGKILL: the system's out-of-memory killer, on Linux. */
const KILLED = 137

/**
 * Whether a session ended in a way the player should hear about.
 *
 * @param {{ code: number|null, signal: string|null, forced?: boolean }} exit
 */
function isCrash({ code, signal, forced = false }){
    if(forced) return false
    if(signal != null) return signal !== 'SIGTERM' && signal !== 'SIGINT'
    return code !== 0 && code != null
}

async function newestSince(dir, since, match){
    let names
    try {
        names = await fsp.readdir(dir)
    } catch {
        return null
    }
    let best = null
    for(const name of names){
        if(!match(name)) continue
        const p = path.join(dir, name)
        try {
            const st = await fsp.stat(p)
            if(st.isFile() && st.mtimeMs >= since && (best == null || st.mtimeMs > best.mtime)){
                best = { path: p, mtime: st.mtimeMs }
            }
        } catch {
            // vanished meanwhile
        }
    }
    return best?.path ?? null
}

/** The crash report's description and the exception under it. */
function summarizeCrashReport(text){
    const lines = text.split(/\r?\n/)
    const i = lines.findIndex(l => l.startsWith('Description:'))
    if(i < 0) return null
    const description = lines[i].slice('Description:'.length).trim()
    const exception = lines.slice(i + 1).map(l => l.trim()).find(l => l.length > 0) ?? null
    return { description, exception }
}

/** The JVM's one-line reason from an hs_err log ("EXCEPTION_ACCESS_VIOLATION ... at pc=..."). */
function summarizeJvmCrash(text){
    const lines = text.split(/\r?\n/).slice(0, 40)
    const problem = lines.find(l => /^#\s+(?:EXCEPTION_|SIG[A-Z]+|Out of Memory|There is insufficient memory|Internal Error)/.test(l))
    const frame = lines.find(l => /^#\s+Problematic frame:/.test(l))
    const frameAt = frame != null ? lines[lines.indexOf(frame) + 1] : null
    return {
        description: problem ? problem.replace(/^#\s+/, '').trim() : 'The Java runtime crashed',
        exception: frameAt ? frameAt.replace(/^#\s+/, '').trim() : null
    }
}

/** The last line of output that names an exception or error. */
function lastErrorLine(tail){
    for(let i = tail.length - 1; i >= 0; i--){
        const l = tail[i].trim()
        if(/(?:Exception|Error)(?::|$)|^Caused by:|\/(?:ERROR|FATAL)\]|Crash report saved/.test(l) && !/^\s*at /.test(l)) return l.replace(/^\[[^\]]*\]\s*(?:\[[^\]]*\]\s*)?:?\s*/, '')
    }
    return null
}

function hintFor(text, exit){
    for(const h of HINTS){
        if(h.re.test(text)) return h.key
    }
    if(exit.code === WIN_ACCESS_VIOLATION) return 'graphics'
    if(exit.code === KILLED || exit.signal === 'SIGKILL') return 'killed'
    return null
}

/**
 * Explain an exit.
 *
 * @param {object} opts
 * @param {number|null} opts.code
 * @param {string|null} opts.signal
 * @param {boolean} [opts.forced] The player force closed it.
 * @param {boolean} [opts.reachedWindow] Whether the game got as far as its window.
 * @param {string} opts.gameDir
 * @param {number} opts.startedAt ms; only files written after it count.
 * @param {string[]} [opts.tail] The last lines of output.
 * @returns {Promise<null|{ kind: 'crash'|'startFailed', code: number|null, signal: string|null, crashReport: string|null, jvmCrash: string|null, summary: {description: string, exception: string|null}|null, hint: string|null }>}
 */
async function analyzeExit(opts){
    const { code, signal, forced = false, reachedWindow = true, gameDir, startedAt, tail = [] } = opts
    if(!isCrash({ code, signal, forced })) return null

    const since = startedAt - 2000
    const crashReport = await newestSince(path.join(gameDir, 'crash-reports'), since, n => n.endsWith('.txt'))
    const jvmCrash = await newestSince(gameDir, since, n => /^hs_err_pid\d+\.log$/.test(n))

    let summary = null
    let evidence = tail.join('\n')
    if(crashReport != null){
        try {
            const text = await fsp.readFile(crashReport, 'utf8')
            summary = summarizeCrashReport(text)
            evidence = `${text.slice(0, 20000)}\n${evidence}`
        } catch {
            // unreadable; the log still helps
        }
    }
    if(summary == null && jvmCrash != null){
        try {
            const text = await fsp.readFile(jvmCrash, 'utf8')
            summary = summarizeJvmCrash(text)
            evidence = `${text.slice(0, 20000)}\n${evidence}`
        } catch {
            // ignore
        }
    }
    if(summary == null){
        const line = lastErrorLine(tail)
        if(line != null) summary = { description: line, exception: null }
    }

    return {
        kind: reachedWindow ? 'crash' : 'startFailed',
        code,
        signal,
        crashReport,
        jvmCrash,
        summary,
        hint: hintFor(evidence, { code, signal })
    }
}

module.exports = { analyzeExit, isCrash, summarizeCrashReport, summarizeJvmCrash, lastErrorLine, hintFor, HINTS }
