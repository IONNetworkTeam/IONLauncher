const { test, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')

const { APP_ID, DEV_ID, entryTarget, buildEntry, syncDesktopEntry } = require('../app/assets/js/desktopentry')

let home
const PNG = Buffer.from('png')

beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'ion-desktop-')) })
afterEach(() => fs.rmSync(home, { recursive: true, force: true }))

const apps = () => path.join(home, '.local', 'share', 'applications')
const sync = (env, extra = {}) => syncDesktopEntry({
    platform: 'linux', env, isPackaged: true, home, name: 'ION Launcher', comment: 'Modded Minecraft', iconPng: () => PNG, ...extra
})

test('package.json desktopName is the app id the entry is written for', () => {
    const pkg = require('../package.json')
    assert.equal(pkg.desktopName, `${APP_ID}.desktop`)
})

test('the entry starts the AppImage and names the window class', () => {
    const appImage = '/opt/ION Launcher/$ion".AppImage'
    const text = buildEntry({ id: APP_ID, exec: [appImage], tryExec: appImage, icon: APP_ID, name: 'ION Launcher', comment: 'c' })
    assert.match(text, /^\[Desktop Entry\]\n/)
    // Quoted, with " and $ escaped for Exec, then backslashes doubled as a string value.
    assert.ok(text.includes('Exec="/opt/ION Launcher/\\\\$ion\\\\".AppImage" %u\n'), text)
    assert.ok(text.includes('TryExec=/opt/ION Launcher/$ion".AppImage\n'))
    assert.ok(text.includes(`StartupWMClass=${APP_ID}\n`))
    // The website's Open in game links come to the launcher (deeplink.js).
    assert.ok(text.includes('MimeType=x-scheme-handler/ionlauncher;\n'))
    assert.ok(text.includes(`Icon=${APP_ID}\n`))
    assert.ok(!text.includes('NoDisplay'))
})

test('nothing is written for a packaged build that is no AppImage, or off Linux', () => {
    assert.equal(sync({}).action, 'skipped')
    assert.equal(sync({ APPIMAGE: '/a/ION.AppImage' }, { platform: 'win32' }).action, 'skipped')
    assert.equal(fs.existsSync(apps()), false)
})

test('writes the entry and icon once, rewrites it when the AppImage moves', () => {
    const first = sync({ APPIMAGE: '/a/ION.AppImage' })
    assert.equal(first.action, 'written')
    assert.equal(first.file, path.join(apps(), `${APP_ID}.desktop`))
    const icon = path.join(home, '.local/share/icons/hicolor/256x256/apps', `${APP_ID}.png`)
    assert.deepEqual(fs.readFileSync(icon), PNG)
    // Named by its path, so it shows before the desktop rebuilds its icon cache.
    assert.ok(fs.readFileSync(first.file, 'utf-8').includes(`\nIcon=${icon}\n`))

    assert.equal(sync({ APPIMAGE: '/a/ION.AppImage' }, { iconPng: () => assert.fail('icon made again') }).action, 'unchanged')

    assert.equal(sync({ APPIMAGE: '/b/ION.AppImage' }).action, 'written')
    assert.match(fs.readFileSync(first.file, 'utf-8'), /^Exec="\/b\/ION\.AppImage" %u$/m)
})

test('follows XDG_DATA_HOME', () => {
    const data = path.join(home, 'data')
    const res = sync({ APPIMAGE: '/a/ION.AppImage', XDG_DATA_HOME: data })
    assert.equal(res.file, path.join(data, 'applications', `${APP_ID}.desktop`))
})

test('leaves an entry of the same name it did not write', () => {
    fs.mkdirSync(apps(), { recursive: true })
    const file = path.join(apps(), `${APP_ID}.desktop`)
    fs.writeFileSync(file, '[Desktop Entry]\nName=Mine\n')
    assert.equal(sync({ APPIMAGE: '/a/ION.AppImage' }).action, 'foreign')
    assert.equal(fs.readFileSync(file, 'utf-8'), '[Desktop Entry]\nName=Mine\n')
})

test('adds no second entry when a tool already integrated the AppImage', () => {
    fs.mkdirSync(apps(), { recursive: true })
    fs.writeFileSync(path.join(apps(), 'appimagekit_abc-ION.desktop'), '[Desktop Entry]\nExec=/a/ION.AppImage %U\n')
    const res = sync({ APPIMAGE: '/a/ION.AppImage' })
    assert.equal(res.action, 'foreign')
    assert.equal(fs.existsSync(path.join(apps(), `${APP_ID}.desktop`)), false)
})

test('a development run gets its own hidden entry that starts the repository', () => {
    const res = sync({}, { isPackaged: false, execPath: '/repo/node_modules/electron/dist/electron', appPath: '/repo' })
    assert.equal(res.action, 'written')
    assert.equal(res.file, path.join(apps(), `${DEV_ID}.desktop`))
    const text = fs.readFileSync(res.file, 'utf-8')
    assert.match(text, /^Exec="\/repo\/node_modules\/electron\/dist\/electron" "\/repo" %u$/m)
    assert.match(text, /^NoDisplay=true$/m)
    assert.match(text, new RegExp(`^StartupWMClass=${DEV_ID.replace(/\./g, '\\.')}$`, 'm'))
    assert.match(text, /^Name=ION Launcher \(development\)$/m)
})

test('an AppImage wins over a development run', () => {
    const t = entryTarget({ platform: 'linux', env: { APPIMAGE: '/a/ION.AppImage' }, isPackaged: false, execPath: '/e', appPath: '/r' })
    assert.equal(t.id, APP_ID)
    assert.equal(entryTarget({ platform: 'darwin', env: {}, isPackaged: false, execPath: '/e', appPath: '/r' }), null)
})
