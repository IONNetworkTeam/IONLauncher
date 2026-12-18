const { test } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('crypto')
const fs = require('fs')
const fsp = require('fs/promises')
const http = require('http')
const os = require('os')
const path = require('path')

const { createVerifiedFiles } = require('../app/assets/js/launch/verifiedfiles')
const { downloadAll, createRateMeter, isRetryable } = require('../app/assets/js/launch/downloader')
const { withCache, _FileUtils } = require('../app/assets/js/launch/gamefiles')

const sha1 = b => crypto.createHash('sha1').update(b).digest('hex')
const md5 = b => crypto.createHash('md5').update(b).digest('hex')

async function tmp(){
    return fsp.mkdtemp(path.join(os.tmpdir(), 'ion-launch-'))
}

/* Verified-file cache */

test('a verified file is hashed once, then answered from the cache', async () => {
    const dir = await tmp()
    const f = path.join(dir, 'a.jar')
    await fsp.writeFile(f, 'hello')
    const cache = createVerifiedFiles(path.join(dir, 'cache.json'))
    assert.equal(await cache.check(f, 'sha1', sha1('hello')), true)
    assert.equal(await cache.check(f, 'sha1', sha1('hello')), true)
    assert.deepEqual(cache.stats(), { cached: 1, hashed: 1 })
})

test('a changed file is hashed again and fails', async () => {
    const dir = await tmp()
    const f = path.join(dir, 'a.jar')
    await fsp.writeFile(f, 'hello')
    const cache = createVerifiedFiles(path.join(dir, 'cache.json'))
    assert.equal(await cache.check(f, 'sha1', sha1('hello')), true)
    await fsp.writeFile(f, 'hellp')
    assert.equal(await cache.check(f, 'sha1', sha1('hello')), false)
})

test('a missing file fails, and no hash means existing is enough', async () => {
    const dir = await tmp()
    const cache = createVerifiedFiles(path.join(dir, 'cache.json'))
    assert.equal(await cache.check(path.join(dir, 'nope'), 'sha1', 'x'), false)
    const f = path.join(dir, 'b')
    await fsp.writeFile(f, '1')
    assert.equal(await cache.check(f, 'md5', null), true)
})

test('force hashes even a cached file', async () => {
    const dir = await tmp()
    const f = path.join(dir, 'a.jar')
    await fsp.writeFile(f, 'x')
    const cache = createVerifiedFiles(path.join(dir, 'cache.json'))
    await cache.check(f, 'md5', md5('x'))
    await cache.check(f, 'md5', md5('x'), { force: true })
    assert.equal(cache.stats().hashed, 2)
})

test('the cache survives a restart and ignores a broken file', async () => {
    const dir = await tmp()
    const f = path.join(dir, 'a.jar')
    const store = path.join(dir, 'cache.json')
    await fsp.writeFile(f, 'data')
    const one = createVerifiedFiles(store)
    await one.check(f, 'sha1', sha1('data'))
    await one.save()
    const two = createVerifiedFiles(store)
    assert.equal(await two.check(f, 'sha1', sha1('data')), true)
    assert.deepEqual(two.stats(), { cached: 1, hashed: 0 })

    await fsp.writeFile(store, '{not json')
    const three = createVerifiedFiles(store)
    assert.equal(await three.check(f, 'sha1', sha1('data')), true)
    assert.equal(three.stats().hashed, 1)
})

test('the same path verified against another hash is not taken from the cache', async () => {
    const dir = await tmp()
    const f = path.join(dir, 'a.jar')
    await fsp.writeFile(f, 'data')
    const cache = createVerifiedFiles(path.join(dir, 'cache.json'))
    await cache.check(f, 'sha1', sha1('data'))
    assert.equal(await cache.check(f, 'sha1', sha1('other')), false)
})

/* helios-core hook */

test('helios-core\'s hash checks go through the cache while it is installed', async () => {
    const dir = await tmp()
    const f = path.join(dir, 'a.jar')
    await fsp.writeFile(f, 'mod')
    const cache = createVerifiedFiles(path.join(dir, 'cache.json'))
    const original = _FileUtils.validateLocalFile
    await withCache(cache, {}, async () => {
        // This is how helios-core's processors call it: through the module export.
        assert.equal(await _FileUtils.validateLocalFile(f, 'md5', md5('mod')), true)
        assert.equal(await _FileUtils.validateLocalFile(f, 'md5', md5('mod')), true)
    })
    assert.equal(cache.stats().cached, 1)
    assert.equal(_FileUtils.validateLocalFile, original)
})

test('helios-core\'s DistributionIndexProcessor validates through the cache', async () => {
    const { HeliosDistribution } = require('helios-core/common')
    const { DistributionIndexProcessor } = require('helios-core/dl')
    const dir = await tmp()
    const raw = {
        version: '1.0.0', rss: '', discord: null,
        servers: [{
            id: 'pack', name: 'Pack', description: '', icon: '', version: '1', address: 'localhost:25565',
            minecraftVersion: '1.21.1', mainServer: true, autoconnect: false, javaOptions: {},
            modules: [{ id: 'com.example:mod:1.0', name: 'Mod', type: 'FabricMod', artifact: { size: 3, MD5: md5('mod'), url: 'http://x/mod.jar' } }]
        }]
    }
    const distro = new HeliosDistribution(raw, path.join(dir, 'common'), path.join(dir, 'instances'))
    const mod = distro.getServerById('pack').modules[0]
    await fsp.mkdir(path.dirname(mod.getPath()), { recursive: true })
    await fsp.writeFile(mod.getPath(), 'mod')
    const cache = createVerifiedFiles(path.join(dir, 'cache.json'))
    const proc = new DistributionIndexProcessor(path.join(dir, 'common'), distro, 'pack')
    for(let i = 0; i < 2; i++){
        const res = await withCache(cache, {}, () => proc.validate(async () => {}))
        assert.equal(res.distribution.length, 0)
    }
    // If this fails, helios-core no longer calls validateLocalFile through its export and the
    // cache does nothing: see gamefiles.js.
    assert.deepEqual(cache.stats(), { cached: 1, hashed: 1 })
})

/* Downloader */

function serve(files, { failFirst = {}, noRange = false } = {}){
    const hits = {}
    const server = http.createServer((req, res) => {
        const name = req.url.slice(1)
        hits[name] = (hits[name] || 0) + 1
        if(failFirst[name] && hits[name] <= failFirst[name].times){
            res.statusCode = failFirst[name].status
            return res.end('no')
        }
        const body = files[name]
        if(body == null){ res.statusCode = 404; return res.end() }
        const range = /bytes=(\d+)-/.exec(req.headers.range || '')
        if(range && !noRange){
            const start = Number(range[1])
            res.statusCode = 206
            res.setHeader('content-range', `bytes ${start}-${body.length - 1}/${body.length}`)
            return res.end(body.subarray(start))
        }
        res.end(body)
    })
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
        url: n => `http://127.0.0.1:${server.address().port}/${n}`,
        hits,
        close: () => new Promise(r => server.close(r))
    })))
}

function asset(dir, srv, name, body, extra = {}){
    return { id: name, url: srv.url(name), path: path.join(dir, 'sub', name), size: body.length, hash: sha1(body), algo: 'sha1', ...extra }
}

test('downloads every file into place and reports the total', async () => {
    const dir = await tmp()
    const files = { a: Buffer.from('aaaa'), b: Buffer.from('bbbbbbbb'), c: Buffer.alloc(200000, 7) }
    const srv = await serve(files)
    try {
        const seen = []
        const res = await downloadAll(Object.entries(files).map(([n, b]) => asset(dir, srv, n, b)), { onProgress: p => seen.push(p) })
        assert.equal(res.received, 4 + 8 + 200000)
        for(const [n, b] of Object.entries(files)) assert.deepEqual(await fsp.readFile(path.join(dir, 'sub', n)), b)
        const last = seen.at(-1)
        assert.equal(last.received, last.total)
        assert.equal(last.filesDone, 3)
        assert.equal(fs.existsSync(path.join(dir, 'sub', 'a.part')), false)
    } finally {
        await srv.close()
    }
})

test('a server error is retried, a 404 is not', async () => {
    const dir = await tmp()
    const srv = await serve({ a: Buffer.from('ok') }, { failFirst: { a: { times: 2, status: 503 } } })
    try {
        await downloadAll([asset(dir, srv, 'a', Buffer.from('ok'))], { backoff: () => 1 })
        assert.equal(srv.hits.a, 3)
        await assert.rejects(downloadAll([asset(dir, srv, 'gone', Buffer.from('x'))], { backoff: () => 1 }), /404/)
        assert.equal(srv.hits.gone, 1)
    } finally {
        await srv.close()
    }
})

test('a file that keeps arriving damaged fails and leaves nothing behind', async () => {
    const dir = await tmp()
    const srv = await serve({ a: Buffer.from('evil') })
    try {
        const a = asset(dir, srv, 'a', Buffer.from('good'))
        await assert.rejects(downloadAll([a], { backoff: () => 1, retries: 2 }), /damaged/)
        assert.equal(srv.hits.a, 3)
        assert.equal(fs.existsSync(a.path), false)
        assert.equal(fs.existsSync(`${a.path}.part`), false)
    } finally {
        await srv.close()
    }
})

test('a .part left behind is continued with a range request', async () => {
    const dir = await tmp()
    const body = Buffer.from('0123456789abcdef')
    const srv = await serve({ big: body })
    try {
        const a = asset(dir, srv, 'big', body)
        await fsp.mkdir(path.dirname(a.path), { recursive: true })
        await fsp.writeFile(`${a.path}.part`, body.subarray(0, 6))
        await downloadAll([a])
        assert.deepEqual(await fsp.readFile(a.path), body)
    } finally {
        await srv.close()
    }
})

test('a server that ignores the range sends the whole file, which still ends up right', async () => {
    const dir = await tmp()
    const body = Buffer.from('0123456789abcdef')
    const srv = await serve({ big: body }, { noRange: true })
    try {
        const a = asset(dir, srv, 'big', body)
        await fsp.mkdir(path.dirname(a.path), { recursive: true })
        await fsp.writeFile(`${a.path}.part`, body.subarray(0, 6))
        await downloadAll([a])
        assert.deepEqual(await fsp.readFile(a.path), body)
    } finally {
        await srv.close()
    }
})

test('cancelling stops the download with an AbortError', async () => {
    const dir = await tmp()
    const controller = new AbortController()
    // A server that never finishes.
    const server = http.createServer((req, res) => { res.write('x') })
    await new Promise(r => server.listen(0, '127.0.0.1', r))
    try {
        const a = { id: 'slow', url: `http://127.0.0.1:${server.address().port}/slow`, path: path.join(dir, 'slow'), size: 100, hash: 'x', algo: 'sha1' }
        setTimeout(() => controller.abort(), 100)
        await assert.rejects(downloadAll([a], { signal: controller.signal }), e => e.name === 'AbortError')
    } finally {
        server.closeAllConnections()
        await new Promise(r => server.close(r))
    }
})

test('the rate meter averages over its window', () => {
    const m = createRateMeter(4000)
    m.add(1000, 0)
    m.add(1000, 1000)
    m.add(1000, 2000)
    assert.equal(Math.round(m.rate(2000)), 1500)
    assert.equal(m.rate(10000) < 1000, true)
})

test('what is worth retrying', () => {
    assert.equal(isRetryable({ code: 'ECONNRESET' }), true)
    assert.equal(isRetryable({ response: { statusCode: 502 } }), true)
    assert.equal(isRetryable({ response: { statusCode: 404 } }), false)
    assert.equal(isRetryable({ name: 'AbortError' }), false)
    assert.equal(isRetryable({ hashMismatch: true }), true)
})
