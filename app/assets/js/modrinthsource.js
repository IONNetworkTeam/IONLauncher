/**
 * Modrinth as a content source for the mod browser (scripts/contentbrowser.js).
 *
 * A source turns Modrinth's API into the shapes contentinstall.js plans with, so another source
 * (CurseForge, once its key can be kept server-side) can be added next to it without touching the
 * planner or the UI:
 *
 *   search({ kind, query, sort, offset, limit, target }) -> { hits: Project[], total }
 *   listVersions(projectId, kind, target)                -> Version[] (compatible, newest first)
 *   getVersion(versionId)                                -> Version | null
 *   getProjects(ids)                                     -> Project[]
 *   identifyFiles(sha1s)                                 -> { [sha1]: projectId }
 *
 * Project: { id, slug, kind, title, author, description, icon, downloads, follows, updated, url }
 * Version: { id, projectId, name, number, type, published, gameVersions, loaders,
 *            file: { url, fileName, sha1, size }, dependencies: [{ projectId, versionId, type }] }
 *
 * No Electron dependencies.
 */

const API = 'https://api.modrinth.com/v2'
const SITE = 'https://modrinth.com'
const HEADERS = { 'User-Agent': 'ION-Launcher (github.com/IONNetworkTeam/IONLauncher)' }

/** What the browser calls a kind, as Modrinth's project type and its folder in the instance. */
const KINDS = {
    mod: { projectType: 'mod', dir: 'mods' },
    resourcepack: { projectType: 'resourcepack', dir: 'resourcepacks' },
    shader: { projectType: 'shader', dir: 'shaderpacks' }
}

const KIND_OF_TYPE = { mod: 'mod', resourcepack: 'resourcepack', shader: 'shader' }

const SORTS = ['relevance', 'downloads', 'follows', 'newest', 'updated']

/**
 * The loaders a version must list to fit the target. Mods need the release's mod loader; resource
 * packs are listed under "minecraft"; shader packs are not filtered by loader (a pack made for Iris
 * usually runs on OptiFine and Oculus too).
 */
function loadersFor(kind, target){
    if(kind === 'mod') return target.loader != null ? [target.loader] : []
    if(kind === 'resourcepack') return ['minecraft']
    return null
}

function toProject(hit){
    const id = hit.project_id ?? hit.id
    const type = hit.project_type ?? 'mod'
    return {
        id,
        slug: hit.slug,
        kind: KIND_OF_TYPE[type] ?? null,
        title: hit.title,
        author: hit.author ?? null,
        description: hit.description ?? '',
        icon: hit.icon_url || null,
        downloads: hit.downloads ?? 0,
        follows: hit.follows ?? hit.followers ?? 0,
        updated: hit.date_modified ?? hit.updated ?? null,
        url: `${SITE}/${type}/${hit.slug ?? id}`
    }
}

function toVersion(v){
    const file = v.files.find(f => f.primary) ?? v.files[0]
    return {
        id: v.id,
        projectId: v.project_id,
        name: v.name,
        number: v.version_number,
        type: v.version_type,
        published: v.date_published,
        gameVersions: v.game_versions ?? [],
        loaders: v.loaders ?? [],
        file: file != null ? { url: file.url, fileName: file.filename, sha1: file.hashes?.sha1 ?? null, size: file.size ?? null } : null,
        dependencies: (v.dependencies ?? []).map(d => ({
            projectId: d.project_id ?? null,
            versionId: d.version_id ?? null,
            fileName: d.file_name ?? null,
            type: d.dependency_type
        }))
    }
}

class ModrinthSource {

    /**
     * @param {Object} [opts]
     * @param {Function} [opts.request] got-like `(url, options) => Promise<{statusCode, body}>`.
     */
    constructor({ request } = {}){
        this.id = 'modrinth'
        this.name = 'Modrinth'
        this.request = request || ((url, options) => require('got')(url, options))
        this.projectCache = new Map()
        // sha1 -> project id, or null when Modrinth doesn't know the file. A file's hash names one
        // file forever, so a folder looked at again only asks about files not seen before.
        this.identified = new Map()
    }

    async api(pathAndQuery, json){
        const res = await this.request(`${API}${pathAndQuery}`, {
            method: json !== undefined ? 'POST' : 'GET',
            json,
            headers: HEADERS,
            responseType: 'json',
            throwHttpErrors: false,
            timeout: { request: 15000 }
        })
        if(res.statusCode === 404) return null
        if(res.statusCode !== 200){
            const err = new Error(`Modrinth answered ${res.statusCode} for ${pathAndQuery}`)
            err.statusCode = res.statusCode
            throw err
        }
        return res.body
    }

    /**
     * Search projects of one kind that have a version for the target's Minecraft version (and, for
     * mods, its loader).
     */
    async search({ kind, query = '', sort = 'relevance', offset = 0, limit = 20, target }){
        const facets = [[`project_type:${KINDS[kind].projectType}`]]
        if(target.mcVersion) facets.push([`versions:${target.mcVersion}`])
        const loaders = loadersFor(kind, target)
        if(loaders != null && loaders.length > 0 && kind === 'mod') facets.push(loaders.map(l => `categories:${l}`))
        const params = new URLSearchParams({
            query,
            facets: JSON.stringify(facets),
            index: SORTS.includes(sort) ? sort : 'relevance',
            offset: String(offset),
            limit: String(limit)
        })
        const body = await this.api(`/search?${params}`)
        return { hits: (body?.hits ?? []).map(toProject), total: body?.total_hits ?? 0 }
    }

    /** Versions of a project that fit the target, newest first. */
    async listVersions(projectId, kind, target){
        const params = new URLSearchParams()
        const loaders = loadersFor(kind, target)
        if(loaders != null && loaders.length > 0) params.set('loaders', JSON.stringify(loaders))
        if(target.mcVersion) params.set('game_versions', JSON.stringify([target.mcVersion]))
        const body = await this.api(`/project/${encodeURIComponent(projectId)}/version?${params}`)
        return (body ?? []).map(toVersion).filter(v => v.file != null)
    }

    async getVersion(versionId){
        const body = await this.api(`/version/${encodeURIComponent(versionId)}`)
        return body != null ? toVersion(body) : null
    }

    /** Projects by id or slug; unknown ones are left out. Cached for the session. */
    async getProjects(ids){
        const missing = [...new Set(ids)].filter(id => !this.projectCache.has(id))
        if(missing.length > 0){
            const body = await this.api(`/projects?${new URLSearchParams({ ids: JSON.stringify(missing) })}`)
            for(const p of body ?? []){
                const project = toProject(p)
                this.projectCache.set(project.id, project)
                if(project.slug) this.projectCache.set(project.slug, project)
            }
        }
        return ids.map(id => this.projectCache.get(id)).filter(Boolean)
    }

    /** Which project each file (by SHA-1) belongs to; files Modrinth doesn't know are left out. */
    async identifyFiles(sha1s){
        const unknown = [...new Set(sha1s)].filter(h => !this.identified.has(h))
        if(unknown.length > 0){
            const body = await this.api('/version_files', { hashes: unknown, algorithm: 'sha1' })
            for(const h of unknown) this.identified.set(h, null)
            for(const [hash, v] of Object.entries(body ?? {})){
                this.identified.set(hash, v.project_id)
            }
        }
        const out = {}
        for(const h of sha1s){
            const project = this.identified.get(h)
            if(project != null) out[h] = project
        }
        return out
    }
}

module.exports = { ModrinthSource, KINDS, SORTS, loadersFor }
