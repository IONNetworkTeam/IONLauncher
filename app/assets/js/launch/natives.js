const path = require('path')

const LIBRARY_PATH = /^-Djava\.library\.path=\$\{natives_directory\}(.*)$/

/**
 * Where native libraries have to be unpacked for a version to find them.
 *
 * Older versions point java.library.path at ${natives_directory} itself. Minecraft 26.x
 * points it at ${natives_directory}/java (and gives LWJGL, JNA and Netty their own
 * subfolders), so unpacking into the root leaves the game unable to load liblwjgl.
 *
 * @param {string} nativesRoot The folder ${natives_directory} is replaced with.
 * @param {Object} versionJson The vanilla version manifest.
 * @returns {string}
 */
function nativesDir(nativesRoot, versionJson){
    const jvm = versionJson?.arguments?.jvm ?? []
    for(const arg of jvm){
        if(typeof arg !== 'string') continue
        const m = LIBRARY_PATH.exec(arg)
        if(m == null) continue
        const sub = m[1].replace(/^[/\\]+/, '')
        if(!sub) return nativesRoot
        const resolved = path.resolve(nativesRoot, sub)
        // Never unpack outside the natives folder, whatever the manifest says.
        return resolved.startsWith(path.resolve(nativesRoot) + path.sep) ? resolved : nativesRoot
    }
    return nativesRoot
}

module.exports = { nativesDir }
