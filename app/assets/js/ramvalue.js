/**
 * Memory amounts typed into the Java tab's RAM labels, and how those labels print them.
 *
 * @module ramvalue
 */

/**
 * A typed amount in gigabytes, rounded to whole megabytes, or null when it is not one.
 * '6', '6.5g', '6,5 GB' → gigabytes; '6144M', '6144 mb' → megabytes. A bare number of 256 or more
 * is read as megabytes, since nobody gives Minecraft 256 gigabytes.
 *
 * @param {string} text What was typed.
 * @returns {number | null}
 */
function parseRam(text){
    const m = String(text ?? '').trim().match(/^(\d+(?:[.,]\d+)?)\s*([gm])?(?:i?b)?$/i)
    if(!m) return null
    const n = Number(m[1].replace(',', '.'))
    const unit = m[2] ? m[2].toLowerCase() : (n >= 256 ? 'm' : 'g')
    const mb = Math.round(unit === 'm' ? n : n * 1024)
    return mb > 0 ? mb / 1024 : null
}

/** 4 → '4.0G', 5.5 → '5.5G', 6144/1024+0.25 → '6.25G': one place, or two when that is the value. */
function formatRam(gb){
    const two = Number(gb).toFixed(2)
    return (two.endsWith('0') ? Number(gb).toFixed(1) : two) + 'G'
}

/** The config form of an amount: whole gigabytes as '6G', anything else as whole megabytes. */
function ramSetting(gb){
    const mb = Math.round(gb * 1024)
    return mb % 1024 === 0 ? `${mb / 1024}G` : `${mb}M`
}

module.exports = { parseRam, formatRam, ramSetting }
