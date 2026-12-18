const { test, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('crypto')
const fs = require('fs-extra')
const os = require('os')
const path = require('path')
const AdmZip = require('adm-zip')

const Laby = require('../app/assets/js/labymod')

let root

beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'labymod-test-'))
})

afterEach(async () => {
    await fs.remove(root)
})

/** An addon jar with the given addon.json. */
function addonJar(info){
    const zip = new AdmZip()
    zip.addFile('addon.json', Buffer.from(JSON.stringify(info)))
    zip.addFile('de/ionnetwork/client/laby/IonClientAddon.class', Buffer.from('x'))
    return zip.toBuffer()
}

const ION = (version, compatibleMinecraftVersions = '1.8.9,1.21.1') => addonJar({ namespace: 'ionclient', version, compatibleMinecraftVersions })

/** A findLabyMod result with profiles under root. */
function laby(...versions){
    return { dataDir: root, instances: versions.map((v, i) => ({ id: `p${i}`, name: `P${i}`, minecraftVersion: v, addonsDir: path.join(root, `p${i}`, 'addons') })) }
}

function release(tag, { prerelease = false, draft = false, asset = true } = {}){
    return {
        tag_name: tag,
        prerelease,
        draft,
        assets: [
            { name: `ionclient-${tag.slice(1)}-forge-1.8.9.jar`, size: 1, browser_download_url: 'https://x/forge.jar' },
            ...(asset ? [{ name: `ionclient-${tag.slice(1)}-labymod.jar`, size: 10, browser_download_url: `https://x/${tag}.jar`, digest: 'sha256:abc' }] : [])
        ]
    }
}

/** A Laby Launcher data folder with the given profiles, as the Flatpak lays it out. */
async function labyData(instances){
    const dataDir = path.join(root, '.var', 'app', 'net.labymod.LabyMod', 'data', 'LabyMod')
    await fs.outputJson(path.join(dataDir, 'instances.json'), { formatVersion: 1, instances })
    return dataDir
}

const PROFILE = (uid, version, type = 'labymod') => ({ uid, name: `${version} profile`, type, components: [{ uid: 'net.minecraft', version }] })

test('finds Laby Launcher profiles in its data folder', async () => {
    const where = { home: root, env: {}, platform: 'linux' }
    assert.equal(await Laby.findLabyMod(where), null)
    const dataDir = await labyData([{ ...PROFILE('a-1', '1.8.9'), shareAddons: false }, PROFILE('b-2', 'latest-release'), PROFILE('c-3', '1.21.1', 'vanilla'), { uid: '../evil', type: 'labymod' }])
    assert.deepEqual(await Laby.findLabyMod(where), {
        dataDir,
        instances: [
            { id: 'a-1', name: '1.8.9 profile', minecraftVersion: '1.8.9', addonsDir: path.join(dataDir, 'instances', 'a-1', 'addons') },
            { id: 'b-2', name: 'latest-release profile', minecraftVersion: 'latest-release', addonsDir: path.join(root, '.minecraft', 'labymod-neo', 'addons') }
        ]
    })
})

test('profiles that share addons read them from the game folder\'s labymod-neo', async () => {
    const dataDir = await labyData([
        PROFILE('a-1', '1.8.9'),
        { ...PROFILE('b-2', '1.8.9'), separateGameDirectory: true, gameDirectory: path.join(root, 'own') },
        { ...PROFILE('c-3', '1.21.1'), addonsInInstanceDir: true },
        { ...PROFILE('d-4', '1.21.1'), separateGameDirectory: true, shareAddons: false }
    ])
    const dirs = async where => (await Laby.findLabyMod(where)).instances.map(i => i.addonsDir)
    assert.deepEqual(await dirs({ home: root, env: {}, platform: 'linux' }), [
        path.join(root, '.minecraft', 'labymod-neo', 'addons'),
        path.join(root, 'own', 'labymod-neo', 'addons'),
        path.join(dataDir, 'instances', 'c-3', 'addons'),
        path.join(root, '.minecraft', 'labymod-neo', 'addons')
    ])
    await fs.outputJson(path.join(dataDir, 'launcher-config.json'), { gameDirectory: path.join(root, 'games') })
    assert.equal((await dirs({ home: root, env: {}, platform: 'linux' }))[0], path.join(root, 'games', 'labymod-neo', 'addons'))
})

test('falls back to the shared labymod-neo folder of older setups', async () => {
    if(process.platform !== 'linux') return
    await fs.mkdirp(path.join(root, '.minecraft', 'labymod-neo'))
    const laby = await Laby.findLabyMod({ home: root, env: {}, platform: 'linux' })
    assert.deepEqual(laby.instances, [{ id: 'labymod-neo', name: 'LabyMod', minecraftVersion: null, addonsDir: path.join(root, '.minecraft', 'labymod-neo', 'addons') }])
})

test('data folder candidates per platform', () => {
    assert.deepEqual(Laby.labyDataCandidates('/h', { XDG_DATA_HOME: '/x' }, 'linux'), ['/h/.var/app/net.labymod.LabyMod/data/LabyMod', '/x/LabyMod'])
    assert.deepEqual(Laby.labyDataCandidates('/h', {}, 'linux')[1], '/h/.local/share/LabyMod')
    assert.equal(Laby.labyDataCandidates('/h', {}, 'darwin')[0], '/h/Library/Application Support/LabyMod')
})

test('supportsVersion reads LabyMod version specs', () => {
    assert.ok(Laby.supportsVersion('1.8.9,1.21.1', '1.8.9'))
    assert.ok(Laby.supportsVersion('1.8.9,1.21.1', '1.21.1'))
    assert.ok(!Laby.supportsVersion('1.8.9,1.21.1', '1.21.4'))
    assert.ok(!Laby.supportsVersion('1.8.9,1.21.1', 'latest-release'))
    assert.ok(Laby.supportsVersion('1.16.5<1.19.2', '1.18.2'))
    assert.ok(!Laby.supportsVersion('1.16.5<1.19.2', '1.20.1'))
    assert.ok(Laby.supportsVersion('1.18.2<*', '1.21.10'))
    assert.ok(Laby.supportsVersion('*', 'latest-release'))
    assert.ok(Laby.supportsVersion('1.8.9', null))
})

test('recognises the addon by namespace, whatever the file is called', async () => {
    const dir = path.join(root, 'addons')
    await fs.mkdirp(dir)
    await fs.writeFile(path.join(dir, 'from-the-store.jar'), ION('1.2.0'))
    await fs.writeFile(path.join(dir, 'other.jar'), addonJar({ namespace: 'voicechat', version: '1.0' }))
    await fs.writeFile(path.join(dir, 'broken.jar'), 'not a zip')
    assert.deepEqual(await Laby.findInstalled(dir), [{ file: path.join(dir, 'from-the-store.jar'), version: '1.2.0' }])
    assert.deepEqual(await Laby.findInstalled(path.join(root, 'missing')), [])
})

test('picks the newest stable release with the addon, pre-releases only when allowed', () => {
    const releases = [
        release('v1.3.0-beta.1', { prerelease: true }),
        release('v1.2.1', { asset: false }),
        release('v1.2.0'),
        release('v1.1.0')
    ]
    assert.equal(Laby.pickRelease(releases, false).tag, 'v1.2.0')
    assert.equal(Laby.pickRelease(releases, true).tag, 'v1.3.0-beta.1')
    const picked = Laby.pickRelease(releases, false)
    assert.deepEqual(picked.asset, { name: 'ionclient-1.2.0-labymod.jar', size: 10, url: 'https://x/v1.2.0.jar', sha256: 'abc' })
    assert.equal(picked.version, '1.2.0')
})

test('falls back to a pre-release while no stable release has the addon', () => {
    const releases = [release('v1.3.0-beta.2', { draft: true }), release('v1.3.0-beta.1', { prerelease: true }), release('v1.1.0', { asset: false })]
    assert.equal(Laby.pickRelease(releases, false).tag, 'v1.3.0-beta.1')
    assert.equal(Laby.pickRelease([release('v1.1.0', { asset: false })], false), null)
})

test('fetchRelease sends the ETag and reuses the cached list on 304', async () => {
    const calls = []
    const first = await Laby.fetchRelease(false, null, async (url, opts) => {
        calls.push(opts.headers['If-None-Match'])
        return { statusCode: 200, headers: { etag: 'W/"1"' }, body: [release('v1.2.0')] }
    })
    assert.equal(first.release.tag, 'v1.2.0')
    // Only the addon asset is kept in the cache.
    assert.deepEqual(first.cache.releases[0].assets.map(a => a.name), ['ionclient-1.2.0-labymod.jar'])
    const second = await Laby.fetchRelease(false, first.cache, async (url, opts) => {
        calls.push(opts.headers['If-None-Match'])
        return { statusCode: 304, headers: {}, body: '' }
    })
    assert.equal(second.release.tag, 'v1.2.0')
    assert.deepEqual(calls, [undefined, 'W/"1"'])
    await assert.rejects(Laby.fetchRelease(false, null, async () => ({ statusCode: 403, headers: {}, body: {} })), /403/)
})

test('install puts the addon into every supported profile and replaces old copies', async () => {
    const l = laby('1.8.9', 'latest-release', '1.21.1')
    const [p0, p1, p2] = l.instances
    await fs.mkdirp(p0.addonsDir)
    await fs.writeFile(path.join(p0.addonsDir, 'ionclient.jar'), ION('1.0.0'))
    await fs.writeFile(path.join(p0.addonsDir, 'other.jar'), addonJar({ namespace: 'voicechat' }))

    const bytes = ION('1.2.0')
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex')
    const rel = { asset: { url: 'https://x/a.jar', size: bytes.length, sha256 } }
    const result = await Laby.install(l, rel, async () => ({ statusCode: 200, body: bytes }))

    assert.deepEqual(result.installed.map(i => i.id), ['p0', 'p2'])
    assert.deepEqual(result.skipped.map(i => i.id), ['p1'])
    assert.deepEqual((await fs.readdir(p0.addonsDir)).sort(), [Laby.ADDON_FILE, 'other.jar'].sort())
    assert.deepEqual(await fs.readdir(p2.addonsDir), [Laby.ADDON_FILE])
    assert.ok(!await fs.pathExists(p1.addonsDir))
    const state = await Laby.installedState(l)
    assert.deepEqual(state.map(s => s.installed?.version ?? null), ['1.2.0', null, '1.2.0'])
})

test('install refuses a bad download and leaves the installed copy alone', async () => {
    const l = laby('1.8.9')
    const dir = l.instances[0].addonsDir
    await fs.mkdirp(dir)
    await fs.writeFile(path.join(dir, 'ionclient.jar'), ION('1.0.0'))
    const bytes = ION('1.2.0')
    const ok = { statusCode: 200, body: bytes }

    await assert.rejects(Laby.install(l, { asset: { url: 'u', size: bytes.length + 1 } }, async () => ok), /expected/)
    await assert.rejects(Laby.install(l, { asset: { url: 'u', size: bytes.length, sha256: 'nope' } }, async () => ok), /SHA-256/)
    const notOurs = addonJar({ namespace: 'other' })
    await assert.rejects(Laby.install(l, { asset: { url: 'u', size: notOurs.length } }, async () => ({ statusCode: 200, body: notOurs })), /not the ION/)
    await assert.rejects(Laby.install(l, { asset: { url: 'u' } }, async () => ({ statusCode: 404, body: Buffer.alloc(0) })), /404/)

    assert.deepEqual(await fs.readdir(dir), ['ionclient.jar'])
})

test('uninstall removes every copy from every profile', async () => {
    const l = laby('1.8.9', '1.21.1')
    for(const { addonsDir } of l.instances) await fs.mkdirp(addonsDir)
    await fs.writeFile(path.join(l.instances[0].addonsDir, 'a.jar'), ION('1.0.0'))
    await fs.writeFile(path.join(l.instances[0].addonsDir, 'b.jar'), ION('1.1.0'))
    await fs.writeFile(path.join(l.instances[1].addonsDir, 'c.jar'), ION('1.1.0'))
    await fs.writeFile(path.join(l.instances[1].addonsDir, 'other.jar'), addonJar({ namespace: 'other' }))
    assert.equal(await Laby.uninstall(l), 3)
    assert.deepEqual(await fs.readdir(l.instances[0].addonsDir), [])
    assert.deepEqual(await fs.readdir(l.instances[1].addonsDir), ['other.jar'])
})

test('isNewer orders releases and pre-releases', () => {
    assert.ok(Laby.isNewer('1.2.0', '1.1.0'))
    assert.ok(Laby.isNewer('1.2.0', '1.2.0-beta.4'))
    assert.ok(Laby.isNewer('1.2.0-beta.10', '1.2.0-beta.4'))
    assert.ok(Laby.isNewer('v1.2.0', null))
    assert.ok(!Laby.isNewer('1.2.0-beta.4', '1.2.0'))
    assert.ok(!Laby.isNewer('1.2.0', '1.2.0'))
    assert.ok(!Laby.isNewer(null, '1.2.0'))
})
