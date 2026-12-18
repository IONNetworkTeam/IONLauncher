/**
 * The notification center in the launcher: the bell's count, its list and answers, and a desktop
 * notice for news that lands while the launcher is in the background.
 *
 * The inbox lives on the network (IONNexus) and is the same one the website, the game and the
 * notification mails read: reading it here reads it everywhere. The socket's `notification` frames
 * carry no words, only what moved and the unread count; this module re-reads what it needs. A
 * desktop notice is raised only for a `new` frame, while no launcher window has focus, and only if
 * the player's `launcher` switch for that category is on (the API answers it with the item).
 *
 * Renderer IPC (`notices:*`): list(before?), count, read(ids|'all'), act(id, action), remove(id).
 * Broadcast to every window: `notices:event` `{event: 'count'|'changed'|'open', unread?, id?}`.
 *
 * @module friends/notices
 */
const silent = { info(){}, warn(){}, error(){}, debug(){} }

const isId = v => Number.isSafeInteger(v) && v > 0

/**
 * @param {Object} deps
 * @param {Object} deps.api friends/api.js (the notice routes).
 * @param {(payload: Object) => void} deps.broadcast `notices:event` to every window.
 * @param {() => boolean} deps.isBackground Whether no launcher window has focus.
 * @param {(notice: {title: string, body: string|null}, onClick: () => void) => void} deps.raise A desktop notice.
 * @param {() => void} deps.focus Bring the launcher window forward.
 * @param {'en'|'de'} [deps.lang] The launcher's language; the network words the inbox in it.
 * @param {Object} [deps.logger]
 */
function createNotices({ api, broadcast, isBackground, raise, focus, lang = 'en', logger = silent }){
    let unread = 0
    let generation = 0

    function setUnread(n){
        if(typeof n !== 'number' || n < 0 || n === unread) return
        unread = n
        broadcast({ event: 'count', unread })
    }

    async function refreshCount(){
        const gen = generation
        const res = await api.noticeCount()
        if(gen === generation && res.ok) setUnread(res.data?.unread)
        return unread
    }

    /** A `notification` frame from the live channel. */
    async function onFrame(frame){
        if(!frame || typeof frame !== 'object') return
        setUnread(frame.unread)
        broadcast({ event: 'changed', id: isId(frame.id) ? frame.id : null, unread })
        if(frame.event !== 'new' || !isId(frame.id) || !isBackground()) return
        const gen = generation
        const res = await api.notice(frame.id, lang)
        if(gen !== generation || !res.ok || !res.data || res.data.launcher !== true) return
        const notice = res.data
        if(typeof notice.title !== 'string' || !notice.title) return
        logger.info(`Notices: desktop notice for ${notice.kind ?? 'a notification'}.`)
        raise({ title: notice.title, body: typeof notice.body === 'string' ? notice.body : null }, () => {
            focus()
            broadcast({ event: 'open', id: notice.id })
        })
    }

    /** Another account, or signed out: nothing of the last one stays. */
    function reset(){
        generation++
        unread = 0
        broadcast({ event: 'count', unread: 0 })
    }

    const handlers = {
        list: (_e, before) => api.notices(isId(before) ? before : null, lang).then(res => {
            if(res.ok) setUnread(res.data?.unread)
            return res
        }),
        count: () => refreshCount(),
        read: async (_e, ids) => {
            const which = ids === 'all' ? 'all' : Array.isArray(ids) ? ids.filter(isId).slice(0, 200) : []
            if(which !== 'all' && which.length === 0) return { ok: true, status: 200, data: { unread } }
            const res = await api.noticeRead(which)
            if(res.ok) setUnread(res.data?.unread)
            return res
        },
        act: async (_e, id, action) => {
            if(!isId(id) || (action !== 'accept' && action !== 'decline')) return { ok: false, status: 400, code: 'BAD_REQUEST', error: null }
            const res = await api.noticeAct(id, action, lang)
            if(res.ok) setUnread(res.data?.unread)
            return res
        },
        remove: async (_e, id) => {
            if(!isId(id)) return { ok: false, status: 400, code: 'BAD_REQUEST', error: null }
            const res = await api.noticeRemove(id)
            if(res.ok) setUnread(res.data?.unread)
            return res
        }
    }

    return { handlers, onFrame, refreshCount, reset, get unread(){ return unread } }
}

module.exports = { createNotices }
