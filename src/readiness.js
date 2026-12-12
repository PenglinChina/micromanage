// readiness 判据：纯确定性，无网络、无 LLM、零依赖。
// 它只回答一个问题：账本关没关。签不签字是门禁的事，见 gate()。

import { existsSync } from 'node:fs';
import path from 'node:path';
import { TERMINAL } from './model.js';

const LEVELS = ['strict', 'graded', 'auto'];

/**
 * 某个任务实际生效的政策。
 * history 里每条是 { at, from, to, since_seq }；生效条件是 since_seq <= 任务 seq。
 * "此项过后" 就是 since_seq = 当前 seq + 1，所以当前任务不受影响。
 */
export function effectivePolicy(config, seq) {
  const safeSeq = Number.isFinite(seq) ? seq : 0;
  let level = 'strict';
  for (const h of (config && config.policy && config.policy.history) || []) {
    if (!h || !LEVELS.includes(h.to)) continue;
    const since = Number.isFinite(h.since_seq) ? h.since_seq : 0;
    if (since <= safeSeq) level = h.to;
  }
  return level;
}

/** 高风险项：high 影响的“我替你定的”，以及被降级处理的高风险未知。 */
export function highRiskItems(state) {
  const assumed = state.assumptions.filter((a) => a.impact === 'high');
  const resolved = state.unknowns.filter(
    (u) => u.impact === 'high' && (u.status === 'assumed' || u.status === 'dropped'),
  );
  return { assumed, resolved, count: assumed.length + resolved.length };
}

/**
 * 哪些领域是用户亲口答过的。两个来源取并集：
 * 1. terrain 节点上 source.kind === 'user'（只有 mm answer 会写；--via user 已废弃，转述记 paraphrase）；
 * 2. unknowns 里 status === 'answered' 且带 resolution 的那条所属领域。
 * 第 2 条是为了兼容历史账本：早期 mm answer 之后再 terrain set 会把来源覆盖成 'note'，
 * 只认第 1 条会让「用户明明答过」的账本显示成 0 个答案。
 * R6 与 R7 共用这一套判定——同一份账本不该有两条规则算出两个答案。
 */
export function userAnsweredIds(state) {
  const ids = new Set();
  for (const t of state.terrain) {
    if (t.source && t.source.kind === 'user') ids.add(t.id);
  }
  for (const u of state.unknowns) {
    if (u.status === 'answered' && u.resolution && u.terrain) ids.add(u.terrain);
  }
  return ids;
}

export function userAnsweredCount(state) {
  return userAnsweredIds(state).size;
}

/** R7 的关键领域清单：默认 what + scope，可配置，配成空数组即关闭。 */
export function requiredUserDomains(config) {
  const list = config && config.required_user_domains;
  if (Array.isArray(list)) return list.filter((id) => typeof id === 'string' && id);
  return ['what', 'scope'];
}

/**
 * 「我替你定的」上限。判据是配比，不是数量：
 * 0 个用户答案时允许被 max_assumptions_when_no_answer 条（默认 1，保住小任务的快路径），
 * 之后每答过 1 个领域放宽 max_assumptions_per_answer 条（默认 2）。
 * 8 问 6 定这类账本因此会落在上限之外——它本来就是问得太少。
 */
export function assumptionCap(config, userAnswered) {
  const budget = (config && config.budget) || {};
  const perAnswer = Number.isFinite(budget.max_assumptions_per_answer)
    ? budget.max_assumptions_per_answer
    : 2;
  const noAnswer = Number.isFinite(budget.max_assumptions_when_no_answer)
    ? budget.max_assumptions_when_no_answer
    : 1;
  return Math.max(noAnswer, perAnswer * userAnswered);
}

export function evaluate(state, config, root) {
  const blockers = [];
  const policy = effectivePolicy(config, state.task.seq ?? 0);

  // R1 覆盖域必须到终态；na 必须写原因
  for (const t of state.terrain) {
    if (!TERMINAL.has(t.state)) {
      blockers.push({ rule: 'R1', id: t.id, title: t.title, why: '领域还没到终态（answered / assumed / na）' });
    } else if (t.state === 'na' && !t.note) {
      blockers.push({ rule: 'R1', id: t.id, title: t.title, why: '标了不适用，但没写原因' });
    }
  }

  // R2 阻塞中的未知项
  for (const u of state.unknowns) {
    if (u.status === 'open' && u.blocking) {
      blockers.push({ rule: 'R2', id: u.id, impact: u.impact, why: `阻塞中的未知项：${u.question}` });
    }
  }

  // R4 目标 + 至少一次侦察（或说明为什么不能侦察）
  if (!String(state.task.goal || '').trim()) blockers.push({ rule: 'R4', id: 'goal', why: '目标为空' });
  if (state.evidence.length === 0 && !state.task.noRecon) {
    blockers.push({
      rule: 'R4',
      id: 'evidence',
      why: '没有侦察记录，也没说明为什么不能侦察（mm evidence none --reason "..."）',
    });
  }

  // R5 证据必须指向真实路径
  for (const e of state.evidence) {
    const abs = path.isAbsolute(e.ref) ? e.ref : path.resolve(root, e.ref);
    if (!existsSync(abs)) blockers.push({ rule: 'R5', id: e.id, ref: e.ref, why: '引用的路径不存在' });
  }

  // R6 账本必须有人声：我替你定的事不能远多于你亲口答过的
  const userAnswered = userAnsweredIds(state);
  const cap = assumptionCap(config, userAnswered.size);
  const perAnswer = config && config.budget && Number.isFinite(config.budget.max_assumptions_per_answer)
    ? config.budget.max_assumptions_per_answer
    : 2;
  if (state.assumptions.length > cap) {
    // 只陈述能被机械判定的事实：数字与上限。谁该被指责，规则没有依据。
    blockers.push({
      rule: 'R6',
      id: 'assumptions',
      why:
        `我替你定了 ${state.assumptions.length} 件事，你亲口答过的领域是 ${userAnswered.size} 个，` +
        `当前上限 ${cap}（每答过 1 个领域放宽 ${perAnswer} 条）。` +
        '两条出路：用 mm ask 把最能改变结果的那几条补成问题；' +
        '如果用户已经明确让你定，用 mm override --reason "<用户原话>" 留痕',
    });
  }

  // R7 关键领域必须有人声：只要我替你定过事，就不能用自己的笔记把关键领域标成"已答"。
  // 例外：标了不适用（na）且有理由的——那是可见的声明，不是冒充的答案，但它会被点名到签字环节。
  const required = requiredUserDomains(config);
  const naCriticalDomains = [];
  for (const id of required) {
    const node = state.terrain.find((t) => t.id === id);
    if (!node) continue; // 这个任务类型没有该领域，跳过
    if (node.state === 'na') {
      naCriticalDomains.push({ id, title: node.title, note: node.note || null });
      continue;
    }
    if (state.assumptions.length === 0) continue;
    if (userAnswered.has(id)) continue;
    const kind = (node.source && node.source.kind) || '缺失';
    blockers.push({
      rule: 'R7',
      id,
      why:
        `关键领域「${node.title}」不是你亲口答的（来源：${kind}）——` +
        '用 mm ask + mm answer 问一次，或从 config.required_user_domains 里挪掉它',
    });
  }

  const ok = blockers.length === 0;
  const high = highRiskItems(state);
  const signed = Boolean(state.approval && state.approval.at);
  const overridden = Boolean(state.override && state.override.at);

  // 政策决定「要不要人点头」
  const needSign = policy === 'strict' ? true : policy === 'graded' ? high.count > 0 : false;

  // auto / graded 自动放行时没有签字环节，「na 关键域要点名」就没有地方挂了。
  // 折进 notice：由适配器在第一次写入后推给模型，让它替用户看见一次；
  // render 里也有一份。这不是阻断，是把「本该被看见」补到没有签字的那条路上。
  const notice =
    !needSign && !overridden && naCriticalDomains.length
      ? [
          `这个任务把 ${naCriticalDomains.length} 个关键领域标成了「不适用」，` +
            `当前政策 ${policy} 不会停下来让你确认：`,
          ...naCriticalDomains.map((d) => `  - ${d.title}（${d.id}）：${d.note || '（缺理由）'}`),
          '按协议：在回复里向用户说明一次（别默认他看见过）；mm render 有完整记录。',
        ].join('\n')
      : null;
  // override 是用户明确的「别问了，直接干」，它连账本未关也一起跳过——
  // 否则 override 在最需要它的场景（用户拒答）里根本没用。但账本状态照实报，
  // 让「跳过了多少」始终可见。
  const gated = !overridden && (!ok || (needSign && !signed));

  const terminal = state.terrain.filter((t) => TERMINAL.has(t.state)).length;

  return {
    ok,
    gated,
    policy,
    needSign,
    signed,
    overridden,
    highRisk: high.count,
    highRiskItems: high,
    blockers,
    notice,
    coverage: { total: state.terrain.length, terminal, open: state.terrain.length - terminal },
    counts: {
      unknowns: state.unknowns.length,
      openUnknowns: state.unknowns.filter((u) => u.status === 'open').length,
      assumptions: state.assumptions.length,
      userAnswered: userAnswered.size,
      evidence: state.evidence.length,
    },
    assumptionCap: cap,
    requiredUserDomains: required,
    missingUserDomains: required.filter((id) => state.terrain.some((t) => t.id === id) && !userAnswered.has(id)),
    naCriticalDomains,
    task: { id: state.task.id, goal: state.task.goal, status: state.task.status },
    status: gated ? 'gated' : 'open',
    reason: gated
      ? !ok
        ? '账本还没关闭'
        : '账本已关闭，但按当前政策需要签字'
      : overridden
        ? '已由 override 放行'
        : '可以开工',
  };
}

/** 给门禁用的判定：只返回能不能干、以及为什么。 */
export function gate(state, config, root) {
  const report = evaluate(state, config, root);
  return {
    gated: report.gated,
    reason: report.gated ? denyReason(report) : null,
    report,
  };
}

export function denyReason(report) {
  const lines = [];
  if (!report.ok) {
    lines.push(`micromanage: 账本还没关闭（${report.blockers.length} 个阻塞项）`);
    for (const b of report.blockers.slice(0, 5)) {
      const label = b.id && b.id !== 'evidence' && b.id !== 'goal' ? `[${b.id}] ` : '';
      lines.push(`  ${label}${b.why}`);
    }
    if (report.blockers.length > 5) lines.push(`  ……还有 ${report.blockers.length - 5} 个（mm status）`);
    lines.push('继续提问并用 mm answer / mm terrain set 记录，或 mm override --reason "<理由>" 明确跳过。');
  } else {
    lines.push(`micromanage: 账本已关闭，政策是 ${report.policy}，需要用户签字才能开工`);
    if (report.highRisk) lines.push(`  有 ${report.highRisk} 个高风险决定，先 mm render 给用户看`);
    lines.push('');
    lines.push('把下面三个动作原样交给用户，让他自己选（不要替他选）：');
    lines.push('  1. 开工                        —— 本项目继续保持每次确认');
    lines.push('  2. 开工，此后风险分级自动放行    —— 从下一个任务起：只有高风险决定才问他');
    lines.push('  3. 开工，此后全自动只记录        —— 从下一个任务起：不再签字，只留账');
    lines.push('');
    lines.push('让用户在终端里跑 mm confirm 自己选（记成用户签字），');
    lines.push('或你代签：mm confirm --choose 1|2|3 --attest agent（记成「agent 代签」）。');
    lines.push('要跳过则 mm override --reason "<理由>"。');
  }
  return lines.join('\n');
}
