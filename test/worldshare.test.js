const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs-extra')
const os = require('os')
const path = require('path')
const zlib = require('zlib')
const AdmZip = require('adm-zip')

const { createWorldShare, parseRange, isExportUrl, isSchematicUrl, isSchematicName, schematicFileName, retryAfterMs } = require('../app/assets/js/worldshare')

const SITE = 'https://ion.example'

/* A level.dat with just a name. */
const nbtName = s => { const b = Buffer.from(s, 'utf8'); const l = Buffer.alloc(2); l.writeUInt16BE(b.length); return Buffer.concat([l, b]) }
const levelDat = levelName => zlib.gzipSync(Buffer.concat([
    Buffer.from([10]), nbtName(''), Buffer.from([10]), nbtName('Data'), Buffer.from([8]), nbtName('LevelName'), nbtName(levelName), Buffer.from([0, 0])
]))

async function setup(t, opts = {}){
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ion-worldshare-'))
    t.after(() => fs.remove(root))
    const game = path.join(root, 'instances', 'pack')
    const save = path.join(game, 'saves', 'Castle')
    await fs.outputFile(path.join(save, 'level.dat'), levelDat('My Castle'))
    await fs.outputFile(path.join(save, 'region', 'r.0.0.mca'), Buffer.alloc(40000, 5))
    await fs.outputFile(path.join(save, 'icon.png'), Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47]), Buffer.from('rest')]))
    const share = createWorldShare({
        tempDir: path.join(root, 'tmp'),
        siteOrigin: () => SITE,
        siteUrl: () => SITE,
        fetch: opts.fetch ?? (async () => { throw new Error('no network in tests') }),
        dirsInUse: opts.dirsInUse
    })
    return { root, game, save, share, sources: [{ id: 'pack', label: 'My Pack', dir: game }] }
}

const get = (share, url, headers = {}) => share.respond(new Request(url, { headers: { origin: SITE, ...headers } }))

test('parseRange', () => {
    assert.equal(parseRange(null, 100), null)
    assert.deepEqual(parseRange('bytes=0-9', 100), { start: 0, end: 9 })
    assert.deepEqual(parseRange('bytes=90-', 100), { start: 90, end: 99 })
    assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 })
    assert.deepEqual(parseRange('bytes=-500', 100), { start: 0, end: 99 })
    assert.deepEqual(parseRange('bytes=50-500', 100), { start: 50, end: 99 })
    for(const bad of ['bytes=100-', 'bytes=5-2', 'bytes=-', 'bytes=-0', 'bytes=0-1,5-6', 'items=0-1', 'bytes=a-b']) assert.equal(parseRange(bad, 100), false, bad)
})

test('isExportUrl pins the host and the path', () => {
    const ok = 'https://api.ion.example/media/build/download/tkt_1/Castle.zip'
    assert.equal(isExportUrl(ok, SITE), true)
    assert.equal(isExportUrl('https://ion.example/media/build/download/t/a.zip', SITE), true)
    assert.equal(isExportUrl('https://api.ion.example/media/build/download/t/a.zip', 'https://beta.ion.example'), true)
    for(const bad of [
        'http://api.ion.example/media/build/download/t/a.zip',
        'https://evil.example/media/build/download/t/a.zip',
        'https://ion.example.evil.com/media/build/download/t/a.zip',
        'https://notion.example/media/build/download/t/a.zip',
        'https://api.ion.example/media/build/download/t/../../x/a.zip',
        'https://api.ion.example/media/build/download/t/a.exe',
        'https://api.ion.example/other/a.zip',
        'https://user:pw@api.ion.example/media/build/download/t/a.zip',
        'file:///media/build/download/t/a.zip',
        'not a url', '', null
    ]) assert.equal(isExportUrl(bad, SITE), false, String(bad))
    // A site on localhost may download from localhost, over http.
    assert.equal(isExportUrl('http://localhost:1337/media/build/download/t/a.zip', 'http://localhost:5173'), true)
    assert.equal(isExportUrl('http://api.ion.example/media/build/download/t/a.zip', 'http://localhost:5173'), false)
})

test('retryAfterMs', () => {
    assert.equal(retryAfterMs('5'), 5000)
    assert.equal(retryAfterMs(null), null)
    assert.equal(retryAfterMs('soon'), null)
    assert.equal(retryAfterMs(new Date(10000).toUTCString(), 4000), 6000)
})

test('list names worlds by key, with size and icon, and nothing path-like', async t => {
    const { share, sources, root } = await setup(t)
    const [world, ...rest] = await share.list(sources)
    assert.equal(rest.length, 0)
    assert.match(world.id, /^[0-9a-f]{24}$/)
    assert.equal(world.name, 'My Castle')
    assert.equal(world.instance, 'My Pack')
    assert.ok(world.sizeBytes > 40000)
    assert.ok(world.icon.startsWith('data:image/png;base64,'))
    assert.ok(!JSON.stringify(world).includes(root))
    assert.deepEqual(Object.keys(world).sort(), ['gameType', 'icon', 'id', 'instance', 'lastPlayed', 'mcVersion', 'name', 'sizeBytes'])
})

test('a world is packed only when opened, served in ranges to the site, and gone when closed', async t => {
    const { share, sources, root } = await setup(t)
    const [world] = await share.list(sources)
    assert.deepEqual(await fs.readdir(path.join(root, 'tmp')).catch(() => []), [])

    const progress = []
    const opened = await share.openWorld(world.id, 7, (done, total) => progress.push([done, total]))
    assert.match(opened.url, /^ionworld:\/\/local\/[0-9a-f]{48}\/world\.zip$/)
    assert.equal(opened.name, 'My Castle')
    assert.ok(progress.length > 0)
    assert.ok(!opened.url.includes(world.id))
    const zipFile = path.join(root, 'tmp', (await fs.readdir(path.join(root, 'tmp')))[0])
    const bytes = await fs.readFile(zipFile)
    assert.equal(opened.size, bytes.length)
    assert.deepEqual(new AdmZip(zipFile).getEntries().map(e => e.entryName).sort(), ['icon.png', 'level.dat', 'region/r.0.0.mca'])

    // The same world asked for again by the same tab is the same zip.
    assert.deepEqual(await share.openWorld(world.id, 7), opened)

    const part = await get(share, opened.url, { range: 'bytes=10-109' })
    assert.equal(part.status, 206)
    assert.equal(part.headers.get('content-range'), `bytes 10-109/${opened.size}`)
    assert.equal(part.headers.get('content-length'), '100')
    assert.equal(part.headers.get('access-control-allow-origin'), SITE)
    assert.ok(part.headers.get('access-control-expose-headers').includes('Content-Range'))
    assert.ok(Buffer.from(await part.arrayBuffer()).equals(bytes.subarray(10, 110)))

    const tail = await get(share, opened.url, { range: 'bytes=-22' })
    assert.ok(Buffer.from(await tail.arrayBuffer()).equals(bytes.subarray(bytes.length - 22)))

    const whole = await get(share, opened.url)
    assert.equal(whole.status, 200)
    assert.ok(Buffer.from(await whole.arrayBuffer()).equals(bytes))

    const past = await get(share, opened.url, { range: `bytes=${opened.size}-` })
    assert.equal(past.status, 416)
    assert.equal(past.headers.get('content-range'), `bytes */${opened.size}`)

    const head = share.respond(new Request(opened.url, { method: 'HEAD', headers: { origin: SITE } }))
    assert.equal(head.status, 200)
    assert.equal(head.headers.get('content-length'), String(opened.size))
    const preflight = share.respond(new Request(opened.url, { method: 'OPTIONS', headers: { origin: SITE } }))
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers.get('access-control-allow-headers'), 'Range')

    // Only the site, only the token.
    assert.equal((await get(share, opened.url, { origin: 'https://evil.example' })).status, 403)
    assert.equal(share.respond(new Request(opened.url, { headers: { referer: 'https://evil.example/page' } })).status, 403)
    assert.equal(share.respond(new Request(opened.url, { headers: { referer: 'nonsense' } })).status, 403)
    // Chromium names the page, not an Origin; a request that names neither still needs the token.
    assert.equal(share.respond(new Request(opened.url, { headers: { referer: `${SITE}/build`, range: 'bytes=0-0' } })).status, 206)
    assert.equal(share.respond(new Request(opened.url, { headers: { range: 'bytes=0-0' } })).status, 206)
    assert.equal((await get(share, opened.url.replace(/[0-9a-f]{48}/, 'a'.repeat(48)))).status, 404)
    assert.equal((await get(share, opened.url.replace('local', 'other'))).status, 404)
    assert.equal(share.respond(new Request(opened.url, { method: 'POST', headers: { origin: SITE } })).status, 405)

    // Another tab closing the world does not take it from this one.
    share.closeWorld(world.id, 8)
    assert.equal((await get(share, opened.url, { range: 'bytes=0-0' })).status, 206)
    share.closeWorld(world.id, 7)
    assert.equal((await get(share, opened.url)).status, 404)
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(await fs.pathExists(zipFile), false)
})

test('a second world waits its turn while one is being packed', async t => {
    const { share, sources, game } = await setup(t)
    await fs.outputFile(path.join(game, 'saves', 'Other', 'level.dat'), levelDat('Other'))
    const worlds = await share.list(sources)
    assert.equal(worlds.length, 2)
    const first = share.openWorld(worlds[0].id, 1)
    assert.deepEqual(await share.openWorld(worlds[1].id, 1), { error: 'busy' })
    assert.ok((await first).url)
    assert.ok((await share.openWorld(worlds[1].id, 1)).url)
})

test('closing a world, or leaving the page, stops it being packed, and the next one starts fresh', async t => {
    const { share, sources, save, root } = await setup(t)
    for(let i = 0; i < 6; i++) await fs.outputFile(path.join(save, 'region', `r.${i}.9.mca`), Buffer.alloc(1024 * 1024, i))
    const [world] = await share.list(sources)
    const zips = async () => (await fs.readdir(path.join(root, 'tmp'))).length
    const total = world.sizeBytes

    for(const leave of [() => share.closeWorld(world.id, 1), () => share.closeOwner(1)]){
        let read = 0
        const first = share.openWorld(world.id, 1, done => {
            if(read === 0) leave()
            read = done
        })
        assert.deepEqual(await first, { error: 'failed' })
        assert.ok(read < total, 'it stopped before the end')
        assert.equal(share.openCount(), 0)
        assert.equal(await zips(), 0)
    }

    // Closed and picked again before the stopped one is cleaned up: not busy, and complete.
    let again
    const stopped = share.openWorld(world.id, 1, () => {
        if(again) return
        share.closeWorld(world.id, 1)
        again = share.openWorld(world.id, 1)
    })
    assert.deepEqual(await stopped, { error: 'failed' })
    const opened = await again
    assert.ok(opened.size > total)
    assert.equal(await zips(), 1)

    // Another tab cannot stop it.
    share.closeWorld(world.id, 1)
    let asked = false
    const other = await share.openWorld(world.id, 1, () => { if(!asked){ asked = true; share.closeWorld(world.id, 2); share.closeOwner(2) } })
    assert.ok(other.url)
})

test('a tab that leaves takes its zips with it', async t => {
    const { share, sources } = await setup(t)
    const [world] = await share.list(sources)
    const opened = await share.openWorld(world.id, 3)
    assert.equal(share.openCount(), 1)
    share.closeOwner(4)
    assert.equal(share.openCount(), 1)
    share.closeOwner(3)
    assert.equal(share.openCount(), 0)
    assert.equal((await get(share, opened.url)).status, 404)
})

test('openWorld refuses a world that was not listed, is gone, or is being played', async t => {
    const { share, sources, save, game } = await setup(t, { dirsInUse: async () => new Set([process.platform === 'win32' ? game.toLowerCase() : game]) })
    assert.deepEqual(await share.openWorld('0'.repeat(24), 1), { error: 'gone' })
    assert.deepEqual(await share.openWorld('../../etc', 1), { error: 'gone' })
    const [world] = await share.list(sources)
    assert.deepEqual(await share.openWorld(world.id, 1), { error: 'in_use' })
    await fs.remove(save)
    assert.deepEqual(await share.openWorld(world.id, 1), { error: 'gone' })
    assert.equal(share.openCount(), 0)
})

/* saveWorld */

function exportZip(){
    const zip = new AdmZip()
    zip.addFile('level.dat', levelDat('Exported'))
    zip.addFile('region/r.0.0.mca', Buffer.alloc(20000, 2))
    return zip.toBuffer()
}
const EXPORT_URL = 'https://api.ion.example/media/build/download/tkt/Exported.zip'
const answer = (body, init = {}) => new Response(body, { status: 200, ...init, headers: { ...(body ? { 'content-length': String(body.length) } : {}), ...init.headers } })

test('saveWorld downloads an export into a new save and cleans up', async t => {
    const calls = []
    const body = exportZip()
    const { share, game, root } = await setup(t, { fetch: async (url, init) => { calls.push([url, init]); return answer(body) } })
    const progress = []
    const res = await share.saveWorld({ url: EXPORT_URL, name: 'Exported' }, game, (done, total) => progress.push([done, total]))
    assert.deepEqual(res, { ok: true, folder: 'Exported' })
    assert.ok(await fs.pathExists(path.join(game, 'saves', 'Exported', 'region', 'r.0.0.mca')))
    assert.deepEqual(progress.at(-1), [body.length, body.length])
    assert.equal(calls[0][1].redirect, 'error')
    assert.deepEqual(await fs.readdir(path.join(root, 'tmp')), [])

    // A second time it does not write over the first.
    assert.deepEqual(await share.saveWorld({ url: EXPORT_URL, name: 'Exported' }, game), { ok: true, folder: 'Exported (2)' })
    // Nor over a save the player already had.
    assert.deepEqual(await share.saveWorld({ url: EXPORT_URL, name: 'Castle' }, game), { ok: true, folder: 'Castle (2)' })
})

test('saveWorld never fetches an address that is not the site\'s export', async t => {
    let fetched = 0
    const { share, game } = await setup(t, { fetch: async () => { fetched++; return answer(exportZip()) } })
    for(const url of ['https://evil.example/media/build/download/t/a.zip', 'https://api.ion.example/admin', 'file:///etc/passwd', undefined]){
        assert.deepEqual(await share.saveWorld({ url, name: 'X' }, game), { ok: false, reason: 'bad_url' })
    }
    assert.equal(fetched, 0)
})

test('saveWorld says why a download did not become a world', async t => {
    let next
    const { share, game, root } = await setup(t, { fetch: async () => next() })
    const save = () => share.saveWorld({ url: EXPORT_URL, name: 'New' }, game)

    for(const status of [403, 404, 410]){
        next = () => new Response(null, { status })
        assert.deepEqual(await save(), { ok: false, reason: 'expired' })
    }
    next = () => new Response(null, { status: 500 })
    assert.deepEqual(await save(), { ok: false, reason: 'failed' })
    next = () => new Response(null, { status: 429, headers: { 'retry-after': '3600' } })
    assert.deepEqual(await save(), { ok: false, reason: 'failed' })
    next = () => answer(Buffer.from('this is not a zip, it only says it is one'))
    assert.deepEqual(await save(), { ok: false, reason: 'bad_zip' })
    next = () => new Response(Buffer.from('x'), { status: 200, headers: { 'content-length': String(9 * 1024 * 1024 * 1024) } })
    assert.deepEqual(await save(), { ok: false, reason: 'too_large' })
    next = () => { throw new Error('offline') }
    assert.deepEqual(await save(), { ok: false, reason: 'failed' })

    assert.equal(await fs.pathExists(path.join(game, 'saves', 'New')), false)
    assert.deepEqual(await fs.readdir(path.join(root, 'tmp')), [])
    assert.deepEqual((await fs.readdir(game)).sort(), ['saves'])
})

test('saveWorld waits out one short 429, and does one save at a time', async t => {
    let n = 0
    let release
    const gate = new Promise(resolve => { release = resolve })
    const { share, game } = await setup(t, { fetch: async () => {
        n++
        if(n === 1) return new Response(null, { status: 429, headers: { 'retry-after': '0' } })
        await gate
        return answer(exportZip())
    } })
    const first = share.saveWorld({ url: EXPORT_URL, name: 'Once' }, game)
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.deepEqual(await share.saveWorld({ url: EXPORT_URL, name: 'Twice' }, game), { ok: false, reason: 'busy' })
    release()
    assert.deepEqual(await first, { ok: true, folder: 'Once' })
    assert.equal(n, 2)
})

/* Schematics */

const SCHEM_URL = 'https://api.ion.example/media/build/schematic/abcdefghij0123456789/castle.schem'

test('isSchematicUrl, isSchematicName and schematicFileName', () => {
    assert.equal(isSchematicUrl(SCHEM_URL, SITE), true)
    assert.equal(isSchematicUrl(SCHEM_URL.replace('.schem', '.schematic'), SITE), true)
    for(const bad of [
        SCHEM_URL + '?x=1',
        SCHEM_URL.replace('api.ion.example', 'evil.example'),
        SCHEM_URL.replace('https:', 'http:'),
        SCHEM_URL.replace('.schem', '.exe'),
        'https://api.ion.example/media/build/schematic/short/castle.schem',
        'https://api.ion.example/media/build/download/tkt/Castle.zip'
    ]) assert.equal(isSchematicUrl(bad, SITE), false, bad)

    for(const ok of ['a.schem', 'Big Castle.SCHEMATIC', 'tower.litematic']) assert.equal(isSchematicName(ok), true, ok)
    for(const bad of ['a.zip', '.schem', 'schem', 'a.schem.exe', '', null]) assert.equal(isSchematicName(bad), false, String(bad))

    assert.equal(schematicFileName('My Big Castle.schem'), 'My-Big-Castle.schem')
    assert.equal(schematicFileName('../../etc/passwd.schem'), 'passwd.schem')
    assert.equal(schematicFileName('C:\\Users\\x\\tower.litematic'), 'tower.litematic')
    assert.equal(schematicFileName('a<b>:c?.schematic'), 'a_b__c_.schematic')
    assert.equal(schematicFileName('...schem'), 'schematic.schem')
    assert.equal(schematicFileName('noext'), 'noext.schem')
})

test('dropped schematics wait for a page, are served to it, and go when it is done', async t => {
    const { share, root } = await setup(t)
    const a = path.join(root, 'drop', 'Castle Gate.schem')
    const b = path.join(root, 'drop', 'notes.txt')
    const c = path.join(root, 'drop', 'tower.litematic')
    await fs.outputFile(a, Buffer.alloc(5000, 6))
    await fs.outputFile(b, 'not a schematic')
    await fs.outputFile(c, Buffer.alloc(0))

    const offered = await share.offerFiles([a, b, c, path.join(root, 'drop', 'missing.schem')])
    assert.equal(offered.taken, 2)
    assert.deepEqual(offered.refused, [{ name: 'notes.txt', reason: 'unsupported' }, { name: 'missing.schem', reason: 'failed' }])
    assert.equal(share.waitingFiles(), 2)

    const files = share.takeFiles(5)
    assert.deepEqual(files.map(f => [f.name, f.size]), [['Castle Gate.schem', 5000], ['tower.litematic', 0]])
    assert.match(files[0].url, /^ionworld:\/\/local\/[0-9a-f]{48}\/Castle%20Gate\.schem$/)
    assert.ok(!JSON.stringify(files).includes(root))
    // Taken once: a second page gets nothing.
    assert.deepEqual(share.takeFiles(6), [])
    assert.equal(share.waitingFiles(), 0)

    const whole = await get(share, files[0].url)
    assert.equal(whole.status, 200)
    assert.equal(whole.headers.get('content-type'), 'application/octet-stream')
    assert.equal((await whole.arrayBuffer()).byteLength, 5000)
    assert.equal((await get(share, files[0].url, { range: 'bytes=0-9' })).status, 206)
    const empty = await get(share, files[1].url)
    assert.equal(empty.status, 200)
    assert.equal(empty.headers.get('content-length'), '0')

    // The copy is the launcher's: the dropped file can go.
    await fs.remove(a)
    assert.equal((await get(share, files[0].url)).status, 200)

    share.closeFile(files[0].id, 6)
    assert.equal((await get(share, files[0].url)).status, 200)
    share.closeFile(files[0].id, 5)
    assert.equal((await get(share, files[0].url)).status, 404)
    share.closeOwner(5)
    assert.equal(share.openCount(), 0)
})

test('a dropped file nobody has taken does not answer yet', async t => {
    const { share, root } = await setup(t)
    const a = path.join(root, 'drop', 'a.schem')
    await fs.outputFile(a, 'x')
    await share.offerFiles([a])
    const token = (await fs.readdir(path.join(root, 'tmp')))[0].replace('.file', '')
    assert.equal((await get(share, `ionworld://local/${token}/a.schem`)).status, 404)
    share.takeFiles(1)
    assert.equal((await get(share, `ionworld://local/${token}/a.schem`)).status, 200)
})

test('saveSchematic writes into WorldEdit\'s folder, or Litematica\'s when only that is there, and never over a file', async t => {
    const body = Buffer.alloc(3000, 8)
    let fetched = 0
    const { share, game, root } = await setup(t, { fetch: async () => { fetched++; return answer(body) } })
    const first = await share.saveSchematic({ url: SCHEM_URL, name: 'Castle Gate' }, game)
    assert.deepEqual(first, { ok: true, file: 'Castle-Gate.schem', folder: 'worldedit' })
    assert.ok((await fs.readFile(path.join(game, 'config', 'worldedit', 'schematics', 'Castle-Gate.schem'))).equals(body))
    assert.deepEqual(await share.saveSchematic({ url: SCHEM_URL, name: 'Castle Gate.schem' }, game), { ok: true, file: 'Castle-Gate-2.schem', folder: 'worldedit' })

    const lite = path.join(root, 'instances', 'lite')
    await fs.ensureDir(path.join(lite, 'schematics'))
    assert.deepEqual(await share.saveSchematic({ url: SCHEM_URL, name: 'x' }, lite), { ok: true, file: 'x.schem', folder: 'litematica' })
    assert.ok(await fs.pathExists(path.join(lite, 'schematics', 'x.schem')))

    assert.deepEqual(await share.saveSchematic({ url: 'https://evil.example/media/build/schematic/abcdefghij0123456789/a.schem', name: 'x' }, game), { ok: false, reason: 'bad_url' })
    assert.equal(fetched, 3)
    assert.deepEqual(await fs.readdir(path.join(root, 'tmp')), [])
})

test('saveSchematic refuses a file past its limit and an expired link', async t => {
    let next
    const { share, game } = await setup(t, { fetch: async () => next() })
    next = () => new Response(Buffer.from('x'), { status: 200, headers: { 'content-length': String(65 * 1024 * 1024) } })
    assert.deepEqual(await share.saveSchematic({ url: SCHEM_URL, name: 'x' }, game), { ok: false, reason: 'too_large' })
    next = () => new Response(null, { status: 410 })
    assert.deepEqual(await share.saveSchematic({ url: SCHEM_URL, name: 'x' }, game), { ok: false, reason: 'expired' })
    assert.deepEqual(await fs.readdir(path.join(game, 'config', 'worldedit', 'schematics')), [])
})
