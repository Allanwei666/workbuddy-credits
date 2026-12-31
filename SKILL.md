---
name: workbuddy-credits
description: "让 DeepSeek Harness（DSH）用 WorkBuddy 的积分和模型跑对话：本地零依赖 Node 网关把 WorkBuddy 的 ck_ 密钥转成 OpenAI 兼容接口（http://127.0.0.1:17871/v1），DSH 里就能选 hy4、hy4-flash、deepseek-v4.1-flash、deepseek-v4-pro/flash、glm-5.4/5.3/5.2、kimi-k2.5/k2.6/k3、minimax-m2.7、auto。含安装、验证、积分报表、自愈看护与排错。触发词：WorkBuddy 积分、用完 WorkBuddy 的积分、用 WorkBuddy 的模型、wb 桥、workbuddy-bridge、17871、DSH 上游不可用、connect-refused、11128、11133、积分报表、按会话算积分。"
---
# WorkBuddy 积分 → DSH 模型

把 WorkBuddy 账号里闲置的积分变成 DSH 里可选的模型。本 skill 自带一个**零依赖**本地网关
（只用 Node 内置模块），把 WorkBuddy 的 `ck_` 密钥包成 OpenAI 兼容接口，DSH 用普通
`openai-completions` provider 接上即可。**密钥不出本机，网关只监听 127.0.0.1。**

## 前置条件

- Windows（脚本用 PowerShell + VBScript；Node 代码本身跨平台）
- Node.js ≥ 18（`node -v` 能看到版本）
- WorkBuddy 桌面客户端**已登录**（密钥 `ck_...` 落在 `%USERPROFILE%\.workbuddy\keys.json`）
- 已装 DSH 桌面端（profiles 目录一般是 `%USERPROFILE%\.dsh\profiles\desktop\`）

## 安装（5 步，可由 agent 直接执行）

把本 skill 目录放在 `%DSH_HOME%\skills\workbuddy-credits`（即 `C:\Users\<你>\.dsh\skills\workbuddy-credits`），
下面用 `$WB` 指代这个目录。

**1. 启动网关并体检**

```powershell
cd $WB
.\wb.cmd install     # 桌面快捷方式 + 开机静默自启 + 每分钟静默看护（全部无命令行窗口）
.\wb.cmd doctor      # 逐项体检：桥/凭据/进程/自启/看护/今日积分
```

`doctor` 全绿说明网关已就绪。凭据缺失时先打开 WorkBuddy 客户端登录一次。

**2. 确认 DSH 能拿到密钥**

DSH 的模型凭据真源是 `%USERPROFILE%\.dsh\.credentials.yaml` 的 `refs.<NAME>`。网关本身会自己找
`keys.json`，所以这一步只是让 DSH 侧不报"缺 key"：

```yaml
refs:
  WORKBUDDY_API_KEY: ck_xxxxxxxx...   # 与 %USERPROFILE%\.workbuddy\keys.json 里的 apiKey 一致
```

**3. 在 DSH 里注册 provider**

编辑 `%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml`，追加（**注意 `config` 是整体替换，
不要只写一半**）：

```yaml
- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      workbuddy:
        displayName: WorkBuddy 积分
        apiKeyEnv: WORKBUDDY_API_KEY
        api: openai-completions
        baseURL: http://127.0.0.1:17871/v1
        defaultMaxTokens: 32768
        models:
          - hy4
          - hy4-flash
          - deepseek-v4.1-flash
          - glm-5.4
          - glm-5.3
          - glm-5.3-flash
          - glm-5.3-flashx
          - deepseek-v4-flash
          - deepseek-v4-pro
          - glm-5.2
          - kimi-k2.6
          - kimi-k3
          - kimi-k2.5
          - minimax-m2.7
          - auto
```

需要默认就用 WorkBuddy 的话，再加：

```yaml
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: workbuddy
    model: deepseek-v4-flash
```

**4. 注册自愈钩子（推荐）**

见同目录 `cordis.patch.snippet.yml`。关键：路径必须写成 `file:///` URL 并 percent-encode。
装上以后 DSH 每次发请求都会确认网关在跑，网关被杀掉时**下一次发消息就能恢复**；
不装也能用，只是要等最多 60 秒（看护任务）。

```powershell
node -e "console.log(require('node:url').pathToFileURL(process.argv[1] + '/dsh-guard.js').href)" "$WB"
```

**5. 重启 DSH，验证**

```powershell
.\wb.cmd test deepseek-v4-flash "用一句话说明你能干什么"
```

能看到中文回答 + `usage: in=... out=...` 就通了。然后在 DSH 模型选择器里选 `WorkBuddy 积分 / deepseek-v4-flash`，
随便发一句「今天几号」确认走通。

## 日常使用

| 命令 | 作用 |
|---|---|
| `wb app` | 启动网关并打开积分报表（等同双击桌面快捷方式） |
| `wb doctor` | **出问题时先跑这个**，逐项告诉你哪里不对 |
| `wb status` | 运行时长、今日请求数与积分、按模型用量 |
| `wb report` | 浏览器打开积分报表（按会话 / 按天 / 按模型） |
| `wb models` | 列出可用模型 |
| `wb test [模型] [话]` | 发一条测试请求 |
| `wb logs` | 最近日志 |
| `wb stop` / `wb restart` | **只停/重启本目录的进程**，不会误杀 DSH 或其他 node |
| `wb uninstall` | 移除快捷方式、自启、看护任务并停止 |

积分报表在 `http://127.0.0.1:17871/dashboard`，能看到每个会话花了多少积分、用了哪个模型、在哪一天。

## 排错

| 现象 | 原因 / 处理 |
|---|---|
| DSH 左上角红色横幅「上游不可用 connect-refused」 | 网关没在跑。跑 `wb doctor`；`wb app` 启动。看护任务最多 60 秒会自己拉起，钩子装了则下次请求即恢复 |
| `400 code 11128 Illegal API invocation` | 网关已自动绕开（把 system 折进 user）。若仍出现，检查是不是**别的客户端**直连了上游——直连会被拦，必须走网关 |
| `11133` | 上游不接受图片/多模态内容，换纯文本 |
| `11102` / `11158` | 该模型没开通/无权限，换 `deepseek-v4-flash` 或 `auto` |
| `wb` 命令闪一下黑窗 | 旧版遗留的 powershell 计划任务，`wb install` 会重新注册成 wscript 版（零窗口） |
| 密钥找不到 | 打开 WorkBuddy 客户端登录一次；或把 `ck_...` 写进网关目录的 `key.txt` |
| 端口被占 | 默认 17871；改 `config.json` 的 `port`，同时改 DSH `baseURL` |

更细的真因分析（11128 的最小触发句、zstd 会话日志解析、pi-ai 事件签名等）见本 skill 的 `REFERENCE.md`。

## 安全

- 网关只 bind `127.0.0.1`，不带认证也只对本机开放
- 密钥只从本机文件读取，不写日志、不回显、不上传
- 会话内容只发往 WorkBuddy 官方上游 `copilot.tencent.com`，与 WorkBuddy 客户端同一条链路
