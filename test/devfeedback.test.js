'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const Store = require('../app/assets/js/devfeedback')

test('enabled only for a truthy ION_DEV_FEEDBACK', () => {
    assert.strictEqual(Store.enabled({}), false)
    for(const v of ['', '0', 'false', 'OFF', 'no']) assert.strictEqual(Store.enabled({ ION_DEV_FEEDBACK: v }), false, v)
    for(const v of ['1', 'true', 'on']) assert.strictEqual(Store.enabled({ ION_DEV_FEEDBACK: v }), true, v)
})

test('ION_DEV_FEEDBACK_DIR picks the store, else .devfeedback at the repo root', () => {
    assert.strictEqual(Store.dir({ ION_DEV_FEEDBACK_DIR: '/tmp/x' }), path.resolve('/tmp/x'))
    assert.strictEqual(Store.dir({}), path.join(__dirname, '..', '.devfeedback'))
})

test('create, reply, status and remove round-trip through the file', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dfb-'))
    try {
        const target = { sel: '#launch_button', fx: 0.5, fy: 0.5, element: { tag: 'button' } }
        const a = Store.create({ view: 'landing', body: 'Bigger', targets: [target] }, Buffer.from('png'), base)
        const b = Store.create({ view: 'settings', body: 'Typo' }, null, base)
        assert.deepStrictEqual([a.id, b.id], [1, 2])
        assert.strictEqual(fs.readFileSync(path.join(base, a.screenshot), 'utf8'), 'png')

        Store.reply(1, 'On it', { name: 'Claude', dev: true }, base)
        Store.setStatus(1, 'done', 'Made it 20% larger', base)
        let one = Store.load(base).comments.find(c => c.id === 1)
        assert.strictEqual(one.status, 'done')
        assert.strictEqual(one.resolution, 'Made it 20% larger')
        assert.deepStrictEqual(one.replies.map(r => [r.name, r.body, r.dev]), [['Claude', 'On it', true]])

        Store.setStatus(1, 'open', null, base)
        one = Store.load(base).comments.find(c => c.id === 1)
        assert.strictEqual(one.resolution, null)
        assert.throws(() => Store.setStatus(1, 'bogus', null, base))
        assert.strictEqual(Store.reply(99, 'x', {}, base), null)

        assert.strictEqual(Store.remove(1, base), true)
        assert.strictEqual(fs.existsSync(path.join(base, 'shots', '1.png')), false)
        const c = Store.create({ body: 'Next' }, null, base)
        assert.strictEqual(c.id, 3, 'ids are not reused')
    } finally {
        fs.rmSync(base, { recursive: true, force: true })
    }
})
