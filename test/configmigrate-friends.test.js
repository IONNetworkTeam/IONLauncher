const test = require('node:test')
const assert = require('node:assert')
const path = require('path')
const os = require('os')
const fs = require('fs')

const Module = require('module')

// configmanager.js asks @electron/remote for its folder; a scratch one stands in for it.
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ion-cfg-'))
const load = Module._load
Module._load = function(request, ...rest){
    if(request === '@electron/remote') return { app: { getPath: () => userData } }
    return load.call(this, request, ...rest)
}
const ConfigManager = require('../app/assets/js/configmanager')
Module._load = load

test('a config from the preview gets friends switched on once', () => {
    const raw = { settings: { launcher: { friends: false } } }
    ConfigManager._migrateFriendsOn(raw)
    assert.strictEqual(raw.settings.launcher.friends, true)
    assert.strictEqual(raw.friendsOn, true)
})

test('turning friends off after the migration sticks', () => {
    const raw = { friendsOn: true, settings: { launcher: { friends: false } } }
    ConfigManager._migrateFriendsOn(raw)
    assert.strictEqual(raw.settings.launcher.friends, false)
})

test('a config without launcher settings is left to the defaults', () => {
    const raw = {}
    ConfigManager._migrateFriendsOn(raw)
    assert.strictEqual(raw.friendsOn, true)
    assert.strictEqual(raw.settings, undefined)
})
