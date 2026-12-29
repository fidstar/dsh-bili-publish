import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { apply, inject, name } from '../index.js'
import { browserCandidates, findBrowserExecutable } from '../src/browser-login.js'
import {
  SESSION_KEY,
  parseBrowserCookies,
  readBiliSession,
  saveBiliSession,
} from '../src/session.js'
import { buildTools } from '../src/tools.js'

function jsonResponse(value) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function fakeCtx(initial) {
  const records = new Map(initial ? [[SESSION_KEY, initial]] : [])
  const tools = []
  const ctx = {
    credentials: {
      async readRecord(key) {
        return records.get(key) ?? null
      },
      async modifyRecord(key, callback) {
        const next = await callback(records.get(key) ?? null)
        records.set(key, next)
        return next
      },
      async deleteRecord(key) {
        records.delete(key)
      },
    },
    tools: {
      register(tool) {
        tools.push(tool)
      },
    },
  }
  return { ctx, records, tools }
}

function validSession(overrides = {}) {
  return {
    version: 1,
    source: 'dsh-browser',
    cookie: 'SESSDATA=sess; bili_jct=csrf; DedeUserID=42',
    csrf: 'csrf',
    uid: '42',
    uname: '测试账号',
    savedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2027-01-01T00:00:00.000Z',
    ...overrides,
  }
}

test('浏览器 Cookie 只保留 B 站字段和投稿所需字段，并计算过期时间', () => {
  const session = parseBrowserCookies([
    { name: 'SESSDATA', value: 'abc%2C1790000000%2Cdef%2A21', domain: '.bilibili.com', expires: -1 },
    { name: 'bili_jct', value: 'CSRF', domain: '.bilibili.com', expires: -1 },
    { name: 'DedeUserID', value: '42', domain: '.bilibili.com', expires: -1 },
    { name: 'buvid3', value: 'BUVID', domain: '.bilibili.com', expires: -1 },
    { name: 'bili_ticket', value: 'TICKET', domain: 'passport.bilibili.com', expires: -1 },
    { name: 'OTHER', value: 'EXCLUDED', domain: '.bilibili.com', expires: -1 },
    { name: 'SESSDATA', value: 'EVIL', domain: '.evil.com', expires: -1 },
    { name: 'expired', value: 'x', domain: '.bilibili.com', expires: 1 },
  ])
  assert.equal(session.source, 'dsh-browser')
  assert.equal(session.csrf, 'CSRF')
  assert.equal(session.uid, '42')
  assert.equal(session.expiresAt, new Date(1790000000 * 1000).toISOString())
  assert.match(session.cookie, /SESSDATA=abc%2C1790000000%2Cdef%2A21/)
  assert.match(session.cookie, /bili_jct=CSRF/)
  assert.match(session.cookie, /buvid3=BUVID/)
  assert.match(session.cookie, /bili_ticket=TICKET/)
  assert.doesNotMatch(session.cookie, /OTHER|EXCLUDED|EVIL|expired/)
  assert.throws(() => parseBrowserCookies([{ name: 'SESSDATA', value: 'only', domain: '.bilibili.com' }]), /bili_jct/)
  assert.throws(() => parseBrowserCookies([{ name: 'SESSDATA', value: 'x', domain: '.evil.com' }]), /还没有 B 站 Cookie/)
})

test('DSH 凭据读写走 credentials 服务，记录类型为 grant', async () => {
  const { ctx, records } = fakeCtx()
  assert.equal(await readBiliSession(ctx), null)
  const saved = await saveBiliSession(ctx, validSession())
  assert.equal(records.get(SESSION_KEY).kind, 'grant')
  assert.equal(saved.cookie, validSession().cookie)
  assert.equal((await readBiliSession(ctx)).csrf, 'csrf')
  await assert.rejects(readBiliSession({}), /凭据服务不可用/)
})

test('插件导出正确的 name、inject 并注册 4 个工具', () => {
  assert.equal(name, 'dsh-bili-publish')
  assert.deepEqual(inject, ['tools', 'credentials', 'workingDirectory'])
  const { ctx, tools } = fakeCtx()
  apply(ctx)
  assert.deepEqual(tools.map((tool) => tool.name), ['bili_login', 'bili_account', 'bili_upload', 'bili_publish'])
  for (const tool of tools) {
    assert.equal(typeof tool.description, 'string')
    assert.equal(tool.parameters.type, 'object')
    assert.equal(typeof tool.execute, 'function')
    assert.equal(typeof tool.output.render, 'function')
    const blocks = tool.output.render({}, {
      ok: true,
      status: 'logged_in',
      submitted: true,
      title: 'x',
      video: 'v.mp4',
      account: { uid: 1, uname: 'u' },
      warnings: [],
    })
    assert.ok(Array.isArray(blocks))
    assert.equal(blocks[0].type, 'text')
    assert.equal(typeof blocks[0].text, 'string')
  }
})

test('bili_account：未登录、账号有效、logout 三种路径', async () => {
  const originalFetch = globalThis.fetch
  try {
    const { ctx } = fakeCtx()
    const tools = buildTools(ctx)
    const account = tools.find((tool) => tool.name === 'bili_account')
    const empty = await account.execute({}, { signal: new AbortController().signal })
    assert.deepEqual(empty, { ok: true, status: 'logged_out', hint: '尚未登录 B 站，请调用 bili_login' })

    const { ctx: loggedCtx } = fakeCtx({
      kind: 'grant',
      payload: validSession(),
    })
    const loggedTools = buildTools(loggedCtx)
    globalThis.fetch = async () => jsonResponse({ code: 0, data: { isLogin: true, mid: 42, uname: '测试账号' } })
    const loggedAccount = loggedTools.find((tool) => tool.name === 'bili_account')
    const checked = await loggedAccount.execute({}, { signal: new AbortController().signal })
    assert.equal(checked.ok, true)
    assert.equal(checked.status, 'logged_in')
    assert.equal(checked.uid, 42)
    assert.equal(checked.uname, '测试账号')
    assert.doesNotMatch(JSON.stringify(checked), /SESSDATA|csrf|sess/)

    const loggedOut = await loggedAccount.execute({ logout: true }, { signal: new AbortController().signal })
    assert.equal(loggedOut.status, 'logged_out')
    assert.equal(await readBiliSession(loggedCtx), null)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('bili_login 已保存有效凭据时直接返回，不启动浏览器', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => jsonResponse({ code: 0, data: { isLogin: true, mid: 42, uname: '测试账号' } })
  try {
    const { ctx } = fakeCtx({ kind: 'grant', payload: validSession() })
    const tools = buildTools(ctx)
    const login = tools.find((tool) => tool.name === 'bili_login')
    const result = await login.execute({}, { signal: new AbortController().signal })
    assert.equal(result.ok, true)
    assert.equal(result.status, 'logged_in')
    assert.equal(result.alreadyLoggedIn, true)
    assert.equal(result.uid, 42)
    assert.equal(result.uname, '测试账号')
    assert.doesNotMatch(JSON.stringify(result), /SESSDATA|csrf/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('bili_publish 未登录时返回结构化、脱敏的失败结果', async () => {
  const { ctx } = fakeCtx()
  const tools = buildTools(ctx)
  const publish = tools.find((tool) => tool.name === 'bili_publish')
  const result = await publish.execute(
    { video: 'C:\\no-such-dir\\v.mp4', title: '测试', tags: ['a'] },
    { signal: new AbortController().signal },
  )
  assert.equal(result.ok, false)
  assert.equal(result.status, 'failed')
  assert.equal(result.error.stage, 'auth')
  assert.match(result.error.message, /尚未登录 B 站/)
  assert.deepEqual(Object.keys(result).sort(), ['error', 'ok', 'status'])
})

test('bili_upload trace=true 返回脱敏的逐请求追踪，并在失败文本中展示', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-bili-trace-'))
  const video = path.join(dir, 'trace.mp4')
  await fs.writeFile(video, 'abcd')
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = String(input)
    if (url === 'https://api.bilibili.com/x/web-interface/nav') {
      return jsonResponse({
        code: 0,
        data: {
          isLogin: true,
          mid: 42,
          uname: '测试账号',
          wbi_img: {
            img_url: 'https://x/7cd084941338484aae1ad9425b84077c.png',
            sub_url: 'https://x/4932caff0ff746eab6f01bf08b70ac45.png',
          },
        },
      })
    }
    if (url.startsWith('https://member.bilibili.com/x/vupre/web/archive/types/predict')) {
      return jsonResponse({
        code: 0,
        data: [{ id: 231, name: '计算机技术', human_type: { id: 123 } }],
      })
    }
    if (url.startsWith('https://member.bilibili.com/preupload')) {
      return new Response(JSON.stringify({
        code: 601,
        message: '您上传视频过快，请您稍作休息后再继续',
      }), { status: 406, headers: { 'content-type': 'application/json' } })
    }
    throw new Error(`测试收到了未预期的请求：${url}`)
  }
  try {
    const { ctx } = fakeCtx({ kind: 'grant', payload: validSession() })
    const tools = buildTools(ctx)
    const upload = tools.find((tool) => tool.name === 'bili_upload')
    const result = await upload.execute(
      { video, title: '追踪测试', tags: ['DSH'], trace: true },
      { signal: new AbortController().signal },
    )
    assert.equal(result.ok, false)
    assert.equal(result.status, 'failed')
    assert.equal(result.error.code, 601)
    assert.equal(result.trace.length, 3)
    assert.deepEqual(result.trace.map((event) => event.stage), ['账号检查', '预测稿件分区', '申请上传凭据'])
    assert.equal(result.trace[0].headers.Cookie, '***')
    assert.equal(result.trace[2].status, 406)
    assert.equal(result.trace[2].responseBody.code, 601)
    const serialized = JSON.stringify(result)
    assert.doesNotMatch(serialized, /SESSDATA=sess|bili_jct=csrf|"csrf":"csrf"|csrf=csrf/)
    assert.match(serialized, /csrf=\*\*\*/)
    const text = upload.output.render({}, result)[0].text
    assert.match(text, /请求追踪/)
    assert.match(text, /HTTP 406/)
    assert.match(text, /"code":601/)
    assert.doesNotMatch(text, /SESSDATA=sess|bili_jct=csrf/)
  } finally {
    globalThis.fetch = originalFetch
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('凭据异常内容会在工具错误中脱敏', async () => {
  const ctx = {
    credentials: {
      async readRecord() {
        throw new Error('boom SESSDATA=secret; bili_jct=secretcsrf; DedeUserID=42')
      },
    },
  }
  const tools = buildTools(ctx)
  const account = tools.find((tool) => tool.name === 'bili_account')
  const result = await account.execute({}, { signal: new AbortController().signal })
  assert.equal(result.ok, false)
  assert.equal(result.error.stage, 'internal')
  assert.doesNotMatch(JSON.stringify(result), /secretcsrf/)
  assert.doesNotMatch(JSON.stringify(result), /SESSDATA=secret/)
})

test('浏览器候选路径在 Windows 上优先 Edge，并允许环境变量覆盖', async () => {
  const env = {
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local',
    BILI_PUBLISH_BROWSER: 'D:\\custom\\chrome.exe',
  }
  const candidates = browserCandidates('win32', env)
  assert.equal(candidates[0], env.BILI_PUBLISH_BROWSER)
  assert.ok(candidates.includes('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'))
  assert.ok(candidates.includes('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'))
  const found = findBrowserExecutable('win32', { BILI_PUBLISH_BROWSER: process.execPath })
  assert.equal(found, process.execPath)
  const missing = findBrowserExecutable('win32', {
    ProgramFiles: 'C:\\NOPE\\A',
    'ProgramFiles(x86)': 'C:\\NOPE\\B',
    LOCALAPPDATA: 'C:\\NOPE\\C',
  })
  assert.equal(missing, null)
})
