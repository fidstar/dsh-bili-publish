import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  BiliClient,
  buildUposUrl,
  extractWbiKeys,
  uploadFilenameFromKey,
  validatePublishInput,
  wbiSign,
} from '../src/bili-api.js'
import { openGaiaCaptchaVerification, openGaiaSmsVerification } from '../src/gaia-captcha.js'

const IMG_KEY = '7cd084941338484aae1ad9425b84077c'
const SUB_KEY = '4932caff0ff746eab6f01bf08b70ac45'

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

test('WBI 签名与公开示例向量一致，且忽略时间戳差异', () => {
  const originalNow = Date.now
  Date.now = () => 1702204169000
  try {
    const signed = wbiSign({ foo: '114', bar: '514', baz: 1919810 }, IMG_KEY, SUB_KEY)
    assert.equal(signed.wts, '1702204169')
    assert.equal(signed.w_rid, '6149fdadf571698ca7e6a567265cd0ee')
  } finally {
    Date.now = originalNow
  }
})

test('输入校验会规范化标签并拦截非法元数据', () => {
  const meta = validatePublishInput({ title: ' 测试标题 ', tags: [' DSH ', 'B站', 'B站'], desc: '简介' })
  assert.equal(meta.title, '测试标题')
  assert.deepEqual(meta.tags, ['DSH', 'B站', 'B站'])
  assert.equal(meta.tid, 231)
  assert.equal(meta.tag, 'DSH,B站,B站')
  assert.throws(() => validatePublishInput({ title: '', tags: ['a'] }), /title 不能为空/)
  assert.throws(() => validatePublishInput({ title: 'x', tags: [] }), /至少提供 1 个标签/)
  assert.throws(() => validatePublishInput({ title: 'x'.repeat(81), tags: ['a'] }), /最多 80/)
  assert.throws(() => validatePublishInput({ title: 'x', tags: ['a,b'] }), /不能包含逗号/)
  assert.throws(() => validatePublishInput({ title: 'x\uFFFd', tags: ['a'] }), /替换字符/)
})

test('上传地址和文件名从预上传响应中正确提取', () => {
  assert.equal(
    buildUposUrl({ endpoint: '//upos.example.com', upos_uri: 'upos://bucket/a/video.m4s' }),
    'https://upos.example.com/bucket/a/video.m4s',
  )
  assert.equal(uploadFilenameFromKey('bucket/a/video.m4s'), 'bucket/a/video')
  assert.equal(uploadFilenameFromKey('n12345'), 'n12345')
  assert.deepEqual(extractWbiKeys({
    data: { wbi_img: { img_url: `https://x/${IMG_KEY}.png`, sub_url: `https://x/${SUB_KEY}.png` } },
  }), { imgKey: IMG_KEY, subKey: SUB_KEY })
})

test('投稿全流程：分区预测、3 并发分片、合并、WBI 提交', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-bili-publish-test-'))
  const videoPath = path.join(dir, '测试 视频.mp4')
  const bytes = Buffer.from('0123456789')
  await fs.writeFile(videoPath, bytes)
  const originalFetch = globalThis.fetch
  const calls = []
  const trace = []
  const uploadedParts = []
  let activeParts = 0
  let maxActiveParts = 0

  globalThis.fetch = async (input, init = {}) => {
    const url = String(input)
    const method = init.method || 'GET'
    calls.push({ url, method, init })
    if (url === 'https://api.bilibili.com/x/web-interface/nav') {
      return jsonResponse({
        code: 0,
        data: {
          isLogin: true,
          mid: 42,
          uname: '测试账号',
          wbi_img: { img_url: `https://x/${IMG_KEY}.png`, sub_url: `https://x/${SUB_KEY}.png` },
        },
      })
    }
    if (url.startsWith('https://member.bilibili.com/x/vupre/web/archive/types/predict')) {
      assert.equal(method, 'POST')
      return jsonResponse({
        code: 0,
        data: [{ id: 231, name: '计算机技术', human_type: { id: 123 } }],
      })
    }
    if (url.startsWith('https://member.bilibili.com/preupload')) {
      const params = new URL(url).searchParams
      assert.equal(params.get('name'), '测试 视频.mp4')
      assert.equal(params.get('size'), '10')
      assert.equal(params.get('r'), 'upos')
      assert.equal(params.get('profile'), 'ugcfx/bup')
      assert.equal(params.get('ssl'), '0')
      assert.equal(params.get('version'), '2.14.0')
      assert.equal(params.get('build'), '2140000')
      assert.equal(params.get('webVersion'), '2.14.0')
      assert.equal(params.has('upcdn'), false)
      assert.equal(params.has('probe_version'), false)
      return jsonResponse({
        OK: 1,
        endpoint: '//upos.example.com',
        upos_uri: 'upos://bucket/a/video.m4s',
        auth: 'AUTH',
        biz_id: 99,
        chunk_size: 4,
      })
    }
    if (url.startsWith('https://upos.example.com/bucket/a/video.m4s')) {
      if (method === 'POST' && url.includes('uploads=')) {
        assert.equal(init.headers['x-upos-auth'], 'AUTH')
        const params = new URL(url).searchParams
        assert.equal(params.get('biz_id'), '99')
        assert.equal(params.get('partsize'), '4')
        return jsonResponse({ OK: 1, upload_id: 'UPLOAD-1' })
      }
      if (method === 'PUT') {
        activeParts += 1
        maxActiveParts = Math.max(maxActiveParts, activeParts)
        await new Promise((resolve) => setTimeout(resolve, 15))
        activeParts -= 1
        const params = new URL(url).searchParams
        assert.equal(params.get('uploadId'), 'UPLOAD-1')
        assert.equal(params.get('chunks'), '3')
        assert.equal(params.get('total'), '10')
        uploadedParts.push({
          chunk: Number(params.get('chunk')),
          body: Buffer.from(init.body).toString(),
        })
        return new Response(null, { status: 200, headers: { etag: `"ET-${params.get('chunk')}"` } })
      }
      if (method === 'POST' && url.includes('uploadId=UPLOAD-1')) {
        const payload = JSON.parse(init.body)
        assert.deepEqual(payload.parts, [
          { partNumber: 1, eTag: 'ET-0' },
          { partNumber: 2, eTag: 'ET-1' },
          { partNumber: 3, eTag: 'ET-2' },
        ])
        return jsonResponse({ OK: 1, key: 'bucket/a/video' })
      }
    }
    if (url.startsWith('https://member.bilibili.com/x/vu/web/add/v3')) {
      const params = new URL(url).searchParams
      assert.equal(params.get('csrf'), 'CSRF')
      assert.equal(params.get('web_location'), '333.1024')
      assert.match(params.get('w_rid') || '', /^[0-9a-f]{32}$/)
      const payload = JSON.parse(init.body)
      assert.equal(payload.title, '测试视频')
      assert.equal(payload.tid, 231)
      assert.equal(payload.human_type2, 123)
      assert.equal(payload.tag, '测试,DSH')
      assert.equal(payload.videos[0].filename, 'bucket/a/video')
      assert.equal(payload.videos[0].cid, 99)
      assert.equal(payload.csrf, 'CSRF')
      return jsonResponse({ code: 0, data: { aid: 1001, bvid: 'BV1TEST' } })
    }
    throw new Error(`测试收到了未预期的请求：${method} ${url}`)
  }

  try {
    const client = new BiliClient({
      cookie: 'SESSDATA=x; bili_jct=CSRF',
      csrf: 'CSRF',
      onTrace: (event) => trace.push(event),
    })
    const progress = []
    const result = await client.publish({
      videoPath,
      title: '测试视频',
      tags: ['测试', 'DSH'],
      desc: '简介',
      onProgress: (event) => progress.push(event),
    })
    assert.equal(result.ok, true)
    assert.equal(result.submitted, true)
    assert.equal(result.aid, 1001)
    assert.equal(result.bvid, 'BV1TEST')
    assert.equal(result.url, 'https://www.bilibili.com/video/BV1TEST')
    assert.equal(result.filename, 'bucket/a/video')
    assert.equal(result.predictedPartition, true)
    assert.equal(result.partitionName, '计算机技术')
    assert.deepEqual(result.account, { uid: 42, uname: '测试账号' })
    assert.equal(maxActiveParts, 3, '分片上传应最多 3 路并发')
    assert.deepEqual(uploadedParts.sort((a, b) => a.chunk - b.chunk), [
      { chunk: 0, body: '0123' },
      { chunk: 1, body: '4567' },
      { chunk: 2, body: '89' },
    ])
    assert.ok(progress.some((event) => event.stage === 'uploading' && event.percent === 100))
    assert.ok(progress.some((event) => event.stage === 'submitted' || event.stage === 'uploaded'))
    assert.equal(calls.filter((call) => call.method === 'PUT').length, 3)
    assert.equal(trace.length, 9)
    assert.ok(trace.every((event) => Number.isInteger(event.seq)))
    const traceJson = JSON.stringify(trace)
    assert.doesNotMatch(traceJson, /SESSDATA=x|bili_jct=CSRF|CSRF|AUTH|UPLOAD-1/)
    const ticketTrace = trace.find((event) => event.stage === '申请上传凭据')
    assert.equal(ticketTrace.headers.Cookie, '***')
    assert.equal(ticketTrace.responseBody.auth, '***')
    assert.equal(ticketTrace.responseBody.biz_id, 99)
    const openTrace = trace.find((event) => event.stage === '开启分片会话')
    assert.equal(openTrace.headers['x-upos-auth'], '***')
    assert.equal(openTrace.responseBody.upload_id, '***')
    const partTrace = trace.find((event) => event.stage === '上传分片')
    assert.equal(partTrace.requestBody.binaryBytes, 4)
    assert.equal(partTrace.headers['x-upos-auth'], '***')
    assert.equal(new URL(partTrace.url).searchParams.get('uploadId'), '***')
    assert.equal(partTrace.status, 200)
    const submitTrace = trace.find((event) => event.stage === '提交稿件')
    assert.equal(new URL(submitTrace.url).searchParams.get('csrf'), '***')
    assert.equal(new URL(submitTrace.url).searchParams.get('w_rid'), '***')
    assert.equal(submitTrace.requestBody.csrf, '***')
    assert.equal(submitTrace.responseBody.data.bvid, 'BV1TEST')
  } finally {
    globalThis.fetch = originalFetch
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('分片遇到 5xx 会重试，并在成功时记录 etag', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-bili-publish-retry-'))
  const videoPath = path.join(dir, 'retry.mp4')
  await fs.writeFile(videoPath, 'abcdefgh')
  let putCalls = 0
  const etags = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input)
    if (url.includes('upos.example.com')) {
      putCalls += 1
      if (putCalls === 1) return new Response('busy', { status: 503 })
      return new Response(null, { status: 200, headers: { etag: '"OK"' } })
    }
    throw new Error('unexpected ' + url)
  }
  try {
    const client = new BiliClient({ retryBackoffMs: 1 })
    const result = await client._uploadParts({
      filePath: videoPath,
      fileSize: 8,
      chunkSize: 4,
      uploadUrl: 'https://upos.example.com/upload',
      auth: 'A',
      uploadId: 'U',
      onPartProgress: (done, total) => etags.push([done, total]),
    })
    assert.deepEqual(result.etags, ['OK', 'OK'])
    assert.equal(putCalls, 3, '一次 503 重试加两个成功分片')
    assert.deepEqual(etags.sort(), [[1, 2], [2, 2]])
  } finally {
    globalThis.fetch = originalFetch
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('分片 HTTP 200 但响应体不是成功标记时会重试，接受 MULTIPART_PUT_SUCCESS', async () => {
  const originalFetch = globalThis.fetch
  let putCalls = 0
  globalThis.fetch = async () => {
    putCalls += 1
    if (putCalls === 1) return new Response('<html>gateway hiccup</html>', { status: 200 })
    return new Response('MULTIPART_PUT_SUCCESS', { status: 200, headers: { etag: '"MARKER"' } })
  }
  try {
    const client = new BiliClient({ retryBackoffMs: 1 })
    const etag = await client._putPart({
      uploadUrl: 'https://upos.example.com/upload',
      auth: 'A',
      uploadId: 'U',
      blob: Buffer.from('abcd'),
      index: 0,
      totalParts: 1,
      fileSize: 4,
      offset: 0,
    })
    assert.equal(etag, 'MARKER')
    assert.equal(putCalls, 2)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('预上传 HTTP 406 / code 601 被识别为需要人工验证的上传频控', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => jsonResponse({
    OK: 0,
    code: 601,
    message: '您上传视频过快，请您稍作休息后再继续',
  }, 406)
  try {
    const client = new BiliClient()
    await assert.rejects(
      () => client._requestTicket('demo.mp4', 1024),
      (err) => {
        assert.equal(err.name, 'BiliError')
        assert.equal(err.code, 601)
        assert.equal(err.httpStatus, 406)
        assert.equal(err.retryable, true)
        assert.match(err.message, /上传频控/)
        assert.match(err.message, /人机验证/)
        return true
      },
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('601 带 v_voucher 时打开极验验证，验证通过后带已验证 token 重试预上传', async () => {
  const originalFetch = globalThis.fetch
  const calls = []
  const trace = []
  let ticketAttempt = 0
  let solverArgs
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input)
    const body = init.body
    calls.push({ url, init })
    if (url.startsWith('https://member.bilibili.com/preupload')) {
      ticketAttempt += 1
      if (ticketAttempt === 1) {
        assert.equal(new URL(url).searchParams.has('gaia_vtoken'), false)
        return jsonResponse({
          OK: 0,
          code: 601,
          message: '您上传视频过快，请您稍作休息后再继续',
          detail: { v_voucher: 'voucher-1' },
        }, 406)
      }
      const params = new URL(url).searchParams
      assert.equal(params.get('gaia_vtoken'), 'geetest-token')
      assert.match(init.headers.Cookie, /SESSDATA=secret-sess/)
      assert.match(init.headers.Cookie, /x-bili-gaia-vtoken=geetest-token/)
      return jsonResponse({
        OK: 1,
        endpoint: '//upos.example.com',
        upos_uri: 'upos://bucket/a/video.m4s',
        auth: 'AUTH',
        biz_id: 99,
        chunk_size: 4,
      })
    }
    if (url === 'https://api.bilibili.com/x/gaia-vgate/v1/register') {
      assert.equal(init.method, 'POST')
      const form = new URLSearchParams(body)
      assert.equal(form.get('v_voucher'), 'voucher-1')
      assert.equal(form.get('csrf'), 'secret-csrf')
      assert.match(init.headers.Cookie, /SESSDATA=secret-sess/)
      return jsonResponse({
        code: 0,
        data: {
          type: 'geetest',
          token: 'geetest-token',
          geetest: { gt: 'gt-abc', challenge: 'challenge-xyz', success: 1 },
        },
      })
    }
    if (url === 'https://api.bilibili.com/x/gaia-vgate/v1/validate') {
      assert.equal(init.method, 'POST')
      const form = new URLSearchParams(body)
      assert.equal(form.get('challenge'), 'challenge-xyz')
      assert.equal(form.get('token'), 'geetest-token')
      assert.equal(form.get('validate'), 'validate-ok')
      assert.equal(form.get('seccode'), 'seccode-ok')
      assert.equal(form.get('csrf'), 'secret-csrf')
      return jsonResponse({ code: 0, data: { is_valid: 1, grisk_id: 'grisk-123' } })
    }
    throw new Error(`unexpected request: ${url}`)
  }
  try {
    const client = new BiliClient({
      cookie: 'SESSDATA=secret-sess; bili_jct=secret-csrf',
      csrf: 'secret-csrf',
      retryBackoffMs: 0,
      onTrace: (event) => trace.push(event),
      captchaSolver: async (args) => {
        solverArgs = args
        return { validate: 'validate-ok', seccode: 'seccode-ok' }
      },
    })
    const ticket = await client._requestTicket('demo.mp4', 1024)
    assert.equal(ticket.chunk_size, 4)
    assert.equal(solverArgs.mode, 'geetest')
    assert.equal(solverArgs.gt, 'gt-abc')
    assert.equal(solverArgs.challenge, 'challenge-xyz')
    assert.equal(solverArgs.token, 'geetest-token')
    assert.equal(ticketAttempt, 2)
    assert.equal(calls.filter((call) => call.url.includes('/preupload')).length, 2)
    assert.equal(calls.filter((call) => call.url.includes('/gaia-vgate/v1/register')).length, 1)
    assert.equal(calls.filter((call) => call.url.includes('/gaia-vgate/v1/validate')).length, 1)
    const serialized = JSON.stringify(trace)
    for (const secret of ['voucher-1', 'geetest-token', 'validate-ok', 'seccode-ok', 'grisk-123']) {
      assert.equal(serialized.includes(secret), false, `trace 泄露了 ${secret}`)
    }
    assert.match(serialized, /\*\*\*/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('601 风控要求短信验证时，由用户发送短信并输入验证码后继续预上传', async () => {
  const originalFetch = globalThis.fetch
  const calls = []
  const trace = []
  let ticketAttempt = 0
  let solverArgs
  let smsSent = 0
  let smsVerified = 0
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input)
    calls.push({ url, init })
    if (url.startsWith('https://member.bilibili.com/preupload')) {
      ticketAttempt += 1
      if (ticketAttempt === 1) {
        assert.equal(new URL(url).searchParams.has('gaia_vtoken'), false)
        return jsonResponse({
          OK: 0,
          code: 601,
          message: '您上传视频过快，请您稍作休息后再继续',
          detail: { v_voucher: 'voucher-sms' },
        }, 406)
      }
      const params = new URL(url).searchParams
      assert.equal(params.get('gaia_vtoken'), 'sms-token-123')
      assert.match(init.headers.Cookie, /SESSDATA=secret-sess/)
      assert.match(init.headers.Cookie, /x-bili-gaia-vtoken=sms-token-123/)
      return jsonResponse({
        OK: 1,
        endpoint: '//upos.example.com',
        upos_uri: 'upos://bucket/a/video.m4s',
        auth: 'AUTH',
        biz_id: 99,
        chunk_size: 4,
      })
    }
    if (url === 'https://api.bilibili.com/x/gaia-vgate/v1/register') {
      assert.equal(init.method, 'POST')
      const form = new URLSearchParams(init.body)
      assert.equal(form.get('v_voucher'), 'voucher-sms')
      assert.equal(form.get('csrf'), 'secret-csrf')
      return jsonResponse({
        code: 0,
        data: {
          type: 'sms',
          token: 'sms-token-123',
          geetest: null,
          sms: { tel: '156******89', telLen: 11 },
        },
      })
    }
    if (url === 'https://api.bilibili.com/x/gaia-vgate/v1/sendMsg') {
      smsSent += 1
      assert.equal(init.method, 'POST')
      const form = new URLSearchParams(init.body)
      assert.equal(form.get('token'), 'sms-token-123')
      assert.equal(form.get('csrf'), 'secret-csrf')
      assert.match(init.headers.Cookie, /SESSDATA=secret-sess/)
      return jsonResponse({ code: 0, data: { sms: { cooldown_time: 30 } } })
    }
    if (url === 'https://api.bilibili.com/x/gaia-vgate/v1/validate') {
      smsVerified += 1
      assert.equal(init.method, 'POST')
      const form = new URLSearchParams(init.body)
      assert.equal(form.get('code'), '123456')
      assert.equal(form.get('token'), 'sms-token-123')
      assert.equal(form.get('csrf'), 'secret-csrf')
      return jsonResponse({
        code: 0,
        data: { is_valid: 1, grisk_id: 'grisk-should-not-be-used' },
      })
    }
    throw new Error(`unexpected request: ${url}`)
  }
  try {
    const client = new BiliClient({
      cookie: 'SESSDATA=secret-sess; bili_jct=secret-csrf',
      csrf: 'secret-csrf',
      retryBackoffMs: 0,
      onTrace: (event) => trace.push(event),
      captchaSolver: async (args) => {
        solverArgs = args
        const sent = await args.sendSms()
        assert.equal(sent.cooldownTime, 30)
        const verified = await args.verifySms('123456')
        return { token: verified }
      },
    })
    const ticket = await client._requestTicket('demo.mp4', 1024)
    assert.equal(ticket.chunk_size, 4)
    assert.equal(solverArgs.mode, 'sms')
    assert.equal(solverArgs.tel, '156******89')
    assert.equal(solverArgs.token, 'sms-token-123')
    assert.equal(smsSent, 1)
    assert.equal(smsVerified, 1)
    assert.equal(ticketAttempt, 2)
    const serialized = JSON.stringify(trace)
    for (const secret of ['voucher-sms', 'sms-token-123', '123456', 'secret-csrf', 'grisk-should-not-be-used']) {
      assert.equal(serialized.includes(secret), false, `trace 泄露了 ${secret}`)
    }
    assert.match(serialized, /发送短信验证码/)
    assert.match(serialized, /短信验证确认/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('人机验证超时会终止上传并给出可操作提示', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = String(input)
    if (url.startsWith('https://member.bilibili.com/preupload')) {
      return jsonResponse({ OK: 0, code: 601, message: '您上传视频过快', detail: { v_voucher: 'v-1' } }, 406)
    }
    if (url === 'https://api.bilibili.com/x/gaia-vgate/v1/register') {
      return jsonResponse({
        code: 0,
        data: { type: 'geetest', token: 't-1', geetest: { gt: 'g-1', challenge: 'c-1' } },
      })
    }
    throw new Error(`unexpected request: ${url}`)
  }
  try {
    const client = new BiliClient({
      cookie: 'SESSDATA=x; bili_jct=y',
      csrf: 'y',
      captchaSolver: async () => {
        throw new Error('等待人工完成验证超时，请重新调用上传工具')
      },
    })
    await assert.rejects(
      () => client._requestTicket('demo.mp4', 1024),
      (err) => {
        assert.equal(err.name, 'BiliError')
        assert.equal(err.code, 601)
        assert.match(err.message, /人机验证未完成/)
        assert.match(err.message, /超时/)
        return true
      },
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('本地验证页加载极验脚本并收集用户完成后的 validate / seccode', async () => {
  let openedUrl
  const pending = openGaiaCaptchaVerification({
    gt: 'gt-test',
    challenge: 'challenge-test',
    token: 'token-test',
    timeoutMs: 5000,
    openBrowser: async (url) => {
      openedUrl = url
      const page = await fetch(url)
      const html = await page.text()
      assert.equal(page.status, 200)
      assert.match(html, /https:\/\/static\.geetest\.com\/static\/tools\/gt\.js/)
      assert.match(html, /initGeetest\(/)
      assert.match(html, /product:\s*'popup'/)
      assert.match(html, /gt-test/)
      const resultUrl = url.replace('/verify/', '/result/')
      const submitted = await fetch(resultUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ validate: 'validate-user', seccode: 'seccode-user' }),
      })
      assert.equal(submitted.status, 200)
      assert.deepEqual(await submitted.json(), { ok: true })
    },
  })
  assert.deepEqual(await pending, { validate: 'validate-user', seccode: 'seccode-user' })
  assert.match(openedUrl, /^http:\/\/127\.0\.0\.1:\d+\/verify\/[a-f0-9]+$/)
})

test('本地短信验证页由用户触发发送并提交验证码，验证通过后返回 token', async () => {
  let sends = 0
  let checks = 0
  let openedUrl
  const pending = openGaiaSmsVerification({
    token: 'register-token',
    tel: '156******89',
    timeoutMs: 5000,
    sendSms: async () => {
      sends += 1
      return { cooldownTime: 42 }
    },
    verifySms: async (code) => {
      checks += 1
      if (code !== '123456') throw new Error('验证码不正确')
      return 'sms-verified-token'
    },
    openBrowser: async (url) => {
      openedUrl = url
      const page = await fetch(url)
      const html = await page.text()
      assert.equal(page.status, 200)
      assert.match(html, /发送验证码/)
      assert.match(html, /156\*\*\*\*\*\*89/)
      assert.match(html, /确认验证并继续上传/)
      assert.equal(html.includes('register-token'), false)

      const sendUrl = url.replace('/verify/', '/send/')
      const sent = await fetch(sendUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
      assert.equal(sent.status, 200)
      assert.deepEqual(await sent.json(), { ok: true, cooldownTime: 42 })

      const checkUrl = url.replace('/verify/', '/check/')
      const bad = await fetch(checkUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: '000000' }),
      })
      assert.equal(bad.status, 400)
      assert.equal((await bad.json()).ok, false)

      const good = await fetch(checkUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: '123456' }),
      })
      assert.equal(good.status, 200)
      assert.deepEqual(await good.json(), { ok: true })
    },
  })
  assert.deepEqual(await pending, { token: 'sms-verified-token' })
  assert.equal(sends, 1)
  assert.equal(checks, 2)
  assert.match(openedUrl, /^http:\/\/127\.0\.0\.1:\d+\/verify\/[a-f0-9]+$/)
})

test('提交 code=0 但缺少 bvid 时报错，避免误报成功', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = String(input)
    if (url === 'https://api.bilibili.com/x/web-interface/nav') {
      return jsonResponse({
        code: 0,
        data: { mid: 1, wbi_img: { img_url: `https://x/${IMG_KEY}.png`, sub_url: `https://x/${SUB_KEY}.png` } },
      })
    }
    if (url.startsWith('https://member.bilibili.com/preupload')) {
      return jsonResponse({ OK: 1, endpoint: '//upos.example.com', upos_uri: 'upos://b/v', auth: 'A', biz_id: 1, chunk_size: 100 })
    }
    if (url.includes('upos.example.com')) {
      if (url.includes('uploads=')) return jsonResponse({ OK: 1, upload_id: 'U' })
      if (url.includes('uploadId=U')) return jsonResponse({ OK: 1, key: 'b/v' })
    }
    throw new Error('unexpected ' + url)
  }
  try {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-bili-publish-unconfirmed-'))
    const videoPath = path.join(dir, 'v.mp4')
    await fs.writeFile(videoPath, 'x')
    const client = new BiliClient({ cookie: 'SESSDATA=x; bili_jct=y', csrf: 'y', tid: 231 })
    globalThis.fetch = async (input, init = {}) => {
      const url = String(input)
      if (url.startsWith('https://member.bilibili.com/x/vu/web/add/v3')) {
        return jsonResponse({ code: 0, data: { aid: 1 } })
      }
      if (url === 'https://api.bilibili.com/x/web-interface/nav') {
        return jsonResponse({
          code: 0,
          data: { mid: 1, isLogin: true, wbi_img: { img_url: `https://x/${IMG_KEY}.png`, sub_url: `https://x/${SUB_KEY}.png` } },
        })
      }
      if (url.startsWith('https://member.bilibili.com/preupload')) {
        return jsonResponse({ OK: 1, endpoint: '//upos.example.com', upos_uri: 'upos://b/v', auth: 'A', biz_id: 1, chunk_size: 100 })
      }
      if (url.includes('upos.example.com') && init.method === 'PUT') {
        return new Response('MULTIPART_PUT_SUCCESS', { status: 200 })
      }
      if (url.includes('uploads=')) return jsonResponse({ OK: 1, upload_id: 'U' })
      if (url.includes('upos.example.com')) return jsonResponse({ OK: 1, key: 'b/v' })
      throw new Error('unexpected ' + url)
    }
    await assert.rejects(
      client.publish({ videoPath, title: 'x', tags: ['a'], tid: 231 }),
      /缺少 bvid/,
    )
    await fs.rm(dir, { recursive: true, force: true })
  } finally {
    globalThis.fetch = originalFetch
  }
})
