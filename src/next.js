// 下一步该做什么：确定性排序，让模型不用自己判断优先级。
// 只读 state 是不够的——R6/R7 这类「账本还没关」的判定也在 report 里，
// 不接进来的话，next 会在门禁关着的时候让你去签字。

import { TERMINAL } from './model.js';

const ORDER = { high: 0, med: 1, low: 2 };

/** 把一条 blocker 翻译成一个可执行动作。R1/R2 由上面的循环覆盖，不重复。 */
function blockerStep(b) {
  switch (b.rule) {
    case 'R6':
      return {
        kind: 'fix',
        rule: 'R6',
        text: b.why,
        cmd: 'mm ask <领域> "<把最贵的那条假设改写成的问题>"  或  mm override --reason "<用户原话，逐字引用>"',
      };
    case 'R7':
      return {
        kind: 'fix',
        rule: 'R7',
        id: b.id,
        text: b.why,
        cmd: `mm ask ${b.id} "<这个领域要问的问题>"  然后  mm answer uN "<用户原话>"`,
      };
    case 'R5':
      return {
        kind: 'fix',
        rule: 'R5',
        id: b.id,
        text: b.why,
        cmd: 'mm evidence add <真实存在的路径> "<事实>"',
      };
    case 'R4':
      return {
        kind: 'fix',
        rule: 'R4',
        id: b.id,
        text: b.why,
        cmd: 'mm evidence none --reason "<为什么不能侦察>"',
      };
    default:
      return { kind: 'fix', rule: b.rule, id: b.id, text: b.why, cmd: '—' };
  }
}

export function nextSteps(state, report = null) {
  const steps = [];

  const open = state.unknowns
    .filter((u) => u.status === 'open' && u.blocking)
    .sort((a, b) => (ORDER[a.impact] ?? 3) - (ORDER[b.impact] ?? 3) || a.id.localeCompare(b.id));
  for (const u of open) {
    steps.push({
      kind: 'ask',
      id: u.id,
      impact: u.impact,
      text: u.question,
      cmd: `mm answer ${u.id} "<答案>"`,
    });
  }

  for (const t of state.terrain) {
    if (TERMINAL.has(t.state)) continue;
    steps.push({
      kind: 'terrain',
      id: t.id,
      text: t.title,
      cmd: `mm terrain set ${t.id} answered --note "<依据>"`,
    });
  }

  // 账本层面的阻塞（R6/R7/R5/R4…）：门禁关着的时候，唯一正确的下一步是修它，
  // 而不是签字——照旧打「签字」会让人在原地打转。
  const blockers = report && Array.isArray(report.blockers) ? report.blockers : [];
  for (const b of blockers) {
    if (b.rule === 'R1' || b.rule === 'R2') continue;
    steps.push(blockerStep(b));
  }

  if (!steps.length) {
    // 门禁已经开着（auto / graded 自动放行，或已 override）就别再让人去签字——
    // 这是同一个 P0 的另一半：判定说"可以干"，引导却指向"去签字"。
    const done =
      (report && report.gated === false) ||
      Boolean(state.approval && state.approval.at) ||
      Boolean(state.override && state.override.at);
    steps.push(
      done
        ? { kind: 'done', text: '门禁已开，可以开工', cmd: '—' }
        : {
            kind: 'confirm',
            text: '账本已关闭：先让用户三选一（1 保持 / 2 分级 / 3 全自动）',
            cmd: 'mm confirm  然后  mm confirm --choose 1|2|3',
          },
    );
  }

  return steps;
}

export function renderSteps(steps) {
  if (!steps.length) return '没有待办。';
  const lines = [`还有 ${steps.length} 步：`];
  steps.forEach((s, i) => {
    const tag =
      s.kind === 'ask'
        ? `问 ${s.id}${s.impact === 'high' ? '！' : ''}`
        : s.kind === 'terrain'
          ? '补领域'
          : s.kind === 'fix'
            ? `修 ${s.rule}`
            : s.kind === 'done'
              ? '就绪'
              : '签字';
    lines.push(`${i + 1}. [${tag}] ${s.text}`);
    lines.push(`   ${s.cmd}`);
  });
  return lines.join('\n');
}
