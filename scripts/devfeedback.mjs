#!/usr/bin/env node
// The development feedback tool's developer end: read what was pinned to the launcher and answer it.
// Comments are made in the running launcher with ION_DEV_FEEDBACK=1 (app/assets/js/scripts/devfeedback.js).
//
//   node scripts/devfeedback.mjs list [--status open|done|wontfix|all] [--view settings] [--json]
//   node scripts/devfeedback.mjs show <id> [--json]
//   node scripts/devfeedback.mjs reply <id> "text"            (shown in the launcher as "Claude")
//   node scripts/devfeedback.mjs done <id> ["what changed"]    (also: wontfix, reopen)
//
// Reads .devfeedback/comments.json at the repository root (or ION_DEV_FEEDBACK_DIR); each comment's
// window screenshot is the absolute path printed as `screenshot:`. Element boxes are window
// coordinates in CSS pixels; the screenshot is at the window's devicePixelRatio.
import { createRequire } from 'node:module'
import { join } from 'node:path'

const Store = createRequire(import.meta.url)('../app/assets/js/devfeedback.js')
const base = Store.dir()

function flag(args, name, fallback = null){
    const i = args.indexOf(`--${name}`)
    return i >= 0 ? args[i + 1] : fallback
}

function render(c){
    const lines = []
    const ctx = c.context ?? {}
    lines.push(`## #${c.id} [${c.status}] ${c.view ?? '?'}${ctx.settingsTab ? ` › ${ctx.settingsTab}` : ''}`)
    lines.push(`- at ${c.createdAt}${ctx.viewport ? `, window ${ctx.viewport.w}x${ctx.viewport.h} @${ctx.dpr}x` : ''}${ctx.version ? `, launcher ${ctx.version}` : ''}${ctx.platform ? ` on ${ctx.platform}` : ''}`)
    if(c.screenshot) lines.push(`- screenshot: ${join(base, c.screenshot)}`)
    lines.push('')
    lines.push(c.body.split('\n').map(l => `> ${l}`).join('\n'))
    lines.push('')
    c.targets.forEach((t, i) => {
        const e = t.element ?? {}
        lines.push(c.targets.length > 1 ? `### element ${i + 1} of ${c.targets.length}` : '### element')
        lines.push(`- selector: \`${t.sel}\` at ${Math.round(t.fx * 100)}%/${Math.round(t.fy * 100)}%`)
        if(e.chain?.length) lines.push(`- element: \`${e.chain.slice(0, 6).join(' < ')}\``)
        if(e.text) lines.push(`- text: "${e.text}"`)
        if(e.rect) lines.push(`- box: ${e.rect.w}x${e.rect.h} at ${e.rect.x},${e.rect.y}`)
        if(e.attrs && Object.keys(e.attrs).length) lines.push(`- attrs: ${JSON.stringify(e.attrs)}`)
        if(e.html) lines.push('- html:\n```html\n' + e.html + '\n```')
    })
    if(c.resolution) lines.push(`- resolution: ${c.resolution}`)
    for(const r of c.replies ?? []) lines.push(`- reply from ${r.name}${r.dev ? ' (dev)' : ''} at ${r.at}: ${r.body}`)
    return lines.join('\n')
}

function out(c, asJson){
    console.log(asJson ? JSON.stringify(c, null, 2) : render(c))
}

function need(c, id){
    if(c) return c
    console.error(`No comment #${id}`)
    process.exit(1)
}

const [cmd = 'list', ...args] = process.argv.slice(2)
const asJson = args.includes('--json')

if(cmd === 'list'){
    const status = flag(args, 'status', 'open')
    const view = flag(args, 'view')
    const comments = Store.load(base).comments
        .filter(c => status === 'all' || c.status === status)
        .filter(c => !view || c.view === view)
    if(asJson) console.log(JSON.stringify(comments, null, 2))
    else console.log(comments.length ? comments.map(render).join('\n\n---\n\n') : `No comments. (${Store.file(base)})`)
} else if(cmd === 'show'){
    const id = Number(args[0])
    out(need(Store.load(base).comments.find(c => c.id === id), id), asJson)
} else if(cmd === 'reply'){
    const id = Number(args[0])
    out(need(Store.reply(id, args.slice(1).filter(a => a !== '--json').join(' '), { name: 'Claude', dev: true }, base), id), asJson)
} else if(['done', 'wontfix', 'reopen'].includes(cmd)){
    const id = Number(args[0])
    const status = cmd === 'reopen' ? 'open' : cmd
    out(need(Store.setStatus(id, status, args.slice(1).filter(a => a !== '--json').join(' ') || null, base), id), asJson)
} else {
    console.error('Commands: list, show <id>, reply <id> <text>, done|wontfix|reopen <id> [note]')
    process.exit(2)
}
