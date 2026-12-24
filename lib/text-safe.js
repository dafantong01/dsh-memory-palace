/**
 * 对任意用户/模型文本做安全截断：优先按 Unicode 字素（grapheme）计数，
 * 不拆开代理对、ZWJ 组合 emoji 或组合附加符号；不支持 Intl.Segmenter 时回退到码点。
 * 先把孤立的 UTF-16 代理字符替换为 U+FFFD，避免它们进入工具结果/会话日志后
 * 让模型请求的 JSON 失效。
 */
const graphemeSegmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null

export function sanitizeLoneSurrogates(value) {
  let out = ''
  for (const ch of String(value ?? '')) {
    const cp = ch.codePointAt(0)
    out += cp >= 0xD800 && cp <= 0xDFFF ? '\uFFFD' : ch
  }
  return out
}

export function textUnits(value) {
  const safe = sanitizeLoneSurrogates(value)
  return graphemeSegmenter
    ? Array.from(graphemeSegmenter.segment(safe), (part) => part.segment)
    : Array.from(safe)
}

export function clipCodePoints(value, max) {
  const limit = Math.max(0, Number(max) || 0)
  return textUnits(value).slice(0, limit).join('')
}
