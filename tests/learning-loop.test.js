#!/usr/bin/env node
// Learning loop (hooks/learning-store.js, learning-review.js, learning-cli.js):
// rule candidates from project memory, the pending queue, promote/skip,
// approval into the user-owned layer, sharing with the other harness, the
// curator, rollback, and SessionStart surfacing. Runs against synthetic $HOMEs
// only — never the developer's real ~/.claude, ~/.config/agent-harness, or
// ~/.omc. All memory text below is invented.
// `node tests/learning-loop.test.js`
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const HOOKS = path.join(REPO_ROOT, 'hooks');
const REVIEW = path.join(HOOKS, 'learning-review.js');
const PERSONA = path.join(HOOKS, 'persona-rule.js');
const store = require(path.join(HOOKS, 'learning-store.js'));
const review = require(REVIEW);
const cli = require(path.join(HOOKS, 'learning-cli.js'));
const reg = require(path.join(HOOKS, 'build-registry.js'));

const results = [];
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`);
  results.push(!!ok);
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'learning-'));
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();
let homeSeq = 0;
function newHome() {
  const h = path.join(ROOT, `home${++homeSeq}`);
  fs.mkdirSync(h, { recursive: true });
  return h;
}

function runCli(home, argv, now) {
  let out = '';
  const code = cli.main(argv, { home, now: now || NOW, out: (s) => { out += s; } });
  return { code, out };
}

// ---------------------------------------------------------------- memory fixtures

function projectsRootOf(home) {
  return path.join(home, '.claude', 'projects');
}
// Writes <home>/.claude/projects/<project>/memory/<file>; `at` sets its mtime.
function writeMemory(home, project, file, spec, at) {
  const s = spec || {};
  const typeLines = s.nested ? ['metadata:', `  type: ${s.type}`] : [`type: ${s.type}`];
  const text = s.raw || ['---', `name: ${s.name}`, `description: ${s.description}`, ...(s.type ? typeLines : []), '---', '', s.body || `${s.description}\n\n**Why:** invented reason.\n**How to apply:** invented steps.`, ''].join('\n');
  const file2 = path.join(projectsRootOf(home), project, 'memory', file);
  fs.mkdirSync(path.dirname(file2), { recursive: true });
  fs.writeFileSync(file2, text);
  const t = new Date(at || NOW);
  fs.utimesSync(file2, t, t);
  return file2;
}
const refs = (cands) => cands.map((c) => c.memory.map((m) => `${m.project}/${m.file}`).sort().join('+'));
const projectCount = (c) => new Set(c.memory.map((m) => m.project)).size;

// ---------------------------------------------------------------- memory scan

{
  const HOME = newHome();
  writeMemory(HOME, 'p-alpha', 'top.md', { name: 'top level type', description: 'Top level feedback rule', type: 'feedback' });
  writeMemory(HOME, 'p-alpha', 'nested.md', { name: 'nested type', description: 'Nested user rule', type: 'user', nested: true });
  writeMemory(HOME, 'p-alpha', 'ref.md', { name: 'a reference', description: 'Where the dashboards live', type: 'reference' });
  writeMemory(HOME, 'p-alpha', 'proj.md', { name: 'a project fact', description: 'Release freeze starts Friday', type: 'project' });
  writeMemory(HOME, 'p-alpha', 'MEMORY.md', { name: 'index', description: 'Index entry that must be ignored', type: 'feedback' });
  writeMemory(HOME, 'p-alpha', 'plain.md', { raw: '# no frontmatter at all\nsome text\n' });
  writeMemory(HOME, 'p-alpha', 'notes.txt', { name: 'wrong extension', description: 'Not a markdown file', type: 'feedback' });
  writeMemory(HOME, 'p-beta', 'inline.md', { raw: '---\nname: inline meta\ndescription: "Quoted inline metadata rule"\nmetadata: {type: feedback}\n---\nbody\n' });
  writeMemory(HOME, 'p-beta', 'nodesc.md', { raw: '---\nname: no description\ntype: user\n---\n\n\n- First body line becomes the text\nmore\n' });
  const found = review.scanMemoryFiles(projectsRootOf(HOME));
  check('memory scan: type at top level and under metadata:, user and feedback only, MEMORY.md ignored',
    found.map((f) => `${f.project}/${f.file}`).join(',') === 'p-alpha/nested.md,p-alpha/top.md,p-beta/inline.md,p-beta/nodesc.md', found.map((f) => `${f.project}/${f.file}`).join(','));
  check('memory scan: text = description (unquoted), else the first body line', found.find((f) => f.file === 'inline.md').text === 'Quoted inline metadata rule' && found.find((f) => f.file === 'nodesc.md').text === 'First body line becomes the text');
  const cands = review.memoryCandidates(HOME);
  check('candidate shape and key', cands.length === 4 && cands.every((c) => c.kind === 'rule' && c.source === 'memory' && /^memory:p-(alpha|beta)\/[a-z]+\.md$/.test(c.key) && c.memory.length === 1 && c.text)
    && store.suggestionKey(cands[0]) === cands[0].key, JSON.stringify(cands[0]));
}

// ---------------------------------------------------------------- bad, huge and escaping files

{
  const HOME = newHome();
  const OUTSIDE = fs.mkdtempSync(path.join(ROOT, 'outside-'));
  writeMemory(HOME, 'p-ok', 'good.md', { name: 'good rule', description: 'A perfectly good rule', type: 'feedback' });
  writeMemory(HOME, 'p-ok', 'huge.md', { name: 'huge', description: 'Too big', type: 'feedback', body: 'x'.repeat(70 * 1024) });
  writeMemory(HOME, 'p-ok', 'garbage.md', { raw: '---\n\u0000\u0001: : :\n' });
  writeMemory(HOME, 'p-ok', 'unterminated.md', { raw: '---\nname: x\ntype: feedback\ndescription: never closed\n' });
  fs.mkdirSync(path.join(projectsRootOf(HOME), 'p-ok', 'memory', 'a-directory.md'), { recursive: true });
  fs.mkdirSync(path.join(OUTSIDE, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(OUTSIDE, 'memory', 'leak.md'), '---\nname: leak\ndescription: Outside the projects root\ntype: feedback\n---\n');
  fs.symlinkSync(OUTSIDE, path.join(projectsRootOf(HOME), 'p-link-dir'));
  fs.mkdirSync(path.join(projectsRootOf(HOME), 'p-link-file', 'memory'), { recursive: true });
  fs.symlinkSync(path.join(OUTSIDE, 'memory', 'leak.md'), path.join(projectsRootOf(HOME), 'p-link-file', 'memory', 'leak.md'));
  fs.symlinkSync(path.join(projectsRootOf(HOME), 'p-ok'), path.join(projectsRootOf(HOME), 'p-same-dir'));
  const found = review.scanMemoryFiles(projectsRootOf(HOME));
  check('bad, huge, unterminated, directory and escaping-symlink files are skipped; a same-root alias counts once',
    found.map((f) => `${f.project}/${f.file}`).join(',') === 'p-ok/good.md', found.map((f) => `${f.project}/${f.file}`).join(','));
  check('a missing projects root yields no candidates', review.memoryCandidates(HOME, { projectsRoot: path.join(ROOT, 'nope') }).length === 0 && review.scanMemoryFiles('/nonexistent-root').length === 0);
}

// ---------------------------------------------------------------- grouping

{
  const HOME = newHome();
  writeMemory(HOME, 'p1', 'lang.md', { name: '항상 한국어로 답변', description: '사용자는 모든 응답을 한국어로 받기를 원함', type: 'feedback' });
  writeMemory(HOME, 'p2', 'ko.md', { name: '답변은 한국어로', description: '보고서와 상태 메시지는 한국어', type: 'user' });
  writeMemory(HOME, 'p3', 'korean.md', { name: '한국어 답변 유지', description: '모든 응답에서 한국어 사용', type: 'feedback', nested: true });
  writeMemory(HOME, 'p1', 'tests.md', { name: 'Always run tests before commit', description: 'Execution of the full test suite is required', type: 'feedback' });
  writeMemory(HOME, 'p2', 'lint.md', { name: 'Always run the linter before commit', description: 'Formatting errors break the build', type: 'feedback' });
  writeMemory(HOME, 'p1', 'en-a.md', { name: 'Always answer in English', description: 'Replies to the team stay in English', type: 'feedback' });
  writeMemory(HOME, 'p3', 'en-b.md', { name: 'reply-in-english', description: 'Keep every answer in English for the reviewers', type: 'feedback' });
  writeMemory(HOME, 'p4', 'en-ko.md', { name: 'Answer in Korean for the PI', description: 'The PI reads only Korean', type: 'feedback' });
  const c = review.memoryCandidates(HOME);
  const groups = refs(c);
  check('Korean-language duplicates in 3 projects form one candidate, and the same rule written in English joins it', groups.includes('p1/lang.md+p2/ko.md+p3/korean.md+p4/en-ko.md'), groups.join(' | '));
  check('English-language duplicates in 2 projects form one candidate', groups.includes('p1/en-a.md+p3/en-b.md'), groups.join(' | '));
  check('two different rules that share words are not merged', groups.includes('p1/tests.md') && groups.includes('p2/lint.md'), groups.join(' | '));
  check('answer-in-English and answer-in-Korean are different rules', !groups.some((g) => g.includes('en-a.md') && g.includes('lang.md')), groups.join(' | '));
  check('candidates found in 2+ projects come first', projectCount(c[0]) > 1 && projectCount(c[1]) > 1 && c.slice(2).every((x) => projectCount(x) === 1), c.map(projectCount).join(','));
  const korean = c.find((x) => x.memory.length === 4);
  check('a group is keyed by one of its files and shows its text', korean.key.startsWith('memory:p') && korean.text.length > 0 && korean.memory.length === 4);
  check('grouping is deterministic', JSON.stringify(review.memoryCandidates(HOME)) === JSON.stringify(c));
}

{
  const HOME = newHome();
  writeMemory(HOME, 'p1', 'a.md', { name: 'Prefer small commits', description: 'Keep commits under a hundred lines', type: 'feedback' }, NOW - 5 * DAY);
  writeMemory(HOME, 'p2', 'b.md', { name: 'Prefer small commits', description: 'Keep commits under a hundred lines', type: 'feedback' }, NOW - 9 * DAY);
  writeMemory(HOME, 'p2', 'c.md', { name: 'Name branches by ticket', description: 'Branch names start with the ticket number', type: 'feedback' }, NOW - 1 * DAY);
  writeMemory(HOME, 'p1', 'd.md', { name: 'Use plain language', description: 'Avoid jargon in summaries', type: 'user' }, NOW - 3 * DAY);
  writeMemory(HOME, 'p1', 'same-project.md', { name: 'Prefer small commits', description: 'Keep commits under a hundred lines', type: 'feedback' }, NOW - 4 * DAY);
  const c = review.memoryCandidates(HOME);
  check('cross-project first, then newest first; a duplicate inside one project is not merged',
    refs(c).join(' | ') === 'p1/a.md+p2/b.md | p2/c.md | p1/d.md | p1/same-project.md', refs(c).join(' | '));
}

// ---------------------------------------------------------------- queue, decided files, full queue

{
  const HOME = newHome();
  writeMemory(HOME, 'p1', 'x1.md', { name: 'Prefer small commits', description: 'Keep commits under a hundred lines', type: 'feedback' }, NOW - 2 * DAY);
  writeMemory(HOME, 'p2', 'x2.md', { name: 'Prefer small commits', description: 'Keep commits under a hundred lines', type: 'feedback' }, NOW - 3 * DAY);
  writeMemory(HOME, 'p3', 'x3.md', { name: 'Prefer small commits', description: 'Keep commits under a hundred lines', type: 'feedback' }, NOW - 4 * DAY);
  writeMemory(HOME, 'p1', 'solo.md', { name: 'Use plain language', description: 'Avoid jargon in summaries', type: 'user' }, NOW - 1 * DAY);
  const added = review.review({ home: HOME, session: 's1', now: NOW });
  const rows = store.readSuggestions(HOME);
  check('review queues one suggestion per candidate, source memory, with its files', added.length === 2 && rows.length === 2 && rows[0].source === 'memory' && rows[0].memory.length === 3 && rows[0].kind === 'rule' && rows[0].status === 'pending', JSON.stringify(rows[0]));
  check('review twice queues nothing new', review.review({ home: HOME, session: 's2', now: NOW }).length === 0 && store.readSuggestions(HOME).length === 2);
  const list = runCli(HOME, ['list']).out;
  check('learn list says how many projects a candidate came from', list.includes('(from 3 projects)') && list.includes('(from 1 project)'), list);
  const session = runCli(HOME, ['session-start']).out;
  check('[Learn] line carries the project count and the commands', session.includes('(from 3 projects)') && session.includes('learn approve L1') && session.includes('learn dismiss L1'), session);

  // An edited memory is not suggested again once decided.
  runCli(HOME, ['dismiss', 'L2']);
  writeMemory(HOME, 'p1', 'solo.md', { name: 'Use plain language', description: 'Avoid jargon everywhere, rewritten', type: 'user' }, NOW);
  review.review({ home: HOME, session: 's3', now: NOW });
  check('a dismissed memory file is never suggested again, even after an edit', store.readSuggestions(HOME).length === 2 && !review.memoryCandidates(HOME).some((c) => c.memory.some((m) => m.file === 'solo.md')));

  // Approved group: no file of it comes back, even when a new project joins it.
  runCli(HOME, ['approve', 'L1', '--as', 'Keep commits small.']);
  writeMemory(HOME, 'p4', 'x4.md', { name: 'Prefer small commits', description: 'Keep commits under a hundred lines', type: 'feedback' });
  check('an approved group is not suggested again, and a new duplicate joining it is not either', review.memoryCandidates(HOME).length === 0 && review.review({ home: HOME, session: 's4', now: NOW }).length === 0);
}

{
  // A group with a dismissed file: the rest is suggested, the dismissed file is dropped.
  const HOME = newHome();
  for (const p of ['p1', 'p2', 'p3']) writeMemory(HOME, p, 'g.md', { name: 'Prefer small commits', description: 'Keep commits under a hundred lines', type: 'feedback' });
  const sk = runCli(HOME, ['skip', 'p3/g.md']);
  const c = review.memoryCandidates(HOME);
  check('group with a dismissed file: the decided file is dropped, the rest is suggested', sk.code === 0 && refs(c).join('|') === 'p1/g.md+p2/g.md', `${sk.out} ${refs(c)}`);
  runCli(HOME, ['skip', 'p1/g.md']);
  runCli(HOME, ['skip', 'p2/g.md']);
  check('group with every file decided: nothing is suggested', review.memoryCandidates(HOME).length === 0);
}

{
  // A full queue keeps candidates, writes no cap_refused rows, and they return later.
  const HOME = newHome();
  for (let i = 1; i <= 7; i++) writeMemory(HOME, `p${i}`, `m${i}.md`, { name: `rule number ${i} topic${i}`, description: `Distinct topic${i} guidance zz${i}`, type: 'feedback' }, NOW - i * DAY);
  review.review({ home: HOME, session: 's', now: NOW });
  const pending = store.readSuggestions(HOME).filter((s) => s.status === 'pending');
  check('full queue: at most 5 pending', pending.length === 5, `${pending.length}`);
  check('full queue: no cap_refused audit rows, only suggest rows', !store.readAudit(HOME).some((r) => r.action === 'cap_refused') && store.readAudit(HOME).filter((r) => r.action === 'suggest').length === 5);
  review.review({ home: HOME, session: 's', now: NOW });
  check('full queue: reviewing again still writes nothing', store.readAudit(HOME).length === 5 && store.readSuggestions(HOME).length === 5);
  check('full queue: learn candidates still lists all 7 undecided files', /Undecided memory candidates \(7\)/.test(runCli(HOME, ['candidates']).out));
  runCli(HOME, ['dismiss', 'L1']);
  const more = review.review({ home: HOME, session: 's', now: NOW });
  check('a freed slot takes the next candidate', more.length === 1 && store.readSuggestions(HOME).filter((s) => s.status === 'pending').length === 5, JSON.stringify(more.map((m) => m.key)));
}

// ---------------------------------------------------------------- candidates, promote, skip

{
  const HOME = newHome();
  const f1 = writeMemory(HOME, 'p1', 'one.md', { name: 'Prefer small commits', description: 'Keep commits under a hundred lines', type: 'feedback' });
  const f2 = writeMemory(HOME, 'p2', 'two.md', { name: 'Prefer small commits', description: 'Keep commits under a hundred lines', type: 'feedback' });
  const f3 = writeMemory(HOME, 'p2', 'three.md', { name: 'Use plain language', description: 'Avoid jargon in summaries', type: 'user' });
  const before = [f1, f2, f3].map((f) => fs.readFileSync(f, 'utf8'));
  const cand = runCli(HOME, ['candidates']).out;
  check('learn candidates lists undecided candidates with their files', cand.includes('Undecided memory candidates (2)') && cand.includes('p1/one.md') && cand.includes('p2/two.md') && cand.includes('p2/three.md') && cand.includes('(from 2 projects)'), cand);

  const noAs = runCli(HOME, ['promote', 'p1/one.md']);
  check('promote without --as is refused and changes nothing', noAs.code === 1 && /--as/.test(noAs.out) && store.readSuggestions(HOME).length === 0 && !fs.existsSync(store.learningPaths(HOME).rulesDir));
  const unknown = runCli(HOME, ['promote', 'p1/missing.md', '--as', 'Do a thing.']);
  check('promote of an unknown file is refused', unknown.code === 1 && /No user\/feedback memory file/.test(unknown.out));

  const pr = runCli(HOME, ['promote', 'p1/one.md', 'p2/two.md', '--as', 'Keep commits under one hundred changed lines.']);
  const ruleFile = path.join(HOME, '.claude', 'rules', 'user', 'learned-keep-commits-under-one-hundred-changed.md');
  const rows = store.readSuggestions(HOME);
  const item = store.readState(HOME).items['learned-keep-commits-under-one-hundred-changed'];
  check('promote with several files: one approved suggestion covering all files, rule written', pr.code === 0 && fs.existsSync(ruleFile) && rows.length === 1 && rows[0].status === 'approved'
    && rows[0].origin === 'promote' && rows[0].memory.length === 2 && rows[0].slug === item.slug, pr.out + JSON.stringify(rows));
  check('promote: item carries targets, text and source_text; harness stays claude', item && JSON.stringify(item.targets) === '["claude","codex"]' && item.text === 'Keep commits under one hundred changed lines.'
    && item.source_text === 'Keep commits under a hundred lines' && item.harness === 'claude' && item.kind === 'rule' && item.status === 'active', JSON.stringify(item));
  const ruleText = fs.readFileSync(ruleFile, 'utf8');
  const fm = reg.parseFrontmatter(ruleText) || {};
  check('promoted rule file: marker, targets, final sentence, original quoted', fm.source === 'learning-loop' && fm.targets === '["claude","codex"]' && ruleText.includes('- Keep commits under one hundred changed lines.') && ruleText.includes('> Keep commits under a hundred lines') && ruleText.includes('# Learned rule: learned-keep-commits-under-one-hundred-changed'), JSON.stringify(fm));
  const promoteAudit = store.readAudit(HOME).find((r) => r.action === 'promote');
  check('promote is audited', promoteAudit && promoteAudit.after.path === ruleFile && promoteAudit.slug === item.slug);
  check('promoted files are decided', review.memoryCandidates(HOME).length === 1 && !runCli(HOME, ['candidates']).out.includes('one.md'));
  check('promoting an already approved file is refused', runCli(HOME, ['promote', 'p1/one.md', '--as', 'Again.']).code === 1);

  const rb = runCli(HOME, ['rollback', promoteAudit.id]);
  check('rollback of promote: rule archived, suggestion removed, files undecided again', rb.code === 0 && !fs.existsSync(ruleFile) && store.readSuggestions(HOME).length === 0 && !store.readState(HOME).items[item.slug] && review.memoryCandidates(HOME).length === 2, rb.out);

  const sk = runCli(HOME, ['skip', 'p2/three.md', 'p1/one.md']);
  const skipRow = store.readSuggestions(HOME)[0];
  check('skip marks files dismissed, writes no rule', sk.code === 0 && skipRow.status === 'dismissed' && skipRow.origin === 'skip' && skipRow.memory.length === 2 && fs.readdirSync(store.learningPaths(HOME).rulesDir).length === 0, sk.out);
  check('skipped files are never suggested', !review.memoryCandidates(HOME).some((c) => c.memory.some((m) => m.file === 'one.md' || m.file === 'three.md')));
  const skipAudit = store.readAudit(HOME).find((r) => r.action === 'skip');
  const rbSkip = runCli(HOME, ['rollback', skipAudit.id]);
  check('rollback of skip: files undecided again', rbSkip.code === 0 && store.readSuggestions(HOME).length === 0 && review.memoryCandidates(HOME).length === 2, rbSkip.out);
  check('memory files are never changed', [f1, f2, f3].every((f, i) => fs.readFileSync(f, 'utf8') === before[i]));
  check('skip needs a file', runCli(HOME, ['skip']).code === 1);

  // A file already queued must go through approve/dismiss.
  review.review({ home: HOME, session: 's', now: NOW });
  const blocked = runCli(HOME, ['promote', 'p2/three.md', '--as', 'Use plain language.']);
  check('promote of a queued file points to approve/dismiss', blocked.code === 1 && /approve L\d/.test(blocked.out), blocked.out);
}

// ---------------------------------------------------------------- hook process + learned-skill use

{
  const HOME = newHome();
  writeMemory(HOME, 'p1', 'one.md', { name: 'Prefer small commits', description: 'Keep commits under a hundred lines', type: 'feedback' });
  store.writeAtomic(path.join(HOME, '.claude', 'skills', 'learned-a-then-b', 'SKILL.md'), '# s\n');
  store.writeState(HOME, { items: { 'learned-a-then-b': { slug: 'learned-a-then-b', kind: 'skill', status: 'active', path: path.join(HOME, '.claude', 'skills', 'learned-a-then-b'), approved_at: new Date(NOW - 5 * DAY).toISOString(), last_used_at: null, harness: 'claude' } }, last_curate_at: null });
  const transcript = path.join(ROOT, 't.jsonl');
  fs.writeFileSync(transcript, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'Summarize the release notes' } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Skill', input: { skill: 'learned-a-then-b' } }] } }),
    JSON.stringify({ type: 'assistant', isSidechain: true, message: { role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'Skill', input: { skill: 'learned-zzz' } }] } }),
  ].join('\n') + '\n');
  const env = Object.assign({}, process.env, { HOME, USERPROFILE: HOME });
  const t0 = Date.now();
  const r = cp.spawnSync('node', [REVIEW], { env, encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'SessionEnd', session_id: 'sess-a', transcript_path: transcript }) });
  const ms = Date.now() - t0;
  check('learning-review.js exits 0 and prints nothing', r.status === 0 && r.stdout === '' && r.stderr === '', `stdout=${JSON.stringify(r.stdout)} stderr=${r.stderr}`);
  check('learning-review.js runs under 500 ms (process start included)', ms < 500, `${ms} ms`);
  const rows = store.readSuggestions(HOME);
  check('hook queues the memory candidate', rows.length === 1 && rows[0].source === 'memory' && rows[0].session === 'sess-a' && rows[0].status === 'pending', JSON.stringify(rows));
  check('hook records the use of a learned skill (main thread only)', store.readState(HOME).items['learned-a-then-b'].last_used_at !== null);
  check('nothing written to rules/ or skills/ besides the fixture', !fs.existsSync(path.join(HOME, '.claude', 'rules')));
  const bad = cp.spawnSync('node', [REVIEW], { env, encoding: 'utf8', input: 'not json' });
  check('malformed payload -> silent exit 0', bad.status === 0 && bad.stdout === '');
  const missing = cp.spawnSync('node', [REVIEW], { env, encoding: 'utf8', input: JSON.stringify({ transcript_path: path.join(ROOT, 'nope.jsonl') }) });
  check('missing transcript -> silent exit 0', missing.status === 0 && missing.stdout === '');
}

// ---------------------------------------------------------------- dedupe

const skillCand = (a, b) => ({ kind: 'skill', name: `learned-${a}-then-${b}`, steps: [{ id: a, kind: 'skill' }, { id: b, kind: 'agent' }], intents: ['Debug'], evidence: ['w0', 'w1', 'w2'] });

{
  const HOME = newHome();
  const rule = (text) => ({ kind: 'rule', text, context: null, scope: 'global', evidence: ['s'] });
  review.queueSuggestions(HOME, [rule("Don't use tables.")], NOW, 's1');
  review.queueSuggestions(HOME, [rule("don't use TABLES")], NOW, 's2');
  check('dedupe: same normalized text queued once', store.readSuggestions(HOME).length === 1);
  runCli(HOME, ['dismiss', 'L1']);
  review.queueSuggestions(HOME, [rule("Don't use tables!")], NOW, 's3');
  check('dismissed key is never re-queued', store.readSuggestions(HOME).length === 1 && store.readSuggestions(HOME)[0].status === 'dismissed');
  check('every queued suggestion is audited', store.readAudit(HOME).filter((r) => r.action === 'suggest').length === 1);
}

// ---------------------------------------------------------------- approve rule + skill, registry

{
  const HOME = newHome();
  const PROJECT = path.join(ROOT, 'project');
  fs.mkdirSync(PROJECT, { recursive: true });
  review.queueSuggestions(HOME, [{ kind: 'rule', text: '표는 항상 한국어로 작성해줘, 영어 헤더 쓰지 마', context: { kind: 'agent', id: 'executor' }, scope: 'global', evidence: ['sess-a'] }], NOW, 'sess-a');
  const a = runCli(HOME, ['approve', 'L1', '--as', 'Write tables in Korean, with no English headers.']);
  const ruleFile = path.join(HOME, '.claude', 'rules', 'user', 'learned-write-tables-in-korean-with-no-english.md');
  const ruleText = fs.existsSync(ruleFile) ? fs.readFileSync(ruleFile, 'utf8') : '';
  check('approve rule -> rules/user/learned-<slug>.md', a.code === 0 && ruleText !== '', a.out);
  const fm = reg.parseFrontmatter(ruleText) || {};
  check('rule frontmatter: date, source, suggestion, evidence; no paths (global)', fm.source === 'learning-loop' && fm.suggestion === 'L1' && /^\d{4}-\d{2}-\d{2}$/.test(fm.date) && fm.evidence === '["sess-a"]' && !('paths' in fm), JSON.stringify(fm));
  check('rule body: imperative English + original sentence quoted', ruleText.includes('- Write tables in Korean, with no English headers.') && ruleText.includes('> 표는 항상 한국어로 작성해줘, 영어 헤더 쓰지 마') && ruleText.includes('`executor`'));
  check('approved suggestion marked approved', store.readSuggestions(HOME)[0].status === 'approved');
  const approveAudit = store.readAudit(HOME).find((r) => r.action === 'approve');
  check('approve audited with before/after paths', approveAudit && approveAudit.before.path === null && approveAudit.after.path === ruleFile);
  check('approving twice is refused', runCli(HOME, ['approve', 'L1']).code === 1);

  review.queueSuggestions(HOME, [{ kind: 'rule', text: '항상 존댓말로 답해줘', context: null, scope: 'global', evidence: ['s'] }], NOW, 's');
  runCli(HOME, ['approve', 'L2']);
  check('Korean-only rule without --as gets a stable slug', fs.existsSync(path.join(HOME, '.claude', 'rules', 'user', 'learned-rule-l2.md')));

  review.queueSuggestions(HOME, [skillCand('investigate', 'debugger')], NOW, 's');
  const b = runCli(HOME, ['approve', 'L3']);
  const skillFile = path.join(HOME, '.claude', 'skills', 'learned-investigate-then-debugger', 'SKILL.md');
  const skillText = fs.existsSync(skillFile) ? fs.readFileSync(skillFile, 'utf8') : '';
  const sfm = reg.parseFrontmatter(skillText) || {};
  check('approve skill -> skills/learned-<slug>/SKILL.md', b.code === 0 && sfm.name === 'learned-investigate-then-debugger', b.out);
  check('skill description names the intent and its keywords', /Debug/.test(sfm.description) && /debug, root cause/.test(sfm.description), sfm.description);
  check('skill body is an ordered procedure', skillText.includes('1. Use the `investigate` skill') && skillText.includes('2. Use the `debugger` agent') && skillText.includes('## Provenance'));
  const registry = reg.buildRegistry({ home: HOME, cwd: PROJECT, out: path.join(ROOT, 'reg.json') });
  const inReg = registry.skills.find((s) => s.id === 'learned-investigate-then-debugger');
  check('registry picks the learned skill up with its description', inReg && inReg.description.startsWith('Learned Debug workflow'), JSON.stringify(inReg));
  const debug = registry.intents.find((i) => i.name === 'Debug').candidates.map((c) => c.id);
  check('registry classifies the learned skill under its intent', debug.includes('learned-investigate-then-debugger'), debug.join(','));

  const list = runCli(HOME, ['list']);
  check('learn list shows learned items', list.out.includes('learned-investigate-then-debugger') && list.out.includes('3/20 live'), list.out);
  check('learn show <id> prints the suggestion', JSON.parse(runCli(HOME, ['show', 'L3']).out).kind === 'skill');
}

// ---------------------------------------------------------------- cap 20

{
  const HOME = newHome();
  const state = { items: {}, last_curate_at: null };
  for (let i = 0; i < 20; i++) {
    const p = path.join(HOME, '.claude', 'rules', 'user', `learned-r${i}.md`);
    store.writeAtomic(p, '# r\n');
    state.items[`learned-r${i}`] = { slug: `learned-r${i}`, kind: 'rule', status: i % 2 ? 'stale' : 'active', path: p, approved_at: new Date(NOW).toISOString(), harness: 'claude' };
  }
  store.writeState(HOME, state);
  review.queueSuggestions(HOME, [{ kind: 'rule', text: 'Always one more', context: null, scope: 'global', evidence: [] }], NOW, 's');
  const r = runCli(HOME, ['approve', 'L1']);
  check('approve beyond 20 live items is refused', r.code === 1 && /curate/.test(r.out) && store.readSuggestions(HOME)[0].status === 'pending', r.out);
  check('cap-20 refusal audited', store.readAudit(HOME).some((a) => a.action === 'cap_refused' && a.suggestion === 'L1'));
  check('no file written on refusal', fs.readdirSync(path.join(HOME, '.claude', 'rules', 'user')).length === 20);
}

// ---------------------------------------------------------------- curate + pin + rollback

{
  const HOME = newHome();
  const rule = (text) => ({ kind: 'rule', text, context: null, scope: 'global', evidence: [] });
  review.queueSuggestions(HOME, [skillCand('alpha', 'one'), skillCand('beta', 'one'), skillCand('gamma', 'one')], NOW, 's');
  runCli(HOME, ['approve', 'L1']);
  runCli(HOME, ['approve', 'L2']);
  runCli(HOME, ['approve', 'L3']);
  const slugs = Object.keys(store.readState(HOME).items).sort();
  check('three skills approved', slugs.join(',') === 'learned-alpha-then-one,learned-beta-then-one,learned-gamma-then-one', slugs.join(','));
  check('pin <slug>', runCli(HOME, ['pin', 'learned-gamma-then-one']).code === 0 && store.readState(HOME).items['learned-gamma-then-one'].pinned === true);

  const dry = runCli(HOME, ['curate', '--dry-run'], NOW + 31 * DAY);
  check('curate --dry-run reports but changes nothing', /Would change/.test(dry.out) && store.readState(HOME).items['learned-alpha-then-one'].status === 'active', dry.out);
  // A recorded use keeps beta fresh.
  const beta = store.readState(HOME);
  store.writeState(HOME, Object.assign({}, beta, { items: Object.assign({}, beta.items, { 'learned-beta-then-one': Object.assign({}, beta.items['learned-beta-then-one'], { last_used_at: new Date(NOW + 20 * DAY).toISOString() }) }) }));
  runCli(HOME, ['curate'], NOW + 31 * DAY);
  let st = store.readState(HOME).items;
  check('curate: 31 days unused -> stale', st['learned-alpha-then-one'].status === 'stale');
  check('curate: recently used -> stays active', st['learned-beta-then-one'].status === 'active');
  check('curate: pinned -> exempt', st['learned-gamma-then-one'].status === 'active');

  const alphaPath = st['learned-alpha-then-one'].path;
  const out100 = runCli(HOME, ['curate'], NOW + 100 * DAY);
  st = store.readState(HOME).items;
  check('curate: 100 days unused -> archived (moved, not deleted)', st['learned-alpha-then-one'].status === 'archived' && !fs.existsSync(alphaPath)
    && fs.existsSync(st['learned-alpha-then-one'].archived_path) && st['learned-alpha-then-one'].archived_path.startsWith(store.learningPaths(HOME).archive), out100.out);
  check('curate: pinned still exempt at 100 days', st['learned-gamma-then-one'].status === 'active' && fs.existsSync(st['learned-gamma-then-one'].path));

  const archiveRow = store.readAudit(HOME).filter((r) => r.action === 'archive' && r.slug === 'learned-alpha-then-one').pop();
  const rb = runCli(HOME, ['rollback', archiveRow.id], NOW + 100 * DAY);
  st = store.readState(HOME).items;
  check('rollback archive -> file back in place, status restored', rb.code === 0 && fs.existsSync(alphaPath) && st['learned-alpha-then-one'].status === 'stale', rb.out);
  check('rolling back the same mutation twice is refused', runCli(HOME, ['rollback', archiveRow.id]).code === 1);
  const refusedRow = { id: 'nope' };
  check('unknown audit id is refused', runCli(HOME, ['rollback', refusedRow.id]).code === 1);

  const approveRow = store.readAudit(HOME).find((r) => r.action === 'approve' && r.suggestion === 'L2');
  const betaPath = approveRow.after.path;
  const blocked = runCli(HOME, ['rollback', approveRow.id]);
  const staleRow = store.readAudit(HOME).find((r) => r.action === 'stale' && r.slug === 'learned-beta-then-one');
  check('rollback is last-in-first-out per item: a later mutation must go first', blocked.code === 1 && blocked.out.includes(`roll back ${staleRow.id}`) && fs.existsSync(betaPath), blocked.out);
  check('rollback stale -> active', runCli(HOME, ['rollback', staleRow.id]).code === 0 && store.readState(HOME).items['learned-beta-then-one'].status === 'active');
  const rb2 = runCli(HOME, ['rollback', approveRow.id]);
  check('rollback approve -> skill moved to the archive, suggestion pending again', rb2.code === 0 && !fs.existsSync(betaPath)
    && !store.readState(HOME).items['learned-beta-then-one'] && store.readSuggestions(HOME).find((s) => s.id === 'L2').status === 'pending', rb2.out);
  const archived = fs.readdirSync(store.learningPaths(HOME).archive, { recursive: true }).filter((f) => String(f).endsWith('learned-beta-then-one'));
  check('rolled-back approval kept in learned-archive/', archived.length === 1);

  const pinRow = store.readAudit(HOME).find((r) => r.action === 'pin');
  runCli(HOME, ['rollback', pinRow.id]);
  check('rollback pin -> unpinned', store.readState(HOME).items['learned-gamma-then-one'].pinned === false);

  review.queueSuggestions(HOME, [rule('Always delta')], NOW, 's');
  const dismissOut = runCli(HOME, ['dismiss', 'L4']).out;
  const dismissId = /audit (A\d+)/.exec(dismissOut)[1];
  runCli(HOME, ['rollback', dismissId]);
  check('rollback dismiss -> pending again', store.readSuggestions(HOME).find((s) => s.id === 'L4').status === 'pending');
  const suggestRow = store.readAudit(HOME).find((r) => r.action === 'suggest');
  check('a suggest row is not rollback-able (dismiss instead)', runCli(HOME, ['rollback', suggestRow.id]).code === 1);
  check('every rollback is itself audited', store.readAudit(HOME).filter((r) => r.action === 'rollback').length === 5);
}

{
  // An archived item keeps its slug: a later approval with the same name gets
  // its own slug, and rolling back the old approval never touches it.
  const HOME = newHome();
  review.queueSuggestions(HOME, [skillCand('zeta', 'one')], NOW, 's');
  runCli(HOME, ['approve', 'L1']);
  runCli(HOME, ['curate'], NOW + 100 * DAY);
  review.queueSuggestions(HOME, [skillCand('zeta', 'one')], NOW, 's');
  check('an approved key stays deduped after its item is archived', !store.readSuggestions(HOME).find((x) => x.id === 'L2'));
  review.queueSuggestions(HOME, [Object.assign(skillCand('zeta', 'one'), { steps: [{ id: 'zeta', kind: 'skill' }, { id: 'two', kind: 'agent' }] })], NOW, 's');
  runCli(HOME, ['approve', 'L2']);
  const items = store.readState(HOME).items;
  check('slug held by an archived item is not reused', items['learned-zeta-then-one'].status === 'archived' && items['learned-zeta-then-one-2'] && items['learned-zeta-then-one-2'].status === 'active', Object.keys(items).join(','));
  const firstApprove = store.readAudit(HOME).find((r) => r.action === 'approve' && r.suggestion === 'L1');
  const r = runCli(HOME, ['rollback', firstApprove.id]);
  check('rolling back the old approval leaves the newer item alone', r.code === 1 && fs.existsSync(items['learned-zeta-then-one-2'].path) && store.readState(HOME).items['learned-zeta-then-one-2'].status === 'active', r.out);
}

// ---------------------------------------------------------------- rules never age

{
  const HOME = newHome();
  review.queueSuggestions(HOME, [{ kind: 'rule', text: 'Keep answers short', context: null, scope: 'global', evidence: [] }, skillCand('eta', 'one')], NOW, 's');
  runCli(HOME, ['approve', 'L1']);
  runCli(HOME, ['approve', 'L2']);
  const ruleSlug = 'learned-keep-answers-short';
  const out = runCli(HOME, ['curate'], NOW + 400 * DAY);
  const st = store.readState(HOME).items;
  check('rules never become stale or archived, however long unused', st[ruleSlug].status === 'active' && fs.existsSync(st[ruleSlug].path), out.out);
  check('skills still age: archived after 90 days', st['learned-eta-then-one'].status === 'archived', out.out);
  const state = store.readState(HOME);
  store.writeState(HOME, Object.assign({}, state, { items: Object.assign({}, state.items, { [ruleSlug]: Object.assign({}, state.items[ruleSlug], { status: 'stale' }) }) }));
  const dry = runCli(HOME, ['curate', '--dry-run'], NOW + 400 * DAY);
  check('curate --dry-run reports a stale rule going back to active', /learned-keep-answers-short: stale -> active/.test(dry.out) && store.readState(HOME).items[ruleSlug].status === 'stale', dry.out);
  runCli(HOME, ['curate'], NOW + 400 * DAY);
  check('a stale rule becomes active again', store.readState(HOME).items[ruleSlug].status === 'active');
  const row = store.readAudit(HOME).filter((r) => r.action === 'reactivate' && r.slug === ruleSlug).pop();
  check('reactivation is audited', !!row && row.before.status === 'stale' && row.after.status === 'active');
}

// ---------------------------------------------------------------- shared rules

const SHARED_SLUG = 'learned-reply-briefly';
function codexItem(HOME, extra) {
  const state = store.readState(HOME);
  const item = Object.assign({ slug: SHARED_SLUG, kind: 'rule', status: 'active', pinned: false, path: path.join(HOME, '.codex', 'rules', `${SHARED_SLUG}.md`), suggestion: 'C1', approved_at: '2026-12-01T00:00:00.000Z', last_used_at: null, harness: 'codex', targets: ['claude', 'codex'], text: 'Reply briefly.', source_text: 'Keep replies short' }, extra);
  store.writeState(HOME, Object.assign({}, state, { items: Object.assign({}, state.items, { [item.slug]: item }) }));
  return item;
}
const mirror = (HOME) => path.join(HOME, '.claude', 'rules', 'user', `${SHARED_SLUG}.md`);

{
  const HOME = newHome();
  review.queueSuggestions(HOME, [{ kind: 'rule', text: '항상 존댓말로 답해줘', context: null, scope: 'global', evidence: [] }], NOW, 's');
  runCli(HOME, ['approve', 'L1', '--as', 'Answer politely.']);
  const it = Object.values(store.readState(HOME).items)[0];
  check('approved rule: targets, text, source_text; harness stays claude', JSON.stringify(it.targets) === '["claude","codex"]' && it.text === 'Answer politely.' && it.source_text === '항상 존댓말로 답해줘' && it.harness === 'claude', JSON.stringify(it));
  review.queueSuggestions(HOME, [skillCand('theta', 'one')], NOW, 's');
  runCli(HOME, ['approve', 'L2']);
  const sk = store.readState(HOME).items['learned-theta-then-one'];
  check('an approved skill is not shared', sk && !('targets' in sk) && !('text' in sk));
  review.queueSuggestions(HOME, [{ kind: 'rule', text: 'Plain wording only', context: null, scope: 'global', evidence: [] }], NOW, 's');
  runCli(HOME, ['approve', 'L3']);
  const plain = store.readState(HOME).items['learned-plain-wording-only'];
  check('approve without --as: text = source_text = the description', plain.text === 'Plain wording only' && plain.source_text === 'Plain wording only');
}

{
  const HOME = newHome();
  codexItem(HOME);
  codexItem(HOME, { slug: 'learned-legacy-rule', suggestion: 'C2', targets: undefined, text: 'Never shared.', path: path.join(HOME, '.codex', 'rules', 'learned-legacy-rule.md') });
  const s1 = runCli(HOME, ['sync']);
  check('sync creates our copy of a rule the other harness approved', fs.existsSync(mirror(HOME)) && /created/.test(s1.out), s1.out);
  const text = fs.readFileSync(mirror(HOME), 'utf8');
  const fm = reg.parseFrontmatter(text) || {};
  check('mirrored copy: marker, targets, final sentence and original quoted', fm.source === 'learning-loop' && fm.targets === '["claude","codex"]' && fm.date === '2026-12-01' && text.includes('# Learned rule: learned-reply-briefly') && text.includes('- Reply briefly.') && text.includes('> Keep replies short'), text);
  check('an item without targets is never synced', !fs.existsSync(path.join(HOME, '.claude', 'rules', 'user', 'learned-legacy-rule.md')));
  check('sync is idempotent', runCli(HOME, ['sync']).out === 'Shared rules are in sync.\n' && fs.readFileSync(mirror(HOME), 'utf8') === text);

  fs.writeFileSync(mirror(HOME), text.replace('- Reply briefly.', '- edited by accident'));
  const s2 = runCli(HOME, ['sync']);
  check('sync repairs a copy that drifted', /repaired/.test(s2.out) && fs.readFileSync(mirror(HOME), 'utf8') === text, s2.out);
  fs.rmSync(mirror(HOME));
  runCli(HOME, ['sync']);
  check('sync recreates a deleted copy', fs.readFileSync(mirror(HOME), 'utf8') === text);
  check('sync is audited, and a sync row is not rollback-able', store.readAudit(HOME).some((r) => r.action === 'sync' && r.slug === SHARED_SLUG) && runCli(HOME, ['rollback', store.readAudit(HOME).find((r) => r.action === 'sync').id]).code === 1);

  const listOut = runCli(HOME, ['list']).out;
  check('list shows a shared item from the other harness, once, and not the unshared one', listOut.includes(SHARED_SLUG) && listOut.includes('shared (codex)') && !listOut.includes('learned-legacy-rule') && listOut.includes('1/20 live'), listOut);
  check('pin works on a shared item from the other harness', runCli(HOME, ['pin', SHARED_SLUG]).code === 0 && store.readState(HOME).items[SHARED_SLUG].pinned === true);
  const pinRow = store.readAudit(HOME).find((r) => r.action === 'pin');
  check('rollback of a pin on a shared item', runCli(HOME, ['rollback', pinRow.id]).code === 0 && store.readState(HOME).items[SHARED_SLUG].pinned === false);
  check('unpin works on a shared item from the other harness', runCli(HOME, ['pin', SHARED_SLUG]).code === 0 && runCli(HOME, ['unpin', SHARED_SLUG]).code === 0 && store.readState(HOME).items[SHARED_SLUG].pinned === false);

  // The other harness archives the item: our copy goes to the learned archive.
  codexItem(HOME, { status: 'archived', archived_path: '/elsewhere' });
  const s3 = runCli(HOME, ['sync']);
  check('sync moves our copy to the archive when the other harness archived the item', !fs.existsSync(mirror(HOME)) && /archived/.test(s3.out)
    && fs.readdirSync(store.learningPaths(HOME).archive, { recursive: true }).some((f) => String(f).endsWith(`${SHARED_SLUG}.md`)), s3.out);
  codexItem(HOME, { status: 'stale' });
  runCli(HOME, ['sync']);
  check('a stale shared rule is mirrored again', fs.existsSync(mirror(HOME)));
  const cur = runCli(HOME, ['curate'], NOW + 200 * DAY);
  check('curate sets a stale shared rule back to active', store.readState(HOME).items[SHARED_SLUG].status === 'active', cur.out);

  // The other harness rolled the approval back: the item is gone from the state.
  const state = store.readState(HOME);
  const items = Object.assign({}, state.items);
  delete items[SHARED_SLUG];
  store.writeState(HOME, Object.assign({}, state, { items }));
  runCli(HOME, ['sync']);
  check('sync moves our copy to the archive when the other harness rolled the item back', !fs.existsSync(mirror(HOME)));
}

{
  // A user's own file with the same name is never touched.
  const HOME = newHome();
  codexItem(HOME);
  const mine = '# my own notes\n\nKeep this exactly.\n';
  store.writeAtomic(mirror(HOME), mine);
  runCli(HOME, ['sync']);
  check('sync leaves a user-written file with the same name alone', fs.readFileSync(mirror(HOME), 'utf8') === mine);
  codexItem(HOME, { status: 'archived', archived_path: '/elsewhere' });
  runCli(HOME, ['sync']);
  check('... also when the item is archived', fs.readFileSync(mirror(HOME), 'utf8') === mine);
  const state = store.readState(HOME);
  const items = Object.assign({}, state.items);
  delete items[SHARED_SLUG];
  store.writeState(HOME, Object.assign({}, state, { items }));
  runCli(HOME, ['sync']);
  check('... and when the item is gone', fs.readFileSync(mirror(HOME), 'utf8') === mine);
  const lookalike = '---\nsource: learning-loop\n---\n\n# Learned rule: learned-other-slug\n\nOld approval without targets.\n';
  const lookFile = path.join(HOME, '.claude', 'rules', 'user', 'learned-other-slug.md');
  store.writeAtomic(lookFile, lookalike);
  runCli(HOME, ['sync']);
  check('an unshared learned rule (no targets) is not archived by sync', fs.readFileSync(lookFile, 'utf8') === lookalike);
  fs.writeFileSync(store.learningPaths(HOME).items, '{ not json');
  const marked = path.join(HOME, '.claude', 'rules', 'user', 'learned-shared-x.md');
  store.writeAtomic(marked, '---\nsource: learning-loop\ntargets: ["claude","codex"]\n---\n\n# Learned rule: learned-shared-x\n');
  runCli(HOME, ['sync']);
  check('an unreadable state file never archives anything', fs.existsSync(marked));
}

{
  // Rollback of an approval the other harness made: our copy is archived, theirs is left to them.
  const HOME = newHome();
  const item = codexItem(HOME);
  runCli(HOME, ['sync']);
  store.audit(HOME, NOW, 'approve', { suggestion: 'C1', slug: SHARED_SLUG, before: { status: 'pending', path: null }, after: { status: 'active', path: item.path } });
  const rb = runCli(HOME, ['rollback', store.readAudit(HOME).find((r) => r.action === 'approve').id]);
  check('rollback works on a shared item the other harness approved', rb.code === 0 && !fs.existsSync(mirror(HOME)) && !store.readState(HOME).items[SHARED_SLUG], rb.out);
}

{
  // One item counts once against the cap, whichever harness approved it.
  const HOME = newHome();
  for (let i = 0; i < 19; i++) {
    const p = path.join(HOME, '.claude', 'rules', 'user', `learned-r${i}.md`);
    store.writeAtomic(p, '# r\n');
    const state = store.readState(HOME);
    store.writeState(HOME, Object.assign({}, state, { items: Object.assign({}, state.items, { [`learned-r${i}`]: { slug: `learned-r${i}`, kind: 'rule', status: 'active', path: p, approved_at: new Date(NOW).toISOString(), harness: 'claude' } }) }));
  }
  codexItem(HOME);
  runCli(HOME, ['sync']);
  check('a shared item from the other harness counts once toward the 20', store.liveItems(store.readState(HOME), HOME).length === 20);
  review.queueSuggestions(HOME, [{ kind: 'rule', text: 'One too many', context: null, scope: 'global', evidence: [] }], NOW, 's');
  check('approving beyond the cap is refused', runCli(HOME, ['approve', 'L1']).code === 1);
}

// ---------------------------------------------------------------- SessionStart surfacing

{
  const HOME = newHome();
  const rule = (text) => ({ kind: 'rule', text, context: null, scope: 'global', evidence: [] });
  check('no pending -> session-start prints nothing', runCli(HOME, ['session-start']).out === '');
  review.queueSuggestions(HOME, [rule('Always one'), rule('Always two'), rule('Always three')], NOW, 's');
  const out = runCli(HOME, ['session-start']).out.trim().split('\n');
  check('session-start: at most 2 [Learn] lines', out.length === 2 && out.every((l) => l.startsWith('[Learn] L')), out.join(' | '));
  check('[Learn] line carries approve and dismiss commands', out[0].includes('persona-rule.js learn approve L1') && out[0].includes('persona-rule.js learn dismiss L1'));
  check('[Learn] line notes the rest', out[1].includes('+1 more'));
  const st = store.readState(HOME);
  check('session-start ran the weekly curate', !!st.last_curate_at);
  store.writeState(HOME, Object.assign({}, st, { last_curate_at: new Date(NOW - 3 * DAY).toISOString() }));
  runCli(HOME, ['session-start']);
  check('weekly curate skipped within 7 days', store.readState(HOME).last_curate_at === new Date(NOW - 3 * DAY).toISOString());

  // Through the real session-start.sh, with network installs stubbed.
  const PROJECT = fs.mkdtempSync(path.join(ROOT, 'proj-'));
  const stubBin = fs.mkdtempSync(path.join(ROOT, 'bin-'));
  for (const tool of ['omc', 'oh-my-opencode', 'ast-grep']) fs.writeFileSync(path.join(stubBin, tool), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(stubBin, 'npm'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  fs.mkdirSync(path.join(HOME, '.claude', 'skills', 'pdf'), { recursive: true });
  const env = Object.assign({}, process.env, { HOME, USERPROFILE: HOME, PATH: `${stubBin}${path.delimiter}${process.env.PATH}` });
  const r = cp.spawnSync('bash', [path.join(HOOKS, 'session-start.sh')], { cwd: PROJECT, env, encoding: 'utf8' });
  const lines = r.stdout.trim().split('\n').filter(Boolean);
  let ctx = '';
  try { ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext; } catch { /* checked below */ }
  check('session-start.sh stays exactly one JSON document', lines.length === 1 && ctx !== '', r.stdout.slice(0, 200));
  const learnLines = ctx.split('\n').filter((l) => l.startsWith('[Learn]'));
  check('session-start.sh injects <= 2 [Learn] lines', learnLines.length === 2, learnLines.join(' | '));
}

// ---------------------------------------------------------------- CLI entry + hook registration

{
  const HOME = newHome();
  const env = Object.assign({}, process.env, { HOME, USERPROFILE: HOME });
  const r = cp.spawnSync('node', [PERSONA, 'learn', 'list'], { cwd: ROOT, env, encoding: 'utf8' });
  check('persona-rule.js learn list works without a .briefing vault', r.status === 0 && r.stdout.includes('No pending suggestions.'), r.stdout);
  const u = cp.spawnSync('node', [PERSONA, 'learn', 'bogus'], { cwd: ROOT, env, encoding: 'utf8' });
  check('unknown learn command -> usage, exit 1', u.status === 1 && u.stdout.includes('Usage'));
  const hooksJson = JSON.parse(fs.readFileSync(path.join(HOOKS, 'hooks.json'), 'utf8')).hooks;
  check('learning-review.js registered on SessionEnd', (hooksJson.SessionEnd || []).some((g) => g.hooks.some((h) => h.command === 'node "$HOME/.claude/hooks/learning-review.js"')));
  const installSh = fs.readFileSync(path.join(REPO_ROOT, 'install.sh'), 'utf8');
  check('install.sh copies and manifests the learning hooks', ['learning-store.js', 'learning-cli.js', 'learning-review.js'].every((f) => installSh.includes(`hooks/${f}"`) && new RegExp(`for f in [^\\n]*${f}`).test(installSh)));
}

check('nothing was written to the real home', !fs.existsSync(path.join(os.homedir(), '.config', 'agent-harness', 'learning-audit.jsonl'))
  || fs.statSync(path.join(os.homedir(), '.config', 'agent-harness', 'learning-audit.jsonl')).mtimeMs < NOW - 1000);

fs.rmSync(ROOT, { recursive: true, force: true });

const failed = results.filter((ok) => !ok).length;
console.log(failed ? `${failed} FAILED` : 'ALL PASSED');
process.exit(failed ? 1 : 0);
