const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs-extra')
const os = require('os')
const path = require('path')
const zlib = require('zlib')

const LocalWorlds = require('../app/assets/js/localworlds')

/* A small NBT writer, enough for a level.dat. */
const name = s => { const b = Buffer.from(s, 'utf8'); const l = Buffer.alloc(2); l.writeUInt16BE(b.length); return Buffer.concat([l, b]) }
const tag = (type, key, payload) => Buffer.concat([Buffer.from([type]), name(key), payload])
const int = (key, v) => { const b = Buffer.alloc(4); b.writeInt32BE(v); return tag(3, key, b) }
const byte = (key, v) => tag(1, key, Buffer.from([v]))
const long = (key, v) => { const b = Buffer.alloc(8); b.writeBigInt64BE(BigInt(v)); return tag(4, key, b) }
const string = (key, v) => tag(8, key, name(v))
const compound = (key, ...children) => tag(10, key, Buffer.concat([...children, Buffer.from([0])]))
const intList = (key, values) => {
    const head = Buffer.alloc(5); head.writeUInt8(3, 0); head.writeInt32BE(values.length, 1)
    return tag(9, key, Buffer.concat([head, ...values.map(v => { const b = Buffer.alloc(4); b.writeInt32BE(v); return b })]))
}

function levelDat({ levelName = 'My Castle', lastPlayed = 1766600000000, version = '1.21.4', gameType = 1, extra = [] } = {}){
    const data = [string('LevelName', levelName), long('LastPlayed', lastPlayed), int('GameType', gameType), byte('hardcore', 0), ...extra]
    if(version) data.push(compound('Version', string('Name', version), int('Id', 4189)), int('DataVersion', 4189))
    return zlib.gzipSync(compound('', compound('Data', ...data)))
}

async function scratch(t){
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ion-worlds-'))
    t.after(() => fs.remove(dir))
    return dir
}

async function makeWorld(gameDir, folder, level, files = {}){
    const dir = path.join(gameDir, 'saves', folder)
    await fs.outputFile(path.join(dir, 'level.dat'), level)
    for(const [rel, content] of Object.entries(files)) await fs.outputFile(path.join(dir, rel), content)
    return dir
}

test('readNbt reads nested compounds, lists and longs', () => {
    const doc = compound('', compound('Data', string('LevelName', 'Wörld'), long('LastPlayed', 5), intList('Pos', [1, -2, 3])))
    const root = LocalWorlds.readNbt(doc)
    assert.equal(root.Data.LevelName, 'Wörld')
    assert.equal(root.Data.LastPlayed, 5n)
    assert.deepEqual(root.Data.Pos, [1, -2, 3])
})

test('readNbt refuses a truncated or hostile document instead of reading past it', () => {
    const doc = compound('', string('a', 'hello'))
    assert.throws(() => LocalWorlds.readNbt(doc.subarray(0, doc.length - 3)), LocalWorlds.NbtError)
    // A list that claims two billion entries.
    const head = Buffer.alloc(5); head.writeUInt8(3, 0); head.writeInt32BE(0x7fffffff, 1)
    assert.throws(() => LocalWorlds.readNbt(compound('', tag(9, 'l', head))), LocalWorlds.NbtError)
    assert.throws(() => LocalWorlds.readNbt(Buffer.from([8, 0, 0])), LocalWorlds.NbtError)
})

test('readLevel reads name, version, time and game type', () => {
    assert.deepEqual(LocalWorlds.readLevel(levelDat()), {
        name: 'My Castle', lastPlayed: 1766600000000, mcVersion: '1.21.4', dataVersion: 4189, gameType: 'creative', hardcore: false
    })
})

test('readLevel: a 1.8 world has no version', () => {
    const level = LocalWorlds.readLevel(levelDat({ version: null, gameType: 0 }))
    assert.equal(level.mcVersion, null)
    assert.equal(level.dataVersion, null)
    assert.equal(level.gameType, 'survival')
})

test('readLevel answers null for what is not a level.dat', () => {
    assert.equal(LocalWorlds.readLevel(Buffer.from('not a world')), null)
    assert.equal(LocalWorlds.readLevel(zlib.gzipSync(compound('', string('x', 'y')))), null)
    assert.equal(LocalWorlds.readLevel(Buffer.alloc(0)), null)
})

test('listWorlds finds the saves of every source, last played first, and skips what is no world', async t => {
    const root = await scratch(t)
    const a = path.join(root, 'instances', 'pack-a')
    const b = path.join(root, 'vanilla')
    await makeWorld(a, 'Old', levelDat({ levelName: 'Old one', lastPlayed: 1000 }))
    await makeWorld(b, 'New', levelDat({ levelName: 'New one', lastPlayed: 3000 }), { 'icon.png': 'png' })
    await makeWorld(a, 'Broken', Buffer.from('garbage'))
    await fs.outputFile(path.join(a, 'saves', 'notes.txt'), 'x')
    await fs.ensureDir(path.join(a, 'saves', 'Empty'))

    const worlds = await LocalWorlds.listWorlds([
        { id: 'pack-a', label: 'Pack A', dir: a },
        { id: 'outside', label: 'Minecraft', dir: b },
        { id: 'gone', label: 'Gone', dir: path.join(root, 'nope') }
    ])
    assert.deepEqual(worlds.map(w => [w.name, w.source, w.folder, w.hasIcon]), [
        ['New one', 'outside', 'New', true],
        ['Old one', 'pack-a', 'Old', false]
    ])
    assert.match(worlds[0].key, /^[0-9a-f]{24}$/)
    assert.notEqual(worlds[0].key, worlds[1].key)
    assert.ok(!worlds[0].key.includes('New'))
})

test('listWorlds lists a folder reached through two sources once', async t => {
    const root = await scratch(t)
    const a = path.join(root, 'a')
    await makeWorld(a, 'W', levelDat())
    const worlds = await LocalWorlds.listWorlds([{ id: 'one', label: 'One', dir: a }, { id: 'two', label: 'Two', dir: a }])
    assert.equal(worlds.length, 1)
    assert.equal(worlds[0].source, 'one')
})

test('a world without a name goes by its folder, one without a time by its file', async t => {
    const root = await scratch(t)
    await makeWorld(root, 'Folder Name', levelDat({ levelName: ' ', lastPlayed: 0 }))
    const [world] = await LocalWorlds.listWorlds([{ id: 's', label: 'S', dir: root }])
    assert.equal(world.name, 'Folder Name')
    assert.ok(world.lastPlayed > 1e12)
})

test('worldFiles lists a save in a stable order, without the session lock and without links', async t => {
    const root = await scratch(t)
    const dir = await makeWorld(root, 'W', levelDat(), {
        'region/r.0.0.mca': Buffer.alloc(8192),
        'region/r.-1.0.mca': Buffer.alloc(4096),
        'DIM-1/region/r.0.0.mca': Buffer.alloc(4096),
        'session.lock': 'x',
        'data/map_0.dat': 'abc'
    })
    const outside = path.join(root, 'secret.txt')
    await fs.outputFile(outside, 'secret')
    await fs.symlink(outside, path.join(dir, 'link.txt')).catch(() => {})

    const files = await LocalWorlds.worldFiles(dir)
    assert.deepEqual(files.map(f => f.rel), ['DIM-1/region/r.0.0.mca', 'data/map_0.dat', 'level.dat', 'region/r.-1.0.mca', 'region/r.0.0.mca'])
    assert.equal(await LocalWorlds.worldSize(dir), files.reduce((n, f) => n + f.size, 0))
    assert.equal(files.find(f => f.rel === 'region/r.0.0.mca').size, 8192)
})
