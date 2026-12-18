const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')

const { nativesDir } = require('../app/assets/js/launch/natives')

const root = path.resolve('/tmp/WCNatives/abc')

test('26.x unpacks natives into the java subfolder', () => {
    const json = { arguments: { jvm: [
        '-XX:StackShadowPages=32',
        { rules: [], value: ['-XstartOnFirstThread'] },
        '-Djava.library.path=${natives_directory}/java',
        '-Dorg.lwjgl.system.SharedLibraryExtractPath=${natives_directory}/lwjgl'
    ] } }
    assert.equal(nativesDir(root, json), path.join(root, 'java'))
})

test('older versions unpack natives into the folder itself', () => {
    assert.equal(nativesDir(root, { arguments: { jvm: ['-Djava.library.path=${natives_directory}'] } }), root)
    assert.equal(nativesDir(root, { minecraftArguments: '--username x' }), root)
    assert.equal(nativesDir(root, null), root)
})

test('a manifest cannot point natives outside their folder', () => {
    assert.equal(nativesDir(root, { arguments: { jvm: ['-Djava.library.path=${natives_directory}/../../etc'] } }), root)
})
