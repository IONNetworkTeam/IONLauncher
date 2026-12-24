const { test } = require('node:test')
const assert = require('node:assert/strict')

const { parseLink, linkFromArgv, accountMatches } = require('../app/assets/js/deeplink')

const MAP = '0f8fad5b-d9cb-469f-a165-70867728950e'
const PLAYER = '7c9e6679-7425-40de-944b-e07fc1f90ae7'

test('reads a build open link', () => {
    assert.deepEqual(parseLink(`ionlauncher://build/open?map=${MAP}&player=${PLAYER}`), { action: 'build-open', mapId: MAP, player: PLAYER })
    assert.deepEqual(parseLink(`ionlauncher://build/open/?map=${MAP}`), { action: 'build-open', mapId: MAP, player: null })
})

test('normalises undashed and upper-case uuids', () => {
    const r = parseLink(`IONLAUNCHER://build/open?map=${MAP.replace(/-/g, '').toUpperCase()}&player=${PLAYER.replace(/-/g, '')}`)
    assert.equal(r.mapId, MAP)
    assert.equal(r.player, PLAYER)
})

test('refuses anything else', () => {
    for(const bad of [
        null, 42, '', 'not a url',
        `https://build/open?map=${MAP}`,
        `ionlauncher://build/delete?map=${MAP}`,
        'ionlauncher://build/open',
        'ionlauncher://build/open?map=../../etc',
        `ionlauncher://build/open?map=${MAP}&player=nope`,
        `ionlauncher://build/open?map=${MAP}&x=${'a'.repeat(400)}`
    ]){
        assert.equal(parseLink(bad), null, String(bad))
    }
})

test('finds the link among the arguments', () => {
    const link = `ionlauncher://build/open?map=${MAP}`
    assert.equal(linkFromArgv(['/opt/ION.AppImage', '--no-sandbox', link]), link)
    assert.equal(linkFromArgv(['electron', '.']), null)
    assert.equal(linkFromArgv(undefined), null)
})

test('launches only with the account the world was opened for', () => {
    assert.equal(accountMatches({ player: PLAYER }, PLAYER.replace(/-/g, '')), true)
    assert.equal(accountMatches({ player: PLAYER }, MAP), false)
    assert.equal(accountMatches({ player: PLAYER }, null), false)
    assert.equal(accountMatches({ player: null }, null), true)
})
