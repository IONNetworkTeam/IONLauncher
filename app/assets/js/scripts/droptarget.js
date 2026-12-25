/**
 * Drop files anywhere on the launcher to add them to the selected release: mods, resource packs
 * (texture packs) and shader packs go into that release's instance folder, each where Minecraft
 * looks for it (dropinstall.js works that out). While files are dragged over the window a
 * full-window target in the release's accent shows where they will go; after the drop a dialog
 * lists what happened to each file.
 *
 * Works on the Play view and in Settings. Dialogs that take drops themselves (the manual mod
 * download dialog) keep them: a drop they handled is left alone, and while any other dialog is
 * open the window takes no drops.
 */
const DropInstall = require('./assets/js/dropinstall')
const WorldShareNames = require('./assets/js/worldshare')

const loggerDrop = LoggerUtil.getLogger('DropTarget')

const DropTarget = (() => {

    const ContentInstallLib = require('./assets/js/contentinstall')
    const fsDrop = require('fs-extra')
    const hashes = new ContentInstallLib.HashCache()
    const t = (key, vars) => escapeHtml(Lang.queryJS(`dropTarget.${key}`, vars))
    // Inside a 24×24 stroked SVG, like DIALOG_ICONS (overlay.js).
    const KIND_ICON = {
        mod: DIALOG_ICONS.mod,
        resourcepack: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/>',
        shader: DIALOG_ICONS.star,
        schematic: '<path d="M12 2.5 20.5 7v10L12 21.5 3.5 17V7z"/><path d="M3.5 7 12 11.5 20.5 7M12 11.5v10"/>',
        other: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>'
    }
    const kindIcon = kind => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${KIND_ICON[kind] ?? KIND_ICON.other}</svg>`

    let veil = null
    let report = null
    let depth = 0
    let busy = false
    let watchdog = null

    const carriesFiles = e => Array.from(e.dataTransfer?.types ?? []).includes('Files')

    /** The dialog that is open, other than ours, if any. */
    function otherDialogOpen(){
        return Array.from(document.querySelectorAll('.dlg')).some(d => !d.hidden && d !== report)
    }

    /** Whether the window takes a drop now, and for which release. */
    function currentRelease(){
        const view = getCurrentView()
        if(view !== VIEWS.landing && view !== VIEWS.settings) return null
        if(otherDialogOpen()) return null
        return ConfigManager.getSelectedServer() || null
    }

    function accentOf(id){
        const r = typeof Slices !== 'undefined' ? Slices.byId(id) : null
        return r?.accent ?? null
    }

    async function releaseOf(id){
        const serv = (await DistroAPI.getDistribution()).getServerById(id)
        if(serv == null) return null
        return serv
    }

    /** The release's own mods: their paths and maven artifact ids (as the mod browser reads them). */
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

    /* The target shown while dragging */

    function buildVeil(){
        veil = document.createElement('div')
        veil.className = 'dt-veil'
        veil.hidden = true
        veil.setAttribute('aria-hidden', 'true')
        veil.innerHTML = `
            <div class="dt-frame">
                <div class="dt-core">
                    <span class="dt-icon">${dialogIcon('download')}</span>
                    <p class="dt-title"></p>
                    <p class="dt-sub">${t('sub')}</p>
                    <div class="dt-kinds">
                        <span data-kind="mod">${kindIcon('mod')}${t('kind.mod')}</span>
                        <span data-kind="resourcepack">${kindIcon('resourcepack')}${t('kind.resourcepack')}</span>
                        <span data-kind="shader">${kindIcon('shader')}${t('kind.shader')}</span>
                        <span data-kind="schematic">${kindIcon('schematic')}${t('kind.schematic')}</span>
                    </div>
                </div>
            </div>`
        document.body.appendChild(veil)
    }

    async function showVeil(id){
        if(veil == null) buildVeil()
        const acc = accentOf(id)
        veil.style.setProperty('--dt-acc', acc?.base ?? '#7777DF')
        veil.style.setProperty('--dt-acc-text', acc?.text ?? '#B7B5FC')
        veil.querySelector('.dt-title').textContent = Lang.queryJS('dropTarget.title', { release: '…' })
        veil.hidden = false
        void veil.offsetWidth
        veil.classList.add('is-on')
        const serv = await releaseOf(id).catch(() => null)
        if(serv != null && !veil.hidden){
            veil.querySelector('.dt-title').textContent = Lang.queryJS('dropTarget.title', { release: serv.rawServer.name })
            const loader = ContentInstallLib.targetForServer(serv.rawServer).loader
            veil.querySelector('[data-kind="mod"]').classList.toggle('is-off', loader == null)
        }
    }

    function hideVeil(){
        depth = 0
        clearTimeout(watchdog)
        if(veil == null || veil.hidden) return
        veil.classList.remove('is-on')
        setTimeout(() => { if(!veil.classList.contains('is-on')) veil.hidden = true }, 180)
    }

    /* What happened */

    function buildReport(){
        report = document.createElement('div')
        report.className = 'dlg dt-report'
        report.hidden = true
        report.innerHTML = `
            <div class="dlg-card is-wider" role="dialog" aria-modal="true" aria-labelledby="dtReportTitle">
                ${dialogHead('download', t('report.kicker'))}
                <h2 id="dtReportTitle" class="dlg-title"></h2>
                <p class="dlg-body" data-dt="body"></p>
                <ul class="dlg-list dt-list" data-dt="list"></ul>
                <p class="dlg-note" data-dt="note" hidden></p>
                <div class="dlg-actions">
                    <button type="button" class="dlg-btn dlg-ghost" data-dt="folder">${t('report.openFolder')}</button>
                    <span class="dlg-spacer"></span>
                    <button type="button" class="dlg-btn dlg-primary" data-dt="done">${t('report.done')}</button>
                </div>
            </div>`
        const close = () => closeDialog(report)
        report.querySelector('[data-dt="done"]').onclick = close
        report.addEventListener('mousedown', e => { if(e.target === report) close() })
        report.addEventListener('keydown', e => {
            if(e.key === 'Escape'){
                e.stopPropagation()
                close()
            }
        })
        document.body.appendChild(report)
    }

    function reasonText(entry, target){
        switch(entry.reason){
            case 'wrongLoader':
                return Lang.queryJS('dropTarget.reason.wrongLoader', {
                    loader: entry.loaders.map(l => DropInstall.LOADER_NAMES[l] ?? l).join(' / '),
                    release: DropInstall.LOADER_NAMES[target.loader] ?? target.loader
                })
            case 'nested':
                return Lang.queryJS('dropTarget.reason.nested', { kind: Lang.queryJS(`dropTarget.kindLower.${entry.nestedKind}`) })
            case 'wrongVersion':
                return Lang.queryJS('dropTarget.reason.wrongVersion', { wants: entry.wants, version: target.mcVersion })
            case 'missingDeps':
                return Lang.queryJS(entry.plugin ? 'dropTarget.reason.missingDepsPlugin' : 'dropTarget.reason.missingDeps', {
                    list: new Intl.ListFormat(undefined, { type: 'conjunction' }).format(entry.missing)
                })
            default:
                return Lang.queryJS(`dropTarget.reason.${entry.reason ?? 'unknown'}`)
        }
    }

    function row(entry, target, running){
        let pill, state, sub
        if(entry.error){
            pill = t('pill.failed'); state = 'bad'
            sub = escapeHtml(entry.error.message ?? String(entry.error))
        } else if(entry.action === 'skip'){
            const soft = entry.reason === 'installed' || entry.reason === 'provided' || entry.reason === 'duplicate'
            pill = soft ? t('pill.skipped') : t('pill.notAdded'); state = soft ? '' : 'bad'
            sub = escapeHtml(reasonText(entry, target))
        } else {
            pill = entry.action === 'replace' ? t('pill.updated') : t('pill.added'); state = 'good'
            const where = `${path.basename(path.dirname(entry.dest))}/`
            sub = entry.action === 'replace' && entry.replaces.some(r => path.resolve(r) !== path.resolve(entry.dest))
                ? t('replaced', { files: entry.replaces.map(r => path.basename(r)).join(', '), where })
                : t('placed', { where })
            if(running) sub += ` ${t('restart')}`
        }
        return `<li class="dlg-row dt-row" data-state="${state || 'soft'}">
            <span class="dt-row-icon">${kindIcon(entry.kind)}</span>
            <span class="dlg-row-main">
                <span class="dlg-row-title">${escapeHtml(entry.name)}</span>
                <span class="dlg-row-sub" title="${sub}">${sub}</span>
            </span>
            <span class="dlg-pill" ${state ? `data-state="${state}"` : ''}>${pill}</span>
        </li>`
    }

    function showReport(plan, { serv, target, instanceDir, running }){
        if(report == null) buildReport()
        const card = report.querySelector('.dlg-card')
        const added = plan.filter(e => e.done).length
        const failed = plan.filter(e => e.error || (e.action === 'skip' && !['installed', 'provided', 'duplicate'].includes(e.reason))).length
        card.dataset.tone = added === 0 && failed > 0 ? 'danger' : failed > 0 ? 'warn' : 'good'
        report.querySelector('#dtReportTitle').textContent = added > 0
            ? Lang.queryJS(added === 1 ? 'dropTarget.report.titleOne' : 'dropTarget.report.title', { n: added, release: serv.rawServer.name })
            : Lang.queryJS('dropTarget.report.titleNone', { release: serv.rawServer.name })
        report.querySelector('[data-dt="body"]').textContent = Lang.queryJS('dropTarget.report.body', {
            version: target.mcVersion,
            loader: target.loader ? DropInstall.LOADER_NAMES[target.loader] : Lang.queryJS('dropTarget.vanilla')
        })
        report.querySelector('[data-dt="list"]').innerHTML = plan.map(e => row(e, target, running)).join('')
        const firstKind = plan.find(e => e.done)?.kind ?? plan.find(e => e.kind)?.kind ?? 'mod'
        report.querySelector('[data-dt="folder"]').onclick = () => {
            const dir = path.join(instanceDir, { mod: 'mods', resourcepack: 'resourcepacks', shader: 'shaderpacks' }[firstKind])
            fsDrop.ensureDir(dir).then(() => shell.openPath(dir)).catch(err => loggerDrop.warn('Could not open the folder.', err))
        }
        openDialog(report)
        report.querySelector('[data-dt="done"]').focus()
    }

    /** Refresh the settings Mods tab when it is showing, keeping unsaved toggles. */
    async function refreshSettings(kinds){
        if(getCurrentView() !== VIEWS.settings || selectedSettingsTab !== 'settingsTabMods') return
        if(kinds.has('mod')){
            saveDropinModConfiguration()
            await reloadDropinMods()
        }
        if(kinds.has('shader')){
            saveShaderpackSettings()
            await resolveShaderpacksForUI()
        }
    }

    async function handleDrop(id, files){
        if(busy) return
        busy = true
        try {
            const paths = files.map(f => webUtils.getPathForFile(f)).filter(Boolean)
            if(paths.length === 0) return
            const serv = await releaseOf(id)
            if(serv == null) return
            const target = ContentInstallLib.targetForServer(serv.rawServer)
            const instanceDir = path.join(ConfigManager.getInstanceDirectory(), serv.rawServer.id)
            const release = releaseMods(serv)
            const plan = await DropInstall.planDrop(paths, { instanceDir, target, releaseFiles: release.files, releaseIds: release.ids, hashes })
            await DropInstall.applyDrop(plan)
            for(const e of plan){
                if(e.error) loggerDrop.warn(`Could not add ${e.path}.`, e.error)
                else if(e.done) loggerDrop.info(`Added ${e.path} to ${e.dest}.`)
            }
            const running = GameState.releaseId === id && GameState.state !== 'idle'
            showReport(plan, { serv, target, instanceDir, running })
            const changed = new Set(plan.filter(e => e.done).map(e => e.kind))
            if(changed.size > 0) refreshSettings(changed).catch(err => loggerDrop.warn('Could not refresh the Mods tab.', err))
        } catch(err) {
            loggerDrop.error('Drop failed.', err)
        } finally {
            busy = false
        }
    }

    /* Wiring */

    // Chromium repeats dragover while a drag hovers, even standing still. When enter and over events
    // stop, the drag was cancelled or left the window without a dragleave reaching us.
    function armWatchdog(){
        clearTimeout(watchdog)
        watchdog = setTimeout(hideVeil, 400)
    }

    const { webUtils } = require('electron')

    document.addEventListener('dragenter', e => {
        if(!carriesFiles(e)) return
        const id = currentRelease()
        if(id == null || busy) return
        e.preventDefault()
        if(depth++ === 0) showVeil(id)
        armWatchdog()
    })

    document.addEventListener('dragover', e => {
        if(!carriesFiles(e)) return
        // Always: a file dropped where nothing takes it must not open in the window.
        e.preventDefault()
        if(veil != null && !veil.hidden){
            e.dataTransfer.dropEffect = 'copy'
            armWatchdog()
        } else if(!otherDialogOpen()){
            e.dataTransfer.dropEffect = 'none'
        }
    })

    document.addEventListener('dragleave', e => {
        if(!carriesFiles(e) || depth === 0) return
        const outside = e.clientX <= 0 || e.clientY <= 0 || e.clientX >= window.innerWidth || e.clientY >= window.innerHeight
        if(--depth <= 0 || outside) hideVeil()
    })

    document.addEventListener('drop', e => {
        hideVeil()
        if(!carriesFiles(e)) return
        // A dialog's own drop zone took it.
        if(e.defaultPrevented) return
        e.preventDefault()
        // Schematics are the build area's (shell.js): they belong to no release.
        const all = Array.from(e.dataTransfer.files)
        const schematics = all.filter(f => WorldShareNames.isSchematicName(f.name))
        const files = all.filter(f => !schematics.includes(f))
        if(schematics.length && !otherDialogOpen() && typeof offerToBuildArea === 'function'){
            const paths = schematics.map(f => webUtils.getPathForFile(f)).filter(Boolean)
            if(paths.length) offerToBuildArea(paths).catch(err => loggerDrop.warn('Could not hand the schematics to the build area.', err))
        }
        const id = currentRelease()
        if(id == null || busy || files.length === 0) return
        handleDrop(id, files)
    })

    window.addEventListener('blur', () => { if(depth > 0) hideVeil() })

    return { handleDrop }
})()
