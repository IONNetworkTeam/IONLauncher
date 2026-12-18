const test = require('node:test')
const assert = require('node:assert/strict')
const { parseRam, formatRam, ramSetting } = require('../app/assets/js/ramvalue')

test('parseRam reads gigabytes and megabytes as typed', () => {
    assert.equal(parseRam('6'), 6)
    assert.equal(parseRam('6.5G'), 6.5)
    assert.equal(parseRam(' 6,5 gb '), 6.5)
    assert.equal(parseRam('6144M'), 6)
    assert.equal(parseRam('6144 MiB'), 6)
    assert.equal(parseRam('6144'), 6)
    assert.equal(parseRam('5.5G\n'), 5.5)
    assert.equal(parseRam('6.3'), Math.round(6.3 * 1024) / 1024)
})

test('parseRam refuses anything else', () => {
    for(const s of ['', 'abc', '-2', '0', '6T', '6 G G', null, undefined]) assert.equal(parseRam(s), null, String(s))
})

test('formatRam keeps one place unless the value needs two', () => {
    assert.equal(formatRam(4), '4.0G')
    assert.equal(formatRam(5.5), '5.5G')
    assert.equal(formatRam(6.25), '6.25G')
    assert.equal(formatRam(parseRam('6.3')), '6.3G')
})

test('ramSetting writes whole gigabytes or whole megabytes', () => {
    assert.equal(ramSetting(6), '6G')
    assert.equal(ramSetting(5.5), '5632M')
    assert.equal(ramSetting(parseRam('6.3')), '6451M')
})
