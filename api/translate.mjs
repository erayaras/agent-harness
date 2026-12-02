#!/usr/bin/env node
// Bulk Turkish → English translation of Markdown files with the Claude API, checked by the OpenAI API.
// The commands, job state, checks, fixes, arbitration, cost and exit codes are the shared translation engine's
// (lib/translation-engine.mjs; usage in README.md); this file is the Markdown adapter: plan splits files into
// chunks, the prompts, the local hints (never blocking) and where an assembled file goes.
//
//   plan JOB --glossary FILE [--max-chars 24000] [--effort medium] [--replace] FILE...
//        split files into chunks; refuses an existing job unless --replace (allowed only when no batch is
//        open; it removes only the job's own state)
//   assemble JOB --out DIR | --in-place [--allow-flagged]   writes each file back (in place) or under DIR
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { positiveInt, sha } from './lib/core.mjs';
import { runTranslationCli } from './lib/translation-engine.mjs';

// ---------- chunking ----------
// Splits at level 1–3 headings outside code fences, then at blank lines, then at line ends, never inside a
// fence. A fence opens with 3+ backticks or tildes and closes with the same character, at least as many, and
// nothing else on the line, at any indentation (so fences inside list items count too). A line or fenced
// block longer than the limit stays whole and is reported. Chunks concatenate back to the exact source.
const linesOf = (t) => t.split(/(?<=\n)/);
// Returns, per line, whether the line belongs to a fence (`fenced`) and whether a fence is open after it (`open`).
function fenceTracker() {
  let open = null; // { ch, len }
  return (line) => {
    const m = line.match(/^\s*(`{3,}|~{3,})(.*)$/s);
    if (!open) {
      if (m && !(m[1][0] === '`' && m[2].includes('`'))) { open = { ch: m[1][0], len: m[1].length }; return { fenced: true, open: true }; }
      return { fenced: false, open: false };
    }
    if (m && m[1][0] === open.ch && m[1].length >= open.len && m[2].trim() === '') { open = null; return { fenced: true, open: false }; }
    return { fenced: true, open: true };
  };
}

function splitSections(text) {
  const sections = [];
  let cur = '';
  const track = fenceTracker();
  for (const line of linesOf(text)) {
    if (!track(line).fenced && /^#{1,3} /.test(line) && cur) { sections.push(cur); cur = ''; }
    cur += line;
  }
  if (cur) sections.push(cur);
  return sections;
}

// Splits text at line ends where `boundary(cur)` holds and no fence is open, keeping parts within maxChars.
function splitAt(text, maxChars, boundary) {
  if (text.length <= maxChars) return [text];
  const parts = [];
  let cur = '';
  let fenceOpen = false;
  const track = fenceTracker();
  for (const line of linesOf(text)) {
    if (cur && !fenceOpen && cur.length + line.length > maxChars && boundary(cur)) { parts.push(cur); cur = ''; }
    fenceOpen = track(line).open;
    cur += line;
  }
  if (cur) parts.push(cur);
  return parts;
}

function chunkText(text, maxChars) {
  const pieces = splitSections(text)
    .flatMap((s) => splitAt(s, maxChars, (cur) => /\n\s*\n$/.test(cur)))
    .flatMap((s) => splitAt(s, maxChars, () => true));
  const chunks = [];
  let cur = '';
  for (const piece of pieces) {
    if (cur && cur.length + piece.length > maxChars) { chunks.push(cur); cur = ''; }
    cur += piece;
  }
  if (cur) chunks.push(cur);
  return chunks;
}

// ---------- prompts ----------
// The translation rules, given whole to the translator and to the checker, so the two cannot differ. They apply
// the `language` policy topic (agent-config claude/plugin/fleet-policy/skills/language/SKILL.md). What one chunk
// cannot show (which code spans occur in no code) comes from the job glossary's "Prose code spans" section; app UI
// quotes are put in their final form by the job owner before planning (language/reference/documents.md).
const RULES = `1. Translate Turkish prose into plain, precise English. English text stays as it is, except Turkish words inside it, which you translate (rules 4 to 8 say what stays and what changes form).
2. Keep every sentence's full meaning, including conditions, exceptions, numbers, dates, names, examples and their order. Do not summarize, shorten, merge, reorder, explain or add anything.
3. Keep the Markdown structure unchanged: heading levels, list markers and nesting, numbered list numbers, tables (same rows and columns), blank lines, bold and italic markers, links and their targets, HTML tags and anchors. Keep every line as one line: do not join, split or reflow lines, so the translation has the source's line count.
4. These stay exactly as written, even when they are Turkish, because scripts and other files read them: everything inside backticks, apart from rule 5; code in code blocks, except Turkish comments there, which you translate; file paths and names, commands, flags, URLs, identifiers, environment variable names, commit hashes and version numbers; status values and verdict words written in capitals or in a fixed form (such as ACCEPT, FIX); a date with a Turkish month takes the English short month (22 Kas 2026 → 22 Nov 2026). The glossary never applies to them.
5. Inside a code span that the glossary's "Prose code spans" section lists, each Turkish placeholder takes its English form from the glossary's Placeholders section (such as <tarih> → <date>). Every other code span stays exactly as written.
6. A follow-up field label, bold or not, takes the English name its item format gives now, as the glossary's Field labels section lists it (such as the Build gereği field → **Build need:**), (such as **App/ekran** → **App/screen**). Any other label, an inline caption and parenthetical text are prose: translate them.
7. Operating-system UI (iOS, Android, VoiceOver, TalkBack, App Store and Google Play settings and buttons) is written with its English system name (the glossary's Operating-system UI section), with no Turkish kept.
8. App UI text was prepared before this job: a quoted Turkish UI text followed by its English in the form "Bugün" (English: "Today"), and a quoted English UI label, stay exactly as written, gloss included. Translate the prose around them. Any other Turkish presented as an app's UI text is the author's description: translate it.
9. A quotation of the user's own words in Turkish is translated into English and stays in quotation marks. Where it already has a gloss in the form "…" (English: "…"), the gloss becomes the quote and the Turkish is dropped. A Turkish word in it that the user types and a rule reacts to (such as dur, beklet, yeni görev gönderme, bitti) is not translated: it becomes the literal in a code span followed by its English meaning, as \`bitti\` (done). This comes before the rest of this rule.
10. Use the glossary terms exactly and consistently. A glossary entry overrides your own word choice.`;

function systemPrompt(glossary) {
  return `You translate internal engineering documents from Turkish to English. The documents are agent rules, follow-up items, product decision records and runbooks for a fleet of mobile apps. Engineers and AI agents act on every sentence, so the translation must keep the exact meaning.

Rules:
${RULES}
11. Output only the translated text of the chunk: no preamble, no notes, no surrounding code fence. If the chunk has no Turkish to translate, output it unchanged.

Glossary (Turkish → English):
${glossary}`;
}

function verifyPrompt(glossary) {
  return `You check a Turkish → English translation of an internal engineering document. Engineers and AI agents act on every sentence, so a lost condition or exception is a real defect.

The translator had these rules:
${RULES}

Compare SOURCE and TRANSLATION and report only real defects:
- meaning_change: a sentence says something different (condition, exception, quantity, actor, negation, scope).
- omission: source content is missing. addition: content that is not in the source.
- untranslated_turkish: Turkish left untranslated that no rule keeps.
- changed_literal: an item rule 4 keeps was changed, or a placeholder or field label changed other than rules 5 and 6 say.
- ui_copy_altered: a prepared UI quote or its gloss (rule 8) was changed, dropped or added.
- structure_change: lines, headings, list items, table rows or links differ in number or level.
- glossary_violation: a glossary term was not used.
Do not report style preferences or acceptable synonyms. Return verdict "ok" with an empty list when there is no defect.

Glossary (Turkish → English):
${glossary}`;
}

// ---------- local checks (cheap hints, never blocking) ----------
const codeSpans = (t) => (t.match(/`[^`\n]+`/g) || []).sort();
const urls = (t) => (t.match(/https?:\/\/[^\s)>\]]+/g) || []).sort();
const headings = (t) => (t.match(/^#{1,6} /gm) || []).length;
const fences = (t) => (t.match(/^\s*(`{3,}|~{3,})/gm) || []).length;
const tableRows = (t) => (t.match(/^\|.*\|\s*$/gm) || []).length;
const lineCount = (t) => t.replace(/\n*$/, '').split('\n').length;
const boldLabels =(t) => (t.match(/^\s*[-*] \*\*[^*\n]+:\*\*/gm) || []).sort();
function turkishLeft(t) {
  const stripped = t.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]+`/g, '').replace(/"[^"\n]*"|“[^”\n]*”/g, '');
  return (stripped.match(/[çğıöşüÇĞİÖŞÜ]/g) || []).length;
}
function localCheck(src, out) {
  const hints = [];
  const differ = (a, b) => JSON.stringify(a) !== JSON.stringify(b);
  if (differ(codeSpans(src), codeSpans(out))) hints.push('code spans differ');
  if (differ(urls(src), urls(out))) hints.push('URLs differ');
  if (differ(boldLabels(src), boldLabels(out))) hints.push('bold field labels differ');
  if (headings(src) !== headings(out)) hints.push(`headings ${headings(src)}→${headings(out)}`);
  if (fences(src) !== fences(out)) hints.push(`code fences ${fences(src)}→${fences(out)}`);
  if (tableRows(src) !== tableRows(out)) hints.push(`table rows ${tableRows(src)}→${tableRows(out)}`);
  if (lineCount(src) !== lineCount(out)) hints.push(`lines ${lineCount(src)}→${lineCount(out)}`);
  const tr = turkishLeft(out);
  if (tr > 0) hints.push(`${tr} Turkish letters outside code and quotes`);
  return hints;
}

// The model sometimes drops or adds the chunk's trailing newlines; keep the source's ending so files reassemble.
const matchEnding = (src, out) => out.replace(/\n*$/, '') + src.match(/\n*$/)[0];

function plan(opts) {
  if (!opts.glossary) throw new Error('--glossary FILE is required');
  const maxChars = positiveInt(opts['max-chars'], 'max-chars', 24000);
  const paths = [...new Set(opts._.map((f) => resolve(f)))];
  if (paths.length === 0) throw new Error('no files to plan');
  const glossary = readFileSync(opts.glossary, 'utf8').trim();
  const files = [], chunks = [], notes = [];
  let largest = 0;
  for (const path of paths) {
    const text = readFileSync(path, 'utf8');
    const pieces = chunkText(text, maxChars);
    if (pieces.join('') !== text) throw new Error(`chunking lost text in ${path}`);
    files.push({ path, sha256: sha(text), fileId: sha(path).slice(0, 10), chunks: pieces.length });
    pieces.forEach((piece, i) => {
      chunks.push({ file: path, text: piece });
      largest = Math.max(largest, piece.length);
      if (piece.length > maxChars) notes.push(`over-limit\t${sha(path).slice(0, 10)}-${String(i).padStart(3, '0')}\t${piece.length} chars (a line or fenced block longer than ${maxChars} is kept whole)`);
    });
  }
  notes.push(`limit ${maxChars} chars, largest chunk ${largest}`);
  return { meta: { max_chars: maxChars, glossary }, files, chunks, notes };
}

await runTranslationCli({
  tool: 'translate.mjs',
  kind: 'markdown',
  chunkExt: 'md',
  plan,
  systemPrompt: (m) => systemPrompt(m.glossary),
  userContent: (src) => `Translate this chunk:\n\n<chunk>\n${src}</chunk>`,
  fixContent: (src, current, issues) => `A reviewer checked the translation of this chunk and reported the issues below. Some reports may be wrong. Correct only the real defects, keep every other character of the translation unchanged, and output the whole corrected translation of the chunk (nothing else).\n\n<chunk>\n${src}</chunk>\n\n<translation>\n${current}</translation>\n\n<reported_issues>\n${JSON.stringify(issues, null, 2)}\n</reported_issues>`,
  cleanOutput: matchEnding,
  verifyPrompt: (m) => verifyPrompt(m.glossary),
  verifyCategories: ['meaning_change', 'omission', 'addition', 'untranslated_turkish', 'changed_literal', 'ui_copy_altered', 'structure_change', 'glossary_violation'],
  verifyContent: (src, out) => `<source>\n${src}</source>\n\n<translation>\n${out}</translation>`,
  localCheck: (src, out) => ({ hints: localCheck(src, out), blocking: [] }),
  localNeverBlocks: true,
  arbiterPrompt: (m) => `${verifyPrompt(m.glossary)}\n\nYou are the arbiter: a translator and a checker could not agree, or the text is high-risk. Decide which reported issues are real. "accept" when the translation is correct as it is; "replace" with the whole corrected translation when a real defect remains (change nothing else); "unresolved" only when the source itself is ambiguous and a person must decide.`,
  targetPath: (f, opts) => (opts['in-place'] ? f.path : join(opts.out, f.path.replace(/^\//, ''))),
});
