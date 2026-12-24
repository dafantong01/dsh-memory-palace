import assert from 'node:assert/strict'
import { sanitizeLoneSurrogates, clipCodePoints, textUnits } from '../lib/text-safe.js'

// A valid emoji straddling the boundary must stay whole.
const source = 'a'.repeat(199) + '🐳'
assert.equal(clipCodePoints(source, 200), source)

// ZWJ family emoji, skin tone and combining marks are single grapheme units.
const family = '👨‍👩‍👧‍👦'
const tone = '👍🏽'
const mark = 'e\u0301'
assert.equal(textUnits(family).length, 1)
assert.equal(clipCodePoints('a'.repeat(199) + family, 200), 'a'.repeat(199) + family)
assert.equal(clipCodePoints('x' + tone, 2), 'x' + tone)
assert.equal(clipCodePoints('x' + mark, 2), 'x' + mark)

// A lone surrogate is neutralized, not allowed to poison JSON.
assert.equal(sanitizeLoneSurrogates('前\ud83d后'), '前\uFFFD后')
assert.equal(sanitizeLoneSurrogates('前\udc33后'), '前\uFFFD后')
assert.equal(clipCodePoints('x\ud83dy', 2), 'x\uFFFD')

console.log('text-safe-regression: ok')
