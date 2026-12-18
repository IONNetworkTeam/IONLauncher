const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createNotices } = require('../app/assets/js/friends/notices')
const { createLiveChannel } = require('../app/assets/js/friends/live')

function setup({ background = true, notice = { id: 7, kind: 'friend_request', title: 'Alice wants to be friends', body: null, launcher: true } } = {}){
    const sent = []
    const raised = []
    let focused = 0
    const calls = []
    const api = {
        noticeCount: async () => ({ ok: true, data: { unread: 4 } }),
        notice: async id => { calls.push(['notice', id]); return { ok: true, data: notice } },
        notices: async before => { calls.push(['list', before]); return { ok: true, data: { items: [], unread: 2, nextBefore: null } } },
        noticeRead: async ids => { calls.push(['read', ids]); return { ok: true, data: { unread: 0 } } },
        noticeAct: async (id, action) => { calls.push(['act', id, action]); return { ok: true, data: { notification: {}, unread: 1 } } },
        noticeRemove: async () => ({ ok: true, data: { unread: 1 } })
    }
    const n = createNotices({
        api,
        broadcast: p => sent.push(p),
        isBackground: () => background,
        raise: (notice, onClick) => raised.push({ notice, onClick }),
        focus: () => { focused++ }
    })
    return { n, sent, raised, calls, focused: () => focused }
}

test('a new notification in the background raises a desktop notice; clicking it opens the inbox', async () => {
    const s = setup()
    await s.n.onFrame({ type: 'notification', event: 'new', id: 7, unread: 3 })
    assert.equal(s.n.unread, 3)
    assert.equal(s.raised.length, 1)
    assert.equal(s.raised[0].notice.title, 'Alice wants to be friends')
    s.raised[0].onClick()
    assert.equal(s.focused(), 1)
    assert.deepEqual(s.sent.at(-1), { event: 'open', id: 7 })
})

test('no desktop notice while the launcher has focus, for a changed row, or with the switch off', async () => {
    const focused = setup({ background: false })
    await focused.n.onFrame({ type: 'notification', event: 'new', id: 7, unread: 1 })
    assert.equal(focused.raised.length, 0)
    assert.deepEqual(focused.calls, [])

    const changed = setup()
    await changed.n.onFrame({ type: 'notification', event: 'changed', id: 7, unread: 1 })
    assert.equal(changed.raised.length, 0)

    const off = setup({ notice: { id: 7, title: 'x', launcher: false } })
    await off.n.onFrame({ type: 'notification', event: 'new', id: 7, unread: 1 })
    assert.equal(off.raised.length, 0)
})

test('answers and reads validate before they leave, and keep the count', async () => {
    const s = setup()
    assert.equal((await s.n.handlers.act(null, 'x', 'accept')).status, 400)
    assert.equal((await s.n.handlers.act(null, 5, 'explode')).status, 400)
    await s.n.handlers.act(null, 5, 'accept')
    assert.deepEqual(s.calls.at(-1), ['act', 5, 'accept'])
    assert.equal(s.n.unread, 1)
    await s.n.handlers.read(null, [1, 'x', -2, 3])
    assert.deepEqual(s.calls.at(-1), ['read', [1, 3]])
    await s.n.handlers.read(null, 'all')
    assert.deepEqual(s.calls.at(-1), ['read', 'all'])
    await s.n.handlers.list(null, 'evil')
    assert.deepEqual(s.calls.at(-1), ['list', null])
})

test('another account starts from zero, and an answer for the last one is dropped', async () => {
    const s = setup()
    await s.n.refreshCount()
    assert.equal(s.n.unread, 4)
    s.n.reset()
    assert.equal(s.n.unread, 0)
    assert.deepEqual(s.sent.at(-1), { event: 'count', unread: 0 })
})

test('the live channel lets notification frames through and drops unknown events', async () => {
    const got = []
    const sockets = []
    class WS { constructor(){ sockets.push(this) } send(){} close(){} }
    const live = createLiveChannel({
        ticket: async () => ({ ok: true, data: { ticket: 'a'.repeat(64) } }),
        poll: async () => ({ ok: true, data: { friends: [] } }),
        url: 'ws://x',
        onEvent: (event, frame) => got.push([event, frame.type]),
        onSnapshot: () => {},
        WebSocket: WS,
        timers: { setTimeout: () => 0, clearTimeout(){}, setInterval: () => 0, clearInterval(){} }
    })
    live.start()
    await new Promise(r => setImmediate(r))
    const s = sockets[0]
    s.onmessage({ data: JSON.stringify({ type: 'auth_ok' }) })
    s.onmessage({ data: JSON.stringify({ channel: 'user:notifications', data: { type: 'notification', event: 'new', id: 1, unread: 1 } }) })
    s.onmessage({ data: JSON.stringify({ channel: 'user:notifications', data: { type: 'notification', event: 'explode', unread: 1 } }) })
    assert.deepEqual(got, [['new', 'notification']])
    live.stop()
})

test('the inbox frame and menu read their words in English and German', () => {
    const fs = require('fs')
    const path = require('path')
    const toml = require('toml')
    const read = id => toml.parse(fs.readFileSync(path.join(__dirname, '..', 'app', 'assets', 'lang', `${id}.toml`), 'utf8'))
    const KEYS = ['unread', 'empty', 'emptyText', 'loading', 'signIn', 'unavailable', 'accepted', 'declined', 'expired', 'justNow', 'minutesAgo', 'hoursAgo', 'daysAgo']
    for(const id of ['en_US', 'de_DE']){
        const lang = read(id)
        for(const k of ['inbox', 'inboxReadAll', 'inboxAll']) assert.equal(typeof lang.ejs.frame[k], 'string', `${id} ejs.frame.${k}`)
        for(const k of KEYS) assert.equal(typeof lang.js.notices[k], 'string', `${id} js.notices.${k}`)
        assert.match(lang.js.notices.minutesAgo, /\{n\}/)
    }
})
