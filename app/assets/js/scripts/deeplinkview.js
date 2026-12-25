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
/* global ConfigManager, GameState, Slices, Lang, LoggerUtil, ipcRenderer, getCurrentView, VIEWS, setSelectedAccount, startNetworkRelease, showNote */
const DeepLinkView = (() => {
    const DeepLink = require('./assets/js/deeplink')
    const logger = LoggerUtil.getLogger('DeepLink')
    /** How long a link waits for the Play view (sign-in, onboarding, the release list) to be ready. */
    const READY_WAIT_MS = 120000
    const READY_POLL_MS = 500
    const t = (key, vars) => Lang.queryJS(`deepLink.${key}`, vars)

    const note = (text, good = true) => showNote(text, good)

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
        // The start is the shell's (shell.js), the same one the website's play() gets.
        const outcome = await startNetworkRelease()
        if(outcome === 'started') note(t('starting'))
        else note(t(outcome === 'running' ? 'gameRunning' : 'failed'), false)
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
