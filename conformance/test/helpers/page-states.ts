// Reading a served page without a browser, for the rulings on the page states (U1 to U8 of
// 20 December 2026): an element and the elements around it in the markup, which rules of the
// page's stylesheet reach an element at a given window width, and a light reading of the page
// script's source. A browser does all of this exactly. These helpers only say whether a rule, an
// element or a branch of the script is there; how the page looks and what the script does when
// it runs stay untested here.

import assert from 'node:assert/strict';
import { decodeHtml, rawRequest } from './chopmark.ts';

// ---- markup -------------------------------------------------------------------------------------

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
/** Elements whose content is text, not markup. */
const RAW = new Set(['script', 'style', 'textarea', 'title']);

/** An element of the markup: its name, its attributes, and where its start tag is. */
export interface El {
  name: string;
  attrs: Record<string, string>;
  start: number;
}

function attrsOf(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of text.matchAll(/([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
    out[m[1]!.toLowerCase()] = decodeHtml(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return out;
}

/** The elements open at `pos` in `html`, outermost first. */
export function ancestorsAt(html: string, pos: number): El[] {
  const stack: El[] = [];
  const re = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*)>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) && m.index < pos) {
    if (m[0].startsWith('<!--')) continue;
    const name = m[2]!.toLowerCase();
    if (m[1]) {
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i]!.name === name) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    if (VOID.has(name) || /\/\s*$/.test(m[3]!)) continue;
    stack.push({ name, attrs: attrsOf(m[3]!), start: m.index });
    if (RAW.has(name)) {
      const end = html.indexOf(`</${name}`, re.lastIndex);
      if (end < 0 || end > pos) break;
      re.lastIndex = end;
    }
  }
  return stack;
}

/** The whole element whose start tag begins at `start`. */
export function outer(html: string, start: number): string {
  const head = /^<([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*>/.exec(html.slice(start));
  assert.ok(head, `no start tag at ${start}`);
  const name = head[1]!.toLowerCase();
  if (VOID.has(name) || /\/>$/.test(head[0])) return head[0];
  if (RAW.has(name)) {
    const end = html.indexOf(`</${name}>`, start);
    return html.slice(start, end < 0 ? html.length : end + name.length + 3);
  }
  const re = new RegExp(`<(/?)${name}\\b[^>]*>`, 'gi');
  re.lastIndex = start + head[0].length;
  let depth = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    if (m[1]) {
      if (depth === 0) return html.slice(start, m.index + m[0].length);
      depth--;
    } else if (!/\/>$/.test(m[0])) {
      depth++;
    }
  }
  return html.slice(start);
}

const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The element with this id, whole, or undefined. */
export function byId(html: string, id: string): string | undefined {
  const m = new RegExp(`<[a-zA-Z][a-zA-Z0-9-]*\\b[^>]*\\sid="${escapeRe(id)}"[^>]*>`).exec(html);
  return m ? outer(html, m.index) : undefined;
}

/** Every element that has this class (one word of its class attribute), whole, in order. */
export function byClass(html: string, cls: string, tag = '[a-zA-Z][a-zA-Z0-9-]*'): string[] {
  const re = new RegExp(`<(?:${tag})\\b[^>]*\\sclass="(?:[^"]*\\s)?${escapeRe(cls)}(?:\\s[^"]*)?"[^>]*>`, 'g');
  return [...html.matchAll(re)].map((m) => outer(html, m.index!));
}

/** The child elements of an element, whole, in order. */
export function children(element: string): string[] {
  const head = /^<[a-zA-Z][a-zA-Z0-9-]*\b[^>]*>/.exec(element);
  assert.ok(head, 'an element');
  const out: string[] = [];
  const end = element.lastIndexOf('</');
  let at = head[0].length;
  while (at < end) {
    const next = element.slice(at).search(/<[a-zA-Z]/);
    if (next < 0 || at + next >= end) break;
    const child = outer(element, at + next);
    out.push(child);
    at = at + next + child.length;
  }
  return out;
}

/** The attributes of an element's start tag. */
export function attrsOfElement(element: string): Record<string, string> {
  return attrsOf(/^<[a-zA-Z][a-zA-Z0-9-]*\b([^>]*)>/.exec(element)?.[1] ?? '');
}

/**
 * The words a person reads: no script, style or tags, entities decoded, white space as single
 * spaces; a block (a paragraph, a heading, a cell, a button) is set apart from the next by a space.
 */
export function text(html: string): string {
  return decodeHtml(
    html
      .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<\/?(?:div|p|li|ul|ol|section|header|footer|main|aside|nav|h[1-6]|br|tr|td|th|table|thead|tbody|dl|dt|dd|form|button|details|summary|pre|ol|label)\b[^>]*>/gi, ' ')
      .replace(/<[^>]*>/g, ''),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

/** The same markup with every element of this class taken out (for example the parts shown only at desktop width). */
export function without(html: string, cls: string): string {
  let out = html;
  for (;;) {
    const found = byClass(out, cls)[0];
    if (found === undefined) return out;
    const at = out.indexOf(found);
    out = out.slice(0, at) + out.slice(at + found.length);
  }
}

// ---- the stylesheet ---------------------------------------------------------------------------

/** One rule of the stylesheet: its selectors, its declarations, and the media query around it. */
export interface Rule {
  selectors: string[];
  decls: Record<string, string>;
  media: string | null;
  order: number;
}

/** The page's one style element. */
export function styleOf(html: string): string {
  const m = /<style>([\s\S]*?)<\/style>/.exec(html);
  assert.ok(m, 'the page has its style element');
  return m[1]!;
}

function splitTop(text: string, at: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (c === at && depth === 0) {
      out.push(text.slice(from, i));
      from = i + 1;
    }
  }
  out.push(text.slice(from));
  return out.map((x) => x.trim()).filter(Boolean);
}

/** Every rule, at the top level and inside each @media block; other at-rules are left out. */
export function parseCss(css: string): Rule[] {
  const rules: Rule[] = [];
  let order = 0;
  const block = (src: string, media: string | null) => {
    let at = 0;
    while (at < src.length) {
      const open = src.indexOf('{', at);
      if (open < 0) break;
      const head = src.slice(at, open).trim();
      if (head.startsWith('@')) {
        let depth = 1;
        let j = open + 1;
        while (j < src.length && depth > 0) {
          if (src[j] === '{') depth++;
          else if (src[j] === '}') depth--;
          j++;
        }
        if (/^@media\b/.test(head)) block(src.slice(open + 1, j - 1), head.replace(/^@media\s*/, '').trim());
        at = j;
        continue;
      }
      const close = src.indexOf('}', open);
      const decls: Record<string, string> = {};
      for (const d of src.slice(open + 1, close).split(';')) {
        const k = d.indexOf(':');
        if (k > 0) decls[d.slice(0, k).trim().toLowerCase()] = d.slice(k + 1).trim();
      }
      rules.push({ selectors: splitTop(head, ','), decls, media, order: order++ });
      at = close + 1;
    }
  };
  block(css.replace(/\/\*[\s\S]*?\*\//g, ''), null);
  return rules;
}

/**
 * Whether a media query holds in a window this wide (and 900 px high, in the browser's default
 * settings): only min-width and max-width in pixels are read; a query that asks anything else
 * (reduced motion, forced colours, more contrast, a height) is taken not to hold.
 */
export function mediaApplies(media: string | null, width: number): boolean {
  if (media === null) return true;
  for (const part of media.split(/\band\b/).map((p) => p.trim()).filter(Boolean)) {
    const m = /^\(\s*(min|max)-width\s*:\s*(\d+(?:\.\d+)?)px\s*\)$/.exec(part);
    if (!m) return false;
    const n = Number(m[2]);
    if (m[1] === 'min' ? width < n : width > n) return false;
  }
  return true;
}

/** An element as a selector sees it. */
export interface Node {
  name: string;
  attrs: Record<string, string>;
}

/** The element whose content holds `pos`, then its parent, and so on up to the root. */
export function chainAt(html: string, pos: number): Node[] {
  return ancestorsAt(html, pos).reverse();
}

function classesOf(node: Node): Set<string> {
  return new Set((node.attrs.class ?? '').split(/\s+/).filter(Boolean));
}

/** Whether one compound selector (no combinator) matches the element; null when it cannot be told without a browser. */
function compoundMatches(compound: string, node: Node): boolean | null {
  if (compound.includes('::')) return null;
  let rest = compound;
  const tag = /^([a-zA-Z][a-zA-Z0-9-]*|\*)/.exec(rest);
  if (tag) {
    if (tag[1] !== '*' && tag[1]!.toLowerCase() !== node.name) return false;
    rest = rest.slice(tag[0].length);
  }
  const classes = classesOf(node);
  while (rest.length > 0) {
    let m: RegExpExecArray | null;
    if ((m = /^\.([A-Za-z0-9_-]+)/.exec(rest))) {
      if (!classes.has(m[1]!)) return false;
    } else if ((m = /^#([A-Za-z0-9_-]+)/.exec(rest))) {
      if (node.attrs.id !== m[1]) return false;
    } else if ((m = /^\[([a-zA-Z-]+)(?:([~|^$*]?=)(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/.exec(rest))) {
      const have = node.attrs[m[1]!.toLowerCase()];
      if (have === undefined) return false;
      const want = m[3] ?? m[4] ?? m[5];
      if (m[2] === '=' && have !== want) return false;
      if (m[2] === '~=' && !have.split(/\s+/).includes(want!)) return false;
      if (m[2] === '^=' && !have.startsWith(want!)) return false;
      if (m[2] === '*=' && !have.includes(want!)) return false;
      if (m[2] === '$=' && !have.endsWith(want!)) return false;
    } else if ((m = /^:not\(([^()]*)\)/.exec(rest))) {
      const inner = compoundMatches(m[1]!.trim(), node);
      if (inner === null) return null;
      if (inner) return false;
    } else if ((m = /^:root\b/.exec(rest))) {
      if (node.name !== 'html') return false;
    } else {
      return null;
    }
    rest = rest.slice(m[0].length);
  }
  return true;
}

/** Whether a selector matches the first element of `chain` (the element, then its ancestors). */
export function selectorMatches(selector: string, chain: Node[]): boolean {
  const parts = selector.trim().replace(/\s*([>+~])\s*/g, ' $1 ').split(/\s+/);
  const compounds: string[] = [];
  const joins: string[] = [];
  for (const p of parts) {
    if (p === '>' || p === '+' || p === '~') joins[compounds.length - 1] = p;
    else {
      if (joins.length < compounds.length) joins.push(' ');
      compounds.push(p);
    }
  }
  if (joins.some((j) => j === '+' || j === '~')) return false;
  const match = (ci: number, ni: number): boolean => {
    const ok = compoundMatches(compounds[ci]!, chain[ni]!);
    if (ok !== true) return false;
    if (ci === 0) return true;
    const join = joins[ci - 1] ?? ' ';
    if (join === '>') return ni + 1 < chain.length && match(ci - 1, ni + 1);
    for (let k = ni + 1; k < chain.length; k++) if (match(ci - 1, k)) return true;
    return false;
  };
  return chain.length > 0 && match(compounds.length - 1, 0);
}

function specificity(selector: string): number[] {
  const ids = (selector.match(/#[A-Za-z0-9_-]+/g) ?? []).length;
  const classes = (selector.match(/\.[A-Za-z0-9_-]+|\[[^\]]*\]|:(?!:)[a-z-]+/g) ?? []).length;
  const tags = (selector.replace(/\[[^\]]*\]|\([^)]*\)/g, '').match(/(?:^|[\s>+~])[a-zA-Z][a-zA-Z0-9-]*/g) ?? []).length;
  return [ids, classes, tags];
}

function greater(a: number[], b: number[]): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return false;
}

/**
 * The value of a property for the first element of `chain` at a window width, from the rules
 * that match it (the most specific, then the last); for a property that is inherited, from the
 * nearest ancestor that has one when the element has none. undefined: no rule sets it.
 */
export function computed(rules: Rule[], chain: Node[], props: string[], width: number, inherited: boolean): string | undefined {
  for (let level = 0; level < (inherited ? chain.length : 1); level++) {
    const sub = chain.slice(level);
    let best: { key: number[]; value: string } | undefined;
    for (const rule of rules) {
      if (!mediaApplies(rule.media, width)) continue;
      for (const prop of props) {
        const raw = rule.decls[prop];
        if (raw === undefined) continue;
        for (const selector of rule.selectors) {
          if (!selectorMatches(selector, sub)) continue;
          const key = [/!important/.test(raw) ? 1 : 0, ...specificity(selector), rule.order];
          if (!best || greater(key, best.key)) best = { key, value: raw.replace(/!important/, '').trim() };
        }
      }
    }
    if (best && best.value !== 'inherit') return best.value;
  }
  return undefined;
}

/** Whether long text without spaces breaks inside the first element of `chain` at this width. */
export function breaksLongWords(rules: Rule[], chain: Node[], width: number): boolean {
  const wrap = computed(rules, chain, ['overflow-wrap', 'word-wrap'], width, true);
  const word = computed(rules, chain, ['word-break'], width, true);
  return wrap === 'anywhere' || word === 'break-all' || word === 'break-word';
}

// ---- the page script ----------------------------------------------------------------------------

/** The source of the one script a page names, as served. */
export async function pageScript(port: number, html: string): Promise<string> {
  const path = /<script src="(\/app-[0-9a-f]{12}\.js)"/.exec(html)?.[1];
  assert.ok(path, 'the page names its script');
  const r = await rawRequest(port, 'GET', path, { Host: `localhost:${port}` });
  assert.equal(r.status, 200, `GET ${path}`);
  return r.text;
}

/**
 * The script read for its shape. `code` is the source; `bare` has the same length with every
 * comment, and the inside of every string and regular expression, turned into spaces, so that
 * brackets, names and keywords can be found in it without being fooled by text.
 */
export interface Script {
  code: string;
  bare: string;
}

export function readScript(code: string): Script {
  const bare = code.split('');
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (bare[k] !== '\n') bare[k] = ' ';
  };
  let i = 0;
  let last = '';
  while (i < code.length) {
    const c = code[i]!;
    const next = code[i + 1];
    if (c === '/' && next === '/') {
      const end = code.indexOf('\n', i);
      blank(i, end < 0 ? code.length : end);
      i = end < 0 ? code.length : end;
      continue;
    }
    if (c === '/' && next === '*') {
      const end = code.indexOf('*/', i + 2);
      blank(i, end < 0 ? code.length : end + 2);
      i = end < 0 ? code.length : end + 2;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      while (j < code.length && code[j] !== c) j += code[j] === '\\' ? 2 : 1;
      blank(i + 1, j);
      i = j + 1;
      last = c;
      continue;
    }
    if (c === '/' && (last === '' || '(,=:[!&|?{};+-*%<>~^'.includes(last) || /\b(?:return|typeof|case)$/.test(code.slice(Math.max(0, i - 8), i).trimEnd()))) {
      let j = i + 1;
      let inClass = false;
      while (j < code.length) {
        const d = code[j]!;
        if (d === '\\') {
          j += 2;
          continue;
        }
        if (d === '[') inClass = true;
        else if (d === ']') inClass = false;
        else if (d === '/' && !inClass) break;
        j++;
      }
      blank(i + 1, j);
      i = j + 1;
      while (i < code.length && /[a-z]/.test(code[i]!)) i++;
      last = '/';
      continue;
    }
    if (!/\s/.test(c)) last = c;
    i++;
  }
  return { code, bare: bare.join('') };
}

const PAIRS: Record<string, string> = { '(': ')', '{': '}', '[': ']' };

/** The index of the bracket that closes the one at `open` (in the bare text). */
export function closing(s: Script, open: number): number {
  const o = s.bare[open]!;
  const c = PAIRS[o];
  assert.ok(c, `no bracket at ${open}`);
  let depth = 0;
  for (let i = open; i < s.bare.length; i++) {
    if (s.bare[i] === o) depth++;
    else if (s.bare[i] === c && --depth === 0) return i;
  }
  return s.bare.length;
}

/** The index of the bracket that opens the one that closes at `close`. */
function opening(s: Script, close: number): number {
  const c = s.bare[close]!;
  const o = Object.keys(PAIRS).find((k) => PAIRS[k] === c)!;
  let depth = 0;
  for (let i = close; i >= 0; i--) {
    if (s.bare[i] === c) depth++;
    else if (s.bare[i] === o && --depth === 0) return i;
  }
  return -1;
}

/** A named function of the script: its parameters and where its body is (the braces included). */
export interface Fn {
  name: string;
  params: string[];
  start: number;
  end: number;
}

export function functions(s: Script): Map<string, Fn> {
  const out = new Map<string, Fn>();
  for (const m of s.bare.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g)) {
    const paren = m.index! + m[0].length - 1;
    const close = closing(s, paren);
    const start = s.bare.indexOf('{', close);
    out.set(m[1]!, {
      name: m[1]!,
      params: s.bare.slice(paren + 1, close).split(',').map((p) => p.trim()).filter(Boolean),
      start,
      end: closing(s, start) + 1,
    });
  }
  return out;
}

/** The functions whose body holds this text of the source (a string such as 'health'). */
export function functionsHolding(s: Script, needle: string | RegExp): Fn[] {
  return [...functions(s).values()].filter((f) => (typeof needle === 'string' ? s.code.slice(f.start, f.end).includes(needle) : needle.test(s.code.slice(f.start, f.end))));
}

/** The source (with its strings) of a span of the script. */
export function source(s: Script, from: number, to: number): string {
  return s.code.slice(from, to);
}

/**
 * The conditions of the if statements around `pos` that lie inside [from, pos): outermost
 * first. A block's own if (`if (c) {`), and the if of the statement itself (`if (c) f();`,
 * `else if (c) f();`). An else block counts as a guard whose condition is not read ("else").
 */
export function guards(s: Script, pos: number, from: number): string[] {
  const opens: number[] = [];
  for (let i = from; i < pos; i++) {
    if (s.bare[i] === '{') opens.push(i);
    else if (s.bare[i] === '}') opens.pop();
  }
  const out: string[] = [];
  for (const b of opens) {
    const before = s.bare.slice(from, b).trimEnd();
    if (before.endsWith(')')) {
      const close = from + before.length - 1;
      const open = opening(s, close);
      if (/\bif\s*$/.test(s.bare.slice(Math.max(from, open - 12), open))) out.push(s.code.slice(open + 1, close));
    } else if (/\belse$/.test(before)) {
      out.push('else');
    }
  }
  // The statement that holds pos: back to the last ; { or } outside brackets.
  let i = pos - 1;
  while (i > from) {
    const c = s.bare[i]!;
    if (c === ')' || c === ']') {
      i = opening(s, i) - 1;
      continue;
    }
    if (c === ';' || c === '{' || c === '}') break;
    i--;
  }
  const statement = s.bare.slice(i + 1, pos);
  const m = /^\s*(?:else\s+)?if\s*\(/.exec(statement);
  if (m) {
    const open = i + 1 + m[0].length - 1;
    const close = closing(s, open);
    if (close < pos) out.push(s.code.slice(open + 1, close));
  } else if (/^\s*else\b/.test(statement)) {
    out.push('else');
  }
  return out;
}

/** Every place in [from, to) where `name(` is called. */
export function callsOf(s: Script, name: string, from = 0, to = s.bare.length): number[] {
  const re = new RegExp(`(?<![\\w$.])${escapeRe(name)}\\s*\\(`, 'g');
  re.lastIndex = from;
  const out: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(s.bare)) && m.index < to) {
    if (/\bfunction\s+$/.test(s.bare.slice(Math.max(0, m.index - 12), m.index))) continue;
    out.push(m.index);
  }
  return out;
}

/**
 * The code a call or a branch reaches: the span itself and the bodies of the script's named
 * functions it calls, followed `depth` calls deep.
 */
export function reached(s: Script, from: number, to: number, depth = 2): string {
  const fns = functions(s);
  const seen = new Set<string>();
  const parts: string[] = [s.code.slice(from, to)];
  let frontier: [number, number][] = [[from, to]];
  for (let d = 0; d < depth; d++) {
    const next: [number, number][] = [];
    for (const [a, b] of frontier) {
      for (const m of s.bare.slice(a, b).matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(/g)) {
        const f = fns.get(m[1]!);
        if (!f || seen.has(f.name)) continue;
        seen.add(f.name);
        parts.push(s.code.slice(f.start, f.end));
        next.push([f.start, f.end]);
      }
    }
    frontier = next;
  }
  return parts.join('\n');
}

/** The branch an if condition guards: the block after it, or the one statement after it. */
export function branchAfter(s: Script, conditionClose: number): [number, number] {
  let i = conditionClose + 1;
  while (/\s/.test(s.bare[i] ?? '')) i++;
  if (s.bare[i] === '{') return [i, closing(s, i) + 1];
  let j = i;
  while (j < s.bare.length && s.bare[j] !== ';') {
    if (s.bare[j] === '(' || s.bare[j] === '{' || s.bare[j] === '[') j = closing(s, j);
    j++;
  }
  return [i, j + 1];
}

/** Every if condition of the script: [open paren, close paren, condition source]. */
export function conditions(s: Script): [number, number, string][] {
  const out: [number, number, string][] = [];
  for (const m of s.bare.matchAll(/\bif\s*\(/g)) {
    const open = m.index! + m[0].length - 1;
    const close = closing(s, open);
    out.push([open, close, s.code.slice(open + 1, close)]);
  }
  return out;
}

/** The string literals of a span of source, unquoted. */
export function literals(code: string): string[] {
  return [...code.matchAll(/'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"/g)].map((m) => m[1] ?? m[2] ?? '');
}

/**
 * Names the script derives from the health answer's `refused` field: a name that holds
 * "refused" itself (wasRefused, h.refused), and every name assigned from an expression that
 * mentions one, followed to the end.
 */
export function refusedNames(s: Script): Set<string> {
  const names = new Set<string>();
  const mentions = (text: string) => /refused/i.test(text) || [...names].some((n) => new RegExp(`(?<![\\w$.])${escapeRe(n)}(?![\\w$])`).test(text));
  const assignments = [
    ...[...s.bare.matchAll(/\b(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=(?!=)([^;]*)/g)].map((m) => [m[1]!, m[2]!] as const),
    ...[...s.bare.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*=(?![=>])([^;]*)/g)].map((m) => [m[1]!, m[2]!] as const),
  ];
  for (let changed = true; changed; ) {
    changed = false;
    for (const [name, rhs] of assignments) {
      if (!names.has(name) && mentions(rhs)) {
        names.add(name);
        changed = true;
      }
    }
  }
  return names;
}

/** Whether a condition mentions the refused state (the field itself, or a name derived from it). */
export function mentionsRefused(condition: string, names: Set<string>): boolean {
  return /refused/i.test(condition) || [...names].some((n) => new RegExp(`(?<![\\w$.])${escapeRe(n)}(?![\\w$])`).test(condition));
}

/**
 * Whether the occurrence of a name or of `x.refused` at [at, end) is used as a value (passed
 * on, concatenated, assigned) rather than tested (after typeof or !, before a comparison, a ?
 * or a logical operator, or as the whole condition of an if).
 */
function usedAsValue(s: Script, at: number, end: number): boolean {
  const before = s.bare.slice(Math.max(0, at - 12), at).trimEnd();
  const after = s.bare.slice(end, end + 6).trimStart();
  if (/(?:\btypeof|!)$/.test(before) && !/!=$/.test(before)) return false;
  if (/^(?:===|!==|==|!=|\?(?!\.)|&&|\|\|)/.test(after)) return false;
  if (/^=(?!=)/.test(after)) return false;
  if (/\b(?:var|let|const)$/.test(before)) return false;
  if (after.startsWith(')')) {
    let i = end;
    while (/\s/.test(s.bare[i] ?? '')) i++;
    const open = opening(s, i);
    if (/\b(?:if|while)\s*$/.test(s.bare.slice(Math.max(0, open - 8), open))) return false;
  }
  return true;
}

/**
 * Where the script puts the text of the health answer's `refused` field into what it says
 * (the live region): each `say(` whose argument carries that text, directly or through a name
 * or a function parameter that holds it. Empty when the script says only its own words.
 */
export function refusedTextSaid(s: Script): string[] {
  const fns = functions(s);
  const tainted = new Set<string>();
  const carries = (from: number, to: number): boolean => {
    for (const m of s.bare.slice(from, to).matchAll(/(?<![\w$.])[A-Za-z_$][\w$]*\s*\.\s*refused\b/g)) {
      const at = from + m.index!;
      if (usedAsValue(s, at, at + m[0].length)) return true;
    }
    for (const name of tainted) {
      for (const m of s.bare.slice(from, to).matchAll(new RegExp(`(?<![\\w$.])${escapeRe(name)}(?![\\w$])`, 'g'))) {
        const at = from + m.index!;
        if (usedAsValue(s, at, at + name.length)) return true;
      }
    }
    return false;
  };
  for (let changed = true; changed; ) {
    changed = false;
    for (const m of s.bare.matchAll(/\b(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=(?!=)|(?<![\w$.])([A-Za-z_$][\w$]*)\s*=(?![=>])/g)) {
      const name = (m[1] ?? m[2])!;
      if (tainted.has(name)) continue;
      const from = m.index! + m[0].length;
      let to = from;
      while (to < s.bare.length && s.bare[to] !== ';' && s.bare[to] !== '\n') {
        if (s.bare[to] === '(' || s.bare[to] === '[' || s.bare[to] === '{') to = closing(s, to);
        to++;
      }
      if (carries(from, to)) {
        tainted.add(name);
        changed = true;
      }
    }
    for (const f of fns.values()) {
      for (const call of callsOf(s, f.name)) {
        const open = s.bare.indexOf('(', call);
        const close = closing(s, open);
        const args = splitTop(s.bare.slice(open + 1, close), ',');
        let offset = open + 1;
        args.forEach((arg, k) => {
          const at = s.bare.indexOf(arg, offset);
          offset = at + arg.length;
          const param = f.params[k];
          if (param && !tainted.has(param) && carries(at, at + arg.length)) {
            tainted.add(param);
            changed = true;
          }
        });
      }
    }
  }
  const out: string[] = [];
  for (const call of callsOf(s, 'say')) {
    const open = s.bare.indexOf('(', call);
    const close = closing(s, open);
    if (carries(open + 1, close)) out.push(s.code.slice(call, close + 1));
  }
  return out;
}

// ---- ruling R52 of the owner's decisions (Addendum 11, accessibility) ---------------------------------

/** Ruling R52: the label of the Database page's tables box, as the rows table's wrapper names its own ("Rows in <table>, scrolls sideways"). */
export const TABLES_REGION = 'Tables the agent may change, scrolls sideways';

/**
 * Ruling R52: the Database page's tables box (the element that holds the table "Tables the agent
 * may change") is a named region a keyboard can reach and scroll: role="region", tabindex="0" and
 * aria-label TABLES_REGION, as the rows table's wrapper (div.tw) is.
 */
export function tablesRegionProblems(html: string): string[] {
  const at = html.search(/<table\b[^>]*\saria-label="Tables the agent may change"/);
  if (at < 0) return ['the Database page has no table "Tables the agent may change"'];
  const box = ancestorsAt(html, at).at(-1);
  if (!box) return ['the tables have no box'];
  const a = box.attrs;
  if (a.role !== 'region' || a.tabindex !== '0' || a['aria-label'] !== TABLES_REGION) {
    return [`the tables box <${box.name} class="${a.class ?? ''}"> has role=${JSON.stringify(a.role ?? null)}, tabindex=${JSON.stringify(a.tabindex ?? null)}, aria-label=${JSON.stringify(a['aria-label'] ?? null)}; want role="region", tabindex="0", aria-label=${JSON.stringify(TABLES_REGION)}`];
  }
  return [];
}

/**
 * Ruling R52: each row the banner names to look at (its links to #row-N) says so in its header cell
 * (a visually hidden span.vh holding "to look at") and can take focus from those links
 * (tabindex="-1" on the row); a row not named says no "to look at".
 */
export function lookRowProblems(pane: string): string[] {
  const problems: string[] = [];
  const banner = byClass(pane, 'banner', 'section')[0] ?? '';
  const named = new Set([...banner.matchAll(/<a\b[^>]*\shref="#(row-\d+)"/g)].map((m) => m[1]!));
  if (named.size === 0) return ['the banner names no row to look at (no link to #row-N)'];
  for (const m of pane.matchAll(/<tr\b[^>]*\sid="(row-\d+)"[^>]*>/g)) {
    const row = outer(pane, m.index!);
    const a = attrsOfElement(row);
    const head = /<th\b[^>]*\sscope="row"[^>]*>[\s\S]*?<\/th>/.exec(row)?.[0] ?? '';
    const says = byClass(head, 'vh', 'span').some((x) => text(x).includes('to look at'));
    if (named.has(m[1]!)) {
      if (a.tabindex !== '-1') problems.push(`${m[1]} is named to look at, but has tabindex=${JSON.stringify(a.tabindex ?? null)}, not "-1"`);
      if (!says) problems.push(`${m[1]} is named to look at, but its header cell holds no visually hidden "to look at": ${JSON.stringify(head.slice(0, 300))}`);
    } else if (text(row).includes('to look at')) problems.push(`${m[1]} is not named to look at, but says "to look at"`);
  }
  return problems;
}
