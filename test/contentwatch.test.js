const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const ContentWatch = require('../app/assets/js/contentwatch')

const FAST = { quietMs: 60, maxWaitMs: 400 }

const made = []
function tmpInstance(){
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'contentwatch-'))
    made.push(dir)
    return dir
}

test.after(() => {
    for(const dir of made) fs.rmSync(dir, { recursive: true, force: true })
})

/** Collects notifications; next() resolves with the next one (or rejects after a while). */
function collector(){
    const seen = []
    let waiter = null
    const fn = kinds => {
        seen.push(kinds)
        if(waiter){ const w = waiter; waiter = null; w(kinds) }
    }
    fn.seen = seen
    fn.next = (ms = 3000) => new Promise((resolve, reject) => {
        const t = setTimeout(() => { waiter = null; reject(new Error('no change reported')) }, ms)
        waiter = kinds => { clearTimeout(t); resolve(kinds) }
    })
    return fn
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

test('reports a mod added to mods/', async () => {
    const dir = tmpInstance()
    fs.mkdirSync(path.join(dir, 'mods'))
    const c = collector()
    const stop = ContentWatch.subscribe(dir, '1.21.1', c, FAST)
    try {
        const next = c.next()
        fs.writeFileSync(path.join(dir, 'mods', 'sodium.jar'), 'x')
        assert.deepStrictEqual([...await next], ['mod'])
    } finally { stop() }
})

test('reports shader and resource packs separately', async () => {
    const dir = tmpInstance()
    fs.mkdirSync(path.join(dir, 'shaderpacks'))
    fs.mkdirSync(path.join(dir, 'resourcepacks'))
    const c = collector()
    const stop = ContentWatch.subscribe(dir, '1.21.1', c, FAST)
    try {
        let next = c.next()
        fs.writeFileSync(path.join(dir, 'shaderpacks', 'BSL.zip'), 'x')
        assert.deepStrictEqual([...await next], ['shader'])
        next = c.next()
        fs.writeFileSync(path.join(dir, 'resourcepacks', 'Faithful.zip'), 'x')
        assert.deepStrictEqual([...await next], ['resourcepack'])
    } finally { stop() }
})

test('folds a burst of writes into one notification', async () => {
    const dir = tmpInstance()
    fs.mkdirSync(path.join(dir, 'mods'))
    const c = collector()
    const stop = ContentWatch.subscribe(dir, '1.21.1', c, FAST)
    try {
        for(let i = 0; i < 20; i++) fs.writeFileSync(path.join(dir, 'mods', `m${i}.jar`), 'x')
        await sleep(300)
        assert.strictEqual(c.seen.length, 1)
    } finally { stop() }
})

test('picks up a content folder created after watching started, and its files', async () => {
    const dir = tmpInstance()
    const c = collector()
    const stop = ContentWatch.subscribe(dir, '1.21.1', c, FAST)
    try {
        let next = c.next()
        fs.mkdirSync(path.join(dir, 'shaderpacks'))
        assert.ok((await next).has('shader'))
        next = c.next()
        fs.writeFileSync(path.join(dir, 'shaderpacks', 'Complementary.zip'), 'x')
        assert.ok((await next).has('shader'))
    } finally { stop() }
})

test('watches the per-version mods folder, also when it appears later', async () => {
    const dir = tmpInstance()
    fs.mkdirSync(path.join(dir, 'mods'))
    const c = collector()
    const stop = ContentWatch.subscribe(dir, '1.21.1', c, FAST)
    try {
        let next = c.next()
        fs.mkdirSync(path.join(dir, 'mods', '1.21.1'))
        await next
        next = c.next()
        fs.writeFileSync(path.join(dir, 'mods', '1.21.1', 'lithium.jar'), 'x')
        assert.ok((await next).has('mod'))
    } finally { stop() }
})

test('shares watchers per instance and closes them with the last listener', async () => {
    const dir = tmpInstance()
    const before = ContentWatch.watchedCount()
    const a = ContentWatch.subscribe(dir, '1.21.1', () => {}, FAST)
    const b = ContentWatch.subscribe(dir, '1.21.1', () => {}, FAST)
    assert.strictEqual(ContentWatch.watchedCount(), before + 1)
    a()
    assert.strictEqual(ContentWatch.watchedCount(), before + 1)
    b()
    b()
    assert.strictEqual(ContentWatch.watchedCount(), before)
})

test('poke reports every kind to every listener', async () => {
    const dir = tmpInstance()
    const c = collector()
    const stop = ContentWatch.subscribe(dir, '1.21.1', c, FAST)
    try {
        const next = c.next()
        ContentWatch.poke()
        assert.deepStrictEqual([...await next].sort(), ['mod', 'resourcepack', 'shader'])
    } finally { stop() }
})

test('a missing instance folder is not an error', () => {
    const stop = ContentWatch.subscribe(path.join(os.tmpdir(), 'contentwatch-missing-' + Date.now()), '1.21.1', () => {}, FAST)
    stop()
})

test('Modrinth file lookups are asked once per hash', async () => {
    const { ModrinthSource } = require('../app/assets/js/modrinthsource')
    const asked = []
    const source = new ModrinthSource({ request: async (url, opts) => {
        asked.push(opts.json.hashes)
        return { statusCode: 200, body: Object.fromEntries(opts.json.hashes.filter(h => h !== 'c').map(h => [h, { project_id: `P${h}` }])) }
    } })
    assert.deepStrictEqual(await source.identifyFiles(['a', 'c']), { a: 'Pa' })
    assert.deepStrictEqual(await source.identifyFiles(['a', 'b', 'c']), { a: 'Pa', b: 'Pb' })
    assert.deepStrictEqual(await source.identifyFiles(['a', 'c']), { a: 'Pa' })
    assert.deepStrictEqual(asked, [['a', 'c'], ['b']])
})
