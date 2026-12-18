// Requirements
const os     = require('os')
const semver = require('semver')

const DropinModUtil  = require('./assets/js/dropinmodutil')
const ExternalMC     = require('./assets/js/externalmc')
const { CATEGORIES: SYNC_CATEGORIES } = require('./assets/js/mcoptions')
const IconReader     = require('./assets/js/iconreader')
const { ModrinthIcons } = require('./assets/js/modrinthicons')
const { MSFT_OPCODE, MSFT_REPLY_TYPE, MSFT_ERROR } = require('./assets/js/ipcconstants')

const settingsState = {
    invalid: new Set()
}

function bindSettingsSelect(){
    for(let ele of document.getElementsByClassName('settingsSelectContainer')) {
        const selectedDiv = ele.getElementsByClassName('settingsSelectSelected')[0]

        selectedDiv.onclick = (e) => {
            e.stopPropagation()
            closeSettingsSelect(selectedDiv)
            selectedDiv.nextElementSibling.toggleAttribute('hidden')
            selectedDiv.classList.toggle('select-arrow-active')
        }
    }
}

function closeSettingsSelect(el){
    for(let ele of document.getElementsByClassName('settingsSelectContainer')) {
        const selectedDiv = ele.getElementsByClassName('settingsSelectSelected')[0]
        const optionsDiv = ele.getElementsByClassName('settingsSelectOptions')[0]

        if(!(selectedDiv === el)) {
            selectedDiv.classList.remove('select-arrow-active')
            optionsDiv.setAttribute('hidden', '')
        }
    }
}

/* If the user clicks anywhere outside the select box,
then close all select boxes: */
document.addEventListener('click', closeSettingsSelect)

bindSettingsSelect()


function bindFileSelectors(){
    for(let ele of document.getElementsByClassName('settingsFileSelButton')){
        
        ele.onclick = async e => {
            const isJavaExecSel = ele.id === 'settingsJavaExecSel'
            const directoryDialog = ele.hasAttribute('dialogDirectory') && ele.getAttribute('dialogDirectory') == 'true'
            const properties = directoryDialog ? ['openDirectory', 'createDirectory'] : ['openFile']

            const options = {
                properties
            }

            if(ele.hasAttribute('dialogTitle')) {
                options.title = ele.getAttribute('dialogTitle')
            }

            if(isJavaExecSel && process.platform === 'win32') {
                options.filters = [
                    { name: Lang.queryJS('settings.fileSelectors.executables'), extensions: ['exe'] },
                    { name: Lang.queryJS('settings.fileSelectors.allFiles'), extensions: ['*'] }
                ]
            }

            const res = await remote.dialog.showOpenDialog(remote.getCurrentWindow(), options)
            if(!res.canceled) {
                ele.previousElementSibling.value = res.filePaths[0]
                if(isJavaExecSel) {
                    await populateJavaExecDetails(ele.previousElementSibling.value)
                }
            }
        }
    }
}

bindFileSelectors()


/**
 * General Settings Functions
 */

/**
  * Bind value validators to the settings UI elements. These will
  * validate against the criteria defined in the ConfigManager (if
  * any). If the value is invalid, the UI will reflect this and saving
  * will be disabled until the value is corrected. This is an automated
  * process. More complex UI may need to be bound separately.
  */
function initSettingsValidators(){
    const sEls = document.getElementById('settingsContainer').querySelectorAll('[cValue]')
    Array.from(sEls).map((v, index, arr) => {
        const vFn = ConfigManager['validate' + v.getAttribute('cValue')]
        if(typeof vFn === 'function'){
            if(v.tagName === 'INPUT'){
                if(v.type === 'number' || v.type === 'text'){
                    v.addEventListener('keyup', (e) => {
                        const v = e.target
                        if(!vFn(v.value)){
                            settingsState.invalid.add(v.id)
                            v.setAttribute('error', '')
                            settingsSaveDisabled(true)
                        } else {
                            if(v.hasAttribute('error')){
                                v.removeAttribute('error')
                                settingsState.invalid.delete(v.id)
                                if(settingsState.invalid.size === 0){
                                    settingsSaveDisabled(false)
                                }
                            }
                        }
                    })
                }
            }
        }

    })
}

/**
 * Load configuration values onto the UI. This is an automated process.
 */
async function initSettingsValues(){
    const sEls = document.getElementById('settingsContainer').querySelectorAll('[cValue]')

    for(const v of sEls) {
        const cVal = v.getAttribute('cValue')
        const serverDependent = v.hasAttribute('serverDependent') // Means the first argument is the server id.
        const gFn = ConfigManager['get' + cVal]
        const gFnOpts = []
        if(serverDependent) {
            gFnOpts.push(ConfigManager.getSelectedServer())
        }
        if(typeof gFn === 'function'){
            if(v.tagName === 'INPUT'){
                if(v.type === 'number' || v.type === 'text'){
                    // Special Conditions
                    if(cVal === 'JavaExecutable'){
                        v.value = gFn.apply(null, gFnOpts) ?? ''
                        await populateJavaExecDetails(v.value)
                    } else if (cVal === 'DataDirectory'){
                        v.value = gFn.apply(null, gFnOpts)
                    } else if(cVal === 'JVMOptions'){
                        v.value = gFn.apply(null, gFnOpts).join(' ')
                    } else {
                        v.value = gFn.apply(null, gFnOpts)
                    }
                } else if(v.type === 'checkbox'){
                    v.checked = gFn.apply(null, gFnOpts)
                }
            } else if(v.tagName === 'DIV'){
                if(v.classList.contains('rangeSlider')){
                    // Special Conditions
                    if(cVal === 'MinRAM' || cVal === 'MaxRAM'){
                        let val = gFn.apply(null, gFnOpts)
                        if(val.endsWith('M')){
                            val = Number(val.substring(0, val.length-1))/1024
                        } else {
                            val = Number.parseFloat(val)
                        }

                        v.setAttribute('value', val)
                    } else {
                        v.setAttribute('value', Number.parseFloat(gFn.apply(null, gFnOpts)))
                    }
                }
            }
        }
    }

}

/**
 * Save the settings values.
 */
function saveSettingsValues(){
    const sEls = document.getElementById('settingsContainer').querySelectorAll('[cValue]')
    Array.from(sEls).map((v, index, arr) => {
        const cVal = v.getAttribute('cValue')
        const serverDependent = v.hasAttribute('serverDependent') // Means the first argument is the server id.
        const sFn = ConfigManager['set' + cVal]
        const sFnOpts = []
        if(serverDependent) {
            sFnOpts.push(ConfigManager.getSelectedServer())
        }
        if(typeof sFn === 'function'){
            if(v.tagName === 'INPUT'){
                if(v.type === 'number' || v.type === 'text'){
                    // Special Conditions
                    if(cVal === 'JVMOptions'){
                        if(!v.value.trim()) {
                            sFnOpts.push([])
                            sFn.apply(null, sFnOpts)
                        } else {
                            sFnOpts.push(v.value.trim().split(/\s+/))
                            sFn.apply(null, sFnOpts)
                        }
                    } else {
                        sFnOpts.push(v.value)
                        sFn.apply(null, sFnOpts)
                    }
                } else if(v.type === 'checkbox'){
                    sFnOpts.push(v.checked)
                    sFn.apply(null, sFnOpts)
                    // Special Conditions
                    if(cVal === 'AllowPrerelease'){
                        changeAllowPrerelease(v.checked)
                    }
                }
            } else if(v.tagName === 'DIV'){
                if(v.classList.contains('rangeSlider')){
                    // Special Conditions
                    if(cVal === 'MinRAM' || cVal === 'MaxRAM'){
                        let val = Number(v.getAttribute('value'))
                        if(val%1 > 0){
                            val = val*1024 + 'M'
                        } else {
                            val = val + 'G'
                        }

                        sFnOpts.push(val)
                        sFn.apply(null, sFnOpts)
                    } else {
                        sFnOpts.push(v.getAttribute('value'))
                        sFn.apply(null, sFnOpts)
                    }
                }
            }
        }
    })
}

/**
 * Icons for the settings lists: servers, packs and mods.
 */

/** Glyphs a list row shows until (or instead of) its real icon, inside a 24×24 stroked SVG. */
const SETTINGS_ICON_GLYPHS = {
    server: '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>',
    mod: '<path d="M21 8 12 3 3 8v8l9 5 9-5z"/><path d="m3 8 9 5 9-5M12 13v8"/>',
    resource: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/>',
    shader: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
    off: '<circle cx="12" cy="12" r="9"/><path d="m5.6 5.6 12.8 12.8"/>',
    folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'
}

/**
 * The icon tile of a list row. It shows a glyph; loadSettingsIcons swaps in the real icon once
 * the row scrolls into view.
 *
 * @param {string} glyph A key of SETTINGS_ICON_GLYPHS.
 * @param {Object} [source] Where the real icon comes from, if anywhere.
 * @param {string} [source.url] An image URL (server icons).
 * @param {string} [source.mod] A mod jar to read the icon out of.
 * @param {string} [source.pack] A resource or shader pack to read pack.png out of; packs without
 *        one are looked up on Modrinth (glyph 'resource' or 'shader' says which kind).
 * @returns {string} The tile's markup.
 */
function settingsIconTile(glyph, source = {}){
    let attr = ''
    if(source.url){
        attr = `data-icon-url="${escapeHtml(source.url)}"`
    } else if(source.mod){
        attr = `data-icon-mod="${escapeHtml(source.mod)}"`
    } else if(source.pack){
        attr = `data-icon-pack="${escapeHtml(source.pack)}" data-icon-kind="${glyph}"`
    }
    return `<span class="ws-icon" ${attr}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${SETTINGS_ICON_GLYPHS[glyph]}</svg></span>`
}

const modrinthIcons = new ModrinthIcons({ cacheFile: path.join(ConfigManager.getLauncherDirectory(), 'modrinth-icons.json') })

const settingsIconObserver = new IntersectionObserver(entries => {
    for(const entry of entries){
        if(entry.isIntersecting){
            settingsIconObserver.unobserve(entry.target)
            loadSettingsIcon(entry.target)
        }
    }
}, { rootMargin: '200px' })

async function loadSettingsIcon(tile){
    const { iconUrl, iconMod, iconPack, iconKind } = tile.dataset
    let url = iconUrl
    if(iconMod){
        url = await IconReader.readModIcon(iconMod)
    } else if(iconPack){
        url = await IconReader.readPackIcon(iconPack) || await modrinthIcons.lookupPackIcon(iconPack, iconKind)
    }
    if(!url){
        return
    }
    const img = new Image()
    img.alt = ''
    img.onload = () => {
        // Pixel art stays crisp when it is scaled up; larger icons are scaled down smoothly.
        if(img.naturalWidth < tile.clientWidth * window.devicePixelRatio){
            img.classList.add('ws-icon-pixel')
        }
        tile.replaceChildren(img)
        tile.setAttribute('loaded', '')
    }
    img.src = url
}

/**
 * Load the real icons of the tiles in a container as they come into view.
 *
 * @param {Element} container
 */
function loadSettingsIcons(container){
    for(const tile of container.querySelectorAll('.ws-icon:not([loaded])')){
        if(tile.matches('[data-icon-url],[data-icon-mod],[data-icon-pack]')){
            settingsIconObserver.observe(tile)
        }
    }
}

/**
 * Settings Sync (Minecraft tab)
 */

const settingsSyncEnabled          = document.getElementById('settingsSyncEnabled')
const settingsSyncServersContainer = document.getElementById('settingsSyncServersContainer')
const settingsSyncServersContent   = document.getElementById('settingsSyncServersContent')

/**
 * Grey out the per-server list while sync is off altogether.
 */
function refreshSettingsSyncListState(){
    if(settingsSyncEnabled.checked){
        settingsSyncServersContainer.removeAttribute('disabled')
    } else {
        settingsSyncServersContainer.setAttribute('disabled', '')
    }
}

/**
 * Build one toggle per server so the player can keep a server's settings separate. Servers
 * whose modpack disabled sync in the distribution are shown locked.
 */
async function prepareSettingsSyncList(){
    let distro
    try {
        distro = await DistroAPI.getDistribution()
    } catch(err) {
        LoggerUtil.getLogger('Settings').warn('Could not list servers for settings sync.', err)
        return
    }
    const switches = SettingsSync.distributionSwitches(distro)
    const networkNotes = []
    if(!switches.sync){
        networkNotes.push(Lang.queryJS('settings.settingsSync.networkSyncOff'))
    }
    if(!switches.packs){
        networkNotes.push(Lang.queryJS('settings.settingsSync.networkPacksOff'))
    }
    const networkNote = document.getElementById('settingsSyncNetworkNote')
    networkNote.textContent = networkNotes.join(' ')
    networkNote.hidden = networkNotes.length === 0
    await refreshHeldChanges(distro)

    settingsSyncCategories.innerHTML = syncCategoryButtons(SYNC_CATEGORIES.filter(c => !ConfigManager.getSyncExcludedCategories().includes(c)))
    bindSyncCategoryButtons(settingsSyncCategories)

    let html = ''
    for(const serv of distro.servers){
        const raw = serv.rawServer
        const locked = SettingsSync.isLockedByDistribution(raw)
        const checked = !locked && !ConfigManager.isSettingsSyncExcluded(raw.id)
        const apart = ConfigManager.getSyncServerCategories(raw.id)
        html += `<div class="settingsSyncServerBlock" syncserverblock="${raw.id}">
        <div class="settingsSyncServer" ${locked ? 'locked' : ''}>
            <div class="ws-item">
                ${settingsIconTile('server', { url: raw.icon })}
                <div class="settingsSyncServerDetails">
                    <span class="settingsSyncServerName">${raw.name}</span>
                    <span class="settingsSyncServerVersion">${raw.minecraftVersion}</span>
                    ${locked ? `<span class="settingsSyncServerNote">${Lang.queryJS('settings.settingsSync.lockedNote')}</span>` : `<span class="settingsSyncServerNote settingsSyncServerCatsSummary">${describeServerCategories(apart)}</span>`}
                </div>
            </div>
            <div class="settingsSyncServerControls">
                ${locked ? '' : `<button class="settingsSyncLink settingsSyncServerCatsToggle">${Lang.queryJS('settings.settingsSync.serverCatsChoose')}</button>`}
                <label class="toggleSwitch">
                    <input type="checkbox" syncserver="${raw.id}" ${checked ? 'checked' : ''} ${locked ? 'disabled' : ''}>
                    <span class="toggleSwitchSlider"></span>
                </label>
            </div>
        </div>
        ${locked ? '' : `<div class="settingsSyncPackModes settingsSyncCats settingsSyncServerCats" hidden>${syncCategoryButtons(SYNC_CATEGORIES.filter(c => !apart.includes(c)))}</div>`}
        </div>`
    }
    settingsSyncServersContent.innerHTML = html
    loadSettingsIcons(settingsSyncServersContent)
    for(const block of settingsSyncServersContent.querySelectorAll('[syncserverblock]')){
        const cats = block.querySelector('.settingsSyncServerCats')
        const toggle = block.querySelector('.settingsSyncServerCatsToggle')
        if(cats == null || toggle == null){
            continue
        }
        bindSyncCategoryButtons(cats, () => {
            block.querySelector('.settingsSyncServerCatsSummary').textContent = describeServerCategories(apartCategoriesOf(cats))
        })
        toggle.onclick = () => {
            cats.hidden = !cats.hidden
            toggle.textContent = Lang.queryJS(cats.hidden ? 'settings.settingsSync.serverCatsChoose' : 'settings.settingsSync.serverCatsDone')
        }
    }
    settingsSyncEnabled.onchange = refreshSettingsSyncListState
    refreshSettingsSyncListState()
    await prepareExternalSync()
    await refreshLastSync()
}

const settingsSyncCategories = document.getElementById('settingsSyncCategories')
const settingsSyncLastInfo   = document.getElementById('settingsSyncLastInfo')
const settingsSyncUndo       = document.getElementById('settingsSyncUndo')

function syncCategoryLabel(category){
    return Lang.queryJS(`settings.settingsSync.category${category.charAt(0).toUpperCase()}${category.slice(1)}`)
}

/**
 * Toggle buttons, one per setting category; the selected ones are synced.
 */
function syncCategoryButtons(synced){
    return SYNC_CATEGORIES.map(c => `<button class="settingsSyncPackMode" category="${c}" ${synced.includes(c) ? 'selected' : ''}>${syncCategoryLabel(c)}</button>`).join('')
}

function bindSyncCategoryButtons(container, onChange){
    for(const btn of container.querySelectorAll('[category]')){
        btn.onclick = () => {
            if(btn.hasAttribute('selected')){
                btn.removeAttribute('selected')
            } else {
                btn.setAttribute('selected', '')
            }
            if(onChange != null){
                onChange()
            }
        }
    }
}

/** The categories a button group leaves out. */
function apartCategoriesOf(container){
    return [...container.querySelectorAll('[category]')].filter(b => !b.hasAttribute('selected')).map(b => b.getAttribute('category'))
}

function describeServerCategories(apart){
    if(apart.length === 0){
        return Lang.queryJS('settings.settingsSync.serverCatsAll')
    }
    return Lang.queryJS('settings.settingsSync.serverCatsApart', { list: apart.map(c => syncCategoryLabel(c).toLowerCase()).join(', ') })
}

/**
 * Changes held back because a modpack seemed to reset its settings, each with a way to take
 * them after all or to dismiss them.
 */
async function refreshHeldChanges(distro){
    const container = document.getElementById('settingsSyncHeld')
    const held = await SettingsSync.heldChanges()
    const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')
    const nameOf = id => {
        const serv = distro.servers.find(s => s.rawServer.id === id)
        return serv != null ? serv.rawServer.name : (id.startsWith('external-') ? Lang.queryJS('settings.settingsSync.externalVanilla') : id)
    }
    container.innerHTML = held.map(h => `<div class="settingsSyncHeldItem" heldid="${esc(h.id)}" heldfile="${esc(h.file)}">
        <div class="rd">${esc(Lang.queryJS('settings.settingsSync.heldNotice', { name: nameOf(h.id), count: h.count, file: h.file }))}</div>
        <div class="settingsSyncPackActions">
            <button class="settingsSyncLink" heldaction="accept">${Lang.queryJS('settings.settingsSync.heldAccept')}</button>
            <button class="settingsSyncLink" heldaction="dismiss">${Lang.queryJS('settings.settingsSync.heldDismiss')}</button>
        </div>
    </div>`).join('')
    for(const btn of container.querySelectorAll('[heldaction]')){
        btn.onclick = async () => {
            const item = btn.closest('[heldid]')
            for(const b of item.querySelectorAll('button')){
                b.disabled = true
            }
            await SettingsSync.resolveHeld(distro, item.getAttribute('heldid'), item.getAttribute('heldfile'), btn.getAttribute('heldaction') === 'accept')
            await refreshHeldChanges(distro)
            await refreshLastSync()
        }
    }
}

/**
 * Packs in the trash, each with a way to put it back.
 */
async function refreshTrashedPacks(){
    const container = document.getElementById('settingsSyncTrashContainer')
    const content = document.getElementById('settingsSyncTrashContent')
    const trash = await SettingsSync.listTrashedPacks()
    container.hidden = trash.length === 0
    if(trash.length === 0){
        content.innerHTML = ''
        return
    }
    let distro = null
    try {
        distro = await DistroAPI.getDistribution()
    } catch {
        // Names fall back to ids.
    }
    const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')
    const nameOf = id => {
        const serv = distro != null ? distro.servers.find(s => s.rawServer.id === id) : null
        return serv != null ? serv.rawServer.name : (id.startsWith('external-') ? Lang.queryJS('settings.settingsSync.externalVanilla') : id)
    }
    content.innerHTML = trash.map(t => `<div class="settingsSyncPack" trashpath="${esc(t.trash)}">
        <div class="ws-item">
            ${settingsIconTile(t.dir === 'shaderpacks' ? 'shader' : 'resource', {})}
            <div class="settingsSyncPackDetails">
                <span class="settingsSyncPackName" title="${esc(t.name)}">${esc(t.name)}</span>
                <span class="settingsSyncPackInfo">${esc(Lang.queryJS('settings.settingsSync.trashInfo', { name: nameOf(t.id), when: new Date(t.at).toLocaleString() }))}</span>
            </div>
        </div>
        <button class="settingsSyncLink">${Lang.queryJS('settings.settingsSync.trashRestore')}</button>
    </div>`).join('')
    loadSettingsIcons(content)
    for(const row of content.querySelectorAll('[trashpath]')){
        const btn = row.querySelector('button')
        btn.onclick = async () => {
            btn.disabled = true
            try {
                await SettingsSync.restoreTrashedPack(await DistroAPI.getDistribution(), row.getAttribute('trashpath'))
            } catch(err) {
                const name = row.querySelector('.settingsSyncPackName').textContent
                row.querySelector('.settingsSyncPackInfo').textContent = Lang.queryJS('settings.settingsSync.trashRestoreFailed', { name, error: err.message })
                btn.disabled = false
                return
            }
            await prepareSharedPacksList()
        }
    }
}

/**
 * Show what the last sync did, with a way to undo it.
 */
async function refreshLastSync(){
    const run = await SettingsSync.lastSync()
    settingsSyncLastInfo.removeAttribute('error')
    if(run == null){
        settingsSyncLastInfo.textContent = Lang.queryJS('settings.settingsSync.lastNever')
        settingsSyncUndo.hidden = true
        return
    }
    const when = new Date(run.at).toLocaleString()
    if(run.undone){
        settingsSyncLastInfo.textContent = Lang.queryJS('settings.settingsSync.lastUndone', { when })
        settingsSyncUndo.hidden = true
        return
    }
    let text = Lang.queryJS('settings.settingsSync.lastSummary', { when, read: run.read.length, wrote: run.wrote.length, packs: run.packs.length })
    if(run.errors.length > 0){
        const list = [...new Set(run.errors.map(e => e.file))].join(', ')
        text += ' · ' + Lang.queryJS('settings.settingsSync.lastErrors', { count: run.errors.length, list })
        settingsSyncLastInfo.setAttribute('error', '')
    }
    settingsSyncLastInfo.textContent = text
    settingsSyncUndo.hidden = run.wrote.length === 0
    settingsSyncUndo.onclick = async () => {
        settingsSyncUndo.disabled = true
        try {
            const result = await SettingsSync.undoLastSync(await DistroAPI.getDistribution())
            settingsSyncLastInfo.textContent = result != null && result.restored + result.skipped > 0
                ? Lang.queryJS('settings.settingsSync.undoDone', result)
                : Lang.queryJS('settings.settingsSync.undoNothing')
            settingsSyncUndo.hidden = true
        } finally {
            settingsSyncUndo.disabled = false
        }
    }
}

/**
 * Pairing with a Minecraft outside the launcher (Minecraft tab, under the synced modpacks).
 */

const settingsSyncExternalSelected   = document.getElementById('settingsSyncExternalSelected')
const settingsSyncExternalOptions    = document.getElementById('settingsSyncExternalOptions')
const settingsSyncExternalInfo       = document.getElementById('settingsSyncExternalInfo')
const settingsSyncExternalDirections = document.getElementById('settingsSyncExternalDirections')
const settingsSyncExternalDirRow     = document.getElementById('settingsSyncExternalDirectionRow')
const settingsSyncExternalDirDesc    = document.getElementById('settingsSyncExternalDirectionDesc')

/** What the player picked in this settings session: { path, direction }. */
let externalSyncChoice = { path: '', direction: ExternalMC.DEFAULT_DIRECTION }
/** The choice as it was saved, to tell whether a sync must run after saving. */
let externalSyncSaved = null

function samePath(a, b){
    return a !== '' && b !== '' && path.resolve(a) === path.resolve(b)
}

/**
 * Describe the chosen folder below the "Sync with" title.
 */
async function refreshExternalSyncInfo(){
    const chosen = externalSyncChoice.path
    if(!chosen){
        settingsSyncExternalInfo.textContent = Lang.queryJS('settings.settingsSync.externalInfoOff')
    } else {
        const info = await ExternalMC.resolveFolder(chosen)
        if(externalSyncChoice.path !== chosen){
            return // The player picked something else meanwhile.
        }
        const version = info.minecraftVersion != null ? `Minecraft ${info.minecraftVersion}` : Lang.queryJS('settings.settingsSync.externalVersionUnknown')
        if(!info.exists){
            settingsSyncExternalInfo.textContent = Lang.queryJS('settings.settingsSync.externalInfoMissing', { path: chosen })
        } else if(info.kind === 'mmc'){
            settingsSyncExternalInfo.textContent = Lang.queryJS('settings.settingsSync.externalInfoMmc', { version, path: info.gameDir })
        } else {
            settingsSyncExternalInfo.textContent = Lang.queryJS('settings.settingsSync.externalInfoVanilla', { version, path: info.gameDir })
        }
    }
    if(chosen){
        settingsSyncExternalDirRow.removeAttribute('disabled')
    } else {
        settingsSyncExternalDirRow.setAttribute('disabled', '')
    }
}

function refreshExternalDirection(){
    for(const btn of settingsSyncExternalDirections.children){
        btn.toggleAttribute('selected', btn.getAttribute('direction') === externalSyncChoice.direction)
    }
    const key = externalSyncChoice.direction.charAt(0).toUpperCase() + externalSyncChoice.direction.slice(1)
    settingsSyncExternalDirDesc.textContent = Lang.queryJS(`settings.settingsSync.externalDirection${key}`)
}

/**
 * Fill the "Sync with" list: nothing, the official launcher's folder, every Prism / MultiMC
 * instance found, and a folder chosen by hand if it is none of those.
 *
 * @param {{path: string, direction: string}} [pending] An unsaved choice to show; the saved
 *        one when left out.
 */
async function prepareExternalSync(pending){
    if(pending == null){
        externalSyncChoice = ConfigManager.getExternalSync()
        externalSyncChoice.direction = ExternalMC.normalizeDirection(externalSyncChoice.direction)
        externalSyncSaved = { ...externalSyncChoice }
    } else {
        externalSyncChoice = pending
    }

    const sources = [{ path: '', label: Lang.queryJS('settings.settingsSync.externalOff'), glyph: 'off' }]
    const vanilla = await ExternalMC.findVanillaDir()
    if(vanilla != null){
        sources.push({ path: vanilla, label: Lang.queryJS('settings.settingsSync.externalVanilla'), glyph: 'folder' })
    }
    for(const inst of await ExternalMC.listMmcInstances()){
        const version = inst.minecraftVersion != null ? ` · ${inst.minecraftVersion}` : ''
        sources.push({ path: inst.path, label: `${inst.name}${version}`, glyph: 'folder' })
    }
    if(externalSyncChoice.path && !sources.some(src => samePath(src.path, externalSyncChoice.path))){
        sources.push({ path: externalSyncChoice.path, label: path.basename(externalSyncChoice.path), glyph: 'folder' })
    }

    settingsSyncExternalOptions.innerHTML = ''
    for(const src of sources){
        const d = document.createElement('DIV')
        d.innerHTML = `${settingsIconTile(src.glyph)}<span>${escapeHtml(src.label)}</span>`
        d.setAttribute('value', src.path)
        d.title = src.path
        const isSelected = src.path === '' ? !externalSyncChoice.path : samePath(src.path, externalSyncChoice.path)
        if(isSelected){
            d.setAttribute('selected', '')
            settingsSyncExternalSelected.innerHTML = d.innerHTML
        }
        d.addEventListener('click', () => {
            for(const sib of settingsSyncExternalOptions.children){
                sib.removeAttribute('selected')
            }
            d.setAttribute('selected', '')
            settingsSyncExternalSelected.innerHTML = d.innerHTML
            externalSyncChoice.path = src.path
            closeSettingsSelect()
            refreshExternalSyncInfo()
        })
        settingsSyncExternalOptions.appendChild(d)
    }

    document.getElementById('settingsSyncExternalBrowse').onclick = async () => {
        const res = await remote.dialog.showOpenDialog(remote.getCurrentWindow(), {
            title: Lang.queryJS('settings.settingsSync.externalChooseTitle'),
            defaultPath: externalSyncChoice.path || vanilla || os.homedir(),
            properties: ['openDirectory', 'showHiddenFiles']
        })
        if(!res.canceled && res.filePaths.length > 0){
            await prepareExternalSync({ ...externalSyncChoice, path: res.filePaths[0] })
        }
    }

    for(const btn of settingsSyncExternalDirections.children){
        btn.onclick = () => {
            externalSyncChoice.direction = btn.getAttribute('direction')
            refreshExternalDirection()
        }
    }
    refreshExternalDirection()
    await refreshExternalSyncInfo()
}

/**
 * Save the pairing. When it changed, sync right away so packs and settings show up without a
 * restart.
 */
function saveExternalSyncValues(){
    ConfigManager.setExternalSync(externalSyncChoice)
    const saved = externalSyncSaved
    externalSyncSaved = { ...externalSyncChoice }
    if(saved != null && (saved.path !== externalSyncChoice.path || saved.direction !== externalSyncChoice.direction) && externalSyncChoice.path){
        DistroAPI.getDistribution()
            .then(distro => SettingsSync.reconcileAll(distro))
            .catch(err => LoggerUtil.getLogger('Settings').warn('Could not sync with the paired Minecraft.', err))
    }
}

/**
 * Save the per-server sync choices. The global switch is saved with the other cValue fields.
 */
function saveSettingsSyncValues(){
    saveExternalSyncValues()
    for(const el of settingsSyncServersContent.querySelectorAll('[syncserver]')){
        if(!el.disabled){
            ConfigManager.setSettingsSyncExcluded(el.getAttribute('syncserver'), !el.checked)
        }
    }
    ConfigManager.setSyncExcludedCategories(apartCategoriesOf(settingsSyncCategories))
    for(const block of settingsSyncServersContent.querySelectorAll('[syncserverblock]')){
        const cats = block.querySelector('.settingsSyncServerCats')
        if(cats != null){
            ConfigManager.setSyncServerCategories(block.getAttribute('syncserverblock'), apartCategoriesOf(cats))
        }
    }
    for(const row of settingsSyncPacksContent.querySelectorAll('[syncpack]')){
        const selected = row.querySelector('.settingsSyncPackMode[selected]')
        if(selected != null){
            ConfigManager.setPackMode(row.getAttribute('syncpack'), selected.getAttribute('mode'))
        }
    }
}

const settingsSharePacks        = document.getElementById('settingsSharePacks')
const settingsSyncPacksContainer = document.getElementById('settingsSyncPacksContainer')
const settingsSyncPacksContent   = document.getElementById('settingsSyncPacksContent')

const PACK_MODES = ['compatible', 'everywhere', 'off']

function refreshSharedPacksListState(){
    if(settingsSharePacks.checked){
        settingsSyncPacksContainer.removeAttribute('disabled')
    } else {
        settingsSyncPacksContainer.setAttribute('disabled', '')
    }
}

function describePackFormats(pack){
    if(!pack.valid){
        return Lang.queryJS('settings.settingsSync.packInvalid')
    }
    if(pack.kind === 'shader' || pack.formats == null){
        return pack.kind === 'shader' ? '' : Lang.queryJS('settings.settingsSync.packFormatUnknown')
    }
    if(pack.formats.min === pack.formats.max){
        return Lang.queryJS('settings.settingsSync.packFormat', { format: pack.formats.min })
    }
    return Lang.queryJS('settings.settingsSync.packFormatRange', { min: pack.formats.min, max: pack.formats.max })
}

function describePackSharing(pack){
    let text
    if(pack.linked.length === 0){
        text = Lang.queryJS('settings.settingsSync.packNotShared')
    } else if(pack.linked.length === 1){
        text = Lang.queryJS('settings.settingsSync.packSharedWithOne')
    } else {
        text = Lang.queryJS('settings.settingsSync.packSharedWith', { count: pack.linked.length })
    }
    const excluded = (pack.excluded || []).length
    if(excluded > 0){
        text += ' · ' + (excluded === 1 ? Lang.queryJS('settings.settingsSync.packExcludedOne') : Lang.queryJS('settings.settingsSync.packExcluded', { count: excluded }))
    }
    const conflicts = (pack.conflicts || []).length
    if(conflicts > 0){
        text += ' · ' + (conflicts === 1 ? Lang.queryJS('settings.settingsSync.packConflictsOne') : Lang.queryJS('settings.settingsSync.packConflicts', { count: conflicts }))
    }
    return text
}

/**
 * List every resource pack and shader pack the launcher knows about, with a mode control each.
 */
async function prepareSharedPacksList(){
    const packs = await SettingsSync.listSharedPacks()
    const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')
    if(packs.length === 0){
        settingsSyncPacksContent.innerHTML = `<div id="settingsSyncPacksEmpty">${Lang.queryJS('settings.settingsSync.noPacks')}</div>`
    } else {
        let html = ''
        for(const pack of packs){
            const kind = Lang.queryJS(pack.kind === 'shader' ? 'settings.settingsSync.packKindShader' : 'settings.settingsSync.packKindResource')
            const fromExternal = typeof pack.origin === 'string' && pack.origin.startsWith('external-')
                ? Lang.queryJS('settings.settingsSync.packFromExternal')
                : ''
            const info = [kind, describePackFormats(pack), fromExternal, describePackSharing(pack)].filter(s => s).join(' · ')
            const modes = PACK_MODES.map(mode => {
                const label = Lang.queryJS(`settings.settingsSync.packMode${mode.charAt(0).toUpperCase()}${mode.slice(1)}`)
                return `<button class="settingsSyncPackMode" mode="${mode}" ${pack.mode === mode ? 'selected' : ''}>${label}</button>`
            }).join('')
            const packFile = pack.file
            html += `<div class="settingsSyncPack" syncpack="${esc(pack.name)}" syncpackdir="${esc(pack.dir)}" ${pack.valid ? '' : 'invalid'} ${(pack.conflicts || []).length > 0 ? 'conflict' : ''}>
                <div class="ws-item">
                    ${settingsIconTile(pack.kind, packFile != null ? { pack: packFile } : {})}
                    <div class="settingsSyncPackDetails">
                        <span class="settingsSyncPackName" title="${esc(pack.name)}">${esc(pack.name)}</span>
                        <span class="settingsSyncPackInfo">${esc(info)}</span>
                    </div>
                </div>
                <div class="settingsSyncPackActions">
                    ${(pack.excluded || []).length > 0 ? `<button class="settingsSyncLink settingsSyncPackReshare">${Lang.queryJS('settings.settingsSync.packReshare')}</button>` : ''}
                    <div class="settingsSyncPackModes">${modes}</div>
                </div>
            </div>`
        }
        settingsSyncPacksContent.innerHTML = html
        loadSettingsIcons(settingsSyncPacksContent)
        for(const btn of settingsSyncPacksContent.querySelectorAll('.settingsSyncPackReshare')){
            btn.onclick = async () => {
                const row = btn.closest('[syncpack]')
                btn.disabled = true
                try {
                    await SettingsSync.resharePack(await DistroAPI.getDistribution(), row.getAttribute('syncpackdir'), row.getAttribute('syncpack'))
                    await prepareSharedPacksList()
                } catch(err) {
                    LoggerUtil.getLogger('Settings').warn('Could not share the pack again.', err)
                    btn.disabled = false
                }
            }
        }
        for(const btn of settingsSyncPacksContent.querySelectorAll('.settingsSyncPackMode')){
            btn.onclick = () => {
                for(const sibling of btn.parentElement.children){
                    sibling.removeAttribute('selected')
                }
                btn.setAttribute('selected', '')
            }
        }
    }
    settingsSharePacks.onchange = refreshSharedPacksListState
    refreshSharedPacksListState()
    await refreshTrashedPacks()
}

let selectedSettingsTab = 'settingsTabAccount'

/**
 * Modify the settings container UI when the scroll threshold reaches
 * a certain poin.
 * 
 * @param {UIEvent} e The scroll event.
 */
function settingsTabScrollListener(e){
    if(e.target.scrollTop > Number.parseFloat(getComputedStyle(e.target.firstElementChild).marginTop)){
        document.getElementById('settingsContainer').setAttribute('scrolled', '')
    } else {
        document.getElementById('settingsContainer').removeAttribute('scrolled')
    }
}

/**
 * Bind functionality for the settings navigation items.
 */
function setupSettingsTabs(){
    Array.from(document.getElementsByClassName('settingsNavItem')).map((val) => {
        if(val.hasAttribute('rSc')){
            val.onclick = () => {
                settingsNavItemListener(val)
            }
        }
    })
}

/**
 * Settings nav item onclick lisener. Function is exposed so that
 * other UI elements can quickly toggle to a certain tab from other views.
 * 
 * @param {Element} ele The nav item which has been clicked.
 * @param {boolean} fade Optional. True to fade transition.
 */
function settingsNavItemListener(ele, fade = true){
    if(ele.hasAttribute('selected')){
        return
    }
    const navItems = document.getElementsByClassName('settingsNavItem')
    for(let i=0; i<navItems.length; i++){
        if(navItems[i].hasAttribute('selected')){
            navItems[i].removeAttribute('selected')
        }
    }
    ele.setAttribute('selected', '')
    let prevTab = selectedSettingsTab
    selectedSettingsTab = ele.getAttribute('rSc')

    document.getElementById(prevTab).onscroll = null
    document.getElementById(selectedSettingsTab).onscroll = settingsTabScrollListener

    if(fade){
        $(`#${prevTab}`).fadeOut(250, () => {
            $(`#${selectedSettingsTab}`).fadeIn({
                duration: 250,
                start: () => {
                    settingsTabScrollListener({
                        target: document.getElementById(selectedSettingsTab)
                    })
                }
            })
        })
    } else {
        $(`#${prevTab}`).hide(0, () => {
            $(`#${selectedSettingsTab}`).show({
                duration: 0,
                start: () => {
                    settingsTabScrollListener({
                        target: document.getElementById(selectedSettingsTab)
                    })
                }
            })
        })
    }
}

const settingsNavDone = document.getElementById('settingsNavDone')

/**
 * Set if the settings save (done) button is disabled.
 * 
 * @param {boolean} v True to disable, false to enable.
 */
function settingsSaveDisabled(v){
    settingsNavDone.disabled = v
}

function fullSettingsSave() {
    saveSettingsValues()
    saveSettingsSyncValues()
    saveModConfiguration()
    ConfigManager.save()
    saveDropinModConfiguration()
    saveShaderpackSettings()
}

/* Closes the settings view and saves all data. */
settingsNavDone.onclick = () => {
    fullSettingsSave()
    switchView(getCurrentView(), VIEWS.landing)
}

/**
 * Account Management Tab
 */

const msftLoginLogger = LoggerUtil.getLogger('Microsoft Login')
const msftLogoutLogger = LoggerUtil.getLogger('Microsoft Logout')

// Bind the add mojang account button.
document.getElementById('settingsAddMojangAccount').onclick = (e) => {
    switchView(getCurrentView(), VIEWS.login, 500, 500, () => {
        loginViewOnCancel = VIEWS.settings
        loginViewOnSuccess = VIEWS.settings
        loginCancelEnabled(true)
    })
}

// Bind the add microsoft account button.
document.getElementById('settingsAddMicrosoftAccount').onclick = (e) => {
    switchView(getCurrentView(), VIEWS.waiting, 500, 500, () => {
        ipcRenderer.send(MSFT_OPCODE.OPEN_LOGIN, VIEWS.settings, VIEWS.settings)
    })
}

// Bind reply for Microsoft Login.
ipcRenderer.on(MSFT_OPCODE.REPLY_LOGIN, (_, ...arguments_) => {
    if (arguments_[0] === MSFT_REPLY_TYPE.ERROR) {

        const viewOnClose = arguments_[2]
        console.log(arguments_)
        switchView(getCurrentView(), viewOnClose, 500, 500, () => {

            if(arguments_[1] === MSFT_ERROR.NOT_FINISHED) {
                // User cancelled.
                msftLoginLogger.info('Login cancelled by user.')
                return
            }

            // Unexpected error.
            setOverlayContent({
                tone: 'danger',
                icon: 'account',
                kicker: Lang.queryJS('login.errorKicker'),
                title: Lang.queryJS('settings.msftLogin.errorTitle'),
                description: Lang.queryJS('settings.msftLogin.errorMessage'),
                acknowledge: Lang.queryJS('settings.msftLogin.okButton')
            })
            setOverlayHandler(() => {
                toggleOverlay(false)
            })
            toggleOverlay(true)
        })
    } else if(arguments_[0] === MSFT_REPLY_TYPE.SUCCESS) {
        const queryMap = arguments_[1]
        const viewOnClose = arguments_[2]

        // Error from request to Microsoft.
        if (Object.prototype.hasOwnProperty.call(queryMap, 'error')) {
            switchView(getCurrentView(), viewOnClose, 500, 500, () => {
                // TODO Dont know what these errors are. Just show them I guess.
                // This is probably if you messed up the app registration with Azure.      
                let error = queryMap.error // Error might be 'access_denied' ?
                let errorDesc = queryMap.error_description
                console.log('Error getting authCode, is Azure application registered correctly?')
                console.log(error)
                console.log(errorDesc)
                console.log('Full query map: ', queryMap)
                setOverlayContent({
                    tone: 'danger',
                    icon: 'account',
                    kicker: Lang.queryJS('login.errorKicker'),
                    title: escapeHtml(error),
                    description: escapeHtml(errorDesc ?? ''),
                    acknowledge: Lang.queryJS('settings.msftLogin.okButton')
                })
                setOverlayHandler(() => {
                    toggleOverlay(false)
                })
                toggleOverlay(true)

            })
        } else {

            msftLoginLogger.info('Acquired authCode, proceeding with authentication.')

            const authCode = queryMap.code
            AuthManager.addMicrosoftAccount(authCode).then(value => {
                updateSelectedAccount(value)
                switchView(getCurrentView(), IonAccount.after(viewOnClose), 500, 500, async () => {
                    await prepareSettings()
                })
            })
                .catch((displayableError) => {

                    let actualDisplayableError
                    if(isDisplayableError(displayableError)) {
                        msftLoginLogger.error('Error while logging in.', displayableError)
                        actualDisplayableError = displayableError
                    } else {
                        // Uh oh.
                        msftLoginLogger.error('Unhandled error during login.', displayableError)
                        actualDisplayableError = Lang.queryJS('login.error.unknown')
                    }

                    switchView(getCurrentView(), viewOnClose, 500, 500, () => {
                        setOverlayContent({
                            tone: 'danger',
                            icon: 'account',
                            kicker: Lang.queryJS('login.errorKicker'),
                            title: actualDisplayableError.title,
                            description: actualDisplayableError.desc,
                            acknowledge: Lang.queryJS('login.tryAgain')
                        })
                        setOverlayHandler(() => {
                            toggleOverlay(false)
                        })
                        toggleOverlay(true)
                    })
                })
        }
    }
})

/**
 * Bind functionality for the account selection buttons. If another account
 * is selected, the UI of the previously selected account will be updated.
 */
function bindAuthAccountSelect(){
    Array.from(document.getElementsByClassName('settingsAuthAccountSelect')).map((val) => {
        val.onclick = (e) => {
            if(val.hasAttribute('selected')){
                return
            }
            const selectBtns = document.getElementsByClassName('settingsAuthAccountSelect')
            for(let i=0; i<selectBtns.length; i++){
                if(selectBtns[i].hasAttribute('selected')){
                    selectBtns[i].removeAttribute('selected')
                    selectBtns[i].innerHTML = Lang.queryJS('settings.authAccountSelect.selectButton')
                }
            }
            val.setAttribute('selected', '')
            val.innerHTML = Lang.queryJS('settings.authAccountSelect.selectedButton')
            setSelectedAccount(val.closest('.settingsAuthAccount').getAttribute('uuid'))
        }
    })
}

/**
 * Bind functionality for the log out button. If the logged out account was
 * the selected account, another account will be selected and the UI will
 * be updated accordingly.
 */
function bindAuthAccountLogOut(){
    Array.from(document.getElementsByClassName('settingsAuthAccountLogOut')).map((val) => {
        val.onclick = (e) => {
            let isLastAccount = false
            if(Object.keys(ConfigManager.getAuthAccounts()).length === 1){
                isLastAccount = true
                setOverlayContent({
                    tone: 'warn',
                    icon: 'signOut',
                    kicker: Lang.queryJS('settings.authAccountLogout.kicker'),
                    title: Lang.queryJS('settings.authAccountLogout.lastAccountWarningTitle'),
                    description: Lang.queryJS('settings.authAccountLogout.lastAccountWarningMessage'),
                    acknowledge: Lang.queryJS('settings.authAccountLogout.confirmButton'),
                    dismiss: Lang.queryJS('settings.authAccountLogout.cancelButton'),
                    destructive: true
                })
                setOverlayHandler(() => {
                    processLogOut(val, isLastAccount)
                    toggleOverlay(false)
                })
                setDismissHandler(() => {
                    toggleOverlay(false)
                })
                toggleOverlay(true, true)
            } else {
                processLogOut(val, isLastAccount)
            }
            
        }
    })
}

let msAccDomElementCache
/**
 * Process a log out.
 * 
 * @param {Element} val The log out button element.
 * @param {boolean} isLastAccount If this logout is on the last added account.
 */
function processLogOut(val, isLastAccount){
    const parent = val.closest('.settingsAuthAccount')
    const uuid = parent.getAttribute('uuid')
    const prevSelAcc = ConfigManager.getSelectedAccount()
    const targetAcc = ConfigManager.getAuthAccount(uuid)
    if(targetAcc.type === 'microsoft') {
        msAccDomElementCache = parent
        switchView(getCurrentView(), VIEWS.waiting, 500, 500, () => {
            ipcRenderer.send(MSFT_OPCODE.OPEN_LOGOUT, uuid, isLastAccount)
        })
    } else {
        AuthManager.removeMojangAccount(uuid).then(() => {
            if(!isLastAccount && uuid === prevSelAcc.uuid){
                const selAcc = ConfigManager.getSelectedAccount()
                refreshAuthAccountSelected(selAcc.uuid)
                updateSelectedAccount(selAcc)
                validateSelectedAccount()
            }
            if(isLastAccount) {
                loginOptionsCancelEnabled(false)
                loginOptionsViewOnLoginSuccess = VIEWS.settings
                loginOptionsViewOnLoginCancel = VIEWS.loginOptions
                switchView(getCurrentView(), VIEWS.loginOptions)
            }
        })
        $(parent).fadeOut(250, () => {
            parent.remove()
        })
    }
}

// Bind reply for Microsoft Logout.
ipcRenderer.on(MSFT_OPCODE.REPLY_LOGOUT, (_, ...arguments_) => {
    if (arguments_[0] === MSFT_REPLY_TYPE.ERROR) {
        switchView(getCurrentView(), VIEWS.settings, 500, 500, () => {

            if(arguments_.length > 1 && arguments_[1] === MSFT_ERROR.NOT_FINISHED) {
                // User cancelled.
                msftLogoutLogger.info('Logout cancelled by user.')
                return
            }

            // Unexpected error.
            setOverlayContent({
                tone: 'danger',
                icon: 'signOut',
                kicker: Lang.queryJS('settings.msftLogout.kicker'),
                title: Lang.queryJS('settings.msftLogout.errorTitle'),
                description: Lang.queryJS('settings.msftLogout.errorMessage'),
                acknowledge: Lang.queryJS('settings.msftLogout.okButton')
            })
            setOverlayHandler(() => {
                toggleOverlay(false)
            })
            toggleOverlay(true)
        })
    } else if(arguments_[0] === MSFT_REPLY_TYPE.SUCCESS) {
        
        const uuid = arguments_[1]
        const isLastAccount = arguments_[2]
        const prevSelAcc = ConfigManager.getSelectedAccount()

        msftLogoutLogger.info('Logout Successful. uuid:', uuid)
        
        AuthManager.removeMicrosoftAccount(uuid)
            .then(() => {
                if(!isLastAccount && uuid === prevSelAcc.uuid){
                    const selAcc = ConfigManager.getSelectedAccount()
                    refreshAuthAccountSelected(selAcc.uuid)
                    updateSelectedAccount(selAcc)
                    validateSelectedAccount()
                }
                if(isLastAccount) {
                    loginOptionsCancelEnabled(false)
                    loginOptionsViewOnLoginSuccess = VIEWS.settings
                    loginOptionsViewOnLoginCancel = VIEWS.loginOptions
                    switchView(getCurrentView(), VIEWS.loginOptions)
                }
                if(msAccDomElementCache) {
                    msAccDomElementCache.remove()
                    msAccDomElementCache = null
                }
            })
            .finally(() => {
                if(!isLastAccount) {
                    switchView(getCurrentView(), VIEWS.settings, 500, 500)
                }
            })

    }
})

/**
 * Refreshes the status of the selected account on the auth account
 * elements.
 * 
 * @param {string} uuid The UUID of the new selected account.
 */
function refreshAuthAccountSelected(uuid){
    Array.from(document.getElementsByClassName('settingsAuthAccount')).map((val) => {
        const selBtn = val.getElementsByClassName('settingsAuthAccountSelect')[0]
        if(uuid === val.getAttribute('uuid')){
            selBtn.setAttribute('selected', '')
            selBtn.innerHTML = Lang.queryJS('settings.authAccountSelect.selectedButton')
        } else {
            if(selBtn.hasAttribute('selected')){
                selBtn.removeAttribute('selected')
            }
            selBtn.innerHTML = Lang.queryJS('settings.authAccountSelect.selectButton')
        }
    })
}

const settingsCurrentMicrosoftAccounts = document.getElementById('settingsCurrentMicrosoftAccounts')
const settingsCurrentMojangAccounts = document.getElementById('settingsCurrentMojangAccounts')

/**
 * Add auth account elements for each one stored in the authentication database.
 */
function populateAuthAccounts(){
    const authAccounts = ConfigManager.getAuthAccounts()
    const authKeys = Object.keys(authAccounts)
    if(authKeys.length === 0){
        return
    }
    const selectedUUID = ConfigManager.getSelectedAccount().uuid

    let microsoftAuthAccountStr = ''
    let mojangAuthAccountStr = ''

    authKeys.forEach((val) => {
        const acc = authAccounts[val]

        const accHtml = `<div class="settingsAuthAccount" uuid="${acc.uuid}">
            <div class="settingsAuthAccountLeft">
                <img class="settingsAuthAccountImage" alt="${acc.displayName}" src="https://mc-heads.net/body/${acc.uuid}/60">
            </div>
            <div class="settingsAuthAccountRight">
                <div class="settingsAuthAccountDetails">
                    <div class="settingsAuthAccountDetailPane">
                        <div class="settingsAuthAccountDetailTitle">${Lang.queryJS('settings.authAccountPopulate.username')}</div>
                        <div class="settingsAuthAccountDetailValue">${acc.displayName}</div>
                    </div>
                    <div class="settingsAuthAccountDetailPane">
                        <div class="settingsAuthAccountDetailTitle">${Lang.queryJS('settings.authAccountPopulate.uuid')}</div>
                        <div class="settingsAuthAccountDetailValue">${acc.uuid}</div>
                    </div>
                </div>
                <div class="settingsAuthAccountActions">
                    <button class="settingsAuthAccountSelect" ${selectedUUID === acc.uuid ? 'selected>' + Lang.queryJS('settings.authAccountPopulate.selectedAccount') : '>' + Lang.queryJS('settings.authAccountPopulate.selectAccount')}</button>
                    <div class="settingsAuthAccountWrapper">
                        <button class="settingsAuthAccountLogOut">${Lang.queryJS('settings.authAccountPopulate.logout')}</button>
                    </div>
                </div>
            </div>
        </div>`

        if(acc.type === 'microsoft') {
            microsoftAuthAccountStr += accHtml
        } else {
            mojangAuthAccountStr += accHtml
        }

    })

    settingsCurrentMicrosoftAccounts.innerHTML = microsoftAuthAccountStr
    settingsCurrentMojangAccounts.innerHTML = mojangAuthAccountStr
}

/**
 * Prepare the accounts tab for display.
 */
function prepareAccountsTab() {
    populateAuthAccounts()
    bindAuthAccountSelect()
    bindAuthAccountLogOut()
}

/**
 * ION Account Tab
 *
 * The website login the web tabs share, as the website last reported it (shell.js webState).
 */

/** Leave settings for a page of the website in the Challenges tab. */
function openIonPage(path){
    fullSettingsSave()
    switchView(getCurrentView(), VIEWS.landing, 500, 500, () => showTab('challenges', path))
}

/** Draw the ION Account tab. Called by shell.js whenever the website reports. */
function renderIonAccountTab(){
    const status = document.getElementById('settingsIonStatus')
    const detail = document.getElementById('settingsIonDetail')
    const head = document.getElementById('settingsIonHead')
    const show = (id, visible) => { document.getElementById(id).style.display = visible ? '' : 'none' }
    const known = webState != null
    const loggedIn = !!webState?.loggedIn

    if(!known){
        status.textContent = Lang.queryJS('settings.ion.checking')
        detail.textContent = Lang.queryJS('settings.ion.checkingDetail')
        checkWebSession()
    } else if(loggedIn){
        status.textContent = Lang.queryJS('settings.ion.signedIn', { name: webState.username ?? webState.minecraftName ?? '' })
        detail.textContent = webState.minecraftName
            ? Lang.queryJS('settings.ion.minecraft', { name: webState.minecraftName })
            : Lang.queryJS('settings.ion.noMinecraft')
    } else {
        status.textContent = Lang.queryJS('settings.ion.signedOut')
        detail.textContent = Lang.queryJS('settings.ion.signedOutDetail')
    }

    const mc = loggedIn ? webState.minecraftName : null
    if(mc) head.src = `https://mc-heads.net/avatar/${encodeURIComponent(mc)}/40`
    head.style.display = mc ? '' : 'none'

    show('settingsIonOpen', loggedIn)
    show('settingsIonVerify', loggedIn && !webState.minecraftName && !!ConfigManager.getSelectedAccount())
    show('settingsIonSignOut', loggedIn)
    show('settingsIonLogin', known && !loggedIn)
    show('settingsIonRegister', known && !loggedIn)
}

document.getElementById('settingsIonOpen').onclick = () => openIonPage('/account')
document.getElementById('settingsIonVerify').onclick = async e => {
    const button = e.currentTarget
    button.disabled = true
    try {
        if((await linkMinecraftAccount()).ok) reloadWebTabs()
    } finally {
        button.disabled = false
    }
}
document.getElementById('settingsIonLogin').onclick = () => openIonPage('/auth/login')
document.getElementById('settingsIonRegister').onclick = () => openIonPage('/auth/register')
document.getElementById('settingsIonSignOut').onclick = async e => {
    const button = e.currentTarget
    button.disabled = true
    try {
        await signOutOfWebsite()
    } catch (err) {
        LoggerUtil.getLogger('Settings').error('Could not sign out of the website.', err)
        document.getElementById('settingsIonDetail').textContent = Lang.queryJS('settings.ion.signOutFailed')
    } finally {
        button.disabled = false
    }
}

/**
 * Minecraft Tab
 */

/**
  * Disable decimals, negative signs, and scientific notation.
  */
document.getElementById('settingsGameWidth').addEventListener('keydown', (e) => {
    if(/^[-.eE]$/.test(e.key)){
        e.preventDefault()
    }
})
document.getElementById('settingsGameHeight').addEventListener('keydown', (e) => {
    if(/^[-.eE]$/.test(e.key)){
        e.preventDefault()
    }
})

/**
 * Mods Tab
 */

const settingsModsContainer = document.getElementById('settingsModsContainer')

/**
 * Resolve and update the mods on the UI.
 */
async function resolveModsForUI(){
    const serv = ConfigManager.getSelectedServer()

    const distro = await DistroAPI.getDistribution()
    const servConf = ConfigManager.getModConfiguration(serv)

    const modStr = parseModulesForUI(distro.getServerById(serv).modules, false, servConf.mods)

    document.getElementById('settingsReqModsContent').innerHTML = modStr.reqMods
    document.getElementById('settingsOptModsContent').innerHTML = modStr.optMods
    // Most releases have no optional mods: no heading over an empty section.
    document.getElementById('settingsOptModsHeader').hidden = !modStr.optMods
    loadSettingsIcons(settingsModsContainer)
}

/**
 * Badges for ION's distribution extensions: where a mod comes from and how it is obtained.
 * GitHub mods are shown prominently with a link to the repository; manual-download mods link to
 * their download page. Links open in the browser (uicore.js handles `a[href^="http"]`).
 *
 * @param {Object} mdl The module.
 * @returns {string} HTML, or an empty string for plain modules.
 */
function ionModBadges(mdl){
    const ion = mdl.rawModule.ion
    if(ion == null) return ''
    const badges = []
    if(ion.source === 'github' && ion.github){
        const href = ion.projectUrl || `https://github.com/${ion.github.repo}`
        badges.push(`<a class="settingsModBadge settingsModBadgeGithub" href="${escapeHtml(href)}" title="${escapeHtml(Lang.queryJS('settings.ionMods.githubTitle', { repo: ion.github.repo }))}">${escapeHtml(Lang.queryJS('settings.ionMods.github', { tag: ion.github.tag }))}</a>`)
    } else if(ion.projectUrl){
        badges.push(`<a class="settingsModBadge" href="${escapeHtml(ion.projectUrl)}" title="${escapeHtml(Lang.queryJS('settings.ionMods.sourceTitle'))}">${escapeHtml(Lang.queryJS(`settings.ionMods.source.${ion.source}`))}</a>`)
    }
    if(ion.download === 'manual' && ion.manual){
        badges.push(`<a class="settingsModBadge settingsModBadgeManual" href="${escapeHtml(ion.manual.pageUrl)}" title="${escapeHtml(Lang.queryJS('settings.ionMods.manualTitle'))}">${escapeHtml(Lang.queryJS('settings.ionMods.manual'))}</a>`)
    }
    return badges.length > 0 ? `<span class="settingsModBadges">${badges.join('')}</span>` : ''
}

/**
 * Recursively build the mod UI elements.
 * 
 * @param {Object[]} mdls An array of modules to parse.
 * @param {boolean} submodules Whether or not we are parsing submodules.
 * @param {Object} servConf The server configuration object for this module level.
 */
function parseModulesForUI(mdls, submodules, servConf){

    let reqMods = ''
    let optMods = ''

    for(const mdl of mdls){

        if(mdl.rawModule.type === Type.ForgeMod || mdl.rawModule.type === Type.LiteMod || mdl.rawModule.type === Type.LiteLoader || mdl.rawModule.type === Type.FabricMod){

            if(mdl.getRequired().value){

                reqMods += `<div id="${mdl.getVersionlessMavenIdentifier()}" class="settingsBaseMod settings${submodules ? 'Sub' : ''}Mod" enabled>
                    <div class="settingsModContent">
                        <div class="settingsModMainWrapper">
                            <div class="settingsModStatus"></div>
                            ${settingsIconTile('mod', { mod: mdl.getPath() })}
                            <div class="settingsModDetails">
                                <span class="settingsModName">${mdl.rawModule.name}</span>
                                <span class="settingsModVersion">v${mdl.mavenComponents.version}</span>
                                ${ionModBadges(mdl)}
                            </div>
                        </div>
                        <label class="toggleSwitch" reqmod>
                            <input type="checkbox" checked>
                            <span class="toggleSwitchSlider"></span>
                        </label>
                    </div>
                    ${mdl.subModules.length > 0 ? `<div class="settingsSubModContainer">
                        ${Object.values(parseModulesForUI(mdl.subModules, true, servConf[mdl.getVersionlessMavenIdentifier()])).join('')}
                    </div>` : ''}
                </div>`

            } else {

                const conf = servConf[mdl.getVersionlessMavenIdentifier()]
                const val = typeof conf === 'object' ? conf.value : conf

                optMods += `<div id="${mdl.getVersionlessMavenIdentifier()}" class="settingsBaseMod settings${submodules ? 'Sub' : ''}Mod" ${val ? 'enabled' : ''}>
                    <div class="settingsModContent">
                        <div class="settingsModMainWrapper">
                            <div class="settingsModStatus"></div>
                            ${settingsIconTile('mod', { mod: mdl.getPath() })}
                            <div class="settingsModDetails">
                                <span class="settingsModName">${mdl.rawModule.name}</span>
                                <span class="settingsModVersion">v${mdl.mavenComponents.version}</span>
                                ${ionModBadges(mdl)}
                            </div>
                        </div>
                        <label class="toggleSwitch">
                            <input type="checkbox" formod="${mdl.getVersionlessMavenIdentifier()}" ${val ? 'checked' : ''}>
                            <span class="toggleSwitchSlider"></span>
                        </label>
                    </div>
                    ${mdl.subModules.length > 0 ? `<div class="settingsSubModContainer">
                        ${Object.values(parseModulesForUI(mdl.subModules, true, conf.mods)).join('')}
                    </div>` : ''}
                </div>`

            }
        }
    }

    return {
        reqMods,
        optMods
    }

}

/**
 * Bind functionality to mod config toggle switches. Switching the value
 * will also switch the status color on the left of the mod UI.
 */
function bindModsToggleSwitch(){
    const sEls = settingsModsContainer.querySelectorAll('[formod]')
    Array.from(sEls).map((v, index, arr) => {
        v.onchange = () => {
            if(v.checked) {
                document.getElementById(v.getAttribute('formod')).setAttribute('enabled', '')
            } else {
                document.getElementById(v.getAttribute('formod')).removeAttribute('enabled')
            }
        }
    })
}


/**
 * Save the mod configuration based on the UI values.
 */
function saveModConfiguration(){
    const serv = ConfigManager.getSelectedServer()
    const modConf = ConfigManager.getModConfiguration(serv)
    modConf.mods = _saveModConfiguration(modConf.mods)
    ConfigManager.setModConfiguration(serv, modConf)
}

/**
 * Recursively save mod config with submods.
 * 
 * @param {Object} modConf Mod config object to save.
 */
function _saveModConfiguration(modConf){
    for(let m of Object.entries(modConf)){
        const tSwitch = settingsModsContainer.querySelectorAll(`[formod='${m[0]}']`)
        if(!tSwitch[0].hasAttribute('dropin')){
            if(typeof m[1] === 'boolean'){
                modConf[m[0]] = tSwitch[0].checked
            } else {
                if(m[1] != null){
                    if(tSwitch.length > 0){
                        modConf[m[0]].value = tSwitch[0].checked
                    }
                    modConf[m[0]].mods = _saveModConfiguration(modConf[m[0]].mods)
                }
            }
        }
    }
    return modConf
}

// Drop-in mod elements.

let CACHE_SETTINGS_MODS_DIR
let CACHE_DROPIN_MODS

/**
 * Resolve any located drop-in mods for this server and
 * populate the results onto the UI.
 */
async function resolveDropinModsForUI(){
    const serv = (await DistroAPI.getDistribution()).getServerById(ConfigManager.getSelectedServer())
    CACHE_SETTINGS_MODS_DIR = path.join(ConfigManager.getInstanceDirectory(), serv.rawServer.id, 'mods')
    CACHE_DROPIN_MODS = DropinModUtil.scanForDropinMods(CACHE_SETTINGS_MODS_DIR, serv.rawServer.minecraftVersion)

    let dropinMods = ''

    for(dropin of CACHE_DROPIN_MODS){
        dropinMods += `<div id="${dropin.fullName}" class="settingsBaseMod settingsDropinMod" ${!dropin.disabled ? 'enabled' : ''}>
                    <div class="settingsModContent">
                        <div class="settingsModMainWrapper">
                            <div class="settingsModStatus"></div>
                            ${settingsIconTile('mod', { mod: path.join(CACHE_SETTINGS_MODS_DIR, dropin.fullName) })}
                            <div class="settingsModDetails">
                                <span class="settingsModName">${dropin.name}</span>
                                <div class="settingsDropinRemoveWrapper">
                                    <button class="settingsDropinRemoveButton" remmod="${dropin.fullName}">${Lang.queryJS('settings.dropinMods.removeButton')}</button>
                                </div>
                            </div>
                        </div>
                        <label class="toggleSwitch">
                            <input type="checkbox" formod="${dropin.fullName}" dropin ${!dropin.disabled ? 'checked' : ''}>
                            <span class="toggleSwitchSlider"></span>
                        </label>
                    </div>
                </div>`
    }

    document.getElementById('settingsDropinModsContent').innerHTML = dropinMods
    loadSettingsIcons(document.getElementById('settingsDropinModsContent'))
}

/**
 * Bind the remove button for each loaded drop-in mod.
 */
function bindDropinModsRemoveButton(){
    const sEls = settingsModsContainer.querySelectorAll('[remmod]')
    Array.from(sEls).map((v, index, arr) => {
        v.onclick = async () => {
            const fullName = v.getAttribute('remmod')
            const res = await DropinModUtil.deleteDropinMod(CACHE_SETTINGS_MODS_DIR, fullName)
            if(res){
                document.getElementById(fullName).remove()
            } else {
                setOverlayContent({
                    tone: 'danger',
                    icon: 'mod',
                    kicker: Lang.queryJS('settings.dropinMods.kicker'),
                    title: Lang.queryJS('settings.dropinMods.deleteFailedTitle', { fullName: escapeHtml(fullName) }),
                    description: Lang.queryJS('settings.dropinMods.deleteFailedMessage'),
                    acknowledge: Lang.queryJS('settings.dropinMods.okButton')
                })
                setOverlayHandler(null)
                toggleOverlay(true)
            }
        }
    })
}

/**
 * Bind functionality to the file system button for the selected
 * server configuration.
 */
function bindDropinModFileSystemButton(){
    const fsBtn = document.getElementById('settingsDropinFileSystemButton')
    fsBtn.onclick = () => {
        DropinModUtil.validateDir(CACHE_SETTINGS_MODS_DIR)
        shell.openPath(CACHE_SETTINGS_MODS_DIR)
    }
    // Files dropped anywhere on the window are added by droptarget.js.
}

/**
 * Save drop-in mod states. Enabling and disabling is just a matter
 * of adding/removing the .disabled extension.
 */
function saveDropinModConfiguration(){
    for(dropin of CACHE_DROPIN_MODS){
        const dropinUI = document.getElementById(dropin.fullName)
        if(dropinUI != null){
            const dropinUIEnabled = dropinUI.hasAttribute('enabled')
            if(DropinModUtil.isDropinModEnabled(dropin.fullName) != dropinUIEnabled){
                DropinModUtil.toggleDropinMod(CACHE_SETTINGS_MODS_DIR, dropin.fullName, dropinUIEnabled).catch(err => {
                    if(!isOverlayVisible()){
                        setOverlayContent({
                            tone: 'danger',
                            icon: 'mod',
                            kicker: Lang.queryJS('settings.dropinMods.kicker'),
                            title: Lang.queryJS('settings.dropinMods.failedToggleTitle'),
                            description: escapeHtml(err.message),
                            acknowledge: Lang.queryJS('settings.dropinMods.okButton')
                        })
                        setOverlayHandler(null)
                        toggleOverlay(true)
                    }
                })
            }
        }
    }
}

// Refresh the drop-in mods when F5 is pressed.
// Only active on the mods tab.
document.addEventListener('keydown', async (e) => {
    if(getCurrentView() === VIEWS.settings && selectedSettingsTab === 'settingsTabMods'){
        if(e.key === 'F5'){
            await reloadDropinMods()
            saveShaderpackSettings()
            await resolveShaderpacksForUI()
        }
    }
})

async function reloadDropinMods(){
    await resolveDropinModsForUI()
    bindDropinModsRemoveButton()
    bindDropinModFileSystemButton()
    bindModsToggleSwitch()
}

// Shaderpack

let CACHE_SETTINGS_INSTANCE_DIR
let CACHE_SHADERPACKS
let CACHE_SELECTED_SHADERPACK

/**
 * Load shaderpack information.
 */
async function resolveShaderpacksForUI(){
    const serv = (await DistroAPI.getDistribution()).getServerById(ConfigManager.getSelectedServer())
    CACHE_SETTINGS_INSTANCE_DIR = path.join(ConfigManager.getInstanceDirectory(), serv.rawServer.id)
    CACHE_SHADERPACKS = DropinModUtil.scanForShaderpacks(CACHE_SETTINGS_INSTANCE_DIR)
    CACHE_SELECTED_SHADERPACK = DropinModUtil.getEnabledShaderpack(CACHE_SETTINGS_INSTANCE_DIR)

    setShadersOptions(CACHE_SHADERPACKS, CACHE_SELECTED_SHADERPACK)
}

function setShadersOptions(arr, selected){
    const cont = document.getElementById('settingsShadersOptions')
    const selectedEl = document.getElementById('settingsShadersSelected')
    cont.innerHTML = ''
    for(let opt of arr) {
        const d = document.createElement('DIV')
        const icon = opt.fullName === 'OFF'
            ? settingsIconTile('off')
            : settingsIconTile('shader', { pack: path.join(CACHE_SETTINGS_INSTANCE_DIR, 'shaderpacks', opt.fullName) })
        d.innerHTML = `${icon}<span>${escapeHtml(opt.name)}</span>`
        d.setAttribute('value', opt.fullName)
        if(opt.fullName === selected) {
            d.setAttribute('selected', '')
            selectedEl.innerHTML = d.innerHTML
            loadSettingsIcons(selectedEl)
        }
        d.addEventListener('click', function(e) {
            this.parentNode.previousElementSibling.innerHTML = this.innerHTML
            loadSettingsIcons(this.parentNode.previousElementSibling)
            for(let sib of this.parentNode.children){
                sib.removeAttribute('selected')
            }
            this.setAttribute('selected', '')
            closeSettingsSelect()
        })
        cont.appendChild(d)
    }
    loadSettingsIcons(cont)
}

function saveShaderpackSettings(){
    let sel = 'OFF'
    for(let opt of document.getElementById('settingsShadersOptions').childNodes){
        if(opt.hasAttribute('selected')){
            sel = opt.getAttribute('value')
        }
    }
    DropinModUtil.setEnabledShaderpack(CACHE_SETTINGS_INSTANCE_DIR, sel)
}

function bindShaderpackButton() {
    const spBtn = document.getElementById('settingsShaderpackButton')
    spBtn.onclick = () => {
        const p = path.join(CACHE_SETTINGS_INSTANCE_DIR, 'shaderpacks')
        DropinModUtil.validateDir(p)
        shell.openPath(p)
    }
    // Files dropped anywhere on the window are added by droptarget.js.
}

// Server status bar functions.

/**
 * Load the currently selected server information onto the mods tab.
 */
async function loadSelectedServerOnModsTab(){
    const serv = (await DistroAPI.getDistribution()).getServerById(ConfigManager.getSelectedServer())

    for(const el of document.getElementsByClassName('settingsSelServContent')) {
        el.innerHTML = `
            <img class="serverListingImg" src="${serv.rawServer.icon}"/>
            <div class="serverListingDetails">
                <span class="serverListingName">${serv.rawServer.name}</span>
                <span class="serverListingDescription">${serv.rawServer.description}</span>
                <div class="serverListingInfo">
                    <div class="serverListingVersion">${serv.rawServer.minecraftVersion}</div>
                    <div class="serverListingRevision">${serv.rawServer.version}</div>
                    ${serv.rawServer.mainServer ? `<div class="serverListingStarWrapper">
                        <svg id="Layer_1" viewBox="0 0 107.45 104.74" width="20px" height="20px">
                            <defs>
                                <style>.cls-1{fill:#fff;}.cls-2{fill:none;stroke:#fff;stroke-miterlimit:10;}</style>
                            </defs>
                            <path class="cls-1" d="M100.93,65.54C89,62,68.18,55.65,63.54,52.13c2.7-5.23,18.8-19.2,28-27.55C81.36,31.74,63.74,43.87,58.09,45.3c-2.41-5.37-3.61-26.52-4.37-39-.77,12.46-2,33.64-4.36,39-5.7-1.46-23.3-13.57-33.49-20.72,9.26,8.37,25.39,22.36,28,27.55C39.21,55.68,18.47,62,6.52,65.55c12.32-2,33.63-6.06,39.34-4.9-.16,5.87-8.41,26.16-13.11,37.69,6.1-10.89,16.52-30.16,21-33.9,4.5,3.79,14.93,23.09,21,34C70,86.84,61.73,66.48,61.59,60.65,67.36,59.49,88.64,63.52,100.93,65.54Z"/>
                            <circle class="cls-2" cx="53.73" cy="53.9" r="38"/>
                        </svg>
                        <span class="serverListingStarTooltip">${Lang.queryJS('settings.serverListing.mainServer')}</span>
                    </div>` : ''}
                </div>
            </div>
        `
    }
}

// Bind functionality to the server switch button.
Array.from(document.getElementsByClassName('settingsSwitchServerButton')).forEach(el => {
    el.addEventListener('click', async e => {
        e.target.blur()
        await toggleServerSelection(true)
    })
})

/**
 * Save mod configuration for the current selected server.
 */
function saveAllModConfigurations(){
    saveModConfiguration()
    ConfigManager.save()
    saveDropinModConfiguration()
}

/**
 * Function to refresh the current tab whenever the selected
 * server is changed.
 */
function animateSettingsTabRefresh(){
    $(`#${selectedSettingsTab}`).fadeOut(500, async () => {
        await prepareSettings()
        $(`#${selectedSettingsTab}`).fadeIn(500)
    })
}

/**
 * Prepare the Mods tab for display.
 */
async function prepareModsTab(first){
    await resolveModsForUI()
    await resolveDropinModsForUI()
    await resolveShaderpacksForUI()
    bindDropinModsRemoveButton()
    bindDropinModFileSystemButton()
    bindShaderpackButton()
    bindModsToggleSwitch()
    await loadSelectedServerOnModsTab()
}

/**
 * Java Tab
 */

// DOM Cache
const settingsMaxRAMRange     = document.getElementById('settingsMaxRAMRange')
const settingsMinRAMRange     = document.getElementById('settingsMinRAMRange')
const settingsMaxRAMLabel     = document.getElementById('settingsMaxRAMLabel')
const settingsMinRAMLabel     = document.getElementById('settingsMinRAMLabel')
const settingsMemoryTotal     = document.getElementById('settingsMemoryTotal')
const settingsMemoryAvail     = document.getElementById('settingsMemoryAvail')
const settingsJavaExecDetails = document.getElementById('settingsJavaExecDetails')
const settingsJavaReqDesc     = document.getElementById('settingsJavaReqDesc')
const settingsJvmOptsLink     = document.getElementById('settingsJvmOptsLink')

// Bind on change event for min memory container.
settingsMinRAMRange.onchange = (e) => {

    // Current range values
    const sMaxV = Number(settingsMaxRAMRange.getAttribute('value'))
    const sMinV = Number(settingsMinRAMRange.getAttribute('value'))

    // Get reference to range bar.
    const bar = e.target.getElementsByClassName('rangeSliderBar')[0]
    // Calculate effective total memory.
    const max = os.totalmem()/1073741824

    // Change range bar color based on the selected value.
    if(sMinV >= max/2){
        bar.style.background = 'var(--ion-critical)'
    } else if(sMinV >= max/4) {
        bar.style.background = 'var(--ion-warn)'
    } else {
        bar.style.background = null
    }

    // Increase maximum memory if the minimum exceeds its value.
    if(sMaxV < sMinV){
        const sliderMeta = calculateRangeSliderMeta(settingsMaxRAMRange)
        updateRangedSlider(settingsMaxRAMRange, sMinV,
            ((sMinV-sliderMeta.min)/sliderMeta.step)*sliderMeta.inc)
        settingsMaxRAMLabel.innerHTML = sMinV.toFixed(1) + 'G'
    }

    // Update label
    settingsMinRAMLabel.innerHTML = sMinV.toFixed(1) + 'G'
}

// Bind on change event for max memory container.
settingsMaxRAMRange.onchange = (e) => {
    // Current range values
    const sMaxV = Number(settingsMaxRAMRange.getAttribute('value'))
    const sMinV = Number(settingsMinRAMRange.getAttribute('value'))

    // Get reference to range bar.
    const bar = e.target.getElementsByClassName('rangeSliderBar')[0]
    // Calculate effective total memory.
    const max = os.totalmem()/1073741824

    // Change range bar color based on the selected value.
    if(sMaxV >= max/2){
        bar.style.background = 'var(--ion-critical)'
    } else if(sMaxV >= max/4) {
        bar.style.background = 'var(--ion-warn)'
    } else {
        bar.style.background = null
    }

    // Decrease the minimum memory if the maximum value is less.
    if(sMaxV < sMinV){
        const sliderMeta = calculateRangeSliderMeta(settingsMaxRAMRange)
        updateRangedSlider(settingsMinRAMRange, sMaxV,
            ((sMaxV-sliderMeta.min)/sliderMeta.step)*sliderMeta.inc)
        settingsMinRAMLabel.innerHTML = sMaxV.toFixed(1) + 'G'
    }
    settingsMaxRAMLabel.innerHTML = sMaxV.toFixed(1) + 'G'
}

/**
 * Calculate common values for a ranged slider.
 * 
 * @param {Element} v The range slider to calculate against. 
 * @returns {Object} An object with meta values for the provided ranged slider.
 */
function calculateRangeSliderMeta(v){
    const val = {
        max: Number(v.getAttribute('max')),
        min: Number(v.getAttribute('min')),
        step: Number(v.getAttribute('step')),
    }
    val.ticks = (val.max-val.min)/val.step
    val.inc = 100/val.ticks
    return val
}

/**
 * Binds functionality to the ranged sliders. They're more than
 * just divs now :').
 */
function bindRangeSlider(){
    Array.from(document.getElementsByClassName('rangeSlider')).map((v) => {

        // Reference the track (thumb).
        const track = v.getElementsByClassName('rangeSliderTrack')[0]

        // Set the initial slider value.
        const value = v.getAttribute('value')
        const sliderMeta = calculateRangeSliderMeta(v)

        updateRangedSlider(v, value, ((value-sliderMeta.min)/sliderMeta.step)*sliderMeta.inc)

        // The magic happens when we click on the track.
        track.onmousedown = (e) => {

            // Stop moving the track on mouse up.
            document.onmouseup = (e) => {
                document.onmousemove = null
                document.onmouseup = null
            }

            // Move slider according to the mouse position.
            document.onmousemove = (e) => {

                // Distance from the beginning of the bar in pixels. Measured against the
                // bar's on-screen box: offsetLeft is relative to the offsetParent, which
                // in the settings workspace is not the page, so the thumb jumped.
                const rect = v.getBoundingClientRect()
                const diff = Math.min(Math.max(e.clientX - rect.left - track.offsetWidth/2, 0), rect.width)

                // Convert the difference to a percentage, then snap to the closest notch.
                const perc = (diff/rect.width)*100
                const notch = Math.round(perc/sliderMeta.inc)*sliderMeta.inc
                const value = sliderMeta.min+(sliderMeta.step*Math.round(notch/sliderMeta.inc))

                if(value !== Number(v.getAttribute('value'))){
                    updateRangedSlider(v, value, notch)
                }
            }
        }
    }) 
}

/**
 * Update a ranged slider's value and position.
 * 
 * @param {Element} element The ranged slider to update.
 * @param {string | number} value The new value for the ranged slider.
 * @param {number} notch The notch that the slider should now be at.
 */
function updateRangedSlider(element, value, notch){
    const oldVal = element.getAttribute('value')
    const bar = element.getElementsByClassName('rangeSliderBar')[0]
    const track = element.getElementsByClassName('rangeSliderTrack')[0]
    
    element.setAttribute('value', value)

    if(notch < 0){
        notch = 0
    } else if(notch > 100) {
        notch = 100
    }

    const event = new MouseEvent('change', {
        target: element,
        type: 'change',
        bubbles: false,
        cancelable: true
    })

    let cancelled = !element.dispatchEvent(event)

    if(!cancelled){
        track.style.left = notch + '%'
        bar.style.width = notch + '%'
    } else {
        element.setAttribute('value', oldVal)
    }
}

/**
 * Display the total and available RAM.
 */
function populateMemoryStatus(){
    settingsMemoryTotal.innerHTML = Number((os.totalmem()-1073741824)/1073741824).toFixed(1) + 'G'
    settingsMemoryAvail.innerHTML = Number(os.freemem()/1073741824).toFixed(1) + 'G'
}

/**
 * Show which Java the release runs on. Empty means automatic: the launcher's own Java, installed on
 * the first launch that needs it (launch/javaruntime.js). A path is the player's own pick and is
 * checked against the release.
 * 
 * @param {string} execPath The executable path, or '' for automatic.
 */
async function populateJavaExecDetails(execPath){
    const server = (await DistroAPI.getDistribution()).getServerById(ConfigManager.getSelectedServer())
    const auto = execPath == null || execPath === '' || execPath === 'null'
    document.getElementById('settingsJavaExecAuto').hidden = auto

    if(auto){
        const major = server.effectiveJavaOptions.suggestedMajor
        settingsJavaExecDetails.innerHTML = Lang.queryJS('settings.java.autoChecking')
        let managed = null
        try {
            managed = await findManagedJava(ConfigManager.getDataDirectory(), server.effectiveJavaOptions.supported)
        } catch {
            // Shown as "installed on the next launch".
        }
        settingsJavaExecDetails.innerHTML = managed != null
            ? Lang.queryJS('settings.java.autoInstalled', { version: managed.semverStr, vendor: escapeHtml(managed.vendor) })
            : Lang.queryJS('settings.java.autoMissing', { major })
        return
    }

    const details = await validateSelectedJvm(ensureJavaDirIsRoot(execPath), server.effectiveJavaOptions.supported)

    if(details != null) {
        settingsJavaExecDetails.innerHTML = Lang.queryJS('settings.java.selectedJava', { version: details.semverStr, vendor: escapeHtml(details.vendor) })
    } else {
        settingsJavaExecDetails.innerHTML = Lang.queryJS('settings.java.invalidSelection', { major: server.effectiveJavaOptions.suggestedMajor })
    }
}

document.getElementById('settingsJavaExecAuto').onclick = async () => {
    settingsJavaExecVal.value = ''
    await populateJavaExecDetails('')
}

function populateJavaReqDesc(server) {
    settingsJavaReqDesc.innerHTML = Lang.queryJS('settings.java.requiresJava', { major: server.effectiveJavaOptions.suggestedMajor })
}

function populateJvmOptsLink(server) {
    const major = server.effectiveJavaOptions.suggestedMajor
    settingsJvmOptsLink.innerHTML = Lang.queryJS('settings.java.availableOptions', { major: major })
    if(major >= 12) {
        settingsJvmOptsLink.href = `https://docs.oracle.com/en/java/javase/${major}/docs/specs/man/java.html#extra-options-for-java`
    }
    else if(major >= 11) {
        settingsJvmOptsLink.href = 'https://docs.oracle.com/en/java/javase/11/tools/java.html#GUID-3B1CE181-CD30-4178-9602-230B800D4FAE'
    }
    else if(major >= 9) {
        settingsJvmOptsLink.href = `https://docs.oracle.com/javase/${major}/tools/java.htm`
    }
    else {
        settingsJvmOptsLink.href = `https://docs.oracle.com/javase/${major}/docs/technotes/tools/${process.platform === 'win32' ? 'windows' : 'unix'}/java.html`
    }
}

function bindMinMaxRam(server) {
    // Store maximum memory values.
    const SETTINGS_MAX_MEMORY = ConfigManager.getAbsoluteMaxRAM(server.rawServer.javaOptions?.ram)
    const SETTINGS_MIN_MEMORY = ConfigManager.getAbsoluteMinRAM(server.rawServer.javaOptions?.ram)

    // Set the max and min values for the ranged sliders.
    settingsMaxRAMRange.setAttribute('max', SETTINGS_MAX_MEMORY)
    settingsMaxRAMRange.setAttribute('min', SETTINGS_MIN_MEMORY)
    settingsMinRAMRange.setAttribute('max', SETTINGS_MAX_MEMORY)
    settingsMinRAMRange.setAttribute('min', SETTINGS_MIN_MEMORY)
}

/**
 * Prepare the Java tab for display.
 */
async function prepareJavaTab(){
    const server = (await DistroAPI.getDistribution()).getServerById(ConfigManager.getSelectedServer())
    bindMinMaxRam(server)
    bindRangeSlider(server)
    populateMemoryStatus()
    populateJavaReqDesc(server)
    populateJvmOptsLink(server)
    followGameForRepair()
    renderRepairButton()
    await populateGameLogs(server)
}

/* Troubleshooting: repair and game logs */

const GameLogs = require('./assets/js/launch/gamelog')
const settingsRepairButton = document.getElementById('settingsRepairButton')
let repairRunning = false

/** The repair button follows a running repair; landing.js does the work, on the Play button too. */
function renderRepairButton(status){
    const busy = !GameState.canSwitch()
    if(status == null){
        settingsRepairButton.textContent = Lang.queryJS('settings.troubleshoot.repair')
        settingsRepairButton.disabled = busy
        return
    }
    switch(status.step){
        case 'checking':
            settingsRepairButton.textContent = Lang.queryJS('settings.troubleshoot.checking', { percent: Math.floor(status.percent ?? 0) })
            break
        case 'downloading':
            settingsRepairButton.textContent = Lang.queryJS('settings.troubleshoot.fixing', { percent: Math.floor(status.percent ?? 0) })
            break
        case 'repaired':
            settingsRepairButton.textContent = status.fixed > 0
                ? Lang.queryJS('settings.troubleshoot.fixed', { count: status.fixed })
                : Lang.queryJS('settings.troubleshoot.allGood')
            setTimeout(() => { if(!repairRunning) renderRepairButton() }, 4000)
            return
        case 'cancelled':
        case 'failed':
            renderRepairButton()
            return
        default:
            settingsRepairButton.textContent = Lang.queryJS('settings.troubleshoot.preparing')
    }
    settingsRepairButton.disabled = true
}

settingsRepairButton.onclick = async () => {
    if(!GameState.canSwitch()) return
    // Saved first, so the repair uses the Java and memory shown here.
    fullSettingsSave()
    repairRunning = true
    const follow = status => renderRepairButton(status)
    launchStatusListeners.add(follow)
    try {
        await launchSelected({ repair: true })
    } finally {
        launchStatusListeners.delete(follow)
        repairRunning = false
        populateGameLogs().catch(() => {})
    }
}

// settings.js loads before landing.js (GameState), so the button starts following the game once
// the Java tab is first prepared.
let repairFollowsGame = false
function followGameForRepair(){
    if(repairFollowsGame) return
    repairFollowsGame = true
    GameState.subscribe(() => { if(!repairRunning) renderRepairButton() })
}

function gameLogsRoot(){
    return path.join(ConfigManager.getLauncherDirectory(), 'logs', 'game')
}

document.getElementById('settingsGameLogsFolder').onclick = async () => {
    const dir = path.join(gameLogsRoot(), GameLogs.safeName(ConfigManager.getSelectedServer()))
    await fsx.ensureDir(dir).catch(() => {})
    shell.openPath(dir)
}

/** The last sessions of the release, newest first, each with open and upload. */
async function populateGameLogs(server){
    const content = document.getElementById('settingsGameLogs')
    const serverId = server?.rawServer.id ?? ConfigManager.getSelectedServer()
    const sessions = (await GameLogs.listSessions(gameLogsRoot(), serverId)).slice(0, 6)
    if(sessions.length === 0){
        content.innerHTML = `<div class="ws-logs-empty">${Lang.queryJS('settings.troubleshoot.noLogs')}</div>`
        return
    }
    const live = GameState.releaseId === serverId && GameState.state !== 'idle'
    content.innerHTML = sessions.map((s, i) => {
        const when = new Date(s.startedAt)
        const running = s.endedAt == null && i === 0 && live
        const state = running ? 'live' : GameLogs.sessionFailed(s) ? 'bad' : ''
        const label = running ? 'running'
            : s.endedAt == null ? 'unknown'
                : s.forced ? 'forced'
                    : GameLogs.sessionFailed(s) ? 'crashed' : 'closed'
        const length = s.endedAt != null ? LaunchFormat.duration(s.endedAt - s.startedAt) : '–'
        return `<div class="ws-logrow" data-log="${escapeHtml(s.file)}">
            <div class="ws-logrow-main">
                <span class="ws-logrow-when">${escapeHtml(when.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }))}</span>
                <span class="ws-logrow-meta">${escapeHtml(length)} · ${escapeHtml(LaunchFormat.bytes(s.size))}</span>
            </div>
            <span class="dlg-pill" ${state ? `data-state="${state}"` : ''}>${Lang.queryJS(`settings.troubleshoot.state.${label}`)}</span>
            <button class="settingsSyncLink" data-act="open">${Lang.queryJS('settings.troubleshoot.open')}</button>
            <button class="settingsSyncLink" data-act="upload" title="${escapeHtml(Lang.queryJS('landing.crash.uploadNote'))}">${Lang.queryJS('settings.troubleshoot.upload')}</button>
        </div>`
    }).join('')
    for(const row of content.querySelectorAll('[data-log]')){
        const file = row.getAttribute('data-log')
        row.querySelector('[data-act="open"]').onclick = () => shell.openPath(file)
        const up = row.querySelector('[data-act="upload"]')
        up.onclick = async () => {
            up.disabled = true
            up.textContent = Lang.queryJS('landing.crash.uploading')
            try {
                const url = await GameLogs.uploadLog(await fsx.readFile(file, 'utf8'))
                require('electron').clipboard.writeText(url)
                up.textContent = Lang.queryJS('landing.crash.uploaded')
                row.querySelector('.ws-logrow-meta').innerHTML = `<a href="#">${escapeHtml(url)}</a>`
                row.querySelector('.ws-logrow-meta a').onclick = e => { e.preventDefault(); shell.openExternal(url) }
            } catch(err) {
                up.textContent = Lang.queryJS('landing.crash.uploadFailed')
                setTimeout(() => { up.textContent = Lang.queryJS('settings.troubleshoot.upload'); up.disabled = false }, 2500)
            }
        }
    }
}

/**
 * About Tab
 */

const settingsTabAbout             = document.getElementById('settingsTabAbout')
const settingsAboutChangelogTitle  = settingsTabAbout.getElementsByClassName('settingsChangelogTitle')[0]
const settingsAboutChangelogText   = settingsTabAbout.getElementsByClassName('settingsChangelogText')[0]
const settingsAboutChangelogButton = settingsTabAbout.getElementsByClassName('settingsChangelogButton')[0]

// Bind the devtools toggle button.
document.getElementById('settingsAboutDevToolsButton').onclick = (e) => {
    let window = remote.getCurrentWindow()
    window.toggleDevTools()
}

/**
 * Return whether or not the provided version is a prerelease.
 * 
 * @param {string} version The semver version to test.
 * @returns {boolean} True if the version is a prerelease, otherwise false.
 */
function isPrerelease(version){
    const preRelComp = semver.prerelease(version)
    return preRelComp != null && preRelComp.length > 0
}

/**
 * Utility method to display version information on the
 * About and Update settings tabs.
 * 
 * @param {string} version The semver version to display.
 * @param {Element} valueElement The value element.
 * @param {Element} titleElement The title element.
 * @param {Element} checkElement The check mark element.
 */
function populateVersionInformation(version, valueElement, titleElement, checkElement){
    valueElement.innerHTML = version
    if(isPrerelease(version)){
        titleElement.innerHTML = Lang.queryJS('settings.about.preReleaseTitle')
        titleElement.style.color = 'var(--ion-warn)'
        checkElement.style.background = 'var(--ion-warn)'
    } else {
        titleElement.innerHTML = Lang.queryJS('settings.about.stableReleaseTitle')
        titleElement.style.color = null
        checkElement.style.background = null
    }
}

/**
 * Retrieve the version information and display it on the UI.
 */
function populateAboutVersionInformation(){
    populateVersionInformation(remote.app.getVersion(), document.getElementById('settingsAboutCurrentVersionValue'), document.getElementById('settingsAboutCurrentVersionTitle'), document.getElementById('settingsAboutCurrentVersionCheck'))
}

/**
 * Fetches the GitHub atom release feed and parses it for the release notes
 * of the current version. This value is displayed on the UI.
 */
function populateReleaseNotes(){
    $.ajax({
        url: 'https://github.com/IONNetworkTeam/IONLauncher/releases.atom',
        success: (data) => {
            const version = 'v' + remote.app.getVersion()
            const entries = $(data).find('entry')
            
            for(let i=0; i<entries.length; i++){
                const entry = $(entries[i])
                let id = entry.find('id').text()
                id = id.substring(id.lastIndexOf('/')+1)

                if(id === version){
                    settingsAboutChangelogTitle.innerHTML = entry.find('title').text()
                    settingsAboutChangelogText.innerHTML = entry.find('content').text()
                    settingsAboutChangelogButton.href = entry.find('link').attr('href')
                }
            }

        },
        timeout: 2500
    }).catch(err => {
        settingsAboutChangelogText.innerHTML = Lang.queryJS('settings.about.releaseNotesFailed')
    })
}

/**
 * Prepare account tab for display.
 */
function prepareAboutTab(){
    populateAboutVersionInformation()
    populateReleaseNotes()
}

/**
 * Update Tab
 */

const settingsTabUpdate            = document.getElementById('settingsTabUpdate')
const settingsUpdateTitle          = document.getElementById('settingsUpdateTitle')
const settingsUpdateVersionCheck   = document.getElementById('settingsUpdateVersionCheck')
const settingsUpdateVersionTitle   = document.getElementById('settingsUpdateVersionTitle')
const settingsUpdateVersionValue   = document.getElementById('settingsUpdateVersionValue')
const settingsUpdateChangelogTitle = settingsTabUpdate.getElementsByClassName('settingsChangelogTitle')[0]
const settingsUpdateChangelogText  = settingsTabUpdate.getElementsByClassName('settingsChangelogText')[0]
const settingsUpdateChangelogCont  = settingsTabUpdate.getElementsByClassName('settingsChangelogContainer')[0]
const settingsUpdateActionButton   = document.getElementById('settingsUpdateActionButton')

/**
 * Update the properties of the update action button.
 * 
 * @param {string} text The new button text.
 * @param {boolean} disabled Optional. Disable or enable the button
 * @param {function} handler Optional. New button event handler.
 */
function settingsUpdateButtonStatus(text, disabled = false, handler = null){
    settingsUpdateActionButton.innerHTML = text
    settingsUpdateActionButton.disabled = disabled
    if(handler != null){
        settingsUpdateActionButton.onclick = handler
    }
}

/**
 * Populate the update tab with relevant information.
 * 
 * @param {Object} data The update data.
 */
function populateSettingsUpdateInformation(data){
    if(data != null){
        settingsUpdateTitle.innerHTML = isPrerelease(data.version) ? Lang.queryJS('settings.updates.newPreReleaseTitle') : Lang.queryJS('settings.updates.newReleaseTitle')
        settingsUpdateChangelogCont.style.display = null
        settingsUpdateChangelogTitle.innerHTML = data.releaseName
        settingsUpdateChangelogText.innerHTML = data.releaseNotes
        populateVersionInformation(data.version, settingsUpdateVersionValue, settingsUpdateVersionTitle, settingsUpdateVersionCheck)
        
        if(process.platform === 'darwin'){
            settingsUpdateButtonStatus(Lang.queryJS('settings.updates.downloadButton'), false, () => {
                shell.openExternal(data.darwindownload)
            })
        } else {
            settingsUpdateButtonStatus(Lang.queryJS('settings.updates.downloadingButton'), true)
        }
    } else {
        settingsUpdateTitle.innerHTML = Lang.queryJS('settings.updates.latestVersionTitle')
        settingsUpdateChangelogCont.style.display = 'none'
        populateVersionInformation(remote.app.getVersion(), settingsUpdateVersionValue, settingsUpdateVersionTitle, settingsUpdateVersionCheck)
        settingsUpdateButtonStatus(Lang.queryJS('settings.updates.checkForUpdatesButton'), false, () => {
            if(!isDev){
                ipcRenderer.send('autoUpdateAction', 'checkForUpdate')
                settingsUpdateButtonStatus(Lang.queryJS('settings.updates.checkingForUpdatesButton'), true)
            }
        })
    }
}

/**
 * Prepare update tab for display.
 * 
 * @param {Object} data The update data.
 */
function prepareUpdateTab(data = null){
    populateSettingsUpdateInformation(data)
}

/**
 * Settings preparation functions.
 */

/**
  * Prepare the entire settings UI.
  * 
  * @param {boolean} first Whether or not it is the first load.
  */
async function prepareSettings(first = false) {
    if(first){
        setupSettingsTabs()
        initSettingsValidators()
        prepareUpdateTab()
    } else {
        await prepareModsTab()
    }
    await initSettingsValues()
    await prepareSettingsSyncList()
    await prepareSharedPacksList()
    prepareAccountsTab()
    renderIonAccountTab()
    await prepareJavaTab()
    prepareAboutTab()
    prepareLabyAddonRow().catch(err => loggerLabyAddon.warn('Could not prepare the LabyMod row.', err))
}

// Prepare the settings UI on startup.
//prepareSettings(true)
