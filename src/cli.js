#!/usr/bin/env node
// mm —— 需求闸门的命令行。只做两件事：记账、判定。
// 生成问题不是它的事（那是模型的事），这是「动态」与「可校验」的分界线。

import fs from 'node:fs';
import path from 'node:path';
import {
  MmError,
  applyPrivateExclude,
  archiveTask,
  archivedTasks,
  createTask,
  ensureProject,
  findRoot,
  loadConfig,
  loadState,
  findArchived,
  restoreArchived,
  acquireLock,
  releaseLock,
  lockInfo,
  lockHolderAlive,
  listTaskStates,
  paths,
  saveConfig,
  saveState,
} from './store.js';
import { denyReason, evaluate, effectivePolicy } from './readiness.js';
import { signChannel, signerLabel } from './confirm.js';
import readline from 'node:readline/promises';
import { renderDoc } from './render.js';
import { nextSteps, renderSteps } from './next.js';
import { IMPACTS, TERMINAL, TYPES, nextId, touch } from './model.js';

const LEVELS = ['strict', 'graded', 'auto'];

const out = (s = '') => process.stdout.write(`${s}\n`);
const err = (s = '') => process.stderr.write(`${s}\n`);

function need(cond, message, code = 1) {
  if (!cond) throw new MmError(message, code);
}

/** 极简参数解析：位置参数 + `--flag value|true`。flag 不吸收后面以 -- 开头的值。 */
function parse(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      pos.push(token);
    }
  }
  return { pos, flags };
}

function rootOrThrow() {
  const root = findRoot(process.cwd());
  need(root, '当前目录不在任何 .micromanage/ 项目里。先 mm init "<目标>"。');
  return root;
}

function activeState(root) {
  const state = loadState(root);
  need(state, '没有进行中的任务。先 mm init "<目标>"。');
  return state;
}

function writeLock(root, flags) {
  // 接管锁是独立开关：--force 的语义是「覆盖活动任务」，不该顺带把别人的锁踢掉。
  acquireLock(root, { force: Boolean(flags && flags['break-lock']) });
}

function stamp() {
  return new Date().toISOString();
}

function policyLine(policy) {
  return {
    strict: 'strict（每个任务都要签字）',
    graded: 'graded（只有高风险决定才签字）',
    auto: 'auto（不再签字，只记录）',
  }[policy] || policy;
}

function choicePrompt(state, report, mode = 'agent') {
  const nextSeq = (state.task.seq ?? 0) + 1;
  const high = report.highRisk ? `（其中 ${report.highRisk} 个高风险决定）` : '';
  const lines = [
    `账本已关闭：${report.coverage.terminal}/${report.coverage.total} 个领域 · ` +
      `${report.counts.openUnknowns} 个未关未知 · ${state.assumptions.length} 条我替你定的${high}。`,
    '',
  ];
  if (report.naCriticalDomains && report.naCriticalDomains.length) {
    lines.push('这些关键领域被判定为「不适用」，请确认你认可：');
    for (const d of report.naCriticalDomains) {
      lines.push(`  - ${d.title}（${d.id}）：${d.note || '（缺理由）'}`);
    }
    lines.push('');
  }
  if (!report.needSign) {
    lines.push(`当前政策 ${report.policy} 下这一步本不需要签字，mm confirm 只是留痕。`, '');
  }
  lines.push(
    mode === 'tty' ? '签字前，选一个：' : '签字前，请让用户自己选一个——不要替他选：',
    '',
    '  1. 开工                        —— 本项目继续保持每次确认（默认）',
    '  2. 开工，此后风险分级自动放行    —— 从下一个任务起：只有高风险决定才问他',
    '  3. 开工，此后全自动只记录        —— 从下一个任务起：不再签字，只留账',
    '',
  );
  if (mode === 'tty') {
    lines.push('直接输入编号后回车；其它键取消。');
  } else {
    lines.push(
      '两条路：让用户在自己终端里跑 mm confirm（记成用户签字）；',
      '或你代签：mm confirm --choose 1|2|3 --attest agent（账本记成「agent 代签」）。',
      `（无论选哪个，当前任务都照常签完；降级从任务 seq=${nextSeq} 起生效。）`,
    );
  }
  return lines.join('\n');
}

async function askChoice(state, report) {
  out(choicePrompt(state, report, 'tty'));
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = String(await rl.question('输入 1 / 2 / 3 后回车（其它键取消）：')).trim();
    return ['1', '2', '3'].includes(answer) ? answer : null;
  } catch {
    return null;
  } finally {
    rl.close();
  }
}

function statusText(state, report) {
  const lines = [];
  lines.push(`任务 ${state.task.id}  [${state.task.status}]`);
  lines.push(`目标：${state.task.goal}`);
  lines.push(`政策：${policyLine(report.policy)}`);
  lines.push(
    `账本：${report.coverage.terminal}/${report.coverage.total} 领域 · ` +
      `${report.counts.openUnknowns} 个未关未知 · ${report.counts.assumptions} 条我替你定的 · ` +
      `${report.counts.userAnswered} 个领域你亲口答过 · ${report.counts.evidence} 条证据`,
  );
  if (report.naCriticalDomains && report.naCriticalDomains.length) {
    const names = report.naCriticalDomains.map((d) => `${d.id}=na`).join(' · ');
    const tail = report.signed
      ? '（已在签字环节点名）'
      : report.needSign
        ? '（签字时会再点一次名）'
        : '（当前政策不签字：写入时会在上下文里提醒一次，并写进 mm render）';
    lines.push(`关键域：${names}${tail}`);
  }
  if (report.signed && state.approval) {
    lines.push(`签字：${state.approval.at} ${signerLabel(state.approval.by)}`);
  }
  lines.push(report.gated ? `门禁：关闭 —— ${report.reason}` : '门禁：开启');
  if (report.overridden) {
    const who = state.override.by ? signerLabel(state.override.by) : '来源未记';
    lines.push(`override：${state.override.at} —— ${state.override.reason}（记录在案，由 ${who}）`);
  }

  return lines.join('\n');
}

const commands = {
  init(argv) {
    const { pos, flags } = parse(argv);
    const goal = pos.join(' ').trim();
    need(goal, '用法: mm init "<目标>" [--type ui-change|feature|project|data|integration|unknown]');
    const type = flags.type || 'unknown';
    need(TYPES.includes(type), `未知类型 "${type}"。可选：${TYPES.join(' / ')}`);

    const cwd = process.cwd();
    const root = findRoot(cwd) || cwd;
    const existing = loadState(root);
    if (existing && !flags.force) {
      throw new MmError(`已经有进行中的任务 ${existing.task.id}。先 mm close，或加 --force 覆盖（会先归档它）。`);
    }
    // 覆盖前先归档：账本是这个工具的产物，覆盖不等于可以不留档。
    writeLock(root, flags);
    const archived = existing ? archiveTask(root, existing, false) : null;

    const { state } = createTask(root, { goal, type });
    let privated = false;
    if (flags.private) {
      const config = loadConfig(root);
      config.private = true;
      saveConfig(root, config);
      privated = applyPrivateExclude(root, config);
    }

    out(`已立项：${state.task.id}`);
    out(`目标：${state.task.goal}`);
    out(`类型：${state.task.type}`);
    if (archived) out(`（上一个任务已归档：${path.relative(root, archived)}）`);
    if (privated) out('（--private：已把 .micromanage/ 写进 .git/info/exclude，账本留在项目内但不进 git）');
    out('');
    out('请先侦察（读代码/文件/上下文），能自己答的不要问用户。然后：');
    out('  mm evidence add <路径> "<你看到的事实>"');
    out('  mm terrain set <领域> answered --note "<依据>"     # 或用 assumed / na');
    out('  mm ask <领域> "<问题>" --impact high               # 登记一个未知项，然后去问');
    out('');
    out('覆盖域：');
    for (const t of state.terrain) out(`  - ${t.id}：${t.title}`);
    return 0;
  },

  status(argv) {
    const { flags } = parse(argv);
    const root = findRoot(process.cwd());
    if (!root) {
      out('当前目录没有 .micromanage/。');
      out('如果这是一个真任务（不是随手改一行），先 mm init "<目标>"。');
      return 0;
    }
    const state = loadState(root);
    if (!state) {
      out(`项目已初始化（${root}），但没有进行中的任务。mm init "<目标>" 开始。`);
      return 0;
    }
    const config = loadConfig(root);
    const report = evaluate(state, config, root);
    if (flags.json) {
      out(JSON.stringify({ ...report, gate: { mode: config.gate.mode, tools: config.gate.tools } }, null, 2));
      return report.gated ? 2 : 0;
    }
    out(statusText(state, report));
    const lock = lockHolderAlive(root);
    if (lock.alive && lock.held.pid !== process.pid) {
      out(`锁：pid ${lock.held.pid}（${lock.held.at}）正在写这个账本`);
    }
    out('');
    out(renderSteps(nextSteps(state, report)));
    return 0;
  },

  next(argv) {
    const { flags } = parse(argv);
    const root = rootOrThrow();
    const state = activeState(root);
    const report = evaluate(state, loadConfig(root), root);
    const steps = nextSteps(state, report);
    if (flags.json) {
      out(JSON.stringify(steps, null, 2));
      return 0;
    }
    out(renderSteps(steps));
    return 0;
  },

  terrain(argv) {
    const { pos, flags } = parse(argv);
    const sub = pos[0] || 'list';
    const root = rootOrThrow();
    const state = activeState(root);
    if (sub !== 'list') writeLock(root, flags);

    if (sub === 'list') {
      for (const t of state.terrain) out(`${t.id}\t${t.state}\t${t.title}${t.note ? `  // ${t.note}` : ''}`);
      return 0;
    }

    if (sub === 'add') {
      const [, id, ...rest] = pos;
      need(id && rest.length, '用法: mm terrain add <id> "<标题>"');
      need(/^[a-z0-9-]+$/.test(id), '领域 id 只能用小写字母、数字、连字符');
      need(!state.terrain.some((t) => t.id === id), `领域 ${id} 已存在`);
      state.terrain.push({ id, title: rest.join(' '), state: 'open', source: null, note: null });
      touch(state, 'terrain:add', id);
      saveState(root, state);
      out(`已加领域 ${id}`);
      return 0;
    }

    if (sub === 'set') {
      const [, id, nextState] = pos;
      need(id && nextState, '用法: mm terrain set <id> answered|assumed|na [--note "原因/依据"]');
      need(TERMINAL.has(nextState), `状态只能是 ${[...TERMINAL].join(' / ')}`);
      const node = state.terrain.find((t) => t.id === id);
      need(node, `没有领域 ${id}。mm terrain list 看看。`);
      const note = typeof flags.note === 'string' ? flags.note : null;
      need(nextState !== 'na' || note, '标 na 必须写原因：--note "<为什么不适用>"');
      need(nextState !== 'assumed' || note, '标 assumed 必须写理由：--note "<我为什么这样定>"');
      if (flags.via !== undefined) {
        need(
          String(flags.via) !== 'user',
          '--via user 已废弃：用户亲口答案只能走 mm ask + mm answer（账本里要留下「问题 → 答案」这一对）。' +
            '要把用户在某处说过的话记成来源，用 --via paraphrase，它不满足 R6/R7',
        );
        need(
          String(flags.via) === 'paraphrase',
          '--via 只接受 paraphrase（模型对用户原话的转述）',
        );
      }
      const keepUser = node.source && node.source.kind === 'user';
      // 用户亲口答过的来源不能被后续的 terrain set 降级——那会把「谁说的」抹掉，R6 没法算配比。
      const wasAssumed = node.state === 'assumed';
      node.state = nextState;
      node.note = note || node.note;
      node.source = {
        kind:
          (flags.via ? 'paraphrase' : null) ||
          (keepUser ? 'user' : nextState === 'assumed' ? 'assumption' : nextState === 'na' ? 'na' : 'note'),
      };
      // 标 assumed 就是「我替你定的」：落一条假设进账，R6 才算得到配比、R7 才拦得住
      // 「不调用 mm assume、直接把关键域标成 assumed」这条最省事的绕路。
      if (nextState === 'assumed' && !keepUser && !wasAssumed) {
        state.assumptions.push({
          id: nextId(state.assumptions, 'a'),
          claim: note,
          why: note,
          impact: 'med',
          createdAt: stamp(),
          via: 'terrain-set',
        });
      }
      touch(state, 'terrain:set', `${id}=${nextState}`);
      saveState(root, state);
      out(`领域 ${id} → ${nextState}`);
      return 0;
    }

    if (sub === 'na') {
      const ids = String(pos[1] || '').split(',').map((s) => s.trim()).filter(Boolean);
      need(ids.length, '用法: mm terrain na <id,id,...> --note "<为什么不适用>"');
      const note = typeof flags.note === 'string' ? flags.note : '';
      need(note, '批量标 na 必须写原因：--note "..."');
      for (const id of ids) {
        const node = state.terrain.find((t) => t.id === id);
        need(node, `没有领域 ${id}`);
        node.state = 'na';
        node.note = note;
        // 和 terrain set 同一条规矩：用户亲口答过的来源不能被抹掉。
        if (!(node.source && node.source.kind === 'user')) node.source = { kind: 'na' };
      }
      touch(state, 'terrain:na', ids.join(','));
      saveState(root, state);
      out(`已标不适用：${ids.join(', ')}`);
      return 0;
    }

    throw new MmError(`未知子命令 terrain ${sub}`);
  },

  evidence(argv) {
    const { pos, flags } = parse(argv);
    const sub = pos[0];
    const root = rootOrThrow();
    const state = activeState(root);
    writeLock(root, flags);

    if (sub === 'none') {
      const reason = typeof flags.reason === 'string' ? flags.reason : '';
      need(reason, '用法: mm evidence none --reason "<为什么不能侦察>"');
      state.task.noRecon = reason;
      touch(state, 'evidence:none', reason);
      saveState(root, state);
      out('已记录：无法侦察（原因已入账）');
      return 0;
    }

    const [, ref, ...rest] = pos;
    need(ref && rest.length, '用法: mm evidence add <路径> "<你看到的事实>"');
    const id = nextId(state.evidence, 'e');
    state.evidence.push({ id, ref, fact: rest.join(' ') });
    touch(state, 'evidence:add', ref);
    saveState(root, state);
    out(`已记录证据 ${id}：${ref}`);
    return 0;
  },

  ask(argv) {
    const { pos, flags } = parse(argv);
    const [terrainId, ...rest] = pos;
    const question = rest.join(' ').trim();
    need(terrainId && question, '用法: mm ask <领域id> "<问题>" --impact high|med|low [--nonblocking]');
    const root = rootOrThrow();
    const state = activeState(root);
    writeLock(root, flags);
    const node = state.terrain.find((t) => t.id === terrainId);
    need(node, `没有领域 ${terrainId}。先 mm terrain add 或 mm terrain list。`);

    const impact = flags.impact || 'high';
    need(IMPACTS.includes(impact), `impact 只能是 ${IMPACTS.join(' / ')}`);
    const blocking = flags.nonblocking ? false : flags.blocking ? true : impact === 'high';

    const id = nextId(state.unknowns, 'u');
    state.unknowns.push({
      id,
      terrain: terrainId,
      question,
      impact,
      blocking,
      status: 'open',
      resolution: null,
      askedAt: stamp(),
    });
    if (state.task.status === 'intake') state.task.status = 'probing';
    touch(state, 'ask', `${id}: ${question}`);
    saveState(root, state);

    out(`已登记未知项 ${id}（${impact}${blocking ? '，阻塞' : '，不阻塞'}）`);
    out(`现在去问用户，一次只问这一个。拿到答案后：mm answer ${id} "<答案>"`);
    return 0;
  },

  answer(argv) {
    const { pos, flags } = parse(argv);
    const [id, ...rest] = pos;
    const text = rest.join(' ').trim();
    need(id && text, '用法: mm answer <未知项id> "<用户的答案>"');
    const root = rootOrThrow();
    const state = activeState(root);
    writeLock(root, flags);
    const u = state.unknowns.find((x) => x.id === id);
    need(u, `没有未知项 ${id}`);
    need(u.status === 'open', `未知项 ${id} 已经是 ${u.status} 状态`);

    u.status = 'answered';
    u.resolution = text;
    u.answeredAt = stamp();
    const node = state.terrain.find((t) => t.id === u.terrain);
    if (node) {
      node.state = 'answered';
      node.source = { kind: 'user' };
    }
    touch(state, 'answer', `${id}: ${text}`);
    saveState(root, state);

    out(`已回答 ${id}，领域 ${u.terrain} 记为「已答」`);
    return 0;
  },

  assume(argv) {
    const { pos, flags } = parse(argv);
    const claim = pos.join(' ').trim();
    need(claim, '用法: mm assume "<我替你定的内容>" --why "<理由>" [--impact med] [--resolve u1]');
    const why = typeof flags.why === 'string' ? flags.why : '';
    need(why, '假设必须写理由：--why "<为什么这样定>"');
    const impact = flags.impact || 'med';
    need(IMPACTS.includes(impact), `impact 只能是 ${IMPACTS.join(' / ')}`);
    const root = rootOrThrow();
    const state = activeState(root);
    writeLock(root, flags);

    const id = nextId(state.assumptions, 'a');
    state.assumptions.push({ id, claim, why, impact, createdAt: stamp() });

    if (flags.resolve) {
      const u = state.unknowns.find((x) => x.id === flags.resolve);
      need(u, `没有未知项 ${flags.resolve}`);
      // 跟 drop 同一把尺子：用户已经答过的未知项不能被假设悄悄覆盖掉。
      need(u.status === 'open', `未知项 ${u.id} 已经是 ${u.status} 状态，不能 resolve`);
      u.status = 'assumed';
      u.resolution = claim;
      const node = state.terrain.find((t) => t.id === u.terrain);
      if (node) {
        node.state = 'assumed';
        node.note = why;
        node.source = { kind: 'assumption' };
      }
      touch(state, 'assume:resolve', `${u.id} → ${id}`);
    }

    touch(state, 'assume', `${id}: ${claim}`);
    saveState(root, state);
    out(`已记录假设 ${id}（${impact}）：${claim}`);
    if (impact === 'high') out('注意：高风险假设。graded 政策下会强制要求签字。');
    return 0;
  },

  drop(argv) {
    const { pos, flags } = parse(argv);
    const [id] = pos;
    const reason = typeof flags.reason === 'string' ? flags.reason : '';
    need(id && reason, '用法: mm drop <未知项id> --reason "<为什么这个不影响执行>"');
    const root = rootOrThrow();
    const state = activeState(root);
    writeLock(root, flags);
    const u = state.unknowns.find((x) => x.id === id);
    need(u, `没有未知项 ${id}`);
    need(u.status === 'open', `未知项 ${id} 已经是 ${u.status} 状态`);
    u.status = 'dropped';
    u.resolution = reason;
    touch(state, 'drop', `${id}: ${reason}`);
    saveState(root, state);
    out(`已放弃追问 ${id}（原因入账）`);
    return 0;
  },

  check(argv) {
    const { flags } = parse(argv);
    const root = findRoot(process.cwd());
    if (!root) {
      if (flags.gate) return 0;
      out('当前目录没有 .micromanage/：没有账本可判定。');
      return 0;
    }
    const state = loadState(root);
    if (!state) {
      if (flags.gate) {
        const config = loadConfig(root);
        if (config.gate.requireTask) {
          err('micromanage: 还没有立项（mm init "<目标>"），门禁要求先立项');
          return 2;
        }
        return 0;
      }
      out('没有进行中的任务。');
      return 0;
    }
    const config = loadConfig(root);
    const report = evaluate(state, config, root);

    if (flags.gate) {
      if (!report.gated) return 0;
      err(denyReason(report));
      return 2;
    }
    if (flags.json) {
      out(JSON.stringify(report, null, 2));
      return report.gated ? 2 : 0;
    }
    out(statusText(state, report));
    if (!report.ok) {
      out('');
      out('阻塞项：');
      for (const b of report.blockers) out(`  [${b.rule}] ${b.id ?? ''} ${b.why}`);
    }
    return report.gated ? 2 : 0;
  },

  render(argv) {
    const { flags } = parse(argv);
    const root = rootOrThrow();
    const state = activeState(root);
    const config = loadConfig(root);
    const report = evaluate(state, config, root);
    const doc = renderDoc(state, config, report);
    if (typeof flags.out === 'string') {
      fs.writeFileSync(path.resolve(process.cwd(), flags.out), doc, 'utf8');
      out(`已写入 ${flags.out}`);
    } else {
      out(doc);
    }
    return 0;
  },

  async confirm(argv) {
    const { flags } = parse(argv);
    const root = rootOrThrow();
    const state = activeState(root);
    const config = loadConfig(root);
    const report = evaluate(state, config, root);

    need(report.ok, `账本还没关闭，不能签字：\n${denyReason(report)}`, 2);

    // 选择来源：--choose 1|2|3；--then 作为向后兼容写法。
    let choice = flags.choose === undefined ? null : String(flags.choose);
    if (choice === null && flags.then) {
      need(LEVELS.includes(flags.then), `--then 只能是 ${LEVELS.join(' / ')}`);
      choice = flags.then === 'auto' ? '3' : flags.then === 'graded' ? '2' : '1';
    }

    const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);

    // 没给选择：有终端就当场问，没终端就只摆选项。两种都不替用户做决定。
    if (choice === null) {
      if (!interactive) {
        out(choicePrompt(state, report, 'agent'));
        return 2;
      }
      const picked = await askChoice(state, report);
      if (!picked) {
        out('已取消，未签字。');
        return 2;
      }
      choice = picked;
    }

    need(['1', '2', '3'].includes(choice), '选择只能是 1 / 2 / 3（或 --then graded|auto）');

    writeLock(root, flags);

    // 谁能签：真终端记 user；否则必须显式 --attest agent，记 agent。
    const channel = signChannel({ interactive, attest: flags.attest });
    need(channel.ok, channel.reason, 1);

    const policy = report.policy;
    const seq = state.task.seq ?? 0;
    state.approval = {
      at: stamp(),
      by: channel.by,
      channel: channel.channel,
      policy,
      choice,
      assumptionsShown: state.assumptions.length,
    };
    state.task.status = 'approved';

    if (choice === '2' || choice === '3') {
      const to = choice === '2' ? 'graded' : 'auto';
      config.policy.history.push({ at: stamp(), from: policy, to, since_seq: seq + 1 });
      saveConfig(root, config);
    }

    touch(state, 'confirm', `choice=${choice} by=${channel.by}`);
    saveState(root, state);

    const chosen = {
      '1': '保持每次确认',
      '2': `此后风险分级自动放行（从任务 seq=${seq + 1} 起）`,
      '3': `此后全自动只记录（从任务 seq=${seq + 1} 起）`,
    }[choice];
    out(`已签字：${state.task.id}`);
    out(`签字人：${signerLabel(channel.by)}`);
    out(`用户的选择：${choice} —— ${chosen}`);
    out(
      state.approval.assumptionsShown
        ? `你签的是含 ${state.approval.assumptionsShown} 条「我替你定的」的账本。`
        : '账本里没有我替你定的条目。',
    );
    out('可以开工了。');
    return 0;
  },

  policy(argv) {
    const { flags } = parse(argv);
    const root = findRoot(process.cwd());
    need(root, '当前目录不在任何 .micromanage/ 项目里');
    const config = loadConfig(root);
    const state = loadState(root);

    if (flags.set) {
      need(LEVELS.includes(flags.set), `政策只能是 ${LEVELS.join(' / ')}`);
      writeLock(root, flags);
      const from = state ? evaluate(state, config, root).policy : 'strict';
      const sinceSeq = state ? state.task.seq ?? 0 : 0;
      config.policy.history.push({ at: stamp(), from, to: flags.set, since_seq: sinceSeq });
      saveConfig(root, config);
      out(`政策已设为 ${policyLine(flags.set)}（立即生效，从 seq=${sinceSeq} 起）`);
      return 0;
    }

    out(`当前政策：${state ? policyLine(evaluate(state, config, root).policy) : 'strict（无活动任务）'}`);
    if (config.policy.history.length) {
      out('');
      out('变更记录：');
      for (const h of config.policy.history) {
        out(`  ${h.at}  ${h.from} → ${h.to}  （从 seq=${h.since_seq} 起）`);
      }
    }
    return 0;
  },

  override(argv) {
    const { pos, flags } = parse(argv);
    const reason = typeof flags.reason === 'string' ? flags.reason : pos.join(' ').trim();
    need(reason, '用法: mm override --reason "<为什么跳过>" [--attest agent] [--throwaway]');
    const root = rootOrThrow();
    const state = activeState(root);
    writeLock(root, flags);

    // override 也是"谁在替用户决定"，跟签字同一把尺子：终端或显式代签。
    const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    const channel = signChannel({ interactive, attest: flags.attest });
    need(channel.ok, channel.reason, 1);

    state.override = {
      at: stamp(),
      reason,
      throwaway: Boolean(flags.throwaway),
      policy: evaluate(state, loadConfig(root), root).policy,
      by: channel.by,
      channel: channel.channel,
    };
    touch(state, 'override', `${reason} by=${channel.by}`);
    saveState(root, state);

    out('已跳过门禁，原因记录在案：');
    out(`  ${state.override.at} —— ${reason}${state.override.throwaway ? '（一次性试验）' : ''}`);
    out(`  由：${signerLabel(channel.by)}`);
    out('mm status 和渲染文档都会显示这条记录。');
    return 0;
  },

  close(argv) {
    const { flags } = parse(argv);
    const root = rootOrThrow();
    const state = activeState(root);
    writeLock(root, flags);
    const file = archiveTask(root, state, Boolean(flags.abort));
    releaseLock(root);
    out(`任务 ${state.task.id} 已${flags.abort ? '中止' : '关闭'}，归档到 ${path.relative(root, file)}`);
    return 0;
  },

  reopen(argv) {
    const { pos, flags } = parse(argv);
    const root = rootOrThrow();
    const want = String(pos[0] || '').trim();
    if (!want) {
      const list = archivedTasks(root);
      if (!list.length) {
        out('没有归档任务。');
        return 0;
      }
      out('可恢复的任务：');
      for (const t of list) out(`  ${t.seq}  ${t.id}  ${t.goal}`);
      out('用法：mm reopen <任务号|id> [--force]');
      return 0;
    }

    // 先解析目标、再动活动任务。顺序反过来，目标写错就会把活动任务「归档掉」而空出活动位。
    const hit = findArchived(root, want);
    const active = loadState(root);
    need(
      !active || Boolean(flags.force),
      `已经有进行中的任务 ${active ? active.task.id : ''}。先 mm close，或加 --force 覆盖（被覆盖的那份会先归档）`,
    );
    writeLock(root, flags);
    if (active && flags.force) archiveTask(root, active, false);
    const r = restoreArchived(root, hit);

    const st = loadState(root);
    const report = evaluate(st, loadConfig(root), root);
    out(`已恢复：${r.id}`);
    out(`账本：${report.coverage.terminal}/${report.coverage.total} 领域 · ${report.counts.assumptions} 条我替你定的 · ${report.counts.userAnswered} 个领域你亲口答过`);
    out(report.gated ? `门禁：关闭 —— ${report.reason}` : '门禁：开启');
    return 0;
  },

  doctor() {
    const root = findRoot(process.cwd());
    out(`node      ${process.version}`);
    out(`cli       ${path.resolve(process.argv[1] || '.')}`);
    out(`项目根    ${root || '（未初始化）'}`);
    if (!root) return 0;
    let config;
    try {
      config = loadConfig(root);
      out(`配置      OK（gate=${config.gate.mode}，requireTask=${config.gate.requireTask}）`);
    } catch (e) {
      out(`配置      损坏：${e.message}`);
      return 1;
    }
    let state;
    try {
      state = loadState(root);
    } catch (e) {
      out(`状态      损坏：${e.message}`);
      return 1;
    }
    if (!state) {
      out('状态      无活动任务');
      return 0;
    }
    const report = evaluate(state, config, root);
    out(`状态      OK（${state.task.id}，${state.terrain.length} 领域，${report.blockers.length} 阻塞）`);
    out(`政策      ${policyLine(report.policy)}`);
    out(`门禁      ${report.gated ? '关闭' : '开启'}`);
    return 0;
  },

  stats(argv) {
    const { flags } = parse(argv);
    const root = rootOrThrow();
    const config = loadConfig(root);
    const states = listTaskStates(root);

    const rows = states.map((st) => {
      const policy = effectivePolicy(config, st.task.seq ?? 0);
      const created = Date.parse(st.task.created || '') || null;
      const ended = st.archivedAt ? Date.parse(st.archivedAt) : null;
      const override = st.override && st.override.at ? st.override : null;
      return {
        id: st.task.id,
        seq: st.task.seq ?? null,
        goal: st.task.goal,
        state: st.__active ? 'active' : st.aborted ? 'aborted' : 'closed',
        policy,
        questions: (st.unknowns || []).length,
        answered: (st.unknowns || []).filter((u) => u.status === 'answered').length,
        assumedUnknowns: (st.unknowns || []).filter((u) => u.status === 'assumed' || u.status === 'dropped').length,
        assumptions: (st.assumptions || []).length,
        terrain: (st.terrain || []).length,
        override: override ? { by: override.by || null, reason: override.reason } : null,
        signedBy: st.approval && st.approval.at ? st.approval.by || null : null,
        minutes: created && ended ? Math.round((ended - created) / 60000) : null,
      };
    });

    // 平均数只统计「关闭」的任务：中止的任务本来就没走完流程，算进去会稀释。
    const closed = rows.filter((r) => r.state === 'closed');
    const avg = (list, key) =>
      list.length ? Math.round((list.reduce((a, r) => a + (r[key] || 0), 0) / list.length) * 10) / 10 : 0;
    const summary = {
      tasks: rows.length,
      closed: closed.length,
      aborted: rows.filter((r) => r.state === 'aborted').length,
      active: rows.filter((r) => r.state === 'active').length,
      avgQuestions: avg(closed, 'questions'),
      avgAssumptions: avg(closed, 'assumptions'),
      overrides: rows.filter((r) => r.override).length,
      overrideRate: rows.length ? Math.round((rows.filter((r) => r.override).length / rows.length) * 100) : 0,
      signedByUser: rows.filter((r) => r.signedBy === 'user').length,
      signedByAgent: rows.filter((r) => r.signedBy === 'agent').length,
      unsigned: rows.filter((r) => !r.signedBy && !r.override).length,
      policies: rows.reduce((acc, r) => ({ ...acc, [r.policy]: (acc[r.policy] || 0) + 1 }), {}),
    };

    if (flags.json) {
      out(JSON.stringify({ summary, tasks: rows }, null, 2));
      return 0;
    }

    out(`样本 ${summary.tasks} 个任务（关闭 ${summary.closed} / 中止 ${summary.aborted} / 进行中 ${summary.active}）`);
    out(`平均提问 ${summary.avgQuestions} 个 · 平均替你定 ${summary.avgAssumptions} 条`);
    out(`override ${summary.overrides} 次（${summary.overrideRate}%）`);
    out(`签字：你 ${summary.signedByUser} · agent 代签 ${summary.signedByAgent} · 未签 ${summary.unsigned}`);
    out(`政策：${Object.entries(summary.policies).map(([k, v]) => `${k} ${v}`).join(' · ') || '—'}`);
    out('');
    for (const r of rows) {
      out(
        `${String(r.seq ?? '-').padStart(3)}  ${r.state.padEnd(7)} q${r.questions} a${r.assumptions}` +
          `  ${r.override ? `override:${r.override.by || '?'}` : r.signedBy ? `签:${r.signedBy}` : '未签'}` +
          `  ${r.minutes === null ? '' : `${r.minutes}min`}  ${r.goal}`,
      );
    }
    return 0;
  },

  help() {
    out(`mm —— 需求闸门

  mm init "<目标>" [--type ...] [--private]   立项并播种覆盖域
  mm status [--json]                          看账本和下一步
  mm next [--json]                            下一个该问什么

  mm evidence add <路径> "<事实>"              记录侦察所得
  mm evidence none --reason "<原因>"           说明为什么无法侦察
  mm terrain list                              列出覆盖域
  mm terrain add <id> "<标题>"                 加一个覆盖域
  mm terrain set <id> answered|assumed|na --note "..."
  mm terrain na <id,id> --note "..."           批量标不适用

  mm ask <领域> "<问题>" --impact high         登记未知项（然后去问）
  mm answer <uid> "<答案>"                     记录用户答案
  mm assume "<内容>" --why "<理由>" [--resolve u1]
  mm drop <uid> --reason "<理由>"              放弃追问（原因入账）

  mm check [--json|--gate]                     判定账本/门禁（退出码 0/2）
  mm render [--out 文件]                       渲染设计文档
  mm confirm                                  签字前把三个选项摆给用户（终端里带三选一交互）
  mm confirm --choose 1|2|3 [--attest agent]  签字（不 attest 就必须在真终端里跑）
  mm policy [--set strict|graded|auto]         看/改政策
  mm override --reason "<理由>" [--throwaway]  跳过门禁（留痕）
  mm close [--abort]                           归档任务
  mm reopen <任务号|id> [--force]              把归档任务放回活动位
  mm stats [--json]                            把账本变成数字（提问/假设/override/签字）
  mm doctor                                    自检`);
    return 0;
  },
};

const argv = process.argv.slice(2);
const name = argv[0] || 'help';
const handler = commands[name] || commands.help;

try {
  const code = await handler(argv.slice(1));
  process.exitCode = code ?? 0;
} catch (error) {
  if (error instanceof MmError) {
    err(error.message);
    process.exitCode = error.code ?? 1;
  } else {
    err(`mm 内部错误：${error && error.stack ? error.stack : error}`);
    process.exitCode = 1;
  }
}
