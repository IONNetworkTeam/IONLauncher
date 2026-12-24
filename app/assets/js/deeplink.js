/**
 * `ionlauncher://` links: the website's "Open in game" for a player whose game is not running
 * (docs/deep-links.md).
 *
 * A link is a doorbell, not a key. It carries no ticket and grants nothing: by the time the
 * website shows it, IONNexus has already checked the signed-in website user may open the world
 * and left an "open this world on arrival" note for their Minecraft account, which the lobby
 * reads and deletes on login. All the launcher does is start the network release with the right
 * account. A link anyone else made can, at worst, start the game.
 *
 *   ionlauncher://build/open?map=<uuid>&player=<uuid>
 *
 * `map` is shown, `player` picks the account; both must be uuids or the link is ignored. Pure,
 * for the tests.
 *
 * @module deeplink
 */

const PROTOCOL = 'ionlauncher'
/** A link is short; anything longer than this is not one of ours. */
const MAX_LENGTH = 300
const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i

/**
 * A uuid in its dashed lower-case form, or null.
 *
 * @param {unknown} value The raw value.
 * @returns {string|null} The uuid.
 */
function cleanUuid(value){
    if(typeof value !== 'string' || !UUID.test(value)) return null
    const hex = value.replace(/-/g, '').toLowerCase()
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * What a link asks for, or null for anything that is not a link the launcher knows.
 *
 * @param {unknown} raw The link.
 * @returns {{ action: 'build-open', mapId: string, player: string|null }|null} The request.
 */
function parseLink(raw){
    if(typeof raw !== 'string' || raw.length > MAX_LENGTH) return null
    let url
    try {
        url = new URL(raw)
    } catch {
        return null
    }
    if(url.protocol !== `${PROTOCOL}:`) return null
    // `ionlauncher://build/open`: host "build", path "/open" (a trailing slash is forgiven).
    const route = `${url.hostname}${url.pathname}`.replace(/\/+$/, '').toLowerCase()
    if(route !== 'build/open') return null
    const mapId = cleanUuid(url.searchParams.get('map'))
    if(!mapId) return null
    const rawPlayer = url.searchParams.get('player')
    const player = rawPlayer == null || rawPlayer === '' ? null : cleanUuid(rawPlayer)
    if(rawPlayer && !player) return null
    return { action: 'build-open', mapId, player }
}

/**
 * The link in a command line: Windows and Linux start the launcher (or hand a running one) the
 * link as an argument.
 *
 * @param {string[]} argv The arguments.
 * @returns {string|null} The first argument that is one of our links.
 */
function linkFromArgv(argv){
    if(!Array.isArray(argv)) return null
    return argv.find(a => typeof a === 'string' && a.toLowerCase().startsWith(`${PROTOCOL}://`)) ?? null
}

/**
 * Whether the selected account is the one the world was opened for. No `player` in the link means
 * any account will do (the lobby simply finds no note for a different one).
 *
 * @param {{ player: string|null }} request The parsed link.
 * @param {string|null|undefined} selectedUuid The selected account's uuid, dashed or not.
 * @returns {boolean} Whether to launch with it.
 */
function accountMatches(request, selectedUuid){
    if(!request.player) return true
    return cleanUuid(selectedUuid ?? '') === request.player
}

module.exports = { PROTOCOL, MAX_LENGTH, parseLink, linkFromArgv, accountMatches, cleanUuid }
