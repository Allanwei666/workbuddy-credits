// dsh-guard —— DSH 发请求前的桥自愈钩子
//
// 为什么需要它：桥有 supervisor.js 负责拉起 bridge.js，但如果「所有 node 进程」
// 都被杀掉（任务管理器一键结束、某次崩溃把它俩一起带走），就没人再把它们拉起来，
// 用户会看到红色横幅 / 连接失败。这个钩子挂在 DSH 的 llm-pi-ai 插件上：
// DSH 每发一次模型请求，它都会顺手确认桥在跑，不在就在后台拉起来。
// 结果——用户不需要知道「桥」这回事，打开 DSH 就能用。
//
// 关键约束（来自 pi-ai 源码 dsh-llm-pi-ai/src/index.ts:242）：
//   prepareHeaders: (request, headers) => ctx.waterfall('llm-pi-ai/request-headers', request, headers, () => headers)
// 该事件是 @mode waterfall，监听者**必须同步执行并调用 next()**，抛错会让本次
// 调用直接以 REQUEST_HEADERS 失败。所以这里绝不 await、绝不抛错：
// 只读缓存里的端口状态，必要时 fire-and-forget 拉起 supervisor。
// 桥若只是刚被拉起（还没开始监听），本次请求会照常失败，DSH/pi-ai 的
// retryPolicy 会自动重试，第二次就通了——这也是我们不去阻塞请求的原因。
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const BRIDGE_DIR = process.env.WORKBUDDY_BRIDGE_DIR || __dirname;
const PORT = Number(process.env.WORKBUDDY_BRIDGE_PORT || 17871);
const LOG = path.join(BRIDGE_DIR, 'logs', 'guard.log');
const COOLDOWN_MS = 15000; // 拉起失败后至少隔这么久再试，避免疯狂 spawn

// 钩子里不能 await，所以端口状态用「后台探活 + 缓存」：
//   - 进程启动时探一次，之后每 30s 探一次（unref，不持有事件循环）；
//   - 每次发请求只读缓存（O(1)），缓存超过 3s 未刷新就当「可能在跑」，
//     由后台探测去纠正——绝不因为缓存过期就误拉一个 supervisor。
let lastAttempt = 0;

function log(msg) {
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(
      LOG,
      `[${new Date().toISOString().replace('T', ' ').slice(0, 19)}] ${msg}\n`,
    );
  } catch (_) {}
}

const cache = { state: null, at: 0 };

function probeAsync(timeoutMs = 700) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port: PORT });
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      cache.state = ok;
      cache.at = Date.now();
      try { sock.destroy(); } catch (_) {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

function findNode() {
  const cands = [
    process.execPath,
    'C:\\Program Files\\nodejs\\node.exe',
    'C:\\Program Files (x86)\\nodejs\\node.exe',
  ];
  for (const c of cands) {
    try { if (c && fs.existsSync(c)) return c; } catch (_) {}
  }
  return 'node.exe';
}

/** 确保 supervisor 在跑：桥不在听就拉一个（detached，无窗口，不管它活多久）。 */
function ensureBridge() {
  try {
    if (!fs.existsSync(path.join(BRIDGE_DIR, 'supervisor.js'))) return;
    const now = Date.now();
    if (now - lastAttempt < COOLDOWN_MS) return;
    lastAttempt = now;
    const node = findNode();
    const sup = spawn(node, [path.join(BRIDGE_DIR, 'supervisor.js')], {
      cwd: BRIDGE_DIR,
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    sup.unref();
    log(`bridge port ${PORT} down -> spawned supervisor pid=${sup.pid}`);
  } catch (e) {
    try { log(`guard error: ${e && e.message}`); } catch (_) {}
  }
}

/** 真正的钩子体：必须在 waterfall 里同步返回 headers。 */
function beforeRequest() {
  try {
    // 缓存新鲜且桥在听 → 什么都不做（绝大多数情况）
    if (cache.state === true && Date.now() - cache.at < 3000) return;
    // 后台刷新缓存；不在听就顺手拉起
    probeAsync()
      .then((up) => {
        if (!up) ensureBridge();
      })
      .catch(() => {});
  } catch (_) {}
}

module.exports = {
  name: 'workbuddy-bridge-guard',
  // DSH 的 loader 可能把插件导出包成 { default: module } 或按函数形态调用，
  // 这里显式给出所有接受形态，避免「模块加载了但 apply 没被调用」的静默失效。
  Config: undefined,
  apply(outer, config, inner) {
    try {
      const ctx = outer && typeof outer.on === 'function' ? outer
        : (inner && typeof inner.on === 'function' ? inner : null);
      log(`apply called (has ctx.on=${!!ctx}, pid=${process.pid})`);
      if (!ctx) return;

      ctx.on('llm-pi-ai/request-headers', (request, headers, next) => {
        beforeRequest();
        return next(); // 必须同步返回，绝不 await
      });

      // 启动时预热一次缓存，并每 30s 后台刷一次（不阻塞任何东西）
      probeAsync().then((up) => {
        log(`guard ready (port ${PORT} ${up ? 'up' : 'down'})`);
        if (!up) ensureBridge();
      }).catch((e) => { log(`probe error: ${e && e.message}`); });
      const timer = setInterval(() => {
        probeAsync().then((up) => { if (!up) ensureBridge(); }).catch(() => {});
      }, 30000);
      if (timer.unref) timer.unref();
    } catch (e) {
      try { log(`apply error: ${e && e.message}`); } catch (_) {}
    }
  },
};
