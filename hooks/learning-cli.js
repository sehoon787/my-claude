// Learning loop CLI, reached through `node persona-rule.js learn ...`:
//
//   learn list                      pending suggestions + learned items (shared ones too)
//   learn show <id|slug>            one suggestion or item in full
//   learn candidates                every undecided memory candidate, with its files
//   learn promote <project/file> ... --as "<rule>"
//                                   approve one rule made from memory files, in one step
//   learn skip <project/file> ...   mark memory files decided; never suggested again
//   learn approve <id> [--as "<imperative English>"]
//                                   write the rule/skill (user-owned layer only)
//   learn dismiss <id>              never suggest this key again
//   learn pin <slug> / unpin <slug> exempt an item from the curator
//   learn curate [--dry-run]        skills: active -> stale (30 d unused) -> archived (90 d);
//                                   rules never age and a stale rule goes back to active
//   learn sync                      mirror shared rules approved by the other harness
//   learn rollback <audit-id>       undo one mutation from learning-audit.jsonl
//   learn session-start             (SessionStart) sync, weekly silent curate, <= 2 [Learn] lines
//
// Nothing reaches ~/.claude/rules or ~/.claude/skills except through
// `approve`, `promote` and `sync`. Nothing is deleted: curate, sync and
// rollback move files into ~/.config/agent-harness/learned-archive/. Every
// mutation is audited. Memory files are only read, never changed.
//
// A newly approved rule carries `targets: ["claude","codex"]`, `text` (the
// final rule sentence) and `source_text` (the original description) in
// learning-items.json; the other harness mirrors it from those fields.
'use strict';
const fs = require('fs');
const path = require('path');
const store = require('./learning-store.js');
const adoption = require('./adoption-store.js');
const memory = require('./learning-review.js');

const STALE_DAYS = 30;
const ARCHIVE_DAYS = 90;
const CURATE_EVERY_DAYS = 7;
const SURFACE_MAX = 2;
const SHORT_TEXT_MAX = 80;
const SKILL_DESC_MAX = 200;
const CMD = 'node ~/.claude/hooks/persona-rule.js learn';
const USAGE = `Usage: persona-rule.js learn <list | show <id> | candidates | promote <project/file>... --as "<rule>" | skip <project/file>... | approve <id> [--as "<rule in English>"] | dismiss <id> | pin <slug> | unpin <slug> | curate [--dry-run] | sync | rollback <audit-id>>\n`;

function day(now) {
  return store.iso(now).slice(0, 10);
}

function findSuggestion(rows, id) {
  return rows.find((s) => store.isOurs(s) && s.id.toLowerCase() === String(id || '').toLowerCase()) || null;
}

function replaceRow(rows, next) {
  return rows.map((r) => (r.id === next.id && store.isOurs(r) ? next : r));
}

function stepLabel(st) {
  return st.kind === 'skill' ? `/${st.id}` : st.id;
}

function fromProjects(s) {
  const n = new Set((s.memory || []).map((m) => m.project)).size;
  return `from ${n} project${n === 1 ? '' : 's'}`;
}

function shortText(s) {
  if (s.kind === 'skill') return `${s.name} = ${s.steps.map(stepLabel).join(' → ')} (adopted in ${(s.evidence || []).length} sessions)`;
  const t = s.text.length > SHORT_TEXT_MAX ? `${s.text.slice(0, SHORT_TEXT_MAX - 1)}…` : s.text;
  if (s.source === 'memory') return `"${t}" (${fromProjects(s)})`;
  return `"${t}"${s.context ? ` (after ${s.context.id})` : ''}`;
}

// ---------------------------------------------------------------- rendering

// A slug is taken while its file exists or any item (archived too) holds it.
function uniqueTarget(dir, base, suffix, items) {
  const taken = (name) => store.exists(path.join(dir, name + suffix)) || !!items[name];
  let name = base;
  for (let i = 2; taken(name); i++) name = `${base}-${i}`;
  return name;
}

// r: {suggestion, text (final rule), sourceText, evidence, context, date, shared}
// A shared rule lists `targets` in its frontmatter; that line and the
// `source: learning-loop` + heading lines are the provenance sync checks.
function renderRule(r, slug) {
  const imperative = r.text && r.text !== r.sourceText
    ? `- ${r.text.trim()}`
    : 'Follow the user\'s standing instruction quoted below, as written, in every session.';
  const context = r.context ? `\nStated right after the \`${r.context.id}\` ${r.context.kind} returned a result.` : '';
  return [
    '---',
    `date: ${r.date}`,
    'source: learning-loop',
    `suggestion: ${r.suggestion}`,
    `evidence: ${JSON.stringify(r.evidence || [])}`,
    ...(r.shared ? [`targets: ${JSON.stringify(store.SHARED_TARGETS)}`] : []),
    '---',
    '',
    `# Learned rule: ${slug}`,
    '',
    imperative,
    '',
    `> ${String(r.sourceText).replace(/\s+/g, ' ')}`,
    context,
    '',
    `Approved by the user on ${r.date} through the learning loop. Review or roll back: \`${CMD} list\`.`,
    '',
  ].join('\n');
}

function sharedRule(item) {
  return { suggestion: item.suggestion || '', text: item.text, sourceText: item.source_text || item.text, evidence: [], context: null, date: String(item.approved_at).slice(0, 10), shared: true };
}

// The file's text when it carries our provenance for this slug, else null.
function ownedRule(file, slug) {
  try {
    const t = fs.readFileSync(file, 'utf8');
    return t.startsWith('---') && t.includes('\nsource: learning-loop\n') && t.includes(`\n# Learned rule: ${slug}\n`) ? t : null;
  } catch {
    return null;
  }
}

function intentKeywords(intents) {
  const map = adoption.readJson(path.join(__dirname, 'routing-map.json'), null);
  const byName = new Map(((map && map.intents) || []).map((i) => [i.name, i.description_keywords || []]));
  return [...new Set(intents.flatMap((name) => byName.get(name) || []))].slice(0, 4);
}

// The registry routes a skill by its description, so it names the intent
// and that intent's description keywords.
function skillDescription(s) {
  const intents = s.intents || [];
  const keywords = intentKeywords(intents);
  const flow = s.steps.map(stepLabel).join(' then ');
  let d = `Learned ${intents[0] ? `${intents[0]} ` : ''}workflow the user adopted: ${flow}.`;
  if (keywords.length) d += ` Use for ${keywords.join(', ')} tasks.`;
  return d.length > SKILL_DESC_MAX ? `${d.slice(0, SKILL_DESC_MAX - 1)}…` : d;
}

function renderSkill(s, name, now) {
  const steps = s.steps.map((st, i) => {
    const how = st.kind === 'skill' ? `the \`${st.id}\` skill (Skill tool, skill \`${st.id}\`)` : `the \`${st.id}\` agent (Agent tool, subagent_type \`${st.id}\`)`;
    return `${i + 1}. Use ${how}${i ? ', giving it the result of the previous step' : ''}.`;
  });
  return [
    '---',
    `name: ${name}`,
    `description: ${JSON.stringify(skillDescription(s))}`,
    '---',
    '',
    `# Learned workflow: ${s.steps.map((st) => st.id).join(' → ')}`,
    '',
    `The user accepted these results back to back in ${(s.evidence || []).length} sessions${(s.intents || []).length ? ` (${s.intents.join(', ')})` : ''}. When a task matches, run them as one procedure:`,
    '',
    ...steps,
    '',
    '## Provenance',
    '',
    '- source: learning-loop',
    `- suggestion: ${s.id}`,
    `- approved: ${day(now)}`,
    `- evidence sessions: ${(s.evidence || []).join(', ')}`,
    `- review or roll back: \`${CMD} list\``,
    '',
  ].join('\n');
}

// ---------------------------------------------------------------- commands

function list(args, ctx) {
  const rows = store.readSuggestions(ctx.home).filter(store.isOurs);
  const pending = rows.filter((s) => s.status === 'pending');
  const state = store.readState(ctx.home);
  const items = Object.values(state.items).filter(store.isVisible);
  ctx.out(pending.length ? `Pending suggestions (${pending.length}/${store.MAX_PENDING}):\n` : 'No pending suggestions.\n');
  for (const s of pending) ctx.out(`  ${s.id}  ${s.kind.padEnd(5)}  ${day(Date.parse(s.created_at))}  ${shortText(s)}\n`);
  const live = store.liveItems(state, ctx.home).length;
  ctx.out(items.length ? `Learned items (${live}/${store.MAX_ACTIVE_ITEMS} live):\n` : 'No learned items yet.\n');
  const ledger = adoption.readLedger(ctx.home);
  for (const it of items) {
    const last = day(store.lastUseMs(it, ledger) || Date.parse(it.approved_at));
    const shared = store.sharesWith(it) ? `  shared (${it.harness || store.HARNESS})` : '';
    ctx.out(`  ${it.slug}  ${it.kind.padEnd(5)}  ${it.status.padEnd(8)}  last use ${last}${it.pinned ? '  pinned' : ''}${shared}  ${it.status === 'archived' ? it.archived_path : store.itemFile(ctx.home, it)}\n`);
  }
  return 0;
}

function show(args, ctx) {
  const s = findSuggestion(store.readSuggestions(ctx.home), args[0]);
  const item = store.readState(ctx.home).items[args[0]];
  if (!s && !item) { ctx.out(`No suggestion or learned item: ${args[0] || '(none)'}\n`); return 1; }
  ctx.out(JSON.stringify(s || item, null, 2) + '\n');
  return 0;
}

// Writes the rule or skill for suggestion row `s` (pending, or a new promote
// row) and records the approval. Returns the exit code.
function activate(ctx, rows, s, asText) {
  const state = store.readState(ctx.home);
  if (store.liveItems(state, ctx.home).length >= store.MAX_ACTIVE_ITEMS) {
    store.audit(ctx.home, ctx.now, 'cap_refused', { suggestion: s.id, key: s.key, reason: `${store.MAX_ACTIVE_ITEMS} learned items already live` });
    ctx.out(`Refused: ${store.MAX_ACTIVE_ITEMS} learned items are already live. Run \`${CMD} curate\` or roll back an approval first, then approve again.\n`);
    return 1;
  }
  const p = store.learningPaths(ctx.home);
  const approvedAt = store.iso(ctx.now);
  let slug;
  let target;
  let shared = {};
  if (s.kind === 'rule') {
    const finalText = asText ? asText.trim() : s.text;
    const words = store.slugify(asText || s.text, 40);
    slug = uniqueTarget(p.rulesDir, `${store.LEARNED_PREFIX}${words || `rule-${s.id.toLowerCase()}`}`, '.md', state.items);
    target = path.join(p.rulesDir, `${slug}.md`);
    store.writeAtomic(target, renderRule({ suggestion: s.id, text: asText, sourceText: s.text, evidence: s.evidence, context: s.context, date: day(ctx.now), shared: true }, slug));
    shared = { targets: store.SHARED_TARGETS.slice(), text: finalText, source_text: s.text };
  } else {
    slug = uniqueTarget(p.skillsDir, s.name, '', state.items);
    target = path.join(p.skillsDir, slug);
    store.writeAtomic(path.join(target, 'SKILL.md'), renderSkill(s, slug, ctx.now));
  }
  store.writeState(ctx.home, Object.assign({}, state, {
    items: Object.assign({}, state.items, {
      [slug]: Object.assign({ slug, kind: s.kind, status: 'active', pinned: false, path: target, suggestion: s.id, approved_at: approvedAt, last_used_at: null, harness: store.HARNESS }, shared),
    }),
  }));
  const done = Object.assign({}, s, { status: 'approved', approved_at: approvedAt, slug });
  store.writeSuggestions(ctx.home, rows.some((r) => r.id === s.id && store.isOurs(r)) ? replaceRow(rows, done) : rows.concat(done));
  const action = s.origin === 'promote' ? 'promote' : 'approve';
  const auditId = store.audit(ctx.home, ctx.now, action, { suggestion: s.id, slug, before: { status: 'pending', path: null }, after: { status: 'active', path: target } });
  ctx.out(`Approved ${s.id} -> ${s.kind === 'skill' ? path.join(target, 'SKILL.md') : target} (audit ${auditId}; undo: ${CMD} rollback ${auditId})\n`);
  return 0;
}

function approve(args, ctx) {
  const at = args.indexOf('--as');
  const asText = at >= 0 ? args[at + 1] : null;
  const rows = store.readSuggestions(ctx.home);
  const s = findSuggestion(rows, args[0]);
  if (!s) { ctx.out(`No suggestion ${args[0] || '(none)'}. See: ${CMD} list\n`); return 1; }
  if (s.status !== 'pending') { ctx.out(`${s.id} is ${s.status}, not pending.\n`); return 1; }
  return activate(ctx, rows, s, asText);
}

// ---------------------------------------------------------------- memory

// "project/file" refs -> scanned memory files, or null (with a message) when
// one is unknown or already belongs to a suggestion that blocks the action.
function resolveRefs(refs, ctx, rows) {
  const files = memory.scanMemoryFiles(store.learningPaths(ctx.home).projectsDir);
  const byRef = new Map(files.map((f) => [`${f.project}/${f.file}`, f]));
  const picked = [];
  for (const ref of refs) {
    const f = byRef.get(ref);
    if (!f) { ctx.out(`No user/feedback memory file ${ref}. See: ${CMD} candidates\n`); return null; }
    const owner = rows.find((r) => store.isOurs(r) && r.status !== 'dismissed' && (r.memory || []).some((m) => `${m.project}/${m.file}` === ref));
    if (owner) { ctx.out(`${ref} already belongs to ${owner.id} (${owner.status}). ${owner.status === 'pending' ? `Use ${CMD} approve ${owner.id} or dismiss ${owner.id}.` : ''}\n`); return null; }
    if (!picked.includes(f)) picked.push(f);
  }
  return picked;
}

function memoryRow(rows, ctx, files, fields) {
  return Object.assign({ id: store.nextSuggestionId(rows), kind: 'rule', key: `memory:${files[0].project}/${files[0].file}`, source: 'memory', created_at: store.iso(ctx.now), harness: store.HARNESS, session: 'cli', scope: 'global', evidence: [], text: files[0].text, memory: files.map((f) => ({ project: f.project, file: f.file })) }, fields);
}

function candidates(args, ctx) {
  const rows = store.readSuggestions(ctx.home).filter((r) => store.isOurs(r) && r.status === 'pending');
  const list = memory.memoryCandidates(ctx.home);
  ctx.out(list.length ? `Undecided memory candidates (${list.length}):\n` : 'No undecided memory candidates.\n');
  for (const c of list) {
    const queued = rows.find((r) => (r.memory || []).some((m) => c.memory.some((x) => x.project === m.project && x.file === m.file)));
    ctx.out(`  "${c.text.length > SHORT_TEXT_MAX ? `${c.text.slice(0, SHORT_TEXT_MAX - 1)}…` : c.text}" (${fromProjects(c)})${queued ? `  [queued as ${queued.id}]` : ''}\n`);
    for (const m of c.memory) ctx.out(`      ${m.project}/${m.file}\n`);
  }
  return 0;
}

function promote(args, ctx) {
  const at = args.indexOf('--as');
  const asText = at >= 0 ? String(args[at + 1] || '').trim() : '';
  if (!asText) { ctx.out(`promote needs --as "<the rule as one sentence>". Usage: ${CMD} promote <project/file> [<project/file> ...] --as "<rule>"\n`); return 1; }
  const refs = args.filter((a, i) => i !== at && i !== at + 1);
  if (!refs.length) { ctx.out(`promote needs at least one <project/file>. See: ${CMD} candidates\n`); return 1; }
  const rows = store.readSuggestions(ctx.home);
  const files = resolveRefs(refs, ctx, rows);
  if (!files) return 1;
  return activate(ctx, rows, memoryRow(rows, ctx, files, { status: 'pending', origin: 'promote' }), asText);
}

function skip(args, ctx) {
  if (!args.length) { ctx.out(`skip needs at least one <project/file>. See: ${CMD} candidates\n`); return 1; }
  const rows = store.readSuggestions(ctx.home);
  const files = resolveRefs(args, ctx, rows);
  if (!files) return 1;
  const row = memoryRow(rows, ctx, files, { status: 'dismissed', origin: 'skip', dismissed_at: store.iso(ctx.now) });
  store.writeSuggestions(ctx.home, rows.concat(row));
  const auditId = store.audit(ctx.home, ctx.now, 'skip', { suggestion: row.id, before: { status: 'undecided' }, after: { status: 'dismissed' } });
  ctx.out(`Skipped ${files.length} memory file(s) as ${row.id}; they will not be suggested again (audit ${auditId}; undo: ${CMD} rollback ${auditId}).\n`);
  return 0;
}

function dismiss(args, ctx) {
  const rows = store.readSuggestions(ctx.home);
  const s = findSuggestion(rows, args[0]);
  if (!s) { ctx.out(`No suggestion ${args[0] || '(none)'}.\n`); return 1; }
  if (s.status !== 'pending') { ctx.out(`${s.id} is ${s.status}, not pending.\n`); return 1; }
  store.writeSuggestions(ctx.home, replaceRow(rows, Object.assign({}, s, { status: 'dismissed', dismissed_at: store.iso(ctx.now) })));
  const auditId = store.audit(ctx.home, ctx.now, 'dismiss', { suggestion: s.id, before: { status: 'pending' }, after: { status: 'dismissed' } });
  ctx.out(`Dismissed ${s.id}; it will not be suggested again (audit ${auditId}).\n`);
  return 0;
}

function setPinned(args, ctx, pinned) {
  const state = store.readState(ctx.home);
  const item = state.items[args[0]];
  if (!item || !store.isVisible(item) || item.status === 'archived') { ctx.out(`No live learned item: ${args[0] || '(none)'}\n`); return 1; }
  if (!!item.pinned === pinned) { ctx.out(`${item.slug} is already ${pinned ? 'pinned' : 'unpinned'}.\n`); return 0; }
  store.writeState(ctx.home, Object.assign({}, state, { items: Object.assign({}, state.items, { [item.slug]: Object.assign({}, item, { pinned }) }) }));
  const auditId = store.audit(ctx.home, ctx.now, pinned ? 'pin' : 'unpin', { slug: item.slug, before: { pinned: !pinned }, after: { pinned } });
  ctx.out(`${pinned ? 'Pinned' : 'Unpinned'} ${item.slug} (audit ${auditId}).\n`);
  return 0;
}

// Skills age by last use only (use counts never keep or remove anything).
// Rules never age: a stale rule goes back to active.
function nextStatus(item, idleDays) {
  if (item.kind === 'rule') return item.status === 'stale' ? 'active' : null;
  if (idleDays >= ARCHIVE_DAYS) return 'archived';
  if (idleDays >= STALE_DAYS && item.status === 'active') return 'stale';
  if (idleDays < STALE_DAYS && item.status === 'stale') return 'active';
  return null;
}

function curate(args, ctx, quiet) {
  const dryRun = args.includes('--dry-run');
  const state = store.readState(ctx.home);
  const ledger = adoption.readLedger(ctx.home);
  const items = Object.assign({}, state.items);
  const lines = [];
  for (const item of Object.values(state.items)) {
    if (!store.isVisible(item) || item.status === 'archived') continue;
    if (item.kind !== 'rule' && (item.pinned || !store.exists(item.path))) continue;
    const idleDays = (ctx.now - store.lastUseMs(item, ledger)) / store.DAY_MS;
    const next = nextStatus(item, idleDays);
    if (!next) continue;
    lines.push(`${item.slug}: ${item.status} -> ${next}${item.kind === 'rule' ? ' (rules never age)' : ` (unused ${Math.floor(idleDays)} days)`}`);
    if (dryRun) continue;
    if (next === 'archived') {
      const dest = store.moveToArchive(ctx.home, item.path, ctx.now);
      items[item.slug] = Object.assign({}, item, { status: 'archived', archived_path: dest });
      store.writeState(ctx.home, Object.assign({}, state, { items })); // state follows the move before anything else can fail
      store.audit(ctx.home, ctx.now, 'archive', { slug: item.slug, before: { status: item.status, path: item.path }, after: { status: 'archived', path: dest } });
    } else {
      items[item.slug] = Object.assign({}, item, { status: next });
      store.writeState(ctx.home, Object.assign({}, state, { items }));
      store.audit(ctx.home, ctx.now, next === 'stale' ? 'stale' : 'reactivate', { slug: item.slug, before: { status: item.status }, after: { status: next } });
    }
  }
  if (!dryRun) store.writeState(ctx.home, Object.assign({}, state, { items, last_curate_at: store.iso(ctx.now) }));
  if (!quiet) ctx.out(lines.length ? `${dryRun ? 'Would change' : 'Changed'}:\n${lines.map((l) => `  ${l}\n`).join('')}` : 'Nothing to curate.\n');
  return 0;
}

// ---------------------------------------------------------------- sync

// Mirrors shared rules (targets lists this harness) into ~/.claude/rules/user:
// creates a missing copy, repairs a mirrored copy that drifted, and archives
// our copy once the item is archived or gone. A file without our provenance
// marker for that slug is the user's own and is never touched.
function sync(args, ctx, quiet) {
  const p = store.learningPaths(ctx.home);
  const state = store.readState(ctx.home);
  const lines = [];
  const note = (slug, change, before, after) => {
    lines.push(`${slug}: ${change}`);
    store.audit(ctx.home, ctx.now, 'sync', { slug, change, before, after });
  };
  for (const item of Object.values(state.items)) {
    if (!store.sharesWith(item)) continue;
    const file = path.join(p.rulesDir, `${item.slug}.md`);
    const current = ownedRule(file, item.slug);
    if (item.status === 'archived') {
      if (current && !store.isOurs(item)) note(item.slug, 'archived', { path: file }, { path: store.moveToArchive(ctx.home, file, ctx.now) });
      continue;
    }
    if (!item.text) continue;
    const want = renderRule(sharedRule(item), item.slug);
    if (!store.exists(file)) {
      store.writeAtomic(file, want);
      note(item.slug, 'created', { path: null }, { path: file });
    } else if (current && current !== want && !store.isOurs(item)) {
      store.writeAtomic(file, want);
      note(item.slug, 'repaired', { path: file }, { path: file });
    }
  }
  // Items the other harness rolled back are gone from the state; their mirror
  // carries `targets`. Skipped when the state file itself is unreadable.
  const stateFile = adoption.readJson(p.items, null);
  if (stateFile && stateFile.items && typeof stateFile.items === 'object') {
    let names = [];
    try { names = fs.readdirSync(p.rulesDir); } catch { /* no rules dir yet */ }
    for (const name of names) {
      const slug = name.endsWith('.md') ? name.slice(0, -3) : '';
      const file = path.join(p.rulesDir, name);
      const text = slug && !state.items[slug] ? ownedRule(file, slug) : null;
      if (text && /\ntargets: /.test(text)) note(slug, 'archived', { path: file }, { path: store.moveToArchive(ctx.home, file, ctx.now) });
    }
  }
  if (!quiet) ctx.out(lines.length ? lines.map((l) => `  ${l}\n`).join('') : 'Shared rules are in sync.\n');
  return 0;
}

// ---------------------------------------------------------------- rollback

const NOT_ROLLBACKABLE = { cap_refused: 'a refusal changed nothing', sync: 'it only mirrors the other harness; roll back the original approval', rollback: 'roll back the original mutation\'s effect by hand', suggest: `use \`${CMD} dismiss\`` };

function rollbackApprove(row, ctx, state) {
  const item = state.items[row.slug];
  if (!item || item.suggestion !== row.suggestion || item.path !== row.after.path || item.status === 'archived') throw new Error(`${row.slug} is no longer in place; roll back the later mutation first`);
  const mine = store.isOurs(item);
  const file = store.itemFile(ctx.home, item);
  if (mine && !store.exists(file)) throw new Error(`${row.slug} is no longer in place; roll back the later mutation first`);
  // The other harness moves its own copy; ours is only touched when it is ours.
  const dest = store.exists(file) && (mine || ownedRule(file, row.slug)) ? store.moveToArchive(ctx.home, file, ctx.now) : null;
  const items = Object.assign({}, state.items);
  delete items[row.slug];
  store.writeState(ctx.home, Object.assign({}, state, { items }));
  const rows = store.readSuggestions(ctx.home);
  const s = mine ? findSuggestion(rows, row.suggestion) : null;
  if (s && s.origin === 'promote') {
    store.writeSuggestions(ctx.home, rows.filter((r) => !(r.id === s.id && store.isOurs(r))));
  } else if (s) {
    const { approved_at, slug, ...rest } = s; // eslint-disable-line no-unused-vars
    store.writeSuggestions(ctx.home, replaceRow(rows, Object.assign(rest, { status: 'pending' })));
  }
  return { before: { path: row.after.path }, after: { path: dest, suggestion_status: s && s.origin === 'promote' ? 'removed' : 'pending' } };
}

function rollbackDismiss(row, ctx) {
  const rows = store.readSuggestions(ctx.home);
  const s = findSuggestion(rows, row.suggestion);
  if (!s || s.status !== 'dismissed') throw new Error(`${row.suggestion} is not dismissed any more`);
  if (s.origin === 'skip') {
    store.writeSuggestions(ctx.home, rows.filter((r) => !(r.id === s.id && store.isOurs(r))));
    return { before: { status: 'dismissed' }, after: { status: 'undecided' } };
  }
  const { dismissed_at, ...rest } = s; // eslint-disable-line no-unused-vars
  store.writeSuggestions(ctx.home, replaceRow(rows, Object.assign(rest, { status: 'pending' })));
  return { before: { status: 'dismissed' }, after: { status: 'pending' } };
}

function rollbackItem(row, ctx, state) {
  const item = state.items[row.slug];
  if (!item) throw new Error(`no learned item ${row.slug}`);
  let next;
  if (row.action === 'pin' || row.action === 'unpin') {
    if (!!item.pinned !== row.after.pinned) throw new Error(`${row.slug} pin state changed since`);
    next = Object.assign({}, item, { pinned: row.before.pinned });
  } else if (row.action === 'archive') {
    if (item.status !== 'archived' || item.archived_path !== row.after.path) throw new Error(`${row.slug} is not in that archive any more`);
    store.moveBack(row.after.path, row.before.path);
    const { archived_path, ...rest } = item; // eslint-disable-line no-unused-vars
    // Restored with a fresh use, so the next curate does not archive it again.
    next = Object.assign(rest, { status: row.before.status, last_used_at: store.iso(ctx.now) });
  } else {
    if (item.status !== row.after.status) throw new Error(`${row.slug} status changed since`);
    next = Object.assign({}, item, { status: row.before.status });
  }
  store.writeState(ctx.home, Object.assign({}, state, { items: Object.assign({}, state.items, { [row.slug]: next }) }));
  return { before: row.after, after: row.before };
}

function rollback(args, ctx) {
  const rows = store.readAudit(ctx.home);
  const row = rows.find((r) => r.id.toLowerCase() === String(args[0] || '').toLowerCase());
  if (!row) { ctx.out(`No audit entry ${args[0] || '(none)'}. See ${store.learningPaths(ctx.home).audit}\n`); return 1; }
  if (NOT_ROLLBACKABLE[row.action]) { ctx.out(`${row.id} (${row.action}) cannot be rolled back: ${NOT_ROLLBACKABLE[row.action]}.\n`); return 1; }
  const rolledBack = new Set(rows.filter((r) => r.action === 'rollback').map((r) => r.target));
  if (rolledBack.has(row.id)) { ctx.out(`${row.id} was already rolled back.\n`); return 1; }
  // Last in, first out per item: a later live mutation of it must go first.
  const seq = (r) => parseInt(r.id.slice(1), 10) || 0;
  const later = row.slug && rows.find((r) => seq(r) > seq(row) && r.slug === row.slug && !NOT_ROLLBACKABLE[r.action] && !rolledBack.has(r.id));
  if (later) { ctx.out(`${row.id} cannot be rolled back yet: roll back ${later.id} (${later.action}) first.\n`); return 1; }
  const state = store.readState(ctx.home);
  let change;
  if (row.action === 'approve' || row.action === 'promote') change = rollbackApprove(row, ctx, state);
  else if (row.action === 'dismiss' || row.action === 'skip') change = rollbackDismiss(row, ctx);
  else change = rollbackItem(row, ctx, state);
  const auditId = store.audit(ctx.home, ctx.now, 'rollback', Object.assign({ target: row.id, target_action: row.action, slug: row.slug, suggestion: row.suggestion }, change));
  ctx.out(`Rolled back ${row.id} (${row.action}${row.slug ? ` ${row.slug}` : ''}${row.suggestion ? ` ${row.suggestion}` : ''}) (audit ${auditId}).\n`);
  return 0;
}

// ---------------------------------------------------------------- session start

function sessionStart(args, ctx) {
  try { sync([], ctx, true); } catch { /* next session retries */ }
  const state = store.readState(ctx.home);
  const last = Date.parse(state.last_curate_at);
  if (!Number.isFinite(last) || ctx.now - last >= CURATE_EVERY_DAYS * store.DAY_MS) {
    try { curate([], ctx, true); } catch { /* next session retries */ }
  }
  const pending = store.readSuggestions(ctx.home).filter((s) => store.isOurs(s) && s.status === 'pending');
  const lines = pending.slice(0, SURFACE_MAX).map((s) => `[Learn] ${s.id}: ${s.kind} — ${shortText(s)}. Approve: ${CMD} approve ${s.id} / dismiss: ${CMD} dismiss ${s.id}`);
  if (pending.length > SURFACE_MAX) lines[lines.length - 1] += ` (+${pending.length - SURFACE_MAX} more: ${CMD} list)`;
  if (lines.length) ctx.out(lines.join('\n') + '\n');
  return 0;
}

const COMMANDS = {
  list,
  show,
  candidates,
  promote,
  skip,
  approve,
  dismiss,
  pin: (a, c) => setPinned(a, c, true),
  unpin: (a, c) => setPinned(a, c, false),
  curate: (a, c) => curate(a, c, false),
  sync: (a, c) => sync(a, c, false),
  rollback,
  'session-start': sessionStart,
};

// Returns the process exit code. opts (tests): {home, now, out}.
function main(argv, opts) {
  const o = opts || {};
  const ctx = { home: o.home || null, now: o.now || Date.now(), out: o.out || ((s) => process.stdout.write(s)) };
  const cmd = COMMANDS[argv[0]];
  if (!cmd) { ctx.out(USAGE); return argv[0] ? 1 : 0; }
  try {
    return cmd(argv.slice(1), ctx);
  } catch (e) {
    ctx.out(`learn ${argv[0]} failed: ${e.message}\n`);
    return 1;
  }
}

module.exports = { main, skillDescription };
