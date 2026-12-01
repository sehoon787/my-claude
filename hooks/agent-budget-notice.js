#!/usr/bin/env node
// Lead-side companion of hooks/agent-budget-guard.js (UserPromptSubmit and
// PostToolUse). In the MAIN session only (no agent_id), prints one [AgentBudget]
// block listing subagents the guard recorded as over budget that have not been
// announced yet, or whose tokens grew by 50% since the last announcement. The
// lead decides what to do with each agent; nothing is stopped here.
//
// Fail-open in every branch: a broken notice must never block a prompt.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT_DIR = 'my-claude-agent-budget';
const ANNOUNCED_FILE = '_announced.json';
const WORSE_FACTOR = 1.5;

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) || fallback;
  } catch {
    return fallback;
  }
}

function main() {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (input.agent_id || !input.session_id) return;
  const dir = path.join(os.tmpdir(), ROOT_DIR, input.session_id);
  if (!fs.existsSync(dir)) return;

  const announcedFile = path.join(dir, ANNOUNCED_FILE);
  const announced = readJson(announcedFile, {});
  const fresh = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json') && name !== ANNOUNCED_FILE)
    .map((name) => readJson(path.join(dir, name), null))
    .filter((r) => r && r.over && !(r.tokens < (announced[r.agent_id] || 0) * WORSE_FACTOR));
  if (fresh.length === 0) return;

  const updated = { ...announced, ...Object.fromEntries(fresh.map((r) => [r.agent_id, r.tokens])) };
  fs.writeFileSync(announcedFile, JSON.stringify(updated), 'utf8');
  const lines = fresh.map(
    (r) =>
      '- ' + (r.name || r.agent_id) + ' (' + r.agent_id + '): ' + r.tokens.toLocaleString('en-US') + ' tokens, ' +
      '활동 ' + r.minutes + '분, ' + r.calls + ' calls; last: ' + r.last.join(' | ') + '; handoff: ' + r.handoff
  );
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: input.hook_event_name === 'PostToolUse' ? 'PostToolUse' : 'UserPromptSubmit',
        additionalContext:
          '[AgentBudget] Subagents over their context budget:\n' + lines.join('\n') + '\n' +
          'Boss decides per agent: let it finish, then continue from its handoff file in a fresh agent ' +
          '(sonnet unless the task needs opus) / graceful stop (SendMessage: reach a safe point, write the handoff, report) / ' +
          'TaskStop now if it is idle or looping on polls. ' +
          'Remote jobs (experiments, queues, containers) are never killed without the user OK.'
      }
    }) + '\n'
  );
}

try {
  main();
} catch {}
