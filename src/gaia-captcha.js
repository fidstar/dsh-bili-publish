import crypto from 'node:crypto'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { findBrowserExecutable } from './browser-login.js'

const GEETEST_SCRIPT = 'https://static.geetest.com/static/tools/gt.js'
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000
const MAX_BODY_BYTES = 16 * 1024
const SMS_COOLDOWN_FALLBACK = 60

function smsPage(config) {
  const json = JSON.stringify(config).replace(/</g, '\\u003c')
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>B站上传 · 短信验证</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f4f7fb; color: #16202c; font-family: "Microsoft YaHei", "Segoe UI", sans-serif; }
  main { width: min(520px, calc(100vw - 32px)); padding: 30px 28px 26px; background: #fff; border-radius: 18px; box-shadow: 0 18px 50px rgba(20, 40, 80, .12); }
  .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; background: #fff0f5; color: #d24b77; font-size: 12px; letter-spacing: .04em; }
  h1 { margin: 14px 0 8px; font-size: 22px; line-height: 1.35; }
  .hint { margin: 0 0 18px; color: #5b6b7f; font-size: 14px; line-height: 1.7; }
  .phone { display: flex; justify-content: space-between; align-items: center; padding: 12px 14px; border-radius: 10px; background: #f5f8fc; margin-bottom: 14px; }
  .phone span { color: #7b8899; font-size: 13px; }
  .phone strong { font-size: 17px; letter-spacing: .04em; }
  .code-row { display: flex; gap: 10px; }
  #code { flex: 1; min-width: 0; padding: 11px 12px; border: 1px solid #d5deea; border-radius: 10px; font-size: 17px; letter-spacing: .12em; outline: none; }
  #code:focus { border-color: #fb7299; box-shadow: 0 0 0 3px rgba(251, 114, 153, .14); }
  .btn { padding: 11px 16px; border-radius: 10px; border: 1px solid transparent; font-size: 14px; cursor: pointer; }
  .btn:disabled { opacity: .5; cursor: not-allowed; }
  .btn.secondary { background: #fff; border-color: #fb7299; color: #d24b77; white-space: nowrap; }
  .btn.primary { width: 100%; background: #fb7299; color: #fff; font-weight: 700; }
  .btn.link { background: transparent; color: #7b8899; }
  .countdown { min-height: 20px; margin: 8px 0 12px; color: #8a98aa; font-size: 12px; }
  .actions { display: flex; flex-direction: column; gap: 4px; }
  #status { margin: 14px 0 0; padding: 11px 13px; border-radius: 10px; background: #f5f8fc; color: #44546a; font-size: 14px; line-height: 1.6; }
  #status.ok { background: #eaf8ef; color: #18794e; }
  #status.error { background: #fff1f0; color: #c0362c; }
  .small { margin: 12px 0 0; color: #8a98aa; font-size: 12px; line-height: 1.6; }
</style>
</head>
<body>
<main>
  <div class="badge">bilibili · gaia · sms</div>
  <h1>输入短信验证码，继续上传</h1>
  <p class="hint">B 站风控要求验证绑定手机号。请点击“发送验证码”，收到短信后在下方输入。验证码只提交给 B 站，插件不会保存它。</p>
  <div class="phone"><span>绑定手机号</span><strong id="tel"></strong></div>
  <div class="code-row">
    <input id="code" inputmode="numeric" autocomplete="one-time-code" maxlength="8" placeholder="请输入短信验证码">
    <button id="send" class="btn secondary" type="button">发送验证码</button>
  </div>
  <div id="countdown" class="countdown"></div>
  <div class="actions">
    <button id="verify" class="btn primary" type="button">确认验证并继续上传</button>
    <button id="cancel" class="btn link" type="button">取消验证</button>
  </div>
  <p id="status">验证码尚未发送。</p>
  <p class="small">这是 DSH 插件在本机启动的验证页。若未收到短信，请等待倒计时结束后重新发送；若手机号已不可用，请取消并在 B 站网页端处理。</p>
</main>
<script>
(function () {
  var config = ${json};
  var statusEl = document.getElementById('status');
  var input = document.getElementById('code');
  var sendBtn = document.getElementById('send');
  var verifyBtn = document.getElementById('verify');
  var cancelBtn = document.getElementById('cancel');
  var countdownEl = document.getElementById('countdown');
  var cooldown = 0;
  var timer = null;
  var busy = false;
  document.getElementById('tel').textContent = config.tel || '绑定手机号';

  function setStatus(text, kind) {
    statusEl.textContent = text;
    statusEl.className = kind || '';
  }
  function validCode() {
    return /^\\d{4,8}$/.test(input.value.trim());
  }
  function updateButtons() {
    sendBtn.disabled = busy || cooldown > 0;
    verifyBtn.disabled = busy || !validCode();
  }
  function tick() {
    cooldown = Math.max(0, cooldown - 1);
    countdownEl.textContent = cooldown > 0 ? cooldown + ' 秒后可重新发送' : '';
    if (cooldown <= 0) {
      clearInterval(timer);
      timer = null;
    }
    updateButtons();
  }
  function startCountdown(seconds) {
    cooldown = Math.max(0, Number(seconds) || ${SMS_COOLDOWN_FALLBACK});
    clearInterval(timer);
    tick();
    if (cooldown > 0) timer = setInterval(tick, 1000);
  }
  function request(url, data) {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data || {})
    }).then(function (res) {
      return res.text().then(function (text) {
        var payload = {};
        try { payload = JSON.parse(text); } catch (err) { payload = {}; }
        if (!res.ok || !payload.ok) {
          throw new Error(payload.message || ('HTTP ' + res.status));
        }
        return payload;
      });
    });
  }

  sendBtn.addEventListener('click', function () {
    if (sendBtn.disabled) return;
    busy = true;
    updateButtons();
    setStatus('正在请求 B 站发送短信验证码…');
    request(config.sendUrl, {}).then(function (data) {
      busy = false;
      startCountdown(data.cooldownTime || ${SMS_COOLDOWN_FALLBACK});
      setStatus('验证码已发送，请查看手机短信并在这里输入。', 'ok');
      input.focus();
    }).catch(function (err) {
      busy = false;
      updateButtons();
      setStatus('发送验证码失败：' + err.message, 'error');
    });
  });

  function verify() {
    var code = input.value.trim();
    if (busy || !validCode()) return;
    busy = true;
    updateButtons();
    setStatus('正在提交验证码，请稍候…');
    request(config.checkUrl, { code: code }).then(function () {
      busy = false;
      setStatus('验证成功，正在继续上传…', 'ok');
      verifyBtn.disabled = true;
      sendBtn.disabled = true;
      cancelBtn.disabled = true;
      setTimeout(function () { window.close(); }, 1000);
    }).catch(function (err) {
      busy = false;
      updateButtons();
      setStatus('验证失败：' + err.message, 'error');
    });
  }

  input.addEventListener('input', function () {
    input.value = input.value.replace(/\\D/g, '').slice(0, 8);
    updateButtons();
  });
  input.addEventListener('keydown', function (event) {
    if (event.key === 'Enter') verify();
  });
  verifyBtn.addEventListener('click', verify);
  cancelBtn.addEventListener('click', function () {
    request(config.cancelUrl, {}).catch(function () {});
    sendBtn.disabled = true;
    verifyBtn.disabled = true;
    cancelBtn.disabled = true;
    setStatus('已取消验证，可以关闭此窗口。');
    setTimeout(function () { window.close(); }, 700);
  });
  updateButtons();
})();
</script>
</body>
</html>`
}

function captchaPage(config) {
  const json = JSON.stringify(config).replace(/</g, '\\u003c')
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>B站上传 · 人机验证</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f4f7fb; color: #16202c; font-family: "Microsoft YaHei", "Segoe UI", sans-serif; }
  main { width: min(520px, calc(100vw - 32px)); padding: 30px 28px 26px; background: #fff; border-radius: 18px; box-shadow: 0 18px 50px rgba(20, 40, 80, .12); }
  .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; background: #e8f3ff; color: #1677ff; font-size: 12px; letter-spacing: .04em; }
  h1 { margin: 14px 0 8px; font-size: 22px; line-height: 1.35; }
  .hint { margin: 0 0 20px; color: #5b6b7f; font-size: 14px; line-height: 1.7; }
  #captcha { min-height: 44px; }
  #status { margin: 18px 0 0; padding: 11px 13px; border-radius: 10px; background: #f5f8fc; color: #44546a; font-size: 14px; }
  #status.ok { background: #eaf8ef; color: #18794e; }
  #status.error { background: #fff1f0; color: #c0362c; }
  .small { margin: 12px 0 0; color: #8a98aa; font-size: 12px; line-height: 1.6; }
</style>
</head>
<body>
<main>
  <div class="badge">bilibili · gaia</div>
  <h1>完成人机验证，继续上传</h1>
  <p class="hint">这是 DSH 插件在本机打开的验证页。请按页面提示手动完成极验验证；通过后插件会自动继续上传并在 DSH 返回结果。</p>
  <div id="captcha"></div>
  <p id="status">正在加载极验验证码…</p>
  <p class="small">验证码由 B 站风控流程下发，结果只提交给 B 站验证接口。若长时间无法加载，请检查网络后刷新本页。</p>
</main>
<script src="${GEETEST_SCRIPT}"></script>
<script>
(function () {
  var config = ${json};
  var statusEl = document.getElementById('status');
  function setStatus(text, kind) {
    statusEl.textContent = text;
    statusEl.className = kind || '';
  }
  if (typeof initGeetest !== 'function') {
    setStatus('极验脚本加载失败，请检查网络后刷新本页。', 'error');
    return;
  }
  try {
    initGeetest({
      gt: config.gt,
      challenge: config.challenge,
      offline: false,
      new_captcha: true,
      product: 'popup',
      width: '300px',
      lang: 'zh-cn',
      https: true
    }, function (captchaObj) {
      captchaObj.appendTo('#captcha');
      captchaObj.onReady(function () {
        setStatus('验证码已加载，请点击并完成人机验证。');
      });
      captchaObj.onError(function () {
        setStatus('验证码加载或校验失败，请刷新本页重试。', 'error');
      });
      captchaObj.onSuccess(function () {
        var result = captchaObj.getValidate();
        if (!result) {
          setStatus('未取得验证结果，请再试一次。', 'error');
          return;
        }
        setStatus('验证成功，正在继续上传…', 'ok');
        fetch(config.resultUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ validate: result.geetest_validate, seccode: result.geetest_seccode })
        }).then(function (res) {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          return res.json();
        }).then(function () {
          setStatus('验证成功，上传流程已继续。可以关闭此窗口。', 'ok');
          setTimeout(function () { window.close(); }, 900);
        }).catch(function (err) {
          setStatus('提交验证结果失败：' + err.message + '。请刷新本页重试。', 'error');
        });
      });
    });
  } catch (err) {
    setStatus('初始化验证码失败：' + (err && err.message ? err.message : String(err)), 'error');
  }
})();
</script>
</body>
</html>`
}

function launchBrowserWindow(url, openBrowser) {
  if (typeof openBrowser === 'function') return openBrowser(url)
  const executable = findBrowserExecutable()
  if (!executable) throw new Error('未找到可用的 Edge 或 Chrome，无法打开人机验证窗口')
  const child = spawn(executable, [`--app=${url}`, '--window-size=560,780'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  })
  child.on('error', () => {})
  child.unref()
}

function createResultGate() {
  let settle
  const resultPromise = new Promise((resolve, reject) => {
    let done = false
    settle = (fn, value) => {
      if (done) return
      done = true
      fn(value)
    }
    settle.resolve = (value) => settle(resolve, value)
    settle.reject = (value) => settle(reject, value)
  })
  return { resultPromise, settle }
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(JSON.stringify(payload))
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let done = false
    let size = 0
    const chunks = []
    const fail = (err) => {
      if (done) return
      done = true
      reject(err)
    }
    req.on('data', (chunk) => {
      if (done) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        fail(new Error('请求内容过大'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim()
        resolve(text ? JSON.parse(text) : {})
      } catch {
        reject(new Error('请求内容不是合法 JSON'))
      }
    })
    req.on('error', (err) => fail(err))
  })
}

function listenServer(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
}

function errorText(err) {
  const text = typeof err?.message === 'string' ? err.message.trim() : ''
  return text || '未知错误'
}

/**
 * 打开本地极验验证页，等待用户完成后返回极验的 validate / seccode。
 * 只负责展示和收集用户亲手完成的验证，不做自动识别或绕过。
 */
export async function openGaiaCaptchaVerification({
  gt,
  challenge,
  token,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
  openBrowser,
} = {}) {
  if (!gt || !challenge || !token) throw new Error('极验验证参数不完整')
  if (signal?.aborted) {
    const err = new Error('人机验证已取消')
    err.name = 'AbortError'
    throw err
  }
  const nonce = crypto.randomBytes(12).toString('hex')
  const pagePath = `/verify/${nonce}`
  const resultPath = `/result/${nonce}`
  const { resultPromise, settle } = createResultGate()

  const server = http.createServer(async (req, res) => {
    let url
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1')
    } catch {
      res.writeHead(400).end()
      return
    }
    try {
      if (req.method === 'GET' && url.pathname === pagePath) {
        const html = captchaPage({ gt, challenge, token, resultUrl: resultPath })
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        })
        res.end(html)
        return
      }
      if (req.method === 'POST' && url.pathname === resultPath) {
        const body = await readJsonBody(req)
        const validate = typeof body?.validate === 'string' ? body.validate.trim() : ''
        const seccode = typeof body?.seccode === 'string' ? body.seccode.trim() : ''
        if (!validate || !seccode) {
          sendJson(res, 400, { ok: false, message: '缺少验证结果' })
          return
        }
        sendJson(res, 200, { ok: true })
        settle.resolve({ validate, seccode })
        return
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Not found')
    } catch (err) {
      sendJson(res, 400, { ok: false, message: errorText(err) })
    }
  })

  let timer
  const onAbort = () => {
    const err = new Error('人机验证已取消')
    err.name = 'AbortError'
    settle.reject(err)
  }
  try {
    await listenServer(server)
    const address = server.address()
    const pageUrl = `http://127.0.0.1:${address.port}${pagePath}`
    await launchBrowserWindow(pageUrl, openBrowser)
    signal?.addEventListener('abort', onAbort, { once: true })
    const waitMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS
    timer = setTimeout(() => {
      settle.reject(new Error('等待人工完成验证超时，请重新调用上传工具'))
    }, waitMs)
    return await resultPromise
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
    server.close()
  }
}

/**
 * 打开本地短信验证页。发送短信与校验验证码都由调用方提供的回调完成，
 * 页面只收集用户亲手输入的验证码；验证通过后返回已通过校验的 token。
 */
export async function openGaiaSmsVerification({
  token,
  tel,
  sendSms,
  verifySms,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
  openBrowser,
} = {}) {
  if (!token || !tel) throw new Error('短信验证参数不完整')
  if (typeof sendSms !== 'function' || typeof verifySms !== 'function') {
    throw new Error('短信验证缺少接口实现')
  }
  if (signal?.aborted) {
    const err = new Error('人机验证已取消')
    err.name = 'AbortError'
    throw err
  }
  const nonce = crypto.randomBytes(12).toString('hex')
  const pagePath = `/verify/${nonce}`
  const sendPath = `/send/${nonce}`
  const checkPath = `/check/${nonce}`
  const cancelPath = `/cancel/${nonce}`
  const { resultPromise, settle } = createResultGate()

  const server = http.createServer(async (req, res) => {
    let url
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1')
    } catch {
      res.writeHead(400).end()
      return
    }
    try {
      if (req.method === 'GET' && url.pathname === pagePath) {
        const html = smsPage({ tel, sendUrl: sendPath, checkUrl: checkPath, cancelUrl: cancelPath })
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        })
        res.end(html)
        return
      }
      if (req.method === 'POST' && url.pathname === sendPath) {
        await readJsonBody(req)
        const info = await sendSms()
        const cooldown = Number(info?.cooldownTime ?? info)
        sendJson(res, 200, {
          ok: true,
          cooldownTime: Number.isFinite(cooldown) && cooldown > 0
            ? Math.ceil(cooldown)
            : SMS_COOLDOWN_FALLBACK,
        })
        return
      }
      if (req.method === 'POST' && url.pathname === checkPath) {
        const body = await readJsonBody(req)
        const code = typeof body?.code === 'string' || typeof body?.code === 'number'
          ? String(body.code).trim()
          : ''
        if (!/^\d{4,8}$/.test(code)) {
          sendJson(res, 400, { ok: false, message: '请输入短信中的数字验证码' })
          return
        }
        const verified = await verifySms(code)
        if (typeof verified !== 'string' || !verified.trim()) {
          throw new Error('B 站没有返回有效的验证凭据')
        }
        sendJson(res, 200, { ok: true })
        settle.resolve({ token: verified.trim() })
        return
      }
      if (req.method === 'POST' && url.pathname === cancelPath) {
        await readJsonBody(req)
        sendJson(res, 200, { ok: true })
        settle.reject(new Error('短信验证已取消'))
        return
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Not found')
    } catch (err) {
      sendJson(res, 400, { ok: false, message: errorText(err) })
    }
  })

  let timer
  const onAbort = () => {
    const err = new Error('人机验证已取消')
    err.name = 'AbortError'
    settle.reject(err)
  }
  try {
    await listenServer(server)
    const address = server.address()
    const pageUrl = `http://127.0.0.1:${address.port}${pagePath}`
    await launchBrowserWindow(pageUrl, openBrowser)
    signal?.addEventListener('abort', onAbort, { once: true })
    const waitMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS
    timer = setTimeout(() => {
      settle.reject(new Error('等待人工完成短信验证超时，请重新调用上传工具'))
    }, waitMs)
    return await resultPromise
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
    server.close()
  }
}

/**
 * 统一入口：根据 B 站风控下发的类型选择极验或短信验证页。
 */
export async function openGaiaVerification(options = {}) {
  if (options.mode === 'sms') return openGaiaSmsVerification(options)
  return openGaiaCaptchaVerification(options)
}

export const _internals = { captchaPage, smsPage, GEETEST_SCRIPT, DEFAULT_TIMEOUT_MS }
