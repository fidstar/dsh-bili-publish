# dsh-bili-publish

DeepSeek Harness（DSH）原生 B 站视频投稿插件：把 B 站创作中心的登录 Cookie、UPOS 分片上传和稿件提交封装成 Agent 工具，DSH 的对话和自动化任务可以直接调用，不需要额外部署服务。

> 非官方插件，使用 B 站创作中心网页接口；接口可能随 B 站改版变化。请只发布自己有权投稿的内容，并遵守 B 站社区规则。

## 已经内置的能力

| 工具 | 作用 |
| --- | --- |
| `bili_login` | 打开独立的 Edge / Chrome 登录窗口；用户完成登录后只保存投稿所需 Cookie 到 DSH 凭据库，不把 Cookie 返回给模型或写入配置。 |
| `bili_account` | 检查保存的账号是否有效；`logout: true` 只删除 DSH 中保存的凭据，不会注销浏览器里的 B 站登录。 |
| `bili_upload` | 只上传视频、不提交稿件：检查登录、申请 UPOS 上传凭据、3 路并发分片上传、合并分片，返回 `bizId` 和临时 `filename`。 |
| `bili_publish` | 完整投稿：检查登录、自动预测分区（失败时用 `tid`，默认 231）、上传视频与可选封面、WBI 签名调用创作中心 `add/v3` 投稿接口，返回 `aid` / `bvid` / 视频地址。 |

其他行为：

- Cookie 保存在 DSH 的 `credentials` 服务中，记录键为 `dsh-bili-publish/account`，类型为 `grant`，内容含 B 站 Cookie、UID、保存时间和过期时间；不会出现在工具输出中，错误文本会做脱敏。
- 登录浏览器使用临时 profile，登录结束（成功、超时或失败）后关闭并删除，不读写你平时的 Edge / Chrome 资料。
- 上传与投稿请求放在 Node 侧：先预上传，再对 UPOS 分片 PUT（失败重试），合并后提交；不需要用户打开着浏览器。
- 仅使用 Node 内置模块，无 npm 运行时依赖；要求 Node `^22.19.0 || >=24` 和 DSH `>=0.4.0-rc.1 <0.5.0-0`。
- 遇到 B 站上传频控 `HTTP 406 / code 601（您上传视频过快）` 时，会读取响应里的 `v_voucher`，请求 B 站人机验证注册接口，并按 B 站下发的风控类型打开独立的本地验证窗口：极验拼图/滑块由用户亲手完成；短信验证由用户亲手点击“发送验证码”并输入手机收到的验证码。验证通过后携带 `gaia_vtoken` 重试一次预上传；超时、取消或验证未通过都会停止并返回明确错误。插件不自动识别或绕过验证码。

## 安装方式

先获取代码：

```bash
git clone https://github.com/fidstar/dsh-bili-publish.git
```

克隆下来的目录本身就是一个 DSH bundle（`package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`）。按下面任一方式安装：

1. 在 DSH 的插件管理界面选择“安装本地插件 / bundle”，选中本目录；或由当前会话的 Agent 调用插件管理工具安装本目录。
2. 安装后确认 `dsh-bili-publish` 入口为启用状态（当前 desktop profile 的入口 ID 为 `include:dsh-bili-publish`，实际以插件列表为准）。
3. 在 DSH 里新建或刷新一个会话，工具列表应出现 `bili_login`、`bili_account`、`bili_upload`、`bili_publish`。

以本地链接方式安装时，修改源码后需要让插件重载（或重启 DSH）才会生效。

## 使用流程

### 1. 登录

直接对 DSH 说：

> 用 bili_login 登录我的 B 站账号。

DSH 会弹出独立的 Edge 窗口（没有 Edge 时尝试 Chrome）。在窗口里扫码或输入账号密码完成登录，并确认进入了 B 站页面。工具每 2 秒左右检查一次登录状态，成功后自动关闭窗口并保存凭据。

- 默认最多等待 300 秒；可以传 `timeoutMs`（30000–900000）或 `force: true` 强制重新登录。
- 已保存有效账号时默认直接返回当前账号，不再弹窗。
- 可用环境变量 `BILI_PUBLISH_BROWSER` 指定浏览器可执行文件。

### 2. 检查 / 清除登录

- 对 DSH 说“检查一下我的 B 站登录状态”调用 `bili_account`。
- `bili_account({ "logout": true })` 只清除 DSH 保存的凭据。

### 3. 只上传不提交

```json
{
  "video": "C:\\path\\to\\video.mp4",
  "title": "视频标题",
  "tags": ["标签1", "标签2"],
  "desc": "简介",
  "cover": "C:\\path\\to\\cover.png"
}
```

通过 DSH 调用 `bili_upload`。`cover` 可选（PNG/JPG/WebP，≤ 8 MB），`tid` 可选。返回状态为 `uploaded_not_submitted`，并带有 `filename` / `bizId`；B 站没有生成公开稿件。

### 4. 完整投稿

通过 DSH 调用 `bili_publish`，参数如下：

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `video` | 是 | 本地视频路径；建议绝对路径。相对路径按 DSH 工作目录解析。 |
| `title` | 是 | 最多 80 字符。 |
| `tags` | 是 | 1–10 个标签，每个标签不能含逗号。 |
| `desc` | 否 | 最多 2000 字符，不要写 Cookie 或敏感路径。 |
| `cover` | 否 | 封面图片路径，≤ 8 MB。 |
| `tid` | 否 | 自动预测分区失败时的兜底分区 ID，默认 231（计算机技术）。 |
| `dynamic` | 否 | 发布时的动态文案。 |
| `noReprint` | 否 | 是否禁止转载，默认 `false`。 |
| `trace` | 否 | 设为 `true` 时，结果附带脱敏后的逐请求追踪，并在工具文本中展示。默认 `false`。 |

成功返回 `ok: true`、`status: "submitted"`、`bvid`、`aid`、`url` 等。**提交成功不等于稿件立刻公开**：B 站可能进入审核，状态与最终分区以创作中心为准。

### 5. 遇到 `code 601` 时的人机验证

调用 `bili_upload` 或 `bili_publish` 后，如果预上传返回 `HTTP 406 / code 601` 且带有 `detail.v_voucher`，插件会：

1. 调用 `https://api.bilibili.com/x/gaia-vgate/v1/register`，按返回的 `type` 走对应验证：
   - `geetest`：获取 `gt` / `challenge` / `token`，用 Edge 或 Chrome 打开本机验证页，由用户完成极验官方脚本（`https://static.geetest.com/static/tools/gt.js`）的验证，再提交 `validate` / `seccode` 到 `https://api.bilibili.com/x/gaia-vgate/v1/validate`；
   - `sms`：页面展示脱敏手机号，用户点击“发送验证码”后插件调用 `https://api.bilibili.com/x/gaia-vgate/v1/sendMsg`，用户输入短信验证码后提交到 `/validate`。
2. 两种验证都只由用户亲手完成；本地验证页只监听 `127.0.0.1`，路径带随机串，默认 5 分钟内有效，拿到结果后立即关闭服务。
3. v1 `/validate` 通过后，插件按 B 站网页端 `CaptchaLoader` 的做法，把已验证的注册 `token` 作为 `gaia_vtoken`，同时写入 `x-bili-gaia-vtoken` Cookie，重试一次预上传。若仍返回 601，本次调用直接失败，不会循环请求。

验证码必须由本人完成；**后台无人值守的自动化任务遇到 601 时会停在等待验证这一步**，此时应把错误告知使用者，或让任务只在登录有效且未触发风控时自动发布。

### 6. 查看插件发出的请求（排查用）

在 `bili_upload` 或 `bili_publish` 的参数里加 `"trace": true`：

```json
{
  "video": "C:\\path\\to\\video.mp4",
  "title": "测试视频",
  "tags": ["DSH", "B站"],
  "trace": true
}
```

工具会按发生顺序返回 `trace` 数组，并渲染成可读文本。每条记录包含 `stage`、`method`、`url`、`headers`、`requestBody`、`status`、`responseHeaders`、`responseBody`、`elapsedMs`（失败时还会有 `error`）；失败时也会保留已经发生的请求，例如预上传返回 `HTTP 406 / code 601` 时的原始响应体。追踪只记录实际发出的请求，不会额外请求或绕过验证。

脱敏范围：`Cookie`、`x-upos-auth`、`csrf`、`w_rid`、`upload_id`/`uploadId`、响应里的 `auth`、`token`、`v_voucher`、`grisk_id`、`gaia_vtoken`、`validate`、`seccode` 以及短信验证码等字段统一替换为 `***`；封面 base64 只显示 MIME 和字符数；二进制分片只显示字节数，不输出视频内容。调试文本可以直接用于排查，但仍建议不要把整段追踪随意公开发布。

## 在 DSH 自动化任务里使用

不需要自己写定时脚本。只要把下面这类任务交给 DSH 的定时任务/自动化即可：

> 每天 18:00 检查工作目录下 `exports/` 里最新的 `.mp4`，把文件名和生成时间写进标题，调用 `bili_publish` 上传，标签固定为 `["我的系列", "自动化"]`，分区保持自动预测。已成功投稿的文件记录到 `published.json`，下次不要重复投稿。如果工具返回失败，不要连续重试；把错误原因告诉我。

自动化提示词里建议写清楚：

- 视频的绝对路径或查找规则、标题/简介/标签的生成规则；
- 是否允许真正提交（只上传用 `bili_upload`，真投稿用 `bili_publish`）；
- 失败处理：特别是 `code 601 / HTTP 406` 上传频控、登录过期，不要循环调用。601 的验证窗口需要真人操作，纯后台任务不能把它当作无人值守可自动恢复的步骤；
- 去重规则，避免重复投稿。

真实调用时工具会阻塞等待上传和提交（视频越大耗时越久），工具超时预算为 30 分钟。

## 本次验证记录

已验证：

- 22 项单元测试全部通过：`node --test test/bili-api.test.js test/session-tools.test.js`。
  覆盖 WBI 签名公开向量、输入校验、预上传解析与网页端参数对齐、3 并发分片完整投稿、分片 5xx 重试、分片 HTTP 200 响应体校验、406/601 频控识别、601 带 `v_voucher` 时的极验注册 → 用户完成验证 → 验证确认 → 带已验证 token 重试的完整链路、短信验证（发送短信 → 用户输入验证码 → 验证确认 → 重试）链路与本地短信验证页、验证超时处理、本地极验页脚本与结果收集、提交缺 `bvid` 报错、Cookie 过滤与过期计算、DSH 凭据读写、工具注册、未登录/已登录/登出、错误脱敏、浏览器候选路径，以及 `trace: true` 的逐请求追踪与脱敏。
- 在验证环境中，插件已安装进 DSH desktop profile，4 个工具能从会话中真实调用。
- 已用一个真实 B 站账号完成登录流程：`bili_login` 打开独立 Edge 窗口并保存凭据，`bili_account` 能正常返回账号状态。
- 真实流程曾多次触发 `HTTP 406 / code 601 您上传视频过快`；该账号通过网页端与人工验证解除风控后，2026-12-30 01:41 的 `bili_upload` 与 01:42 的 `bili_publish` 均调用成功。
- 真实投稿结果：标题「DSH 插件上传测试」，分区「软件应用」（tid=230），稿件号 `av117870814109657`，BV 号 `BV1N82uzqE9d`，视频地址 <https://www.bilibili.com/video/BV1N82uzqE9d>。本次插件自动完成预上传 → 分片上传 → 合并 → 提交，且 `bili_publish` 返回了 BV 号。
- 说明：最后一次 601 注册响应要求短信验证；人工解除风控后，插件未再次进入 601 分支。因此极验/短信两条 601 验证链路目前由单元测试覆盖，并用真实 601 响应验证了注册接口解析，但真实短信发送与输入尚未走完整链路。

遇到 601 时建议：

1. 用平时登录 B 站的浏览器打开 <https://member.bilibili.com/platform/upload/video/frame>，手动上传一个视频并完成出现的人机验证，直到网页端上传成功。
2. 等待一段时间（可能是几十分钟到数小时，B 站按账号/设备/风控状态决定），确认 `bili_account` 仍是 `logged_in`。**刚在网页端上传完不要立刻调用插件**：紧接着的第二次上传仍会触发“上传视频过快”，应留出足够间隔。
3. 再调用 `bili_upload` 或 `bili_publish`。插件不会自动重试 601，反复请求可能延长风控。

## 文件结构

```text
index.js                 DSH 插件入口：注册 4 个工具
src/bili-api.js          B 站接口客户端：WBI 签名、分区预测、封面、UPOS 分片上传、add/v3 投稿
src/session.js           凭据读写、Cookie 过滤、账号检查、DSH 凭据记录序列化
src/tools.js             工具 schema、参数校验、路径解析、输出渲染和脱敏
src/browser-login.js     独立 Edge/Chrome 登录窗口 + CDP Cookie 捕获
src/gaia-captcha.js      601 人机验证：本地极验/短信验证页面 + 等待用户完成 + 收集验证结果
test/bili-api.test.js    接口客户端、频控识别和上传流程测试
test/session-tools.test.js 凭据、工具注册和账号工具测试
cordis.patch.yml         DSH 组合包补丁
package.json             bundle 元数据与脚本
```

## 常见问题

- **登录窗口没有弹出 / 超时**：确认电脑上有 Edge 或 Chrome；如果浏览器在后台，检查任务栏。超时后重新调用 `bili_login`，并确保登录后停留在 B 站页面。
- **提示登录过期**：到 DSH 里重新调用 `bili_login`；如果仍被识别为旧账号，用 `force: true` 强制重新登录。
- **`bili_publish` 报 `尚未登录 B 站`**：先调用 `bili_login`；自动化任务开始前也可以先调 `bili_account` 检查。
- **上传或提交失败**：工具返回结构化错误 `error.stage / message / retryable / code`。`code 601 / HTTP 406` 是 B 站风控，按上文操作；其他错误按提示排查标题、标签、文件大小、网络或登录状态。
- **AI 调用时出现中文乱码**：确保传入的标题/简介/标签本身是正确中文，并使用 UTF-8 编码的 JSON；不要放入 `\uFFFD` 替换字符。

## 许可

[MIT](LICENSE) © 2026 dsh-bili-publish contributors

问题反馈与功能建议请提交到 [GitHub Issues](https://github.com/fidstar/dsh-bili-publish/issues)。
