import assert from 'node:assert/strict'
import { __test } from '../lib/index.js'

const { recallCueText, maybeRecallSteer, enqueueSoftSteer, drainSoftSteer } = __test
const sid = 'chat-silent-test'
const cfg = { enabled: true, sessionEnabled: true, name: 'test', enableSteer: true, recallStrength: 'low' }
const sent = []
const chatAgent = {
  session: { header: { id: sid, agentPreset: 'chat' } },
  steer: (m) => sent.push(m),
}

// Chat 下不产生 recall cue / recall steer。
assert.equal(recallCueText(chatAgent, cfg, 3, sid), '')
assert.equal(maybeRecallSteer(chatAgent, cfg, 3, sid), undefined)
assert.equal(sent.length, 0)

// Chat 下清掉待发软提醒，不调用 steer；切回标准也不补发旧任务。
enqueueSoftSteer(sid, 'queued:test', '【记忆宫殿 · 档案提醒】测试', 2)
assert.equal(drainSoftSteer({}, chatAgent, sid), false)
assert.equal(sent.length, 0)
const standardAgent = { session: { header: { id: sid } }, steer: (m) => sent.push(m) }
assert.equal(drainSoftSteer({}, standardAgent, sid), false)
assert.equal(sent.length, 0)

console.log('PASS chat silent mode')
