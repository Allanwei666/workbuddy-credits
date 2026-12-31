// WorkBuddy Bridge 守护进程（无窗口）
// 职责：桥的端口不在听就把它拉起来；自己被杀掉时，由 dsh-guard 或下一次请求再拉起来。
// 由 launcher.vbs / startup.vbs 以隐藏方式启动，全程没有控制台窗口。
//
// 单实例策略（v2）：不再「抢不到锁就退出」——那样第二个实例会悄无声息死掉，
// 而它的父进程（计划任务里的 wscript）就再没人守护了。现在改为：
//   - 每个实例都写自己的 supervisors/<pid>.json 心跳；
//   - 抢到锁的成为 primary，负责判活并拉起 bridge.js；
//   - 抢不到锁的成为 standby，只写心跳；一旦 primary 心跳过期就接管。
// 这样即使替身锁端口被占（TIME_WAIT/残留），也仍然有人在看桥。
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const DIR = __dirname;
const LOG_DIR = path.join(DIR, 'logs');
const LOG = path.join(LOG_DIR, 'supervisor.log');
const PID = path.join(DIR, 'supervisor.pid');
const SUP_DIR = path.join(DIR, 'supervisors');
const PORT = 17871;
const LOCK_PORT = 17872;
const INTERVAL = 5000;
const HEARTBEAT_MS = 5000;
const STALE_MS = 20000; // 心跳超过 20s 没更新，视为 primary 已死

function ensureDir() {
  try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch (_) {}
  try { fs.mkdirSync(SUP_DIR, { recursive: true }); } catch (_) {}
}

function log(msg) {
  ensureDir();
  const line = `[${new Date().toISOString().replace('T', ' ').slice(0, 19)}] [${process.pid}] ${msg}\n`;
  try {
    if (fs.existsSync(LOG) && fs.statSync(LOG).size > 512 * 1024) {
      fs.renameSync(LOG, path.join(LOG_DIR, 'supervisor.1.log'));
    }
  } catch (_) {}
  try { fs.appendFileSync(LOG, line); } catch (_) {}
}

function isListening(port = PORT) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch (_) {}
      resolve(ok);
    };
    sock.setTimeout(1200);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

function startBridge() {
  const child = spawn(process.execPath, [path.join(DIR, 'bridge.js')], {
    cwd: DIR,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
  });
  child.unref();
  log(`bridge not listening -> started pid=${child.pid}`);
}

// ---------- 心跳 ----------
const MY_BEAT = path.join(SUP_DIR, `${process.pid}.json`);

function beat(role) {
  try {
    fs.writeFileSync(MY_BEAT, JSON.stringify({ pid: process.pid, role, ts: Date.now() }));
  } catch (_) {}
}

function readBeats() {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(SUP_DIR); } catch (_) { return out; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const p = path.join(SUP_DIR, name);
    let j = null;
    try { j = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { try { fs.unlinkSync(p); } catch (_) {} continue; }
    if (!j || typeof j.ts !== 'number') { try { fs.unlinkSync(p); } catch (_) {} continue; }
    // 清掉已经死掉或过期的同伴
    const alive = (() => {
      try { process.kill(j.pid, 0); return true; } catch (_) { return false; }
    })();
    if (!alive || Date.now() - j.ts > STALE_MS) {
      try { fs.unlinkSync(p); } catch (_) {}
      continue;
    }
    out.push(j);
  }
  return out;
}

function hasPrimary() {
  return readBeats().some((b) => b.role === 'primary' && b.pid !== process.pid);
}

// ---------- 主循环 ----------
let role = 'standby';

async function superviseLoop() {
  for (;;) {
    beat(role);
    if (role === 'primary') {
      const up = await isListening();
      if (!up) {
        // 端口没在听：可能正在启动中，稍等再判，避免重复拉起
        await new Promise((r) => setTimeout(r, 300));
        if (!(await isListening())) startBridge();
        await new Promise((r) => setTimeout(r, 6000));
        continue;
      }
    } else if (!hasPrimary()) {
      role = 'primary';
      log('took over as primary (no live primary heartbeat)');
      continue;
    }
    await new Promise((r) => setTimeout(r, INTERVAL));
  }
}

// 尝试抢锁：抢到就是 primary；抢不到（端口被占）先做 standby，
// 由心跳判定真正的 primary，超时自动接管。
function tryLock() {
  return new Promise((resolve) => {
    const lock = net.createServer();
    let settled = false;
    const done = (ok, why) => {
      if (settled) return;
      settled = true;
      if (!ok) { try { lock.close(); } catch (_) {} }
      resolve({ ok, why });
    };
    lock.once('error', (e) => done(false, e.code || e.message));
    lock.listen(LOCK_PORT, '127.0.0.1', () => {
      lock.once('error', () => {});
      done(true);
    });
  });
}

(async () => {
  ensureDir();
  try { fs.writeFileSync(PID, String(process.pid)); } catch (_) {}

  const lock = await tryLock();
  if (lock.ok) {
    role = 'primary';
    log(`supervisor up (pid ${process.pid}, primary via lock ${LOCK_PORT})`);
  } else {
    role = 'standby';
    log(`supervisor up (pid ${process.pid}, standby: lock ${LOCK_PORT} busy: ${lock.why})`);
  }

  // 若本机已有健康的 primary（例如 launcher 与 startup 同时触发），
  // 且桥已经在跑，就不要再多一个守护者：退出即可，避免职责重叠。
  // 注意：只有在「桥已经在听 + 已有 primary 心跳」双满足时才退，
  // 否则必须留下——这正是旧版静默死掉的 bug。
  if (role === 'standby' && hasPrimary() && (await isListening())) {
    log('another live primary is watching a healthy bridge -> exit this standby');
    try { fs.unlinkSync(MY_BEAT); } catch (_) {}
    process.exit(0);
  }

  process.on('SIGINT', () => { try { fs.unlinkSync(MY_BEAT); } catch (_) {} process.exit(0); });
  process.on('SIGTERM', () => { try { fs.unlinkSync(MY_BEAT); } catch (_) {} process.exit(0); });

  superviseLoop();
})();
