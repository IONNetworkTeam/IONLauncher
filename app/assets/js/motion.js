/**
 * No animations (Settings → Launcher → Accessibility, settings.launcher.reduceMotion).
 *
 * The switch is the `ion-no-motion` class on <html>, which motion.css turns into "every animation
 * and transition ends at once". Pages render with it already set (the main process puts
 * `reduceMotion` in the ejs data), and settings.js changes it live through the main process, which
 * sends `app:reduceMotion` to every open window.
 *
 * reduced() also counts the system's own reduced-motion setting, for code that animates in script.
 */
/* global document, window */
const { ipcRenderer } = require('electron')

const CLASS = 'ion-no-motion'
const SYSTEM = '(prefers-reduced-motion: reduce)'

let jquery = null

/** Turn the page's animations off or back on. */
function apply(on){
    document.documentElement.classList.toggle(CLASS, !!on)
    // jQuery's fadeIn/fadeOut/animate run in script, out of reach of the stylesheet.
    if(jquery) jquery.fx.off = !!on
}

/**
 * Follow the setting in this window.
 *
 * @param {object} [$] The window's jQuery, if it has one.
 */
function init($){
    jquery = $ || null
    apply(document.documentElement.classList.contains(CLASS))
    ipcRenderer.on('app:reduceMotion', (_e, on) => apply(on))
}

/** Change the setting for every window (settings.js, after saving it). */
function set(on){
    apply(on)
    ipcRenderer.send('app:reduceMotion', !!on)
}

/** Whether animations should be skipped: the launcher's switch or the system's setting. */
function reduced(){
    return document.documentElement.classList.contains(CLASS) || window.matchMedia(SYSTEM).matches
}

module.exports = { init, set, reduced, CLASS }
