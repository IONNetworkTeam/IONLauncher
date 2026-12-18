/**
 * What the player sees when Minecraft crashes or fails to start (landing.js calls CrashDialog.show
 * with launch/crashreport.js's analysis). Helios went straight back to the Play button, so a crash
 * looked like quitting.
 *
 * One dialog card (dialog.css): the cause in a sentence when a known one matched, the crash's own
 * description, the last lines of the log, and the ways forward: open the crash report or the log,
 * copy the log, upload it to mclo.gs for a shareable link, repair the files, or the Java settings
 * when the cause lives there. A game that ran on a Java found on the system (not the launcher's own)
 * gets a note recommending the launcher's Java, with a button that installs it; from then on the
 * launcher uses it for that release (launch/javaruntime.js).
 *
 * Loaded after landing.js.
 */
/* global Lang, LoggerUtil, escapeHtml, dialogHead, openDialog, closeDialog, shell, launchSelected, Workspace, GameState, ConfigManager, installManagedJava, LaunchFormat */

const CrashDialog = (() => {
    const log = LoggerUtil.getLogger('CrashDialog')
    const { uploadLog } = require('./assets/js/launch/gamelog')
    const fsp = require('fs/promises')
    const { clipboard } = require('electron')

    const t = (key, vars) => escapeHtml(Lang.queryJS(`landing.crash.${key}`, vars))
    const JAVA_HINTS = new Set(['memory', 'jvmArgs', 'javaVersion', 'killed'])
    const REPAIR_HINTS = new Set(['files'])

    let current = null

    function close(){
        if(current == null) return
        const el = current
        current = null
        closeDialog(el, () => el.remove())
    }

    /** Briefly swap a button's label, e.g. "Copied". */
    function flash(btn, text, ms = 1800){
        const original = btn.dataset.label ?? btn.textContent
        btn.dataset.label = original
        btn.textContent = text
        clearTimeout(btn.flashTimer)
        btn.flashTimer = setTimeout(() => { btn.textContent = original }, ms)
    }

    async function readLog(file, fallback){
        if(file == null) return fallback
        try {
            return await fsp.readFile(file, 'utf8')
        } catch {
            return fallback
        }
    }

    /**
     * @param {object} opts
     * @param {object} opts.result analyzeExit's answer.
     * @param {string|null} opts.logFile The session log.
     * @param {string[]} opts.tail The last lines of output.
     * @param {Error|null} [opts.spawnError] Java itself could not be started.
     * @param {object} [opts.java] The Java it ran on (javaruntime.ensureJava's answer).
     * @param {object} [opts.javaOptions] The release's effectiveJavaOptions.
     */
    function show({ result, logFile, tail = [], spawnError = null, java = null, javaOptions = null }){
        close()
        const startFailed = result.kind === 'startFailed' || spawnError != null
        const hint = spawnError != null ? 'java' : result.hint
        const body = hint ? t(`hint.${hint}`) : t(startFailed ? 'genericStart' : 'generic')
        const code = result.signal ? `signal ${result.signal}` : `code ${result.code}`

        const summary = result.summary
        const shown = tail.filter(l => l.trim() !== '').slice(-40)
        const report = result.crashReport ?? result.jvmCrash

        const dialog = document.createElement('div')
        dialog.className = 'dlg'
        dialog.hidden = true
        dialog.innerHTML = `
            <div class="dlg-card is-wider" data-tone="danger" role="alertdialog" aria-modal="true" aria-labelledby="crashTitle" aria-describedby="crashBody">
                ${dialogHead('error', t(startFailed ? 'kickerStart' : 'kicker'))}
                <h2 id="crashTitle" class="dlg-title">${t(startFailed ? 'titleStart' : 'title')}</h2>
                <p id="crashBody" class="dlg-body">${body}</p>
                ${java?.source === 'system' && javaOptions ? `<div class="dlg-tip" data-crash="tip"><span>${t('systemJava', { version: java.version, vendor: java.vendor ?? '' })}</span><button type="button" class="dlg-btn dlg-ghost is-small" data-crash="installJava">${t('installJava', { major: javaOptions.suggestedMajor })}</button></div>` : ''}
                ${summary ? `<div class="dlg-cause"><span class="dlg-cause-what">${escapeHtml(summary.description)}</span>${summary.exception ? `<span class="dlg-cause-why">${escapeHtml(summary.exception)}</span>` : ''}</div>` : ''}
                ${shown.length ? `<pre class="dlg-log" tabindex="0" aria-label="${t('logLabel')}">${escapeHtml(shown.join('\n'))}</pre>` : ''}
                <p class="dlg-note" data-crash="note">${escapeHtml(Lang.queryJS('landing.crash.exit', { code }))}${logFile ? ` · <a href="#" data-crash="folder">${t('openFolder')}</a>` : ''}</p>
                <div class="dlg-actions">
                    ${report ? `<button type="button" class="dlg-btn dlg-ghost" data-crash="report">${t('openReport')}</button>` : (logFile ? `<button type="button" class="dlg-btn dlg-ghost" data-crash="log">${t('openLog')}</button>` : '')}
                    ${logFile ? `<button type="button" class="dlg-btn dlg-ghost" data-crash="copy">${t('copy')}</button>` : ''}
                    ${logFile ? `<button type="button" class="dlg-btn dlg-ghost" data-crash="upload" title="${t('uploadNote')}">${t('upload')}</button>` : ''}
                    <span class="dlg-spacer"></span>
                    ${REPAIR_HINTS.has(hint) || (startFailed && hint == null) ? `<button type="button" class="dlg-btn dlg-quiet" data-crash="repair">${t('repair')}</button>` : ''}
                    ${JAVA_HINTS.has(hint) || spawnError != null ? `<button type="button" class="dlg-btn dlg-quiet" data-crash="java">${t('javaSettings')}</button>` : ''}
                    <button type="button" class="dlg-btn dlg-primary" data-crash="close">${t('close')}</button>
                </div>
            </div>`

        const $ = sel => dialog.querySelector(`[data-crash="${sel}"]`)
        const pre = dialog.querySelector('.dlg-log')

        $('close').onclick = close
        if($('report')) $('report').onclick = () => shell.openPath(report)
        if($('log')) $('log').onclick = () => shell.openPath(logFile)
        if($('folder')) $('folder').onclick = e => { e.preventDefault(); shell.showItemInFolder(logFile) }
        if($('copy')){
            $('copy').onclick = async () => {
                clipboard.writeText(await readLog(logFile, shown.join('\n')))
                flash($('copy'), Lang.queryJS('landing.crash.copied'))
            }
        }
        if($('upload')){
            const btn = $('upload')
            btn.onclick = async () => {
                btn.disabled = true
                btn.textContent = Lang.queryJS('landing.crash.uploading')
                try {
                    let text = await readLog(logFile, shown.join('\n'))
                    if(result.crashReport){
                        // The crash report usually says more than the log; send both.
                        const crash = await readLog(result.crashReport, '')
                        if(crash) text += `\n\n${'='.repeat(60)}\n${crash}`
                    }
                    const url = await uploadLog(text)
                    clipboard.writeText(url)
                    btn.textContent = Lang.queryJS('landing.crash.uploaded')
                    $('note').innerHTML = `${escapeHtml(Lang.queryJS('landing.crash.uploadedNote'))} <a href="#" data-crash="link">${escapeHtml(url)}</a>`
                    $('link').onclick = e => { e.preventDefault(); shell.openExternal(url) }
                } catch(err) {
                    log.warn('Could not upload the log.', err)
                    btn.disabled = false
                    btn.textContent = Lang.queryJS('landing.crash.upload')
                    flash(btn, Lang.queryJS('landing.crash.uploadFailed'), 2500)
                }
            }
        }
        if($('installJava')){
            const btn = $('installJava')
            btn.onclick = async () => {
                btn.disabled = true
                btn.textContent = Lang.queryJS('landing.crash.installingJava')
                try {
                    await installManagedJava({
                        dataDir: ConfigManager.getDataDirectory(),
                        javaOptions,
                        logger: log,
                        onProgress: p => {
                            if(p.phase === 'downloading' && p.total > 0){
                                btn.textContent = Lang.queryJS('landing.crash.installingJavaPercent', { percent: Math.floor(p.received / p.total * 100) })
                            } else if(p.phase === 'extracting'){
                                btn.textContent = Lang.queryJS('landing.crash.installingJava')
                            }
                        }
                    })
                    $('tip').dataset.state = 'good'
                    $('tip').querySelector('span').textContent = Lang.queryJS('landing.crash.installedJava', { major: javaOptions.suggestedMajor })
                    btn.remove()
                } catch(err) {
                    log.warn('Could not install the recommended Java.', err)
                    btn.disabled = false
                    btn.textContent = Lang.queryJS('landing.crash.installJava', { major: javaOptions.suggestedMajor })
                    flash(btn, Lang.queryJS('landing.crash.installJavaFailed'), 2500)
                }
            }
        }
        if($('repair')){
            $('repair').onclick = () => {
                close()
                if(GameState.canSwitch()) launchSelected({ repair: true })
            }
        }
        if($('java')){
            $('java').onclick = () => {
                close()
                Workspace.open('settingsNavJava')
            }
        }
        dialog.addEventListener('mousedown', e => { if(e.target === dialog) close() })
        dialog.addEventListener('keydown', e => {
            if(e.key === 'Escape'){
                e.stopPropagation()
                close()
            }
        })

        document.body.appendChild(dialog)
        current = dialog
        openDialog(dialog)
        if(pre) pre.scrollTop = pre.scrollHeight
        $('close').focus()
    }

    return { show, close }
})()
