/**
 * Development feedback (ION_DEV_FEEDBACK=1): click any element of the launcher, write a comment,
 * and it is kept with the element's selector, text, HTML and a window screenshot for a developer
 * (or Claude) to act on: `node scripts/devfeedback.mjs list`. The launcher's take on the
 * website's beta feedback tool, local only: no accounts, no live cursors.
 *
 * Comment (or Ctrl+Alt+C) picks an element; the composer's "+ element" adds more to the same
 * comment. Open comments are numbered pins on their elements; the list holds every comment.
 * The store (../devfeedback.js) is watched, so a reply or "done" from the CLI shows at once.
 */
/* global getCurrentView, VIEWS */
(function(){
    const Store = require('./assets/js/devfeedback')
    if(!Store.enabled()) return

    const TOOL = 'data-devfeedback'
    const SHOW_PINS_KEY = 'devfeedback.pins'

    let comments = []
    let picking = false
    let picks = []          // { sel, fx, fy, element }
    let composer = null     // { x, y }
    let selected = null     // comment id with its card open
    let listOpen = false
    let listAll = false
    let showPins = localStorage.getItem(SHOW_PINS_KEY) !== '0'

    // ---- DOM ------------------------------------------------------------------------------------

    const link = document.createElement('link')
    link.rel = 'stylesheet'
    link.href = './assets/css/devfeedback.css'
    document.head.appendChild(link)

    function el(tag, attrs = {}, ...children){
        const node = document.createElement(tag)
        for(const [k, v] of Object.entries(attrs)){
            if(k === 'class') node.className = v
            else if(k.startsWith('on')) node.addEventListener(k.slice(2), v)
            else if(v !== false && v != null) node.setAttribute(k, v === true ? '' : v)
        }
        for(const child of children.flat()){
            if(child != null && child !== false) node.append(child instanceof Node ? child : String(child))
        }
        return node
    }

    const root = el('div', { class: 'dfb', [TOOL]: true })
    const hover = el('div', { class: 'dfb-hover' })
    const pinLayer = el('div', { class: 'dfb-pins' })
    const pickLayer = el('div', { class: 'dfb-picks' })
    const popup = el('div', { class: 'dfb-popup', hidden: true })
    const list = el('div', { class: 'dfb-list', hidden: true })
    const bar = el('div', { class: 'dfb-bar' })
    root.append(pinLayer, pickLayer, hover, popup, list, bar)
    document.body.appendChild(root)

    // ---- Finding elements -----------------------------------------------------------------------

    function isTool(node){
        return !!node?.closest?.(`[${TOOL}]`)
    }

    function looksGenerated(id){
        return /\d{4,}|^[a-f0-9-]{16,}$/.test(id)
    }

    /** `#settingsContainer > div:nth-of-type(2) > button`, stopping at a unique id. */
    function selectorOf(node){
        const parts = []
        let depth = 0
        while(node && node !== document.documentElement && depth < 30){
            if(node.id && !looksGenerated(node.id) && document.querySelectorAll(`#${CSS.escape(node.id)}`).length === 1){
                parts.unshift(`#${CSS.escape(node.id)}`)
                break
            }
            const tag = node.tagName.toLowerCase()
            if(tag === 'body'){
                parts.unshift('body')
                break
            }
            const parent = node.parentElement
            let part = tag
            if(parent){
                const same = Array.from(parent.children).filter(c => c.tagName === node.tagName)
                if(same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`
            }
            parts.unshift(part)
            node = parent
            depth++
        }
        return parts.join(' > ')
    }

    function elementAt(x, y){
        for(const node of document.elementsFromPoint(x, y)){
            if(!isTool(node) && node !== document.documentElement && node !== document.body) return node
        }
        return null
    }

    function query(sel){
        if(!sel) return null
        try {
            return document.querySelector(sel)
        } catch {
            return null
        }
    }

    function visibleBox(node){
        if(!node || !node.isConnected) return null
        if(node.checkVisibility && !node.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return null
        const r = node.getBoundingClientRect()
        return r.width > 0 || r.height > 0 ? r : null
    }

    function clip(text, n){
        const t = String(text ?? '').replace(/\s+/g, ' ').trim()
        return t.length > n ? `${t.slice(0, n)}…` : t
    }

    function shortName(node){
        let s = node.tagName.toLowerCase()
        if(node.id) s += `#${node.id}`
        const cls = Array.from(node.classList).slice(0, 4)
        if(cls.length) s += `.${cls.join('.')}`
        return s
    }

    function describe(node){
        const r = node.getBoundingClientRect()
        const attrs = {}
        for(const a of Array.from(node.attributes)){
            if(['href', 'src', 'alt', 'title', 'role', 'type', 'name', 'aria-label', 'placeholder'].includes(a.name) || a.name.startsWith('data-')){
                attrs[a.name] = clip(a.value, 300)
            }
        }
        const chain = []
        for(let n = node; n && n !== document.body && chain.length < 10; n = n.parentElement) chain.push(shortName(n))
        const html = node.outerHTML
        return {
            tag: node.tagName.toLowerCase(),
            id: node.id || null,
            classes: Array.from(node.classList).slice(0, 20),
            text: clip(node.innerText ?? node.textContent, 500),
            html: html.length > 2500 ? `${html.slice(0, 2500)}…` : html,
            rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
            chain,
            attrs
        }
    }

    function pickFor(node, x, y){
        const r = node.getBoundingClientRect()
        return {
            sel: selectorOf(node),
            fx: r.width > 0 ? Math.min(1, Math.max(0, (x - r.left) / r.width)) : 0,
            fy: r.height > 0 ? Math.min(1, Math.max(0, (y - r.top) / r.height)) : 0,
            element: describe(node)
        }
    }

    /** Where a target is now, or null when its element is not on screen. */
    function placeTarget(t){
        const r = visibleBox(query(t.sel))
        return r ? { x: r.left + t.fx * r.width, y: r.top + t.fy * r.height, box: r } : null
    }

    function viewName(){
        try {
            const current = getCurrentView()
            return Object.keys(VIEWS).find(k => VIEWS[k] === current) || current || null
        } catch {
            return null
        }
    }

    /** The open tab of the settings view, when it is open. */
    function settingsTab(){
        const tab = document.querySelector('#settingsContainer .settingsNavItem[selected], #settingsContainer [aria-selected="true"]')
        return tab ? clip(tab.textContent, 60) : null
    }

    function context(){
        let version = null
        try {
            version = require('@electron/remote').app.getVersion()
        } catch {
            // Without remote the version is left out.
        }
        return {
            view: viewName(),
            settingsTab: viewName() === 'settings' ? settingsTab() : null,
            viewport: { w: innerWidth, h: innerHeight },
            dpr: devicePixelRatio,
            platform: process.platform,
            version,
            at: new Date().toISOString()
        }
    }

    // ---- Drawing --------------------------------------------------------------------------------

    function reload(){
        comments = Store.load().comments
        render()
    }

    function openComments(){
        return comments.filter(c => c.status === 'open')
    }

    function render(){
        const open = openComments()
        bar.replaceChildren(
            el('button', { class: `dfb-btn${picking ? ' is-on' : ''}`, title: 'Comment on an element (Ctrl+Alt+C)', onclick: () => picking ? stopPicking() : startPicking() }, picking ? 'Picking… (Esc)' : 'Comment'),
            el('button', { class: `dfb-btn${listOpen ? ' is-on' : ''}`, title: 'All comments', onclick: () => { listOpen = !listOpen; render() } }, `List ${open.length}`),
            el('button', { class: `dfb-btn${showPins ? ' is-on' : ''}`, title: 'Show pins on the page', onclick: () => { showPins = !showPins; localStorage.setItem(SHOW_PINS_KEY, showPins ? '1' : '0'); render() } }, 'Pins')
        )
        renderList()
        // The composer steps aside while more elements are picked.
        if(picking) popup.hidden = true
        else renderPopup()
        place()
    }

    /** Pins, picked-element outlines and the popup's position; run often, layouts move. */
    function place(){
        pinLayer.replaceChildren()
        if(showPins){
            for(const c of openComments()){
                c.targets.forEach((t, i) => {
                    const at = placeTarget(t)
                    if(!at) return
                    const label = c.targets.length > 1 ? `${c.id}${i ? String.fromCharCode(97 + i) : ''}` : String(c.id)
                    pinLayer.append(el('button', {
                        class: `dfb-pin${selected === c.id ? ' is-selected' : ''}`,
                        style: `left:${Math.min(Math.max(at.x, 14), innerWidth - 14)}px;top:${Math.max(at.y, 24)}px`,
                        title: clip(c.body, 120),
                        onclick: e => { e.stopPropagation(); select(c.id, at.x, at.y) }
                    }, label))
                })
            }
        }
        pickLayer.replaceChildren()
        const outlined = picks.slice()
        if(selected != null){
            const c = comments.find(x => x.id === selected)
            if(c) outlined.push(...c.targets)
        }
        for(const t of outlined){
            const r = visibleBox(query(t.sel))
            if(r) pickLayer.append(el('div', { class: 'dfb-outline', style: box(r) }))
        }
    }

    function box(r){
        return `left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px`
    }

    function positionPopup(x, y){
        popup.hidden = false
        const w = popup.offsetWidth || 320
        const h = popup.offsetHeight || 160
        const left = Math.min(Math.max(8, x + 14), innerWidth - w - 8)
        const top = Math.min(Math.max(8, y + 14), innerHeight - h - 56)
        popup.style.left = `${left}px`
        popup.style.top = `${top}px`
    }

    function when(iso){
        return new Date(iso).toLocaleString()
    }

    function renderPopup(){
        if(composer){
            const text = el('textarea', { class: 'dfb-text', rows: 4, placeholder: 'What should change here?' })
            text.value = composer.text ?? ''
            text.addEventListener('input', () => { composer.text = text.value })
            text.addEventListener('keydown', e => {
                if(e.key === 'Enter' && (e.ctrlKey || e.metaKey)){ e.preventDefault(); send() }
                if(e.key === 'Escape'){ e.preventDefault(); closeComposer() }
            })
            popup.replaceChildren(
                el('div', { class: 'dfb-head' }, `New comment · ${picks.length} element${picks.length === 1 ? '' : 's'}`),
                el('div', { class: 'dfb-picked' }, picks.map((p, i) => el('span', { class: 'dfb-chip', title: p.sel },
                    `${p.element.tag}${p.element.id ? '#' + p.element.id : ''}`,
                    el('button', { class: 'dfb-x', title: 'Remove', onclick: () => { picks.splice(i, 1); picks.length ? render() : closeComposer() } }, '×')))),
                text,
                el('div', { class: 'dfb-row' },
                    el('button', { class: 'dfb-btn', onclick: () => startPicking(true) }, '+ element'),
                    el('span', { class: 'dfb-grow' }),
                    el('button', { class: 'dfb-btn', onclick: closeComposer }, 'Cancel'),
                    el('button', { class: 'dfb-btn is-primary', onclick: send }, 'Save'))
            )
            positionPopup(composer.x, composer.y)
            setTimeout(() => text.focus(), 0)
            return
        }
        const c = comments.find(x => x.id === selected)
        if(!c){
            popup.hidden = true
            return
        }
        const reply = el('textarea', { class: 'dfb-text', rows: 2, placeholder: 'Reply' })
        reply.addEventListener('keydown', e => {
            if(e.key === 'Enter' && (e.ctrlKey || e.metaKey)){
                e.preventDefault()
                if(reply.value.trim()){ Store.reply(c.id, reply.value.trim()); reload() }
            }
        })
        const status = s => () => { Store.setStatus(c.id, s); reload() }
        popup.replaceChildren(
            el('div', { class: 'dfb-head' }, `#${c.id} · ${c.status}`, el('span', { class: 'dfb-grow' }),
                el('button', { class: 'dfb-x', title: 'Close', onclick: () => select(null) }, '×')),
            el('div', { class: 'dfb-body' }, c.body),
            el('div', { class: 'dfb-meta' }, `${c.view ?? '?'} · ${when(c.createdAt)}`),
            c.resolution ? el('div', { class: 'dfb-resolution' }, c.resolution) : null,
            c.replies.map(r => el('div', { class: `dfb-reply${r.dev ? ' is-dev' : ''}` }, el('b', {}, r.name), ' ', r.body)),
            reply,
            el('div', { class: 'dfb-row' },
                el('button', { class: 'dfb-btn is-danger', onclick: () => { Store.remove(c.id); selected = null; reload() } }, 'Delete'),
                el('span', { class: 'dfb-grow' }),
                c.status === 'open'
                    ? [el('button', { class: 'dfb-btn', onclick: status('wontfix') }, 'Won\'t fix'), el('button', { class: 'dfb-btn is-primary', onclick: status('done') }, 'Done')]
                    : el('button', { class: 'dfb-btn', onclick: status('open') }, 'Reopen'))
        )
        const at = c.targets.map(placeTarget).find(Boolean)
        positionPopup(selectedAt?.x ?? at?.x ?? innerWidth / 2 - 160, selectedAt?.y ?? at?.y ?? innerHeight / 3)
    }

    function renderList(){
        list.hidden = !listOpen
        if(!listOpen) return
        const shown = (listAll ? comments : openComments()).slice().reverse()
        list.replaceChildren(
            el('div', { class: 'dfb-head' }, 'Comments', el('span', { class: 'dfb-grow' }),
                el('label', { class: 'dfb-check' }, el('input', { type: 'checkbox', checked: listAll, onchange: e => { listAll = e.target.checked; render() } }), 'resolved too'),
                el('button', { class: 'dfb-x', title: 'Close', onclick: () => { listOpen = false; render() } }, '×')),
            shown.length ? shown.map(c => el('button', { class: `dfb-item is-${c.status}`, onclick: () => select(c.id) },
                el('span', { class: 'dfb-item-id' }, `#${c.id}`),
                el('span', { class: 'dfb-item-body' }, clip(c.body, 90)),
                el('span', { class: 'dfb-item-meta' }, `${c.view ?? ''}${c.status === 'open' ? '' : ' · ' + c.status}${c.replies.length ? ' · ' + c.replies.length + ' repl.' : ''}`)))
                : el('div', { class: 'dfb-empty' }, 'No comments.'),
            el('div', { class: 'dfb-meta' }, `Stored in ${Store.file()}`)
        )
    }

    let selectedAt = null
    function select(id, x, y){
        selected = id
        selectedAt = x != null ? { x, y } : null
        composer = null
        render()
    }

    // ---- Picking --------------------------------------------------------------------------------

    function startPicking(add = false){
        if(!add){
            picks = []
            composer = null
        }
        selected = null
        picking = true
        document.documentElement.classList.add('dfb-picking')
        popup.hidden = true
        render()
    }

    function stopPicking(){
        picking = false
        hover.style.display = 'none'
        document.documentElement.classList.remove('dfb-picking')
        render()
    }

    function closeComposer(){
        composer = null
        picks = []
        render()
    }

    const swallow = e => {
        if(!picking || isTool(e.target)) return
        e.preventDefault()
        e.stopImmediatePropagation()
    }
    for(const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'dblclick', 'contextmenu']) window.addEventListener(type, swallow, true)

    window.addEventListener('mousemove', e => {
        if(!picking) return
        const node = elementAt(e.clientX, e.clientY)
        const r = node && node.getBoundingClientRect()
        if(!r){
            hover.style.display = 'none'
            return
        }
        hover.style.cssText = `display:block;${box(r)}`
        hover.dataset.label = shortName(node)
    }, true)

    window.addEventListener('click', e => {
        if(!picking || isTool(e.target)) return
        e.preventDefault()
        e.stopImmediatePropagation()
        const node = elementAt(e.clientX, e.clientY)
        if(!node) return
        picks.push(pickFor(node, e.clientX, e.clientY))
        // Shift+click keeps picking, for a comment about several elements.
        if(e.shiftKey) return render()
        if(!composer) composer = { x: e.clientX, y: e.clientY, text: '' }
        stopPicking()
    }, true)

    window.addEventListener('keydown', e => {
        if(e.ctrlKey && e.altKey && (e.key === 'c' || e.key === 'C')){
            e.preventDefault()
            picking ? stopPicking() : startPicking()
            return
        }
        if(e.key !== 'Escape') return
        if(picking){ e.preventDefault(); stopPicking(); if(!picks.length) closeComposer() }
        else if(composer){ e.preventDefault(); closeComposer() }
        else if(selected != null){ e.preventDefault(); select(null) }
        else if(listOpen){ e.preventDefault(); listOpen = false; render() }
    }, true)

    // ---- Saving ---------------------------------------------------------------------------------

    /** The window as the tester sees it, without the tool's own layers. */
    async function screenshot(){
        try {
            root.style.visibility = 'hidden'
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
            const image = await require('@electron/remote').getCurrentWindow().webContents.capturePage()
            return image.toPNG()
        } catch {
            return null
        } finally {
            root.style.visibility = ''
        }
    }

    let sending = false
    async function send(){
        const body = (composer?.text ?? '').trim()
        if(!body || !picks.length || sending) return
        sending = true
        try {
            const shot = await screenshot()
            const ctx = context()
            const c = Store.create({ view: ctx.view, body, targets: picks, context: ctx }, shot)
            composer = null
            picks = []
            comments = Store.load().comments
            select(null)
            flash(`Saved #${c.id}`)
        } catch (err) {
            flash(`Could not save: ${err.message}`)
        } finally {
            sending = false
        }
    }

    function flash(text){
        const note = el('div', { class: 'dfb-flash' }, text)
        root.append(note)
        setTimeout(() => note.remove(), 2200)
    }

    // ---- Keeping up -----------------------------------------------------------------------------

    let placing = false
    setInterval(() => {
        if(placing) return
        placing = true
        requestAnimationFrame(() => { place(); placing = false })
    }, 350)
    window.addEventListener('resize', place)

    // The CLI (scripts/devfeedback.mjs) writes the same file: follow it.
    let watchTimer = null
    try {
        require('fs').mkdirSync(Store.dir(), { recursive: true })
        require('fs').watch(Store.dir(), () => {
            clearTimeout(watchTimer)
            watchTimer = setTimeout(() => {
                const keep = composer
                comments = Store.load().comments
                if(!keep) render()
                else { renderList(); place() }
            }, 150)
        })
    } catch {
        // Not watched: the page shows changes on its next save.
    }

    reload()
})()
