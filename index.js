// Micromanage · DSH 插件
//
// 三件事：
//   ① 技能层：把 skills/micromanage/SKILL.md 注册进 ctx.skills，模型可随时加载；
//   ② 门禁层：tools/pre-execute 对写操作调用 `mm check --gate`，账本没关就 deny；
//   ③ 反馈层：tools/post-execute 发现"绕过了门禁的写入"时，把状态推回上下文。
//
// 接线依据与 footgun-guard 相同（已在本机 DSH 源码核实）：
// - tools/pre-execute 返回 { kind:'deny', reason, info } 才真能拦住；
// - tools/post-execute 是 waterfall，签名 (exec, result, next)，必须先 await next()；
// - 编辑类工具名 write/edit/apply_patch/str_replace_editor，路径在 exec.arguments.file_path。
//
// 引擎解析顺序：$MICROMANAGE_BIN → <package>/src/cli.js。
// 找不到时**放行并告警**：门禁不能因为自己的故障把用户锁死（fail-open + loud）。

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { denyReason } from './src/readiness.js';

export const name = 'micromanage';
export const inject = ['tools'];

const HERE = dirname(fileURLToPath(import.meta.url));
const MUTATORS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor', 'multiedit', 'notebookedit']);
const SKILL_DIR = join(HERE, 'skills', 'micromanage');
const SKILL_FILE = join(SKILL_DIR, 'SKILL.md');

let engine = { ok: false, path: null };
for (const candidate of [process.env.MICROMANAGE_BIN, join(HERE, 'src', 'cli.js')]) {
  if (candidate && existsSync(candidate)) {
    engine = { ok: true, path: candidate };
    break;
  }
}
if (!engine.ok) {
  process.stderr.write(
    '[micromanage] 找不到 src/cli.js（设 MICROMANAGE_BIN，或从包目录加载）。' +
      '本次加载不会拦截任何写入，也不会注册技能。\n',
  );
}

let warned = false;
function warnOnce(what) {
  if (warned) return;
  warned = true;
  process.stderr.write(`[micromanage] ${what}\n`);
}

function run(args, cwd) {
  return spawnSync(process.execPath, [engine.path, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
}

function check(cwd) {
  if (!engine.ok) return null;
  const res = run(['check', '--json'], cwd);
  // 0 = 可开工，2 = 拦，1 = 出错（此时放行，但要吵）
  if (res.error || (res.status !== 0 && res.status !== 2)) {
    warnOnce(`门禁判定失败，本次放行：${(res.stderr || res.error?.message || '未知错误').split('\n')[0]}`);
    return null;
  }
  try {
    return JSON.parse(res.stdout || 'null');
  } catch {
    warnOnce('门禁输出不是 JSON，本次放行');
    return null;
  }
}

function readSkill() {
  const raw = readFileSync(SKILL_FILE, 'utf8').replace(/^\uFEFF/, '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  if (!m) throw new Error('SKILL.md 缺少 frontmatter');
  const nameLine = /^name\s*:\s*(.+)$/m.exec(m[1]);
  const descLine = /^description\s*:\s*(.+)$/m.exec(m[1]);
  if (!nameLine || !descLine) throw new Error('SKILL.md 缺少 name/description');
  return {
    name: nameLine[1].trim(),
    description: descLine[1].trim(),
    content: raw.slice(m[0].length).trim(),
    path: SKILL_FILE,
    resourceBase: { kind: 'directory', path: SKILL_DIR },
    source: 'bundled',
  };
}

let makeMessage = (spec) => Object.freeze({ ...spec, role: 'user', id: `mm-${Date.now()}` });
try {
  const mod = await import('@deepseek-ai/dsh-llm');
  if (typeof mod.createUserMessage === 'function') makeMessage = mod.createUserMessage;
} catch {
  /* 独立跑测试时用上面的等价实现 */
}

function denyText(report) {
  if (!report) return 'micromanage: 无法判定账本状态，本次放行（检查 mm doctor）';
  // 文案只有一份：readiness.denyReason。插件不再自己拼一份，免得两处漂移。
  return denyReason(report);
}

export function apply(ctx, config = {}) {
  const gateOn = config.gate !== false;

  // ① 技能层
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['skills'], (skillsCtx) => {
        try {
          skillsCtx.effect(() => skillsCtx.skills.register(readSkill()), 'micromanage: skill');
        } catch (err) {
          warnOnce(`技能注册失败：${err && err.message ? err.message : err}`);
        }
      });
    } catch (err) {
      warnOnce(`技能注册失败（宿主没有 skills 服务）：${err && err.message ? err.message : err}`);
    }
  }

  // ② 门禁层：默认开
  if (gateOn) {
    ctx.on('tools/pre-execute', async (exec, next) => {
      if (!engine.ok) return next();
      if (!MUTATORS.has(exec.name)) return next();
      const file = exec.arguments && exec.arguments.file_path;
      const cwd = typeof file === 'string' ? dirname(file) : process.cwd();

      const report = check(cwd);
      if (!report || !report.gated) return next();

      return {
        kind: 'deny',
        reason: denyText(report),
        info: { name: 'MicromanageGate', code: 'MICROMANAGE_GATED', blockers: report.blockers },
      };
    });
  }

  // ③ 反馈层
  //   a. 写入已经发生但门禁没开 → 说明某个工具绕过了拦截，明着说；
  //   b. 自动放行（auto / graded）且有关键域被判「不适用」→ 没有签字环节可挂，
  //      这里替它补一次提示，让模型必须在回复里向用户说明。
  //   b 每个任务只推一次：同一个任务重复推会变成噪音，反而被忽略。
  const naNotified = new Set();
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const downstream = await next();
    if (!engine.ok || result.isError) return downstream;
    if (!MUTATORS.has(exec.name)) return downstream;
    const file = exec.arguments && exec.arguments.file_path;
    const cwd = typeof file === 'string' ? dirname(file) : process.cwd();
    const report = check(cwd);
    if (!report) return downstream;

    let text = null;
    if (report.gated) {
      text =
        `[micromanage] 这次写入绕过了门禁，账本仍未关闭：${report.blockers.length} 个阻塞项。\n` +
        denyText(report);
    } else if (report.notice) {
      const taskId = report.task && report.task.id;
      if (!taskId || !naNotified.has(taskId)) {
        if (taskId) naNotified.add(taskId);
        text = `[micromanage] ${report.notice}`;
      }
    }
    if (!text) return downstream;

    return {
      ...downstream,
      additionalContexts: [
        makeMessage({
          source: { kind: 'micromanage', form: 'notice', summary: 'Micromanage notice' },
          content: [{ type: 'text', text }],
        }),
        ...(downstream.additionalContexts || []),
      ],
    };
  });
}
