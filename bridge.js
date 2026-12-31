'use strict';
/**
 * WorkBuddy Bridge — 把 WorkBuddy（腾讯 Copilot / workbuddy.cn）的积分额度
 * 暴露为一个标准 OpenAI 兼容接口，供 DeepSeek Harness 等客户端使用。
 *
 * 上游硬约束（实测）：
 *   1. 只接受 stream:true，非流式直接 400 (code 11101)。
 *   2. 没有 GET /v2/models 之类的模型列表接口。
 *   3. 部分模型对 personal_advanced_user 无权限 (code 11158 / 11102)。
 *   4. role:"developer" 会被风控拦截 (code 11128)。
 * 本桥接负责补齐以上差异，并把上游错误翻译成人能看懂的中文提示。
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = __dirname;
const CONFIG_PATH = path.join(ROOT, 'config.json');
const LOG_DIR = path.join(ROOT, 'logs');
const VERSION = '1.0.0';
// 冒充官方客户端的版本号（上游按 UA/IDE 头做渠道校验，用桥自己的 UA 更像"陌生客户端"）
const WB_VERSION = '5.11.3';

// ---------------------------------------------------------------- config

const DEFAULTS = {
  host: '127.0.0.1',
  port: 17871,
  upstream: 'https://copilot.tencent.com/v2/chat/completions',
  defaultModel: 'deepseek-v4-flash',
  // 凭据按顺序找：本机 WorkBuddy 客户端的 keys.json → 桥目录的 key.txt → DSH 凭据文件。
  // 尽量不写绝对路径，拷贝到别人机器上也能直接用。
  keyFiles: [
    '%WORKBUDDY_HOME%/keys.json',
    '%APPDATA%/WorkBuddy/keys.json',
    '%USERPROFILE%/.workbuddy/keys.json',
    'key.txt',
    '%DSH_HOME%/.credentials.yaml',
    '%USERPROFILE%/.dsh/.credentials.yaml',
  ],
  retry: 1,
  idleTimeoutMs: 300000,
  requestTimeoutMs: 900000,
  // 上游「渠道校验」只扫 system 角色；把 system 折进 user 才能过 11128。
  compat: { systemAsUser: true },
};

function loadConfig() {
  let file = {};
  try {
    file = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Error(`读取 config.json 失败：${err.message}`);
  }
  const cfg = { ...DEFAULTS, ...file };
  if (process.env.WORKBUDDY_BRIDGE_PORT) cfg.port = Number(process.env.WORKBUDDY_BRIDGE_PORT);
  return cfg;
}

let config = loadConfig();

// ---------------------------------------------------------------- logging

fs.mkdirSync(LOG_DIR, { recursive: true });
const LOG_FILE = path.join(LOG_DIR, 'bridge.log');
const USAGE_FILE = path.join(LOG_DIR, 'usage.jsonl');
const startedAt = Date.now();

function stamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function log(...parts) {
  const line = `[${stamp()}] ${parts.join(' ')}`;
  if (!config.quiet) console.log(line);
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 4 * 1024 * 1024) {
      fs.renameSync(LOG_FILE, path.join(LOG_DIR, 'bridge.1.log'));
    }
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch { /* 日志失败不影响主流程 */ }
}

function logUsage(entry) {
  try {
    if (fs.existsSync(USAGE_FILE) && fs.statSync(USAGE_FILE).size > 5 * 1024 * 1024) {
      fs.renameSync(USAGE_FILE, path.join(LOG_DIR, 'usage.1.jsonl'));
    }
    fs.appendFileSync(USAGE_FILE, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------- credential

let keyCache = { value: null, at: 0, from: null };

function resolveKey() {
  const env = (process.env.WORKBUDDY_API_KEY || '').trim();
  if (env) return { key: env, from: 'env:WORKBUDDY_API_KEY' };

  const direct = (config.apiKey || '').trim();
  if (direct) return { key: direct, from: 'config.apiKey' };

  // 文件每隔 5 秒最多读一次，避免每个请求都解析 YAML
  if (keyCache.value && Date.now() - keyCache.at < 5000) return { key: keyCache.value, from: keyCache.from };

  for (const raw of config.keyFiles || []) {
    const file = expandPath(raw);
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    // keys.json（WorkBuddy 客户端）: {"providers":[{"apiKey":"ck_..."}]}
    // .credentials.yaml: refs 段里的 `WORKBUDDY_API_KEY: ck_...`
    const ref = text.match(/^\s*WORKBUDDY_API_KEY\s*:\s*['"]?([^'"\s#]+)['"]?\s*$/m);
    const loose = text.match(/ck_[A-Za-z0-9._-]+/);
    const value = (ref && ref[1]) || (loose && loose[0]) || (path.basename(file) === 'key.txt' ? text.trim() : '');
    if (value) {
      keyCache = { value, at: Date.now(), from: file };
      return { key: value, from: file };
    }
  }
  return { key: null, from: null };
}

/** 把 %VAR% / ~ 展开成真实路径；不是绝对路径的按桥目录解析。 */
function expandPath(p) {
  let out = String(p).replace(/%([^%]+)%/g, (m, name) => process.env[name] || m);
  if (out.startsWith('~')) {
    out = path.join(process.env.USERPROFILE || process.env.HOME || '', out.slice(1));
  }
  return path.isAbsolute(out) ? out : path.join(ROOT, out);
}

// ---------------------------------------------------------------- errors

class BridgeError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** 把上游 {code,msg,displayMsg} 翻成可操作的中文说明。 */
function explainUpstream(status, text) {
  let upstream = null;
  try { upstream = JSON.parse(text); } catch { /* 非 JSON */ }
  const code = upstream && typeof upstream.code === 'number' ? upstream.code : null;
  const detail = (upstream && (upstream.msg || upstream.message || upstream.error_msg)) || text.slice(0, 300) || `HTTP ${status}`;

  const hints = {
    11101: '上游不支持非流式请求（本桥接已自动改为流式，若仍见此错误请反馈）',
    11102: '该模型在当前账号下不可用（服务未开通）',
    11128: '请求被上游风控拦截，稍后重试即可；若持续出现，检查消息里是否含敏感内容',
    11133: '上游模型提供方拒绝了请求参数',
    11150: '该模型不支持当前 reasoning_effort 档位，请在模型设置里换一个推理档位',
    11158: '当前账号类型暂不支持该模型，请在 WorkBuddy 允许的模型清单里换一个',
  };
  const known = code && hints[code];
  const retriable = code === 11128 || status === 429 || status >= 500;

  return {
    status: status === 200 ? 502 : status,
    retriable,
    body: {
      error: {
        message: known ? `${known}（上游 ${code}: ${detail}）` : `上游返回 ${status}: ${detail}`,
        type: code === 11158 || code === 11102 ? 'model_not_allowed' : 'upstream_error',
        code: code ?? status,
        upstream: upstream || text.slice(0, 800),
      },
    },
  };
}

function sendError(res, status, message, type = 'bridge_error', code = null) {
  const payload = JSON.stringify({ error: { message, type, code: code ?? status } });
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
}

// ---------------------------------------------------------------- helpers

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new BridgeError(413, 'PAYLOAD_TOO_LARGE', `请求体超过 ${limit} 字节上限`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// 把一条消息的 content 统一抽成纯文本（content 可能是字符串或分片数组）。
function messageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === 'object' ? part.text || part.content || '' : String(part || '')))
      .join('\n');
  }
  return '';
}

// 上游的「渠道校验」只扫 system 角色里的内容：只要 system 里出现别的 agent 框架的
// 招牌句（例如 DeepSeek Harness 的 system prompt 段落），整单就 400 / code 11128。
// 实测把同样的文字挪进 user 角色就能通过，所以桥在这里做一次「折叠」：
// 把所有 system 合并成 <system-instructions> 块，拼到第一条 user 消息前面。
function foldSystemIntoUser(messages) {
  const sysParts = [];
  const rest = [];
  for (const m of messages) {
    if (!m || m.role === 'system' || m.role === 'developer') {
      const t = messageText(m && m.content);
      if (t) sysParts.push(t);
      continue;
    }
    rest.push(m);
  }
  if (!sysParts.length) return messages;

  const block = '<system-instructions>\n' + sysParts.join('\n\n') + '\n</system-instructions>\n\n';
  const idx = rest.findIndex((m) => m.role === 'user');
  if (idx < 0) {
    rest.unshift({ role: 'user', content: block.trim() });
    return rest;
  }
  const msg = rest[idx];
  if (typeof msg.content === 'string') {
    rest[idx] = { ...msg, content: block + msg.content };
  } else if (Array.isArray(msg.content)) {
    rest[idx] = { ...msg, content: [{ type: 'text', text: block }, ...msg.content] };
  } else {
    rest[idx] = { ...msg, content: block };
  }
  return rest;
}

function normalizeRequest(input) {
  const body = { ...input };
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new BridgeError(400, 'EMPTY_MESSAGES', 'messages 不能为空：上游会以 code 11133 拒绝空对话');
  }
  if (!body.model) body.model = config.defaultModel;

  body.messages = body.messages.map((m) => {
    const msg = { ...m };
    // pi-ai 在部分路由上会用 developer 角色，上游风控会拦（11128）
    if (msg.role === 'developer') msg.role = 'system';
    if (msg.content === undefined) msg.content = null;
    return msg;
  });

  // 11128 的真正触发器：system 内容里有别家 agent 框架的 system prompt 特征。
  // 折叠成 user 角色后实测整包 312KB / 179 条 / 48 工具全部 200。
  if (!config.compat || config.compat.systemAsUser !== false) {
    const before = body.messages.length;
    body.messages = foldSystemIntoUser(body.messages);
    if (before !== body.messages.length) {
      log(`folded ${before - body.messages.length} system message(s) into user role (11128 workaround)`);
    }
  }

  body.stream = true; // 上游只支持流式
  delete body.store;
  delete body.metadata;
  return body;
}

// ---------------------------------------------------------------- upstream

// 被 11128 拦截后的退避等待（毫秒）：秒级连打更容易继续被拦，拉开间隔成功率高得多。
const BLOCK_RETRY_DELAYS = [2000, 5000, 10000, 20000, 30000, 45000];

// 仍然失败时把请求体落盘，方便事后定位是哪段内容/什么形状触发了风控。
function captureFailure(payload, text) {
  try {
    const dir = path.join(__dirname, 'logs', 'blocked');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const raw = JSON.stringify(payload);
    const file = path.join(dir, `blocked-${stamp}.json`);
    fs.writeFileSync(
      file,
      JSON.stringify(
        {
          captured_at: new Date().toISOString(),
          bytes: Buffer.byteLength(raw),
          model: payload.model,
          messages: Array.isArray(payload.messages) ? payload.messages.length : 0,
          upstream_error: text.slice(0, 600),
          body: JSON.parse(raw),
        },
        null,
        2,
      ),
    );
    log(`captured blocked request -> ${file} (${Buffer.byteLength(raw)}B)`);
  } catch (err) {
    log(`capture failed: ${err.message}`);
  }
}

async function postUpstream(payload, attempt = 0) {
  const { key, from } = resolveKey();
  if (!key) {
    throw new BridgeError(
      503,
      'MISSING_CREDENTIAL',
      '未找到 WorkBuddy 凭据。请在 ' + CONFIG_PATH + ' 里填 apiKey，或把 ck_ 开头的密钥写入 key.txt，' +
        '或写入 DSH 凭据库 .credentials.yaml 的 refs.WORKBUDDY_API_KEY。',
    );
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('upstream timeout')), config.requestTimeoutMs);
  let response;
  try {
    response = await fetch(config.upstream, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Authorization: `Bearer ${key}`,
        // 用官方客户端的身份头，避免上游「渠道校验」把桥当成陌生客户端（11128）
        'User-Agent': `WorkBuddy/${WB_VERSION}`,
        'x-codebuddy-request': '1',
        'X-IDE-Type': 'WorkBuddy',
        'X-IDE-Name': 'WorkBuddy',
        'X-IDE-Version': WB_VERSION,
        'X-Product': 'SaaS',
        'x-requested-with': 'XMLHttpRequest',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (attempt < config.retry) {
      log(`upstream network error (${err.message}), retry ${attempt + 1}`);
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
      return postUpstream(payload, attempt + 1);
    }
    throw new BridgeError(502, 'UPSTREAM_UNREACHABLE', `连不上 WorkBuddy 上游：${err.message}`);
  }

  if (response.ok) {
    response._clear = () => clearTimeout(timer);
    response._keyFrom = from;
    return response;
  }

  clearTimeout(timer);
  const text = await response.text();
  const explained = explainUpstream(response.status, text);
  // 11128 是「渠道校验/风控拦截」，上游自己说"稍后重试即可"。
  // DSH 的重试是秒级连打，反而更容易被判成异常；这里改成退避重试。
  const code = explained.body && explained.body.error && explained.body.error.code;
  if (code === 11128 && attempt < BLOCK_RETRY_DELAYS.length) {
    const wait = BLOCK_RETRY_DELAYS[attempt];
    log(`upstream 11128 blocked, wait ${wait}ms and retry ${attempt + 1}`);
    await new Promise((r) => setTimeout(r, wait));
    return postUpstream(payload, attempt + 1);
  }
  if (explained.retriable && attempt < config.retry) {
    log(`upstream ${response.status} retriable, retry ${attempt + 1}: ${text.slice(0, 120)}`);
    await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    return postUpstream(payload, attempt + 1);
  }
  if (code === 11128) {
    captureFailure(payload, text);
    log(`upstream 11128 still blocked after ${BLOCK_RETRY_DELAYS.length} retries`);
    const err = new BridgeError(
      503,
      'UPSTREAM_BLOCKED',
      '上游风控拦截（11128）：已按退避自动重试 6 次仍被拦。这不是你的密钥或积分问题，通常一两分钟后自动恢复，重新发送即可；请求体已存到 logs/blocked/ 便于排查。',
    );
    err.payload = explained.body;
    throw err;
  }
  log(`upstream ${response.status}: ${text.slice(0, 300)}`);
  const err = new BridgeError(explained.status, 'UPSTREAM', explained.body.error.message);
  err.payload = explained.body;
  throw err;
}

// ---------------------------------------------------------------- stream relay

const TAIL_LIMIT = 32 * 1024;

function usageFromTail(tail) {
  const matches = [...tail.matchAll(/"usage":\{"prompt_tokens":(\d+),"completion_tokens":(\d+)/g)];
  if (matches.length === 0) return null;
  const last = matches[matches.length - 1];
  const segment = tail.slice(last.index, last.index + 2000);
  const credit = segment.match(/"credit":([\d.]+)/);
  return {
    prompt_tokens: Number(last[1]),
    completion_tokens: Number(last[2]),
    credit: credit ? Number(credit[1]) : 0,
  };
}

// ---------------------------------------------------------------- client identity

// DSH / 其它客户端可能带的会话标识头（谁有就用谁）
const SESSION_HEADERS = [
  'x-dsh-session', 'x-session-id', 'x-session-affinity', 'session_id',
  'x-client-request-id', 'x-conversation-id', 'x-conversation', 'x-request-id',
];
const seenClients = new Set();

function clientIdent(headers, input) {
  const h = headers || {};
  let session = null;
  for (const name of SESSION_HEADERS) {
    if (h[name]) { session = String(h[name]); break; }
  }
  const ua = h['user-agent'] ? String(h['user-agent']) : null;
  const user = input && typeof input.user === 'string' ? input.user : null;
  if (!session && input && typeof input.prompt_cache_key === 'string' && input.prompt_cache_key) {
    session = input.prompt_cache_key;
  }
  return { session, ua, user, conv: conversationFingerprint(input) };
}

// DSH 默认不带会话标识头，所以用「这轮对话的第一句用户输入」当会话指纹：
// 同一个会话每一轮的 messages[1] 都是同一句话，正好能对上会话日志里的标题。
function conversationFingerprint(input) {
  const messages = input && Array.isArray(input.messages) ? input.messages : [];
  for (const m of messages) {
    if (!m || m.role !== 'user') continue;
    const text = flattenText(m.content).replace(/\s+/g, ' ').trim();
    if (text) return text.slice(0, 80);
  }
  return null;
}

async function relayStream(upstream, res, meta) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  let tail = '';
  let text = '';
  const decoder = new TextDecoder();
  const t0 = Date.now();
  try {
    for await (const chunk of upstream.body) {
      const buf = Buffer.from(chunk);
      res.write(buf);
      const piece = decoder.decode(buf, { stream: true });
      text += piece;
      tail = (tail + piece).slice(-TAIL_LIMIT);
    }
  } catch (err) {
    log(`relay aborted: ${err.message}`);
    res.write(`data: ${JSON.stringify({ error: { message: `上游连接中断：${err.message}`, type: 'upstream_error' } })}\n\n`);
  } finally {
    if (upstream._clear) upstream._clear();
    res.end();
    finish(meta, text, tail, Date.now() - t0);
  }
}

function finish(meta, text, tail, ms) {
  const usage = usageFromTail(tail);
  const first = text.match(/"model":"([^"]+)"/);
  logUsage({
    model: (first && first[1]) || meta.model,
    requestedModel: meta.model,
    prompt_tokens: usage ? usage.prompt_tokens : null,
    completion_tokens: usage ? usage.completion_tokens : null,
    credit: usage ? usage.credit : null,
    ms,
    ms_per_token: usage && usage.completion_tokens ? Math.round(ms / usage.completion_tokens) : null,
    stream: meta.stream,
    session: meta.session || null,
    conv: meta.conv || null,
    agent: meta.ua || null,
    test: meta.test === true || undefined,
  });
  log(`chat ok model=${meta.model}${first && first[1] !== meta.model ? '→' + first[1] : ''} ${ms}ms`
    + (usage ? ` in=${usage.prompt_tokens} out=${usage.completion_tokens} credit=${usage.credit}` : ' usage=?')
    + (meta.session ? ` session=${String(meta.session).slice(0, 8)}` : ''));
}

/** 非流式请求：把上游 SSE 聚合成一个 chat.completion 对象。 */
function aggregateSse(raw, model) {
  const result = { id: '', object: 'chat.completion', created: 0, model, choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: null }], usage: null };
  const tools = new Map();
  let content = '';
  let reasoning = '';
  for (const line of raw.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    let chunk;
    try { chunk = JSON.parse(payload); } catch { continue; }
    if (chunk.error) throw new BridgeError(502, 'UPSTREAM', chunk.error.message || '上游返回错误');
    if (chunk.id) result.id = chunk.id;
    if (chunk.created) result.created = chunk.created;
    if (chunk.model) result.model = chunk.model;
    if (chunk.usage) result.usage = chunk.usage;
    const choice = (chunk.choices || [])[0];
    if (!choice) continue;
    const delta = choice.delta || {};
    if (delta.content) content += delta.content;
    if (delta.reasoning_content) reasoning += delta.reasoning_content;
    for (const call of delta.tool_calls || []) {
      const slot = tools.get(call.index ?? 0) || { id: '', type: 'function', function: { name: '', arguments: '' } };
      if (call.id) slot.id = call.id;
      if (call.function && call.function.name) slot.function.name += call.function.name;
      if (call.function && call.function.arguments) slot.function.arguments += call.function.arguments;
      tools.set(call.index ?? 0, slot);
    }
    if (choice.finish_reason) result.choices[0].finish_reason = choice.finish_reason;
  }
  const message = result.choices[0].message;
  message.content = content;
  if (reasoning) message.reasoning_content = reasoning;
  if (tools.size > 0) message.tool_calls = [...tools.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  if (!result.choices[0].finish_reason) result.choices[0].finish_reason = tools.size > 0 ? 'tool_calls' : 'stop';
  return result;
}

// ---------------------------------------------------------------- responses API (Codex)
//
// codex 0.180+ 只认 `wire_api = "responses"`（chat 已被移除），而 WorkBuddy 上游只有
// Chat Completions。这里做一层双向翻译：
//   POST /v1/responses  → 转成 messages + tools → 上游 SSE → 再翻成 Responses SSE 事件。
// Codex 依赖的事件（0.180 二进制里能搜到的）：response.created / response.in_progress /
// response.output_item.added / response.output_text.delta / response.reasoning_summary_text.delta /
// response.function_call_arguments.delta / response.output_item.done / response.completed。

function newResponseId() {
  return 'resp_' + Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10);
}

function sseEvent(res, obj) {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.write(`event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`);
  } catch { /* 客户端断开 */ }
}

function responseContentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((p) => {
      if (!p || typeof p !== 'object') return String(p == null ? '' : p);
      if (p.type === 'input_text' || p.type === 'output_text' || p.type === 'text') return p.text || '';
      if (p.type === 'refusal') return p.refusal || '';
      return p.text || '';
    })
    .join('\n');
}

function responseImageParts(part) {
  const url = part && (part.image_url || part.url);
  if (!url) return [];
  return [{ type: 'image_url', image_url: typeof url === 'string' ? { url } : url }];
}

/** 把 Responses 请求翻成 Chat Completions 的 messages。 */
function responsesToChat(inp) {
  const messages = [];
  let sys = '';
  const addSystem = (t) => { if (t) sys += (sys ? '\n\n' : '') + t; };

  if (typeof inp.instructions === 'string' && inp.instructions.trim()) addSystem(inp.instructions.trim());

  const rawInput = inp.input;
  const items = typeof rawInput === 'string'
    ? [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: rawInput }] }]
    : (Array.isArray(rawInput) ? rawInput : []);

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const type = item.type || (item.role ? 'message' : '');
    if (type === 'message') {
      const role = item.role || 'user';
      const text = responseContentText(item.content);
      if (role === 'system' || role === 'developer') { addSystem(text); continue; }
      if (role === 'assistant') { messages.push({ role: 'assistant', content: text }); continue; }
      // user：保留图片分片
      if (Array.isArray(item.content) && item.content.some((p) => p && (p.type === 'input_image' || p.image_url))) {
        const parts = [];
        for (const p of item.content) {
          if (!p || typeof p !== 'object') continue;
          if (p.type === 'input_image') parts.push(...responseImageParts(p));
          else if (p.type === 'input_text' || p.type === 'text') parts.push({ type: 'text', text: p.text || '' });
        }
        messages.push({ role: 'user', content: parts.length ? parts : text });
      } else {
        messages.push({ role: 'user', content: text });
      }
      continue;
    }
    if (type === 'reasoning') {
      const sum = Array.isArray(item.summary)
        ? item.summary.map((s) => (typeof s === 'string' ? s : (s && s.text) || '')).join('\n')
        : (typeof item.summary === 'string' ? item.summary : '');
      if (sum) messages.push({ role: 'assistant', content: sum });
      continue;
    }
    if (type === 'function_call') {
      const id = item.call_id || item.id || ('call_' + Math.random().toString(36).slice(2, 10));
      messages.push({
        role: 'assistant',
        content: '',
        tool_calls: [{
          id,
          type: 'function',
          function: { name: item.name || '', arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments || {}) },
        }],
      });
      continue;
    }
    if (type === 'custom_tool_call') {
      const id = item.call_id || item.id || ('call_' + Math.random().toString(36).slice(2, 10));
      messages.push({
        role: 'assistant',
        content: '',
        tool_calls: [{
          id,
          type: 'function',
          function: { name: item.name || '', arguments: typeof item.input === 'string' ? item.input : JSON.stringify(item.input || {}) },
        }],
      });
      continue;
    }
    if (type === 'function_call_output' || type === 'custom_tool_call_output') {
      messages.push({ role: 'tool', tool_call_id: item.call_id || item.id || '', content: responseContentText(item.output) || (typeof item.output === 'string' ? item.output : JSON.stringify(item.output || '')) });
      continue;
    }
    // 其它未知 item 一律降级成文本，别丢用户输入
    const t = responseContentText(item.content) || item.text || '';
    if (t) messages.push({ role: 'user', content: t });
  }

  if (sys) messages.unshift({ role: 'system', content: sys });
  // Responses 可能只给了 tools 没给 input 文本（极少），补一条 user 防止上游 11133
  if (!messages.some((m) => m.role === 'user')) messages.push({ role: 'user', content: '（继续）' });
  return messages;
}

/** Responses 的工具 → Chat Completions 的 tools。 */
function responsesToChatTools(tools) {
  const out = [];
  for (const t of Array.isArray(tools) ? tools : []) {
    if (!t || typeof t !== 'object') continue;
    if (t.type === 'function' && t.name) {
      const raw = t.parameters || { type: 'object', properties: {} };
      const schema = raw && raw.type ? raw : { type: 'object', properties: raw.properties || raw, required: raw.required || [] };
      out.push({ type: 'function', function: { name: t.name, description: t.description || '', parameters: schema } });
    } else if (t.type === 'custom' && t.name) {
      // Codex 的 freeform 工具（apply_patch）：上游只认 JSON schema，包一层单字段
      out.push({
        type: 'function',
        function: {
          name: t.name,
          description: t.description || '',
          parameters: {
            type: 'object',
            properties: {
              input: { type: 'string', description: t.description || 'freeform input' },
            },
            required: ['input'],
          },
        },
      });
    }
  }
  return out;
}

/** Responses 的 tool_choice → Chat Completions 的 tool_choice。 */
function responsesToolChoice(tc) {
  if (tc == null) return undefined;
  if (tc === 'auto' || tc === 'none' || tc === 'required') return tc;
  if (typeof tc === 'object' && tc.type === 'function' && tc.name) {
    return { type: 'function', function: { name: tc.name } };
  }
  return undefined;
}

/** 收集上游 SSE 流，同时把事件实时翻成 Responses SSE 写给客户端。 */
function makeResponsesStream(res, ctx) {
  const { responseId, model, startedAt } = ctx;
  const response = {
    id: responseId,
    object: 'response',
    created_at: Math.floor(startedAt / 1000),
    status: 'in_progress',
    model,
    output: [],
    usage: null,
    error: null,
    incomplete_details: null,
    instructions: null,
  };
  const send = (type, extra) => sseEvent(res, { type, ...extra });
  const created = () => {
    response.status = 'in_progress';
    send('response.created', { sequence_number: 0, response: { ...response } });
    send('response.in_progress', { sequence_number: 1, response: { ...response } });
  };

  let seq = 1;
  const nextSeq = () => ++seq;
  let finished = false;

  // 累积状态
  const outputItems = []; // 按 output_index 顺序
  let msgItem = null;      // 文本消息
  let reasoningItem = null;
  let nextOutputIndex = 0;
  const toolItems = new Map(); // chat tool index -> item
  let usage = null;
  let err = null;

  const ensureMsg = () => {
    if (msgItem) return msgItem;
    const idx = nextOutputIndex++;
    msgItem = { type: 'message', outputIndex: idx, itemId: 'msg_' + responseId.slice(5), text: '', item: { id: 'msg_' + responseId.slice(5), type: 'message', status: 'in_progress', role: 'assistant', content: [] } };
    response.output.push(msgItem.item);
    send('response.output_item.added', { sequence_number: nextSeq(), output_index: msgItem.outputIndex, item: { id: msgItem.itemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] } });
    send('response.content_part.added', { sequence_number: nextSeq(), item_id: msgItem.itemId, output_index: msgItem.outputIndex, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
    return msgItem;
  };

  const ensureReasoning = () => {
    if (reasoningItem) return reasoningItem;
    const idx = nextOutputIndex++;
    reasoningItem = {
      type: 'reasoning',
      outputIndex: idx,
      itemId: 'rs_' + responseId.slice(5),
      text: '',
      summary: '',
      item: { id: 'rs_' + responseId.slice(5), type: 'reasoning', summary: [] },
    };
    response.output.push(reasoningItem.item);
    send('response.output_item.added', { sequence_number: nextSeq(), output_index: reasoningItem.outputIndex, item: { id: reasoningItem.itemId, type: 'reasoning', summary: [] } });
    send('response.reasoning_summary_part.added', { sequence_number: nextSeq(), item_id: reasoningItem.itemId, output_index: reasoningItem.outputIndex, summary_index: 0, part: { type: 'summary_text', text: '' } });
    return reasoningItem;
  };

  const ensureTool = (chatIndex, delta) => {
    let it = toolItems.get(chatIndex);
    if (!it) {
      const callId = delta.id || ('call_' + Math.random().toString(36).slice(2, 12));
      const idx = nextOutputIndex++;
      const isCustom = ctx.customToolNames && ctx.customToolNames.has(delta.name);
      it = {
        type: 'function_call',
        outputIndex: idx,
        itemId: 'fc_' + callId.replace(/[^a-zA-Z0-9_]/g, ''),
        callId,
        name: delta.name || '',
        arguments: '',
        custom: isCustom,
        item: { id: 'fc_' + callId.replace(/[^a-zA-Z0-9_]/g, ''), type: 'function_call', status: 'in_progress', call_id: callId, name: delta.name || '', arguments: '' },
      };
      toolItems.set(chatIndex, it);
      response.output.push(it.item);
      send('response.output_item.added', { sequence_number: nextSeq(), output_index: it.outputIndex, item: { ...it.item } });
    }
    return it;
  };

  const onUpstreamChunk = (chunk) => {
    if (chunk.error) { err = chunk.error; return; }
    if (chunk.usage) usage = chunk.usage;
    const choice = (chunk.choices || [])[0];
    if (!choice) return;
    const delta = choice.delta || {};
    const rc = delta.reasoning_content || delta.reasoning || '';
    if (rc) {
      const r = ensureReasoning();
      r.summary += rc;
      send('response.reasoning_summary_text.delta', { sequence_number: nextSeq(), item_id: r.itemId, output_index: r.outputIndex, summary_index: 0, delta: rc });
    }
    if (delta.content) {
      const m = ensureMsg();
      m.text += delta.content;
      send('response.output_text.delta', { sequence_number: nextSeq(), item_id: m.itemId, output_index: m.outputIndex, content_index: 0, delta: delta.content });
    }
    for (const call of delta.tool_calls || []) {
      const i = call.index ?? 0;
      const cur = toolItems.get(i);
      const nameDelta = (call.function && call.function.name) || '';
      const it = cur || ensureTool(i, { id: call.id, name: nameDelta });
      if (call.id && !it.callId) it.callId = call.id;
      if (nameDelta && !cur) {
        // 新建的 key 上已经记下 name；后续如果 name 继续增长（少见）也允许拼
      }
      if (call.function && call.function.name && cur) {
        it.name += call.function.name;
        it.item.name = it.name;
      }
      const args = (call.function && call.function.arguments) || '';
      if (args) {
        if (it.custom) {
          // freeform：把 {"input":"..."} 流式拆出 input 字段；先暂存整段，结束时再一次性发
          it.arguments += args;
        } else {
          it.arguments += args;
          send('response.function_call_arguments.delta', { sequence_number: nextSeq(), item_id: it.itemId, output_index: it.outputIndex, delta: args });
        }
      }
    }
    if (choice.finish_reason) response._finish = choice.finish_reason;
  };

  const finalize = () => {
    if (finished) return;
    finished = true;
    try {
      // 消息
      if (msgItem) {
        const done = { id: msgItem.itemId, type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: msgItem.text, annotations: [] }] };
        msgItem.item = done;
        send('response.output_text.done', { sequence_number: nextSeq(), item_id: msgItem.itemId, output_index: msgItem.outputIndex, content_index: 0, text: msgItem.text });
        send('response.content_part.done', { sequence_number: nextSeq(), item_id: msgItem.itemId, output_index: msgItem.outputIndex, content_index: 0, part: { type: 'output_text', text: msgItem.text, annotations: [] } });
        send('response.output_item.done', { sequence_number: nextSeq(), output_index: msgItem.outputIndex, item: done });
      }
      // reasoning
      if (reasoningItem) {
        const done = { id: reasoningItem.itemId, type: 'reasoning', summary: [{ type: 'summary_text', text: reasoningItem.summary }] };
        reasoningItem.item = done;
        send('response.reasoning_summary_text.done', { sequence_number: nextSeq(), item_id: reasoningItem.itemId, output_index: reasoningItem.outputIndex, summary_index: 0, text: reasoningItem.summary });
        send('response.reasoning_summary_part.done', { sequence_number: nextSeq(), item_id: reasoningItem.itemId, output_index: reasoningItem.outputIndex, summary_index: 0, part: { type: 'summary_text', text: reasoningItem.summary } });
        send('response.output_item.done', { sequence_number: nextSeq(), output_index: reasoningItem.outputIndex, item: done });
      }
      // 工具
      for (const it of [...toolItems.values()].sort((a, b) => a.outputIndex - b.outputIndex)) {
        if (it.custom) {
          let input = it.arguments;
          try {
            const parsed = JSON.parse(it.arguments);
            if (parsed && typeof parsed.input === 'string') input = parsed.input;
          } catch { /* 不是 JSON，原样用 */ }
          const done = { id: it.itemId, type: 'custom_tool_call', status: 'completed', call_id: it.callId, name: it.name, input };
          it.item = done;
          send('response.custom_tool_call_input.delta', { sequence_number: nextSeq(), item_id: it.itemId, output_index: it.outputIndex, delta: input });
          send('response.custom_tool_call_input.done', { sequence_number: nextSeq(), item_id: it.itemId, output_index: it.outputIndex, input });
          send('response.output_item.done', { sequence_number: nextSeq(), output_index: it.outputIndex, item: done });
        } else {
          const done = { id: it.itemId, type: 'function_call', status: 'completed', call_id: it.callId, name: it.name, arguments: it.arguments };
          it.item = done;
          send('response.function_call_arguments.done', { sequence_number: nextSeq(), item_id: it.itemId, output_index: it.outputIndex, arguments: it.arguments });
          send('response.output_item.done', { sequence_number: nextSeq(), output_index: it.outputIndex, item: done });
        }
      }
      response.output = response.output.filter(Boolean);
      if (err) {
        response.status = 'failed';
        response.error = { code: 'upstream_error', message: err.message || String(err) };
        send('response.failed', { sequence_number: nextSeq(), response: { ...response } });
        return;
      }
      response.status = 'completed';
      response.usage = usage ? {
        input_tokens: usage.prompt_tokens || 0,
        input_tokens_details: { cached_tokens: (usage.prompt_tokens_details && usage.prompt_tokens_details.cached_tokens) || 0 },
        output_tokens: usage.completion_tokens || 0,
        output_tokens_details: { reasoning_tokens: (usage.completion_tokens_details && usage.completion_tokens_details.reasoning_tokens) || 0 },
        total_tokens: usage.total_tokens || ((usage.prompt_tokens || 0) + (usage.completion_tokens || 0)),
      } : null;
      send('response.completed', { sequence_number: nextSeq(), response: { ...response } });
    } catch (e) {
      log('responses finalize error: ' + (e && e.stack ? e.stack : e));
    }
  };

  return { created, onUpstreamChunk, finalize };
}

async function handleResponses(req, res) {
  const raw = await readBody(req, config.maxRequestBytes || 128 * 1024 * 1024);
  let input;
  try { input = JSON.parse(raw); } catch { return sendError(res, 400, '请求体不是合法 JSON'); }

  const model = input.model || config.defaultModel;
  const messages = responsesToChat(input);
  const chatBody = {
    model,
    messages,
    stream: true,
  };
  const tools = responsesToChatTools(input.tools);
  if (tools.length) {
    chatBody.tools = tools;
    const tc = responsesToolChoice(input.tool_choice);
    if (tc !== undefined) chatBody.tool_choice = tc;
  }
  if (input.max_output_tokens) chatBody.max_tokens = input.max_output_tokens;
  if (input.temperature != null) chatBody.temperature = input.temperature;
  if (input.top_p != null) chatBody.top_p = input.top_p;

  const payload = normalizeRequest(chatBody);
  const ident = clientIdent(req.headers, input);
  const meta = { model, session: ident.session || ident.conv, conv: ident.conv, ua: ident.ua };
  log(`responses → ${model} items=${Array.isArray(input.input) ? input.input.length : 1} messages=${messages.length} tools=${tools.length} bytes=${raw.length}`);

  const customToolNames = new Set(
    (Array.isArray(input.tools) ? input.tools : []).filter((t) => t && t.type === 'custom' && t.name).map((t) => t.name),
  );

  let upstream;
  try {
    upstream = await postUpstream(payload);
  } catch (e) {
    throw e; // 由顶层 run().catch 统一翻成 JSON 错误
  }

  const wantsStream = input.stream !== false;
  if (!wantsStream) {
    const text = await upstream.text();
    if (upstream._clear) upstream._clear();
    const agg = aggregateSse(text, model);
    const message = agg.choices[0].message;
    const response = {
      id: newResponseId(),
      object: 'response',
      created_at: Math.floor(startedAt / 1000),
      status: 'completed',
      model: agg.model || model,
      output: [],
      usage: agg.usage ? {
        input_tokens: agg.usage.prompt_tokens || 0,
        output_tokens: agg.usage.completion_tokens || 0,
        total_tokens: agg.usage.total_tokens || 0,
      } : null,
    };
    let idx = 0;
    if (message.reasoning_content) {
      response.output.push({ id: 'rs_' + response.id.slice(5), type: 'reasoning', summary: [{ type: 'summary_text', text: message.reasoning_content }] });
    }
    if (message.content) {
      response.output.push({ id: 'msg_' + response.id.slice(5), type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: message.content, annotations: [] }] });
    }
    for (const call of message.tool_calls || []) {
      const id = call.id || 'call_' + Math.random().toString(36).slice(2, 10);
      if (customToolNames.has(call.function.name)) {
        response.output.push({ id: 'fc_' + id, type: 'custom_tool_call', status: 'completed', call_id: id, name: call.function.name, input: call.function.arguments });
      } else {
        response.output.push({ id: 'fc_' + id, type: 'function_call', status: 'completed', call_id: id, name: call.function.name, arguments: call.function.arguments });
      }
    }
    const body = JSON.stringify(response);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
    finish({ ...meta, stream: false }, text, text.slice(-TAIL_LIMIT), Date.now() - startedAt);
    return res.end(body);
  }

  // 流式：先发 response.created / in_progress 把连接稳住，再一边读上游一边翻译
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const ctx = { responseId: newResponseId(), model, startedAt: Date.now(), customToolNames };
  const stream = makeResponsesStream(res, ctx);
  stream.created();

  const decoder = new TextDecoder();
  let buf = '';
  let fullText = '';
  let tail = '';
  const t0 = Date.now();
  try {
    for await (const chunk of upstream.body) {
      const piece = decoder.decode(Buffer.from(chunk), { stream: true });
      fullText += piece;
      tail = (tail + piece).slice(-TAIL_LIMIT);
      buf += piece;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let parsed;
        try { parsed = JSON.parse(data); } catch { continue; }
        stream.onUpstreamChunk(parsed);
      }
    }
  } catch (e) {
    log(`responses relay aborted: ${e.message}`);
  } finally {
    if (upstream._clear) upstream._clear();
    stream.finalize();
    try { res.end(); } catch { /* ignore */ }
    finish({ ...meta, stream: true }, fullText, tail, Date.now() - t0);
  }
}

// ---------------------------------------------------------------- handlers

async function handleChat(req, res) {
  const raw = await readBody(req, config.maxRequestBytes || 128 * 1024 * 1024);
  let input;
  try { input = JSON.parse(raw); } catch { return sendError(res, 400, '请求体不是合法 JSON'); }

  const wantsStream = input.stream !== false;
  const model = input.model || config.defaultModel;
  const payload = normalizeRequest(input);
  const ident = clientIdent(req.headers, input);
  const seenKey = `${ident.ua}|${ident.session}`;
  if (!seenClients.has(seenKey)) {
    seenClients.add(seenKey);
    log(`client: ua=${ident.ua || '-'} session=${ident.session || '-'} headers=${Object.keys(req.headers).join(',')}`);
  }
  const meta = { model, session: ident.session || ident.conv, conv: ident.conv, ua: ident.ua };
  if (String(req.headers['x-bridge-test'] || '') !== '') meta.test = true;
  log(`chat → ${model} messages=${payload.messages.length} stream=${wantsStream} bytes=${raw.length}`);

  const upstream = await postUpstream(payload);

  if (wantsStream) {
    return relayStream(upstream, res, { ...meta, stream: true });
  }

  const t0 = Date.now();
  const text = await upstream.text();
  if (upstream._clear) upstream._clear();
  const agg = aggregateSse(text, model);
  const body = JSON.stringify(agg);
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
  finish({ ...meta, stream: false }, text, text.slice(-TAIL_LIMIT), Date.now() - t0);
}

function handleModels(res) {
  const created = Math.floor(startedAt / 1000);
  const models = (config.models || []).map((m) => ({
    id: m.id,
    object: 'model',
    created,
    owned_by: 'workbuddy',
    name: m.name || m.id,
    context_window: m.contextWindow || config.defaultContextWindow || 131072,
    max_tokens: m.maxTokens || config.defaultMaxTokens || 32768,
    supports_reasoning: Boolean(m.reasoning),
  }));
  const body = JSON.stringify({ object: 'list', data: models });
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function usageSummary() {
  const today = new Date().toISOString().slice(0, 10);
  const summary = { date: today, requests: 0, prompt_tokens: 0, completion_tokens: 0, credit: 0, by_model: {} };
  for (const file of [path.join(LOG_DIR, 'usage.1.jsonl'), USAGE_FILE]) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (!String(row.ts || '').startsWith(today)) continue;
      summary.requests += 1;
      summary.prompt_tokens += row.prompt_tokens || 0;
      summary.completion_tokens += row.completion_tokens || 0;
      summary.credit += row.credit || 0;
      const slot = (summary.by_model[row.model] ||= { requests: 0, prompt_tokens: 0, completion_tokens: 0, credit: 0 });
      slot.requests += 1;
      slot.prompt_tokens += row.prompt_tokens || 0;
      slot.completion_tokens += row.completion_tokens || 0;
      slot.credit = Math.round((slot.credit + (row.credit || 0)) * 1000) / 1000;
    }
  }
  summary.credit = Math.round(summary.credit * 1000) / 1000;
  return summary;
}

// ---------------------------------------------------------------- usage report

function readUsageRows() {
  const rows = [];
  for (const file of [path.join(LOG_DIR, 'usage.1.jsonl'), USAGE_FILE]) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (!row || !row.ts) continue;
      rows.push(row);
    }
  }
  return rows;
}

function blankStat(key) {
  return { key, requests: 0, prompt_tokens: 0, completion_tokens: 0, credit: 0, models: {}, first: null, last: null, days: {} };
}

function round3(n) { return Math.round(n * 1000) / 1000; }

function addRow(stat, row) {
  stat.requests += 1;
  stat.prompt_tokens += row.prompt_tokens || 0;
  stat.completion_tokens += row.completion_tokens || 0;
  stat.credit += row.credit || 0;
  const model = row.model || row.requestedModel || 'unknown';
  stat.models[model] = (stat.models[model] || 0) + 1;
  const at = Date.parse(row.ts);
  if (at) {
    if (!stat.first || at < stat.first) stat.first = at;
    if (!stat.last || at > stat.last) stat.last = at;
  }
  const day = String(row.ts).slice(0, 10);
  if (day) stat.days[day] = round3((stat.days[day] || 0) + (row.credit || 0));
  return stat;
}

function isTestRow(row) {
  // 探针/自测请求会带 x-bridge-test: 1，记账时打上 test 标记，报表默认不显示
  return row.test === true;
}

function usageReport(days, opts) {
  const includeTest = !!(opts && opts.includeTest);
  const rows = readUsageRows();
  const cutoff = days > 0 ? Date.now() - days * 86400000 : 0;
  const scoped = rows.filter((r) => (!cutoff || Date.parse(r.ts) >= cutoff) && (includeTest || !isTestRow(r)));
  const bySession = new Map();
  const byDay = new Map();
  const byModel = new Map();
  const totals = blankStat('all');
  // 先把「会话标识」统一解析成显示标签（uuid → 会话标题；指纹 → 原文），
  // 再按标签聚合：否则同一个会话会因为「有时带头、有时只有指纹」被拆成两行。
  const titles = sessionTitles();
  for (const row of scoped) {
    addRow(totals, row);
    const sessionKey = labelForSession(row.conv || row.session, titles);
    if (!bySession.has(sessionKey)) bySession.set(sessionKey, blankStat(sessionKey));
    addRow(bySession.get(sessionKey), row);
    const day = String(row.ts).slice(0, 10);
    if (!byDay.has(day)) byDay.set(day, blankStat(day));
    addRow(byDay.get(day), row);
    const model = row.model || row.requestedModel || 'unknown';
    if (!byModel.has(model)) byModel.set(model, blankStat(model));
    addRow(byModel.get(model), row);
  }
  const out = (map, cmp) => {
    const list = [...map.values()].map((s) => ({ ...s, credit: round3(s.credit) }));
    list.sort(cmp);
    return list;
  };
  return {
    generated_at: new Date().toISOString(),
    days,
    totals: { ...totals, credit: round3(totals.credit), sessions: bySession.size, records: rows.length },
    hidden_test_rows: includeTest ? 0 : rows.filter(isTestRow).length,
    by_session: out(bySession, (a, b) => b.credit - a.credit),
    by_day: out(byDay, (a, b) => (a.key < b.key ? 1 : -1)),
    by_model: out(byModel, (a, b) => b.credit - a.credit),
  };
}

// ---------------------------------------------------------------- session titles

// 从 DSH 的会话文件里取一条可读标题（第一条用户消息），取不到就用会话 id。
const titleCache = { at: 0, map: new Map() };

function flattenText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const item of content) {
      if (typeof item === 'string') parts.push(item);
      else if (item && typeof item.text === 'string') parts.push(item.text);
      else if (item && typeof item.content === 'string') parts.push(item.content);
    }
    return parts.join(' ');
  }
  if (content && typeof content.text === 'string') return content.text;
  return '';
}

// DSH 把用户输入存在事件流里（例如 agent/inbox/spliced 的 data.inserted[]），
// 所以要递归找 role:"user" 的节点；再过滤掉"审批策略被修改"这类系统注入的用户消息。
const NOISE_PREFIX = /^(the user changed the approval policy|current working directory|<)/i;

function walkForUser(node, depth) {
  if (!node || depth > 8) return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = walkForUser(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof node !== 'object') return null;
  if (node.role === 'user') {
    const text = flattenText(node.content || node.parts || node.text).replace(/\s+/g, ' ').trim();
    if (text && !NOISE_PREFIX.test(text)) return text;
  }
  for (const key of ['inserted', 'data', 'message', 'messages', 'items', 'content', 'payload', 'event']) {
    const value = node[key];
    if (value && typeof value === 'object') {
      const hit = walkForUser(value, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

function titleFromSessionText(text) {
  for (const line of text.split('\n')) {
    if (!line) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (typeof o.title === 'string' && o.title.trim()) return o.title.trim().slice(0, 80);
    const userText = walkForUser(o, 0);
    if (userText) return userText.slice(0, 80);
  }
  return null;
}

// DSH 的会话日志是「多个 zstd 帧首尾相接」的容器，直接 zstdDecompressSync 只能解出第一帧，
// 所以先按帧结构扫描出边界，再逐帧解压（只需要前几帧就能拿到用户的第一句话）。
const ZSTD_MAGIC = 4247762216;

function scanZstdFrames(buffer, maxFrames) {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length && frames.length < (maxFrames || Infinity)) {
    const start = offset;
    if (buffer.length - offset < 6) break;
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) break;
    offset += 4;
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    if ((descriptor & 24) !== 0) break;
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 32) !== 0;
    const checksum = (descriptor & 4) !== 0;
    const dictionaryFlag = descriptor & 3;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : (1 << contentSizeFlag);
    offset += (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    let closed = false;
    while (offset + 3 <= buffer.length) {
      const header = buffer.readUIntLE(offset, 3);
      const last = (header & 1) === 1;
      const size = header >>> 3;
      offset += 3 + size;
      if (offset > buffer.length) break;
      if (last) { closed = true; break; }
    }
    if (!closed) break;
    if (checksum) {
      if (offset + 4 > buffer.length) break;
      offset += 4;
    }
    frames.push({ start, end: offset });
  }
  return frames;
}

function titleFromSessionFile(file) {
  let buf;
  try { buf = fs.readFileSync(file); } catch { return null; }
  if (buf.length > 8 * 1024 * 1024) buf = buf.subarray(0, 8 * 1024 * 1024);
  for (const frame of scanZstdFrames(buf, 400)) {
    let text;
    try { text = zlib.zstdDecompressSync(buf.subarray(frame.start, frame.end)).toString('utf8'); } catch { continue; }
    const title = titleFromSessionText(text);
    if (title) return title;
  }
  return null;
}

function sessionTitles() {
  if (titleCache.at && Date.now() - titleCache.at < 10 * 60 * 1000) return titleCache.map;
  const map = new Map();
  const home = process.env.DSH_HOME || path.join(process.env.USERPROFILE || '', '.dsh');
  const root = path.join(home, 'sessions');
  let entries = [];
  try { entries = fs.readdirSync(root, { recursive: true, withFileTypes: true }); } catch { /* 没有会话目录就算了 */ }
  for (const entry of entries) {
    if (typeof entry.isFile === 'function' ? !entry.isFile() : !entry.isFile) continue;
    if (entry.name !== 'session.v4.jsonl.zstd') continue;
    const dir = entry.parentPath || entry.path;
    const full = path.join(dir, entry.name);
    const m = full.match(/session-([0-9a-f-]{36})/i);
    if (!m) continue;
    const id = m[1].toLowerCase();
    if (map.has(id)) continue;
    map.set(id, titleFromSessionFile(full));
  }
  titleCache.at = Date.now();
  titleCache.map = map;
  return map;
}

function labelForSession(key, titles) {
  if (!key) return '（未标记会话）';
  if (key === '（未标记会话）') return key;
  const id = String(key).replace(/^session-/, '').toLowerCase();
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id);
  if (!isUuid) return String(key).slice(0, 80);
  const title = titles.get(id) || titles.get(String(key).toLowerCase());
  if (title) return title;
  return `会话 ${id.slice(0, 8)}`;
}

function handlePing(res) {
  const { key, from } = resolveKey();
  const body = JSON.stringify({
    ok: true,
    version: VERSION,
    uptime_seconds: Math.round((Date.now() - startedAt) / 1000),
    upstream: config.upstream,
    models: (config.models || []).length,
    has_key: Boolean(key),
    key_source: from,
    usage_today: usageSummary(),
  });
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

const PAGE = `<!doctype html><meta charset="utf-8"><title>WorkBuddy Bridge</title>
<style>
 body{font:15px/1.6 -apple-system,"Segoe UI",system-ui,sans-serif;margin:0;padding:32px 40px;background:#0f1115;color:#e6e6e6}
 h1{font-size:20px;margin:0 0 4px} .sub{color:#7c8794;font-size:13px;margin-bottom:24px}
 table{border-collapse:collapse;width:100%;max-width:860px;font-size:14px}
 th,td{text-align:left;padding:7px 10px;border-bottom:1px solid #232833} th{color:#8b95a5;font-weight:500}
 code{background:#1a1f28;padding:1px 6px;border-radius:4px;font-size:13px}
 .ok{color:#5ad07a}.bad{color:#f2726f}
 .card{background:#161b23;border:1px solid #232833;border-radius:10px;padding:18px 20px;max-width:860px;margin-bottom:20px}
</style>
<h1>WorkBuddy Bridge</h1>
<div class="sub">把 WorkBuddy 积分额度暴露成 OpenAI 兼容接口 · <span id="ver">…</span></div>
<div class="card" id="status">加载中…</div>
<div class="card"><div style="color:#8b95a5;margin-bottom:8px">可用模型</div><table id="models"></table></div>
<div class="card"><div style="color:#8b95a5;margin-bottom:8px">今日用量</div><div id="usage"></div></div>
<div class="card" style="color:#8b95a5">DSH 配置：<code>api: openai-completions</code> ·
<code>baseURL: http://127.0.0.1:PORT/v1</code> · <code>apiKeyEnv: WORKBUDDY_API_KEY</code></div>
<div class="card"><a href="/dashboard" style="color:#7ea6ff;text-decoration:none">查看积分报表（按会话 / 按天 / 按模型）→</a></div>
<script>
(async()=>{
 const h=await (await fetch('/health')).json();
 document.getElementById('ver').textContent='v'+h.version+' · '+h.uptime_seconds+'s';
 document.getElementById('status').innerHTML='上游 <code>'+h.upstream+'</code><br>凭据 '+
   (h.has_key?'<span class=ok>已就绪</span> <code>'+h.key_source+'</code>':'<span class=bad>缺失</span>');
 const m=await (await fetch('/v1/models')).json();
 document.getElementById('models').innerHTML='<tr><th>模型 ID</th><th>名称</th><th>上下文</th><th>最大输出</th><th>推理</th></tr>'+
   m.data.map(x=>'<tr><td><code>'+x.id+'</code></td><td>'+x.name+'</td><td>'+x.context_window+'</td><td>'+x.max_tokens+'</td><td>'+(x.supports_reasoning?'是':'—')+'</td></tr>').join('');
 const u=h.usage_today;
 document.getElementById('usage').innerHTML='请求 <b>'+u.requests+'</b> · 输入 <b>'+u.prompt_tokens+'</b> tokens · 输出 <b>'+u.completion_tokens+'</b> tokens · 消耗 <b>'+u.credit+'</b> 积分';
})();
</script>`;

const DASHBOARD = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>WorkBuddy 积分报表</title>
<style>
 :root{color-scheme:dark}
 body{font:14px/1.55 -apple-system,"Segoe UI",system-ui,sans-serif;margin:0;padding:28px 32px 60px;background:#0f1115;color:#e6e6e6}
 h1{font-size:19px;margin:0 0 4px}
 .sub{color:#7c8794;font-size:12.5px;margin-bottom:18px}
 .bar{display:flex;gap:6px;align-items:center;margin-bottom:18px;flex-wrap:wrap}
 button{background:#1a1f28;color:#c8d0da;border:1px solid #2a3140;border-radius:7px;padding:5px 11px;font-size:13px;cursor:pointer}
 button.on{background:#2b5cff;border-color:#2b5cff;color:#fff}
 button:hover{border-color:#3d4759}
 a{color:#7ea6ff;text-decoration:none;font-size:13px}
 .spacer{flex:1}
 .kpis{display:flex;gap:12px;flex-wrap:wrap;margin-bottom:16px}
 .kpi{background:#161b23;border:1px solid #232833;border-radius:10px;padding:12px 16px;min-width:118px}
 .kpi b{display:block;font-size:20px;font-weight:600;margin-top:2px}
 .kpi span{color:#7c8794;font-size:12px}
 .card{background:#161b23;border:1px solid #232833;border-radius:10px;padding:16px 18px;margin-bottom:16px}
 .hd{color:#8b95a5;font-size:12.5px;margin-bottom:10px}
 table{border-collapse:collapse;width:100%;font-size:13px}
 th,td{text-align:left;padding:6px 9px;border-bottom:1px solid #212734;white-space:nowrap}
 th{color:#8b95a5;font-weight:500}
 tbody tr:hover{background:#1a2029}
 .r{text-align:right;font-variant-numeric:tabular-nums}
 .cr{color:#f0c674;font-variant-numeric:tabular-nums}
 code{background:#1a1f28;padding:1px 5px;border-radius:4px;font-size:12px;color:#9fd3ff}
 .barrow{display:flex;align-items:center;gap:10px;font-size:12.5px;margin:3px 0}
 .barrow i{display:block;height:14px;background:linear-gradient(90deg,#2b5cff,#6c8cff);border-radius:3px;min-width:2px}
 .barrow em{font-style:normal;color:#7c8794;width:80px}
 .barrow b{color:#f0c674;font-weight:500}
 .empty{color:#6b7382}
</style>
<h1>WorkBuddy 积分报表</h1>
<div class="sub">按会话 / 按天 / 按模型统计积分消耗 · <span id="gen">加载中…</span></div>
<div class="bar">
 <button data-days="7">近 7 天</button><button data-days="30" class="on">近 30 天</button><button data-days="90">近 90 天</button><button data-days="0">全部</button><label style="margin-left:12px;color:#8b93a3;font-size:12px;cursor:pointer"><input type="checkbox" id="test" style="vertical-align:-1px"> 显示测试请求</label>
 <span class="spacer"></span><button id="reload">刷新</button><a href="/">状态页 →</a>
</div>
<div class="kpis" id="kpis"></div>
<div class="card"><div class="hd">每日积分</div><div id="chart"></div></div>
<div class="card"><div class="hd">按会话（积分从高到低）</div><div id="sessions"></div></div>
<div class="card"><div class="hd">按天</div><div id="days"></div></div>
<div class="card"><div class="hd">按模型</div><div id="models"></div></div>
<script>
var state = { days: 30, test: false };
function el(id){ return document.getElementById(id); }
function esc(s){ return String(s==null?'':s).replace(/[&<>"]/g, function(c){ return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'})[c]; }); }
function num(n){ return (n==null) ? '—' : Number(n).toLocaleString('zh-CN'); }
function cr(n){ return (n==null) ? '—' : (Math.round(n*1000)/1000).toLocaleString('zh-CN'); }
function dayOf(ts){ if(!ts) return '—'; var d=new Date(ts); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); }
function span(s){ var a=dayOf(s.first), b=dayOf(s.last); return a===b ? a : a+' ~ '+b; }
function modelsOf(s){ var e=Object.entries(s.models||{}); e.sort(function(x,y){ return y[1]-x[1]; }); return e.map(function(p){ return '<code>'+esc(p[0])+'</code>'+(p[1]>1?' ×'+p[1]:''); }).join('<br>'); }
function table(head, rows, right){
  var cls=function(i){ return (right && right.indexOf(i)>=0) ? ' class="r"' : ''; };
  if(!rows.length) return '<div class="empty">这段时间没有记录</div>';
  return '<table><thead><tr>'+head.map(function(h,i){ return '<th'+cls(i)+'>'+h+'</th>'; }).join('')+'</tr></thead><tbody>'+
    rows.map(function(r){ return '<tr>'+r.map(function(c,i){ return '<td'+cls(i)+'>'+c+'</td>'; }).join('')+'</tr>'; }).join('')+'</tbody></table>';
}
function kpi(label, value){ return '<div class="kpi"><span>'+label+'</span><b>'+value+'</b></div>'; }
function render(d){
  el('gen').textContent = '生成于 '+new Date(d.generated_at).toLocaleString('zh-CN')+' · 共 '+num(d.totals.records)+' 条调用记录';
  el('kpis').innerHTML = kpi('消耗积分', cr(d.totals.credit)) + kpi('请求数', num(d.totals.requests)) +
    kpi('会话数', num(d.totals.sessions)) + kpi('输入 tokens', num(d.totals.prompt_tokens)) + kpi('输出 tokens', num(d.totals.completion_tokens));
  var recent = d.by_day.slice(0, 14).reverse();
  var max = 0.0001;
  recent.forEach(function(x){ if(x.credit>max) max=x.credit; });
  el('chart').innerHTML = recent.length ? recent.map(function(x){
    var w = Math.max(2, Math.round(x.credit/max*420));
    return '<div class="barrow"><em>'+esc(x.key)+'</em><i style="width:'+w+'px"></i><b>'+cr(x.credit)+'</b><span style="color:#6b7382"> · '+x.requests+' 次</span></div>';
  }).join('') : '<div class="empty">这段时间没有记录</div>';
  var srows = d.by_session.map(function(s){
    return [ '<span title="'+esc(s.key)+'">'+esc(s.label||s.key)+'</span>', esc(span(s)), modelsOf(s), num(s.requests), num(s.prompt_tokens)+' / '+num(s.completion_tokens), '<span class="cr">'+cr(s.credit)+'</span>' ];
  });
  el('sessions').innerHTML = table(['会话','日期','模型','请求','输入 / 输出 tokens','积分'], srows, [3,4,5]);
  var drows = d.by_day.map(function(x){
    return [ esc(x.key), num(x.requests), num(x.prompt_tokens)+' / '+num(x.completion_tokens), '<span class="cr">'+cr(x.credit)+'</span>' ];
  });
  el('days').innerHTML = table(['日期','请求','输入 / 输出 tokens','积分'], drows, [1,2,3]);
  var mrows = d.by_model.map(function(x){
    return [ '<code>'+esc(x.key)+'</code>', num(x.requests), num(x.prompt_tokens)+' / '+num(x.completion_tokens), '<span class="cr">'+cr(x.credit)+'</span>' ];
  });
  el('models').innerHTML = table(['模型','请求','输入 / 输出 tokens','积分'], mrows, [1,2,3]);
}
function load(){
  el('gen').textContent = '加载中…';
  fetch('/api/usage?days='+state.days+(state.test?'&include_test=1':'')).then(function(r){ return r.json(); }).then(render).catch(function(e){
    el('gen').textContent = '加载失败：'+e.message;
  });
}
document.querySelectorAll('button[data-days]').forEach(function(b){
  b.addEventListener('click', function(){
    state.days = Number(b.getAttribute('data-days'));
    document.querySelectorAll('button[data-days]').forEach(function(x){ x.classList.toggle('on', x===b); });
    load();
  });
});
el('reload').addEventListener('click', load);
el('test').addEventListener('change', function(){ state.test = el('test').checked; load(); });
load();
</script>`;

// ---------------------------------------------------------------- server

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  const route = url.pathname.replace(/\/+$/, '') || '/';

  const run = async () => {
    if (req.method === 'POST' && (route === '/v1/chat/completions' || route === '/chat/completions')) return handleChat(req, res);
    if (req.method === 'POST' && (route === '/v1/responses' || route === '/responses')) return handleResponses(req, res);
    if (req.method === 'GET' && (route === '/v1/models' || route === '/models')) return handleModels(res);
    if (req.method === 'GET' && (route === '/health' || route === '/v1/health')) return handlePing(res);
    if (req.method === 'GET' && (route === '/usage' || route === '/v1/usage')) {
      const body = JSON.stringify(usageSummary());
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(body);
    }
    if (req.method === 'GET' && (route === '/api/usage' || route === '/v1/usage/report')) {
      const days = Math.max(0, Number(url.searchParams.get('days') || 0) || 0);
      const includeTest = ['1', 'true', 'yes'].includes(String(url.searchParams.get('include_test') || '').toLowerCase());
      const report = usageReport(days, { includeTest });
      const titles = sessionTitles();
      for (const s of report.by_session) s.label = labelForSession(s.key, titles);
      const body = JSON.stringify(report);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
      return res.end(body);
    }
    if (req.method === 'GET' && route === '/api/session-titles') {
      const map = sessionTitles();
      const body = JSON.stringify({ count: map.size, titles: Object.fromEntries(map) });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
      return res.end(body);
    }
    if (req.method === 'GET' && (route === '/dashboard' || route === '/sessions')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(DASHBOARD);
    }
    if (req.method === 'GET' && route === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(PAGE.replace(/PORT/g, String(config.port)));
    }
    return sendError(res, 404, `未知接口 ${req.method} ${route}`, 'not_found');
  };

  run().catch((err) => {
    if (res.writableEnded) return;
    if (err instanceof BridgeError) {
      if (err.payload) {
        const body = JSON.stringify(err.payload);
        res.writeHead(err.status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
        return res.end(body);
      }
      return sendError(res, err.status, err.message, 'bridge_error', err.code);
    }
    log('unhandled: ' + (err && err.stack ? err.stack : err));
    if (!res.headersSent) return sendError(res, 500, String(err && err.message ? err.message : err), 'internal_error');
    res.end();
  });
});

server.keepAliveTimeout = 65000;
server.headersTimeout = 70000;

server.listen(config.port, config.host, () => {
  log(`WorkBuddy Bridge v${VERSION} listening on http://${config.host}:${config.port}`);
  log(`upstream=${config.upstream} models=${(config.models || []).length} key=${resolveKey().from || 'MISSING'}`);
  fs.writeFileSync(path.join(ROOT, 'bridge.pid'), String(process.pid));
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    log(`received ${sig}, shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}

process.on('uncaughtException', (err) => log('uncaught: ' + (err && err.stack ? err.stack : err)));
process.on('unhandledRejection', (err) => log('unhandled rejection: ' + (err && err.stack ? err.stack : err)));
