const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs-extra')
const fsp = require('fs/promises')
const os = require('os')
const path = require('path')
const AdmZip = require('adm-zip')

const WorldZip = require('../app/assets/js/worldzip')
const LocalWorlds = require('../app/assets/js/localworlds')

async function scratch(t){
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ion-worldzip-'))
    t.after(() => fs.remove(dir))
    return dir
}

async function makeSave(root, files){
    const dir = path.join(root, 'src', 'saves', 'World')
    for(const [rel, content] of Object.entries(files)) await fs.outputFile(path.join(dir, rel), content)
    return dir
}

const SAVE = {
    'level.dat': Buffer.from('level'),
    'region/r.0.0.mca': Buffer.alloc(300000, 7),
    'region/r.0.1.mca': Buffer.from('second region'),
    'data/empty.dat': Buffer.alloc(0),
    'session.lock': Buffer.from('lock'),
    'entities/ünïcode.mca': Buffer.from('names are utf-8')
}

async function entriesOf(file){
    const fh = await fsp.open(file, 'r')
    try {
        return await WorldZip.readEntries(fh, (await fh.stat()).size)
    } finally {
        await fh.close()
    }
}

/** Every file under dir, relative, with its content. */
async function tree(dir){
    const out = {}
    for(const f of await LocalWorlds.worldFiles(dir)) out[f.rel] = await fs.readFile(f.abs)
    return out
}

test('packWorld writes a stored zip other tools read, and reports its exact size', async t => {
    const root = await scratch(t)
    const save = await makeSave(root, SAVE)
    const files = await LocalWorlds.worldFiles(save)
    const out = path.join(root, 'world.zip')
    const progress = []
    const packed = await WorldZip.packWorld(files, out, { onProgress: (done, total) => progress.push([done, total]) })

    assert.equal(packed.size, (await fs.stat(out)).size)
    assert.equal(packed.entries, 5)
    const total = files.reduce((n, f) => n + f.size, 0)
    assert.deepEqual(progress.at(-1), [total, total])

    const zip = new AdmZip(out)
    const names = zip.getEntries().map(e => e.entryName).sort()
    assert.deepEqual(names, ['data/empty.dat', 'entities/ünïcode.mca', 'level.dat', 'region/r.0.0.mca', 'region/r.0.1.mca'])
    assert.ok(zip.getEntry('region/r.0.0.mca').getData().equals(SAVE['region/r.0.0.mca']))
    assert.ok(zip.getEntries().every(e => e.header.method === 0))
    assert.ok(zip.test())
})

test('a packed zip comes back out as the same world', async t => {
    const root = await scratch(t)
    const save = await makeSave(root, SAVE)
    const out = path.join(root, 'world.zip')
    await WorldZip.packWorld(await LocalWorlds.worldFiles(save), out)

    const saves = path.join(root, 'game', 'saves')
    const res = await WorldZip.extractWorld(out, saves, 'My: Castle?')
    assert.equal(res.folder, 'My_ Castle_')
    const got = await tree(res.dir)
    const want = { ...SAVE }
    delete want['session.lock']
    assert.deepEqual(Object.keys(got).sort(), Object.keys(want).sort())
    for(const rel of Object.keys(want)) assert.ok(got[rel].equals(want[rel]), rel)
    // Nothing of the unpacking is left beside saves.
    assert.deepEqual(await fs.readdir(path.join(root, 'game')), ['saves'])
})

test('zip64 records round-trip', async t => {
    const root = await scratch(t)
    const save = await makeSave(root, SAVE)
    const out = path.join(root, 'world64.zip')
    await WorldZip.packWorld(await LocalWorlds.worldFiles(save), out, { forceZip64: true })
    const entries = await entriesOf(out)
    assert.equal(entries.length, 5)
    assert.equal(entries.find(e => e.name === 'region/r.0.0.mca').size, 300000)
    const res = await WorldZip.extractWorld(out, path.join(root, 'game', 'saves'), 'Big')
    assert.ok((await fs.readFile(path.join(res.dir, 'region', 'r.0.0.mca'))).equals(SAVE['region/r.0.0.mca']))
})

test('packWorld removes a half-written zip when it is stopped', async t => {
    const root = await scratch(t)
    const save = await makeSave(root, SAVE)
    const out = path.join(root, 'world.zip')
    const stop = new AbortController()
    await assert.rejects(
        WorldZip.packWorld(await LocalWorlds.worldFiles(save), out, { signal: stop.signal, onProgress: () => stop.abort() }),
        e => e.code === 'aborted'
    )
    assert.equal(await fs.pathExists(out), false)
})

test('extractWorld takes a deflated zip with the world in one folder', async t => {
    const root = await scratch(t)
    const zip = new AdmZip()
    zip.addFile('Castle/level.dat', Buffer.from('level'))
    zip.addFile('Castle/region/r.0.0.mca', Buffer.alloc(50000, 3))
    zip.addFile('README.txt', Buffer.from('not part of the world'))
    const file = path.join(root, 'export.zip')
    zip.writeZip(file)

    const res = await WorldZip.extractWorld(file, path.join(root, 'saves'), 'Castle')
    assert.deepEqual(Object.keys(await tree(res.dir)).sort(), ['level.dat', 'region/r.0.0.mca'])
    assert.equal(res.files, 2)
})

test('extractWorld never overwrites a save', async t => {
    const root = await scratch(t)
    const zip = new AdmZip()
    zip.addFile('level.dat', Buffer.from('new'))
    const file = path.join(root, 'export.zip')
    zip.writeZip(file)
    const saves = path.join(root, 'saves')
    await fs.outputFile(path.join(saves, 'Castle', 'level.dat'), 'mine')

    const first = await WorldZip.extractWorld(file, saves, 'Castle')
    const second = await WorldZip.extractWorld(file, saves, 'Castle')
    assert.equal(first.folder, 'Castle (2)')
    assert.equal(second.folder, 'Castle (3)')
    assert.equal(await fs.readFile(path.join(saves, 'Castle', 'level.dat'), 'utf8'), 'mine')
})

test('extractWorld writes nothing outside the world, and no links', async t => {
    const root = await scratch(t)
    const src = path.join(root, 'src')
    const files = []
    for(const [rel, content] of [['level.dat', 'level'], ['../evil.txt', 'out'], ['/abs.txt', 'abs'], ['a/../../evil2.txt', 'out'], ['C:/win.txt', 'drive'], ['ok/file.txt', 'fine'], ['link', '/etc/passwd']]){
        const abs = path.join(src, String(files.length))
        await fs.outputFile(abs, content)
        files.push({ rel, abs, size: Buffer.byteLength(content) })
    }
    const file = path.join(root, 'hostile.zip')
    await WorldZip.packWorld(files, file)
    // Mark `link` as a symbolic link, the way a zip made on Unix does: mode 0120777 in its directory entry.
    const bytes = await fs.readFile(file)
    let at = -1
    for(let i = bytes.indexOf('PK\u0001\u0002'); i >= 0; i = bytes.indexOf('PK\u0001\u0002', i + 4)){
        if(bytes.toString('utf8', i + 46, i + 46 + bytes.readUInt16LE(i + 28)) === 'link') at = i
    }
    assert.ok(at > 0)
    bytes.writeUInt32LE((0o120777 << 16) >>> 0, at + 38)
    await fs.writeFile(file, bytes)

    const res = await WorldZip.extractWorld(file, path.join(root, 'game', 'saves'), 'Hostile')
    assert.deepEqual(Object.keys(await tree(res.dir)).sort(), ['level.dat', 'ok/file.txt'])
    assert.deepEqual((await fs.readdir(root)).sort(), ['game', 'hostile.zip', 'src'])
    assert.deepEqual(await fs.readdir(path.join(root, 'game')), ['saves'])
})

test('extractWorld refuses what is not a world, what is too large and what is damaged, and leaves nothing behind', async t => {
    const root = await scratch(t)
    const saves = path.join(root, 'game', 'saves')
    const write = async (name, build) => {
        const zip = new AdmZip()
        build(zip)
        const file = path.join(root, name)
        zip.writeZip(file)
        return file
    }

    const noLevel = await write('nolevel.zip', zip => zip.addFile('region/r.0.0.mca', Buffer.from('x')))
    await assert.rejects(WorldZip.extractWorld(noLevel, saves, 'X'), e => e.code === 'bad_zip')

    const large = await write('large.zip', zip => { zip.addFile('level.dat', Buffer.from('l')); zip.addFile('region/r.0.0.mca', Buffer.alloc(5000)) })
    await assert.rejects(WorldZip.extractWorld(large, saves, 'X', { maxBytes: 1000 }), e => e.code === 'too_large')
    await assert.rejects(WorldZip.extractWorld(large, saves, 'X', { maxEntries: 1 }), e => e.code === 'too_large')

    // A stored entry with one byte flipped: the checksum catches it.
    const src = path.join(root, 'payload')
    await fs.outputFile(src, Buffer.alloc(2000, 1))
    const level = path.join(root, 'level')
    await fs.outputFile(level, 'level')
    const damaged = path.join(root, 'damaged.zip')
    await WorldZip.packWorld([{ rel: 'level.dat', abs: level, size: 5 }, { rel: 'region/r.0.0.mca', abs: src, size: 2000 }], damaged)
    const bytes = await fs.readFile(damaged)
    bytes[bytes.indexOf(Buffer.alloc(100, 1)) + 50] = 9
    await fs.writeFile(damaged, bytes)
    await assert.rejects(WorldZip.extractWorld(damaged, saves, 'X'), e => e.code === 'bad_zip')

    await fs.outputFile(path.join(root, 'junk.zip'), 'this is not a zip at all, just some text')
    await assert.rejects(WorldZip.extractWorld(path.join(root, 'junk.zip'), saves, 'X'), e => e.code === 'bad_zip')

    // No world appeared, and no working folder stayed.
    assert.deepEqual(await fs.readdir(saves).catch(() => []), [])
    assert.deepEqual((await fs.readdir(path.join(root, 'game')).catch(() => [])).filter(n => n !== 'saves'), [])
})

test('safeSegments and folderName', () => {
    assert.deepEqual(WorldZip.safeSegments('region/r.0.0.mca'), ['region', 'r.0.0.mca'])
    assert.deepEqual(WorldZip.safeSegments('data/'), ['data'])
    for(const bad of ['', '/x', '../x', 'a/../b', 'a//b', 'a\\b', 'C:/x', 'a/./b', 'x.', 'nul\u0000', 'a/b ']) assert.equal(WorldZip.safeSegments(bad), null, JSON.stringify(bad))
    assert.equal(WorldZip.folderName('  My / World: 2  '), 'My _ World_ 2')
    assert.equal(WorldZip.folderName('...'), 'World')
    assert.equal(WorldZip.folderName(null), 'World')
    assert.equal(WorldZip.folderName('x'.repeat(200)).length, 60)
})

test('crc32 matches a known value', () => {
    assert.equal(WorldZip.crc32(Buffer.from('123456789')) >>> 0, 0xCBF43926)
})
