/**
 * Tells when a starting game is far enough along to drop the "Launching" state.
 *
 * Helios matched one regex, anchored to the whole chunk, against a few Forge and Fabric lines. A
 * chunk usually holds several lines, vanilla and Quilt print none of those, and a loader that
 * reworded its line kept the Play button on "Launching" until the game closed. This matches line by
 * line against lines every loader prints, and falls back to "it has been talking for a while" so
 * the state can never get stuck.
 *
 * No Electron dependencies.
 *
 * @module launch/startdetect
 */

/** Lines that mean the game itself is starting (not just the JVM). */
const UP_PATTERNS = [
    /MinecraftForge .+ Initialized/,
    /ModLauncher .+ starting: /,
    /Loading Minecraft .+ with (?:Fabric|Quilt) Loader/,
    /NeoForge mod loading/i,
    /Backend library: LWJGL version/,
    /LWJGL Version: /,
    /OpenAL initialized/,
    /Sound engine started/,
    /Created: \d+x\d+x\d+ minecraft:textures/,
    /Reloading ResourceManager: /
]

function isUpLine(line){
    return UP_PATTERNS.some(re => re.test(line))
}

/**
 * @param {object} opts
 * @param {function(): void} opts.onUp Called once.
 * @param {number} [opts.minLinger=5000] The "Launching" state shows at least this long, so a fast
 *   start does not flash.
 * @param {number} [opts.fallbackMs=45000] After the first output, "up" anyway after this long.
 * @param {function(): number} [opts.now]
 * @param {function} [opts.setTimer] For tests.
 * @param {function} [opts.clearTimer]
 */
function createStartDetector({ onUp, minLinger = 5000, fallbackMs = 45000, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }){
    const started = now()
    let done = false
    let pending = null
    let fallback = null
    const partial = { out: '', err: '' }

    function fire(){
        if(done) return
        done = true
        clearTimer(pending)
        clearTimer(fallback)
        onUp()
    }

    function up(){
        if(done || pending != null) return
        const wait = minLinger - (now() - started)
        if(wait > 0) pending = setTimer(fire, wait)
        else fire()
    }

    /** Feed output. @param {'out'|'err'} stream */
    function feed(chunk, stream = 'out'){
        if(done) return
        if(fallback == null) fallback = setTimer(up, fallbackMs)
        const text = partial[stream] + String(chunk)
        const lines = text.split(/\r?\n/)
        partial[stream] = lines.pop()
        if(lines.some(isUpLine) || isUpLine(partial[stream])) up()
    }

    function stop(){
        done = true
        clearTimer(pending)
        clearTimer(fallback)
    }

    return { feed, stop, get done(){ return done } }
}

module.exports = { createStartDetector, isUpLine, UP_PATTERNS }
