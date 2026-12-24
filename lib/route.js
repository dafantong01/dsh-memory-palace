import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolveSessionLog } from './archive.js'
import { clipCodePoints } from './text-safe.js'

function hasAnyMarkdown(dir) {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    for (const e of entries) {
      if (e.isFile() && e.name.endsWith('.md')) return true
      if (e.isDirectory() && hasAnyMarkdown(path.join(dir, e.name))) return true
    }
  } catch { /* missing directory */ }
  return false
}

function packageVersion() {
  try {
    const p = fileURLToPath(new URL('../package.json', import.meta.url))
    return JSON.parse(fs.readFileSync(p, 'utf8')).version || '0.0.0'
  } catch {
    return '0.0.0'
  }
}

function compareSemver(a, b) {
  const parse = (v) => String(v).split('-')[0].split('.').map((x) => Number(x) || 0)
  const pa = parse(a)
  const pb = parse(b)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d !== 0) return d
  }
  return 0
}

const PKG_NAME = '@dafantong01/dsh-memory-palace'
const UPDATE_TTL_MS = 10 * 60 * 1000
const UPDATE_TIMEOUT_MS = 120000
const UPDATE_OUTPUT_BYTES = 4 * 1024 * 1024
let updateCache = { at: 0, value: null }

function profileContextOf(value) {
  if (typeof value !== 'object' || value === null) return undefined
  const p = value
  return ['name', 'dir', 'installAnchor', 'cwd', 'home'].every((k) => typeof p[k] === 'string') ? p : undefined
}

async function pluginCommandFor(ctx) {
  const profile = profileContextOf(ctx?.get?.('profileContext'))
  if (!profile) return undefined
  try {
    const operations = await import('@deepseek-ai/dsh-plugin-manager/operations')
    if (typeof operations.runPluginCommand !== 'function') return undefined
    return (args) => operations.runPluginCommand({
      profile: profile.name,
      dir: profile.dir,
      installAnchor: profile.installAnchor,
      cwd: profile.cwd,
      home: profile.home,
    }, args, {
      execution: 'service',
      ...(profile.packageManager ?? {}),
      outputBytes: UPDATE_OUTPUT_BYTES,
      activateNewBundles: false,
      idleTimeoutMs: UPDATE_TIMEOUT_MS,
      signal: AbortSignal.timeout(UPDATE_TIMEOUT_MS),
    })
  } catch {
    return undefined
  }
}

function installSourceOf(ctx) {
  try {
    const profile = profileContextOf(ctx?.get?.('profileContext'))
    if (!profile) return ''
    const pkg = JSON.parse(fs.readFileSync(path.join(profile.dir, 'package.json'), 'utf8'))
    const spec = String(pkg?.dependencies?.[PKG_NAME] || '')
    if (spec.startsWith('file:')) return '本地包'
    if (spec.startsWith('github:') || spec.startsWith('git+')) return 'GitHub'
    return spec ? 'npm' : ''
  } catch { return '' }
}

async function releaseNotes(version) {
  const tag = `v${String(version || '').replace(/^v/, '')}`
  try {
    const res = await fetch(`https://api.github.com/repos/dafantong01/dsh-memory-palace/releases/tags/${tag}`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'dsh-memory-palace' },
      signal: AbortSignal.timeout(4000),
    })
    if (!res.ok) return ''
    const data = await res.json()
  return clipCodePoints(data?.body || '', 8000)
  } catch { return '' }
}

function releaseFeature(body) {
  const picked = []
  let take = false
  for (const line of String(body || '').split('\n')) {
    if (/^##\s/.test(line)) {
      take = /新功能|修复|变更|✨|🐛/.test(line)
      continue
    }
    if (take && /^[-*]\s/.test(line)) picked.push(line.replace(/^[-*]\s*/, '').trim())
    if (picked.length >= 4) break
  }
  return picked.join('\n')
}

async function checkUpdate(force = false, ctx) {
  if (!force && updateCache.value && Date.now() - updateCache.at < UPDATE_TTL_MS) return updateCache.value
  const currentVersion = packageVersion()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 6000)
  try {
    const res = await fetch('https://registry.npmjs.org/%40dafantong01%2Fdsh-memory-palace/latest', {
      signal: controller.signal,
      headers: { accept: 'application/json' },
    })
    if (!res.ok) throw new Error(`npm registry HTTP ${res.status}`)
    const data = await res.json()
    const latestVersion = typeof data?.version === 'string' ? data.version : currentVersion
    const hasUpdate = compareSemver(latestVersion, currentVersion) > 0
    let currentBody = ''
    let latestBody = ''
    if (hasUpdate) {
      const [cur, lat] = await Promise.all([releaseNotes(currentVersion), releaseNotes(latestVersion)])
      currentBody = cur
      latestBody = lat
    }
    const value = {
      ok: true, currentVersion, latestVersion, hasUpdate,
      installSource: installSourceOf(ctx), checkedAt: Date.now(),
      pluginName: 'dsh-memory-palace',
      currentFeature: releaseFeature(currentBody),
      latestFeature: releaseFeature(latestBody),
      updateNotes: latestBody,
    }
    updateCache = { at: Date.now(), value }
    return value
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err), currentVersion, latestVersion: currentVersion, hasUpdate: false, installSource: installSourceOf(ctx), checkedAt: Date.now() }
  } finally {
    clearTimeout(timer)
  }
}

async function installUpdate(ctx, version) {
  const pm = ctx?.get?.('pluginManager') || ctx?.get?.('plugin-manager')
  if (!pm || typeof pm.installBundle !== 'function') {
    return { ok: false, code: 'unavailable', error: '宿主没有 pluginManager.installBundle；请用插件市场或 dsh plugin add 更新。' }
  }
  const check = await checkUpdate(false, ctx)
  const target = String(version || check.latestVersion || '').trim()
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(target)) return { ok: false, code: 'invalid-version', error: `版本号不合法：${target || '(空)'}` }
  const currentVersion = packageVersion()
  if (compareSemver(target, currentVersion) <= 0) return { ok: false, code: 'not-newer', error: `目标版本 ${target} 不高于当前 ${currentVersion}` }
  const spec = `${PKG_NAME}@${target}`
  const bundleVersion = async () => {
    try {
      const list = await pm.listBundles()
      return (Array.isArray(list) ? list : []).find((b) => b?.name === PKG_NAME)?.version
    } catch { return undefined }
  }
  try {
    let result = await pm.installBundle(spec, { enabled: false })
    let actual = await bundleVersion()
    if (actual === undefined) actual = packageVersion()
    const alreadyInstalled = result?.application === 'failed' && result?.error?.code === 'already-installed'
    if (!alreadyInstalled && (result?.application === 'failed' || result?.application === 'cancelled')) {
      return { ok: false, code: 'install-failed', error: `宿主安装失败：${result?.error?.message || result?.application}`, result }
    }
    if (compareSemver(actual, target) !== 0) {
      const command = await pluginCommandFor(ctx)
      if (!command) {
        return {
          ok: false,
          code: 'version-mismatch',
          error: `安装接口没有生效（实际 ${actual}，目标 ${target}），且宿主没有可用的插件命令；请退出后执行 dsh plugin add ${spec}。`,
          currentVersion,
          version: actual,
          result,
        }
      }
      const out = await command(['add', spec, '--save-exact'])
      if ((out?.incompatible?.length ?? 0) > 0 || out?.exitCode !== 0 || out?.timedOut === true) {
        return { ok: false, code: 'install-failed', error: `dsh plugin add ${spec} 失败`, result: out }
      }
      result = out
      actual = await bundleVersion()
      if (actual === undefined) actual = packageVersion()
    }
    if (compareSemver(actual, target) !== 0) {
      return {
        ok: false,
        code: 'version-mismatch',
        error: `安装后实际版本仍是 ${actual}，没有更新到 ${target}。请退出后执行 dsh plugin add ${spec}。`,
        currentVersion,
        version: actual,
        result,
      }
    }
    updateCache = { at: 0, value: null }
    return { ok: true, currentVersion, version: actual, application: 'restart-required', result }
  } catch (err) {
    return { ok: false, code: 'install-failed', error: String(err?.message ?? err) }
  }
}

/**
 * 找会话所属工作区：优先活跃 agent，否则从会话日志头部的 session 事件里读。
 * 非活跃会话也要能改配置，所以不能只依赖 ctx.agents。
 * 日志扫描走 index.js 的 scanSessionLog（带 mtime+size 缓存），避免页签一次 GET 解压两遍。
 */
async function resolveTarget(ctx, sessionId, logScan, peekSessionCwd) {
  const agent = sessionId ? ctx.agents?.get?.(sessionId) : undefined
  const liveCwd = String(agent?.session?.header?.cwd ?? '')
  if (liveCwd) return { agent, cwd: liveCwd, win: null }
  const logPath = sessionId ? resolveSessionLog(sessionId) : null
  if (!logPath) return { agent: undefined, cwd: '', win: null }
  // 启动快路径：只读日志头部的 session 事件，避免为了 cwd 全量解压大日志。
  if (typeof peekSessionCwd === 'function') {
    const fastCwd = await peekSessionCwd(logPath)
    if (fastCwd) return { agent: undefined, cwd: fastCwd, win: null }
  }
  try {
    const scan = typeof logScan === 'function' ? await logScan(logPath) : { cwd: '', win: null }
    return { agent: undefined, cwd: scan.cwd || '', win: scan.win ?? null }
  } catch {
    return { agent: undefined, cwd: '', win: null }
  }
}

/** 读取请求体（上限 64 KB）。 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    req.setEncoding('utf8')
    let body = ''
    let bytes = 0
    let done = false
    const fail = (err) => { if (!done) { done = true; reject(err) } }
    req.on('data', (c) => {
      if (done) return
      body += c
      bytes += Buffer.byteLength(c, 'utf8')
      if (bytes > 65536) fail(new Error('body too large'))
    })
    req.on('end', () => {
      if (done) return
      done = true
      try { resolve(body ? JSON.parse(body) : {}) } catch { reject(new Error('invalid JSON')) }
    })
    req.on('error', fail)
  })
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

/** 归档总量：索引里的行数与字节数（只统计，不清理）。 */
function stripBom(s) {
  return String(s ?? '').replace(/^\uFEFF/, '')
}

function archiveTotals(dir) {
  const idx = path.join(dir, 'index.jsonl')
  if (!fs.existsSync(idx)) return { count: 0, bytes: 0 }
  let count = 0
  let bytes = 0
  for (const line of stripBom(fs.readFileSync(idx, 'utf8')).split('\n')) {
    if (!line.trim()) continue
    try {
      const r = JSON.parse(line)
      count += 1
      bytes += Number(r.bytes) || 0
    } catch { /* ignore */ }
  }
  return { count, bytes }
}

/** 最近 20 条归档索引。 */
function recentArchives(dir, limit = 20) {
  const idx = path.join(dir, 'index.jsonl')
  if (!fs.existsSync(idx)) return []
  const lines = stripBom(fs.readFileSync(idx, 'utf8')).trim().split('\n').slice(-limit)
  const out = []
  for (const line of lines) {
    try { out.push(JSON.parse(line)) } catch { /* ignore */ }
  }
  return out.reverse()
}

/**
 * /api/memory-palace
 *   GET  ?sessionId=...            读状态 + 最近归档
 *   POST { sessionId, action, values }  切开关 / 改阈值
 */
export function createMemoryPalaceRoute({ ctx, read, resolveConfig, readState, writeState, effectiveWindow, turnStats, verifyCaches, migrationWarnings, peekSessionCwd, archive, requestArchive, ns, getEvents, gateState, logScan, log, coreDebug, coreList, coreWrite, coreRemove, coreMove, confirmToken, docsList, docsSearch, docsRead, docsCreate, docsUpdate, docsTransfer, docsAttachmentAdd, docsAttachmentAddPath, docsAttachmentRemove, docsAttachmentPath, docsRemove, docsReminderList, docsReminderSave, docsReminderDelete, docsReminderToggle, triviaList, triviaWrite, triviaUpdate, triviaRemove, triviaKeep, tagGraphQuery, familyStatus, familyRoot, familyRestoreRoot, familyJoin, familyTakeover, familyDetach, familyAbdicate, familyDissolve, familyTransfer, familyRebuild, familyCleanFormerCore, familyRenameFolder, familyRenameName, corePending, coreInjectState, coreInjectPreview, ensureFork, ensureForkBySid, coreCandidates, coreCandidateAccept, coreCandidateDismiss, projectsList, projectSet, summaryCandidateFloor, isChatModeSession, refreshToolRestriction }) {
  return async function handler(req, res) {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sessionId = url.searchParams.get('sessionId') ?? ''
      // 两段式：默认返回“轻量视图”（不含统计、不解码日志），页签先秒开；
      // 客户端随后用 stats=1 再请求一次异步补统计。
      const wantsStats = url.searchParams.get('stats') === '1'
      const forceStats = url.searchParams.get('fresh') === '1'
      if (req.method === 'GET') {
        const action = url.searchParams.get('action')
        if (action === 'check-update') {
          return json(res, 200, await checkUpdate(false, ctx))
        }
        const target = await resolveTarget(ctx, sessionId, logScan, peekSessionCwd)
        const { agent, cwd } = target
        if (!cwd) return json(res, 404, { error: 'session not found' })
        if (typeof ensureFork === 'function') ensureFork(agent)
        if (typeof ensureForkBySid === 'function') await ensureForkBySid(cwd, sessionId)
        const cfg = resolveConfig(read, cwd, sessionId)
        if (action === 'verify-cache') {
          if (typeof verifyCaches !== 'function') return json(res, 501, { ok: false, error: 'verify cache unavailable' })
          const r = await verifyCaches(sessionId, cwd, cfg)
          return json(res, r.ok ? 200 : 500, r)
        }
        if (action === 'core-debug') {
          if (typeof coreDebug !== 'function') return json(res, 501, { ok: false, error: 'core debug unavailable' })
          return json(res, 200, { ok: true, ...coreDebug(cwd, cfg) })
        }
        if (action === 'core-list') {
          if (typeof coreList !== 'function') return json(res, 501, { ok: false, error: 'core list unavailable' })
          const section = String(url.searchParams.get('section') || 'all')
          const r = coreList(cwd, cfg, section)
          return json(res, r.ok ? 200 : 400, r)
        }
        if (action === 'docs-list') {
          if (typeof docsList !== 'function') return json(res, 501, { ok: false, error: 'docs list unavailable' })
          const statesRaw = url.searchParams.get('states')
          const states = statesRaw === null ? undefined : statesRaw.split(',').map((s) => s.trim()).filter((s) => ['enabled', 'disabled', 'archived'].includes(s))
          const r = docsList(cwd, cfg, {
            sid: sessionId,
            scope: url.searchParams.get('scope') || '',
            includeArchived: url.searchParams.get('includeArchived') === '1',
            states,
            limit: Number(url.searchParams.get('limit') || 50),
            offset: Number(url.searchParams.get('offset') || 0),
          })
          return json(res, r.ok ? 200 : 400, { ...r, docFilters: cfg.docFilters })
        }
        if (action === 'docs-search') {
          if (typeof docsSearch !== 'function') return json(res, 501, { ok: false, error: 'docs search unavailable' })
          const r = docsSearch(cwd, cfg, String(url.searchParams.get('query') || ''), {
            sid: sessionId,
            includeArchived: url.searchParams.get('includeArchived') === '1',
            limit: Number(url.searchParams.get('limit') || 20),
            offset: Number(url.searchParams.get('offset') || 0),
            tag: url.searchParams.get('tag') || undefined,
            projectLabel: url.searchParams.get('projectLabel') || undefined,
          })
          return json(res, r.ok ? 200 : 400, r)
        }
        if (action === 'doc-asset') {
          if (typeof docsAttachmentPath !== 'function') return json(res, 501, { ok: false, error: 'doc attachment unavailable' })
          const r = docsAttachmentPath(cwd, cfg, String(url.searchParams.get('id') || ''), String(url.searchParams.get('assetId') || ''))
          if (!r.ok) return json(res, r.code === 'missing' ? 404 : 400, r)
          if (r.kind === 'url') return json(res, 400, { ok: false, error: '链接型附件不能按文件读取' })
          try {
            const stat = fs.statSync(r.path)
            const imageInline = /^image\/(png|jpeg|webp|gif)$/i.test(String(r.mime || ''))
            const ext = path.extname(r.path).toLowerCase()
            const videoMime = { '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.m4v': 'video/x-m4v' }[ext] || ''
            const inline = imageInline || Boolean(videoMime)
            let start = 0
            let end = stat.size - 1
            let partial = false
            const range = String(req.headers.range || '')
            if (range) {
              const m = range.match(/^bytes=(\d*)-(\d*)$/)
              if (!m) return json(res, 416, { ok: false, error: 'invalid range' })
              if (m[1]) start = Number(m[1])
              if (m[2]) end = Math.min(Number(m[2]), stat.size - 1)
              if (!m[1] && m[2]) { start = Math.max(0, stat.size - Number(m[2])); end = stat.size - 1 }
              if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || start >= stat.size) {
                res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` })
                return res.end()
              }
              partial = true
            }
            const headers = {
              'Content-Type': imageInline ? r.mime : (videoMime || 'application/octet-stream'),
              'Content-Length': end - start + 1,
              'Content-Disposition': inline ? 'inline' : 'attachment',
              'Content-Security-Policy': "default-src 'none'; sandbox",
              'Cache-Control': 'private, max-age=60',
              'Accept-Ranges': 'bytes',
              'X-Content-Type-Options': 'nosniff',
            }
            if (partial) headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`
            res.writeHead(partial ? 206 : 200, headers)
            const stream = fs.createReadStream(r.path, partial ? { start, end } : undefined)
            stream.on('error', () => { try { res.destroy() } catch { /* ignore */ } })
            stream.pipe(res)
          } catch (err) {
            return json(res, 404, { ok: false, error: String(err?.message || err) })
          }
          return
        }
        if (action === 'trivia-list') {
          if (typeof triviaList !== 'function') return json(res, 501, { ok: false, error: 'trivia unavailable' })
          return json(res, 200, triviaList(cwd, cfg, {
            limit: Number(url.searchParams.get('limit') || 50),
            offset: Number(url.searchParams.get('offset') || 0),
            q: url.searchParams.get('q') || '',
            filter: url.searchParams.get('filter') || 'all',
          }))
        }
        if (action === 'tag-graph') {
          if (typeof tagGraphQuery !== 'function') return json(res, 501, { ok: false, error: 'tag graph unavailable' })
          const r = tagGraphQuery(cwd, cfg, {
            tag: url.searchParams.get('tag') || '',
            keyword: url.searchParams.get('keyword') || '',
            scope: url.searchParams.get('scope') || 'all',
            depth: Number(url.searchParams.get('depth') || 1),
            limit: Number(url.searchParams.get('limit') || 20),
          })
          return json(res, r.ok === false ? 400 : 200, r)
        }
        if (action === 'doc-reminders') {
          if (typeof docsReminderList !== 'function') return json(res, 501, { ok: false, error: 'doc reminders unavailable' })
          const r = docsReminderList(cwd, cfg)
          const docId = String(url.searchParams.get('docId') || '')
          const reminders = docId && r.ok !== false ? (r.reminders || []).filter((x) => x.docId === docId) : r.reminders
          return json(res, r.ok === false ? 400 : 200, { ...r, reminders })
        }
        if (action === 'docs-read') {
          if (typeof docsRead !== 'function') return json(res, 501, { ok: false, error: 'docs read unavailable' })
          const r = docsRead(cwd, cfg, String(url.searchParams.get('id') || ''), {
            sid: sessionId,
            maxChars: url.searchParams.get('maxChars'),
            offset: url.searchParams.get('offset'),
          })
          return json(res, r.ok ? 200 : 404, r)
        }
        if (action === 'family-status') {
          if (typeof familyStatus !== 'function') return json(res, 501, { ok: false, error: 'family unavailable' })
        const r = await familyStatus(cwd, sessionId)
          return json(res, r.ok ? 200 : 400, r)
        }
        if (action === 'core-inject-state') {
          if (typeof coreInjectState !== 'function') return json(res, 501, { ok: false, error: 'core inject state unavailable' })
          return json(res, 200, coreInjectState(cwd, cfg, sessionId))
        }
        if (action === 'core-candidates') {
          if (typeof coreCandidates !== 'function') return json(res, 501, { ok: false, error: 'core candidates unavailable' })
          return json(res, 200, coreCandidates(cwd, cfg, sessionId))
        }
        if (action === 'projects-list') {
          if (typeof projectsList !== 'function') return json(res, 501, { ok: false, error: 'projects unavailable' })
          return json(res, 200, projectsList(cwd, cfg))
        }
        const nsDir = cfg.dir || path.join(cwd, cfg.rootDirName)
        const win = wantsStats
          ? ((agent && effectiveWindow ? await effectiveWindow(agent, cfg) : target.win) || cfg.contextWindowTokens)
          : cfg.contextWindowTokens
        const state = readState(cwd, cfg.rootDirName, sessionId)
        const s = state[sessionId] ?? {}
        const stats = wantsStats && turnStats ? await turnStats(sessionId, cwd, cfg, forceStats) : null
        const summaryFloor = typeof summaryCandidateFloor === 'function' ? summaryCandidateFloor(cwd, cfg, sessionId) : 0
        return json(res, 200, {
          partial: !wantsStats,
          workspace: cwd,
          sessionId,
          chatMode: typeof isChatModeSession === 'function' ? await isChatModeSession(sessionId) : false,
          name: cfg.name || '',
          folder: cfg.folder,
          nsMismatch: Boolean(cfg.nsMismatch),
          nsLabel: `${cfg.rootDirName}/${cfg.folder}`,
          migrationWarnings: typeof migrationWarnings === 'function' ? migrationWarnings(cwd, cfg) : [],
          enabled: cfg.enabled,
          globalEnabled: cfg.globalEnabled,
          sessionEnabled: cfg.sessionEnabled,
          active: Boolean(cfg.enabled && cfg.sessionEnabled && cfg.name),
          triggerPressure: cfg.triggerPressure,
          contextWindowTokens: win,
          contextWindowSource: 'auto',
          checkEveryTurns: cfg.checkEveryTurns,
          cacheVerifyEvery: cfg.cacheVerifyEvery,
          minBatchTurns: cfg.minBatchTurns,
          retainBytes: cfg.retainBytes,
          retainFraction: cfg.retainFraction,
          batchByteFraction: cfg.batchByteFraction,
          retentionCapBytes: Math.round((win || 0) * (Number(cfg.retainFraction) || 0) * 3),
          retentionCapTokens: Math.round((win || 0) * (Number(cfg.retainFraction) || 0)),
          maxFileBytes: cfg.maxFileBytes,
          selfNameSlug: cfg.selfNameSlug,
          enableSteer: cfg.enableSteer,
          includeReasoning: cfg.includeReasoning,
          compactAfterArchive: cfg.compactAfterArchive === true,
          archiveTailTurns: cfg.archiveTailTurns,
          triviaEnabled: cfg.triviaEnabled !== false,
          triviaMaxPerTurn: cfg.triviaMaxPerTurn ?? 2,
          triviaMaxPerDay: cfg.triviaMaxPerDay ?? 20,
          triviaMentionHint: cfg.triviaMentionHint === true,
  triviaAutoRecall: cfg.triviaAutoRecall !== false,
  triviaAutoCapture: cfg.triviaAutoCapture !== false,
  triviaCandidateReview: cfg.triviaCandidateReview === true,
  triviaEntityProvider: ['off', 'remote'].includes(cfg.triviaEntityProvider) ? cfg.triviaEntityProvider : 'off',
  triviaEntityEndpoint: String(cfg.triviaEntityEndpoint || ''),
  triviaEntityModel: String(cfg.triviaEntityModel || ''),
  triviaEntityKeySet: Boolean(cfg.triviaEntityKey),
  triviaAutoReview: cfg.triviaAutoReview !== false,
  triviaInterest: Number(cfg.triviaInterest) || 5,
          tagGraphEnabled: cfg.tagGraphEnabled !== false,
          summaryFallback: cfg.summaryFallback || 'own-then-family',
          summaryCandidateLimitEnabled: cfg.summaryCandidateLimitEnabled !== false,
          summaryCandidateLimit: cfg.summaryCandidateLimit,
          summaryCandidateExtra: cfg.summaryCandidateExtra,
          summaryCandidatePerMonth: cfg.summaryCandidatePerMonth,
          summaryCandidateFloor: summaryFloor,
          summaryCandidateCap: cfg.summaryCandidateLimitEnabled ? summaryFloor + Number(cfg.summaryCandidateExtra || 0) : null,
          coreInjection: cfg.coreInjection,
          coreInjectionSetting: cfg.coreInjectionSetting || cfg.coreInjection,
          coreInjectionBudget: cfg.coreInjectionBudget,
          coreTierImportantTurns: cfg.coreTierImportantTurns,
          coreTierImportantTokens: cfg.coreTierImportantTokens,
          coreTierNormalTurns: cfg.coreTierNormalTurns,
          coreTierNormalTokens: cfg.coreTierNormalTokens,
          coreConfirmToken: confirmToken || '',
          familyId: cfg.familyId || '',
          familyRole: cfg.familyRole || 'independent',
          familyStatus: cfg.familyStatus || '',
          coreReadOnly: Boolean(cfg.coreReadOnly),
          coreFolder: cfg.coreFolder || '',
          searchTurnLimit: cfg.searchTurnLimit,
          groupByTurn: cfg.groupByTurn !== false,
          injectNotice: cfg.injectNotice !== false,
          recallStrength: cfg.recallStrength,
          recursionMaxDepth: cfg.recursionMaxDepth,
          recursionMaxWidth: cfg.recursionMaxWidth,
          recallBudgetRounds: cfg.recallBudgetRounds,
          recallBudgetKeywords: cfg.recallBudgetKeywords,
          recallPolicyText: (() => {
            const d = Math.min(Math.max(Number(cfg.recursionMaxDepth) || 1, 1), 5)
            const w = Math.min(Math.max(Number(cfg.recursionMaxWidth) || 1, 1), 5)
            switch (cfg.recallStrength) {
              case 'off': return '只归档，不读记忆；不注入任何回忆提示'
              case 'medium': return '摘要→检索→原文；启动后首条消息先读最近摘要；不递归'
              case 'high': return `同中，允许主动递归（≤${d} 轮、每轮 ≤${w} 个关键词）`
              case 'forced': return `每条消息后强制检索并简短回报；无归档则如实说没有记录（递归 ≤${d} 轮、每轮 ≤${w} 个关键词）`
              default: return '先读摘要，必要时再读原文；不递归、无额外注入'
            }
          })(),
          enableSteer: cfg.enableSteer !== false,
          events: typeof getEvents === 'function' ? getEvents() : [],
          gate: typeof gateState === 'function' ? gateState(cfg) : null,
          rootDirName: cfg.rootDirName,
          lastCheckTurn: s.lastCheckTurn ?? null,
          lastCheckAt: s.lastCheckAt ?? null,
          lastPressure: s.lastPressure ?? null,
          lastPressureSource: s.lastPressureSource ?? null,
          lastArchiveRange: s.lastArchiveRange ?? null,
          lastArchiveAt: s.lastArchiveAt ?? null,
          stats,
          archives: recentArchives(nsDir),
          totals: archiveTotals(nsDir),
        })
      }
      if (req.method === 'POST') {
        // 本机 API 的写入口：只接受 JSON POST，并拒绝跨站来源，避免任意网页 CSRF 写入。
        const ct = String(req.headers['content-type'] ?? '').toLowerCase()
        if (!ct.startsWith('application/json')) {
          return json(res, 415, { error: 'content-type must be application/json' })
        }
        const origin = req.headers.origin
        if (origin) {
          try {
            const u = new URL(origin)
            if (u.host !== req.headers.host) return json(res, 403, { error: 'cross-origin request rejected' })
          } catch {
            return json(res, 403, { error: 'invalid origin' })
          }
        }
        const site = String(req.headers['sec-fetch-site'] ?? '').toLowerCase()
        if (site && site !== 'same-origin' && site !== 'none') {
          return json(res, 403, { error: 'cross-site request rejected' })
        }
        const body = await readBody(req)
        const sid = String(body.sessionId ?? '')
        const { agent, cwd } = await resolveTarget(ctx, sid, logScan, peekSessionCwd)
        const subHeader = agent?.session?.header ?? {}
        const isSubagent = Number(subHeader.delegationDepth ?? 0) > 0
          || Boolean(subHeader.parentSessionId)
          || subHeader.subagent === true
          || String(subHeader.id ?? '').startsWith('subagent-')
        if (!cwd) return json(res, 404, { error: 'session not found' })
        if (typeof ensureFork === 'function') ensureFork(agent)
        if (typeof ensureForkBySid === 'function') await ensureForkBySid(cwd, sid)
        const cfg = resolveConfig(read, cwd, sid)
        const nsDir0 = cfg.dir || path.join(cwd, cfg.rootDirName)
        if (body.action === 'perf-log') {
          try {
            const dir = path.join(cwd, cfg.rootDirName, '.perf', String(sid || 'unknown'))
            fs.mkdirSync(dir, { recursive: true })
            fs.appendFileSync(path.join(dir, 'perf.jsonl'), JSON.stringify({
              at: new Date().toISOString(),
              sessionId: sid,
              event: String(body.event || ''),
              ms: Number(body.ms) || 0,
              detail: body.detail && typeof body.detail === 'object' ? body.detail : undefined,
            }) + '\n', 'utf8')
          } catch { /* 计时日志失败不影响页签 */ }
          return json(res, 200, { ok: true })
        }
        if (body.action === 'core-write') {
          if (typeof coreWrite !== 'function') return json(res, 501, { ok: false, error: 'core write unavailable' })
          const r = await coreWrite(cwd, cfg, { ...body, source: 'user' }, sid)
          return json(res, r.ok ? 200 : (r.code === 'conflict' ? 409 : 400), r)
        }
        if (body.action === 'core-inject-preview') {
          if (typeof coreInjectPreview !== 'function') return json(res, 501, { ok: false, error: 'core inject preview unavailable' })
          return json(res, 200, { ok: true, text: String(coreInjectPreview(cwd, cfg, sessionId) ?? '') })
        }
        if (body.action === 'core-candidate-accept') {
          if (typeof coreCandidateAccept !== 'function') return json(res, 501, { ok: false, error: 'candidate accept unavailable' })
          const r = coreCandidateAccept(cwd, cfg, sid, String(body.id || ''))
          return json(res, r.ok ? 200 : 400, r)
        }
        if (body.action === 'core-candidate-dismiss') {
          if (typeof coreCandidateDismiss !== 'function') return json(res, 501, { ok: false, error: 'candidate dismiss unavailable' })
          const r = coreCandidateDismiss(cwd, cfg, sid, String(body.id || ''))
          return json(res, 200, r)
        }
        if (body.action === 'projects-set') {
          if (typeof projectSet !== 'function') return json(res, 501, { ok: false, error: 'projects unavailable' })
          const r = projectSet(cwd, cfg, body.label, body.enabled !== false)
          return json(res, r.ok ? 200 : 400, r)
        }
        if (body.action === 'core-move') {
          if (typeof coreMove !== 'function') return json(res, 501, { ok: false, error: 'core move unavailable' })
          const needsConfirm = body.from === 'rules'
          const confirmed = Boolean(confirmToken) && req.headers['x-memory-palace-confirm'] === confirmToken
          if (needsConfirm && !confirmed) {
            return json(res, 403, { ok: false, error: 'rules 的转移需要页签确认令牌；HTTP 直连不能绕过。' })
          }
          const r = await coreMove(cwd, cfg, body.id, body.from, body.to, needsConfirm && confirmed, sid)
          return json(res, r.ok ? 200 : 400, r)
        }
        if (body.action === 'core-remove') {
          if (typeof coreRemove !== 'function') return json(res, 501, { ok: false, error: 'core remove unavailable' })
          const needsConfirm = body.board === 'rules' || String(body.id || '').startsWith('rules-')
          const confirmed = Boolean(confirmToken) && req.headers['x-memory-palace-confirm'] === confirmToken
          if (needsConfirm && !confirmed) {
            return json(res, 403, { ok: false, error: 'rules 删除需要页签确认令牌；HTTP 直连不能绕过。' })
          }
          const r = await coreRemove(cwd, cfg, body.id, body.board, needsConfirm && confirmed, sid)
          return json(res, r.ok ? 200 : 400, r)
        }
        if (body.action === 'core-pending') {
          if (typeof corePending !== 'function') return json(res, 501, { ok: false, error: 'core pending unavailable' })
          const r = corePending(cwd, cfg, body.id, body.board)
          return json(res, r.ok ? 200 : 400, r)
        }
        if (body.action === 'docs-create') {
          if (typeof docsCreate !== 'function') return json(res, 501, { ok: false, error: 'docs create unavailable' })
          const input = { ...body, body: body.content ?? body.body }
          const r = await docsCreate(cwd, cfg, sid, input)
          return json(res, r.ok ? 200 : 400, r)
        }
        if ((body.action.startsWith('doc-reminder-') || body.action.startsWith('trivia-')) && isSubagent) {
          return json(res, 403, { ok: false, error: '子代理不能操作杂事或提醒', code: 'forbidden' })
        }
        if (body.action === 'trivia-write') {
          if (typeof triviaWrite !== 'function') return json(res, 501, { ok: false, error: 'trivia unavailable' })
          const r = await triviaWrite(cwd, cfg, sid, { text: body.text, tags: body.tags })
          return json(res, r.ok ? 200 : 400, r)
        }
        if (body.action === 'trivia-update') {
          if (typeof triviaUpdate !== 'function') return json(res, 501, { ok: false, error: 'trivia unavailable' })
          const r = await triviaUpdate(cwd, cfg, sid, { id: body.id, text: body.text, tags: body.tags, entities: body.entities })
          return json(res, r.ok ? 200 : 400, r)
        }
        if (body.action === 'trivia-remove') {
          if (typeof triviaRemove !== 'function') return json(res, 501, { ok: false, error: 'trivia unavailable' })
          const r = await triviaRemove(cwd, cfg, sid, body.id)
          return json(res, r.ok ? 200 : 400, r)
        }
        if (body.action === 'trivia-keep') {
          if (typeof triviaKeep !== 'function') return json(res, 501, { ok: false, error: 'trivia unavailable' })
          const r = await triviaKeep(cwd, cfg, sid, body.id)
          return json(res, r.ok ? 200 : 400, r)
        }
        if (body.action === 'doc-reminder-save') {
          if (typeof docsReminderSave !== 'function') return json(res, 501, { ok: false, error: 'doc reminders unavailable' })
          const r = await docsReminderSave(cwd, cfg, sid, {
            id: body.id,
            docId: body.docId,
            action: body.reminderAction || body.actionKind || body.actionName,
            freeText: body.freeText,
            trigger: body.trigger,
            enabled: body.enabled,
            repeat: body.repeat,
          })
          return json(res, r.ok ? 200 : 400, r)
        }
        if (body.action === 'doc-reminder-delete') {
          if (typeof docsReminderDelete !== 'function') return json(res, 501, { ok: false, error: 'doc reminders unavailable' })
          const r = await docsReminderDelete(cwd, cfg, sid, body.id)
          return json(res, r.ok ? 200 : 400, r)
        }
        if (body.action === 'doc-reminder-toggle') {
          if (typeof docsReminderToggle !== 'function') return json(res, 501, { ok: false, error: 'doc reminders unavailable' })
          const r = await docsReminderToggle(cwd, cfg, sid, body.id, body.enabled !== false)
          return json(res, r.ok ? 200 : 400, r)
        }
        if (body.action === 'doc-attachment-add') {
          if (typeof docsAttachmentAdd !== 'function') return json(res, 501, { ok: false, error: 'doc attachment unavailable' })
          const r = await docsAttachmentAdd(cwd, cfg, sid, body.id, { name: body.name, mime: body.mime, data: body.data })
          return json(res, r.ok ? 200 : 400, r)
        }
        if (body.action === 'doc-attachment-add-path') {
          if (typeof docsAttachmentAddPath !== 'function') return json(res, 501, { ok: false, error: 'doc attachment unavailable' })
          const r = await docsAttachmentAddPath(cwd, cfg, sid, body.id, { path: body.path, mime: body.mime })
          return json(res, r.ok ? 200 : 400, r)
        }
        if (body.action === 'doc-pick-file') {
          const script = [
            '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
            '$OutputEncoding = [Console]::OutputEncoding',
            'Add-Type -AssemblyName System.Windows.Forms',
            '$d = New-Object System.Windows.Forms.OpenFileDialog',
            '$d.Multiselect = $false',
            '$d.Filter = "所有文件 (*.*)|*.*"',
            'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.FileName) }',
          ].join('; ')
          const picked = await new Promise((resolve) => {
            let out = ''
            let done = false
            const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', script], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
            const finish = (value) => { if (done) return; done = true; resolve(value) }
            const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } finish({ ok: false, canceled: true }) }, 5 * 60 * 1000)
            child.stdout.on('data', (chunk) => { out += String(chunk) })
            child.on('error', () => { clearTimeout(timer); finish({ ok: false, error: '无法打开系统文件选择器' }) })
            child.on('close', () => { clearTimeout(timer); finish(out.trim() ? { ok: true, path: out.trim() } : { ok: false, canceled: true }) })
          })
          return json(res, picked.ok ? 200 : 400, picked)
        }
        if (body.action === 'doc-attachment-remove') {
          if (typeof docsAttachmentRemove !== 'function') return json(res, 501, { ok: false, error: 'doc attachment unavailable' })
          const r = await docsAttachmentRemove(cwd, cfg, sid, body.id, body.assetId)
          return json(res, r.ok ? 200 : 400, r)
        }
        if (body.action === 'doc-attachment-open') {
          if (typeof docsAttachmentPath !== 'function') return json(res, 501, { ok: false, error: 'doc attachment unavailable' })
          const r = docsAttachmentPath(cwd, cfg, body.id, body.assetId)
          if (!r.ok) return json(res, r.code === 'missing' ? 404 : 400, r)
          try {
            const target = r.kind === 'url' ? r.url : r.path
            const child = spawn('cmd.exe', ['/c', 'start', '', target], { detached: true, stdio: 'ignore', windowsHide: true })
            child.unref()
            return json(res, 200, { ok: true, name: r.name })
          } catch (err) {
            return json(res, 500, { ok: false, error: String(err?.message || err) })
          }
        }
        if (body.action === 'install-update') {
          const r = await installUpdate(ctx, body.version)
          return json(res, r.ok ? 200 : (r.code === 'unavailable' ? 501 : 400), r)
        }
        if (body.action === 'docs-update') {
          if (typeof docsUpdate !== 'function') return json(res, 501, { ok: false, error: 'docs update unavailable' })
          if (body.archived !== undefined) {
            const confirmed = Boolean(confirmToken) && req.headers['x-memory-palace-confirm'] === confirmToken
            if (!confirmed) return json(res, 403, { ok: false, error: '归档/取消归档需要页签确认令牌；HTTP 直连不能绕过。' })
          }
          const input = { ...body, body: body.content ?? body.body }
          const r = await docsUpdate(cwd, cfg, sid, body.id, input)
          return json(res, r.ok ? 200 : (r.conflict ? 409 : 400), r)
        }
        if (body.action === 'docs-transfer') {
          if (typeof docsTransfer !== 'function') return json(res, 501, { ok: false, error: 'doc transfer unavailable' })
          const confirmed = Boolean(confirmToken) && req.headers['x-memory-palace-confirm'] === confirmToken
          if (!confirmed) return json(res, 403, { ok: false, error: '转移档案需要页签确认令牌；HTTP 直连不能绕过。' })
          const r = await docsTransfer(cwd, cfg, sid, body.id, body.targetFolder)
          return json(res, r.ok ? 200 : 400, r)
        }
        if (body.action === 'docs-remove') {
          if (typeof docsRemove !== 'function') return json(res, 501, { ok: false, error: 'docs remove unavailable' })
          const r = await docsRemove(cwd, cfg, sid, body.id)
          return json(res, r.ok ? 200 : 400, r)
        }
        if (body.action.startsWith('family-') && isSubagent) {          return json(res, 403, { ok: false, error: '子智能体不能创建/加入/解散/选举家族。' })
        }
        if (body.action === 'family-restore-root') {
          if (typeof familyRestoreRoot !== 'function') return json(res, 501, { ok: false, error: 'family restore unavailable' })
          const r = await familyRestoreRoot(cwd, cfg, sid)
          return json(res, r.ok ? 200 : 400, r)
        }
        if (body.action === 'family-root') {
          if (typeof familyRoot !== 'function') return json(res, 501, { ok: false, error: 'family unavailable' })
          const r = await familyRoot(cwd, cfg, sid)
          return json(res, r.ok ? 200 : 400, r)
        }
        if (body.action === 'family-rename-name') {
          if (typeof familyRenameName !== 'function') return json(res, 501, { ok: false, error: 'family rename unavailable' })
          const r = await familyRenameName(cwd, sid, String(body.name || ''))
          return json(res, r.ok ? 200 : 400, r)
        }
        if (body.action === 'family-join') {
          if (typeof familyJoin !== 'function') return json(res, 501, { ok: false, error: 'family unavailable' })
          const r = await familyJoin(cwd, cfg, sid, String(body.rootSessionId || ''))
          return json(res, r.ok ? 200 : 400, r)
        }
        if (body.action === 'family-takeover') {
          if (typeof familyTakeover !== 'function') return json(res, 501, { ok: false, error: 'family takeover unavailable' })
          const r = await familyTakeover(cwd, cfg, sid, String(body.familyId || body.rootSessionId || ''))
          return json(res, r.ok ? 200 : 400, r)
        }
        if (body.action === 'family-detach') {
          if (typeof familyDetach !== 'function') return json(res, 501, { ok: false, error: 'family unavailable' })
          const r = await familyDetach(cwd, cfg, sid, Boolean(body.copyMother))
          return json(res, r.ok ? 200 : 400, r)
        }
        if (body.action === 'family-abdicate') {
          if (typeof familyAbdicate !== 'function') return json(res, 501, { ok: false, error: 'family unavailable' })
          const r = await familyAbdicate(cwd, cfg, sid)
          return json(res, r.ok ? 200 : 400, r)
        }
        if (body.action === 'family-rebuild') {
          if (typeof familyRebuild !== 'function') return json(res, 501, { ok: false, error: 'family rebuild unavailable' })
          const r = await familyRebuild(cwd, cfg, sid, String(body.decision || 'no'))
          return json(res, r.ok ? 200 : 400, r)
        }
        if (body.action === 'family-clean-former-core') {
          if (typeof familyCleanFormerCore !== 'function') return json(res, 501, { ok: false, error: 'family clean unavailable' })
          const r = await familyCleanFormerCore(cwd, cfg, sid)
          return json(res, r.ok ? 200 : 400, r)
        }
        if (body.action === 'family-dissolve') {
          if (typeof familyDissolve !== 'function') return json(res, 501, { ok: false, error: 'family unavailable' })
          const r = await familyDissolve(cwd, cfg, sid)
          return json(res, r.ok ? 200 : 400, r)
        }
        if (body.action === 'family-transfer') {
          if (typeof familyTransfer !== 'function') return json(res, 501, { ok: false, error: 'family transfer unavailable' })
          const r = await familyTransfer(cwd, cfg, sid, String(body.newRootSessionId || ''), String(body.newRootName || ''))
          return json(res, r.ok ? 200 : 400, r)
        }
        if (body.action === 'archive') {
          const cat = String(body.category ?? '').trim()
          if (!cat) {
            if (typeof requestArchive !== 'function') return json(res, 400, { error: '手动归档不可用' })
            const text = await requestArchive({ cwd, sessionId: sid })
            return json(res, 200, { ok: true, message: String(text ?? '') })
          }
          if (typeof archive !== 'function') return json(res, 400, { error: '归档执行器不可用' })
          if (!/^[a-z][a-z0-9-]{1,63}$/.test(cat)) return json(res, 400, { error: '类别必须是英文小写 slug' })
          const text = await archive({
            cwd, sessionId: sid, category: cat,
            fromTurn: Number.isFinite(body.fromTurn) ? Number(body.fromTurn) : undefined,
            toTurn: Number.isFinite(body.toTurn) ? Number(body.toTurn) : undefined,
          })
          return json(res, 200, { ok: true, message: String(text ?? '') })
        }
        const file = path.join(nsDir0, 'config.json')
        let prev = {}
        try { prev = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { prev = {} }
        let pendingName

        if (body.action === 'docs-filter-set') {
          const values = body.values ?? {}
          prev.docFilters = {
            enabled: values.enabled !== false,
            disabled: values.disabled !== false,
            archived: values.archived !== false,
          }
        } else if (body.action === 'on' || body.action === 'off') {
          prev.enabled = body.action === 'on'
        } else if (body.action === 'set') {
          const values = body.values ?? {}
          const numeric = ['retainBytes', 'maxFileBytes', 'checkEveryTurns', 'minBatchTurns']
          for (const [k, v] of Object.entries(values)) {
            // 废弃字段：旧页面仍可能带着它提交，静默忽略，不报错、也不写回。
            if (k === 'retainTurns') continue
            if (k === 'name') { pendingName = String(v ?? ''); continue }
            if (k === 'enabled' || k === 'enableSteer' || k === 'includeReasoning' || k === 'compactAfterArchive' || k === 'injectNotice' || k === 'triviaEnabled' || k === 'triviaMentionHint' || k === 'triviaAutoRecall' || k === 'triviaAutoCapture' || k === 'triviaCandidateReview' || k === 'triviaAutoReview' || k === 'tagGraphEnabled' || k === 'groupByTurn' || k === 'summaryCandidateLimitEnabled') {
              prev[k] = Boolean(v)
            } else if (k === 'triviaMaxPerTurn' || k === 'triviaMaxPerDay') {
              const n = Number(v)
              const max = k === 'triviaMaxPerTurn' ? 10 : 200
              if (!Number.isInteger(n) || n < 0 || n > max) throw new Error(`${k} 必须是 0–${max} 的整数`)
              prev[k] = n
            } else if (k === 'triviaInterest') {
              const n = Number(v)
              if (!Number.isInteger(n) || n < 1 || n > 10) throw new Error('triviaInterest 必须是 1–10 的整数')
              prev[k] = n
            } else if (k === 'triviaEntityProvider') {
              if (!['off', 'remote'].includes(String(v))) throw new Error('triviaEntityProvider 必须是 off / remote')
              prev[k] = String(v)
            } else if (k === 'triviaEntityEndpoint' || k === 'triviaEntityModel') {
    prev[k] = clipCodePoints(v || '', 2000)
            } else if (k === 'triviaEntityKey') {
    prev[k] = clipCodePoints(v || '', 4096)
            } else if (k === 'archiveTailTurns') {
              const n = Number(v)
              if (!Number.isInteger(n) || n < 0 || n > 100) throw new Error('archiveTailTurns 必须是 0–100 的整数')
              prev[k] = n
            } else if (k === 'summaryCandidateExtra') {
              const n = Number(v)
              if (!Number.isInteger(n) || n < 0 || n > 18) throw new Error('summaryCandidateExtra 必须是 0–18 的整数')
              prev[k] = n
            } else if (k === 'summaryCandidatePerMonth') {
              const n = Number(v)
              if (!Number.isInteger(n) || n < 1 || n > 6) throw new Error('summaryCandidatePerMonth 必须是 1–6 的整数')
              prev[k] = n
            } else if (k === 'summaryCandidateLimit') {
              const n = Number(v)
              if (!Number.isInteger(n) || n < 1 || n > 100) throw new Error('summaryCandidateLimit 必须是 1–100 的整数')
              prev[k] = n
            } else if (k === 'searchTurnLimit') {
              const n = Number(v)
              if (!Number.isInteger(n) || n < 1 || n > 30) throw new Error('searchTurnLimit 必须是 1–30 的整数')
              prev[k] = n
            } else if (k === 'summaryFallback') {
              const allowed = ['own-only', 'own-then-family', 'own-then-family-ask', 'full-search', 'ask-user']
              const s = String(v)
              if (!allowed.includes(s)) throw new Error('summaryFallback 必须是 own-only / own-then-family / own-then-family-ask / full-search / ask-user')
              prev[k] = s
            } else if (k === 'recallStrength') {
              const allowed = ['off', 'low', 'medium', 'high', 'forced']
              const s = String(v)
              if (!allowed.includes(s)) throw new Error('recallStrength 必须是 off / low / medium / high / forced')
              prev[k] = s
            } else if (k === 'recursionMaxDepth' || k === 'recursionMaxWidth') {
              const n = Number(v)
              if (!Number.isInteger(n) || n < 1 || n > 5) throw new Error(`${k} 必须是 1–5 的整数`)
              prev[k] = n
            } else if (k === 'retainFraction') {
              const n = Number(v)
              if (!(n >= 0.02 && n <= 0.5)) throw new Error('retainFraction 必须在 0.02–0.5')
              prev[k] = n
            } else if (k === 'batchByteFraction') {
              const n = Number(v)
              if (!(n >= 0.05 && n <= 1)) throw new Error('batchByteFraction 必须在 0.05–1')
              prev[k] = n
            } else if (k === 'triggerPressure') {
              const n = Number(v)
              if (!(n >= 0.2 && n <= 0.95)) throw new Error('triggerPressure 必须在 0.2–0.95')
              prev[k] = n
            } else if (k === 'coreInjection') {
              const s = String(v)
              if (!['off', 'on', 'test', 'inherit'].includes(s)) throw new Error('coreInjection 必须是 off / on / test / inherit')
              prev[k] = s
            } else if (k === 'coreInjectionBudget') {
              const n = Number(v)
              if (!Number.isInteger(n) || n < 1000 || n > 20000) throw new Error('coreInjectionBudget 必须是 1000–20000 的整数')
              prev[k] = n
            } else if (k === 'cacheVerifyEvery') {
              const n = Number(v)
              if (!Number.isInteger(n) || n < 10 || n > 100) throw new Error('cacheVerifyEvery 必须是 10–100 的整数')
              prev[k] = n
            } else if (['coreTierImportantTurns', 'coreTierImportantTokens', 'coreTierNormalTurns', 'coreTierNormalTokens'].includes(k)) {
              const n = Number(v)
              const limits = {
                coreTierImportantTurns: [1, 100],
                coreTierImportantTokens: [0, 200000],
                coreTierNormalTurns: [1, 200],
                coreTierNormalTokens: [0, 500000],
              }
              const [min, max] = limits[k]
              if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${k} 必须是 ${min}–${max} 的整数`)
              prev[k] = n
            } else if (k === 'selfNameSlug') {
              const sv = String(v)
              if (!/^[a-z][a-z0-9-]{1,63}$/.test(sv)) throw new Error('selfNameSlug 必须是英文小写 slug')
              prev[k] = sv
            } else if (k === 'contextWindowTokens') {
              throw new Error(k + ' 由插件固定/自动探测，不允许手动修改。')
            } else if (numeric.includes(k)) {
              const n = Number(v)
              if (!Number.isFinite(n) || n < 0) throw new Error(`${k} 必须是非负数字`)
              prev[k] = Math.floor(n)
            } else {
              throw new Error(`不允许修改的键：${k}`)
            }
          }
        } else {
          return json(res, 400, { error: 'unknown action' })
        }

        // 废弃键：任何一次写配置都顺手清掉，旧配置会自然收敛。
        delete prev.retainTurns

        // 命名：新名字 = 文件夹名；空名字 = 用会话ID。改名要防抢占。
        let dir = nsDir0
        let folder = cfg.folder
        if (pendingName !== undefined) {
          if (!ns || typeof ns.sanitizeName !== 'function') throw new Error('命名功能不可用')
          const checked = ns.sanitizeName(pendingName)
          if (!checked.ok) throw new Error(checked.error)
          const nextFolder = checked.name || sid
          const target = path.join(cwd, cfg.rootDirName, nextFolder)
          const map = ns.loadNsMap(cwd, cfg.rootDirName)
          for (const [otherSid, otherFolder] of Object.entries(map)) {
            if (otherSid === sid) continue
            if (String(otherFolder).toLowerCase() !== nextFolder.toLowerCase()) continue
            // 映射里的旧会话可能已删除：只有确认会话日志不存在、且目录里没有任何归档时，
            // 才把空壳目录改名回收；旧归档仍在时仍然拒绝抢占。
            let alive = null
            try { alive = resolveSessionLog(otherSid) } catch { alive = null }
            if (alive) throw new Error(`名字「${nextFolder}」已被本工作区另一个会话占用，换一个`)
            const otherDir = path.join(cwd, cfg.rootDirName, String(otherFolder))
            if (hasAnyMarkdown(otherDir)) {
              throw new Error(`名字「${nextFolder}」的旧目录里还有归档，不能抢占；请换一个`)
            }
            if (fs.existsSync(otherDir) && String(otherFolder).toLowerCase() !== String(cfg.folder).toLowerCase()) {
              const safe = String(otherFolder).replace(/[^A-Za-z0-9._-]/g, '_')
              fs.renameSync(otherDir, path.join(cwd, cfg.rootDirName, `.stale-${safe}-${Date.now()}`))
            }
            delete map[otherSid]
            ns.saveNsMap(cwd, cfg.rootDirName, map)
          }
          if (nextFolder !== cfg.folder) {
            const sameDir = nextFolder.toLowerCase() === String(cfg.folder).toLowerCase()
            if (!sameDir) {
              if (fs.existsSync(target)) throw new Error(`文件夹「${nextFolder}」已存在（可能是别的会话留下的），换一个名字`)
              fs.mkdirSync(path.dirname(target), { recursive: true })
              // _core / _docs 已在该会话目录内，rename 整个目录即可一起迁移。
              if (fs.existsSync(dir)) fs.renameSync(dir, target)
              else fs.mkdirSync(target, { recursive: true })
            }
            map[sid] = nextFolder
            ns.saveNsMap(cwd, cfg.rootDirName, map)
            dir = target
            folder = nextFolder
          }
          prev.name = checked.name
        }

        fs.mkdirSync(dir, { recursive: true })
        const filePath = path.join(dir, 'config.json')
        const tmp = `${filePath}.tmp-${process.pid}`
        fs.writeFileSync(tmp, JSON.stringify(prev, null, 2), 'utf8')
        fs.renameSync(tmp, filePath)
        if (typeof refreshToolRestriction === 'function') {
          try { await refreshToolRestriction(agent) } catch { /* 工具限制刷新失败不影响保存 */ }
        }
        let familyWarning = ''
        if (pendingName !== undefined && typeof familyRenameFolder === 'function') {
          try {
            const fr = await familyRenameFolder(cwd, sid, folder, prev.name || folder)
            if (fr && fr.ok === false) familyWarning = String(fr.error || '家族目录同步失败')
          } catch (err) {
            familyWarning = String(err?.message || err)
          }
        }
        const safePrev = { ...prev }
        const keySet = Boolean(safePrev.triviaEntityKey)
        delete safePrev.triviaEntityKey
        return json(res, 200, { ok: true, workspace: cwd, name: prev.name ?? '', folder, config: safePrev, triviaEntityKeySet: keySet, ...(familyWarning ? { warning: familyWarning } : {}) })
      }
      return json(res, 405, { error: 'method not allowed' })
    } catch (err) {
      log?.('route error: ' + (err?.message ?? String(err)))
      return json(res, 400, { error: String(err?.message ?? err) })
    }
  }
}

export const MEMORY_PALACE_ROUTE = '/memory-palace-api'
