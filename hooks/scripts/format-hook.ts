// ak-auto-format: async PostToolUse formatter for the one file Claude just edited.
//
// Safety model:
// - Never formats in place. It reads the file, formats the content through stdin/stdout
//   (markdownlint: a private temp copy), then writes back atomically (temp file + rename in the
//   same dir) only if the file is still byte-identical (compare-and-swap), under a per-file lock.
// - Formatting only: no lint autofixes.
// - Files below a third-party directory (default names: `fork`, `external`) are skipped before
//   any other work. Missing tools are skipped. Always exits 0; notes go to stderr.
// - Git-tracked files are never formatted as a whole: only the edited lines of an Edit/MultiEdit,
//   and only with a tool that has a range mode (ruff --range, black --line-ranges, prettier
//   --range-*). A range result that changes any line outside the edited lines is discarded.
// - Write on a tracked file, or a tool without a range mode, means no formatting. Untracked
//   files get whole-file formatting, unless gitignored: gitignored untracked files are never
//   formatted. The built-in default style also skips every tracked file.
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

type Lang = 'js' | 'py' | 'go' | 'rs' | 'sh' | 'md' | 'toml';
type ConfigKind = 'biome' | 'prettier' | 'dprint' | 'ruff' | 'rustfmt' | 'taplo' | 'markdownlint';
interface FormatterData {
  langByExt: Record<string, Lang>;
  configFiles: Record<ConfigKind, string[]>;
  biomeDefaults: string[];
  skipDirs: string[];
}

export interface Cmd {
  bin: string;
  pre: string[];
}
export interface Cand extends Cmd {
  args: string[];
}
/** Char offsets (end exclusive), 1-based inclusive lines, and the offsets where those lines start and end. */
export interface Range {
  start: number;
  end: number;
  startLine: number;
  endLine: number;
  lineStart: number;
  lineEnd: number;
}
export type StepMode = 'gate' | 'stdin' | 'copy' | 'lint';
export interface Step {
  label: string;
  mode: StepMode;
  cwd: string;
  range?: (r: Range) => string[];
  emptyIsExcluded?: boolean;
  cands: Cand[];
  ran?: string;
}
export interface Plan {
  lang?: Lang;
  source: 'repo' | 'default' | null;
  reason: string | null;
  rangeOnly?: boolean;
  excluded?: boolean;
  steps: Step[];
}
export type Resolver = (name: string, localDirs?: string[]) => Cmd | null;
interface BlockEntry {
  mtimeMs: number;
  at: number;
}
export interface ResolverCtx {
  env: NodeJS.ProcessEnv;
  home: string;
  blockCache: string;
  log: (msg: string) => void;
  blocked?: Record<string, BlockEntry>;
}
export interface Context extends ResolverCtx {
  projectDir: string | null;
  roots: string[];
  skipDirs: string[];
  applyDefaults: boolean;
  lockDir: string;
  timeoutMs: number;
  budgetMs: number;
  lockWaitMs: number;
  resolve: Resolver;
  isTracked: (file: string, root: string | null) => boolean;
  isIgnored: (file: string, root: string | null) => boolean;
}
export interface EditInput {
  file_path?: unknown;
  old_string?: unknown;
  new_string?: unknown;
  replace_all?: unknown;
  content?: unknown;
  edits?: unknown;
}
/** The PostToolUse hook input fields this hook reads. */
export interface HookPayload {
  tool_name?: unknown;
  tool_input?: EditInput;
  tool_response?: { structuredPatch?: unknown };
  cwd?: unknown;
}
export interface SpawnResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error & { code?: string };
}
export type FormatStatus =
  | 'missing'
  | 'third-party'
  | 'too-large'
  | 'locked'
  | 'gone'
  | 'skipped'
  | 'excluded'
  | 'failed'
  | 'unchanged'
  | 'conflict'
  | 'written';
export interface FormatResult {
  status: FormatStatus;
  plan?: Plan;
}

const HOOK_DIR = path.dirname(fileURLToPath(import.meta.url));
const DATA = JSON.parse(fs.readFileSync(path.join(HOOK_DIR, 'formatters.json'), 'utf8')) as FormatterData;
const IS_WIN = process.platform === 'win32';
const MAX_BYTES = 1_000_000;
const BLOCK_TTL_MS = 86_400_000;
const LOCK_STALE_MS = 30_000;
// git ls-files / check-ignore can take seconds with many runs in parallel. A timeout falls back to
// "tracked"/"ignored" (no formatting), so a tight limit would silently skip files.
const GIT_TIMEOUT_MS = 10_000;
/** Placeholder for the temp-copy path in copy-mode steps. */
export const COPY = '\0copy';

const norm = (p: string) => (IS_WIN ? p.toLowerCase() : p);
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const isFile = (p: string) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false; // missing or unreadable: not a file
  }
};
const readIf = (p: string) => (isFile(p) ? fs.readFileSync(p, 'utf8') : null);
const mtimeOf = (p: string) => {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return -1; // missing: sentinel
  }
};
const real = (p: string) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p); // missing: lexical path
  }
};
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const clip = (s: string) => (s.length > 2000 ? `${s.slice(0, 2000)}…` : s);
const splitList = (s: string | undefined, sep: string) =>
  (s ?? '')
    .split(sep)
    .map(x => x.trim())
    .filter(Boolean);

export function isUnder(file: string, root: string): boolean {
  const rel = path.relative(norm(root), norm(file));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * True when a directory segment of `file` (by realpath, any case) is one of `skipDirs`.
 * With `roots`, only the segments below one of the roots count; with no roots, every segment does.
 */
export function isForkPath(file: string, roots: string[], skipDirs: string[] = DATA.skipDirs): boolean {
  const skip = new Set(skipDirs.map(s => s.toLowerCase()));
  if (!skip.size) return false;
  const f = real(file);
  const hit = (rel: string) => rel.split(/[\\/]/).some(s => skip.has(s.toLowerCase()));
  if (!roots.length) return hit(path.dirname(f));
  return roots.some(r => {
    const root = real(r);
    return isUnder(f, root) && hit(path.relative(norm(root), norm(path.dirname(f))));
  });
}

/** Plugin options arrive as CLAUDE_PLUGIN_OPTION_<KEY> in the hook's environment. */
const option = (env: NodeJS.ProcessEnv, key: string) => env[`CLAUDE_PLUGIN_OPTION_${key}`];

export function makeContext(env: NodeJS.ProcessEnv = process.env, overrides: Partial<Context> = {}): Context {
  const skip = option(env, 'SKIP_DIRS');
  const stateDir = env.CLAUDE_PLUGIN_DATA || os.tmpdir();
  const base = {
    env,
    home: env.USERPROFILE || env.HOME || os.homedir(),
    projectDir: env.CLAUDE_PROJECT_DIR || null,
    roots: splitList(option(env, 'ROOTS'), path.delimiter),
    skipDirs: skip === undefined ? DATA.skipDirs : splitList(skip, ','),
    applyDefaults: !/^\s*(false|0|no|off)\s*$/i.test(option(env, 'APPLY_DEFAULTS') ?? ''),
    blockCache: env.AK_AUTO_FORMAT_BLOCK_CACHE || path.join(stateDir, 'ak-auto-format-blocked.json'),
    lockDir: env.AK_AUTO_FORMAT_LOCK_DIR || os.tmpdir(),
    timeoutMs: 10_000,
    budgetMs: 15_000,
    lockWaitMs: 5_000,
    log: (msg: string) => {
      process.stderr.write(`ak-auto-format: ${msg}\n`);
    },
    ...overrides,
  };
  const ctx: Context = {
    ...base,
    resolve: base.resolve ?? (() => null),
    isTracked: base.isTracked ?? ((file, root) => gitTracked(file, root, ctx.log)),
    isIgnored: base.isIgnored ?? ((file, root) => gitIgnored(file, root, ctx.log)),
  };
  if (!base.resolve) ctx.resolve = makeResolver(ctx);
  return ctx;
}

/** Exit 0 = ignored, 1 = not ignored; anything else counts as ignored (fail-safe: skip formatting). */
export function gitIgnored(file: string, root: string | null, log: (m: string) => void = () => {}): boolean {
  if (!root) return false;
  const r = spawnSync('git', ['-C', root, 'check-ignore', '-q', '--', file], {
    windowsHide: true,
    timeout: GIT_TIMEOUT_MS,
    encoding: 'utf8',
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  if (r.status === 0) return true;
  if (r.status === 1) return false;
  log(
    `cannot tell whether ${file} is gitignored (${r.error?.message || r.stderr?.trim() || `git exited ${r.status}`}); treating it as ignored`,
  );
  return true;
}

/** One git call per run. Exit 0 = tracked, 1 = untracked; anything else counts as tracked (fail-safe). */
export function gitTracked(file: string, root: string | null, log: (m: string) => void = () => {}): boolean {
  if (!root) return false;
  const r = spawnSync('git', ['-C', root, 'ls-files', '--error-unmatch', '--', file], {
    windowsHide: true,
    timeout: GIT_TIMEOUT_MS,
    encoding: 'utf8',
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  if (r.status === 0) return true;
  if (r.status === 1) return false;
  log(
    `cannot tell whether ${file} is tracked (${r.error?.message || r.stderr?.trim() || `git exited ${r.status}`}); treating it as tracked`,
  );
  return true;
}

export function findGitRoot(dir: string): string | null {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return d;
    if (path.dirname(d) === d) return null;
  }
}

/**
 * Config search dirs: the file's dir up to the git root; without one, up to the nearest of `stops`
 * (user home, project dir); outside all of them, only the file's own dir.
 */
export function configDirs(file: string, root: string | null, stops: string[]): string[] {
  const start = path.dirname(path.resolve(file));
  const ends = root
    ? [root]
    : stops.filter(s => norm(path.resolve(s)) === norm(start) || isUnder(start, path.resolve(s)));
  if (!ends.length) return [start];
  const endSet = ends.map(e => norm(path.resolve(e)));
  const dirs: string[] = [];
  for (let d = start; ; d = path.dirname(d)) {
    dirs.push(d);
    if (endSet.includes(norm(d)) || path.dirname(d) === d) return dirs;
  }
}
const findIn = (dirs: string[], names: string[]) => {
  for (const d of dirs) for (const n of names) if (isFile(path.join(d, n))) return path.join(d, n);
  return null;
};
const readJson = (p: string): unknown => {
  const t = readIf(p);
  if (!t) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null; // invalid JSON: no config
  }
};
const hasKey = (o: unknown, k: string) => typeof o === 'object' && o !== null && Object.hasOwn(o, k);
const field = (o: unknown, k: string): unknown =>
  typeof o === 'object' && o !== null ? (o as Record<string, unknown>)[k] : undefined;
const hasPrettier = (dirs: string[]) =>
  dirs.some(d => {
    const pkg = readJson(path.join(d, 'package.json'));
    return (
      hasKey(pkg, 'prettier') ||
      hasKey(field(pkg, 'devDependencies'), 'prettier') ||
      hasKey(field(pkg, 'dependencies'), 'prettier')
    );
  });

export function tomlSection(txt: string, name: string): string {
  const out: string[] = [];
  let on = false;
  for (const line of txt.split(/\r?\n/)) {
    const h = /^\s*\[([^\]]+)\]\s*(#.*)?$/.exec(line);
    if (h) {
      on = h[1].trim() === name;
      continue;
    }
    if (on) out.push(line);
  }
  return out.join('\n');
}

/** Edition from the nearest Cargo.toml [package]; `edition.workspace = true` inherits [workspace.package]. */
export function cargoEdition(dirs: string[]): string {
  const editionIn = (s: string) => /^\s*edition\s*=\s*"(\d{4})"/m.exec(s)?.[1];
  for (const [i, d] of dirs.entries()) {
    const txt = readIf(path.join(d, 'Cargo.toml'));
    if (!txt) continue;
    const pkg = tomlSection(txt, 'package');
    if (/^\s*edition\s*(\.\s*workspace\s*=\s*true|=\s*\{\s*workspace\s*=\s*true)/m.test(pkg)) {
      for (const w of dirs.slice(i)) {
        const ed = editionIn(tomlSection(readIf(path.join(w, 'Cargo.toml')) ?? '', 'workspace.package'));
        if (ed) return ed;
      }
      return '2021';
    }
    const ed = editionIn(pkg);
    if (ed) return ed;
  }
  return '2021';
}

/**
 * taplo applies include/exclude only when it collects files itself, not for --stdin-filepath, so
 * the hook applies the top-level patterns, relative to the config's dir.
 */
export function taploExcluded(cfg: string, file: string): boolean {
  const txt = readIf(cfg) ?? '';
  const firstTable = txt.search(/^\s*\[/m);
  const top = txt.slice(0, firstTable < 0 ? txt.length : firstTable);
  const list = (key: string): string[] | null => {
    const m = new RegExp(`^\\s*${key}\\s*=\\s*\\[`, 'm').exec(top);
    if (!m) return null;
    const tok = /"((?:[^"\\]|\\.)*)"|'([^']*)'|#[^\n]*|\]/g;
    tok.lastIndex = m.index + m[0].length;
    const out: string[] = [];
    for (let t = tok.exec(top); t && t[0] !== ']'; t = tok.exec(top)) if (t[0][0] !== '#') out.push(t[1] ?? t[2]);
    return out;
  };
  const rel = path.relative(path.dirname(cfg), file).split(path.sep).join('/');
  const hit = (pats: string[]) => pats.some(g => path.posix.matchesGlob(rel, g.replace(/^\.\//, '')));
  const include = list('include');
  return (include !== null && !hit(include)) || hit(list('exclude') ?? []);
}

// ---- edited ranges (tracked files) ----
function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return starts;
}
function lineOf(starts: number[], off: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= off) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}
const endOfLine = (starts: number[], text: string, line: number) =>
  line < starts.length ? starts[line] - 1 : text.length;
const spanRange = (starts: number[], text: string, start: number, end: number): Range => {
  const startLine = lineOf(starts, start);
  const endLine = lineOf(starts, end - 1);
  const lineEnd = endOfLine(starts, text, endLine);
  return { start, end, startLine, endLine, lineStart: starts[startLine - 1], lineEnd };
};
function mergeRanges(rs: Range[]): Range[] {
  const out: Range[] = [];
  for (const r of rs.toSorted((a, b) => a.start - b.start)) {
    const last = out.at(-1);
    if (last && r.startLine <= last.endLine + 1) {
      last.end = Math.max(last.end, r.end);
      last.endLine = Math.max(last.endLine, r.endLine);
      last.lineEnd = Math.max(last.lineEnd, r.lineEnd);
    } else out.push({ ...r });
  }
  return out;
}

/** Added lines from the Edit tool's structuredPatch; null when absent or it no longer matches the file. */
function patchRanges(text: string, starts: number[], patch: unknown): Range[] | null {
  if (!Array.isArray(patch) || !patch.length) return null;
  const lines = text.split('\n').map(l => l.replace(/\r$/, ''));
  const added: number[] = [];
  for (const h of patch as unknown[]) {
    const newStart = field(h, 'newStart');
    const hunk = field(h, 'lines');
    if (typeof newStart !== 'number' || !Number.isInteger(newStart) || !Array.isArray(hunk)) return null;
    let n = newStart;
    for (const l of hunk as unknown[]) {
      if (typeof l !== 'string') return null;
      const tag = l[0];
      if (tag === '-' || tag === '\\') continue;
      if ((tag !== ' ' && tag !== '+') || lines[n - 1] !== l.slice(1).replace(/\r$/, '')) return null;
      if (tag === '+') added.push(n);
      n++;
    }
  }
  return mergeRanges(
    added.map(n => spanRange(starts, text, starts[n - 1], Math.max(starts[n - 1] + 1, endOfLine(starts, text, n)))),
  );
}

/** Steps by 1 so overlapping hits count: `}\n}` is in `}\n}\n}` twice. */
const indexesOf = (text: string, needle: string) => {
  const out: number[] = [];
  for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + 1)) out.push(i);
  return out;
};

/** Returns { ranges } or { reason } for the hook payload of an Edit/MultiEdit on `text` (the file now). */
export function editRanges(text: string, payload?: HookPayload): { ranges?: Range[]; reason?: string } {
  const tool = payload?.tool_name;
  if (tool === 'Write') return { reason: 'Write replaces the whole file' };
  if (tool !== 'Edit' && tool !== 'MultiEdit') return { reason: 'the hook input has no edit range' };
  const starts = lineStarts(text);
  const fromPatch = patchRanges(text, starts, payload?.tool_response?.structuredPatch);
  if (fromPatch) return fromPatch.length ? { ranges: fromPatch } : { reason: 'the edit only removed lines' };
  const ti = payload?.tool_input ?? {};
  const edits: unknown[] = tool === 'MultiEdit' ? (Array.isArray(ti.edits) ? ti.edits : []) : [ti];
  const found: Range[] = [];
  for (const e of edits) {
    const added = field(e, 'new_string');
    if (typeof added !== 'string' || !added) continue; // deletion: nothing to format
    let needle = added;
    let at = indexesOf(text, needle);
    if (!at.length && needle.includes('\n') && text.includes('\r\n')) {
      needle = needle.replace(/\r?\n/g, '\r\n');
      at = indexesOf(text, needle);
    }
    // Exactly one hit only. With replace_all, other hits may be text that was there before the edit.
    if (at.length === 1) found.push(spanRange(starts, text, at[0], at[0] + needle.length));
  }
  return found.length ? { ranges: mergeRanges(found) } : { reason: 'the edited text is not in the file exactly once' };
}

// Range flags per tool for one range. The hook runs one range at a time, bottom-up, so ranges
// above keep their offsets. ruff's end line is exclusive; black's is inclusive; prettier uses chars.
const RANGE_ARGS = {
  ruff: (r: Range) => [`--range=${r.startLine}-${r.endLine + 1}`],
  black: (r: Range) => [`--line-ranges=${r.startLine}-${r.endLine}`],
  prettier: (r: Range) => ['--range-start', String(r.start), '--range-end', String(r.end)],
};
const MAX_RANGES = 12; // each range is one tool start (~0.3-1 s) inside the 15 s budget

/**
 * Tools widen a range to the enclosing statement (ruff), the JSON root (prettier), or rewrite every
 * line ending. Keep a range result only if every line outside the range is byte-identical.
 */
export const keepsOutside = (cur: string, out: string, r: Pick<Range, 'lineStart' | 'lineEnd'>): boolean => {
  const prefix = cur.slice(0, r.lineStart);
  const suffix = cur.slice(r.lineEnd);
  return out.length >= prefix.length + suffix.length && out.startsWith(prefix) && out.endsWith(suffix);
};
const withRange = (args: string[], extra: string[]) =>
  args.at(-1) === '-' ? [...args.slice(0, -1), ...extra, '-'] : [...args, ...extra];

// ---- blocked-binary cache (the OS refused to run it, for example an app-control policy) ----
function readBlocked(cache: string): Record<string, BlockEntry> {
  try {
    return (JSON.parse(fs.readFileSync(cache, 'utf8')) as Record<string, BlockEntry> | null) ?? {};
  } catch {
    return {}; // absent or corrupt: start empty
  }
}
const fresh = (e: BlockEntry | undefined) => !!e && typeof e.at === 'number' && Date.now() - e.at < BLOCK_TTL_MS;
export const isBlocked = (ctx: ResolverCtx, p: string): boolean => {
  ctx.blocked ??= readBlocked(ctx.blockCache);
  const e = ctx.blocked[p];
  return fresh(e) && e.mtimeMs === mtimeOf(p);
};
/** Callers await the bounded cache lock before continuing to another formatter candidate. */
export async function markBlocked(ctx: ResolverCtx, p: string): Promise<void> {
  const entry = { mtimeMs: mtimeOf(p), at: Date.now() };
  ctx.blocked ??= readBlocked(ctx.blockCache);
  ctx.blocked[p] = entry;
  let lock: string | null = null;
  try {
    const lockDir = path.dirname(ctx.blockCache);
    fs.mkdirSync(lockDir, { recursive: true });
    lock = await acquireLock(ctx.blockCache, { lockDir, lockWaitMs: 5_000, log: ctx.log });
    if (!lock) return;
    const b = readBlocked(ctx.blockCache);
    b[p] = entry;
    for (const [k, e] of Object.entries(b)) if (!fresh(e)) delete b[k];
    ctx.blocked = b;
    writeAtomic(ctx.blockCache, JSON.stringify(b));
  } catch (e) {
    ctx.log(`cannot write ${ctx.blockCache}: ${errMsg(e)}`);
  } finally {
    if (lock) fs.rmSync(lock, { force: true });
  }
}

function writeAtomic(target: string, data: string, mode?: number): void {
  const tmp = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`,
  );
  try {
    fs.writeFileSync(tmp, data);
    if (mode !== undefined && !IS_WIN) fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, target);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

// ---- binary resolution: repo-local dirs, PATH, then user tool dirs; native exes before .cmd shims ----
export function makeResolver(ctx: ResolverCtx): Resolver {
  const { env, home } = ctx;
  const exts = IS_WIN ? ['.exe', '.cmd', '.bat'] : [''];
  const pathDirs = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  // Go tools land in $GOPATH/bin (default ~/go/bin), often not on PATH; read env instead of spawning `go env`.
  const goBins = (env.GOPATH ?? '')
    .split(path.delimiter)
    .filter(Boolean)
    .map(d => path.join(d, 'bin'));
  const fallback = [
    ...goBins,
    path.join(home, 'go', 'bin'),
    path.join(home, '.cargo', 'bin'),
    path.join(home, '.local', 'bin'),
  ];
  if (IS_WIN && env.LOCALAPPDATA) {
    const winget = path.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet');
    fallback.push(
      path.join(winget, 'Links'),
      path.join(winget, 'Packages', 'koalaman.shellcheck_Microsoft.Winget.Source_8wekyb3d8bbwe'),
    );
  }
  return (name, localDirs = []) => {
    for (const d of [...localDirs, ...pathDirs, ...fallback]) {
      for (const e of exts) {
        const p = path.join(d, name + e);
        if (!isFile(p)) continue;
        const cmd = toCommand(p);
        if (isBlocked(ctx, cmd.bin)) {
          ctx.log(`skipping ${cmd.bin}: the OS refused to run it within the last day (cache: ${ctx.blockCache})`);
          continue;
        }
        return cmd;
      }
    }
    return null;
  };
}

/** Replaces npm .cmd shims with the native binary (biome) or `node <script>`, so no cmd.exe is involved. */
function toCommand(p: string): Cmd {
  if (IS_WIN && /\.cmd$/i.test(p)) {
    const dir = path.dirname(p);
    if (/^biome\.cmd$/i.test(path.basename(p))) {
      for (const base of [
        path.join(dir, '..'),
        path.join(dir, 'node_modules'),
        path.join(dir, 'node_modules', '@biomejs', 'biome', 'node_modules'),
      ])
        for (const arch of ['cli-win32-x64', 'cli-win32-arm64']) {
          const exe = path.join(base, '@biomejs', arch, 'biome.exe');
          if (isFile(exe)) return { bin: exe, pre: [] };
        }
    }
    const m = /"%dp0%\\([^"]+\.[cm]?js)"\s+%\*/i.exec(readIf(p) ?? '');
    if (m && isFile(path.join(dir, m[1]))) return { bin: process.execPath, pre: [path.join(dir, m[1])] };
  }
  return { bin: p, pre: [] };
}

// ---- planning ----
type CandSpec = [name: string, args: string[], localDirs?: string[]];
const isFormatStep = (s: Step) => s.mode === 'stdin' || s.mode === 'copy';

export function plan(file: string, ctx: Context, { crlf = false }: { crlf?: boolean } = {}): Plan {
  const lang: Lang | undefined = DATA.langByExt[path.extname(file).toLowerCase()];
  const out: Plan = { lang, source: null, reason: null, steps: [] };
  if (!lang) return { ...out, reason: 'unsupported extension' };
  if (/[\\/](node_modules|\.git)[\\/]/.test(norm(file))) return { ...out, reason: 'vendored path' };
  const root = findGitRoot(path.dirname(file));
  const cwd = root ?? path.dirname(path.resolve(file));
  const stops = [ctx.home, ctx.projectDir].filter((s): s is string => !!s);
  const dirs = configDirs(file, root, stops);
  const cfgFiles = DATA.configFiles;
  const nodeBins = root ? [path.join(root, 'node_modules', '.bin')] : [];
  const pyBins = root ? [path.join(root, '.venv', IS_WIN ? 'Scripts' : 'bin')] : [];
  const step = (label: string, mode: StepMode, cands: CandSpec[], opts: Partial<Step> = {}) => {
    const resolved: Cand[] = [];
    for (const [name, args, local] of cands) {
      const c = ctx.resolve(name, local);
      if (c) resolved.push({ ...c, args });
    }
    if (resolved.length) out.steps.push({ label, mode, cwd, ...opts, cands: resolved });
    else out.reason ??= `${label} not installed`;
  };
  const repo = <T>(cfg: T): T => {
    out.source = cfg ? 'repo' : 'default';
    return cfg;
  };

  switch (lang) {
    case 'js': {
      const biomeCfg = findIn(dirs, cfgFiles.biome);
      if (repo(biomeCfg)) {
        // biome ignores files.includes for --stdin-file-path, so ask it first (dry run, no write).
        const cfgDir = path.dirname(biomeCfg ?? '');
        step(
          'biome include check',
          'gate',
          [
            [
              'biome',
              ['format', `--config-path=${cfgDir}`, '--no-errors-on-unmatched', '--reporter=json', file],
              nodeBins,
            ],
          ],
          { cwd: cfgDir },
        );
        step(
          'biome',
          'stdin',
          [['biome', ['format', `--config-path=${cfgDir}`, `--stdin-file-path=${file}`], nodeBins]],
          { cwd: cfgDir },
        );
      } else if (repo(findIn(dirs, cfgFiles.prettier) || hasPrettier(dirs)))
        // prettier prints an ignored (.prettierignore, cwd) file unchanged in stdin mode.
        step('prettier', 'stdin', [['prettier', ['--stdin-filepath', file], nodeBins]], { range: RANGE_ARGS.prettier });
      else if (repo(findIn(dirs, cfgFiles.dprint)))
        // A full path to --stdin applies the config's includes and excludes.
        step('dprint', 'stdin', [['dprint', ['fmt', '--stdin', file], nodeBins]]);
      else
        step('biome', 'stdin', [
          [
            'biome',
            ['format', ...DATA.biomeDefaults, `--line-ending=${crlf ? 'crlf' : 'lf'}`, `--stdin-file-path=${file}`],
            nodeBins,
          ],
        ]);
      break;
    }
    case 'py': {
      const pyproject = dirs
        .map(d => readIf(path.join(d, 'pyproject.toml')))
        .filter(Boolean)
        .join('\n');
      const ruffFmt = findIn(dirs, cfgFiles.ruff) || /^\[tool\.ruff\.format\]/m.test(pyproject);
      if (!ruffFmt && repo(/^\[tool\.black\]/m.test(pyproject)))
        // Older black prints nothing for a --force-exclude'd stdin path: that is an exclusion, not a failure.
        step('black', 'stdin', [['black', ['--quiet', '--force-exclude', '--stdin-filename', file, '-'], pyBins]], {
          range: RANGE_ARGS.black,
          emptyIsExcluded: true,
        });
      else {
        repo(ruffFmt || /^\[tool\.ruff[\].]/m.test(pyproject));
        step(
          'ruff format',
          'stdin',
          [['ruff', ['format', '--quiet', '--force-exclude', '--stdin-filename', file, '-'], pyBins]],
          { range: RANGE_ARGS.ruff },
        );
      }
      break;
    }
    case 'go':
      repo(null);
      step('gofmt', 'stdin', [
        ['gofumpt', []],
        ['gofmt', []],
      ]);
      break;
    case 'rs': {
      // stdin input formats only this file; out-of-line child modules are never read or written.
      const cfg = repo(findIn(dirs, cfgFiles.rustfmt));
      const cfgSetsEdition = !!cfg && /^\s*edition\s*=/m.test(readIf(cfg) ?? '');
      step('rustfmt', 'stdin', [
        [
          'rustfmt',
          [
            '--emit',
            'stdout',
            ...(cfgSetsEdition ? [] : ['--edition', cargoEdition(dirs)]),
            ...(cfg ? ['--config-path', cfg] : []),
          ],
        ],
      ]);
      break;
    }
    case 'sh': {
      const ec = repo(
        dirs.some(d =>
          /^\s*(indent_style|indent_size|shell_variant|binary_next_line|switch_case_indent|space_redirects|function_next_line)\s*=/m.test(
            readIf(path.join(d, '.editorconfig')) ?? '',
          ),
        ),
      );
      // Flags would override EditorConfig, so pass -i 2 only without it.
      step('shfmt', 'stdin', [['shfmt', [...(ec ? [] : ['-i', '2']), '--filename', file]]]);
      step('shellcheck', 'lint', [['shellcheck', ['-f', 'gcc', file]]]);
      break;
    }
    case 'md': {
      const cfg = repo(findIn(dirs, cfgFiles.markdownlint));
      step('markdownlint', 'copy', [
        ['markdownlint-cli2', ['--fix', '--no-globs', ...(cfg ? ['--config', cfg] : []), `:${COPY}`], nodeBins],
      ]);
      break;
    }
    case 'toml': {
      const cfg = repo(findIn(dirs, cfgFiles.taplo));
      if (cfg && taploExcluded(cfg, file)) {
        out.excluded = true;
        out.reason = `excluded by ${cfg}`;
        break;
      }
      step('taplo', 'stdin', [
        ['taplo', ['fmt', ...(cfg ? ['-c', cfg] : []), '--stdin-filepath', file, '-'], nodeBins],
      ]);
      break;
    }
  }
  if (!out.steps.some(isFormatStep)) return out;
  if (out.source === 'default') {
    if (!ctx.applyDefaults) out.reason = 'no repo formatter config and apply_defaults is off';
    else if (ctx.isTracked(file, root))
      out.reason = 'tracked file in a repo without its own formatter config; default style skipped';
    else if (ctx.isIgnored(file, root)) out.reason = 'gitignored file; default style skipped';
    else return out;
    out.steps = out.steps.filter(s => s.mode === 'lint');
    ctx.log(`${file}: ${out.reason}`);
  } else if (ctx.isTracked(file, root)) {
    const kept = out.steps.filter(s => s.mode === 'lint' || s.range);
    if (kept.some(isFormatStep)) out.rangeOnly = true;
    else {
      const names = out.steps.filter(isFormatStep).map(s => s.label);
      out.reason = `tracked file and ${names.join(', ')} has no range mode; whole-file formatting skipped`;
      ctx.log(`${file}: ${out.reason}`);
    }
    out.steps = kept;
  } else if (ctx.isIgnored(file, root)) {
    out.reason = 'gitignored file; repo formatter skipped';
    out.steps = out.steps.filter(s => s.mode === 'lint');
    ctx.log(`${file}: ${out.reason}`);
  }
  return out;
}

/** Parses biome's JSON reporter: true = file is included, false = ignored by config, null = unknown. */
export function biomeIncludes(output: string): boolean | null {
  for (const line of output.split(/\r?\n/)) {
    if (!line.startsWith('{')) continue;
    try {
      const sum = field(JSON.parse(line), 'summary');
      const changed = field(sum, 'changed');
      const unchanged = field(sum, 'unchanged');
      if (typeof changed === 'number' && typeof unchanged === 'number') return changed + unchanged > 0;
    } catch {
      // not the report line
    }
  }
  return null;
}

// ---- process execution ----
function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (IS_WIN) spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true, stdio: 'ignore' });
  else
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // group already exited
    }
}
const fail = (code: string, message: string): SpawnResult => ({
  status: null,
  stdout: '',
  stderr: '',
  error: Object.assign(new Error(message), { code }),
});

/** Resolves { status, stdout, stderr } or { error }. Kills the whole process tree on timeout. */
export function spawnTool(
  bin: string,
  args: string[],
  { cwd, input = '', timeoutMs = 10_000 }: { cwd?: string; input?: string; timeoutMs?: number } = {},
): Promise<SpawnResult> {
  let file = bin;
  let argv = args;
  let verbatim = false;
  if (IS_WIN && /\.(cmd|bat)$/i.test(bin)) {
    // .cmd/.bat cannot be spawned directly (CVE-2024-27980); cmd.exe expands " % ! even inside quotes.
    const all = [bin, ...args];
    if (all.some(a => /["%!\r\n]/.test(a)))
      return Promise.resolve(fail('EUNSAFE', 'argument contains characters unsafe for cmd.exe (" % ! or newline)'));
    const line = all.map(a => `"${a.replace(/(\\+)$/, '$1$1')}"`).join(' ');
    file = process.env.ComSpec || 'cmd.exe';
    argv = ['/d', '/v:off', '/s', '/c', `"${line}"`];
    verbatim = true;
  }
  return new Promise(resolve => {
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const finish = (r: SpawnResult) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve(r);
      }
    };
    let child: ChildProcess;
    try {
      child = spawn(file, argv, {
        cwd,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: !IS_WIN,
        windowsVerbatimArguments: verbatim,
      });
    } catch (e) {
      finish({ status: null, stdout: '', stderr: '', error: e instanceof Error ? e : new Error(String(e)) });
      return;
    }
    timer = setTimeout(() => {
      killTree(child.pid);
      for (const s of [child.stdin, child.stdout, child.stderr]) s?.destroy();
      finish(fail('ETIMEDOUT', `timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    child.on('error', e => finish({ status: null, stdout: '', stderr: '', error: e }));
    child.stdout?.on('data', (c: Buffer) => out.push(c));
    child.stderr?.on('data', (c: Buffer) => err.push(c));
    // EPIPE when the tool exits before reading stdin; its exit status reports the failure.
    child.stdin?.on('error', () => {});
    child.on('close', status =>
      finish({ status, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }),
    );
    child.stdin?.end(input);
  });
}

/** Runs a step's first runnable candidate; falls through to the next one when the OS refuses to start it. */
async function runStep(
  s: Step,
  args: (c: Cand) => string[],
  input: string,
  cwd: string,
  ctx: Context,
  remaining: () => number,
): Promise<SpawnResult | null> {
  for (const [i, c] of s.cands.entries()) {
    const timeoutMs = remaining();
    if (timeoutMs < 250) {
      ctx.log(`${s.label} skipped: time budget exhausted`);
      return null;
    }
    const r = await spawnTool(c.bin, [...c.pre, ...args(c)], { cwd, input, timeoutMs });
    const code = r.error?.code ?? '';
    if (r.error && ['EACCES', 'EPERM'].includes(code)) await markBlocked(ctx, c.bin);
    if (r.error && ['ENOENT', 'EACCES', 'EPERM', 'EUNSAFE'].includes(code) && i < s.cands.length - 1) continue;
    if (r.error) {
      ctx.log(`${s.label} failed: ${r.error.message}`);
      return null;
    }
    s.ran = c.bin;
    return r;
  }
  return null;
}

export const lockPath = (file: string, ctx: Pick<Context, 'lockDir'>): string =>
  path.join(
    ctx.lockDir,
    `ak-auto-format-${crypto
      .createHash('sha256')
      .update(norm(real(file)))
      .digest('hex')
      .slice(0, 32)}.lock`,
  );

async function acquireLock(file: string, ctx: Pick<Context, 'lockDir' | 'lockWaitMs' | 'log'>): Promise<string | null> {
  const lock = lockPath(file, ctx);
  const until = Date.now() + ctx.lockWaitMs;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx'));
      return lock;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') {
        ctx.log(`cannot create lock ${lock}: ${errMsg(e)}`);
        return null;
      }
    }
    const m = mtimeOf(lock);
    if (m >= 0 && Date.now() - m > LOCK_STALE_MS) {
      fs.rmSync(lock, { force: true });
      continue;
    }
    if (Date.now() >= until) {
      ctx.log(`${file} is locked by another format run; skipping`);
      return null;
    }
    await sleep(100);
  }
}

interface Snapshot {
  buf: Buffer;
  mtimeMs: number;
  size: number;
  mode: number;
  nlink: number;
}
const snapshot = (file: string): Snapshot | null => {
  try {
    const st = fs.statSync(file);
    return { buf: fs.readFileSync(file), mtimeMs: st.mtimeMs, size: st.size, mode: st.mode, nlink: st.nlink };
  } catch {
    return null; // vanished
  }
};

/**
 * Hard links: rename would detach this name from the shared inode, so write in place. The content
 * check and the write go through one handle, which narrows the window to the write itself.
 */
export function writeInPlace(file: string, expected: Buffer, data: string): boolean {
  const fd = fs.openSync(file, 'r+');
  try {
    const size = fs.fstatSync(fd).size;
    const cur = Buffer.alloc(size);
    let got = 0;
    while (got < size) {
      const n = fs.readSync(fd, cur, got, size - got, got);
      if (n === 0) break;
      got += n;
    }
    if (got !== size || !cur.equals(expected)) return false;
    const buf = Buffer.from(data, 'utf8');
    let written = 0;
    while (written < buf.length) {
      const n = fs.writeSync(fd, buf, written, buf.length - written, written);
      if (n === 0) throw new Error('write made no progress');
      written += n;
    }
    fs.ftruncateSync(fd, buf.length);
    return true;
  } finally {
    fs.closeSync(fd);
  }
}

const EXCLUDED = Symbol('excluded');
type StepOutput = string | null | typeof EXCLUDED;

/**
 * Formats `file` with compare-and-swap write-back. `file` is resolved once to its realpath so
 * symlinks stay links (the target is rewritten, not the link). `payload` is the PostToolUse hook
 * input; tracked files need it to find the edited range.
 */
export async function formatFile(linkOrFile: string, ctx: Context, payload?: HookPayload): Promise<FormatResult> {
  const file = real(linkOrFile);
  const deadline = Date.now() + ctx.budgetMs;
  const remaining = () => Math.min(ctx.timeoutMs, deadline - Date.now());
  const lock = await acquireLock(file, ctx);
  if (!lock) return { status: 'locked' };
  try {
    const before = snapshot(file);
    if (!before) return { status: 'gone' };
    const text = before.buf.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(before.buf)) {
      ctx.log(`${file} is not valid UTF-8; skipping`);
      return { status: 'skipped' };
    }
    const p = plan(file, ctx, { crlf: text.includes('\r\n') });
    if (p.excluded) {
      ctx.log(`${file}: ${p.reason}; not formatting`);
      return { status: 'excluded', plan: p };
    }
    let next = text;
    for (const s of p.steps.filter(x => x.mode === 'gate')) {
      const r = await runStep(s, c => c.args, '', s.cwd, ctx, remaining);
      const included = r ? biomeIncludes(`${r.stdout}\n${r.stderr}`) : null;
      if (included === false) {
        ctx.log(`${file} is excluded by the repo's biome config; not formatting`);
        return { status: 'excluded', plan: p };
      }
      if (included !== true) {
        ctx.log(`${s.label} could not tell whether ${file} is included; not formatting`);
        return { status: 'failed', plan: p };
      }
    }
    if (p.rangeOnly) {
      const er = editRanges(text, payload);
      let ranges = er.ranges ?? null;
      if (!ranges) ctx.log(`${file}: tracked file and ${er.reason}; not formatting`);
      else if (ranges.length > MAX_RANGES) {
        ctx.log(`${file}: tracked file with ${ranges.length} edited ranges (max ${MAX_RANGES}); not formatting`);
        ranges = null;
      }
      // One range per run, bottom-up, so the ranges above keep their offsets in `next`.
      const s = p.steps.find(isFormatStep);
      const rangeArgs = s?.range;
      if (s && rangeArgs)
        for (const r of (ranges ?? []).toReversed()) {
          const out = await formatStdin(s, file, next, ctx, remaining, rangeArgs(r));
          if (out === EXCLUDED) return { status: 'excluded', plan: p };
          if (out === null) break; // tool error or budget spent: keep the ranges already done
          if (keepsOutside(next, out, r)) next = out;
          else
            ctx.log(
              `${s.label} changed lines outside edited lines ${r.startLine}-${r.endLine} of ${file}; range skipped`,
            );
        }
    } else {
      for (const s of p.steps.filter(isFormatStep)) {
        const r =
          s.mode === 'copy'
            ? await formatCopy(s, file, next, ctx, remaining)
            : await formatStdin(s, file, next, ctx, remaining);
        if (r === null) return { status: 'failed', plan: p };
        if (r === EXCLUDED) return { status: 'excluded', plan: p };
        next = r;
      }
    }
    let status: FormatStatus = 'unchanged';
    if (next !== text) {
      const now = snapshot(file);
      if (!now || now.mtimeMs !== before.mtimeMs || now.size !== before.size || !now.buf.equals(before.buf)) {
        ctx.log(`${file} changed while formatting; not writing`);
        status = 'conflict';
      } else {
        try {
          if (before.nlink <= 1) {
            writeAtomic(file, next, before.mode);
            status = 'written';
          } else if (writeInPlace(file, before.buf, next)) status = 'written';
          else {
            ctx.log(`${file} changed while formatting; not writing`);
            status = 'conflict';
          }
        } catch (e) {
          ctx.log(`cannot write ${file}: ${errMsg(e)}`);
          status = 'failed';
        }
      }
    }
    for (const s of p.steps.filter(x => x.mode === 'lint')) {
      const r = await runStep(s, c => c.args, '', s.cwd, ctx, remaining);
      const msg = r && r.status !== 0 ? `${r.stdout}${r.stderr}`.trim() : '';
      if (msg) ctx.log(`${s.label} diagnostics for ${file}:\n${clip(msg)}`);
    }
    return { status, plan: p };
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

async function formatStdin(
  s: Step,
  file: string,
  input: string,
  ctx: Context,
  remaining: () => number,
  extra: string[] = [],
): Promise<StepOutput> {
  const r = await runStep(s, c => withRange(c.args, extra), input, s.cwd, ctx, remaining);
  if (!r) return null;
  if (r.status !== 0) {
    ctx.log(`${s.label} exited ${r.status} for ${file}${r.stderr.trim() ? `:\n${clip(r.stderr.trim())}` : ''}`);
    return null;
  }
  if (!r.stdout && input) {
    if (s.emptyIsExcluded) return input.trim() ? EXCLUDED : input; // blank-only input: leave as is
    ctx.log(`${s.label} produced no output for ${file} (ignored by its config?); not writing`);
    return null;
  }
  return r.stdout;
}

/** markdownlint-cli2 has no stdin fix mode: fix a private temp copy, then CAS the result back. */
async function formatCopy(
  s: Step,
  file: string,
  input: string,
  ctx: Context,
  remaining: () => number,
): Promise<StepOutput> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-auto-format-'));
  try {
    const copy = path.join(dir, path.basename(file));
    fs.writeFileSync(copy, input);
    const r = await runStep(s, c => c.args.map(a => a.replace(COPY, copy)), '', dir, ctx, remaining);
    if (!r) return null;
    if (r.status !== 0 && r.status !== 1) {
      ctx.log(`${s.label} exited ${r.status} for ${file}:\n${clip(`${r.stdout}${r.stderr}`.trim())}`);
      return null;
    }
    if (r.status === 1) ctx.log(`${s.label} diagnostics for ${file}:\n${clip(r.stderr.trim().replaceAll(copy, file))}`);
    return fs.readFileSync(copy, 'utf8');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Entry for one hook payload path: third-party check first (no config discovery or tool lookup there). */
export async function handleFile(abs: string, ctx: Context, payload?: HookPayload): Promise<FormatResult> {
  if (!isFile(abs)) return { status: 'missing' };
  if (isForkPath(abs, ctx.roots, ctx.skipDirs)) return { status: 'third-party' };
  if (fs.statSync(abs).size > MAX_BYTES) return { status: 'too-large' };
  return formatFile(abs, ctx, payload);
}

async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  let input: HookPayload | null;
  try {
    input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as HookPayload | null;
  } catch {
    return; // malformed input: nothing to do
  }
  if (typeof input !== 'object' || input === null) return;
  const file = input.tool_input?.file_path;
  if (typeof file !== 'string' || !file) return;
  const cwd = typeof input.cwd === 'string' ? input.cwd : process.cwd();
  await handleFile(path.resolve(cwd, file), makeContext(process.env), input);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch((e: unknown) => {
    process.stderr.write(`ak-auto-format: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
  });
  process.exit(0);
}
