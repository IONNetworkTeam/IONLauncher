const { test } = require('node:test')
const assert = require('node:assert/strict')
const fsp = require('fs/promises')
const os = require('os')
const path = require('path')

const { createGameLog, listSessions, prune, sessionFailed, uploadLog } = require('../app/assets/js/launch/gamelog')
const { analyzeExit, isCrash, summarizeCrashReport, lastErrorLine, hintFor } = require('../app/assets/js/launch/crashreport')
const { createStartDetector, isUpLine } = require('../app/assets/js/launch/startdetect')
const { isManagedPath, findManagedJava } = require('../app/assets/js/launch/javaruntime')

async function tmp(){
    return fsp.mkdtemp(path.join(os.tmpdir(), 'ion-session-'))
}

/* Session logs */

test('a session log keeps the output, its tail and the outcome', async () => {
    const root = await tmp()
    const log = createGameLog({ root, serverId: 'pack-1', header: { Launcher: '2.3.0' }, now: new Date(2026, 11, 18, 10, 0, 0) })
    log.write('out', 'line one\nline ')
    log.write('out', 'two\n')
    log.write('err', 'boom\n')
    log.note('Game closed')
    assert.deepEqual(log.tail(), ['line one', 'line two', 'boom', '[launcher] Game closed'])
    await log.close({ code: 1, end: new Date(2026, 11, 18, 10, 1, 0) })
    const text = await fsp.readFile(log.file, 'utf8')
    assert.match(text, /^Launcher: 2\.3\.0/)
    assert.match(text, /\[stderr\] boom/)
    assert.match(text, /Exited with code 1 after 60s/)
    const [s] = await listSessions(root, 'pack-1')
    assert.equal(s.code, 1)
    assert.equal(sessionFailed(s), true)
    assert.equal(path.basename(s.file), '2026-12-18_10-00-00.log')
})

test('a force close is not counted as a crash', async () => {
    const root = await tmp()
    const log = createGameLog({ root, serverId: 'p' })
    await log.close({ signal: 'SIGKILL', forced: true })
    const [s] = await listSessions(root, 'p')
    assert.equal(sessionFailed(s), false)
})

test('only the newest sessions are kept', async () => {
    const root = await tmp()
    for(let i = 0; i < 5; i++){
        const log = createGameLog({ root, serverId: 'p', now: new Date(2026, 0, 1, 0, 0, i) })
        await log.close({ code: 0 })
    }
    await prune(root, 'p', 2)
    const left = await listSessions(root, 'p')
    assert.equal(left.length, 2)
    assert.equal(path.basename(left[0].file), '2026-01-01_00-00-04.log')
})

test('a strange release id cannot escape the logs folder', async () => {
    const root = await tmp()
    const log = createGameLog({ root, serverId: '../../etc' })
    assert.equal(path.dirname(path.dirname(log.file)), root)
    await log.close({ code: 0 })
})

test('uploading returns the mclo.gs link and keeps the last 25 000 lines', async () => {
    let sent
    const url = await uploadLog(Array.from({ length: 30000 }, (_, i) => `l${i}`).join('\n'), async (u, form) => {
        sent = form.content
        return { success: true, url: 'https://mclo.gs/abc' }
    })
    assert.equal(url, 'https://mclo.gs/abc')
    assert.equal(sent.split('\n').length, 25000)
    assert.match(sent, /^l5000\n/)
    await assert.rejects(uploadLog('x', async () => ({ success: false, error: 'too big' })), /too big/)
})

/* Crash analysis */

test('what counts as a crash', () => {
    assert.equal(isCrash({ code: 0, signal: null }), false)
    assert.equal(isCrash({ code: 1, signal: null }), true)
    assert.equal(isCrash({ code: null, signal: 'SIGKILL', forced: true }), false)
    assert.equal(isCrash({ code: null, signal: 'SIGSEGV' }), true)
    assert.equal(isCrash({ code: null, signal: 'SIGTERM' }), false)
})

test('a crash report written during the session is found and summarized', async () => {
    const gameDir = await tmp()
    await fsp.mkdir(path.join(gameDir, 'crash-reports'))
    const report = path.join(gameDir, 'crash-reports', 'crash-2026-12-18_10.00.00-client.txt')
    await fsp.writeFile(report, [
        '---- Minecraft Crash Report ----',
        '// Oops.',
        '',
        'Time: 2026-12-18 10:00',
        'Description: Unexpected error',
        '',
        'java.lang.OutOfMemoryError: Java heap space',
        '\tat foo.Bar.baz(Bar.java:1)'
    ].join('\n'))
    const res = await analyzeExit({ code: -1, signal: null, gameDir, startedAt: Date.now() - 1000, tail: [] })
    assert.equal(res.kind, 'crash')
    assert.equal(res.crashReport, report)
    assert.deepEqual(res.summary, { description: 'Unexpected error', exception: 'java.lang.OutOfMemoryError: Java heap space' })
    assert.equal(res.hint, 'memory')
})

test('an old crash report is not blamed for a new crash', async () => {
    const gameDir = await tmp()
    await fsp.mkdir(path.join(gameDir, 'crash-reports'))
    const old = path.join(gameDir, 'crash-reports', 'old.txt')
    await fsp.writeFile(old, 'Description: old')
    const past = new Date(Date.now() - 3600e3)
    await fsp.utimes(old, past, past)
    const res = await analyzeExit({ code: 1, signal: null, gameDir, startedAt: Date.now(), reachedWindow: false, tail: ['[main/ERROR]: Mod Loading has failed'] })
    assert.equal(res.crashReport, null)
    assert.equal(res.kind, 'startFailed')
    assert.equal(res.hint, 'mods')
    assert.equal(res.summary.description, 'Mod Loading has failed')
})

test('a clean exit is not analyzed', async () => {
    assert.equal(await analyzeExit({ code: 0, signal: null, gameDir: '/nonexistent', startedAt: 0 }), null)
})

test('hints from output and exit codes', () => {
    assert.equal(hintFor('Error: Could not create the Java Virtual Machine.', {}), 'jvmArgs')
    assert.equal(hintFor('java.lang.UnsupportedClassVersionError: x has been compiled by a more recent version of the Java Runtime', {}), 'javaVersion')
    assert.equal(hintFor('nothing useful', { code: -1073741819 }), 'graphics')
    assert.equal(hintFor('nothing useful', { code: 137 }), 'killed')
    assert.equal(hintFor('nothing useful', { code: 1 }), null)
})

test('the last error line skips stack frames and strips the log prefix', () => {
    assert.equal(lastErrorLine([
        '[10:00:00] [Render thread/ERROR]: java.lang.IllegalStateException: Broken',
        '\tat a.b(c.java:1)'
    ]), 'java.lang.IllegalStateException: Broken')
    assert.equal(summarizeCrashReport('no description here'), null)
})

/* Start detection */

function fakeClock(){
    let t = 0
    const timers = []
    return {
        now: () => t,
        setTimer: (fn, ms) => { const h = { fn, at: t + ms }; timers.push(h); return h },
        clearTimer: h => { const i = timers.indexOf(h); if(i >= 0) timers.splice(i, 1) },
        advance(ms){
            t += ms
            for(const h of timers.filter(x => x.at <= t)){ timers.splice(timers.indexOf(h), 1); h.fn() }
        }
    }
}

test('the game counts as up on a loader line inside a multi-line chunk, after the linger', () => {
    const c = fakeClock()
    let up = 0
    const d = createStartDetector({ onUp: () => up++, minLinger: 5000, ...c })
    c.advance(1000)
    d.feed('[10:00:00] [main/INFO]: Setting user: Steve\n[10:00:01] [main/INFO]: Loading Minecraft 1.21.1 with Fabric Loader 0.16.9\n')
    assert.equal(up, 0)
    c.advance(4000)
    assert.equal(up, 1)
    d.feed('Sound engine started\n')
    assert.equal(up, 1)
})

test('a line split across chunks still matches', () => {
    const c = fakeClock()
    let up = 0
    const d = createStartDetector({ onUp: () => up++, minLinger: 0, ...c })
    d.feed('[Render thread/INFO]: Backend library: LWJ')
    d.feed('GL version 3.3.3\n')
    assert.equal(up, 1)
})

test('a game that never prints a known line is up after the fallback', () => {
    const c = fakeClock()
    let up = 0
    createStartDetector({ onUp: () => up++, minLinger: 0, fallbackMs: 45000, ...c }).feed('something\n')
    c.advance(44000)
    assert.equal(up, 0)
    c.advance(1000)
    assert.equal(up, 1)
})

test('vanilla and NeoForge lines are recognized', () => {
    assert.equal(isUpLine('[Render thread/INFO]: Backend library: LWJGL version 3.3.3+5'), true)
    assert.equal(isUpLine('[main/INFO]: ModLauncher 10.0.9+10.0.9+main.dcd20f30 starting: java version 21'), true)
    assert.equal(isUpLine('[main/INFO]: Loading Minecraft 1.20.1 with Quilt Loader 0.26.0'), true)
    assert.equal(isUpLine('[main/INFO]: Setting user: Steve'), false)
})

/* Java */

test('managed Java is the one inside the runtime folder', () => {
    const data = path.join(os.tmpdir(), 'data')
    assert.equal(isManagedPath(data, path.join(data, 'runtime', process.arch, 'jdk-21', 'bin', 'java')), true)
    assert.equal(isManagedPath(data, '/usr/lib/jvm/java-21/bin/java'), false)
    assert.equal(isManagedPath(data, null), false)
})

test('no runtime folder means no managed Java', async () => {
    assert.equal(await findManagedJava(await tmp(), '>=21.x'), null)
})

/* Formatting */

test('sizes, speeds and times read short', () => {
    const F = require('../app/assets/js/launch/format')
    assert.equal(F.bytes(500 * 1024), '500 KB')
    assert.equal(F.bytes(5.25 * 1024 ** 2), '5.3 MB')
    assert.equal(F.bytes(412 * 1024 ** 2), '412 MB')
    assert.equal(F.bytes(1.5 * 1024 ** 3), '1.50 GB')
    assert.equal(F.rate(12.4 * 1024 ** 2), '12 MB/s')
    assert.equal(F.eta(42), '0:42')
    assert.equal(F.eta(3725), '1:02:05')
    assert.equal(F.eta(null), null)
    assert.equal(F.duration(90 * 60e3), '1 h 30 min')
})
