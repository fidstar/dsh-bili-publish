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
    const client = new BiliClient({ cookie: 'SESSDATA=x; bili_jct=CSRF', csrf: 'CSRF' })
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
