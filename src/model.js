// 状态模型：常量、覆盖域播种、id 生成。
// 这里不碰文件系统——纯数据，方便测试。

export const VERSION = 1;

export const TYPES = ['ui-change', 'feature', 'project', 'data', 'integration', 'unknown'];
export const IMPACTS = ['high', 'med', 'low'];
export const TERMINAL = new Set(['answered', 'assumed', 'na']);
export const STATUSES = ['intake', 'probing', 'ready', 'approved', 'executing', 'closed', 'aborted'];

// 通用域：每个任务都要回答。任务类型只追加，不替换——
// 类型化覆盖域负责「这类任务特有的坑」，通用域负责「任何任务都绕不开的四件事」。
const UNIVERSAL = [
  ['what', '是什么、给谁用'],
  ['why', '为什么现在做'],
  ['scope', '改哪些、不改哪些'],
  ['acceptance', '怎么算做完'],
  ['details', '你在乎的细节'],
];

const BY_TYPE = {
  'ui-change': [
    ['look', '"好看"具体指什么'],
    ['platforms', '哪些端、哪些断点'],
  ],
  feature: [
    ['interaction', '和现有行为怎么交互'],
    ['rollback', '出问题怎么退'],
  ],
  project: [
    ['success', '成功长什么样'],
    ['phases', '分期与里程碑'],
  ],
  data: [
    ['source', '数据从哪来'],
    ['precision', '口径与精度'],
  ],
  integration: [
    ['failure', '失败、重试、幂等'],
    ['authz', '鉴权与越权'],
  ],
  unknown: [],
};

export function seedTerrain(type) {
  const extra = BY_TYPE[type] || [];
  return [...UNIVERSAL, ...extra].map(([id, title]) => ({
    id,
    title,
    state: 'open',
    source: null,
    note: null,
  }));
}

export function slugify(goal) {
  const s = String(goal)
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return s || 'task';
}

export function newState({ goal, type, id, seq, now = new Date().toISOString() }) {
  return {
    version: VERSION,
    task: {
      id,
      seq,
      goal: String(goal).trim(),
      type: TYPES.includes(type) ? type : 'unknown',
      status: 'intake',
      created: now,
      noRecon: null,
    },
    terrain: seedTerrain(type),
    unknowns: [],
    evidence: [],
    assumptions: [],
    approval: { at: null, by: null, policy: null, assumptionsShown: 0 },
    override: { at: null, reason: null, throwaway: false },
    history: [{ at: now, event: 'init', detail: String(goal).trim() }],
  };
}

export function nextId(list, prefix) {
  const used = new Set(list.map((x) => x.id));
  let n = 1;
  while (used.has(`${prefix}${n}`)) n += 1;
  return `${prefix}${n}`;
}

export function touch(state, event, detail = null) {
  state.history.push({ at: new Date().toISOString(), event, detail });
  return state;
}
