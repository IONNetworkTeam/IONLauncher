/**
 * Picks the Java a release runs on, and installs it when it is missing.
 *
 * Helios stored whichever installed Java its scan found as if the player had chosen it, and never
 * looked again. Now the launcher prefers its own runtimes, one per major version in
 * `<data>/runtime/<arch>/` (where Helios already put the Java it downloaded), and shares them
 * between releases.
 *
 * Order:
 *  1. A Java the player chose in settings, if it fits the release.
 *  2. A runtime the launcher installed that fits.
 *  3. A fitting Java already on the system (source 'system'). When the game crashes on one, the
 *     crash dialog offers the recommended Java instead (installManagedJava), which then wins at 2.
 *  4. Download one (Temurin, or what the distribution asks for).
 *
 * No Electron dependencies.
 *
 * @module launch/javaruntime
 */

const fsp = require('fs/promises')
const path = require('path')
const {
    getLauncherRuntimeDir,
    javaExecFromRoot,
    ensureJavaDirIsRoot,
    resolveJvmSettings,
    filterApplicableJavaPaths,
    rankApplicableJvms,
    validateSelectedJvm,
    latestOpenJDK,
    extractJdk,
    discoverBestJvmInstallation
} = require('helios-core/java')
const { downloadAll } = require('./downloader')

class JavaUnavailableError extends Error {
    constructor(major, cause){
        super(`Java ${major} isn't installed and couldn't be downloaded.`)
        this.name = 'JavaUnavailableError'
        this.major = major
        this.cause = cause
    }
}

/** Whether `exec` lies inside the launcher's runtime folder. */
function isManagedPath(dataDir, exec){
    if(exec == null) return false
    const rel = path.relative(getLauncherRuntimeDir(dataDir), exec)
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

/** Runtime roots in the launcher's own folder. */
async function managedRoots(dataDir){
    const dir = getLauncherRuntimeDir(dataDir)
    let names
    try {
        names = await fsp.readdir(dir)
    } catch {
        return []
    }
    const roots = []
    for(const name of names){
        const root = path.join(dir, name)
        try {
            await fsp.access(javaExecFromRoot(root))
            roots.push(root)
        } catch {
            // An archive, a half-extracted folder: not a runtime.
        }
    }
    return roots
}

/**
 * The best runtime the launcher installed for `range`, or null.
 *
 * @returns {Promise<{path: string, semverStr: string, vendor: string, exec: string}|null>}
 */
async function findManagedJava(dataDir, range){
    const roots = await managedRoots(dataDir)
    if(roots.length === 0) return null
    const found = filterApplicableJavaPaths(await resolveJvmSettings(roots), range)
    rankApplicableJvms(found)
    return found.length > 0 ? { ...found[0], exec: javaExecFromRoot(found[0].path) } : null
}

/**
 * The Java executable to launch with.
 *
 * @param {object} opts
 * @param {string} opts.dataDir
 * @param {{ supported: string, suggestedMajor: number, distribution?: string }} opts.javaOptions The
 *   server's effectiveJavaOptions.
 * @param {string|null} [opts.custom] The executable the player chose, or null for automatic.
 * @param {AbortSignal} [opts.signal]
 * @param {function(object): void} [opts.onProgress] `{ phase: 'downloading'|'extracting', ... }`
 *   with the downloader's numbers while downloading.
 * @param {object} [opts.logger]
 * @returns {Promise<{ exec: string, version: string, vendor: string, source: 'custom'|'managed'|'downloaded'|'system', customRejected: boolean }>}
 */
async function ensureJava(opts){
    const { dataDir, javaOptions, custom = null, signal, onProgress = () => {}, logger } = opts
    const range = javaOptions.supported
    const major = javaOptions.suggestedMajor
    let customRejected = false

    if(custom != null && custom !== ''){
        const details = await validateSelectedJvm(ensureJavaDirIsRoot(custom), range)
        if(details != null){
            return { exec: custom, version: details.semverStr, vendor: details.vendor, source: 'custom', customRejected }
        }
        customRejected = true
        logger?.warn(`The chosen Java (${custom}) doesn't fit ${range}; using the launcher's own Java ${major}.`)
    }

    const managed = await findManagedJava(dataDir, range)
    if(managed != null){
        return { exec: managed.exec, version: managed.semverStr, vendor: managed.vendor, source: 'managed', customRejected }
    }

    // A fitting Java that is already installed is fine to use; if the game crashes on it, the crash
    // dialog offers the recommended one (installManagedJava).
    const system = await discoverBestJvmInstallation(dataDir, range)
    if(system != null){
        return { exec: javaExecFromRoot(system.path), version: system.semverStr, vendor: system.vendor, source: isManagedPath(dataDir, javaExecFromRoot(system.path)) ? 'managed' : 'system', customRejected }
    }

    try {
        return { ...await installManagedJava({ dataDir, javaOptions, signal, onProgress, logger }), customRejected }
    } catch(err) {
        if(err?.name === 'AbortError') throw err
        logger?.warn(`Couldn't install Java ${major}.`, err)
        throw new JavaUnavailableError(major, err)
    }
}

/**
 * Download and unpack the recommended Java for a release into the launcher's runtime folder. From
 * then on ensureJava prefers it over any Java on the system.
 *
 * @returns {Promise<{ exec: string, version: string, vendor: string, source: 'downloaded'|'managed' }>}
 */
async function installManagedJava({ dataDir, javaOptions, signal, onProgress = () => {}, logger }){
    const major = javaOptions.suggestedMajor
    // Already there (unpacking over an installed JDK fails on its read-only files).
    const have = await findManagedJava(dataDir, `${major}.x`)
    if(have != null){
        return { exec: have.exec, version: have.semverStr, vendor: have.vendor, source: 'managed' }
    }
    const asset = await latestOpenJDK(major, dataDir, javaOptions.distribution)
    if(asset == null) throw new Error(`No Java ${major} build was found for this system.`)
    logger?.info(`Installing Java ${major} (${asset.id}).`)
    await downloadAll([asset], { signal, onProgress: p => onProgress({ phase: 'downloading', ...p }) })
    onProgress({ phase: 'extracting' })
    const exec = await extractJdk(asset.path)
    const details = exec == null ? null : await validateSelectedJvm(ensureJavaDirIsRoot(exec), javaOptions.supported)
    if(details == null) throw new Error(`The downloaded Java ${major} doesn't run.`)
    return { exec, version: details.semverStr, vendor: details.vendor, source: 'downloaded' }
}

module.exports = { ensureJava, installManagedJava, findManagedJava, isManagedPath, JavaUnavailableError }
