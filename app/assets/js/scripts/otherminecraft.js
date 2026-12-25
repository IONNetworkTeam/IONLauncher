/**
 * Script for otherminecraft.ejs: the onboarding step after the ION account, where the player can
 * pair settings sync with the Minecraft they already play (externalmc.js), the same choice as
 * Settings → Minecraft → "Your Other Minecraft".
 *
 * Only installs that were actually played are listed, most recent first and picked. The step is
 * skipped when there are none, or when a pairing is already set.
 */
/* global ConfigManager, DistroAPI, Lang, LoggerUtil, SettingsSync, VIEWS, switchView */
const OtherMinecraft = (() => {
    const ExternalMC = require('./assets/js/externalmc')
    const { pathToFileURL } = require('url')
    const { dialog, getCurrentWindow } = require('@electron/remote')

    /** Sources shown before "Show more". */
    const SHOWN = 3
    const ICONS = {
        vanilla: '<svg viewBox="0 0 24 24"><path d="M12 2.5l8.5 4.8-8.5 4.8-8.5-4.8z" fill="#7cc451"/><path d="M3.5 7.3l8.5 4.8v9.4l-8.5-4.8z" fill="#8b5a33"/><path d="M20.5 7.3l-8.5 4.8v9.4l8.5-4.8z" fill="#6b4426"/><path d="M3.5 7.3l8.5 4.8v2.6l-8.5-4.8z" fill="#5fa83c"/><path d="M20.5 7.3l-8.5 4.8v2.6l8.5-4.8z" fill="#4b8a2e"/></svg>',
        mmc: '<svg viewBox="0 0 24 24" fill="none" stroke-linejoin="round" stroke-width="1.7"><path d="M12 3.5l8.5 15h-17z" stroke="rgba(255,255,255,.85)"/><path d="M12 3.5v15" stroke="#5EDEF2"/><path d="M12 11l8.5 7.5" stroke="#976AE6"/><path d="M12 11l-8.5 7.5" stroke="#669DF1"/></svg>',
        laby: '<svg viewBox="0 0 24 24" fill="none" stroke-linejoin="round" stroke-linecap="round" stroke-width="1.7"><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z" stroke="rgba(255,255,255,.85)"/><path d="M10 8.5v7h4.5" stroke="#5EDEF2"/></svg>',
        folder: '<svg viewBox="0 0 24 24" fill="none" stroke="rgba(255,255,255,.8)" stroke-width="1.7" stroke-linejoin="round"><path d="M3.5 6.5a1.5 1.5 0 0 1 1.5-1.5h4.2l2 2.2H19a1.5 1.5 0 0 1 1.5 1.5v8.8A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5z"/></svg>'
    }

    const $ = id => document.getElementById(id)
    const list = $('otherMinecraftSources')
    const more = $('otherMinecraftMore')
    const bridge = $('otherMinecraftBridge')
    const directions = $('otherMinecraftDirections')
    const t = (key, values) => Lang.queryJS(`otherMinecraft.${key}`, values)
    const logger = LoggerUtil.getLogger('OtherMinecraft')

    let scanning = null
    let sources = []
    let picked = null
    let direction = ExternalMC.DEFAULT_DIRECTION
    let expanded = false

    /** Look for installs once, as early as the sign-in starts, so the step is known by its end. */
    function scan(){
        if(scanning == null){
            scanning = ExternalMC.findSources()
                .then(found => { sources = found })
                .catch(err => logger.warn('Could not look for other Minecraft installs.', err))
        }
        return scanning
    }

    /**
     * Where onboarding goes after the ION account: this step when it has something to offer.
     *
     * @param {string} next The view to go to otherwise.
     */
    function after(next){
        return sources.length > 0 && !ConfigManager.getExternalSync().path ? VIEWS.otherMinecraft : next
    }

    // An instance shows its own icon from its launcher when it has one the player added. A folder
    // picked by hand is shown as the folder it is; a found .minecraft as the official launcher.
    function iconOf(source){
        if(source.icon){
            const src = pathToFileURL(source.icon).href.replace(/"/g, '%22')
            return `<img class="om-instance-icon" src="${src}" alt="" draggable="false">`
        }
        return source.picked && source.kind === 'vanilla' ? ICONS.folder : ICONS[source.kind]
    }

    /**
     * Keep small pixel-art icons crisp when scaled up, and fall back to the launcher's mark when
     * an icon file cannot be read.
     */
    function settleIcons(container, source){
        for(const img of container.querySelectorAll('img.om-instance-icon')){
            img.onload = () => {
                if(img.naturalWidth < img.clientWidth * window.devicePixelRatio) img.classList.add('om-instance-icon-pixel')
            }
            img.onerror = () => {
                source.icon = null
                img.outerHTML = iconOf(source)
            }
        }
    }
    const title = source => source.kind === 'vanilla' && !source.picked ? t('vanilla') : source.name

    /**
     * "1.20.1 · 3 resource packs · 1 shader pack" with only what is there. The launcher is only
     * named when instances of both Prism Launcher and MultiMC are listed (the icon tells the rest),
     * and for LabyMod, whose profiles are often just called "Default".
     */
    function details(source){
        const parts = []
        const mmcLaunchers = new Set(sources.filter(s => s.kind === 'mmc').map(s => s.launcher).filter(Boolean))
        if(source.kind === 'laby' || (source.launcher != null && mmcLaunchers.size > 1)) parts.push(source.launcher)
        if(source.minecraftVersion != null) parts.push(source.minecraftVersion)
        if(source.resourcePacks > 0) parts.push(t(source.resourcePacks === 1 ? 'resourcePack' : 'resourcePacks', { count: source.resourcePacks }))
        if(source.shaderPacks > 0) parts.push(t(source.shaderPacks === 1 ? 'shaderPack' : 'shaderPacks', { count: source.shaderPacks }))
        if(source.resourcePacks === 0 && source.shaderPacks === 0) parts.push(t(source.lastPlayed > 0 ? 'settingsOnly' : 'nothingYet'))
        return parts.join(' · ')
    }

    function card(source, i){
        const el = document.createElement('button')
        el.type = 'button'
        el.className = 'om-source'
        el.setAttribute('role', 'radio')
        el.style.setProperty('--i', i)
        el.innerHTML = `<span class="ob-option-icon">${iconOf(source)}</span>
            <span class="ob-option-text"><span class="om-source-name"><span class="ob-option-name"></span></span><span class="ob-option-sub"></span></span>
            <span class="om-radio" aria-hidden="true"></span>`
        el.querySelector('.ob-option-name').textContent = title(source)
        el.querySelector('.ob-option-sub').textContent = details(source)
        if(i === 0 && sources.length > 1 && !source.picked){
            const chip = document.createElement('span')
            chip.className = 'om-chip'
            chip.textContent = t('lastPlayed')
            el.querySelector('.om-source-name').appendChild(chip)
        }
        settleIcons(el, source)
        el.title = source.gameDir
        el.onclick = () => pick(source)
        source.el = el
        return el
    }

    function render(){
        list.replaceChildren(...sources.slice(0, expanded ? sources.length : SHOWN).map(card))
        const hidden = sources.length - SHOWN
        more.hidden = expanded || hidden <= 0
        more.textContent = t(hidden === 1 ? 'showOneMore' : 'showMore', { count: hidden })
        $('otherMinecraftLede').textContent = t(sources.length === 1 ? 'ledeOne' : 'ledeMany', { count: sources.length })
        pick(picked ?? sources[0])
    }

    function pick(source){
        picked = source
        for(const s of sources){
            s.el?.setAttribute('aria-checked', String(s === source))
        }
        $('otherMinecraftBridgeSource').innerHTML = iconOf(source)
        settleIcons($('otherMinecraftBridgeSource'), source)
        // Restart the flow so the new source visibly starts sending.
        bridge.classList.remove('is-paired')
        void bridge.offsetWidth
        bridge.classList.add('is-paired')
    }

    function setDirection(value){
        direction = ExternalMC.normalizeDirection(value)
        const buttons = [...directions.querySelectorAll('[data-direction]')]
        buttons.forEach((btn, i) => {
            const on = btn.dataset.direction === direction
            btn.setAttribute('aria-checked', String(on))
            if(on) directions.style.setProperty('--at', i)
        })
        bridge.dataset.direction = direction
        const key = direction.charAt(0).toUpperCase() + direction.slice(1)
        $('otherMinecraftDirectionText').textContent = t(`direction${key}`)
    }

    /** Called by onboarding.js when the step shows. */
    function show(){
        expanded = false
        picked = null
        setDirection(ExternalMC.DEFAULT_DIRECTION)
        render()
    }

    function leave(){
        switchView(VIEWS.otherMinecraft, VIEWS.landing, 500, 500)
    }

    $('otherMinecraftSubmit').onclick = () => {
        ConfigManager.setExternalSync({ path: picked.path, direction })
        ConfigManager.save()
        // Bring the packs and settings over now instead of at the next start.
        DistroAPI.getDistribution()
            .then(distro => SettingsSync.reconcileAll(distro))
            .catch(err => logger.warn('Could not sync with the paired Minecraft.', err))
        leave()
    }
    $('otherMinecraftSkip').onclick = leave
    more.onclick = () => {
        expanded = true
        render()
    }
    $('otherMinecraftBrowse').onclick = async () => {
        const res = await dialog.showOpenDialog(getCurrentWindow(), {
            title: Lang.queryJS('settings.settingsSync.externalChooseTitle'),
            defaultPath: picked?.path,
            properties: ['openDirectory', 'showHiddenFiles']
        })
        if(res.canceled || res.filePaths.length === 0) return
        const folder = await ExternalMC.describeFolder(res.filePaths[0])
        const known = sources.find(s => s.path === folder.path)
            // LabyMod profiles share .minecraft, so its folder alone does not mean one of them.
            ?? sources.find(s => s.kind !== 'laby' && s.gameDir === folder.gameDir)
        if(known != null){
            picked = known
        } else {
            folder.picked = true
            sources.unshift(folder)
            picked = folder
        }
        if(sources.indexOf(picked) >= SHOWN) expanded = true
        render()
    }
    directions.querySelectorAll('[data-direction]').forEach(btn => {
        btn.onclick = () => setDirection(btn.dataset.direction)
    })

    return { scan, after, show }
})()
