// 渲染：把账本变成一份第三方能读、能照着做的设计文档。
// 三段式（你要的 / 我看到的 / 我替你定的）是刻意的——它让「谁说的」在文档里无处藏身。

import { TERMINAL } from './model.js';
import { signerLabel } from './confirm.js';

const STATE_LABEL = {
  answered: '已答',
  assumed: '我定了',
  na: '不适用',
  open: '未定',
};

const IMPACT_LABEL = { high: '高', med: '中', low: '低' };

function terrainTable(terrain) {
  const rows = terrain.map((t) => {
    const basis =
      t.state === 'na'
        ? t.note || '（缺原因）'
        : t.state === 'open'
          ? '—'
          : t.source && t.source.kind === 'user'
            ? '你回答的'
            : t.source && t.source.kind === 'assumption'
              ? '我替你定的'
              : t.source && t.source.kind === 'paraphrase'
                ? '你转述的（模型记录）'
                : '依据已记';
    return `| ${t.title} \`${t.id}\` | ${STATE_LABEL[t.state] || t.state} | ${basis} |`;
  });
  return ['| 领域 | 状态 | 依据 |', '|---|---|---|', ...rows].join('\n');
}

export function renderDoc(state, config, report, opts = {}) {
  const now = opts.now || new Date().toISOString();
  const out = [];
  const { task } = state;

  out.push(`# ${task.goal}`, '');
  out.push(
    `> 任务 \`${task.id}\` · ${task.type} · 生成于 ${now}`,
    `> 政策 **${report.policy}** · 门禁 **${report.gated ? '关闭' : '开启'}**` +
      (report.overridden ? ` · **已 override**（${state.override.reason}）` : ''),
    '',
  );

  out.push('## 1. 你要的', '');
  const userAnswers = state.unknowns.filter((u) => u.status === 'answered' && u.resolution);
  if (!userAnswers.length) {
    out.push('（还没有逐条回答的记录——要么这是一个信息完备的任务，要么提问还没开始。）');
  } else {
    for (const u of userAnswers) {
      out.push(`- **${u.question}**`, `  ${u.resolution}`);
    }
  }
  out.push('');

  out.push('## 2. 我在项目里看到的', '');
  if (state.evidence.length) {
    for (const e of state.evidence) out.push(`- \`${e.ref}\`：${e.fact}`);
  } else {
    out.push(`- ${task.noRecon || '（没有侦察记录）'}`);
  }
  out.push('');

  out.push('## 3. 我替你定的', '');
  if (!state.assumptions.length) {
    out.push('没有。');
  } else {
    out.push('这些不是你确认过的，是我基于前面两节做的决定。可以逐条推翻。', '');
    out.push('| 内容 | 理由 | 影响 |', '|---|---|---|');
    for (const a of state.assumptions) {
      out.push(`| ${a.claim} | ${a.why} | ${IMPACT_LABEL[a.impact] || a.impact} |`);
    }
  }
  out.push('');

  out.push('## 4. 覆盖域', '');
  out.push(terrainTable(state.terrain), '');

  const dropped = state.unknowns.filter((u) => u.status === 'dropped');
  const assumed = state.unknowns.filter((u) => u.status === 'assumed');
  out.push('## 5. 降级处理与残余风险', '');
  if (!dropped.length && !assumed.length && !report.highRisk) {
    out.push('没有。');
  } else {
    for (const u of dropped) out.push(`- 已放弃追问：**${u.question}** —— ${u.resolution || '（缺理由）'}`);
    for (const u of assumed) out.push(`- 我没问就替你定了：**${u.question}** —— ${u.resolution || '（缺理由）'}`);
    if (report.highRisk) {
      out.push(`- **高风险决定 ${report.highRisk} 项**：见第 3 节标「高」的条目与上面的降级项。`);
    }
  }
  out.push('');

  out.push('## 6. 门禁状态', '');
  out.push(`- 账本：${report.ok ? '已关闭' : `未关闭（${report.blockers.length} 个阻塞项）`}`);
  out.push(
    `- 人声：你亲口答过 ${report.counts.userAnswered} 个领域 · 我替你定了 ${state.assumptions.length} 条` +
      `（上限 ${report.assumptionCap}）`,
  );
  if (report.naCriticalDomains && report.naCriticalDomains.length) {
    const names = report.naCriticalDomains
      .map((d) => `${d.id}（${d.title}）`)
      .join('、');
    out.push(`- 关键域被判不适用：${names}`);
    for (const d of report.naCriticalDomains) {
      out.push(`  - ${d.title}：${d.note || '（缺理由）'}`);
    }
  }
  out.push(`- 政策：${report.policy}${report.needSign ? '（本任务需要签字）' : '（本任务不需要签字）'}`);
  out.push(`- 签字：${report.signed ? `${state.approval.at} —— ${signerLabel(state.approval.by)}` : '未签'}`);
  if (report.overridden) {
    const who = state.override.by ? signerLabel(state.override.by) : '来源未记';
    out.push(`- override：${state.override.at} —— ${state.override.reason}（由 ${who}）`);
  }
  if (!report.ok) {
    out.push('', '阻塞项：');
    for (const b of report.blockers) out.push(`- [${b.rule}] ${b.id ?? ''} ${b.why}`);
  }
  out.push('');

  return out.join('\n');
}
