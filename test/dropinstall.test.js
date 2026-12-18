const { test, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs-extra')
const os = require('os')
const path = require('path')
const AdmZip = require('adm-zip')

const DI = require('../app/assets/js/dropinstall')

let root, inst, drops

beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'dropinstall-'))
    inst = path.join(root, 'instances', 'pack')
    drops = path.join(root, 'Downloads')
    await fs.ensureDir(inst)
    await fs.ensureDir(drops)
})

afterEach(async () => {
    await fs.remove(root)
})

const FABRIC = { mcVersion: '1.21.1', loader: 'fabric' }

function zip(file, entries){
    const z = new AdmZip()
    for(const [name, body] of Object.entries(entries)) z.addFile(name, Buffer.from(body))
    z.writeZip(file)
    return file
}

const fabricMod = (file, id, extra = '') => zip(file, { 'fabric.mod.json': JSON.stringify({ id, version: '1' }), 'a.class': `x${extra}` })
const forgeMod = (file, id) => zip(file, { 'META-INF/mods.toml': `modLoader="javafml"\n[[mods]]\nmodId="${id}"\n`, 'a.class': 'x' })
const resourcePack = file => zip(file, { 'pack.mcmeta': '{"pack":{"pack_format":34}}', 'assets/minecraft/textures/a.png': 'png' })
const shaderPack = file => zip(file, { 'shaders/composite.fsh': 'void main(){}', 'shaders/shaders.properties': '' })

test('classifies mods, resource packs, shader packs and the rest', async () => {
    const r = await Promise.all([
        DI.classify(fabricMod(path.join(drops, 'sodium.jar'), 'sodium')),
        DI.classify(forgeMod(path.join(drops, 'jei.jar'), 'jei')),
        DI.classify(resourcePack(path.join(drops, 'Faithful.zip'))),
        DI.classify(shaderPack(path.join(drops, 'BSL.zip'))),
        DI.classify(zip(path.join(drops, 'dp.zip'), { 'pack.mcmeta': '{}', 'data/x/recipes/a.json': '{}' })),
        DI.classify(zip(path.join(drops, 'nested.zip'), { 'Faithful/pack.mcmeta': '{}', 'Faithful/assets/a.png': 'x' })),
        DI.classify(zip(path.join(drops, 'pack.mrpack'), { 'modrinth.index.json': '{}' })),
        DI.classify(zip(path.join(drops, 'cf.zip'), { 'manifest.json': '{}', 'overrides/config/a.txt': '' })),
        DI.classify(zip(path.join(drops, 'oldforge.zip'), { 'mcmod.info': '[]', 'a.class': '' })),
        fs.writeFile(path.join(drops, 'notes.txt'), 'hi').then(() => DI.classify(path.join(drops, 'notes.txt')))
    ])
    assert.deepEqual(r.map(x => x.kind), ['mod', 'mod', 'resourcepack', 'shader', null, null, null, null, 'mod', null])
    assert.deepEqual(r[0].loaders, ['fabric'])
    assert.deepEqual(r[1].loaders, ['forge'])
    assert.deepEqual(r.slice(4).map(x => x.reason), ['datapack', 'nested', 'modpack', 'modpack', undefined, 'unsupported'])
    assert.equal(r[5].nestedKind, 'resourcepack')
})

test('classifies dropped folders', async () => {
    const rp = path.join(drops, 'MyPack')
    await fs.outputFile(path.join(rp, 'pack.mcmeta'), '{}')
    await fs.outputFile(path.join(rp, 'assets', 'minecraft', 'a.png'), 'x')
    const sp = path.join(drops, 'MyShaders')
    await fs.outputFile(path.join(sp, 'shaders', 'final.fsh'), 'x')
    const junk = path.join(drops, 'Stuff')
    await fs.outputFile(path.join(junk, 'readme.md'), 'x')
    assert.equal((await DI.classify(rp)).kind, 'resourcepack')
    assert.equal((await DI.classify(sp)).kind, 'shader')
    assert.equal((await DI.classify(junk)).kind, null)
})

test('installs each kind into its folder and leaves the dropped files in place', async () => {
    const files = [
        fabricMod(path.join(drops, 'sodium.jar'), 'sodium'),
        resourcePack(path.join(drops, 'Faithful.zip')),
        shaderPack(path.join(drops, 'BSL.zip'))
    ]
    const plan = await DI.planDrop(files, { instanceDir: inst, target: FABRIC })
    assert.deepEqual(plan.map(p => p.action), ['install', 'install', 'install'])
    await DI.applyDrop(plan)
    assert.ok(plan.every(p => p.done))
    assert.ok(await fs.pathExists(path.join(inst, 'mods', 'sodium.jar')))
    assert.ok(await fs.pathExists(path.join(inst, 'resourcepacks', 'Faithful.zip')))
    assert.ok(await fs.pathExists(path.join(inst, 'shaderpacks', 'BSL.zip')))
    for(const f of files) assert.ok(await fs.pathExists(f), `${f} stays`)
    assert.deepEqual((await fs.readdir(path.join(inst, 'mods'))), ['sodium.jar'])
})

test('copies a dropped resource pack folder', async () => {
    const rp = path.join(drops, 'MyPack')
    await fs.outputFile(path.join(rp, 'pack.mcmeta'), '{}')
    await fs.outputFile(path.join(rp, 'assets', 'minecraft', 'a.png'), 'x')
    const plan = await DI.applyDrop(await DI.planDrop([rp], { instanceDir: inst, target: FABRIC }))
    assert.equal(plan[0].done, true)
    assert.equal(await fs.readFile(path.join(inst, 'resourcepacks', 'MyPack', 'assets', 'minecraft', 'a.png'), 'utf8'), 'x')
})

test('turns away mods for another loader, and any mod when the release has no loader', async () => {
    const jar = forgeMod(path.join(drops, 'jei.jar'), 'jei')
    const [wrong] = await DI.planDrop([jar], { instanceDir: inst, target: FABRIC })
    assert.equal(wrong.action, 'skip')
    assert.equal(wrong.reason, 'wrongLoader')
    const [none] = await DI.planDrop([jar], { instanceDir: inst, target: { mcVersion: '1.21.1', loader: null } })
    assert.equal(none.reason, 'noLoader')
    const [neo] = await DI.planDrop([jar], { instanceDir: inst, target: { mcVersion: '1.20.1', loader: 'neoforge' } })
    assert.equal(neo.action, 'install')
})

test('skips files the instance already has and mods the release ships', async () => {
    const jar = fabricMod(path.join(drops, 'sodium.jar'), 'sodium')
    await fs.copy(jar, path.join(inst, 'mods', 'sodium-renamed.jar'))
    const [dup] = await DI.planDrop([jar], { instanceDir: inst, target: FABRIC })
    assert.equal(dup.reason, 'installed')

    const releaseJar = fabricMod(path.join(root, 'common', 'fabric-api.jar'), 'fabric-api')
    const api = fabricMod(path.join(drops, 'fabric-api-other.jar'), 'fabric-api', 'newer build')
    const [byId] = await DI.planDrop([api], { instanceDir: inst, target: FABRIC, releaseFiles: [releaseJar] })
    assert.equal(byId.reason, 'provided')

    const lithium = fabricMod(path.join(drops, 'lithium.jar'), 'lithium')
    const [byArtifact] = await DI.planDrop([lithium], { instanceDir: inst, target: FABRIC, releaseFiles: [path.join(root, 'missing.jar')], releaseIds: ['Lithium'] })
    assert.equal(byArtifact.reason, 'provided')
})

test('a newer jar of a mod replaces the old one', async () => {
    const old = fabricMod(path.join(inst, 'mods', 'sodium-0.5.jar'), 'sodium', 'old')
    const neu = fabricMod(path.join(drops, 'sodium-0.6.jar'), 'sodium', 'new')
    const plan = await DI.planDrop([neu], { instanceDir: inst, target: FABRIC })
    assert.equal(plan[0].action, 'replace')
    assert.deepEqual(plan[0].replaces, [old])
    await DI.applyDrop(plan)
    assert.deepEqual(await fs.readdir(path.join(inst, 'mods')), ['sodium-0.6.jar'])
})

test('a pack of the same name but other contents is replaced', async () => {
    await fs.outputFile(path.join(inst, 'resourcepacks', 'Faithful.zip'), 'old bytes')
    const plan = await DI.applyDrop(await DI.planDrop([resourcePack(path.join(drops, 'Faithful.zip'))], { instanceDir: inst, target: FABRIC }))
    assert.equal(plan[0].action, 'replace')
    assert.notEqual(await fs.readFile(path.join(inst, 'resourcepacks', 'Faithful.zip'), 'utf8'), 'old bytes')
})

test('the same file dropped twice goes in once', async () => {
    const jar = fabricMod(path.join(drops, 'sodium.jar'), 'sodium')
    const other = path.join(root, 'elsewhere')
    await fs.ensureDir(other)
    const copy = path.join(other, 'sodium.jar')
    await fs.copy(jar, copy)
    const plan = await DI.planDrop([jar, jar, copy], { instanceDir: inst, target: FABRIC })
    assert.deepEqual(plan.map(p => p.action), ['install', 'skip', 'skip'])
    assert.deepEqual(plan.slice(1).map(p => p.reason), ['duplicate', 'duplicate'])
})

test('a file dropped from the instance folder itself is left alone', async () => {
    const jar = fabricMod(path.join(inst, 'mods', 'sodium.jar'), 'sodium')
    const [p] = await DI.planDrop([jar], { instanceDir: inst, target: FABRIC })
    assert.equal(p.action, 'skip')
    assert.equal(p.reason, 'installed')
})
