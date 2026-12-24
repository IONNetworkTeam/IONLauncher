/**
 * The Play view's half of ionlauncher:// links (deeplink.js, docs/deep-links.md): the website's
 * "Open in game" for a world, pressed while the game was not running.
 *
 * IONNexus already left the "open this world on arrival" note for the player's Minecraft account,
 * so this only has to start the network release with that account, the way a Join from the
 * friends list does: pick the release, press Play. It never launches over a running game, and
 * never with an account the world was not opened for: it switches to that account when the
 * launcher has it, and otherwise says which account to add.
 */
/* global ConfigManager, GameState, Slices, Lang, LoggerUtil, ipcRenderer, getCurrentView, VIEWS, setSelectedAccount, escapeHtml */
const DeepLinkView = (() => {
    const DeepLink = require('./assets/js/deeplink')
    const logger = LoggerUtil.getLogger('DeepLink')
    /** How long a link waits for the Play view (sign-in, onboarding, the release list) to be ready. */
    const READY_WAIT_MS = 120000
    const READY_POLL_MS = 500
    /** The same pause the friends list's Join leaves between picking a release and pressing Play. */
    const PLAY_DELAY_MS = 900

    const t = (key, vars) => Lang.queryJS(`deepLink.${key}`, vars)

    function note(text, good = true){
        const el = document.createElement('div')
        el.className = `ion-rise pointer-events-auto flex max-w-sm items-center gap-3 rounded-lg border px-4 py-3 text-left text-sm text-white shadow-[0_18px_40px_-14px_rgba(0,0,0,0.75)] ${good ? 'border-white/10 bg-ionGray' : 'border-red-400/40 bg-ionGray'}`
        el.setAttribute('role', 'status')
        el.innerHTML = `<span>${escapeHtml(text)}</span>`
        document.getElementById('ionToasts')?.appendChild(el)
        setTimeout(() => el.remove(), 10000)
    }

    const netRelease = () => (typeof Slices !== 'undefined' ? Slices.releases() : []).find(r => r.net) ?? null
    const ready = () => getCurrentView() === VIEWS.landing && netRelease() != null && ConfigManager.getSelectedAccount() != null

    /** The launcher's account with this uuid, or null. */
    function accountKey(uuid){
        for(const key of Object.keys(ConfigManager.getAuthAccounts() ?? {})){
            if(DeepLink.cleanUuid(key) === uuid) return key
        }
        return null
    }

    async function carryOut(request){
        if(!GameState.canSwitch()){
            // A running game on the network was moved by the website already; any other has to close first.
            return note(t('gameRunning'), false)
        }
        if(!DeepLink.accountMatches(request, ConfigManager.getSelectedAccount()?.uuid)){
            const key = accountKey(request.player)
            if(!key) return note(t('otherAccount'), false)
            setSelectedAccount(key)
        }
        const release = netRelease()
        if(!release) return note(t('failed'), false)
        note(t('starting'))
        await Slices.libraryPick(release.id)
        setTimeout(() => {
            if(GameState.canSwitch() && ConfigManager.getSelectedServer() === release.id) document.getElementById('launch_button').click()
        }, PLAY_DELAY_MS)
    }

    let waiting = false
    async function take(){
        if(waiting) return
        waiting = true
        try {
            const since = Date.now()
            while(!ready()){
                if(Date.now() - since > READY_WAIT_MS) return
                await new Promise(resolve => setTimeout(resolve, READY_POLL_MS))
            }
            const request = await ipcRenderer.invoke('deeplink:take')
            if(request?.action === 'build-open') await carryOut(request)
        } catch(err) {
            logger.warn('Could not follow the link.', err)
        } finally {
            waiting = false
        }
    }

    ipcRenderer.on('deeplink:arrived', () => take())
    take()
    return { take }
})()
