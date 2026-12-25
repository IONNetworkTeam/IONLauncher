const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawn } = require('child_process')
const fs = require('fs-extra')
const os = require('os')
const path = require('path')

const GameProcess = require('../app/assets/js/gameprocess')

test('reads --gameDir from a command line', () => {
    assert.equal(GameProcess.gameDirFromCommandLine('java -Xmx2G net.minecraft.client.main.Main --gameDir /home/p/.minecraft --assetsDir x'), '/home/p/.minecraft')
    assert.equal(GameProcess.gameDirFromCommandLine('"C:\\java.exe" --gameDir "C:\\Users\\P\\AppData\\Roaming\\.minecraft" --width 854'), 'C:\\Users\\P\\AppData\\Roaming\\.minecraft')
    assert.equal(GameProcess.gameDirFromCommandLine('java -jar something.jar'), null)
})

test('sees a running Java process working in a game folder', { skip: process.platform !== 'linux' }, async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'iongame-'))
    // A stand-in "java": a copy of sleep named java, run in the game folder.
    const bin = path.join(dir, 'bin')
    await fs.ensureDir(bin)
    const java = path.join(bin, 'java')
    await fs.copy('/usr/bin/sleep', java)
    const child = spawn(java, ['30'], { cwd: dir, stdio: 'ignore' })
    try {
        await new Promise(r => setTimeout(r, 100))
        GameProcess.clearCache()
        assert.equal(await GameProcess.isInUse(dir), true)
        assert.equal(await GameProcess.isInUse(os.tmpdir()), false)
    } finally {
        child.kill()
        GameProcess.clearCache()
        await fs.remove(dir)
    }
})

test('sees a game holding its log open', { skip: process.platform !== 'linux' }, async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'iongame-'))
    const log = path.join(dir, 'logs', 'latest.log')
    await fs.outputFile(log, 'started\n')
    assert.equal(await GameProcess.isLogHeld(dir), false)
    const java = path.join(dir, 'bin', 'java')
    await fs.ensureDir(path.dirname(java))
    await fs.copy('/usr/bin/tail', java)
    const child = spawn(java, ['-f', log], { stdio: 'ignore' })
    try {
        await new Promise(r => setTimeout(r, 150))
        assert.equal(await GameProcess.isLogHeld(dir), true)
        assert.equal(await GameProcess.isLogHeld(os.tmpdir()), false, 'a folder without a log')
    } finally {
        child.kill()
        await fs.remove(dir)
    }
})

test('sees a game that uses any of several folders', { skip: process.platform !== 'linux' }, async () => {
    // As LabyMod runs: --gameDir names an overlay, not the shared folder.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'iongame-'))
    const java = path.join(dir, 'java')
    const overlay = path.join(dir, 'overlay')
    await fs.symlink(process.execPath, java)
    const child = spawn(java, ['-e', 'setTimeout(() => {}, 30000)', '--', '--gameDir', overlay], { cwd: os.tmpdir(), stdio: 'ignore' })
    try {
        await new Promise(r => setTimeout(r, 300))
        GameProcess.clearCache()
        assert.equal(await GameProcess.isAnyInUse([path.join(dir, 'shared')]), false)
        assert.equal(await GameProcess.isAnyInUse([path.join(dir, 'shared'), overlay]), true)
    } finally {
        child.kill()
        GameProcess.clearCache()
        await fs.remove(dir)
    }
})
