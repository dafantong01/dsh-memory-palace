import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { __test } from '../lib/index.js'
const { coreInjectionText, writeCoreEntry, bumpCoreTier } = __test

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-chat-core-'))
const cfg = {
  enabled: true,
  sessionEnabled: true,
  name: 'test',
  folder: 'test',
  coreFolder: 'test',
  coreInjection: 'on',
  coreInjectionBudget: 10000,
  coreTierImportantTurns: 1,
  coreTierImportantTokens: 100000,
  coreTierNormalTurns: 99,
  coreTierNormalTokens: 999999,
  rootDirName: 'memory-palace',
}

try {
  for (const [section, tier, content] of [
    ['rules', 'mind-seal', '铁律：先查证'],
    ['identity', 'important', '分身：开发'],
    ['memories', 'normal', '普通：未到期'],
  ]) {
    const r = writeCoreEntry(cwd, cfg, { section, tier, content, source: 'user' })
    assert.equal(r.ok, true, JSON.stringify(r))
  }
  bumpCoreTier(cwd, cfg, 'chat-test', { turns: 1 })

  // 标准模式：prompt 只发 mind-seal，message 发其余活跃层级。
  const prompt = coreInjectionText(cwd, cfg, { sid: 'chat-test', consume: false, mode: 'prompt' })
  assert.match(prompt, /mind-seal/)
  assert.match(prompt, /铁律：先查证/)
  assert.doesNotMatch(prompt, /分身：开发/)

  const message = coreInjectionText(cwd, cfg, { sid: 'chat-test', consume: false, mode: 'message' })
  assert.doesNotMatch(message, /mind-seal/)
  assert.match(message, /分身：开发/)
  assert.doesNotMatch(message, /普通：未到期/)

  // Chat 模式：一条消息同时带 mind-seal 和按轮次到期的其它层级。
  const chat = coreInjectionText(cwd, cfg, { sid: 'chat-test', consume: false, mode: 'chat' })
  assert.match(chat, /mind-seal/)
  assert.match(chat, /铁律：先查证/)
  assert.match(chat, /分身：开发/)
  assert.doesNotMatch(chat, /普通：未到期/)

  console.log('PASS chat core injection')
} finally {
  fs.rmSync(cwd, { recursive: true, force: true })
}
