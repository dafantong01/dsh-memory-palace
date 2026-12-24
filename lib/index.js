import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID, randomBytes, createHash } from 'node:crypto'
import { gzipSync, gunzipSync } from 'node:zlib'
import z from '@deepseek-ai/schemastery'
import {
  resolveSessionLog, decodeEvents, decompressLog, createEventStream, estimateTokens, buildTurns, writeArchive, appendMonthSummary, reconcilePendingIndex, alreadyArchived, retainedFrom, retainedFromCapped, turnBytes, turnTokens, fmtTurnSpan, detectContextWindow, fmtTime, fmtMonth,
} from './archive.js'
import { createMemoryPalaceRoute, MEMORY_PALACE_ROUTE } from './route.js'
import { createDoc, readDoc, updateDoc, removeDoc, listDocs, searchDocs, outlineDoc, addDocAttachment, addDocAttachmentPath, removeDocAttachment, readDocAttachment, transferDoc } from './docs.js'
import { ensureLayout } from './layout.js'
import { loadFamilies, familyOfSession, assignRoot, joinFamily, takeoverFamily, detachFamily, abdicateRoot, restoreAbdicatedRoot, dissolveFamily, familyStatus, pruneMissingMembers, electRoot, transferRoot, markFamilyRebuild, resolveFamilyRebuild, withFamilyFileLock, familyRebuildMaterial, familyRebuildSources, renameFamilyFolder, renameFamilyDisplayName, repairFamilyRootFolders } from './family.js'
import { expandQuery, normalizeCategory, detectCueWords } from './recall-terms.js'
import { previousMonth, pickSummaryMonths } from './summary-months.js'
import { validateSummaryKeywords } from './summary-keywords.js'
import { sanitizeLoneSurrogates, clipCodePoints } from './text-safe.js'
import { loadReminders, saveReminders, validateReminder, dueReminders, mergeByDoc, applyFire, newReminderId, resetPressureLatch, nextOccurrence } from './reminders.js'
import { addTrivia, listTrivia, readTrivia, removeTrivia, supersedeTrivia, recordAccess, ageTrivia, pendingReviewItems, keepTrivia, recallTrivia, pageTrivia, extractCaptureCandidate, withCaptureContext, planCaptureTag, matchTagPool, looksLikeCoreMemory, assessTrivia, isHighRiskCapture, isCaptureQuestion, isCaptureMetaTest, isCaptureIntent, capturePrecheck, TRIVIA_SCORE_REVIEW, TRIVIA_SCORE_DIRECT } from './trivia.js'
import { resolveCaptureEntities } from './entity-provider.js'
import { buildGraph, loadGraph, saveGraph, queryGraph, fingerprintOf, tagKey, weightOf, collectAliasCandidates, mergeAliasCandidates, MAX_QUERY_ITEMS, loadState as loadGraphState, saveState as saveGraphState } from './tag-graph.js'
import { classifyArchiveLine, isFenceLine, lineKindAllowed } from './search-blocks.js'
import { extractCandidates } from './auto-capture.js'
import { pruneTrash } from './trash.js'

export const name = 'dsh-memory-palace'

/** Cordis 服务注入：不声明 inject，ctx.tools 会报 "cannot get property tools without inject"。 */
export const inject = ['tools', 'commands', 'webServer', 'agents', 'tokenMeter']

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
}

/**
 * 全局默认配置（profile 级）。
 * 所有字段声明为 volatile：DSH 插件页只把可热更新的字段渲染成表单，读取一律走 .get()。
 * 工作区级的 memory-palace/config.json 会覆盖这里的同名项。
 */
export const Config = z.object({
  enabled: z.boolean()
    .volatile()
    .default(true)
    .description('全局总闸。默认允许，但真正生效还需要目标工作区里显式开启（memory-palace/config.json 的 enabled=true）。'),
  triggerPressure: z.number().min(0.2).max(0.95)
    .volatile()
    .default(0.6)
    .description('上下文占用估算达到该比例时触发归档（DSH 原生压缩在 80%，默认 60% 留余量）。'),
  contextWindowTokens: z.number().min(1000)
    .volatile()
    .default(1048576)
    .description('用于估算占用率的上下文窗口大小（token）。'),
  retainBytes: z.number().min(0)
    .volatile()
    .default(100000)
    .description('保留最近多少字节不归档（retainFraction<=0 时才用它）。'),
  batchByteFraction: z.number().min(0.05).max(1)
    .volatile()
    .default(0.5)
    .description('批量兜底：可归档文本量达到「无需归档量」的这个比例时，即使轮数不够最小批量也触发。'),
  retainFraction: z.number().min(0).max(0.5)
    .volatile()
    .default(0.12)
    .description('保留窗口占上下文窗口的比例上限（默认 12%，低于 DSH 压缩默认的 16% 尾部）。'),
  maxFileBytes: z.number().min(1000)
    .volatile()
    .default(5000000)
    .description('单个归档文件上限（字节）。超过会按轮次切分成 -p1、-p2 多个文件（按轮粒度：单轮超限时该轮独占一卷，可能超过上限）。'),
  enabledSessions: z.array(z.string())
    .volatile()
    .default([])
    .description('会话白名单（session id）。非空时只有这些会话可能触发，其余静默。'),
  enableSteer: z.boolean()
    .volatile()
    .default(true)
    .description('是否用 steer 注入归档提醒。关闭后只保留工具，不主动提示。'),
  compactAfterArchive: z.boolean()
    .volatile()
    .default(false)
    .description('归档后是否触发一次上下文压缩。compactNow 不接受范围，压缩引擎按 DSH 自己的保留策略决定留多少（默认约 16% 历史 + 64K 余量），与本插件的 30 轮/100KB 保留窗口无关；两者不一致时可能压掉尚未归档的近期轮次。默认关闭。'),
  archiveTailTurns: z.number().min(0).max(100)
    .volatile()
    .default(2)
    .description('勾选归档后压缩并手动归档时，保留最近多少轮不归档（默认 2）；不勾选时仍按原保留窗口。'),
  coreInjection: z.string()
    .volatile()
    .default('off')
    .description('热记忆注入开关：off / on / test。off 不注入；on 正常注入；test 仅当前会话以 [测试] 头注入。默认 off，避免与其他记忆工具重复注入。'),
  coreInjectionBudget: z.number().min(1000).max(20000)
    .volatile()
    .default(10000)
    .description('memory-core 每轮注入的 token 预算；填写/读取上限为它的 130%。总用量不足时不强行塞满。'),
  coreTierImportantTurns: z.number().min(1).max(100)
    .volatile()
    .default(5)
    .description('important 级记忆至少每隔多少轮注入一次。'),
  coreTierImportantTokens: z.number().min(0).max(200000)
    .volatile()
    .default(10000)
    .description('important 级记忆累计输出 token 阈值；与轮数任一达到即注入。'),
  coreTierNormalTurns: z.number().min(1).max(200)
    .volatile()
    .default(12)
    .description('normal 级记忆至少每隔多少轮注入一次。'),
  coreTierNormalTokens: z.number().min(0).max(500000)
    .volatile()
    .default(30000)
    .description('normal 级记忆累计输出 token 阈值；与轮数任一达到即注入。'),
  includeReasoning: z.boolean()
    .volatile()
    .default(true)
    .description('归档是否包含助手思考原文（reasoning）。关掉可避免源码片段/内部判断进入归档。'),
  checkEveryTurns: z.number().min(1)
    .volatile()
    .default(5)
    .description('每多少轮检查一次是否该归档（越小越灵敏，开销也越大）。'),
  cacheVerifyEvery: z.number().min(10).max(100)
    .volatile()
    .default(20)
    .description('缓存每写入多少次后做一次全量解压校准；默认 20。只统计实际追加/重建，不统计只读命中。'),
  minBatchTurns: z.number().min(1)
    .volatile()
    .default(10)
    .description('一次至少攒够多少轮才触发归档；不够就继续等，避免每几轮生成一个文件。'),
  selfNameSlug: z.string()
    .volatile()
    .default('assistant')
    .description('归档文件名前缀：会话模型自称的拼音（默认 assistant）。'),
  rootDirName: z.string()
    .volatile()
    .default('memory-palace')
    .description('工作区下的根目录名，必须全英文小写。'),
  enabledWorkspaces: z.array(z.string())
    .volatile()
    .default([])
    .description('只在这些工作区生效（绝对路径）。空数组 = 不启用（fail-closed），必须显式填写才会工作。'),
  injectNotice: z.boolean()
    .volatile()
    .default(true)
    .description('触发时是否注入一条极短提示，叫模型调用归档工具。'),
  triviaEnabled: z.boolean()
    .volatile()
    .default(true)
    .description('杂事随记开关：关闭后模型不能读写，已有条目照常老化清理。'),
  triviaMaxPerTurn: z.number().min(0).max(10)
    .volatile()
    .default(2)
    .description('杂事每回合最多写入几条；0 = 不限制。'),
  triviaMaxPerDay: z.number().min(0).max(200)
    .volatile()
    .default(20)
    .description('杂事每天最多写入几条；0 = 不限制。'),
  triviaInterest: z.number().min(1).max(10)
    .volatile()
    .default(5)
    .description('模型写入兴趣度 1–10；越高越愿意记录，0 情绪且低重要性的内容仍不写。'),
  triviaMentionHint: z.boolean()
    .volatile()
    .default(false)
    .description('用户消息提到已知 tag 时，注入一行“有相关杂事”的提示；默认关。'),
  triviaAutoRecall: z.boolean()
    .volatile()
    .default(true)
    .description('按当前消息自动召回少量相关杂事并注入；默认开，命中才注入。'),
  triviaAutoCapture: z.boolean()
    .volatile()
    .default(true)
    .description('自动捕获用户/外部插件的文本消息；不识别模型思考、插件注入、宿主上下文、图片/附件、网页抓取。默认开。'),
  triviaCandidateReview: z.boolean()
    .volatile()
    .default(false)
    .description('自动捕获的边界内容不直接写，只给模型候选复判；会增加 token 和一次模型决策。默认关。'),
  triviaEntityProvider: z.union([z.const('off'), z.const('remote')])
    .volatile()
    .default('off')
    .description('实体识别 provider：off=只用模型显式 entities + 结构位；remote=远程 API。默认 off。'),
  triviaEntityEndpoint: z.string()
    .volatile()
    .default('')
    .description('远程实体识别 endpoint；仅 remote 模式使用，不随配置导出。'),
  triviaEntityModel: z.string()
    .volatile()
    .default('')
    .description('远程实体识别的 model/deployment；仅 remote 模式使用。'),
  triviaEntityKey: z.string()
    .volatile()
    .default('')
    .description('远程实体识别 API key；只写不读，接口永不返回明文。'),
  triviaAutoReview: z.boolean()
    .volatile()
    .default(true)
    .description('长寿杂事到期自动续命，不默认把复审推给用户；默认开。'),
  tagGraphEnabled: z.boolean()
    .volatile()
    .default(true)
    .description('关系图谱开关：关闭后仍淡忘，但模型查询不使用。'),
  searchTurnLimit: z.number().min(1).max(30)
    .volatile()
    .default(12)
    .description('palace_search 默认按轮聚合时返回多少轮（整数，1–30）。'),
  groupByTurn: z.boolean()
    .volatile()
    .default(true)
    .description('palace_search 是否默认按轮聚合（每轮一条代表命中）。'),
  summaryFallback: z.string()
    .volatile()
    .default('own-then-family')
    .description('摘要关键词本地未命中时的回退：own-only / own-then-family / own-then-family-ask / full-search / ask-user。'),
  summaryCandidateLimitEnabled: z.boolean()
    .volatile()
    .default(true)
    .description('候选摘要是否启用硬上限：默认开启；关闭则按 nextOffset 一路翻到结束。'),
  summaryCandidateLimit: z.number().min(1).max(100)
    .volatile()
    .default(12)
    .description('旧版候选硬上限（已由保底+增量替代，仅兼容保留）。'),
  summaryCandidateExtra: z.number().min(0).max(18)
    .volatile()
    .default(6)
    .description('候选月数增量：月数上限 = 保底月数 + 本增量；0–18，默认 6（额外 2 页）。'),
  summaryCandidatePerMonth: z.number().min(1).max(6)
    .volatile()
    .default(3)
    .description('每个月最多返回几段候选摘要（1–6，默认 3）；词法打分后按分数取前几段。'),
  recallStrength: z.string()
    .volatile()
    .default('low')
    .description('回忆强度：off / low / medium / high / forced。off=只归档不读；low=优先读摘要；medium=摘要→检索→原文；high=允许递归；forced=每条用户消息后都必须检索并回报。'),
  recursionMaxDepth: z.number().min(1).max(5)
    .volatile()
    .default(1)
    .description('递归回忆的最大轮次（仅 high/forced 生效，整数 1–5）。'),
  recursionMaxWidth: z.number().min(1).max(5)
    .volatile()
    .default(1)
    .description('每轮递归最多追几个关键词（仅 high/forced 生效，整数 1–5）。旧键，等价于 recallBudgetKeywords。'),
  recallBudgetRounds: z.number().min(1).max(5)
    .volatile()
    .default(1)
    .description('回忆预算：最多几轮（仅 high/forced 生效，1–5）。只是给模型的建议上限，插件不强制执行递归。'),
  recallBudgetKeywords: z.number().min(1).max(5)
    .volatile()
    .default(1)
    .description('回忆预算：每轮最多几个关键词（仅 high/forced 生效，1–5）。同样只是建议上限。'),
})

/** 允许工作区级覆盖的键：enabled 也开放，工作区配置文件就是开关。 */
const OVERRIDABLE = [
  'enabled', 'triggerPressure', 'contextWindowTokens', 'retainFraction', 'batchByteFraction', 'retainBytes', 'maxFileBytes',
  'checkEveryTurns', 'minBatchTurns', 'selfNameSlug', 'injectNotice', 'triviaEnabled', 'triviaMaxPerTurn', 'triviaMaxPerDay', 'triviaInterest', 'triviaMentionHint', 'triviaAutoRecall', 'triviaAutoCapture', 'triviaCandidateReview', 'triviaEntityProvider', 'triviaEntityEndpoint', 'triviaEntityModel', 'triviaEntityKey', 'triviaAutoReview', 'tagGraphEnabled', 'includeReasoning', 'compactAfterArchive', 'archiveTailTurns', 'cacheVerifyEvery',
  'coreInjection', 'coreInjectionBudget',
  'coreTierImportantTurns', 'coreTierImportantTokens', 'coreTierNormalTurns', 'coreTierNormalTokens',
  'searchTurnLimit', 'groupByTurn', 'summaryFallback', 'summaryCandidateLimitEnabled', 'summaryCandidateLimit', 'summaryCandidateExtra', 'summaryCandidatePerMonth', 'recallStrength', 'recursionMaxDepth', 'recursionMaxWidth',
  'recallBudgetRounds', 'recallBudgetKeywords',
]

const archiveIndexCache = new Map()
// 首屏重复请求保护；正常翻页用无状态 cursor，不依赖这里。
const summaryFirstPageState = new Map()
const SUMMARY_FIRST_PAGE_TTL_MS = 5 * 60 * 1000
const summaryUsedCursors = new Map()
// 关键词零命中计数：同一会话同一个词最多再试 2 次，第 3 次零命中就停。
const keywordMissBySid = new Map()
function noteKeywordMiss(sid, keyword) {
  const key = `${sid}|${String(keyword || '').toLowerCase()}`
  const cur = keywordMissBySid.get(key) || { n: 0, at: 0 }
  if (Date.now() - cur.at > 10 * 60 * 1000) cur.n = 0
  cur.n += 1
  cur.at = Date.now()
  keywordMissBySid.set(key, cur)
  if (keywordMissBySid.size > 500) keywordMissBySid.delete(keywordMissBySid.keys().next().value)
  return cur.n
}
function clearKeywordMiss(sid, keyword) {
  keywordMissBySid.delete(`${sid}|${String(keyword || '').toLowerCase()}`)
}
const archiveCompactPending = new Set()

function queueCompactAfterArchive(ctx, agent, sid) {
  const debug = {}
  let agents = null
  try { agents = ctx.get('agents'); debug.agents = Boolean(agents) } catch (err) { debug.agentsError = String(err?.message ?? err) }
  let initiator = null
  try { initiator = agents?.requireInitiator?.() || null; debug.initiator = Boolean(initiator) } catch (err) { debug.initiatorError = String(err?.message ?? err) }
  let compaction = null
  let source = ''
  const candidates = [
    ['agent.ctx', () => agent?.ctx?.get?.('compaction')],
    ['initiator.ctx', () => initiator?.ctx?.get?.('compaction')],
    ['plugin.ctx', () => ctx.get('compaction')],
  ]
  for (const [name, get] of candidates) {
    try {
      const found = get()
      if (found && typeof found.compactNow === 'function') { compaction = found; source = name; break }
    } catch (err) {
      debug[`${name}Error`] = String(err?.message ?? err)
    }
  }
  debug.source = source
  const commandExecute = typeof ctx.commands?.execute === 'function'
  debug.command = commandExecute
  if (!compaction && !commandExecute) {
    debug.agentHasCtx = Boolean(agent?.ctx)
    debug.initiatorHasCtx = Boolean(initiator?.ctx)
    debug.whenIdle = typeof agent?.whenIdle
    return { ok: false, reason: 'compaction 服务与 /compact 命令都不可用', debug }
  }
  if (!agent || typeof agent.whenIdle !== 'function') return { ok: false, reason: 'agent.whenIdle 不可用', debug }
  if (archiveCompactPending.has(sid)) return { ok: true, pending: true, debug }
  archiveCompactPending.add(sid)
  const run = async () => {
    const signal = AbortSignal.timeout(180000)
    try {
      await agent.whenIdle()
      if (compaction) {
        await compaction.compactNow(agent, signal, randomUUID())
        safeLog(ctx, 'compaction finished after archive via service')
      } else {
        // 官方命令通道：与用户输入 /compact 同一条链路，会留下 command/run + command/done。
        const execution = await ctx.commands.execute(agent, '/compact', [], signal)
        if (!execution) throw new Error('/compact command unavailable')
        safeLog(ctx, 'compaction finished after archive via /compact command')
      }
    } catch (err) {
      safeLog(ctx, 'compaction skipped: ' + (err?.message ?? String(err)))
    } finally {
      archiveCompactPending.delete(sid)
    }
  }
  setTimeout(run, 0)
  return { ok: true, via: compaction ? source : 'command', debug }
}

/** 某个年月下已经存在的分类目录。 */
function archiveCategoriesInMonth(cwd, cfg, month = fmtMonth(Date.now())) {
  const dir = path.join(cfg.dir, month)
  if (!fs.existsSync(dir)) return null
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('_') && !d.name.startsWith('.'))
    .map((d) => d.name)
    .sort()
}

/** 按被归档轮次所属年月取分类；旧轮次看旧月，当月轮次看当月。 */
function existingArchiveCategories(cwd, cfg, turns, fromTurn, toTurn) {
  const months = new Set()
  for (const t of turns || []) {
    const turn = Number(t?.turn)
    if (!Number.isFinite(turn) || turn < fromTurn || turn > toTurn) continue
    const at = t?.startedAt || t?.startedAtMs || t?.time || t?.endedAt
    if (at) months.add(fmtMonth(at))
  }
  if (months.size === 0) return ''
  const out = []
  for (const month of [...months].sort()) {
    const cats = archiveCategoriesInMonth(cwd, cfg, month)
    if (cats?.length) out.push(`${month}: ${cats.slice(0, 30).join('、')}${cats.length > 30 ? '…' : ''}`)
  }
  return out.join('；')
}

function readArchiveIndexCached(dir) {
  const file = path.join(dir, 'index.jsonl')
  const st = fs.statSync(file)
  const hit = archiveIndexCache.get(dir)
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit
  let badLines = 0
  const rows = stripBom(fs.readFileSync(file, 'utf8')).split('\n').filter(Boolean).map((line) => {
    try { return JSON.parse(line) } catch { badLines++; return null }
  }).filter(Boolean)
  const value = { mtimeMs: st.mtimeMs, size: st.size, rows, badLines }
  archiveIndexCache.set(dir, value)
  return value
}

function resolveScopeTargets(cwd, cfg, sid, scope = 'own') {
  const ownFolder = cfg.folder || cfg.name
  const map = loadNsMap(cwd, cfg.rootDirName)
  const targets = new Map()
  const add = (folder, extra = null) => {
    const f = String(folder || '')
    if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{0,31}$/.test(f)) return
    const dir = path.join(cwd, cfg.rootDirName, f)
    if (fs.existsSync(path.join(dir, 'index.jsonl'))) targets.set(f, { folder: f, dir, ...(extra || {}) })
  }
  if (scope === 'workspace') {
    add(ownFolder)
    for (const f of Object.values(map)) add(f)
  } else if (scope === 'family') {
    add(ownFolder)
    const st = familyStatus(cwd, sid)
    const fam = st?.membership?.family
    if (fam) {
      add(map[fam.rootSessionId] || fam.rootFolder)
      for (const m of fam.members || []) add(map[m.sessionId] || m.folder)
    }
  } else {
    add(ownFolder)
    // 分支会话自己的 scope 也包含继承链上的源归档；源目录缺失时只是读不到，不影响自己归档。
    for (const entry of readForkChain(cwd, cfg.rootDirName, sid)) {
      if (entry.folder !== ownFolder) add(entry.folder, { inheritedRanges: entry.inheritedRanges })
    }
  }
  return { ok: true, scope, targets: [...targets.values()] }
}

function stripBom(s) {
  return String(s ?? '').replace(/^\uFEFF/, '')
}

/** 读取一个 volatile 配置的当前值（每次调用都取最新）。 */
function makeReader(config) {
  return (name) => {
    const v = config?.[name]
    if (v && typeof v.get === 'function') {
      try { return v.get() } catch { return undefined }
    }
    return v
  }
}

/**
 * 写 inbox 前的形状校验。
 * 事故教训：steer() 只接受 UserMessage 对象，传字符串会写坏 agent/inbox/spliced，
 * 让会话加载失败。校验不过就绝对不写。
 */
export function assertUserMessage(m) {
  if (!m || typeof m !== 'object') throw new Error('steer 需要 UserMessage 对象，收到 ' + typeof m)
  if (typeof m.id !== 'string' || !m.id) throw new Error('UserMessage 缺 id')
  if (m.role !== 'user') throw new Error('UserMessage.role 必须是 user')
  if (!Array.isArray(m.content) || m.content.length === 0) throw new Error('UserMessage.content 必须是非空数组')
  for (const b of m.content) {
    if (!b || typeof b !== 'object' || typeof b.type !== 'string') throw new Error('content 块非法')
    if (b.type === 'text' && typeof b.text !== 'string') throw new Error('text 块必须带字符串 text')
  }
  if (!m.source || typeof m.source !== 'object' || typeof m.source.kind !== 'string' || m.source.kind === 'plugin') throw new Error('UserMessage.source 必须是带 kind 的对象')
  return m
}

/** 插件内部日志，任何情况下都不抛出。 */
function safeLog(ctx, msg) {
  try { ctx?.logger?.warn?.('[dsh-memory-palace] ' + msg) } catch { /* ignore */ }
}

const jsonReadCache = new Map()
/** 配置读取缓存：mtime+size 不变就不重复解析；文件被写后自动失效。 */
function readJsonCached(file) {
  try {
    const st = fs.statSync(file)
    const hit = jsonReadCache.get(file)
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.value
    const value = JSON.parse(fs.readFileSync(file, 'utf8'))
    jsonReadCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, value })
    if (jsonReadCache.size > 200) jsonReadCache.delete(jsonReadCache.keys().next().value)
    return value
  } catch {
    jsonReadCache.delete(file)
    return null
  }
}

/** 读工作区级配置（现在只当“新会话的默认值”）；不存在或损坏时返回空对象。 */
function loadWorkspaceConfig(cwd, rootDirName) {
  try {
    const raw = readJsonCached(path.join(cwd, rootDirName, 'config.json'))
    if (!raw || typeof raw !== 'object') return {}
    const out = {}
    for (const k of OVERRIDABLE) if (raw[k] !== undefined) out[k] = raw[k]
    return out
  } catch {
    return {}
  }
}

/** 根目录名只接受英文小写 slug，防止把归档写到工作区外。 */
function safeRootDirName(name) {
  const s = String(name ?? '')
  return /^[a-z][a-z0-9-]{1,63}$/.test(s) ? s : 'memory-palace'
}

/**
 * 记忆命名：英文（大小写均可）+ 数字 + 空格 + 下划线 + 连字符，1–32 位。
 * 首尾不允许空格；中文与路径分隔符一律拒绝。
 */
function sanitizeName(input) {
  const raw = String(input ?? '')
  if (!raw.trim()) return { ok: true, name: '' }
  if (raw !== raw.trim()) return { ok: false, error: '名字的首尾不能有空格' }
  if (raw.length > 32) return { ok: false, error: '名字最长 32 个字符' }
  if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{0,31}$/.test(raw)) {
    return { ok: false, error: '名字只能用英文（大小写均可）、数字、空格、下划线、连字符；不能中文，首尾不能是空格或符号' }
  }
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(raw)) return { ok: false, error: '这是 Windows 保留名，换一个' }
  return { ok: true, name: raw }
}

function nsMapPath(cwd, rootDirName) {
  return path.join(cwd, rootDirName, '.namespaces.json')
}

function loadNsMap(cwd, rootDirName) {
  try {
    const raw = JSON.parse(fs.readFileSync(nsMapPath(cwd, rootDirName), 'utf8'))
    return raw && typeof raw === 'object' ? raw : {}
  } catch {
    return {}
  }
}

function saveNsMap(cwd, rootDirName, map) {
  const dir = path.join(cwd, rootDirName)
  fs.mkdirSync(dir, { recursive: true })
  const file = nsMapPath(cwd, rootDirName)
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(map, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

/** 本会话的命名空间目录：命名后 = 名字，未命名 = 会话ID。 */
function nsFor(cwd, rootDirName, sid) {
  const map = loadNsMap(cwd, rootDirName)
  const raw = sid ? map[sid] : undefined
  // map 里的值也要校验：手改 map 不能把读写导向 rootDirName 之外。
  const safe = typeof raw === 'string' && /^[A-Za-z0-9][A-Za-z0-9 _-]{0,31}$/.test(raw) ? raw : null
  const folder = safe || sid || '_no-session'
  return { folder, dir: path.join(cwd, rootDirName, folder), map }
}

const FORK_LINK_FILE = 'archive-link.json'

function forkLinkPath(cwd, rootDirName, sid) {
  return path.join(nsFor(cwd, rootDirName, sid).dir, FORK_LINK_FILE)
}

function readForkLink(cwd, rootDirName, sid) {
  try {
    const raw = JSON.parse(fs.readFileSync(forkLinkPath(cwd, rootDirName, sid), 'utf8'))
    if (!raw || raw.version !== 1 || typeof raw.sourceFolder !== 'string') return null
    if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{0,31}$/.test(raw.sourceFolder)) return null
    return raw
  } catch {
    return null
  }
}

/**
 * 沿 archive-link 逐层回溯。每层只用该层建链时的 index 快照，
 * 因此 B2 能读到 A，但不会读到 A 在 B1/B2 建链之后新归档的内容。
 */
function readForkChain(cwd, rootDirName, sid) {
  const map = loadNsMap(cwd, rootDirName)
  const out = []
  const seen = new Set([String(sid)])
  let cur = String(sid)
  while (out.length < 12) {
    const link = readForkLink(cwd, rootDirName, cur)
    if (!link) break
    // 源会话改过记忆命名时，旧目录名会失效；优先用 sourceSessionId 追当前映射。
    const mapped = link.sourceSessionId ? map[link.sourceSessionId] : null
    const folder = mapped && /^[A-Za-z0-9][A-Za-z0-9 _-]{0,31}$/.test(mapped) ? mapped : link.sourceFolder
    if (out.some((x) => x.folder === folder)) break
    out.push({
      folder,
      sourceSessionId: link.sourceSessionId || null,
      rows: Array.isArray(link.index) ? link.index : [],
      inheritedRanges: mergeTurnRanges(link.inheritedRanges),
    })
    const sourceSid = link.sourceSessionId || Object.keys(map).find((k) => map[k] === folder)
    if (!sourceSid || seen.has(sourceSid)) break
    seen.add(sourceSid)
    cur = sourceSid
  }
  return out
}

function mergeTurnRanges(ranges) {
  const list = (Array.isArray(ranges) ? ranges : [])
    .map((r) => [Number(r?.[0]), Number(r?.[1])])
    .filter(([a, b]) => Number.isInteger(a) && Number.isInteger(b) && a >= 1 && a <= b)
    .sort((x, y) => x[0] - y[0] || x[1] - y[1])
  const out = []
  for (const [a, b] of list) {
    const last = out[out.length - 1]
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b)
    else out.push([a, b])
  }
  return out
}

function forkInheritedRanges(cwd, rootDirName, sid) {
  const list = []
  for (const entry of readForkChain(cwd, rootDirName, sid)) {
    list.push(...entry.inheritedRanges)
    for (const r of entry.rows) list.push([Number(r.fromTurn), Number(r.toTurn)])
  }
  return mergeTurnRanges(list)
}

function forkLinkStatus(cwd, rootDirName, sid) {
  const link = readForkLink(cwd, rootDirName, sid)
  if (!link) return { linked: false, verdict: 'no_link' }
  const chain = readForkChain(cwd, rootDirName, sid)
  const folder = chain[0]?.folder || link.sourceFolder
  const sourceDir = path.join(cwd, rootDirName, folder)
  const sourceExists = fs.existsSync(sourceDir)
  const indexExists = fs.existsSync(path.join(sourceDir, 'index.jsonl'))
  let verdict = 'ok'
  if (!sourceExists) verdict = 'source_missing'
  else if (!indexExists) verdict = 'index_missing'
  return {
    linked: true,
    sourceFolder: folder,
    sourceExists,
    indexExists,
    inheritedRanges: mergeTurnRanges(chain.flatMap((e) => e.inheritedRanges)),
    indexRows: chain.reduce((n, e) => n + e.rows.length, 0),
    verdict,
  }
}

function readArchiveRows(dir) {
  const file = path.join(dir, 'index.jsonl')
  if (!fs.existsSync(file)) return []
  return stripBom(fs.readFileSync(file, 'utf8')).split('\n').filter(Boolean).map((line) => {
    try { return JSON.parse(line) } catch { return null }
  }).filter((r) => r && Number.isInteger(Number(r.fromTurn)) && Number.isInteger(Number(r.toTurn))
    && Number(r.fromTurn) >= 1 && Number(r.toTurn) >= Number(r.fromTurn) && typeof r.file === 'string')
}

/** 分支建链：只记录源归档的索引和区间，不复制归档文件。 */
function writeForkArchiveLink(cwd, rootDirName, branchSid, sourceFolder, sourceSessionId = null) {
  if (!branchSid || !sourceFolder) return false
  const branchDir = nsFor(cwd, rootDirName, branchSid).dir
  const target = path.join(branchDir, FORK_LINK_FILE)
  if (fs.existsSync(target)) return true
  const sourceDir = path.join(cwd, rootDirName, sourceFolder)
  const rows = readArchiveRows(sourceDir)
  if (rows.length === 0) return false
  const index = rows.map((r) => ({
    file: r.file,
    category: r.category,
    fromTurn: Number(r.fromTurn),
    toTurn: Number(r.toTurn),
    startTime: r.startTime,
    endTime: r.endTime,
    bytes: Number(r.bytes) || 0,
  }))
  const link = {
    version: 1,
    sourceFolder,
    sourceSessionId: sourceSessionId ? String(sourceSessionId) : null,
    createdAt: new Date().toISOString(),
    inheritedRanges: mergeTurnRanges(index.map((r) => [r.fromTurn, r.toTurn])),
    index,
  }
  fs.mkdirSync(branchDir, { recursive: true })
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, JSON.stringify(link, null, 2), 'utf8')
  fs.renameSync(tmp, target)
  return true
}


/** 读本会话的配置文件（命名空间目录下）。 */
function loadSessionConfig(cwd, rootDirName, sid) {
  const { dir } = nsFor(cwd, rootDirName, sid)
  try {
    const raw = readJsonCached(path.join(dir, 'config.json'))
    if (!raw || typeof raw !== 'object') return {}
    const out = {}
    for (const k of OVERRIDABLE) if (raw[k] !== undefined) out[k] = raw[k]
    if (typeof raw.name === 'string') out.name = raw.name
    return out
  } catch {
    return {}
  }
}

/** 每个工作区只做一次布局迁移；失败不阻断读取，但会在事件里留记录。 */
const layoutChecked = new Set()
function ensureWorkspaceLayout(cwd) {
  if (!cwd || layoutChecked.has(cwd)) return
  try {
    const r = ensureLayout(cwd)
    if (r.ok) {
      layoutChecked.add(cwd)
      if (r.moved?.length) recordEvent('layout-migrated', `${cwd} · ${r.moved.length} 个目录`)
    } else {
      recordEvent('layout-migration-failed', `${cwd} · ${r.error || 'unknown'}`)
    }
  } catch (err) {
    recordEvent('layout-migration-failed', `${cwd} · ${String(err?.message ?? err)}`)
  }
}

/** 合并：全局默认 ← 工作区默认 ← 本会话配置；并附上命名空间信息。 */
function resolveConfig(read, cwd, sid) {
  if (cwd) ensureWorkspaceLayout(cwd)
  const rootDirName = safeRootDirName(read('rootDirName'))
  const globalEnabled = read('enabled') !== false
  const ws = cwd ? loadWorkspaceConfig(cwd, rootDirName) : {}
  const base = {
    enabled: globalEnabled,
    triggerPressure: Number(read('triggerPressure') ?? 0.6),
    contextWindowTokens: Number(read('contextWindowTokens') ?? 1048576),
    retainBytes: Number(read('retainBytes') ?? 100000),
    retainFraction: Number(read('retainFraction') ?? 0.12),
    batchByteFraction: Number(read('batchByteFraction') ?? 0.5),
    maxFileBytes: Number(read('maxFileBytes') ?? 5000000),
    checkEveryTurns: Number(read('checkEveryTurns') ?? 5),
  cacheVerifyEvery: Number(read('cacheVerifyEvery') ?? 20),
    minBatchTurns: Number(read('minBatchTurns') ?? 10),
    selfNameSlug: String(read('selfNameSlug') ?? 'assistant'),
    rootDirName,
    enabledWorkspaces: read('enabledWorkspaces') ?? [],
    enabledSessions: read('enabledSessions') ?? [],
    enableSteer: read('enableSteer') !== false,
    includeReasoning: read('includeReasoning') !== false,
    compactAfterArchive: read('compactAfterArchive') === true,
    // 固定 2：这是“彻底压缩前保留的轮数”，不是“压缩后剩几轮”，不开放给用户改。
    archiveTailTurns: 2,
    coreInjection: String(read('coreInjection') ?? 'off'),
    coreInjectionBudget: Number(read('coreInjectionBudget') ?? 10000),
    coreTierImportantTurns: Number(read('coreTierImportantTurns') ?? 5),
    coreTierImportantTokens: Number(read('coreTierImportantTokens') ?? 10000),
    coreTierNormalTurns: Number(read('coreTierNormalTurns') ?? 12),
    coreTierNormalTokens: Number(read('coreTierNormalTokens') ?? 30000),
    injectNotice: Boolean(read('injectNotice')),
    triviaEnabled: read('triviaEnabled') !== false,
    triviaMaxPerTurn: Math.min(Math.max(Number(read('triviaMaxPerTurn') ?? 2), 0), 10),
    triviaMaxPerDay: Math.min(Math.max(Number(read('triviaMaxPerDay') ?? 20), 0), 200),
  triviaInterest: Math.min(Math.max(Number(read('triviaInterest') ?? 5), 1), 10),
  triviaMentionHint: read('triviaMentionHint') === true,
  triviaAutoRecall: read('triviaAutoRecall') !== false,
  triviaAutoCapture: read('triviaAutoCapture') !== false,
  triviaCandidateReview: read('triviaCandidateReview') === true,
  triviaEntityProvider: ['off', 'remote'].includes(read('triviaEntityProvider')) ? read('triviaEntityProvider') : 'off',
  triviaEntityEndpoint: String(read('triviaEntityEndpoint') || ''),
  triviaEntityModel: String(read('triviaEntityModel') || ''),
  triviaEntityKey: String(read('triviaEntityKey') || ''),
  triviaAutoReview: read('triviaAutoReview') !== false,
    tagGraphEnabled: read('tagGraphEnabled') !== false,
    searchTurnLimit: Number(read('searchTurnLimit') ?? 12),
    groupByTurn: read('groupByTurn') !== false,
    summaryFallback: ['own-only', 'own-then-family', 'own-then-family-ask', 'full-search', 'ask-user'].includes(String(read('summaryFallback')))
      ? String(read('summaryFallback'))
      : 'own-then-family',
    summaryCandidateLimitEnabled: read('summaryCandidateLimitEnabled') !== false,
    summaryCandidateLimit: Math.min(Math.max(Number(read('summaryCandidateLimit') ?? 12), 1), 100),
    summaryCandidateExtra: Math.min(Math.max(Number(read('summaryCandidateExtra') ?? 6), 0), 18),
    summaryCandidatePerMonth: Math.min(Math.max(Number(read('summaryCandidatePerMonth') ?? 3), 1), 6),
    recallStrength: String(read('recallStrength') ?? 'low'),
    workspaceEnabled: ws.enabled === true,
  }
  const cfg = Object.assign(base, ws)
  const sess = cwd ? loadSessionConfig(cwd, rootDirName, sid) : {}
  Object.assign(cfg, sess)
  cfg.docFilters = {
    enabled: sess.docFilters?.enabled !== false,
    disabled: sess.docFilters?.disabled !== false,
    archived: sess.docFilters?.archived !== false,
  }
  // 预算：会话里的新键 > 会话里的旧键 > 全局默认；两个名字始终同步，避免新键默认值盖住旧键。
  const budgetRounds = sess.recallBudgetRounds ?? sess.recursionMaxDepth
  const budgetWidth = sess.recallBudgetKeywords ?? sess.recursionMaxWidth
  cfg.recallBudgetRounds = Number(budgetRounds ?? read('recallBudgetRounds') ?? 1)
  cfg.recallBudgetKeywords = Number(budgetWidth ?? read('recallBudgetKeywords') ?? 1)
  cfg.recursionMaxDepth = cfg.recallBudgetRounds
  cfg.recursionMaxWidth = cfg.recallBudgetKeywords
  const ns = cwd ? nsFor(cwd, rootDirName, sid) : null
  cfg.name = typeof sess.name === 'string' ? sess.name : ''
  cfg.folder = ns ? ns.folder : ''
  cfg.dir = ns ? ns.dir : ''
  cfg.nsMismatch = Boolean(cfg.name && cfg.folder && cfg.name.toLowerCase() !== String(cfg.folder).toLowerCase())
  const famLoaded = cwd ? loadFamilies(cwd) : { ok: false, state: { families: {} } }
  const membership = famLoaded.ok ? familyOfSession(famLoaded.state, sid) : null
  const familyActive = Boolean(membership && membership.family.status === 'active')
  cfg.familyId = familyActive ? membership.family.familyId : ''
  cfg.familyRole = familyActive ? membership.role : 'independent'
  cfg.familyStatus = membership?.family.status || ''
  cfg.familyRootSessionId = familyActive ? membership.family.rootSessionId : ''
  cfg.familyRootFolder = familyActive ? membership.family.rootFolder : ''
  cfg.coreFolder = familyActive && membership.role === 'child' ? membership.family.rootFolder : cfg.folder
  cfg.coreReadOnly = familyActive && membership.role === 'child'
  cfg.hasSession = Boolean(sid)
  cfg.sessionEnabled = sess.enabled === true
  // 文件名前缀：会话显式设置 > 跟随记忆名 > 全局默认。
  // 记忆名可能带空格/大小写，落成文件名时把空格换成连字符。
  const safeSlug = (s) => String(s ?? '').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'session'
  if (sess.selfNameSlug) {
    cfg.selfNameSlug = safeSlug(sess.selfNameSlug)
  } else if (cfg.name) {
    cfg.selfNameSlug = safeSlug(cfg.name)
  } else {
    cfg.selfNameSlug = safeSlug(cfg.selfNameSlug)
  }
  // 真正生效：全局总闸 + 本会话开关 + 已命名（未命名不归档）
  cfg.globalEnabled = globalEnabled
  cfg.enabled = globalEnabled && cfg.enabled !== false
  cfg.active = Boolean(cfg.enabled) && cfg.sessionEnabled
  const rawInjection = Object.prototype.hasOwnProperty.call(sess, 'coreInjection') ? String(sess.coreInjection) : ''
  const validMode = (v) => ['off', 'on', 'test'].includes(String(v)) ? String(v) : 'off'
  const childInherit = familyActive && membership.role === 'child'
    && (rawInjection === 'inherit' || rawInjection === '')
  let effectiveInjection = validMode(rawInjection || cfg.coreInjection)
  if (childInherit) {
    try {
      const rootSess = cwd ? loadSessionConfig(cwd, rootDirName, membership.family.rootSessionId) : {}
      effectiveInjection = validMode(rootSess.coreInjection)
    } catch { effectiveInjection = 'off' }
  }
  cfg.coreInjectionSetting = childInherit ? 'inherit' : validMode(rawInjection || cfg.coreInjection)
  cfg.coreInjection = effectiveInjection
  cfg.coreInjectionBudget = Math.min(Math.max(Math.floor(Number(cfg.coreInjectionBudget) || 10000), 1000), 20000)
  cfg.coreTierImportantTurns = Math.min(Math.max(Math.floor(Number(cfg.coreTierImportantTurns) || 5), 1), 100)
  cfg.coreTierImportantTokens = Math.min(Math.max(Math.floor(Number(cfg.coreTierImportantTokens) || 10000), 0), 200000)
  cfg.coreTierNormalTurns = Math.min(Math.max(Math.floor(Number(cfg.coreTierNormalTurns) || 12), 1), 200)
  cfg.coreTierNormalTokens = Math.min(Math.max(Math.floor(Number(cfg.coreTierNormalTokens) || 30000), 0), 500000)
  cfg.cacheVerifyEvery = Math.min(Math.max(Number(cfg.cacheVerifyEvery) || 20, 10), 100)
  return cfg
}

/** 统一生效门：把全局/会话/命名/提示开关收成一处，返回“为什么没生效”。 */
function gateState(cfg) {
  const reasons = []
  if (!cfg.enabled) reasons.push('全局总闸关闭')
  if (!cfg.sessionEnabled) reasons.push('本会话开关关闭')
  if (!cfg.name) reasons.push('未命名（不会归档）')
  const active = reasons.length === 0
  const steer = active && cfg.enableSteer !== false && cfg.injectNotice !== false
  return { active, steer, reasons }
}

/** 本会话是否启用：全局总闸 + 会话开关 + 工具可见性 + 可选白名单。 */
function isActiveFor(ctx, cfg, agent) {
  const gate = gateState(cfg)
  if (!gate.active) return false
  let visible = true
  try {
    const globalTool = typeof ctx.tools.get === 'function' ? ctx.tools.get('palace_archive') : undefined
    if (globalTool) {
      visible = Boolean(ctx.tools.get('palace_archive', agent.ctx))
    } else if (typeof ctx.tools.schemas === 'function') {
      const schemas = ctx.tools.schemas(agent.ctx)
      if (Array.isArray(schemas)) visible = schemas.some((s) => s?.name === 'palace_archive')
    }
  } catch {
    visible = false
  }
  if (!visible) return false
  // 可选白名单：填了就再收紧一层；空数组不拦人。
  const list = cfg.enabledWorkspaces
  if (Array.isArray(list) && list.length > 0) {
    const cwd = String(agent?.session?.header?.cwd ?? '')
    if (!list.some((p) => p && cwd.toLowerCase().startsWith(String(p).toLowerCase()))) return false
  }
  const sessions = cfg.enabledSessions
  if (Array.isArray(sessions) && sessions.length > 0) {
    const sid = String(agent?.session?.header?.id ?? '')
    if (!sessions.includes(sid)) return false
  }
  return true
}

function sessionIdOf(agent) {
  return agent?.session?.header?.id ?? agent?.session?.id ?? null
}

/** 子智能体会话：不归档、不主动 steer（它们不是主线上下文，只保留任务与结果）。 */
const USER_SOURCE_KINDS = new Set(['user', 'web', 'desktop', 'composer', 'chat', 'client'])

function inboundSpeakerLabel(inbound, lastUser) {
  if (inbound === lastUser) return '主用户'
  const source = inbound?.source || {}
  const kind = String(source.kind || '')
  if (USER_SOURCE_KINDS.has(kind)) return '主用户'
  const candidates = [
    source.name, source.nickname, source.nickName, source.userName, source.username,
    source.senderName, source.sender?.name, source.sender?.nickname,
    source.author?.name, source.author?.nickname,
    source.meta?.name, source.metadata?.name, source.metadata?.nickname,
    inbound?.senderName, inbound?.sender?.name, inbound?.author?.name,
  ]
  const name = candidates.find((v) => typeof v === 'string' && v.trim() && v.trim().length <= 32)
    return name ? clipCodePoints(String(name).trim(), 16) : '外部用户'
}

function isSubagentSession(agent) {
  const h = agent?.session?.header ?? {}
  return Number(h.delegationDepth ?? 0) > 0
    || Boolean(h.parentSessionId)
    || h.subagent === true
    || String(h.id ?? '').startsWith('subagent-')
}

let pluginCtx = null
let pluginRead = null
let agentPresetsRegistry = null
const chatModeBySid = new Map()
const allMemoryToolNames = new Set()
const toolRestrictionDisposers = new Map()

function sessionPreset(session) {
  try {
    const registry = agentPresetsRegistry || pluginCtx?.get?.('agentPresets')
    const preset = registry?.presetForSession?.(session)
    if (preset !== undefined && preset !== null) return String(preset)
  } catch { /* 旧宿主没有 agentPresets 时退回 header */ }
  const sid = String(session?.header?.id ?? session?.id ?? '')
  if (sid && chatModeBySid.has(sid)) return chatModeBySid.get(sid)
  return String(session?.header?.agentPreset ?? '')
}

function isChatModeAgent(agent) {
  return sessionPreset(agent?.session) === 'chat'
}

async function isChatModeSession(sid) {
  if (!sid) return false
  try {
    const log = resolveSessionLog(sid)
    if (!log) return false
    const events = await peekSessionEvents(log)
    const selected = [...events].reverse().find((e) => e?.type === 'agent-preset/selected')
    const header = events.find((e) => e?.type === 'session')
    const preset = selected?.data?.agentPreset ?? header?.agentPreset ?? ''
    if (sid) chatModeBySid.set(String(sid), String(preset))
    return String(preset) === 'chat'
  } catch {
    return false
  }
}

const CHAT_MEMORY_TOOLS = new Set(['palace_turns', 'palace_archive', 'palace_search', 'palace_summary', 'palace_read', 'memory_core_read'])

async function toolAvailable(read, exec, toolName) {
  const agent = exec?.agent
  const cwd = String(agent?.session?.header?.cwd ?? '')
  const sid = sessionIdOf(agent)
  if (!cwd || !sid) return false
  try {
    const cfg = resolveConfig(read, cwd, sid)
    if (!cfg.enabled || !cfg.sessionEnabled) return false
    if (isChatModeAgent(agent)) return CHAT_MEMORY_TOOLS.has(toolName)
    if (!agentPresetsRegistry && !chatModeBySid.has(String(sid))
      && String(agent?.session?.header?.agentPreset ?? '') === 'standard') {
      const isChat = await isChatModeSession(sid)
      if (isChat) return CHAT_MEMORY_TOOLS.has(toolName)
    }
    return true
  } catch {
    return false
  }
}

function registerGatedTool(ctx, read, def) {
  const toolName = String(def?.name || '')
  if (toolName) allMemoryToolNames.add(toolName)
  return ctx.tools.register(def, { when: (exec) => toolAvailable(read, exec, toolName) })
}

async function refreshAgentToolRestriction(agent) {
  const sid = String(sessionIdOf(agent) || '')
  if (!sid || !agent?.ctx?.tools?.restrict) return
  const previous = toolRestrictionDisposers.get(sid)
  if (previous) {
    try { previous() } catch { /* ignore */ }
    toolRestrictionDisposers.delete(sid)
  }
  const cwd = String(agent?.session?.header?.cwd ?? '')
  if (!cwd || !pluginRead) return
  try {
    const cfg = resolveConfig(pluginRead, cwd, sid)
    let chat = isChatModeAgent(agent)
    if (!agentPresetsRegistry && !chatModeBySid.has(sid)) chat = await isChatModeSession(sid)
    let deny = []
    if (!cfg.enabled || !cfg.sessionEnabled) deny = [...allMemoryToolNames]
    else if (chat) deny = [...allMemoryToolNames].filter((name) => !CHAT_MEMORY_TOOLS.has(name))
    if (deny.length) {
      const dispose = agent.ctx.tools.restrict({ deny })
      toolRestrictionDisposers.set(sid, dispose)
    }
  } catch { /* 限制失败时保留当前工具集 */ }
}

function readState(cwd, rootDirName, sid) {
  const { dir } = nsFor(cwd, rootDirName, sid)
  try {
    const state = JSON.parse(fs.readFileSync(path.join(dir, '.state.json'), 'utf8'))
    // 分支继承的已归档区间算作已覆盖；不要求源目录仍在，也不把源文件复制过来。
    if (state && typeof state === 'object' && sid) {
      const inherited = forkInheritedRanges(cwd, rootDirName, sid)
      if (inherited.length > 0) {
        const cur = Array.isArray(state[sid]?.archivedRanges) ? state[sid].archivedRanges : []
        if (!state[sid] || typeof state[sid] !== 'object') state[sid] = {}
        state[sid].archivedRanges = mergeTurnRanges([...cur, ...inherited])
      }
    }
    return state
  } catch {
    return {}
  }
}

function writeState(cwd, rootDirName, state, sid) {
  const { dir } = nsFor(cwd, rootDirName, sid)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, '.state.json')
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

/**
 * 读会话轮次。按日志 mtime+size 缓存，避免每 checkEveryTurns 轮都全量解压重建（P1-5）。
 * 缓存只保留最近 8 个会话；顺带把日志里的真实上下文窗口一起带出来。
 */
const windowCache = new Map()

function eventCachePaths(cwd, sid) {
  if (!cwd || !sid) return null
  // 工作区独立目录，名字插件专用，不和别的插件共用 .cache。
  const dir = path.join(cwd, '.memory-palace-cache', sid)
  return {
    dir,
    chunks: path.join(dir, 'chunks'),
    manifest: path.join(dir, 'manifest.json'),
    events: path.join(dir, 'events.jsonl.gz'),
    meta: path.join(dir, 'meta.json'),
  }
}

const CACHE_MAX_BYTES = 512 * 1024 * 1024
const CACHE_MAX_SESSIONS = 32
const CACHE_INSTANCE = randomUUID()
const CACHE_STALE_MS = 24 * 60 * 60 * 1000
const CACHE_ADD_LIMIT = 2 * 1024 * 1024

function pruneEventCache(currentDir) {
  try {
    const root = path.dirname(currentDir)
    if (!fs.existsSync(root)) return
    const items = []
    for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue
      const dir = path.join(root, ent.name)
      if (dir === currentDir) continue
      let bytes = 0
      let mtimeMs = 0
      for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!f.isFile()) continue
        const fp = path.join(dir, f.name)
        try { const s = fs.statSync(fp); bytes += s.size; mtimeMs = Math.max(mtimeMs, s.mtimeMs) } catch { /* ignore */ }
      }
      items.push({ dir, bytes, mtimeMs })
    }
    items.sort((a, b) => a.mtimeMs - b.mtimeMs)
    let total = items.reduce((n, x) => n + x.bytes, 0)
    let count = items.length + 1
    for (const x of items) {
      if (total <= CACHE_MAX_BYTES && count <= CACHE_MAX_SESSIONS) break
      try { fs.rmSync(x.dir, { recursive: true, force: true }) } catch { /* ignore */ }
      total -= x.bytes
      count -= 1
    }
  } catch { /* 清理失败不影响读取 */ }
}

const CACHE_CHUNK_EVENTS = 5000

function chunkHash(events) {
  const h = createHash('sha256')
  for (const e of events) h.update(JSON.stringify(e)).update('\n')
  return h.digest('hex')
}

function fileHash(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function readManifest(paths) {
  try {
    const m = JSON.parse(fs.readFileSync(paths.manifest, 'utf8'))
    if (!m || m.version !== 2 || !Array.isArray(m.chunks)) return null
    return m
  } catch {
    return null
  }
}

function writeManifest(paths, manifest) {
  fs.mkdirSync(paths.dir, { recursive: true })
  const tmp = `${paths.manifest}.tmp-${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2), 'utf8')
  fs.renameSync(tmp, paths.manifest)
}

function readChunk(paths, chunk) {
  const raw = fs.readFileSync(path.join(paths.chunks, chunk.file))
  if (fileHash(raw) !== chunk.sha256) throw new Error('cache chunk checksum mismatch')
  const text = gunzipSync(raw).toString('utf8')
  const events = []
  for (const line of text.split('\n')) {
    if (line.trim()) events.push(JSON.parse(line))
  }
  if (events.length !== Number(chunk.count)) throw new Error('cache chunk count mismatch')
  return events
}

function readAllChunks(paths, manifest) {
  const events = []
  for (const chunk of manifest.chunks) {
    events.push(...readChunk(paths, chunk))
  }
  return events
}

function pruneOrphanChunks(paths, manifest) {
  const keep = new Set((manifest.chunks || []).map((c) => c.file))
  let removed = 0
  try {
    for (const name of fs.readdirSync(paths.chunks)) {
      if (!/^chunk-\d+.*\.jsonl\.gz$/.test(name) || keep.has(name)) continue
      try { fs.unlinkSync(path.join(paths.chunks, name)); removed += 1 } catch { /* 清理失败不阻塞 */ }
    }
  } catch { /* chunks 目录尚不存在 */ }
  // 只清理崩溃残留的临时文件；24h 内视为可能仍在写，不动。
  const cutoff = Date.now() - 24 * 60 * 60 * 1000
  for (const dir of [paths.dir, paths.chunks]) {
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!name.includes('.tmp-')) continue
        const file = path.join(dir, name)
        try {
          if (fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file)
        } catch { /* 清理失败不阻塞 */ }
      }
    } catch { /* 目录不存在 */ }
  }
  return removed
}

function writeChunks(paths, events, base, extra = {}) {
  fs.mkdirSync(paths.chunks, { recursive: true })
  let prefixHash = null
  try { if (base?.logPath) prefixHash = hashLogPrefix(base.logPath, Number(base.logSize) || 0) } catch { /* ignore */ }
  const chunks = []
  for (let i = 0; i < events.length; i += CACHE_CHUNK_EVENTS) {
    const part = events.slice(i, i + CACHE_CHUNK_EVENTS)
    const file = `chunk-${String(chunks.length + 1).padStart(6, '0')}-${randomUUID().slice(0, 8)}.jsonl.gz`
    const tmp = path.join(paths.chunks, `${file}.tmp-${process.pid}`)
    const gz = gzipSync(Buffer.from(part.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8'), { level: 1 })
    fs.writeFileSync(tmp, gz)
    fs.renameSync(tmp, path.join(paths.chunks, file))
    chunks.push({ file, count: part.length, sha256: fileHash(gz) })
  }
  const manifest = {
    ...base,
    version: 2,
    chunks,
    eventCount: events.length,
    writes: 0,
    softWarnings: 0,
    cacheEpoch: CACHE_INSTANCE,
    prefixHash,
    lastVerifiedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...extra,
  }
  writeManifest(paths, manifest)
  pruneOrphanChunks(paths, manifest)
  return manifest
}

function appendChunk(paths, manifest, fresh) {
  if (!fresh.length) return manifest
  fs.mkdirSync(paths.chunks, { recursive: true })
  const file = `chunk-${String(manifest.chunks.length + 1).padStart(6, '0')}-${randomUUID().slice(0, 8)}.jsonl.gz`
  const tmp = path.join(paths.chunks, `${file}.tmp-${process.pid}`)
  const gz = gzipSync(Buffer.from(fresh.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8'), { level: 1 })
  fs.writeFileSync(tmp, gz)
  fs.renameSync(tmp, path.join(paths.chunks, file))
  const next = {
    ...manifest,
    chunks: [...manifest.chunks, { file, count: fresh.length, sha256: fileHash(gz) }],
    eventCount: Number(manifest.eventCount || 0) + fresh.length,
    writes: (Number(manifest.writes) || 0) + 1,
    cacheEpoch: CACHE_INSTANCE,
    prefixHash: (() => {
      try { return manifest.logPath ? hashLogPrefix(manifest.logPath, Number(manifest.logSize) || 0) : null } catch { return null }
    })(),
    updatedAt: new Date().toISOString(),
  }
  writeManifest(paths, next)
  pruneOrphanChunks(paths, next)
  return next
}

async function loadLegacyCache(paths, log, st) {
  try {
    if (!fs.existsSync(paths.events) || !fs.existsSync(paths.meta)) return null
    const meta = JSON.parse(fs.readFileSync(paths.meta, 'utf8'))
    if (!meta || meta.logPath !== log || Number(meta.size) > st.size) return null
    const events = []
    const text = gunzipSync(fs.readFileSync(paths.events)).toString('utf8')
    for (const line of text.split('\n')) {
      if (line.trim()) events.push(JSON.parse(line))
    }
    const added = st.size - Number(meta.size)
    if (added > CACHE_ADD_LIMIT) return null
    if (added > 0) {
      const stream = await createEventStream(log)
      stream.push(fs.readFileSync(log).subarray(Number(meta.size)))
      events.push(...stream.events)
    }
    writeChunks(paths, events, { logPath: log, logSize: st.size, mtimeMs: st.mtimeMs })
    try { fs.rmSync(paths.events, { force: true }); fs.rmSync(paths.meta, { force: true }) } catch { /* ignore */ }
    return events
  } catch {
    return null
  }
}

async function decodeFullEvents(log) {
  const stream = await createEventStream(log)
  stream.push(fs.readFileSync(log))
  return stream.events
}

function readLogRange(log, start, end) {
  const length = Math.max(0, end - start)
  if (!length) return Buffer.alloc(0)
  const fd = fs.openSync(log, 'r')
  try {
    const buf = Buffer.allocUnsafe(length)
    let pos = 0
    while (pos < length) {
      const n = fs.readSync(fd, buf, pos, length - pos, start + pos)
      if (n <= 0) break
      pos += n
    }
    return pos === length ? buf : buf.subarray(0, pos)
  } finally {
    try { fs.closeSync(fd) } catch { /* ignore */ }
  }
}

async function appendFreshEvents(cwd, sid, log, st, fromSize) {
  const paths = eventCachePaths(cwd, sid)
  const manifest = paths ? readManifest(paths) : null
  if (!paths || !manifest || Number(manifest.logSize) !== Number(fromSize)) return null
  const bytes = readLogRange(log, Number(fromSize), st.size)
  if (!bytes.length) return []
  const stream = await createEventStream(log)
  stream.push(bytes)
  const fresh = stream.events
  if (fresh.length) appendChunk(paths, { ...manifest, logSize: st.size, mtimeMs: st.mtimeMs }, fresh)
  return fresh
}

async function loadEventsWithCache(cwd, sid, log, st, verifyEvery = 20, out = null) {
  const threshold = Math.min(Math.max(Number(verifyEvery) || 20, 10), 100)
  const paths = eventCachePaths(cwd, sid)
  if (!paths) {
    const events = await decodeFullEvents(log)
    if (out) { out.fresh = null; out.events = events }
    return events
  }
  let manifest = readManifest(paths)
  if (!manifest) {
    const legacy = await loadLegacyCache(paths, log, st)
    if (legacy) {
      if (out) { out.fresh = null; out.events = legacy }
      return legacy
    }
    // 鏃?gzip 缂撳瓨涓嶈縼绉伙細缂撳瓨鍙涪寮冿紝鐩存帴鎸夊綋鍓嶆棩蹇楅噸寤哄垎鍧椼€?
    const full = await decodeFullEvents(log)
    writeChunks(paths, full, { logPath: log, logSize: st.size, mtimeMs: st.mtimeMs })
    try { fs.rmSync(paths.events, { force: true }); fs.rmSync(paths.meta, { force: true }) } catch { /* ignore */ }
    if (out) { out.fresh = null; out.events = full }
    return full
  }
  const sameSize = Number(manifest.logSize) === st.size
  const sameMtime = Number(manifest.mtimeMs) === st.mtimeMs
  let prefixOk = false
  try { prefixOk = manifest.prefixHash === hashLogPrefix(log, Number(manifest.logSize)) } catch { prefixOk = false }
  if (manifest.logPath !== log || Number(manifest.logSize) > st.size || !prefixOk
    || (sameSize && !sameMtime)) {
    const full = await decodeFullEvents(log)
    writeChunks(paths, full, { logPath: log, logSize: st.size, mtimeMs: st.mtimeMs })
    if (out) { out.fresh = null; out.events = full }
    return full
  }
  let events
  try {
    events = readAllChunks(paths, manifest)
  } catch {
    const full = await decodeFullEvents(log)
    writeChunks(paths, full, { logPath: log, logSize: st.size, mtimeMs: st.mtimeMs })
    if (out) { out.fresh = null; out.events = full }
    return full
  }
  const added = st.size - Number(manifest.logSize)
  const instanceChanged = manifest.cacheEpoch !== CACHE_INSTANCE
  const stale = instanceChanged && added > 0
    && (Date.now() - (Date.parse(manifest.updatedAt || '') || 0)) > CACHE_STALE_MS
  if (added > CACHE_ADD_LIMIT || stale) {
    const full = await decodeFullEvents(log)
    const prefix = chunkHash(events) === chunkHash(full.slice(0, events.length))
    if (prefix && full.length > events.length) {
      manifest = appendChunk(paths, { ...manifest, logSize: st.size, mtimeMs: st.mtimeMs }, full.slice(events.length))
      if (out) out.fresh = full.slice(events.length)
      events = full
    } else if (!prefix) {
      writeChunks(paths, full, { logPath: log, logSize: st.size, mtimeMs: st.mtimeMs })
      if (out) out.fresh = null
      events = full
    } else {
      manifest = { ...manifest, logSize: st.size, mtimeMs: st.mtimeMs, updatedAt: new Date().toISOString() }
      writeManifest(paths, manifest)
      if (out) out.fresh = []
    }
  } else if (added > 0) {
    try {
      const stream = await createEventStream(log)
      stream.push(fs.readFileSync(log).subarray(Number(manifest.logSize)))
      const fresh = stream.events
      manifest = appendChunk(paths, { ...manifest, logSize: st.size, mtimeMs: st.mtimeMs }, fresh)
      if (out) out.fresh = fresh
      events = events.concat(fresh)
    } catch {
      const full = await decodeFullEvents(log)
      writeChunks(paths, full, { logPath: log, logSize: st.size, mtimeMs: st.mtimeMs })
      if (out) out.fresh = null
      return full
    }
  } else if (instanceChanged) {
    manifest = { ...manifest, cacheEpoch: CACHE_INSTANCE, updatedAt: new Date().toISOString() }
    writeManifest(paths, manifest)
    if (out) out.fresh = []
  }

  if ((Number(manifest.writes) || 0) >= threshold) {
    const full = await decodeFullEvents(log)
    const sig = (e) => `${e.type}|${e.data?.turn ?? ''}|${e.data?.id ?? ''}|${e.data?.source?.kind ?? ''}|${e.time ?? ''}`
    const same = full.length === events.length
      && (!full.length || (sig(full[0]) === sig(events[0]) && sig(full[full.length - 1]) === sig(events[events.length - 1])))
    if (!same) {
      writeChunks(paths, full, { logPath: log, logSize: st.size, mtimeMs: st.mtimeMs })
      if (out) { out.fresh = null; out.events = full }
      return full
    }
    const soft = chunkHash(events) !== chunkHash(full)
    const warnings = soft ? (Number(manifest.softWarnings) || 0) + 1 : 0
    if (soft && warnings >= 3) {
      writeChunks(paths, full, { logPath: log, logSize: st.size, mtimeMs: st.mtimeMs })
      if (out) { out.fresh = null; out.events = full }
      return full
    }
    manifest = { ...manifest, writes: 0, softWarnings: warnings, lastVerifiedAt: new Date().toISOString() }
    writeManifest(paths, manifest)
  }
  if (out && out.fresh === undefined) out.fresh = []
  if (out) out.events = events
  return events
}

const turnsCache = new Map()
const TURNS_CACHE_MAX = 8

async function loadTurns(agent, cfg = {}) {
  const includeReasoning = cfg.includeReasoning !== false
  const sid = sessionIdOf(agent)
  const log = sid ? resolveSessionLog(sid) : null
  if (!log) return { sid, turns: null, log: null, contextWindow: null }
  let st
  try {
    st = fs.statSync(log)
  } catch {
    return { sid, turns: null, log, contextWindow: null }
  }
  const cwd = String(agent?.session?.header?.cwd ?? '')
  const cached = sid ? turnsCache.get(sid) : null
  if (cached && cached.log === log && cached.includeReasoning === includeReasoning) {
    if (Number(st.size) === Number(cached.logSize) && Number(st.mtimeMs) === Number(cached.mtimeMs)) {
      return cached.value
    }
    // append-only：只验证旧前缀，解码新增字节，重建最后一个 open turn。
    if (Number(st.size) > Number(cached.logSize) && Array.isArray(cached.tailEvents)) {
      try {
        if (hashLogPrefix(log, Number(cached.logSize)) === cached.prefixHash) {
          const stream = await createEventStream(log)
          stream.push(fs.readFileSync(log).subarray(Number(cached.logSize)))
          const fresh = stream.events
          if (fresh.length) {
            const allTail = cached.tailEvents.concat(fresh)
            const rebuilt = buildTurns(allTail, { includeReasoning })
            if (rebuilt.length) {
              const turns = cached.value.turns.slice(0, -1).concat(rebuilt)
              const last = turns[turns.length - 1]
              const tailEvents = allTail.slice(Number(last.startIndex) || 0)
              const contextWindow = detectContextWindow(fresh) || cached.value.contextWindow
              const value = { sid, turns, log, cached: false, contextWindow }
              turnsCache.set(sid, {
                log,
                includeReasoning,
                logSize: Number(st.size),
                mtimeMs: Number(st.mtimeMs),
                prefixHash: hashLogPrefix(log, st.size),
                value,
                tailEvents,
              })
              if (Number(contextWindow) > 0) windowCache.set(sid, Number(contextWindow))
              return value
            }
          }
        }
      } catch { /* 回退全量重建 */ }
    }
  }
  let events
  try {
    events = await loadEventsWithCache(cwd, sid, log, st, cfg.cacheVerifyEvery)
  } catch {
    events = await decodeFullEvents(log)
  }
  const turns = buildTurns(events, { includeReasoning })
  const contextWindow = detectContextWindow(events)
  const result = { sid, turns, log, cached: false, contextWindow }
  if (sid) {
    const last = turns[turns.length - 1]
    turnsCache.set(sid, {
      log,
      includeReasoning,
      logSize: Number(st.size),
      mtimeMs: Number(st.mtimeMs),
      prefixHash: hashLogPrefix(log, st.size),
      value: result,
      tailEvents: turns.length ? events.slice(Number(last.startIndex) || 0) : events,
    })
    while (turnsCache.size > TURNS_CACHE_MAX) turnsCache.delete(turnsCache.keys().next().value)
    if (Number(contextWindow) > 0) windowCache.set(sid, Number(contextWindow))
  }
  return result
}

const TURN_INDEX_SCHEMA = 6
const TURN_INDEX_LIVE = true
const PLAN_INDEX_LIVE = true
const turnIndexBuilds = new Map()
const verifyBuilds = new Map()

function turnSummary(t) {
  const items = Array.isArray(t.items) ? t.items : []
  const u = items.find((x) => x.kind === 'user' && x.text)
  const a = items.find((x) => x.kind === 'text' && x.text)
  const tool = items.find((x) => x.kind === 'tool-call')
  let who = '空'
  let text = ''
  if (u) { who = '用户'; text = String(u.text) }
  else if (a) { who = '助手'; text = String(a.text) }
  else if (tool) { who = '工具轮'; text = String(tool.name || 'tool').split(/[\\/]/).pop() }
  else if (items.some((x) => x.kind === 'reasoning')) who = '仅思考'
  return {
    turn: Number(t.turn),
    startedAt: t.startedAt ?? null,
    endedAt: t.endedAt ?? null,
    who,
    text: clipCodePoints(text, 70),
    userPreview: u ? clipCodePoints(u.text, 50) : '',
    assistantPreview: a ? clipCodePoints(a.text, 200) : '',
    toolPreview: tool ? String(tool.name || 'tool').split(/[\\/]/).pop() : '',
    bytes: turnBytes(t),
    tokens: turnTokens(t),
    injected: t.injected === true,
    itemCount: items.length,
  }
}

function turnIndexPath(cwd, sid) {
  const paths = eventCachePaths(cwd, sid)
  return paths ? path.join(paths.dir, 'turns-index.json') : null
}

function hashLogPrefix(log, size) {
  const h = createHash('sha256')
  const fd = fs.openSync(log, 'r')
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024)
    let pos = 0
    while (pos < size) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos)
      if (n <= 0) break
      h.update(buf.subarray(0, n))
      pos += n
    }
  } finally {
    try { fs.closeSync(fd) } catch { /* ignore */ }
  }
  return h.digest('hex')
}

function readTurnIndex(file) {
  try {
    const idx = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!idx || idx.schemaVersion !== TURN_INDEX_SCHEMA || !Array.isArray(idx.turns)) return null
    return idx
  } catch {
    return null
  }
}

function writeTurnIndex(file, value) {
  if (!file) return false
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}-${randomUUID().slice(0, 6)}`
    fs.writeFileSync(tmp, JSON.stringify(value), 'utf8')
    fs.renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

function makeTurnIndex(log, st, includeReasoning, turns, contextWindow) {
  return {
    schemaVersion: TURN_INDEX_SCHEMA,
    logPath: log,
    logSize: st.size,
    logMtimeMs: st.mtimeMs,
    includeReasoning,
    contextWindow: Number.isFinite(Number(contextWindow)) ? Number(contextWindow) : null,
    prefixHash: hashLogPrefix(log, st.size),
    lastTurn: turns.length ? turns[turns.length - 1].turn : 0,
    updatedAt: new Date().toISOString(),
    turns: turns.map(turnSummary),
  }
}

function turnIndexUsable(index, log, st, includeReasoning) {
  if (!index || index.schemaVersion !== TURN_INDEX_SCHEMA || !Array.isArray(index.turns)) return false
  if (index.logPath !== log || index.includeReasoning !== includeReasoning) return false
  if (!Number.isFinite(Number(index.logSize)) || Number(index.logSize) < 0 || Number(index.logSize) > st.size) return false
  let prev = 0
  for (const t of index.turns) {
    const n = Number(t?.turn)
    if (!Number.isInteger(n) || n <= prev) return false
    prev = n
  }
  if (Number(index.lastTurn) !== prev) return false
  return index.prefixHash === hashLogPrefix(log, Number(index.logSize))
}

function appendTurnSummaries(oldTurns, freshEvents, includeReasoning) {
  if (!Array.isArray(freshEvents) || freshEvents.length === 0) return oldTurns
  if (!freshEvents.some((e) => e?.type === 'turn/start')) throw new Error('fresh events have no turn/start')
  const freshTurns = buildTurns(freshEvents, { includeReasoning })
  if (freshTurns.some((t) => !t.endedAt)) throw new Error('partial fresh turn')
  const lastOld = oldTurns.length ? Number(oldTurns[oldTurns.length - 1].turn) : 0
  const first = freshTurns.length ? Number(freshTurns[0].turn) : null
  if (first !== null && first !== lastOld + 1) throw new Error('turn gap')
  return [...oldTurns, ...freshTurns.map(turnSummary)]
}

async function loadTurnSummariesUnlocked(agent, cfg = {}) {
  const includeReasoning = cfg.includeReasoning !== false
  const sid = sessionIdOf(agent)
  const log = sid ? resolveSessionLog(sid) : null
  if (!log) return { sid, turns: null, log: null, contextWindow: null, source: 'none' }
  let st
  try {
    st = fs.statSync(log)
  } catch {
    return { sid, turns: null, log, contextWindow: null, source: 'none' }
  }
  const cwd = String(agent?.session?.header?.cwd ?? '')
  const file = sid ? turnIndexPath(cwd, sid) : null
  const old = file ? readTurnIndex(file) : null
  if (old && turnIndexUsable(old, log, st, includeReasoning)) {
    if (Number(old.logSize) === st.size) {
      if (Number(old.contextWindow) > 0) windowCache.set(sid, Number(old.contextWindow))
      return { sid, turns: old.turns, log, contextWindow: old.contextWindow, source: 'index' }
    }
    // 追加：只解日志新增段并追加缓存，不读全部 chunk；异常才回退全量。
    try {
      let freshEvents = await appendFreshEvents(cwd, sid, log, st, Number(old.logSize))
      if (!Array.isArray(freshEvents)) {
        const meta = {}
        await loadEventsWithCache(cwd, sid, log, st, cfg.cacheVerifyEvery, meta)
        freshEvents = Array.isArray(meta.fresh) ? meta.fresh : null
        if ((!freshEvents || freshEvents.length === 0) && Array.isArray(meta.events)) {
          const at = meta.events.findIndex((e) => e?.type === 'turn/start' && Number(e?.data?.turn) === Number(old.lastTurn) + 1)
          if (at >= 0) freshEvents = meta.events.slice(at)
        }
      }
      if (!Array.isArray(freshEvents)) throw new Error('event cache did not expose fresh events')
      const nextTurns = appendTurnSummaries(old.turns, freshEvents, includeReasoning)
      const contextWindow = detectContextWindow(freshEvents) || Number(old.contextWindow) || null
      const next = {
        schemaVersion: TURN_INDEX_SCHEMA,
        logPath: log,
        logSize: st.size,
        logMtimeMs: st.mtimeMs,
        includeReasoning,
        contextWindow,
        prefixHash: hashLogPrefix(log, st.size),
        lastTurn: nextTurns.length ? nextTurns[nextTurns.length - 1].turn : 0,
        updatedAt: new Date().toISOString(),
        turns: nextTurns,
      }
      writeTurnIndex(file, next)
      if (Number(contextWindow) > 0) windowCache.set(sid, Number(contextWindow))
      return { sid, turns: nextTurns, log, contextWindow, source: 'index' }
    } catch { /* fall through to full */ }
  }
  const full = await loadTurns(agent, cfg)
  if (!full.turns) return { ...full, source: 'full' }
  if (file) writeTurnIndex(file, makeTurnIndex(log, st, includeReasoning, full.turns, full.contextWindow))
  if (Number(full.contextWindow) > 0) windowCache.set(sid, Number(full.contextWindow))
  return { ...full, turns: full.turns.map(turnSummary), source: 'full' }
}

async function loadTurnSummaries(agent, cfg = {}) {
  const sid = sessionIdOf(agent)
  if (!sid) return loadTurnSummariesUnlocked(agent, cfg)
  const key = `${sid}|${cfg.includeReasoning === false ? 0 : 1}`
  const pending = turnIndexBuilds.get(key)
  if (pending) return pending
  const promise = loadTurnSummariesUnlocked(agent, cfg)
  turnIndexBuilds.set(key, promise)
  try {
    return await promise
  } finally {
    if (turnIndexBuilds.get(key) === promise) turnIndexBuilds.delete(key)
  }
}

/** 启动快路径：只解压日志开头一段，取 session 事件；不读全量、不碰缓存。 */
export async function peekSessionCwd(logPath) {
  const session = await peekSessionHeader(logPath)
  return String(session?.cwd || '')
}

/** 只读日志头，取 session 事件；大日志分支也能识别，不解整段。 */
export async function peekSessionHeader(logPath) {
  const events = await peekSessionEvents(logPath)
  const session = events.find((e) => e?.type === 'session') || null
  if (!session) return null
  // 某些 DSH fork 的 header 不带 parentSession；源 id 在接收投递事件里。
  if (!session.parentSession) {
    const delivery = events.find((e) => e?.type === 'session-log-deepseek/delivery-accepted' && e?.data?.sessionId)
    const sourceId = String(delivery?.data?.sessionId || '')
    if (sourceId && sourceId !== String(session.id || '')) session.parentSession = sourceId
  }
  return session
}

/** 只读日志开头一段事件，用于识别 fork 源；不读全量。 */
export async function peekSessionEvents(logPath) {
  if (!logPath) return []
  try {
    const st = fs.statSync(logPath)
    const len = Math.min(st.size, 512 * 1024)
    if (!len) return []
    const fd = fs.openSync(logPath, 'r')
    const buf = Buffer.alloc(len)
    try { fs.readSync(fd, buf, 0, len, 0) } finally { fs.closeSync(fd) }
    const stream = await createEventStream(logPath)
    stream.push(buf)
    return stream.events || []
  } catch {
    return []
  }
}

/** 有效窗口：优先日志里的真实值（进程内只读一次），否则回落到配置值。 */
async function effectiveWindow(agent, cfg) {
  const sid = sessionIdOf(agent)
  if (sid && windowCache.has(sid)) return windowCache.get(sid)
  let value = Number(cfg.contextWindowTokens) || 1048576
  try {
    // 走 turn cache：首轮不再为了窗口单独全量解压日志。
    const { contextWindow } = await (TURN_INDEX_LIVE ? loadTurnSummaries(agent, cfg) : loadTurns(agent, cfg))
    if (Number(contextWindow) > 0) value = Number(contextWindow)
  } catch { /* 读不到就回落配置窗口 */ }
  if (sid) windowCache.set(sid, value)
  return value
}

function retentionCapBytes(cfg, win) {
  const frac = Number(cfg.retainFraction)
  if (frac > 0 && win > 0) return Math.round(win * frac * 3)
  return Number(cfg.retainBytes) || 0
}

/**
 * 上下文压力。优先用 DSH 自己的计量（ctx.tokenMeter.measure），压缩后它会回落；
 * 日志累加法不会——日志里的旧原文永远都在，所以压缩后仍会误报 60%+。
 * 拿不到计量服务时才退回日志累加，并标记来源为 log-sum。
 */
/**
 * 廉价压力探测：只问 tokenMeter，不解码日志。用于“低于阈值就直接返回”的快路径，
 * 避免每 checkEveryTurns 轮都为了算归档区间去解压整份日志（实测会卡 5–10 秒）。
 */
function measurePressureFast(ctx, agent, cfg) {
  try {
    const meter = ctx?.tokenMeter
    if (meter && typeof meter.measure === 'function' && agent?.session) {
      const m = meter.measure(agent.session)
      const tokens = Number(m?.totalTokens)
      if (Number.isFinite(tokens) && tokens > 0) {
        const win = Number(cfg.contextWindowTokens) || 1048576
        return { pressure: tokens / win, tokens, source: 'tokenMeter' }
      }
    }
  } catch { /* ignore */ }
  return null
}

function measurePressure(ctx, agent, turns, win) {
  try {
    const meter = ctx?.tokenMeter
    if (meter && typeof meter.measure === 'function' && agent?.session) {
      const m = meter.measure(agent.session)
      const tokens = Number(m?.totalTokens)
      if (Number.isFinite(tokens) && tokens > 0) {
        return { pressure: tokens / win, tokens, source: 'tokenMeter' }
      }
    }
  } catch { /* 落到下限兜底 */ }
  const tokens = turns.reduce((sum, t) => sum + turnTokens(t), 0)
  return { pressure: tokens / win, tokens, source: 'log-sum' }
}

function planRange(turns, cfg, state, sid, win) {
  // 连续下界只取区间最大值（不能把空洞填平）；archivedThroughTurn 仅作旧状态兜底。
  const ranges = Array.isArray(state[sid]?.archivedRanges) ? state[sid].archivedRanges : []
  const from = ranges.length > 0
    ? ranges.reduce((m, r) => Math.max(m, Number(r[1]) || 0), 0)
    : Math.max(Number(state[sid]?.archivedThroughTurn ?? 0) || 0, 0)
  const tailFrom = retainedFromCapped(turns, Number.MAX_SAFE_INTEGER, retentionCapBytes(cfg, win))
  const eligible = turns.slice(0, tailFrom).filter((t) => t.turn > from && !t.injected)
  return { eligible, tailFrom, from }
}

/** 手动归档：勾选彻底压缩时，除最后 N 轮外全部归档；否则沿用 planRange。 */
function planManualArchive(turns, cfg, state, sid, win) {
  const plan = planRange(turns, cfg, state, sid, win)
  const tail = Math.min(Math.max(Number(cfg.archiveTailTurns) || 0, 0), 100)
  if (cfg.compactAfterArchive !== true || tail <= 0 || turns.length === 0) {
    return { ...plan, fullArchive: false, archiveTailTurns: 0, cutoff: null }
  }
  const cutoff = turns[turns.length - 1].turn - tail
  const eligible = turns.filter((t) => t.turn > plan.from && t.turn <= cutoff && !t.injected)
  return { ...plan, eligible, fullArchive: true, archiveTailTurns: tail, cutoff }
}

/** 归档边界：manual + 彻底压缩时越过保留窗口，但绝不碰最后 tail 轮。 */
function archiveBoundaryFor({ args, cfg, logLastTurn, safeLast, rawBoundary }) {
  const tail = Math.min(Math.max(Number(cfg.archiveTailTurns) || 0, 0), 100)
  if (args?.manual === true && cfg.compactAfterArchive === true && tail > 0) {
    return Math.max(0, Math.min(logLastTurn - tail, safeLast))
  }
  return rawBoundary > 0 ? Math.min(rawBoundary, safeLast) : 0
}

/** 把轮次数组切成连续区间。 */
function contiguousRuns(turns) {
  const runs = []
  for (const t of turns) {
    const last = runs[runs.length - 1]
    if (last && t.turn === last[1] + 1) last[1] = t.turn
    else runs.push([t.turn, t.turn])
  }
  return runs
}

/** 合并重叠/相邻区间。 */
function mergeRanges(ranges) {
  const sorted = [...ranges].filter((r) => Array.isArray(r) && r[0] <= r[1]).sort((a, b) => a[0] - b[0])
  const out = []
  for (const [a, b] of sorted) {
    const last = out[out.length - 1]
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b)
    else out.push([a, b])
  }
  return out
}

/** 区间覆盖的轮次总数。 */
function countRange(ranges) {
  let n = 0
  for (const [a, b] of ranges) if (b >= a) n += b - a + 1
  return n
}

/**
 * 会话日志扫描缓存：解压+逐行解析一次约几秒（日志 10 MB+）。
 * 页签 GET 同时需要 cwd、窗口、总轮数，之前各扫一遍；这里按 (path, mtime, size) 缓存，
 * 进程内复用，日志变了自动重扫。
 */
const logScanCache = new Map()
export async function scanSessionLog(logPath) {
  if (!logPath) return { cwd: '', win: null, totalTurns: 0 }
  let st
  try { st = fs.statSync(logPath) } catch { return { cwd: '', win: null, totalTurns: 0 } }
  const key = `${logPath}|${st.mtimeMs}|${st.size}`
  const hit = logScanCache.get(key)
  if (hit) return hit
  let out = { cwd: '', win: null, totalTurns: 0 }
  try {
    // 冷启动优化：只整份解压一次，然后逐行“按需解析”——
    // 只 JSON.parse turn/start、session、request/context 三类行，避免对上百 MB 文本全量 parse。
    const text = await decompressLog(logPath)
    let cwd = ''
    let lastTurn = 0
    let lastCtx = null
    for (const line of text.split('\n')) {
      if (!line) continue
      if (line.includes('"turn/start"')) {
        try {
          const e = JSON.parse(line)
          if (e?.type === 'turn/start') lastTurn = Math.max(lastTurn, Number(e.data?.turn ?? 0) || 0)
        } catch { /* 坏行跳过 */ }
        continue
      }
      if (!cwd && line.includes('"session"')) {
        try {
          const e = JSON.parse(line)
          if (e?.type === 'session') cwd = String(e.cwd ?? e.data?.cwd ?? '')
        } catch { /* ignore */ }
        continue
      }
      if (line.includes('"request/context"')) {
        try {
          const e = JSON.parse(line)
          if (e?.type === 'request/context') lastCtx = e
        } catch { /* ignore */ }
      }
    }
    out = { cwd, win: lastCtx ? detectContextWindow([lastCtx]) : null, totalTurns: lastTurn }
  } catch { /* 解不出来就返回空 */ }
  logScanCache.set(key, out)
  if (logScanCache.size > 8) logScanCache.delete(logScanCache.keys().next().value)
  return out
}

/**
 * 当前会话的轮次统计。不落盘；总轮数直接用日志扫描缓存，避免重复解码。
 */
/** 页签统计结果的短 TTL 缓存：避免在模型思考/流式输出时每次打开都重解压日志。 */
const statsCache = new Map()
const STATS_TTL_MS = 60_000
function invalidateStats(sid) {
  if (sid) statsCache.delete(sid)
}

async function turnStats(sid, cwd, cfg, force = false) {
  if (!sid || !cwd) return null
  const hit = statsCache.get(sid)
  if (!force && hit && Date.now() - hit.at < STATS_TTL_MS) return hit.value
  let totalTurns = 0
  // 统计优先复用 turn cache；scanSessionLog 只作兜底，避免每次点统计都全量解压。
  try {
    const pseudo = { session: { header: { id: sid, cwd } } }
    const { turns } = await (TURN_INDEX_LIVE ? loadTurnSummaries(pseudo, cfg) : loadTurns(pseudo, cfg))
    if (turns && turns.length > 0) totalTurns = turns[turns.length - 1].turn
  } catch { /* ignore */ }
  if (!totalTurns) {
    try {
      const scan = await scanSessionLog(resolveSessionLog(sid))
      totalTurns = scan.totalTurns
    } catch { /* ignore */ }
  }
  const state = readState(cwd, cfg.rootDirName, sid)
  const ranges = Array.isArray(state[sid]?.archivedRanges) && state[sid].archivedRanges.length > 0
    ? state[sid].archivedRanges
    : (Number(state[sid]?.archivedThroughTurn ?? 0) > 0 ? [[1, Number(state[sid].archivedThroughTurn)]] : [])
  const archivedTurns = countRange(ranges)
  const value = {
    totalTurns,
    archivedTurns,
    pendingTurns: Math.max(0, totalTurns - archivedTurns),
    watermark: ranges.reduce((m, r) => Math.max(m, r[1]), 0),
  }
  statsCache.set(sid, { at: Date.now(), value })
  if (statsCache.size > 16) statsCache.delete(statsCache.keys().next().value)
  return value
}

async function verifyTurnCachesUnlocked(sid, cwd, cfg) {
  if (!sid || !cwd) return { ok: false, error: 'session/cwd missing' }
  const log = resolveSessionLog(sid)
  if (!log) return { ok: false, error: 'session log missing' }
  let st
  try { st = fs.statSync(log) } catch { return { ok: false, error: 'session log unreadable' } }
  const includeReasoning = cfg.includeReasoning !== false
  const paths = eventCachePaths(cwd, sid)
  const file = turnIndexPath(cwd, sid)
  const oldManifest = paths ? readManifest(paths) : null
  const oldIndex = file ? readTurnIndex(file) : null
  const oldStatsValue = statsCache.get(sid)?.value ?? null
  // 先等同会话进行中的索引构建，避免校验后被旧构建覆盖。
  for (const [key, pending] of turnIndexBuilds) {
    if (key.startsWith(`${sid}|`)) {
      try { await pending } catch { /* ignore */ }
    }
  }

  const events = await decodeFullEvents(log)
  const turns = buildTurns(events, { includeReasoning })
  const contextWindow = detectContextWindow(events)
  const totalTurns = turns.length ? turns[turns.length - 1].turn : 0

  let eventCacheOk = false
  if (paths && oldManifest) {
    try {
      const cached = readAllChunks(paths, oldManifest)
      eventCacheOk = cached.length === events.length && chunkHash(cached) === chunkHash(events)
    } catch { /* corrupt -> rebuild */ }
  }
  const indexTurns = Array.isArray(oldIndex?.turns) ? oldIndex.turns.length : null
  const indexLast = Number(oldIndex?.lastTurn)
  const indexOk = Boolean(oldIndex)
    && indexTurns === turns.length
    && indexLast === totalTurns
    && oldIndex.prefixHash === hashLogPrefix(log, st.size)

  const state = readState(cwd, cfg.rootDirName, sid)
  const ranges = Array.isArray(state[sid]?.archivedRanges) && state[sid].archivedRanges.length > 0
    ? state[sid].archivedRanges
    : (Number(state[sid]?.archivedThroughTurn ?? 0) > 0 ? [[1, Number(state[sid].archivedThroughTurn)]] : [])
  const archivedTurns = countRange(ranges)
  const pendingTurns = Math.max(0, totalTurns - archivedTurns)
  const watermark = ranges.reduce((m, r) => Math.max(m, Number(r[1]) || 0), 0)
  const statsOk = oldStatsValue
    ? oldStatsValue.totalTurns === totalTurns
      && oldStatsValue.archivedTurns === archivedTurns
      && oldStatsValue.pendingTurns === pendingTurns
      && oldStatsValue.watermark === watermark
    : null

  if (paths && !eventCacheOk) writeChunks(paths, events, { logPath: log, logSize: st.size, mtimeMs: st.mtimeMs })
  if (file && !indexOk) writeTurnIndex(file, makeTurnIndex(log, st, includeReasoning, turns, contextWindow))
  const result = { sid, turns, log, cached: false, contextWindow }
  const key = `${log}|${st.size}|${st.mtimeMs}|${includeReasoning ? 1 : 0}`
  turnsCache.set(sid, { key, value: result })
  while (turnsCache.size > TURNS_CACHE_MAX) turnsCache.delete(turnsCache.keys().next().value)
  if (Number(contextWindow) > 0) windowCache.set(sid, Number(contextWindow))
  else windowCache.delete(sid)
  statsCache.delete(sid)
  logScanCache.clear()

  return {
    ok: true,
    full: { events: events.length, turns: turns.length, totalTurns, contextWindow },
    checks: {
      eventCache: eventCacheOk ? 'match' : 'rebuilt',
      eventCacheBefore: oldManifest?.eventCount ?? null,
      turnsIndex: indexOk ? 'match' : 'rebuilt',
      turnsIndexBefore: oldIndex ? { turns: indexTurns, lastTurn: indexLast } : null,
      stats: statsOk === null ? 'none' : (statsOk ? 'match' : 'reset'),
      statsBefore: oldStatsValue,
      statsNow: { totalTurns, archivedTurns, pendingTurns, watermark },
    },
    repaired: !eventCacheOk || !indexOk || statsOk === false,
    at: new Date().toISOString(),
  }
}

async function verifyTurnCaches(sid, cwd, cfg) {
  if (!sid) return verifyTurnCachesUnlocked(sid, cwd, cfg)
  const pending = verifyBuilds.get(sid)
  if (pending) return pending
  const promise = verifyTurnCachesUnlocked(sid, cwd, cfg)
  verifyBuilds.set(sid, promise)
  try {
    return await promise
  } finally {
    if (verifyBuilds.get(sid) === promise) verifyBuilds.delete(sid)
  }
}

function registerArchiveTool(ctx, read) {
  const def = {
    name: 'palace_archive',
    description:
      '把较早的对话轮次归档进当前工作区的 memory-palace 目录。'
      + '调用前先判断这些轮次属于什么类别，用一个英文小写 slug 作为类别名（如 migration-engineering、novel-worldbuilding、dsh-environment）。'
      + '插件会从会话日志逐字取出原文写入文件，你不需要复述内容。'
      + '如果这个会话里你有明确的自称（名字），请用 selfName 传进来（英文小写拼音），文件名会用它；不传则用工作区配置。'
      + '校验很严：区间里出现「日志中不存在的 turn」「超出保留边界」「已归档」「同一轮分到多个类别」时，整次调用失败、一个字节都不写，并列出具体 turn。'
      + '归档前请先 palace_turns 看清每轮内容，不要用“第几条消息”换算 turn。'
      + '归档文件写入后只读，任何情况下都不要修改旧档。'
      + '摘要关键词：每段摘要正文之后，可以追一行「关键词（仅供检索）：词1、词2、词3」。'
      + '关键词取该段所覆盖轮次原文里的原词，不换近义词、不编造；插件会逐字校验，不在原文里的会被驳回重提。'
      + '建议 ≥3 个；只找到 2 个就写 2 个，不要硬凑。上限 8 个，每个不超过 16 字，整行不超过 120 字。'
      + '当整段对话确实没有可检索的实质内容时，或者整段只有一两句简短回应、没有可检索的信息时，可写「关键词：无」，不硬写其他关键词；段里只要还有其他可检索的实质内容，就照常记录关键词原词。'
      + '不要用高频称呼、代词、口头禅（如日常喊名字）当关键词，除非该段的核心事件就是起名或称呼；关键词优先选事件、对象、动作、专有名词，例如写“命名 项目代号”而不是只写昵称。',
    parameters: {
      type: 'object',
      properties: {
        category: { type: 'string', description: '英文小写分类 slug：a-z、0-9、连字符。整段归一类时用。' },
        fromTurn: { type: 'number', description: '起始轮次（含）。省略则从上次归档水位之后开始。' },
        toTurn: { type: 'number', description: '结束轮次（含）。省略则到保留边界为止。' },
        segments: {
          type: 'array',
          description: '逐轮判断类别时用：按类别切分的轮次区间数组，每项 {category, fromTurn, toTurn}。'
            + '同一个 category 可以出现多次；给了 segments 就忽略 category/fromTurn/toTurn。'
            + '每个 turn 只能属于一个类别，区间不要重叠。',
          items: {
            type: 'object',
            properties: {
              category: { type: 'string' },
              fromTurn: { type: 'number' },
              toTurn: { type: 'number' },
            },
            required: ['category', 'fromTurn', 'toTurn'],
          },
        },
        selfName: { type: 'string', description: '可选：你在本会话里的自称（英文小写拼音/slug），用作归档文件名前缀。省略则用工作区配置。' },
        manual: { type: 'boolean', description: '仅手动归档使用：允许越过保留窗口，最多归档到 lastTurn - archiveTailTurns；普通归档不要传。' },
        summaries: {
          type: 'array',
          description: '每个类别一段摘要（推荐）：[{category, text}, …]。text 只概述该类别下“本次被归档的那几轮”，200–800 字，不要复述更早历史。'
            + '会逐段追加到当月摘要文件 <会话>/<YYYY-MM>/_summary.md 末尾（前缀是归档日期 + 类别 + 轮次范围），只追加不改旧内容。',
          items: {
            type: 'object',
            properties: {
              category: { type: 'string' },
              text: { type: 'string' },
            },
            required: ['category', 'text'],
          },
        },
        summary: {
          type: 'string',
          description: '仅在只归档一个类别时可用：等同于给该类别一段摘要。多类别时请用 summaries，否则各分类拿不到各自的摘要。',
        },
      },
      required: [],
    },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      // exec.agent 是工具执行包装器，不一定带 ctx；压缩服务要从真实 agent 取。
      let agent = exec.agent
      try {
        const agents = ctx.get('agents')
        agent = agents?.requireInitiator?.() || agent
      } catch { /* 保留 exec.agent 兜底 */ }
      const hasSegments = Array.isArray(args.segments) && args.segments.length > 0
      const slug = normalizeCategory(String(args.category ?? ''))
      if (!hasSegments && !/^[a-z][a-z0-9-]{1,63}$/.test(slug)) {
        throw new Error('类别必须是英文小写 slug（a-z、0-9、连字符），例如 migration-engineering；或改用 segments 逐段指定类别。')
      }
      const cwd = String(agent?.session?.header?.cwd ?? '')
      if (!cwd) throw new Error('读不到当前工作区路径，无法归档。')
      if (isSubagentSession(agent)) {
        throw new Error('子智能体会话不归档：它的内容不是主线上下文，只需保留任务与结果摘要。')
      }
      const sidEarly = sessionIdOf(agent)
      const cfg = resolveConfig(read, cwd, sidEarly)
      // fail-closed：本会话未开启不允许写归档。
      if (!cfg.enabled || !cfg.sessionEnabled) {
        throw new Error('记忆回廊未在本会话开启：先在页签里打开开关，或执行 /palace on。')
      }
      if (!cfg.name) {
        throw new Error('本会话还没有命名记忆。先在「记忆回廊」页签里填一个名字并保存，之后才会开始归档。')
      }
      const { sid, turns } = await loadTurns(agent, cfg)
      if (!turns || turns.length === 0) throw new Error('读不到会话日志或日志为空，未归档。')
      const state = readState(cwd, cfg.rootDirName, sid)
      // 上次归档若出现「文件写了、索引没写」，先补索引再继续。
      let reconcileNote = ''
      try {
        const rec = reconcilePendingIndex(cfg.dir)
        if (rec.added > 0) reconcileNote = `（已补写上次漏记的 ${rec.added} 行索引）`
      } catch { /* 补索引失败不影响本次归档 */ }
      // 保留边界只由保留策略决定，与水位无关——水位高了也不能把边界算没（R-1）。
      const win = await effectiveWindow(agent, cfg)
      const tailFrom = retainedFromCapped(turns, Number.MAX_SAFE_INTEGER, retentionCapBytes(cfg, win))
      // boundary = 可归档的最后一轮；0 表示“全部在保留区”，不是“无限制”。
      // 再压一层：永远不归档最后一轮（它可能正在生成，写下去会截断当前轮）。
      const logLastTurn = turns[turns.length - 1].turn
      const safeLast = logLastTurn > 1 ? logLastTurn - 1 : 0
      const rawBoundary = tailFrom > 0 ? turns[tailFrom - 1].turn : 0
      const manualBoundary = archiveBoundaryFor({ args, cfg, logLastTurn, safeLast, rawBoundary })
      const stateRanges = Array.isArray(state[sid]?.archivedRanges) && state[sid].archivedRanges.length > 0
        ? state[sid].archivedRanges
        : []
      // 覆盖集以「索引里真实存在的行」为准；没有索引才退回 state 区间。
      // 这样 legacy 的 archivedThroughTurn（单点最大值）不会把中间空洞填平。
      const covered = new Set()
      const indexPath = path.join(cfg.dir, 'index.jsonl')
      if (fs.existsSync(indexPath)) {
        try {
          for (const line of stripBom(fs.readFileSync(indexPath, 'utf8')).split('\n')) {
            if (!line.trim()) continue
            let row
            try { row = JSON.parse(line) } catch { continue }
            if (Array.isArray(row.turns) && row.turns.length > 0) {
              for (const t of row.turns) covered.add(Number(t))
            } else {
              const a = Number(row.fromTurn)
              const b = Number(row.toTurn)
              if (Number.isFinite(a) && Number.isFinite(b)) for (let t = a; t <= b; t++) covered.add(t)
            }
          }
        } catch { /* 索引坏则退回 state */ }
      }
      if (covered.size === 0) {
        for (const [a, b] of stateRanges) for (let t = a; t <= b; t++) covered.add(t)
      }
      // 分支建链时继承的已归档区间：不重复归档，也不要求源目录仍存在。
      const forkLink = readForkLink(cwd, cfg.rootDirName, sid)
      if (forkLink) {
        for (const [a, b] of mergeTurnRanges(forkLink.inheritedRanges)) {
          for (let t = a; t <= b; t++) covered.add(t)
        }
      }
      const watermark = covered.size > 0
        ? Math.max(...covered)
        : (Number(state[sid]?.archivedThroughTurn ?? 0) || 0)
      const nameArg = String(args.selfName ?? '').trim()
      if (nameArg && !/^[a-z][a-z0-9-]{1,63}$/.test(nameArg)) {
        throw new Error('selfName 必须是英文小写 slug（a-z、0-9、连字符）。')
      }

      // 按 turn 号索引可归档轮次（有内容的才算）。
      // 有真实 user 消息的轮次即便同时带插件 steer 也要保留；纯注入轮才剔除。
      const byTurn = new Map(turns
        .filter((t) => t.items.length > 0 && (!t.injected || t.items.some((i) => i.kind === 'user')))
        .map((t) => [t.turn, t]))
      // 日志里实际存在的 turn（含无正文的工具轮），用于区分「这一轮没内容」和「这一轮根本不存在」。
      const allTurns = new Set(turns.map((t) => t.turn))
      const lastLogTurn = logLastTurn
      const groups = new Map()
      const addTurn = (cat, t) => {
        if (!groups.has(cat)) groups.set(cat, [])
        groups.get(cat).push(t)
      }
      const eligibleTurns = [...byTurn.keys()]
        .filter((n) => n <= manualBoundary && !covered.has(n))
        .sort((a, b) => a - b)
      const archiveRangeHint = () => {
        const runs = contiguousRuns(eligibleTurns.map((turn) => ({ turn })))
        const ranges = runs.length
          ? runs.map(([a, b]) => (a === b ? `${a}` : `${a}–${b}`)).join(', ')
          : '无'
        return `\n- 当前水位 ${watermark}，可归档边界 ${manualBoundary > 0 ? `turn ${manualBoundary}` : '无（全部在保留区）'}，日志末 turn ${lastLogTurn}`
          + `\n- 实际可归档、未归档 turn：${ranges}`
          + (skippedEmpty > 0 ? `\n- 无正文/纯注入轮已跳过：${skippedEmpty} 个` : '')
          + '\n- 下一步：先用 palace_turns 重新确认范围，只归档上述范围内、尚未归档的 turn。'
      }

      const explicitLo = Number.isFinite(args.fromTurn)
      let skippedEmpty = 0
      if (hasSegments) {
        // 逐段指定类别：轮次顺序不变，每个 turn 只能落一个类别。
        // 任何“不该归档/不存在”的轮次都让整次调用失败，绝不静默跳过（否则水位会骗人）。
        const claimed = new Set()
        const beyond = []
        const alreadyDone = []
        const missing = []
        const claimedDupes = []
        for (const seg of args.segments) {
          const cat = normalizeCategory(String(seg?.category ?? ''))
          if (!/^[a-z][a-z0-9-]{1,63}$/.test(cat)) {
            throw new Error(`segments 里的类别不合法：${cat || '(空)'}（必须是英文小写 slug）`)
          }
          const a = Number(seg.fromTurn)
          const b = Number(seg.toTurn)
          if (!Number.isInteger(a) || !Number.isInteger(b)) {
            throw new Error(`turn 必须是整数：${seg.fromTurn}–${seg.toTurn}`)
          }
          if (!Number.isFinite(a) || !Number.isFinite(b) || a > b) {
            throw new Error(`segments 范围无效：${seg.fromTurn}–${seg.toTurn}`)
          }
          if (a < 1) throw new Error(`segments 起点不能小于 1：${a}（turn 从 1 开始）`)
          for (let n = a; n <= b; n++) {
            if (n > lastLogTurn) { missing.push(n); continue }
            if (manualBoundary <= 0) { beyond.push(n); continue } // 0：全部在保留区，不允许归档
            if (n > manualBoundary) { beyond.push(n); continue }
            if (!allTurns.has(n)) { skippedEmpty += 1; continue } // 无正文轮（纯 steer/注入）
            if (covered.has(n)) { alreadyDone.push(n); continue }
            if (claimed.has(n)) { claimedDupes.push(n); continue }
            const t = byTurn.get(n)
            if (!t) { skippedEmpty += 1; continue }
            claimed.add(n)
            addTurn(cat, t)
          }
        }
        if (beyond.length > 0 || alreadyDone.length > 0 || missing.length > 0 || claimedDupes.length > 0) {
          const fmt = (arr) => arr.slice(0, 12).join(', ') + (arr.length > 12 ? ` …共 ${arr.length} 个` : '')
          throw new Error(
            'segments 里包含了不能归档的轮次，整次调用已拒绝（一个字节都没写）：'
            + (missing.length ? `\n- 日志里不存在这些 turn（最新只到 ${lastLogTurn}）：${fmt(missing)}` : '')
            + (beyond.length
              ? (manualBoundary <= 0
                ? `\n- 当前无可归档轮次（全部在保留区，或只剩正在生成的最后一轮），不是轮次号写错了。被请求的 turn：${fmt(beyond)}`
                : `\n- 超出保留边界（可归档到 turn ${manualBoundary} 为止）：${fmt(beyond)}`)
              : '')
            + (alreadyDone.length ? `\n- 已经归档过：${fmt(alreadyDone)}` : '')
            + (claimedDupes.length ? `\n- 同一轮被分到多个类别：${fmt(claimedDupes)}` : '')
            + archiveRangeHint(),
          )
        }
      } else {
        // 显式给了区间：越界同样整次失败，不静默截断。
        if (explicitLo) {
          if (!Number.isInteger(args.fromTurn)) throw new Error(`fromTurn 必须是整数：${args.fromTurn}`)
          if (args.fromTurn < 1) throw new Error(`fromTurn 不能小于 1：${args.fromTurn}`)
        }
        if (Number.isFinite(args.toTurn)) {
          if (!Number.isInteger(args.toTurn)) throw new Error(`toTurn 必须是整数：${args.toTurn}`)
          if (args.toTurn > lastLogTurn) {
            throw new Error(`toTurn ${args.toTurn} 超出日志末尾（最新 turn ${lastLogTurn}），整次调用已拒绝。` + archiveRangeHint())
          }
          if (manualBoundary > 0 && args.toTurn > manualBoundary) {
            throw new Error(`toTurn ${args.toTurn} 超出保留边界（turn ${manualBoundary}），这些轮次还没到归档时机；整次调用已拒绝。` + archiveRangeHint())
          }
        }
        const lo = explicitLo ? Math.max(1, args.fromTurn) : Math.max(1, watermark + 1)
        const hi = Number.isFinite(args.toTurn) ? args.toTurn : manualBoundary
        const clampedHi = manualBoundary > 0 ? Math.min(hi, manualBoundary) : 0
        if (lo > clampedHi) {
          // 水位已经越过保留边界：不是数据丢失，是最近的轮次还受保留区保护。
          if (manualBoundary <= 0) {
            return `当前无可归档轮次（全部在保留区；或只剩正在生成的最后一轮）。`
          }
          if (watermark >= manualBoundary) {
            return `当前无可归档轮次（全部在保留区）：turn 1–${watermark} 都已归档；turn ${manualBoundary + 1} 之后属于保留区（约 ${(retentionCapBytes(cfg, win) / 1024).toFixed(0)} KB ≈ 窗口的 ${Math.round((cfg.retainFraction || 0) * 100)}%），等会话继续增长、边界越过 ${watermark} 后再归档。`
          }
          return `当前无可归档轮次（全部在保留区）：边界 turn ${manualBoundary}，已归档到 turn ${watermark}，请求范围 ${lo}–${hi}，保留文本量约 ${(retentionCapBytes(cfg, win) / 1024).toFixed(0)} KB（窗口的 ${Math.round((cfg.retainFraction || 0) * 100)}%）。`
        }
        for (const t of byTurn.values()) {
          if (t.turn < lo || t.turn > clampedHi) continue
          if (covered.has(t.turn)) continue
          addTurn(slug, t)
        }
      }

      const allPicked = [...groups.values()].flat().sort((a, b) => a.turn - b.turn)
      if (allPicked.length === 0) {
        return '这些轮次都已经归档过（或不在可归档范围内），没有新的可归档内容。'
      }

      // 先解析 summaries 并校验类别，任何“写了却不生效”的情况必须在落盘之前拒绝（FIX-4）。
      const sumArg = args.summaries
      const perCat = new Map()
      if (Array.isArray(sumArg)) {
        for (const it of sumArg) {
          if (!it || typeof it !== 'object') continue
          const c = String(it.category ?? '').trim()
          if (c) perCat.set(c, String(it.text ?? ''))
        }
      } else if (sumArg && typeof sumArg === 'object') {
        for (const [k, v] of Object.entries(sumArg)) perCat.set(String(k), String(v ?? ''))
      }
      const fallbackSummaryEarly = String(args.summary ?? '').trim()
      const plannedCats = new Set(groups.keys())
      const unmatched = [...perCat.keys()].filter((c) => !plannedCats.has(c))
      if (perCat.size > 0 && unmatched.length === perCat.size) {
        throw new Error(
          `summaries 的类别（${unmatched.join(', ')}）都不在本次 segments 中（实际类别：${[...plannedCats].join(', ')}）；`
          + '已拒绝，未写任何文件。请先核对 segments 与 summaries 的 category。',
        )
      }

      // 关键词行校验：只看该段覆盖的轮次原文，不扫整批；不合格在落盘前驳回。
      const sourceOf = (cat) => (groups.get(cat) || [])
        .map((t) => (t.items || []).map((it) => String(it.text ?? it.args ?? '')).join('\n'))
        .join('\n')
      const kwErrors = []
      for (const [cat, text] of perCat) {
        if (!text.trim()) continue
        const v = validateSummaryKeywords(text, sourceOf(cat))
        if (!v.ok) kwErrors.push(...v.errors.map((e) => `[${cat}] ${e}`))
      }
      if (groups.size === 1 && fallbackSummaryEarly) {
        const cat = [...groups.keys()][0]
        const v = validateSummaryKeywords(fallbackSummaryEarly, sourceOf(cat))
        if (!v.ok) kwErrors.push(...v.errors.map((e) => `[${cat}] ${e}`))
      }
      if (kwErrors.length > 0) {
        throw new Error('摘要关键词校验未通过，未写任何文件：\n- ' + kwErrors.join('\n- ')
          + '\n请换成该段原文里的原词（或写「关键词：无」）后重新调用 palace_archive。')
      }

      // 每个类别一次写入 = 一个文件（超过 maxFileBytes 才按轮分卷）。
      const results = []
      const nsLabel = `${cfg.rootDirName}/${cfg.folder}`
      const nowMs = Date.now() // 本次归档统一时间，文件与摘要落在同一个月
      for (const [cat, list] of groups) {
        list.sort((a, b) => a.turn - b.turn)
        const res = await withSessionWriteLock(sidEarly, () => writeArchive({
          nsDir: cfg.dir,
          nsLabel,
          selfNameSlug: nameArg || cfg.selfNameSlug,
          category: cat,
          turns: list,
          now: nowMs,
          maxFileBytes: Number(cfg.maxFileBytes) > 0 ? Number(cfg.maxFileBytes) : 5_000_000,
          meta: {
            sessionId: sid,
            sessionTitle: agent?.session?.header?.title,
            reason: hasSegments ? '会话模型按类别分段归档' : (explicitLo ? '会话模型指定范围归档' : '会话模型按保留边界归档'),
          },
        }))
        results.push({ cat, count: list.length, res, turns: list.map((t) => t.turn) })
      }

      const lastTurn = allPicked[allPicked.length - 1].turn
      const mergedRanges = mergeRanges([...stateRanges, ...contiguousRuns(allPicked)])
      // archivedThroughTurn 只表示「从 1 开始连续覆盖到哪」，不能拿最大值当连续下界（否则空洞被填平）。
      let throughTurn = 0
      for (const [a, b] of mergedRanges.slice().sort((x, y) => x[0] - y[0])) {
        if (a <= throughTurn + 1) throughTurn = Math.max(throughTurn, b)
        else break
      }
      state[sid] = {
        ...(state[sid] ?? {}),
        archivedRanges: mergedRanges,
        archivedThroughTurn: throughTurn,
        lastArchiveAt: fmtTime(nowMs),
        lastArchiveRange: `${allPicked[0].turn}-${lastTurn}`,
      }
      // 先写摘要、后写状态：摘要失败时 state 还没更新，重试不会变成“已归档过”。
      // sumArg/perCat 已在落盘前解析并校验（FIX-4），这里直接复用。
      const fallbackSummary = fallbackSummaryEarly
      // 月份按对话首轮时间，而不是归档时刻；摘要段头同时写“归档时间 + 对话时间范围”。
      const convStart = allPicked[0]?.startedAt ?? nowMs
      const lastPicked = allPicked[allPicked.length - 1]
      const convEnd = lastPicked?.endedAt ?? lastPicked?.startedAt ?? nowMs
      const month = fmtMonth(convStart)
      let wrote = 0
      const wroteCats = []
      for (const r of results) {
        const text = String(perCat.get(r.cat) ?? (results.length === 1 ? fallbackSummary : '')).trim()
        if (!text) continue
        appendMonthSummary({
          nsDir: cfg.dir,
          month,
          label: `[${r.cat}] ${fmtTurnSpan(r.turns)}`,
          text,
          convStart,
          convEnd,
        })
        wrote += 1
        wroteCats.push(r.cat)
      }
      const usedCats = new Set(results.map((r) => r.cat))
      const unusedCats = [...perCat.keys()].filter((c) => !usedCats.has(c))
      const summaryNote = wrote > 0
        ? `\n已写入 ${wrote} 段摘要（${wroteCats.join(', ')}）：${cfg.rootDirName}/${cfg.folder}/${month}/_summary.md`
        + (unusedCats.length ? `\n⚠ summaries 里这些类别不在本次 segments 中，已忽略：${unusedCats.join(', ')}` : '')
        : '\n（本次没给 summaries，摘要文件未更新。多类别时请用 summaries=[{category,text},…]。）'
      writeState(cwd, cfg.rootDirName, state, sid)
      invalidateStats(sid) // 归档后统计会变，下一次页签打开重新算

      // 归档后把旧轮次从活跃上下文里换掉（等同一次 /compact）：全文已经在磁盘上，不会丢。
      // compactNow 只能等 agent idle，工具执行中调用会抛 active work；排队到本轮结束。
      let compactNote = ''
      if (cfg.compactAfterArchive === true) {
        const queued = queueCompactAfterArchive(ctx, agent, sid)
        compactNote = queued.ok
          ? '\n已排队上下文压缩，本轮结束后触发。'
          : `\n（未压缩：${queued.reason}；诊断 ${JSON.stringify(queued.debug)}）`
      }

      const lines = results.map((r) => {
        const parts = r.res.parts > 1 ? `，分 ${r.res.parts} 卷` : ''
        return `[${r.cat}] ${fmtTurnSpan(r.turns)}${parts}\n  ${r.res.files.join('\n  ')}`
      })
      const skippedNote = skippedEmpty > 0 ? `\n（跳过 ${skippedEmpty} 个无正文轮次）` : ''
      const resultText = `已归档 ${allPicked.length} 轮，共 ${results.length} 个类别：\n${lines.join('\n')}${reconcileNote}${summaryNote}${compactNote}${skippedNote}`
      recordPalaceArchive(sid, {
        turns: allPicked.length,
        categories: results.length,
        fromTurn: allPicked[0]?.turn,
        toTurn: allPicked[allPicked.length - 1]?.turn,
      })
      return resultText
    },
  }
  registerGatedTool(ctx, read, def)
  return def
}

/**
 * 在归档正文里找轮次标题，返回 [{turn, line}]（行号从 0 起）。
 * 新文件用 `## TURN n ·`；只有整份都没有新标记时才退回旧格式 `## 第 n 轮 ·`。
 * 这样正文里被引用的旧标题不会把切片切错。
 */
function turnIndex(lines) {
  const modern = []
  const legacy = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const m = /^## TURN (\d+) · /.exec(line)
    if (m) { modern.push({ turn: Number(m[1]), line: i }); continue }
    const l = /^## 第 (\d+) 轮 · /.exec(line)
    if (l) legacy.push({ turn: Number(l[1]), line: i })
  }
  // 多数派决定用哪套标记：正文里偶尔出现大写 TURN 的引用，不会把整份文件带偏。
  if (modern.length === 0) return legacy
  if (legacy.length === 0) return modern
  return modern.length >= legacy.length ? modern : legacy
}

/**
 * 进程内检索缓存：同一份文件（mtime+size 没变）只读一次磁盘。
 * 不落盘，重启即清空；最多缓存 5 份文件，避免内存膨胀。
 */
const searchCache = new Map()
const SEARCH_CACHE_MAX_BYTES = 64 * 1024 * 1024
const SEARCH_CACHE_MAX_FILES = 100
let searchCacheBytes = 0

function evictSearchCache() {
  while (searchCache.size > SEARCH_CACHE_MAX_FILES || searchCacheBytes > SEARCH_CACHE_MAX_BYTES) {
    const key = searchCache.keys().next().value
    if (key === undefined) break
    const old = searchCache.get(key)
    if (old) searchCacheBytes -= old.size || 0
    searchCache.delete(key)
  }
}

/** 最近事件环形缓冲：steer/归档/检索失败都记一行，页签可见（不用翻会话日志）。 */
const eventLog = []
/** 仅用于页签删除 rules 的服务端确认令牌；进程重启即更换。 */
const CORE_CONFIRM_TOKEN = randomUUID()
function recordEvent(kind, detail) {
  try {
    eventLog.push({ t: new Date().toISOString().replace('T', ' ').slice(0, 19), kind: String(kind), detail: clipCodePoints(detail ?? '', 300) })
    while (eventLog.length > 50) eventLog.shift()
  } catch { /* ignore */ }
}

function loadSearchable(abs) {
  let st
  try { st = fs.statSync(abs) } catch { return null }
  const hit = searchCache.get(abs)
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    searchCache.delete(abs)
    searchCache.set(abs, hit)
    return hit
  }
  let text
  try { text = fs.readFileSync(abs, 'utf8') } catch { return null }
  const lines = text.split('\n')
  const entry = {
    mtimeMs: st.mtimeMs,
    size: st.size,
    lines,
    lowerLines: lines.map((l) => l.toLowerCase()),
    turns: turnIndex(lines),
  }
  const previous = searchCache.get(abs)
  if (previous) searchCacheBytes -= previous.size || 0
  searchCache.set(abs, entry)
  searchCacheBytes += st.size
  evictSearchCache()
  return entry
}

/** 取指定行区间的轮次集合（fromTurn/toTurn），没有范围就返回 null。 */
function sliceTurns(lines, fromTurn, toTurn) {
  const idx = turnIndex(lines)
  if (idx.length === 0) return null
  const want = idx.filter((t) => t.turn >= fromTurn && t.turn <= toTurn)
  if (want.length === 0) return ''
  const start = want[0].line
  const last = want[want.length - 1]
  const next = idx.find((t) => t.line > last.line)
  const end = next ? next.line : lines.length
  return lines.slice(start, end).join('\n')
}

/** 解析归档文件路径：索引里存“相对命名空间”的路径；老数据是 memory-palace/ 开头的相对工作区路径。 */
function resolveArchivePath(cwd, rootDirName, nsDir, rel) {
  const norm = String(rel ?? '').replace(/\\/g, '/')
  if (norm === rootDirName || norm.startsWith(rootDirName + '/')) return path.resolve(cwd, norm)
  return path.join(nsDir, norm)
}

/** 选命名空间目录：默认自己；给了 namespace 就按名字找（大小写不敏感）。 */
function pickNsDir(cwd, rootDirName, sid, namespace) {
  const mine = nsFor(cwd, rootDirName, sid)
  const wanted = String(namespace ?? '').trim()
  if (!wanted) return { dir: mine.dir, folder: mine.folder, ok: true }
  const lower = wanted.toLowerCase()
  if (mine.folder.toLowerCase() === lower) return { dir: mine.dir, folder: mine.folder, ok: true }
  const map = loadNsMap(cwd, rootDirName)
  for (const folder of Object.values(map)) {
    // map 的值也要校验：手改 .namespaces.json 不能把读取导向别的目录。
    const name = String(folder)
    if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{0,31}$/.test(name)) continue
    if (name.toLowerCase() === lower) {
      return { dir: path.join(cwd, rootDirName, name), folder: name, ok: true }
    }
  }
  return { ok: false, dir: mine.dir, folder: mine.folder }
}

// 热记忆板块名。'user' 是板块名，不是 message.role / source 的 'user'。
const CORE_BOARDS = ['identity', 'user', 'rules', 'memories']
// 仅用于 0.3.6 及更早数据的只读兼容；新写入一律使用 user 板块。
const CORE_BOARD_ALIASES = { profile: 'user' }
const CORE_TIERS = ['mind-seal', 'important', 'normal', 'minor', 'keepsake']
// 杂事候选的统一尾巴：短期可回忆即可记，长期重要度另判。
const TRIVIA_CANDIDATE_TAIL = '若是短期可回忆的具体事实、状态或纠正可记杂事，以后仍可被新杂事取代更新；非长期、刚对话、可能变，都不可直接忽略，需认真复判原语义决定是否写入。长期重要的另写入热核或档案；寒暄、重复、无具体信息、纯猜测、提问或反问才直接忽略。'
const CORE_DEFAULT_TIER = {
  identity: 'important',
  user: 'normal',
  rules: 'mind-seal',
  memories: 'normal',
}
const CORE_SCHEMA_VERSION = 1
const CORE_READ_MAX_TOKENS = 40000

function normalizeCoreBoard(board) {
  const key = String(board || '').trim()
  return CORE_BOARD_ALIASES[key] || key
}

function migrateCoreBoardDir(coreDir, from = 'profile', to = 'user') {
  if (!coreDir) return
  const source = path.join(coreDir, from)
  const target = path.join(coreDir, to)
  if (!fs.existsSync(source)) return
  if (!fs.existsSync(target)) {
    try { fs.renameSync(source, target); return } catch { /* fall through */ }
    try {
      fs.mkdirSync(target, { recursive: true })
      fs.cpSync(source, target, { recursive: true })
      fs.rmSync(source, { recursive: true, force: true })
      return
    } catch { return }
  }
  // 两边都有时只补缺失文件，冲突保留旧目录，绝不覆盖。
  try {
    for (const e of fs.readdirSync(source, { withFileTypes: true })) {
      const src = path.join(source, e.name)
      const dst = path.join(target, e.name)
      if (e.isFile() && !fs.existsSync(dst)) fs.copyFileSync(src, dst)
    }
    try { fs.rmdirSync(source) } catch { /* 冲突文件留在旧目录 */ }
  } catch { /* 迁移失败不影响读取已有 user 目录 */ }
}

function rewriteCoreBoardMetadata(dir) {
  if (!dir || !fs.existsSync(dir)) return
  let names = []
  try { names = fs.readdirSync(dir) } catch { return }
  for (const name of names) {
    if (!name.endsWith('.md')) continue
    const file = path.join(dir, name)
    try {
      const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
      if (!raw.startsWith('---\n')) continue
      const end = raw.indexOf('\n---', 4)
      if (end < 0) continue
      const head = raw.slice(0, end)
      const next = head.replace(/"board"\s*:\s*"profile"/g, '"board":"user"')
      if (next === head) continue
      const tmp = `${file}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
      fs.writeFileSync(tmp, next + raw.slice(end), 'utf8')
      fs.renameSync(tmp, file)
    } catch { /* 单条元数据损坏不阻塞其他条目 */ }
  }
}

function migrateCoreLayout(coreDir) {
  if (!coreDir || !fs.existsSync(coreDir)) return
  migrateCoreBoardDir(coreDir, 'profile', 'user')
  rewriteCoreBoardMetadata(path.join(coreDir, 'user'))
  const projects = path.join(coreDir, 'projects')
  if (!fs.existsSync(projects)) return
  try {
    for (const e of fs.readdirSync(projects, { withFileTypes: true })) {
      if (!e.isDirectory()) continue
      const projectCore = path.join(projects, e.name)
      migrateCoreBoardDir(projectCore, 'profile', 'user')
      rewriteCoreBoardMetadata(path.join(projectCore, 'user'))
    }
  } catch { /* 项目目录迁移失败不阻塞核心读取 */ }
}

/** memory-core 目录：只对已命名且启用的会话生效；未命名不创建目录。 */
function coreDirFor(cwd, cfg) {
  if (!cwd || !cfg || !cfg.name) return null
  const folder = cfg.coreFolder || cfg.folder || cfg.name
  if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{0,31}$/.test(String(folder))) return null
  const core = path.join(cwd, 'memory-palace', folder, '_core')
  migrateCoreLayout(core)
  return core
}

/** 只读检查旧 profile 目录残留；不迁移、不删除、不覆盖。 */
function coreMigrationWarnings(cwd, cfg) {
  const out = []
  if (!cwd || !cfg || !cfg.name) return out
  const folder = cfg.coreFolder || cfg.folder || cfg.name
  if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{0,31}$/.test(String(folder))) return out
  const core = path.join(cwd, 'memory-palace', folder, '_core')
  const inspect = (root, prefix) => {
    const old = path.join(root, 'profile')
    if (!fs.existsSync(old)) return
    const target = path.join(root, 'user')
    let files = []
    try { files = fs.readdirSync(old).filter((n) => n.endsWith('.md')) } catch { return }
    const conflicts = files.filter((n) => fs.existsSync(path.join(target, n)))
    out.push(`${prefix}检测到旧 profile 目录残留：${files.length} 个文件${conflicts.length ? `，与 user 同名 ${conflicts.length} 个` : ''}；未自动合并，请备份后人工确认。`)
  }
  inspect(core, '')
  const projects = path.join(core, 'projects')
  try {
    for (const e of fs.readdirSync(projects, { withFileTypes: true })) {
      if (e.isDirectory()) inspect(path.join(projects, e.name), `项目 ${e.name}：`)
    }
  } catch { /* ignore */ }
  return out
}

// 项目热记忆永远跟会话自己的目录走，不跟族核 coreFolder 走。
function projectCoreDir(cwd, cfg) {
  if (!cwd || !cfg || !cfg.name) return null
  const folder = cfg.folder || cfg.name
  if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{0,31}$/.test(String(folder))) return null
  const core = path.join(cwd, 'memory-palace', folder, '_core')
  migrateCoreLayout(core)
  return core
}

function projectStateFile(cwd, cfg) {
  const root = projectCoreDir(cwd, cfg)
  return root ? path.join(root, 'projects.json') : null
}

function readProjectState(cwd, cfg) {
  const file = projectStateFile(cwd, cfg)
  if (!file || !fs.existsSync(file)) return {}
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  } catch { return {} }
}

function familyFoldersForCfg(cwd, cfg) {
  const out = new Map()
  const ownFolder = cfg?.folder || cfg?.name
  if (!ownFolder) return out
  out.set(ownFolder, '')
  if (!cfg.familyId) return out
  try {
    const loaded = loadFamilies(cwd)
    const fam = loaded?.state?.families?.[cfg.familyId]
    if (!fam) return out
    if (fam.rootFolder) out.set(fam.rootFolder, fam.rootSessionId || '')
    for (const m of fam.members || []) if (m.folder) out.set(m.folder, m.sessionId || '')
  } catch { /* 家族状态读取失败时按独立会话处理 */ }
  return out
}

function familyShareSupported(cfg) {
  return cfg?.familyRole === 'root' || cfg?.familyRole === 'child'
}

function familySharedDocs(cwd, cfg) {
  const ownFolder = cfg?.folder || cfg?.name
  const out = []
  if (!ownFolder || !familyShareSupported(cfg)) return out
  for (const [folder, ownerSessionId] of familyFoldersForCfg(cwd, cfg)) {
    if (folder === ownFolder) continue
    let r
    try { r = listDocs(cwd, folder, { includeArchived: false, limit: 1000 }) } catch { continue }
    for (const doc of r.items || []) {
      if (doc.familyShared !== true || doc.archived === true) continue
      if (ownerSessionId && doc.ownerSessionId !== ownerSessionId) continue
      out.push({
        ...doc,
        ownerName: folder,
        readOnly: true,
        canEdit: false,
        canArchive: false,
        canShare: false,
        effectiveEnabled: doc.enabled !== false,
      })
    }
  }
  return out
}

function familySharedLabelClash(cwd, cfg, label, currentId) {
  const clean = String(label || '').trim()
  if (!clean) return null
  const ownFolder = cfg?.folder || cfg?.name
  if (!ownFolder || !familyShareSupported(cfg)) return null
  for (const [folder, ownerSessionId] of familyFoldersForCfg(cwd, cfg)) {
    if (folder === ownFolder) continue
    const r = listDocs(cwd, folder, { includeArchived: false, limit: 1000 })
    const hit = (r.items || []).find((d) => d.id !== currentId && d.projectLabel === clean && d.familyShared === true && d.archived !== true && (!ownerSessionId || d.ownerSessionId === ownerSessionId))
    if (hit) return { ownerName: folder, id: hit.id }
  }
  return null
}

function familySharedProjectOwner(cwd, cfg, label) {
  const clean = String(label || '').trim()
  if (!clean || !familyShareSupported(cfg)) return ''
  const ownFolder = cfg?.folder || cfg?.name
  for (const [folder, ownerSessionId] of familyFoldersForCfg(cwd, cfg)) {
    if (folder === ownFolder) continue
    const r = listDocs(cwd, folder, { includeArchived: false, limit: 1000 })
    const hit = (r.items || []).find((d) => d.projectLabel === clean && d.familyShared === true && d.archived !== true && (!ownerSessionId || d.ownerSessionId === ownerSessionId))
    if (hit) return folder
  }
  return ''
}

function readFamilySharedDoc(cwd, cfg, id) {
  const ownFolder = cfg?.folder || cfg?.name
  if (!ownFolder || !familyShareSupported(cfg)) return null
  for (const [folder, ownerSessionId] of familyFoldersForCfg(cwd, cfg)) {
    if (folder === ownFolder) continue
    const got = readDoc(cwd, folder, id)
    if (!got.ok) continue
    const doc = got.doc || {}
    if (doc.familyShared !== true || doc.archived === true) continue
    if (ownerSessionId && doc.ownerSessionId !== ownerSessionId) continue
    return { ...got, ownerName: folder, readOnly: true, canEdit: false, canArchive: false, canShare: false }
  }
  return null
}

function isProjectEnabled(cwd, cfg, label) {
  if (!label) return true
  const docs = listDocs(cwd, cfg.name, { includeArchived: false, limit: 1000 })
  if ((docs.items || []).some((d) => d.projectLabel === label && d.archived !== true && d.enabled !== false)) return true
  if (!cfg?.familyId) return false
  const ownFolder = cfg.folder || cfg.name
  for (const [folder, ownerSessionId] of familyFoldersForCfg(cwd, cfg)) {
    if (!folder || folder === ownFolder) continue
    const r = listDocs(cwd, folder, { includeArchived: false, limit: 1000 })
    if ((r.items || []).some((d) => d.projectLabel === label && d.familyShared === true && d.archived !== true && d.enabled !== false && (!ownerSessionId || d.ownerSessionId === ownerSessionId))) return true
  }
  return false
}

function normalizeCoreProjectLabel(raw) {
  if (raw == null) return { ok: true, label: '' }
  const label = String(raw).trim().replace(/\s+/g, ' ')
  if (!label) return { ok: true, label: '' }
  const words = label.split(' ')
  if (words.length > 5) return { ok: false, error: 'projectLabel 最多 5 个英文单词。' }
  if (!words.every((w) => /^[A-Za-z0-9][A-Za-z0-9._+#-]*$/.test(w))) {
    return { ok: false, error: 'projectLabel 只接受英文单词（字母或数字开头）。' }
  }
  return { ok: true, label }
}

function projectFolderName(label) {
  const slug = String(label).toLowerCase().replace(/[^a-z0-9._+#-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'project'
  const hash = createHash('sha1').update(String(label)).digest('hex').slice(0, 6)
  return `${slug}-${hash}`
}

function projectRoot(cwd, cfg, label) {
  const core = projectCoreDir(cwd, cfg)
  if (!core || !label) return ''
  const state = readProjectState(cwd, cfg)
  let folder = state[label]?.folder
  if (!folder) {
    folder = projectFolderName(label)
    state[label] = { ...(state[label] || {}), folder, enabled: state[label]?.enabled === true, archived: state[label]?.archived === true }
    writeProjectState(cwd, cfg, state)
  }
  return path.join(core, 'projects', folder)
}

function projectBoardDir(cwd, cfg, label, board) {
  const root = projectRoot(cwd, cfg, label)
  return root ? path.join(root, normalizeCoreBoard(board)) : ''
}

function pruneEmptyProjectCore(cwd, cfg, label) {
  if (!label) return
  const state = readProjectState(cwd, cfg)
  const folder = state[label]?.folder
  const core = projectCoreDir(cwd, cfg)
  if (!folder || !core) return
  const dir = path.join(core, 'projects', folder)
  if (!fs.existsSync(dir)) return
  try {
    const files = fs.readdirSync(dir, { recursive: true }).filter((name) => {
      const full = path.join(dir, name)
      return fs.statSync(full).isFile()
    })
    if (files.length === 0) fs.rmSync(dir, { recursive: true, force: true })
  } catch { /* 清理空目录失败不阻塞写入 */ }
}

function listProjectCoreDirs(cwd, cfg) {
  const core = projectCoreDir(cwd, cfg)
  if (!core) return []
  const root = path.join(core, 'projects')
  if (!fs.existsSync(root)) return []
  return fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== '.orphan').map((d) => ({
    folder: d.name,
    dir: path.join(root, d.name),
  }))
}

function findProjectLabelById(cwd, cfg, id) {
  const wanted = String(id || '')
  if (!wanted) return ''
  for (const p of listProjectCoreDirs(cwd, cfg)) {
    for (const board of CORE_BOARDS) {
      const file = path.join(p.dir, board, `${wanted}.md`)
      if (!fs.existsSync(file)) continue
      const entry = parseCoreEntry(file, board)
      if (entry?.projectLabel) return entry.projectLabel
    }
  }
  return ''
}

function writeProjectState(cwd, cfg, state) {
  const file = projectStateFile(cwd, cfg)
  if (!file) return false
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
  fs.renameSync(tmp, file)
  return true
}

function setProjectEnabled(cwd, cfg, label, enabled) {
    const clean = clipCodePoints(String(label || '').trim(), 80)
  if (!clean) return { ok: false, error: '项目 label 不能为空。' }
  const state = readProjectState(cwd, cfg)
  state[clean] = {
    ...(state[clean] || {}),
    enabled: Boolean(enabled),
    archived: enabled ? false : state[clean]?.archived === true,
    updatedAt: new Date().toISOString(),
  }
  writeProjectState(cwd, cfg, state)
  return { ok: true, label: clean, enabled: Boolean(enabled) }
}

function pruneStaleProjectState(cwd, cfg, docLabels) {
  const state = readProjectState(cwd, cfg)
  const core = projectCoreDir(cwd, cfg)
  let changed = false
  for (const [label, info] of Object.entries(state)) {
    if (!info || typeof info !== 'object') { delete state[label]; changed = true; continue }
    const folder = String(info.folder || '')
    const dir = core && folder ? path.join(core, 'projects', folder) : ''
    let hasFiles = false
    if (dir && fs.existsSync(dir)) {
      try { hasFiles = fs.readdirSync(dir, { recursive: true }).some((name) => fs.statSync(path.join(dir, name)).isFile()) } catch { hasFiles = false }
    }
    if (!hasFiles && !docLabels.has(label) && info.enabled !== true) {
      delete state[label]
      changed = true
    }
  }
  if (changed) writeProjectState(cwd, cfg, state)
}

function listProjectLabels(cwd, cfg) {
  const docs = listDocs(cwd, cfg.name, { includeArchived: true, limit: 1000 }).items || []
  const docLabels = new Set(docs.map((d) => d.projectLabel).filter(Boolean))
  pruneStaleProjectState(cwd, cfg, docLabels)
  const labels = new Set()
  for (const board of CORE_BOARDS) {
    for (const e of readCoreBoard(cwd, cfg, board).entries) {
      if (e.projectLabel) labels.add(e.projectLabel)
    }
  }
  for (const e of readProjectEntries(cwd, cfg).entries) {
    if (e.projectLabel) labels.add(e.projectLabel)
  }
  // 只列还有未归档项目档案（含停用）或项目热记忆的项目，避免历史空壳项目污染下拉。
  for (const d of docs) {
    if (!d.archived && d.projectLabel) labels.add(d.projectLabel)
  }
  const state = readProjectState(cwd, cfg)
  return [...labels].sort().map((label) => ({
    label,
    enabled: isProjectEnabled(cwd, cfg, label),
    archived: state[label]?.archived === true,
  }))
}

function setProjectArchived(cwd, cfg, label, archived) {
    const clean = clipCodePoints(String(label || '').trim(), 80)
  if (!clean) return { ok: false, error: '项目 label 不能为空。' }
  const state = readProjectState(cwd, cfg)
  state[clean] = {
    ...(state[clean] || {}),
    enabled: archived ? false : state[clean]?.enabled === true,
    archived: Boolean(archived),
    updatedAt: new Date().toISOString(),
  }
  writeProjectState(cwd, cfg, state)
  return { ok: true, label: clean, archived: Boolean(archived) }
}

function syncProjectArchive(cwd, cfg, label, opts = {}) {
  const clean = String(label || '').trim()
  if (!clean) return
  const docs = listDocs(cwd, cfg.name, { includeArchived: false, limit: 1000 })
  const active = (docs.items || []).some((d) => d.projectLabel === clean && d.archived !== true)
  if (active) return
  setProjectArchived(cwd, cfg, clean, true)
  if (opts.orphan) orphanProjectCore(cwd, cfg, clean)
}

function orphanProjectCore(cwd, cfg, label) {
  const core = projectCoreDir(cwd, cfg)
  if (!core) return
  const state = readProjectState(cwd, cfg)
  const folder = state[label]?.folder || projectFolderName(label)
  const src = path.join(core, 'projects', folder)
  if (!fs.existsSync(src)) return
  const orphanRoot = path.join(core, 'projects', '.orphan')
  fs.mkdirSync(orphanRoot, { recursive: true })
  const ts = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
  let dest = path.join(orphanRoot, `${folder}-${ts}`)
  let n = 1
  while (fs.existsSync(dest)) dest = path.join(orphanRoot, `${folder}-${ts}-${n++}`)
  fs.renameSync(src, dest)
  state[label] = {
    ...(state[label] || {}),
    folder,
    enabled: false,
    archived: true,
    orphaned: true,
    orphanPath: path.relative(core, dest).replace(/\\/g, '/'),
    updatedAt: new Date().toISOString(),
  }
  writeProjectState(cwd, cfg, state)
}

function updateDocWithProjectEffects(cwd, cfg, sid, id, input) {
  const before = (listDocs(cwd, cfg.name, { includeArchived: true, limit: 1000 }).items || []).find((d) => d.id === id)
  const r = updateDoc(cwd, cfg.name, sid, id, input || {})
  if (r.ok && before?.projectLabel && r.doc?.projectLabel && before.projectLabel !== r.doc.projectLabel) {
    migrateProjectCoreLabel(cwd, cfg, before.projectLabel, r.doc.projectLabel)
  }
  if (r.ok && r.doc?.projectLabel) {
    if (r.doc.enabled !== false && r.doc.archived !== true) restoreProjectOrphan(cwd, cfg, r.doc.projectLabel)
    else syncProjectArchive(cwd, cfg, r.doc.projectLabel)
  }
  return r
}

function restoreProjectOrphan(cwd, cfg, label) {
  const clean = String(label || '').trim()
  if (!clean) return
  const core = projectCoreDir(cwd, cfg)
  if (!core) return
  const state = readProjectState(cwd, cfg)
  const info = state[clean]
  if (!info?.orphaned || !info.orphanPath) return
  const src = path.join(core, info.orphanPath)
  const folder = info.folder || projectFolderName(clean)
  const dest = path.join(core, 'projects', folder)
  if (!fs.existsSync(src) || fs.existsSync(dest)) return
  fs.renameSync(src, dest)
  state[clean] = {
    ...info,
    folder,
    enabled: true,
    archived: false,
    orphaned: false,
    orphanPath: '',
    updatedAt: new Date().toISOString(),
  }
  writeProjectState(cwd, cfg, state)
}

/** 项目档案改 label 时，把旧 label 的项目热记忆迁到新 label；旧 label 仍有活跃档案则不动。 */
function migrateProjectCoreLabel(cwd, cfg, oldLabel, newLabel) {
  const oldClean = String(oldLabel || '').trim()
  const newClean = String(newLabel || '').trim()
  if (!oldClean || !newClean || oldClean === newClean) return
  const core = projectCoreDir(cwd, cfg)
  if (!core) return
  const docs = listDocs(cwd, cfg.name, { includeArchived: false, limit: 1000 })
  const oldStillActive = (docs.items || []).some((d) => d.projectLabel === oldClean && d.archived !== true && d.enabled !== false)
  if (oldStillActive) return
  const state = readProjectState(cwd, cfg)
  const oldFolder = state[oldClean]?.folder || projectFolderName(oldClean)
  const newFolder = state[newClean]?.folder || projectFolderName(newClean)
  const oldDir = path.join(core, 'projects', oldFolder)
  const newDir = path.join(core, 'projects', newFolder)
  if (!fs.existsSync(oldDir)) return
  fs.mkdirSync(path.join(core, 'projects'), { recursive: true })
  if (fs.existsSync(newDir)) {
    // 目标已有目录时只合并缺失文件，绝不覆盖已有条目。
    for (const board of CORE_BOARDS) {
      const from = path.join(oldDir, board)
      const to = path.join(newDir, board)
      if (!fs.existsSync(from)) continue
      fs.mkdirSync(to, { recursive: true })
      for (const name of fs.readdirSync(from)) {
        if (!name.endsWith('.md')) continue
        const target = path.join(to, name)
        if (!fs.existsSync(target)) fs.copyFileSync(path.join(from, name), target)
      }
    }
    for (const board of CORE_BOARDS) {
      const dir = path.join(oldDir, board)
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
    }
  } else {
    fs.renameSync(oldDir, newDir)
  }
  // 改 frontmatter 的 projectLabel，保证注入/读取按新 label 找到。
  for (const board of CORE_BOARDS) {
    const dir = path.join(newDir, board)
    if (!fs.existsSync(dir)) continue
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.md')) continue
      const file = path.join(dir, name)
      const entry = parseCoreEntry(file, board)
      if (!entry) continue
      try {
        const meta = { ...entry, projectLabel: newClean }
        delete meta.content
        fs.writeFileSync(file, `---\n${JSON.stringify(meta)}\n---\n${entry.content}\n`, 'utf8')
      } catch { /* 单条损坏不阻塞迁移 */ }
    }
  }
  state[newClean] = {
    ...(state[newClean] || {}),
    folder: newFolder,
    enabled: true,
    archived: false,
    orphaned: false,
    orphanPath: '',
    updatedAt: new Date().toISOString(),
  }
  delete state[oldClean]
  writeProjectState(cwd, cfg, state)
}

function coreBoardDir(cwd, cfg, board) {
  const root = coreDirFor(cwd, cfg)
  return root ? path.join(root, normalizeCoreBoard(board)) : null
}

function coreStateFile(cwd, cfg, name) {
  const root = coreDirFor(cwd, cfg)
  return root ? path.join(root, name) : null
}

function readCoreState(cwd, cfg, name, fallback) {
  const file = coreStateFile(cwd, cfg, name)
  if (!file || !fs.existsSync(file)) return fallback
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeCoreState(cwd, cfg, name, value) {
  const file = coreStateFile(cwd, cfg, name)
  if (!file) return false
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
    fs.renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

function deleteCoreState(cwd, cfg, name) {
  const file = coreStateFile(cwd, cfg, name)
  if (!file) return false
  try { fs.rmSync(file, { force: true }); return true } catch { return false }
}

function readCorePending(cwd, cfg) {
  const v = readCoreState(cwd, cfg, '.inject-pending.json', { entries: [] })
  return Array.isArray(v?.entries)
    ? v.entries
      .filter((x) => x && typeof x.id === 'string' && CORE_BOARDS.includes(normalizeCoreBoard(x.board)))
      .map((x) => ({ ...x, board: normalizeCoreBoard(x.board) }))
      .slice(0, 20)
    : []
}

function writeCorePending(cwd, cfg, entries) {
  return writeCoreState(cwd, cfg, '.inject-pending.json', { entries: entries.slice(0, 20), updatedAt: new Date().toISOString() })
}

function markCorePending(cwd, cfg, id, board) {
  if (cfg.coreInjection === 'off') return { ok: false, error: 'coreInjection 处于 off；先开启注入。' }
  if (cfg.coreReadOnly) return { ok: false, error: '分身只能读本体热记忆。' }
  const safeBoard = CORE_BOARDS.includes(normalizeCoreBoard(board)) ? normalizeCoreBoard(board) : ''
  const safeId = String(id || '')
  if (!safeBoard || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(safeId)) return { ok: false, error: '无效 id/board' }
  let entry = readCoreBoard(cwd, cfg, safeBoard).entries.find((e) => e.id === safeId)
  if (!entry) {
    entry = readProjectEntries(cwd, cfg).entries.find((e) => e.id === safeId && e.board === safeBoard)
  }
  if (!entry) return { ok: false, error: '找不到该条目' }
  const pending = readCorePending(cwd, cfg).filter((p) => !(p.id === safeId && p.board === safeBoard))
  pending.push({ id: safeId, board: safeBoard })
  if (!writeCorePending(cwd, cfg, pending)) return { ok: false, error: '写入 pending 失败' }
  return { ok: true, pending }
}

function coreAllTokens(cwd, cfg) {
  let total = 0
  for (const board of CORE_BOARDS) {
    const r = readCoreEntries(cwd, cfg, board)
    if (r && r.ok) total += Number(r.injectableTokens ?? r.tokens) || 0
  }
  return total
}

function coreInjectState(cwd, cfg, sid) {
  const current = Boolean(sid && lastInjectedTurn.has(sid))
  const activeInjection = cfg.coreInjection !== 'off'
  const per = sid && activeInjection ? readCoreState(cwd, cfg, `.inject-last-${sid}.json`, null) : null
  const perManual = sid && activeInjection ? readCoreState(cwd, cfg, `.inject-last-manual-${sid}.json`, null) : null
  const writes = writeStatsState(sid)
  return {
    ok: true,
    pending: readCorePending(cwd, cfg),
    last: per || (current && activeInjection ? readCoreState(cwd, cfg, '.inject-last.json', null) : null),
    lastManual: perManual || (current && activeInjection ? readCoreState(cwd, cfg, '.inject-last-manual.json', null) : null),
    retrieval: retrievalState(sid),
    archive: archiveState(sid),
    writes,
    docs: writes?.docs || null,
    injection: cfg.coreInjection,
    budget: cfg.coreInjectionBudget,
  }
}

function parseCoreEntry(file, board) {
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
    if (!raw.startsWith('---\n')) return null
    const end = raw.indexOf('\n---', 4)
    if (end < 0) return null
    const meta = JSON.parse(raw.slice(4, end))
    if (!meta || typeof meta.id !== 'string') return null
    if (normalizeCoreBoard(meta.board) !== normalizeCoreBoard(board)) return null
    const content = raw.slice(end + 4).replace(/^\n/, '').replace(/\s+$/, '')
    return {
      schemaVersion: Number.isInteger(meta.schemaVersion) ? meta.schemaVersion : 1,
      id: meta.id,
      board,
      scope: typeof meta.scope === 'string' ? meta.scope : 'own',
      familyId: typeof meta.familyId === 'string' ? meta.familyId : '',
      projectLabel: typeof meta.projectLabel === 'string' ? meta.projectLabel : '',
      tier: CORE_TIERS.includes(meta.tier) ? meta.tier : (CORE_DEFAULT_TIER[board] || 'normal'),
      created: String(meta.created ?? ''),
      updated: String(meta.updated ?? ''),
      tags: Array.isArray(meta.tags)
      ? meta.tags.filter((x) => typeof x === 'string').map((x) => clipCodePoints(x.trim(), 16)).filter(Boolean).slice(0, 8)
        : [],
      source: meta.source === 'user' ? 'user' : 'model',
      rev: Number.isInteger(meta.rev) ? meta.rev : 1,
      content,
      file,
    }
  } catch {
    return null
  }
}

function readCoreBoard(cwd, cfg, board) {
  const dir = coreBoardDir(cwd, cfg, board)
  if (!dir || !fs.existsSync(dir)) return { entries: [], errors: [] }
  const entries = []
  const errors = []
  let names = []
  try {
    names = fs.readdirSync(dir)
  } catch {
    return { entries, errors: ['<readdir failed>'] }
  }
  for (const name of names) {
    if (!name.endsWith('.md')) continue
    const entry = parseCoreEntry(path.join(dir, name), board)
    if (entry) entries.push(entry)
    else errors.push(name)
  }
  // 列表按创建顺序稳定排序；编辑条目不会因为 updated 变化而跳位。
  entries.sort((a, b) => String(b.created).localeCompare(String(a.created)) || String(b.updated).localeCompare(String(a.updated)))
  return { entries, errors }
}

function readProjectEntriesOwn(cwd, cfg, labelFilter = '') {
  const out = []
  const errors = []
  const wanted = String(labelFilter || '').trim()
  for (const p of listProjectCoreDirs(cwd, cfg)) {
    for (const board of CORE_BOARDS) {
      const dir = path.join(p.dir, board)
      if (!fs.existsSync(dir)) continue
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.md')) continue
        const file = path.join(dir, name)
        const entry = parseCoreEntry(file, board)
        if (!entry) { errors.push(`${board}/${name}`); continue }
        if (wanted && entry.projectLabel !== wanted) continue
        out.push(entry)
      }
    }
  }
  out.sort((a, b) => String(b.created).localeCompare(String(a.created)) || String(b.updated).localeCompare(String(a.updated)))
  return { entries: out, errors }
}

function readProjectEntries(cwd, cfg, labelFilter = '') {
  const own = readProjectEntriesOwn(cwd, cfg, labelFilter)
  const out = [...own.entries]
  const errors = [...own.errors]
  if (!cfg?.familyId) return { entries: out, errors }
  const ownFolder = cfg.folder || cfg.name
  const ownDocs = listDocs(cwd, cfg.name, { includeArchived: false, limit: 1000 }).items || []
  const ownActiveLabels = new Set(
    ownDocs.filter((d) => d.enabled !== false && d.archived !== true && d.projectLabel).map((d) => d.projectLabel)
  )
  for (const [folder, ownerSessionId] of familyFoldersForCfg(cwd, cfg)) {
    if (!folder || folder === ownFolder) continue
    const docs = listDocs(cwd, folder, { includeArchived: false, limit: 1000 }).items || []
    const sharedLabels = new Set(
      docs.filter((d) => d.familyShared === true && d.enabled !== false && d.archived !== true && d.projectLabel)
        .filter((d) => !ownerSessionId || d.ownerSessionId === ownerSessionId)
        .filter((d) => !ownActiveLabels.has(d.projectLabel))
        .map((d) => d.projectLabel)
    )
    if (!sharedLabels.size) continue
    const ownerCfg = { ...cfg, name: folder, folder, familyId: '', coreFolder: folder, coreReadOnly: false }
    const shared = readProjectEntriesOwn(cwd, ownerCfg, labelFilter)
    for (const entry of shared.entries) {
      if (!entry.projectLabel || !sharedLabels.has(entry.projectLabel)) continue
      out.push({ ...entry, ownerName: folder, shared: true })
    }
    for (const err of shared.errors) errors.push(`family/${folder}/${err}`)
  }
  out.sort((a, b) => String(b.created).localeCompare(String(a.created)) || String(b.updated).localeCompare(String(a.updated)))
  return { entries: out, errors }
}

function coreEntryMatchesId(e, raw) {
  const id = String(raw || '').trim()
  if (!e || !id) return false
  return e.id === id || `${e.board}/${e.id}` === id
}

function readCoreEntries(cwd, cfg, section, opts = {}) {
  if (!cfg?.name) return { ok: false, error: '本会话还没有记忆名；先给会话命名再使用 memory-core。' }
  if (!cfg.enabled || !cfg.sessionEnabled) return { ok: false, error: '记忆回廊未启用（全局或本会话开关关闭）。' }
  const want = normalizeCoreBoard(section)
  const boards = want === 'all' ? CORE_BOARDS : [want]
  if (boards.some((b) => !CORE_BOARDS.includes(b))) return { ok: false, error: `未知板块：${section}` }
  const maxEntries = Math.min(Math.max(Number(opts.maxEntries) || 200, 1), 200)
  const maxTokens = Math.min(Math.max(Number(opts.maxTokens) || CORE_READ_MAX_TOKENS, 500), CORE_READ_MAX_TOKENS)
  const all = []
  const errors = []
  for (const board of boards) {
    const r = readCoreBoard(cwd, cfg, board)
    for (const e of r.entries) all.push(e)
    for (const f of r.errors) errors.push(`${board}/${f}`)
  }
  const project = readProjectEntries(cwd, cfg)
  for (const e of project.entries) {
    if (!boards.includes(e.board)) continue
    all.push({ ...e, budgetExcluded: !isProjectEnabled(cwd, cfg, e.projectLabel) })
  }
  for (const f of project.errors) errors.push(`projects/${f}`)
  // 兼容旧数据：候选确认后曾残留“待确认”标签；显示时清掉，空标签补“规则”。
  for (const e of all) {
    if (Array.isArray(e.tags) && e.tags.includes('待确认')) {
      e.tags = e.tags.filter((t) => t !== '待确认')
      if (e.tags.length === 0) e.tags = ['规则']
    }
  }
  const wantedId = String(opts.id || '').trim()
  if (wantedId) {
    const found = all.find((e) => coreEntryMatchesId(e, wantedId))
    if (!found) return { ok: true, entries: [], errors, truncated: false, total: 0, tokens: 0, injectableTokens: 0, notFound: true }
    if (found.budgetExcluded) return { ok: true, entries: [found], errors, truncated: false, total: 1, tokens: 0, injectableTokens: 0 }
    const selectedTokens = estimateTokens(found.content) + 40
    if (selectedTokens > maxTokens) {
      const cut = truncateCoreText(found.content, Math.max(0, maxTokens - 40))
      const entry = { ...found, content: cut, readTruncated: true }
      const tokens = estimateTokens(cut) + 40
      return { ok: true, entries: [entry], errors, truncated: false, total: 1, tokens, injectableTokens: entry.tier === 'keepsake' ? 0 : tokens }
    }
    return { ok: true, entries: [found], errors, truncated: false, total: 1, tokens: selectedTokens, injectableTokens: found.tier === 'keepsake' ? 0 : selectedTokens }
  }
  const out = []
  let used = 0
  let injectableTokens = 0
  let truncated = false
  for (const e of all) {
    if (out.length >= maxEntries) { truncated = true; break }
    if (e.budgetExcluded) {
      out.push(e)
      continue
    }
    const cost = estimateTokens(e.content) + 40
    if (e.tier !== 'keepsake') injectableTokens += cost
    if (used + cost > maxTokens) {
      truncated = true
      if (out.length === 0) {
        const cut = truncateCoreText(e.content, Math.max(0, maxTokens - 40))
        if (cut) {
          out.push({ ...e, content: cut, readTruncated: true })
          used += estimateTokens(cut) + 40
        }
      }
      continue
    }
    out.push(e)
    used += cost
  }
  return { ok: true, entries: out, errors, truncated, total: all.length, tokens: used, injectableTokens }
}

function formatCoreEntry(e) {
  const tags = e.tags.length ? ` · tags=${e.tags.join(',')}` : ''
  return `--- ${e.board}/${e.id} · ${e.tier} · rev ${e.rev}${tags}\n${e.content.trim()}\n`
}

function coreReadText(cwd, cfg, section, opts = {}) {
  const migrationWarnings = coreMigrationWarnings(cwd, cfg)
  const warningText = migrationWarnings.length ? `【迁移告警】${migrationWarnings.join(' ')}\n\n` : ''
  const r = readCoreEntries(cwd, cfg, section, opts)
  if (!r.ok) return `${warningText}【记忆核心】${r.error}`
  const visible = r.entries.filter((e) => !e.budgetExcluded)
  if (visible.length === 0) {
    if (opts.id) return `${warningText}【记忆核心 · ${section}】没有找到 id 为「${String(opts.id).trim()}」的条目。`
    if (r.total > 0) return `${warningText}【记忆核心 · ${section}】有 ${r.total} 条，但当前读取预算（${CORE_READ_MAX_TOKENS} tokens）不足，或项目已停用；可提高 limit、分段读取或先启用项目。`
    const dir = coreDirFor(cwd, cfg)
    return `${warningText}【记忆核心 · ${section}】为空${dir ? `（${dir}）` : ''}。`
  }
  const body = visible.map(formatCoreEntry).join('\n')
  const note = (r.truncated
    ? `\n（已截断：当前显示 ${visible.length}/${r.total} 条，约 ${r.tokens} tokens；可用更大 limit 分段读）`
    : '') + (visible.some((e) => e.readTruncated) ? '\n（单条内容过长，已按读取预算截断）' : '') + (r.errors?.length ? `\n（有 ${r.errors.length} 个文件解析失败已跳过：${r.errors.slice(0, 5).join('、')}${r.errors.length > 5 ? '…' : ''}）` : '')
  return `${warningText}【记忆核心 · ${section}】${visible.length} 条，约 ${r.tokens} tokens${note}\n\n${body}`
}

function coreTierOf(section, tier) {
  if (section === 'rules' && (!CORE_TIERS.includes(tier) || tier === 'normal' || tier === 'minor' || tier === 'keepsake')) return 'mind-seal'
  if (CORE_TIERS.includes(tier)) return tier
  return CORE_DEFAULT_TIER[section] || 'normal'
}

function normalizeCoreTags(tags) {
  if (!Array.isArray(tags)) return { ok: true, tags: [] }
  const out = []
  for (const raw of tags) {
    if (typeof raw !== 'string') continue
    const t = raw.replace(/^#+/, '').trim()
    if (!t) continue
    if (t.length > 16) return { ok: false, error: `tag「${clipCodePoints(t, 24)}…」太长：每个 tag 最多 16 字。` }
    if (!out.includes(t)) out.push(t)
    if (out.length > 8) return { ok: false, error: 'tag 最多 8 个。' }
  }
  return { ok: true, tags: out }
}

function coreNow() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function isArchivedReadOnly(cwd, cfg) {
  const folder = String(cfg?.folder || '')
  if (!folder) return false
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(cwd, 'memory-palace', folder, 'meta.json'), 'utf8'))
    return meta?.archivedReadOnly === true
  } catch { return false }
}

function pruneAllCoreBackups(backupDir, max = 10) {
  let names = []
  try {
    names = fs.readdirSync(backupDir)
  } catch {
    return
  }
  const groups = new Map()
  for (const name of names) {
    const idx = name.indexOf('.bak-')
    if (idx <= 0) continue
    const id = name.slice(0, idx)
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id).push(name)
  }
  for (const list of groups.values()) {
    for (const name of list.sort().reverse().slice(max)) {
      try { fs.unlinkSync(path.join(backupDir, name)) } catch { /* 清不掉就留着 */ }
    }
  }
}

function pruneCoreBackups(backupDir, id, max = 10) {
  pruneAllCoreBackupsForId(backupDir, id, max)
}

function pruneAllCoreBackupsForId(backupDir, id, max = 10) {
  let names = []
  try {
    names = fs.readdirSync(backupDir)
  } catch {
    return
  }
  const mine = names.filter((name) => name.startsWith(`${id}.bak-`)).sort().reverse()
  for (const name of mine.slice(max)) {
    try { fs.unlinkSync(path.join(backupDir, name)) } catch { /* 清不掉就留着 */ }
  }
}

function maintainCoreStore(root) {
  try { pruneAllCoreBackups(path.join(root, '.backup'), 10) } catch { /* 清理失败不影响写入 */ }
  try { pruneTrash(path.join(root, '.trash')) } catch { /* 清理失败不影响写入 */ }
}

function writeCoreEntry(cwd, cfg, input) {
  if (isArchivedReadOnly(cwd, cfg)) return { ok: false, error: '旧根已归档只读，不能写入热记忆。' }
  const requestedLabel = input.projectLabel === undefined && input.id
    ? findProjectLabelById(cwd, cfg, input.id)
    : (input.projectLabel ?? '')
  const labelResult = normalizeCoreProjectLabel(requestedLabel)
  if (!labelResult.ok) return { ok: false, error: labelResult.error }
  let projectWarning = ''
  let routingWarning = ''
  if (labelResult.label) {
    const allDocs = listDocs(cwd, cfg.name, { includeArchived: true, limit: 1000 }).items || []
    const matching = allDocs.filter((d) => d.projectLabel === labelResult.label)
    const live = matching.filter((d) => d.archived !== true)
    if (live.length === 0) {
      return {
        ok: false,
        error: matching.length
          ? `项目「${labelResult.label}」已归档；请先取消归档并启用后再绑定热记忆。`
          : `项目「${labelResult.label}」不存在；请先建立项目档案再绑定热记忆。`,
      }
    }
    if (live.every((d) => d.enabled === false)) {
      projectWarning = `项目「${labelResult.label}」当前已停用；条目已写入，但不会参与注入，启用项目后才生效。`
    }
    if (live.length === 0) {
      const sharedOwner = familySharedProjectOwner(cwd, cfg, labelResult.label)
      if (sharedOwner) {
        return { ok: false, error: `项目「${labelResult.label}」由家族成员 ${sharedOwner} 家族共用；当前会话只能读取，不能写入该项目热记忆。` }
      }
    }
  }
  const previousLabel = normalizeCoreProjectLabel(input.previousProjectLabel ?? '').label || ''
  const oldRoot = previousLabel ? projectRoot(cwd, cfg, previousLabel) : coreDirFor(cwd, cfg)
  const root = labelResult.label ? projectRoot(cwd, cfg, labelResult.label) : coreDirFor(cwd, cfg)
  if (!root) return { ok: false, error: '本会话还没有记忆名；先给会话命名。' }
  if (!cfg.enabled || !cfg.sessionEnabled) return { ok: false, error: '记忆回廊未启用（全局或本会话开关关闭）。' }
  if (cfg.coreReadOnly && !labelResult.label) return { ok: false, error: '分身只能读本体热记忆；项目热记忆可写自己的项目。' }
  const section = normalizeCoreBoard(input.section ?? input.board ?? '') // 这里是热记忆板块，不是消息 role/source
  if (!CORE_BOARDS.includes(section)) return { ok: false, error: `未知板块：${section}` }
  if (String(input.tier || '') === 'keepsake' && section !== 'memories') {
    return { ok: false, error: '留念层级只允许放在关键记忆（memories）板块。' }
  }
  const content = String(input.content ?? '').replace(/\s+$/, '')
  if (!content.trim()) return { ok: false, error: '内容不能为空。' }
  if (content.length > 100000) return { ok: false, error: '单条内容超过 100000 字符，请拆分。' }
  // 极窄板块 lint：只抓明确的主语错位，不猜语义，不阻止保存。
  const trimmedContent = content.trim()
  if (section === 'user' && /^(?:我的角色|我的定位|我的名字|我的能力|我的设定)/.test(trimmedContent) && !/用户|对方|本人/.test(trimmedContent)) {
    routingWarning = '这更像助手自述，建议改放 identity。'
  } else if (section === 'identity' && /(?:用户画像|用户本人)/.test(trimmedContent)) {
    routingWarning = '这更像用户画像，建议改放 user。'
  }
  let id = String(input.id || '').trim()
  if (id && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(id)) return { ok: false, error: 'id 只能英文/数字/点/下划线/连字符，最长 81。' }
  if (!id) id = `${section}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
  const dir = path.join(root, section)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${id}.md`)
  // 跨板块查重：同一 id 只允许存在于一个板块，避免删除时串板块。
  for (const board of CORE_BOARDS) {
    if (board === section) continue
    if (board === input.allowMoveFrom && input.source === 'user') continue
    if (fs.existsSync(path.join(root, board, `${id}.md`))) {
      return { ok: false, error: `id 已存在于 ${board} 板块，请换一个 id。` }
    }
  }
  const existing = fs.existsSync(file) ? parseCoreEntry(file, section) : null
  if (fs.existsSync(file) && !existing) return { ok: false, error: '同名文件存在但无法解析；请先修复或另取 id，避免覆盖。' }
  if (existing && input.rev !== undefined && input.rev !== null && Number(input.rev) !== existing.rev) {
    return { ok: false, code: 'conflict', error: `条目已被修改（当前 rev ${existing.rev}），请刷新后重试。`, rev: existing.rev }
  }
  // 内容查重：跨板块也拒绝完全相同正文，避免同一段内容占多份注入预算。
  const normalizedContent = content.replace(/\s+/g, ' ').trim()
  try {
    for (const board of CORE_BOARDS) {
      const boardDir = path.join(root, board)
      if (!fs.existsSync(boardDir)) continue
      for (const name of fs.readdirSync(boardDir)) {
        if (!name.endsWith('.md')) continue
        if (board === section && name === `${id}.md`) continue
        if (input.allowMoveFrom && input.source === 'user' && board === input.allowMoveFrom && name === `${input.allowMoveId}.md`) continue
        const other = parseCoreEntry(path.join(boardDir, name), board)
        if (!other) continue
        if (String(other.content || '').replace(/\s+/g, ' ').trim() === normalizedContent) {
          return { ok: false, code: 'duplicate', duplicateId: other.id, error: `内容与 ${board}/${other.id} 重复；请更新已有条目，不要新建。` }
        }
      }
    }
  } catch { /* 查重失败不阻塞写入 */ }
  if (section === 'rules' && input.source !== 'user') {
    const requested = input.tier !== undefined ? coreTierOf('rules', input.tier) : (existing?.tier || 'mind-seal')
    if (requested !== 'important') {
      return { ok: false, error: 'rules 铁律级需要用户在页签确认；模型只能直写/修改重要级 rules。' }
    }
    if (existing && existing.tier !== 'important') {
      return { ok: false, error: '已有铁律级不能由模型修改；请由用户确认或提候选。' }
    }
    input.tier = 'important'
  }
  let tags = existing?.tags || []
  if (Array.isArray(input.tags)) {
    const normalized = normalizeCoreTags(input.tags)
    if (!normalized.ok) return normalized
    tags = normalized.tags
  }
  const now = coreNow()
  const meta = {
    schemaVersion: CORE_SCHEMA_VERSION,
    id,
    board: section,
    scope: input.scope || existing?.scope || 'own',
    familyId: cfg.familyId || existing?.familyId || '',
    projectLabel: labelResult.label || existing?.projectLabel || '',
    tier: input.tier !== undefined ? coreTierOf(section, input.tier) : (existing?.tier || coreTierOf(section)),
    created: existing?.created || now,
    updated: now,
    tags,
    source: input.source === 'user' ? 'user' : (existing?.source || 'model'),
    rev: (existing?.rev || 0) + 1,
  }
  if (existing) {
    const backupDir = path.join(root, '.backup')
    fs.mkdirSync(backupDir, { recursive: true })
    fs.copyFileSync(file, path.join(backupDir, `${id}.bak-${Date.now()}-${randomUUID().slice(0, 6)}`))
    pruneCoreBackups(backupDir, id, 10)
  }
  const body = `---\n${JSON.stringify(meta)}\n---\n${content}\n`
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, body, 'utf8')
  fs.renameSync(tmp, file)
  maintainCoreStore(root)
  // 改绑/解绑：旧位置同一 id 的文件在新位置写成功后再删，避免两个位置各留一份。
  if (oldRoot && oldRoot !== root && !(cfg.coreReadOnly && !previousLabel)) {
    try { fs.rmSync(path.join(oldRoot, section, `${id}.md`), { force: true }) } catch { /* 旧文件清理失败不阻塞写入 */ }
    if (previousLabel) pruneEmptyProjectCore(cwd, cfg, previousLabel)
  }
  const warning = [projectWarning, routingWarning].filter(Boolean).join('；')
  return { ok: true, meta, file: path.relative(cwd, file), ...(warning ? { warning } : {}) }
}

function removeCoreEntry(cwd, cfg, id, opts = {}) {
  if (isArchivedReadOnly(cwd, cfg)) return { ok: false, error: '旧根已归档只读，不能删除热记忆。' }
  const root = coreDirFor(cwd, cfg)
  if (!root) return { ok: false, error: '本会话还没有记忆名。' }
  if (!cfg.enabled || !cfg.sessionEnabled) return { ok: false, error: '记忆回廊未启用。' }
  const safeId = String(id || '').trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(safeId)) return { ok: false, error: '无效 id。' }
  const wanted = opts.board && CORE_BOARDS.includes(normalizeCoreBoard(opts.board)) ? [normalizeCoreBoard(opts.board)] : CORE_BOARDS
  const hits = []
  // 分身只允许删自己项目目录里的条目，本体核心一律不碰。
  if (!cfg.coreReadOnly) {
    for (const board of wanted) {
      const file = path.join(root, board, `${safeId}.md`)
      if (fs.existsSync(file)) hits.push({ board, file, base: root })
    }
  }
  if (hits.length === 0 || !cfg.coreReadOnly) {
    for (const p of listProjectCoreDirs(cwd, cfg)) {
      for (const board of wanted) {
        const file = path.join(p.dir, board, `${safeId}.md`)
        if (fs.existsSync(file)) {
          if (cfg.coreReadOnly) hits.push({ board, file, base: p.dir, project: true })
          else if (!hits.length) hits.push({ board, file, base: p.dir, project: true })
        }
      }
    }
  }
  if (hits.length > 1) return { ok: false, error: '同一 id 在多个板块存在；请指定 board 后再删除。' }
  if (hits.length === 0) return { ok: false, error: cfg.coreReadOnly ? '找不到自己的项目热记忆条目；本体条目不能由分身删除。' : '找不到要删除的条目。' }
  const { board, file, base } = hits[0]
  if (board === 'rules' && !opts.allowRules) return { ok: false, error: 'rules 的删除需要用户在页签里确认；模型不能直接删。' }
  const trash = path.join(base || root, '.trash')
  fs.mkdirSync(trash, { recursive: true })
  fs.renameSync(file, path.join(trash, `${safeId}.deleted-${Date.now()}.md`))
  const trashPruned = pruneTrash(trash)
  return { ok: true, board, id: safeId, trashPruned }
}

function moveCoreEntry(cwd, cfg, id, fromBoard, toBoard, opts = {}) {
  const root = coreDirFor(cwd, cfg)
  if (!root) return { ok: false, error: '本会话还没有记忆名。' }
  if (!cfg.enabled || !cfg.sessionEnabled) return { ok: false, error: '记忆回廊未启用。' }
  if (cfg.coreReadOnly) return { ok: false, error: '分身只能读本体热记忆，不能转移。' }
  const safeId = String(id || '').trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(safeId)) return { ok: false, error: '无效 id。' }
  const from = normalizeCoreBoard(fromBoard)
  const to = normalizeCoreBoard(toBoard)
  if (!CORE_BOARDS.includes(from) || !CORE_BOARDS.includes(to)) return { ok: false, error: '未知板块。' }
  if (from === to) return { ok: false, error: '源板块和目标板块相同。' }
  if (from === 'rules' && !opts.allowRules) return { ok: false, error: 'rules 的转移需要用户在页签里确认。' }
  const source = path.join(root, from, `${safeId}.md`)
  if (!fs.existsSync(source)) return { ok: false, error: '找不到源条目。' }
  const target = path.join(root, to, `${safeId}.md`)
  if (fs.existsSync(target)) return { ok: false, error: '目标板块里已有同 id 条目，未覆盖。' }
  const entry = parseCoreEntry(source, from)
  if (!entry) return { ok: false, error: '源条目解析失败。' }
  const tier = from === 'rules' ? (CORE_DEFAULT_TIER[to] || 'normal') : entry.tier
  const newId = `${to}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
  const written = writeCoreEntry(cwd, cfg, {
    id: newId,
    section: to,
    content: entry.content,
    tier,
    tags: entry.tags,
    source: 'user',
    allowMoveFrom: from,
    allowMoveId: safeId,
  })
  if (!written.ok) return written
  const removed = removeCoreEntry(cwd, cfg, safeId, { board: from, allowRules: true })
  if (!removed.ok) return { ok: false, error: `目标已写入，但源条目清理失败：${removed.error}` }
  // 转移后旧 ID 不再存在；清掉旧的手动注入 pending，避免死引用。
  try {
    const pending = readCorePending(cwd, cfg).filter((p) => !(p.id === safeId && normalizeCoreBoard(p.board) === from))
    writeCorePending(cwd, cfg, pending)
  } catch { /* pending 清理失败不影响转移 */ }
  return { ok: true, id: newId, oldId: safeId, from, to, meta: written.meta }
}

function truncateCoreText(text, maxTokens) {
  if (maxTokens <= 0) return ''
  const s = sanitizeLoneSurrogates(text)
  if (estimateTokens(s) <= maxTokens) return s
  const chars = Array.from(s)
  let lo = 0
  let hi = chars.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (estimateTokens(chars.slice(0, mid).join('')) <= maxTokens) lo = mid
    else hi = mid - 1
  }
  return lo <= 0 ? '' : chars.slice(0, lo).join('').trimEnd() + '…'
}

const CORE_TIER_RULES = {
  'mind-seal': { turns: 1, tokens: 0 },
  important: { turns: 5, tokens: 10000 },
  normal: { turns: 12, tokens: 30000 },
  minor: { turns: 0, tokens: 0 },
}

function coreTierRules(cfg) {
  return {
    ...CORE_TIER_RULES,
    important: { turns: Number(cfg.coreTierImportantTurns) || 5, tokens: Number(cfg.coreTierImportantTokens) || 10000 },
    normal: { turns: Number(cfg.coreTierNormalTurns) || 12, tokens: Number(cfg.coreTierNormalTokens) || 30000 },
  }
}

function coreTierState(state) {
  const base = state && typeof state === 'object' ? state : {}
  const cur = base.coreTier && typeof base.coreTier === 'object' ? base.coreTier : {}
  return {
    turnsSince: { ...(cur.turnsSince || {}) },
    outputTokensSince: { ...(cur.outputTokensSince || {}) },
    minorPending: cur.minorPending === true,
  }
}

function bumpCoreTier(cwd, cfg, sid, { outputTokens = 0, turns = 1 } = {}) {
  const state = readState(cwd, cfg.rootDirName, sid)
  const tier = coreTierState(state)
  for (const name of ['mind-seal', 'important', 'normal', 'minor']) {
    tier.turnsSince[name] = (Number(tier.turnsSince[name]) || 0) + (Number(turns) || 0)
    tier.outputTokensSince[name] = (Number(tier.outputTokensSince[name]) || 0) + (Number(outputTokens) || 0)
  }
  state.coreTier = tier
  writeState(cwd, cfg.rootDirName, state, sid)
}

function activeCoreTiers(cwd, cfg, sid) {
  const tier = coreTierState(readState(cwd, cfg.rootDirName, sid))
  const active = new Set(['mind-seal'])
  const rules = coreTierRules(cfg)
  for (const name of ['important', 'normal']) {
    const rule = rules[name]
    if ((Number(tier.turnsSince[name]) || 0) >= rule.turns || (Number(tier.outputTokensSince[name]) || 0) >= rule.tokens) active.add(name)
  }
  if (tier.minorPending) active.add('minor')
  return { active, tier }
}

function resetCoreTiers(cwd, cfg, sid, active) {
  const state = readState(cwd, cfg.rootDirName, sid)
  const tier = coreTierState(state)
  for (const name of active) {
    if (name === 'mind-seal') continue
    tier.turnsSince[name] = 0
    tier.outputTokensSince[name] = 0
  }
  if (active.has('minor')) tier.minorPending = false
  state.coreTier = tier
  writeState(cwd, cfg.rootDirName, state, sid)
}

function coreCandidateList(cwd, cfg, sid) {
  const state = readState(cwd, cfg.rootDirName, sid)
  return Array.isArray(state?.coreCandidates)
    ? state.coreCandidates.slice(-20).map((c) => ({ ...c, section: normalizeCoreBoard(c.section) || 'memories' }))
    : []
}

function coreCandidateAdd(cwd, cfg, sid, candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return
  const state = readState(cwd, cfg.rootDirName, sid)
  const current = Array.isArray(state.coreCandidates) ? state.coreCandidates : []
  const seen = new Set(current.map((c) => String(c.text || '').toLowerCase().replace(/\s+/g, '')))
  for (const c of candidates) {
    const key = String(c.text || '').toLowerCase().replace(/\s+/g, '')
    if (!key || seen.has(key)) continue
    seen.add(key)
    // section 是热记忆板块（可能是 'user 板块'），与消息 role/source 的 'user' 无关。
    current.push({
      id: `cand-${randomUUID()}`,
    text: clipCodePoints(c.text || '', 800),
    proposedText: clipCodePoints(c.proposedText || c.text || '', 800),
      section: CORE_BOARDS.includes(normalizeCoreBoard(c.section)) ? normalizeCoreBoard(c.section) : 'memories',
      tier: normalizeCoreBoard(c.section) === 'rules'
        ? (c.tier === 'important' ? 'important' : 'mind-seal')
        : (CORE_TIERS.includes(c.tier) ? c.tier : 'normal'),
      kind: String(c.kind || 'explicit'),
      tags: ['待确认', ...(normalizeCoreTags(c.tags).tags || [])].slice(0, 8),
      confidence: Number(c.confidence) || 0.6,
      reason: String(c.reason || ''),
      at: new Date().toISOString(),
    })
  }
  state.coreCandidates = current.slice(-20)
  writeState(cwd, cfg.rootDirName, state, sid)
}

function autoCaptureHighConfidence(cwd, cfg, sid, text) {
  try {
    if (!cfg?.enabled || !cfg?.sessionEnabled || !cfg?.name) return
    if (cfg.coreReadOnly) return
    const raw = String(text || '').trim()
    if (raw.length < 6) return
    if (/(token|api[_-]?key|secret|password|密码|密钥|npm_[A-Za-z0-9])/i.test(raw)) return
    // 冒号前是解释/举例，命令在冒号后：大概率是引述，不自动捕获。
    const colonParts = raw.split(/[:：]/)
    if (colonParts.length > 1) {
      const explicit = /(记住|请记住|要记得|记下|别忘|从现在起|从今往后|以后都|今后)/
      const commandInPrefix = explicit.test(colonParts[0])
      const quoteMarker = /(比如|例如|像|这种|有些|可能|引述|引用|举例|角色自设|归类|规则)/.test(colonParts[0])
      if (!commandInPrefix && quoteMarker) return { wrote: 0, queued: 0, classify: [] }
    }
    const existing = []
    for (const board of CORE_BOARDS) {
      for (const e of readCoreBoard(cwd, cfg, board).entries) existing.push(String(e.content || ''))
    }
    const { candidates } = extractCandidates(raw, { existing, max: 2 })
    const classify = []
    for (const c of candidates) {
      const proposed = String(c.proposedText || c.text || '').trim()
      if (!proposed) continue
      // 严格命令只负责识别，不替模型选板块；规则也由模型判断后走候选。
      const explicitCommand = /(记住|请记住|要记得|记下|别忘|从现在起|从今往后|以后都|今后)/.test(String(c.text || ''))
      const isQuestion = /[?？]\s*$/.test(String(c.text || ''))
      if (explicitCommand && !isQuestion && Number(c.confidence) >= 0.78) classify.push(proposed)
    }
    if (classify.length > 0) {
      recordEvent('auto-capture', `${String(sid).slice(0, 8)}… classify=${classify.length}`)
    }
    return { wrote: 0, queued: 0, classify }
  } catch { /* 自动捕获失败不影响对话 */ }
}

function sendMemoryClassifySteer(agent, sid, items) {
  if (!agent || !sid || !items?.length || isChatModeAgent(agent)) return
  try {
    const list = items.map((x) => `- ${x}`).join('\n')
    const text = `【系统指令 · 记忆归档】用户明确要求记住以下内容：\n${list}\n请按语义判断板块并直接写入：先看主语——助手自己（我/我的角色/我的定位/我的名字）→identity；用户本人（用户/他/她/对方）→user 板块；事件/决策→memories，项目事实→项目档案；纪律/流程/测试规范→rules；规则只进候选。不要按单个词或称呼猜板块。不要询问用户，不要复述。`
    const message = assertUserMessage({
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'dsh-memory-palace' },
    })
    agent.steer(message)
    recordEvent('memory-classify-steer', `${String(sid).slice(0, 8)}… items=${items.length}`)
  } catch { /* steer 失败不阻塞对话 */ }
}

function coreCandidateRemove(cwd, cfg, sid, id) {
  const state = readState(cwd, cfg.rootDirName, sid)
  const list = Array.isArray(state.coreCandidates) ? state.coreCandidates : []
  const next = list.filter((c) => c.id !== id)
  state.coreCandidates = next
  writeState(cwd, cfg.rootDirName, state, sid)
  return { ok: true, removed: list.length - next.length }
}

function coreCandidateAccept(cwd, cfg, sid, id) {
  const state = readState(cwd, cfg.rootDirName, sid)
  const list = Array.isArray(state.coreCandidates) ? state.coreCandidates : []
  const item = list.find((c) => c.id === id)
  if (!item) return { ok: false, error: '候选不存在' }
  const itemTags = normalizeCoreTags(Array.isArray(item.tags) ? item.tags.filter((t) => t !== '待确认') : [])
  const kindTag = { correction: '纠正', preference: '偏好', identity: '身份', fact: '事实' }[item.kind] || '规则'
  const tags = itemTags.ok && itemTags.tags.length ? itemTags.tags : [kindTag]
  const r = writeCoreEntry(cwd, cfg, {
    section: CORE_BOARDS.includes(normalizeCoreBoard(item.section)) ? normalizeCoreBoard(item.section) : 'memories',
    content: item.proposedText || item.text,
    tier: CORE_TIERS.includes(item.tier) ? item.tier : 'normal',
    tags,
    source: 'user',
  })
  if (!r.ok) return r
  recordPalaceWrite(sid, {
    id: r.meta.id,
    section: r.meta.board,
    content: item.proposedText || item.text,
    action: 'create',
  })
  coreCandidateRemove(cwd, cfg, sid, id)
  return { ok: true, entry: r.meta }
}

function copyRootCoreForTransfer(cwd, cfg, fromFolder, toFolder) {
  if (!fromFolder || !toFolder || fromFolder === toFolder) return { copied: 0, conflicts: [] }
  const from = path.join(cwd, cfg.rootDirName, fromFolder, '_core')
  const to = path.join(cwd, cfg.rootDirName, toFolder, '_core')
  migrateCoreLayout(from)
  migrateCoreLayout(to)
  if (!fs.existsSync(from)) return { copied: 0, conflicts: [] }
  let copied = 0
  const conflicts = []
  for (const board of CORE_BOARDS) {
    const src = path.join(from, board)
    if (!fs.existsSync(src)) continue
    const dst = path.join(to, board)
    fs.mkdirSync(dst, { recursive: true })
    for (const name of fs.readdirSync(src)) {
      if (!name.endsWith('.md')) continue
      const target = path.join(dst, name)
      if (fs.existsSync(target)) { conflicts.push(`${board}/${name}`); continue }
      fs.copyFileSync(path.join(src, name), target)
      copied += 1
    }
  }
  return { copied, conflicts }
}

function coreHasActiveFiles(coreDir) {
  if (!coreDir || !fs.existsSync(coreDir)) return false
  for (const board of CORE_BOARDS) {
    const dir = path.join(coreDir, board)
    if (!fs.existsSync(dir)) continue
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isFile() && e.name.endsWith('.md')) return true
    }
  }
  return false
}

function moveRootCoreForTransfer(cwd, cfg, fromFolder, toFolder) {
  if (!fromFolder || !toFolder || fromFolder === toFolder) return { moved: false, copied: 0, conflicts: [] }
  const root = path.join(cwd, cfg.rootDirName)
  const from = path.join(root, fromFolder, '_core')
  const to = path.join(root, toFolder, '_core')
  if (!fs.existsSync(from)) return { moved: false, copied: 0, conflicts: [] }
  // 只迁移 identity / user 板块 / rules / memories；_core/projects 是会话私有，必须留在旧根。
  const copy = copyRootCoreForTransfer(cwd, cfg, fromFolder, toFolder)
  if (copy.conflicts.length) return { moved: false, ...copy }
  for (const board of CORE_BOARDS) {
    const srcBoard = path.join(from, board)
    if (!fs.existsSync(srcBoard)) continue
    for (const name of fs.readdirSync(srcBoard)) {
      if (!name.endsWith('.md')) continue
      try { fs.rmSync(path.join(srcBoard, name), { force: true }) } catch { /* 删不掉就保留，不阻塞 */ }
    }
    try { fs.rmdirSync(srcBoard) } catch { /* 还有非 md 文件时保留目录 */ }
  }
  try { fs.rmdirSync(from) } catch { /* projects / projects.json 仍在时保留 _core */ }
  return { moved: true, ...copy }
}

function coreFileDigest(file) {
  try { return createHash('sha256').update(fs.readFileSync(file)).digest('hex') } catch { return '' }
}

function listActiveCoreFiles(coreDir) {
  const out = []
  for (const board of CORE_BOARDS) {
    const dir = path.join(coreDir, board)
    if (!fs.existsSync(dir)) continue
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isFile() && e.name.endsWith('.md')) out.push(path.join(dir, e.name))
    }
  }
  return out
}

function cleanupFormerRootCore(cwd, cfg, sid) {
  const status = familyStatus(cwd, sid)
  const family = status?.membership?.family
  if (!family || status?.membership?.role !== 'root') return { ok: false, error: '只有当前根会话可以清理旧根热核' }
  if (!family.formerRootFolder || family.formerRootFolder === family.rootFolder) return { ok: false, error: '没有旧根热核可清理' }
  if (!family.formerRootSessionId) return { ok: false, error: '缺少旧根会话 ID，无法确认会话已删除' }
  if ((family.members || []).some((m) => m.sessionId === family.formerRootSessionId)) {
    return { ok: false, error: '旧根仍是家族成员（转移根后的分身），不能清理' }
  }
  if (resolveSessionLog(family.formerRootSessionId)) {
    return { ok: false, error: '旧根会话仍然存在或已归档但日志还在，不能清理' }
  }
  try {
    const loaded = loadFamilies(cwd)
    for (const fam of Object.values(loaded?.state?.families || {})) {
      if (fam.rootSessionId === family.formerRootSessionId) return { ok: false, error: '旧根仍是其他家族的根会话' }
      if ((fam.members || []).some((m) => m.sessionId === family.formerRootSessionId)) {
        return { ok: false, error: '旧根仍属于其他家族' }
      }
    }
  } catch { /* 校验失败时拒绝清理更安全 */ return { ok: false, error: '无法校验旧根归属，拒绝清理' } }
  const oldCore = path.join(cwd, cfg.rootDirName, family.formerRootFolder, '_core')
  const newCore = coreDirFor(cwd, cfg)
  migrateCoreLayout(oldCore)
  if (!fs.existsSync(oldCore)) return { ok: true, removed: 0, message: '旧根热核已不存在' }
  if (!coreHasActiveFiles(newCore)) return { ok: false, error: '新根还没有活跃热记忆，先重建或确认后再清' }
  const files = listActiveCoreFiles(oldCore)
  const missing = files.filter((file) => {
    const rel = path.relative(oldCore, file)
    const target = path.join(newCore, rel)
    return !fs.existsSync(target) || coreFileDigest(target) !== coreFileDigest(file)
  })
  if (missing.length) return { ok: false, error: `新根缺少 ${missing.length} 条旧热记忆，未清理`, missing: missing.map((f) => path.relative(oldCore, f)) }
  try {
    fs.rmSync(oldCore, { recursive: true, force: true })
    return { ok: true, removed: files.length, folder: family.formerRootFolder }
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err) }
  }
}

function collectGraphSources(cwd, cfg) {
  const out = []
  try {
    for (const board of CORE_BOARDS) {
      for (const e of readCoreBoard(cwd, cfg, board).entries) {
        out.push({
          type: 'core', id: e.id, scope: 'self',
          text: e.content, title: String(e.content || '').split('\n')[0],
          tags: e.tags || [], createdAt: e.created, updatedAt: e.updated,
        })
      }
    }
  } catch { /* ignore */ }
  try {
    for (const t of listTrivia(cfg)) {
      if (!cfg.triviaEnabled) break
      if (t.status === 'archived' || t.status === 'superseded') continue
      const exp = Date.parse(t.expiresAt || '') || 0
      if (exp && exp <= Date.now()) continue
      out.push({ type: 'trivia', id: t.id, scope: 'self', text: t.text, tags: t.tags || [], createdAt: t.createdAt, updatedAt: t.updatedAt, lastAccessAt: t.lastAccessAt })
    }
  } catch { /* ignore */ }
  try {
    const docs = listDocs(cwd, cfg.name, { includeArchived: false, limit: 1000 }).items || []
    for (const d of docs) {
      if (d.archived === true || d.enabled === false) continue
      out.push({ type: 'doc', id: d.id, scope: 'self', title: d.title, tags: d.tags || [], updatedAt: d.updated || d.created })
    }
  } catch { /* ignore */ }
  return out
}

/** 源数据比图新才重建；查询与每日维护共用。 */
function refreshTagGraph(cwd, cfg, opts = {}) {
  const existing = loadGraph(cfg)
  const builtAt = Date.parse(existing?.builtAt || '') || 0
  const sources = collectGraphSources(cwd, cfg)
  const fingerprint = fingerprintOf(sources)
  // 先看指纹；源没变且未满 60 秒才走快路径，写入后立即可见。
  if (!opts.force && existing && existing.fingerprint === fingerprint && Date.now() - builtAt < 60 * 1000) return existing
  // 每日强制重算一次，保证权重随日期衰减；源没变且未满一天则复用。
  const stale = Date.now() - builtAt > 24 * 60 * 60 * 1000
  if (!opts.force && existing && existing.fingerprint === fingerprint && !stale) return existing
  const graph = buildGraph(sources, { now: Date.now() })
  saveGraph(cfg, graph)
  const tagsChanged = !existing || (existing.tags?.length || 0) !== graph.tags.length
  if (tagsChanged || stale) {
    try {
      const candidates = collectAliasCandidates(graph.tags)
      if (candidates.length) mergeAliasCandidates(cfg, candidates)
    } catch { /* 影子记录失败不影响图 */ }
  }
  return graph
}

/** 杂事自动召回：只按 tag/实体匹配，正文不参与；图谱只做附加参考。 */
function recallTriviaWithGraph(cwd, cfg, query, limit = 3) {
  const direct = recallTrivia(cfg, query, { limit })
  if (!cfg.tagGraphEnabled || !query) return { items: direct, relatedTags: [] }
  let graph
  try { graph = refreshTagGraph(cwd, cfg) } catch { return { items: direct, relatedTags: [] } }
  const graphRes = queryGraph(graph, { keyword: query, scope: 'self', depth: 1, limit: 12 })
  const byId = new Map(listTrivia(cfg).map((item) => [String(item.id), item]))
  const merged = new Map(direct.map((item) => [String(item.id), { ...item }]))
  for (const link of graphRes.items || []) {
    if (link?.type !== 'trivia') continue
    const item = byId.get(String(link.id))
    if (!item || item.status === 'archived' || item.status === 'superseded') continue
    const graphScore = (Number(link.viaEffRank) || 0) * 4 + (link.hop === 1 ? 1 : 0)
    const existing = merged.get(String(item.id))
    if (existing) {
      existing.recallScore = Math.max(0, Number(existing.recallScore) || 0) + graphScore
      existing.viaGraph = true
    } else {
      merged.set(String(item.id), { ...item, recallScore: graphScore, viaGraph: true })
    }
  }
  const items = [...merged.values()]
    .sort((a, b) => (Number(b.recallScore) || 0) - (Number(a.recallScore) || 0))
    .slice(0, limit)
  const relatedTags = (graphRes.tags || [])
    .filter((t) => Number(t.effectiveRank) > 0)
    .slice(0, 3)
  return { items, relatedTags }
}


/** 写入前的只读 tag 预检；返回候选在共享 tag 池里的精确/近义匹配。 */
function allGraphTagNames(cwd, cfg) {
  try {
    return [...new Set(collectGraphSources(cwd, cfg).flatMap((s) => Array.isArray(s.tags) ? s.tags : []))]
  } catch {
    return []
  }
}

function tagCheckJson(cwd, cfg, candidates) {
  const list = Array.isArray(candidates)
    ? candidates.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 8)
    : []
  if (!list.length) return 'tagCheckOnly 需要至少一个候选 tag。'
  try {
    const graph = refreshTagGraph(cwd, cfg)
    const allTags = allGraphTagNames(cwd, cfg)
    return JSON.stringify({
      ok: true,
      tagCheckOnly: true,
      candidates: list.map((candidate) => ({
        candidate,
        matches: matchTagPool(candidate, allTags.length ? allTags : (graph.tags || []), 5),
      })),
    }, null, 2)
  } catch (e) {
    return `tag 预检失败：${String(e?.message || e)}`
  }
}

/** 搜索零命中时，用图给几个候选 tag；不返回正文。 */
function graphKeywordMatches(cwd, cfg, keyword, limit = 3) {
  try {
    if (!cfg.tagGraphEnabled) return { tags: [], items: [] }
    const graph = refreshTagGraph(cwd, cfg)
    const res = queryGraph(graph, { keyword, scope: 'all', depth: 1, limit: 5 })
    const q = tagKey(keyword)
    // 原词包含的 tag（如“V0.4发布”含“V0.4”）也作为直接候选；排除同词。
    const contained = (graph.tags || []).filter((t) => {
      const k = tagKey(t.name)
      return k && k !== q && k.length >= 2 && q.includes(k)
    }).slice(0, 3)
    let names = [...contained.map((t) => t.name), ...(res.tags || []).map((t) => t.name)]
    let items = Array.isArray(res.items) ? res.items.slice() : []
    let related = Array.isArray(res.relatedTags) ? res.relatedTags.slice() : []
    if (contained.length) {
      const extra = queryGraph(graph, { tag: contained[0].name, scope: 'all', depth: 1, limit: 3 })
      if (extra.items?.length) items = items.concat(extra.items)
      if (extra.relatedTags?.length) related = related.concat(extra.relatedTags)
    }
    if (!names.length) {
      for (const term of expandQuery(keyword, { maxTerms: 4 })) {
        const r = queryGraph(graph, { keyword: term.term, scope: 'all', depth: 1, limit: 3 })
        for (const t of r.tags || []) if (!names.includes(t.name)) names.push(t.name)
        if (r.items?.length) items = items.concat(r.items)
        if (r.relatedTags?.length) related = related.concat(r.relatedTags)
      }
    }
    const seen = new Set()
    const tags = []
    for (const name of names) {
      const t = graph.tags.find((x) => x.key === tagKey(name))
      if (!t || seen.has(t.key)) continue
      seen.add(t.key)
      tags.push({ name: t.name, rank: t.rank, count: t.count })
      if (tags.length >= limit) break
    }
    const seenRel = new Set()
    const relOut = []
    for (const t of related) {
      const k = tagKey(t.name)
      if (!k || k === tagKey(keyword) || seenRel.has(k)) continue
      seenRel.add(k)
      relOut.push({ name: t.name, rank: t.rank, effectiveRank: t.effectiveRank, generic: Boolean(t.generic), count: t.count })
      if (relOut.length >= limit) break
    }
    const seenItems = new Set()
    const itemOut = []
    for (const it of items) {
      const k = `${it.type}:${it.id}`
      if (!it.id || seenItems.has(k)) continue
      seenItems.add(k)
    itemOut.push({ type: it.type, id: it.id, preview: clipCodePoints(it.preview || '', 30) })
      if (itemOut.length >= limit) break
    }
    return { tags, items: itemOut, relatedTags: relOut }
  } catch {
    return { tags: [], items: [] }
  }
}

function graphTagCandidates(cwd, cfg, keyword, limit = 3) {
  return graphKeywordMatches(cwd, cfg, keyword, limit).tags
}

function graphKeywordHint(cwd, cfg, keyword, { hit = false } = {}) {
  const matches = graphKeywordMatches(cwd, cfg, keyword)
  const related = matches.relatedTags || []
  const fallbackTags = hit
    ? matches.tags
    : matches.tags.filter((t) => tagKey(t.name) !== tagKey(keyword))
  const tags = related.length ? related : fallbackTags
  const itemText = matches.items.map((it) => `[${it.type}] ${it.preview}`).join('；')
  if (!tags.length && !itemText) return ''
  recordEvent(hit ? 'summary-hit-related' : 'zero-hit-rescue', `summary ${keyword}`)
  const label = hit ? '关系图谱关联' : '关系图谱候选'
  const tagText = tags.map((t) => `「${t.name}」(rank ${t.rank})`).join('、')
  let body = tagText ? `${tagText}。` : ''
  if (itemText) body += `\n关联条目：${itemText}。`
  const note = hit ? '' : '这些不是同词重试，是相邻关系；先看条目内容是否同指，再决定换词，不要硬塞。'
  return `\n${label}：${body}${note}可用 memory_tag_graph(keyword="${keyword}") 查看关联条目。`
}

function rescueSummaryKeyword(cwd, cfg, targets, keyword) {
  if (!cfg.tagGraphEnabled || !targets?.length) return null
  const q = tagKey(keyword)
  if (!q) return null
  const tags = graphTagCandidates(cwd, cfg, keyword, 3)
  // 只接受同名或“原词直接包含 tag 名”的强匹配；其余候选交给模型判断，不自动替换。
  const strong = tags.find((t) => {
    const k = tagKey(t.name)
    return k && k !== q && k.length >= 2 && q.includes(k)
  })
  if (!strong) return null
  const attempt = scanSummaryKeyword(targets, strong.name, 8)
  if (!attempt.hits.length) return null
  return { tag: strong.name, ...attempt }
}

function scanTagSources(cwd, cfg, { tag, keyword, limit = 20 } = {}) {
  try {
    const key = tagKey(tag)
    const kw = tagKey(keyword)
    if (!key && !kw) return []
    const rows = collectGraphSources(cwd, cfg).filter((s) => {
      if (!cfg.triviaEnabled && s.type === 'trivia') return false
      const tags = s.tags || []
      if (key) return tags.some((t) => tagKey(t) === key)
      return tags.some((t) => tagKey(t).includes(kw)) || String(s.text || s.title || '').toLowerCase().includes(kw)
    })
    const cap = Math.max(1, Math.min(MAX_QUERY_ITEMS, Number(limit) || MAX_QUERY_ITEMS))
    return rows.slice(0, cap).map((s) => ({
      type: s.type,
      id: s.id,
      scope: s.scope || 'self',
      preview: clipCodePoints(String(s.text || s.title || '')
        .replace(/^[\s#*>\-]+/, '')
        .replace(/^【[^】]{0,60}】\s*/, '')
        .replace(/\s+/g, ' ').trim(), 15),
      weight: weightOf(s),
      lastSeen: s.updatedAt || s.createdAt || '',
      tags: s.tags || [],
      viaTag: tag || keyword || '',
      hop: 1,
    }))
  } catch {
    return []
  }
}

function triviaAgeInfo(item, now = Date.now()) {
  const t = Date.parse(item?.updatedAt || item?.createdAt || '')
  if (!Number.isFinite(t)) return { ageDays: 0, stale: false }
  const ageDays = Math.max(0, Math.floor((now - t) / (24 * 60 * 60 * 1000)))
  return { ageDays, stale: ageDays > 90 }
}

function expandTagTerms(tag, limit = 12) {
  const base = String(tag || '').trim()
  if (!base) return []
  const terms = [base]
  for (const t of expandQuery(base, { maxTerms: limit })) {
    if (t.kind === 'segment') continue
    if (t.term.length < 2) continue
    if (terms.some((x) => x.toLowerCase() === t.term)) continue
    terms.push(t.term)
    if (terms.length >= limit) break
  }
  return terms
}

/** 按 tag 查图时带上同义词；结果去重合并。 */
function queryGraphExpanded(graph, opts = {}) {
  const baseTag = String(opts.tag || '').trim()
  if (!baseTag) return queryGraph(graph, opts)
  // 只扩展图里真实存在的同义 tag，避免把“提拔/抛砖引玉”这类噪声带进来。
  const existing = new Set((graph.tags || []).map((t) => t.key))
  const terms = [baseTag, ...expandTagTerms(baseTag).slice(1).filter((t) => existing.has(tagKey(t)))].slice(0, 5)
  const merged = { ok: true, tags: [], items: [], relatedTags: [] }
  const tagSeen = new Set()
  const itemSeen = new Set()
  const relSeen = new Map()
  for (const term of terms) {
    const r = queryGraph(graph, { ...opts, tag: term })
    for (const t of r.tags || []) {
      const k = tagKey(t.name)
      if (tagSeen.has(k)) continue
      tagSeen.add(k)
      merged.tags.push(t)
    }
    for (const it of r.items || []) {
      const k = `${it.type}:${it.id}`
      if (itemSeen.has(k)) continue
      itemSeen.add(k)
      merged.items.push(it)
    }
    for (const t of r.relatedTags || []) {
      const old = relSeen.get(t.name)
      if (!old || (t.effectiveRank || 0) > (old.effectiveRank || 0)) relSeen.set(t.name, t)
    }
  }
  merged.tags.sort((a, b) => (b.effectiveRank || 0) - (a.effectiveRank || 0))
  merged.relatedTags = [...relSeen.values()].sort((a, b) => (b.effectiveRank || 0) - (a.effectiveRank || 0)).slice(0, 20)
  const cap = Math.max(1, Math.min(MAX_QUERY_ITEMS, Number(opts.limit) || MAX_QUERY_ITEMS))
  merged.items = merged.items.slice(0, cap)
  return merged
}

function textMentionsTag(text, tag) {
  const t = String(tag || '').trim()
  if (!t) return false
  if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(t)) {
    const esc = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(^|[^A-Za-z0-9])${esc}([^A-Za-z0-9]|$)`, 'i').test(text)
  }
  return String(text).toLowerCase().includes(t.toLowerCase())
}

/** 读一条内容时，附几条同 tag 的关联条目；只在工具结果里，不注入。 */
function logPerf(cwd, cfg, sid, event, detail) {
  try {
    if (!cwd || !cfg?.rootDirName) return
    const dir = path.join(cwd, cfg.rootDirName, '.perf', String(sid || 'unknown'))
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(path.join(dir, 'perf.jsonl'), JSON.stringify({
      at: new Date().toISOString(),
      sessionId: String(sid || ''),
      event: String(event),
      detail: clipCodePoints(detail ?? '', 300),
    }) + '\n')
  } catch { /* perf 不影响功能 */ }
}

function relatedForTags(cwd, cfg, tags, selfKey, limit = 5, sid = '') {
  try {
    if (!cfg.tagGraphEnabled) return []
    const graph = refreshTagGraph(cwd, cfg)
    const out = new Map()
    for (const tag of (tags || []).slice(0, 3)) {
      const r = queryGraphExpanded(graph, { tag, scope: 'all', depth: 1, limit: limit + 1 })
      for (const it of r.items || []) {
        if (!cfg.triviaEnabled && it.type === 'trivia') continue
        const key = `${it.type}:${it.id}`
        if (key === selfKey || out.has(key)) continue
        out.set(key, {
          type: it.type, id: it.id, preview: it.preview,
          viaTag: it.viaTag, viaRank: it.viaRank,
        })
        if (out.size >= limit) break
      }
      if (out.size >= limit) break
    }
    const list = [...out.values()]
    if (list.length) logPerf(cwd, cfg, sid, 'inline-related', `n=${list.length} self=${selfKey}`)
    return list
  } catch {
    return []
  }
}
function projectDocsInjectionText(cwd, cfg) {
  try {
    if (!cfg.enabled || !cfg.sessionEnabled || !cfg.name) return ''
    const docs = (listDocs(cwd, cfg.name, { includeArchived: false, limit: 1000 }).items || [])
      .filter((d) => d.enabled !== false && d.archived !== true)
    if (!docs.length) return ''
    const lines = docs.slice(0, 6).map((d) => {
    const title = clipCodePoints(d.title || d.id, 60)
      return `- ${title}${d.projectLabel ? `（${d.projectLabel}）` : ''}`
    })
    const more = docs.length > 6 ? `\n- 另有 ${docs.length - 6} 篇，用 memory_doc_search 查` : ''
    return `【项目档案 · 已启用】\n${lines.join('\n')}${more}\n需要时用 memory_doc_search / memory_doc_read；停用档案不会出现在这里。`
  } catch {
    return ''
  }
}

function mergeInjectRecord(cwd, cfg, file, rec, channel) {
  const old = readCoreState(cwd, cfg, file, null)
  const sameTurn = old && Number(rec.turn) && Number(old.turn) === Number(rec.turn)
  const parts = sameTurn
    ? (old.parts && typeof old.parts === 'object'
      ? { ...old.parts }
      : { legacy: { tokens: Number(old.tokens) || 0, entries: old.entries || [] } })
    : {}
  parts[channel] = { tokens: Number(rec.tokens) || 0, entries: Array.isArray(rec.entries) ? rec.entries : [] }
  const tokens = Object.values(parts).reduce((sum, p) => sum + (Number(p?.tokens) || 0), 0)
  const entries = [...new Set(Object.values(parts).flatMap((p) => p?.entries || []))]
  writeCoreState(cwd, cfg, file, { ...rec, tokens, entries, parts })
}

function coreInjectionText(cwd, cfg, opts = {}) {
  try {
    if (cfg.coreInjection === 'off') return ''
    if (!cfg.enabled || !cfg.sessionEnabled || !cfg.name) return ''
    const migrationWarnings = coreMigrationWarnings(cwd, cfg)
    const root = coreDirFor(cwd, cfg)
    if (!root || !fs.existsSync(root)) return ''
    const tierInfo = opts.sid ? activeCoreTiers(cwd, cfg, opts.sid) : { active: new Set(CORE_TIERS) }
    const mode = opts.mode || 'all'
    const isChat = mode === 'chat'
    const activeTiers = mode === 'all' ? new Set(CORE_TIERS) : tierInfo.active
    const withOther = mode === 'all' || mode === 'message' || isChat
    const withMind = mode === 'all' || mode === 'prompt' || isChat
    const injectedTiers = new Set()
    const budget = Math.min(Math.max(Number(cfg.coreInjectionBudget) || 10000, 1000), 20000)
    const boardCounts = {}
    // 只有本通道真的会注入的 tier 才计入“省略”判断：
    // message 通道不发 mind-seal，prompt 通道只发 mind-seal；chat 通道按热核层级两者都发。
    const eligibleTiers = mode === 'prompt'
      ? new Set(['mind-seal'])
      : mode === 'message'
        ? new Set([...activeTiers].filter((t) => t !== 'mind-seal'))
        : isChat
          ? new Set(activeTiers)
          : new Set(CORE_TIERS)
    const boardEntriesFor = (b) => [
      ...readCoreBoard(cwd, cfg, b).entries,
      ...readProjectEntries(cwd, cfg).entries.filter((e) => normalizeCoreBoard(e.board) === b && isProjectEnabled(cwd, cfg, e.projectLabel)),
    ]
    for (const b of ['rules', 'identity', 'user', 'memories']) {
      boardCounts[b] = boardEntriesFor(b).filter((e) => e.tier !== 'keepsake' && eligibleTiers.has(e.tier)).length
    }
    // 给“被省略”的提示预留一点空间，避免低优先级板块无声消失。
    const noticeReserve = ['rules', 'identity', 'user', 'memories'].some((b) => boardCounts[b] > 0) ? 120 : 0
    let remaining = Math.max(0, budget - noticeReserve)
    const blocks = []
    const included = []
    const pending = readCorePending(cwd, cfg)
    const pendingLines = []
    const consumedPending = []
    const droppedPending = []
    if (withOther && pending.length && remaining > 0) {
      for (const p of pending.slice(0, 5)) {
        const board = readCoreBoard(cwd, cfg, p.board)
        let e = board.entries.find((x) => x.id === p.id)
        if (!e) e = readProjectEntries(cwd, cfg).entries.find((x) => x.id === p.id && x.board === p.board)
        if (!e) { droppedPending.push(p); continue }
        if (!isProjectEnabled(cwd, cfg, e.projectLabel)) { droppedPending.push(p); continue }
        let text = String(e.content).trim()
        let cost = estimateTokens(text) + 24
        if (cost > remaining) {
          text = truncateCoreText(text, Math.max(0, remaining - 24))
          if (!text) break
          cost = estimateTokens(text) + 24
        }
        pendingLines.push(`[${e.board} · ${e.tier}] ${text}`)
        included.push(`${e.board}/${e.id}`)
        consumedPending.push(p)
        remaining -= cost
      }
      if (pendingLines.length) blocks.push(`【手动注入】\n${pendingLines.join('\n')}`)
    }
    const take = (board, cap, summarize, projectOnly = false, onlyTier = '') => {
      if (remaining <= 0) return
      const r = readCoreBoard(cwd, cfg, board)
      const projectEntries = readProjectEntries(cwd, cfg).entries.filter((e) => e.board === board && isProjectEnabled(cwd, cfg, e.projectLabel))
      const entries = [...r.entries, ...projectEntries]
      if (!entries.length) return
      const allowedTiers = board === 'rules'
        ? (onlyTier === 'mind-seal' ? new Set([...activeTiers, 'mind-seal']) : activeTiers)
        : activeTiers
      const lines = []
      let used = 0
      for (const e of entries) {
        if (projectOnly && !e.projectLabel) continue
        // 留念：永不自动注入；手动注入走 pending 通道，不经过这里。
        if (e.tier === 'keepsake') continue
        if (onlyTier && e.tier !== onlyTier) continue
        if (!onlyTier && board === 'rules' && e.tier === 'mind-seal') continue
        if (!allowedTiers.has(e.tier)) continue
        if (!isProjectEnabled(cwd, cfg, e.projectLabel)) continue
    const raw = sanitizeLoneSurrogates(summarize ? String(e.content).replace(/\s+/g, ' ').trim() : String(e.content).trim())
    let text = summarize ? clipCodePoints(raw, 400) : raw
    if (summarize && Array.from(raw).length > 400) text += '…'
        let cost = estimateTokens(text) + 24
        const avail = Math.min(cap - used, remaining)
        if (cost > avail) {
          text = truncateCoreText(text, Math.max(0, avail - 24))
          if (!text) break
          cost = estimateTokens(text) + 24
        }
        if (cost > remaining) break
        lines.push(`[${e.board} · ${e.tier}] ${text}`)
        included.push(`${e.board}/${e.id}`)
        injectedTiers.add(e.tier)
        used += cost
      }
      if (lines.length) {
        const label = onlyTier ? `【${board} · ${onlyTier}】` : `【${board}】`
        const intro = board === 'rules' && onlyTier
          ? `以下内容先于其他板块 ${onlyTier} 遵守。`
          : ''
        blocks.push(`${label}${intro ? `\n${intro}` : ''}\n${lines.join('\n')}`)
        remaining -= used
      }
    }
    if (withMind) {
      take('rules', budget, false, false, 'mind-seal')
      take('identity', budget, false, false, 'mind-seal')
      take('user', budget, false, false, 'mind-seal')
      take('memories', budget, false, false, 'mind-seal')
    }
    if (withOther) {
      take('rules', budget, false, false, 'important')
      take('identity', budget, false, false, 'important')
      take('user', budget, false, false, 'important')
      take('memories', budget, false, false, 'important')
      take('identity', budget, false, false, 'normal')
      take('user', budget, false, false, 'normal')
      take('memories', budget, false, false, 'normal')
      take('identity', budget, false, false, 'minor')
      take('user', budget, false, false, 'minor')
      take('memories', budget, false, false, 'minor')
    }
    const notices = []
    for (const board of ['rules', 'identity', 'user', 'memories']) {
      if (boardCounts[board] > 0 && !blocks.some((b) => b.startsWith(`【${board}】`) || b.startsWith(`【${board} ·`))) {
        const scope = mode === 'prompt' ? '本通道只注入 mind-seal' : (isChat ? '本通道按热核层级注入' : '本通道不注入 mind-seal')
        notices.push(`【${board}】已省略：预算不足（本通道可注入 ${boardCounts[board]} 条，${scope}；可调大 coreInjectionBudget，或用 memory_core_read 读取）`)
      }
    }
    if (!blocks.length && !notices.length) return ''
    const tag = cfg.coreInjection === 'test' ? ' [测试]' : ''
    const header = opts.header
      ? `${opts.header}${tag}`
      : `【记忆核心】${tag}以下是你自己的本地热记忆（只读投影，维护用 memory_core_* 工具）；这些是已生效的约束和记忆，按内容执行，当前用户明确指令优先。规则铁律必须遵守。`
    const text = `${header}\n\n${[
      migrationWarnings.length ? `【迁移告警】${migrationWarnings.join(' ')}` : '',
      ...notices,
      ...blocks,
    ].filter(Boolean).join('\n\n')}`
    const finalText = estimateTokens(text) <= budget ? text : truncateCoreText(text, budget)
    if (opts.consume) {
      const record = {
        tokens: estimateTokens(finalText),
        entries: included,
        turn: Number(lastTurnBySid.get(opts.sid)) || 0,
        at: new Date().toISOString(),
      }
      const channel = opts.mode === 'prompt' ? 'prompt' : (opts.mode === 'all' ? 'all' : 'message')
      mergeInjectRecord(cwd, cfg, '.inject-last.json', record, channel)
      if (opts.sid) mergeInjectRecord(cwd, cfg, `.inject-last-${opts.sid}.json`, record, channel)
      if (pending.length) {
        mergeInjectRecord(cwd, cfg, '.inject-last-manual.json', record, 'manual')
        if (opts.sid) mergeInjectRecord(cwd, cfg, `.inject-last-manual-${opts.sid}.json`, record, 'manual')
      }
      if (withOther && (consumedPending.length || droppedPending.length)) {
      const done = new Set([...consumedPending, ...droppedPending].map((p) => `${p.board}/${p.id}`))
      writeCorePending(cwd, cfg, pending.filter((p) => !done.has(`${p.board}/${p.id}`)))
    }
      if (opts.sid && injectedTiers.size) resetCoreTiers(cwd, cfg, opts.sid, injectedTiers)
    }
    return finalText
  } catch (err) {
    recordEvent('core-injection-error', String(err?.message ?? err))
    return ''
  }
}

function coreDebugInfo(cwd, cfg) {
  const root = coreDirFor(cwd, cfg)
  const counts = {}
  const errors = []
  for (const board of CORE_BOARDS) {
    const r = readCoreBoard(cwd, cfg, board)
    counts[board] = r.entries.length
    for (const f of r.errors) errors.push(`${board}/${f}`)
  }
  const text = coreInjectionText(cwd, cfg)
  return {
    coreInjection: cfg.coreInjection,
    coreInjectionBudget: cfg.coreInjectionBudget,
    named: Boolean(cfg.name),
    coreDir: root ? path.relative(cwd, root) : null,
    counts,
    errors,
    wouldInjectTokens: estimateTokens(text),
      wouldInjectPreview: clipCodePoints(text, 4000),
  }
}

function registerCoreTools(ctx, read) {
  const defs = []
  defs.push(registerGatedTool(ctx, read, {
    name: 'memory_core_read',
    description: '读取当前会话的本地热记忆（identity / user 板块 / rules / memories）。只读；section=all 可读全部，超出预算会截断。可选 id 按单条读取：只返回该条，section 可省略（默认 all）；可写 id 或 board/id（如 identity/identity-xxx）。默认只读自己的；member 用于显式跨读某个家族成员自己的项目热记忆，不进入默认注入。',
    parameters: {
      type: 'object',
      properties: {
        section: { type: 'string', description: 'identity / user / rules / memories / all；按 id 读取时可省略，默认 all' },
        id: { type: 'string', description: '可选：按条目 ID 读取单条；可写 id 或 board/id（如 identity/identity-xxx）。' },
        limit: { type: 'number', description: '最多条数，默认 200，上限 200' },
        member: { type: 'string', description: '可选：显式读取某个家族成员自己的项目热记忆（命名空间名）' },
        projectLabel: { type: 'string', description: '配合 member：只看该成员的这个项目' },
      },
      required: [],
    },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      const cwd = String(exec.agent?.session?.header?.cwd ?? '')
      const sid = sessionIdOf(exec.agent)
      const cfg = resolveConfig(read, cwd, sid)
      const idArg = String(args.id ?? '').trim()
      if (args.member) {
        const picked = pickNsDir(cwd, cfg.rootDirName, sid, String(args.member))
        if (!picked.ok) return `找不到成员命名空间「${String(args.member)}」。`
        const memberCfg = { ...cfg, folder: picked.folder, coreFolder: picked.folder, dir: picked.dir, coreReadOnly: true }
        const r = readProjectEntries(cwd, memberCfg, String(args.projectLabel || ''))
        const max = Math.min(Math.max(Number(args.limit) || 200, 1), 200)
        const entries = idArg
          ? (r.entries || []).filter((e) => coreEntryMatchesId(e, idArg)).slice(0, 1)
          : (r.entries || []).slice(0, max)
        if (idArg && !entries.length) return `【成员项目热记忆 · ${picked.folder}】没有找到 id 为「${idArg}」的条目。`
        if (!entries.length) return `【成员项目热记忆 · ${picked.folder}】没有匹配条目。`
        return `【成员项目热记忆 · ${picked.folder}】${entries.length} 条\n\n` + entries.map(formatCoreEntry).join('\n')
      }
      const sectionArg = String(args.section || (idArg ? 'all' : '')).trim()
      if (!sectionArg) return '请指定 section（identity / user / rules / memories / all）或 id。'
      return coreReadText(cwd, cfg, sectionArg, { maxEntries: args.limit, id: idArg })
    },
  }))
  defs.push(registerGatedTool(ctx, read, {
    name: 'memory_core_write',
    description: '写入/更新当前会话的一条本地热记忆。section=identity / user 板块 / rules / memories；写入前备份旧文件，返回 id 与 rev。tags 1–4 个、每个 ≤16 字（identity 身份/性格，user 偏好/习惯，rules 安全/工作流，memories 美好/关系/项目）。先判主语再选板块：描述助手自己（我/我的角色/我的定位/我的能力/我的名字）→identity；描述用户本人（用户/他/她/对方）→user 板块；外部事件/关系/事故/决策→memories；硬约束/纪律/流程/安全→rules。identity / user 板块 / memories 可直接写；rules 的 important 级可直接写/改，mind-seal 铁律级只能提候选并由用户确认。tier 选型：需要每轮/定期注入 → mind-seal / important / normal / minor；重要但无需自动注入的长期记忆 → keepsake（仅 memories）。项目相关热记忆必须带 projectLabel，并按内容选 section（角色自设→identity、偏好→user 板块、硬约束→rules、事件/决策→memories），不要写进全局。分身只能写自己的项目热记忆（存自己的命名空间）；无 projectLabel 的全局条目仍只读。',
    parameters: {
      type: 'object',
      properties: {
        section: { type: 'string', description: 'identity=助手自述/风格；user 板块=用户本人/偏好；rules=纪律/流程/安全；memories=事件/关系/决策。我该怎么回复/怎么查→identity；用户希望我…→user 板块；必须/禁止/流程→rules' },
        content: { type: 'string', description: '条目正文（Markdown）' },
        id: { type: 'string', description: '可选：已有条目 id；省略则新建' },
        tier: { type: 'string', description: 'mind-seal / important / normal / minor / keepsake（keepsake 仅 memories；重要但无需自动注入时选它）' },
        tags: { type: 'array', items: { type: 'string' }, description: '可选标签：1–4 个，每个 ≤16 字；如 身份/性格/偏好/雷区/项目/决策/踩坑' },
        tagCheckOnly: { type: 'boolean', description: '只检查候选 tag 在共享 tag 池里的精确/近义匹配，不写入。模型确认后再去掉此参数正式写。' },
        projectLabel: { type: 'string', description: '项目热记忆的绑定 label，必须与项目档案 projectLabel 同名；可挂任意 section：角色自设→identity、偏好→user 板块、硬约束→rules、事件/决策→memories。项目相关热记忆必须填写。' },
        source: { type: 'string', description: 'model 或 user，默认 model' },
      },
      required: ['section', 'content'],
    },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      const cwd = String(exec.agent?.session?.header?.cwd ?? '')
      const sid = sessionIdOf(exec.agent)
      const cfg = resolveConfig(read, cwd, sid)
      if (isSubagentSession(exec.agent)) return '子智能体不写主线热记忆；请把结果交回父会话。'
      if (args.tagCheckOnly === true) return tagCheckJson(cwd, cfg, args.tags)
      const r = await withSessionWriteLock(sid, () => writeCoreEntry(cwd, cfg, { ...args, source: 'model' }))
      if (r.ok) {
        recordPalaceWrite(sid, {
          id: r.meta.id,
          section: r.meta.board,
          content: args.content,
          action: args.migration ? 'migration' : (r.meta.rev > 1 ? 'update' : 'create'),
        })
      }
      return r.ok ? JSON.stringify(r, null, 2) : `写入失败：${r.error}`
    },
  }))
  defs.push(registerGatedTool(ctx, read, {
    name: 'memory_core_candidate',
    description: '提议一条 rules 候选，不直接写入；用户确认后才成为铁律。identity / user 板块 / memories 请直接用 memory_core_write，不要走候选。',
    parameters: {
      type: 'object',
      properties: {
        content: { type: 'string', description: '清洗后的候选内容，一句话，不要原样复制口语' },
        section: { type: 'string', description: '固定 rules；候选只用于铁律，其他板块直接 memory_core_write' },
        tier: { type: 'string', description: 'mind-seal / important / normal / minor / keepsake（keepsake 仅 memories；留念永不自动注入），默认 normal' },
        kind: { type: 'string', description: 'identity / preference / correction / fact' },
        tags: { type: 'array', items: { type: 'string' }, description: '可选 1–4 个标签，每个不超过 16 字；候选会保留这些标签' },
        reason: { type: 'string', description: '为什么值得记，一句话' },
      },
      required: ['content'],
    },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      const cwd = String(exec.agent?.session?.header?.cwd ?? '')
      const sid = sessionIdOf(exec.agent)
      const cfg = resolveConfig(read, cwd, sid)
      if (isSubagentSession(exec.agent)) return '子智能体不提主线记忆候选；请把结果交回父会话。'
      if (!cwd || !cfg.name) return '本会话还没有记忆名；先给会话命名。'
      if (!cfg.enabled || !cfg.sessionEnabled) return '记忆回廊未启用。'
      const content = clipCodePoints(String(args.content || '').trim(), 800)
      if (!content) return '候选内容不能为空。'
      const section = String(args.section || 'rules')
      if (section !== 'rules') return '候选只用于 rules；identity / user 板块 / memories 请直接用 memory_core_write。'
      if (!CORE_BOARDS.includes(section)) return `未知板块：${section}`
      const normalized = content.toLowerCase().replace(/\s+/g, '')
      for (const board of CORE_BOARDS) {
        for (const e of readCoreBoard(cwd, cfg, board).entries) {
          const old = String(e.content || '').toLowerCase().replace(/\s+/g, '')
          if (old.length >= 4 && (old.includes(normalized) || normalized.includes(old))) {
            return '已存在相似记忆，未重复排队。'
          }
        }
      }
      coreCandidateAdd(cwd, cfg, sid, [{
        text: content,
        proposedText: content,
        kind: String(args.kind || 'fact'),
        tags: Array.isArray(args.tags) ? args.tags : [],
        confidence: 0.8,
        reason: String(args.reason || '模型判断'),
        section,
        tier: CORE_TIERS.includes(args.tier) ? args.tier : 'normal',
      }])
      return JSON.stringify({ ok: true, queued: true, section, content }, null, 2)
    },
  }))
  defs.push(registerGatedTool(ctx, read, {
    name: 'memory_core_remove',
    description: '软删除当前会话的一条本地热记忆（移到 .trash）。rules 板块的删除只能由用户在页签确认，模型调用会被拒绝。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '条目 id' },
        board: { type: 'string', description: '可选：identity / user 板块 / rules / memories，用于同 id 消歧' },
      },
      required: ['id'],
    },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      const cwd = String(exec.agent?.session?.header?.cwd ?? '')
      const sid = sessionIdOf(exec.agent)
      const cfg = resolveConfig(read, cwd, sid)
      if (isSubagentSession(exec.agent)) return '子智能体不能删除主线热记忆。'
      const r = await withSessionWriteLock(sid, () => removeCoreEntry(cwd, cfg, args.id, { board: args.board }))
      return r.ok ? JSON.stringify(r, null, 2) : `删除失败：${r.error}`
    },
  }))
  return defs
}

function familyJoinWithCore(cwd, cfg, sid, rootSessionId) {
  const own = cfg.folder ? path.join(cwd, 'memory-palace', cfg.folder, '_core') : ''
  let backup = ''
  try {
    if (own && fs.existsSync(own)) {
      const ts = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
      backup = `${own}.bak-${ts}`
      fs.renameSync(own, backup)
    }
    const r = joinFamily(cwd, { rootSessionId, sessionId: sid, folder: cfg.folder, name: cfg.name })
    if (!r.ok && backup) {
      try { fs.renameSync(backup, own) } catch { /* 保留备份，不覆盖 */ }
    }
    return r
  } catch (err) {
    if (backup && own && fs.existsSync(backup) && !fs.existsSync(own)) {
      try { fs.renameSync(backup, own) } catch { /* ignore */ }
    }
    return { ok: false, error: String(err?.message ?? err) }
  }
}

function maybeElectFamily(agent, cfg, sid) {
  if (!sid || isSubagentSession(agent) || isChatModeAgent(agent)) return
  const status = familyStatus(cwdOf(agent), sid)
  const membership = status?.membership
  if (!membership || membership.role !== 'child') return
  const family = membership.family
  const rootDir = family.rootFolder ? path.join(cwdOf(agent), 'memory-palace', family.rootFolder) : ''
  const rootConfig = rootDir ? path.join(rootDir, 'config.json') : ''
  // 根会话已删时，配置文件夹可能还留着；不能只看文件夹。
  const rootLog = family.rootSessionId ? resolveSessionLog(family.rootSessionId) : null
  const rootSessionGone = !rootLog || !fs.existsSync(rootLog)
  const rootGone = rootSessionGone || !rootDir || !fs.existsSync(rootDir) || !rootConfig || !fs.existsSync(rootConfig)
  if (family.status === 'active' && !rootGone) return
  const r = electRoot(cwdOf(agent), {
    familyId: family.familyId,
    newRootSessionId: sid,
    newRootFolder: cfg.folder || cfg.name,
    newRootName: cfg.name,
  })
  if (!r.ok) {
    if (!r.busy) recordEvent('family-election-error', String(r.error || 'unknown'))
    return
  }
  if (!r.noop && r.oldRootFolder && r.oldRootFolder !== cfg.folder) {
    try {
      const oldCore = path.join(cwdOf(agent), 'memory-palace', r.oldRootFolder, '_core')
      const newCore = path.join(cwdOf(agent), 'memory-palace', cfg.folder, '_core')
      migrateCoreLayout(oldCore)
      migrateCoreLayout(newCore)
      if (fs.existsSync(oldCore)) {
        fs.mkdirSync(newCore, { recursive: true })
        for (const board of CORE_BOARDS) {
          const from = path.join(oldCore, board)
          if (!fs.existsSync(from)) continue
          const to = path.join(newCore, board)
          fs.mkdirSync(to, { recursive: true })
          for (const name of fs.readdirSync(from)) {
            if (!name.endsWith('.md')) continue
            const target = path.join(to, name)
            if (!fs.existsSync(target)) fs.copyFileSync(path.join(from, name), target)
          }
        }
      }
    } catch (err) {
      recordEvent('family-election-copy-error', String(err?.message ?? err))
    }
  }
  const oldCorePath = r.oldRootFolder ? path.join(cwdOf(agent), 'memory-palace', r.oldRootFolder, '_core') : ''
  if (!oldCorePath || !fs.existsSync(oldCorePath) || !coreHasActiveFiles(oldCorePath)) {
    try {
      const material = familyRebuildMaterial(cwdOf(agent), r.family)
      markFamilyRebuild(cwdOf(agent), r.family.familyId, 'old-root-core-missing', material)
      recordEvent('family-rebuild-pending', `${sid.slice(-8)} ${material.has ? 'material found' : 'nothing-to-rebuild'}`)
    } catch { /* ignore */ }
  }
  recordEvent('family-election', `${sid.slice(-8)} new root`)
}

function cwdOf(agent) {
  return String(agent?.session?.header?.cwd ?? '')
}

function familyDetachWithCore(cwd, cfg, sid, copyMother = false) {
  const r = detachFamily(cwd, sid)
  if (!r.ok || !cfg.folder) return r
  try {
    const parent = path.join(cwd, 'memory-palace', cfg.folder)
    if (!fs.existsSync(parent)) return r
    const own = path.join(parent, '_core')
    const backups = fs.readdirSync(parent)
      .filter((n) => n.startsWith('_core.bak-'))
      .sort()
    let preDetach = ''
    if (backups.length) {
      if (fs.existsSync(own)) {
        const ts = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
        preDetach = `${own}.pre-detach-${ts}`
        fs.renameSync(own, preDetach)
      }
      fs.renameSync(path.join(parent, backups[backups.length - 1]), own)
    }
    fs.mkdirSync(own, { recursive: true })
    if (!copyMother) {
      return { ...r, copied: 0, identical: 0, conflicts: [], skipped: 0, preDetach,
        warning: preDetach ? `旧 _core 已保留为 ${path.basename(preDetach)}` : undefined }
    }
    const rootFolder = r.family?.rootFolder || cfg.familyRootFolder || ''
    const mother = rootFolder ? path.join(cwd, 'memory-palace', rootFolder, '_core') : ''
    let copied = 0
    let identical = 0
    const conflicts = []
    // 先收集本会话已有正文，按正文去重；不同文件名但内容相同也不再复制。
    const ownContent = new Set()
    for (const board of CORE_BOARDS) {
      const dir = path.join(own, board)
      if (!fs.existsSync(dir)) continue
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.md')) continue
        const raw = fs.readFileSync(path.join(dir, name), 'utf8').replace(/\s+/g, ' ').trim()
        if (raw) ownContent.add(raw)
      }
    }
    if (mother && fs.existsSync(mother)) {
      for (const board of CORE_BOARDS) {
        const from = path.join(mother, board)
        if (!fs.existsSync(from)) continue
        const to = path.join(own, board)
        fs.mkdirSync(to, { recursive: true })
        for (const name of fs.readdirSync(from)) {
          if (!name.endsWith('.md')) continue
          const raw = fs.readFileSync(path.join(from, name), 'utf8').replace(/\s+/g, ' ').trim()
          const target = path.join(to, name)
          if (raw && ownContent.has(raw)) { identical += 1; continue }
          if (fs.existsSync(target)) { conflicts.push(`${board}/${name}`); continue }
          fs.copyFileSync(path.join(from, name), target)
          if (raw) ownContent.add(raw)
          copied += 1
        }
      }
    }
    const parts = []
    if (preDetach) parts.push(`旧 _core 已保留为 ${path.basename(preDetach)}`)
    if (conflicts.length) parts.push(`母热记忆有 ${conflicts.length} 条同名异文冲突未覆盖：${conflicts.slice(0, 8).join('、')}${conflicts.length > 8 ? '…' : ''}`)
    else if (identical) parts.push(`母热记忆有 ${identical} 条正文相同，已跳过。`)
    return { ...r, copied, identical, conflicts, skipped: identical + conflicts.length, preDetach, warning: parts.length ? parts.join('；') : undefined }
  } catch (err) {
    return { ...r, warning: `脱离成功，但恢复/复制热记忆失败：${String(err?.message ?? err)}` }
  }
}

function chooseForkName(parentFolder, sid, map, rootDir) {
  const used = new Set()
  for (const v of Object.values(map || {})) used.add(String(v).toLowerCase())
  try {
    for (const d of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (d.isDirectory()) used.add(d.name.toLowerCase())
    }
  } catch { /* 目录不存在时只靠 map */ }
  const shortSid = String(sid).replace(/^session-/, '').replace(/[^a-zA-Z0-9]/g, '')
  if (!shortSid) return null
  const candidates = []
  for (let len = 4; len <= Math.min(12, shortSid.length); len++) {
    candidates.push(`-fk-${shortSid.slice(0, len)}`)
  }
  for (let i = 0; i < 50; i++) {
    const len = 4 + (i % 3)
    candidates.push(`-fk-${randomBytes(3).toString('hex').slice(0, len)}`)
  }
  candidates.push(`-fk-${Date.now().toString(36).slice(-6)}`)
  for (const suffix of candidates) {
    const base = String(parentFolder).slice(0, Math.max(1, 32 - suffix.length))
    const name = `${base}${suffix}`
    if (name.length > 32 || !/^[A-Za-z0-9][A-Za-z0-9 _-]{0,31}$/.test(name)) continue
    if (used.has(name.toLowerCase())) continue
    if (fs.existsSync(path.join(rootDir, name))) continue
    return name
  }
  return null
}

/** 页面打开时的兜底：session/event 没送到时，从会话日志头补做一次分叉识别。 */
async function ensureForkBySid(cwd, sid, read) {
  if (!cwd || !sid) return
  const rootDir = safeRootDirName(read('rootDirName'))
  const log = resolveSessionLog(sid)
  if (!log) return
  try {
    const events = await peekSessionEvents(log)
    const header = events.find((e) => e?.type === 'session')
    if (!header) return
    // DSH fork 头不带 parentSession；源 id 在 seed 的 delivery-accepted 事件里。
    if (!header.parentSession && header.isSeeded === true) {
      const parent = events.find((e) => e?.type === 'session-log-deepseek/delivery-accepted'
        && e?.data?.sessionId && String(e.data.sessionId) !== String(sid))
      if (parent) header.parentSession = String(parent.data.sessionId)
    }
    ensureForkSession({ header }, read)
  } catch { /* 兜底失败不阻塞页面 */ }
}

/** 分叉会话：原会话自动建家族，分叉自动加入，不复制记忆。 */
const forkEnsured = new Set()
function ensureForkCompat(session, read) {
  const h = session?.header
  if (h?.isSeeded === true && !h.parentSession) {
    void ensureForkBySid(h.cwd, h.id, read)
    return
  }
  ensureForkSession(session, read)
}
function ensureForkSession(session, read) {
  const h = session?.header
  if (!h || !h.id || !h.cwd || !h.parentSession) return
  if (h.isSeeded !== true || Number(h.delegationDepth) !== 0) return
  const sid = String(h.id)
  if (forkEnsured.has(sid)) return
  const parentSid = String(h.parentSession)
  const cwd = String(h.cwd)
  const rootDir = safeRootDirName(read('rootDirName'))
  const ns = nsFor(cwd, rootDir, sid)
  const parentNs = nsFor(cwd, rootDir, parentSid)
  const parentFolder = parentNs.map?.[parentSid]
  if (ns.map && ns.map[sid]) {
    try { if (parentFolder) writeForkArchiveLink(cwd, rootDir, sid, parentFolder, parentSid) } catch { /* 建链失败不阻塞 */ }
    forkEnsured.add(sid)
    return
  }
  if (!parentFolder) return
  const newName = chooseForkName(parentFolder, sid, ns.map, path.join(cwd, rootDir))
  if (!newName) {
    recordEvent('fork-name-collision', `${sid.slice(0, 8)}… 无法生成唯一名字`)
    return
  }
  if (newName.length > 32 || !/^[A-Za-z0-9][A-Za-z0-9 _-]{0,31}$/.test(newName)) return
  try {
    const parentDir = path.join(cwd, rootDir, parentFolder)
    let parentCfg = {}
    try { parentCfg = JSON.parse(fs.readFileSync(path.join(parentDir, 'config.json'), 'utf8')) } catch { /* optional */ }
    const targetDir = path.join(cwd, rootDir, newName)
    fs.mkdirSync(targetDir, { recursive: true })
    const cfgFile = path.join(targetDir, 'config.json')
    const cfgTmp = `${cfgFile}.tmp-${process.pid}-${Date.now()}`
    const nextCfg = { ...parentCfg, name: newName, enabled: parentCfg.enabled !== false }
    delete nextCfg.familyId
    delete nextCfg.role
    fs.writeFileSync(cfgTmp, JSON.stringify(nextCfg, null, 2), 'utf8')
    fs.renameSync(cfgTmp, cfgFile)
    const map = loadNsMap(cwd, rootDir)
    map[sid] = newName
    saveNsMap(cwd, rootDir, map)
    try { writeForkArchiveLink(cwd, rootDir, sid, parentFolder, parentSid) } catch { /* 建链失败不阻塞分叉 */ }
    forkEnsured.add(sid)
    const fam = familyOfSession(loadFamilies(cwd).state, parentSid)
    if (!fam || fam.family.status !== 'active') {
      assignRoot(cwd, { sessionId: parentSid, folder: parentFolder, name: parentFolder })
    }
    const fam2 = familyOfSession(loadFamilies(cwd).state, parentSid)
    if (fam2 && fam2.family.status === 'active') {
      joinFamily(cwd, {
        rootSessionId: fam2.family.rootSessionId,
        sessionId: sid,
        folder: newName,
        name: newName,
      })
    }
    recordEvent('fork-linked', `${sid.slice(0, 8)}… → ${newName}`)
  } catch (err) {
    recordEvent('fork-link-failed', String(err?.message ?? err))
  }
}

function tagRelatedDocs(cwd, cfg, hits, max = 3) {
  const docs = listDocs(cwd, cfg.name, { includeArchived: false, limit: 1000 })
  const all = (docs.items || []).filter((d) => d.enabled !== false && d.archived !== true)
  const hitIds = new Set((hits || []).map((h) => h.id))
  const out = []
  const seen = new Set()
  for (const hit of hits || []) {
    const tags = new Set((hit.tags || []).map((t) => String(t).toLowerCase()))
    for (const cand of all) {
      if (hitIds.has(cand.id) || seen.has(cand.id)) continue
      const shared = (cand.tags || []).filter((t) => tags.has(String(t).toLowerCase())).length
      const sameProject = hit.projectLabel && cand.projectLabel === hit.projectLabel
      if (!sameProject && shared < 2) continue
      seen.add(cand.id)
      out.push({
        id: cand.id,
        title: cand.title,
        projectLabel: cand.projectLabel || '',
        tags: cand.tags || [],
        reason: sameProject ? 'same-project' : `shared-tags:${shared}`,
      })
      if (out.length >= max) return out
    }
  }
  return out
}

function registerDocTools(ctx, read) {
  const defs = []
  const ctxOf = (exec, opts = {}) => {
    const cwd = String(exec.agent?.session?.header?.cwd ?? '')
    const sid = sessionIdOf(exec.agent)
    const cfg = resolveConfig(read, cwd, sid)
    if (!cwd) return { error: '找不到当前会话的工作区。' }
    if (!cfg.enabled || !cfg.sessionEnabled) return { error: '记忆回廊未启用（全局或本会话开关关闭）。' }
    if (!cfg.name && !opts.allowUnnamed) return { error: '本会话还没有记忆名；先给会话命名再使用记忆宫殿。' }
    return { cwd, sid, cfg, name: cfg.name }
  }
  function familyFoldersForCfg(cwd, cfg) {
    const out = new Map()
    const ownFolder = cfg?.folder || cfg?.name
    if (!ownFolder) return out
    out.set(ownFolder, '')
    if (!cfg.familyId) return out
    try {
      const loaded = loadFamilies(cwd)
      const fam = loaded?.state?.families?.[cfg.familyId]
      if (!fam) return out
      if (fam.rootFolder) out.set(fam.rootFolder, fam.rootSessionId || '')
      for (const m of fam.members || []) if (m.folder) out.set(m.folder, m.sessionId || '')
    } catch { /* 家族状态读取失败时按独立会话处理 */ }
    return out
  }

  function familyShareSupported(cfg) {
    return cfg?.familyRole === 'root' || cfg?.familyRole === 'child'
  }

  function familySharedDocs(cwd, cfg) {
    const ownFolder = cfg?.folder || cfg?.name
    const out = []
    if (!ownFolder || !familyShareSupported(cfg)) return out
    for (const [folder, ownerSessionId] of familyFoldersForCfg(cwd, cfg)) {
      if (folder === ownFolder) continue
      let r
      try { r = listDocs(cwd, folder, { includeArchived: false, limit: 1000 }) } catch { continue }
      for (const doc of r.items || []) {
        if (doc.familyShared !== true || doc.archived === true) continue
        if (ownerSessionId && doc.ownerSessionId !== ownerSessionId) continue
        out.push({
          ...doc,
          ownerName: folder,
          readOnly: true,
          canEdit: false,
          canArchive: false,
          canShare: false,
          effectiveEnabled: doc.enabled !== false,
        })
      }
    }
    return out
  }

  function familySharedLabelClash(cwd, cfg, label, currentId) {
    const clean = String(label || '').trim()
    if (!clean) return null
    const ownFolder = cfg?.folder || cfg?.name
    if (!ownFolder || !familyShareSupported(cfg)) return null
    for (const [folder, ownerSessionId] of familyFoldersForCfg(cwd, cfg)) {
      if (folder === ownFolder) continue
      const r = listDocs(cwd, folder, { includeArchived: false, limit: 1000 })
      const hit = (r.items || []).find((d) => d.id !== currentId && d.projectLabel === clean && d.familyShared === true && d.archived !== true && (!ownerSessionId || d.ownerSessionId === ownerSessionId))
      if (hit) return { ownerName: folder, id: hit.id }
    }
    return null
  }

  function familySharedProjectOwner(cwd, cfg, label) {
    const clean = String(label || '').trim()
    if (!clean || !familyShareSupported(cfg)) return ''
    const ownFolder = cfg?.folder || cfg?.name
    for (const [folder, ownerSessionId] of familyFoldersForCfg(cwd, cfg)) {
      if (folder === ownFolder) continue
      const r = listDocs(cwd, folder, { includeArchived: false, limit: 1000 })
      const hit = (r.items || []).find((d) => d.projectLabel === clean && d.familyShared === true && d.archived !== true && (!ownerSessionId || d.ownerSessionId === ownerSessionId))
      if (hit) return folder
    }
    return ''
  }

  function readFamilySharedDoc(cwd, cfg, id) {
    const ownFolder = cfg?.folder || cfg?.name
    if (!ownFolder || !familyShareSupported(cfg)) return null
    for (const [folder, ownerSessionId] of familyFoldersForCfg(cwd, cfg)) {
      if (folder === ownFolder) continue
      const got = readDoc(cwd, folder, id)
      if (!got.ok) continue
      const doc = got.doc || {}
      if (doc.familyShared !== true || doc.archived === true) continue
      if (ownerSessionId && doc.ownerSessionId !== ownerSessionId) continue
      return { ...got, ownerName: folder, readOnly: true, canEdit: false, canArchive: false, canShare: false }
    }
    return null
  }

  function docScopeNames(cwd, cfg, sid, scope = 'own') {
    const names = new Map([[cfg.name, { readOnly: false, sessionId: sid, folder: cfg.folder || cfg.name }]])
    if (scope === 'family') {
      const st = familyStatus(cwd, sid)
      const fam = st?.membership?.family
      if (fam) {
        if (fam.rootFolder) names.set(fam.rootFolder, { readOnly: fam.rootFolder !== cfg.name, sessionId: fam.rootSessionId, folder: fam.rootFolder })
        for (const m of fam.members || []) {
          if (m.folder) names.set(m.folder, { readOnly: m.folder !== cfg.name, sessionId: m.sessionId, folder: m.folder })
        }
      }
    } else if (scope === 'workspace') {
      const map = loadNsMap(cwd, cfg.rootDirName)
      for (const folder of Object.values(map)) {
        if (typeof folder === 'string' && /^[A-Za-z0-9][A-Za-z0-9 _-]{0,31}$/.test(folder)) {
          names.set(folder, { readOnly: folder !== cfg.name, sessionId: '', folder })
        }
      }
    }
    return [...names].map(([name, meta]) => ({ name, ...meta }))
  }
  defs.push(registerGatedTool(ctx, read, {
    name: 'memory_doc_search',
    description: '搜索当前会话的项目档案（标题/描述/tags/正文关键词），返回有界片段；默认不含归档文档。零命中时先用同义词、更短关键词、tag 或 projectLabel 重搜，仍无结果才判定没有相关档案。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '关键词' },
        scope: { type: 'string', description: 'own / family / workspace；默认 own。family/workspace 只读。' },
        includeArchived: { type: 'boolean', description: '是否包含已归档文档' },
        limit: { type: 'number', description: '最多返回条数，默认 20，上限 100' },
        tag: { type: 'string', description: '可选：只搜带该 tag 的文档' },
        projectLabel: { type: 'string', description: '可选：只搜属于该项目的文档' },
        includeDisabled: { type: 'boolean', description: '可选：把已停用档案也纳入搜索（默认不纳入；归档档案仍不返回）。' },
      },
      required: ['query'],
    },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      const c = ctxOf(exec)
      if (c.error) return c.error
      const scope = ['own', 'family', 'workspace'].includes(args.scope) ? args.scope : 'own'
      if (isSubagentSession(exec.agent) && scope !== 'own') return '子智能体只能查 own 项目档案。'
      const opts = {
        includeArchived: false,
        limit: args.limit,
        tag: args.tag,
        projectLabel: args.projectLabel,
      }
      const includeDisabled = args.includeDisabled === true
      if (scope === 'own') {
        const r = searchDocs(c.cwd, c.name, String(args.query || ''), opts)
        const items = (r.items || []).filter((item) => includeDisabled || item.enabled !== false)
        const related = tagRelatedDocs(c.cwd, c.cfg, items, 3)
        const graphTags = items.length ? [] : graphTagCandidates(c.cwd, c.cfg, String(args.query || ''))
        if (graphTags.length) {
          recordEvent('zero-hit-rescue', `doc-search ${String(args.query || '')}`)
          logPerf(c.cwd, c.cfg, c.sid, 'zero-hit-rescue', `doc-search ${String(args.query || '')}`)
        }
        return JSON.stringify({ ...r, total: items.length, items, related, graphTags }, null, 2)
      }
      const max = Math.min(Math.max(Number(args.limit) || 20, 1), 100)
      const items = []
      for (const target of docScopeNames(c.cwd, c.cfg, c.sid, scope)) {
        const r = searchDocs(c.cwd, target.name, String(args.query || ''), { ...opts, limit: max })
        for (const item of r.items || []) {
          if (!includeDisabled && item.enabled === false) continue
          if (scope === 'family' && target.readOnly) {
            if (item.familyShared !== true) continue
            if (target.sessionId && item.ownerSessionId !== target.sessionId) continue
          }
          items.push({ ...item, owner: target.name, readOnly: target.readOnly, familyShared: item.familyShared === true })
        }
      }
      return JSON.stringify({ ok: true, scope, total: items.length, items: items.slice(0, max) }, null, 2)
    },
  }))
  defs.push(registerGatedTool(ctx, read, {
    name: 'memory_doc_read',
    description: '按 id 读取当前会话的一篇项目档案。默认最多返回 20000 字符；长文用 offset/maxChars 分段读，不要一次把整篇塞进上下文。先用 memory_doc_search 定位，再读需要的部分。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        scope: { type: 'string', description: 'own / family / workspace；默认 own。' },
        offset: { type: 'number', description: '正文起始字符偏移，默认 0' },
        maxChars: { type: 'number', description: '本次最多字符数，默认 20000，上限 50000' },
      },
      required: ['id'],
    },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      const c = ctxOf(exec)
      if (c.error) return c.error
      const scope = ['own', 'family', 'workspace'].includes(args.scope) ? args.scope : 'own'
      if (isSubagentSession(exec.agent) && scope !== 'own') return '子智能体只能读 own 项目档案。'
      let r = null
      if (scope === 'own') {
        r = readDoc(c.cwd, c.name, String(args.id || ''))
      } else {
        for (const target of docScopeNames(c.cwd, c.cfg, c.sid, scope)) {
          const got = readDoc(c.cwd, target.name, String(args.id || ''))
          if (!got.ok) continue
          if (scope === 'family' && target.readOnly) {
            if (got.doc?.familyShared !== true) continue
            if (target.sessionId && got.doc?.ownerSessionId !== target.sessionId) continue
          }
          r = { ...got, owner: target.name, readOnly: target.readOnly, canEdit: !target.readOnly, canArchive: !target.readOnly }
          break
        }
        if (!r) r = { ok: false, error: '在指定 scope 内找不到该文档。' }
      }
      if (!r.ok || typeof r.body !== 'string') return JSON.stringify(r, null, 2)
      if (r.doc && r.doc.archived === true) {
        const { body, path: _p, doc: _doc, ...rest } = r
        const cleanDoc = _doc && typeof _doc === 'object' ? { ..._doc } : _doc
        if (cleanDoc && 'attachments' in cleanDoc) delete cleanDoc.attachments
        return JSON.stringify({ ...rest, doc: cleanDoc, ok: false, error: '项目档案已归档；模型默认不读取，需用户在项目档案里手动取消归档。' }, null, 2)
      }
      const total = r.body.length
      const offset = Math.min(Math.max(Number(args.offset) || 0, 0), total)
      const maxChars = Math.min(Math.max(Number(args.maxChars) || 20000, 1000), 50000)
      const body = r.body.slice(offset, offset + maxChars)
      return JSON.stringify({
        ...r,
        body,
        bodyTotalChars: total,
        bodyOffset: offset,
        bodyTruncated: offset + body.length < total,
        nextOffset: offset + body.length < total ? offset + body.length : null,
        related: relatedForTags(c.cwd, c.cfg, r.doc?.tags || [], `doc:${r.doc?.id || ''}`, 5, c.sid),
      }, null, 2)
    },
  }))
  defs.push(registerGatedTool(ctx, read, {
    name: 'memory_doc_outline',
    description: '返回项目档案的章节目录（标题 + offset + 字符数），不返回正文；长文先看目录，再用 memory_doc_read 的 offset 读相关章节。',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      const c = ctxOf(exec)
      if (c.error) return c.error
      return JSON.stringify(outlineDoc(c.cwd, c.name, String(args.id || '')), null, 2)
    },
  }))
  defs.push(registerGatedTool(ctx, read, {
    name: 'memory_doc_create',
    description: '在当前会话创建一篇项目档案。标题必填；正文放 content；projectLabel 必须由你判断并填写（不属于具体项目写 general），不要留给用户。用户手动创建时才允许空白。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        content: { type: 'string', description: 'Markdown 正文' },
        description: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        tagCheckOnly: { type: 'boolean', description: '只检查候选 tag 的精确/近义匹配，不创建档案。模型确认后再正式创建。' },
        projectLabel: { type: 'string', description: '必填：所属项目，最多 5 个英文单词；不属于具体项目写 general' },
      },
      required: ['title', 'projectLabel'],
    },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      const c = ctxOf(exec)
      if (c.error) return c.error
      if (args.tagCheckOnly === true) return tagCheckJson(c.cwd, resolveConfig(read, c.cwd, c.sid), args.tags)
      const input = { title: args.title, body: args.content ?? '', description: args.description, tags: args.tags, projectLabel: args.projectLabel }
      const r = createDoc(c.cwd, c.name, c.sid, input)
      if (r.ok) recordDocOp(c.sid, { action: 'create', name: r.doc?.title || String(args.title || ''), detail: String(args.content || '空正文') })
      return JSON.stringify(r, null, 2)
    },
  }))
  defs.push(registerGatedTool(ctx, read, {
    name: 'memory_doc_update',
    description: '更新当前会话的项目档案；必须带当前 rev。可改 title/content/description/tags/projectLabel/enabled。局部编辑：append 追加；section + content 按二级标题替换；find + replace 按唯一原文替换（散文/小说用）；insertAfter + heading + content 在指定小节后插入；removeSection 删除整节。归档/取消归档只能由用户操作；模型维护项目档案时应负责维护 projectLabel。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        rev: { type: 'number' },
        title: { type: 'string' },
        content: { type: 'string' },
        append: { type: 'string', description: '追加到正文末尾；与 content 二选一' },
        section: { type: 'string', description: '二级标题文字（不含 ##）；配合 content 替换该节正文' },
        find: { type: 'string', description: '按唯一原文片段替换；需同时给 replace；匹配多处会拒绝' },
        replace: { type: 'string', description: 'find 的替换文本（可空串表示删除该片段）' },
        insertAfter: { type: 'string', description: '在哪个二级标题之后插入新节' },
        heading: { type: 'string', description: 'insertAfter 时新节的标题文字' },
        removeSection: { type: 'string', description: '删除整个二级小节（含子节）' },
        description: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        tagCheckOnly: { type: 'boolean', description: '只检查候选 tag 的精确/近义匹配，不更新档案。模型确认后再正式更新。' },
        projectLabel: { type: 'string' },
        enabled: { type: 'boolean' },
      },
      required: ['id', 'rev'],
    },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      const c = ctxOf(exec)
      if (c.error) return c.error
      if (args.tagCheckOnly === true) return tagCheckJson(c.cwd, resolveConfig(read, c.cwd, c.sid), args.tags)
      const input = { rev: Number(args.rev) }
      if (args.title !== undefined) input.title = args.title
      if (args.content !== undefined) input.body = args.content
      if (args.append !== undefined) input.append = args.append
      if (args.section !== undefined) input.section = args.section
      if (args.find !== undefined) input.find = args.find
      if (args.replace !== undefined) input.replace = args.replace
      if (args.insertAfter !== undefined) input.insertAfter = args.insertAfter
      if (args.heading !== undefined) input.heading = args.heading
      if (args.removeSection !== undefined) input.removeSection = args.removeSection
      if (args.description !== undefined) input.description = args.description
      if (args.tags !== undefined) input.tags = args.tags
      if (args.projectLabel !== undefined) input.projectLabel = args.projectLabel
      if (args.archived !== undefined) return '归档/取消归档只能由用户在项目档案页签操作。'
      if (args.enabled !== undefined) input.enabled = args.enabled
      const cfg = resolveConfig(read, c.cwd, c.sid)
      const r = updateDocWithProjectEffects(c.cwd, cfg, c.sid, String(args.id || ''), input)
      if (r.ok) {
        const mode = args.enabled === false ? 'disable' : args.enabled === true ? 'enable' : 'update'
        recordDocOp(c.sid, { action: mode, name: r.doc?.title || '', detail: docEditDetail(args) || String(args.content || '') })
      }
      return JSON.stringify(r, null, 2)
    },
  }))
  defs.push(registerGatedTool(ctx, read, {
    name: 'memory_doc_remove',
    description: '软删除当前会话的一篇项目档案（移到 memory-docs 的 .trash）。',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      const c = ctxOf(exec)
      if (c.error) return c.error
      const before = readDoc(c.cwd, c.name, String(args.id || ''))
      const r = removeDoc(c.cwd, c.name, c.sid, String(args.id || ''))
      if (r.ok) recordDocOp(c.sid, { action: 'delete', name: before.ok ? String(before.doc?.title || '') : '' })
      return JSON.stringify(r, null, 2)
    },
  }))
  defs.push(registerGatedTool(ctx, read, {
    name: 'memory_doc_reminder',
    description: '管理项目档案提醒（只对当前会话启用的档案）。op=list 列出；add 新建需 docId、action、trigger、可选 freeText；remove/toggle 需 id。触发类型：time(每天/每周)、turns(每 N 轮)、pressure(上下文压力≥阈值)、event(会话启动/压缩后)。动作：read-full / read-on-demand / check-update / need-update。单档案最多 10 条，freeText 可填写完整要求（支持多行，不设字数上限）。',
    parameters: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['list', 'add', 'remove', 'toggle'] },
        docId: { type: 'string' },
        id: { type: 'string' },
        action: { type: 'string', enum: ['read-full', 'read-on-demand', 'check-update', 'need-update'] },
        freeText: { type: 'string', description: '可选；完整保存，支持多行，不截断' },
        enabled: { type: 'boolean' },
        repeat: { type: 'boolean', description: 'true=重复，false/省略=一次性，触发后自动停用' },
        trigger: {
          type: 'object',
          properties: {
            type: { type: 'string', enum: ['time', 'turns', 'pressure', 'event'] },
            every: { type: 'string', enum: ['day', 'week'] },
            at: { type: 'string', description: 'HH:MM' },
            weekday: { type: 'number', description: '1–7，周一到周日' },
            everyN: { type: 'number' },
            threshold: { type: 'number' },
            kind: { type: 'string', enum: ['session-start', 'compaction'] },
          },
        },
      },
      required: ['op'],
    },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      const c = ctxOf(exec)
      if (c.error) return c.error
      if (isSubagentSession(exec.agent)) return '子代理不能管理档案提醒；请把结果交回父会话。'
      const cfg = resolveConfig(read, c.cwd, c.sid)
      if (!cfg.enabled || !cfg.sessionEnabled) return '记忆回廊未在本会话开启。'
      const op = String(args.op || 'list')
      const list = loadReminders(cfg.dir)
      if (op === 'list') return JSON.stringify({ ok: true, reminders: list }, null, 2)
      if (op === 'add') {
        const v = validateReminder({ docId: args.docId, action: args.action, freeText: args.freeText, trigger: args.trigger }, list)
        if (!v.ok) return v.error
        const { ok: _ok, ...vv } = v
        const doc = readDoc(c.cwd, cfg.name, v.docId)
        if (!doc.ok) return `档案不存在：${v.docId}`
        if (doc.doc?.ownerSessionId && doc.doc.ownerSessionId !== c.sid) return '无权限：只能管理自己档案的提醒。'
        const at = new Date()
        const repeat = args.repeat === true
        const reminder = {
          id: newReminderId(), ...vv, ownerSid: c.sid, repeat,
          enabled: args.enabled !== false, createdAt: at.toISOString(), updatedAt: at.toISOString(),
          ...(v.trigger.type === 'time' ? { nextAt: nextOccurrence(v.trigger, at).toISOString() } : {}),
          ...(v.trigger.type === 'turns' ? { anchorTurn: Number(lastTurnBySid.get(c.sid)) || 0 } : {}),
        }
        await withSessionWriteLock(`ns:${cfg.dir}`, () => saveReminders(cfg.dir, [...loadReminders(cfg.dir), reminder]))
        return JSON.stringify({ ok: true, reminder }, null, 2)
      }
      if (op === 'remove' || op === 'toggle') {
        const key = String(args.id || '')
        const target = list.find((r) => r.id === key)
        if (!target) return '提醒不存在。'
        const doc = readDoc(c.cwd, cfg.name, target.docId)
        if (target.ownerSid && target.ownerSid !== c.sid) return '无权限：只能管理自己档案的提醒。'
        if (doc.ok && doc.doc?.ownerSessionId && doc.doc.ownerSessionId !== c.sid) return '无权限：只能管理自己档案的提醒。'
        const out = op === 'remove'
          ? list.filter((r) => r.id !== key)
          : list.map((r) => (r.id === key ? { ...r, enabled: args.enabled !== false, updatedAt: new Date().toISOString() } : r))
        await withSessionWriteLock(`ns:${cfg.dir}`, () => saveReminders(cfg.dir, out))
        return JSON.stringify({ ok: true, reminders: out }, null, 2)
      }
      return 'op 只接受 list / add / remove / toggle。'
    },
  }))
  defs.push(registerGatedTool(ctx, read, {
    name: 'memory_trivia_write',
    description: '记录新的了解或发现，适合模型觉得以后可能有用、但不必进关键记忆的短事实。插件会自动评估情绪、重要性、相似度和重复；低显著度或重复由插件拒绝，显著度过高（参考分 ≥70）会拒绝并要求复核是四大热核还是杂事，确认是杂事时再带 confirmTrivia=true。更新已有条目时，正文写清“之前大致是什么；为什么更新；更新后是什么”，不要冒充用户发言。你只判断这条对以后有没有用：寒暄、流程、确认、重复内容不写；可以记用户的事实，也可以记你在开发中发现的根因、踩坑、决策和风险。tag 用具体的人、物件、地点或事件；别用形容词、评价词、泛名词、英文停用词。≤60 字，tag 1–5 个。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        entities: { type: 'array', items: { type: 'string' }, description: '可选：明确出现的实体/人名，不要猜；不传则不建实体关系。' },
        id: { type: 'string', description: '可选：已有条目 id；给了就新增一条替代它，旧条标过时，不覆盖原文。' },
        confirmTrivia: { type: 'boolean', description: '可选：显著度过高被拒后，复核确认仍应放杂事时传 true。' },
      },
      required: ['text'],
    },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      const c = ctxOf(exec)
      if (c.error) return c.error
      if (isSubagentSession(exec.agent)) return '子代理不能写杂事。'
      const cfg = resolveConfig(read, c.cwd, c.sid)
      if (!cfg.enabled || !cfg.sessionEnabled) return '记忆回廊未在本会话开启。'
      if (!cfg.triviaEnabled) return '杂事随记已关闭。'
      return withSessionWriteLock(c.sid, () => {
        const turn = Number(lastTurnBySid.get(c.sid)) || 0
        const d = new Date()
        const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
        const budget = triviaWriteBudget.get(c.sid) || { day: '', dayCount: 0, turn: 0, turnCount: 0 }
        if (budget.day !== day) { budget.day = day; budget.dayCount = 0 }
        if (budget.turn !== turn) { budget.turn = turn; budget.turnCount = 0 }
        const maxTurn = Number(cfg.triviaMaxPerTurn) || 0
        const maxDay = Number(cfg.triviaMaxPerDay) || 0
        // 更新已有条目不算新增，不占每回合/每天额度；事实变化优先。
        if (!args.id && maxTurn > 0 && budget.turnCount >= maxTurn) return `本回合新增杂事已达上限（${maxTurn} 条）；更新已有条目不受限，新增可下回合再记。`
        if (!args.id && maxDay > 0 && budget.dayCount >= maxDay) return `今天新增杂事已达上限（${maxDay} 条）；更新已有条目不受限。`
        const r = args.id
          ? supersedeTrivia(cfg, args.id, { text: args.text, tags: args.tags, entities: args.entities }, { source: 'model' })
          : addTrivia(cfg, { text: args.text, tags: args.tags }, { source: 'model', confirmHigh: args.confirmTrivia === true, entities: args.entities })
        if (r.ok && !args.id) { budget.turnCount++; budget.dayCount++; triviaWriteBudget.set(c.sid, budget) }
        if (!r.ok) return r.error
        // 同 tag 邻居 + 可复用 tag 建议：帮模型复用已有 tag，不额外调工具。
        const tagSet = new Set(r.item.tags || [])
        const neighbor = new Map()
        const suggest = new Map()
        for (const other of listTrivia(cfg)) {
          if (other.id === r.item.id) continue
          const shared = (other.tags || []).filter((t) => tagSet.has(t))
          if (!shared.length) continue
          for (const t of shared) neighbor.set(t, (neighbor.get(t) || 0) + 1)
          for (const t of other.tags || []) if (!tagSet.has(t)) suggest.set(t, (suggest.get(t) || 0) + 1)
        }
        return JSON.stringify({
          ...r.item,
          neighborTags: [...neighbor.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, count]) => ({ name, count })),
          suggestedTags: [...suggest.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name, count]) => ({ name, count })),
        }, null, 2)
      })
    },
  }))
  defs.push(registerGatedTool(ctx, read, {
    name: 'memory_trivia_read',
    description: '按 id 读一条杂事全文；会记录访问次数并延长它的寿命。',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      const c = ctxOf(exec)
      if (c.error) return c.error
      if (isSubagentSession(exec.agent)) return '子代理不能读杂事。'
      const cfg = resolveConfig(read, c.cwd, c.sid)
      if (!cfg.enabled || !cfg.sessionEnabled) return '记忆回廊未在本会话开启。'
      if (!cfg.triviaEnabled) return '杂事随记已关闭。'
      const item = readTrivia(cfg, args.id)
      if (!item) return '杂事条目不存在。'
      await withSessionWriteLock(c.sid, () => recordAccess(cfg, [item.id]))
      return JSON.stringify({
        ...item,
        ...triviaAgeInfo(item),
        related: relatedForTags(c.cwd, cfg, item.tags, `trivia:${item.id}`, 5, c.sid),
      }, null, 2)
    },
  }))
  defs.push(registerGatedTool(ctx, read, {
    name: 'memory_trivia_search',
    description: '按文字或 tag 搜杂事（不注入）；结果会记录访问次数。limit 默认 20。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        tag: { type: 'string' },
        limit: { type: 'number' },
      },
    },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      const c = ctxOf(exec)
      if (c.error) return c.error
      if (isSubagentSession(exec.agent)) return '子代理不能搜杂事。'
      const cfg = resolveConfig(read, c.cwd, c.sid)
      if (!cfg.enabled || !cfg.sessionEnabled) return '记忆回廊未在本会话开启。'
      if (!cfg.triviaEnabled) return '杂事随记已关闭。'
      const q = String(args.query || '').trim().toLowerCase()
      const tag = String(args.tag || '').trim().toLowerCase()
      if (!q && !tag) return 'query 与 tag 至少给一个。'
      const tokens = q.split(/\s+/).filter(Boolean)
      const allItems = listTrivia(cfg)
      const existingTags = new Set(allItems.flatMap((x) => (x.tags || []).map((t) => String(t).toLowerCase())))
      const rawTagTerms = tag ? expandTagTerms(tag).map((x) => x.toLowerCase()) : []
      const matchedTagTerms = rawTagTerms.filter((t) => existingTags.has(t))
      const tagTerms = matchedTagTerms.length ? matchedTagTerms : rawTagTerms.slice(0, 1)
      const rows = allItems.filter((x) => {
        if (tagTerms.length && !(x.tags || []).some((t) => tagTerms.includes(String(t).toLowerCase()))) return false
        if (!tokens.length) return true
        const hay = `${x.text || ''} ${(x.tags || []).join(' ')}`.toLowerCase()
        return tokens.every((t) => hay.includes(t))
      })
      const limit = Math.max(1, Math.min(50, Number(args.limit) || 20))
      const items = rows.slice(0, limit).map((x) => ({ ...x, ...triviaAgeInfo(x) }))
      if (items.length) await withSessionWriteLock(c.sid, () => recordAccess(cfg, items.map((x) => x.id)))
      return JSON.stringify({ ok: true, count: rows.length, items }, null, 2)
    },
  }))
  defs.push(registerGatedTool(ctx, read, {
    name: 'memory_trivia_remove',
    description: '手动删除一条杂事（硬删，不进 trash）。复审时说值得留，应先把内容写进关键记忆再删。',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      const c = ctxOf(exec)
      if (c.error) return c.error
      if (isSubagentSession(exec.agent)) return '子代理不能删杂事。'
      const cfg = resolveConfig(read, c.cwd, c.sid)
      if (!cfg.enabled || !cfg.sessionEnabled) return '记忆回廊未在本会话开启。'
      if (!cfg.triviaEnabled) return '杂事随记已关闭。'
      return withSessionWriteLock(c.sid, () => {
        const r = removeTrivia(cfg, args.id)
        return r.ok ? '已删除。' : r.error
      })
    },
  }))
  defs.push(registerGatedTool(ctx, read, {
    name: 'memory_tag_graph',
    description: '关系索引：按 tag/关键词查关联条目，或用 candidates 批量检查候选 tag 是否已在共享 tag 池中。scope=core 只看热记忆，all 含杂事与档案；depth 默认 1，2 才两跳。默认返回 5 个相关 tag + 5 条条目，limit 可显式放大到 20。candidates 只做只读匹配，不写库。',
    parameters: {
      type: 'object',
      properties: {
        tag: { type: 'string' },
        keyword: { type: 'string' },
        candidates: {
          type: 'array',
          items: { type: 'string' },
          description: '候选 tag；返回每个候选在共享 tag 池里的精确/近义匹配，不写入。',
        },
        scope: { type: 'string', enum: ['core', 'trivia', 'docs', 'all'] },
        depth: { type: 'number', enum: [1, 2] },
        limit: { type: 'number' },
      },
    },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      const c = ctxOf(exec)
      if (c.error) return c.error
      if (isSubagentSession(exec.agent)) return '子代理不能查关系图谱。'
      const cfg = resolveConfig(read, c.cwd, c.sid)
      if (!cfg.enabled || !cfg.sessionEnabled) return '记忆回廊未在本会话开启。'
      if (!cfg.tagGraphEnabled) return '关系图谱已关闭。'
      const candidates = Array.isArray(args.candidates)
        ? args.candidates.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 20)
        : []
      if (candidates.length) {
        try {
          const graph = refreshTagGraph(c.cwd, cfg)
          const allTags = allGraphTagNames(c.cwd, cfg)
          const out = {
            ok: true,
            candidates: candidates.map((candidate) => ({
              candidate,
              matches: matchTagPool(candidate, allTags.length ? allTags : (graph.tags || []), 5),
            })),
          }
          return JSON.stringify(out, null, 2)
        } catch (e) {
          return `tag 预检失败：${String(e?.message || e)}`
        }
      }
      const tag = String(args.tag || '').trim()
      const keyword = String(args.keyword || '').trim()
      if (!tag && !keyword) return 'tag、keyword 或 candidates 至少给一个。'
      const scope = ['core', 'trivia', 'docs', 'all'].includes(args.scope) ? args.scope : 'all'
      const depth = Number(args.depth) === 2 ? 2 : 1
      const limitArg = Number(args.limit)
      const limit = Number.isFinite(limitArg) && limitArg > 0
        ? Math.min(Math.max(Math.trunc(limitArg), 1), 20)
        : 5
      const fetchLimit = 20
      try {
        // keyword 先做源文本精确匹配，避免按 tag 整组拉出无关条目。
        if (keyword && !tag) {
          const direct = scanTagSources(c.cwd, cfg, { keyword, limit: fetchLimit })
          if (direct.length) {
            logPerf(c.cwd, cfg, c.sid, 'tag-graph-query', `kw=${keyword} direct=${direct.length}`)
            const out = { ok: true, tags: [], items: direct.slice(0, limit), relatedTags: [], sourceMatch: true }
            if (direct.length > out.items.length) out.moreItems = direct.length - out.items.length
            return JSON.stringify(out, null, 2)
          }
        }
        const graph = refreshTagGraph(c.cwd, cfg)
        let res = tag
          ? queryGraphExpanded(graph, { tag, scope, depth, limit: fetchLimit })
          : queryGraph(graph, { tag, keyword, scope, depth, limit: fetchLimit })
        let suggested = []
        if (!res.tags.length && keyword) {
          const terms = expandQuery(keyword, { maxTerms: 6 })
          const names = new Set()
          for (const term of terms) {
            const r = queryGraph(graph, { tag: term.term, scope, depth: 1, limit: 10 })
            for (const t of r.tags) names.add(t.name)
          }
          suggested = [...names].slice(0, 8)
          if (suggested.length) {
            const first = queryGraph(graph, { tag: suggested[0], scope, depth, limit: fetchLimit })
            res = { ...first, suggestedKeywords: suggested }
          } else {
            res = { ...res, suggestedKeywords: terms.map((x) => x.term).slice(0, 8) }
          }
        }
        if (tag && !res.items.length && !res.tags.length) {
          const forced = refreshTagGraph(c.cwd, cfg, { force: true })
          const retry = queryGraphExpanded(forced, { tag, scope, depth, limit: fetchLimit })
          if (retry.items.length || retry.tags.length) res = retry
        }
        if (!res.items.length && !res.tags.length) {
          const items = scanTagSources(c.cwd, cfg, { tag, keyword, limit: fetchLimit })
          if (items.length) {
            recordEvent('zero-hit-rescue', `tag-graph scan ${tag || keyword}`)
            logPerf(c.cwd, cfg, c.sid, 'zero-hit-rescue', `tag-graph scan ${tag || keyword}`)
            res = {
              ...res,
              tags: [{ name: tag || keyword, rank: 0, count: items.length }],
              items,
              fallback: true,
            }
          }
        }
        recordEvent('tag-graph-query', `tag=${tag || ''} kw=${keyword || ''} items=${res.items.length}`)
        logPerf(c.cwd, cfg, c.sid, 'tag-graph-query', `tag=${tag || ''} kw=${keyword || ''} items=${res.items.length}`)
        if (!cfg.triviaEnabled) res.items = (res.items || []).filter((it) => it.type !== 'trivia')
        const allItems = Array.isArray(res.items) ? res.items : []
        const allRelated = Array.isArray(res.relatedTags) ? res.relatedTags : []
        const out = {
          ...res,
          items: allItems.slice(0, limit),
          relatedTags: allRelated.slice(0, limit),
        }
        if (allItems.length > out.items.length) out.moreItems = allItems.length - out.items.length
        if (allRelated.length > out.relatedTags.length) out.moreTags = allRelated.length - out.relatedTags.length
        return JSON.stringify(out, null, 2)
      } catch (err) {
        return `关系图谱查询失败：${String(err?.message ?? err)}`
      }
    },
  }))
  defs.push(registerGatedTool(ctx, read, {
    name: 'memory_family_decide',
    description: '记录用户对“旧根热记忆缺失”的重建决定。仅当家族 rebuildPending=true 时可用；yes=用户同意重建，no=保持为空。调用前必须先用 ask_user_question 询问用户。',
    parameters: {
      type: 'object',
      properties: { decision: { type: 'string', enum: ['yes', 'no'] } },
      required: ['decision'],
    },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      if (isSubagentSession(exec.agent)) return '子代理不能决定家族重建。'
      if (isChatModeAgent(exec.agent)) return '聊天模式不能决定家族重建；请到正常模式会话处理。'
      const c = ctxOf(exec)
      if (c.error) return c.error
      const st = familyStatus(c.cwd, c.sid)
      if (!st.ok || !st.membership) return '当前会话不属于任何家族。'
      if (!st.membership.family.rebuildPending) return '当前家族没有待重建标记。'
      const r = resolveFamilyRebuild(c.cwd, st.membership.family.familyId, String(args.decision || 'no'))
      return JSON.stringify(r, null, 2)
    },
  }))
  return defs
}

function registerSearchTool(ctx, read) {
  return registerGatedTool(ctx, read, {
    name: 'palace_search',
    description:
      '检索当前工作区 memory-palace 的归档。默认只查索引（快、省）；给 keyword 时会在归档正文里搜，可用 month=YYYY-MM 只查该归档月份、date=YYYY-MM-DD 只查归档日，'
      + '默认按轮聚合（每轮只返回一条代表命中 + 该轮命中数），多关键词用空格分隔（需全部命中）。'
      + '可用 speaker 只看用户或助手；includeReasoning=false 排除助手思考。'
      + '只回片段不返回全文——需要细节再用 palace_read 按轮次取。若 palace_summary 已给出 turn/月/类别，优先直接 palace_read，不必再关键词搜。递归检索时每一轮也先用 palace_summary 定位；摘要给出的位置优先 palace_read，摘要不够定位再用本工具。只读。',
    parameters: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: '关键词；多个词用空格分隔（AND）。留空则按时间倒序列索引。' },
        date: { type: 'string', description: '可选 YYYY-MM-DD，只看该日归档。' },
        month: { type: 'string', description: '可选 YYYY-MM；只查该归档月份（按归档文件所在年-月目录，不是单日）。' },
        category: { type: 'string', description: '可选：只在该类别里搜（例如 debugging）。' },
        speaker: { type: 'string', enum: ['user', 'assistant'], description: '可选：只看某一方的消息；不填 = 用户与助手都搜。' },
        includeReasoning: { type: 'boolean', description: '可选：默认 true 包含助手思考块；设 false 只看助手正文。' },
        namespace: { type: 'string', description: '可选：别的会话的记忆命名空间名；省略 = 按 scope 查。' },
        scope: { type: 'string', description: 'own / family / workspace；默认 own。all:true 等价 workspace。' },
        all: { type: 'boolean', description: '可选：true 时扫描本工作区所有命名空间（结果标来源命名空间）；默认只查自己。' },
        includeSummary: { type: 'boolean', description: '可选：true 时额外扫摘要（_summary.md），结果标为“摘要里提到”。默认只在原文 0 命中时自动回查。' },
        groupByTurn: { type: 'boolean', description: '默认 true：每轮只返回一条代表命中。设 false 则按原始命中行返回。' },
        limitTurns: { type: 'number', description: '按轮聚合时最多返回多少轮，默认取配置（12），上限 30。' },
        limit: { type: 'number', description: '旧参数：按原始命中行计数（groupByTurn=false 时生效），默认 20，上限 200。' },
      },
      required: [],
    },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      const cwd = String(exec.agent?.session?.header?.cwd ?? '')
      const sid = sessionIdOf(exec.agent)
      const cfg = resolveConfig(read, cwd, sid)
      if (isSubagentSession(exec.agent) && (args.all || args.namespace || ['family', 'workspace'].includes(args.scope))) {
        return '子智能体只能检索 own 作用域，不能跨会话读归档。'
      }
      // 目标命名空间：默认按 scope；显式 namespace 时只查该目录。
      let targets
      if (args.namespace) {
        const picked = pickNsDir(cwd, cfg.rootDirName, sid, args.namespace)
        if (!picked.ok) return `找不到记忆命名空间「${String(args.namespace).trim()}」。`
        targets = [{ folder: picked.folder, dir: picked.dir }]
      } else {
        const scope = args.all ? 'workspace' : (['own', 'family', 'workspace'].includes(args.scope) ? args.scope : 'own')
        targets = resolveScopeTargets(cwd, cfg, sid, scope).targets
      }
      if (targets.length === 0) return '归档记忆为空（没有任何命名空间有归档）。'
      let rows = []
      let indexBadLines = 0
      for (const t of targets) {
        try {
          const list = readArchiveIndexCached(t.dir)
          indexBadLines += Number(list.badLines) || 0
          const allowed = Array.isArray(t.inheritedRanges) && t.inheritedRanges.length > 0
            ? (r) => rangeIntersects(t.inheritedRanges, r.fromTurn, r.toTurn)
            : () => true
          rows.push(...list.rows.filter(allowed).map((r) => ({ ...r, _folder: t.folder, _dir: t.dir })))
        } catch (err) {
          recordEvent('search-error', `${t.folder}: ${String(err?.message ?? err)}`)
        }
      }
      if (rows.length === 0) {
        return args.all ? '归档记忆为空（索引都读不到）。' : '归档记忆为空（本会话还没有任何归档）。'
      }
      let hits = rows
      if (args.date) hits = hits.filter((r) => (r.archivedAt ?? '').startsWith(args.date))
      if (args.category) {
        const wanted = normalizeCategory(String(args.category))
        hits = hits.filter((r) => normalizeCategory(r.category) === wanted)
      }
      const month = String(args.month ?? '').trim()
      if (month) {
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return 'month 格式是 YYYY-MM，例如 2026-10。'
        hits = hits.filter((r) => String(r.file ?? '').replace(/\\/g, '/').startsWith(month + '/'))
      }
      const keyword = String(args.keyword ?? '').trim()
      const showFile = (rel, folder) => {
        const norm = String(rel ?? '').replace(/\\/g, '/')
        return norm.startsWith(cfg.rootDirName + '/') ? norm : `${folder}/${norm}`
      }
      const catLabel = (h) => (args.all ? `${h.ns} · ${h.cat}` : h.cat)
      const speakerRaw = args.speaker == null ? '' : String(args.speaker).trim().toLowerCase()
      const wantSpeaker = speakerRaw === 'user' || speakerRaw === 'assistant' ? speakerRaw : ''
      if (speakerRaw && !wantSpeaker) {
        return 'speaker 只接受 user / assistant；不填表示两者都搜。'
      }
      if (args.includeReasoning !== undefined && typeof args.includeReasoning !== 'boolean') {
        return 'includeReasoning 只接受 true / false；不填表示包含思考。'
      }
      const includeReasoning = args.includeReasoning !== false
      const filterBits = []
      if (month) filterBits.push(`month=${month}`)
      if (wantSpeaker) filterBits.push(`speaker=${wantSpeaker}`)
      if (!includeReasoning) filterBits.push('不含思考')
      const filterNote = filterBits.length ? `（已限定 ${filterBits.join('、')}）` : ''
      const kindOk = (kind) => lineKindAllowed(kind, { speaker: wantSpeaker, includeReasoning })

      if (!keyword) {
        const n = Math.min(Math.max(Number(args.limit) || 20, 1), 200)
        const list = hits.slice(-n).reverse()
        if (list.length === 0) return '没有匹配的归档。'
        return list.map((r) => `${r.archivedAt}  [${args.all ? r._folder + ' · ' : ''}${r.category}]  ${showFile(r.file, r._folder)}  (${(r.bytes / 1024).toFixed(1)} KB, turn ${r.fromTurn}–${r.toTurn})  来源 ${String(r.sessionId ?? '').replace(/^session-/, '').slice(0, 8)}…`).join('\n')
      }

      // 多关键词 AND（空格分隔；引号包住的短语整体匹配）
      let tokens = (keyword.match(/"([^"]+)"|[^\s"]+/g) ?? [keyword]).map((t) => t.replace(/^"|"$/g, '').toLowerCase()).filter(Boolean)
      // 单字查询只会命中大量常用字，直接拒绝；混合查询里丢掉单字，保留有意义的词。
      tokens = tokens.filter((t) => t.length >= 2 || /^[a-z0-9_]{2,}$/.test(t))
      if (tokens.length === 0) {
        return '关键词太短：至少输入 2 个字符，或换一个更具体的词。'
      }
      // 每个原词带一组近义词；行内只需命中每组中的一个变体，降低“换词就搜不到”的概率。
      const tokenGroups = tokens.map((tk) => {
        const variants = [tk]
        for (const item of expandQuery(tk)) {
          if (item.term !== tk && item.weight >= 0.45 && variants.length < 6) variants.push(item.term)
        }
        return variants
      })
      // 旧键语义冻结：只给了 limit（没给 groupByTurn/limitTurns）时，按老的“原始命中条数”模式跑。
      const legacyCall = args.limit !== undefined && args.groupByTurn === undefined && args.limitTurns === undefined
      const groupByTurn = args.groupByTurn !== undefined
        ? args.groupByTurn !== false
        : (!legacyCall && cfg.groupByTurn !== false)
      const capTurns = Math.min(Math.max(Number(args.limitTurns) || Number(cfg.searchTurnLimit) || 12, 1), 30)
      const capRaw = Math.min(Math.max(Number(args.limit) || 20, 1), 200)
      const MAX_OUT = 8000
      // 参数冲突提示：groupByTurn=true 时 limit 不生效，别让人以为条数被限制了。
      let limitNote = (args.limit !== undefined && groupByTurn) ? '（groupByTurn=true 时 limit 不生效，请用 limitTurns）\n' : ''
      const forkLink = readForkLink(cwd, cfg.rootDirName, sid)
      if (forkLink) {
        const status = forkLinkStatus(cwd, cfg.rootDirName, sid)
        if (status.verdict !== 'ok') {
          limitNote += `（分支归档源不可用：${forkLink.sourceFolder}，诊断=${status.verdict}；已跳过继承查询，分支自己的归档不受影响。若需确认是权限、移动还是删除，先问用户）\n`
        }
      }
      let readErrors = 0
      const perTurn = new Map() // key: file|turn → { file, cat, turn, best, count }
      const rawHits = []

      for (const r of hits.slice().reverse()) {
        const abs = resolveArchivePath(cwd, cfg.rootDirName, r._dir, r.file)
        let entry
        try {
          if (!fs.existsSync(abs)) { readErrors += 1; continue }
          entry = loadSearchable(abs)
        } catch { readErrors += 1; continue }
        if (!entry) { readErrors += 1; continue }
        const { lines, lowerLines, turns: idx } = entry
        const firstTurnLine = idx.length > 0 ? idx[0].line : 0
        const byLine = new Map(idx.map((t) => [t.line, t.turn]))
        const lineHitTurns = new Set()
        let lastTurn = null
        let blockKind = 'other'
        let inFence = false
        for (let i = 0; i < lines.length; i++) {
          if (byLine.has(i)) lastTurn = byLine.get(i)
          if (i < firstTurnLine || lines[i].length < 4) continue
          const line = lines[i]
          if (line.startsWith('## TURN ')) { blockKind = 'other'; inFence = false; continue }
          if (isFenceLine(line)) { inFence = !inFence; continue }
          if (!inFence) {
            const nextKind = classifyArchiveLine(line)
            if (nextKind) { blockKind = nextKind; continue }
          }
          if (!kindOk(blockKind)) continue
          const low = lowerLines[i]
          let ok = true
          let firstAt = -1
          let count = 0
          for (const group of tokenGroups) {
            let groupHit = false
            for (const tk of group) {
              const at = low.indexOf(tk)
              if (at < 0) continue
              groupHit = true
              if (firstAt < 0 || at < firstAt) firstAt = at
              let p = at
              while (p >= 0) { count += 1; p = low.indexOf(tk, p + tk.length) }
            }
            if (!groupHit) { ok = false; break }
          }
          if (!ok) continue
          const turn = lastTurn
          lineHitTurns.add(turn ?? '?')
          const from = Math.max(0, firstAt - 100)
      const snippet = clipCodePoints(line.slice(from, from + 220).replace(/\s+/g, ' ').trim(), 220)
          // 工具/JSON/命令行行的识别：这种行适合当证据，不适合当“这轮在聊什么”的代表
          const toolish = /^\s*(?:\{|\[|```|\$|>|\d+[:：]\s)|\bfile_path\b|"command"|\\n|Select-Object|ForEach-Object|Import-Module/.test(line)
          const hit = { file: r.file, cat: r.category, ns: r._folder, folder: r._folder, turn, lineNo: i + 1, snippet, count, inUser: blockKind === 'user', toolish, src: String(r.sessionId ?? '') }
          if (groupByTurn) {
            const key = `${r._folder}|${r.file}|${turn ?? '?'}`
            const cur = perTurn.get(key)
            if (!cur) perTurn.set(key, { ...hit, best: hit, total: count, userHits: hit.inUser ? count : 0 })
            else {
              cur.total += count
              if (hit.inUser) cur.userHits = (cur.userHits || 0) + count
              // 代表行优先级：用户消息行(3) > 普通文本行(2) > 工具/JSON/代码行(1)；同级比密度，再比长度
              const tier = (h) => (h.inUser ? 3 : (h.toolish ? 1 : 2))
              const better = tier(hit) > tier(cur.best)
                || (tier(hit) === tier(cur.best) && hit.count > cur.best.count)
                || (tier(hit) === tier(cur.best) && hit.count === cur.best.count && hit.snippet.length > cur.best.snippet.length)
              if (better) cur.best = hit
            }
          } else {
            rawHits.push(hit)
            if (rawHits.length >= capRaw) break
          }
        }
        // 多词查询允许跨行命中同一轮：避免“大半夜 打不开”因两个词不在同一行而漏检。
        if (tokenGroups.length > 1) {
          const blocks = new Map()
          let blockTurn = null
          let fbKind = 'other'
          let fbFence = false
          for (let i = 0; i < lines.length; i++) {
            if (byLine.has(i)) blockTurn = byLine.get(i)
            if (blockTurn === null || i < firstTurnLine) continue
            const l = lines[i]
            if (l.startsWith('## TURN ')) { fbKind = 'other'; fbFence = false; continue }
            if (isFenceLine(l)) { fbFence = !fbFence; continue }
            if (!fbFence) {
              const nextKind = classifyArchiveLine(l)
              if (nextKind) { fbKind = nextKind; continue }
            }
            if (!kindOk(fbKind)) continue
            const arr = blocks.get(blockTurn) || []
            arr.push({ i, line: l, low: lowerLines[i] })
            blocks.set(blockTurn, arr)
          }
          for (const [blockTurn, arr] of blocks) {
            if (lineHitTurns.has(blockTurn ?? '?')) continue
            const text = arr.map((x) => x.line).join('\n')
            const low = text.toLowerCase()
            let ok = true
            let firstAt = -1
            let count = 0
            for (const group of tokenGroups) {
              let groupHit = false
              for (const tk of group) {
                const at = low.indexOf(tk)
                if (at < 0) continue
                groupHit = true
                if (firstAt < 0 || at < firstAt) firstAt = at
                let p = at
                while (p >= 0) { count += 1; p = low.indexOf(tk, p + tk.length) }
              }
              if (!groupHit) { ok = false; break }
            }
            if (!ok) continue
            const from = Math.max(0, firstAt - 100)
            const hit = {
              file: r.file, cat: r.category, ns: r._folder, folder: r._folder, turn: blockTurn,
      lineNo: arr[0].i + 1, snippet: clipCodePoints(text.slice(from, from + 220).replace(/\s+/g, ' ').trim(), 220),
              count, inUser: false, toolish: false, src: String(r.sessionId ?? ''),
            }
            if (groupByTurn) {
              const key = `${r._folder}|${r.file}|${blockTurn ?? '?'}`
              if (!perTurn.has(key)) perTurn.set(key, { ...hit, best: hit, total: count, userHits: 0 })
            } else {
              rawHits.push(hit)
              if (rawHits.length >= capRaw) break
            }
          }
        }
        if (!groupByTurn && rawHits.length >= capRaw) break
      }

      const fmtHit = (h, extra) => `[${catLabel(h)}] turn ${h.turn ?? '?'}${extra} · 行 ${h.lineNo}\n  文件：${showFile(h.file, h.folder)}\n  来源会话：${h.src ? h.src.replace(/^session-/, '').slice(0, 8) + '…' : '未知'}\n  …${h.snippet}…`

      // 摘要兜底：原文 0 命中时扫一遍 _summary.md（每月只有几 KB），
      // 避免“摘要里的概述性说法搜不到”被误当成“记忆里没有”。摘要命中不返回轮次，明确标注。
      const scanSummaries = (dirs, toks, limit = 5) => {
        const out = []
        for (const d of dirs) {
          let entries = []
          try { entries = fs.readdirSync(d, { withFileTypes: true }) } catch { continue }
          for (const e of entries) {
            if (!e.isDirectory() || !/^\d{4}-\d{2}$/.test(e.name)) continue
            let raw = ''
            try { raw = stripBom(fs.readFileSync(path.join(d, e.name, '_summary.md'), 'utf8')) } catch { continue }
            for (const b of raw.split(/\n(?=## )/)) {
              if (!b.startsWith('## ')) continue
              const low = b.toLowerCase()
              if (!toks.every((t) => low.includes(t))) continue
              const at = Math.max(0, Math.min(...toks.map((t) => { const i = low.indexOf(t); return i < 0 ? 999999 : i })) - 80)
              out.push({
                folder: path.basename(d),
                month: e.name,
          head: clipCodePoints(b.split('\n')[0].replace(/^## /, ''), 120),
          snippet: clipCodePoints(b.slice(at, at + 220).replace(/^## [^\n]*\n?/, '').replace(/\s+/g, ' ').trim(), 220),
              })
              if (out.length >= limit) return out
            }
          }
        }
        return out
      }
      const summarySection = () => {
        try {
          const found = scanSummaries(targets.map((t) => t.dir), tokens, 5)
          if (!found.length) return ''
          return '\n\n摘要里提到（**摘要不是轮次**；要原文请换关键词，或用 palace_read 按轮次读）：\n'
            + found.map((s) => `  · ${s.month} [${s.folder}] ${s.head}\n    …${s.snippet}…`).join('\n')
        } catch (err) {
          recordEvent('summary-fallback-error', String(err?.message ?? err))
          return ''
        }
      }

      let text
      if (groupByTurn) {
        const list = [...perTurn.values()]
          .sort((a, b) => (b.userHits || 0) - (a.userHits || 0)
            || (b.total || 0) - (a.total || 0)
            || (a.best?.turn || 0) - (b.best?.turn || 0))
          .slice(0, capTurns)
        if (list.length === 0) {
          const miss = noteKeywordMiss(sid, keyword)
          const missNote = miss <= 2
            ? ` 请换更短的原词或当时对话里的说法再试（第 ${miss} 次）${miss === 2 ? '；这是最后一次换词。' : '。'}`
            : ' 本关键词已连续 2 次未命中，停止换词；按配置改用摘要定位或询问用户。'
          return limitNote + `正文里没有找到「${keyword}」` + filterNote + (readErrors ? `（另有 ${readErrors} 个文件读取失败）` : '') + (indexBadLines ? `（另有 ${indexBadLines} 行索引损坏已跳过）` : '') + '。' + missNote + (wantSpeaker ? '' : summarySection()) + graphKeywordHint(cwd, cfg, keyword)
        }
        clearKeywordMiss(sid, keyword)
        text = `命中 ${list.length} 轮${filterNote}（按轮聚合；每轮只给一条代表命中，括号内是该轮总命中数）：\n\n`
          + list.map((h) => fmtHit(h.best, `（${h.total} 处）`)).join('\n\n')
      } else {
        if (rawHits.length === 0) {
          const miss = noteKeywordMiss(sid, keyword)
          const missNote = miss <= 2
            ? ` 请换更短的原词或当时对话里的说法再试（第 ${miss} 次）${miss === 2 ? '；这是最后一次换词。' : '。'}`
            : ' 本关键词已连续 2 次未命中，停止换词；按配置改用摘要定位或询问用户。'
          return limitNote + `正文里没有找到「${keyword}」` + filterNote + (readErrors ? `（另有 ${readErrors} 个文件读取失败）` : '') + (indexBadLines ? `（另有 ${indexBadLines} 行索引损坏已跳过）` : '') + '。' + missNote + (wantSpeaker ? '' : summarySection()) + graphKeywordHint(cwd, cfg, keyword)
        }
        clearKeywordMiss(sid, keyword)
        rawHits.sort((a, b) => (b.inUser ? 1 : 0) - (a.inUser ? 1 : 0) || (b.count || 0) - (a.count || 0) || (a.turn || 0) - (b.turn || 0))
        text = `命中 ${rawHits.length} 行${filterNote}（原始命中；要按轮聚合用 groupByTurn=true）：\n\n` + rawHits.map((h) => fmtHit(h, '')).join('\n\n')
      }
      text = limitNote + text
      if (args.includeSummary && !wantSpeaker) text += summarySection()
      if (readErrors > 0) text += `\n\n（有 ${readErrors} 个归档文件读取失败，已跳过）`
      if (indexBadLines > 0) text += `\n\n（有 ${indexBadLines} 行索引损坏，已跳过；不影响本次结果，但建议检查 index.jsonl）`
      if (Array.from(text).length > MAX_OUT) {
        text = clipCodePoints(text, MAX_OUT) + `\n…（结果过长已截断；请缩小范围：加 category / date，或调小 limitTurns）`
        recordEvent('search-truncated', `keyword=${keyword} chars=${text.length}`)
      } else {
        text = sanitizeLoneSurrogates(text)
      }
      try {
        const hits = groupByTurn ? [...perTurn.values()].slice(0, capTurns).map((x) => x.best) : rawHits
        const files = hits.map((h) => h?.file).filter(Boolean)
        const months = files.map((f) => (String(f).match(/(\d{4}-\d{2})/) || [])[1]).filter(Boolean)
        const categories = args.category ? [String(args.category)] : hits.map((h) => h?.category || h?.best?.category).filter(Boolean)
        recordPalaceQuery(sid, { months, categories, files, turns: hits.length, tokens: estimateTokens(text) })
      } catch { /* 统计失败不影响检索 */ }
      return text
    },
  })
}

/** 轮次清单：归档前先看清“哪一轮装了什么”，避免用消息条数换算 turn。 */
function registerTurnsTool(ctx, read) {
  return registerGatedTool(ctx, read, {
    name: 'palace_turns',
    description:
      '列出本会话的轮次清单（turn 号 + 发言者 + 开头片段），用于归档前确认“每一轮装的是什么”。'
      + 'turn 是日志事件序号（含系统指令、插件 steer、纯工具轮），不要用“第几条消息”换算。'
      + '不传范围时给最近 40 轮；最多返回 80 行。只读。',
    parameters: {
      type: 'object',
      properties: {
        fromTurn: { type: 'number', description: '起始轮次（含）。' },
        toTurn: { type: 'number', description: '结束轮次（含）。' },
        limit: { type: 'number', description: '最多返回多少行，默认 40（上限 80）。' },
        includeRetained: { type: 'boolean', description: '默认 false：只显示可归档区，保留区不读。需要看最近未归档轮次时显式设 true。' },
      },
      required: [],
    },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      const agent = exec.agent
      const cwd = String(agent?.session?.header?.cwd ?? '')
      const sid = sessionIdOf(agent)
      const cfg = resolveConfig(read, cwd, sid)
      const { turns } = await (TURN_INDEX_LIVE ? loadTurnSummaries(agent, cfg) : loadTurns(agent, cfg))
      if (!turns || turns.length === 0) throw new Error('读不到会话日志。')
      const last = turns[turns.length - 1].turn
      const cap0 = Math.min(Math.max(Number(args.limit) || 40, 1), 80)
      const includeRetained = args.includeRetained === true
      let boundary = 0
      let kept = 0
      let keptBytes = 0
      let capBytes = 0
      let watermark = 0
      try {
        const win = await effectiveWindow(agent, cfg)
        capBytes = retentionCapBytes(cfg, win)
        const tailFrom = retainedFromCapped(turns, Number.MAX_SAFE_INTEGER, capBytes)
        const safeLast = last > 1 ? last - 1 : 0
        const rawBoundary = tailFrom > 0 ? turns[tailFrom - 1].turn : 0
        boundary = rawBoundary > 0 ? Math.min(rawBoundary, safeLast) : 0
        kept = tailFrom > 0 ? turns.length - tailFrom : turns.length
        for (let i = tailFrom; i < turns.length; i++) keptBytes += turnBytes(turns[i])
        const st = readState(cwd, cfg.rootDirName, sid)
        const ranges = Array.isArray(st?.[sid]?.archivedRanges) ? st[sid].archivedRanges : []
        watermark = ranges.length > 0
          ? ranges.reduce((m, r) => Math.max(m, Number(r?.[1]) || 0), 0)
          : (Number(st?.[sid]?.archivedThroughTurn) || 0)
      } catch { /* 边界失败按无边界处理 */ }
      const boundaryLine = `\n归档水位：turn ${watermark}；可归档边界：${boundary > 0 ? `turn ${boundary}` : '无（全部在保留区）'}；保留区：${kept} 轮 / ${(keptBytes / 1024).toFixed(1)} KB（上限 ${(capBytes / 1024).toFixed(1)} KB）。`
      if (!includeRetained && (boundary <= 0 || watermark >= boundary)) {
        return `当前没有可归档轮次：已归档到 turn ${watermark}，可归档边界为 ${boundary}；保留区从 turn ${watermark + 1} 开始。${boundaryLine}`
      }
      const rawHi = Number.isFinite(args.toTurn) ? Number(args.toTurn) : (includeRetained ? last : boundary)
      const hi = includeRetained ? rawHi : Math.min(rawHi, boundary)
      const lo = includeRetained
        ? (Number.isFinite(args.fromTurn) ? Number(args.fromTurn) : Math.max(1, hi - cap0 + 1))
        : (Number.isFinite(args.fromTurn) ? Math.max(Number(args.fromTurn), watermark + 1) : Math.max(watermark + 1, hi - cap0 + 1))
      const cap = cap0
      const clipped = !includeRetained && hi < rawHi
      const list = turns.filter((t) => t.turn >= lo && t.turn <= hi).slice(0, cap)
      if (list.length === 0) return `turn ${lo}–${hi} 之间没有可归档轮次（水位 ${watermark}，边界 ${boundary}）。${boundaryLine}`
      const pick = (t, kinds) => t.items.find((it) => kinds.includes(it.kind) && it.text)
      // 每轮摘要：主句最多 70 字；主句太短（<=30 字）时补上一轮/下一轮首句，各最多 30 字；
      // 整行硬上限 150 字——能看懂「已重启」「晚安」在干什么，清单也不会变长。
      const clip = (s, n) => clipCodePoints(String(s ?? '').replace(/\s+/g, ' ').trim(), n)
      const summarizeTurn = (t) => {
        if (t && !Array.isArray(t.items)) {
          const bits = []
          if (t.userPreview) bits.push(`用户：${clipCodePoints(t.userPreview, 50)}`)
          if (t.assistantPreview) bits.push(`助手：${clipCodePoints(t.assistantPreview, 200)}`)
          if (!bits.length && t.toolPreview) bits.push(`工具：${clipCodePoints(t.toolPreview, 70)}`)
          if (!bits.length && t.text) bits.push(`${t.who || ''}：${clipCodePoints(t.text, 70)}`)
          return { who: '', text: bits.join(' ｜ ') }
        }
        const u = pick(t, ['user'])
        const a = pick(t, ['text'])
        const tool = t.items.find((it) => it.kind === 'tool-call')
        const bits = []
        if (u) bits.push(`用户：${clip(u.text, 50)}`)
        if (a) bits.push(`助手：${clip(a.text, 200)}`)
        if (!bits.length && tool) bits.push(`工具：${String(tool.name ?? '').split(/[\\/]/).pop()}`)
        if (bits.length) return { who: '', text: bits.join(' ｜ ') }
        if (t.items.some((it) => it.kind === 'reasoning')) return { who: '仅思考', text: '' }
        return { who: '空', text: '' }
      }
      const lines = list.map((t) => {
        const s = summarizeTurn(t)
        let line = s.who ? `[${t.turn}] ${s.who}：${s.text}` : `[${t.turn}] ${s.text}`
        if (s.text.length <= 30) {
          const i = turns.findIndex((x) => x.turn === t.turn)
          const ctx = []
          if (i > 0) {
            const p = summarizeTurn(turns[i - 1])
            if (p.text) ctx.push(`前[${turns[i - 1].turn}] ${p.who}：${clip(p.text, 30)}`)
          }
          if (i >= 0 && i < turns.length - 1) {
            const n = summarizeTurn(turns[i + 1])
            if (n.text) ctx.push(`后[${turns[i + 1].turn}] ${n.who}：${clip(n.text, 30)}`)
          }
          if (ctx.length) line += ` ｜ ${ctx.join(' ｜ ')}`
        }
        const safeLine = sanitizeLoneSurrogates(line)
        const capped = Array.from(safeLine).slice(0, 330).join('')
        return Array.from(safeLine).length > 330 ? capped + '…' : capped
      })
      const more = turns.filter((t) => t.turn >= lo && t.turn <= hi).length > cap ? `\n（只显示前 ${cap} 行；缩小范围或调小 limit）` : ''
      const note = clipped ? `\n（已忽略保留区 ${last - boundary} 轮；确需查看请显式传 includeRetained:true）` : ''
      const catLine = (() => {
        const known = existingArchiveCategories(cwd, cfg, turns, lo, hi)
        return known ? `\n当前归档区间已有分类：${known}（优先复用，找不到再新建）` : '\n当前归档区间还没有分类，可新建。'
      })()
      return `turn ${lo}–${hi}（日志共 ${turns.length} 轮，最新 turn ${last}）：\n` + lines.join('\n') + more + boundaryLine + catLine + note
    },
  })
}

function filterSummaryByRanges(text, ranges) {
  const list = mergeTurnRanges(ranges)
  if (list.length === 0) return text
  const parts = String(text ?? '').split(/\n(?=## )/)
  const head = parts.shift() ?? ''
  const keep = parts.filter((b) => {
    const m = /\[([^\]]+)\]\s*turn\s+(\d+)(?:\s*[–-]\s*(\d+))?/.exec(b.split('\n')[0] || '')
    if (!m) return false
    const a = Number(m[2])
    const z = m[3] ? Number(m[3]) : a
    return list.some(([x, y]) => a <= y && z >= x)
  })
  return [head, ...keep].join('\n').trim()
}

function rangeIntersects(ranges, a, b) {
  const x = Number(a)
  const y = Number(b)
  return mergeTurnRanges(ranges).some(([lo, hi]) => Number.isFinite(x) && Number.isFinite(y) && x <= hi && y >= lo)
}

function listSummaryMonthsIn(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^\d{4}-\d{2}$/.test(d.name))
      .map((d) => d.name)
      .sort()
  } catch { return [] }
}

function scanSummaryKeyword(targets, keyword, maxHits = 8) {
  const tokens = String(keyword || '').toLowerCase().split(/\s+/).filter((t) => t.length >= 2)
  if (tokens.length === 0) return { tokens, hits: [], scanned: 0 }
  const hits = []
  let scanned = 0
  for (const target of targets) {
    for (const month of listSummaryMonthsIn(target.dir)) {
      const file = path.join(target.dir, month, '_summary.md')
      if (!fs.existsSync(file)) continue
      let raw = ''
      try { raw = stripBom(fs.readFileSync(file, 'utf8')) } catch { continue }
      for (const block of raw.split(/\n(?=## )/)) {
        if (!block.startsWith('## ')) continue
        scanned += 1
        const low = block.toLowerCase()
        if (!tokens.every((t) => low.includes(t))) continue
        const head = block.split('\n')[0]
        const m = /\[([^\]]+)\]\s*turn\s+(\d+)(?:\s*[–-]\s*(\d+))?/.exec(head)
        hits.push({
          folder: target.folder,
          month,
          category: m?.[1] || '',
          fromTurn: m ? Number(m[2]) : null,
          toTurn: m ? Number(m[3] || m[2]) : null,
          block,
        })
        if (hits.length >= maxHits) return { tokens, hits, scanned, truncated: true }
      }
    }
  }
  return { tokens, hits, scanned, truncated: false }
}

function candidateSummaryText(targets, maxMonths = 3) {
  const blocks = []
  for (const target of targets) {
    const months = listSummaryMonthsIn(target.dir).slice(-maxMonths).reverse()
    for (const month of months) {
      const file = path.join(target.dir, month, '_summary.md')
      if (!fs.existsSync(file)) continue
      let text = ''
      try { text = stripBom(fs.readFileSync(file, 'utf8')).trim() } catch { continue }
      if (Array.from(text).length > 1600) text = clipCodePoints(text, 1600) + '\n…（候选摘要已截断）'
      blocks.push(`【${target.folder} · ${month}】\n${text}`)
      if (blocks.length >= maxMonths) return blocks
    }
  }
  return blocks
}

/** 候选分页：本会话近 3 个月 → 家族每个成员最新月 → 本会话第 4 月起与家族第二近月轮替。 */
function candidateSummaryPage(ownTargets, familyTargets, offset = 0, limit = 3, maxItems = Infinity, extra = null, skipIds = []) {
  const ownRows = ownTargets.map((target) => ({
    target,
    months: listSummaryMonthsIn(target.dir).slice().reverse(),
  })).filter((row) => row.months.length > 0)
  const familyRows = familyTargets.map((target) => ({
    target,
    months: listSummaryMonthsIn(target.dir).slice().reverse(),
  })).filter((row) => row.months.length > 0)
  const ownMonths = ownRows.flatMap((row) => row.months.map((month) => ({ target: row.target, month })))
  const ownHead = ownMonths.slice(0, 3)
  const familyLatest = familyRows.map((row) => ({ target: row.target, month: row.months[0] }))
  let ordered = [...ownHead, ...familyLatest]
  const ownTail = ownMonths.slice(3)
  const familyTail = familyRows.map((row) => row.months.slice(1))
  const maxTail = Math.max(ownTail.length, ...familyTail.map((m) => m.length), 0)
  for (let i = 0; i < maxTail; i++) {
    if (ownTail[i]) ordered.push(ownTail[i])
    for (let f = 0; f < familyTail.length; f++) {
      if (familyTail[f][i]) ordered.push({ target: familyRows[f].target, month: familyTail[f][i] })
    }
  }
  const beforeFilter = ordered.length
  ordered = ordered
    .map((item) => ({ ...item, id: `${item.target.folder}|${item.month}` }))
    .filter((item) => fs.existsSync(path.join(item.target.dir, item.month, '_summary.md')))
  const missing = beforeFilter - ordered.length
  const seen = new Set(skipIds)
  if (seen.size > 0) ordered = ordered.filter((item) => !seen.has(item.id))
  const floor = ownHead.length + familyLatest.length
  const cap = Number.isFinite(extra)
    ? Math.min(ordered.length, floor + Math.max(0, Math.min(18, Number(extra) || 0)))
    : Math.min(ordered.length, Number.isFinite(maxItems) ? Math.max(0, maxItems, floor) : ordered.length)
  const start = Math.min(Math.max(Number(offset) || 0, 0), cap)
  const page = ordered.slice(start, Math.min(start + Math.max(1, limit), cap))
  const blocks = []
  for (const item of page) {
    const file = path.join(item.target.dir, item.month, '_summary.md')
    if (!fs.existsSync(file)) continue
    let text = ''
    try { text = stripBom(fs.readFileSync(file, 'utf8')).trim() } catch { continue }
    if (Array.from(text).length > 1600) text = clipCodePoints(text, 1600) + '\n…（候选摘要已截断）'
    blocks.push(`【${item.target.folder} · ${item.month}】\n${text}`)
  }
  return {
    blocks,
    ids: page.map((item) => item.id),
    total: ordered.length,
    cap,
    floor,
    missing,
    nextOffset: start + page.length < cap ? start + page.length : null,
  }
}

function encodeSummaryCursor(value) {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

function decodeSummaryCursor(value) {
  try {
    const parsed = JSON.parse(Buffer.from(String(value), 'base64url').toString('utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch { return null }
}

function summaryCandidateFloorFor(cwd, cfg, sid) {
  try {
    const own = resolveScopeTargets(cwd, cfg, sid, 'own').targets
    const ownCount = Math.min(3, own.reduce((n, t) => n + listSummaryMonthsIn(t.dir)
      .filter((m) => fs.existsSync(path.join(t.dir, m, '_summary.md'))).length, 0))
    const family = resolveScopeTargets(cwd, cfg, sid, 'family').targets
      .filter((t) => t.dir !== cfg.dir)
    const familyCount = family.filter((t) => listSummaryMonthsIn(t.dir)
      .some((m) => fs.existsSync(path.join(t.dir, m, '_summary.md')))).length
    return ownCount + familyCount
  } catch { return 0 }
}

function summarySectionScore(block, keyword) {
  const low = block.toLowerCase()
  const tokens = String(keyword || '').toLowerCase().split(/\s+/).filter((t) => t.length >= 2)
  let score = 0
  for (const token of tokens) {
    const n = low.split(token).length - 1
    if (n > 0) score += n * 6
    for (let i = 0; i + 1 < token.length; i++) {
      if (low.includes(token.slice(i, i + 2))) score += 0.5
    }
  }
  return score
}

function summarySections(dir, month, keyword) {
  const file = path.join(dir, month, '_summary.md')
  if (!fs.existsSync(file)) return { sections: [], missing: 1 }
  let raw = ''
  try { raw = stripBom(fs.readFileSync(file, 'utf8')) } catch { return { sections: [], missing: 1 } }
  const sections = []
  raw.split(/\n(?=## )/).filter((b) => b.startsWith('## ')).forEach((block, index) => {
    const head = block.split('\n')[0]
    const m = /\[([^\]]+)\]\s*turn\s+(\d+)(?:\s*[–-]\s*(\d+))?/.exec(head)
    const score = summarySectionScore(block, keyword)
    if (score <= 0) return
    sections.push({
      block,
      fromTurn: m?.[2] ? Number(m[2]) : null,
      toTurn: m?.[3] ? Number(m[3]) : (m?.[2] ? Number(m[2]) : null),
      id: `${path.basename(dir)}|${month}|${m?.[1] || 'summary'}|${m?.[2] || ''}|${m?.[3] || m?.[2] || ''}|${index}`,
      score,
      index,
    })
  })
  sections.sort((a, b) => b.score - a.score || b.index - a.index)
  return { sections, missing: 0 }
}

function candidateSectionPage(ownTargets, familyTargets, keyword, perMonth = 3, extra = null, skipIds = [], sectionFilter = null) {
  const ownRows = ownTargets.map((target) => ({ target, months: listSummaryMonthsIn(target.dir).slice().reverse() }))
    .filter((r) => r.months.length > 0)
  const familyRows = familyTargets.map((target) => ({ target, months: listSummaryMonthsIn(target.dir).slice().reverse() }))
    .filter((r) => r.months.length > 0)
  const monthQueue = []
  let missing = 0
  const addMonth = (target, month) => {
    if (!month) return
    const r = summarySections(target.dir, month, keyword)
    missing += r.missing
    const filtered = sectionFilter ? r.sections.filter((s) => sectionFilter(target, s)) : r.sections
    const sections = filtered.slice(0, Math.max(1, Math.min(6, Number(perMonth) || 3)))
    if (sections.length) monthQueue.push({
      target,
      month,
      sections,
      id: `${target.folder}|${month}`,
    })
  }
  const ownMonths = ownRows.flatMap((row) => row.months.map((month) => ({ target: row.target, month })))
  for (const item of ownMonths.slice(0, 3)) addMonth(item.target, item.month)
  for (const row of familyRows) addMonth(row.target, row.months[0])
  const floor = monthQueue.length
  const tail = []
  for (const item of ownMonths.slice(3)) tail.push(item)
  for (const row of familyRows) for (const month of row.months.slice(1)) tail.push({ target: row.target, month })
  for (const item of tail) addMonth(item.target, item.month)
  const seen = new Set(skipIds)
  const ordered = monthQueue.filter((group) => !seen.has(group.id))
  const cap = Number.isFinite(extra)
    ? Math.min(ordered.length, floor + Math.max(0, Math.min(18, Number(extra) || 0)))
    : ordered.length
  const page = ordered.slice(0, Math.min(3, cap))
  const blocks = []
  for (const group of page) {
    for (const section of group.sections) {
      blocks.push(`【${group.target.folder} · ${group.month}】\n${section.block.trim()}`)
    }
  }
  return { blocks, ids: page.map((x) => x.id), total: ordered.length, cap, floor, missing, monthCount: page.length, sectionCount: blocks.length }
}

function registerSummaryTool(ctx, read) {
  return registerGatedTool(ctx, read, {
    name: 'palace_summary',
    description:
      '读本会话的「月度记忆摘要」（<会话>/<YYYY-MM>/_summary.md，每月一份、只追加，段头标注类别+轮次）。'
      + '不知道某段记忆在哪个年月时：先按大致年月范围读摘要 → 摘要给出 turn/月/类别后优先用 palace_read 按它读原文（跨命名空间时带 namespace）；摘要不够定位再用 palace_search 取原文。'
      + '也可传 keyword 只做摘要定位：返回命中的年月/类别/轮次，不返回摘要全文；未字面命中时按 summaryFallback 回退。候选每页最多 3 个月，每月最多取配置的段数；候选与 cursor 都是过程数据，不是正式记忆内容。'
      + '不指定 month 时列出最近几个月的摘要末尾；给了 month（YYYY-MM）返回该月摘要全文，可加 category 只看某类。只读。',
    parameters: {
      type: 'object',
      properties: {
        namespace: { type: 'string', description: '可选：别的会话的命名空间名；省略 = 只看自己。' },
        scope: { type: 'string', description: '可选：own / family / workspace；默认 own。family/workspace 只读，列出各成员摘要。' },
        append: {
          type: 'string',
          description: '可选：写一段摘要到当月（或 month 指定月）的 _summary.md 末尾。'
            + '用于给“还没归档、但已经聊过的重要近况”补摘要——只概述你指定的那几轮，200–800 字。',
        },
        fromTurn: { type: 'number', description: '配合 append：这段摘要覆盖的起始轮次（用于段头标注）。' },
        toTurn: { type: 'number', description: '配合 append：这段摘要覆盖的结束轮次。' },
        month: { type: 'string', description: '可选 YYYY-MM；给了就返回该月摘要全文（上限 6 万字符）；配合 append 时指定写入月份。' },
        category: { type: 'string', description: '可选：只看该月里某个类别的摘要段落。' },
        keyword: { type: 'string', description: '可选：摘要关键词定位。只返回命中的年月/类别/轮次，不返回摘要全文；多关键词空格分隔。' },
        fallback: { type: 'string', description: '可选：own-only / own-then-family / own-then-family-ask / full-search / ask-user，覆盖本会话 summaryFallback。' },
        candidateOffset: { type: 'number', description: '可选：候选摘要分页偏移（从 0 开始，每页 3 份，最多 12 份）；上一页末尾会给出下一页偏移。' },
        candidateCursor: { type: 'string', description: '可选：上一页返回的无状态游标，用于继续翻页；优先于 candidateOffset。' },
        limit: { type: 'number', description: '不指定 month 时列出最近几个月，默认 12（上限 36）。' },
      },
      required: [],
    },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      const cwd = String(exec.agent?.session?.header?.cwd ?? '')
      const sid = sessionIdOf(exec.agent)
      const cfg = resolveConfig(read, cwd, sid)
      const scope = ['own', 'family', 'workspace'].includes(args.scope) ? args.scope : 'own'
      const appendText = String(args.append ?? '').trim()
      if (appendText && scope !== 'own') throw new Error('append 只能写自己的摘要，不能写 family/workspace。')
      const keyword = String(args.keyword ?? '').trim()
      if (keyword) {
        if (appendText) throw new Error('keyword 与 append 不能同时使用。')
        const requestedFallback = String(args.fallback ?? '').trim()
        const fallback = ['own-only', 'own-then-family', 'own-then-family-ask', 'full-search', 'ask-user'].includes(requestedFallback)
          ? requestedFallback
          : (['own-only', 'own-then-family', 'own-then-family-ask', 'full-search', 'ask-user'].includes(cfg.summaryFallback) ? cfg.summaryFallback : 'own-then-family')
        let targets = []
        let scopeLabel = scope
        if (args.namespace) {
          const pickedNs = pickNsDir(cwd, cfg.rootDirName, sid, args.namespace)
          if (!pickedNs.ok) return `找不到记忆命名空间「${String(args.namespace).trim()}」。`
          targets = [{ folder: pickedNs.folder, dir: pickedNs.dir }]
          scopeLabel = 'namespace'
        } else {
          const scoped = resolveScopeTargets(cwd, cfg, sid, scope).targets
          targets = scoped
        }
        let emptyOwnFallback = false
        if (targets.length === 0 && scopeLabel === 'own' && !args.namespace
          && ['own-then-family', 'own-then-family-ask'].includes(fallback)) {
          try {
            const familyTargets = resolveScopeTargets(cwd, cfg, sid, 'family').targets
              .filter((t) => t.dir !== cfg.dir)
            if (familyTargets.length > 0) {
              targets = familyTargets
              emptyOwnFallback = true
            }
          } catch { /* 没有家族时保持本会话为空 */ }
        }
        if (targets.length === 0) return '归档摘要为空（没有任何命名空间有归档）。'
        const first = scanSummaryKeyword(targets, keyword, 8)
        if (first.tokens.length === 0) return '关键词太短：至少输入 2 个字，或换一个更具体的词。'
        const forkChainForSummary = readForkChain(cwd, cfg.rootDirName, sid)
        const allowForkHit = (h) => {
          const entry = forkChainForSummary.find((e) => e.folder === h.folder)
          return !entry || rangeIntersects(entry.inheritedRanges, h.fromTurn, h.toTurn)
        }
        let hits = first.hits.filter(allowForkHit)
        let usedFamily = emptyOwnFallback
        let fallbackTargets = []
        let effectiveKeyword = keyword
        let rescued = false
        let scanned = first.scanned
        let truncated = first.truncated
        if (hits.length === 0 && scopeLabel === 'own' && !args.namespace && ['own-then-family', 'own-then-family-ask'].includes(fallback)) {
          try {
            const familyTargets = resolveScopeTargets(cwd, cfg, sid, 'family').targets
              .filter((t) => t.dir !== cfg.dir)
            fallbackTargets = familyTargets
            if (familyTargets.length > 0) {
              const second = scanSummaryKeyword(familyTargets, keyword, 8)
              if (second.hits.length > 0) { hits = second.hits.filter(allowForkHit); usedFamily = true }
            }
          } catch { /* 没有家族时保持本会话结果 */ }
        }
        if (!hits.length && scopeLabel === 'own' && !args.namespace) {
          const rescue = rescueSummaryKeyword(cwd, cfg, targets, keyword)
          if (rescue) {
            hits = rescue.hits.filter(allowForkHit)
            effectiveKeyword = rescue.tag
            rescued = true
            scanned = rescue.scanned
            truncated = rescue.truncated
          }
        }
        if (hits.length > 0) {
          clearKeywordMiss(sid, keyword)
          if (rescued) clearKeywordMiss(sid, effectiveKeyword)
          const lines = hits.map((h) => `【${h.folder}】${h.month} · [${h.category || 'summary'}] turn ${h.fromTurn ?? '?'}${h.toTurn && h.toTurn !== h.fromTurn ? `–${h.toTurn}` : ''}`)
          const relatedHint = !usedFamily && scopeLabel === 'own' && !args.namespace
            ? graphKeywordHint(cwd, cfg, effectiveKeyword, { hit: true })
            : ''
          return (rescued ? `> 原关键词「${keyword}」摘要未命中；按关系图谱改为「${effectiveKeyword}」后命中。\n` : '')
            + '> 摘要定位结果，不是结论。命中后优先用 palace_read 按上面给的 turn/月/类别读原文（跨命名空间时带 namespace）；摘要不够定位再用 palace_search 关键词搜索。\n'
            + (usedFamily ? '本会话未字面命中，以下为家族成员摘要命中。\n' : '')
            + `关键词：${effectiveKeyword}（扫描 ${scanned} 段摘要${truncated ? '，已截断' : ''}）\n\n`
            + lines.join('\n')
            + relatedHint
        }
        if (scopeLabel === 'own' && !args.namespace && (fallback === 'full-search' || fallback === 'ask-user')) {
          const miss = noteKeywordMiss(sid, keyword)
          const graphHint = graphKeywordHint(cwd, cfg, keyword)
          if (miss <= 2) {
            return `未命中「${keyword}」。请换更短的原词或当时对话里的说法再试（第 ${miss} 次）${miss === 2 ? '；这是最后一次换词。' : '。'}${graphHint}`
          }
          if (fallback === 'full-search') {
            return `本会话摘要已连续 2 次未命中「${keyword}」，停止换词。按配置改为全库检索：请调用 palace_search(keyword="${keyword}")。${graphHint}`
          }
          return `本会话摘要已连续 2 次未命中「${keyword}」，停止换词。请用 ask_user_question 工具询问用户：是否继续在家族或全库搜索（查家族 / 查全库 / 停止）？或自主决定问用户其他问题。${graphHint}`
        }
        const pageExtra = cfg.summaryCandidateLimitEnabled ? cfg.summaryCandidateExtra : null
        const cursorArg = String(args.candidateCursor ?? '').trim()
        let seen = []
        let usingCursor = !cursorArg && args.candidateOffset === undefined
        if (cursorArg) {
          const parsedCursor = decodeSummaryCursor(cursorArg)
          if (!parsedCursor
            || parsedCursor.q !== keyword.toLowerCase()
            || parsedCursor.f !== fallback
            || parsedCursor.s !== scopeLabel
            || parsedCursor.ns !== String(args.namespace || '')) {
            return '游标与当前关键词/范围不匹配。请从第一页重新开始，或换关键词。'
          }
          const cursorKey = `${sid}|${createHash('sha1').update(cursorArg).digest('hex')}`
          const used = summaryUsedCursors.get(cursorKey)
          if (used && Date.now() - used < SUMMARY_FIRST_PAGE_TTL_MS) {
            return '这个游标已经用过，不能重复读取同一页；请使用最新返回的 candidateCursor，或换关键词重新开始。'
          }
          summaryUsedCursors.set(cursorKey, Date.now())
          if (summaryUsedCursors.size > 200) summaryUsedCursors.delete(summaryUsedCursors.keys().next().value)
          seen = Array.isArray(parsedCursor.seen) ? parsedCursor.seen.filter((x) => typeof x === 'string').slice(0, 200) : []
          usingCursor = true
        }
        const legacyOffset = !cursorArg && args.candidateOffset !== undefined
        const offset = usingCursor ? 0 : Math.max(Number(args.candidateOffset) || 0, 0)
        const firstPageKey = `${sid}|${scopeLabel}|${args.namespace || ''}|${fallback}|${keyword.toLowerCase()}`
        const now = Date.now()
        if (!cursorArg && !legacyOffset) {
          const prev = summaryFirstPageState.get(firstPageKey)
          if (prev && now - prev.at < SUMMARY_FIRST_PAGE_TTL_MS && prev.seen.length > 0) {
            return `这段候选已经翻过（上次到第 ${prev.seen.length} 个月之后）。请用上一次给出的 candidateCursor 继续，或换关键词/加 month；不要重复请求同一页。`
          }
        }
        const page = candidateSectionPage(targets, fallbackTargets, keyword, cfg.summaryCandidatePerMonth, pageExtra, usingCursor ? seen : [], forkChainForSummary.length
          ? (target, section) => {
            const entry = forkChainForSummary.find((e) => e.folder === target.folder)
            return !entry || rangeIntersects(entry.inheritedRanges, section.fromTurn, section.toTurn)
          }
          : null)
        if (!cursorArg && !legacyOffset) summaryFirstPageState.set(firstPageKey, { at: now, seen: page.ids || [] })
        if (summaryFirstPageState.size > 200) summaryFirstPageState.delete(summaryFirstPageState.keys().next().value)
        const cap = Number.isFinite(pageExtra) ? page.floor + pageExtra : Infinity
        let ids = page.ids || []
        let blocks = page.blocks || []
        if (usingCursor) {
          const remaining = Number.isFinite(cap) ? Math.max(0, cap - seen.length) : Infinity
          if (remaining <= 0) {
            return `已到候选摘要安全上限（保底 ${page.floor} + 增量 ${pageExtra}），不再继续翻页。` + (fallback === 'own-then-family-ask'
              ? '\n\n请用 ask_user_question 询问用户：1) 全量原文搜索；2) 换关键词；3) 停止。'
              : '')
          }
          const take = Math.min(blocks.length, remaining)
          ids = ids.slice(0, take)
          blocks = blocks.slice(0, take)
        }
        const newSeen = usingCursor ? [...seen, ...ids] : []
        const cursorNext = usingCursor
          ? (page.total > ids.length && (!Number.isFinite(cap) || newSeen.length < cap)
            ? encodeSummaryCursor({ q: keyword.toLowerCase(), f: fallback, s: scopeLabel, ns: String(args.namespace || ''), seen: newSeen })
            : null)
          : null
        const askAfterFamily = fallback === 'own-then-family-ask'
        const terminal = usingCursor ? cursorNext === null : page.nextOffset === null
        const askText = askAfterFamily && terminal
          ? '\n\n候选预算已用完且未找到相关内容。请用 ask_user_question 询问用户：1) 全量原文搜索；2) 换关键词；3) 停止。不要自行全库搜。'
          : ''
        if (blocks.length === 0) {
          if (page.total === 0) {
            const missingNote = page.missing ? `；跳过 ${page.missing} 份缺失的摘要文件` : ''
            const searchHint = askText ? '' : `。请用 palace_search(keyword="${keyword}") 查原档正文`
            return `摘要未命中「${keyword}」${missingNote}${searchHint}。` + askText + graphKeywordHint(cwd, cfg, keyword)
          }
          return `没有更多候选摘要${page.missing ? `；跳过 ${page.missing} 份缺失摘要` : ''}。` + askText
        }
        const floorNote = Number.isFinite(pageExtra) ? `；保底 ${page.floor} 个月` : ''
        const capHint = Number.isFinite(pageExtra) ? '；上限只控制候选月份，字面命中不受影响' : ''
        const missingNote = page.missing ? `；跳过 ${page.missing} 份缺失摘要` : ''
        const pageLabel = `【候选摘要 · 过程数据】本次 ${page.monthCount} 个月 / ${page.sectionCount} 段；候选共 ${page.total} 个月${Number.isFinite(cap) && cap < page.total ? `（上限 ${cap} 个月${floorNote}）` : ''}${missingNote}${capHint}。`
        return '> 这不是正式记忆内容。以下是摘要检索的候选过程数据，可能相关也可能不相关；只有按年月读摘要或用 palace_read 取到的才是正式内容。\n'
          + `关键词：${keyword}\n${pageLabel}\n\n` + blocks.join('\n\n— — —\n\n')
          + (cursorNext
            ? `\n\n— — —\n\n过程游标（只用于翻页，不是记忆内容）：\npalace_summary(keyword="${keyword}", fallback="${fallback}", candidateCursor="${cursorNext}")`
            : (legacyOffset && page.nextOffset !== null
              ? `\n\n— — —\n\n过程游标（旧版 offset，只用于翻页）：\npalace_summary(keyword="${keyword}", fallback="${fallback}", candidateOffset=${page.nextOffset})`
              : ''))
          + askText
      }
      if (scope !== 'own' && !args.namespace) {
        const targets = resolveScopeTargets(cwd, cfg, sid, scope).targets
        if (targets.length === 0) return '归档摘要为空（没有任何命名空间有归档）。'
        const month = String(args.month ?? '').trim()
        if (month && !/^\d{4}-\d{2}$/.test(month)) throw new Error('month 格式是 YYYY-MM，例如 2026-10。')
        const catFilter = String(args.category ?? '').trim()
        const limit = Math.min(Math.max(Number(args.limit) || 12, 1), 36)
        const blocks = []
        for (const t of targets) {
          const months = fs.existsSync(t.dir)
            ? fs.readdirSync(t.dir).filter((n) => {
              if (!/^\d{4}-\d{2}$/.test(n)) return false
              try { return fs.statSync(path.join(t.dir, n)).isDirectory() } catch { return false }
            }).sort()
            : []
          if (months.length === 0) continue
          if (month) {
            const file = path.join(t.dir, month, '_summary.md')
            if (!fs.existsSync(file)) continue
            let text = fs.readFileSync(file, 'utf8')
            if (catFilter) {
              const parts = text.split(/\n(?=## )/)
              const head = parts.shift() ?? ''
              const keep = parts.filter((b) => b.includes(`[${catFilter}]`))
              if (keep.length === 0) continue
              text = [head, ...keep].join('\n')
            }
            blocks.push(`【${t.folder}】\n${text.trim()}`)
          } else {
            const recent = months.slice(-limit).reverse()
            const parts = recent.map((m) => {
              const file = path.join(t.dir, m, '_summary.md')
              if (!fs.existsSync(file)) return `${m}：无摘要`
              const text = fs.readFileSync(file, 'utf8').trim()
              return `${m}：\n${text.length > 500 ? '…' + text.slice(-500) : text}`
            })
            blocks.push(`【${t.folder}】\n${parts.join('\n\n')}`)
          }
        }
        if (blocks.length === 0) return `没有匹配的${month ? ` ${month} ` : ''}摘要。`
        let text = '> turn = 日志事件序号（含系统指令、插件注入、工具调用），不是“第几条消息”。\n\n'
          + `scope=${scope}，共 ${blocks.length} 个成员。\n\n` + blocks.join('\n\n— — —\n\n')
      if (Array.from(text).length > 60000) text = clipCodePoints(text, 60000) + '\n…（已截断）'
      else text = sanitizeLoneSurrogates(text)
      return text
      }
      const picked = pickNsDir(cwd, cfg.rootDirName, sid, args.namespace)
      if (!picked.ok) throw new Error(`找不到记忆命名空间「${String(args.namespace).trim()}」。`)
      const nsDir = picked.dir
      const catFilter = String(args.category ?? '').trim()

      // 补写摘要：给「还没归档、但已经聊过」的近期内容落一段摘要，让摘要层永远覆盖到最近。
      if (appendText) {
        if (!cfg.name) throw new Error('本会话还没命名，不能写摘要。先在页签里命名。')
        // 只能写自己的命名空间：跨会话写摘要等于污染别人的记忆。
        if (picked.folder !== cfg.folder) {
          throw new Error(`只能写本会话（${cfg.folder}）的摘要，不能写「${picked.folder}」。`)
        }
        const month = String(args.month ?? '').trim() || fmtMonth(Date.now())
        if (!/^\d{4}-\d{2}$/.test(month)) throw new Error('month 格式是 YYYY-MM，例如 2026-10。')
        const lo = Number(args.fromTurn)
        const hi = Number(args.toTurn)
        const span = Number.isFinite(lo) && Number.isFinite(hi)
          ? `[${catFilter || 'live'}] ${lo === hi ? `turn ${lo}` : `turn ${lo}–${hi}`}`
          : `[${catFilter || 'live'}] 补记`
        const file = appendMonthSummary({ nsDir, month, label: span, text: appendText })
        return `已追加摘要：${path.relative(cwd, file).replace(/\\/g, '/')}`
      }

      const ownMonths = fs.existsSync(nsDir)
        ? fs.readdirSync(nsDir).filter((n) => {
          if (!/^\d{4}-\d{2}$/.test(n)) return false
          try { return fs.statSync(path.join(nsDir, n)).isDirectory() } catch { return false }
        }).sort()
        : []
      const summaryChain = readForkChain(cwd, cfg.rootDirName, sid)
      const sourceMonths = [...new Set(summaryChain.flatMap((entry) => {
        const dir = path.join(cwd, cfg.rootDirName, entry.folder)
        if (!fs.existsSync(dir)) return []
        return fs.readdirSync(dir).filter((n) => {
          if (!/^\d{4}-\d{2}$/.test(n)) return false
          try { return fs.statSync(path.join(dir, n)).isDirectory() } catch { return false }
        })
      }))]
      const months = [...new Set([...ownMonths, ...sourceMonths])].sort()
      if (months.length === 0) return '还没有任何月度摘要（归档之后才会有）。'

      const countFiles = (m) => {
        let c = 0
        const d = path.join(nsDir, m)
        if (!fs.existsSync(d)) return 0
        for (const cat of fs.readdirSync(d)) {
          const p = path.join(d, cat)
          try { if (!fs.statSync(p).isDirectory()) continue } catch { continue }
          c += fs.readdirSync(p).filter((f) => f.endsWith('.md') && f !== '_summary.md').length
        }
        return c
      }

      const month = String(args.month ?? '').trim()
      if (month) {
        if (!/^\d{4}-\d{2}$/.test(month)) throw new Error('month 格式是 YYYY-MM，例如 2026-10。')
        const chain = picked.folder === cfg.folder ? readForkChain(cwd, cfg.rootDirName, sid) : []
        const sourceInfos = chain.map((entry) => {
          const dir = path.join(cwd, cfg.rootDirName, entry.folder)
          const file = path.join(dir, month, '_summary.md')
          if (!fs.existsSync(file)) return null
          return { entry, dir, text: fs.readFileSync(file, 'utf8') }
        }).filter(Boolean)
        const hasSource = sourceInfos.length > 0
        let file = path.join(nsDir, month, '_summary.md')
        let fallbackNote = ''
        let ownText = ''
        if (fs.existsSync(file)) {
          ownText = fs.readFileSync(file, 'utf8')
        } else if (!hasSource) {
          const prev = previousMonth(month)
          const prevFile = prev ? path.join(nsDir, prev, '_summary.md') : ''
          if (prevFile && fs.existsSync(prevFile)) {
            file = prevFile
            fallbackNote = `> ${month} 没有摘要，已回退到 ${prev}。\n\n`
            ownText = fs.readFileSync(file, 'utf8')
          } else {
            throw new Error(`没有 ${month} 的摘要文件${prev ? `，也没有 ${prev} 的` : ''}。`)
          }
        }
        const applyCat = (text) => {
          if (!catFilter) return text
          const blocks = text.split(/\n(?=## )/)
          const head = blocks.shift() ?? ''
          const keep = blocks.filter((b) => b.includes(`[${catFilter}]`))
          return keep.length === 0 ? '' : [head, ...keep].join('\n')
        }
        ownText = applyCat(ownText)
        const showOwn = (text) => {
          try {
            const rowsPath = path.join(nsDir, 'index.jsonl')
            const rows = fs.existsSync(rowsPath)
              ? stripBom(fs.readFileSync(rowsPath, 'utf8')).split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
              : []
            return text.replace(/^## (.+?)$/gm, (line, rest) => {
              const m = /\[([^\]]+)\]\s*turn\s+(\d+)(?:\s*[–-]\s*(\d+))?/.exec(rest)
              if (!m) return line
              const cat = m[1]
              const a = Number(m[2])
              const b = m[3] ? Number(m[3]) : a
              const row = rows.find((r) => r.category === cat && Number(r.fromTurn) <= a && b <= Number(r.toTurn))
              return row
                ? `${line}  → 文件：${String(row.file).replace(/\\/g, '/').startsWith(cfg.rootDirName + '/') ? String(row.file).replace(/\\/g, '/') : `${picked.folder}/${String(row.file).replace(/\\/g, '/')}`}`
                : line
            })
          } catch { return text }
        }
        const sourceBlocks = []
        for (const info of sourceInfos) {
          let text = applyCat(filterSummaryByRanges(info.text, info.entry.inheritedRanges))
          if (!text) continue
          try {
            text = text.replace(/^## (.+?)$/gm, (line, rest) => {
              const m = /\[([^\]]+)\]\s*turn\s+(\d+)(?:\s*[–-]\s*(\d+))?/.exec(rest)
              if (!m) return line
              const row = info.entry.rows.find((r) => r.category === m[1] && Number(r.fromTurn) <= Number(m[2]) && (m[3] ? Number(m[3]) : Number(m[2])) <= Number(r.toTurn))
              return row ? `${line}  → 文件：${info.entry.folder}/${String(row.file).replace(/\\/g, '/')}` : line
            })
          } catch { /* 保留不带路径的源摘要 */ }
          sourceBlocks.push(`源归档 ${info.entry.folder}（仅继承轮次）：\n${text}`)
        }
        if (!ownText && sourceBlocks.length === 0) throw new Error(`${month} 的摘要里没有类别「${catFilter}」。`)
        const cap = 60000
        const note = '> turn = 日志事件序号（含系统指令、插件注入、工具调用），不是“第几条消息”。\n\n'
        const ownBlock = ownText ? `${picked.folder}：\n${showOwn(ownText)}` : ''
        const body = [ownBlock, ...sourceBlocks].filter(Boolean).join('\n\n— — —\n\n')
    const safeBody = sanitizeLoneSurrogates(body)
    return fallbackNote + note + (Array.from(safeBody).length > cap ? clipCodePoints(safeBody, cap) + `\n…（已截断；共 ${Array.from(safeBody).length} 字符）` : safeBody)
      }

      const limit = Math.min(Math.max(Number(args.limit) || 12, 1), 36)
      const recent = months.slice(-limit).reverse()
      const parts = recent.map((m) => {
        const files = countFiles(m)
        const file = path.join(nsDir, m, '_summary.md')
        if (!fs.existsSync(file)) {
          for (const entry of summaryChain) {
            const srcDir = path.join(cwd, cfg.rootDirName, entry.folder)
            const srcFile = path.join(srcDir, m, '_summary.md')
            if (!fs.existsSync(srcFile)) continue
            const src = filterSummaryByRanges(fs.readFileSync(srcFile, 'utf8'), entry.inheritedRanges)
            const tail = src.length > 700 ? '…' + src.slice(-700) : src
            return `${m}：源归档 ${entry.folder}（仅继承轮次）\n摘要末尾：\n${tail}`
          }
          return `${m}：无摘要（${files} 个归档文件）`
        }
        const text = fs.readFileSync(file, 'utf8').trim()
        const tail = text.length > 700 ? '…' + text.slice(-700) : text
        return `${m}：${files} 个归档文件\n摘要末尾：\n${tail}`
      })
      return '> turn = 日志事件序号（含系统指令、插件注入、工具调用），不是“第几条消息”。\n\n'
        + `共 ${months.length} 个月份。读某月全文：palace_summary(month="YYYY-MM")。\n\n` + parts.join('\n\n— — —\n\n')
    },
  })
}

function registerReadTool(ctx, read) {
  return registerGatedTool(ctx, read, {
    name: 'palace_read',
    description:
      '读归档文件。若 palace_summary 给出了 turn/月/类别，优先按它用 palace_read 读对应原文（跨命名空间时带 namespace）；否则先 palace_search 拿到文件与轮次，再用 palace_read 取那些轮次的完整原文。'
      + '可以只给 fromTurn/toTurn（自动找文件）；不给轮次则只返回开头一段（有上限）。'
      + '永远不要把整份大文件灌进上下文。只读。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '归档文件路径（可省略；省略时用 fromTurn 在索引里找）。' },
        namespace: { type: 'string', description: '可选：别的会话的记忆命名空间名；省略 = 只看自己。' },
        member: { type: 'string', description: '可选：家族成员的命名空间名，等价于 namespace；用于读成员原文。' },
        fromTurn: { type: 'number', description: '起始轮次（含）。给了就和 toTurn 一起按轮次切片。' },
        toTurn: { type: 'number', description: '结束轮次（含）。' },
        maxChars: { type: 'number', description: '最多返回字符数，默认 60000（上限 60000）。' },
        offset: { type: 'number', description: '字符偏移；单轮超过上限时用它分段读，返回值会告诉下一次的 offset。' },
      },
      required: [],
    },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      const cwd = String(exec.agent?.session?.header?.cwd ?? '')
      const sid = sessionIdOf(exec.agent)
      const cfg = resolveConfig(read, cwd, sid)
      const targetNs = String(args.member || args.namespace || '').trim()
      const picked = pickNsDir(cwd, cfg.rootDirName, sid, targetNs)
      if (!picked.ok) throw new Error(`找不到记忆命名空间「${targetNs}」。`)
      const nsDir = picked.dir
      const root = path.resolve(cwd, cfg.rootDirName)
      // path 可省略：给了 fromTurn 就去索引里找覆盖该轮次的归档文件。
      let relPath = String(args.path ?? '').replace(/\\/g, '/')
      let baseDir = nsDir
      let linkedRead = false
      // 允许把 search 显示的「文件夹/…」路径直接粘回来，去掉前缀，避免双拼一层。
      const ownForkChain = readForkChain(cwd, cfg.rootDirName, sid)
      const pathSource = ownForkChain.find((e) => relPath === e.folder || relPath.startsWith(e.folder + '/'))
      if (pathSource) {
        if (relPath === pathSource.folder) relPath = ''
        else relPath = relPath.slice(pathSource.folder.length + 1)
        baseDir = path.join(cwd, cfg.rootDirName, pathSource.folder)
        linkedRead = true
      } else if (relPath === picked.folder) relPath = ''
      else if (relPath.startsWith(picked.folder + '/')) relPath = relPath.slice(picked.folder.length + 1)
      if (!relPath) {
        const wantTurn = Number(args.fromTurn)
        if (!Number.isFinite(wantTurn)) {
          throw new Error('要么给 path，要么给 fromTurn（会自动找包含该轮次的归档文件）。')
        }
        const ownRows = readArchiveRows(nsDir)
        const ownHit = ownRows.filter((r) => Number(r.fromTurn) <= wantTurn && wantTurn <= Number(r.toTurn)).pop()
        if (ownHit) {
          relPath = resolveArchivePath(cwd, cfg.rootDirName, nsDir, ownHit.file)
        } else {
          let sourceHit = null
          for (const entry of ownForkChain) {
            const hit = entry.rows.filter((r) => Number(r.fromTurn) <= wantTurn && wantTurn <= Number(r.toTurn)).pop()
            if (hit) { sourceHit = { entry, hit }; break }
          }
          if (!sourceHit) throw new Error(`索引里没有覆盖 turn ${wantTurn} 的归档。`)
          baseDir = path.join(cwd, cfg.rootDirName, sourceHit.entry.folder)
          linkedRead = true
          if (!fs.existsSync(baseDir)) {
            throw new Error(`分支归档源目录不可读或不存在：${sourceHit.entry.folder}。源归档索引仍保留，但原文件读不到；先问用户是权限、移动还是删除，不要自动补归档。`)
          }
          relPath = resolveArchivePath(cwd, cfg.rootDirName, baseDir, sourceHit.hit.file)
        }
      }
      const abs = path.isAbsolute(relPath) ? relPath : resolveArchivePath(cwd, cfg.rootDirName, baseDir, relPath)
      const inside = path.relative(root, abs)
      if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) {
        throw new Error(`只能读 ${cfg.rootDirName}/ 下的文件。`)
      }
      // 只允许读本命名空间（或 legacy 根下本命名空间的归档），且不暴露元数据文件。
      const normRel = String(relPath).replace(/\\/g, '/')
      const isLegacy = normRel.startsWith(cfg.rootDirName + '/')
      const inNs = path.relative(baseDir, abs)
      if (linkedRead) {
        if (inNs === '' || inNs.startsWith('..') || path.isAbsolute(inNs)) {
          throw new Error('分支归档源文件不在源目录下。')
        }
      } else if (isLegacy) {
        // legacy 前缀路径必须落在本会话命名空间内，否则等于绕过隔离直读别人原文。
        const afterRoot = normRel.slice(cfg.rootDirName.length + 1)
        const firstSeg = afterRoot.split('/')[0]
        if (firstSeg !== picked.folder) {
          throw new Error(`只能读本会话命名空间（${picked.folder}）下的文件；跨会话请用 namespace 参数走工具接口。`)
        }
      } else if (inNs === '' || inNs.startsWith('..') || path.isAbsolute(inNs)) {
        throw new Error('只能读本会话命名空间下的归档文件。')
      }
      if (/^(\.namespaces\.json|\.state\.json|config\.json|index\.jsonl|\.pending-index\.jsonl)$/.test(path.basename(abs))) {
        throw new Error('元数据文件不可读，请用 palace_config / palace_summary。')
      }
      if (!fs.existsSync(abs)) throw new Error('文件不存在：' + relPath)
      const size = fs.statSync(abs).size
      const reqMax = Number(args.maxChars)
      const cap = Math.min(Math.max(Number.isFinite(reqMax) && reqMax > 0 ? reqMax : 60000, 500), 60000)
      const capNote = Number.isFinite(reqMax) && reqMax > 60000 ? `（maxChars 上限 60000，已按上限读取；请求 ${reqMax}）` : ''
      const text = fs.readFileSync(abs, 'utf8')

      let body = text
      let note = ''
      const hasRange = Number.isFinite(args.fromTurn) || Number.isFinite(args.toTurn)
      if (hasRange) {
        const from = Number.isFinite(args.fromTurn) ? Number(args.fromTurn) : 0
        const to = Number.isFinite(args.toTurn) ? Number(args.toTurn) : Number.MAX_SAFE_INTEGER
        const sliced = sliceTurns(text.split('\n'), from, to)
        if (sliced === null) throw new Error('这个文件里没有轮次标题，改用 maxChars 读开头。')
        if (!sliced) throw new Error(`文件里没有 turn ${from}–${to}。`)
        body = sliced
        note = `（只返回 turn ${from === 0 ? '最早' : from}–${to === Number.MAX_SAFE_INTEGER ? '最新' : to} 的原文）`
      }
      const rawOff = Number(args.offset)
      const off = Math.max(0, Number.isFinite(rawOff) ? rawOff : 0)
      const offNote = Number.isFinite(rawOff) && rawOff < 0 ? `（offset 为负，已按 0 处理）` : ''
      if (off > 0 && off >= body.length) throw new Error(`offset ${off} 超出范围（共 ${body.length} 字符）。`)
      const end = Math.min(off + cap, body.length)
      const piece = body.slice(off, end)
      if (capNote) note += capNote
      if (offNote) note += offNote
      if (off > 0 || end < body.length) {
        note += `（返回第 ${off}–${end} 字符 / 共 ${body.length}；${end < body.length ? `用 offset=${end} 继续` : '已到结尾'}）`
      }
      // 回链：只从“本次返回的轮次”里提取，避免把整份归档文件里的无关轮次/文件名算进来。
      // 没有指定范围时明确标成“文件级”，不冒充本轮引用。
      let links = ''
      try {
        // 只从“用户/助手正文”里提取回链：工具返回、思考、skill 正文里出现的文件名不算对话引用（FIX-6）。
        const convOnly = (src) => {
          const out = []
          let keep = false
          for (const line of String(src).split('\n')) {
            if (line.startsWith('### ')) {
              keep = line.startsWith('### 用户') || line.startsWith('### 助手（assistant）')
              continue
            }
            if (keep) out.push(line)
          }
          return out.join('\n')
        }
        const linkSource = hasRange ? convOnly(body) : ''
        const turnSet = new Set()
        for (const m of linkSource.matchAll(/\bturn\s+(\d{1,6})\b/gi)) turnSet.add(Number(m[1]))
        const files = new Set()
        for (const m of linkSource.matchAll(/[A-Za-z0-9_.\-\u4e00-\u9fa5]+\.(?:md|js|cjs|mjs|ts|json|ps1|cmd|txt|zip|tgz|png|jpg)\b/gi)) files.add(m[0])
        const tools = new Set()
        for (const m of linkSource.matchAll(/\b(?:palace_archive|palace_search|palace_read|palace_summary|palace_turns|palace_config)\b/g)) tools.add(m[0])
        const ownTurns = new Set()
        if (hasRange) {
          const from = Number.isFinite(args.fromTurn) ? Number(args.fromTurn) : 0
          const to = Number.isFinite(args.toTurn) ? Number(args.toTurn) : Number.MAX_SAFE_INTEGER
          for (let t = from; t <= Math.min(to, from + 200); t++) ownTurns.add(t)
        }
        const otherTurns = [...turnSet].filter((t) => !ownTurns.has(t)).sort((a, b) => a - b).slice(0, 10)
        const parts = []
        if (otherTurns.length) parts.push(`turn ${otherTurns.join(', ')}`)
        if (files.size) parts.push(`文件 ${[...files].slice(0, 5).join(', ')}`)
        if (tools.size) parts.push(`工具 ${[...tools].slice(0, 5).join(', ')}`)
        if (parts.length) {
          links = hasRange
            ? `\n\n回链（仅限本次读取的轮次）：${parts.join(' · ')}（自动提取，仅供参考）`
            : `\n\n回链（文件级，非本轮引用；要本轮级别请传 fromTurn/toTurn）：${parts.join(' · ')}（自动提取，仅供参考）`
        }
      } catch { /* 提取失败不影响读取 */ }
      const out = note ? `${note}\n\n${piece}` : piece
      const resultText = links && off === 0 ? out + links : out
      try {
        const month = (String(relPath).match(/(\d{4}-\d{2})/) || [])[1]
        const cat = String(relPath).split('/').slice(-2, -1)[0] || ''
        const from = Number(args.fromTurn)
        const to = Number(args.toTurn)
        const turns = Number.isFinite(from) && Number.isFinite(to) ? Math.max(1, to - from + 1) : 1
        recordPalaceQuery(sid, { months: month ? [month] : [], categories: cat ? [cat] : [], files: [relPath], turns, tokens: estimateTokens(resultText) })
      } catch { /* 统计失败不影响读取 */ }
      return resultText
    },
  })
}

/** 工作区级配置工具：让会话模型能查/改本工作区的阈值，不需要界面。 */
function registerConfigTool(ctx, read) {
  return registerGatedTool(ctx, read, {
    name: 'palace_config',
    description:
      '查看或修改当前会话的记忆回廊配置（<会话>/config.json）；get 会同时带出只读的 workspaceDefaults。'
      + 'set 只写会话层，不影响全局和其他工作区。'
      + '可改项：enabled、triggerPressure、retainBytes、maxFileBytes、checkEveryTurns、minBatchTurns、selfNameSlug、includeReasoning、compactAfterArchive、injectNotice、summaryFallback、summaryCandidateLimitEnabled、summaryCandidateLimit、summaryCandidateExtra、summaryCandidatePerMonth。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'set'], description: 'get 查看，set 修改。' },
        values: { type: 'object', description: 'set 时的键值对，只接受可改项。' },
      },
      required: ['action'],
    },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => {
      const cwd = String(exec.agent?.session?.header?.cwd ?? '')
      if (!cwd) throw new Error('读不到当前工作区路径。')
      const sid = sessionIdOf(exec.agent)
      const cfg = resolveConfig(read, cwd, sid)
      if (args.action === 'get') {
        const ws = loadWorkspaceConfig(cwd, cfg.rootDirName)
        const sc = loadSessionConfig(cwd, cfg.rootDirName, sid)
        // 只展示正式键 recallBudget*；旧键 recursionMax* 仅保留在读取兼容层，不出现在输出里。
        const strip = (o) => {
          if (!o || typeof o !== 'object') return o
          const { recursionMaxDepth, recursionMaxWidth, triviaEntityKey, ...rest } = o
          return { ...rest, triviaEntityKeySet: Boolean(triviaEntityKey) }
        }
        return JSON.stringify({ effective: strip(cfg), workspaceDefaults: strip(ws), sessionConfig: strip(sc) }, null, 2)
      }
      const input = args.values ?? {}
      const clean = {}
      for (const [k, v] of Object.entries(input)) {
        if (k === 'triviaEntityKey' || k === 'triviaEntityEndpoint' || k === 'triviaEntityModel' || k === 'triviaEntityProvider') {
          throw new Error('实体识别 provider 配置只能由用户在 UI 修改，模型工具不允许改。')
        }
        if (!OVERRIDABLE.includes(k)) throw new Error(`不允许修改的键：${k}`)
        if (k === 'enabled' || k === 'includeReasoning' || k === 'compactAfterArchive' || k === 'injectNotice' || k === 'triviaEnabled' || k === 'triviaMentionHint' || k === 'triviaAutoRecall' || k === 'triviaAutoCapture' || k === 'triviaCandidateReview' || k === 'triviaAutoReview' || k === 'tagGraphEnabled' || k === 'groupByTurn' || k === 'summaryCandidateLimitEnabled') {
          clean[k] = Boolean(v)
        } else if (k === 'contextWindowTokens') {
          throw new Error(k + ' 由插件固定/自动探测，不允许手动修改。')
        } else if (k === 'searchTurnLimit') {
          const n = Number(v)
          if (!Number.isInteger(n) || n < 1 || n > 30) throw new Error('searchTurnLimit 必须是 1–30 的整数')
          clean[k] = n
        } else if (k === 'summaryFallback') {
          const allowed = ['own-only', 'own-then-family', 'own-then-family-ask', 'full-search', 'ask-user']
          const s = String(v)
          if (!allowed.includes(s)) throw new Error('summaryFallback 必须是 own-only / own-then-family / own-then-family-ask / full-search / ask-user')
          clean[k] = s
        } else if (k === 'triviaMaxPerTurn' || k === 'triviaMaxPerDay') {
          const n = Number(v)
          const max = k === 'triviaMaxPerTurn' ? 10 : 200
          if (!Number.isInteger(n) || n < 0 || n > max) throw new Error(`${k} 必须是 0–${max} 的整数`)
          clean[k] = n
        } else if (k === 'triviaInterest') {
          const n = Number(v)
          if (!Number.isInteger(n) || n < 1 || n > 10) throw new Error('triviaInterest 必须是 1–10 的整数')
          clean[k] = n
        } else if (k === 'triviaEntityProvider') {
          if (!['off', 'remote'].includes(String(v))) throw new Error('triviaEntityProvider 必须是 off / remote')
          clean[k] = String(v)
        } else if (k === 'triviaEntityEndpoint' || k === 'triviaEntityModel') {
        clean[k] = clipCodePoints(v || '', 2000)
        } else if (k === 'triviaEntityKey') {
        clean[k] = clipCodePoints(v || '', 4096)
        } else if (k === 'recallStrength') {          const allowed = ['off', 'low', 'medium', 'high', 'forced']
          const s = String(v)
          if (!allowed.includes(s)) throw new Error('recallStrength 必须是 off / low / medium / high / forced')
          clean[k] = s
        } else if (k === 'recursionMaxDepth' || k === 'recursionMaxWidth' || k === 'recallBudgetRounds' || k === 'recallBudgetKeywords') {
          const n = Number(v)
          if (!Number.isInteger(n) || n < 1 || n > 5) throw new Error(`${k} 必须是 1–5 的整数`)
          clean[k] = n
        } else if (k === 'retainFraction') {
          const n = Number(v)
          if (!(n >= 0.02 && n <= 0.5)) throw new Error('retainFraction 必须在 0.02–0.5')
          clean[k] = n
        } else if (k === 'batchByteFraction') {
          const n = Number(v)
          if (!(n >= 0.05 && n <= 1)) throw new Error('batchByteFraction 必须在 0.05–1')
          clean[k] = n
        } else if (k === 'triggerPressure') {
          const n = Number(v); if (!(n >= 0.2 && n <= 0.95)) throw new Error('triggerPressure 必须在 0.2–0.95')
          clean[k] = n
        } else if (k === 'summaryCandidateExtra') {
          const n = Number(v)
          if (!Number.isInteger(n) || n < 0 || n > 18) throw new Error('summaryCandidateExtra 必须是 0–18 的整数')
          clean[k] = n
        } else if (k === 'summaryCandidatePerMonth') {
          const n = Number(v)
          if (!Number.isInteger(n) || n < 1 || n > 6) throw new Error('summaryCandidatePerMonth 必须是 1–6 的整数')
          clean[k] = n
        } else if (k === 'summaryCandidateLimit') {
          const n = Number(v)
          if (!Number.isInteger(n) || n < 1 || n > 100) throw new Error('summaryCandidateLimit 必须是 1–100 的整数')
          clean[k] = n
        } else if (k === 'archiveTailTurns') {
          const n = Number(v)
          if (!Number.isInteger(n) || n < 0 || n > 100) throw new Error('archiveTailTurns 必须是 0–100 的整数')
          clean[k] = n
        } else if (['contextWindowTokens', 'retainBytes', 'maxFileBytes', 'checkEveryTurns', 'minBatchTurns'].includes(k)) {
          const n = Number(v); if (!Number.isFinite(n) || n < 0) throw new Error(`${k} 必须是非负数字`)
          clean[k] = Math.floor(n)
        } else if (k === 'coreInjection') {
          const s = String(v)
          if (!['off', 'on', 'test', 'inherit'].includes(s)) throw new Error('coreInjection 必须是 off / on / test / inherit')
          clean[k] = s
        } else if (k === 'coreInjectionBudget') {
          const n = Number(v)
          if (!(n >= 1000 && n <= 20000)) throw new Error('coreInjectionBudget 必须在 1000–20000')
          clean[k] = Math.floor(n)
        } else if (k === 'cacheVerifyEvery') {
          const n = Number(v)
          if (!Number.isInteger(n) || n < 10 || n > 100) throw new Error('cacheVerifyEvery 必须是 10–100 的整数')
          clean[k] = n
        } else if (k === 'selfNameSlug') {
          const s = String(v); if (!/^[a-z][a-z0-9-]{1,63}$/.test(s)) throw new Error('selfNameSlug 必须是英文小写 slug')
          clean[k] = s
        }
      }
      if (Object.keys(clean).length === 0) throw new Error('没有可写入的字段。')
      // 写会话层（<会话>/config.json），与 /palace on|off 一致；会话层优先级最高。
      const file = path.join(cfg.dir, 'config.json')
      const prev = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
      const next = { ...prev, ...clean }
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8')
      fs.renameSync(tmp, file)
      return `已更新本会话配置：${JSON.stringify(clean)}\n文件：${path.relative(cwd, file).replace(/\\/g, '/')}`
    },
  })
}

/** 工作区开关命令：/palace [status|on|off]。给人用的入口，不需要界面。 */
function registerPalaceCommand(ctx, read) {
  if (!ctx?.commands || typeof ctx.commands.register !== 'function') return null
  return ctx.commands.register({
    name: 'palace',
    description: '记忆回廊：查看状态、开启/关闭当前工作区的归档',
    input: { hint: '[status|on|off]' },
    handler: async ({ agent, rawInput }) => {
      const cwd = String(agent?.session?.header?.cwd ?? '')
      if (!cwd) return { kind: 'error', text: '读不到当前工作区路径。' }
      const sid = sessionIdOf(agent)
      const cfg = resolveConfig(read, cwd, sid)
      const file = path.join(cfg.dir, 'config.json')
      const arg = String(rawInput ?? '').trim().toLowerCase() || 'status'

      if (arg === 'status') {
        const ws = loadWorkspaceConfig(cwd, cfg.rootDirName)
        const stats = await turnStats(sid, cwd, cfg)
        return {
          kind: 'success',
          text: [
            `工作区：${cwd}`,
            `记忆命名：${cfg.name || '(未命名，暂不归档)'}`,
            `文件夹：${cfg.rootDirName}/${cfg.folder}`,
            `本会话开关：${cfg.sessionEnabled ? '开' : '关'}`,
            `全局总闸：${read('enabled') === false ? '关' : '开'}（原始配置）`,
            `当前生效：${cfg.enabled && cfg.sessionEnabled && cfg.name ? '是' : '否'}`,
            `触发阈值：${(cfg.triggerPressure * 100).toFixed(0)}%（估算窗口 ${cfg.contextWindowTokens} tokens）`,
            `无需归档的近期文本量：${Math.round((cfg.contextWindowTokens || 0) * (cfg.retainFraction || 0)).toLocaleString()} tokens（窗口 × ${Math.round((cfg.retainFraction || 0) * 100)}%）`,
            `单文件上限：${(cfg.maxFileBytes / 1000000).toFixed(1)} MB（超出按轮分卷）`,
            `自动提示 steer：${cfg.enableSteer ? '开' : '关'}`,
            stats
              ? `轮次：总 ${stats.totalTurns} · 已归档 ${stats.archivedTurns} · 待归档 ${stats.pendingTurns} · 水位 ${stats.watermark}`
              : '轮次：读不到会话日志',
            (() => {
              const idx = path.join(cfg.dir, 'index.jsonl')
              if (!fs.existsSync(idx)) return '归档总量：0 份'
              let c = 0
              let b = 0
              for (const line of stripBom(fs.readFileSync(idx, 'utf8')).split('\n')) {
                if (!line.trim()) continue
                try { const r = JSON.parse(line); c += 1; b += Number(r.bytes) || 0 } catch { /* ignore */ }
              }
              return `归档总量：${c} 份 · ${(b / 1024 / 1024).toFixed(2)} MB`
            })(),
            (() => {
              const st = readState(cwd, cfg.rootDirName, sid)
              const s = st[sid] ?? {}
              return `本会话：上次检查 turn ${s.lastCheckTurn ?? '-'}，上次归档 ${s.lastArchiveRange ?? '-'}（${s.lastArchiveAt ?? '-'}）`
            })(),
            (() => {
              // 对账：状态区间 vs 索引真实覆盖，把“区间说有、索引没有”的轮次揪出来。
              const st = readState(cwd, cfg.rootDirName, sid)
              const s = st[sid] ?? {}
              const ranges = Array.isArray(s.archivedRanges) ? s.archivedRanges : []
              if (ranges.length === 0) return '对账：无归档区间'
              const idx = path.join(cfg.dir, 'index.jsonl')
              if (!fs.existsSync(idx)) return `对账：状态有 ${ranges.length} 段区间，但索引不存在`
              const cov = new Set()
              for (const line of stripBom(fs.readFileSync(idx, 'utf8')).split('\n')) {
                if (!line.trim()) continue
                let r
                try { r = JSON.parse(line) } catch { continue }
                if (Array.isArray(r.turns) && r.turns.length > 0) for (const t of r.turns) cov.add(Number(t))
                else for (let t = Number(r.fromTurn); t <= Number(r.toTurn); t++) cov.add(t)
              }
              const missing = []
              for (const [a, b] of ranges) for (let t = a; t <= b; t++) if (!cov.has(t)) missing.push(t)
              if (missing.length === 0) return '对账：状态区间与索引一致'
              return `对账：状态里有 ${missing.length} 轮没进索引（${missing.slice(0, 10).join(', ')}${missing.length > 10 ? ' …' : ''}），可对这些轮次补归档`
            })(),
            `工作区覆盖：${JSON.stringify(ws)}`,
            `配置文件：${path.relative(cwd, file).replace(/\\/g, '/')}`,
          ].join('\n'),
        }
      }

      if (arg === 'on' || arg === 'off') {
        let prev = {}
        try { prev = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { prev = {} }
        prev.enabled = arg === 'on'
        delete prev.retainTurns // 废弃键，写配置时顺手清掉
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, JSON.stringify(prev, null, 2), 'utf8')
        return {
          kind: 'success',
          text: arg === 'on'
            ? `记忆回廊已对本会话开启。文件夹：${cfg.rootDirName}/` + (cfg.name ? '' : '（未命名，命名并保存后才开始归档）')
            : '记忆回廊已对本会话关闭。已有归档不会被删除。',
        }
      }

      return { kind: 'error', text: '用法：/palace [status|on|off]' }
    },
  })
}

export function apply(ctx, config) {
  pluginCtx = ctx
  try {
    ctx.inject(['agentPresets'], (scope) => {
      agentPresetsRegistry = scope.agentPresets || scope.get?.('agentPresets') || agentPresetsRegistry
    })
  } catch { /* 旧宿主没有 agentPresets 时用事件/日志回退 */ }
const read = makeReader(config)
  pluginRead = read
  // 页签里的「手动归档」按钮复用工具执行器，避免两套归档逻辑。
  let archiveExecute = null
  // 注册失败只记日志，绝不把异常抛给插件树（一次空包曾把 workspaceController 整个带崩）。
  for (const register of [registerArchiveTool, registerTurnsTool, registerSearchTool, registerSummaryTool, registerReadTool, registerConfigTool, registerCoreTools, registerDocTools]) {
    try {
      const def = register(ctx, read)
      if (def && def.name === 'palace_archive' && typeof def.execute === 'function') archiveExecute = def.execute
    } catch (err) {
      safeLog(ctx, 'tool registration failed: ' + (err?.message ?? String(err)))
    }
  }
  try {
    for (const agent of ctx.agents?.list?.() ?? []) refreshAgentToolRestriction(agent).catch(() => {})
  } catch { /* 旧宿主没有 agents.list 时跳过 */ }
  try {
    ctx.on('agent/created', ({ agent }) => {
      refreshAgentToolRestriction(agent).catch(() => {})
    })
  } catch { /* 旧宿主没有 agent/created 时跳过 */ }
  try {
    registerPalaceCommand(ctx, read)
  } catch (err) {
    safeLog(ctx, 'command registration failed: ' + (err?.message ?? String(err)))
  }
  // 常驻提示：让「查长期记忆」成为默认动作，而不是碰巧想起。
  try {
  const guidance = '【记忆宫殿】长期记忆在工作区 memory-palace/<记忆名>/。旧对话：palace_summary→palace_read（摘要给出 turn/月/类别时优先按它读原文）；摘要不够定位再 palace_search；项目档案：memory_doc_search→memory_doc_read；热记忆：memory_core_*。用户提到“上次/之前/有一次/记得吗/想一下”等旧事线索时，先 palace_summary；摘要命中就给 turn/月/类别用 palace_read 读，摘要不够定位再 palace_search，不要凭印象编造。持久偏好/纠正/身份设定/项目事实可直接 memory_core_write 到 identity / user 板块 / memories；rules 的 important 级可直接写/改，mind-seal 只能 memory_core_candidate，用户确认后才写；测试、临时进度、推测、重复内容不要写。非命令式内容由模型按语义判断是否写入对应板块，不询问用户；规则只提候选。板块判断：先看主语再选板块——描述助手自己（我/我的角色/我的定位/我的能力/我的名字）→identity；描述用户本人（用户/他/她/对方）→user 板块；硬约束/纪律/流程/安全→rules；事件/关系/事故/决策→memories；项目/环境事实→项目档案；项目热记忆按内容选 section（角色自设→identity、偏好→user 板块、硬约束→rules、事件/决策→memories），必须带 projectLabel，不要写全局。不要按单个词或称呼猜板块，要看句子在说谁。工具会返回结构化结果/警告，只读需要的正文，不要整篇塞上下文；不要修改 memory-palace 下的文件。归档只在系统提示时执行。'
    ctx.inject(['systemPrompt'], (prompted) => {
      prompted.get('systemPrompt').section({
        name: 'memory-palace-recall',
        order: 160,
        text: (assembleCtx) => (read('enabled') === false || isChatModeAgent(assembleCtx?.agent) ? '' : guidance),
      })
      // 静默前置注入：请求组装前把头部/压缩摘要放进上下文（不走 steer、不产生二次回答）。
      prompted.get('systemPrompt').context({
        name: 'memory-palace-recall-context',
        order: 900,
        interpolate: false,
        // required：宿主抑制“可选”运行时上下文时也会保留；不标记可能被过滤，
        // 表现为 provider 被调用过、但模型上下文里看不到。
        required: true,
        text: (assembleCtx) => (isChatModeAgent(assembleCtx?.agent) ? '' : recallContextText(read, assembleCtx)),
      })
      // 正常家族身份：不依赖 coreInjection，避免分身误以为自己是独立会话。
      prompted.get('systemPrompt').section({
        name: 'memory-palace-family-identity',
        order: 899,
        text: (assembleCtx) => {
          try {
            const agent = assembleCtx?.agent
            const cwd = String(agent?.session?.header?.cwd ?? '')
            const sid = sessionIdOf(agent)
            if (!cwd || !sid || isSubagentSession(agent)) return ''
            const cfg = resolveConfig(read, cwd, sid)
            if (!cfg.enabled || !cfg.sessionEnabled) return ''
            const st = familyStatus(cwd, sid)
            const family = st?.membership?.family
            if (!family) return ''
            const familyName = family.displayName || family.rootFolder || family.familyId
            if (st.membership.role === 'root') {
              return `【家族】你属于「${familyName}」，当前角色是本体；家族同一灵魂，母核由你维护。`
            }
            return `【家族】你属于「${familyName}」，当前角色是分身，不是本体；同一灵魂，母核只读；自己的项目热记忆可写，存自己的命名空间。`
          } catch {
            return ''
          }
        },
      })
      // 家族重建待决：独立于 coreInjection，核心注入关闭时也必须让模型主动问。
      prompted.get('systemPrompt').section({
        name: 'memory-palace-family-pending',
        order: 898,
        text: (assembleCtx) => {
          try {
            const agent = assembleCtx?.agent
            const cwd = String(agent?.session?.header?.cwd ?? '')
            const sid = sessionIdOf(agent)
            if (!cwd || !sid || isSubagentSession(agent) || isChatModeAgent(agent)) return ''
            const cfg = resolveConfig(read, cwd, sid)
            if (!cfg.enabled || !cfg.sessionEnabled) return ''
            const fam = familyStatus(cwd, sid)
            const family = fam?.membership?.family
            if (!family?.rebuildPending) return ''
            const sources = familyRebuildSources(cwd, family).map((s) => s.folder)
            return '【记忆宫殿 · 家族重建】旧根热记忆缺失。请先用 ask_user_question 询问用户是否重建；用户同意后调用 memory_family_decide(decision:"yes")，不同意调用 decision:"no"，不要自行编造热记忆。'
              + `只允许读取本族根链与成员归档：${sources.join('、') || '（无）'}；不要读其他会话命名空间、成员的 _core.bak，也不要读 .trash 或已删除条目。`
          } catch {
            return ''
          }
        },
      })
      // 本地热记忆：用 section 而不是可缓存的 context provider，项目档案状态变化后每轮重新求值。
      prompted.get('systemPrompt').section({
        name: 'memory-palace-core-live',
        order: 899,
        text: (assembleCtx) => {
          try {
            const agent = assembleCtx?.agent
            const cwd = String(agent?.session?.header?.cwd ?? '')
            const sid = sessionIdOf(agent)
            if (!cwd || !sid || isSubagentSession(agent) || isChatModeAgent(agent)) return ''
            const cfg = resolveConfig(read, cwd, sid)
            if (!cfg.enabled || !cfg.sessionEnabled) return ''
            const text = coreInjectionText(cwd, cfg, { consume: true, sid, mode: 'prompt' })
            if (text) lastInjectedTurn.add(sid)
            return text
          } catch (err) {
            recordEvent('core-context-error', String(err?.message ?? err))
            return ''
          }
        },
      })
      prompted.get('systemPrompt').section({
        name: 'memory-palace-project-index',
        order: 898,
        text: (assembleCtx) => {
          try {
            const agent = assembleCtx?.agent
            const cwd = String(agent?.session?.header?.cwd ?? '')
            const sid = sessionIdOf(agent)
            if (!cwd || !sid || isSubagentSession(agent) || isChatModeAgent(agent)) return ''
            const cfg = resolveConfig(read, cwd, sid)
            return projectDocsInjectionText(cwd, cfg)
          } catch {
            return ''
          }
        },
      })
    })
  } catch (err) {
    safeLog(ctx, 'guidance registration failed: ' + (err?.message ?? String(err)))
  }
  // 会话页签的数据接口（客户端半通过 fetch 调它）。
  // 只挂 exact：DSH 的 prefix 路由匹配规则与预期不同，实测 exact 稳定。
  try {
    let web = ctx.webServer
    if (!web && typeof ctx.get === 'function') { try { web = ctx.get('webServer') } catch { /* ignore */ } }
    if (web && typeof web.register === 'function') {
      const handler = createMemoryPalaceRoute({
          ctx, read, resolveConfig, readState, writeState, effectiveWindow, turnStats, verifyCaches: verifyTurnCaches, migrationWarnings: coreMigrationWarnings, peekSessionCwd, isChatModeSession, refreshToolRestriction: (agent) => refreshAgentToolRestriction(agent),
        ns: { sanitizeName, loadNsMap, saveNsMap, nsFor },
        confirmToken: CORE_CONFIRM_TOKEN,
        summaryCandidateFloor: (cwd, cfg, sid) => summaryCandidateFloorFor(cwd, cfg, sid),
        coreDebug: (cwd, cfg) => coreDebugInfo(cwd, cfg),
  coreInjectPreview: (cwd, cfg, sid) => coreInjectionText(cwd, cfg, { sid, consume: false }),
        coreList: (cwd, cfg, section) => {
          const r = readCoreEntries(cwd, cfg, section)
          return r && r.ok ? { ...r, allTokens: coreAllTokens(cwd, cfg) } : r
        },
        coreWrite: async (cwd, cfg, input, writeSid) => {
          const r = await withSessionWriteLock(writeSid, () => writeCoreEntry(cwd, cfg, input))
          if (r.ok) {
            recordPalaceWrite(writeSid, {
              id: r.meta.id,
              section: r.meta.board,
              content: input.content,
              action: input.migration ? 'migration' : (r.meta.rev > 1 ? 'update' : 'create'),
            })
          }
          return r
        },
        coreRemove: (cwd, cfg, id, board, allowRules, removeSid) => {
          const r = removeCoreEntry(cwd, cfg, id, { allowRules, board })
          if (r.ok) recordPalaceWrite(removeSid, { id, section: board || r.board, content: '', action: 'delete' })
          return r
        },
        coreMove: (cwd, cfg, id, from, to, allowRules, moveSid) => {
          const r = moveCoreEntry(cwd, cfg, id, from, to, { allowRules })
          if (r.ok) recordPalaceWrite(moveSid, { id, section: to, content: '', action: 'move' })
          return r
        },
        corePending: (cwd, cfg, id, board) => markCorePending(cwd, cfg, id, board),
        coreInjectState: (cwd, cfg, sid) => coreInjectState(cwd, cfg, sid),
        coreCandidates: (cwd, cfg, sid) => ({ ok: true, items: coreCandidateList(cwd, cfg, sid) }),
        projectsList: (cwd, cfg) => ({ ok: true, items: listProjectLabels(cwd, cfg) }),
        projectSet: (cwd, cfg, label, enabled) => setProjectEnabled(cwd, cfg, label, enabled),
        coreCandidateAccept: (cwd, cfg, sid, id) => coreCandidateAccept(cwd, cfg, sid, id),
        coreCandidateDismiss: (cwd, cfg, sid, id) => coreCandidateRemove(cwd, cfg, sid, id),
        ensureFork: (agent) => ensureForkCompat(agent?.session, read),
        ensureForkBySid: (cwd, sid) => ensureForkBySid(cwd, sid, read),
        docsList: (cwd, cfg, opts = {}) => {
          const own = listDocs(cwd, cfg.name, opts || {})
          if (!own.ok) return own
          const items = (own.items || []).map((d) => ({
            ...d,
            readOnly: false,
            canEdit: true,
            canArchive: true,
            canShare: familyShareSupported(cfg),
          }))
          const shared = opts.scope === 'own' ? [] : familySharedDocs(cwd, cfg)
          const all = [...items, ...shared]
          return { ...own, items: all, total: all.length, familyRole: cfg.familyRole || 'independent', familyShareSupported: familyShareSupported(cfg) }
        },
        docsSearch: (cwd, cfg, query, opts = {}) => {
          const own = searchDocs(cwd, cfg.name, query, opts || {})
          if (!own.ok) return own
          const items = (own.items || []).map((d) => ({ ...d, readOnly: false, canEdit: true, canArchive: true, canShare: familyShareSupported(cfg) }))
          if (opts.scope !== 'own') {
            const seenOwners = new Set()
            for (const sharedDoc of familySharedDocs(cwd, cfg)) {
              if (seenOwners.has(sharedDoc.ownerName)) continue
              seenOwners.add(sharedDoc.ownerName)
              const r = searchDocs(cwd, sharedDoc.ownerName, query, opts || {})
              for (const d of r.items || []) {
                if (d.familyShared !== true || d.archived === true) continue
                if (sharedDoc.ownerSessionId && d.ownerSessionId !== sharedDoc.ownerSessionId) continue
                items.push({ ...d, ownerName: sharedDoc.ownerName, readOnly: true, canEdit: false, canArchive: false, canShare: false })
              }
            }
          }
    const total = opts.scope && opts.scope !== 'own' ? items.length : (Number(own.total) || items.length)
    return { ...own, items, total, familyRole: cfg.familyRole || 'independent', familyShareSupported: familyShareSupported(cfg) }
        },
        docsRead: (cwd, cfg, id, opts = {}) => {
          let r = readDoc(cwd, cfg.name, id)
          if (!r.ok && opts.sid) {
            const shared = readFamilySharedDoc(cwd, cfg, id)
            if (shared) r = shared
          }
          if (!r.ok) return r
          const full = String(r.body || '')
          const total = full.length
          const maxChars = Math.min(Math.max(Number(opts.maxChars) || 20000, 1000), 50000)
          const offset = Math.min(Math.max(Number(opts.offset) || 0, 0), total)
          const body = full.slice(offset, offset + maxChars)
          const nextOffset = offset + body.length < total ? offset + body.length : null
          const readOnly = r.readOnly === true
          const canEdit = !readOnly
          const canArchive = !readOnly
          const canShare = !readOnly && familyShareSupported(cfg)
          return {
            ...r,
            doc: r.doc ? {
              ...r.doc,
              readOnly,
              canEdit,
              canArchive,
              canShare,
              ownerName: r.ownerName || r.doc.ownerName || '',
              chars: Number.isInteger(r.doc.chars) ? r.doc.chars : full.trim().length,
            } : r.doc,
            body,
            totalChars: total,
            offset,
            nextOffset,
            readOnly,
            canEdit,
            canArchive,
            canShare,
          }
        },
        docsCreate: async (cwd, cfg, sid, input) => withSessionWriteLock(sid, () => {
          const r = createDoc(cwd, cfg.name, sid, input || {})
          if (r.ok && r.doc?.projectLabel && r.doc.enabled !== false && r.doc.archived !== true) restoreProjectOrphan(cwd, cfg, r.doc.projectLabel)
          return r
        }),
        docsReminderList: (cwd, cfg) => ({ ok: true, reminders: loadReminders(cfg.dir) }),
        docsReminderSave: async (cwd, cfg, sid, input) => withSessionWriteLock(`ns:${cfg.dir}`, () => {
          const list = loadReminders(cfg.dir)
          const id = String(input?.id || '')
          const existing = id ? list.find((r) => r.id === id) : null
          if (id && !existing) return { ok: false, error: '提醒不存在', code: 'not-found' }
          const v = validateReminder({ ...input, id: existing?.id }, list)
          if (!v.ok) return v
          const doc = readDoc(cwd, cfg.name, v.docId)
          if (!doc.ok) return doc
          if (doc.doc?.ownerSessionId && doc.doc.ownerSessionId !== sid) {
            return { ok: false, error: '无权限：只能管理自己档案的提醒', code: 'forbidden' }
          }
          const at = new Date()
          const { ok: _ok, ...vv } = v
          const trigChanged = !existing || JSON.stringify(existing.trigger) !== JSON.stringify(v.trigger)
          const repeat = existing
            ? (input.repeat !== undefined ? input.repeat === true : existing.repeat !== false)
            : input.repeat === true
          const base = existing
            ? { ...existing, ...vv, repeat, updatedAt: at.toISOString() }
            : { id: newReminderId(), ...vv, ownerSid: sid, repeat, enabled: input?.enabled !== false, createdAt: at.toISOString(), updatedAt: at.toISOString() }
          if (trigChanged) {
            if (v.trigger.type === 'time') base.nextAt = nextOccurrence(v.trigger, at).toISOString()
            else delete base.nextAt
            if (v.trigger.type === 'turns' && !existing) base.anchorTurn = Number(lastTurnBySid.get(sid)) || 0
            if (v.trigger.type === 'pressure') base.pressureAbove = false
          }
          const next = base
          const out = existing ? list.map((r) => (r.id === existing.id ? next : r)) : [...list, next]
          saveReminders(cfg.dir, out)
          return { ok: true, reminder: next, reminders: out }
        }),
        docsReminderDelete: async (cwd, cfg, sid, id) => withSessionWriteLock(`ns:${cfg.dir}`, () => {
          const list = loadReminders(cfg.dir)
          const target = list.find((r) => r.id === String(id || ''))
          if (!target) return { ok: false, error: '提醒不存在', code: 'not-found' }
          const doc = readDoc(cwd, cfg.name, target.docId)
          if (target.ownerSid && target.ownerSid !== sid) {
            return { ok: false, error: '无权限：只能管理自己档案的提醒', code: 'forbidden' }
          }
          if (doc.ok && doc.doc?.ownerSessionId && doc.doc.ownerSessionId !== sid) {
            return { ok: false, error: '无权限：只能管理自己档案的提醒', code: 'forbidden' }
          }
          const out = list.filter((r) => r.id !== target.id)
          saveReminders(cfg.dir, out)
          return { ok: true, reminders: out }
        }),
        docsReminderToggle: async (cwd, cfg, sid, id, enabled) => withSessionWriteLock(`ns:${cfg.dir}`, () => {
          const key = String(id || '')
          const list = loadReminders(cfg.dir)
          const target = list.find((r) => r.id === key)
          if (!target) return { ok: false, error: '提醒不存在', code: 'not-found' }
          const doc = readDoc(cwd, cfg.name, target.docId)
          if (target.ownerSid && target.ownerSid !== sid) {
            return { ok: false, error: '无权限：只能管理自己档案的提醒', code: 'forbidden' }
          }
          if (doc.ok && doc.doc?.ownerSessionId && doc.doc.ownerSessionId !== sid) {
            return { ok: false, error: '无权限：只能管理自己档案的提醒', code: 'forbidden' }
          }
          const out = list.map((r) => (r.id === key ? { ...r, enabled: enabled !== false, ...(enabled !== false && r.trigger?.type === 'pressure' ? { pressureAbove: false } : {}), updatedAt: new Date().toISOString() } : r))
          saveReminders(cfg.dir, out)
          return { ok: true, reminders: out }
        }),
        triviaList: (cwd, cfg, opts) => ({ ok: true, ...pageTrivia(cfg, opts) }),
        triviaWrite: async (cwd, cfg, sid, input) => withSessionWriteLock(sid, () => {
          if (!cfg.triviaEnabled) return { ok: false, error: '杂事随记已关闭', code: 'disabled' }
          const r = addTrivia(cfg, { text: input?.text, tags: input?.tags }, { source: 'user' })
          return r.ok ? { ok: true, item: r.item, items: listTrivia(cfg) } : r
        }),
        triviaUpdate: async (cwd, cfg, sid, input) => withSessionWriteLock(sid, () => {
          if (!cfg.triviaEnabled) return { ok: false, error: '杂事随记已关闭', code: 'disabled' }
          const r = supersedeTrivia(cfg, input?.id, { text: input?.text, tags: input?.tags, entities: input?.entities }, { source: 'user' })
          return r.ok ? { ok: true, item: r.item, superseded: r.superseded, items: listTrivia(cfg) } : r
        }),
        triviaRemove: async (cwd, cfg, sid, id) => withSessionWriteLock(sid, () => {
          const r = removeTrivia(cfg, id)
          return r.ok ? { ok: true, items: listTrivia(cfg) } : r
        }),
        triviaKeep: async (cwd, cfg, sid, id) => withSessionWriteLock(sid, () => {
          const r = keepTrivia(cfg, id)
          return r.ok ? { ok: true, item: r.item, items: r.items } : r
        }),
        tagGraphQuery: (cwd, cfg, opts) => {
          if (!cfg.tagGraphEnabled) return { ok: false, error: '关系图谱已关闭', code: 'disabled' }
          const graph = refreshTagGraph(cwd, cfg)
          const res = queryGraphExpanded(graph, opts || {})
          if (opts?.tag && !res.items.length && !res.tags.length) {
            const forced = refreshTagGraph(cwd, cfg, { force: true })
            const retry = queryGraphExpanded(forced, opts || {})
            if (retry.items.length || retry.tags.length) return retry
          }
          if (!cfg.triviaEnabled) res.items = (res.items || []).filter((it) => it.type !== 'trivia')
          if (res.tags.length || res.items.length) return res
          const items = scanTagSources(cwd, cfg, { tag: opts?.tag, keyword: opts?.keyword, limit: opts?.limit || 20 })
          if (!items.length) return res
          recordEvent('zero-hit-rescue', `tag-graph fallback ${opts?.tag || opts?.keyword || ''}`)
          return {
            ...res,
            tags: [{ name: String(opts?.tag || opts?.keyword || ''), rank: 0, count: items.length }],
            items,
            fallback: true,
          }
        },
        docsAttachmentAdd: async (cwd, cfg, sid, id, input) => withSessionWriteLock(sid, () => {
          const r = addDocAttachment(cwd, cfg.name, sid, id, input)
          if (r.ok) {
            const doc = readDoc(cwd, cfg.name, id)
            const title = doc.ok ? String(doc.doc?.title || '') : ''
            recordDocOp(sid, { action: 'attach', name: title, detail: r.attachment?.name || '' })
          }
          return r
        }),
        docsAttachmentAddPath: async (cwd, cfg, sid, id, input) => withSessionWriteLock(sid, () => {
          const r = addDocAttachmentPath(cwd, cfg.name, sid, id, input)
          if (r.ok) {
            const doc = readDoc(cwd, cfg.name, id)
            const title = doc.ok ? String(doc.doc?.title || '') : ''
            recordDocOp(sid, { action: 'attach', name: title, detail: r.attachment?.name || '' })
          }
          return r
        }),
        docsAttachmentRemove: async (cwd, cfg, sid, id, assetId) => withSessionWriteLock(sid, () => {
          const before = readDoc(cwd, cfg.name, id)
          const title = before.ok ? String(before.doc?.title || '') : ''
          const attName = before.ok ? ((before.doc.attachments || []).find((a) => a.id === assetId)?.name || '') : ''
          const r = removeDocAttachment(cwd, cfg.name, sid, id, assetId)
          if (r.ok) recordDocOp(sid, { action: 'detach', name: title, detail: attName })
          return r
        }),
        docsAttachmentPath: (cwd, cfg, id, assetId) => {
          const own = readDocAttachment(cwd, cfg.name, id, assetId)
          if (own.ok) return own
          const shared = readFamilySharedDoc(cwd, cfg, id)
          if (!shared) return own
          return readDocAttachment(cwd, shared.ownerName, id, assetId)
        },
        docsUpdate: async (cwd, cfg, sid, id, input) => {
          if (input?.familyShared === true) {
            if (!familyShareSupported(cfg)) {
              return { ok: false, error: '独立会话不能启用家族共用；成为本体或加入家族后再打开。' }
            }
            const before = (listDocs(cwd, cfg.name, { includeArchived: true, limit: 1000 }).items || []).find((d) => d.id === id)
            const clash = familySharedLabelClash(cwd, cfg, before?.projectLabel, id)
            if (clash) return { ok: false, error: `项目 label「${before.projectLabel}」已被家族成员 ${clash.ownerName} 的共享档案占用，请先关闭那边的家族共用。` }
          }
          return withSessionWriteLock(sid, () => {
            const r = updateDocWithProjectEffects(cwd, cfg, sid, id, input)
            if (r.ok) {
              let action = 'update'
              if (input?.archived === true) action = 'archive'
              else if (input?.archived === false) action = 'unarchive'
              else if (input?.enabled === false) action = 'disable'
              else if (input?.enabled === true) action = 'enable'
              else if (input?.familyShared === true) action = 'share'
              else if (input?.familyShared === false) action = 'unshare'
              recordDocOp(sid, { action, name: r.doc?.title || '', detail: String(input?.body || '') })
            }
            return r
          })
        },
        docsTransfer: async (cwd, cfg, sid, id, targetFolder) => withSessionWriteLock(sid, async () => {
          const folder = String(targetFolder || '').trim()
          if (!folder) return { ok: false, error: '缺少目标会话' }
          const map = loadNsMap(cwd, cfg.rootDirName)
          const targetSid = Object.keys(map).find((key) => map[key] === folder)
          if (!targetSid) return { ok: false, error: `目标会话不存在：${folder}` }
          if (targetSid === sid) return { ok: false, error: '源会话和目标会话相同，不能转移' }
          const targetCfg = resolveConfig(read, cwd, targetSid)
          if (!targetCfg.name) return { ok: false, error: '目标会话未命名' }
          const sourceFamily = familyStatus(cwd, sid)?.membership?.family
          const targetFamily = familyStatus(cwd, targetSid)?.membership?.family
          if (!sourceFamily?.familyId || !targetFamily?.familyId || sourceFamily.familyId !== targetFamily.familyId) {
            return { ok: false, error: '只能转移到同一家族内的会话' }
          }
          const sourceReminders = loadReminders(cfg.dir)
          const targetReminders = loadReminders(targetCfg.dir)
          const movedReminders = sourceReminders.filter((r) => r.docId === id)
          const r = transferDoc(cwd, cfg.name, targetCfg.name, sid, targetSid, id)
          if (!r.ok) return r
          try {
            if (movedReminders.length) {
              saveReminders(cfg.dir, sourceReminders.filter((rem) => rem.docId !== id))
              saveReminders(targetCfg.dir, [...targetReminders, ...movedReminders])
            }
          } catch (err) {
            return { ...r, warning: `文档已转移，但提醒迁移失败：${String(err?.message || err)}` }
          }
          recordDocOp(sid, { action: 'transfer', name: r.id, detail: targetCfg.folder || targetCfg.name })
          return { ...r, reminders: movedReminders.length }
        }),
        docsRemove: async (cwd, cfg, sid, id) => withSessionWriteLock(sid, () => {
          const before = listDocs(cwd, cfg.name, { includeArchived: true, limit: 1000 })
          const doc = (before.items || []).find((d) => d.id === id)
          const r = removeDoc(cwd, cfg.name, sid, id)
          if (r.ok && doc?.projectLabel) syncProjectArchive(cwd, cfg, doc.projectLabel, { orphan: true })
          if (r.ok) recordDocOp(sid, { action: 'delete', name: doc?.title || '' })
          return r
        }),
        familyStatus: async (cwd, sid) => {
          try { pruneMissingMembers(cwd, (id) => Boolean(resolveSessionLog(id))) } catch { /* 清理失败不阻塞状态读取 */ }
          try {
            withFamilyFileLock(cwd, 'repair-root-folder', () => repairFamilyRootFolders(cwd, (id) => nsFor(cwd, 'memory-palace', id).folder))
          } catch { /* 修复失败不阻塞状态读取 */ }
          const st = familyStatus(cwd, sid)
          return { ...st, chatMode: await isChatModeSession(sid) }
        },
        familyRoot: async (cwd, cfg, sid) => {
          if (await isChatModeSession(sid)) return { ok: false, error: '聊天模式不能成为母会话。' }
          return withSessionWriteLock(sid, () => withFamilyFileLock(cwd, sid, () => assignRoot(cwd, { sessionId: sid, folder: cfg.folder, name: cfg.name })))
        },
        familyRestoreRoot: async (cwd, cfg, sid) => withSessionWriteLock(sid, () => {
          const st = familyStatus(cwd, sid)
          const fam = st?.membership?.family
          if (!fam?.familyId) return { ok: false, error: '当前会话不属于可恢复的家族' }
          return restoreAbdicatedRoot(cwd, { familyId: fam.familyId, sessionId: sid })
        }),
        familyJoin: async (cwd, cfg, sid, rootSessionId) => withSessionWriteLock(rootSessionId || sid, () => withFamilyFileLock(cwd, rootSessionId || sid, () => familyJoinWithCore(cwd, cfg, sid, rootSessionId))),
        familyTakeover: async (cwd, cfg, sid, familyId) => {
          if (await isChatModeSession(sid)) return { ok: false, error: '聊天模式不能接管母会话。' }
          return withSessionWriteLock(familyId || sid, () => takeoverFamily(cwd, { familyId, sessionId: sid, folder: cfg.folder, name: cfg.name }))
        },
        familyDetach: async (cwd, cfg, sid, copyMother = false) => withSessionWriteLock(cfg.familyId || sid, () => withFamilyFileLock(cwd, cfg.familyId || sid, () => familyDetachWithCore(cwd, cfg, sid, copyMother))),
        familyAbdicate: async (cwd, cfg, sid) => withSessionWriteLock(cfg.familyId || sid, () => withFamilyFileLock(cwd, cfg.familyId || sid, () => abdicateRoot(cwd, sid))),
        familyDissolve: async (cwd, cfg, sid) => withSessionWriteLock(cfg.familyId || sid, () => withFamilyFileLock(cwd, cfg.familyId || sid, () => dissolveFamily(cwd, sid))),
        familyTransfer: async (cwd, cfg, sid, newRootSessionId, newRootName) => withSessionWriteLock(cfg.familyId || sid, () => withFamilyFileLock(cwd, cfg.familyId || sid, () => {
          if (cfg.familyRole !== 'root') return { ok: false, error: '只有当前本体可以发起根转移' }
          const oldInjection = cfg.coreInjection
          const r = transferRoot(cwd, { familyId: cfg.familyId || sid, fromSessionId: sid, newRootSessionId, newRootName })
          if (r.ok && r.family && r.oldRootFolder && r.family.rootFolder) {
            const moved = moveRootCoreForTransfer(cwd, cfg, r.oldRootFolder, r.family.rootFolder)
            r.moved = moved.moved
            r.copied = moved.copied
            if (moved.conflicts.length) r.warning = `有 ${moved.conflicts.length} 条同 id 热记忆未覆盖：${moved.conflicts.slice(0, 5).join('、')}`
            try {
              const cfgPath = path.join(cwd, cfg.rootDirName, r.family.rootFolder, 'config.json')
              let raw = {}
              try { raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) } catch { raw = {} }
              if (!Object.prototype.hasOwnProperty.call(raw, 'coreInjection') || raw.coreInjection === 'inherit') {
                raw.coreInjection = ['off', 'on', 'test'].includes(oldInjection) ? oldInjection : 'off'
                fs.mkdirSync(path.dirname(cfgPath), { recursive: true })
                const tmp = `${cfgPath}.tmp-${process.pid}`
                fs.writeFileSync(tmp, JSON.stringify(raw, null, 2), 'utf8')
                fs.renameSync(tmp, cfgPath)
              }
            } catch { /* 配置继承失败不回滚族核迁移 */ }
          }
          return r
        })),
        familyRebuild: async (cwd, cfg, sid, decision) => withSessionWriteLock(cfg.familyId || sid, () => withFamilyFileLock(cwd, cfg.familyId || sid, () => resolveFamilyRebuild(cwd, cfg.familyId || sid, decision))),
        familyRenameFolder: async (cwd, sid, folder, name) => withSessionWriteLock(sid, () => withFamilyFileLock(cwd, sid, () => renameFamilyFolder(cwd, sid, folder, name))),
        familyRenameName: async (cwd, sid, name) => withSessionWriteLock(sid, () => withFamilyFileLock(cwd, sid, () => renameFamilyDisplayName(cwd, sid, name))),
        familyCleanFormerCore: async (cwd, cfg, sid) => withSessionWriteLock(cfg.familyId || sid, () => withFamilyFileLock(cwd, cfg.familyId || sid, () => cleanupFormerRootCore(cwd, cfg, sid))),
        getEvents: () => eventLog.slice(-20),
        gateState,
        logScan: scanSessionLog,
        archive: archiveExecute
          ? async ({ cwd, sessionId, category, fromTurn, toTurn }) => {
            const fakeAgent = { session: { header: { cwd, id: sessionId } } }
            return archiveExecute({ category, fromTurn, toTurn }, { agent: fakeAgent })
          }
          : null,
        // 手动归档 = 给模型发一条指令，类别由模型自己判断。
        requestArchive: async ({ cwd, sessionId }) => {
          const agent = ctx.agents?.get?.(sessionId)
          if (!agent) throw new Error('这个会话当前不在运行，没法给它发归档指令；请切到该会话再点。')
          const cfg = resolveConfig(read, cwd, sessionId)
          const { turns } = await (PLAN_INDEX_LIVE ? loadTurnSummaries(agent, cfg) : loadTurns(agent, cfg))
          if (!turns || turns.length === 0) throw new Error('读不到会话日志，未发送指令。')
          const win = await effectiveWindow(agent, cfg)
          const state = readState(cwd, cfg.rootDirName, sessionId)
          const plan = planManualArchive(turns, cfg, state, sessionId, win)
          const { eligible } = plan
          if (eligible.length === 0) {
            return plan.fullArchive
              ? `暂无可归档轮次：除最后 ${plan.archiveTailTurns} 轮外没有可归档内容。`
              : '暂无可归档轮次：其余都在保留区内（窗口的 12%）。'
          }
          const lo = eligible[0].turn
          const hi = eligible[eligible.length - 1].turn
          const tailNote = plan.fullArchive
            ? `本次按「归档后彻底压缩」处理：只保留最后 ${plan.archiveTailTurns} 轮，归档到 turn ${plan.cutoff}。`
            : ''
          const text = `【手动归档】用户在页签里点了「现在归档」。请调用 palace_archive${plan.fullArchive ? '(manual:true)' : ''}，用 segments 逐段给类别，覆盖 turn ${lo}–${hi}；`
            + tailNote
            + `${plan.fullArchive ? '必须先调用 palace_turns(includeRetained:true) 看清这些轮次。' : '先调用 palace_turns 看清每一轮装的是什么，再决定类别——turn 是日志事件序号，不要用“第几条消息”换算。'}`
            + (() => {
              const known = existingArchiveCategories(cwd, cfg, turns, lo, hi)
              return known ? `当前归档区间已有分类：${known}。能复用就复用，只有语义确实不同才新建，避免近义分类。` : ''
            })()
            + '逐轮判断每轮属于哪个类别（英文小写 slug），同一类别可拆多段，每个 turn 只能归一类；同一次调用里同一类别写进同一个文件。'
            + 'summaries 只概述“本次被归档的那几轮”，不要写归档区间之外的内容（否则摘要会指向不存在的原文）。'
            + '不要解释、不要复述原文；归档完成后正常回复即可，归档结果由底部显示。'
          const message = assertUserMessage({
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text }],
            source: { kind: 'dsh-memory-palace' },
          })
          agent.steer(message)
          safeLog(ctx, `manual archive requested: turn ${lo}-${hi}`)
          return `已提醒模型归档 turn ${lo}–${hi}，类别由它判断。`
        },
        log: (m) => safeLog(ctx, m),
      })
      ctx.effect(() => web.register({ kind: 'exact', path: MEMORY_PALACE_ROUTE, handler }), 'memory-palace: data route')
    }
  } catch (err) {
    safeLog(ctx, 'route registration failed: ' + (err?.message ?? String(err)))
  }

  // 监听上下文压缩完成：给该会话打“下次组装注入完整摘要”的标记。
  // 事件来自首方用法（dsh-client-product-analytics 也这么听）；收不到不会报错，只会静默失效，
  // 所以这里额外记事件，页签“最近事件”里能看到有没有触发。
  try {
    ctx.on('session/event', (session, event) => {
      try {
        const sid = session?.header?.id ?? session?.id
        if (session?.header?.isSeeded === true && !session?.header?.parentSession && sid) {
          // fork 头没有 parentSession，交给日志头推断；不阻塞事件处理。
          ensureForkBySid(String(session.header.cwd || ''), String(sid), read).catch(() => {})
        } else {
          ensureForkCompat(session, read)
        }
        if (!sid || !event) return
        if (event.type === 'agent-preset/selected' && event.data?.agentPreset) {
          chatModeBySid.set(String(sid), String(event.data.agentPreset))
          const liveAgent = ctx.agents?.get?.(sid)
          if (liveAgent) refreshAgentToolRestriction(liveAgent).catch(() => {})
        }
        if (event.type === 'turn/start') {
          const t = Number(event.data?.turn ?? event.turn) || 0
          if (t) lastTurnBySid.set(String(sid), t)
        }
        // 记录最后一条用户消息来源：插件自己 steer 出来的消息不能再触发下一轮 steer（FIX-2）。
        if (event.type === 'user/message') {
          const rawKind = event.data?.source?.kind
          const rawContent = event.data?.content ?? event.data?.message?.content
          const messageText = (typeof rawContent === 'string'
            ? rawContent
            : Array.isArray(rawContent)
              ? rawContent.map((part) => (typeof part === 'string' ? part : part?.text || '')).join(' ')
              : JSON.stringify(rawContent ?? '')).slice(0, 8000)
          // 宿主重放 steer / 系统提示时可能丢失 source，必须同时按文本头识别。
          const isPluginText = /^\s*(?:\[(?:记忆回廊|记忆宫殿)·系统注入\]|【系统指令 · 记忆(?:回廊|宫殿)】|【记忆宫殿】|【项目档案 · 已启用】|【记忆核心】|【记忆宫殿 · (?:热记忆|压缩后全量注入|档案提醒|杂事复审|杂事|压缩后硬步骤)】|【家族】)/.test(messageText)
          const kind = isPluginText ? 'dsh-memory-palace' : rawKind
          const isRealUser = !isPluginText && (!kind || kind === 'user' || kind === '')
          if (typeof kind === 'string' && kind) lastUserSourceBySid.set(String(sid), kind)
          if (isRealUser) {
            try {
              const cues = detectCueWords(messageText)
              lastUserCueBySid.delete(String(sid))
              if (cues.length) {
                recordEvent('recall-cue', `${String(sid).slice(0, 8)}… ${[...new Set(cues)].join('/')}`)
                lastUserCueBySid.set(String(sid), [...new Set(cues)])
              }
            } catch { /* ignore */ }
          }
          if (isRealUser) {
            const turnNo = Number(event.data?.turn ?? event.turn ?? 0) || 0
            if (turnNo) lastTurnBySid.set(String(sid), turnNo)
            pendingInjectTurn.add(String(sid))
            lastInjectedTurn.delete(String(sid))
            palaceQueryBySid.delete(String(sid))
            palaceArchiveBySid.delete(String(sid))
            palaceWriteBySid.delete(String(sid))
            try {
              const cwd = String(session?.header?.cwd ?? '')
              if (cwd) {
                const cfg = resolveConfig(read, cwd, sid)
                if (cfg.enabled && cfg.sessionEnabled && cfg.name) {
                  bumpCoreTier(cwd, cfg, sid, { turns: 1 })
                  if (isRealUser && sessionPreset(session) !== 'chat') {
                    const cap = autoCaptureHighConfidence(cwd, cfg, sid, messageText)
                    if (cap?.classify?.length) sendMemoryClassifySteer(agent, sid, cap.classify)
                  }
                }
              }
            } catch { /* 候选抽取失败不影响对话 */ }
          }
          return
        }
        if (event.type === 'assistant/message') {
          try {
            const cwd = String(session?.header?.cwd ?? '')
            const content = event.data?.message?.content
            const parts = Array.isArray(content) ? content : []
            const textContent = parts.filter((p) => p?.type === 'text' && String(p.text || '').trim()).map((p) => String(p.text)).join('')
            if (cwd && textContent) {
              const cfg = resolveConfig(read, cwd, sid)
              if (cfg.enabled && cfg.sessionEnabled && cfg.name) {
                bumpCoreTier(cwd, cfg, sid, { turns: 0, outputTokens: estimateTokens(textContent) })
              }
            }
          } catch { /* 计数失败不影响对话 */ }
          return
        }
        if (event.type !== 'compaction/end') return
        pendingFullAfterCompaction.add(String(sid))
        compactionEventForReminders.add(String(sid))
      pendingCoreAllBySid.add(String(sid))
        try {
          const cwd = String(session?.header?.cwd ?? '')
          if (cwd) {
            const cfg = resolveConfig(read, cwd, sid)
            if (cfg.enabled && cfg.sessionEnabled && cfg.name) {
              const state = readState(cwd, cfg.rootDirName, sid)
              const tier = coreTierState(state)
              tier.minorPending = true
              state.coreTier = tier
              writeState(cwd, cfg.rootDirName, state, sid)
            }
          }
        } catch { /* ignore */ }
        recordEvent('compaction-detected', String(sid).slice(0, 8) + '…')
      } catch { /* ignore */ }
    })
  } catch (err) {
    safeLog(ctx, 'session/event subscribe failed: ' + (err?.message ?? String(err)))
  }

  // 非 mind-seal 热记忆：作为插件消息在模型回答前注入，保留在对话历史。
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (!decision || decision.kind !== 'enter' || payload?.signal?.aborted) return decision
    if (!Array.isArray(decision.messages) || decision.messages.length === 0) return decision
    if (payload?.step !== 1) return decision
    const agent = payload.agent
    if (!agent || isSubagentSession(agent)) return decision
    try {
      const cwd = String(agent?.session?.header?.cwd ?? '')
      const sid = sessionIdOf(agent)
      if (!cwd || !sid) return decision
      const cfg = resolveConfig(read, cwd, sid)
      if (!cfg.enabled || !cfg.sessionEnabled) return decision
      const lastUser = [...decision.messages].reverse().find((m) => m?.role === 'user' && (m?.source?.kind === 'user' || !m?.source?.kind))
      if (lastUser) {
        const c = lastUser.content
        const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (typeof x === 'string' ? x : x?.text || '')).join(' ') : ''
        const cues = detectCueWords(text)
        lastUserCueBySid.delete(String(sid))
        if (cues.length) lastUserCueBySid.set(String(sid), [...new Set(cues)])
      }
      const injections = []
      // 插件自动捕获：只认真正的用户/外部文本消息；不碰模型思考、插件注入、宿主上下文、图片/附件、网页抓取。
      if (cfg.triviaEnabled && cfg.triviaAutoCapture && !isChatModeAgent(agent)) {
        try {
          const inbound = [...decision.messages].reverse().find((m) => {
            if (m?.role !== 'user') return false
            const kind = m?.source?.kind
            if (!kind) return true
            return kind !== 'dsh-memory-palace'
              && kind !== 'runtime-context'
              && kind !== 'time-context'
              && kind !== 'skill-catalog'
              && kind !== 'compaction'
              && kind !== 'system'
              && kind !== 'web'
              && kind !== 'browser'
              && kind !== 'web-fetch'
              && kind !== 'attachment'
          })
          if (inbound) {
            const blocks = Array.isArray(inbound.content) ? inbound.content : []
            if (!blocks.some((b) => b?.type === 'image' || b?.type === 'file')) {
              const inboundText = typeof inbound.content === 'string'
                ? inbound.content
                : blocks.map((x) => (typeof x === 'string' ? x : x?.text || '')).join(' ')
              const knownTags = (() => {
                try {
                  return [...new Set(collectGraphSources(cwd, cfg).flatMap((s) => Array.isArray(s.tags) ? s.tags : []))]
                } catch {
                  return [...new Set(listTrivia(cfg).flatMap((x) => Array.isArray(x.tags) ? x.tags : []))]
                }
              })()
              const captureGate = capturePrecheck(inboundText)
              const captureText = captureGate.text || inboundText
              const inCandidateRange = (score) => {
                const n = Number(score) || 0
                return n > 12 && (n < TRIVIA_SCORE_DIRECT || n >= TRIVIA_SCORE_REVIEW)
              }
              if (inboundText && !captureGate.skip && looksLikeCoreMemory(captureText)) {
                // 像热核也不能绕过候选门：先过评分/tag，判定不是候选就不发提醒。
                const coreAssess = assessTrivia(captureText)
                const coreTagPlan = planCaptureTag(captureText, knownTags)
                const coreFloor = !isCaptureQuestion(captureText) && !isCaptureMetaTest(captureText)
                  && (coreAssess.eventScore > 0 || coreAssess.effectiveImportance >= 1 || coreTagPlan.kind === 'entity' || coreTagPlan.kind === 'place')
                  && inCandidateRange(coreAssess.score)
                if (cfg.triviaCandidateReview && coreFloor) {
      const coreText = `【记忆宫殿 · 杂事候选】捕获到一条可能的短期记忆，供参考。参考分 ${coreAssess.score}/100（importance ${coreAssess.importance}/10，情绪 ${coreAssess.emotionIntensity.toFixed(1)}/10）。\n「${clipCodePoints(captureText, 120)}」\n此条插件判定更像四大热核内容。${TRIVIA_CANDIDATE_TAIL}`
      enqueueSoftSteer(sid, `core-like:${inbound.id || clipCodePoints(captureText, 60)}`, coreText, 3)
                }
              } else if (inboundText && !captureGate.skip) {
        const inboundKey = String(inbound.id || `${inboundText.length}:${clipCodePoints(inboundText, 80)}`)
                if (triviaAutoCaptureTurnBySid.get(sid) !== inboundKey) {
                  triviaAutoCaptureTurnBySid.set(sid, inboundKey)
                  // 结构句可直写；非结构句只在开关开启时给模型候选，不直接写。
                  // 自动捕获来自用户/外部消息；正文带说话人，避免脱离上下文后不知道是谁说的。
                  let structuralCand = extractCaptureCandidate(captureText, knownTags, '自动捕获', { structuralOnly: true, excludeQuestions: true, excludeMetaTest: true, maxChars: 60 })
                  let captureContext = structuralCand ? withCaptureContext(captureText, structuralCand.text, 60) : ''
                  const tagPlan = structuralCand ? planCaptureTag(captureContext || structuralCand.text, knownTags) : null
                  if (structuralCand && tagPlan?.tags?.length) {
                    structuralCand = { ...structuralCand, tags: tagPlan.tags }
                  } else {
                    structuralCand = null
                  }
                  if (structuralCand) {
                    const a = assessTrivia(captureContext || structuralCand.text)
                    const captureIntent = isCaptureIntent(captureText)
                    const gate = a.effectiveImportance >= 5 || (a.effectiveImportance >= 3 && a.score >= TRIVIA_SCORE_DIRECT) || (a.effectiveImportance >= 1 && a.score >= 36)
                    const direct = !captureIntent && !structuralCand.needsReview && !isHighRiskCapture(structuralCand.text) && !isCaptureQuestion(structuralCand.text) && !isCaptureMetaTest(structuralCand.text) && gate && a.score < TRIVIA_SCORE_REVIEW && tagPlan.confidence >= 0.65 && tagPlan.missing !== true
                    const candidateFloor = !captureIntent && !isCaptureQuestion(structuralCand.text) && !isCaptureMetaTest(structuralCand.text) && (a.eventScore > 0 || a.effectiveImportance >= 1 || tagPlan.kind === 'entity' || tagPlan.kind === 'place') && inCandidateRange(a.score)
                    if (direct) {
                      const origin = inbound?.source?.kind === 'user' || !inbound?.source?.kind ? 'user' : 'external'
                      const entities = await resolveCaptureEntities(cfg, structuralCand.text)
                      await withSessionWriteLock(sid, () => addTrivia(cfg, { ...structuralCand, text: captureContext, entities }, {
                        source: 'plugin',
                        origin,
                        structural: true,
                        maxTextChars: 60,
                        speakerKind: origin === 'user' ? 'user' : 'external',
                        speakerId: origin === 'user'
                          ? ''
                          : String(
                            inbound?.source?.displayName
                            || inbound?.source?.senderName
                            || inbound?.source?.nickname
                            || inbound?.source?.name
                            || inbound?.source?.label
                            || inbound?.source?.userName
                            || inbound?.source?.metadata?.displayName
                            || inbound?.source?.metadata?.nickname
                            || inbound?.source?.metadata?.name
                            || inbound?.source?.author?.name
                            || '',
                          ),
                      }))
                    } else if (candidateFloor && cfg.triviaCandidateReview) {
                      const candidateText = `【记忆宫殿 · 杂事候选】捕获到一条可能的短期记忆，供参考。参考分 ${a.score}/100（importance ${a.importance}/10，情绪 ${a.emotionIntensity.toFixed(1)}/10）。${structuralCand.needsReview ? '超过 60 字，若要记，先压成短句。' : ''}\n候选 tag：${tagPlan.tags.join(' / ')}（${tagPlan.kind}${tagPlan.missing ? '，缺必需 tag' : ''}）\n「${captureContext || structuralCand.raw || structuralCand.text}」\n${TRIVIA_CANDIDATE_TAIL}`
    enqueueSoftSteer(sid, `candidate:${inbound.id || clipCodePoints(candidateText, 60)}`, candidateText, 3)
                    }
                  } else if (cfg.triviaCandidateReview && !isCaptureIntent(captureText) && !isCaptureQuestion(captureText) && !isCaptureMetaTest(captureText)) {
                    const loose = extractCaptureCandidate(captureText, knownTags, '自动捕获')
                    if (loose) {
                      const a = assessTrivia(loose.text)
                      const looseText = `【记忆宫殿 · 杂事候选】捕获到一条可能的短期记忆，供参考。参考分 ${a.score}/100（importance ${a.importance}/10，情绪 ${a.emotionIntensity.toFixed(1)}/10）。\n「${loose.raw || loose.text}」\n${TRIVIA_CANDIDATE_TAIL}`
        enqueueSoftSteer(sid, `candidate:${inbound.id || clipCodePoints(looseText, 60)}`, looseText, 3)
                    }
                  }
                }
              }
            }
          }
        } catch { /* 自动捕获失败不影响对话 */ }
      }
      const compactionNow = pendingFullAfterCompaction.has(sid) || compactionEventForReminders.has(sid)
      if (cfg.coreInjection !== 'off') {
        const all = pendingCoreAllBySid.has(sid)
        if (all) pendingCoreAllBySid.delete(sid)
        const pendingManual = readCorePending(cwd, cfg).length > 0
        const chatMode = isChatModeAgent(agent)
        if (all || pendingManual || chatMode || [...activeCoreTiers(cwd, cfg, sid).active].some((t) => t !== 'mind-seal')) {
          const header = all
            ? '【记忆宫殿 · 压缩后全量注入】刚刚发生自动上下文压缩；为避免重要记忆走偏，本次完整重放热记忆，之后恢复常规注入。'
            : '【记忆宫殿 · 热记忆】以下为活跃热记忆，遵守条目要求。'
          const text = coreInjectionText(cwd, cfg, { sid, consume: true, mode: all ? 'all' : (chatMode ? 'chat' : 'message'), header })
          if (text) {
            lastInjectedTurn.add(sid)
            injections.push(assertUserMessage({
              id: randomUUID(),
              role: 'user',
              content: [{ type: 'text', text }],
              source: { kind: 'dsh-memory-palace' },
            }))
          }
        }
      }
      // 项目档案提醒：触发判定与合并都在 lib/reminders.js，注入一条短消息。
      try {
        let reminders = isChatModeAgent(agent) ? [] : loadReminders(cfg.dir)
        if (reminders.length) {
          const now = new Date()
          const dayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
          const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
          const turn = Number(lastTurnBySid.get(sid)) || Number(payload.turn) || 0
          const p = measurePressureFast(ctx, agent, cfg)
          const pressure = p ? Math.round(p.pressure * 100) : 0
          // 压力回落到阈值以下：重新武装，等下次越过再提醒。
          const reset = resetPressureLatch(reminders, pressure)
          if (reset.changed) {
            reminders = reset.reminders
            try { saveReminders(cfg.dir, reminders) }
            catch (err) { safeLog(ctx, 'reminder pressure reset failed: ' + (err?.message ?? String(err))) }
          }
          const sessionStart = !reminderSessionStarted.has(sid)
          const due = dueReminders(reminders, {
            now, day: dayStr, hhmm, turn,
            pressure,
            compaction: compactionNow, sessionStart, sid,
          })
          if (due.length) {
            const merged = mergeByDoc(due, Object.fromEntries(reminderDocFire), Date.now())
            const labels = { 'read-full': '读全文', 'read-on-demand': '按需读', 'check-update': '检查是否要更新', 'need-update': '需要更新' }
            const delivered = []
            for (const m of merged) {
              const doc = readDoc(cwd, cfg.name, m.docId)
              // 停用/归档档案：提醒暂停，不注入，也不写触发状态；重新启用后照常判断。
              if (!doc.ok || doc.doc?.archived === true || doc.doc?.enabled === false) continue
              const acts = m.actions.map((a) => labels[a] || a).join('、')
              const extra = m.freeText ? `\n附注：${m.freeText}` : ''
              enqueueSoftSteer(sid, `reminder:${m.docId}|${m.point}`, `【记忆宫殿 · 档案提醒】《${doc.doc.title}》：${acts}${extra}`, 2)
              reminderDocFire.set(`${m.docId}|${m.point}`, Date.now())
              delivered.push(m)
            }
            if (delivered.length) {
              try { saveReminders(cfg.dir, applyFire(reset.reminders, delivered, { turn, sid, day: dayStr })) }
              catch (err) { safeLog(ctx, 'reminder save failed: ' + (err?.message ?? String(err))) }
            }
          }
          if (sessionStart) reminderSessionStarted.add(sid)
        }
      } catch { /* 提醒失败不影响对话 */ }
      compactionEventForReminders.delete(String(sid))
      // 杂事复审：长寿条目到期后每天最多提醒一次；只给 15 字，不展开正文。
      try {
        if (cfg.triviaEnabled && !isChatModeAgent(agent)) {
          const pending = pendingReviewItems(cfg)
          if (pending.length) {
            const d = new Date()
            const dayStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
            if (triviaReviewDayBySid.get(sid) !== dayStr) {
              triviaReviewDayBySid.set(sid, dayStr)
              const allTrivia = listTrivia(cfg)
          const lines = pending.slice(0, 5).map((x, i) => {
            const shared = allTrivia
              .filter((y) => y.id !== x.id && (y.tags || []).some((t) => (x.tags || []).includes(t)))
              .slice(0, 2)
        const rel = shared.length ? `｜相关：${shared.map((y) => clipCodePoints(y.text || '', 10)).join('、')}` : ''
        return `${i + 1}. ${clipCodePoints(x.text || '', 15)}（${Number(x.hits) || 0} 次被读）${rel}`
          })
              enqueueSoftSteer(sid, `trivia-review:${dayStr}`,
                `【记忆宫殿 · 杂事复审】有 ${pending.length} 条长期存活的杂事，14 天后自动清理：\n${lines.join('\n')}\n值得留的，用 memory_trivia_read 看全文，写进关键记忆，再用 memory_trivia_remove。`, 4)
            }
          }
        }
      } catch { /* 复审提醒失败不影响对话 */ }
      // 杂事召回：默认只注入当前消息命中的少量短记忆；醒目度/图谱逻辑不动。
      try {
        if (cfg.triviaEnabled && lastUser && !isChatModeAgent(agent)) {
          const c = lastUser.content
          const userText = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (typeof x === 'string' ? x : x?.text || '')).join(' ') : ''
          const turnNo = Number(lastTurnBySid.get(sid)) || 0
          if (userText && cfg.triviaAutoRecall) {
            const prior = triviaAutoRecallBySid.get(sid) || { turn: -1, seen: new Map() }
            if (prior.turn !== turnNo) {
              const recalledPack = recallTriviaWithGraph(cwd, cfg, userText, 3)
              const recalled = recalledPack.items
              const fresh = recalled.filter((x) => turnNo - (prior.seen.get(x.id) || -Infinity) >= 6)
              if (fresh.length) {
                for (const x of fresh) prior.seen.set(x.id, turnNo)
                prior.turn = turnNo
                triviaAutoRecallBySid.set(sid, prior)
                const lines = fresh.map((x, i) => {
                  const full = String(x.text || '')
                  const kind = x.speakerKind || (x.source === 'model' ? 'model' : (x.captureOrigin === 'external' ? 'external' : 'user'))
                  const speaker = kind === 'model'
                    ? '模型'
                    : kind === 'external'
                      ? `外部${x.speakerId ? ` · ${x.speakerId}` : ''}`
                      : '主用户'
        const safeFull = sanitizeLoneSurrogates(full)
        const body = Array.from(safeFull).length > 30 ? `${clipCodePoints(safeFull, 30)}…` : safeFull
                  const when = String(x.createdAt || x.updatedAt || '').slice(0, 10)
                  return `${i + 1}. 来自ID:${speaker}，评分w:${Number(x.score) || 0}，内容:${body}，From:${when || '未知'}`
                })
                const relationLine = recalledPack.relatedTags.length
                  ? `\n关系链较高：${recalledPack.relatedTags.map((t) => `#${t.name}(${Number(t.effectiveRank).toFixed(2)})`).join('、')}`
                  : ''
                injections.push(assertUserMessage({
                  id: randomUUID(),
                  role: 'user',
                  content: [{ type: 'text', text: `【记忆宫殿 · 杂事召回】当前消息相关的短记忆：\n${lines.join('\n')}${relationLine}\n需要更多细节时用 memory_trivia_read(id=…)，不要只凭这些短句推断事实。` }],
                  source: { kind: 'dsh-memory-palace' },
                }))
              }
            }
          } else if (cfg.triviaMentionHint && userText) {
            if (triviaMentionTurnBySid.get(sid) !== turnNo) {
              const counts = new Map()
              for (const it of listTrivia(cfg)) {
                for (const t of it.tags || []) {
                  if (String(t).trim().length >= 2) counts.set(t, (counts.get(t) || 0) + 1)
                }
              }
              const generic = new Set(['项目', '设计', '测试', '工具', '工作', '生活', '待办', '杂事', '健康', '近况', '偏好', '习惯', '身份', '人设', '邮件', '会议'])
              const cooldown = triviaMentionCooldownBySid.get(sid) || new Map()
              const hits = [...counts.entries()]
                .filter(([t]) => !generic.has(t) && textMentionsTag(userText, t))
                .filter(([t]) => turnNo - (cooldown.get(t) || -Infinity) >= 10)
                .sort((a, b) => b[1] - a[1])
                .slice(0, 2)
              if (hits.length) {
                triviaMentionTurnBySid.set(sid, turnNo)
                for (const [t] of hits) cooldown.set(t, turnNo)
                triviaMentionCooldownBySid.set(sid, cooldown)
                const label = hits.map(([t, n]) => `「${t}」${n} 条`).join('、')
                injections.push(assertUserMessage({
                  id: randomUUID(),
                  role: 'user',
                  content: [{ type: 'text', text: `【记忆宫殿 · 杂事】消息提到 ${label}；可 memory_trivia_search(tag="${hits[0][0]}") 查看。` }],
                  source: { kind: 'dsh-memory-palace' },
                }))
              }
            }
          }
        }
      } catch { /* 召回失败不影响对话 */ }
      const cue = recallCueText(agent, cfg, payload.turn, sid)
      if (cue) {
        injections.push(assertUserMessage({
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: `[记忆宫殿·系统注入] ${cue}` }],
          source: { kind: 'dsh-memory-palace' },
        }))
      }
      if (!injections.length) return decision
      const idx = lastUser ? decision.messages.indexOf(lastUser) : -1
      const at = idx >= 0 ? idx : decision.messages.length
      const messages = [...decision.messages.slice(0, at), ...injections, ...decision.messages.slice(at)]
      return { ...decision, messages }
    } catch (err) {
      safeLog(ctx, 'core-message injection failed: ' + (err?.message ?? String(err)))
      return decision
    }
  })

  // 每 checkEveryTurns 轮检查一次：估算占用率，达到阈值就 steer 一句，让模型去归档。
  ctx.on('agent/turn-stopping', async ({ agent, turn }) => {
    try {
      const h = agent?.session?.header
      if (h?.isSeeded === true && !h?.parentSession && h?.id) {
        await ensureForkBySid(String(h.cwd || ''), String(h.id), read)
      } else {
        ensureForkCompat(agent?.session, read)
      }
      await onTurnStopping(ctx, read, agent, turn)
      if (!isSubagentSession(agent)) drainSoftSteer(ctx, agent, sessionIdOf(agent))
    } catch (err) {
      safeLog(ctx, 'turn-stopping failed: ' + (err?.message ?? String(err)))
    }
  })
}

/** 回忆强度：forced 每条消息后强制检索；中/高由 systemPrompt.context 前置注入摘要。进程级状态，重启清空。 */
const recallForcedAt = new Map()
// 注入后标记“下一轮是模型对这条 steer 的回应”，跳过它，避免 steer→turn→steer 自激。
const awaitingSteerReply = new Set()
// 软提醒队列：档案提醒、杂事候选等旁注，等归档回合结束后再走 steer。
const softSteerQueue = new Map()
function enqueueSoftSteer(sid, key, text, priority = 3) {
  if (!sid || !text) return
  const q = softSteerQueue.get(sid) || []
  if (q.some((x) => x.key === key)) return
  q.push({ key, text, priority })
  q.sort((a, b) => a.priority - b.priority)
  softSteerQueue.set(sid, q.slice(0, 12))
}
function drainSoftSteer(ctx, agent, sid) {
  if (!sid || !agent) return false
  if (isChatModeAgent(agent)) {
    softSteerQueue.delete(sid)
    return false
  }
  const q = softSteerQueue.get(sid)
  if (!q?.length) return false
  const item = q.shift()
  if (!q.length) softSteerQueue.delete(sid)
  try {
    agent.steer(assertUserMessage({
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: item.text }],
      source: { kind: 'dsh-memory-palace' },
    }))
    recordEvent('soft-steer', item.key)
    return true
  } catch (err) {
    q.unshift(item)
    softSteerQueue.set(sid, q)
    safeLog(ctx, 'soft steer skipped: ' + (err?.message ?? String(err)))
    return false
  }
}

// 最后一条用户消息的来源（user / dsh-memory-palace / …），用来识别“本轮本身就是插件注入”。
const lastUserSourceBySid = new Map()
const lastUserCueBySid = new Map()
// 只有用户真正发消息后的第一次模型请求才消费手动注入 pending，避免被内部请求提前吃掉。
const pendingInjectTurn = new Set()
const lastInjectedTurn = new Set()
const lastTurnBySid = new Map()
// 上次发 steer 的时间：短冷却窗兜底，防止工具步连续 turn-stopping 时连发多条指令。
const lastSteerSentAt = new Map()
const STEER_COOLDOWN_MS = 15000
// 本回合 palace_* 检索统计，供 turnTail 显示。
const palaceQueryBySid = new Map()
const palaceArchiveBySid = new Map()

function recordPalaceArchive(sid, info) {
  if (!sid) return
  palaceArchiveBySid.set(sid, {
    turns: Number(info.turns) || 0,
    categories: Number(info.categories) || 0,
    fromTurn: Number(info.fromTurn) || 0,
    toTurn: Number(info.toTurn) || 0,
    at: new Date().toISOString(),
  })
}

function archiveState(sid) {
  return sid ? (palaceArchiveBySid.get(sid) || null) : null
}

const palaceWriteBySid = new Map()

function recordPalaceWrite(sid, info) {
  if (!sid) return
  const kind = info.kind === 'doc' ? 'doc' : 'core'
  const content = String(info.content || '')
  const coreActions = ['create', 'update', 'migration', 'delete', 'move']
  const docActions = ['create', 'update', 'delete', 'enable', 'disable', 'share', 'unshare', 'archive', 'unarchive', 'attach', 'detach']
  const allowed = kind === 'doc' ? docActions : coreActions
  const cur = palaceWriteBySid.get(sid) || { count: 0, tokens: 0, items: [] }
  if (kind === 'core') {
    cur.count += 1
    cur.tokens += estimateTokens(content)
  }
  cur.items.push({
    kind,
    id: String(info.id || ''),
    section: String(info.section || ''),
    name: String(info.name || ''),
    action: allowed.includes(info.action) ? info.action : (kind === 'doc' ? 'update' : 'create'),
    preview: clipCodePoints(content.replace(/\s+/g, ' ').trim(), 120),
  })
  if (cur.items.length > 60) cur.items = cur.items.slice(-60)
  palaceWriteBySid.set(sid, cur)
}

/** 项目档案动作：复用热记忆的写入状态，只换 kind。 */
function docEditDetail(args) {
    const clip = (v) => clipCodePoints(String(v ?? '').replace(/\s+/g, ' ').trim(), 24)
  if (args.find !== undefined) return `片段：${clip(args.find)}`
  if (args.insertAfter !== undefined) return `插入小节：${clip(args.heading)}`
  if (args.removeSection !== undefined) return `删除小节：${clip(args.removeSection)}`
  if (args.section !== undefined) return `按节：${clip(args.section)}`
  if (args.append !== undefined) return '正文末尾'
  if (args.content !== undefined) return '整篇'
  if (args.title !== undefined || args.description !== undefined || args.tags !== undefined || args.projectLabel !== undefined) return '元信息'
  return ''
}

function recordDocOp(sid, info) {
  recordPalaceWrite(sid, {
    kind: 'doc',
    action: info.action,
    name: info.name,
    content: info.detail || info.name || '',
  })
}

function writeStatsState(sid) {
  const cur = sid ? palaceWriteBySid.get(sid) : null
  if (!cur) return null
  const core = cur.items.filter((i) => i.kind !== 'doc')
  const docs = cur.items.filter((i) => i.kind === 'doc')
  return {
    count: core.length,
    tokens: cur.tokens,
    items: core.slice(-10),
    docs: docs.length ? { count: docs.length, items: docs.slice(-5) } : null,
  }
}

const sessionWriteChains = new Map()

function withSessionWriteLock(sid, fn) {
  const key = String(sid || '')
  if (!key) return Promise.resolve().then(fn)
  const prev = sessionWriteChains.get(key) || Promise.resolve()
  const run = prev.then(fn, fn)
  sessionWriteChains.set(key, run.catch(() => {}))
  return run
}

function recordPalaceQuery(sid, info) {
  if (!sid) return
  const turns = Number(info.turns) || 0
  const tokens = Number(info.tokens) || 0
  if (turns <= 0 && tokens <= 0) return
  const cur = palaceQueryBySid.get(sid) || { months: new Set(), categories: new Set(), files: new Set(), turns: 0, tokens: 0 }
  for (const m of info.months || []) if (m) cur.months.add(String(m))
  for (const c of info.categories || []) if (c) cur.categories.add(String(c))
  for (const f of info.files || []) if (f) cur.files.add(String(f))
  cur.turns += turns
  cur.tokens += tokens
  palaceQueryBySid.set(sid, cur)
}

function retrievalState(sid) {
  const cur = sid ? palaceQueryBySid.get(sid) : null
  if (!cur) return null
  return {
    months: [...cur.months],
    categories: [...cur.categories],
    files: [...cur.files].slice(0, 5),
    turns: cur.turns,
    tokens: cur.tokens,
  }
}

/**
 * 记忆注入策略（两条独立链，都是一次性普通上下文消息，不是系统提示）：
 * 1. 每次启动后首轮：注入极简头部（约百来字），只提示“有记忆可用”；
 * 2. 每次上下文压缩完成后（compaction/end）：注入最近一个月的完整摘要一次，直到下次压缩。
 *    最近一个月摘要不足 500 token 时，最多再往前补一个月；没有就停。
 */
const pendingFullAfterCompaction = new Set()
// 档案提醒：会话首次 pre-step 记一次 session-start；同一档案 30 秒冷却。
const reminderSessionStarted = new Set()
const reminderDocFire = new Map()
const triviaReviewDayBySid = new Map()
const triviaMentionTurnBySid = new Map()
const triviaMentionCooldownBySid = new Map()
const triviaAutoRecallBySid = new Map()
const triviaAutoCaptureTurnBySid = new Map()
// 压缩事件提醒用独立标记：避免被“压缩后硬步骤”的上下文 provider 提前消费。
const compactionEventForReminders = new Set()
// 杂事写入预算：每回合最多 2 条、每天最多 20 条，防止把对话写成流水账。
const triviaWriteBudget = new Map()
const pendingCoreAllBySid = new Set()

/**
 * 压缩后只给“去读哪个归档摘要”的指引，不注入全文（避免与宿主压缩摘要抢注意力，也省 token）。
 * 当前年月没有摘要时，最多往前追溯一个月；都没有就不注入。
 */
function pickCompactionNotice(cfg, minTokens = 500) {
  // 按当前年月选：当前月没有就最多退一个月；摘要太短再加读上一个月；不再无限往前找。
  const month = fmtMonth(Date.now())
  const months = pickSummaryMonths({
    month,
    minTokens,
    has: (m) => fs.existsSync(path.join(cfg.dir, m, '_summary.md')),
    text: (m) => {
      try { return stripBom(fs.readFileSync(path.join(cfg.dir, m, '_summary.md'), 'utf8')) } catch { return '' }
    },
    tokensOf: estimateTokens,
  })
  if (months.length === 0) return null
  return {
    months,
    files: months.map((m) => `${cfg.rootDirName}/${cfg.folder}/${m}/_summary.md`),
  }
}

/**
 * 动态上下文 provider（请求组装前求值）。任何异常都返回空串，绝不让提示词组装失败。
 */
function recallContextText(read, assembleCtx) {
  try {
    const agent = assembleCtx?.agent
    const cwd = String(agent?.session?.header?.cwd ?? '')
    const sid = sessionIdOf(agent)
    if (!cwd || !sid) return ''
    if (isSubagentSession(agent)) return ''
    const cfg = resolveConfig(read, cwd, sid)
    if (!gateState(cfg).active) return ''
    // 压缩后是硬步骤：不受 recallStrength / enableSteer 影响，必须调用摘要工具。
    if (pendingFullAfterCompaction.has(sid)) {
      pendingFullAfterCompaction.delete(sid)
      const notice = pickCompactionNotice(cfg)
      recordEvent('recall-after-compaction', `…${sid.slice(-6)} ${notice ? notice.months.join(' / ') : '无摘要'}`)
      if (!notice) return ''
      const calls = notice.months.map((m) => `palace_summary(month="${m}")`).join(' 和 ')
      return '【记忆宫殿 · 压缩后硬步骤】必须先调用 ' + calls + ' 读取近期归档摘要，再继续回答；不得跳过。只读摘要，不读原文；用户明确要原文时再读。'
    }
    const strength = ['off', 'low', 'medium', 'high', 'forced'].includes(cfg.recallStrength) ? cfg.recallStrength : 'low'
    if (strength === 'off') return ''
    if (cfg.enableSteer === false) return ''
    // 启动时不注入：重启后会话历史本身已在上下文里，“上一轮聊到哪”不需要摘要补。
    // 只有压缩后（pendingFullAfterCompaction）才注入一次指引。
    return ''
  } catch (err) {
    recordEvent('recall-context-error', String(err?.message ?? err))
    return ''
  }
}

function recallCueText(agent, cfg, turn, sid) {
  if (!sid) return ''
  if (isChatModeAgent(agent)) return ''
  if (cfg.enableSteer === false) return ''
  const strength = ['off', 'low', 'medium', 'high', 'forced'].includes(cfg.recallStrength) ? cfg.recallStrength : 'low'
  if (strength === 'off') return ''
  if (!gateState(cfg).active) return ''
  if (lastUserSourceBySid.get(sid) === 'dsh-memory-palace') {
    lastUserCueBySid.delete(String(sid))
    recordEvent('recall-cue-skip', `turn ${turn}（本轮用户消息来自插件注入）`)
    return ''
  }
  const lastAt = Number(lastSteerSentAt.get(sid)) || 0
  if (strength !== 'forced' && Date.now() - lastAt < STEER_COOLDOWN_MS) {
    lastUserCueBySid.delete(String(sid))
    recordEvent('recall-cue-skip', `turn ${turn}（冷却中，距上次 cue ${Math.round((Date.now() - lastAt) / 1000)}s）`)
    return ''
  }
  const clamp = (n) => Math.min(Math.max(Number(n) || 1, 1), 5)
  const depth = clamp(cfg.recallBudgetRounds ?? cfg.recursionMaxDepth)
  const width = clamp(cfg.recallBudgetKeywords ?? cfg.recursionMaxWidth)
  let text = ''
  if (strength === 'forced') {
    if (recallForcedAt.get(sid) === turn) return ''
    recallForcedAt.set(sid, turn)
    text = `【系统指令 · 记忆回忆】先用 palace_summary 按线索定位；摘要给出 turn/月/类别就优先用 palace_read 按它读原文；摘要不够定位再从用户这条消息里挑关键词，调用 palace_search 检索已归档原文（必要时加 all:true 扫全部命名空间）。`
      + `若用户消息里没有可检索的关键词或线索，就如实说没有可用线索、跳过检索，不要硬凑词。`
      + `若返回「归档记忆为空」就如实说没有记录，不要编造。检索后简短回答回忆到了什么。`
      + `每轮递归也先 palace_summary；摘要给出 turn/月/类别就优先 palace_read，摘要不够定位再 palace_search。递归预算：最多 ${depth} 轮、每轮最多 ${width} 个关键词（建议，非强制；插件不校验）。`
  } else {
    const cues = lastUserCueBySid.get(sid) || []
    if (!cues.length) return ''
    lastUserCueBySid.delete(String(sid))
    if (strength === 'low') {
      text = `【系统指令 · 记忆回忆】用户提到旧事线索（${cues.join('/')}）。先调用 palace_summary 读最近归档摘要；摘要给出 turn/月/类别就优先用 palace_read 按它读原文，摘要不够定位再 palace_search；不要凭印象。`
    } else if (strength === 'high') {
      text = `【系统指令 · 记忆回忆】用户提到旧事线索（${cues.join('/')}）。先 palace_summary；摘要给出 turn/月/类别就优先用 palace_read 按它读原文，摘要不够定位再用 palace_search；每一轮递归都先 palace_summary，摘要给出 turn/月/类别就优先 palace_read，摘要不够定位再 palace_search；允许递归多轮，预算最多 ${depth} 轮、每轮 ${width} 个关键词（建议）。不要凭印象。`
    } else {
      text = `【系统指令 · 记忆回忆】用户提到旧事线索（${cues.join('/')}）。先 palace_summary；摘要给出 turn/月/类别就优先用 palace_read 按它读原文，摘要不够定位再用 palace_search；不要凭印象。`
    }
  }
  text += ' 仅本次有效，勿沿用。'
  lastSteerSentAt.set(sid, Date.now())
  recordEvent('recall-cue-inject', `${strength} turn ${turn}`)
  return text
}

function maybeRecallSteer(agent, cfg, turn, sid) {
  if (!sid) return
  if (isChatModeAgent(agent)) return
  if (cfg.enableSteer === false) return // 显式关掉 steer 时，任何档位都不注入
  const strength = ['off', 'low', 'medium', 'high', 'forced'].includes(cfg.recallStrength) ? cfg.recallStrength : 'low'
  if (strength === 'off') return
  if (!gateState(cfg).active) return
  if (awaitingSteerReply.has(sid)) {
    awaitingSteerReply.delete(sid)
    lastUserCueBySid.delete(String(sid))
    recordEvent('recall-steer-skip', `turn ${turn}（本轮是对上一条 steer 的回应）`)
    return
  }
  // 本轮用户消息本身就是插件注入（不是真人输入）：绝不再触发新一轮检索，否则“指令搜指令”。
  if (lastUserSourceBySid.get(sid) === 'dsh-memory-palace') {
    lastUserCueBySid.delete(String(sid))
    recordEvent('recall-steer-skip', `turn ${turn}（本轮用户消息来自插件注入）`)
    return
  }
  const lastAt = Number(lastSteerSentAt.get(sid)) || 0
  if (strength !== 'forced' && Date.now() - lastAt < STEER_COOLDOWN_MS) {
    lastUserCueBySid.delete(String(sid))
    recordEvent('recall-steer-skip', `turn ${turn}（冷却中，距上次 steer ${Math.round((Date.now() - lastAt) / 1000)}s）`)
    return
  }
  // 模型本轮已经主动查过归档，就不要再发 steer 让下一轮重复查。
  if (retrievalState(sid)) {
    lastUserCueBySid.delete(String(sid))
    recordEvent('recall-steer-skip', `turn ${turn}（本轮已检索过，不重复催）`)
    return
  }
  const clamp = (n) => Math.min(Math.max(Number(n) || 1, 1), 5)
  const depth = clamp(cfg.recallBudgetRounds ?? cfg.recursionMaxDepth)
  const width = clamp(cfg.recallBudgetKeywords ?? cfg.recursionMaxWidth)
  const steer = (text) => {
    const msg = assertUserMessage({
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: `[记忆宫殿·系统注入] ${text}` }],
      source: { kind: 'dsh-memory-palace' },
    })
    agent.steer(msg)
    awaitingSteerReply.add(sid)
    lastSteerSentAt.set(sid, Date.now())
    recordEvent('recall-steer', `${strength} turn ${turn}`)
  }
  if (strength !== 'forced') {
    const cues = lastUserCueBySid.get(sid) || []
    if (!cues.length) return
    lastUserCueBySid.delete(sid)
    if (strength === 'low') {
      steer(`【系统指令 · 记忆回忆】用户提到旧事线索（${cues.join('/')}）。先调用 palace_summary 读最近归档摘要；摘要给出 turn/月/类别就优先用 palace_read 按它读原文，摘要不够定位再 palace_search；不要凭印象。`)
    } else if (strength === 'high') {
      steer(`【系统指令 · 记忆回忆】用户提到旧事线索（${cues.join('/')}）。先 palace_summary；摘要给出 turn/月/类别就优先用 palace_read 按它读原文，摘要不够定位再用 palace_search；每一轮递归都先 palace_summary，摘要给出 turn/月/类别就优先 palace_read，摘要不够定位再 palace_search；允许递归多轮，预算最多 ${depth} 轮、每轮 ${width} 个关键词（建议）。不要凭印象。`)
    } else {
      steer(`【系统指令 · 记忆回忆】用户提到旧事线索（${cues.join('/')}）。先 palace_summary；摘要给出 turn/月/类别就优先用 palace_read 按它读原文，摘要不够定位再用 palace_search；不要凭印象。`)
    }
    return
  }
  if (strength === 'forced') {
    if (recallForcedAt.get(sid) === turn) return
    recallForcedAt.set(sid, turn)
    steer(`【系统指令 · 记忆回忆】先用 palace_summary 按线索定位；摘要给出 turn/月/类别就优先用 palace_read 按它读原文；摘要不够定位再从用户这条消息里挑关键词，调用 palace_search 检索已归档原文（必要时加 all:true 扫全部命名空间）。`
      + `若用户消息里没有可检索的关键词或线索，就如实说没有可用线索、跳过检索，不要硬凑词。`
      + `若返回「归档记忆为空」就如实说没有记录，不要编造。检索后简短回答回忆到了什么。`
      + `每轮递归也先 palace_summary；摘要给出 turn/月/类别就优先 palace_read，摘要不够定位再 palace_search。递归预算：最多 ${depth} 轮、每轮最多 ${width} 个关键词（建议，非强制；插件不校验）。`)
    return
  }
  // 中/高/强制的“首条摘要”已改为 systemPrompt.context 前置注入（请求前生效），
  // 这里不再发 steer，避免“答完再注入导致模型二次回答”。
}

async function onTurnStopping(ctx, read, agent, turn) {
  {
    if (isSubagentSession(agent)) return // 子智能体不归档、不 steer
    if (isChatModeAgent(agent)) return // Chat 没有记忆工具，只保留自动热核注入
    const cwd = String(agent?.session?.header?.cwd ?? '')
    const sid0 = sessionIdOf(agent)
    const cfg = resolveConfig(read, cwd, sid0)
    const gate = gateState(cfg)
    if (!gate.active) {
      recordEvent('gate-off', gate.reasons.join(' / '))
      return
    }
    if (!isActiveFor(ctx, cfg, agent)) return
    // 每日一次：重建关系图谱（源数据比图新才真的写盘）。
    try {
      const nowD = new Date()
      const dayStr = `${nowD.getFullYear()}-${String(nowD.getMonth() + 1).padStart(2, '0')}-${String(nowD.getDate()).padStart(2, '0')}`
      const gs = loadGraphState(cfg)
      if (gs.day !== dayStr) {
        if (cfg.tagGraphEnabled && !isChatModeAgent(agent)) refreshTagGraph(cwd, cfg)
        saveGraphState(cfg, { day: dayStr, dirty: false })
      }
    } catch { /* 图刷新失败不影响对话 */ }
    // 每日一次：杂事老化、复审分流、trash 清理。
    try {
      const dn = new Date()
      const dayStr = `${dn.getFullYear()}-${String(dn.getMonth() + 1).padStart(2, '0')}-${String(dn.getDate()).padStart(2, '0')}`
      const st = readState(cwd, cfg.rootDirName, sid0)
      if (st[sid0]?.lastTriviaAgeDay !== dayStr && !isChatModeAgent(agent)) {
        await withSessionWriteLock(sid0, () => { ageTrivia(cfg) })
        st[sid0] = { ...(st[sid0] ?? {}), lastTriviaAgeDay: dayStr, lastTriviaAgeAt: fmtTime(Date.now()) }
        try { writeState(cwd, cfg.rootDirName, st, sid0) } catch { /* ignore */ }
      }
    } catch { /* 杂事老化失败不影响对话 */ }
    try { maybeElectFamily(agent, cfg, sid0) } catch (err) { recordEvent('family-election-error', String(err?.message ?? err)) }
    const every = Number(cfg.checkEveryTurns) || 5
    if (every < 1 || turn % every !== 0) return
    // 快路径：先只看计量，压力没到阈值就不解码日志（否则每 3 轮卡 5–10 秒）。
    const fast = measurePressureFast(ctx, agent, cfg)
    const threshold = Number(cfg.triggerPressure) || 0.6
    if (fast && fast.pressure < threshold) {
      const st = readState(cwd, cfg.rootDirName, sid0)
      st[sid0] = {
        ...(st[sid0] ?? {}),
        lastCheckTurn: turn,
        lastCheckAt: fmtTime(Date.now()),
        lastPressure: Number(fast.pressure.toFixed(3)),
        lastPressureSource: fast.source,
      }
      try { writeState(cwd, cfg.rootDirName, st, sid0) } catch { /* ignore */ }
      return
    }
    // 高压力快路径：不在这里全量解压日志（实测 10–15 秒），直接提示模型用 palace_turns 取范围后归档。
    // 真正归档时 palace_turns/palace_archive 才解码一次，检测本身保持秒级。
    if (fast && fast.pressure >= threshold) {
      const st = readState(cwd, cfg.rootDirName, sid0)
      const archivedThrough = Number(st[sid0]?.archivedThroughTurn) || 0
      const archivedMax = (Array.isArray(st[sid0]?.archivedRanges) ? st[sid0].archivedRanges : [])
        .reduce((max, r) => Math.max(max, Number(r?.[1]) || 0), archivedThrough)
      st[sid0] = {
        ...(st[sid0] ?? {}),
        lastCheckTurn: turn,
        lastCheckAt: fmtTime(Date.now()),
        lastPressure: Number(fast.pressure.toFixed(3)),
        lastPressureSource: fast.source,
      }
      try { writeState(cwd, cfg.rootDirName, st, sid0) } catch { /* ignore */ }
      if (!gate.steer) { recordEvent('steer-off', `injectNotice=${cfg.injectNotice} enableSteer=${cfg.enableSteer}`); return }
      const lastSteer = Number(st[sid0]?.lastSteerTurn ?? -99999)
      if (turn - lastSteer < Math.max(10, every * 2)) return
      const text =
        `【系统指令 · 记忆宫殿】会话上下文占用 ${(Math.min(fast.pressure, 9.99) * 100).toFixed(1)}%（窗口 ${cfg.contextWindowTokens} tokens），已超过阈值 ${(threshold * 100).toFixed(0)}%。`
        + `先调用 palace_turns(fromTurn=${archivedMax + 1}) 确认可归档轮次与保留边界，再用 palace_archive 的 segments=[{category, fromTurn, toTurn}, …] 归档；不要凭印象估 turn。`
        + `palace_turns 单次最多显示 80 行；范围更大就分段查看，不要只看前 80 行就归档。`
        + `归档前先读并遵守工具说明。`
        + `这是内部归档动作；归档完成后正常回复即可，归档结果由底部显示。`
      try {
        const message = assertUserMessage({
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: `[记忆宫殿·系统注入] ${text}` }],
          source: { kind: 'dsh-memory-palace' },
        })
        agent.steer(message)
        awaitingSteerReply.add(sid0)
        lastSteerSentAt.set(sid0, Date.now())
        st[sid0] = { ...(st[sid0] ?? {}), lastSteerTurn: turn, updatedAt: fmtTime(Date.now()) }
        writeState(cwd, cfg.rootDirName, st, sid0)
      } catch (err) {
        safeLog(ctx, 'steer skipped: ' + (err?.message ?? String(err)))
      }
      return
    }
    let loaded
    try {
      loaded = await (PLAN_INDEX_LIVE ? loadTurnSummaries(agent, cfg) : loadTurns(agent, cfg))
    } catch {
      return
    }
    const { sid, turns } = loaded
    if (!turns || turns.length === 0) return
    const state = readState(cwd, cfg.rootDirName, sid)
    const win = await effectiveWindow(agent, cfg)
    const { eligible, tailFrom } = planRange(turns, cfg, state, sid, win)
    const measured = measurePressure(ctx, agent, turns, win)
    const pressure = measured.pressure
    // 可观测性（P3-1）：先记检查点，再判可归档区间，避免“eligible 为空就什么都不留”。
    state[sid] = { ...(state[sid] ?? {}), lastCheckTurn: turn, lastCheckAt: fmtTime(Date.now()), lastPressure: Number(pressure.toFixed(3)), lastPressureSource: measured.source }
    writeState(cwd, cfg.rootDirName, state, sid)
    // 批量门槛：轮数够了，或者可归档文本量已经达到保留上限的一半（长轮次会话也能触发）。
    const minBatch = Math.max(1, Number(cfg.minBatchTurns) || 1)
    const capB = retentionCapBytes(cfg, win)
    const eligibleBytes = eligible.reduce((s, t) => s + turnBytes(t), 0)
    const byteGate = capB * (Number(cfg.batchByteFraction) || 0.5)
    if (eligible.length < minBatch && eligibleBytes < byteGate) return
    if (pressure < cfg.triggerPressure) return
    // 统一门：injectNotice / enableSteer 任一关掉就不主动提示（工具仍可用）。
    if (!gate.steer) { recordEvent('steer-off', `injectNotice=${cfg.injectNotice} enableSteer=${cfg.enableSteer}`); return }
    // 冷却：同一次归档没发生前，不重复催。否则每 checkEveryTurns 轮就弹一次，所有窗口都会刷屏。
    const lastSteer = Number(state[sid]?.lastSteerTurn ?? -99999)
    if (turn - lastSteer < Math.max(10, every * 2)) return
    const lo = eligible[0].turn
    const hi = eligible[eligible.length - 1].turn
    const kept = tailFrom < turns.length ? turns.length - tailFrom : 0
    const text =
      `【系统指令 · 记忆宫殿】会话上下文占用 ${(Math.min(pressure, 9.99) * 100).toFixed(1)}%（窗口 ${cfg.contextWindowTokens} tokens${measured.source === 'log-sum' ? '，日志估算' : '，DSH 计量'}），已超过阈值 ${(cfg.triggerPressure * 100).toFixed(0)}%。`
      + `先调用 palace_turns(fromTurn=${lo}, toTurn=${hi}) 看清每一轮装的是什么，再决定类别；turn 是日志事件序号，不要用“第几条消息”换算。`
      + `palace_turns 单次最多显示 80 行；范围更大就分段查看，不要只看前 80 行就归档。`
      + `归档前先读并遵守工具说明。`
      + `再用 palace_archive 的 segments=[{category, fromTurn, toTurn}, …] 逐段给类别。`
      + `逐轮判断每轮属于哪个类别（英文小写 slug），同一类别可以拆成多段；每个 turn 只能归一类，区间不要重叠。`
      + `同一次调用里，同一类别会写进同一个文件（超过单文件上限才分卷）。`
      + `还要带 summaries=[{category, text}, …]：每个类别只概述它那几轮的关键内容（200–800 字），**不要写区间之外的内容**，否则摘要会指向不存在的原文。`
      + `不要解释、不要复述原文、不要问我；归档完成后正常回复即可，归档结果由底部显示。`
      + `（最近 ${kept} 轮保留不动，不会被归档。）`
    try {
      // steer 要的是 UserMessage 对象；传裸字符串会写坏 inbox、让会话无法加载。
      const message = assertUserMessage({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: `[记忆宫殿·系统注入] ${text}` }],
        source: { kind: 'dsh-memory-palace' },
      })
      agent.steer(message)
      awaitingSteerReply.add(sid)
      lastSteerSentAt.set(sid, Date.now())
      state[sid] = { ...(state[sid] ?? {}), lastSteerTurn: turn, updatedAt: fmtTime(Date.now()) }
      writeState(cwd, cfg.rootDirName, state, sid)
    } catch (err) {
      safeLog(ctx, 'steer skipped: ' + (err?.message ?? String(err)))
    }
  }
}

/** 仅用于本地测试；不改变运行时行为。 */
export const __test = {
  loadEventsWithCache,
  loadTurns,
  loadTurnSummaries,
  turnIndexUsable,
  appendTurnSummaries,
  planRange,
  turnStats,
  verifyTurnCaches,
  turnSummary,
  makeTurnIndex,
  readTurnIndex,
  hashLogPrefix,
  writeForkArchiveLink,
  readForkLink,
  readForkChain,
  forkInheritedRanges,
  forkLinkStatus,
  filterSummaryByRanges,
  rangeIntersects,
  readState,
  existingArchiveCategories,
  archiveCategoriesInMonth,
  scanSummaryKeyword,
  candidateSummaryText,
  candidateSummaryPage,
  candidateSectionPage,
  registerSummaryTool,
  planManualArchive,
  archiveBoundaryFor,
  pruneOrphanChunks,
  writeChunks,
  coreDirFor,
  coreMigrationWarnings,
  parseCoreEntry,
  readCoreEntries,
  writeCoreEntry,
  removeCoreEntry,
  moveCoreEntry,
  coreReadText,
  coreInjectionText,
  coreDebugInfo,
  markCorePending,
  coreInjectState,
  bumpCoreTier,
  activeCoreTiers,
  resetCoreTiers,
  chooseForkName,
  ensureForkSession,
  autoCaptureHighConfidence,
  enqueueSoftSteer,
  drainSoftSteer,
  recallCueText,
  maybeRecallSteer,
}
