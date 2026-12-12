/**
 * 杂事随记：年龄与新鲜度的纯函数。
 * 只做计算，不碰文件；便于单测与后台复用。
 *
 * 遗忘模型（2026-12 定）：
 * - 初始寿命 15 天；优先消耗初始寿命
 * - 新鲜期 7 天：被召回/读取只统计，不延寿
 * - 首次续命 +7 天；之后每次 +2 天
 * - 续命池剩余寿命最多 15 天；不够 2 天就只补剩余额度
 * - 初始寿命归零后才开始消耗续命池
 * - 清理看“总寿命”（初始 + 续命）归零，不看初始池单池归零
 * - 超过 7 天没有续命，续命序列重置回首次
 */

export const BASE_DAYS = 15
export const FRESH_DAYS = 7
export const RENEW_FIRST_DAYS = 7
export const RENEW_STEP_DAYS = 2
export const RENEW_HORIZON_DAYS = 15
export const RENEW_RESET_DAYS = 7
export const LONG_LIVED_DAYS = 90
export const REVIEW_GRACE_DAYS = 14
export const TRASH_DAYS = 30
export const MAX_TEXT_CHARS = 60
export const MAX_TAGS = 5
export const MAX_TAG_CHARS = 16
export const RECENT_READ_DAYS = 30

const DAY_MS = 24 * 60 * 60 * 1000
const toMs = (v) => {
  if (v instanceof Date) return v.getTime()
  if (typeof v === 'number') return v
  if (typeof v === 'string' && v) return Date.parse(v)
  return NaN
}

export function daysBetween(from, to) {
  const a = toMs(from)
  const b = toMs(to)
  if (!Number.isFinite(a) || !Number.isFinite(b)) return NaN
  return (b - a) / DAY_MS
}

/** 第几次续命能加几天：首次 7 天，之后 2 天。 */
export function renewalDays(hits) {
  const n = Math.max(1, Number(hits) || 1)
  return n <= 1 ? RENEW_FIRST_DAYS : RENEW_STEP_DAYS
}

/** 初始寿命结束点。旧条目没有 baseExpiresAt 时按 createdAt + 15 天兼容。 */
export function baseExpiryAt(item) {
  const stored = toMs(item?.baseExpiresAt)
  if (Number.isFinite(stored)) return stored
  const created = toMs(item?.createdAt)
  return Number.isFinite(created) ? created + BASE_DAYS * DAY_MS : NaN
}

/** 续命池结束点；旧条目没有 renewExpiresAt 时用 expiresAt 兼容。 */
export function renewExpiryAt(item) {
  const stored = toMs(item?.renewExpiresAt)
  if (Number.isFinite(stored)) return stored
  const base = baseExpiryAt(item)
  const expires = toMs(item?.expiresAt)
  return Number.isFinite(expires) && Number.isFinite(base) ? Math.max(base, expires) : base
}

/** 计算一次续命后的两段寿命；不直接改文件。 */
export function renewalPlan(item, now = Date.now()) {
  const baseEnd = baseExpiryAt(item)
  const renewEnd = renewExpiryAt(item)
  const totalEnd = Math.max(baseEnd, renewEnd)
  if (!Number.isFinite(baseEnd) || now >= totalEnd) return null
  const lastRenew = toMs(item?.lastRenewAt)
  const reset = !Number.isFinite(lastRenew) || now - lastRenew > RENEW_RESET_DAYS * DAY_MS
  const hits = reset ? 1 : (Number(item?.renewalHits) || 0) + 1
  const step = renewalDays(hits)
  // 初始寿命没吃完时，续命池还没被消耗；吃完后才按剩余续命寿命算。
  const extensionDays = Math.max(0, (renewEnd - baseEnd) / DAY_MS)
  const remainingRenewalDays = now >= baseEnd ? Math.max(0, (renewEnd - now) / DAY_MS) : extensionDays
  const addDays = Math.max(0, Math.min(step, RENEW_HORIZON_DAYS - remainingRenewalDays))
  const capEnd = (now >= baseEnd ? now : baseEnd) + RENEW_HORIZON_DAYS * DAY_MS
  const nextRenewEnd = Math.min(capEnd, Math.max(renewEnd, baseEnd) + addDays * DAY_MS)
  return {
    baseExpiresAt: baseEnd,
    renewExpiresAt: nextRenewEnd,
    expiresAt: Math.max(baseEnd, nextRenewEnd),
    renewalHits: hits,
    lastRenewAt: new Date(now).toISOString(),
    reset,
    step,
    addDays,
  }
}

/** 总过期线（毫秒时间戳）：初始寿命与续命池取更晚者。 */
export function expiryAt(item) {
  const base = baseExpiryAt(item)
  if (!Number.isFinite(base)) return NaN
  const renew = renewExpiryAt(item)
  let expiry = Number.isFinite(renew) ? Math.max(base, renew) : base
  const extended = toMs(item?.extendedUntil)
  if (Number.isFinite(extended)) expiry = Math.max(expiry, extended)
  return expiry
}

/** 预计寿命（天）：从创建到总过期线。 */
export function lifetimeDays(item) {
  const created = toMs(item?.createdAt)
  const expiry = expiryAt(item)
  if (!Number.isFinite(created) || !Number.isFinite(expiry)) return NaN
  return (expiry - created) / DAY_MS
}

/** 是否算“长寿”，到期需要先复审。 */
export function isLongLived(item, now = Date.now()) {
  const life = lifetimeDays(item)
  if (Number.isFinite(life) && life >= LONG_LIVED_DAYS) return true
  if ((Number(item?.hits) || 0) >= 5) return true
  const last = toMs(item?.lastAccessAt)
  if (Number.isFinite(last) && (Number(item?.hits) || 0) > 0) {
    return daysBetween(last, now) <= RECENT_READ_DAYS
  }
  return false
}

/**
 * 到期分流：
 * - keep：总寿命未过期
 * - review：总寿命已过期但长寿，进 pendingReview
 * - trash：总寿命已过期且普通
 */
export function classifyExpiry(item, now = Date.now()) {
  const expiry = expiryAt(item)
  if (!Number.isFinite(expiry)) return 'trash'
  if (now < expiry) return 'keep'
  return isLongLived(item, now) ? 'review' : 'trash'
}

/** 复审截止：进复审后 14 天。 */
export function reviewDeadline(now = Date.now()) {
  return now + REVIEW_GRACE_DAYS * DAY_MS
}

/** 复审超期未处理，转清理。 */
export function reviewOverdue(item, now = Date.now()) {
  const d = toMs(item?.reviewDeadline)
  return Number.isFinite(d) && now >= d
}
