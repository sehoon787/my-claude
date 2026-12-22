#!/usr/bin/env node
// Unit tests for hooks/stop-final-report.js — runs the hook against a fake
// .briefing vault and fake transcripts. `node tests/stop-final-report.test.js`
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process');
const HOOK = path.resolve(__dirname, '..', 'hooks', 'stop-final-report.js');
const NO_REPORT = '작업을 마쳤습니다. 결과가 오면 이어서 진행하겠습니다.';
const REPORT = '완료.\n\n## 변경 대조 (Changes)\n\n| 대상 | Before | After | 근거 |\n|---|---|---|---|\n| a | b | c | d |\n';
const human = (t) => ({ type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: t } });
const notif = (t) => ({ type: 'user', origin: { kind: 'task-notification' }, message: { role: 'user', content: '<task-notification>' + t + '</task-notification>' } });
const notifNoOrigin = (t) => ({ type: 'user', message: { role: 'user', content: '<task-notification>' + t + '</task-notification>' } });
const teammate = (t) => ({ type: 'user', message: { role: 'user', content: 'Another Claude session sent a message:\n<teammate-message teammate_id="peer" color="blue">\n' + t + '\n</teammate-message>' } });
const tool = (t) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: t }] } });
const asst = () => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } });

const ASYNC = (id) => 'Async agent launched successfully.\nagentId: ' + id + '\nThe agent is working in the background.';
const done = (id, status = 'completed') => notif('<task-id>' + id + '</task-id><status>' + status + '</status><summary>x</summary>');
const queued = (t) => ({ type: 'queue-operation', operation: 'enqueue', content: '<task-notification><task-id>' + t + '</task-id><status>completed</status></task-notification>' });
const attached = (t) => ({ type: 'attachment', attachment: { type: 'queued_command', prompt: '<task-notification><task-id>' + t + '</task-id><status>completed</status></task-notification>' } });
const bash = (command) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command } }] } });

function run(name, { entries, lam, workCounter = 5, acked = 0, ackSession, sessionStartHead, blockedPromptId, promptId = 'p1' }, expect) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sfr-'));
  fs.mkdirSync(path.join(dir, '.briefing'));
  fs.writeFileSync(path.join(dir, '.briefing', 'INDEX.md'), '---\nlanguage: ko\n---\n# x\n');
  fs.writeFileSync(path.join(dir, '.briefing', 'state.json'), JSON.stringify({ workCounter, sessionStartHead, finalReport: { ackWorkCounter: acked, ackSession, blockedPromptId } }));
  const tp = path.join(dir, 't.jsonl');
  fs.writeFileSync(tp, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const out = cp.spawnSync('node', [HOOK], { cwd: dir, input: JSON.stringify({ hook_event_name: 'Stop', prompt_id: promptId, transcript_path: tp, last_assistant_message: lam }), encoding: 'utf8' });
  const blocked = /"decision":"block"/.test(out.stdout);
  const state = JSON.parse(fs.readFileSync(path.join(dir, '.briefing', 'state.json'), 'utf8'));
  const ack = (state.finalReport || {}).ackWorkCounter || 0;
  const ackSess = (state.finalReport || {}).ackSession;
  const reasonOk = expect.reason === undefined || out.stdout.includes(expect.reason);
  const ok = blocked === expect.blocked && (expect.ack === undefined || ack === expect.ack) && (expect.ackSession === undefined || ackSess === expect.ackSession) && reasonOk;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  (blocked=${blocked}, ack=${ack})`);
  fs.rmSync(dir, { recursive: true, force: true });
  return ok;
}

const results = [
  run('human turn, work, no report → block', { entries: [human('do x'), tool('edited'), asst()], lam: NO_REPORT }, { blocked: true, ack: 0 }),
  run('human turn, work, report → pass + ack', { entries: [human('do x'), tool('edited'), asst()], lam: REPORT }, { blocked: false, ack: 5 }),
  run('notification turn, work, no report → pass (mid-request)', { entries: [human('do x'), asst(), notif('done w1'), tool('edited'), asst()], lam: NO_REPORT }, { blocked: false, ack: 0 }),
  run('notification turn (no origin field), no report → pass', { entries: [human('do x'), notifNoOrigin('done w1'), asst()], lam: NO_REPORT }, { blocked: false, ack: 0 }),
  run('notification turn, report present → pass + ack', { entries: [human('do x'), notif('done w1'), asst()], lam: REPORT }, { blocked: false, ack: 5 }),
  run('human turn launched background work, no report → pass', { entries: [human('do x'), tool('edited'), tool('Workflow launched in background. Task ID: w1'), asst()], lam: NO_REPORT }, { blocked: false, ack: 0 }),
  run('human turn spawned agent, no report → pass', { entries: [human('do x'), tool('Spawned successfully. agent_id: a1'), asst()], lam: NO_REPORT }, { blocked: false, ack: 0 }),
  run('background launched in a PREVIOUS turn only → block', { entries: [human('do x'), tool('Workflow launched in background'), asst(), human('and now y'), tool('edited'), asst()], lam: NO_REPORT }, { blocked: true, ack: 0 }),
  run('no new work → pass', { entries: [human('hi'), asst()], lam: NO_REPORT, workCounter: 5, acked: 5 }, { blocked: false, ack: 5 }),
  run('second Stop after a block (loop guard) → pass + ack', { entries: [human('do x'), tool('edited'), asst()], lam: NO_REPORT, blockedPromptId: 'p1' }, { blocked: false, ack: 5 }),
  run('missing transcript → falls back to enforcing', { entries: [], lam: NO_REPORT }, { blocked: true }),
  run('teammate-message turn, work, no report → pass (mid-request)', { entries: [human('do x'), asst(), teammate('idle_notification'), asst()], lam: NO_REPORT }, { blocked: false, ack: 0 }),
  run('teammate-message turn, report present → pass + ack', { entries: [human('do x'), teammate('idle_notification'), asst()], lam: REPORT }, { blocked: false, ack: 5 }),
  run('stale ack from previous session, no report → block', { entries: [human('do x'), tool('edited'), asst()], lam: NO_REPORT, workCounter: 2, acked: 3, ackSession: 'old', sessionStartHead: 'new' }, { blocked: true }),
  run('stale ack with no ackSession recorded, counter went backwards → block', { entries: [human('do x'), tool('edited'), asst()], lam: NO_REPORT, workCounter: 2, acked: 3, sessionStartHead: 'new' }, { blocked: true }),
  run('stale ack from previous session, report → pass + ack rewritten with session', { entries: [human('do x'), tool('edited'), asst()], lam: REPORT, workCounter: 2, acked: 3, ackSession: 'old', sessionStartHead: 'new' }, { blocked: false, ack: 2, ackSession: 'new' }),
  run('wc=0, Bash git -C commit this turn, no report → block', { entries: [human('do x'), bash('git -C /x commit -m y'), tool('ok'), asst()], lam: NO_REPORT, workCounter: 0 }, { blocked: true }),
  run('wc=0, read-only Bash this turn, no report → pass', { entries: [human('look'), bash('ls 2>/dev/null; grep -n foo bar'), tool('ok'), asst()], lam: NO_REPORT, workCounter: 0 }, { blocked: false }),
  run('wc=0, redirect-ish read-only Bash (2>&1, >&2) → pass', { entries: [human('look'), bash('ls 2>&1 | head; echo hi >&2; cat x >/dev/null'), tool('ok'), asst()], lam: NO_REPORT, workCounter: 0 }, { blocked: false }),
  run('wc=0, sed -i / perl -pi / file redirect → block', { entries: [human('do x'), bash("sed -i '' 's/a/b/' f"), tool('ok'), asst()], lam: NO_REPORT, workCounter: 0 }, { blocked: true }),
  run('wc=0, perl -pi → block', { entries: [human('do x'), bash("perl -pi -e 's/a/b/' f"), tool('ok'), asst()], lam: NO_REPORT, workCounter: 0 }, { blocked: true }),
  run('wc=0, echo > file → block', { entries: [human('do x'), bash('echo hi > out.txt'), tool('ok'), asst()], lam: NO_REPORT, workCounter: 0 }, { blocked: true }),
  run('wc=0, gh pr merge → block', { entries: [human('do x'), bash('gh pr merge 5 --squash'), tool('ok'), asst()], lam: NO_REPORT, workCounter: 0 }, { blocked: true }),
  run('wc=0, Bash mutation in a PREVIOUS turn only → pass', { entries: [human('do x'), bash('git commit -m y'), tool('ok'), asst(), human('what now?'), asst()], lam: NO_REPORT, workCounter: 0 }, { blocked: false }),
  run('earlier-turn Agent still pending, human turn with work → pass', { entries: [human('do x'), tool(ASYNC('aX')), asst(), human('status?'), tool('edited'), asst()], lam: NO_REPORT }, { blocked: false, ack: 0 }),
  run('earlier-turn Agent finished via notification → block', { entries: [human('do x'), tool(ASYNC('aX')), asst(), done('aX'), asst(), human('next'), tool('edited'), asst()], lam: NO_REPORT }, { blocked: true }),
  run('earlier-turn Agent stopped via TaskStop → block', { entries: [human('do x'), tool(ASYNC('aX')), asst(), human('stop it'), tool('Successfully stopped task: aX'), human('next'), tool('edited'), asst()], lam: NO_REPORT }, { blocked: true }),
  run('earlier-turn Bash background ID pending → pass', { entries: [human('do x'), tool('Command running in background with ID: b1. Output is being written to: /x'), asst(), human('status?'), tool('edited'), asst()], lam: NO_REPORT }, { blocked: false }),
  run('current turn launches Agent with Async text → pass', { entries: [human('do x'), tool('edited'), tool(ASYNC('aY')), asst()], lam: NO_REPORT }, { blocked: false }),
  run('earlier Agent finished only via queue-operation → block', { entries: [human('do x'), tool(ASYNC('aX')), queued('aX'), asst(), human('next'), tool('edited'), asst()], lam: NO_REPORT }, { blocked: true }),
  run('earlier Agent finished only via attachment queued_command → block', { entries: [human('do x'), tool(ASYNC('aX')), attached('aX'), asst(), human('next'), tool('edited'), asst()], lam: NO_REPORT }, { blocked: true }),
  run('one user entry, two launch blocks, only first finished → pass', { entries: [human('do x'), { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: ASYNC('a1') }, { type: 'tool_result', content: ASYNC('a2') }] } }, queued('a1'), asst(), human('next'), tool('edited'), asst()], lam: NO_REPORT }, { blocked: false }),
  run('Bash output merely quoting the launch text is not pending → block', { entries: [human('do x'), tool('grep result: Command running in background with ID: zzz'), asst(), human('next'), tool('edited'), asst()], lam: NO_REPORT }, { blocked: true }),
  run('block reason includes 주의 사항 (ko)', { entries: [human('do x'), tool('edited'), asst()], lam: NO_REPORT }, { blocked: true, reason: '주의 사항' }),
];
const failed = results.filter((r) => !r).length;
console.log(failed ? `${failed} FAILED` : 'ALL PASSED');
process.exit(failed ? 1 : 0);
