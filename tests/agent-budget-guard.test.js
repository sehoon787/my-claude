#!/usr/bin/env node
// Tests for hooks/agent-budget-guard.js and hooks/agent-budget-notice.js — runs
// them against a fake session transcript with a subagent file.
// `node tests/agent-budget-guard.test.js`
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process');
const GUARD = path.resolve(__dirname, '..', 'hooks', 'agent-budget-guard.js');
const NOTICE = path.resolve(__dirname, '..', 'hooks', 'agent-budget-notice.js');
const AGENT_ID = 'a1b2c3d4e5f60718';
const SESSION = 'sess1';
const MINUTE = 60000;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'abg-'));
const tmp = path.join(root, 'tmp');
fs.mkdirSync(tmp);
const parent = path.join(root, 'proj', SESSION + '.jsonl');
const subDir = path.join(root, 'proj', SESSION, 'subagents');
const subFile = path.join(subDir, 'agent-' + AGENT_ID + '.jsonl');
fs.mkdirSync(subDir, { recursive: true });
fs.writeFileSync(parent, '');
fs.writeFileSync(path.join(subDir, 'agent-' + AGENT_ID + '.meta.json'), JSON.stringify({ name: 'exp-runner' }));
const stateDir = path.join(tmp, 'my-claude-agent-budget', SESSION);
const stateFile = path.join(stateDir, AGENT_ID + '.json');

// One assistant line: 100 + 200 + 700 = 1,000 input-side tokens.
function assistant(id, ageMinutes) {
  const timestamp = new Date(Date.now() - ageMinutes * MINUTE).toISOString();
  const usage = { input_tokens: 100, cache_creation_input_tokens: 200, cache_read_input_tokens: 700, output_tokens: 50 };
  return JSON.stringify({ type: 'assistant', timestamp, message: { id, usage } }) + '\n';
}

function writeSub(lines) { fs.writeFileSync(subFile, lines.join('')); }

function runHook(script, input, env) {
  const out = cp.spawnSync('node', [script], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    env: Object.assign({}, process.env, { TMPDIR: tmp }, env || {})
  });
  let output = null;
  try { output = JSON.parse(out.stdout).hookSpecificOutput; } catch {}
  return { stdout: out.stdout || '', status: out.status, output };
}

const guard = (extra, env) => runHook(GUARD, Object.assign(
  { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'sleep 30' }, transcript_path: parent, agent_id: AGENT_ID }, extra), env);
const notice = (extra) => runHook(NOTICE, Object.assign({ hook_event_name: 'UserPromptSubmit', session_id: SESSION }, extra));
const record = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));

function resetState() { fs.rmSync(path.join(tmp, 'my-claude-agent-budget'), { recursive: true, force: true }); }

function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`);
  return ok;
}

const soft = { MY_CLAUDE_AGENT_TOKEN_BUDGET: '1500' };
const isDeny = (r) => !!r.output && r.output.permissionDecision === 'deny';
const results = [];

// 1. Main session: guard does nothing, notice finds nothing.
writeSub([assistant('m1', 1000)]);
results.push(check('main session never touched by the guard', guard({ agent_id: undefined }, soft).stdout === '' && !fs.existsSync(stateDir)));

// 2. Under budget: silent, but recorded.
resetState();
writeSub([assistant('m1', 1), assistant('m2', 1)]);
const under = guard();
results.push(check('under budget → silent, state recorded',
  under.stdout === '' && record().tokens === 2000 && record().calls === 1 && record().over === false && record().name === 'exp-runner'));

// 3. Soft over budget: records, nudges with the handoff path, never denies.
resetState();
writeSub([assistant('m1', 1), assistant('m2', 1)]);
const first = guard({}, soft);
const nudgeOk = !isDeny(first) && !!first.output && /handoff/.test(first.output.additionalContext) && first.output.additionalContext.includes(record().handoff);
results.push(check('soft over budget → handoff nudge, no deny, recorded', nudgeOk && record().over === true && record().tokens === 2000));
results.push(check('nudge emitted once', guard({}, soft).stdout === '' && record().calls === 2 && record().last.length === 2));

// 4. Over the age limit alone also counts as over budget.
resetState();
writeSub(Array.from({ length: 24 }, (_, i) => assistant('a' + i, 120 - i * 4)));
results.push(check('over age → nudge, no deny', /handoff/.test((guard().output || {}).additionalContext || '') && !isDeny(guard())));

// 4b. Active time: idle gaps count 0, active work counts, incremental cache equals a full parse.
// One base time: reading the clock per row made gaps drift by a millisecond.
const STAMP_BASE = Date.now();
function stamped(id, minutesAgo) {
  const timestamp = new Date(STAMP_BASE - minutesAgo * MINUTE).toISOString();
  return JSON.stringify({ type: 'assistant', timestamp, message: { id, usage: { input_tokens: 1 } } }) + '\n';
}
const lastCtx = () => (guard().output || {}).additionalContext || '';
resetState();
writeSub([stamped('i1', 300), stamped('i2', 200), stamped('i3', 100), stamped('i4', 1)]);
results.push(check('idle gaps do not count toward age', guard().stdout === '' && record().minutes === 0 && record().active_ms === 0));
resetState();
const busy = [];
for (let i = 0; i < 24; i++) busy.push(stamped('b' + i, 120 - i * 4)); // 4-minute gaps, 92 active minutes
writeSub(busy);
results.push(check('active work over the limit → nudge with active minutes', /활동 92분/.test(lastCtx()) && record().minutes === 92));
resetState();
writeSub(busy.slice(0, 10));
guard();
fs.appendFileSync(subFile, busy.slice(10, 20).join('') + busy[20].slice(0, 30));
guard();
fs.appendFileSync(subFile, busy[20].slice(30) + busy.slice(21).join(''));
guard();
const incActive = record().active_ms;
resetState();
guard();
results.push(check('incremental active time equals a full parse', incActive === record().active_ms && incActive === 92 * MINUTE, `inc=${incActive}`));

// 5. Hard cap denies only when set; 0 disables each soft limit.
resetState();
writeSub([assistant('m1', 100), assistant('m2', 100)]);
const off = { MY_CLAUDE_AGENT_TOKEN_BUDGET: '0', MY_CLAUDE_AGENT_MAX_MINUTES: '0' };
results.push(check('soft limits 0 → silent', guard({}, off).stdout === ''));
results.push(check('hard cap unset → never denied', !isDeny(guard({}, soft))));
results.push(check('hard cap set and exceeded → denied', isDeny(guard({}, Object.assign({ MY_CLAUDE_AGENT_HARD_BUDGET: '1500' }, off)))));
results.push(check('hard cap set but not reached → not denied', !isDeny(guard({}, { MY_CLAUDE_AGENT_HARD_BUDGET: '999999' }))));

// 6. Main-session notice: once, then throttled until 50% worse.
resetState();
writeSub([assistant('m1', 1), assistant('m2', 1)]);
guard({}, soft);
const n1 = notice();
const text = (n1.output || {}).additionalContext || '';
results.push(check('notice lists the agent once', text.startsWith('[AgentBudget]') && text.includes('exp-runner') && text.includes('2,000 tokens') && text.includes('sleep 30') && text.includes('Remote jobs')));
results.push(check('notice throttled on the next call', notice().stdout === ''));
fs.appendFileSync(subFile, assistant('m3', 1));
guard({}, soft);
results.push(check('notice again at +50% (2,000 → 3,000)', (notice().output || {}).additionalContext.includes('3,000 tokens')));
fs.appendFileSync(subFile, assistant('m4', 1));
guard({}, soft);
results.push(check('notice quiet below +50% (3,000 → 4,000)', notice().stdout === ''));
fs.appendFileSync(subFile, assistant('m5', 1) + assistant('m6', 1));
guard({}, soft);
results.push(check('notice again past +50%, PostToolUse event name', (notice({ hook_event_name: 'PostToolUse' }).output || {}).hookEventName === 'PostToolUse'));
results.push(check('notice ignored in a subagent', notice({ agent_id: AGENT_ID }).stdout === ''));

// 7. Fail-open.
resetState();
fs.rmSync(subFile);
results.push(check('missing transcript → fails open', guard({}, soft).stdout === ''));
writeSub(['{not json\n', 'garbage\n']);
const bad = guard({}, soft);
results.push(check('malformed transcript → fails open', bad.stdout === '' && bad.status === 0));
results.push(check('no transcript_path → fails open', guard({ transcript_path: undefined }, soft).stdout === ''));
results.push(check('non-PreToolUse event ignored', guard({ hook_event_name: 'SubagentStop' }, soft).stdout === ''));
fs.mkdirSync(stateDir, { recursive: true });
fs.writeFileSync(stateFile, '{corrupt');
writeSub([assistant('m1', 1)]);
results.push(check('corrupt record → rebuilt, fails open', guard({}, soft).status === 0 && record().tokens === 1000));
fs.writeFileSync(path.join(stateDir, '_announced.json'), '{corrupt');
results.push(check('corrupt announced file → notice fails open', notice().status === 0));

// 8. Duplicate message ids count once; incremental offset equals a full parse (partial last line included).
resetState();
writeSub([assistant('m1', 1), assistant('m1', 1), assistant('m1', 1)]);
guard();
results.push(check('duplicate message.id counted once', record().tokens === 1000, `tokens=${record().tokens}`));
resetState();
const lines = [assistant('m1', 1), assistant('m2', 1), assistant('m3', 1), assistant('m4', 1)];
writeSub(lines.slice(0, 2));
guard();
fs.appendFileSync(subFile, lines[2] + lines[3].slice(0, 40)); // m4 half written
guard();
const mid = record().tokens;
fs.appendFileSync(subFile, lines[3].slice(40));
guard();
const incremental = record().tokens;
resetState();
guard();
const full = record().tokens;
results.push(check('incremental sums equal full parse', incremental === 4000 && full === 4000 && mid === 3000, `mid=${mid} incremental=${incremental} full=${full}`));

fs.rmSync(root, { recursive: true, force: true });
const failed = results.filter((r) => !r).length;
console.log(failed ? `${failed} FAILED` : 'ALL PASSED');
process.exit(failed ? 1 : 0);
