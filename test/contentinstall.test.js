const { test, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('crypto')
const fs = require('fs-extra')
const os = require('os')
const path = require('path')
const AdmZip = require('adm-zip')

const CI = require('../app/assets/js/contentinstall')
const { ModrinthSource } = require('../app/assets/js/modrinthsource')

let root

beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'contentinstall-'))
})

afterEach(async () => {
    await fs.remove(root)
})

const sha1 = b => crypto.createHash('sha1').update(b).digest('hex')
const TARGET = { mcVersion: '1.21.1', loader: 'fabric' }

function version(id, projectId, { type = 'release', deps = [], loaders = ['fabric'], game = ['1.21.1'], data } = {}){
    const bytes = Buffer.from(data ?? `jar of ${id}`)
    return {
        id, projectId, name: id, number: id, type, published: '2026-01-01',
        gameVersions: game, loaders,
        file: { url: `https://cdn.example/${id}.jar`, fileName: `${id}.jar`, sha1: sha1(bytes), size: bytes.length },
        dependencies: deps,
        bytes
    }
}

/** A source with fixed projects and versions (newest first per project). */
function fakeSource({ projects, versions, known = {} }){
    return {
        async getProjects(ids){ return ids.map(id => projects[id]).filter(Boolean) },
        async listVersions(projectId){ return (versions[projectId] ?? []).filter(v => CI.pickVersion([v]) && v.gameVersions.includes('1.21.1')) },
        async getVersion(id){ return Object.values(versions).flat().find(v => v.id === id) ?? null },
        async identifyFiles(hashes){ return Object.fromEntries(hashes.filter(h => known[h]).map(h => [h, known[h]])) }
    }
}

const P = (id, slug = id, kind = 'mod') => ({ id, slug, kind, title: slug })

test('targetForServer reads the loader from the distribution modules', () => {
    assert.deepEqual(CI.targetForServer({ minecraftVersion: '1.21.1', modules: [{ type: 'Fabric', id: 'net.fabricmc:fabric-loader:0.19.5' }] }), { mcVersion: '1.21.1', loader: 'fabric' })
    assert.equal(CI.targetForServer({ minecraftVersion: '1.8.9', modules: [{ type: 'ForgeHosted', id: 'net.minecraftforge:forge:1.8.9-11.15.1.2318-1.8.9:universal' }] }).loader, 'forge')
    assert.equal(CI.targetForServer({ minecraftVersion: '1.21.1', modules: [{ type: 'ForgeHosted', id: 'net.neoforged:neoforge:21.1.77' }] }).loader, 'neoforge')
    assert.equal(CI.targetForServer({ minecraftVersion: '1.21.1', modules: [] }).loader, null)
})

test('pickVersion prefers the newest release over newer betas', () => {
    const vs = [version('b2', 'p', { type: 'beta' }), version('r1', 'p'), version('r0', 'p')]
    assert.equal(CI.pickVersion(vs).id, 'r1')
    assert.equal(CI.pickVersion([version('a', 'p', { type: 'alpha' }), version('b', 'p', { type: 'beta' })]).id, 'b')
    assert.equal(CI.pickVersion([]), null)
})

test('planInstall adds required dependencies and skips what the release provides', async () => {
    const projects = { sodiumx: P('sodiumx'), lib: P('lib'), api: P('api', 'fabric-api'), opt: P('opt') }
    const versions = {
        sodiumx: [version('s1', 'sodiumx', { deps: [
            { projectId: 'lib', versionId: null, type: 'required' },
            { projectId: 'api', versionId: null, type: 'required' },
            { projectId: 'opt', versionId: null, type: 'optional' }
        ] })],
        lib: [version('l1', 'lib', { deps: [{ projectId: 'sodiumx', type: 'required' }] })],
        api: [version('a1', 'api')]
    }
    const state = { installed: new Map(), provided: new Set(['api']), modIds: new Set() }
    const plan = await CI.planInstall(fakeSource({ projects, versions }), { projectId: 'sodiumx', kind: 'mod', target: TARGET, state })
    assert.deepEqual(plan.installs.map(i => i.version.id), ['s1', 'l1'])
    assert.deepEqual(plan.skipped.map(s => [s.project.id, s.reason]), [['api', 'provided']])
    assert.deepEqual(plan.missing, [])
})

test('planInstall treats a release jar whose mod id matches the slug as provided', async () => {
    const projects = { m: P('m'), api: P('api', 'fabric-api') }
    const versions = { m: [version('m1', 'm', { deps: [{ projectId: 'api', type: 'required' }] })], api: [version('a1', 'api')] }
    const state = { installed: new Map(), provided: new Set(), modIds: new Set([CI.normalizeId('fabric_api')]) }
    const plan = await CI.planInstall(fakeSource({ projects, versions }), { projectId: 'm', kind: 'mod', target: TARGET, state })
    assert.deepEqual(plan.installs.map(i => i.version.id), ['m1'])
    assert.equal(plan.skipped[0].reason, 'provided')
})

test('planInstall reports dependencies it cannot install and incompatibilities', async () => {
    const projects = { s: P('s', 's', 'shader'), iris: P('iris'), m: P('m'), gone: P('gone'), bad: P('bad') }
    const versions = {
        s: [version('s1', 's', { loaders: ['iris'], deps: [{ projectId: 'iris', type: 'required' }] })],
        m: [version('m1', 'm', { deps: [{ projectId: 'gone', type: 'required' }, { projectId: 'bad', type: 'incompatible' }] })]
    }
    const state = { installed: new Map([['bad', 'bad.jar']]), provided: new Set(), modIds: new Set() }
    const shader = await CI.planInstall(fakeSource({ projects, versions }), { projectId: 's', kind: 'shader', target: TARGET, state })
    assert.deepEqual(shader.missing.map(m => [m.project.id, m.reason]), [['iris', 'kind']])
    const mod = await CI.planInstall(fakeSource({ projects, versions }), { projectId: 'm', kind: 'mod', target: TARGET, state })
    assert.deepEqual(mod.missing.map(m => [m.project.id, m.reason]), [['gone', 'version']])
    assert.deepEqual(mod.conflicts.map(c => c.project.id), ['bad'])
})

test('planInstall uses a pinned version only when it fits the release', async () => {
    const projects = { m: P('m'), d: P('d') }
    const pinnedOld = version('d-old', 'd', { game: ['1.20.1'] })
    const versions = { m: [version('m1', 'm', { deps: [{ projectId: 'd', versionId: 'd-old', type: 'required' }] })], d: [version('d2', 'd'), pinnedOld] }
    const state = { installed: new Map(), provided: new Set(), modIds: new Set() }
    const plan = await CI.planInstall(fakeSource({ projects, versions }), { projectId: 'm', kind: 'mod', target: TARGET, state })
    assert.deepEqual(plan.installs.map(i => i.version.id), ['m1', 'd2'])
})

test('planInstall throws when the project has no version for the release', async () => {
    const source = fakeSource({ projects: { m: P('m') }, versions: { m: [version('m1', 'm', { game: ['1.20.1'] })] } })
    await assert.rejects(CI.planInstall(source, { projectId: 'm', kind: 'mod', target: TARGET, state: { installed: new Map(), provided: new Set(), modIds: new Set() } }), { code: 'NO_VERSION' })
})

test('inspectInstance finds installed and provided projects by hash and reads mod ids', async () => {
    const inst = path.join(root, 'inst')
    await fs.outputFile(path.join(inst, 'mods', 'a.jar'), 'A')
    await fs.outputFile(path.join(inst, 'mods', 'b.jar.disabled'), 'B')
    await fs.outputFile(path.join(inst, 'mods', '1.21.1', 'c.jar'), 'C')
    await fs.outputFile(path.join(inst, 'mods', 'notes.txt'), 'x')
    const zip = new AdmZip()
    zip.addFile('fabric.mod.json', Buffer.from(JSON.stringify({ id: 'fabric-api', provides: ['fabric'] })))
    const releaseJar = path.join(root, 'modstore', 'api.jar')
    await fs.ensureDir(path.dirname(releaseJar))
    zip.writeZip(releaseJar)
    const known = { [sha1('A')]: 'pa', [sha1('B')]: 'pb', [sha1(await fs.readFile(releaseJar))]: 'papi' }
    const state = await CI.inspectInstance({
        source: fakeSource({ projects: {}, versions: {}, known }),
        instanceDir: inst, kind: 'mod', target: TARGET,
        releaseFiles: [releaseJar, path.join(root, 'not-downloaded.jar')],
        releaseIds: ['entityculling']
    })
    assert.deepEqual([...state.installed].sort(), [['pa', 'a.jar'], ['pb', 'b.jar.disabled']])
    assert.deepEqual([...state.provided], ['papi'])
    assert.ok(state.modIds.has('fabricapi'))
    assert.ok(state.modIds.has('fabric'))
    assert.ok(CI.providedByRelease({ id: 'x', slug: 'entity-culling', kind: 'mod' }, state))
    assert.ok(!CI.providedByRelease({ id: 'x', slug: 'entity-culling', kind: 'shader' }, state))
})

test('inspectInstance still reads mod ids when the source is unreachable', async () => {
    const inst = path.join(root, 'inst')
    const zip = new AdmZip()
    zip.addFile('META-INF/mods.toml', Buffer.from('[[mods]]\nmodId="jei"\n'))
    await fs.ensureDir(path.join(inst, 'mods'))
    zip.writeZip(path.join(inst, 'mods', 'jei.jar'))
    const source = { async identifyFiles(){ throw new Error('offline') } }
    const state = await CI.inspectInstance({ source, instanceDir: inst, kind: 'mod', target: TARGET })
    assert.equal(state.installed.size, 0)
    assert.ok(state.modIds.has('jei'))
})

test('installFiles writes verified files into the kind\'s folder and keeps existing ones', async () => {
    const inst = path.join(root, 'inst')
    const v1 = version('v1', 'p')
    const v2 = version('v2', 'q')
    await fs.outputFile(path.join(inst, 'shaderpacks', 'v2.jar'), 'mine')
    const downloads = []
    const written = await CI.installFiles([{ version: v1 }, { version: v2 }], {
        instanceDir: inst, kind: 'shader',
        download: async url => { downloads.push(url); return url.endsWith('v1.jar') ? v1.bytes : v2.bytes }
    })
    assert.deepEqual(written, [path.join(inst, 'shaderpacks', 'v1.jar')])
    assert.deepEqual(downloads, ['https://cdn.example/v1.jar'])
    assert.equal(await fs.readFile(path.join(inst, 'shaderpacks', 'v2.jar'), 'utf8'), 'mine')
})

test('installFiles rejects corrupt downloads and unsafe names', async () => {
    const inst = path.join(root, 'inst')
    const v = version('v', 'p')
    await assert.rejects(CI.installFiles([{ version: v }], { instanceDir: inst, kind: 'mod', download: async () => Buffer.from('nope') }), /did not download correctly/)
    assert.equal(await fs.pathExists(path.join(inst, 'mods', 'v.jar')), false)
    assert.equal(await fs.pathExists(path.join(inst, 'mods', 'v.jar.part')), false)

    const evil = { ...v, file: { ...v.file, fileName: '../evil.jar' } }
    await assert.rejects(CI.installFiles([{ version: evil }], { instanceDir: inst, kind: 'mod', download: async () => v.bytes }), /Refusing the file name/)
    const http = { ...v, file: { ...v.file, url: 'http://cdn.example/v.jar' } }
    await assert.rejects(CI.installFiles([{ version: http }], { instanceDir: inst, kind: 'mod', download: async () => v.bytes }), /Refusing to download/)
})

test('ModrinthSource builds the search facets for the release', async () => {
    const calls = []
    const source = new ModrinthSource({ request: async (url, opts) => {
        calls.push({ url: new URL(url), opts })
        return { statusCode: 200, body: { hits: [{ project_id: 'AA', project_type: 'mod', slug: 'sodium', title: 'Sodium', author: 'j', downloads: 5, icon_url: 'i' }], total_hits: 1 } }
    } })
    const res = await source.search({ kind: 'mod', query: 'sod', sort: 'downloads', target: TARGET })
    assert.equal(res.total, 1)
    assert.deepEqual(res.hits[0], { id: 'AA', slug: 'sodium', kind: 'mod', title: 'Sodium', author: 'j', description: '', icon: 'i', downloads: 5, follows: 0, updated: null, url: 'https://modrinth.com/mod/sodium' })
    const u = calls[0].url
    assert.equal(u.pathname, '/v2/search')
    assert.deepEqual(JSON.parse(u.searchParams.get('facets')), [['project_type:mod'], ['versions:1.21.1'], ['categories:fabric']])
    assert.equal(u.searchParams.get('index'), 'downloads')
    assert.match(calls[0].opts.headers['User-Agent'], /ION-Launcher/)

    await source.search({ kind: 'shader', target: TARGET })
    assert.deepEqual(JSON.parse(calls[1].url.searchParams.get('facets')), [['project_type:shader'], ['versions:1.21.1']])
})

test('ModrinthSource maps versions and lists them for the loader', async () => {
    const calls = []
    const source = new ModrinthSource({ request: async url => {
        calls.push(new URL(url))
        return { statusCode: 200, body: [{
            id: 'v', project_id: 'p', name: 'V', version_number: '1', version_type: 'release', date_published: 'd',
            game_versions: ['1.21.1'], loaders: ['fabric'],
            files: [{ url: 'https://x/a.jar', filename: 'a.jar', primary: false, hashes: { sha1: 'aa' }, size: 1 }, { url: 'https://x/b.jar', filename: 'b.jar', primary: true, hashes: { sha1: 'bb' }, size: 2 }],
            dependencies: [{ project_id: 'd', version_id: null, dependency_type: 'required' }]
        }] }
    } })
    const [v] = await source.listVersions('p', 'resourcepack', TARGET)
    assert.equal(v.file.fileName, 'b.jar')
    assert.deepEqual(v.dependencies, [{ projectId: 'd', versionId: null, fileName: null, type: 'required' }])
    assert.equal(calls[0].searchParams.get('loaders'), '["minecraft"]')
    assert.equal(calls[0].searchParams.get('game_versions'), '["1.21.1"]')
})
