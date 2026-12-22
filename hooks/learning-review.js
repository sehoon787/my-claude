#!/usr/bin/env node
// SessionEnd hook: queue rule suggestions for the user to approve
// (hooks/learning-cli.js) and record when an approved learned skill was used.
// Deterministic, no LLM call, no network, prints nothing, never throws.
//
// Rule candidates come from Claude Code's own project memory: every
// <projects root>/*/memory/*.md (MEMORY.md excluded) whose frontmatter type is
// `user` or `feedback`. `type:` may sit at the top level or under `metadata:`.
// The same preference saved in several projects becomes one candidate.
//
// Grouping (similar()): each file becomes two token sets, one from its name
// and one from name + description. Latin words are lowercased, lose a plural
// "s", and stop words and 1-2 letter words are dropped; a Hangul run becomes
// its character bigrams, so Korean particles ("한국어로" vs "한국어는") still
// share tokens. A few concepts are folded to one token so wording and language
// do not hide a duplicate: report/reply/answer/response/보고/답변 -> one
// "respond" token, korean/한국어/한글 -> one token, english/영어 -> one token.
// Two files are the same rule when their name sets share >= 2 tokens with
// Jaccard >= 0.6, or their full sets share >= 2 tokens with Jaccard >= 0.5. A
// file joins a group only if it is similar to EVERY member and no member is
// from its own project, so a missed duplicate is preferred to a merge of
// different rules.
//
// A candidate's key is `memory:<project dir>/<file>`; a file already in an
// approved or dismissed suggestion is never suggested again. Memory files stay
// on disk, so a full queue loses nothing: nothing is audited when the queue is
// full and the candidates come back when a slot frees up.
//
//   node learning-review.js   (stdin: SessionEnd payload with transcript_path)
'use strict';
const fs = require('fs');
const path = require('path');
const store = require('./learning-store.js');

const MEMORY_FILE_MAX_BYTES = 64 * 1024;
const TRANSCRIPT_TAIL_BYTES = 32 * 1024 * 1024;
const MEMORY_TYPES = new Set(['user', 'feedback']);
const MIN_SHARED_TOKENS = 2;
const MIN_JACCARD_NAME = 0.6;
const MIN_JACCARD_ALL = 0.5;
const CONCEPTS = new Map([
  ...['report', 'reply', 'respond', 'response', 'answer', 'communicate', '보고', '답변', '응답'].map((w) => [w, 'concept:respond']),
  ...['korean', '한국어', '한글'].map((w) => [w, 'concept:korean']),
  ...['english', '영어'].map((w) => [w, 'concept:english']),
]);
const HANGUL_CONCEPTS = /(한국어|한글|영어|보고|답변|응답)/;
const STOPWORDS = new Set(('the and for with that this from into onto when then than not are was were been being have has had will would should must can could may might shall ' +
  'you your our their its but any all use used using user users feedback rule rules always never prefer prefers please make sure instead dont do does did get got ' +
  'before after about over under only also each every more most such very just like want wants need needs ' +
  'who what how why where which while them they there here his her him she out off per via yes ' +
  '항상 하지 해줘 합니 니다 주세 세요 할때 때는 사용 한다').split(/\s+/));

// ---------------------------------------------------------------- memory files

const within = (child, root) => child === root || child.startsWith(root + path.sep);

function unquote(v) {
  return String(v).trim().replace(/^(["'])(.*)\1$/, '$2').trim();
}

// Frontmatter of a memory file -> {name, description, type, body}; type is
// read at the top level or nested under `metadata:` (block or inline form).
function parseMemory(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return null;
  const out = { name: '', description: '', type: '', body: text.slice(m[0].length) };
  let inMeta = false;
  for (const line of m[1].split(/\r?\n/)) {
    const nested = /^\s+/.test(line);
    const kv = /^\s*([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const [, key, value] = kv;
    if (!nested) {
      inMeta = key === 'metadata';
      if (inMeta) {
        const inline = /\btype\s*:\s*["']?([A-Za-z]+)/.exec(value);
        if (inline && !out.type) out.type = inline[1];
      } else if (key === 'name' || key === 'description' || key === 'type') out[key] = unquote(value);
    } else if (inMeta && key === 'type' && !out.type) out.type = unquote(value);
  }
  return out;
}

function firstBodyLine(body) {
  for (const line of body.split(/\r?\n/)) {
    const t = line.replace(/^[\s#>*\-]+/, '').trim();
    if (t) return t;
  }
  return '';
}

function readMemoryFile(real) {
  const st = fs.statSync(real);
  if (!st.isFile() || st.size > MEMORY_FILE_MAX_BYTES) return null;
  const parsed = parseMemory(fs.readFileSync(real, 'utf8'));
  if (!parsed || !MEMORY_TYPES.has(parsed.type.toLowerCase())) return null;
  const text = parsed.description || firstBodyLine(parsed.body);
  return text ? { name: parsed.name, text, mtimeMs: st.mtimeMs } : null;
}

// Every user/feedback memory file under the projects root, sorted by key:
// [{project, file, key, name, text, mtimeMs}]. Real paths are deduped, and a
// symlink that leads outside the root is never followed. Never throws.
function scanMemoryFiles(projectsRoot) {
  const found = [];
  let root;
  try { root = fs.realpathSync(projectsRoot); } catch { return found; }
  const seen = new Set();
  let projects = [];
  try { projects = fs.readdirSync(root).sort(); } catch { return found; }
  for (const project of projects) {
    try {
      const memDir = fs.realpathSync(path.join(root, project, 'memory'));
      if (!within(memDir, root)) continue;
      for (const file of fs.readdirSync(memDir).sort()) {
        if (!file.endsWith('.md') || file === 'MEMORY.md') continue;
        try {
          const real = fs.realpathSync(path.join(memDir, file));
          if (!within(real, root) || seen.has(real)) continue;
          seen.add(real);
          const mem = readMemoryFile(real);
          if (mem) found.push(Object.assign({ project, file, key: `memory:${project}/${file}` }, mem));
        } catch { /* unreadable or broken file: skip it */ }
      }
    } catch { /* no memory dir, or a link out of the root */ }
  }
  return found;
}

// ---------------------------------------------------------------- grouping

function tokenSet(text) {
  const out = new Set();
  for (const run of text.toLowerCase().match(/\p{Script=Hangul}+|(?:(?!\p{Script=Hangul})[\p{L}\p{N}])+/gu) || []) {
    if (/^\p{Script=Hangul}/u.test(run)) {
      run.split(HANGUL_CONCEPTS).forEach((piece, i) => {
        if (i % 2) out.add(CONCEPTS.get(piece));
        else for (let j = 0; j + 2 <= piece.length; j++) if (!STOPWORDS.has(piece.slice(j, j + 2))) out.add(piece.slice(j, j + 2));
      });
    } else {
      const stem = run.length > 3 && run.endsWith('s') && !run.endsWith('ss') ? run.slice(0, -1) : run;
      const concept = CONCEPTS.get(run) || CONCEPTS.get(stem);
      if (concept) out.add(concept);
      else if (stem.length > 2 && !STOPWORDS.has(stem) && !STOPWORDS.has(run)) out.add(stem);
    }
  }
  return out;
}

// {name, all}: token sets of the file's name and of its name + description.
function tokens(f) {
  const name = f.name.replace(/[_-]+/g, ' ');
  return { name: tokenSet(name), all: tokenSet(`${name} ${f.text}`) };
}

function overlaps(a, b, minJaccard) {
  let shared = 0;
  for (const t of a) if (b.has(t)) shared++;
  return shared >= MIN_SHARED_TOKENS && shared / (a.size + b.size - shared) >= minJaccard;
}

function similar(a, b) {
  return overlaps(a.name, b.name, MIN_JACCARD_NAME) || overlaps(a.all, b.all, MIN_JACCARD_ALL);
}

// Greedy and deterministic (files arrive sorted by key): [[file, ...], ...].
function groupSimilar(files) {
  const groups = [];
  for (const f of files) {
    const tk = tokens(f);
    const home = groups.find((g) => g.every((m) => m.file.project !== f.project && similar(m.tokens, tk)));
    if (home) home.push({ file: f, tokens: tk });
    else groups.push([{ file: f, tokens: tk }]);
  }
  return groups.map((g) => g.map((m) => m.file));
}

const refOf = (f) => `${f.project}/${f.file}`;

// Memory refs ("project/file") of our suggestions in the given statuses.
function decidedRefs(rows, statuses) {
  const refs = new Set();
  for (const r of rows) {
    if (!store.isOurs(r) || !statuses.includes(r.status)) continue;
    for (const m of r.memory || []) refs.add(`${m.project}/${m.file}`);
  }
  return refs;
}

// Undecided rule candidates, cross-project groups first, then newest first:
// [{kind:'rule', source:'memory', key, text, memory:[{project, file}]}].
function memoryCandidates(home, opts) {
  try {
    const root = (opts && opts.projectsRoot) || store.learningPaths(home).projectsDir;
    const rows = store.readSuggestions(home);
    const approved = decidedRefs(rows, ['approved']);
    const dismissed = decidedRefs(rows, ['dismissed']);
    const ranked = [];
    for (const group of groupSimilar(scanMemoryFiles(root))) {
      if (group.some((f) => approved.has(refOf(f)))) continue;
      const rest = group.filter((f) => !dismissed.has(refOf(f)));
      if (!rest.length) continue;
      const newest = rest.reduce((a, b) => (b.mtimeMs > a.mtimeMs ? b : a));
      const projects = new Set(rest.map((f) => f.project)).size;
      ranked.push({ projects, mtimeMs: newest.mtimeMs, cand: { kind: 'rule', source: 'memory', key: newest.key, text: newest.text, memory: rest.map((f) => ({ project: f.project, file: f.file })) } });
    }
    return ranked
      .sort((a, b) => (b.projects > 1) - (a.projects > 1) || b.mtimeMs - a.mtimeMs || (a.cand.key < b.cand.key ? -1 : 1))
      .map((r) => r.cand);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------- transcript

function readTail(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, TRANSCRIPT_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

// Slugs of learned-* skills the main thread called with the Skill tool.
function learnedSkillUses(file) {
  const used = new Set();
  let text = '';
  try { text = readTail(file); } catch { return []; }
  for (const line of text.split('\n')) {
    if (!line.includes('"name":"Skill"') || !line.includes(store.LEARNED_PREFIX)) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || e.isSidechain) continue;
    const content = (e.message && e.message.content) || [];
    for (const c of Array.isArray(content) ? content : []) {
      const id = c && c.type === 'tool_use' && c.name === 'Skill' && c.input && c.input.skill ? String(c.input.skill).replace(/^\//, '') : '';
      if (id.startsWith(store.LEARNED_PREFIX)) used.add(id);
    }
  }
  return [...used];
}

// ---------------------------------------------------------------- queue

function markUsed(state, slug, now) {
  const item = state.items[slug];
  if (!item || item.status === 'archived') return false;
  state.items[slug] = Object.assign({}, item, { last_used_at: store.iso(now) });
  return true;
}

// Queue candidates: skip a key or a memory file already in any suggestion, and
// stop at MAX_PENDING without writing anything (memory stays on disk).
function queueSuggestions(home, candidates, now, session) {
  const rows = store.readSuggestions(home);
  const known = new Set();
  for (const r of rows) if (store.isOurs(r)) for (const m of r.memory || []) known.add(`${m.project}/${m.file}`);
  const added = [];
  for (const cand of candidates) {
    const key = store.suggestionKey(cand);
    if (rows.some((r) => r.key === key && store.isOurs(r))) continue;
    if ((cand.memory || []).some((m) => known.has(`${m.project}/${m.file}`))) continue;
    if (rows.filter((r) => r.status === 'pending' && store.isOurs(r)).length >= store.MAX_PENDING) break;
    const row = Object.assign({ id: store.nextSuggestionId(rows), kind: cand.kind, status: 'pending', key, created_at: store.iso(now), harness: store.HARNESS, session: session || 'unknown' }, cand);
    rows.push(row);
    added.push(row);
    store.audit(home, now, 'suggest', { suggestion: row.id, key, before: null, after: { status: 'pending' } });
  }
  if (added.length) store.writeSuggestions(home, rows);
  return added;
}

function review(opts) {
  const o = opts || {};
  const now = o.now || Date.now();
  const state = store.readState(o.home);
  const used = (o.transcriptPath ? learnedSkillUses(o.transcriptPath) : []).filter((slug) => markUsed(state, slug, now));
  if (used.length) store.writeState(o.home, state);
  return queueSuggestions(o.home, memoryCandidates(o.home, { projectsRoot: o.projectsRoot }), now, o.session);
}

function main() {
  let input = {};
  try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { return; }
  review({ transcriptPath: input.transcript_path, session: input.session_id ? String(input.session_id) : 'unknown' });
}

module.exports = { groupSimilar, learnedSkillUses, memoryCandidates, parseMemory, queueSuggestions, review, scanMemoryFiles, similar, tokens };

if (require.main === module) {
  try { main(); } catch { /* fail open: session end must never error */ }
}
