import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

export const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0'

const TICKET_API = 'https://member.bilibili.com/preupload'
const SUBMIT_API = 'https://member.bilibili.com/x/vu/web/add/v3'
const COVER_API = 'https://member.bilibili.com/x/vu/web/cover/up'
const PREDICT_API = 'https://member.bilibili.com/x/vupre/web/archive/types/predict'
const NAV_API = 'https://api.bilibili.com/x/web-interface/nav'

const WBI_MIXIN_TABLE = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62,
  11, 36, 20, 34, 44, 52,
]

const PART_CONCURRENCY = 3
const PART_RETRIES = 4
const PART_RETRY_BACKOFF_MS = 2500
const MAX_COVER_BYTES = 8 * 1024 * 1024

export class BiliError extends Error {
  constructor(message, { stage = 'unknown', code, retryable = false, httpStatus } = {}) {
    super(message)
    this.name = 'BiliError'
    this.stage = stage
    this.code = code
    this.retryable = retryable
    this.httpStatus = httpStatus
  }
}

export function isAbortError(err) {
  return err?.name === 'AbortError' || err?.name === 'TimeoutError'
}

function abortError() {
  const err = new Error('操作已取消')
  err.name = 'AbortError'
  return err
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError())
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function fetchWithTimeout(url, options, timeoutMs, signal) {
  const signals = [AbortSignal.timeout(timeoutMs)]
  if (signal) signals.push(signal)
  return fetch(url, { ...options, signal: AbortSignal.any(signals) })
}

function networkMessage(err) {
  return err?.cause?.code || err?.cause?.message || err?.message || String(err)
}

function shorten(value, max = 240) {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function bodyFailure(body, stage) {
  const code = body?.code
  const message = body?.message || body?.msg || ''
  const detail = [code !== undefined ? `code=${code}` : '', message].filter(Boolean).join(' ')
  return new BiliError(`${stage}失败${detail ? `：${detail}` : `：${shorten(body)}`}`, {
    stage,
    code: typeof code === 'number' ? code : undefined,
    retryable: false,
  })
}

async function readBody(res, stage) {
  let text
  try {
    text = await res.text()
  } catch (err) {
    throw new BiliError(`${stage}失败：读取响应异常（${networkMessage(err)}）`, {
      stage,
      retryable: true,
    })
  }
  try {
    return { text, json: JSON.parse(text) }
  } catch {
    return { text, json: undefined }
  }
}

async function requestJson(url, options, { stage, timeoutMs = 45000, signal }) {
  let res
  try {
    res = await fetchWithTimeout(url, options, timeoutMs, signal)
  } catch (err) {
    if (isAbortError(err) && signal?.aborted) throw abortError()
    throw new BiliError(`${stage}失败：网络请求异常（${networkMessage(err)}）`, {
      stage,
      retryable: true,
    })
  }
  const { text, json } = await readBody(res, stage)
  if (!res.ok) {
    const hint = json && typeof json === 'object'
      ? [json.code, json.message || json.msg].filter((v) => v !== undefined && v !== '').join(' ')
      : shorten(text, 120)
    throw new BiliError(`${stage}失败：HTTP ${res.status}${hint ? `（${hint}）` : ''}`, {
      stage,
      code: typeof json?.code === 'number' ? json.code : undefined,
      retryable: res.status >= 500 || res.status === 429,
      httpStatus: res.status,
    })
  }
  if (!json || typeof json !== 'object') {
    throw new BiliError(`${stage}失败：服务器返回的不是 JSON（${shorten(text, 120)}）`, {
      stage,
      retryable: false,
    })
  }
  return json
}

export function wbiMixinKey(orig) {
  return WBI_MIXIN_TABLE.map((i) => orig[i]).join('').slice(0, 32)
}

export function wbiSign(params, imgKey, subKey) {
  const signed = { ...params, wts: Math.floor(Date.now() / 1000) }
  const cleaned = {}
  for (const key of Object.keys(signed)) {
    cleaned[key] = String(signed[key]).replace(/[!'()*]/g, '')
  }
  const sorted = Object.keys(cleaned).sort().map((key) => [key, cleaned[key]])
  const query = new URLSearchParams(sorted).toString()
  const wRid = crypto.createHash('md5').update(query + wbiMixinKey(imgKey + subKey)).digest('hex')
  return { ...cleaned, w_rid: wRid }
}

export function signedQuery(params, imgKey, subKey) {
  const signed = wbiSign(params, imgKey, subKey)
  return new URLSearchParams(
    Object.keys(signed).sort().map((key) => [key, String(signed[key])]),
  ).toString()
}

export function buildUposUrl(ticket) {
  let endpoint = String(ticket.endpoint || '')
  if (endpoint.startsWith('//')) endpoint = `https:${endpoint}`
  else if (!/^https?:\/\//i.test(endpoint)) endpoint = `https://${endpoint}`
  const uri = String(ticket.upos_uri || '').replace(/^upos:\/\//, '')
  if (!endpoint || !uri) throw new BiliError('预上传响应缺少 endpoint 或 upos_uri', { stage: 'preupload' })
  return `${endpoint.replace(/\/$/, '')}/${uri.replace(/^\/+/, '')}`
}

export function uploadFilenameFromKey(key) {
  const clean = String(key || '').replace(/^\/+/, '')
  return clean.replace(/\.[^./]+$/, '')
}

function headerUrl(params) {
  const query = new URLSearchParams(params).toString()
  return query ? `?${query}` : ''
}

function normalizeCoverMime(filePath, bytes) {
  const ext = path.extname(filePath).toLowerCase()
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg'
  if (ext === '.png') return 'image/png'
  if (ext === '.webp') return 'image/webp'
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg'
  throw new BiliError('封面格式不支持：请使用 PNG、JPG 或 WebP', { stage: 'validate' })
}

export function validatePublishInput(input) {
  const title = typeof input?.title === 'string' ? input.title.trim() : ''
  const desc = typeof input?.desc === 'string' ? input.desc : ''
  const rawTags = Array.isArray(input?.tags)
    ? input.tags
    : typeof input?.tags === 'string'
      ? input.tags.split(',')
      : []
  const tags = rawTags
    .filter((tag) => typeof tag === 'string')
    .map((tag) => tag.trim())
    .filter(Boolean)

  if (!title) throw new BiliError('title 不能为空', { stage: 'validate' })
  if ([...title].length > 80) throw new BiliError('title 超长：最多 80 个字符', { stage: 'validate' })
  if ([...desc].length > 2000) throw new BiliError('desc 超长：最多 2000 个字符', { stage: 'validate' })
  if (tags.length === 0) throw new BiliError('tags 不能为空：至少提供 1 个标签', { stage: 'validate' })
  if (tags.length > 10) throw new BiliError('tags 过多：最多 10 个标签', { stage: 'validate' })
  for (const tag of tags) {
    if (/[,\r\n]/.test(tag)) {
      throw new BiliError(`标签「${tag}」不能包含逗号或换行`, { stage: 'validate' })
    }
  }
  if ([title, desc, ...tags].some((value) => value.includes('\ufffd'))) {
    throw new BiliError('元数据含 U+FFFD 替换字符，疑似编码已损坏，请先修正文本', { stage: 'validate' })
  }

  let tid = input?.tid
  if (tid === undefined || tid === null) tid = 231
  if (!Number.isInteger(tid) || tid <= 0) {
    throw new BiliError('tid 必须是正整数分区 ID，例如 231（计算机技术）', { stage: 'validate' })
  }

  return {
    title,
    desc,
    tags,
    tid,
    tag: tags.join(','),
    dynamic: typeof input?.dynamic === 'string' ? input.dynamic : '',
    noReprint: Boolean(input?.noReprint),
    submit: input?.submit !== false,
    warnings: [title, desc, ...tags].some((value) => value.includes('??'))
      ? ['元数据中出现「??」，请确认不是中文编码损坏']
      : [],
  }
}

export function extractWbiKeys(navBody) {
  const wbi = navBody?.data?.wbi_img || {}
  const imgUrl = String(wbi.img_url || '')
  const subUrl = String(wbi.sub_url || '')
  const imgKey = imgUrl.split('/').pop()?.split('.')[0] || ''
  const subKey = subUrl.split('/').pop()?.split('.')[0] || ''
  if (!imgKey || !subKey) {
    throw new BiliError('nav 接口没有返回 WBI 签名素材（wbi_img）', { stage: 'nav' })
  }
  return { imgKey, subKey }
}

export class BiliClient {
  constructor({ cookie, csrf, uid, retryBackoffMs } = {}) {
    this.cookie = cookie || ''
    this.csrf = csrf || ''
    this.uid = uid
    this.retryBackoffMs = Number.isFinite(retryBackoffMs) && retryBackoffMs >= 0
      ? retryBackoffMs
      : PART_RETRY_BACKOFF_MS
  }

  headers(extra = {}) {
    const headers = {
      Accept: 'application/json, text/plain, */*',
      'User-Agent': BROWSER_UA,
      Referer: 'https://member.bilibili.com/',
      Origin: 'https://member.bilibili.com',
      ...extra,
    }
    if (this.cookie) headers.Cookie = this.cookie
    return headers
  }

  async nav({ signal } = {}) {
    return requestJson(NAV_API, {
      method: 'GET',
      headers: this.headers({ Referer: 'https://www.bilibili.com/' }),
    }, { stage: '账号检查', timeoutMs: 25000, signal })
  }

  async predictType(title, { signal } = {}) {
    const form = new URLSearchParams({ filename: '', title })
    const body = await requestJson(
      `${PREDICT_API}?ts=${Date.now()}&csrf=${encodeURIComponent(this.csrf)}`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/x-www-form-urlencoded' }),
        body: form,
      },
      { stage: '预测稿件分区', timeoutMs: 30000, signal },
    )
    if (body.code !== 0) throw bodyFailure(body, '预测稿件分区')
    const items = Array.isArray(body.data) ? body.data : []
    if (items.length === 0) throw new BiliError('预测稿件分区失败：接口没有返回分区', { stage: '预测稿件分区' })
    const first = items[0] || {}
    const humanType = first.human_type || {}
    const tid = Number(first.id)
    if (!Number.isInteger(tid) || tid <= 0) {
      throw new BiliError(`预测稿件分区失败：返回的 tid 非法（${first.id}）`, { stage: '预测稿件分区' })
    }
    const humanType2 = humanType.id !== undefined && humanType.id !== null && Number.isFinite(Number(humanType.id))
      ? Number(humanType.id)
      : undefined
    return { tid, humanType2, name: typeof first.name === 'string' ? first.name : '' }
  }

  async uploadCover(coverPath, { signal } = {}) {
    if (!coverPath) return ''
    let bytes
    try {
      bytes = await fs.readFile(coverPath)
    } catch (err) {
      throw new BiliError(`读取封面失败：${coverPath}（${err.message}）`, { stage: '封面' })
    }
    if (bytes.length === 0) throw new BiliError('封面文件为空', { stage: '封面' })
    if (bytes.length > MAX_COVER_BYTES) {
      throw new BiliError('封面文件过大：最多 8 MB', { stage: '封面' })
    }
    const mime = normalizeCoverMime(coverPath, bytes)
    const form = new URLSearchParams({
      csrf: this.csrf,
      cover: `data:${mime};base64,${bytes.toString('base64')}`,
    })
    const body = await requestJson(
      `${COVER_API}?ts=${Date.now()}`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/x-www-form-urlencoded' }),
        body: form,
      },
      { stage: '封面上传', timeoutMs: 60000, signal },
    )
    if (body.code !== 0) throw bodyFailure(body, '封面上传')
    const url = String(body.data?.url || '')
    if (!url) throw new BiliError('封面上传失败：接口没有返回 URL', { stage: '封面上传' })
    return url.startsWith('//') ? `https:${url}` : url
  }

  async publish({
    videoPath,
    title,
    desc = '',
    tags,
    tid,
    cover: coverPath,
    dynamic = '',
    noReprint = false,
    submit = true,
    signal,
    onProgress,
  }) {
    const meta = validatePublishInput({ title, desc, tags, tid, dynamic, noReprint, submit })
    if (!path.isAbsolute(videoPath)) {
      throw new BiliError('video 必须为绝对路径', { stage: 'validate' })
    }
    let stat
    try {
      stat = await fs.stat(videoPath)
    } catch (err) {
      throw new BiliError(`读取视频失败：${videoPath}（${err.message}）`, { stage: 'validate' })
    }
    if (!stat.isFile()) throw new BiliError(`video 不是文件：${videoPath}`, { stage: 'validate' })
    if (stat.size <= 0) throw new BiliError('视频文件为空', { stage: 'validate' })
    const fileSize = stat.size
    const filename = path.basename(videoPath)
    const progress = (value) => {
      try {
        onProgress?.(value)
      } catch {
        // 进度回调只用于日志，不能中断上传
      }
    }

    if (!this.cookie || !this.csrf) {
      throw new BiliError('尚未保存完整的 B 站登录凭据，请先调用 bili_login 完成登录', { stage: 'auth' })
    }

    const nav = await this.nav({ signal })
    if (nav.code !== 0 || !nav.data?.isLogin) {
      throw new BiliError('B 站登录已失效：请调用 bili_login 重新登录', { stage: 'auth', code: nav.code })
    }
    const account = {
      uid: nav.data.mid,
      uname: nav.data.uname || '',
    }
    const { imgKey, subKey } = extractWbiKeys(nav)

    let partition
    if (this.tid) partition = { tid: this.tid, humanType2: this.humanType2, name: '', predicted: false }
    else {
      try {
        partition = { ...(await this.predictType(meta.title, { signal })), predicted: true }
      } catch (err) {
        if (err?.stage === 'auth') throw err
        partition = { tid: meta.tid, humanType2: undefined, name: '', predicted: false }
        meta.warnings.push(`未能从预测接口取得新分区，已回退到 tid=${meta.tid}：${err.message}`)
      }
    }
    progress({ stage: 'validated', fileSize, filename, submit: meta.submit, partition })

    const coverUrl = await this.uploadCover(coverPath, { signal })
    progress({ stage: 'cover', uploaded: Boolean(coverUrl) })

    const ticket = await this._requestTicket(filename, fileSize, signal)
    progress({ stage: 'ticket', bizId: ticket.biz_id, chunkSize: ticket.chunk_size })
    const uploadUrl = buildUposUrl(ticket)
    const auth = String(ticket.auth || '')
    const bizIdRaw = ticket.biz_id
    const uploadId = await this._openSession(uploadUrl, auth, bizIdRaw, ticket.chunk_size, fileSize, signal)
    const { etags, totalParts, chunkSize } = await this._uploadParts({
      filePath: videoPath,
      fileSize,
      chunkSize: Number(ticket.chunk_size),
      uploadUrl,
      auth,
      uploadId,
      signal,
      onPartProgress: (done, totalParts) => {
        const percent = totalParts ? Math.floor((done / totalParts) * 100) : 100
        progress({ stage: 'uploading', uploadedParts: done, totalParts, percent })
      },
    })
    progress({ stage: 'sealing', totalParts })
    const sealed = await this._seal({
      uploadUrl,
      auth,
      uploadId,
      bizIdRaw,
      filename,
      etags,
      totalParts,
      ticket,
      signal,
    })
    const bizId = Number(bizIdRaw)
    if (!Number.isFinite(bizId)) {
      throw new BiliError(`预上传返回的 biz_id 非法：${bizIdRaw}`, { stage: 'preupload' })
    }
    progress({ stage: 'uploaded', bizId, filename: sealed.filename })

    if (!meta.submit) {
      return {
        ok: true,
        submitted: false,
        account,
        title: meta.title,
        video: filename,
        size: fileSize,
        bizId,
        filename: sealed.filename,
        coverUrl,
        tid: partition.tid,
        partitionName: partition.name,
        human_type2: partition.humanType2,
        warnings: meta.warnings,
        note: '视频已上传到 B 站存储但尚未提交稿件。再次运行无法复用本次上传；正式投稿请把 submit 设为 true。',
      }
    }

    progress({ stage: 'submitting', title: meta.title })
    const result = await this._submit({
      meta,
      partition,
      coverUrl,
      filename: sealed.filename,
      cid: bizId,
      imgKey,
      subKey,
      signal,
    })
    return {
      ok: true,
      submitted: true,
      account,
      title: meta.title,
      desc: meta.desc,
      tags: meta.tags,
      tid: partition.tid,
      partitionName: partition.name,
      human_type2: partition.humanType2,
      predictedPartition: partition.predicted,
      video: filename,
      size: fileSize,
      bizId,
      filename: sealed.filename,
      coverUrl,
      aid: result.aid,
      bvid: result.bvid,
      url: result.bvid ? `https://www.bilibili.com/video/${result.bvid}` : undefined,
      warnings: meta.warnings,
    }
  }

  async _requestTicket(filename, size, signal) {
    const params = {
      name: filename,
      size: String(size),
      r: 'upos',
      profile: 'ugcfx/bup',
      ssl: '0',
      version: '2.14.0',
      build: '2140000',
      webVersion: '2.14.0',
    }
    let body
    try {
      body = await requestJson(`${TICKET_API}?${headerUrl(params).slice(1)}`, {
        method: 'GET',
        headers: this.headers({ Referer: 'https://www.bilibili.com/' }),
      }, { stage: '申请上传凭据', timeoutMs: 30000, signal })
    } catch (err) {
      if (err instanceof BiliError && (
        err.httpStatus === 406
        || err.code === 601
        || err.code === 406
        || /上传视频过快/.test(err.message)
      )) {
        throw new BiliError(
          'B 站触发上传频控（HTTP 406 / code 601）：请先在创作中心网页端手动上传一次视频并完成人机验证，或稍后再试；插件不会自动绕过验证码。',
          { stage: '申请上传凭据', code: 601, retryable: true, httpStatus: 406 },
        )
      }
      throw err
    }
    if (body.OK !== 1) throw bodyFailure(body, '申请上传凭据')
    const chunkSize = Number(body.chunk_size)
    if (!Number.isFinite(chunkSize) || chunkSize <= 0) {
      throw new BiliError('申请上传凭据失败：chunk_size 非法', { stage: 'preupload' })
    }
    return body
  }

  async _openSession(uploadUrl, auth, bizId, chunkSize, fileSize, signal) {
    const query = headerUrl({
      uploads: '',
      output: 'json',
      profile: 'ugcfx/bup',
      filesize: String(fileSize),
      partsize: String(chunkSize),
      biz_id: String(bizId),
    })
    const body = await requestJson(`${uploadUrl}${query}`, {
      method: 'POST',
      headers: this.headers({
        'x-upos-auth': auth,
        Referer: 'https://www.bilibili.com/',
        Origin: 'https://www.bilibili.com',
      }),
    }, { stage: '开启分片会话', timeoutMs: 30000, signal })
    if (body.OK !== 1 || !body.upload_id) {
      throw bodyFailure(body, '开启分片会话')
    }
    return String(body.upload_id)
  }

  async _putPart({ uploadUrl, auth, uploadId, blob, index, totalParts, fileSize, offset, signal }) {
    const params = new URLSearchParams({
      uploadId: String(uploadId),
      chunks: String(totalParts),
      total: String(fileSize),
      chunk: String(index),
      size: String(blob.length),
      partNumber: String(index + 1),
      start: String(offset),
      end: String(offset + blob.length),
    })
    let lastError = ''
    for (let attempt = 1; attempt <= PART_RETRIES; attempt += 1) {
      if (signal?.aborted) throw abortError()
      try {
        const res = await fetchWithTimeout(`${uploadUrl}?${params}`, {
          method: 'PUT',
          headers: {
            'User-Agent': BROWSER_UA,
            'x-upos-auth': auth,
            'Content-Type': 'application/octet-stream',
            Origin: 'https://www.bilibili.com',
            Referer: 'https://www.bilibili.com/',
          },
          body: blob,
        }, 240000, signal)
        const text = await res.text()
        if (res.ok) {
          const marker = text.trim()
          if (marker === '' || /MULTIPART_PUT_SUCCESS/i.test(marker)) {
            return (res.headers.get('etag') || 'etag').replace(/^"|"$/g, '')
          }
          lastError = `HTTP ${res.status} 响应异常：${shorten(text, 120)}`
        } else {
          lastError = `HTTP ${res.status} ${shorten(text, 120)}`
        }
        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) break
      } catch (err) {
        if (signal?.aborted) throw abortError()
        lastError = networkMessage(err)
      }
      if (attempt < PART_RETRIES) await delay(this.retryBackoffMs, signal)
    }
    throw new BiliError(`分片 ${index + 1}/${totalParts} 上传失败：${lastError}`, {
      stage: 'upload_part',
      retryable: true,
    })
  }

  async _uploadParts({ filePath, fileSize, chunkSize, uploadUrl, auth, uploadId, signal, onPartProgress }) {
    if (!Number.isFinite(chunkSize) || chunkSize <= 0) {
      throw new BiliError('分片大小非法', { stage: 'preupload' })
    }
    const totalParts = Math.ceil(fileSize / chunkSize)
    if (totalParts <= 0) throw new BiliError('视频文件为空，无法分片', { stage: 'validate' })
    const etags = new Array(totalParts)
    const file = await fs.open(filePath, 'r')
    const controller = new AbortController()
    let primaryError
    const onExternalAbort = () => controller.abort(abortError())
    if (signal) {
      if (signal.aborted) controller.abort(abortError())
      else signal.addEventListener('abort', onExternalAbort, { once: true })
    }
    let nextIndex = 0
    let uploaded = 0
    const worker = async () => {
      while (!controller.signal.aborted) {
        const index = nextIndex
        nextIndex += 1
        if (index >= totalParts) return
        try {
          const offset = index * chunkSize
          const length = Math.min(chunkSize, fileSize - offset)
          const buffer = Buffer.allocUnsafe(length)
          const { bytesRead } = await file.read(buffer, 0, length, offset)
          if (bytesRead !== length) throw new Error(`读取分片 ${index + 1} 时文件长度发生变化`)
          const etag = await this._putPart({
            uploadUrl,
            auth,
            uploadId,
            blob: buffer,
            index,
            totalParts,
            fileSize,
            offset,
            signal: controller.signal,
          })
          etags[index] = etag
          uploaded += 1
          onPartProgress?.(uploaded, totalParts)
        } catch (err) {
          if (!primaryError && !signal?.aborted) primaryError = err
          controller.abort(err)
          return
        }
      }
    }
    try {
      await Promise.all(
        Array.from({ length: Math.min(PART_CONCURRENCY, totalParts) }, () => worker()),
      )
    } finally {
      signal?.removeEventListener('abort', onExternalAbort)
      await file.close()
    }
    if (signal?.aborted) throw abortError()
    if (primaryError) throw primaryError
    if (uploaded !== totalParts) {
      throw new BiliError(`分片上传未完成：${uploaded}/${totalParts}`, {
        stage: 'upload_part',
        retryable: true,
      })
    }
    return { etags, totalParts, chunkSize }
  }

  async _seal({ uploadUrl, auth, uploadId, bizIdRaw, filename, etags, totalParts, ticket, signal }) {
    const parts = etags.map((eTag, index) => ({ partNumber: index + 1, eTag: eTag || 'etag' }))
    const query = headerUrl({
      name: filename,
      uploadId: String(uploadId),
      biz_id: String(bizIdRaw),
      output: 'json',
      profile: 'ugcfx/bup',
    })
    const body = await requestJson(`${uploadUrl}${query}`, {
      method: 'POST',
      headers: this.headers({
        'x-upos-auth': auth,
        'Content-Type': 'application/json; charset=UTF-8',
        Referer: 'https://www.bilibili.com/',
        Origin: 'https://www.bilibili.com',
      }),
      body: JSON.stringify({ parts }),
    }, { stage: '合并分片', timeoutMs: 60000, signal })
    if (body.OK !== 1) throw bodyFailure(body, '合并分片')
    const key = body.key || ticket?.upos_uri
    const filenameBase = uploadFilenameFromKey(key)
    if (!filenameBase) {
      throw new BiliError('合并分片成功但没有取得视频文件名（key）', { stage: 'seal' })
    }
    return { filename: filenameBase, key: String(key || ''), totalParts }
  }

  async _submit({ meta, partition, coverUrl, filename, cid, imgKey, subKey, signal }) {
    const payload = {
      videos: [{
        filename,
        title: meta.title,
        desc: '',
        cid,
      }],
      cover: coverUrl || '',
      cover43: '',
      title: meta.title,
      copyright: 1,
      tid: partition.tid,
      tag: meta.tag,
      desc_format_id: 9999,
      desc: meta.desc,
      recreate: -1,
      dynamic: meta.dynamic,
      interactive: 0,
      act_reserve_create: 0,
      no_disturbance: 0,
      no_reprint: meta.noReprint ? 1 : 0,
      subtitle: { open: 0, lan: '' },
      dolby: 0,
      lossless_music: 0,
      up_selection_reply: false,
      up_close_reply: false,
      up_close_danmu: false,
      web_os: 3,
      csrf: this.csrf,
    }
    if (partition.humanType2) payload.human_type2 = partition.humanType2

    const query = signedQuery({
      web_location: '333.1024',
      ts: String(Date.now()),
      csrf: this.csrf,
    }, imgKey, subKey)
    const body = await requestJson(`${SUBMIT_API}?${query}`, {
      method: 'POST',
      headers: this.headers({
        'Content-Type': 'application/json',
        Referer: 'https://member.bilibili.com/platform/upload/video/frame',
        Origin: 'https://member.bilibili.com',
      }),
      body: JSON.stringify(payload),
    }, { stage: '提交稿件', timeoutMs: 60000, signal })
    if (body.code !== 0) throw bodyFailure(body, '提交稿件')
    const data = body.data || {}
    if (!data.bvid) {
      throw new BiliError(
        '提交稿件返回成功但缺少 bvid，无法确认稿件是否已创建。请先到 B 站创作中心核对，不要直接重复投稿',
        { stage: '提交确认', code: body.code },
      )
    }
    return {
      aid: data.aid,
      bvid: typeof data.bvid === 'string' ? data.bvid : '',
      rawCode: body.code,
    }
  }
}
