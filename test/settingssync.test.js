const { test, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs-extra')
const os = require('os')
const path = require('path')

const { SettingsSync } = require('../app/assets/js/settingssync')
const mc = require('../app/assets/js/mcoptions')

const OLD = { id: 'legacy-pack', minecraftVersion: '1.8.9' }
const NEW = { id: 'modern-pack', minecraftVersion: '1.21.1' }
const FRESH = { id: 'fresh-pack', minecraftVersion: '1.20.1' }

const OPTIONS_1_8 = 'fov:0.0\nlang:en_US\nfancyGraphics:true\nkey_key.forward:17\nresourcePacks:["A.zip"]\nlastServer:old\n'
const OPTIONS_1_21 = 'version:3955\nfov:0.0\nlang:"en_us"\ngraphicsMode:1\nkey_key.forward:key.keyboard.w\nresourcePacks:["vanilla"]\nlastServer:\n'

let root
let sync

function instanceFile(server, name = 'options.txt'){
    return path.join(root, 'instances', server.id, name)
}

async function writeInstance(server, text, name = 'options.txt'){
    await fs.outputFile(instanceFile(server, name), text)
}

async function readEntries(server, name = 'options.txt'){
    const parsed = mc.parseOptions(await fs.readFile(instanceFile(server, name), 'utf8'), name === 'optionsshaders.txt' ? '=' : ':')
    return mc.entriesOf(parsed)
}

beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'ionsync-'))
    sync = new SettingsSync({
        instanceDir: path.join(root, 'instances'),
        commonDir: path.join(root, 'common'),
        storePath: path.join(root, 'settingssync.json')
    })
})

afterEach(async () => {
    await fs.remove(root)
})

test('first reconcile takes the newest instance as the source and aligns the others', async () => {
    await writeInstance(OLD, OPTIONS_1_8)
    await writeInstance(NEW, OPTIONS_1_21.replace('fov:0.0', 'fov:25.0').replace('key.keyboard.w', 'key.keyboard.up'))
    const past = new Date(Date.now() - 60000)
    await fs.utimes(instanceFile(OLD), past, past)

    await sync.reconcile([OLD, NEW])

    const old = await readEntries(OLD)
    assert.equal(old.fov, '25.0')
    assert.equal(old['key_key.forward'], '200')
    assert.equal(old.lang, 'en_US')
    assert.equal(old.resourcePacks, '["A.zip"]')
    assert.equal(old.lastServer, 'old')

    const store = await fs.readJson(path.join(root, 'settingssync.json'))
    assert.equal(store.files['options.txt'].values.fov, '25.0')
    assert.equal(store.files['options.txt'].source, NEW.id)
    assert.ok(store.instances[OLD.id]['options.txt'].hash)
    assert.ok(store.instances[NEW.id]['options.txt'].hash)
})

test('changes made by the game propagate after exit and win over older files', async () => {
    await writeInstance(OLD, OPTIONS_1_8)
    await writeInstance(NEW, OPTIONS_1_21)
    await sync.reconcile([OLD, NEW])

    // The player plays the legacy pack and changes two settings.
    await writeInstance(OLD, OPTIONS_1_8.replace('fov:0.0', 'fov:-10.0').replace('fancyGraphics:true', 'fancyGraphics:false'))
    await sync.reconcile([OLD, NEW], OLD)

    const modern = await readEntries(NEW)
    assert.equal(modern.fov, '-10.0')
    assert.equal(modern.graphicsMode, '0')
    assert.equal(modern.lang, '"en_us"')
    assert.equal(modern.version, '3955')
})

test('an unchanged instance is not rewritten', async () => {
    await writeInstance(OLD, OPTIONS_1_8)
    await writeInstance(NEW, OPTIONS_1_21)
    await sync.reconcile([OLD, NEW])
    const before = await fs.stat(instanceFile(NEW))
    await new Promise(r => setTimeout(r, 20))

    await sync.reconcile([OLD, NEW])
    const after = await fs.stat(instanceFile(NEW))
    assert.equal(after.mtimeMs, before.mtimeMs)
})

test('a new instance gets an options.txt seeded in its own format', async () => {
    await writeInstance(OLD, OPTIONS_1_8.replace('fov:0.0', 'fov:30.0'))
    await sync.reconcile([OLD, FRESH])

    const fresh = await readEntries(FRESH)
    assert.equal(fresh.version, String(mc.dataVersionForMinecraft('1.20.1')))
    assert.equal(fresh.fov, '30.0')
    assert.equal(fresh.lang, '"en_us"')
    assert.equal(fresh.graphicsMode, '1')
    assert.equal(fresh['key_key.forward'], 'key.keyboard.w')
    assert.equal(fresh.resourcePacks, undefined)
    assert.equal(fresh.lastServer, undefined)

    // Minecraft then rewrites the file on exit with the same values; nothing is ingested back.
    await sync.reconcile([OLD, FRESH], FRESH)
    assert.equal((await readEntries(OLD)).fov, '30.0')
})

test('an empty options.txt is treated as missing: seeded, never taken as the newest state', async () => {
    await writeInstance(OLD, OPTIONS_1_8.replace('fov:0.0', 'fov:30.0'))
    await writeInstance(FRESH, '')
    const past = new Date(Date.now() - 60000)
    await fs.utimes(instanceFile(OLD), past, past)

    await sync.reconcile([OLD, FRESH])
    const fresh = await readEntries(FRESH)
    assert.equal(fresh.fov, '30.0')
    assert.equal(fresh.version, String(mc.dataVersionForMinecraft('1.20.1')))
    assert.equal((await readEntries(OLD)).fov, '30.0')
    const store = await fs.readJson(path.join(root, 'settingssync.json'))
    assert.equal(store.files['options.txt'].source, OLD.id)
})

test('a new instance with an unknown data version is left alone', async () => {
    const unknown = { id: 'future-pack', minecraftVersion: '1.99.1' }
    await writeInstance(OLD, OPTIONS_1_8)
    await sync.reconcile([OLD, unknown])
    assert.equal(await fs.pathExists(instanceFile(unknown)), false)
})

test('instances that do not take part are neither read nor written', async () => {
    await writeInstance(OLD, OPTIONS_1_8)
    await writeInstance(NEW, OPTIONS_1_21.replace('fov:0.0', 'fov:50.0'))
    await sync.reconcile([OLD])
    assert.equal((await readEntries(OLD)).fov, '0.0')
    assert.equal((await readEntries(NEW)).fov, '50.0')
})

test('OptiFine and shader option files sync by key, except the selected shader pack', async () => {
    await writeInstance(OLD, OPTIONS_1_8)
    await writeInstance(NEW, OPTIONS_1_21)
    await writeInstance(OLD, 'ofFogType:1\nofAoLevel:1.0\n', 'optionsof.txt')
    await writeInstance(NEW, 'ofFogType:3\nofAoLevel:1.0\nofNewKey:true\n', 'optionsof.txt')
    await writeInstance(OLD, 'shaderPack=A.zip\nshadowResolution=1024\n', 'optionsshaders.txt')
    await writeInstance(NEW, 'shaderPack=B.zip\nshadowResolution=4096\n', 'optionsshaders.txt')
    const past = new Date(Date.now() - 60000)
    for(const name of ['options.txt', 'optionsof.txt', 'optionsshaders.txt']){
        await fs.utimes(instanceFile(OLD, name), past, past)
    }

    await sync.reconcile([OLD, NEW])

    const of = await readEntries(OLD, 'optionsof.txt')
    assert.equal(of.ofFogType, '3')
    assert.equal(of.ofNewKey, undefined)
    const shaders = await readEntries(OLD, 'optionsshaders.txt')
    assert.equal(shaders.shaderPack, 'A.zip')
    assert.equal(shaders.shadowResolution, '4096')
})

test('survives a corrupt store file', async () => {
    await fs.outputFile(path.join(root, 'settingssync.json'), '{not json')
    await writeInstance(OLD, OPTIONS_1_8)
    await sync.reconcile([OLD])
    const store = await fs.readJson(path.join(root, 'settingssync.json'))
    assert.equal(store.version, 2)
})

// Hardening

const A = { id: 'pack-a', minecraftVersion: '1.21.1' }
const B = { id: 'pack-b', minecraftVersion: '1.21.1' }
const BASE = 'version:3955\nfov:0.0\nrenderDistance:12\nmaxFps:120\n'

async function setOption(server, key, value){
    const text = await fs.readFile(instanceFile(server), 'utf8')
    await writeInstance(server, text.replace(new RegExp(`^${key}:.*$`, 'm'), `${key}:${value}`))
}

test('two instances changing different options never undo each other', async () => {
    await writeInstance(A, BASE)
    await writeInstance(B, BASE)
    await sync.reconcile([A, B])

    // Both games ran: A changed the FOV, B the render distance; B closed last.
    await setOption(A, 'fov', '0.5')
    await setOption(B, 'renderDistance', '20')
    await sync.reconcile([A, B], B)

    for(const s of [A, B]){
        const e = await readEntries(s)
        assert.equal(e.fov, '0.5', `${s.id} keeps A's FOV`)
        assert.equal(e.renderDistance, '20', `${s.id} keeps B's render distance`)
    }
})

test('a game that is running is not written into, and its old values do not come back after it exits', async () => {
    await writeInstance(A, BASE)
    await writeInstance(B, BASE)
    await sync.reconcile([A, B])

    // B is running while A's game changes the FOV.
    await setOption(A, 'fov', '0.5')
    await sync.reconcile([A, { ...B, running: true }], A)
    assert.equal((await readEntries(B)).fov, '0.0', 'nothing written into the running game')

    // B exits, writing its in-memory settings (old FOV) plus a change of its own.
    await setOption(B, 'maxFps', '60')
    await sync.reconcile([A, B], B)
    for(const s of [A, B]){
        const e = await readEntries(s)
        assert.equal(e.fov, '0.5')
        assert.equal(e.maxFps, '60')
    }
})

test('options forced by a launch profile never spread', async () => {
    const forced = { ...A, forcedKeys: ['renderDistance'] }
    await writeInstance(A, BASE)
    await writeInstance(B, BASE)
    await sync.reconcile([forced, B])

    await setOption(A, 'renderDistance', '2') // the launch profile wrote this
    await sync.reconcile([forced, B], forced)
    assert.equal((await readEntries(B)).renderDistance, '12')
    assert.equal((await readEntries(A)).renderDistance, '2', 'and the forced value is not overwritten either')
})

test('a new modpack takes the player\'s settings instead of spreading the ones it ships', async () => {
    await writeInstance(A, BASE.replace('fov:0.0', 'fov:0.7'))
    await sync.reconcile([A])

    await writeInstance(B, BASE + 'simulationDistance:8\n') // shipped by the modpack, newer file
    await sync.reconcile([A, B])
    assert.equal((await readEntries(B)).fov, '0.7')
    assert.equal((await readEntries(A)).fov, '0.7')
    const store = await fs.readJson(path.join(root, 'settingssync.json'))
    assert.equal(store.files['options.txt'].values.simulationDistance, '8', 'options the store lacked are added')
})

test('categories can be kept apart everywhere or per instance', async () => {
    await writeInstance(A, BASE + 'key_key.jump:key.keyboard.space\n')
    await writeInstance(B, BASE + 'key_key.jump:key.keyboard.space\n')
    await sync.reconcile([A, B])

    const bVideoApart = { ...B, excludedCategories: ['video'] }
    await setOption(A, 'renderDistance', '32')
    await setOption(A, 'key_key.jump', 'key.keyboard.j')
    await sync.reconcile([A, bVideoApart], A)
    const b = await readEntries(B)
    assert.equal(b.renderDistance, '12', 'video stays apart in B')
    assert.equal(b['key_key.jump'], 'key.keyboard.j', 'controls still sync')

    sync.excludedCategories = ['controls']
    await setOption(A, 'key_key.jump', 'key.keyboard.k')
    await sync.reconcile([A, B], A)
    assert.equal((await readEntries(B))['key_key.jump'], 'key.keyboard.j')
})

test('one failing instance does not stop the others', async () => {
    await writeInstance(A, BASE)
    await writeInstance(B, BASE)
    const C = { id: 'pack-c', minecraftVersion: '1.21.1' }
    await writeInstance(C, BASE)
    await sync.reconcile([A, B, C])

    await setOption(A, 'fov', '0.9')
    // B's options.txt becomes a folder: reading and writing it fails.
    await fs.remove(instanceFile(B))
    await fs.ensureDir(instanceFile(B))
    const run = await sync.reconcile([A, B, C], A)
    assert.equal((await readEntries(C)).fov, '0.9')
    assert.ok(run.errors.some(e => e.id === B.id))
})

test('the store falls back to its backup, and files are backed up before being overwritten', async () => {
    await writeInstance(A, BASE)
    await writeInstance(B, BASE)
    await sync.reconcile([A, B])
    await sync.reconcile([A, B]) // a second save keeps the first as the backup
    await fs.outputFile(path.join(root, 'settingssync.json'), '{broken')

    await setOption(A, 'fov', '0.3')
    await sync.reconcile([A, B], A)
    const store = await fs.readJson(path.join(root, 'settingssync.json'))
    assert.ok(store.instances[B.id]['options.txt'].values, 'snapshots came back from the backup')
    assert.equal((await readEntries(B)).fov, '0.3')

    const undo = await sync.undoLastRun()
    assert.equal(undo.restored, 1)
    assert.equal((await readEntries(B)).fov, '0.0', 'B is back as it was before the run')
})

test('undo leaves files the player changed since alone', async () => {
    await writeInstance(A, BASE)
    await writeInstance(B, BASE)
    await sync.reconcile([A, B])
    await setOption(A, 'fov', '0.3')
    await sync.reconcile([A, B], A)
    await setOption(B, 'maxFps', '30')
    const undo = await sync.undoLastRun()
    assert.deepEqual(undo, { restored: 0, skipped: 1 })
    assert.equal((await readEntries(B)).maxFps, '30')
})

test('a store from before snapshots keeps working', async () => {
    await writeInstance(A, BASE)
    await writeInstance(B, BASE)
    await sync.reconcile([A, B])
    const storePath = path.join(root, 'settingssync.json')
    const store = await fs.readJson(storePath)
    store.version = 1
    for(const inst of Object.values(store.instances)){
        for(const rec of Object.values(inst)){
            delete rec.values
        }
    }
    await fs.writeJson(storePath, store)

    await setOption(A, 'fov', '0.4')
    await sync.reconcile([A, B], A)
    assert.equal((await readEntries(B)).fov, '0.4')
    assert.equal((await fs.readJson(storePath)).version, 2)
})

test('the enabled resource packs follow, as far as each instance has them', async () => {
    await writeInstance(A, 'version:3955\nresourcePacks:["vanilla"]\n')
    await writeInstance(B, 'version:3955\nresourcePacks:["vanilla","fabric"]\n')
    for(const s of [A, B]){
        await fs.outputFile(path.join(root, 'instances', s.id, 'resourcepacks', 'Both.zip'), 'x')
    }
    await fs.outputFile(path.join(root, 'instances', A.id, 'resourcepacks', 'OnlyA.zip'), 'x')
    sync.packs.enabled = false
    await sync.reconcile([A, B])

    await writeInstance(A, 'version:3955\nresourcePacks:["vanilla","file/OnlyA.zip","file/Both.zip"]\n')
    await sync.reconcile([A, B], A)
    assert.equal((await readEntries(B)).resourcePacks, '["vanilla","fabric","file/Both.zip"]')

    // B reorders nothing but turns Both off; A keeps OnlyA.
    await writeInstance(B, 'version:3955\nresourcePacks:["vanilla","fabric"]\n')
    await sync.reconcile([A, B], B)
    assert.equal((await readEntries(A)).resourcePacks, '["vanilla","file/OnlyA.zip"]')
})

test('Iris and Sodium settings sync; the shader selection only when asked', async () => {
    const iris = 'shaderPack=Complementary.zip\nenableShaders=true\nmaxShadowRenderDistance=16\n'
    const sodium = JSON.stringify({ quality: { weather_quality: 'DEFAULT' }, notifications: { seen: false } }, null, 2) + '\n'
    for(const s of [A, B]){
        await writeInstance(s, BASE)
        await writeInstance(s, iris, 'config/iris.properties')
        await writeInstance(s, sodium, 'config/sodium-options.json')
        await fs.outputFile(path.join(root, 'instances', s.id, 'shaderpacks', 'Complementary.zip'), 'x')
        await fs.outputFile(path.join(root, 'instances', s.id, 'shaderpacks', 'BSL.zip'), 'x')
    }
    sync.packs.enabled = false
    await sync.reconcile([A, B])

    await writeInstance(A, iris.replace('=16', '=8').replace('Complementary', 'BSL'), 'config/iris.properties')
    await writeInstance(A, sodium.replace('DEFAULT', 'FAST').replace('false', 'true'), 'config/sodium-options.json')
    await sync.reconcile([A, B], A)
    const props = mc.entriesOf(mc.parseOptions(await fs.readFile(instanceFile(B, 'config/iris.properties'), 'utf8'), '='))
    assert.equal(props.maxShadowRenderDistance, '8')
    assert.equal(props.shaderPack, 'Complementary.zip', 'the selection stays per instance by default')
    const json = JSON.parse(await fs.readFile(instanceFile(B, 'config/sodium-options.json'), 'utf8'))
    assert.equal(json.quality.weather_quality, 'FAST')
    assert.equal(json.notifications.seen, false, 'notification state is not synced')

    // With the selection synced, the next change in A carries it over.
    sync.shaderSelection = true
    await writeInstance(A, iris.replace('=16', '=4').replace('Complementary', 'BSL'), 'config/iris.properties')
    await sync.reconcile([A, B], A)
    const after = mc.entriesOf(mc.parseOptions(await fs.readFile(instanceFile(B, 'config/iris.properties'), 'utf8'), '='))
    assert.equal(after.shaderPack, 'BSL.zip')
    assert.equal(after.enableShaders, 'true')

    // Turning shaders off in B turns them off in A.
    await writeInstance(B, (await fs.readFile(instanceFile(B, 'config/iris.properties'), 'utf8')).replace('enableShaders=true', 'enableShaders=false'), 'config/iris.properties')
    await sync.reconcile([A, B], B)
    const a = mc.entriesOf(mc.parseOptions(await fs.readFile(instanceFile(A, 'config/iris.properties'), 'utf8'), '='))
    assert.equal(a.enableShaders, 'false')
    assert.equal(a.shaderPack, 'BSL.zip', 'the pack choice stays for when shaders come back on')
})

test('the jar of a release is read once and remembered', async () => {
    const AdmZip = require('adm-zip')
    const zip = new AdmZip()
    zip.addFile('version.json', Buffer.from(JSON.stringify({ world_version: 9999, pack_version: { resource_major: 99 } })))
    const jar = path.join(root, 'common', 'versions', '1.99.9', '1.99.9.jar')
    await fs.ensureDir(path.dirname(jar))
    zip.writeZip(jar)
    const store = { versions: {} }
    assert.equal(await sync.resolveResourceFormat('1.99.9', store), 99)
    assert.deepEqual(store.versions['1.99.9'], { resourceFormat: 99, dataVersion: 9999 })
    await fs.remove(jar)
    assert.equal(await sync.resolveDataVersion('1.99.9', store), 9999)
})

// Hardening, second round

const { spawn } = require('child_process')
const { distributionSwitches } = require('../app/assets/js/settingssync')

function manyOptions(n, value){
    let text = 'version:3955\n'
    for(let i = 0; i < n; i++){
        text += `opt${i}:${value}\n`
    }
    return text
}

test('a file that changed most of its settings at once is held back and the settings put back', async () => {
    await writeInstance(A, manyOptions(30, '1'))
    await writeInstance(B, manyOptions(30, '1'))
    await sync.reconcile([A, B])

    // Minecraft could not read A's file and wrote its defaults.
    await writeInstance(A, manyOptions(30, '0'))
    const run = await sync.reconcile([A, B], A)
    assert.equal(run.held.length, 1)
    assert.equal((await readEntries(B)).opt5, '1', 'the reset did not spread')
    assert.equal((await readEntries(A)).opt5, '1', 'the player\'s settings were put back')

    const held = await sync.heldChanges()
    assert.deepEqual(held.map(h => [h.id, h.file, h.count]), [[A.id, 'options.txt', 30]])

    // The player wants them after all.
    assert.equal(await sync.resolveHeld(A.id, 'options.txt', true), true)
    await sync.reconcile([A, B])
    assert.equal((await readEntries(B)).opt5, '0')
    assert.deepEqual(await sync.heldChanges(), [])
})

test('options a modpack update adds do not count as a reset', async () => {
    await writeInstance(A, manyOptions(5, '1'))
    await writeInstance(B, manyOptions(5, '1'))
    await sync.reconcile([A, B])
    await writeInstance(A, manyOptions(5, '1') + Array.from({ length: 40 }, (_, i) => `key_key.newmod${i}:key.keyboard.x\n`).join('').replace('key.keyboard.x', 'key.keyboard.y'))
    const run = await sync.reconcile([A, B], A)
    assert.equal(run.held.length, 0)
})

test('a dismissed held change is forgotten', async () => {
    await writeInstance(A, manyOptions(30, '1'))
    await sync.reconcile([A])
    await writeInstance(A, manyOptions(30, '0'))
    await sync.reconcile([A], A)
    assert.equal(await sync.resolveHeld(A.id, 'options.txt', false), true)
    assert.deepEqual(await sync.heldChanges(), [])
    assert.equal(await sync.resolveHeld(A.id, 'options.txt', false), false)
})

test('a line cut off mid-write and values with control characters are never read', async () => {
    await writeInstance(A, BASE)
    await writeInstance(B, BASE)
    await sync.reconcile([A, B])
    await writeInstance(A, 'version:3955\nfov:0.5\nrenderDistance:12\nmaxFps:9\u0001\nrenderDistance2:1')
    await sync.reconcile([A, B], A)
    const b = await readEntries(B)
    assert.equal(b.fov, '0.5')
    assert.equal(b.maxFps, '120', 'a value with a control character is ignored')
    const store = await fs.readJson(path.join(root, 'settingssync.json'))
    assert.equal(store.files['options.txt'].values.renderDistance2, undefined, 'the cut-off last line is not read')
})

test('two launcher processes syncing at once do not lose each other\'s changes', async () => {
    await writeInstance(A, BASE)
    await writeInstance(B, BASE)
    await sync.reconcile([A, B])
    await setOption(A, 'fov', '0.25')
    await setOption(B, 'maxFps', '75')

    const script = `
        const { SettingsSync } = require(${JSON.stringify(path.join(__dirname, '..', 'app', 'assets', 'js', 'settingssync'))})
        const s = new SettingsSync(JSON.parse(process.argv[1]))
        s.reconcile(JSON.parse(process.argv[2]), JSON.parse(process.argv[3])).then(() => process.exit(0), e => { console.error(e); process.exit(1) })`
    const opts = JSON.stringify({ instanceDir: path.join(root, 'instances'), commonDir: path.join(root, 'common'), storePath: path.join(root, 'settingssync.json') })
    const runIn = (last) => new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', script, opts, JSON.stringify([A, B]), JSON.stringify(last)], { stdio: ['ignore', 'ignore', 'pipe'] })
        let err = ''
        child.stderr.on('data', d => { err += d })
        child.on('exit', code => code === 0 ? resolve() : reject(new Error(err)))
    })
    await Promise.all([runIn(A), runIn(B)])
    await sync.reconcile([A, B])
    for(const s of [A, B]){
        const e = await readEntries(s)
        assert.equal(e.fov, '0.25')
        assert.equal(e.maxFps, '75')
    }
    assert.equal(await fs.pathExists(path.join(root, 'settingssync.json.lock')), false, 'the lock is released')
})

test('a lock of a live process makes the sync wait and give up; a dead one is taken over', async () => {
    await writeInstance(A, BASE)
    const lock = path.join(root, 'settingssync.json.lock')
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' })
    try {
        await fs.writeFile(lock, JSON.stringify({ pid: holder.pid, token: 'x', at: Date.now() }))
        const impatient = new SettingsSync({ instanceDir: path.join(root, 'instances'), commonDir: path.join(root, 'common'), storePath: path.join(root, 'settingssync.json'), lockWaitMs: 300 })
        await assert.rejects(impatient.reconcile([A]), /busy/)
    } finally {
        holder.kill()
    }
    await new Promise(r => holder.on('exit', r))
    await sync.reconcile([A])
    assert.equal(await fs.pathExists(lock), false)
})

test('the distribution can switch sync and pack sharing off for everyone', () => {
    assert.deepEqual(distributionSwitches({ rawDistribution: {} }), { sync: true, packs: true })
    assert.deepEqual(distributionSwitches({ rawDistribution: { ion: { settingsSync: false } } }), { sync: false, packs: true })
    assert.deepEqual(distributionSwitches({ rawDistribution: { ion: { packSharing: false } } }), { sync: true, packs: false })
    assert.deepEqual(distributionSwitches(undefined), { sync: true, packs: true })
})
