import { BiliClient, BiliError } from './bili-api.js'

export const SESSION_KEY = 'dsh-bili-publish/account'

export const REQUIRED_COOKIES = ['SESSDATA', 'bili_jct']
// 只保存 B 站创作中心和 WBI 接口会用到的键，避免把浏览器里整站 Cookie 塞进请求头。
// buvid3/buvid4 等设备标识有助于预上传接口的风控校验，但不会作为登录判断依据。
export const STORED_COOKIES = [
  'SESSDATA',
  'bili_jct',
  'DedeUserID',
  'DedeUserID__ckMd5',
  'sid',
  'buvid3',
  'buvid4',
  'b_nut',
  'b_lsid',
  '_uuid',
  'buvid_fp',
  'bili_ticket',
  'bili_ticket_expires',
]

export function isBilibiliDomain(domain) {
  if (!domain) return true
  const normalized = String(domain).trim().toLowerCase().replace(/^\./, '')
  return normalized === 'bilibili.com' || normalized.endsWith('.bilibili.com')
}

function expiryInMs(expires) {
  if (expires === undefined || expires === null || expires === -1) return null
  const asNumber = Number(expires)
  if (!Number.isFinite(asNumber) || asNumber <= 0) return null
  return asNumber > 1e12 ? asNumber : asNumber * 1000
}

function cookieMapFromRows(rows) {
  if (!Array.isArray(rows)) {
    throw new BiliError('浏览器返回的 Cookie 不是数组', { stage: 'login' })
  }
  const objects = rows.filter((row) => row && typeof row === 'object')
  const hasDomains = objects.some((row) => typeof row.domain === 'string')
  const candidates = hasDomains
    ? objects.filter((row) => isBilibiliDomain(row.domain))
    : objects
  if (hasDomains && candidates.length === 0) {
    throw new BiliError('浏览器里还没有 B 站 Cookie，请先在打开的登录页完成登录', { stage: 'login' })
  }
  const map = new Map()
  for (const row of candidates) {
    if (typeof row.name !== 'string' || typeof row.value !== 'string' || row.value === '') continue
    const expiresAt = expiryInMs(row.expires)
    if (expiresAt !== null && expiresAt <= Date.now()) continue
    if (!map.has(row.name)) map.set(row.name, row.value)
  }
  return map
}

function cookieMapFromText(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new BiliError('Cookie 内容为空', { stage: 'login' })
  }
  const map = new Map()
  for (const segment of raw.split(/[;\r\n]+/)) {
    const item = segment.trim()
    if (!item) continue
    const eq = item.indexOf('=')
    if (eq <= 0) continue
    const name = item.slice(0, eq).trim()
    const value = item.slice(eq + 1).trim()
    if (name && value) map.set(name, value)
  }
  return map
}

function buildSession(map, source) {
  const missing = REQUIRED_COOKIES.filter((name) => !map.get(name))
  if (missing.length > 0) {
    throw new BiliError(
      `登录 Cookie 不完整，缺少：${missing.join('、')}。请确认已登录成功，而不是只打开了登录页`,
      { stage: 'login' },
    )
  }
  const kept = STORED_COOKIES.filter((name) => map.get(name))
  const cookies = Object.fromEntries(kept.map((name) => [name, map.get(name)]))
  const cookieHeader = kept.map((name) => `${name}=${cookies[name]}`).join('; ')
  const sessdata = String(cookies.SESSDATA)
  const decoded = (() => {
    try {
      return decodeURIComponent(sessdata)
    } catch {
      return sessdata
    }
  })()
  const expiryMatch = decoded.match(/,(\d{10}),/)
  const expiresAt = expiryMatch ? new Date(Number(expiryMatch[1]) * 1000).toISOString() : undefined
  const dedeUid = String(cookies.DedeUserID || '')
  return {
    version: 1,
    source,
    cookie: cookieHeader,
    csrf: cookies.bili_jct,
    uid: dedeUid || undefined,
    uname: undefined,
    savedAt: new Date().toISOString(),
    expiresAt,
  }
}

export function parseBrowserCookies(rows) {
  return buildSession(cookieMapFromRows(rows), 'dsh-browser')
}

export function parseRawCookie(raw) {
  return buildSession(cookieMapFromText(raw), 'manual')
}

function sanitizeSession(session, source) {
  if (!session || typeof session !== 'object') {
    throw new BiliError('已保存的凭据记录为空或格式错误', { stage: 'auth' })
  }
  if (typeof session.cookie !== 'string' || typeof session.csrf !== 'string' || !session.csrf) {
    throw new BiliError('已保存的凭据记录格式不正确，请重新运行 bili_login', { stage: 'auth' })
  }
  return {
    version: 1,
    source: session.source || source || 'dsh-browser',
    cookie: session.cookie,
    csrf: session.csrf,
    uid: session.uid,
    uname: session.uname,
    savedAt: session.savedAt,
    expiresAt: session.expiresAt,
  }
}

export async function readBiliSession(ctx) {
  if (!ctx?.credentials?.readRecord) {
    throw new BiliError('DSH 凭据服务不可用（需要在插件 inject 中声明 credentials）', { stage: 'auth' })
  }
  const record = await ctx.credentials.readRecord(SESSION_KEY)
  if (!record) return null
  if (record.kind !== 'grant') {
    throw new BiliError('B 站凭据记录类型异常，期望 grant，请重新运行 bili_login', { stage: 'auth' })
  }
  return sanitizeSession(record.payload, 'dsh-browser')
}

export async function saveBiliSession(ctx, session) {
  if (!ctx?.credentials?.modifyRecord) {
    throw new BiliError('DSH 凭据服务不可用（需要在插件 inject 中声明 credentials）', { stage: 'auth' })
  }
  const normalized = sanitizeSession(session)
  await ctx.credentials.modifyRecord(SESSION_KEY, async () => ({
    kind: 'grant',
    payload: normalized,
  }))
  return normalized
}

export async function deleteBiliSession(ctx) {
  if (!ctx?.credentials?.deleteRecord) {
    throw new BiliError('DSH 凭据服务不可用（需要在插件 inject 中声明 credentials）', { stage: 'auth' })
  }
  await ctx.credentials.deleteRecord(SESSION_KEY)
}

export function publicAccount(session) {
  if (!session) return { loggedIn: false, hint: '调用 bili_login 打开浏览器登录 B 站' }
  return {
    loggedIn: true,
    uid: session.uid,
    uname: session.uname || '',
    savedAt: session.savedAt,
    expiresAt: session.expiresAt,
    source: session.source,
  }
}

export async function checkBiliAccount(session, { signal } = {}) {
  if (!session) return { ok: false, loggedIn: false, hint: '尚未保存 B 站登录状态，请调用 bili_login' }
  const client = new BiliClient(session)
  let nav
  try {
    nav = await client.nav({ signal })
  } catch (err) {
    if (err?.name === 'AbortError') throw err
    throw err instanceof BiliError
      ? err
      : new BiliError(`检查账号失败：${err?.message || err}`, { stage: 'auth' })
  }
  const data = nav?.data || {}
  if (nav?.code === -101 || !data.isLogin) {
    return {
      ok: true,
      loggedIn: false,
      reason: 'expired',
      code: nav?.code,
      hint: 'B 站登录已失效，请调用 bili_login 重新登录',
      savedAt: session.savedAt,
      expiresAt: session.expiresAt,
    }
  }
  return {
    ok: true,
    loggedIn: true,
    uid: data.mid,
    uname: data.uname || session.uname || '',
    savedAt: session.savedAt,
    expiresAt: session.expiresAt,
  }
}
