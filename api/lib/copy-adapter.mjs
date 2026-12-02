// The app copy adapter of the translation engine (entry point and usage: ../translate-copy.mjs).
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { gitEnv, sha } from './core.mjs';

const LANG_NAMES = { tr: 'Turkish', de: 'German', es: 'Spanish', fr: 'French', 'pt-BR': 'Brazilian Portuguese', it: 'Italian', ja: 'Japanese', ko: 'Korean', nl: 'Dutch', pl: 'Polish', ru: 'Russian', ar: 'Arabic', he: 'Hebrew' };
const REFERENCE_MAX = 40000;

const expoDir = (app) => (existsSync(join(app, 'expo', 'package.json')) ? join(app, 'expo') : app);
const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv() });
// The target path: the last `/en/` folder of the English path becomes `/<lang>/`.
const targetOf = (path, lang) => path.replace(/\/en\/(?!.*\/en\/)/, `/${lang}/`);
function englishModules(src) {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name.startsWith('.')) continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\/en\/[^/]+\.ts$/.test(p) && !/\.(test|spec|d)\.ts$/.test(p)) out.push(p);
    }
  };
  walk(src);
  return out.sort();
}

export function plan(opts) {
  if (!opts.app || !opts.lang) throw new Error('--app DIR and --lang TAG are required');
  const expo = expoDir(resolve(opts.app));
  const config = JSON.parse(readFileSync(join(expo, 'localization.config.json'), 'utf8'));
  const lang = opts.lang;
  if (lang === 'en' || !config.languages.includes(lang)) throw new Error(`${lang} is not one of this app's translated languages (${config.languages.join(', ')})`);
  const src = join(expo, 'src');
  const all = englishModules(src);
  const wanted = opts.files ? [...new Set(opts.files.split(',').filter(Boolean).map((f) => resolve(expo, f)))] : all;
  for (const f of wanted) if (!all.includes(f)) throw new Error(`${f} is not an English copy module (expo/src/**/en/*.ts)`);
  const highRisk = (opts['high-risk'] || '').split(',').filter(Boolean);
  const files = [], chunks = [], notes = [];
  for (const path of wanted) {
    const target = targetOf(path, lang);
    const text = readFileSync(path, 'utf8');
    const exists = existsSync(target);
    let context = null;
    // Also when the target is missing: a tracked target deleted in the worktree or the index is pending work.
    if (git(expo, ['status', '--porcelain', '--', relative(expo, target)]).trim()) {
      notes.push(`skip\t${relative(expo, target)}\ttarget has uncommitted changes or a pending deletion (it may be another session's work); commit or settle them first`);
      continue;
    }
    if (exists && !opts.all) {
      const last = git(expo, ['log', '-1', '--format=%H', '--', relative(expo, target)]).trim();
      if (!last) { notes.push(`skip\t${relative(expo, target)}\ttarget not committed yet; plan it with --files and --all to retranslate it`); continue; }
      const diff = git(expo, ['diff', last, '--', relative(expo, path)]);
      if (!diff.trim()) continue;
      context = `<current_translation>\n${readFileSync(target, 'utf8')}</current_translation>\n\n<english_changes since="${last.slice(0, 12)}">\n${diff}</english_changes>`;
    }
    files.push({ path, target, sha256: sha(text), target_sha: exists ? sha(readFileSync(target, 'utf8')) : null });
    chunks.push({ file: path, text, context, high_risk: highRisk.some((h) => path.includes(h)) });
    notes.push(`plan\t${relative(expo, path)}\t${exists ? (context ? 'update' : 'retranslate') : 'new'}${highRisk.some((h) => path.includes(h)) ? '\thigh-risk' : ''}`);
  }
  const refPath = join(src, 'config', lang, 'appCopy.ts');
  const reference = existsSync(refPath) ? readFileSync(refPath, 'utf8').slice(0, REFERENCE_MAX) : '';
  const glossary = opts.glossary ? readFileSync(opts.glossary, 'utf8').trim() : '';
  return { meta: { app: expo, lang, lang_name: LANG_NAMES[lang] ?? lang, glossary, reference }, files, chunks, notes };
}

const systemPrompt = (m) => `You translate the user-visible text of one TypeScript copy module of a mobile app from English to ${m.lang_name} (${m.lang}). Real users read every string; agents and the TypeScript compiler read the code around it.

Rules:
1. Output only the whole target module source: no preamble, no notes, no code fence.
2. Keep the code: every export, its name and type annotation, every object key and its nesting, every function's parameter names and types, and every import. An import path changes only in its language segment (\`/copy/en\` becomes \`/copy/${m.lang}\`, \`/en/\` becomes \`/${m.lang}/\`); add or drop no import.
3. Translate only user-visible text. Write each string the way a native ${m.lang_name} app would say it: rewrite template literals, ternaries and concatenations for ${m.lang_name} grammar, word order, case and plural rules (drop the English singular/plural branch when ${m.lang_name} does not need it; add branches when it does). A function must still use every parameter the English function uses.
4. Keep unchanged: brand and product names, identifiers, keys, URLs, emoji and symbols, units, and the tokens of date and number format patterns (translate only the quoted literal parts of a format pattern).
5. Keep the meaning, tone and length close to the English; button and tab labels stay short. Follow the glossary and the app's existing ${m.lang_name} terminology in the reference module.
6. Leave out the English module's comments.
7. When the request gives a current translation and the English changes, update only what the English change touches and keep every other line of the current translation byte-equal.
${m.glossary ? `\nGlossary (English → ${m.lang_name}):\n${m.glossary}\n` : ''}${m.reference ? `\nReference: the app's ${m.lang_name} app copy module (terminology and tone):\n<reference>\n${m.reference}\n</reference>\n` : ''}`;

const userContent = (src, ctx) => (ctx
  ? `The English module changed. Update its ${'translation'}.\n\n<english_module>\n${src}</english_module>\n\n${ctx}`
  : `Translate this English module.\n\n<english_module>\n${src}</english_module>`);

const verifyPrompt = (m) => `You check the ${m.lang_name} (${m.lang}) translation of one TypeScript copy module of a mobile app. Real users read every string.

The translator had these rules: keep every export, type annotation, object key, function parameter and import (an import path changes only in its language segment); translate only user-visible text, written natively for ${m.lang_name} (template literals, ternaries and plural branches rewritten for its grammar; every parameter the English uses still used); keep brand names, identifiers, URLs, symbols, units and date or number format tokens; keep meaning, tone and rough length; follow the glossary; leave out comments.

Compare the ENGLISH module and the TRANSLATION and report only real defects:
- meaning_change: a string says something different (condition, quantity, actor, negation, scope).
- omission: English text missing. addition: text that is not in the English.
- untranslated_english: user-visible English left untranslated (brand names and kept items are allowed).
- grammar_error: wrong grammar, case, agreement or plural form in ${m.lang_name}, including for some parameter values.
- placeholder_misuse: a parameter is dropped, duplicated wrongly or put where it reads wrong.
- code_changed: a kept code item (export, key, type, parameter, import, format token) was changed.
- unnatural_wording: wording a native speaker would find wrong or confusing in an app (not a style preference).
- glossary_violation: a glossary term was not used.
Return verdict "ok" with an empty list when there is no defect.${m.glossary ? `\n\nGlossary (English → ${m.lang_name}):\n${m.glossary}` : ''}`;

const verifyContent = (src, out, ctx) => `<english_module>\n${src}</english_module>\n\n<translation>\n${out}</translation>${ctx ? `\n\nOnly the English changes below were to be translated; the rest of the translation was already reviewed.\n${ctx}` : ''}`;

// ---------- local check (TypeScript compiler from the app's own node_modules) ----------
// Structure is proven by the app's own typecheck after assemble (the module's type annotation decides which
// keys and parameters a language may differ in). Blocking here only what the typecheck cannot see or what is
// plainly wrong: a parse error, a value import from an English module, an import of a module the English does
// not use (a Foundation package excepted: plural rules, number formats). A missing export the app uses fails
// the typecheck. Hints: export, type annotation, key, parameter and parameter-use differences (the OpenAI check judges a dropped
// placeholder), dropped imports and strings left equal to the English.
const tsCache = new Map();
function tsOf(app) {
  if (!tsCache.has(app)) tsCache.set(app, createRequire(join(app, 'package.json'))('typescript'));
  return tsCache.get(app);
}
function shape(ts, text) {
  const sf = ts.createSourceFile('m.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const imports = [], exportsOut = {}, strings = [];
  const unwrap = (e) => {
    while (e && (ts.isAsExpression(e) || ts.isSatisfiesExpression?.(e) || ts.isParenthesizedExpression(e) || ts.isTypeAssertionExpression?.(e))) e = e.expression;
    return e;
  };
  // The function's code as its syntax tree (parameters, defaults and body): node kinds, identifiers, keywords
  // and operators. Display text (a string or template piece) becomes one marker; a string the code acts on (a
  // comparison or `in` operand, a case label, an element key, a property name, a literal type) keeps its value.
  // So two functions differ here when their executable code or statement structure differs (a selector changed,
  // a line break after `return`), and layout or wording alone does not count.
  const CODE_OPERATORS = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.InKeyword, ts.SyntaxKind.LessThanToken, ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanEqualsToken]);
  const codeString = (n) => {
    const p = n.parent;
    return (ts.isBinaryExpression(p) && CODE_OPERATORS.has(p.operatorToken.kind)) || (ts.isCaseClause(p) && p.expression === n) || (ts.isElementAccessExpression(p) && p.argumentExpression === n) || (p.name === n && (ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertySignature(p))) || ts.isComputedPropertyName(p) || ts.isLiteralTypeNode(p);
  };
  const codeOf = (fn) => {
    const out = [];
    const visit = (n) => {
      if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) { out.push(codeString(n) ? JSON.stringify(n.text) : 'S'); return; }
      if (ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) { out.push('S'); return; }
      const kids = n.getChildren(sf);
      if (!kids.length) { if (n.kind !== ts.SyntaxKind.EndOfFileToken) out.push(n.getText(sf)); return; }
      out.push(`${n.kind}(`);
      kids.forEach(visit);
      out.push(')');
    };
    for (const p of fn.parameters) visit(p);
    if (fn.body) visit(fn.body);
    return out.join(' ');
  };
  const paramsUsed = (fn) => {
    const names = fn.parameters.map((p) => p.name.getText(sf));
    const used = new Set();
    const visit = (n) => { if (ts.isIdentifier(n) && names.includes(n.text) && !ts.isParameter(n.parent)) used.add(n.text); ts.forEachChild(n, visit); };
    if (fn.body) visit(fn.body);
    // Parameter names only: a target module may leave the types to the module's type annotation.
    return { params: fn.parameters.map((p) => (ts.isIdentifier(p.name) ? p.name.text : '{…}')), used: [...used].sort(), code: codeOf(fn) };
  };
  const walk = (e, path, out) => {
    e = unwrap(e);
    if (!e) return;
    if (ts.isObjectLiteralExpression(e)) {
      for (const p of e.properties) {
        const key = p.name ? p.name.getText(sf).replace(/^['"]|['"]$/g, '') : `…${p.getText(sf).slice(0, 20)}`;
        if (ts.isPropertyAssignment(p)) walk(p.initializer, `${path}.${key}`, out);
        else if (ts.isMethodDeclaration(p)) out[`${path}.${key}`] = { fn: paramsUsed(p) };
        else out[`${path}.${key}`] = { other: ts.SyntaxKind[p.kind] };
      }
      return;
    }
    if (ts.isArrayLiteralExpression(e)) { e.elements.forEach((x, i) => walk(x, `${path}[${i}]`, out)); return; }
    if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) { out[path] = { fn: paramsUsed(e) }; return; }
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) { out[path] = { text: true }; strings.push([path, e.text]); return; }
    out[path] = { value: true };
  };
  // Every way a module can load another: import declarations (type-only when the clause is, or when it imports
  // only named bindings that are each marked `type`), re-exports, `import x = require()`, and import() or
  // require() calls anywhere in the module.
  const specText = (n) => (n && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) ? n.text : n ? `<dynamic ${n.getText(sf)}>` : null);
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st)) {
      const c = st.importClause;
      const named = c?.namedBindings && ts.isNamedImports(c.namedBindings) ? c.namedBindings.elements : null;
      const typeOnly = !!c && (c.isTypeOnly || (!c.name && !!named && named.length > 0 && named.every((e) => e.isTypeOnly)));
      imports.push({ spec: specText(st.moduleSpecifier), typeOnly });
    } else if (ts.isExportDeclaration(st) && st.moduleSpecifier) {
      imports.push({ spec: specText(st.moduleSpecifier), typeOnly: !!st.isTypeOnly });
    } else if (ts.isImportEqualsDeclaration(st) && ts.isExternalModuleReference(st.moduleReference)) {
      imports.push({ spec: specText(st.moduleReference.expression), typeOnly: !!st.isTypeOnly });
    }
  }
  const calls = (n) => {
    if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === 'require'))) imports.push({ spec: specText(n.arguments[0]), typeOnly: false });
    ts.forEachChild(n, calls);
  };
  calls(sf);
  for (const st of sf.statements) {
    const exported = st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    const isDefault = st.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
    if (exported && ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        const name = d.name.getText(sf);
        const out = {};
        walk(d.initializer, name, out);
        exportsOut[name] = { type: d.type ? d.type.getText(sf).replace(/\s+/g, ' ') : null, members: out };
      }
    } else if (exported && ts.isFunctionDeclaration(st)) exportsOut[isDefault ? 'default' : st.name?.text ?? 'default'] = { fn: paramsUsed(st) };
    else if (ts.isExportAssignment(st)) { const out = {}; walk(st.expression, 'default', out); exportsOut.default = { type: null, members: out }; }
    // Exported types and interfaces are not copy; the module's type annotations carry them.
  }
  return { imports, exports: exportsOut, strings, parseErrors: sf.parseDiagnostics?.length ?? 0 };
}
export function localCheck(src, out, ctx, m) {
  const ts = tsOf(m.app);
  const a = shape(ts, src), b = shape(ts, out);
  const blocking = [], hints = [];
  const compareFn = (k, p, q) => {
    if (!p || !q) { hints.push(`${k}: a function became a value or the reverse`); return; }
    if (JSON.stringify(p.params) !== JSON.stringify(q.params)) hints.push(`${k}: parameters (${p.params.join(', ')}) became (${q.params.join(', ')})`);
    else if (JSON.stringify(p.used) !== JSON.stringify(q.used)) hints.push(`${k}: uses (${q.used.join(', ')}) where the English uses (${p.used.join(', ')})`);
    if (p.code !== q.code) codeChanged.push(k);
  };
  const codeChanged = [];
  if (b.parseErrors) blocking.push(`the translation does not parse as TypeScript (${b.parseErrors} errors)`);
  // Imports: the target may add a Foundation i18n or utils helper (plural rules, number formats) and drop one
  // its language does not need; it may not import an English path or a module the English does not use.
  const mapLang = (s) => s.replace(/(^|\/)en(\/|$)/, `$1${m.lang}$2`);
  const allowed = new Set(a.imports.map((i) => mapLang(i.spec)));
  for (const { spec, typeOnly } of b.imports) {
    if (spec === null || spec.startsWith('<dynamic')) blocking.push(`loads a module by a computed path (${spec ?? 'no argument'})`);
    else if (/(^|\/)en(\/|$)/.test(spec)) { if (!typeOnly) blocking.push(`imports values from the English module ${spec}`); }
    else if (!allowed.has(spec) && !spec.startsWith('@erayaras/foundation-')) blocking.push(`imports ${spec}, which the English module does not use`);
  }
  const dropped = [...allowed].filter((spec) => !b.imports.some((i) => i.spec === spec));
  if (dropped.length) hints.push(`imports dropped: ${dropped.join(', ')}`);
  const ea = Object.keys(a.exports).sort(), eb = Object.keys(b.exports).sort();
  const onlyEn = ea.filter((n) => !eb.includes(n)), onlyTarget = eb.filter((n) => !ea.includes(n));
  if (onlyEn.length) hints.push(`not exported by the translation: ${onlyEn.join(', ')}`);
  if (onlyTarget.length) hints.push(`exported only by the translation: ${onlyTarget.join(', ')}`);
  for (const name of ea.filter((n) => b.exports[n])) {
    const x = a.exports[name], y = b.exports[name];
    if (x.type !== y.type) hints.push(`${name}: type annotation ${x.type} became ${y.type}`);
    if (x.fn || y.fn) { compareFn(name, x.fn, y.fn); continue; }
    const ka = Object.keys(x.members ?? {}).sort(), kb = Object.keys(y.members ?? {}).sort();
    const missing = ka.filter((k) => !kb.includes(k)), extra = kb.filter((k) => !ka.includes(k));
    if (missing.length) hints.push(`${name}: keys missing ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ', …' : ''}`);
    if (extra.length) hints.push(`${name}: keys added ${extra.slice(0, 8).join(', ')}${extra.length > 8 ? ', …' : ''}`);
    for (const k of ka.filter((k) => kb.includes(k))) {
      const p = x.members[k], q = y.members[k];
      if (p.fn || q.fn) compareFn(k, p.fn, q.fn);
    }
  }
  const before = new Map(a.strings);
  const same = b.strings.filter(([k, v]) => before.get(k) === v && /[a-z]{3}/i.test(v)).map(([k]) => k);
  if (same.length) hints.push(`${same.length} strings equal to the English: ${same.slice(0, 6).join(', ')}${same.length > 6 ? ', …' : ''}`);
  // A function whose code (not only its text) differs is legitimate (plural branches, word order) but no check
  // here runs it: the reviewer reads these functions in the diff.
  if (codeChanged.length) hints.push(`read in the diff, code differs from the English: ${codeChanged.join(', ')}`);
  return { blocking, hints };
}

// A model sometimes wraps the module in a fence; keep exactly one trailing newline.
const cleanOutput = (src, out) => out.replace(/^\s*```[a-z]*\n/, '').replace(/\n?```\s*$/, '').replace(/\n*$/, '\n');

export const copyAdapter = {
  tool: 'translate-copy.mjs',
  kind: 'app-copy',
  chunkExt: 'ts',
  flags: ['--all'],
  plan,
  systemPrompt,
  userContent,
  fixContent: (src, current, issues, ctx) => `A checker reported the issues below in this ${'translation'}. Some reports may be wrong. Correct only the real defects, keep everything else unchanged, and output the whole corrected target module (nothing else).\n\n<english_module>\n${src}</english_module>\n\n<translation>\n${current}</translation>${ctx ? `\n\n${ctx}` : ''}\n\n<reported_issues>\n${JSON.stringify(issues, null, 2)}\n</reported_issues>`,
  cleanOutput,
  verifyPrompt,
  verifyCategories: ['meaning_change', 'omission', 'addition', 'untranslated_english', 'grammar_error', 'placeholder_misuse', 'code_changed', 'unnatural_wording', 'glossary_violation'],
  verifyContent,
  localCheck,
  arbiterPrompt: (m) => `${verifyPrompt(m)}\n\nYou are the arbiter: the translator and the checker could not agree, or the module is high-risk text. Read the module whole and decide which reported issues are real. "accept" when the translation is right as it is; "replace" with the whole corrected target module when a real defect remains (change nothing else, keep the code rules); "unresolved" only when the English itself is ambiguous and a person must decide.`,
  targetPath: (f, opts) => (opts['in-place'] ? f.target : join(opts.out, f.target.replace(/^\//, ''))),
  targetChanged: (f) => {
    const now = existsSync(f.target) ? sha(readFileSync(f.target, 'utf8')) : null;
    return now !== f.target_sha ? 'target changed since plan; replan it' : null;
  },
};
