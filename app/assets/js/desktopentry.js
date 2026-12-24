/**
 * The launcher's desktop entry on Linux.
 *
 * Plasma and GNOME link a window to its application through the window's app id (Wayland) or
 * WM_CLASS (X11), which Electron takes from `desktopName` in package.json. Chromium sends no
 * window icon over Wayland, so a window whose id has no installed .desktop file gets the generic
 * Wayland icon, cannot be pinned, and its download progress (setProgressBar) and badge count are
 * dropped, because both are sent for a .desktop file.
 *
 * The AppImage installs nothing by itself, so the launcher writes the entry and icon into the
 * user's data directory on every start, before its window opens. The entry carries TryExec, so
 * the menu hides it once the AppImage file is deleted.
 *
 * A development run (`npm start`) gets an id of its own (DEV_ID) and a hidden entry, so its
 * windows have the launcher's icon without being mistaken for, or listed next to, an installed
 * launcher.
 */

const fs = require('fs')
const os = require('os')
const path = require('path')

/** The app id: desktopName in package.json without its suffix. */
const APP_ID = 'de.ion_network.Launcher'
/** The app id of a development run, set by index.js with app.setDesktopName. */
const DEV_ID = `${APP_ID}.Dev`
/** Marks an entry this module wrote; one without it was installed by the user or a tool. */
const MARKER = 'X-ION-Launcher-Managed'
const ICON_SIZE = 256
/** The website's "Open in game" links (deeplink.js PROTOCOL). */
const SCHEME = 'ionlauncher'

/**
 * Escape a value for a desktop entry's string fields (the spec's \s \n \t \r \\).
 *
 * @param {string} value The raw value.
 * @returns {string} The escaped value.
 */
function escapeValue(value){
    return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\t/g, '\\t').replace(/\r/g, '\\r')
}

/**
 * Quote one argument of an Exec line: in double quotes, with " ` $ \ escaped, then escaped once
 * more as a string value (the spec's two levels).
 *
 * @param {string} arg The argument.
 * @returns {string} The Exec argument.
 */
function execArg(arg){
    return escapeValue(`"${arg.replace(/(["`$\\])/g, '\\$1')}"`)
}

/**
 * What to install for this run, or null when nothing is: the AppImage's entry, or a development
 * run's hidden one.
 *
 * @param {object} opts
 * @param {string} opts.platform process.platform.
 * @param {object} opts.env The environment; APPIMAGE is the AppImage's path, set by its runtime.
 * @param {boolean} opts.isPackaged app.isPackaged.
 * @param {string} opts.execPath process.execPath (the electron binary in development).
 * @param {string} opts.appPath app.getAppPath() (the repository in development).
 * @returns {{ id: string, exec: string[], tryExec: string, hidden: boolean, dev: boolean }|null} The target.
 */
function entryTarget({ platform, env, isPackaged, execPath, appPath }){
    if(platform !== 'linux') return null
    if(env.APPIMAGE && path.isAbsolute(env.APPIMAGE)){
        return { id: APP_ID, exec: [env.APPIMAGE], tryExec: env.APPIMAGE, hidden: false, dev: false }
    }
    if(!isPackaged && execPath && appPath){
        return { id: DEV_ID, exec: [execPath, appPath], tryExec: execPath, hidden: true, dev: true }
    }
    // A packaged build that is not an AppImage (a distribution package) brings its own entry.
    return null
}

/**
 * The text of a desktop entry.
 *
 * @param {object} opts
 * @param {string} opts.id The app id, also the window class.
 * @param {string[]} opts.exec The command and its arguments.
 * @param {string} opts.tryExec The executable whose absence hides the entry.
 * @param {string} opts.icon The icon: a theme name or an absolute path.
 * @param {string} opts.name The entry's name.
 * @param {string} opts.comment The entry's comment.
 * @param {boolean} [opts.hidden] Leave it out of menus (NoDisplay); it still names the windows.
 * @returns {string} The .desktop file.
 */
function buildEntry({ id, exec, tryExec, icon, name, comment, hidden = false }){
    return [
        '[Desktop Entry]',
        'Type=Application',
        `Name=${escapeValue(name)}`,
        `Comment=${escapeValue(comment)}`,
        // %u: the desktop hands an ionlauncher:// link to the launcher as its last argument (deeplink.js).
        `Exec=${exec.map(execArg).join(' ')} %u`,
        `TryExec=${escapeValue(tryExec)}`,
        `Icon=${escapeValue(icon)}`,
        'Terminal=false',
        'Categories=Game;',
        'Keywords=minecraft;modpack;launcher;',
        `MimeType=x-scheme-handler/${SCHEME};`,
        `StartupWMClass=${id}`,
        ...(hidden ? ['NoDisplay=true'] : []),
        `${MARKER}=true`,
        ''
    ].join('\n')
}

/**
 * The data directory ($XDG_DATA_HOME, ~/.local/share by default).
 *
 * @param {object} env The environment.
 * @param {string} home The home directory.
 * @returns {string} The data directory.
 */
function dataHome(env, home){
    return env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : path.join(home, '.local', 'share')
}

/**
 * Whether another entry in the directory already starts this AppImage (AppImageLauncher, Gear
 * Lever or a hand-made one). Writing ours too would list the launcher twice in the menu.
 *
 * @param {string} dir The applications directory.
 * @param {string} ownFile Our entry's file name.
 * @param {string} appImage The AppImage's path.
 * @returns {string|null} The other entry's file name, or null.
 */
function otherEntryFor(dir, ownFile, appImage){
    let names
    try {
        names = fs.readdirSync(dir)
    } catch {
        return null
    }
    for(const name of names){
        if(!name.endsWith('.desktop') || name === ownFile) continue
        try {
            const exec = fs.readFileSync(path.join(dir, name), 'utf-8').match(/^Exec=(.*)$/m)
            if(exec && exec[1].includes(appImage)) return name
        } catch {
            // An unreadable entry is not ours to judge.
        }
    }
    return null
}

/**
 * Write or refresh the desktop entry and icon for this run (see entryTarget). Synchronous and
 * quick, so it can run before the window opens: the desktop looks the entry up when it does.
 *
 * @param {object} opts
 * @param {string} opts.platform process.platform.
 * @param {object} opts.env The environment.
 * @param {boolean} opts.isPackaged app.isPackaged.
 * @param {string} [opts.execPath] process.execPath.
 * @param {string} [opts.appPath] app.getAppPath().
 * @param {string} [opts.home] The home directory.
 * @param {string} opts.name The entry's name.
 * @param {string} opts.comment The entry's comment.
 * @param {() => Buffer|null} opts.iconPng The icon as a ICON_SIZE px PNG, made only when it is missing.
 * @param {object} [opts.logger] A logger with info.
 * @returns {{ action: string, file?: string }} What was done: skipped, unchanged, written, or foreign.
 */
function syncDesktopEntry({ platform, env, isPackaged, execPath, appPath, home = os.homedir(), name, comment, iconPng, logger }){
    const target = entryTarget({ platform, env, isPackaged, execPath, appPath })
    if(!target) return { action: 'skipped' }

    const share = dataHome(env, home)
    const dir = path.join(share, 'applications')
    const ownFile = `${target.id}.desktop`
    const file = path.join(dir, ownFile)

    if(!target.dev){
        const other = otherEntryFor(dir, ownFile, env.APPIMAGE)
        if(other){
            logger?.info(`The launcher is already in the menu through ${other}; not adding ${ownFile}.`)
            return { action: 'foreign', file: path.join(dir, other) }
        }
    }

    let current = null
    try {
        current = fs.readFileSync(file, 'utf-8')
    } catch {
        // Not there yet.
    }
    if(current != null && !current.includes(`${MARKER}=true`)){
        logger?.info(`${file} was not written by the launcher; leaving it as it is.`)
        return { action: 'foreign', file }
    }

    // In the icon theme's folder, but named by its full path in the entry: a new icon in the
    // theme is only found once the desktop rebuilds its icon cache, a path at once.
    const iconFile = path.join(share, 'icons', 'hicolor', `${ICON_SIZE}x${ICON_SIZE}`, 'apps', `${APP_ID}.png`)
    if(!fs.existsSync(iconFile)){
        const png = iconPng()
        if(png){
            fs.mkdirSync(path.dirname(iconFile), { recursive: true })
            fs.writeFileSync(iconFile, png)
        }
    }

    const text = buildEntry({
        ...target,
        icon: fs.existsSync(iconFile) ? iconFile : APP_ID,
        name: target.dev ? `${name} (development)` : name,
        comment
    })
    if(current === text) return { action: 'unchanged', file }
    fs.mkdirSync(dir, { recursive: true })
    // Written whole and renamed into place, so the menu never reads half an entry.
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, text, { mode: 0o644 })
    fs.renameSync(tmp, file)
    logger?.info(`Installed the desktop entry ${file}`)
    return { action: 'written', file }
}

module.exports = { APP_ID, DEV_ID, ICON_SIZE, entryTarget, buildEntry, syncDesktopEntry }
