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
const GAIA_REGISTER_API = 'https://api.bilibili.com/x/gaia-vgate/v1/register'
const GAIA_SEND_MSG_API = 'https://api.bilibili.com/x/gaia-vgate/v1/sendMsg'
const GAIA_VALIDATE_API = 'https://api.bilibili.com/x/gaia-vgate/v1/validate'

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

const TRACE_BODY_LIMIT = 4000
const SENSITIVE_TRACE_KEY =
  /^(?:cookie|set-cookie|csrf|auth|x-upos-auth|authorization|upload_?id|w_rid|sessdata|bili_jct|dedeuserid__ckmd5|bili_ticket|access_key|access_token|refresh_token|token|validate|seccode|grisk_id|gaia_vtoken|v_voucher|x-bili-gaia-vvoucher|x-bili-gaia-vtoken)$/i

function redactTraceString(value) {
  return String(value ?? '')
    .replace(
      /((?:SESSDATA|bili_jct|DedeUserID__ckMd5|DedeUserID|sid|bili_ticket)\s*=\s*)[^;\s\r\n]+/gi,
      '$1***',
    )
    .replace(/((?:csrf|auth|x-upos-auth|gaia_vtoken|grisk_id|validate|seccode|v_voucher|x-bili-gaia-vtoken)\s*[=:]\s*)[^\s&,;"'}]+/gi, '$1***')
}

function sanitizeTraceValue(value, key) {
  if (key && SENSITIVE_TRACE_KEY.test(key)) return '***'
  if (key && /^code$/i.test(key) && typeof value === 'string' && /^\d{4,8}$/.test(value.trim())) {
    return '***'
  }
  if (typeof value === 'string') {
    if (/^data:image\//i.test(value)) {
      const comma = value.indexOf(',')
      return comma >= 0 ? `${value.slice(0, comma + 1)}<已隐藏 ${value.length} 字符>` : '<图片数据已隐藏>'
    }
    return redactTraceString(value)
  }
  if (Array.isArray(value)) return value.map((item) => sanitizeTraceValue(item))
  if (value && typeof value === 'object') {
    const result = {}
    for (const [itemKey, item] of Object.entries(value)) {
      result[itemKey] = sanitizeTraceValue(item, itemKey)
    }
    return result
  }
  return value
}

function sanitizeTraceUrl(rawUrl) {
  try {
    const url = new URL(String(rawUrl))
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_TRACE_KEY.test(key)) {
        url.searchParams.set(key, '***')
        continue
      }
      const value = url.searchParams.get(key)
      if (value && /^data:image\//i.test(value)) url.searchParams.set(key, '<图片数据已隐藏>')
    }
    return url.toString()
  } catch {
    return redactTraceString(rawUrl)
  }
}

function sanitizeTraceHeaders(headers) {
  if (!headers) return undefined
  const entries = typeof headers.entries === 'function'
    ? [...headers.entries()]
    : Object.entries(headers)
  const result = {}
  for (const [key, value] of entries) {
    result[key] = SENSITIVE_TRACE_KEY.test(key) ? '***' : redactTraceString(value)
  }
  return result
}

function binaryBodySummary(body) {
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(body)) return { binaryBytes: body.length }
  if (body instanceof ArrayBuffer) return { binaryBytes: body.byteLength }
  if (ArrayBuffer.isView(body)) return { binaryBytes: body.byteLength }
  if (typeof body === 'string') return { binaryBytes: Buffer.byteLength(body) }
  return { binaryBytes: 0 }
}

function summarizeTraceRequestBody(body) {
  if (body === undefined || body === null) return undefined
  if (typeof body === 'string') {
    try {
      const parsed = JSON.parse(body)
      if (parsed && typeof parsed === 'object') return sanitizeTraceValue(parsed)
    } catch {
      // 不是 JSON，继续尝试表单
    }
    try {
      const entries = [...new URLSearchParams(body).entries()]
      if (entries.length > 0) return sanitizeTraceValue(Object.fromEntries(entries))
    } catch {
      // 不是表单
    }
    return redactTraceString(body)
  }
  if (body instanceof URLSearchParams) {
    return sanitizeTraceValue(Object.fromEntries(body.entries()))
  }
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(body)) return { binaryBytes: body.length }
  if (body instanceof ArrayBuffer) return { binaryBytes: body.byteLength }
  if (ArrayBuffer.isView(body)) return { binaryBytes: body.byteLength }
  if (typeof body === 'object') return sanitizeTraceValue(body)
  return redactTraceString(body)
}

function summarizeTraceResponseBody(value) {
  const sanitized = typeof value === 'string'
    ? redactTraceString(value)
    : sanitizeTraceValue(value)
  if (typeof sanitized === 'string' && sanitized.length > TRACE_BODY_LIMIT) {
    return `${sanitized.slice(0, TRACE_BODY_LIMIT)}…（共 ${sanitized.length} 字符）`
  }
  return sanitized
}

async function tracedFetch(url, options, {
  stage,
  timeoutMs = 45000,
  signal,
  trace,
  binaryBody = false,
  attempt,
} = {}) {
  const startedAt = Date.now()
  const headers = sanitizeTraceHeaders(options?.headers)
  const requestBody = binaryBody
    ? binaryBodySummary(options?.body)
    : summarizeTraceRequestBody(options?.body)
  const snapshot = {
    stage,
    method: String(options?.method || 'GET').toUpperCase(),
    url: sanitizeTraceUrl(url),
    ...(headers ? { headers } : {}),
    ...(requestBody !== undefined ? { requestBody } : {}),
    ...(attempt !== undefined ? { attempt } : {}),
  }

  let res
  try {
    res = await fetchWithTimeout(url, options, timeoutMs, signal)
  } catch (err) {
    if (isAbortError(err) && signal?.aborted) throw abortError()
    const message = redactTraceString(networkMessage(err))
    trace?.({ ...snapshot, elapsedMs: Date.now() - startedAt, error: message })
    throw new BiliError(`${stage}失败：网络请求异常（${message}）`, {
      stage,
      retryable: true,
    })
  }

  let text
  try {
    text = await res.text()
  } catch (err) {
    const message = redactTraceString(networkMessage(err))
    trace?.({
      ...snapshot,
      status: res.status,
      responseHeaders: sanitizeTraceHeaders(res.headers),
      elapsedMs: Date.now() - startedAt,
      error: message,
    })
    throw new BiliError(`${stage}失败：读取响应异常（${message}）`, {
      stage,
      retryable: true,
    })
  }

  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  trace?.({
    ...snapshot,
    status: res.status,
    responseHeaders: sanitizeTraceHeaders(res.headers),
    responseBody: summarizeTraceResponseBody(json ?? text),
    elapsedMs: Date.now() - startedAt,
  })
  return { res, text, json }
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

function isUploadTooFastError(err) {
  return err instanceof BiliError && (
    err.httpStatus === 406
    || err.code === 601
    || err.code === 406
    || /上传视频过快/.test(err.message)
  )
}

function extractGaiaVoucher(err) {
  const body = err?.body
  const voucher = body?.detail?.v_voucher
    || body?.data?.v_voucher
    || body?.v_voucher
    || err?.responseHeaders?.get?.('x-bili-gaia-vvoucher')
  return typeof voucher === 'string' && voucher.trim() ? voucher.trim() : ''
}

async function requestJson(url, options, { stage, timeoutMs = 45000, signal, trace }) {
  const { res, text, json } = await tracedFetch(url, options, {
    stage,
    timeoutMs,
    signal,
    trace,
  })
  if (!res.ok) {
    const hint = json && typeof json === 'object'
      ? [json.code, json.message || json.msg].filter((v) => v !== undefined && v !== '').join(' ')
      : shorten(text, 120)
    const error = new BiliError(`${stage}失败：HTTP ${res.status}${hint ? `（${hint}）` : ''}`, {
      stage,
      code: typeof json?.code === 'number' ? json.code : undefined,
      retryable: res.status >= 500 || res.status === 429,
      httpStatus: res.status,
    })
    // 保留已脱敏前拦截的原始业务响应，供调用方读取 B 站风控下发的 detail.v_voucher 等字段。
    error.body = json ?? text
    error.responseHeaders = res.headers
    throw error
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
  constructor({ cookie, csrf, uid, retryBackoffMs, onTrace, captchaSolver, captchaTimeoutMs } = {}) {
    this.cookie = cookie || ''
    this.csrf = csrf || ''
    this.uid = uid
    this.captchaSolver = typeof captchaSolver === 'function' ? captchaSolver : undefined
    this.captchaTimeoutMs = Number.isFinite(captchaTimeoutMs) && captchaTimeoutMs > 0
      ? captchaTimeoutMs
      : 5 * 60 * 1000
    this.retryBackoffMs = Number.isFinite(retryBackoffMs) && retryBackoffMs >= 0
      ? retryBackoffMs
      : PART_RETRY_BACKOFF_MS
    this.traceSeq = 0
    this.trace = typeof onTrace === 'function'
      ? (event) => {
          this.traceSeq += 1
          try {
            onTrace({ seq: this.traceSeq, ...event })
          } catch {
            // 调试回调不能影响上传
          }
        }
      : undefined
  }

  headers(extra = {}) {
    const headers = {
      Accept: 'application/json, text/plain, */*',
      'User-Agent': BROWSER_UA,
      Referer: 'https://member.bilibili.com/',
      Origin: 'https://member.bilibili.com',
      ...extra,
    }
    if (this.cookie && headers.Cookie === undefined) headers.Cookie = this.cookie
    return headers
  }

  async nav({ signal } = {}) {
    return requestJson(NAV_API, {
      method: 'GET',
      headers: this.headers({ Referer: 'https://www.bilibili.com/' }),
    }, { stage: '账号检查', timeoutMs: 25000, signal, trace: this.trace })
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
      { stage: '预测稿件分区', timeoutMs: 30000, signal, trace: this.trace },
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
      { stage: '封面上传', timeoutMs: 60000, signal, trace: this.trace },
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
      body = await this._preupload(params, signal)
    } catch (err) {
      if (!isUploadTooFastError(err)) throw err
      const voucher = extractGaiaVoucher(err)
      if (!voucher) {
        throw new BiliError(
          'B 站触发上传频控（HTTP 406 / code 601），但响应没有返回可用的 v_voucher，无法启动人机验证：请先在创作中心网页端手动上传一次视频，或稍后再试；插件不会绕过风控。',
          { stage: '申请上传凭据', code: 601, retryable: true, httpStatus: 406 },
        )
      }
      const griskId = await this._verifyGaiaVoucher(voucher, signal)
      try {
        body = await this._preupload({ ...params, gaia_vtoken: griskId }, signal, griskId)
      } catch (retryErr) {
        if (isUploadTooFastError(retryErr)) {
          throw new BiliError(
            '已在验证窗口完成人机验证，但 B 站仍返回上传频控（HTTP 406 / code 601）。请等待一段时间后再试；插件不会绕过风控。',
            { stage: '申请上传凭据', code: 601, retryable: true, httpStatus: 406 },
          )
        }
        throw retryErr
      }
    }
    if (body.OK !== 1) throw bodyFailure(body, '申请上传凭据')
    const chunkSize = Number(body.chunk_size)
    if (!Number.isFinite(chunkSize) || chunkSize <= 0) {
      throw new BiliError('申请上传凭据失败：chunk_size 非法', { stage: 'preupload' })
    }
    return body
  }

  async _preupload(params, signal, griskId) {
    const headers = this.headers({ Referer: 'https://www.bilibili.com/' })
    if (griskId) headers.Cookie = `${this.cookie}; x-bili-gaia-vtoken=${griskId}`
    return requestJson(`${TICKET_API}?${headerUrl(params).slice(1)}`, {
      method: 'GET',
      headers,
    }, { stage: '申请上传凭据', timeoutMs: 30000, signal, trace: this.trace })
  }

  async _verifyGaiaVoucher(voucher, signal) {
    const stage = '人机验证'
    if (typeof this.captchaSolver !== 'function') {
      throw new BiliError(
        'B 站要求完成人机验证（HTTP 406 / code 601），但当前插件没有可用的验证窗口实现。请在创作中心网页端手动上传一次，或稍后再试。',
        { stage, code: 601, httpStatus: 406, retryable: true },
      )
    }
    const registerForm = new URLSearchParams({ v_voucher: voucher, csrf: this.csrf })
    const register = await requestJson(GAIA_REGISTER_API, {
      method: 'POST',
      headers: this.headers({
        'Content-Type': 'application/x-www-form-urlencoded',
        Referer: 'https://www.bilibili.com/',
        Origin: 'https://www.bilibili.com',
      }),
      body: registerForm,
    }, { stage: '人机验证注册', timeoutMs: 30000, signal, trace: this.trace })
    if (register.code !== 0) {
      throw new BiliError(
        `人机验证注册失败：${[register.code, register.message].filter(Boolean).join(' ')}`,
        { stage, code: typeof register.code === 'number' ? register.code : undefined },
      )
    }
    const token = register.data?.token
    const kind = register.data?.type
    let solved
    if (kind === 'sms') {
      const tel = register.data?.sms?.tel
      if (!token || !tel) {
        throw new BiliError(
          '短信验证注册失败：B 站响应缺少 token 或手机号，请稍后再试。',
          { stage, code: 601, httpStatus: 406 },
        )
      }
      try {
        solved = await this.captchaSolver({
          mode: 'sms',
          token: String(token),
          tel: String(tel),
          timeoutMs: this.captchaTimeoutMs,
          signal,
          sendSms: () => this._sendGaiaSms(String(token), signal),
          verifySms: (code) => this._validateGaiaSms(String(token), code, signal),
        })
      } catch (err) {
        if (err?.name === 'AbortError') throw abortError()
        throw new BiliError(`短信验证未完成：${err?.message || err}`, {
          stage,
          code: 601,
          httpStatus: 406,
          retryable: true,
        })
      }
      const verifiedToken = typeof solved?.token === 'string' ? solved.token.trim() : ''
      if (!verifiedToken) {
        throw new BiliError('短信验证未返回有效的验证凭据', { stage, code: 601, httpStatus: 406 })
      }
      return verifiedToken
    }
    const geetest = register.data?.geetest
    const gt = geetest?.gt
    const challenge = geetest?.challenge
    if (kind !== 'geetest' || !gt || !challenge || !token) {
      throw new BiliError(
        `人机验证注册失败：当前风控类型（${kind || '未知'}）暂不支持或缺少必要参数，请稍后再试。`,
        { stage, code: 601, httpStatus: 406 },
      )
    }
    try {
      solved = await this.captchaSolver({
        mode: 'geetest',
        gt: String(gt),
        challenge: String(challenge),
        token: String(token),
        timeoutMs: this.captchaTimeoutMs,
        signal,
      })
    } catch (err) {
      if (err?.name === 'AbortError') throw abortError()
      throw new BiliError(`人机验证未完成：${err?.message || err}`, {
        stage,
        code: 601,
        httpStatus: 406,
        retryable: true,
      })
    }
    const validate = typeof solved?.validate === 'string' ? solved.validate.trim() : ''
    const seccode = typeof solved?.seccode === 'string' ? solved.seccode.trim() : ''
    if (!validate || !seccode) {
      throw new BiliError('人机验证未返回完整的 validate / seccode', { stage, code: 601 })
    }
    const validateForm = new URLSearchParams({
      challenge: String(challenge),
      token: String(token),
      validate,
      seccode,
      csrf: this.csrf,
    })
    const validation = await requestJson(GAIA_VALIDATE_API, {
      method: 'POST',
      headers: this.headers({
        'Content-Type': 'application/x-www-form-urlencoded',
        Referer: 'https://www.bilibili.com/',
        Origin: 'https://www.bilibili.com',
      }),
      body: validateForm,
    }, { stage: '人机验证确认', timeoutMs: 30000, signal, trace: this.trace })
    if (validation.code !== 0 || Number(validation.data?.is_valid) !== 1) {
      throw new BiliError(
        `人机验证未通过：${[validation.code, validation.message].filter(Boolean).join(' ') || '验证结果无效'}`,
        { stage, code: typeof validation.code === 'number' ? validation.code : undefined },
      )
    }
    // B 站网页端 CaptchaLoader 在 v1 校验通过后，会把注册时拿到的 token
    // 作为 gaia_vtoken 使用（而不是校验响应里的 grisk_id）。
    return String(token)
  }

  async _sendGaiaSms(token, signal) {
    const stage = '发送短信验证码'
    const response = await requestJson(GAIA_SEND_MSG_API, {
      method: 'POST',
      headers: this.headers({
        'Content-Type': 'application/x-www-form-urlencoded',
        Referer: 'https://www.bilibili.com/',
        Origin: 'https://www.bilibili.com',
      }),
      body: new URLSearchParams({ token, csrf: this.csrf }),
    }, { stage, timeoutMs: 30000, signal, trace: this.trace })
    if (response.code !== 0) {
      throw new BiliError(
        `发送短信验证码失败：${[response.code, response.message].filter(Boolean).join(' ') || 'B 站未返回原因'}`,
        { stage, code: typeof response.code === 'number' ? response.code : undefined },
      )
    }
    const cooldown = Number(
      response.data?.sms?.cooldown_time
      ?? response.data?.cooldown_time
      ?? response.data?.sms?.interval
      ?? 60,
    )
    return { cooldownTime: Number.isFinite(cooldown) && cooldown > 0 ? Math.ceil(cooldown) : 60 }
  }

  async _validateGaiaSms(token, code, signal) {
    const stage = '短信验证确认'
    const validation = await requestJson(GAIA_VALIDATE_API, {
      method: 'POST',
      headers: this.headers({
        'Content-Type': 'application/x-www-form-urlencoded',
        Referer: 'https://www.bilibili.com/',
        Origin: 'https://www.bilibili.com',
      }),
      body: new URLSearchParams({ code: String(code), token, csrf: this.csrf }),
    }, { stage, timeoutMs: 30000, signal, trace: this.trace })
    if (validation.code !== 0 || Number(validation.data?.is_valid) !== 1) {
      throw new BiliError(
        `短信验证未通过：${[validation.code, validation.message].filter(Boolean).join(' ') || '验证码不正确或已过期'}`,
        { stage, code: typeof validation.code === 'number' ? validation.code : undefined },
      )
    }
    // 与 B 站网页端 CaptchaLoader 的 v1 校验保持一致：校验通过后使用注册 token。
    return token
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
    }, { stage: '开启分片会话', timeoutMs: 30000, signal, trace: this.trace })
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
        const { res, text } = await tracedFetch(`${uploadUrl}?${params}`, {
          method: 'PUT',
          headers: {
            'User-Agent': BROWSER_UA,
            'x-upos-auth': auth,
            'Content-Type': 'application/octet-stream',
            Origin: 'https://www.bilibili.com',
            Referer: 'https://www.bilibili.com/',
          },
          body: blob,
        }, {
          stage: '上传分片',
          timeoutMs: 240000,
          signal,
          trace: this.trace,
          binaryBody: true,
          attempt,
        })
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
        lastError = err?.message || networkMessage(err)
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
    }, { stage: '合并分片', timeoutMs: 60000, signal, trace: this.trace })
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
    }, { stage: '提交稿件', timeoutMs: 60000, signal, trace: this.trace })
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
