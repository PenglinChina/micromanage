// 测试：判据、状态机、CLI、DSH 适配器契约。
// 只用 node:test + assert，零依赖。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { signChannel, signerLabel } from '../src/confirm.js';
import { lockFile } from '../src/store.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'src', 'cli.js');

function project() {
  const dir = mkdtempSync(path.join(tmpdir(), 'mm-test-'));
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  writeFileSync(path.join(dir, 'src', 'login.ts'), 'export const x = 1;\n');
  return dir;
}

function mm(cwd, ...args) {
  const res = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8' });
  return { code: res.status, out: res.stdout || '', err: res.stderr || '' };
}

function checkJson(cwd) {
  const res = mm(cwd, 'check', '--json');
  return { code: res.code, report: JSON.parse(res.out) };
}

/** 把覆盖域全部关掉（标 na），让测试聚焦在别处。 */
function closeAllTerrain(cwd, note = 'test') {
  const list = mm(cwd, 'terrain', 'list').out.trim().split('\n').filter(Boolean);
  const ids = list.map((line) => line.split('\t')[0]);
  const res = mm(cwd, 'terrain', 'na', ids.join(','), '--note', note);
  assert.equal(res.code, 0, res.err);
  return ids;
}

/** 关掉 R7（关键领域必须人声），让用例只测它自己那条规则。 */
function disableR7(cwd) {
  const cfgPath = path.join(cwd, '.micromanage', 'config.json');
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  cfg.required_user_domains = [];
  writeFileSync(cfgPath, JSON.stringify(cfg));
}

/** 用 mm ask + mm answer 把某个领域变成「用户亲口答过的」。 */
function answerDomain(cwd, id, question, resolution) {
  mm(cwd, 'ask', id, question, '--impact', 'low', '--nonblocking');
  const st = JSON.parse(readFileSync(path.join(cwd, '.micromanage', 'state.json'), 'utf8'));
  const uid = `u${(st.unknowns || []).length}`;
  const res = mm(cwd, 'answer', uid, resolution);
  assert.equal(res.code, 0, res.err);
}

test('init 按任务类型播种覆盖域', () => {
  const dir = project();
  assert.equal(mm(dir, 'init', '把登录页做得好看点', '--type', 'ui-change').code, 0);
  const list = mm(dir, 'terrain', 'list').out;
  assert.match(list, /what/);
  assert.match(list, /look/);
  assert.match(list, /platforms/);
});

test('未知类型被拒绝', () => {
  const dir = project();
  const res = mm(dir, 'init', 'x', '--type', 'nope');
  assert.equal(res.code, 1);
  assert.match(res.err, /未知类型/);
});

test('刚立项时账本未关，门禁拦截', () => {
  const dir = project();
  mm(dir, 'init', '把登录页做得好看点', '--type', 'ui-change');
  const { code, report } = checkJson(dir);
  assert.equal(code, 2);
  assert.equal(report.ok, false);
  assert.equal(report.gated, true);
  assert.ok(report.blockers.some((b) => b.rule === 'R1'));
});

test('没有侦察也没有说明 → R4 阻塞', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  const { report } = checkJson(dir);
  assert.ok(report.blockers.some((b) => b.rule === 'R4'));
});

test('evidence none --reason 可以解除 R4', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '空项目，无代码可读');
  const { report } = checkJson(dir);
  assert.equal(report.ok, true);
});

test('证据指向不存在的路径 → R5 阻塞', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'add', 'src/不存在.ts', '我看到了');
  const { report } = checkJson(dir);
  assert.ok(report.blockers.some((b) => b.rule === 'R5'));
});

test('na 必须写原因', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  const res = mm(dir, 'terrain', 'set', 'what', 'na');
  assert.equal(res.code, 1);
  assert.match(res.err, /必须写原因/);
});

test('阻塞未知项挡住门禁，drop 后放行账本', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  mm(dir, 'ask', 'what', '这是给谁用的？', '--impact', 'high');
  let { report } = checkJson(dir);
  assert.equal(report.ok, false);
  assert.ok(report.blockers.some((b) => b.rule === 'R2'));

  mm(dir, 'drop', 'u1', '--reason', '用户说随便');
  ({ report } = checkJson(dir));
  assert.equal(report.ok, true);
});

test('answer 会把领域记为已答', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  mm(dir, 'ask', 'what', '给谁用？', '--impact', 'high');
  mm(dir, 'answer', 'u1', '内部员工');
  const terrain = mm(dir, 'terrain', 'list').out;
  assert.match(terrain, /^what\tanswered/m);
});

test('strict：账本关了也要签字', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  let { code, report } = checkJson(dir);
  assert.equal(report.ok, true);
  assert.equal(report.needSign, true);
  assert.equal(code, 2);

  assert.equal(mm(dir, 'confirm', '--choose', '1', '--attest', 'agent').code, 0);
  ({ code, report } = checkJson(dir));
  assert.equal(code, 0);
  assert.equal(report.gated, false);
  assert.equal(report.signed, true);
});

test('账本未关时 confirm 被拒绝（退出码 2）', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  const res = mm(dir, 'confirm');
  assert.equal(res.code, 2);
  assert.match(res.err, /还没关闭/);
});

test('graded：无高风险自动放行', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  mm(dir, 'policy', '--set', 'graded');
  const { code, report } = checkJson(dir);
  assert.equal(report.policy, 'graded');
  assert.equal(report.gated, false);
  assert.equal(code, 0);
});

test('graded：高风险假设要求签字', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  disableR7(dir);
  mm(dir, 'policy', '--set', 'graded');
  mm(dir, 'assume', '用 localStorage', '--why', '后端不支持 cookie', '--impact', 'high');
  const { code, report } = checkJson(dir);
  assert.equal(report.ok, true);
  assert.equal(report.needSign, true);
  assert.equal(code, 2);
});

test('auto：不再要求签字', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  disableR7(dir);
  mm(dir, 'assume', '随便定', '--why', '用户让我定', '--impact', 'high');
  mm(dir, 'policy', '--set', 'auto');
  const { code } = checkJson(dir);
  assert.equal(code, 0);
});

test('R6：0 个用户答案时最多允许 1 条假设', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  disableR7(dir);
  mm(dir, 'assume', '一', '--why', 'r');
  let { report } = checkJson(dir);
  assert.equal(report.ok, true, '1 条假设应当放行');

  mm(dir, 'assume', '二', '--why', 'r');
  ({ report } = checkJson(dir));
  assert.equal(report.ok, false);
  assert.equal(report.counts.userAnswered, 0);
  assert.ok(report.blockers.some((b) => b.rule === 'R6'));
});

test('R6：每答过 1 个领域放宽 2 条假设，越界照样拦', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  mm(dir, 'ask', 'what', '给谁用？', '--impact', 'high');
  mm(dir, 'answer', 'u1', '内部员工');
  disableR7(dir);
  mm(dir, 'assume', '一', '--why', 'r');
  mm(dir, 'assume', '二', '--why', 'r');
  let { report } = checkJson(dir);
  assert.equal(report.assumptionCap, 2);
  assert.equal(report.ok, true, '1 个答案 → 上限 2');

  mm(dir, 'assume', '三', '--why', 'r');
  ({ report } = checkJson(dir));
  assert.equal(report.ok, false);
  assert.ok(report.blockers.some((b) => b.rule === 'R6'));
});

test('R6：上限可按配置放宽', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  const cfgPath = path.join(dir, '.micromanage', 'config.json');
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  cfg.budget = { ...cfg.budget, max_assumptions_when_no_answer: 3 };
  cfg.required_user_domains = [];
  writeFileSync(cfgPath, JSON.stringify(cfg));

  for (const claim of ['一', '二', '三']) mm(dir, 'assume', claim, '--why', 'r');
  const { report } = checkJson(dir);
  assert.equal(report.assumptionCap, 3);
  assert.equal(report.ok, true);
});

test('answer 之后 terrain set answered 不会把来源降级', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  mm(dir, 'ask', 'what', '给谁用？', '--impact', 'high');
  mm(dir, 'answer', 'u1', '内部员工');
  mm(dir, 'terrain', 'set', 'what', 'answered', '--note', '补一句依据');
  const st = JSON.parse(readFileSync(path.join(dir, '.micromanage', 'state.json'), 'utf8'));
  assert.equal(st.terrain.find((t) => t.id === 'what').source.kind, 'user');
});

test('历史账本：地形来源被覆盖成 note 时，仍按 answered 未知项计入人声', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  mm(dir, 'ask', 'what', '给谁用？', '--impact', 'high');
  mm(dir, 'answer', 'u1', '内部员工');
  const stPath = path.join(dir, '.micromanage', 'state.json');
  const st = JSON.parse(readFileSync(stPath, 'utf8'));
  st.terrain.find((t) => t.id === 'what').source = { kind: 'note' };
  writeFileSync(stPath, JSON.stringify(st));
  const { report } = checkJson(dir);
  assert.equal(report.counts.userAnswered, 1);
});

test('R7：定了事，关键领域却是我自己的笔记 → 阻塞', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  mm(dir, 'terrain', 'set', 'what', 'answered', '--note', '我以为的答案');
  mm(dir, 'terrain', 'set', 'scope', 'answered', '--note', '我以为的范围');
  mm(dir, 'assume', '随便定', '--why', 'r');
  const { report } = checkJson(dir);
  assert.equal(report.ok, false);
  const ids = report.blockers
    .filter((b) => b.rule === 'R7')
    .map((b) => b.id)
    .sort((a, b) => a.localeCompare(b));
  assert.deepEqual(ids, ['scope', 'what']);
});

test('R7：what 与 scope 都问过才放行', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  answerDomain(dir, 'what', '给谁用？', '内部员工');
  answerDomain(dir, 'scope', '改哪些？', '只改登录页');
  mm(dir, 'assume', '随便定', '--why', 'r');
  const { report } = checkJson(dir);
  assert.equal(report.ok, true);
  assert.deepEqual(report.missingUserDomains, []);
});

test('R7：一个假设都没有的小任务不受影响', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  const { report } = checkJson(dir);
  assert.equal(report.ok, true);
});

test('R7：可以把关键领域清单配空来关掉', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  disableR7(dir);
  mm(dir, 'assume', '随便定', '--why', 'r');
  const { report } = checkJson(dir);
  assert.equal(report.ok, true);
  assert.deepEqual(report.requiredUserDomains, []);
});

test('R7：来源被覆盖成 note，但留有 answered 时仍算人声', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  answerDomain(dir, 'what', '给谁用？', '内部员工');
  answerDomain(dir, 'scope', '改哪些？', '只改登录页');
  const stPath = path.join(dir, '.micromanage', 'state.json');
  const st = JSON.parse(readFileSync(stPath, 'utf8'));
  for (const t of st.terrain) if (t.source && t.source.kind === 'user') t.source = { kind: 'note' };
  writeFileSync(stPath, JSON.stringify(st));
  mm(dir, 'assume', '随便定', '--why', 'r');
  const { report } = checkJson(dir);
  assert.equal(report.ok, true);
});

test('confirm 会报出签的是几条假定的账本', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  disableR7(dir);
  mm(dir, 'assume', '用 localStorage', '--why', 'r');
  const res = mm(dir, 'confirm', '--choose', '1', '--attest', 'agent');
  assert.equal(res.code, 0);
  assert.match(res.out, /1 条「我替你定的」/);
});

test('confirm --then 从下一个任务起生效，不污染当前任务', () => {
  const dir = project();
  mm(dir, 'init', '任务一', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  assert.equal(mm(dir, 'confirm', '--then', 'graded', '--attest', 'agent').code, 0);

  let { report } = checkJson(dir);
  assert.equal(report.policy, 'strict', '当前任务仍是 strict');

  mm(dir, 'close');
  mm(dir, 'init', '任务二', '--type', 'unknown');
  ({ report } = checkJson(dir));
  assert.equal(report.policy, 'graded', '下一个任务才是 graded');
});

test('override 开门并留痕', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  assert.equal(mm(dir, 'check', '--gate').code, 2);
  assert.equal(mm(dir, 'override', '--reason', '用户赶时间', '--attest', 'agent').code, 0);
  assert.equal(mm(dir, 'check', '--gate').code, 0);
  const status = mm(dir, 'status').out;
  assert.match(status, /override/);
  assert.match(status, /用户赶时间/);
});

test('override 在渲染文档里可见', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  mm(dir, 'override', '--reason', '赶时间', '--attest', 'agent');
  const doc = mm(dir, 'render').out;
  assert.match(doc, /override/);
  assert.match(doc, /赶时间/);
});

test('render 是三段式', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  const doc = mm(dir, 'render').out;
  assert.match(doc, /## 1\. 你要的/);
  assert.match(doc, /## 2\. 我在项目里看到的/);
  assert.match(doc, /## 3\. 我替你定的/);
});

test('next 把 high 排在 med 前面', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  mm(dir, 'ask', 'what', '低优先级？', '--impact', 'med', '--blocking');
  mm(dir, 'ask', 'why', '高优先级？', '--impact', 'high');
  const steps = JSON.parse(mm(dir, 'next', '--json').out);
  assert.equal(steps[0].id, 'u2');
});

test('policy --set 立刻生效', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  assert.equal(mm(dir, 'policy', '--set', 'auto').code, 0);
  assert.equal(checkJson(dir).code, 0);
});

test('close 归档并清空活动任务', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  assert.equal(mm(dir, 'close').code, 0);
  const status = mm(dir, 'status').out;
  assert.match(status, /没有进行中的任务/);
});

test('DSH 适配器：门禁开时 deny，签字后放行，并注册技能', async () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');

  const { apply } = await import(pathToFileURL(path.join(HERE, '..', 'index.js')).href);
  const handlers = {};
  const registered = [];
  const ctx = {
    on(event, fn) {
      (handlers[event] ||= []).push(fn);
    },
    inject(deps, cb) {
      if (!deps.includes('skills')) return;
      cb({
        effect(fn) {
          const dispose = fn();
          return typeof dispose === 'function' ? dispose : () => {};
        },
        skills: {
          register(def) {
            registered.push(def);
            return () => {};
          },
        },
      });
    },
  };

  apply(ctx, { gate: true });
  assert.equal(registered.length, 1, '技能应被注册');
  assert.equal(registered[0].name, 'micromanage');

  const pre = handlers['tools/pre-execute'][0];
  const exec = { name: 'write', arguments: { file_path: path.join(dir, 'src', 'login.ts') } };
  let passed = false;
  const next = async () => {
    passed = true;
    return { ok: true };
  };

  const denied = await pre(exec, next);
  assert.equal(passed, false, '门禁开时不应调用 next');
  assert.equal(denied.kind, 'deny');
  assert.match(denied.reason, /账本还没关闭/);

  // 签字后再试：应放行
  const list = mm(dir, 'terrain', 'list').out.trim().split('\n').map((l) => l.split('\t')[0]);
  mm(dir, 'terrain', 'na', list.join(','), '--note', 'test');
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  mm(dir, 'confirm', '--choose', '1', '--attest', 'agent');

  const result = await pre(exec, next);
  assert.equal(passed, true, '签字后应放行');
  assert.equal(result.ok, true);
});

// —— Claude Code 适配器：直接跑 hook 脚本，验证 shell 层的契约 ——

const HOOKS = path.join(HERE, '..', 'hooks');

function runHook(name, { cwd, payload = '' }) {
  const res = spawnSync('bash', [path.join(HOOKS, name)], { cwd, input: payload, encoding: 'utf8' });
  return { code: res.status, out: res.stdout || '', err: res.stderr || '' };
}

test('CC SessionStart 注入协议', () => {
  const dir = project();
  const res = runHook('session-start', { cwd: dir });
  assert.equal(res.code, 0);
  const payload = JSON.parse(res.out);
  assert.equal(payload.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(payload.hookSpecificOutput.additionalContext, /micromanage/);
  assert.match(payload.hookSpecificOutput.additionalContext, /EXTREMELY_IMPORTANT/);
});

test('CC PreToolUse：账本没关时 exit 2 并给出理由', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  const payload = JSON.stringify({ cwd: dir, tool_name: 'Write', tool_input: { file_path: path.join(dir, 'a.ts') } });
  const res = runHook('pre-tool-use', { cwd: dir, payload });
  assert.equal(res.code, 2);
  assert.match(res.err, /账本还没关闭/);
});

test('CC PreToolUse：签字后放行', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  mm(dir, 'confirm', '--choose', '1', '--attest', 'agent');
  const payload = JSON.stringify({ cwd: dir });
  const res = runHook('pre-tool-use', { cwd: dir, payload });
  assert.equal(res.code, 0, res.err);
});

test('裸 confirm 只摆三个选项，不签字', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  const res = mm(dir, 'confirm');
  assert.equal(res.code, 2, '没给选择时不能签字');
  assert.match(res.out, /1\. 开工/);
  assert.match(res.out, /2\. 开工，此后风险分级自动放行/);
  assert.match(res.out, /3\. 开工，此后全自动只记录/);
  assert.match(res.out, /不要替他选/);
  assert.equal(checkJson(dir).report.signed, false);
});

test('--choose 2 签字并从下一个任务起 graded', () => {
  const dir = project();
  mm(dir, 'init', '任务一', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  assert.equal(mm(dir, 'confirm', '--choose', '2', '--attest', 'agent').code, 0);
  assert.equal(checkJson(dir).report.policy, 'strict', '当前任务仍是 strict');

  mm(dir, 'close');
  mm(dir, 'init', '任务二', '--type', 'unknown');
  assert.equal(checkJson(dir).report.policy, 'graded');
});

test('--choose 3 之后全自动', () => {
  const dir = project();
  mm(dir, 'init', '任务一', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  mm(dir, 'confirm', '--choose', '3', '--attest', 'agent');
  mm(dir, 'close');
  mm(dir, 'init', '任务二', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  assert.equal(checkJson(dir).code, 0, 'auto 下不需要签字');
});

test('非法选择被拒绝', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  const res = mm(dir, 'confirm', '--choose', '9', '--attest', 'agent');
  assert.equal(res.code, 1);
  assert.match(res.err, /1 \/ 2 \/ 3/);
});

test('签字前的门禁文案也带着三个选项', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  const res = mm(dir, 'check', '--gate');
  assert.equal(res.code, 2);
  assert.match(res.err, /1\. 开工/);
  assert.match(res.err, /2\. 开工，此后风险分级自动放行/);
  assert.match(res.err, /3\. 开工，此后全自动只记录/);
  assert.match(res.err, /不要替他选/);
});

test('P0：R6 阻塞时 next 给的是修法，不是签字', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  disableR7(dir);
  mm(dir, 'assume', '一', '--why', 'r');
  mm(dir, 'assume', '二', '--why', 'r');
  const out = mm(dir, 'next').out;
  assert.match(out, /修 R6/);
  assert.doesNotMatch(out, /\[签字\]/);
});

test('P0：R7 阻塞时 next 点名那个领域', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  mm(dir, 'terrain', 'set', 'what', 'answered', '--note', '我以为的答案');
  mm(dir, 'assume', '一', '--why', 'r');
  const out = mm(dir, 'next').out;
  assert.match(out, /修 R7/);
  assert.match(out, /what/);
  assert.match(out, /mm ask what/);
});

test('P1：R7 跳过 na，但签字提示会点名', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir); // what / scope 都标成 na，带理由
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  mm(dir, 'assume', '一', '--why', 'r');
  const { report } = checkJson(dir);
  assert.equal(report.ok, true, 'na 不该被当成冒充的答案');
  assert.equal(report.naCriticalDomains.length, 2);
  const res = mm(dir, 'confirm'); // 不带 --choose：只摆选项
  assert.equal(res.code, 2);
  assert.match(res.out, /被判定为「不适用」/);
  assert.match(res.out, /是什么、给谁用/);
});

test('P2：--via user 被拒绝', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  const res = mm(dir, 'terrain', 'set', 'what', 'answered', '--via', 'user', '--note', '用户说过');
  assert.equal(res.code, 1);
  assert.match(res.err, /已废弃/);
});

test('P2：paraphrase 不满足 R7', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  mm(dir, 'terrain', 'set', 'what', 'answered', '--via', 'paraphrase', '--note', '用户在某处说过');
  mm(dir, 'assume', '一', '--why', 'r');
  const { report } = checkJson(dir);
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.blockers.filter((b) => b.rule === 'R7').map((b) => b.id),
    ['what'],
  );
});

test('P0：reopen 把归档任务放回活动位', () => {
  const dir = project();
  mm(dir, 'init', '任务一', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  assert.equal(mm(dir, 'confirm', '--choose', '1', '--attest', 'agent').code, 0);
  assert.equal(mm(dir, 'close').code, 0);
  assert.match(mm(dir, 'status').out, /没有进行中的任务/);

  const res = mm(dir, 'reopen', '1');
  assert.equal(res.code, 0, res.err);
  assert.match(res.out, /已恢复/);
  const st = JSON.parse(readFileSync(path.join(dir, '.micromanage', 'state.json'), 'utf8'));
  assert.match(st.task.id, /任务一$/);
  assert.equal(st.archivedAt, undefined);
});

test('P0：有活动任务时 reopen 拒绝，--force 才覆盖', () => {
  const dir = project();
  mm(dir, 'init', '任务一', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  mm(dir, 'close');
  mm(dir, 'init', '任务二', '--type', 'unknown');
  assert.equal(mm(dir, 'reopen', '1').code, 1);
  assert.equal(mm(dir, 'reopen', '1', '--force').code, 0);
  const st = JSON.parse(readFileSync(path.join(dir, '.micromanage', 'state.json'), 'utf8'));
  assert.match(st.task.id, /任务一$/);
});

// —— 生命周期命令（init --force / reopen）的失败分支 ——

test('init --force 覆盖前会归档旧任务', () => {
  const dir = project();
  mm(dir, 'init', '任务一', '--type', 'unknown');
  mm(dir, 'ask', 'what', '给谁用？', '--impact', 'high');
  const res = mm(dir, 'init', '任务二', '--type', 'unknown', '--force');
  assert.equal(res.code, 0, res.err);
  assert.match(res.out, /已归档/);

  const list = mm(dir, 'reopen').out;
  assert.match(list, /任务一/);
  const st = JSON.parse(readFileSync(path.join(dir, '.micromanage', 'state.json'), 'utf8'));
  assert.match(st.task.id, /任务二$/);
});

test('reopen 目标不存在时，活动任务原地不动', () => {
  const dir = project();
  mm(dir, 'init', '任务一', '--type', 'unknown');
  mm(dir, 'close');
  mm(dir, 'init', '任务二', '--type', 'unknown');

  const before = JSON.parse(readFileSync(path.join(dir, '.micromanage', 'state.json'), 'utf8')).task.id;
  const res = mm(dir, 'reopen', 'nope', '--force');
  assert.equal(res.code, 1);

  const after = JSON.parse(readFileSync(path.join(dir, '.micromanage', 'state.json'), 'utf8')).task.id;
  assert.equal(after, before, '失败时活动任务不能被归档掉');
  assert.match(mm(dir, 'reopen').out, /任务一/, '归档里仍应是任务一');
});

test('reopen 成功后归档条目被移除', () => {
  const dir = project();
  mm(dir, 'init', '任务一', '--type', 'unknown');
  mm(dir, 'close');
  assert.equal(mm(dir, 'reopen', '1').code, 0);
  assert.match(mm(dir, 'reopen').out, /没有归档任务/, '同一个任务不能既是活动又是可恢复');
});

test('reopen 前缀不唯一时报错，不猜', () => {
  const dir = project();
  mm(dir, 'init', '任务一', '--type', 'unknown');
  mm(dir, 'close');
  mm(dir, 'init', '任务二', '--type', 'unknown');
  mm(dir, 'close');
  const res = mm(dir, 'reopen', '00');
  assert.equal(res.code, 1);
  assert.match(res.err, /前缀/);
});

test('转述来源在渲染文档里可见', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  mm(dir, 'terrain', 'set', 'what', 'answered', '--via', 'paraphrase', '--note', '用户口头说过');
  assert.match(mm(dir, 'render').out, /你转述的/);
});

test('不需要签字的政策下，status 不承诺「签字时点名」', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  mm(dir, 'policy', '--set', 'auto');
  const out = mm(dir, 'status').out;
  assert.match(out, /关键域/);
  assert.doesNotMatch(out, /签字时会再点一次名/);
  assert.match(out, /当前政策不签字/);
});

// —— 签字通道：只有真终端能记 user ——

test('signChannel：交互终端记 user，忽略 attest', () => {
  const r = signChannel({ interactive: true, attest: undefined });
  assert.deepEqual([r.ok, r.by, r.channel], [true, 'user', 'tty']);
  const r2 = signChannel({ interactive: true, attest: 'agent' });
  assert.equal(r2.by, 'user', '终端优先');
});

test('signChannel：非终端不 attest 就拒签', () => {
  const r = signChannel({ interactive: false, attest: undefined });
  assert.equal(r.ok, false);
  assert.match(r.reason, /不是 TTY/);
});

test('signChannel：--attest agent 记 agent', () => {
  const r = signChannel({ interactive: false, attest: 'agent' });
  assert.deepEqual([r.ok, r.by, r.channel], [true, 'agent', 'attested']);
});

test('signChannel：不能自证是用户', () => {
  assert.equal(signChannel({ interactive: false, attest: 'user' }).ok, false);
  assert.equal(signChannel({ interactive: false, attest: true }).ok, false);
});

test('CLI：非终端不带 --attest 时拒绝签字', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  const res = mm(dir, 'confirm', '--choose', '1');
  assert.equal(res.code, 1);
  assert.match(res.err, /不是 TTY/);
  assert.equal(checkJson(dir).report.signed, false);
});

test('CLI：代签会记成 agent，不是用户', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  const res = mm(dir, 'confirm', '--choose', '1', '--attest', 'agent');
  assert.equal(res.code, 0, res.err);
  assert.match(res.out, /agent 代签/);

  const st = JSON.parse(readFileSync(path.join(dir, '.micromanage', 'state.json'), 'utf8'));
  assert.equal(st.approval.by, 'agent');
  assert.equal(st.approval.channel, 'attested');

  const status = mm(dir, 'status').out;
  assert.match(status, /签字：.*agent 代签/);
  assert.equal(signerLabel('user'), '你（终端确认）');
});

// —— 自动放行时，na 关键域必须被看见一次 ——

test('notice：auto 下 na 关键域进 notice，不阻断', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  mm(dir, 'policy', '--set', 'auto');
  const { code, report } = checkJson(dir);
  assert.equal(code, 0, 'auto 不该被 na 阻断');
  assert.ok(report.notice, 'notice 应存在');
  assert.match(report.notice, /不适用/);
  assert.match(report.notice, /what/);
});

test('notice：strict 下不重复提示（签字环节已经点名）', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  const { report } = checkJson(dir);
  assert.equal(report.notice, null);
});

test('DSH 反馈层：自动放行的 na 提示每个任务只推一次', async () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  mm(dir, 'policy', '--set', 'auto');

  const { apply } = await import(pathToFileURL(path.join(HERE, '..', 'index.js')).href);
  const handlers = {};
  const ctx = {
    on(event, fn) {
      (handlers[event] ||= []).push(fn);
    },
    inject() {},
  };
  apply(ctx, { gate: true });

  const post = handlers['tools/post-execute'][0];
  const exec = { name: 'write', arguments: { file_path: path.join(dir, 'src', 'a.ts') } };
  const next = async () => ({ ok: true });

  const first = await post(exec, { isError: false }, next);
  assert.equal(first.additionalContexts.length, 1, '第一次应提示');
  assert.match(first.additionalContexts[0].content[0].text, /不适用/);

  const second = await post(exec, { isError: false }, next);
  assert.equal((second.additionalContexts || []).length, 0, '第二次不该重复');
});

test('auto 下 next 不该再让人签字', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  mm(dir, 'policy', '--set', 'auto');

  assert.equal(mm(dir, 'check', '--gate').code, 0, '门禁应已开');
  const steps = JSON.parse(mm(dir, 'next', '--json').out);
  assert.equal(steps[0].kind, 'done', '应是「就绪」，不是「签字」');

  const status = mm(dir, 'status').out;
  assert.doesNotMatch(status, /\[签字\]/);
  assert.match(status, /门禁：开启/);
});

// —— override 门槛 / 统计 / 序号防护 / 并发锁 ——

test('override 也要走签字通道', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');

  const denied = mm(dir, 'override', '--reason', '用户说别问了');
  assert.equal(denied.code, 1);
  assert.match(denied.err, /不是 TTY/);

  const ok = mm(dir, 'override', '--reason', '用户说别问了', '--attest', 'agent');
  assert.equal(ok.code, 0, ok.err);
  const st = JSON.parse(readFileSync(path.join(dir, '.micromanage', 'state.json'), 'utf8'));
  assert.equal(st.override.by, 'agent');
  assert.equal(st.override.channel, 'attested');
  assert.match(mm(dir, 'status').out, /由 agent 代签/);
});

test('stats 把账本变成数字', () => {
  const dir = project();
  mm(dir, 'init', '任务一', '--type', 'unknown');
  mm(dir, 'ask', 'what', '给谁用？', '--impact', 'high');
  mm(dir, 'answer', 'u1', '内部');
  mm(dir, 'close');
  mm(dir, 'init', '任务二', '--type', 'unknown');
  mm(dir, 'close');

  const out = JSON.parse(mm(dir, 'stats', '--json').out);
  assert.equal(out.summary.tasks, 2);
  assert.equal(out.tasks.length, 2);
  assert.ok(out.summary.avgQuestions >= 0);
  assert.ok(out.summary.policies.strict >= 1);
});

test('config 丢失后新任务序号不与归档相撞', () => {
  const dir = project();
  mm(dir, 'init', '任务一', '--type', 'unknown');
  mm(dir, 'close');
  // 模拟 config 丢失/被手改小
  writeFileSync(path.join(dir, '.micromanage', 'config.json'), JSON.stringify({ version: 1 }));
  mm(dir, 'init', '任务二', '--type', 'unknown');
  const st = JSON.parse(readFileSync(path.join(dir, '.micromanage', 'state.json'), 'utf8'));
  assert.equal(st.task.seq, 2, '应从归档最大 seq 续号');
});

test('另一个活进程持锁时拒绝写，--force 可接管', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  writeFileSync(
    lockFile(dir),
    JSON.stringify({ pid: process.pid, host: 'test', at: new Date().toISOString() }),
  );

  const blocked = mm(dir, 'ask', 'what', '给谁用？', '--impact', 'high');
  assert.equal(blocked.code, 1);
  assert.match(blocked.err, /另一个进程/);
  assert.match(blocked.err, /--break-lock/, '拒绝消息必须指向真正能接管的旗标');
  assert.doesNotMatch(blocked.err, /加 --force/, '不能把人往 --force 上引（它不管锁）');
  assert.match(mm(dir, 'status').out, /锁：pid/);

  // --force 不该顺带接管锁
  const wrongFlag = mm(dir, 'ask', 'what', '给谁用？', '--impact', 'high', '--force');
  assert.equal(wrongFlag.code, 1, '--force 只管覆盖任务，不管锁');

  const forced = mm(dir, 'ask', 'what', '给谁用？', '--impact', 'high', '--break-lock');
  assert.equal(forced.code, 0, forced.err);
});

test('assume --resolve 不能覆盖用户已答的未知项', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  mm(dir, 'ask', 'what', '给谁用？', '--impact', 'high');
  mm(dir, 'answer', 'u1', '内部员工');

  const res = mm(dir, 'assume', '我猜是外部', '--why', 'r', '--resolve', 'u1');
  assert.equal(res.code, 1, '已答的未知项不能被假设覆盖');
  assert.match(res.err, /已经是 answered/);
  const st = JSON.parse(readFileSync(path.join(dir, '.micromanage', 'state.json'), 'utf8'));
  assert.equal(st.unknowns[0].status, 'answered', '答案原样保留');
  assert.equal(st.unknowns[0].resolution, '内部员工');
});

test('terrain na 不抹掉用户亲口答过的来源', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  mm(dir, 'ask', 'what', '给谁用？', '--impact', 'high');
  mm(dir, 'answer', 'u1', '内部员工');
  mm(dir, 'terrain', 'na', 'what', '--note', '后来发现不适用');

  const st = JSON.parse(readFileSync(path.join(dir, '.micromanage', 'state.json'), 'utf8'));
  assert.equal(st.terrain.find((t) => t.id === 'what').source.kind, 'user');
});

test('terrain set assumed 落一条假设：R7 拦得住零 assume 的绕路', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  // 不调用 mm assume，直接把关键域标成 assumed——以前 R7 完全沉默
  mm(dir, 'terrain', 'set', 'what', 'assumed', '--note', '我猜是内部工具');

  const { report } = checkJson(dir);
  assert.equal(report.counts.assumptions, 1, '替用户定的事要进假设账');
  const r7 = report.blockers.filter((b) => b.rule === 'R7').map((b) => b.id);
  assert.deepEqual(r7, ['what'], '关键域被自答必须阻塞');

  // 已是 assumed 再 set 一次不得重复记账
  mm(dir, 'terrain', 'set', 'what', 'assumed', '--note', '改口');
  const st = JSON.parse(readFileSync(path.join(dir, '.micromanage', 'state.json'), 'utf8'));
  assert.equal(st.assumptions.length, 1);
});

test('用户答过后 set assumed 不落假设（人声在，不算我替你定）', () => {
  const dir = project();
  mm(dir, 'init', 'x', '--type', 'unknown');
  closeAllTerrain(dir);
  mm(dir, 'evidence', 'none', '--reason', '无代码');
  mm(dir, 'ask', 'what', '给谁用？', '--impact', 'high');
  mm(dir, 'answer', 'u1', '内部员工');
  mm(dir, 'terrain', 'set', 'what', 'assumed', '--note', '口径调整');

  const st = JSON.parse(readFileSync(path.join(dir, '.micromanage', 'state.json'), 'utf8'));
  assert.equal(st.assumptions.length, 0);
  assert.equal(st.terrain.find((t) => t.id === 'what').source.kind, 'user');
});

test('--private 把账本写进 .git/info/exclude', () => {
  const dir = project();
  mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
  mm(dir, 'init', 'x', '--type', 'unknown', '--private');

  const exclude = readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8');
  assert.match(exclude, /\.micromanage\/$/m);
  const cfg = JSON.parse(readFileSync(path.join(dir, '.micromanage', 'config.json'), 'utf8'));
  assert.equal(cfg.private, true);

  // 再立一项任务也要自动补上（克隆后 exclude 丢了能自愈）
  mm(dir, 'close');
  writeFileSync(path.join(dir, '.git', 'info', 'exclude'), '# nothing\n');
  mm(dir, 'init', 'y', '--type', 'unknown');
  assert.match(readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8'), /\.micromanage\/$/m);
});

test('--private 在仓库子目录里也写对模式', () => {
  const repo = mkdtempSync(path.join(tmpdir(), 'mm-repo-'));
  mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
  const app = path.join(repo, 'app');
  mkdirSync(app, { recursive: true });
  writeFileSync(path.join(app, 'a.ts'), 'export const x = 1;\n');

  mm(app, 'init', 'x', '--type', 'unknown', '--private');

  const exclude = readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8');
  assert.match(exclude, /^app\/\.micromanage\/$/m, '模式要相对仓库根，才排除得掉子目录里的账本');
});
