/**
 * The inbox in the title bar: the bell's count and its menu. The network's notification center,
 * the same inbox the website, the game and the notification mails read, so reading it here reads
 * it everywhere.
 *
 * The data comes from the main process over `notices:*` (friends/notices.js), on the launcher's
 * friends session; `notices:event` moves the count, asks for a re-read while the menu is open, and
 * opens the menu when a desktop notice is clicked. A row opens its page on the website in a tab;
 * Accept and Decline answer in place. The words are the network's own, in the launcher's language; only the menu's
 * frame is in `[js.notices]`.
 */
/* global ipcRenderer, Lang, LoggerUtil, showTab, escapeHtml */
const NoticeWeb = require('./assets/js/weburl')

const Notices = (() => {
    const log = LoggerUtil.getLogger('Notices')
    const t = (k, p) => Lang.queryJS(`notices.${k}`, p)
    const button = document.getElementById('noticeButton')
    const badge = document.getElementById('noticeBadge')
    const menu = document.getElementById('noticeMenu')
    const list = menu.querySelector('.nm-list')
    const unreadLabel = menu.querySelector('.nm-unread')
    const readAll = menu.querySelector('[data-read-all]')

    let unread = 0
    let rows = []
    let state = 'idle' // idle | loading | ready | error | signin
    const busy = new Set()
    const refusals = new Map()
    let readTimer = null

    const isOpen = () => menu.classList.contains('is-open')

    function setCount(n){
        if(typeof n !== 'number' || n < 0) return
        unread = n
        badge.textContent = n > 99 ? '99+' : String(n)
        badge.classList.toggle('hidden', n === 0)
        unreadLabel.textContent = n > 0 ? String(n) : ''
        readAll.hidden = n === 0
        button.setAttribute('aria-label', n > 0 ? `${button.title}, ${t('unread', { n })}` : button.title)
    }

    function when(iso){
        const at = Date.parse(iso)
        if(!Number.isFinite(at)) return ''
        const m = Math.max(0, Math.floor((Date.now() - at) / 60000))
        if(m < 1) return t('justNow')
        if(m < 60) return t('minutesAgo', { n: m })
        const h = Math.floor(m / 60)
        if(h < 24) return t('hoursAgo', { n: h })
        return t('daysAgo', { n: Math.floor(h / 24) })
    }

    /** A head through the website's nick-gated skin route, else the kind's item. */
    function picture(n){
        const base = NoticeWeb.url.replace(/\/$/, '')
        if(n.actor?.name && (n.category === 'friends' || n.icon === 'player_head')){
            return `<img src="${escapeHtml(`${base}/skin/face/64/${encodeURIComponent(n.actor.name)}.png`)}" alt="" onerror="this.remove()">`
        }
        const icon = /^[a-z0-9_]+$/.test(n.icon ?? '') ? n.icon : 'paper'
        return `<img class="item" src="${escapeHtml(`${base}/mc/item/${icon}.png`)}" alt="" onerror="this.remove()">`
    }

    function rowHtml(n){
        const settled = { accepted: t('accepted'), declined: t('declined'), expired: t('expired') }[n.state]
        const actions = (n.actions ?? []).filter(a => a.id === 'accept' || a.id === 'decline')
        return `<div class="nm-row" data-id="${n.id}" ${n.href ? `data-href="${escapeHtml(n.href)}"` : ''}>
            <span class="nm-pic">${picture(n)}</span>
            <span>
                <span class="nm-text">${escapeHtml(n.title)}</span>
                ${n.body ? `<span class="nm-body">${escapeHtml(n.body)}</span>` : ''}
                <span class="nm-meta"><span>${escapeHtml(when(n.updatedAt))}</span>${settled ? `<span class="nm-tag">${escapeHtml(settled)}</span>` : ''}</span>
                ${actions.length ? `<span class="nm-actions">${actions.map(a => `<button class="nm-btn ${a.id === 'accept' ? 'primary' : ''}" data-act="${a.id}" ${busy.has(n.id) ? 'disabled' : ''}>${escapeHtml(a.label)}</button>`).join('')}</span>` : ''}
                ${refusals.has(n.id) ? `<span class="nm-err">${escapeHtml(refusals.get(n.id))}</span>` : ''}
            </span>
            ${n.readAt ? '<span></span>' : '<span class="nm-dot"></span>'}
        </div>`
    }

    function render(){
        if(state === 'signin'){ list.innerHTML = `<div class="nm-empty">${escapeHtml(t('signIn'))}</div>`; return }
        if(state === 'loading' && rows.length === 0){ list.innerHTML = `<div class="nm-empty">${escapeHtml(t('loading'))}</div>`; return }
        if(state === 'error' && rows.length === 0){ list.innerHTML = `<div class="nm-empty">${escapeHtml(t('unavailable'))}</div>`; return }
        if(rows.length === 0){ list.innerHTML = `<div class="nm-empty"><b>${escapeHtml(t('empty'))}</b>${escapeHtml(t('emptyText'))}</div>`; return }
        list.innerHTML = rows.map(rowHtml).join('')
    }

    async function load(){
        if(rows.length === 0) state = 'loading'
        render()
        const res = await ipcRenderer.invoke('notices:list').catch(() => ({ ok: false }))
        if(res.ok && Array.isArray(res.data?.items)){
            rows = res.data.items.filter(n => n && typeof n.id === 'number' && typeof n.title === 'string')
            setCount(res.data.unread)
            state = 'ready'
        } else {
            state = res.code === 'NO_SESSION' ? 'signin' : 'error'
        }
        render()
        scheduleRead()
    }

    /** What the menu shows is read after a moment open, the website's way. */
    function scheduleRead(){
        clearTimeout(readTimer)
        if(!isOpen()) return
        const ids = rows.filter(n => !n.readAt).map(n => n.id)
        if(ids.length === 0) return
        readTimer = setTimeout(async () => {
            if(!isOpen()) return
            const at = new Date().toISOString()
            rows = rows.map(n => ids.includes(n.id) ? { ...n, readAt: n.readAt ?? at } : n)
            render()
            const res = await ipcRenderer.invoke('notices:read', ids).catch(() => null)
            if(res?.ok) setCount(res.data?.unread)
        }, 1500)
    }

    function toggle(open = !isOpen()){
        menu.classList.toggle('is-open', open)
        menu.setAttribute('aria-hidden', String(!open))
        button.setAttribute('aria-expanded', String(open))
        if(open) load()
        else clearTimeout(readTimer)
    }

    /** A site path, in the tab it belongs to. */
    function openHref(href){
        if(typeof href !== 'string' || !href.startsWith('/') || href.startsWith('//')) return
        toggle(false)
        showTab(href.startsWith('/challenges') ? 'challenges' : 'stats', href)
    }

    async function act(id, action){
        busy.add(id)
        refusals.delete(id)
        render()
        const res = await ipcRenderer.invoke('notices:act', id, action).catch(() => ({ ok: false }))
        busy.delete(id)
        if(res.ok && res.data?.notification){
            rows = rows.map(n => n.id === id ? res.data.notification : n)
            setCount(res.data.unread)
        } else {
            refusals.set(id, res.error || t('unavailable'))
            log.info(`An answer was refused (${res.code ?? res.status}).`)
        }
        render()
    }

    button.addEventListener('click', e => { e.stopPropagation(); toggle() })
    document.addEventListener('click', e => { if(isOpen() && !e.target.closest('#noticeMenu') && !e.target.closest('#noticeButton')) toggle(false) })
    document.addEventListener('keydown', e => { if(e.key === 'Escape' && isOpen()) toggle(false) })
    list.addEventListener('click', e => {
        const row = e.target.closest('.nm-row')
        if(!row) return
        const id = Number(row.dataset.id)
        const action = e.target.closest('[data-act]')?.dataset.act
        if(action){ e.stopPropagation(); act(id, action); return }
        if(row.dataset.href) openHref(row.dataset.href)
    })
    readAll.addEventListener('click', async () => {
        rows = rows.map(n => ({ ...n, readAt: n.readAt ?? new Date().toISOString() }))
        render()
        const res = await ipcRenderer.invoke('notices:read', 'all').catch(() => null)
        if(res?.ok) setCount(res.data?.unread)
    })
    menu.querySelector('[data-all]').addEventListener('click', () => openHref('/account/notifications'))

    let rereadTimer = null
    ipcRenderer.on('notices:event', (_e, m) => {
        if(!m || typeof m !== 'object') return
        if(typeof m.unread === 'number') setCount(m.unread)
        if(m.event === 'count' && m.unread === 0 && !isOpen()) rows = []
        if(m.event === 'changed' && isOpen()){
            clearTimeout(rereadTimer)
            rereadTimer = setTimeout(load, 300)
        }
        if(m.event === 'open') toggle(true)
    })

    ipcRenderer.invoke('notices:count').then(setCount).catch(() => {})

    return { toggle }
})()
