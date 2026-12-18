const { test } = require('node:test')
const assert = require('node:assert/strict')
const AdmZip = require('adm-zip')

const MI = require('../app/assets/js/modinfo')

function jar(entries){
    const z = new AdmZip()
    for(const [name, body] of Object.entries(entries)) z.addFile(name, Buffer.isBuffer(body) ? body : Buffer.from(body))
    return z.toBuffer()
}

test('Fabric version predicates', () => {
    const ok = (req, v) => MI.fabricAccepts(req, v)
    assert.equal(ok('*', '1.21.1'), true)
    assert.equal(ok('>=1.21 <1.22', '1.21.1'), true)
    assert.equal(ok('>=1.21 <1.22', '1.22'), false)
    assert.equal(ok('~1.20.1', '1.20.4'), true)
    assert.equal(ok('~1.20.1', '1.21'), false)
    assert.equal(ok('1.21.x', '1.21.10'), true)
    assert.equal(ok('1.21.x', '1.20.1'), false)
    assert.equal(ok('1.21.1', '1.21.1'), true)
    assert.equal(ok('1.21', '1.21.1'), false)
    assert.equal(ok(['1.20.1', '1.21.1'], '1.21.1'), true)
    assert.equal(ok('>=1.21-', '1.21'), true)
    assert.equal(ok('>=26.1', '26.3'), true)
    assert.equal(ok('>=1.21 <1.22', '26.3'), false)
    assert.equal(ok('24w14a', '1.21'), null)
})

test('Maven version ranges', () => {
    const ok = (r, v) => MI.mavenAccepts(r, v)
    assert.equal(ok('[1.20.1,1.21)', '1.20.1'), true)
    assert.equal(ok('[1.20.1,1.21)', '1.21'), false)
    assert.equal(ok('[1.20,)', '1.21.1'), true)
    assert.equal(ok('[1.20.1]', '1.20.1'), true)
    assert.equal(ok('[1.20.1]', '1.20.2'), false)
    assert.equal(ok('(,1.12.2]', '1.8.9'), true)
    assert.equal(ok('[1.18,1.19),[1.20,1.21)', '1.20.1'), true)
    assert.equal(ok('1.20.1', '1.19'), true)
})

test('reads requirements per loader from a multi-loader jar', () => {
    const info = MI.readModInfo(jar({
        'fabric.mod.json': JSON.stringify({ id: 'ambientsounds', depends: { minecraft: '>=26.1', fabricloader: '*', creativecore: '*' } }),
        'META-INF/neoforge.mods.toml': '[[mods]]\nmodId="ambientsounds"\n[[dependencies.ambientsounds]]\nmodId="neoforge"\ntype="required"\nversionRange="[21,)"\n[[dependencies.ambientsounds]]\nmodId="minecraft"\ntype="required"\nversionRange="[1.21,1.22)"\n'
    }))
    assert.deepEqual(info.loaders.sort(), ['fabric', 'neoforge'])
    assert.deepEqual(MI.requirementsFor(info, 'fabric').requires.map(r => r.id), ['fabricloader', 'creativecore'])
    assert.deepEqual(MI.requirementsFor(info, 'neoforge').requires.map(r => r.id), ['neoforge'])
    assert.equal(MI.acceptsMinecraft(info, '26.3', 'fabric'), true)
    assert.equal(MI.acceptsMinecraft(info, '26.3', 'neoforge'), false)
})

test('Forge requirements: mandatory, required, optional and server-side ones', () => {
    const info = MI.readModInfo(jar({
        'META-INF/mods.toml': [
            'modLoader="javafml"', '[[mods]]', 'modId="create"',
            '[[dependencies.create]]', 'modId="flywheel"', 'mandatory=true', 'versionRange="[1.0,)"', 'side="CLIENT"',
            '[[dependencies.create]]', 'modId="jei"', 'mandatory=false',
            '[[dependencies.create]]', 'modId="serverlib"', 'mandatory=true', 'side="SERVER"',
            '[[dependencies.create]]', 'modId="minecraft"', 'mandatory=true', 'versionRange="[1.20.1,1.20.2)"'
        ].join('\n')
    }))
    assert.deepEqual(MI.requirementsFor(info, 'forge').requires.map(r => r.id), ['flywheel'])
    assert.equal(MI.acceptsMinecraft(info, '1.20.1', 'forge'), true)
    assert.equal(MI.acceptsMinecraft(info, '1.21.1', 'forge'), false)
    // NeoForge 1.20.x reads mods.toml.
    assert.deepEqual(MI.requirementsFor(info, 'neoforge').requires.map(r => r.id), ['flywheel'])
})

test('lenient fabric.mod.json, bundled jars and plugins', () => {
    const inner = jar({ 'fabric.mod.json': JSON.stringify({ id: 'cloth-config', provides: ['cloth_config'] }) })
    const info = MI.readModInfo(jar({
        'fabric.mod.json': '{\n "id": "emf",\n "description": "two\nlines",\n "jars": [{"file": "META-INF/jars/cloth.jar"}]\n}',
        'META-INF/jars/cloth.jar': inner,
        'plugin.yml': 'name: X'
    }))
    assert.equal(info.hasMeta, true)
    assert.deepEqual(info.ids, ['emf'])
    assert.deepEqual(info.provides.sort(), ['cloth-config', 'cloth_config', 'emf'])
    assert.equal(info.plugin, true)

    const broken = MI.readModInfo(jar({ 'fabric.mod.json': '{ "id": "weird", oops }' }))
    assert.equal(broken.hasMeta, true)
    assert.deepEqual(broken.ids, ['weird'])

    const bare = MI.readModInfo(jar({ 'com/x/A.class': 'x' }))
    assert.equal(bare.hasMeta, false)
})

test('Forge ranges are judged by Minecraft family; malformed ranges are not held against a mod', () => {
    const info = range => MI.readModInfo(jar({ 'META-INF/neoforge.mods.toml': `[[mods]]\nmodId="x"\n[[dependencies.x]]\nmodId="minecraft"\ntype="required"\nversionRange="${range}"\n` }))
    assert.equal(MI.acceptsMinecraft(info('[1.21, 1.21.1)'), '1.21.1', 'neoforge'), true)
    assert.equal(MI.acceptsMinecraft(info('[1.20.1,1.21)'), '1.21.1', 'neoforge'), false)
    assert.equal(MI.acceptsMinecraft(info('[1.20, 1.20.1,)'), '1.21.1', 'neoforge'), true)
})

test('FML libraries and services count as Forge mods', () => {
    const kff = MI.readModInfo(jar({ 'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\nFMLModType: LIBRARY\n', 'kotlin/A.class': 'x' }))
    assert.equal(kff.hasMeta, true)
    assert.deepEqual(kff.loaders, ['forge'])
    const connector = MI.readModInfo(jar({ 'META-INF/services/net.neoforged.neoforgespi.locating.IModFileCandidateLocator': 'x' }))
    assert.equal(connector.hasMeta, true)
    const plainLib = MI.readModInfo(jar({ 'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\n', 'META-INF/services/java.sql.Driver': 'x' }))
    assert.equal(plainLib.hasMeta, false)
})

test('universal jars with Forge markers next to fabric.mod.json fit Forge', () => {
    const csl = MI.readModInfo(jar({
        'fabric.mod.json': JSON.stringify({ id: 'customskinloader' }),
        'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\nFMLCorePlugin: customskinloader.bootstrap.forge.v1.LoadingPlugin\n'
    }))
    assert.deepEqual(csl.loaders.sort(), ['fabric', 'forge'])
    assert.equal(MI.mavenAccepts('[1.19.2)', '1.19.2'), null)
})
