/**
 * Short numbers for the Play button's caption: sizes, speeds, time left.
 *
 * @module launch/format
 */

/** "820 KB", "12.4 MB", "1.21 GB". */
function bytes(n){
    if(!(n > 0)) return '0 MB'
    if(n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`
    if(n < 1024 ** 3){
        const mb = n / 1024 ** 2
        return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`
    }
    return `${(n / 1024 ** 3).toFixed(2)} GB`
}

/** "12.4 MB/s". */
function rate(bps){
    return `${bytes(bps)}/s`
}

/** "0:42", "3:05", "1:02:00"; null when unknown. */
function eta(seconds){
    if(seconds == null || !Number.isFinite(seconds)) return null
    const s = Math.max(1, Math.ceil(seconds))
    const h = Math.floor(s / 3600)
    const m = Math.floor((s % 3600) / 60)
    const sec = String(s % 60).padStart(2, '0')
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`
}

/** "2 min", "1 h 4 min", "12 s": how long a session lasted. */
function duration(ms){
    const s = Math.round(ms / 1000)
    if(s < 60) return `${s} s`
    const m = Math.round(s / 60)
    if(m < 60) return `${m} min`
    return `${Math.floor(m / 60)} h ${m % 60} min`
}

module.exports = { bytes, rate, eta, duration }
