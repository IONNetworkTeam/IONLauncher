/**
 * The mod browser: search Modrinth for mods, resource packs and shader packs that fit the release
 * being configured, and install them with their dependencies (contentinstall.js does the work).
 * Opened from the settings Mods tab; a big dialog in the launcher's dialog style (dialog.css,
 * contentbrowser.css).
 */
const ContentInstall      = require('./assets/js/contentinstall')
const { ModrinthSource }  = require('./assets/js/modrinthsource')
const ContentWatchCB      = require('./assets/js/contentwatch')

const loggerContentBrowser = LoggerUtil.getLogger('ContentBrowser')

const ContentBrowser = (() => {

    const PAGE = 20
    const KIND_ORDER = ['mod', 'resourcepack', 'shader']
    const source = new ModrinthSource()
    const hashes = new ContentInstall.HashCache()

    const t = (key, vars) => escapeHtml(Lang.queryJS(`contentBrowser.${key}`, vars))
    const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 })

    let root = null
    let ctx = null
    // The project each listed row shows, so badges can be redrawn when the folders change.
    const projectOfRow = new WeakMap()

    function ago(iso){
        if(!iso) return ''
        const days = Math.floor((Date.now() - Date.parse(iso)) / 86400000)
        if(days < 1) return t('today')
        if(days < 30) return t('daysAgo', { n: days })
        if(days < 365) return t('monthsAgo', { n: Math.floor(days / 30) })
        return t('yearsAgo', { n: Math.floor(days / 365) })
    }

    /** The release's own mods (every mod module, sub-modules included): their paths and artifact ids. */
    function releaseMods(serv){
        const files = []
        const ids = []
        const walk = mdls => {
            for(const mdl of mdls){
                const type = mdl.rawModule.type
                if(type === Type.ForgeMod || type === Type.FabricMod || type === Type.LiteMod){
                    files.push(mdl.getPath())
                    const artifact = mdl.getMavenComponents?.()?.artifact
                    if(artifact) ids.push(artifact)
                }
                walk(mdl.subModules ?? [])
            }
        }
        walk(serv.modules)
        return { files, ids }
    }

    function build(){
        root = document.createElement('div')
        root.className = 'dlg cb'
        root.hidden = true
        root.innerHTML = `
            <div class="dlg-card cb-card" role="dialog" aria-modal="true" aria-labelledby="cbTitle">
                <div class="cb-top">
                    ${dialogHead('download', t('kicker'))}
                    <button type="button" class="cb-close" data-cb="close" aria-label="${t('close')}">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
                    </button>
                </div>
                <h2 id="cbTitle" class="dlg-title cb-title"></h2>
                <p class="cb-target" data-cb="target"></p>
                <div class="cb-tabs" role="tablist">
                    ${KIND_ORDER.map(k => `<button type="button" role="tab" class="cb-tab" data-kind="${k}">${t(`tab.${k}`)}</button>`).join('')}
                </div>
                <div class="cb-bar">
                    <label class="cb-search">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
                        <input type="search" class="dlg-input" data-cb="query" spellcheck="false" autocomplete="off">
                    </label>
                    <select class="cb-sort" data-cb="sort" aria-label="${t('sortLabel')}">
                        ${['relevance', 'downloads', 'follows', 'newest', 'updated'].map(s => `<option value="${s}">${t(`sort.${s}`)}</option>`).join('')}
                    </select>
                </div>
                <div class="dlg-alert" data-cb="alert" hidden></div>
                <ul class="dlg-list cb-list" data-cb="list" aria-live="polite"></ul>
                <div class="dlg-actions">
                    <span class="cb-foot">${t('footer')}</span>
                    <span class="dlg-spacer"></span>
                    <button type="button" class="dlg-btn dlg-primary" data-cb="done">${t('done')}</button>
                </div>
            </div>`

        const q = sel => root.querySelector(`[data-cb="${sel}"]`)
        q('close').onclick = close
        q('done').onclick = close
        root.addEventListener('mousedown', e => { if(e.target === root) close() })
        root.addEventListener('keydown', e => {
            if(e.key === 'Escape'){
                e.stopPropagation()
                close()
            }
        })
        for(const tab of root.querySelectorAll('.cb-tab')){
            tab.onclick = () => {
                if(ctx == null || ctx.kind === tab.dataset.kind) return
                // A search for a mod means nothing among shader packs: each tab starts fresh.
                el('query').value = ''
                selectKind(tab.dataset.kind)
                el('query').focus()
            }
        }
        let debounce = null
        q('query').oninput = () => {
            clearTimeout(debounce)
            debounce = setTimeout(() => search(true), 300)
        }
        q('sort').onchange = () => search(true)
        q('list').addEventListener('scroll', () => {
            const list = q('list')
            if(list.scrollTop + list.clientHeight > list.scrollHeight - 240) search(false)
        })
        document.body.appendChild(root)
    }

    const el = sel => root.querySelector(`[data-cb="${sel}"]`)

    function showAlert(text){
        const alert = el('alert')
        alert.textContent = text ?? ''
        alert.hidden = !text
    }

    /**
     * Open the browser for the release being configured.
     *
     * @param {'mod'|'resourcepack'|'shader'} [kind] The tab to start on.
     */
    async function open(kind = 'mod'){
        if(root == null) build()
        const serverId = ConfigManager.getSelectedServer()
        const serv = (await DistroAPI.getDistribution()).getServerById(serverId)
        if(serv == null) return
        const target = ContentInstall.targetForServer(serv.rawServer)
        ctx = {
            serverId,
            target,
            instanceDir: path.join(ConfigManager.getInstanceDirectory(), serv.rawServer.id),
            release: releaseMods(serv),
            state: {},
            changed: new Set(),
            busy: new Set(),
            kind: null,
            unwatch: null,
            token: 0,
            offset: 0,
            total: 0,
            loading: false
        }
        root.querySelector('.cb-title').textContent = Lang.queryJS('contentBrowser.title', { release: serv.rawServer.name })
        el('target').innerHTML = `<span>${escapeHtml(target.mcVersion)}</span>${target.loader ? `<span>${t(`loader.${target.loader}`)}</span>` : ''}<span class="cb-source">${t('source')}</span>`
        root.querySelector('.cb-tab[data-kind="mod"]').disabled = target.loader == null
        if(target.loader == null && kind === 'mod') kind = 'resourcepack'
        el('query').value = ''
        el('sort').value = 'relevance'
        openDialog(root)
        const run = ctx
        run.unwatch = ContentWatchCB.subscribe(run.instanceDir, target.mcVersion, kinds => onFoldersChanged(run, kinds))
        selectKind(kind)
        el('query').focus()
    }

    /**
     * Files came, went or were renamed in the instance (by hand, a drop, another install): look
     * again and redraw the badges of the listed rows, so "Installed" is always what's on disk.
     */
    async function onFoldersChanged(run, kinds){
        if(ctx !== run) return
        for(const k of kinds) delete run.state[k]
        const kind = run.kind
        if(!kinds.has(kind)) return
        const state = await stateFor(kind)
        if(ctx !== run || run.kind !== kind) return
        for(const li of el('list').querySelectorAll('.cb-row')){
            const project = projectOfRow.get(li)
            if(project == null || run.busy.has(project.id)) continue
            const status = statusOf(project, state)
            // Leave rows whose badge is right alone (an open version picker stays open).
            if((li.dataset.status ?? '') !== (status ?? '')) renderAction(li, project, kind, status)
        }
    }

    function close(){
        if(root == null || root.hidden) return
        const changed = ctx?.changed ?? new Set()
        ctx?.unwatch?.()
        ctx = null
        closeDialog(root)
        if(changed.size > 0) refreshSettings(changed).catch(err => loggerContentBrowser.warn('Could not refresh the Mods tab.', err))
    }

    /** Show what was installed in the settings Mods tab without losing unsaved toggles. */
    async function refreshSettings(changed){
        if(getCurrentView() !== VIEWS.settings || selectedSettingsTab !== 'settingsTabMods') return
        if(changed.has('mod')){
            saveDropinModConfiguration()
            await reloadDropinMods()
        }
        if(changed.has('shader')){
            saveShaderpackSettings()
            await resolveShaderpacksForUI()
        }
    }

    function selectKind(kind){
        if(ctx == null) return
        ctx.kind = kind
        for(const tab of root.querySelectorAll('.cb-tab')){
            const on = tab.dataset.kind === kind
            tab.classList.toggle('is-on', on)
            tab.setAttribute('aria-selected', String(on))
        }
        el('query').placeholder = Lang.queryJS(`contentBrowser.searchPlaceholder.${kind}`)
        search(true)
    }

    /** What the instance has of the current kind; looked up once per kind and after installs. */
    function stateFor(kind){
        if(ctx.state[kind] == null){
            ctx.state[kind] = ContentInstall.inspectInstance({
                source, instanceDir: ctx.instanceDir, kind, target: ctx.target,
                releaseFiles: ctx.release.files, releaseIds: ctx.release.ids, hashes
            }).catch(err => {
                loggerContentBrowser.warn('Could not inspect the instance.', err)
                return { installed: new Map(), provided: new Set(), modIds: new Set(), releaseModIds: new Set() }
            })
        }
        return ctx.state[kind]
    }

    /**
     * Load results. `fresh` starts a new search from the top; otherwise the next page is added
     * (when there is one and none is loading).
     */
    async function search(fresh){
        if(ctx == null) return
        const list = el('list')
        if(fresh){
            ctx.token++
            ctx.offset = 0
            ctx.total = 0
            ctx.loading = false
            list.innerHTML = ''
            list.scrollTop = 0
            showAlert(null)
        } else if(ctx.loading || ctx.offset >= ctx.total){
            return
        }
        const token = ctx.token
        const kind = ctx.kind
        ctx.loading = true
        const more = document.createElement('li')
        more.className = 'cb-more'
        more.innerHTML = `<span class="cb-spin"></span>${t('loading')}`
        list.appendChild(more)
        try {
            const [res, state] = await Promise.all([
                source.search({ kind, query: el('query').value.trim(), sort: el('sort').value, offset: ctx.offset, limit: PAGE, target: ctx.target }),
                stateFor(kind)
            ])
            if(ctx == null || token !== ctx.token) return
            more.remove()
            ctx.offset += res.hits.length
            ctx.total = res.hits.length < PAGE ? ctx.offset : res.total
            for(const project of res.hits) list.appendChild(row(project, kind, state))
            if(ctx.offset === 0){
                const empty = document.createElement('li')
                empty.className = 'cb-empty'
                empty.textContent = Lang.queryJS('contentBrowser.empty')
                list.appendChild(empty)
            }
        } catch(err) {
            if(ctx == null || token !== ctx.token) return
            loggerContentBrowser.warn('Search failed.', err)
            more.innerHTML = `${t('searchFailed')} <button type="button" class="dlg-btn dlg-ghost is-small">${t('retry')}</button>`
            more.classList.add('is-error')
            more.querySelector('button').onclick = () => {
                more.remove()
                search(ctx.offset === 0)
            }
        } finally {
            if(ctx != null && token === ctx.token) ctx.loading = false
        }
    }

    /** The status of a project: installed in the instance, shipped by the release, or neither. */
    function statusOf(project, state){
        if(state.installed.has(project.id)) return 'installed'
        if(ContentInstall.providedByRelease({ ...project, kind: ctx.kind }, state)) return 'provided'
        return null
    }

    function row(project, kind, state){
        const li = document.createElement('li')
        li.className = 'cb-row'
        li.dataset.project = project.id
        li.innerHTML = `
            <div class="cb-row-head">
                ${project.icon ? `<img class="dlg-row-img cb-icon" src="${escapeHtml(project.icon)}" alt="" loading="lazy">` : '<span class="dlg-row-img cb-icon is-blank"></span>'}
                <span class="dlg-row-main">
                    <span class="dlg-row-title"><a href="#" data-open-page>${escapeHtml(project.title)}</a>${project.author ? ` <span class="cb-by">${t('by', { author: project.author })}</span>` : ''}</span>
                    <span class="dlg-row-sub" title="${escapeHtml(project.description)}">${escapeHtml(project.description)}</span>
                    <span class="dlg-row-meta">${t('downloads', { n: compact.format(project.downloads) })} · ${t('updated', { when: ago(project.updated) })}</span>
                </span>
                <span class="cb-act" data-act></span>
            </div>
            <div class="cb-note" data-note hidden></div>
            <div class="cb-versions" data-versions hidden></div>`
        const img = li.querySelector('img')
        if(img) img.onerror = () => img.replaceWith(Object.assign(document.createElement('span'), { className: 'dlg-row-img cb-icon is-blank' }))
        li.querySelector('[data-open-page]').onclick = e => {
            e.preventDefault()
            shell.openExternal(project.url)
        }
        projectOfRow.set(li, project)
        renderAction(li, project, kind, statusOf(project, state))
        return li
    }

    function renderAction(li, project, kind, status){
        const act = li.querySelector('[data-act]')
        li.dataset.status = ctx.busy.has(project.id) ? 'busy' : (status ?? '')
        if(ctx.busy.has(project.id)){
            act.innerHTML = `<span class="dlg-pill is-accent"><span class="cb-spin"></span>${t('installing')}</span>`
            return
        }
        if(status === 'installed'){
            act.innerHTML = `<span class="dlg-pill" data-state="good">${t('installed')}</span>`
            return
        }
        if(status === 'provided'){
            act.innerHTML = `<span class="dlg-pill is-accent" title="${t('providedHint')}">${t('provided')}</span>`
            return
        }
        act.innerHTML = `
            <span class="cb-split">
                <button type="button" class="dlg-btn dlg-primary is-small" data-install>${t('install')}</button>
                <button type="button" class="dlg-btn dlg-primary is-small cb-caret" data-pick aria-label="${t('pickVersion')}" title="${t('pickVersion')}">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
                </button>
            </span>`
        act.querySelector('[data-install]').onclick = () => install(li, project, kind, null)
        act.querySelector('[data-pick]').onclick = () => toggleVersions(li, project, kind)
    }

    async function toggleVersions(li, project, kind){
        const box = li.querySelector('[data-versions]')
        if(!box.hidden){
            box.hidden = true
            li.classList.remove('is-open')
            return
        }
        box.hidden = false
        li.classList.add('is-open')
        box.innerHTML = `<div class="cb-more"><span class="cb-spin"></span>${t('loadingVersions')}</div>`
        try {
            const versions = await source.listVersions(project.id, kind, ctx.target)
            if(ctx == null) return
            if(versions.length === 0){
                box.innerHTML = `<div class="cb-more">${t('noVersions')}</div>`
                return
            }
            const best = ContentInstall.pickVersion(versions)
            box.innerHTML = versions.slice(0, 30).map(v => `
                <div class="cb-version">
                    <span class="cb-version-name" title="${escapeHtml(v.file.fileName)}">${escapeHtml(v.name || v.number)}</span>
                    ${v.type !== 'release' ? `<span class="dlg-pill" data-type="${escapeHtml(v.type)}">${escapeHtml(v.type)}</span>` : ''}
                    ${v.id === best?.id ? `<span class="dlg-pill" data-state="good">${t('recommended')}</span>` : ''}
                    <span class="cb-version-date">${ago(v.published)}</span>
                    <button type="button" class="dlg-btn dlg-ghost is-small" data-version="${escapeHtml(v.id)}">${t('install')}</button>
                </div>`).join('')
            for(const b of box.querySelectorAll('[data-version]')){
                b.onclick = () => install(li, project, kind, b.dataset.version)
            }
        } catch(err) {
            loggerContentBrowser.warn(`Could not list versions of ${project.id}.`, err)
            box.innerHTML = `<div class="cb-more is-error">${t('versionsFailed')}</div>`
        }
    }

    function note(li, html, tone){
        const n = li.querySelector('[data-note]')
        n.innerHTML = html
        n.hidden = !html
        if(tone) n.dataset.tone = tone
        else delete n.dataset.tone
    }

    const names = list => list.map(x => `<strong>${escapeHtml(x.project.title)}</strong>`).join(', ')

    async function install(li, project, kind, versionId){
        if(ctx == null || ctx.busy.has(project.id)) return
        const run = ctx
        run.busy.add(project.id)
        li.querySelector('[data-versions]').hidden = true
        li.classList.remove('is-open')
        renderAction(li, project, kind, null)
        note(li, '')
        try {
            const state = await stateFor(kind)
            const plan = await ContentInstall.planInstall(source, { projectId: project.id, versionId, kind, target: run.target, state })
            await ContentInstall.installFiles(plan.installs, {
                instanceDir: run.instanceDir,
                kind,
                onProgress: (done, total) => {
                    if(total > 1){
                        const pill = li.querySelector('[data-act] .dlg-pill')
                        if(pill) pill.lastChild.textContent = Lang.queryJS('contentBrowser.installingOf', { done: done + 1 > total ? total : done + 1, total })
                    }
                }
            })
            run.changed.add(kind)
            for(const i of plan.installs) state.installed.set(i.project.id, i.version.file.fileName)
            loggerContentBrowser.info(`Installed ${plan.installs.map(i => i.version.file.fileName).join(', ')} into ${run.serverId}.`)

            const lines = []
            const deps = plan.installs.slice(1)
            if(deps.length > 0) lines.push(t('alsoInstalled', { list: '\u0000' }).replace('\u0000', names(deps)))
            const provided = plan.skipped.filter(s => s.reason === 'provided')
            if(provided.length > 0) lines.push(t('alreadyInRelease', { list: '\u0000' }).replace('\u0000', names(provided)))
            const otherKind = plan.missing.filter(m => m.reason === 'kind')
            if(otherKind.length > 0) lines.push(t('needsOtherKind', { list: '\u0000' }).replace('\u0000', names(otherKind)))
            const missing = plan.missing.filter(m => m.reason !== 'kind')
            if(missing.length > 0) lines.push(t('missingDeps', { list: '\u0000' }).replace('\u0000', names(missing)))
            if(plan.conflicts.length > 0) lines.push(t('conflicts', { list: '\u0000' }).replace('\u0000', names(plan.conflicts)))
            if(ctx === run) note(li, lines.join('<br>'), missing.length > 0 || plan.conflicts.length > 0 ? 'warn' : null)

            // Dependencies that were also listed get their new status.
            if(ctx === run){
                for(const i of deps){
                    const other = el('list').querySelector(`.cb-row[data-project="${CSS.escape(i.project.id)}"]`)
                    if(other) renderAction(other, i.project, kind, 'installed')
                }
            }
        } catch(err) {
            loggerContentBrowser.warn(`Could not install ${project.id}.`, err)
            if(ctx === run) note(li, escapeHtml(err.code === 'NO_VERSION' ? Lang.queryJS('contentBrowser.noVersions') : Lang.queryJS('contentBrowser.installFailed', { error: err.message })), 'bad')
        } finally {
            run.busy.delete(project.id)
            if(ctx === run){
                const state = await stateFor(kind)
                renderAction(li, project, kind, statusOf(project, state))
            }
        }
    }

    return { open, close }
})()

// The entry points in the settings Mods tab (settings.ejs).
document.getElementById('settingsBrowseModsButton').onclick = () => ContentBrowser.open('mod')
document.getElementById('settingsBrowseResourcepacksButton').onclick = () => ContentBrowser.open('resourcepack')
document.getElementById('settingsBrowseShadersButton').onclick = () => ContentBrowser.open('shader')
