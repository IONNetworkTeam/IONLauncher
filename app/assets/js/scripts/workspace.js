/**
 * Settings as a workspace of its own: entering it folds the release slices into a band on the
 * left (which then picks the release being configured) and slides the settings in beside it;
 * leaving unfolds them. uibinder.js's switchView hands every transition into or out of
 * VIEWS.settings to Workspace.transition, so the login flows that return to settings keep working.
 */
/* global $, VIEWS, Slices, TitleBar, prepareSettings, settingsNavItemListener, switchView, getCurrentView, ConfigManager, showTab, currentTab */
const Workspace = (() => {
    const ws = document.getElementById('settingsContainer')
    const landing = document.getElementById('landingContainer')
    const nav = document.getElementById('settingsNavItemsContent')
    const OPEN_MS = 900

    // Settings opened from a web tab (Stats, News...) brings the Play view forward, since its
    // band is the modpack switcher; leaving settings returns to that tab. { tab, path }.
    let returnTo = null

    // The blurred wallpaper of the release being configured, behind the settings.
    const ground = document.createElement('img')
    ground.className = 'ws-ground'
    ground.alt = ''
    ws.prepend(ground)

    // The underline that springs between section tabs.
    const line = document.createElement('span')
    line.className = 'ws-tabline'
    nav.appendChild(line)

    function placeLine(){
        const sel = nav.querySelector('.settingsNavItem[selected]')
        if(!sel) return
        line.style.left = `${sel.offsetLeft + 12}px`
        line.style.width = `${sel.offsetWidth - 24}px`
    }
    new MutationObserver(placeLine).observe(nav, { subtree: true, attributes: true, attributeFilter: ['selected'] })
    window.addEventListener('resize', placeLine)

    function refreshGround(){
        const id = ConfigManager.getSelectedServer()
        if(!id || typeof Slices === 'undefined') return
        ground.src = Slices.coverFor(id)
        // The release the per-release tabs (Java, Mods) apply to.
        const name = Slices.byId(id)?.name ?? ''
        document.querySelectorAll('#settingsContainer .ws-applies-name').forEach(el => { el.textContent = name })
    }

    function setGear(on){
        document.getElementById('settingsMediaButton').setAttribute('aria-pressed', String(on))
    }

    function fold(){
        if(currentTab !== 'home') showTab('home')
        Slices.setMode('settings')
        TitleBar.setCurrent(null)
        setGear(true)
        refreshGround()
        ws.style.display = 'block'
        // Commit the closed state before opening, or the slide-in has nothing to start from.
        void ws.offsetWidth
        requestAnimationFrame(() => {
            ws.classList.add('is-open')
            placeLine()
        })
    }

    function unfold(){
        ws.classList.remove('is-open')
        Slices.setMode('play')
        setGear(false)
        const back = returnTo ?? { tab: 'home' }
        returnTo = null
        if(back.tab === 'home') TitleBar.setCurrent('home')
        else showTab(back.tab, back.path)
        setTimeout(() => { if(!ws.classList.contains('is-open')) ws.style.display = 'none' }, 500)
    }

    /** Called by switchView for any transition that involves VIEWS.settings. */
    function transition(current, next, currentFadeTime, nextFadeTime, onCurrentFade, onNextFade){
        const run = async (fn) => { if(fn) await fn() }
        if(next === VIEWS.settings){
            // A fresh open; a login that returns to settings keeps the tab recorded before it.
            if(current === VIEWS.landing) returnTo = { tab: currentTab }
            if(current === VIEWS.landing || current === VIEWS.settings){
                fold()
                run(onCurrentFade).then(() => setTimeout(() => run(onNextFade), OPEN_MS))
                return
            }
            // From another view (a login that returns to settings): the Play view comes back folded.
            $(current).fadeOut(currentFadeTime, async () => {
                await run(onCurrentFade)
                $(landing).fadeIn(nextFadeTime)
                fold()
                setTimeout(() => run(onNextFade), OPEN_MS)
            })
            return
        }
        // Leaving settings.
        if(next === VIEWS.landing){
            unfold()
            run(onCurrentFade).then(() => setTimeout(() => run(onNextFade), 500))
            return
        }
        // To another view (login): both settings and the Play view fade out.
        ws.classList.remove('is-open')
        // One callback for both elements: jQuery calls a fadeOut callback once per element, and a
        // login flow's onCurrentFade must run exactly once (it opens the Microsoft window).
        $(`${VIEWS.landing}, ${VIEWS.settings}`).fadeOut(currentFadeTime).promise().done(async () => {
            Slices.setMode('play')
            setGear(false)
            await run(onCurrentFade)
            $(next).fadeIn(nextFadeTime, () => run(onNextFade))
        })
    }

    /** Open settings, optionally on a tab (a nav item's id). */
    async function open(navId){
        if(getCurrentView() !== VIEWS.settings){
            await prepareSettings()
            switchView(getCurrentView(), VIEWS.settings)
        }
        if(navId) settingsNavItemListener(document.getElementById(navId), false)
    }

    /**
     * Save and leave settings: to the tab settings was opened from, or to `tab` when given.
     * Resolves when the slices have unfolded.
     */
    function close(tab, path){
        if(getCurrentView() !== VIEWS.settings) return Promise.resolve()
        if(tab) returnTo = { tab, path }
        document.getElementById('settingsNavDone').click()
        return new Promise(resolve => setTimeout(resolve, 500))
    }

    document.addEventListener('keydown', e => {
        if(e.key === 'Escape' && getCurrentView() === VIEWS.settings && !$('#overlayContainer').is(':visible')) close()
    })

    return { open, close, transition, refreshGround }
})()
