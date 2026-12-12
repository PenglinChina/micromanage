// 持久化：项目根定位、配置/状态读写、任务归档。
// 所有路径都在项目内（.micromanage/），跟代码一起进 git。

import fs from 'node:fs';
import os from 'node:os';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { newState, slugify } from './model.js';

export const DIR = '.micromanage';

export class MmError extends Error {
  constructor(message, code = 1) {
    super(message);
    this.name = 'MmError';
    this.code = code;
  }
}

/** 从 start 往上找 .micromanage/；找不到返回 null（不抛错，由调用方决定）。 */
export function findRoot(start = process.cwd()) {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, DIR))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function paths(root) {
  const dir = path.join(root, DIR);
  return {
    root,
    dir,
    config: path.join(dir, 'config.json'),
    state: path.join(dir, 'state.json'),
    archive: path.join(dir, 'archive'),
  };
}

export function defaultConfig() {
  return {
    version: 1,
    next_seq: 1,
    // history: [{ at, from, to, since_seq }]。生效规则见 readiness.effectivePolicy。
    policy: { history: [] },
    gate: {
      mode: 'on',
      // 没有活动任务时是否也拦。默认 false：否则没立项的任何改动都会被挡，
      // 工具会变成让人卸载的那种东西。协议层负责在真任务上先 init。
      requireTask: false,
      tools: ['write', 'edit', 'apply_patch', 'str_replace_editor', 'multiedit', 'notebookedit'],
    },
    budget: {
      // 一轮最多问几个。协议层用的软预算，判定不读它（R6 管的是配比，不是数量）。
      per_round: 8,
      // 每有一个「用户亲口答过的领域」，最多允许替他定几件事（R6）。
      max_assumptions_per_answer: 2,
      // 一个用户答案都没有时的上限。留 1 是为了信息完备的小任务不必走问答。
      max_assumptions_when_no_answer: 1,
    },
    // R7：一旦账本里出现「我替你定的」，这几个领域就必须是用户亲口答的。
    // 默认取每个任务类型都播种的两个；配成 [] 等于关闭 R7。
    required_user_domains: ['what', 'scope'],
    private: false,
  };
}

function readJson(file, label) {
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new MmError(
      `${label}不是合法 JSON：${file}\n  ${err.message}\n  修好它，或备份后删除再 mm init 重建。`,
    );
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

export function loadConfig(root) {
  const p = paths(root);
  const base = defaultConfig();
  if (!fs.existsSync(p.config)) return base;
  const cfg = readJson(p.config, '配置');
  return {
    ...base,
    ...cfg,
    policy: { history: [], ...(cfg.policy || {}) },
    gate: { ...base.gate, ...(cfg.gate || {}) },
    budget: { ...base.budget, ...(cfg.budget || {}) },
  };
}

export function saveConfig(root, cfg) {
  writeJson(paths(root).config, cfg);
}

export function loadState(root) {
  const p = paths(root);
  if (!fs.existsSync(p.state)) return null;
  const st = readJson(p.state, '状态');
  if (!st || typeof st !== 'object' || !st.task || !Array.isArray(st.terrain)) {
    throw new MmError(`状态文件结构不对：${p.state}（缺 task 或 terrain）。`);
  }
  st.unknowns ||= [];
  st.evidence ||= [];
  st.assumptions ||= [];
  st.history ||= [];
  st.approval ||= { at: null, by: null, policy: null, assumptionsShown: 0 };
  st.override ||= { at: null, reason: null, throwaway: false };
  return st;
}

export function saveState(root, state) {
  writeJson(paths(root).state, state);
}

export function ensureProject(root) {
  fs.mkdirSync(paths(root).dir, { recursive: true });
  const p = paths(root);
  if (!fs.existsSync(p.config)) saveConfig(root, defaultConfig());
  const config = loadConfig(root);
  // config 里记过 --private 就把排除写进 .git/info/exclude（每次都补，克隆后也自动生效）。
  applyPrivateExclude(root, config);
  return config;
}

/**
 * --private 的落地：把账本写进 git 仓库的 .git/info/exclude。
 * 账本留在项目内（render/audit 照常用），只是不进 git。
 * 账本根不一定是仓库根（比如在 monorepo 的子目录里 mm init），所以沿父目录找 .git，
 * 再把「相对仓库根的模式」写进去；.git 是文件（worktree/子模块）时无法可靠定位，跳过。
 */
export function applyPrivateExclude(root, config) {
  if (!config || !config.private) return false;
  const gitRoot = gitRootFor(root);
  if (!gitRoot) return false;
  const exclude = path.join(gitRoot, '.git', 'info', 'exclude');
  let lines = [];
  try {
    lines = fs.readFileSync(exclude, 'utf8').split(/\r?\n/);
  } catch {
    lines = [];
  }
  const rel = path.relative(gitRoot, path.resolve(root)).split(path.sep).join('/');
  const pattern = rel ? `${rel}/${DIR}/` : `${DIR}/`;
  if (lines.includes(pattern)) return false;
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  if (lines.length && lines[lines.length - 1].trim() !== '') lines.push('');
  lines.push(`# micromanage 账本（mm init --private）`);
  lines.push(pattern);
  fs.writeFileSync(exclude, `${lines.join('\n')}\n`, 'utf8');
  return true;
}

/** 从 root 往上找 git 仓库根；.git 不是目录（worktree/子模块）时返回 null。 */
function gitRootFor(root) {
  let dir = path.resolve(root);
  for (;;) {
    const git = path.join(dir, '.git');
    if (fs.existsSync(git)) return fs.statSync(git).isDirectory() ? dir : null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function createTask(root, { goal, type }) {
  const config = ensureProject(root);
  // config 丢了（或被手改小）时不能让新任务和归档撞 id：取归档最大 seq + 1。
  const archivedMax = archivedTasks(root).reduce((m, t) => Math.max(m, Number(t.seq) || 0), 0);
  const seq = Math.max(Number(config.next_seq) || 1, archivedMax + 1);
  const id = `${String(seq).padStart(3, '0')}-${slugify(goal)}`;
  const state = newState({ goal, type, id, seq });
  config.next_seq = seq + 1;
  saveConfig(root, config);
  saveState(root, state);
  return { state, config };
}

export function archiveTask(root, state, aborted = false) {
  const p = paths(root);
  fs.mkdirSync(p.archive, { recursive: true });
  const file = path.join(p.archive, `${state.task.id}.json`);
  writeJson(file, { ...state, archivedAt: new Date().toISOString(), aborted });
  fs.rmSync(p.state, { force: true });
  return file;
}

/** 列出归档任务（只读，用于 mm reopen 与报错提示）。 */
export function archivedTasks(root) {
  const p = paths(root);
  if (!fs.existsSync(p.archive)) return [];
  const out = [];
  for (const file of fs.readdirSync(p.archive)) {
    if (!file.endsWith('.json')) continue;
    try {
      const st = readJson(path.join(p.archive, file), '归档');
      out.push({
        file: path.join(p.archive, file),
        id: st.task && st.task.id,
        seq: st.task && st.task.seq,
        goal: st.task && st.task.goal,
        archivedAt: st.archivedAt || null,
      });
    } catch {
      // 坏掉的归档不该阻塞其它任务
    }
  }
  return out.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
}

/**
 * 解析「要恢复哪个归档任务」。**必须在动活动任务之前调用**——
 * 先归档再解析的话，目标写错就把活动任务弄丢了（活动位空、数据只剩在归档里）。
 * 前缀匹配要求唯一：恢复错的任务比报错更糟。
 */
export function findArchived(root, want) {
  const list = archivedTasks(root);
  const hint = list.map((t) => `${t.seq}  ${t.id}  ${t.goal}`).join('\n  ') || '（没有归档任务）';
  const key = String(want || '').trim();
  if (!key) throw new MmError(`用法: mm reopen <任务号|id>。可恢复：\n  ${hint}`);

  const exact = list.filter((t) => String(t.seq) === key || t.id === key);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    throw new MmError(
      `「${key}」匹配到 ${exact.length} 个归档任务，请写完整 id：\n  ${exact.map((t) => t.id).join('\n  ')}`,
    );
  }

  const prefixed = list.filter((t) => t.id && t.id.startsWith(key));
  if (prefixed.length === 1) return prefixed[0];
  if (prefixed.length > 1) {
    throw new MmError(
      `「${key}」是 ${prefixed.length} 个归档任务的前缀，请写长一点：\n  ${prefixed.map((t) => t.id).join('\n  ')}`,
    );
  }
  throw new MmError(`没有归档任务 ${key}。可恢复：\n  ${hint}`);
}

/**
 * 把归档任务放回活动位。先写 state 再删归档：写失败时归档还在，不会丢。
 * 恢复成功后归档条目必须删掉，否则同一个任务会同时是「活动」和「可恢复」。
 */
export function restoreArchived(root, hit) {
  const st = readJson(hit.file, '归档');
  delete st.archivedAt;
  delete st.aborted;
  writeJson(paths(root).state, st);
  fs.rmSync(hit.file, { force: true });
  return { id: st.task.id, from: hit.file };
}

// —— 并发：一个项目同一时刻只让一个活动写者 ——
// 只做「同机检测」：锁里记 pid，进程还活着就拒绝；死了（或不同机）自动接管。
// 它不是分布式锁，只是让「两个会话同时写同一个账本」从静默覆盖变成一句明确的话。

// 锁放在系统临时目录：账本是要进 git 的，锁每执行一条命令就变一次，
// 放进 .micromanage/ 会让工作区永远是脏的。按项目路径哈希区分。
export function lockFile(root) {
  const key = createHash('sha1').update(path.resolve(root).toLowerCase()).digest('hex').slice(0, 12);
  return path.join(os.tmpdir(), `micromanage-lock-${key}.json`);
}

export function lockInfo(root) {
  const file = lockFile(root);
  if (!fs.existsSync(file)) return null;
  try {
    return readJson(file, '锁');
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  if (!Number.isFinite(pid)) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

export function acquireLock(root, { force = false } = {}) {
  const file = lockFile(root);
  const next = { pid: process.pid, host: os.hostname(), at: new Date().toISOString() };
  const json = `${JSON.stringify(next, null, 2)}\n`;
  // 先用独占创建写一次：两条命令同时起步时，只有一条能建成锁文件，
  // 另一条才会落到下面的「读现有锁」分支——否则双方都会读到「没有锁」然后各自覆盖。
  try {
    fs.writeFileSync(file, json, { flag: 'wx' });
    return next;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const held = lockInfo(root);
  if (held && held.pid !== process.pid && pidAlive(held.pid) && !force) {
    throw new MmError(
      `另一个进程正在写这个账本（pid ${held.pid}，${held.at}）。\n` +
        '如果它确实停了，加 --break-lock 接管；否则等它做完——同时写会把账本覆盖掉。',
    );
  }
  fs.writeFileSync(file, json, 'utf8');
  return next;
}

export function releaseLock(root) {
  fs.rmSync(lockFile(root), { force: true });
}

/** 所有任务（归档 + 活动），给 mm stats 用。 */
export function listTaskStates(root) {
  const out = [];
  for (const t of archivedTasks(root)) {
    try {
      const st = readJson(t.file, '归档');
      out.push({ ...st, __archived: true });
    } catch {
      /* 坏归档跳过 */
    }
  }
  const active = loadState(root);
  if (active) out.push({ ...active, __active: true });
  return out.sort((a, b) => (a.task.seq ?? 0) - (b.task.seq ?? 0));
}

/** 当前锁的持有者是否还活着（status 用；死进程的锁不该被报成"有人在写"）。 */
export function lockHolderAlive(root) {
  const held = lockInfo(root);
  if (!held) return { held: null, alive: false };
  return { held, alive: pidAlive(held.pid) };
}
