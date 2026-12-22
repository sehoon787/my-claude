#!/usr/bin/env node
'use strict';
// stop-final-report.js — require a structured final report when a request ends.
//
// Boss's prompt (boss.md § FINAL REPORT) defines WHAT the report looks like;
// this hook is the enforcement half: a prompt rule alone is advisory and the
// model can skip it, so the Stop hook checks the turn's actual final text and
// blocks once when the report is missing.
//
// Judgment inputs come straight from the harness:
//   - `last_assistant_message` (Stop hook input) is the final assistant text.
//   - "did work happen" is the delta of .briefing/state.json's workCounter
//     (incremented by the PostToolUse Edit|Write hook) since the last
//     acknowledged report, so a session-long counter doesn't re-trigger on
//     later chat-only turns.
//   - "is this the end of the request" comes from the transcript: the Stop
//     event fires after EVERY assistant turn, including turns that only relay
//     a background task / subagent completion. Those, and turns that just
//     launched background work, are mid-request by definition — the hook
//     never blocks there; it only records a report if one is present.
//     Enforcement happens on human-initiated turns that launched nothing.
//   - background work launched in an EARLIER turn that has not finished also
//     counts as mid-request (boss.md forbids a final report while it is
//     pending): the last ~4 MB of the transcript is scanned for launched task
//     IDs (Agent "agentId:", Bash "Command running in background with ID:")
//     and finished IDs (<task-notification> with a terminal <status>, or a
//     TaskStop result); any launched ID not finished means never block.
//
// Loop safety (there is no built-in circuit breaker for Stop blocks):
//   - blocks at most ONCE per prompt_id; on the second Stop of the same turn
//     it acknowledges and lets the turn end even if the model ignored us.
//   - fails open on any error — a broken hook must never trap the session.
try {
  var fs = require('fs');
  var path = require('path');

  var BRIEFING_DIR = '.briefing';
  var INDEX_FILE = path.join(BRIEFING_DIR, 'INDEX.md');
  var STATE_FILE = path.join(BRIEFING_DIR, 'state.json');

  if (!fs.existsSync(INDEX_FILE)) { process.exit(0); }

  var input = {};
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch (e) { process.exit(0); }

  // Older harnesses may not send last_assistant_message — nothing to judge.
  var lam = input.last_assistant_message;
  if (typeof lam !== 'string' || lam.length === 0) { process.exit(0); }

  var promptId = String(input.prompt_id || input.session_id || '');

  function readState() {
    try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) { return {}; }
  }
  function writeState(update) {
    try {
      var s = readState();
      var fr = Object.assign({}, s.finalReport || {}, update);
      fs.writeFileSync(STATE_FILE, JSON.stringify(Object.assign({}, s, { finalReport: fr }), null, 2), 'utf8');
    } catch (e) {}
  }

  // Bash commands that change state: git history/remote verbs (also after
  // `git -C <path>`), gh pr create|merge|edit|close, sed -i (GNU and BSD),
  // perl -i / -pi, and output redirection to a file. Redirections to
  // /dev/null and fd duplications (2>&1, >&2) are not mutations.
  var MUTATION_CMD = /\bgit\s+(?:-C\s+\S+\s+)?(?:commit|push|merge|rebase|cherry-pick|tag)\b|\bgh\s+pr\s+(?:create|merge|edit|close)\b|\bsed\s+(?:-[A-Za-z]+\s+)*-[A-Za-z]*i|\bperl\s+(?:-[A-Za-z]+\s+)*-[A-Za-z]*i|(?:^|[^>&0-9])\d?>>?\s*(?!\/dev\/null|&)[^\s&|;)]/;
  function isMutation(b) {
    if (!b || b.type !== 'tool_use') { return false; }
    if (b.name === 'Edit' || b.name === 'Write' || b.name === 'NotebookEdit') { return true; }
    var cmd = b.name === 'Bash' && b.input && b.input.command;
    return typeof cmd === 'string' && MUTATION_CMD.test(cmd);
  }

  // Walk the transcript backwards to the entry that started this turn.
  //   human      — the turn began with a human prompt (origin.kind === 'human';
  //                notification / auto-continuation / teammate-message entries
  //                carry other kinds, and their text is recognisable as a
  //                fallback when origin is absent).
  //   background — a tool result in this turn launched background work
  //                (Agent run_in_background / Workflow / Bash background).
//   pending    — any background task launched anywhere in the scanned tail has
//                no finish record yet.
  //   mutated    — an assistant entry of this turn made a tool call that changes
  //                state: Edit/Write/NotebookEdit, or a Bash command matching
  //                MUTATION_CMD (the workCounter hook only sees Edit|Write).
  var TAIL_BYTES = 4 * 1024 * 1024;
  function readTail(file) {
    var fd = fs.openSync(file, 'r');
    try {
      var size = fs.fstatSync(fd).size;
      var len = Math.min(size, TAIL_BYTES);
      var buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      return buf.toString('utf8');
    } finally { fs.closeSync(fd); }
  }

  var TERMINAL_STATUS = /<status>\s*(?:completed|failed|killed|stopped|error)\s*<\/status>/i;
  // True when a launched background task (any turn) has no finish record.
  function blockText(x) {
    if (typeof x === 'string') { return x; }
    if (!Array.isArray(x)) { return ''; }
    return x.map(function (y) { return y ? (typeof y.text === 'string' ? y.text : blockText(y.content)) : ''; }).join('\n');
  }
  function hasPendingBackground(lines) {
    var launched = [];
    var finished = {};
    function noteFinished(text) {
      text.split('<task-notification>').slice(1).forEach(function (chunk) {
        var id = /<task-id>\s*([^<\s]+)\s*<\/task-id>/.exec(chunk);
        if (id && TERMINAL_STATUS.test(chunk)) { finished[id[1]] = true; }
      });
    }
    lines.forEach(function (line) {
      if (!line) { return; }
      var r; try { r = JSON.parse(line); } catch (e) { return; }
      // Mid-turn completions are queued, not written as "user" entries.
      if (r.type === 'queue-operation') { noteFinished(blockText(r.content)); return; }
      if (r.type === 'attachment') { noteFinished(blockText(r.attachment && r.attachment.prompt)); return; }
      if (r.type !== 'user') { return; }
      var c = r.message && r.message.content;
      var results = Array.isArray(c) ? c.filter(function (x) { return x && x.type === 'tool_result'; }) : [];
      if (results.length === 0) { noteFinished(blockText(c)); return; }
      results.forEach(function (tr) {
        var t = blockText(tr.content);
        var m = /^Async agent launched[\s\S]*?agentId: ([\w-]+)/.exec(t) || /^Command running in background with ID: ([\w-]+)/.exec(t);
        if (m) { launched.push(m[1]); }
        m = /Successfully stopped task: ([\w-]+)/.exec(t);
        if (m) { finished[m[1]] = true; }
      });
    });
    return launched.some(function (id) { return !finished[id]; });
  }

  function inspectTurn(transcriptPath) {
    var res = { human: true, background: false, mutated: false, pending: false };
    try {
      if (!transcriptPath || !fs.existsSync(transcriptPath)) { return res; }
      var lines = readTail(transcriptPath).split('\n');
      res.pending = hasPendingBackground(lines);
      var launch = /Workflow launched in background|Spawned successfully|running in background|Async agent launched|working in the background/i;
      for (var i = lines.length - 1; i >= 0; i--) {
        if (!lines[i]) { continue; }
        var r; try { r = JSON.parse(lines[i]); } catch (e) { continue; }
        if (r.type === 'assistant') {
          var ac = r.message && r.message.content;
          if (Array.isArray(ac) && ac.some(isMutation)) { res.mutated = true; }
          continue;
        }
        if (r.type !== 'user') { continue; }
        var c = r.message && r.message.content;
        var isToolResult = Array.isArray(c) && c.some(function (x) { return x && x.type === 'tool_result'; });
        if (isToolResult) {
          if (launch.test(JSON.stringify(c))) { res.background = true; }
          continue;
        }
        var kind = r.origin && r.origin.kind;
        if (kind) {
          res.human = kind === 'human';
        } else {
          var text = typeof c === 'string' ? c : JSON.stringify(c || '');
          res.human = !/<task-notification>|\[SYSTEM NOTIFICATION|<cross-session-message|<teammate-message|^Another Claude session sent a message:/.test(text);
        }
        break;
      }
    } catch (e) {}
    return res;
  }

  var state = readState();
  var wc = parseInt(state.workCounter, 10) || 0;
  var fr = state.finalReport || {};
  var acked = parseInt(fr.ackWorkCounter, 10) || 0;

  // The ack belongs to one session: session-start.sh resets workCounter to 0
  // but leaves finalReport alone, so a stale ack from an earlier session (or a
  // counter that went backwards) must not suppress enforcement.
  var sessionKey = String(state.sessionStartHead || state.sessionId || '');
  if ((fr.ackSession && fr.ackSession !== sessionKey) || wc < acked) { acked = 0; }

  // Work = new counter work since the last ack, or a state-changing tool call
  // in this turn's transcript (Bash edits, commits, PRs). Neither → chat-only.
  var turn = inspectTurn(input.transcript_path);
  if (!(wc > acked) && !turn.mutated) { process.exit(0); }

  // Report present? Markdown table rows (at least a header + one data row)
  // or an explicit final-report heading — matching boss.md's spec.
  var tableRows = (lam.match(/^\s*\|.*\|\s*$/gm) || []).length;
  var hasHeading = /(^|\n)#{1,4}\s*.{0,24}(최종 보고|Final Report)/i.test(lam);
  if (tableRows >= 2 || hasHeading) {
    writeState({ ackWorkCounter: wc, ackSession: sessionKey });
    process.exit(0);
  }

  // Mid-request turn (notification-triggered, background work just launched,
  // or background work from an earlier turn still pending) → never block.
  if (!turn.human || turn.background || turn.pending) { process.exit(0); }

  // Already blocked once this turn → give up gracefully (loop guard).
  if (promptId && fr.blockedPromptId === promptId) {
    writeState({ ackWorkCounter: wc, ackSession: sessionKey });
    process.exit(0);
  }

  // Language from INDEX.md frontmatter.
  var isKo = false;
  try {
    var m = fs.readFileSync(INDEX_FILE, 'utf8').match(/^language:\s*(\S+)/m);
    isKo = !!m && (m[1] === 'ko' || m[1] === 'kr');
  } catch (e) {}

  var reason = isKo
    ? '[FinalReport] 이 요청의 작업이 끝났는데 최종 보고가 없습니다. 답변 마지막에 boss.md의 FINAL REPORT 규격대로 정리하세요: 해당되는 표만 골라 (변경 대조: 대상/Before/After/근거), (작업 요약: 항목/결과/근거), (검증 결과: 항목/기대/실제/판정), (산출물: PR/저장소/내용/상태), (주의 사항: 항목/영향/조치 — 부작용·동작 변화·알아야 할 정보, 최대 3줄, 없으면 생략), (남은 것: 항목/상태/다음 조치). 빈 표 금지, 표 이름과 헤더도 한국어로.'
    : '[FinalReport] Work happened for this request but the final report is missing. End your reply with the FINAL REPORT spec from boss.md: include only the applicable tables — Changes (Target/Before/After/Rationale), Work summary (Item/Result/Evidence), Verification (Item/Expected/Actual/Verdict), Deliverables (PR/Repo/Content/Status), Notes (Item/Impact/Action — side effects, behaviour changes, must-know info; max 3 rows, omit if none), Remaining (Item/Status/Next step). No empty tables.';

  writeState({ blockedPromptId: promptId });
  process.stdout.write(JSON.stringify({ decision: 'block', reason: reason }) + '\n');
  process.exit(0);
} catch (e) { process.exit(0); }
