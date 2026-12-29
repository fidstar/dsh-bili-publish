import path from 'node:path'
import { BiliClient, BiliError, isAbortError, validatePublishInput } from './bili-api.js'
import { captureBrowserCookies } from './browser-login.js'
import { openGaiaVerification } from './gaia-captcha.js'
import { checkBiliAccount, deleteBiliSession, readBiliSession } from './session.js'

function textRender(title, renderBody) {
  void title
  return (_args, value) => [{ type: 'text', text: renderBody(value) }]
}

// DSH 要求工具返回值是 lossless JSON：对象里不能带 undefined 字段。
function compactOutput(value) {
  if (Array.isArray(value)) {
    return value.filter((item) => item !== undefined).map(compactOutput)
  }
  if (value && typeof value === 'object') {
    const result = {}
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) result[key] = compactOutput(item)
    }
    return result
  }
  return value
}

function redactSecrets(message) {
  return String(message ?? '').replace(
    /((?:SESSDATA|bili_jct|DedeUserID__ckMd5|DedeUserID|sid)\s*=\s*)[^;\s\r\n]+/gi,
    '$1***',
  )
}

function fail(error, exec, extra = {}) {
  if (isAbortError(error) || exec?.signal?.aborted) {
    return {
      ok: false,
      status: 'cancelled',
      error: { stage: 'cancelled', message: '操作已取消（工具超时或用户中断）', retryable: true },
      ...extra,
    }
  }
  if (error instanceof BiliError) {
    return {
      ok: false,
      status: 'failed',
      error: {
        stage: error.stage,
        message: redactSecrets(error.message),
        code: error.code,
        retryable: Boolean(error.retryable),
      },
      ...extra,
    }
  }
  return {
    ok: false,
    status: 'failed',
    error: {
      stage: 'internal',
      message: redactSecrets(error?.message || String(error)),
      retryable: false,
    },
    ...extra,
  }
}

function workingDir(ctx, exec) {
  // 只读取 DSH workingDirectory 服务公开的字段；上下文上的其它属性在
  // Cordis 中可能触发“未声明 inject”检查，因此不能靠可选链兜底探测。
  try {
    const defaultDirectory = ctx?.workingDirectory?.defaultDirectory
    if (typeof defaultDirectory === 'string' && defaultDirectory) return defaultDirectory
  } catch {
    // 服务不可用时退回到进程工作目录
  }
  try {
    const agentCwd = exec?.agent?.cwd
    if (typeof agentCwd === 'string' && agentCwd) return agentCwd
  } catch {
    // 忽略不可访问的执行上下文属性
  }
  return process.cwd()
}

function resolveFromCwd(input, cwd) {
  if (typeof input !== 'string' || !input.trim()) return ''
  const value = input.trim()
  return path.isAbsolute(value) ? value : path.resolve(cwd, value)
}

const ERROR_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['stage', 'message', 'retryable'],
  properties: {
    stage: { type: 'string' },
    message: { type: 'string' },
    code: { type: 'number' },
    retryable: { type: 'boolean' },
  },
}

function makeAccountOutputSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['ok', 'status'],
    properties: {
      ok: { type: 'boolean' },
      status: { type: 'string', enum: ['logged_in', 'logged_out', 'failed', 'cancelled'] },
      uid: { type: 'integer' },
      uname: { type: 'string' },
      savedAt: { type: 'string' },
      expiresAt: { type: 'string' },
      source: { type: 'string' },
      alreadyLoggedIn: { type: 'boolean' },
      justSaved: { type: 'boolean' },
      reason: { type: 'string' },
      code: { type: 'number' },
      hint: { type: 'string' },
      error: ERROR_SCHEMA,
    },
  }
}

function makePublishOutputSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['ok', 'status'],
    properties: {
      ok: { type: 'boolean' },
      status: { type: 'string', enum: ['submitted', 'uploaded_not_submitted', 'failed', 'cancelled'] },
      account: {
        type: 'object',
        properties: { uid: { type: 'integer' }, uname: { type: 'string' } },
      },
      title: { type: 'string' },
      desc: { type: 'string' },
      tags: { type: 'array', items: { type: 'string' } },
      tid: { type: 'integer' },
      partitionName: { type: 'string' },
      human_type2: { type: 'integer' },
      predictedPartition: { type: 'boolean' },
      video: { type: 'string' },
      size: { type: 'integer' },
      bizId: { type: 'integer' },
      filename: { type: 'string' },
      coverUrl: { type: 'string' },
      aid: { type: 'integer' },
      bvid: { type: 'string' },
      url: { type: 'string' },
      submitted: { type: 'boolean' },
      warnings: { type: 'array', items: { type: 'string' } },
      note: { type: 'string' },
      trace: {
        type: 'array',
        items: { type: 'object' },
      },
      error: ERROR_SCHEMA,
    },
  }
}

function renderAccount(value) {
  if (value.ok && value.status === 'logged_in') {
    return `B 站已登录：${value.uname || '（昵称未知）'}${value.uid ? `（UID ${value.uid}）` : ''}${value.justSaved ? '，登录凭据已保存' : ''}`
  }
  if (value.ok && value.status === 'logged_out') {
    return value.reason === 'logged_out'
      ? 'B 站登录凭据已清除'
      : `B 站当前未登录：${value.hint || '请调用 bili_login'}`
  }
  return `B 站账号操作失败：${value.error?.message || '未知错误'}`
}

function renderTrace(trace) {
  if (!Array.isArray(trace) || trace.length === 0) return ''
  const lines = ['', '请求追踪（Cookie、CSRF、auth 等凭据已隐藏）：']
  const limit = 100
  for (const event of trace.slice(0, limit)) {
    lines.push(
      `#${event.seq ?? '?'} [${event.stage || '请求'}] ${event.method || ''} ${event.url || ''}`.trim(),
    )
    if (event.attempt !== undefined) lines.push(`  尝试：第 ${event.attempt} 次`)
    if (event.headers) lines.push(`  请求头：${JSON.stringify(event.headers)}`)
    if (event.requestBody !== undefined) lines.push(`  请求体：${JSON.stringify(event.requestBody)}`)
    if (event.status !== undefined) {
      lines.push(`  响应：HTTP ${event.status}（${event.elapsedMs ?? '?'} ms）`)
    }
    if (event.responseHeaders) lines.push(`  响应头：${JSON.stringify(event.responseHeaders)}`)
    if (event.error) lines.push(`  错误：${event.error}`)
    if (event.responseBody !== undefined) {
      const body = typeof event.responseBody === 'string'
        ? event.responseBody
        : JSON.stringify(event.responseBody)
      lines.push(`  响应体：${body}`)
    }
  }
  if (trace.length > limit) {
    lines.push(`……其余 ${trace.length - limit} 条请查看结构化结果里的 trace`)
  }
  return lines.join('\n')
}

function renderPublish(value) {
  let body
  if (!value.ok) {
    body = `B 站投稿失败：${value.error?.message || '未知错误'}`
  } else if (value.status === 'uploaded_not_submitted') {
    body = [
      `视频已上传但未提交稿件：${value.title}`,
      `视频：${value.video}（${value.size} 字节，bizId=${value.bizId}）`,
      `临时文件名：${value.filename}`,
      value.note,
    ].filter(Boolean).join('\n')
  } else {
    body = [
      `B 站投稿成功：${value.title}`,
      value.url ? `视频地址：${value.url}` : (value.bvid ? `BV 号：${value.bvid}` : ''),
      `账号：${value.account?.uname || ''}（UID ${value.account?.uid ?? ''}）`,
      `分区：${value.partitionName || value.tid}（tid=${value.tid}）`,
      value.aid !== undefined ? `稿件号：av${value.aid}` : '',
      value.warnings?.length ? `提醒：${value.warnings.join('；')}` : '',
    ].filter(Boolean).join('\n')
  }
  const trace = renderTrace(value.trace)
  return trace ? `${body}\n${trace}` : body
}

export function buildTools(ctx) {
  const tools = [
    {
      name: 'bili_login',
      description: '打开独立的 Edge 或 Chrome 登录窗口，让用户登录 B 站；检测到登录成功后只保存投稿所需的 Cookie 到 DSH 凭据库，不返回 Cookie。用户完成登录前该工具会等待。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          force: { type: 'boolean', description: '即使已保存账号可用也重新打开登录窗口（默认 false）' },
          timeoutMs: { type: 'integer', minimum: 30000, maximum: 900000, description: '等待登录的最长时间，默认 300000 毫秒' },
        },
      },
      output: { schema: makeAccountOutputSchema(), render: textRender('bili_login', renderAccount) },
      timeoutMs: 960000,
      isConcurrencySafe: () => false,
      async execute(rawArgs, exec) {
        const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
        try {
          const existing = await readBiliSession(ctx)
          if (existing && !args.force) {
            const check = await checkBiliAccount(existing, { signal: exec?.signal })
            if (check.loggedIn) {
              return {
                ok: true,
                status: 'logged_in',
                alreadyLoggedIn: true,
                uid: check.uid,
                uname: check.uname,
                savedAt: existing.savedAt,
                expiresAt: existing.expiresAt,
              }
            }
          }
          const saved = await captureBrowserCookies(ctx, args, exec)
          return {
            ok: true,
            status: 'logged_in',
            justSaved: true,
            uid: saved.uid,
            uname: saved.uname,
            savedAt: saved.savedAt,
            expiresAt: saved.expiresAt,
            source: saved.source,
          }
        } catch (err) {
          return fail(err, exec)
        }
      },
    },
    {
      name: 'bili_account',
      description: '检查已保存的 B 站登录账号是否有效，或清除已保存的 B 站登录凭据（logout=true）。只返回账号状态，不返回 Cookie。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          logout: { type: 'boolean', description: '为 true 时删除 DSH 里保存的 B 站凭据，不会注销浏览器中的 B 站登录' },
        },
      },
      output: { schema: makeAccountOutputSchema(), render: textRender('bili_account', renderAccount) },
      timeoutMs: 60000,
      isConcurrencySafe: () => false,
      async execute(rawArgs, exec) {
        const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
        try {
          if (args.logout) {
            await deleteBiliSession(ctx)
            return { ok: true, status: 'logged_out', reason: 'logged_out', hint: '已清除 DSH 中保存的 B 站凭据' }
          }
          const session = await readBiliSession(ctx)
          if (!session) {
            return { ok: true, status: 'logged_out', hint: '尚未登录 B 站，请调用 bili_login' }
          }
          const check = await checkBiliAccount(session, { signal: exec?.signal })
          if (check.loggedIn) {
            return {
              ok: true,
              status: 'logged_in',
              uid: check.uid,
              uname: check.uname,
              savedAt: check.savedAt,
              expiresAt: check.expiresAt,
              source: session.source,
            }
          }
          return {
            ok: true,
            status: 'logged_out',
            reason: 'expired',
            code: check.code,
            savedAt: session.savedAt,
            expiresAt: session.expiresAt,
            hint: check.hint,
          }
        } catch (err) {
          return fail(err, exec)
        }
      },
    },
    {
      name: 'bili_upload',
      description: '把本地视频上传到 B 站创作中心（仅上传，不提交稿件）。遇到 HTTP 406 / code 601 上传频控时，会打开本地验证窗口，需由用户手动完成极验人机验证后自动重试。通常不需要单独调用，bili_publish 会自动完成上传和投稿。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['video', 'title', 'tags'],
        properties: {
          video: { type: 'string', description: '本地视频文件的绝对路径' },
          title: { type: 'string', description: '稿件的视频标题' },
          tags: { type: 'array', items: { type: 'string' }, description: '标签列表，至少 1 个' },
          desc: { type: 'string', description: '视频简介，可留空' },
          cover: { type: 'string', description: '封面图片路径（PNG/JPG/WebP），可留空' },
          tid: { type: 'integer', description: '分区 ID，只在自动预测分区失败时兜底使用，默认 231' },
          trace: { type: 'boolean', description: '为 true 时在结果里返回脱敏后的逐请求追踪，便于查看发了哪些请求、每步返回了什么（默认 false）' },
        },
      },
      output: { schema: makePublishOutputSchema(), render: textRender('bili_upload', renderPublish) },
      timeoutMs: 1800000,
      isConcurrencySafe: () => false,
      async execute(rawArgs, exec) {
        const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
        const trace = args.trace ? [] : undefined
        try {
          const result = await publishFromArgs(ctx, args, exec, {
            submit: false,
            onTrace: trace ? (event) => trace.push(event) : undefined,
          })
          return { ...result, status: 'uploaded_not_submitted', ...(trace ? { trace } : {}) }
        } catch (err) {
          return fail(err, exec, trace ? { trace } : {})
        }
      },
    },
    {
      name: 'bili_publish',
      description: '把本地视频投稿发布到 B 站：检查登录、预测分区、上传视频（可选封面）、用 WBI 签名调用创作中心投稿接口。遇到 HTTP 406 / code 601 上传频控时，会打开本地验证窗口，需由用户手动完成极验人机验证后自动重试。视频较长或需要人工验证时耗时会超过普通工具调用，请设置足够的工具超时并等待结果，不要重复调用。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['video', 'title', 'tags'],
        properties: {
          video: { type: 'string', description: '本地视频文件的绝对路径；相对路径按当前工作目录解析' },
          title: { type: 'string', description: '视频标题，最多 80 字符' },
          tags: { type: 'array', items: { type: 'string' }, description: '标签列表，至少 1 个、最多 10 个；每个标签不能含逗号' },
          desc: { type: 'string', description: '视频简介，最多 2000 字符；不要放敏感路径或 Cookie' },
          cover: { type: 'string', description: '封面图片路径（PNG/JPG/WebP，≤8MB），可留空' },
          tid: { type: 'integer', description: '分区 ID，只在自动预测分区失败时兜底使用，默认 231' },
          dynamic: { type: 'string', description: '发布时的动态文案，可留空' },
          noReprint: { type: 'boolean', description: '是否禁止转载，默认 false（允许转载）' },
          trace: { type: 'boolean', description: '为 true 时在结果里返回脱敏后的逐请求追踪，便于查看发了哪些请求、每步返回了什么（默认 false）' },
        },
      },
      output: { schema: makePublishOutputSchema(), render: textRender('bili_publish', renderPublish) },
      timeoutMs: 1800000,
      isConcurrencySafe: () => false,
      async execute(rawArgs, exec) {
        const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
        const trace = args.trace ? [] : undefined
        try {
          const result = await publishFromArgs(ctx, args, exec, {
            submit: true,
            onTrace: trace ? (event) => trace.push(event) : undefined,
          })
          return { ...result, status: 'submitted', ...(trace ? { trace } : {}) }
        } catch (err) {
          return fail(err, exec, trace ? { trace } : {})
        }
      },
    },
  ]
  return tools.map((tool) => ({
    ...tool,
    async execute(args, exec) {
      return compactOutput(await tool.execute(args, exec))
    },
  }))
}

async function publishFromArgs(ctx, args, exec, { submit, onTrace }) {
  const cwd = workingDir(ctx, exec)
  const videoPath = resolveFromCwd(args.video, cwd)
  if (!videoPath) throw new BiliError('video 不能为空：请提供本地视频文件路径', { stage: 'validate' })
  const meta = validatePublishInput(args)
  const coverPath = resolveFromCwd(args.cover, cwd) || undefined
  const session = await readBiliSession(ctx)
  if (!session) {
    throw new BiliError('尚未登录 B 站：请先调用 bili_login 完成登录', { stage: 'auth' })
  }
  const client = new BiliClient({
    ...session,
    onTrace,
    captchaSolver: openGaiaVerification,
  })
  let lastPercent = -1
  const progress = (event) => {
    if (!event || typeof event !== 'object') return
    if (event.stage === 'uploading') {
      const percent = Number(event.percent) || 0
      if (percent === lastPercent || (percent < 100 && lastPercent >= 0 && percent - lastPercent < 10)) return
      lastPercent = percent
    }
  }
  const result = await client.publish({
    videoPath,
    title: meta.title,
    desc: meta.desc,
    tags: meta.tags,
    tid: meta.tid,
    cover: coverPath,
    dynamic: meta.dynamic,
    noReprint: meta.noReprint,
    submit,
    signal: exec?.signal,
    onProgress: progress,
  })
  return result
}
