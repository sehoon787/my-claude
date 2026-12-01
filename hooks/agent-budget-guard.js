#!/usr/bin/env node
// Background-agent budget guard (PreToolUse, all tools).
//
// A subagent re-reads its whole context on every tool call, so a long-running
// one gets expensive fast (two Opus agents once burned ~16M cache-read tokens in
// ten minutes). Killing it mid-experiment or mid-merge does damage, so this hook
// does not stop anything by default. Inside a subagent (the hook input carries
// agent_id) it:
//   1. keeps a record of the agent in <tmp>/my-claude-agent-budget/<session>/<agent>.json
//      (tokens, minutes, calls, last tools), which hooks/agent-budget-notice.js
//      shows to the main session;
//   2. once, when the agent crosses the soft budget, tells it to write a short
//      handoff file and finish its step, so the lead can continue the work in a
//      fresh small-context agent (no supported hook can compact a running one);
//   3. denies tool calls only above the optional hard cap.
// The main session is never touched; only PreToolUse is handled.
//
// Limits (0 disables a limit):
//   MY_CLAUDE_AGENT_TOKEN_BUDGET  soft budget, input-side tokens, default 15,000,000
//   MY_CLAUDE_AGENT_MAX_MINUTES   soft budget, ACTIVE minutes, default 90. Active time is the sum of
//                                 gaps between consecutive transcript entries; a gap longer than the
//                                 idle threshold (an agent waiting for a message) counts as 0.
//   MY_CLAUDE_AGENT_IDLE_GAP_MINUTES  idle threshold, default 5
//   MY_CLAUDE_AGENT_HARD_BUDGET   hard cap, input-side tokens, default 0 (off)
//
// The transcript only grows, so the byte offset and running sums live in the
// record and each call parses just the new lines.
//
// Fail-open in every branch: a broken guard must never block a tool call.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_TOKEN_BUDGET = 15000000;
const DEFAULT_MAX_MINUTES = 90;
const DEFAULT_HARD_BUDGET = 0;
const DEFAULT_IDLE_GAP_MINUTES = 5;
const MS_PER_MINUTE = 60000;
const LAST_TOOLS = 5;
const LABEL_CHARS = 80;
const ROOT_DIR = 'my-claude-agent-budget';

function limit(envName, fallback) {
  const raw = process.env[envName];
  const parsed = Number(raw);
  return raw === undefined || raw === '' || !Number.isFinite(parsed) || parsed < 0 ? fallback : parsed;
}

// Parent transcript <proj>/<session>.jsonl -> subagents in <proj>/<session>/subagents/agent-<agent_id>.jsonl
function findTranscript(input) {
  const own = input.transcript_path;
  if (!own) return null;
  if (path.basename(own).startsWith('agent-')) return own;
  const dir = path.join(own.replace(/\.jsonl$/, ''), 'subagents');
  const exact = path.join(dir, 'agent-' + input.agent_id + '.jsonl');
  if (fs.existsSync(exact)) return exact;
  const suffix = '-' + input.agent_id + '.jsonl';
  const match = fs.readdirSync(dir).find((name) => name.startsWith('agent-') && name.endsWith(suffix));
  return match ? path.join(dir, match) : null;
}

function emptyRecord(agentId) {
  return { agent_id: agentId, offset: 0, tokens: 0, firstTs: null, last_ts: null, active_ms: 0, seen: {}, calls: 0, last: [], nudged: false };
}

function readRecord(file, agentId) {
  try {
    const r = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (r && Number.isFinite(r.offset) && Number.isFinite(r.tokens) && Number.isFinite(r.active_ms) && r.seen && Array.isArray(r.last)) return r;
  } catch {}
  return emptyRecord(agentId);
}

function agentName(transcript) {
  try {
    const meta = JSON.parse(fs.readFileSync(transcript.replace(/\.jsonl$/, '.meta.json'), 'utf8'));
    return String(meta.name || meta.description || meta.agentType || '').slice(0, LABEL_CHARS);
  } catch {
    return '';
  }
}

function toolLabel(input) {
  const t = input.tool_input || {};
  const arg = t.command || t.file_path || t.pattern || t.description || '';
  return (String(input.tool_name || '') + ' ' + String(arg).replace(/\s+/g, ' ')).trim().slice(0, LABEL_CHARS);
}

// Fold the transcript bytes after rec.offset into rec; a trailing partial line waits for the next call.
function advance(transcript, rec) {
  const size = fs.statSync(transcript).size;
  const base = size < rec.offset ? emptyRecord(rec.agent_id) : rec;
  if (size === base.offset) return base;
  const fd = fs.openSync(transcript, 'r');
  let chunk;
  try {
    chunk = Buffer.alloc(size - base.offset);
    fs.readSync(fd, chunk, 0, chunk.length, base.offset);
  } finally {
    fs.closeSync(fd);
  }
  const end = chunk.lastIndexOf(10) + 1;
  const next = { ...base, offset: base.offset + end, seen: { ...base.seen } };
  const idleGapMs = limit('MY_CLAUDE_AGENT_IDLE_GAP_MINUTES', DEFAULT_IDLE_GAP_MINUTES) * MS_PER_MINUTE;
  for (const line of chunk.subarray(0, end).toString('utf8').split('\n')) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!next.firstTs && entry.timestamp) next.firstTs = entry.timestamp;
    const ts = Date.parse(entry.timestamp);
    if (Number.isFinite(ts)) {
      const gap = next.last_ts === null ? 0 : ts - next.last_ts;
      if (gap > 0 && gap <= idleGapMs) next.active_ms += gap;
      next.last_ts = ts;
    }
    const msg = entry.type === 'assistant' ? entry.message : null;
    const usage = msg && msg.usage;
    if (!usage || (msg.id && next.seen[msg.id])) continue;
    if (msg.id) next.seen[msg.id] = 1;
    next.tokens +=
      (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
  }
  return next;
}

function softOver(rec, minutes) {
  const budget = limit('MY_CLAUDE_AGENT_TOKEN_BUDGET', DEFAULT_TOKEN_BUDGET);
  const maxMinutes = limit('MY_CLAUDE_AGENT_MAX_MINUTES', DEFAULT_MAX_MINUTES);
  return (budget > 0 && rec.tokens > budget) || (maxMinutes > 0 && minutes > maxMinutes);
}

function emit(fields) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...fields } }) + '\n');
}

function main() {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (!input.agent_id) return;
  if (input.hook_event_name && input.hook_event_name !== 'PreToolUse') return;
  const transcript = findTranscript(input);
  if (!transcript) return;

  const sessionId = path.basename(path.dirname(path.dirname(transcript)));
  const dir = path.join(os.tmpdir(), ROOT_DIR, sessionId);
  const file = path.join(dir, input.agent_id + '.json');
  const advanced = advance(transcript, readRecord(file, input.agent_id));
  const minutes = advanced.active_ms / MS_PER_MINUTE;
  const over = softOver(advanced, minutes);
  const handoff = path.join(dir, 'handoff', input.agent_id + '.md');
  const rec = {
    ...advanced,
    name: advanced.name || agentName(transcript),
    minutes: Math.round(minutes),
    calls: advanced.calls + 1,
    last: advanced.last.concat(toolLabel(input)).slice(-LAST_TOOLS),
    over,
    handoff,
    nudged: advanced.nudged || over
  };
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(rec), 'utf8');
  } catch {}

  const hard = limit('MY_CLAUDE_AGENT_HARD_BUDGET', DEFAULT_HARD_BUDGET);
  if (hard > 0 && rec.tokens > hard) {
    emit({
      permissionDecision: 'deny',
      permissionDecisionReason:
        '[AgentBudget] Hard cap reached (' + rec.tokens.toLocaleString('en-US') + ' input-side tokens). ' +
        'Make no more tool calls; return your final report with what you finished and what remains.'
    });
    return;
  }
  if (over && !advanced.nudged) {
    emit({
      additionalContext:
        '[AgentBudget] You are over your context budget (' + rec.tokens.toLocaleString('en-US') + ' tokens, ' +
        '활동 ' + rec.minutes + '분); every further call re-reads your whole context. Do not start new long waits. ' +
        'Create ' + path.dirname(handoff) + ' if needed and write a handoff file at ' + handoff + ' (max ~40 lines): ' +
        'goal, done, decisions, current state, exact next steps and resume commands, key file paths, and anything ' +
        'running remotely that must not be killed. Finish your current step, then end with your report pointing to that file.'
    });
  }
}

try {
  main();
} catch {}
