import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { BiliError, isAbortError } from './bili-api.js'
import { checkBiliAccount, parseBrowserCookies, saveBiliSession } from './session.js'

const LOGIN_URL = 'https://passport.bilibili.com/login'
const STARTUP_TIMEOUT_MS = 25000
const POLL_INTERVAL_MS = 1500

function abortError() {
  const err = new Error('aborted')
  err.name = 'AbortError'
  return err
}

function sleep(ms, signal) {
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

export function browserCandidates(platform = process.platform, env = process.env) {
  const override = env.BILI_PUBLISH_BROWSER
  const candidates = []
  if (override) candidates.push(override)
  if (platform === 'win32') {
    const programFiles = env.ProgramFiles || 'C:\\Program Files'
    const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    const localAppData = env.LOCALAPPDATA || ''
    candidates.push(
      path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      localAppData && path.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      localAppData && path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    )
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    )
  } else {
    const pathDirs = String(env.PATH || '').split(path.delimiter).filter(Boolean)
    for (const name of ['microsoft-edge', 'microsoft-edge-stable', 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
      for (const dir of pathDirs) candidates.push(path.join(dir, name))
    }
  }
  return [...new Set(candidates.filter(Boolean))]
}

export function findBrowserExecutable(platform = process.platform, env = process.env) {
  for (const candidate of browserCandidates(platform, env)) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch {
      // 尝试下一个候选路径
    }
  }
  return null
}

function profileBaseDir(env = process.env) {
  const base = env.LOCALAPPDATA || env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache')
  return path.join(base, 'dsh-bili-publish', 'browser-profiles')
}

class CdpConnection {
  constructor(ws) {
    this.ws = ws
    this.nextId = 0
    this.pending = new Map()
    this.closed = false
    ws.addEventListener('message', (event) => {
      let message
      try {
        message = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'))
      } catch {
        return
      }
      if (!message?.id || !this.pending.has(message.id)) return
      const entry = this.pending.get(message.id)
      this.pending.delete(message.id)
      clearTimeout(entry.timer)
      if (message.error) entry.reject(new Error(`CDP ${message.error.message || '请求失败'}`))
      else entry.resolve(message.result || {})
    })
    ws.addEventListener('close', () => {
      this.closed = true
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer)
        entry.reject(new Error('浏览器调试连接已关闭'))
      }
      this.pending.clear()
    })
  }

  static open(url, timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
      let ws
      try {
        ws = new WebSocket(url)
      } catch (err) {
        return reject(err)
      }
      const timer = setTimeout(() => {
        try {
          ws.close()
        } catch {
          // 忽略关闭异常
        }
        reject(new Error('连接浏览器调试端口超时'))
      }, timeoutMs)
      ws.addEventListener('open', () => {
        clearTimeout(timer)
        resolve(new CdpConnection(ws))
      }, { once: true })
      ws.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error('无法连接浏览器调试端口'))
      }, { once: true })
    })
  }

  send(method, params = {}, timeoutMs = 6000) {
    if (this.closed) return Promise.reject(new Error('浏览器调试连接已关闭'))
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP ${method} 超时`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err)
      }
    })
  }

  close() {
    this.closed = true
    try {
      this.ws.close()
    } catch {
      // 忽略关闭异常
    }
  }
}

async function getJson(url, timeoutMs = 2500) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

async function waitForDevToolsPort(profileDir, child, deadlineMs) {
  const portFile = path.join(profileDir, 'DevToolsActivePort')
  while (Date.now() < deadlineMs) {
    if (child.exitCode !== null) throw new BiliError('浏览器启动后立即退出，未能打开登录窗口', { stage: 'login' })
    try {
      const text = await fsp.readFile(portFile, 'utf8')
      const port = Number(text.split(/\r?\n/)[0])
      if (Number.isInteger(port) && port > 0 && port < 65536) return port
    } catch {
      // 浏览器还没写好调试端口文件
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new BiliError('等待浏览器调试端口超时，请确认 Edge 或 Chrome 可以正常打开', { stage: 'login' })
}

async function findPageWebSocket(port) {
  let targets
  try {
    targets = await getJson(`http://127.0.0.1:${port}/json/list`)
  } catch {
    return null
  }
  if (!Array.isArray(targets)) return null
  const pages = targets.filter((target) => target?.type === 'page' && /^https?:\/\//i.test(String(target.url || '')))
  const bili = pages.find((target) => /(^|\.)bilibili\.com/i.test(String(target.url || '')))
  return (bili || pages[0] || null)?.webSocketDebuggerUrl || null
}

async function readBrowserCookies(port) {
  const wsUrl = await findPageWebSocket(port)
  if (!wsUrl) return []
  let cdp
  try {
    cdp = await CdpConnection.open(wsUrl, 3500)
    let result
    try {
      result = await cdp.send('Storage.getCookies')
    } catch {
      result = await cdp.send('Network.getAllCookies')
    }
    return Array.isArray(result.cookies) ? result.cookies : []
  } catch {
    return []
  } finally {
    cdp?.close()
  }
}

async function closeBrowser(child, port) {
  if (!child || child.exitCode !== null) return
  let cdp
  try {
    const wsUrl = await findPageWebSocket(port)
    if (wsUrl) {
      cdp = await CdpConnection.open(wsUrl, 2000)
      await cdp.send('Browser.close', {}, 2500)
    }
  } catch {
    // 退回 terminate 子进程
  } finally {
    cdp?.close()
  }
  const exited = await new Promise((resolve) => {
    if (child.exitCode !== null) return resolve(true)
    const timer = setTimeout(() => resolve(false), 4000)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve(true)
    })
  })
  if (!exited && child.exitCode === null) {
    try {
      child.kill()
    } catch {
      // 忽略退出异常
    }
  }
}

async function removeProfileDir(profileDir) {
  try {
    await fsp.rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
  } catch {
    // 文件句柄可能尚未释放，下次登录会继续使用新目录
  }
}

export async function captureBrowserCookies(ctx, args, exec) {
  const executable = findBrowserExecutable()
  if (!executable) {
    throw new BiliError(
      '没有找到 Microsoft Edge 或 Google Chrome。可以安装其中之一，或设置环境变量 BILI_PUBLISH_BROWSER 指向 Chromium 内核浏览器可执行文件后再调用 bili_login',
      { stage: 'login' },
    )
  }
  const requested = Number(args?.timeoutMs)
  const waitMs = Number.isFinite(requested) ? Math.min(900000, Math.max(30000, requested)) : 300000
  const deadline = Date.now() + waitMs

  const baseDir = profileBaseDir()
  await fsp.mkdir(baseDir, { recursive: true })
  const profileDir = path.join(baseDir, `login-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`)
  await fsp.mkdir(profileDir, { recursive: true })

  const browserArgs = [
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-features=msEdgeFirstRunExperience,msEdgeOnRamp,msEdgeIdentityFeature',
    '--window-size=1180,820',
    '--new-window',
    LOGIN_URL,
  ]
  let child
  let spawnProblem = ''
  try {
    child = spawn(executable, browserArgs, {
      stdio: 'ignore',
      windowsHide: false,
      detached: false,
    })
    child.on('error', (err) => {
      spawnProblem = err.message
    })
  } catch (err) {
    await removeProfileDir(profileDir)
    throw new BiliError(`启动登录浏览器失败：${err.message}`, { stage: 'login' })
  }

  let port
  let lastProblem = ''
  let saved
  try {
    port = await waitForDevToolsPort(profileDir, child, Math.min(deadline, Date.now() + STARTUP_TIMEOUT_MS))
    if (spawnProblem) throw new BiliError(`启动登录浏览器失败：${spawnProblem}`, { stage: 'login' })
    while (Date.now() < deadline) {
      if (exec?.signal?.aborted) throw abortError()
      if (child.exitCode !== null) {
        throw new BiliError('登录窗口已关闭；如果已登录，请重新调用 bili_login', { stage: 'login' })
      }
      const rows = await readBrowserCookies(port)
      if (rows.length > 0) {
        let candidate = null
        try {
          candidate = parseBrowserCookies(rows)
        } catch (err) {
          lastProblem = err?.message || String(err)
        }
        if (candidate) {
          const check = await checkBiliAccount(candidate, { signal: exec?.signal }).catch((err) => {
            if (isAbortError(err) || exec?.signal?.aborted) throw err
            lastProblem = err?.message || String(err)
            return null
          })
          if (check?.loggedIn) {
            saved = await saveBiliSession(ctx, {
              ...candidate,
              uid: check.uid ?? candidate.uid,
              uname: check.uname || '',
              savedAt: new Date().toISOString(),
            })
            return saved
          }
          if (check && !check.loggedIn) lastProblem = 'Cookie 已出现，但 B 站尚未确认登录成功'
        }
      }
      await sleep(POLL_INTERVAL_MS, exec?.signal)
    }
    throw new BiliError(
      `等待 B 站登录超时（${Math.round(waitMs / 1000)} 秒）${lastProblem ? `：${lastProblem}` : ''}。请重新调用 bili_login 并在新窗口中完成登录。`,
      { stage: 'login' },
    )
  } finally {
    await closeBrowser(child, port)
    await removeProfileDir(profileDir)
  }
}
