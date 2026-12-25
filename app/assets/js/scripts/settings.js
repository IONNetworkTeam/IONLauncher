// Requirements
const os     = require('os')
const semver = require('semver')

const DropinModUtil  = require('./assets/js/dropinmodutil')
const ContentWatch   = require('./assets/js/contentwatch')
const ExternalMC     = require('./assets/js/externalmc')
const { CATEGORIES: SYNC_CATEGORIES } = require('./assets/js/mcoptions')
const IconReader     = require('./assets/js/iconreader')
const { parseRam, formatRam, ramSetting } = require('./assets/js/ramvalue')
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
            const search = selectedDiv.nextElementSibling.querySelector('.settingsSelectSearch')
            if(search != null && !selectedDiv.nextElementSibling.hidden){
                search.focus()
            }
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

/** Whether this window was created with the native frame; the setting applies on the next start. */
const NATIVE_FRAME_AT_START = ConfigManager.getNativeFrame()
/** Set by saveSettingsValues when the native-frame toggle differs from the running window. */
let nativeFrameChanged = false
/** The value the restart was last offered for, so "Later" is not asked again on every Done. */
let nativeFrameOffered = NATIVE_FRAME_AT_START

/**
 * Offer a restart when the window decorations setting was changed, since the main process
 * only reads it when it creates the windows.
 */
function promptNativeFrameRestart(){
    if(!nativeFrameChanged) return
    nativeFrameChanged = false
    nativeFrameOffered = ConfigManager.getNativeFrame()
    setOverlayContent({
        tone: 'info',
        title: Lang.queryJS('settings.nativeFrame.title'),
        description: Lang.queryJS('settings.nativeFrame.desc'),
        acknowledge: Lang.queryJS('settings.nativeFrame.restart'),
        dismiss: Lang.queryJS('settings.nativeFrame.later')
    })
    setOverlayHandler(() => ipcRenderer.send('app:relaunch'))
    setDismissHandler(() => toggleOverlay(false))
    toggleOverlay(true, true)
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
                    if(cVal === 'ReduceMotion'){
                        Motion.set(v.checked)
                    }
                    if(cVal === 'NativeFrame'){
                        nativeFrameChanged = v.checked !== NATIVE_FRAME_AT_START && v.checked !== nativeFrameOffered
                    }
                }
            } else if(v.tagName === 'DIV'){
                if(v.classList.contains('rangeSlider')){
                    // Special Conditions
                    if(cVal === 'MinRAM' || cVal === 'MaxRAM'){
                        sFnOpts.push(ramSetting(Number(v.getAttribute('value'))))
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
            || await modrinthIcons.lookupModIcon(iconMod, await IconReader.readModNames(iconMod))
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
 * Settings Sync (Sync tab)
 *
 * Two tables. Settings: one row per modpack, plus the paired outside Minecraft, and one column
 * per setting category; a filled square is shared, an empty one is kept to that row. Packs: one
 * row per pack and one column per modpack. A line under each table says in words what the square
 * under the pointer means, so nobody has to work out where a change goes.
 */

const settingsSyncEnabled          = document.getElementById('settingsSyncEnabled')
const settingsSyncServersContainer = document.getElementById('settingsSyncServersContainer')
const syncSettingsTable            = document.getElementById('syncSettingsTable')
const syncSettingsStory            = document.getElementById('syncSettingsStory')
const settingsSyncLastInfo         = document.getElementById('settingsSyncLastInfo')
const settingsSyncUndo             = document.getElementById('settingsSyncUndo')

/**
 * What the settings table shows and saves: categories kept apart everywhere, one row per
 * modpack, and the categories each paired outside Minecraft keeps to itself, by participant id.
 * Nothing is saved until it was loaded.
 */
let syncModel = { ready: false, off: [], rows: [], externalApart: {} }
/** The square under the pointer, as { row, cat }, or { cat } for a column title. */
let syncHover = null
/** While a drag paints squares: whether it shares them or keeps them apart. */
let syncPaint = null

document.addEventListener('pointerup', () => {
    syncPaint = null
})

const SYNC_ARROW = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h12M12 6l6 6-6 6"/></svg>'
const SYNC_LOCK = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><rect x="5" y="9" width="10" height="8" rx="2"/><path d="M7 9V7a3 3 0 0 1 6 0v2"/></svg>'

/**
 * Grey out everything below the switch while sync is off altogether.
 */
function refreshSettingsSyncListState(){
    for(const el of [settingsSyncServersContainer, syncDrawerBody]){
        el.toggleAttribute('disabled', !settingsSyncEnabled.checked)
    }
}

/*
 * The Advanced panel: the two tables and the rarer choices, sliding in over the Sync tab. Its
 * fields stay in the settings container, so Done saves them like any other.
 */

const syncDrawer     = document.getElementById('syncDrawer')
const syncDrawerBody = syncDrawer.querySelector('.syncDrawerBody')

function openSyncDrawer(){
    syncDrawer.hidden = false
    // One frame hidden=false without [open], so the panel slides instead of appearing.
    requestAnimationFrame(() => requestAnimationFrame(() => {
        syncDrawer.setAttribute('open', '')
        // Without preventScroll the browser scrolls the clipped settings container sideways to
        // show the panel while it is still sliding in.
        syncDrawer.querySelector('.syncDrawerPanel').focus({ preventScroll: true })
    }))
}

function closeSyncDrawer(){
    if(syncDrawer.hidden){
        return
    }
    syncDrawer.removeAttribute('open')
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    setTimeout(() => {
        if(!syncDrawer.hasAttribute('open')){
            syncDrawer.hidden = true
        }
    }, reduce ? 0 : 320)
    document.getElementById('syncAdvancedOpen').focus({ preventScroll: true })
}

document.getElementById('syncAdvancedOpen').onclick = openSyncDrawer
syncDrawer.querySelector('.syncDrawerClose').onclick = closeSyncDrawer
syncDrawer.querySelector('.syncDrawerScrim').onclick = closeSyncDrawer
// Escape closes the panel first; only the next Escape leaves settings. Capture runs before the
// workspace's document listener.
window.addEventListener('keydown', e => {
    if(e.key === 'Escape' && !syncDrawer.hidden){
        e.stopImmediatePropagation()
        e.preventDefault()
        closeSyncDrawer()
    }
}, true)

function syncCategoryLabel(category){
    return Lang.queryJS(`settings.settingsSync.category${category.charAt(0).toUpperCase()}${category.slice(1)}`)
}

/** A column title; long names carry a soft hyphen so they fit a narrow column. */
function syncCategoryHeader(category){
    if(category === 'accessibility' || category === 'skin'){
        return Lang.queryJS(`settings.settingsSync.category${category.charAt(0).toUpperCase()}${category.slice(1)}Header`)
    }
    return syncCategoryLabel(category)
}

/** What a category covers, in Minecraft's terms. */
function syncCategoryHint(category){
    return Lang.queryJS(`settings.settingsSync.hint${category.charAt(0).toUpperCase()}${category.slice(1)}`)
}

function syncList(items){
    return new Intl.ListFormat('en', { style: 'long', type: 'conjunction' }).format(items)
}

function setSyncStory(el, title, body, hot){
    el.innerHTML = `${SYNC_ARROW}<div><div class="syncStoryTitle">${escapeHtml(title)}</div><div class="syncStoryBody">${escapeHtml(body)}</div></div>`
    el.toggleAttribute('hot', hot)
}

/**
 * Switch between the settings table and the packs table.
 */
function bindSyncViews(){
    const buttons = syncDrawerBody.querySelectorAll('[syncview]')
    for(const btn of buttons){
        btn.onclick = () => {
            for(const b of buttons){
                b.toggleAttribute('selected', b === btn)
            }
            document.getElementById('syncSettingsView').hidden = btn.getAttribute('syncview') !== 'settings'
            document.getElementById('syncPacksView').hidden = btn.getAttribute('syncview') !== 'packs'
        }
    }
}

/** The name the paired outside Minecraft goes by in the tables. */
function externalRowName(){
    const label = settingsSyncExternalSelected.textContent.trim()
    return label || Lang.queryJS('settings.settingsSync.externalVanilla')
}

/** The paired outside Minecraft as a table row, or null when none is paired. */
function syncExternalRow(){
    if(!externalSyncChoice.path){
        return null
    }
    const id = ExternalMC.participantId(externalSyncChoice.path)
    if(syncModel.externalApart[id] == null){
        syncModel.externalApart[id] = ConfigManager.getSyncServerCategories(id)
    }
    return { id, name: externalRowName(), external: true, on: true, locked: false, apart: syncModel.externalApart[id] }
}

function syncRows(){
    const ext = syncExternalRow()
    return ext != null ? [...syncModel.rows, ext] : syncModel.rows
}

const syncActive = r => r.on && !r.locked
const syncGlobalOn = c => !syncModel.off.includes(c)
const syncShares = (r, c) => syncActive(r) && syncGlobalOn(c) && !r.apart.includes(c)
/** Whether changes made in a row travel out of it; only the outside Minecraft can say no. */
const syncSends = r => !r.external || externalSyncChoice.direction !== 'export'
/** Whether changes made elsewhere arrive in a row. */
const syncTakes = r => !r.external || externalSyncChoice.direction !== 'import'

function setSyncShared(rowId, cat, share){
    const row = syncRows().find(r => r.id === rowId)
    if(row == null || !syncActive(row) || !syncGlobalOn(cat) || syncShares(row, cat) === share){
        return
    }
    const apart = share ? row.apart.filter(c => c !== cat) : [...row.apart, cat]
    if(row.external){
        syncModel.externalApart[row.id] = apart
    } else {
        row.apart = apart
    }
}

/**
 * Load the settings table from the saved choices. Modpacks whose distribution disabled sync are
 * shown locked.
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

    syncModel = {
        ready: true,
        off: ConfigManager.getSyncExcludedCategories(),
        externalApart: {},
        rows: distro.servers.map(serv => {
            const raw = serv.rawServer
            const locked = SettingsSync.isLockedByDistribution(raw)
            return {
                id: raw.id,
                name: raw.name,
                icon: raw.icon,
                minecraftVersion: raw.minecraftVersion,
                locked,
                on: !locked && !ConfigManager.isSettingsSyncExcluded(raw.id),
                apart: ConfigManager.getSyncServerCategories(raw.id)
            }
        })
    }
    syncHover = null
    bindSyncTable()
    bindSyncViews()
    settingsSyncEnabled.onchange = refreshSettingsSyncListState
    refreshSettingsSyncListState()
    await prepareExternalSync()
    renderSyncSettingsTable()
    await refreshLastSync()
}

function syncRowSub(r){
    if(r.locked){
        return Lang.queryJS('settings.settingsSync.lockedNote')
    }
    if(r.external){
        return Lang.queryJS('settings.settingsSync.rowExternal')
    }
    if(!r.on){
        return Lang.queryJS('settings.settingsSync.rowOff')
    }
    const own = r.apart.filter(syncGlobalOn).length
    return own > 0
        ? Lang.queryJS('settings.settingsSync.rowKeeps', { version: r.minecraftVersion, count: own })
        : Lang.queryJS('settings.settingsSync.rowVersion', { version: r.minecraftVersion })
}

function renderSyncSettingsTable(){
    const rows = syncRows()
    const head = SYNC_CATEGORIES.map(c => {
        const on = syncGlobalOn(c)
        const count = on ? Lang.queryJS('settings.settingsSync.colShared', { count: rows.filter(r => syncShares(r, c)).length }) : Lang.queryJS('settings.settingsSync.colOff')
        return `<button class="syncCol" synccol="${c}" ${on ? '' : 'off'} title="${escapeHtml(syncCategoryHint(c))}"><span>${escapeHtml(syncCategoryHeader(c))}</span><small>${escapeHtml(count)}</small></button>`
    }).join('')
    const dirLabel = Lang.queryEJS(`settings.externalSyncDirection${externalSyncChoice.direction.charAt(0).toUpperCase()}${externalSyncChoice.direction.slice(1)}`)
    const body = rows.map(r => {
        let control
        if(r.locked){
            control = `<span class="syncLock" title="${escapeHtml(Lang.queryJS('settings.settingsSync.lockedNote'))}">${SYNC_LOCK}</span>`
        } else if(r.external){
            control = ''
        } else {
            control = `<label class="toggleSwitch"><input type="checkbox" syncrowtoggle aria-label="${escapeHtml(r.name)}" ${r.on ? 'checked' : ''}><span class="toggleSwitchSlider"></span></label>`
        }
        const tile = r.external ? settingsIconTile('folder') : settingsIconTile('server', { url: r.icon })
        const cells = SYNC_CATEGORIES.map(c => {
            if(!syncActive(r) || !syncGlobalOn(c)){
                return `<div class="syncCell" synccat="${c}"><i class="syncSq" inactive></i></div>`
            }
            const on = syncShares(r, c)
            const state = Lang.queryJS(on ? 'settings.settingsSync.squareShared' : 'settings.settingsSync.squareOwn')
            return `<div class="syncCell" synccat="${c}"><button class="syncSq" ${on ? 'shared' : ''} aria-pressed="${on}" aria-label="${escapeHtml(`${syncCategoryLabel(c)} · ${r.name} · ${state}`)}"></button></div>`
        }).join('')
        return `<div class="syncRow" syncrow="${escapeHtml(r.id)}" ${r.external ? 'external' : ''} ${syncActive(r) ? '' : 'inactive'}>
            <div class="syncRowLabel">${tile}<div class="syncRowText"><span class="syncRowName" title="${escapeHtml(r.name)}">${escapeHtml(r.name)}</span><span class="syncRowSub">${escapeHtml(syncRowSub(r))}</span>${r.external ? `<button class="syncDirChip" title="${escapeHtml(Lang.queryJS('settings.settingsSync.dirChipTitle'))}">${escapeHtml(dirLabel)}</button>` : ''}</div>${control}</div>
            ${cells}
        </div>`
    }).join('')
    syncSettingsTable.innerHTML = `<div class="syncRow syncHead"><div class="syncRowLabel syncCorner">${escapeHtml(Lang.queryJS('settings.settingsSync.colModpack'))}</div>${head}</div>${body}`
    loadSettingsIcons(syncSettingsTable)
    markSyncHover()
    renderSyncSimpleList()
}

/**
 * The simple page's modpack list: one switch per modpack, and in words what it keeps to itself.
 * Shares its rows with the settings table.
 */
function renderSyncSimpleList(){
    const list = document.getElementById('syncSimpleList')
    list.innerHTML = syncModel.rows.map(r => {
        let sub
        if(r.locked){
            sub = Lang.queryJS('settings.settingsSync.lockedNote')
        } else if(!r.on){
            sub = Lang.queryJS('settings.settingsSync.rowOff')
        } else {
            const kept = SYNC_CATEGORIES.filter(c => !syncShares(r, c))
            sub = kept.length === 0
                ? Lang.queryJS('settings.settingsSync.simpleAll')
                : Lang.queryJS('settings.settingsSync.simpleExcept', { list: syncList(kept.map(syncCategoryLabel)) })
        }
        const control = r.locked
            ? `<span class="syncLock" title="${escapeHtml(Lang.queryJS('settings.settingsSync.lockedNote'))}">${SYNC_LOCK}</span>`
            : `<label class="toggleSwitch"><input type="checkbox" syncrowtoggle aria-label="${escapeHtml(r.name)}" ${r.on ? 'checked' : ''}><span class="toggleSwitchSlider"></span></label>`
        return `<div class="syncSimpleRow" syncrow="${escapeHtml(r.id)}" ${syncActive(r) ? '' : 'inactive'}>
            <div class="ws-item">${settingsIconTile('server', { url: r.icon })}<div class="syncRowText"><span class="syncRowName">${escapeHtml(r.name)}</span><span class="syncRowSub">${escapeHtml(sub)}</span></div></div>
            ${control}
        </div>`
    }).join('')
    loadSettingsIcons(list)
    list.onchange = e => {
        if(e.target.hasAttribute('syncrowtoggle')){
            setSyncRowOn(e.target.closest('[syncrow]').getAttribute('syncrow'), e.target.checked, list)
        }
    }
}

/** Take a modpack in or out of sync, from either list, and keep the switch focused. */
function setSyncRowOn(id, on, container){
    const row = syncModel.rows.find(r => r.id === id)
    if(row == null){
        return
    }
    row.on = on
    renderSyncSettingsTable()
    const input = container.querySelector(`[syncrow="${CSS.escape(id)}"] [syncrowtoggle]`)
    if(input != null){
        input.focus()
    }
}

/**
 * Light up the column under the pointer and the squares a change there reaches, and say it in
 * words below the table.
 */
function markSyncHover(){
    for(const el of syncSettingsTable.querySelectorAll('[hot],[reach],[dim]')){
        el.removeAttribute('hot')
        el.removeAttribute('reach')
        el.removeAttribute('dim')
    }
    const h = syncHover
    if(h == null){
        setSyncStory(syncSettingsStory, Lang.queryJS('settings.settingsSync.storyIdleTitle'), Lang.queryJS('settings.settingsSync.storyIdleBody'), false)
        return
    }
    const rows = syncRows()
    const row = h.row != null ? rows.find(r => r.id === h.row) : null
    for(const el of syncSettingsTable.querySelectorAll(`[synccat="${h.cat}"],[synccol="${h.cat}"]`)){
        el.setAttribute('hot', '')
    }
    if(row != null && syncShares(row, h.cat) && syncSends(row)){
        for(const r of rows){
            const sq = syncSettingsTable.querySelector(`[syncrow="${CSS.escape(r.id)}"] [synccat="${h.cat}"] .syncSq`)
            if(sq != null){
                sq.setAttribute(r.id === row.id || (syncShares(r, h.cat) && syncTakes(r)) ? 'reach' : 'dim', '')
            }
        }
    }
    const [title, body] = syncStory(row, h.cat, rows)
    setSyncStory(syncSettingsStory, title, body, true)
}

/** The two lines under the settings table for a square, or for a column title when row is null. */
function syncStory(row, cat, rows){
    const q = (key, vars) => Lang.queryJS(`settings.settingsSync.${key}`, vars)
    const catName = syncCategoryLabel(cat)
    if(row == null){
        const hint = syncCategoryHint(cat)
        return syncGlobalOn(cat)
            ? [q('storyColOn', { cat: catName, count: rows.filter(r => syncShares(r, cat)).length }), q('storyColOnBody', { hint })]
            : [q('storyColOff', { cat: catName }), q('storyColOffBody', { hint })]
    }
    const vars = { cat: catName, catLower: catName.toLowerCase(), name: row.name }
    if(row.locked){
        return [q('storyLocked', vars), q('storyLockedBody')]
    }
    if(!row.on){
        return [q('storyRowOff', vars), q('storyRowOffBody')]
    }
    if(!syncGlobalOn(cat)){
        return [q('storyColOff', vars), q('storyColOffBody', { hint: syncCategoryHint(cat) })]
    }
    if(!syncShares(row, cat)){
        return [q('storyOwn', vars), q('storyOwnBody')]
    }
    if(!syncSends(row)){
        return [q('storyNoSend', vars), q('storyNoSendBody')]
    }
    const reach = rows.filter(r => r.id !== row.id && syncShares(r, cat) && syncTakes(r)).map(r => r.name)
    const keep = rows.filter(r => r.id !== row.id && syncActive(r) && r.apart.includes(cat)).map(r => r.name)
    const title = reach.length > 0 ? q('storyReach', { ...vars, list: syncList(reach) }) : q('storyReachNone', vars)
    let body = q('storyShareBody', vars)
    if(keep.length > 0){
        body = q(keep.length === 1 ? 'storyKeepsOne' : 'storyKeepsMany', { list: syncList(keep) }) + ' ' + body
    }
    return [title, body]
}

/**
 * One set of listeners on the table; the table itself is redrawn on every change.
 */
function bindSyncTable(){
    if(syncSettingsTable.hasAttribute('bound')){
        return
    }
    syncSettingsTable.setAttribute('bound', '')
    const squareAt = target => {
        const sq = target.closest('.syncSq')
        const row = target.closest('[syncrow]')
        const cell = target.closest('[synccat]')
        return sq != null && row != null && cell != null ? { sq, row: row.getAttribute('syncrow'), cat: cell.getAttribute('synccat') } : null
    }
    const focusSquare = (row, cat) => {
        const sq = syncSettingsTable.querySelector(`[syncrow="${CSS.escape(row)}"] [synccat="${cat}"] button.syncSq`)
        if(sq != null){
            sq.focus()
        }
    }
    syncSettingsTable.addEventListener('pointerdown', e => {
        const at = squareAt(e.target)
        if(at == null || at.sq.tagName !== 'BUTTON' || e.button !== 0){
            return
        }
        e.preventDefault()
        const share = !at.sq.hasAttribute('shared')
        syncPaint = { share }
        setSyncShared(at.row, at.cat, share)
        syncHover = { row: at.row, cat: at.cat }
        renderSyncSettingsTable()
    })
    syncSettingsTable.addEventListener('pointerover', e => {
        const col = e.target.closest('[synccol]')
        if(col != null){
            syncHover = { cat: col.getAttribute('synccol') }
            markSyncHover()
            return
        }
        const at = squareAt(e.target)
        if(at == null){
            return
        }
        if(syncPaint != null && at.sq.tagName === 'BUTTON' && at.sq.hasAttribute('shared') !== syncPaint.share){
            setSyncShared(at.row, at.cat, syncPaint.share)
            syncHover = { row: at.row, cat: at.cat }
            renderSyncSettingsTable()
            return
        }
        if(syncHover == null || syncHover.row !== at.row || syncHover.cat !== at.cat){
            syncHover = { row: at.row, cat: at.cat }
            markSyncHover()
        }
    })
    syncSettingsTable.addEventListener('pointerleave', () => {
        if(syncPaint == null){
            syncHover = null
            markSyncHover()
        }
    })
    syncSettingsTable.addEventListener('focusin', e => {
        const at = squareAt(e.target)
        if(at != null){
            syncHover = { row: at.row, cat: at.cat }
            markSyncHover()
        }
    })
    syncSettingsTable.addEventListener('click', e => {
        const col = e.target.closest('[synccol]')
        if(col != null){
            const c = col.getAttribute('synccol')
            syncModel.off = syncGlobalOn(c) ? [...syncModel.off, c] : syncModel.off.filter(x => x !== c)
            renderSyncSettingsTable()
            syncSettingsTable.querySelector(`[synccol="${c}"]`).focus()
            return
        }
        if(e.target.closest('.syncDirChip') != null){
            const order = ExternalMC.DIRECTIONS
            externalSyncChoice.direction = order[(order.indexOf(externalSyncChoice.direction) + 1) % order.length]
            refreshExternalDirection()
            syncSettingsTable.querySelector('.syncDirChip').focus()
            return
        }
        // Keyboard presses arrive as clicks with no pointer; pointer presses were handled on
        // pointerdown already.
        const at = squareAt(e.target)
        if(at != null && at.sq.tagName === 'BUTTON' && e.detail === 0){
            setSyncShared(at.row, at.cat, !at.sq.hasAttribute('shared'))
            syncHover = { row: at.row, cat: at.cat }
            renderSyncSettingsTable()
            focusSquare(at.row, at.cat)
        }
    })
    syncSettingsTable.addEventListener('change', e => {
        if(!e.target.hasAttribute('syncrowtoggle')){
            return
        }
        setSyncRowOn(e.target.closest('[syncrow]').getAttribute('syncrow'), e.target.checked, syncSettingsTable)
    })
}

/**
 * The paired outside Minecraft or its direction changed: both tables show it.
 */
function onExternalChoiceChanged(){
    renderSyncSettingsTable()
    refreshPackTargets().catch(err => LoggerUtil.getLogger('Settings').warn('Could not update the pack table.', err))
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
            await prepareSharedPacksList(true)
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
 * Pairing with a Minecraft outside the launcher: the source on the Sync tab, the direction in the
 * Advanced panel.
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
        } else if(info.kind === 'laby'){
            settingsSyncExternalInfo.textContent = Lang.queryJS('settings.settingsSync.externalInfoLaby', { version, path: info.gameDir })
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
    onExternalChoiceChanged()
}

/**
 * Fill the "Sync with" list: nothing, the official launcher's folder, every Prism / MultiMC
 * instance and LabyMod profile found, and a folder chosen by hand if it is none of those.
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
        sources.push({ path: inst.path, label: `${inst.name}${version}`, glyph: 'folder', icon: inst.icon })
    }
    for(const profile of await ExternalMC.listLabyProfiles()){
        // Profiles are often named after their version already ("1.8.9 PvP").
        const version = profile.minecraftVersion != null && !profile.name.includes(profile.minecraftVersion) ? ` · ${profile.minecraftVersion}` : ''
        sources.push({ path: profile.path, label: `LabyMod · ${profile.name}${version}`, glyph: 'folder', icon: profile.icon })
    }
    if(externalSyncChoice.path && !sources.some(src => samePath(src.path, externalSyncChoice.path))){
        sources.push({ path: externalSyncChoice.path, label: path.basename(externalSyncChoice.path), glyph: 'folder' })
    }

    settingsSyncExternalOptions.innerHTML = ''
    // A search field once the list gets long: players with many Prism / MultiMC instances.
    const search = sources.length > 6 ? document.createElement('INPUT') : null
    if(search != null){
        search.type = 'search'
        search.className = 'settingsSelectSearch'
        search.placeholder = Lang.queryJS('settings.settingsSync.externalSearch')
        search.spellcheck = false
        // Clicks in the field must not reach the document handler that closes the list.
        search.addEventListener('click', e => e.stopPropagation())
        search.addEventListener('input', () => {
            const q = search.value.trim().toLowerCase()
            for(const row of settingsSyncExternalOptions.querySelectorAll(':scope > div')){
                const text = `${row.textContent} ${row.getAttribute('value')}`.toLowerCase()
                row.hidden = q !== '' && !text.includes(q)
            }
        })
        search.addEventListener('keydown', e => {
            if(e.key === 'Enter'){
                const first = settingsSyncExternalOptions.querySelector(':scope > div:not([hidden])')
                if(first != null){
                    first.click()
                }
            } else if(e.key === 'Escape'){
                closeSettingsSelect()
            }
        })
        settingsSyncExternalOptions.appendChild(search)
    }
    for(const src of sources){
        const d = document.createElement('DIV')
        // Instances show the icon the player gave them in their launcher, if it is a file.
        const iconSource = src.icon ? { url: require('url').pathToFileURL(src.icon).href } : {}
        d.innerHTML = `${settingsIconTile(src.glyph, iconSource)}<span>${escapeHtml(src.label)}</span>`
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
            if(search != null){
                search.value = ''
                search.dispatchEvent(new Event('input'))
            }
            refreshExternalSyncInfo()
            onExternalChoiceChanged()
        })
        settingsSyncExternalOptions.appendChild(d)
    }
    // Local files, so load them right away rather than as they scroll into view: the list is
    // hidden until opened, and the selected box copies its row.
    for(const tile of [...settingsSyncExternalSelected.querySelectorAll('.ws-icon[data-icon-url]'), ...settingsSyncExternalOptions.querySelectorAll('.ws-icon[data-icon-url]')]){
        loadSettingsIcon(tile)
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
 * Save the sync tables. The global switches are saved with the other cValue fields.
 */
function saveSettingsSyncValues(){
    saveExternalSyncValues()
    if(syncModel.ready){
        ConfigManager.setSyncExcludedCategories(syncModel.off)
        for(const row of syncModel.rows){
            if(!row.locked){
                ConfigManager.setSettingsSyncExcluded(row.id, !row.on)
                ConfigManager.setSyncServerCategories(row.id, row.apart)
            }
        }
        for(const [id, apart] of Object.entries(syncModel.externalApart)){
            ConfigManager.setSyncServerCategories(id, apart)
        }
    }
    for(const [name, mode] of Object.entries(syncPacks.modes)){
        ConfigManager.setPackMode(name, mode)
    }
}

const settingsSharePacks         = document.getElementById('settingsSharePacks')
const settingsSyncPacksContainer = document.getElementById('settingsSyncPacksContainer')
const settingsSyncPacksContent   = document.getElementById('settingsSyncPacksContent')
const syncPacksStory             = document.getElementById('syncPacksStory')

const PACK_MODES = ['compatible', 'everywhere', 'off']

/**
 * The packs table: the packs and the places they can go as last listed, the modes picked in
 * this settings session, and the square under the pointer as { pack, target }.
 */
let syncPacks = { ready: false, packs: [], targets: [], modes: {}, hover: null }

/** How each square of the packs table looks, by status. */
const PACK_SQUARES = {
    origin:   { attr: 'origin', glyph: '★', legend: 'legendOrigin' },
    linked:   { attr: 'shared', glyph: '', legend: 'legendShared' },
    pending:  { attr: 'shared pending', glyph: '', legend: 'legendPending' },
    excluded: { attr: 'excluded', glyph: '×', legend: 'legendExcluded' },
    conflict: { attr: 'conflict', glyph: '!', legend: 'legendConflict' },
    format:   { attr: 'nofit', glyph: '–', legend: 'legendFormat' },
    modeOff:  { attr: '', glyph: '', legend: 'legendNone' },
    intoOnly: { attr: '', glyph: '', legend: null },
    invalid:  { attr: '', glyph: '', legend: null },
    inactive: { attr: 'inactive', glyph: '', legend: 'legendInactive' }
}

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

const packModeOf = pack => syncPacks.modes[pack.name] || pack.mode

/** Whether a pack fits a place when shared in "compatible" mode, as packsync.isCompatible. */
function packFits(pack, target){
    if(pack.kind === 'shader'){
        return target.hasShaderLoader === true
    }
    return pack.formats != null && target.resourceFormat != null && target.resourceFormat >= pack.formats.min && target.resourceFormat <= pack.formats.max
}

/**
 * Where a pack stands in one place, after the next sync: with the modes picked in this session,
 * a linked copy that no longer fits or whose sharing is off goes away then.
 */
function packStatus(pack, target){
    if(pack.origin === target.id){
        return 'origin'
    }
    if((pack.conflicts || []).includes(target.id)){
        return 'conflict'
    }
    if((pack.excluded || []).includes(target.id)){
        return 'excluded'
    }
    if(!pack.valid){
        return 'invalid'
    }
    if(!target.takesPart || !settingsSharePacks.checked){
        return 'inactive'
    }
    if(target.external && !target.writeTo){
        return 'intoOnly'
    }
    const mode = packModeOf(pack)
    if(mode === 'off'){
        return 'modeOff'
    }
    if(mode === 'compatible' && !packFits(pack, target)){
        return 'format'
    }
    return pack.linked.includes(target.id) ? 'linked' : 'pending'
}

function packTargetName(target){
    return target.external ? externalRowName() : target.name
}

function packPlaceName(id){
    const target = syncPacks.targets.find(t => t.id === id)
    if(target != null){
        return packTargetName(target)
    }
    return typeof id === 'string' && id.startsWith('external-') ? Lang.queryJS('settings.settingsSync.colExternal') : String(id)
}

/**
 * List every resource pack and shader pack the launcher knows about against every place it can
 * go.
 *
 * @param {boolean} [keepModes] Keep the modes picked in this settings session.
 */
async function prepareSharedPacksList(keepModes = false){
    const modes = keepModes ? syncPacks.modes : {}
    const packs = await SettingsSync.listSharedPacks()
    let targets = []
    try {
        targets = await SettingsSync.packTargets(await DistroAPI.getDistribution(), externalSyncChoice)
    } catch(err) {
        LoggerUtil.getLogger('Settings').warn('Could not list the places packs go.', err)
    }
    syncPacks = { ready: true, packs, targets, modes, hover: null }
    document.getElementById('syncPacksLegend').innerHTML = Object.values(PACK_SQUARES).filter(s => s.legend != null)
        .filter((s, i, all) => all.findIndex(o => o.legend === s.legend) === i)
        .map(s => `<span><i class="syncSq" ${s.attr}>${s.glyph}</i>${escapeHtml(Lang.queryJS(`settings.settingsSync.${s.legend}`))}</span>`).join('')
    bindSyncPacksTable()
    renderSyncPacksTable()
    settingsSharePacks.onchange = () => {
        refreshSharedPacksListState()
        renderSyncPacksTable()
    }
    refreshSharedPacksListState()
    await refreshTrashedPacks()
}

/** The paired outside Minecraft changed: its column follows. */
async function refreshPackTargets(){
    if(!syncPacks.ready){
        return
    }
    syncPacks.targets = await SettingsSync.packTargets(await DistroAPI.getDistribution(), externalSyncChoice)
    renderSyncPacksTable()
}

function renderSyncPacksTable(){
    const { packs, targets } = syncPacks
    if(packs.length === 0){
        settingsSyncPacksContent.innerHTML = `<div id="settingsSyncPacksEmpty">${Lang.queryJS('settings.settingsSync.noPacks')}</div>`
        markSyncPacksHover()
        return
    }
    settingsSyncPacksContent.style.setProperty('--targets', targets.length)
    const head = targets.map(t => `<div class="syncPackCol" synctarget="${escapeHtml(t.id)}">
        ${t.external ? settingsIconTile('folder') : settingsIconTile('server', { url: t.icon })}
        <span title="${escapeHtml(packTargetName(t))}">${escapeHtml(packTargetName(t))}</span>
    </div>`).join('')
    const rows = packs.map((pack, i) => {
        const kind = Lang.queryJS(pack.kind === 'shader' ? 'settings.settingsSync.packKindShader' : 'settings.settingsSync.packKindResource')
        const info = [kind, describePackFormats(pack)].filter(s => s).join(' · ')
        const modes = PACK_MODES.map(mode => `<button class="settingsSyncPackMode" mode="${mode}" ${packModeOf(pack) === mode ? 'selected' : ''}>${Lang.queryJS(`settings.settingsSync.packMode${mode.charAt(0).toUpperCase()}${mode.slice(1)}`)}</button>`).join('')
        const cells = targets.map(t => {
            const st = packStatus(pack, t)
            const sq = PACK_SQUARES[st]
            const label = `${pack.name} · ${packTargetName(t)}`
            const tag = st === 'excluded' ? 'button' : 'i'
            return `<div class="syncCell" synctarget="${escapeHtml(t.id)}"><${tag} class="syncSq" ${sq.attr} aria-label="${escapeHtml(label)}">${sq.glyph}</${tag}></div>`
        }).join('')
        return `<div class="syncRow" syncpack="${i}">
            <div class="syncRowLabel">${settingsIconTile(pack.kind, pack.file != null ? { pack: pack.file } : {})}
                <div class="syncRowText"><span class="syncRowName" title="${escapeHtml(pack.name)}">${escapeHtml(pack.name)}</span><span class="syncRowSub">${escapeHtml(info)}</span>
                <div class="settingsSyncPackModes syncPackModes">${modes}</div></div>
            </div>
            ${cells}
        </div>`
    }).join('')
    settingsSyncPacksContent.innerHTML = `<div class="syncRow syncHead"><div class="syncRowLabel syncCorner">${escapeHtml(Lang.queryJS('settings.settingsSync.colPack'))}</div>${head}</div>${rows}`
    loadSettingsIcons(settingsSyncPacksContent)
    markSyncPacksHover()
}

function markSyncPacksHover(){
    for(const el of settingsSyncPacksContent.querySelectorAll('[hot]')){
        el.removeAttribute('hot')
    }
    const h = syncPacks.hover
    const pack = h != null ? syncPacks.packs[h.pack] : null
    const target = h != null ? syncPacks.targets.find(t => t.id === h.target) : null
    if(pack == null || target == null){
        setSyncStory(syncPacksStory, Lang.queryJS('settings.settingsSync.packStoryIdleTitle'), Lang.queryJS('settings.settingsSync.packStoryIdleBody'), false)
        return
    }
    const row = settingsSyncPacksContent.querySelector(`[syncpack="${h.pack}"]`)
    if(row != null){
        row.setAttribute('hot', '')
    }
    for(const el of settingsSyncPacksContent.querySelectorAll(`[synctarget="${CSS.escape(target.id)}"]`)){
        el.setAttribute('hot', '')
    }
    const st = packStatus(pack, target)
    const vars = { pack: pack.name, name: packTargetName(target), origin: packPlaceName(pack.origin), version: target.minecraftVersion || '?' }
    const key = st === 'format' && pack.kind === 'shader' ? 'NoLoader' : st.charAt(0).toUpperCase() + st.slice(1)
    setSyncStory(syncPacksStory, Lang.queryJS(`settings.settingsSync.packIs${key}`, vars), Lang.queryJS(`settings.settingsSync.packIs${key}Body`, vars), true)
}

function bindSyncPacksTable(){
    if(settingsSyncPacksContent.hasAttribute('bound')){
        return
    }
    settingsSyncPacksContent.setAttribute('bound', '')
    const at = target => {
        const row = target.closest('[syncpack]')
        const cell = target.closest('.syncCell[synctarget]')
        return row != null && cell != null ? { pack: Number(row.getAttribute('syncpack')), target: cell.getAttribute('synctarget') } : null
    }
    const hover = target => {
        const a = at(target)
        const same = a != null && syncPacks.hover != null && syncPacks.hover.pack === a.pack && syncPacks.hover.target === a.target
        if(!same){
            syncPacks.hover = a
            markSyncPacksHover()
        }
    }
    settingsSyncPacksContent.addEventListener('pointerover', e => hover(e.target))
    settingsSyncPacksContent.addEventListener('focusin', e => hover(e.target))
    settingsSyncPacksContent.addEventListener('pointerleave', () => {
        syncPacks.hover = null
        markSyncPacksHover()
    })
    settingsSyncPacksContent.addEventListener('click', async e => {
        const modeBtn = e.target.closest('[mode]')
        if(modeBtn != null){
            const pack = syncPacks.packs[Number(modeBtn.closest('[syncpack]').getAttribute('syncpack'))]
            syncPacks.modes[pack.name] = modeBtn.getAttribute('mode')
            renderSyncPacksTable()
            return
        }
        const sq = e.target.closest('button.syncSq[excluded]')
        const a = sq != null ? at(sq) : null
        if(a == null){
            return
        }
        const pack = syncPacks.packs[a.pack]
        sq.disabled = true
        try {
            await SettingsSync.resharePack(await DistroAPI.getDistribution(), pack.dir, pack.name)
            await prepareSharedPacksList(true)
        } catch(err) {
            LoggerUtil.getLogger('Settings').warn('Could not share the pack again.', err)
            sq.disabled = false
        }
    })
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
    closeSyncDrawer()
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
    closeSyncDrawer()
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
    unwatchModsTabFolders()
    // The restart prompt waits for the Play view, so the view change cannot reset the overlay.
    switchView(getCurrentView(), VIEWS.landing, 500, 500, () => {}, promptNativeFrameRestart)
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
    // The account's own pages have their own panel, so the Challenges tab keeps its page.
    const tab = path.startsWith('/account') ? 'account' : 'challenges'
    // The workspace saves on close and lands on the tab directly, not on the one settings came from.
    if(typeof Workspace !== 'undefined') return Workspace.close(tab, path)
    fullSettingsSave()
    switchView(getCurrentView(), VIEWS.landing, 500, 500, () => showTab(tab, path))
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
let CACHE_SETTINGS_MC_VERSION
let CACHE_DROPIN_MODS
// What the list shows, so a folder event that changes nothing doesn't re-render.
let CACHE_DROPIN_MODS_KEY = null

const dropinModsKey = mods => `${CACHE_SETTINGS_MODS_DIR}\n${mods.map(m => m.fullName).join('\n')}`

/**
 * Resolve any located drop-in mods for this server and
 * populate the results onto the UI.
 */
async function resolveDropinModsForUI(){
    const serv = (await DistroAPI.getDistribution()).getServerById(ConfigManager.getSelectedServer())
    CACHE_SETTINGS_MODS_DIR = path.join(ConfigManager.getInstanceDirectory(), serv.rawServer.id, 'mods')
    CACHE_SETTINGS_MC_VERSION = serv.rawServer.minecraftVersion
    renderDropinMods(DropinModUtil.scanForDropinMods(CACHE_SETTINGS_MODS_DIR, CACHE_SETTINGS_MC_VERSION))
}

function renderDropinMods(mods){
    CACHE_DROPIN_MODS = mods
    CACHE_DROPIN_MODS_KEY = dropinModsKey(mods)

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

// F5 still re-reads the Mods tab by hand; the folders are also watched live (watchModsTabFolders).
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
let CACHE_SHADERPACKS_KEY = null

const shaderpacksKey = packs => `${CACHE_SETTINGS_INSTANCE_DIR}\n${packs.map(p => p.fullName).join('\n')}`

/**
 * Load shaderpack information.
 */
async function resolveShaderpacksForUI(){
    const serv = (await DistroAPI.getDistribution()).getServerById(ConfigManager.getSelectedServer())
    CACHE_SETTINGS_INSTANCE_DIR = path.join(ConfigManager.getInstanceDirectory(), serv.rawServer.id)
    CACHE_SHADERPACKS = DropinModUtil.scanForShaderpacks(CACHE_SETTINGS_INSTANCE_DIR)
    CACHE_SELECTED_SHADERPACK = DropinModUtil.getEnabledShaderpack(CACHE_SETTINGS_INSTANCE_DIR)
    CACHE_SHADERPACKS_KEY = shaderpacksKey(CACHE_SHADERPACKS)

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

// Live folders: while settings is open, the Mods tab follows mods/ and shaderpacks/ on disk, so
// files added, removed or renamed outside the launcher show up without F5 or a reopen.

let modsTabWatch = null

function watchModsTabFolders(){
    const key = `${CACHE_SETTINGS_INSTANCE_DIR}\u0000${CACHE_SETTINGS_MC_VERSION}`
    if(modsTabWatch?.key === key) return
    modsTabWatch?.stop()
    modsTabWatch = { key, stop: ContentWatch.subscribe(CACHE_SETTINGS_INSTANCE_DIR, CACHE_SETTINGS_MC_VERSION, onModsTabFoldersChanged) }
}

function unwatchModsTabFolders(){
    modsTabWatch?.stop()
    modsTabWatch = null
}

async function onModsTabFoldersChanged(kinds){
    if(getCurrentView() !== VIEWS.settings){
        unwatchModsTabFolders()
        return
    }
    if(kinds.has('mod')) refreshDropinModsLive()
    if(kinds.has('shader')) refreshShaderpacksLive()
}

/** Re-list drop-in mods if the folder changed, keeping toggles not saved yet. */
function refreshDropinModsLive(){
    if(CACHE_SETTINGS_MODS_DIR == null) return
    const mods = DropinModUtil.scanForDropinMods(CACHE_SETTINGS_MODS_DIR, CACHE_SETTINGS_MC_VERSION)
    if(dropinModsKey(mods) === CACHE_DROPIN_MODS_KEY) return
    const unsaved = new Map()
    for(const m of CACHE_DROPIN_MODS ?? []){
        const el = document.getElementById(m.fullName)
        const on = el?.hasAttribute('enabled')
        if(el != null && on === m.disabled) unsaved.set(m.fullName, on)
    }
    renderDropinMods(mods)
    for(const [fullName, enabled] of unsaved){
        const el = document.getElementById(fullName)
        if(el == null) continue
        el.toggleAttribute('enabled', enabled)
        const box = el.querySelector('input[formod]')
        if(box) box.checked = enabled
    }
    bindDropinModsRemoveButton()
    bindModsToggleSwitch()
}

/** Re-list shader packs if the folder changed, keeping a choice not saved yet. */
function refreshShaderpacksLive(){
    if(CACHE_SETTINGS_INSTANCE_DIR == null) return
    const packs = DropinModUtil.scanForShaderpacks(CACHE_SETTINGS_INSTANCE_DIR)
    if(shaderpacksKey(packs) === CACHE_SHADERPACKS_KEY) return
    const chosen = document.querySelector('#settingsShadersOptions [selected]')?.getAttribute('value')
    const has = name => packs.some(p => p.fullName === name)
    CACHE_SHADERPACKS = packs
    CACHE_SHADERPACKS_KEY = shaderpacksKey(packs)
    CACHE_SELECTED_SHADERPACK = has(chosen) ? chosen : has(CACHE_SELECTED_SHADERPACK) ? CACHE_SELECTED_SHADERPACK : 'OFF'
    setShadersOptions(packs, CACHE_SELECTED_SHADERPACK)
}

// Back in the window: catch anything the OS didn't report (network drives can miss events).
window.addEventListener('focus', () => ContentWatch.poke())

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
    watchModsTabFolders()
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
        settingsMaxRAMLabel.textContent = formatRam(sMinV)
    }

    // Update label
    settingsMinRAMLabel.textContent = formatRam(sMinV)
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
        settingsMinRAMLabel.textContent = formatRam(sMaxV)
    }
    settingsMaxRAMLabel.textContent = formatRam(sMaxV)
}

/**
 * The RAM labels take a typed amount too, for whoever knows the number they want: Enter or leaving
 * the field sets it, Escape puts the old one back, the arrow keys move one slider step. Bounded
 * below by the slider (the release's own minimum) and above by the machine's memory rather than
 * the slider's end, which stays a recommendation; the bar's colour still warns.
 */
function bindRamLabel(label, range){
    label.contentEditable = 'plaintext-only'
    label.spellcheck = false
    label.setAttribute('role', 'textbox')
    label.setAttribute('aria-label', label === settingsMaxRAMLabel ? Lang.queryJS('settings.java.maxRamEdit') : Lang.queryJS('settings.java.minRamEdit'))
    label.title = Lang.queryJS('settings.java.ramEditHint')
    const shown = () => formatRam(Number(range.getAttribute('value')))
    const apply = (gb) => {
        const meta = calculateRangeSliderMeta(range)
        const top = Math.max(meta.max, Math.floor(os.totalmem() / 1073741824))
        const v = Math.min(Math.max(gb, meta.min), top)
        updateRangedSlider(range, v, ((v - meta.min) / meta.step) * meta.inc)
        label.textContent = shown()
    }
    label.addEventListener('focus', () => {
        label.textContent = shown().slice(0, -1)
        getSelection().selectAllChildren(label)
    })
    label.addEventListener('keydown', e => {
        e.stopPropagation()
        if(e.key === 'Enter'){ e.preventDefault(); label.blur() }
        else if(e.key === 'Escape'){ e.preventDefault(); label.textContent = shown(); label.blur() }
        else if(e.key === 'ArrowUp' || e.key === 'ArrowDown'){
            e.preventDefault()
            const step = Number(range.getAttribute('step')) || 0.5
            apply(Number(range.getAttribute('value')) + (e.key === 'ArrowUp' ? step : -step))
            label.textContent = shown().slice(0, -1)
            getSelection().selectAllChildren(label)
        }
    })
    label.addEventListener('blur', () => {
        const gb = parseRam(label.textContent)
        if(gb == null) label.textContent = shown()
        else apply(gb)
    })
}
bindRamLabel(settingsMaxRAMLabel, settingsMaxRAMRange)
bindRamLabel(settingsMinRAMLabel, settingsMinRAMRange)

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

const settingsUpdateProgress       = document.getElementById('settingsUpdateProgress')
const settingsUpdateProgressBar    = document.getElementById('settingsUpdateProgressBar')
const settingsUpdateProgressAmount = document.getElementById('settingsUpdateProgressAmount')
const settingsUpdateProgressSpeed  = document.getElementById('settingsUpdateProgressSpeed')

function formatUpdateBytes(bytes){
    return (bytes / 1048576).toFixed(1)
}

/**
 * Show how far the launcher update download is, or hide the bar.
 *
 * @param {Object|null} progress electron-updater's progress (percent, bytesPerSecond, transferred, total), null to hide.
 */
function settingsUpdateProgressStatus(progress){
    if(progress == null){
        settingsUpdateProgress.style.display = 'none'
        settingsUpdateProgressBar.style.width = '0'
        return
    }
    const percent = Math.max(0, Math.min(100, progress.percent || 0))
    settingsUpdateProgress.style.display = null
    settingsUpdateProgressBar.style.width = `${percent}%`
    settingsUpdateProgressAmount.textContent = progress.total
        ? `${Math.floor(percent)}%  ·  ${formatUpdateBytes(progress.transferred || 0)} / ${formatUpdateBytes(progress.total)} MB`
        : `${Math.floor(percent)}%`
    let speed = ''
    if(progress.bytesPerSecond > 0){
        speed = `${formatUpdateBytes(progress.bytesPerSecond)} MB/s`
        if(progress.total){
            const secs = Math.ceil((progress.total - (progress.transferred || 0)) / progress.bytesPerSecond)
            const left = secs >= 60 ? `${Math.floor(secs / 60)}m ${secs % 60}s` : `${secs}s`
            speed += `  ·  ${Lang.queryJS('settings.updates.timeLeft', { time: left })}`
        }
    }
    settingsUpdateProgressSpeed.textContent = speed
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
