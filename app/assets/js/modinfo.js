/**
 * What a mod jar says about itself, read the way the mod loaders read it: its ids (and the ids it
 * provides, bundled jars included), the mods it requires, the Minecraft versions it accepts, and
 * whether it is meant for the client at all. Used by dropinstall.js to tell a mod that will load
 * from one that would stop the game from starting.
 *
 * Fabric and Quilt: fabric.mod.json / quilt.mod.json ("depends", "environment", bundled jars under
 * "jars"). Forge and NeoForge: META-INF/mods.toml / neoforge.mods.toml ([[dependencies.<id>]] with
 * mandatory=true or type="required"; bundled jars under META-INF/jarjar/). Version requirements use
 * Fabric's predicates (">=1.21 <1.22", "~1.20.1", "1.21.x") and Maven ranges ("[1.20.1,1.21)").
 * Anything that can't be read counts as "no requirement": a check only ever turns a mod away on
 * what its metadata clearly says.
 *
 * No Electron dependencies.
 */

const AdmZip = require('adm-zip')

/** Ids every release of a loader has without any mod: the game, Java, the loader itself. */
const BUILT_IN = {
    fabric: ['minecraft', 'java', 'fabricloader', 'fabric-loader', 'mixinextras'],
    forge: ['minecraft', 'java', 'forge', 'fml', 'javafml', 'lowcodefml', 'mclanguage'],
    neoforge: ['minecraft', 'java', 'neoforge', 'forge', 'fml', 'javafml', 'lowcodefml', 'mclanguage']
}

/** Files that make a jar a server plugin (Bukkit/Spigot/Paper, BungeeCord, Velocity, Sponge). */
const PLUGIN_META = ['plugin.yml', 'paper-plugin.yml', 'bungee.yml', 'velocity-plugin.json', 'META-INF/sponge_plugins.json']

/* Versions */

/**
 * A version as numbers, plus whether it is a pre-release ("1.21-rc1", "24w14a" can't be read).
 * @returns {{nums: number[], pre: boolean}|null}
 */
function parseVersion(text){
    const m = /^v?(\d+(?:\.\d+)*)(?:[-+](.*))?$/.exec(String(text).trim())
    if(m == null) return null
    return { nums: m[1].split('.').map(Number), pre: m[2] != null && !/^\d/.test(m[2]) && !String(text).includes('+') }
}

function compare(a, b){
    const n = Math.max(a.nums.length, b.nums.length)
    for(let i = 0; i < n; i++){
        const d = (a.nums[i] ?? 0) - (b.nums[i] ?? 0)
        if(d !== 0) return d < 0 ? -1 : 1
    }
    if(a.pre !== b.pre) return a.pre ? -1 : 1
    return 0
}

/**
 * One Fabric version predicate term against a version. null when the term can't be read.
 */
function fabricTerm(term, ver){
    if(term === '*' || term === '') return true
    const m = /^(>=|<=|>|<|=|~|\^)?(.+)$/.exec(term)
    const op = m[1] ?? '='
    let text = m[2]
    // "1.21.x" / "1.21.*": the parts before the wildcard must match.
    const wild = /^(.*?)\.[xX*](?:\..*)?$/.exec(text)
    if(wild != null && (op === '=' || op === '')){
        const want = parseVersion(wild[1])
        if(want == null) return null
        return want.nums.every((n, i) => (ver.nums[i] ?? 0) === n)
    }
    if(wild != null) text = wild[1]
    const want = parseVersion(text)
    if(want == null) return null
    const c = compare(ver, want)
    switch(op){
        case '>=': return c >= 0
        case '<=': return c <= 0
        case '>': return c > 0
        case '<': return c < 0
        case '=': return c === 0
        case '~': {
            // Same major.minor, at least this.
            const upper = { nums: [want.nums[0], (want.nums[1] ?? 0) + 1], pre: true }
            return c >= 0 && compare(ver, upper) < 0
        }
        case '^': {
            const upper = { nums: [want.nums[0] + 1], pre: true }
            return c >= 0 && compare(ver, upper) < 0
        }
    }
    return null
}

/**
 * Whether a version meets a Fabric requirement: a string of space-separated terms that must all
 * hold, or an array of such strings of which one must. null when it can't be read.
 */
function fabricAccepts(requirement, version){
    const ver = parseVersion(version)
    if(ver == null) return null
    const options = Array.isArray(requirement) ? requirement : [requirement]
    let unknown = false
    for(const opt of options){
        if(typeof opt !== 'string') return null
        const terms = opt.trim().split(/\s+/)
        let all = true
        for(const term of terms){
            const r = fabricTerm(term, ver)
            if(r == null){ unknown = true; all = false; break }
            if(!r){ all = false; break }
        }
        if(all) return true
    }
    return unknown ? null : false
}

/**
 * Whether a version meets a Maven version range, as Forge writes them: "[1.20.1,1.21)",
 * "[1.20,)", "[1.20.1]", several separated by commas. A bare version is a soft requirement that
 * any version meets. null when it can't be read.
 */
function mavenAccepts(range, version){
    const ver = parseVersion(version)
    if(ver == null || typeof range !== 'string') return null
    const text = range.trim()
    if(text === '' || text === '*') return true
    const parts = text.match(/[[(][^\])]*[\])]/g)
    if(parts == null) return parseVersion(text) != null ? true : null
    let unknown = false
    for(const part of parts){
        const lowIn = part[0] === '['
        const highIn = part[part.length - 1] === ']'
        const inner = part.slice(1, -1)
        const bounds = inner.split(',').map(s => s.trim())
        // "[1.20, 1.20.1,)" or "[1.19.2)": not a range Maven can read.
        if(bounds.length > 2 || (bounds.length === 1 && !(lowIn && highIn))){ unknown = true; continue }
        const [lowText, highText] = bounds.length === 2 ? bounds : [bounds[0], bounds[0]]
        const low = lowText ? parseVersion(lowText) : null
        const high = highText ? parseVersion(highText) : null
        if((lowText && low == null) || (highText && high == null)){ unknown = true; continue }
        const okLow = low == null || (lowIn ? compare(ver, low) >= 0 : compare(ver, low) > 0)
        const okHigh = high == null || (highIn ? compare(ver, high) <= 0 : compare(ver, high) < 0)
        if(okLow && okHigh) return true
    }
    return unknown ? null : false
}

/* Reading jars */

function readJson(zip, name){
    const entry = zip.getEntry(name)
    if(entry == null) return null
    const text = zip.readAsText(entry).replace(/^\uFEFF/, '')
    try {
        return JSON.parse(text)
    } catch {
        // Fabric reads its metadata leniently: line breaks inside strings, whole-line comments.
        // Control characters are whitespace between tokens, so a space does in either place.
        try {
            return JSON.parse(text.replace(/^\s*\/\/.*$/gm, '').replace(/[\u0000-\u001f]/g, ' '))
        } catch {
            // Still metadata: take the id, without requirements.
            const id = /"id"\s*:\s*"([^"]+)"/.exec(text)?.[1]
            return { id, unparsed: true }
        }
    }
}

function readToml(zip, name){
    const entry = zip.getEntry(name)
    if(entry == null) return null
    try {
        return require('toml').parse(zip.readAsText(entry))
    } catch {
        // Unparseable: still take the mod ids, without requirements.
        const text = zip.readAsText(entry)
        return { mods: [...text.matchAll(/^\s*modId\s*=\s*["']([^"']+)["']/gm)].map(m => ({ modId: m[1] })), unparsed: true }
    }
}

const lower = id => String(id).toLowerCase()

/**
 * Read a mod jar.
 *
 * @param {string|Buffer} jar A path or the jar's bytes.
 * @param {number} [depth] How deep bundled jars are still read.
 * @returns {{
 *   ids: string[], provides: string[], loaders: string[], plugin: boolean, hasMeta: boolean,
 *   environment: 'client'|'server'|'*',
 *   byLoader: Object<string, {requires: {id: string, range: *, style: 'fabric'|'maven'}[], minecraft: {range: *, style: 'fabric'|'maven'}[]}>
 * }} ids: the jar's own mod ids. provides: every id it makes available, its bundled jars' included.
 * byLoader: what the metadata for each loader requires. A jar made for several loaders carries
 * one file per loader, and only the one for the running loader counts.
 */
function readModInfo(jar, depth = 2){
    const info = { ids: [], provides: [], loaders: [], plugin: false, hasMeta: false, environment: '*', byLoader: {} }
    const reqs = loader => (info.byLoader[loader] ??= { requires: [], minecraft: [] })
    let zip
    try {
        zip = new AdmZip(jar)
    } catch {
        return info
    }
    info.plugin = PLUGIN_META.some(n => zip.getEntry(n) != null)
    const provides = new Set()
    const nested = []

    const fabric = readJson(zip, 'fabric.mod.json')
    if(fabric != null){
        info.hasMeta = true
        info.loaders.push('fabric')
        if(fabric.id) info.ids.push(lower(fabric.id))
        for(const p of fabric.provides ?? []) provides.add(lower(typeof p === 'string' ? p : p?.id))
        if(fabric.environment === 'server' || fabric.environment === 'client') info.environment = fabric.environment
        const r = reqs('fabric')
        for(const [id, range] of Object.entries(fabric.depends ?? {})){
            if(lower(id) === 'minecraft') r.minecraft.push({ range, style: 'fabric' })
            else r.requires.push({ id: lower(id), range, style: 'fabric' })
        }
        for(const j of fabric.jars ?? []) if(j?.file) nested.push(j.file)
    }

    const quilt = readJson(zip, 'quilt.mod.json')?.quilt_loader
    if(quilt != null){
        info.hasMeta = true
        info.loaders.push('quilt')
        if(quilt.id) info.ids.push(lower(quilt.id))
        for(const p of quilt.provides ?? []) provides.add(lower(typeof p === 'string' ? p : p?.id))
        // Quilt dependency entries come in several shapes; take the plain required ids.
        const r = reqs('quilt')
        for(const d of quilt.depends ?? []){
            const id = typeof d === 'string' ? d : (d?.optional ? null : d?.id)
            if(typeof id !== 'string') continue
            if(lower(id) === 'minecraft') r.minecraft.push({ range: typeof d === 'object' ? (d.versions ?? '*') : '*', style: 'fabric' })
            else r.requires.push({ id: lower(id), range: '*', style: 'fabric' })
        }
    }

    for(const [name, loader] of [['META-INF/neoforge.mods.toml', 'neoforge'], ['META-INF/mods.toml', 'forge']]){
        const toml = readToml(zip, name)
        if(toml == null) continue
        info.hasMeta = true
        info.loaders.push(loader)
        for(const m of toml.mods ?? []) if(m?.modId) info.ids.push(lower(m.modId))
        if(toml.unparsed) continue
        const r = reqs(loader)
        for(const deps of Object.values(toml.dependencies ?? {})){
            for(const d of Array.isArray(deps) ? deps : []){
                if(!d?.modId) continue
                const required = d.type != null ? lower(d.type) === 'required' : d.mandatory === true
                // A requirement only the server has doesn't matter on the client.
                if(!required || lower(d.side ?? 'BOTH') === 'server') continue
                if(lower(d.modId) === 'minecraft') r.minecraft.push({ range: d.versionRange ?? '*', style: 'maven' })
                else r.requires.push({ id: lower(d.modId), range: d.versionRange ?? '*', style: 'maven' })
            }
        }
    }

    if(zip.getEntry('mcmod.info') != null){
        info.hasMeta = true
        if(!info.loaders.includes('forge')) info.loaders.push('forge')
        const mcmod = readJson(zip, 'mcmod.info')
        const list = Array.isArray(mcmod) ? mcmod : (mcmod?.modList ?? [])
        for(const m of list) if(m?.modid) info.ids.push(lower(m.modid))
    }
    if(zip.getEntry('litemod.json') != null) info.hasMeta = true

    // Forge and NeoForge also load jars that declare themselves in the manifest (libraries,
    // language providers such as Kotlin for Forge, old coremods) or plug into FML as services
    // (Connector). Universal jars carry these next to a fabric.mod.json.
    if(!info.loaders.includes('forge')){
        const manifest = zip.getEntry('META-INF/MANIFEST.MF')
        const fmlType = manifest != null && /^(FMLModType|FMLCorePlugin)\s*:/mi.test(zip.readAsText(manifest))
        const fmlService = zip.getEntries().some(e => /^META-INF\/services\/(net\.minecraftforge\.|net\.neoforged\.|cpw\.mods\.modlauncher\.)/.test(e.entryName))
        if(fmlType || fmlService){
            info.hasMeta = true
            info.loaders.push('forge')
        }
    }

    // Bundled jars (Fabric's jar-in-jar, Forge's jarjar) load with the mod and provide their ids.
    if(depth > 0){
        for(const e of zip.getEntries()){
            if(!e.isDirectory && /^META-INF\/(jars|jarjar)\/.+\.jar$/i.test(e.entryName)) nested.push(e.entryName)
        }
        for(const name of new Set(nested)){
            const entry = zip.getEntry(name)
            if(entry == null) continue
            let inner
            try {
                inner = readModInfo(entry.getData(), depth - 1)
            } catch {
                continue
            }
            for(const id of [...inner.ids, ...inner.provides]) provides.add(id)
        }
    }

    for(const id of info.ids) provides.add(id)
    provides.delete('undefined')
    provides.delete('null')
    info.ids = [...new Set(info.ids)]
    info.provides = [...provides]
    return info
}

/**
 * What a mod requires when it runs on a loader: the metadata for that loader. NeoForge reads
 * mods.toml when a jar has no neoforge.mods.toml (its 1.20.x builds did).
 *
 * @returns {{requires: Object[], minecraft: Object[]}}
 */
function requirementsFor(info, loader){
    const pick = loader === 'neoforge' ? (info.byLoader.neoforge ?? info.byLoader.forge) : info.byLoader[loader]
    return pick ?? { requires: [], minecraft: [] }
}

/**
 * Whether a mod accepts a Minecraft version on a loader. True when it says nothing or can't be read.
 */
function acceptsMinecraft(info, version, loader){
    for(const req of requirementsFor(info, loader).minecraft){
        let ok
        if(req.style === 'maven'){
            // Forge and NeoForge load mods whose range stops just short of the patch release they
            // run on ("[1.21, 1.21.1)" on 1.21.1 is common and works). Only a range that misses the
            // whole family (1.21.x) counts against a mod.
            const family = (parseVersion(version)?.nums ?? []).slice(0, 2).join('.')
            ok = mavenAccepts(req.range, version)
            if(ok === false && family) ok = mavenAccepts(req.range, family)
        } else {
            ok = fabricAccepts(req.range, version)
        }
        if(ok === false) return false
    }
    return true
}

/** How a mod's Minecraft requirement reads to a player: "1.20.1", ">=1.21 <1.22", "[1.20,1.21)". */
function describeMinecraft(info, loader){
    return requirementsFor(info, loader).minecraft.map(r => Array.isArray(r.range) ? r.range.join(' or ') : String(r.range)).join(', ')
}

module.exports = {
    BUILT_IN,
    PLUGIN_META,
    parseVersion,
    fabricAccepts,
    mavenAccepts,
    readModInfo,
    requirementsFor,
    acceptsMinecraft,
    describeMinecraft
}
