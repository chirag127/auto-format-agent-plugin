import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as hook from '../hooks/scripts/format-hook.ts';
import {
  biomeIncludes,
  type Cmd,
  type Context,
  cargoEdition,
  configDirs,
  formatFile,
  gitTracked,
  type HookPayload,
  handleFile,
  isBlocked,
  isForkPath,
  isUnder,
  lockPath,
  makeContext,
  makeResolver,
  markBlocked,
  type Plan,
  plan,
  type Resolver,
  spawnTool,
} from '../hooks/scripts/format-hook.ts';

const IS_WIN = process.platform === 'win32';
const script = fileURLToPath(new URL('../hooks/scripts/format-hook.ts', import.meta.url));
const FAKE = fileURLToPath(new URL('./fixtures/fake-tool.ts', import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-auto-format-test-'));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
let n = 0;
const mkdir = (...p: string[]) => {
  const d = path.join(TMP, ...p);
  fs.mkdirSync(d, { recursive: true });
  return d;
};
const fresh = () => mkdir(`case${++n}`);
const HOME = mkdir('home');
const REPOS = mkdir('ws', 'repos');

function tmpRepo(files: Record<string, string> = {}) {
  const dir = fresh();
  fs.mkdirSync(path.join(dir, '.git'));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  return dir;
}

type TestCtx = Context & { logs: string[]; calls: string[] };
function ctxWith(resolveOrMode: Resolver | string | string[], over: Partial<Context> = {}): TestCtx {
  const logs: string[] = [];
  const calls: string[] = [];
  const inner: Resolver =
    typeof resolveOrMode === 'function'
      ? resolveOrMode
      : () => ({ bin: process.execPath, pre: [FAKE, ...([] as string[]).concat(resolveOrMode)] });
  const ctx = makeContext(
    { PATH: '' },
    {
      home: HOME,
      projectDir: path.dirname(REPOS),
      roots: [REPOS],
      blockCache: path.join(fresh(), 'block.json'),
      lockDir: fresh(),
      log: m => logs.push(m),
      isTracked: () => false,
      isIgnored: () => false,
      resolve: (name, local) => {
        calls.push(name);
        return inner(name, local);
      },
      ...over,
    },
  );
  return Object.assign(ctx, { logs, calls });
}
const fakeBin: Resolver = name => ({ bin: `/bin/${name}`, pre: [] });
const argsOf = (p: Plan) => p.steps.map(s => s.cands[0].args);
const labels = (p: Plan) => p.steps.map(s => s.label);
const read = (f: string) => fs.readFileSync(f, 'utf8');

test('dispatches by extension: formatting only, stdin/stdout, default style', () => {
  const dir = tmpRepo();
  const ctx = ctxWith(fakeBin);
  const f = (x: string) => path.join(dir, x);
  for (const ext of ['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'json', 'jsonc', 'css']) {
    const [a] = argsOf(plan(f(`a.${ext}`), ctx));
    assert.equal(a[0], 'format', ext);
    for (const flag of [
      '--indent-style=space',
      '--indent-width=2',
      '--line-ending=lf',
      `--stdin-file-path=${f(`a.${ext}`)}`,
    ])
      assert.ok(a.includes(flag), `${ext} ${flag}`);
  }
  assert.ok(argsOf(plan(f('a.ts'), ctx, { crlf: true }))[0].includes('--line-ending=crlf'));
  assert.deepEqual(labels(plan(f('a.py'), ctx)), ['ruff format'], 'no ruff check --fix');
  assert.deepEqual(argsOf(plan(f('a.py'), ctx))[0], [
    'format',
    '--quiet',
    '--force-exclude',
    '--stdin-filename',
    f('a.py'),
    '-',
  ]);
  assert.deepEqual(
    plan(f('a.go'), ctx).steps[0].cands.map(c => path.basename(c.bin)),
    ['gofumpt', 'gofmt'],
  );
  assert.deepEqual(argsOf(plan(f('a.go'), ctx))[0], []);
  assert.deepEqual(argsOf(plan(f('a.rs'), ctx))[0], ['--emit', 'stdout', '--edition', '2021'], 'stdin only');
  assert.deepEqual(
    plan(f('a.sh'), ctx).steps.map(s => [s.label, s.mode]),
    [
      ['shfmt', 'stdin'],
      ['shellcheck', 'lint'],
    ],
  );
  assert.deepEqual(argsOf(plan(f('a.sh'), ctx))[0], ['-i', '2', '--filename', f('a.sh')]);
  const md = plan(f('a.md'), ctx).steps[0];
  assert.equal(md.mode, 'copy');
  assert.ok(md.cands[0].args.includes('--no-globs'));
  assert.deepEqual(argsOf(plan(f('a.toml'), ctx))[0], ['fmt', '--stdin-filepath', f('a.toml'), '-']);
  assert.equal(plan(f('a.txt'), ctx).steps.length, 0);
  assert.equal(plan(path.join(dir, 'node_modules', 'x', 'a.ts'), ctx).steps.length, 0);
  const all = ['a.ts', 'a.json', 'a.py', 'a.go', 'a.rs', 'a.sh', 'a.toml'].flatMap(x => argsOf(plan(f(x), ctx))).flat();
  for (const bad of ['check', '--fix', '--write', '--unsafe', '-w']) assert.ok(!all.includes(bad), bad);
});

test('repo config takes precedence over defaults', () => {
  const ctx = ctxWith(fakeBin);
  const cases: [Record<string, string>, string, string | string[]][] = [
    [{ '.prettierrc.json': '{}' }, 'a.ts', 'prettier'],
    [{ 'package.json': '{"prettier":{}}' }, 'a.js', 'prettier'],
    [{ 'package.json': '{"devDependencies":{"prettier":"^3"}}' }, 'a.js', 'prettier'],
    [{ 'dprint.json': '{}' }, 'a.ts', 'dprint'],
    [{ 'biome.jsonc': '{}', '.prettierrc': '{}' }, 'a.ts', ['biome include check', 'biome']],
    [{ 'pyproject.toml': '[tool.black]\nline-length = 100\n' }, 'a.py', 'black'],
    [{ 'pyproject.toml': '[tool.black]\n[tool.ruff.format]\n' }, 'a.py', 'ruff format'],
    [{ 'pyproject.toml': '[tool.ruff.lint]\nselect = ["E"]\n' }, 'a.py', 'ruff format'],
  ];
  for (const [files, name, label] of cases) {
    const p = plan(path.join(tmpRepo(files), name), ctx);
    assert.deepEqual(labels(p), ([] as string[]).concat(label), JSON.stringify(files));
    assert.equal(p.source, 'repo', JSON.stringify(files));
  }
  const biome = plan(path.join(tmpRepo({ 'biome.json': '{}' }), 'a.ts'), ctx).steps[1].cands[0].args;
  assert.ok(!biome.includes('--indent-width=2'), 'repo biome config: no default style flags');
  assert.ok(biome.some(a => a.startsWith('--config-path=')));
  assert.equal(plan(path.join(tmpRepo({ 'package.json': '{not json' }), 'a.ts'), ctx).source, 'default');
  const ec = tmpRepo({ '.editorconfig': '[*.sh]\nindent_style = tab\n' });
  assert.deepEqual(
    argsOf(plan(path.join(ec, 'a.sh'), ctx))[0],
    ['--filename', path.join(ec, 'a.sh')],
    'EditorConfig wins',
  );
});

test('rust edition: workspace inheritance and rustfmt.toml edition', () => {
  const ctx = ctxWith(fakeBin);
  const ws = tmpRepo({
    'Cargo.toml': '[workspace]\nmembers = ["crate"]\n[workspace.package]\nedition = "2024"\n',
    'crate/Cargo.toml': '[package]\nname = "c"\nedition.workspace = true\n',
  });
  assert.equal(cargoEdition([path.join(ws, 'crate', 'src'), path.join(ws, 'crate'), ws]), '2024');
  assert.deepEqual(argsOf(plan(path.join(ws, 'crate', 'src', 'lib.rs'), ctx))[0], [
    '--emit',
    'stdout',
    '--edition',
    '2024',
  ]);
  const own = tmpRepo({
    'Cargo.toml': '[package]\nedition = "2018"\n[dependencies]\nx = { version = "1", edition = "2021" }\n',
  });
  assert.equal(cargoEdition([own]), '2018');
  const cfg = tmpRepo({ 'rustfmt.toml': 'edition = "2018"\nmax_width = 80\n' });
  assert.deepEqual(argsOf(plan(path.join(cfg, 'a.rs'), ctx))[0], [
    '--emit',
    'stdout',
    '--config-path',
    path.join(cfg, 'rustfmt.toml'),
  ]);
});

test('config discovery stops at git root, else home / project dir', () => {
  const outer = fresh();
  fs.writeFileSync(path.join(outer, 'biome.json'), '{}');
  const repo = path.join(outer, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const ctx = ctxWith(fakeBin);
  assert.equal(plan(path.join(repo, 'src', 'a.ts'), ctx).source, 'default', 'config above git root ignored');
  assert.deepEqual(configDirs(path.join(repo, 'src', 'a.ts'), repo, []), [path.join(repo, 'src'), repo]);
  const home = fresh();
  assert.deepEqual(configDirs(path.join(home, 'a', 'b', 'x.ts'), null, [home]), [
    path.join(home, 'a', 'b'),
    path.join(home, 'a'),
    home,
  ]);
  assert.deepEqual(configDirs(path.join(home, 'x.ts'), null, [path.join(TMP, 'elsewhere')]), [home], 'own dir only');
});

test('third-party detection: skip-dir segment under roots, by realpath, any case', () => {
  const mk = (...p: string[]) => {
    const f = path.join(REPOS, ...p);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, 'x');
    return f;
  };
  assert.ok(isForkPath(mk('fork', 'up', 'a.ts'), [REPOS]));
  assert.ok(isForkPath(mk('own', 'public', 'scripts', 'fork', 'x', 'a.ts'), [REPOS]), 'nested fork dir');
  assert.ok(isForkPath(mk('own', 'Fork', 'a.ts'), [REPOS]));
  assert.ok(!isForkPath(mk('own', 'forklift', 'a.ts'), [REPOS]));
  assert.ok(!isForkPath(mk('own', 'fork.ts'), [REPOS]), 'a file named fork is not a fork dir');
  assert.ok(!isForkPath(path.join(TMP, 'fork', 'a.ts'), [REPOS]), 'fork segment outside roots');
  assert.ok(isForkPath(path.join(TMP, 'fork', 'a.ts'), []), 'no roots: any segment counts');
  assert.ok(isForkPath(mk('own', 'app', 'external', 'lib', 'a.ts'), [REPOS]), 'external dir');
  assert.ok(isForkPath(mk('own', 'External', 'a.ts'), [REPOS]), 'external, any case');
  assert.ok(!isForkPath(mk('own', 'externals', 'a.ts'), [REPOS]), 'externals is not external');
  assert.ok(isForkPath(mk('own', 'vendor2', 'a.ts'), [REPOS], ['vendor2']), 'custom skip dirs');
  assert.ok(!isForkPath(mk('fork', 'b.ts'), [REPOS], []), 'empty skip list disables the check');
  const link = path.join(fresh(), 'link');
  fs.symlinkSync(path.join(REPOS, 'fork', 'up'), link, 'junction');
  assert.ok(isForkPath(path.join(link, 'a.ts'), [REPOS]), 'junction into fork');
  const reposLink = path.join(fresh(), 'repos-link');
  fs.symlinkSync(REPOS, reposLink, 'junction');
  assert.ok(isForkPath(path.join(REPOS, 'fork', 'up', 'a.ts'), [reposLink]), 'junctioned root');
  if (IS_WIN) assert.ok(isUnder(path.join(REPOS, 'x').toUpperCase(), REPOS));
});

test('third-party files stay byte-identical and spawn no tool, even with repo configs', async () => {
  const repo = path.join(REPOS, 'fork', 'configured');
  const files: Record<string, string> = {
    '.git/HEAD': '',
    'biome.json': '{}',
    '.prettierrc': '{}',
    'pyproject.toml': '[tool.ruff.format]\n',
    'rustfmt.toml': '',
    '.markdownlint.json': '{}',
  };
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), body);
  }
  const ctx = ctxWith('upper');
  for (const name of ['a.ts', 'a.py', 'a.rs', 'a.sh', 'a.md', 'a.go']) {
    const f = path.join(repo, name);
    fs.writeFileSync(f, 'const   x=1\n');
    assert.equal((await handleFile(f, ctx)).status, 'third-party', name);
    assert.equal(read(f), 'const   x=1\n', name);
  }
  assert.deepEqual(ctx.calls, [], 'no resolver or tool lookups in third-party dirs');
  const link = path.join(fresh(), 'j');
  fs.symlinkSync(repo, link, 'junction');
  assert.equal((await handleFile(path.join(link, 'a.ts'), ctx)).status, 'third-party');
  assert.deepEqual(ctx.calls, []);
});

for (const segment of ['node_modules', '.git', ...(IS_WIN ? ['NODE_MODULES', '.GIT'] : [])]) {
  test(`vendored ${segment} files stay byte-identical without formatter lookup`, async () => {
    const dir = fresh();
    const file = path.join(dir, segment, 'a.ts');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, 'const   x=1\n');
    const ctx = ctxWith('upper');
    const result = await handleFile(file, ctx);
    assert.equal(result.plan?.reason, 'vendored path');
    assert.equal(read(file), 'const   x=1\n');
    assert.deepEqual(ctx.calls, [], 'vendored files never resolve or invoke a formatter');
  });
}

test('formatFile: writes atomically, skips unchanged output', async () => {
  const dir = tmpRepo();
  const f = path.join(dir, 'a.py');
  fs.writeFileSync(f, 'x = 1\n');
  assert.equal((await formatFile(f, ctxWith('upper'))).status, 'written');
  assert.equal(read(f), 'X = 1\n');
  const m = fs.statSync(f).mtimeMs;
  assert.equal((await formatFile(f, ctxWith('same'))).status, 'unchanged');
  assert.equal(fs.statSync(f).mtimeMs, m, 'no write when output equals input');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['.git', 'a.py'], 'no temp files left');
});

test('formatFile: file changed during format -> no write (compare-and-swap)', async () => {
  const f = path.join(tmpRepo(), 'a.py');
  fs.writeFileSync(f, 'x = 1\n');
  const ctx = ctxWith(['touch', f]);
  assert.equal((await formatFile(f, ctx)).status, 'conflict');
  assert.equal(read(f), 'x = 1\n// concurrent edit\n', 'concurrent edit kept, formatter output dropped');
  assert.match(ctx.logs.join('\n'), /changed while formatting/);
});

test('formatFile: per-file lock serializes runs; stale locks are reclaimed', async () => {
  const f = path.join(tmpRepo(), 'a.py');
  fs.writeFileSync(f, 'x = 1\n');
  const lockDir = fresh();
  const [a, b] = await Promise.all([
    formatFile(f, ctxWith(['sleep', '600'], { lockDir, lockWaitMs: 100 })),
    new Promise(r => setTimeout(r, 150)).then(() =>
      formatFile(f, ctxWith(['sleep', '0'], { lockDir, lockWaitMs: 100 })),
    ),
  ]);
  assert.deepEqual([a.status, b.status], ['written', 'locked']);
  const ctx = ctxWith('upper', { lockDir });
  const lock = lockPath(f, ctx);
  fs.writeFileSync(lock, '');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  fs.writeFileSync(f, 'y = 2\n');
  assert.equal((await formatFile(f, ctx)).status, 'written');
  assert.ok(!fs.existsSync(lock), 'lock released');
});

test('markdown: fixes a temp copy; sibling files untouched', async () => {
  const dir = tmpRepo({ 'other.md': '*  keep me\n' });
  const f = path.join(dir, 'a.md');
  fs.writeFileSync(f, '# t\n');
  assert.equal((await formatFile(f, ctxWith('mdfix'))).status, 'written');
  assert.equal(read(f), '# T\n');
  assert.equal(read(path.join(dir, 'other.md')), '*  keep me\n');
});

test('resolver: Go bins off PATH, blocked cache with TTL and logging', async () => {
  const home = fresh();
  const gopath = fresh();
  const exe = IS_WIN ? '.exe' : '';
  fs.mkdirSync(path.join(home, 'go', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(gopath, 'bin'));
  fs.writeFileSync(path.join(home, 'go', 'bin', `shfmt${exe}`), '');
  fs.writeFileSync(path.join(gopath, 'bin', `gofumpt${exe}`), '');
  const logs: string[] = [];
  const base = { env: { PATH: '' }, home, blockCache: path.join(fresh(), 'b.json'), log: (m: string) => logs.push(m) };
  const r = makeResolver(base);
  assert.equal(r('shfmt')?.bin, path.join(home, 'go', 'bin', `shfmt${exe}`));
  assert.equal(r('gofumpt'), null, 'GOPATH unset: custom GOPATH not searched');
  assert.equal(
    makeResolver({ ...base, env: { PATH: '', GOPATH: gopath } })('gofumpt')?.bin,
    path.join(gopath, 'bin', `gofumpt${exe}`),
  );
  assert.equal(r('nonexistent-tool'), null);

  const shfmt = path.join(home, 'go', 'bin', `shfmt${exe}`);
  await markBlocked(base, shfmt);
  assert.ok(isBlocked(base, shfmt));
  assert.deepEqual(fs.readdirSync(path.dirname(base.blockCache)), ['b.json'], 'atomic write leaves no temp file');
  assert.equal(makeResolver({ ...base, blocked: undefined })('shfmt'), null);
  assert.match(logs.join('\n'), /refused to run/);
  fs.writeFileSync(
    base.blockCache,
    JSON.stringify({ [shfmt]: { mtimeMs: fs.statSync(shfmt).mtimeMs, at: Date.now() - 2 * 86_400_000 } }),
  );
  assert.equal(makeResolver({ ...base, blocked: undefined })('shfmt')?.bin, shfmt, 'expired entry ignored');

  if (IS_WIN) {
    const npm = fresh();
    fs.mkdirSync(path.join(npm, 'node_modules', 'tool'), { recursive: true });
    fs.writeFileSync(path.join(npm, 'node_modules', 'tool', 'cli.js'), '');
    fs.writeFileSync(path.join(npm, 'tool.cmd'), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\tool\\cli.js" %*\r\n');
    const c: Cmd | null = makeResolver({ ...base, env: { PATH: npm } })('tool');
    assert.deepEqual(c, { bin: process.execPath, pre: [path.join(npm, 'node_modules', 'tool', 'cli.js')] }, 'npm shim');
  }
});

test('resolver: preloaded contexts preserve both blocked entries and prune expired entries', async () => {
  const dir = fresh();
  const blockCache = path.join(dir, 'blocked.json');
  const first = path.join(dir, 'first.exe');
  const second = path.join(dir, 'second.exe');
  fs.writeFileSync(first, 'first');
  fs.writeFileSync(second, 'second');
  fs.writeFileSync(blockCache, JSON.stringify({ expired: { mtimeMs: 0, at: Date.now() - 2 * 86_400_000 } }));
  const a = ctxWith(fakeBin, { blockCache });
  const b = ctxWith(fakeBin, { blockCache });
  assert.equal(isBlocked(a, first), false);
  assert.equal(isBlocked(b, second), false);

  await Promise.all([markBlocked(a, first), markBlocked(b, second)]);

  const saved = JSON.parse(read(blockCache));
  assert.deepEqual(Object.keys(saved).sort(), [first, second].sort());
  for (const file of [first, second]) {
    assert.deepEqual(Object.keys(saved[file]).sort(), ['at', 'mtimeMs']);
    assert.equal(saved[file].mtimeMs, fs.statSync(file).mtimeMs);
    assert.equal(typeof saved[file].at, 'number');
    assert.equal(isBlocked(ctxWith(fakeBin, { blockCache }), file), true);
  }
  assert.deepEqual(fs.readdirSync(dir).sort(), ['blocked.json', 'first.exe', 'second.exe']);
});

test('resolver: a held cache lock defers the write and preserves the latest disk entry', async () => {
  const dir = fresh();
  const blockCache = path.join(dir, 'blocked.json');
  const first = path.join(dir, 'first.exe');
  const second = path.join(dir, 'second.exe');
  fs.writeFileSync(first, 'first');
  fs.writeFileSync(second, 'second');
  const ctx = ctxWith(fakeBin, { blockCache });
  assert.equal(isBlocked(ctx, second), false);
  const lock = lockPath(blockCache, { lockDir: dir });
  fs.closeSync(fs.openSync(lock, 'wx'));
  const latest = JSON.stringify({ [first]: { mtimeMs: fs.statSync(first).mtimeMs, at: Date.now() } });
  fs.writeFileSync(blockCache, latest);
  let pending: Promise<void>;
  try {
    pending = markBlocked(ctx, second);
    assert.equal(read(blockCache), latest, 'a held cache lock prevents a write');
  } finally {
    fs.rmSync(lock, { force: true });
  }
  await pending;
  assert.deepEqual(Object.keys(JSON.parse(read(blockCache))).sort(), [first, second].sort());
  assert.equal(fs.existsSync(lock), false, 'cache lock is released after writing');
});

test('resolver: cache lock failure keeps the disk cache and blocks the tool in memory', async t => {
  const dir = fresh();
  const blockCache = path.join(dir, 'blocked.json');
  const first = path.join(dir, 'first.exe');
  const second = path.join(dir, 'second.exe');
  fs.writeFileSync(first, 'first');
  fs.writeFileSync(second, 'second');
  const latest = JSON.stringify({ [first]: { mtimeMs: fs.statSync(first).mtimeMs, at: Date.now() } });
  fs.writeFileSync(blockCache, latest);
  const ctx = ctxWith(fakeBin, { blockCache });
  const lock = lockPath(blockCache, { lockDir: dir });
  const openSync = fs.openSync;
  t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
    if (args[0] === lock) throw Object.assign(new Error('cache lock denied'), { code: 'EACCES' });
    return openSync(...args);
  });

  await markBlocked(ctx, second);

  assert.equal(read(blockCache), latest, 'lock failure must not overwrite existing entries');
  assert.equal(isBlocked(ctx, second), true, 'this context remembers the blocked tool');
  assert.match(ctx.logs.join('\n'), /cannot create lock .*cache lock denied/);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['blocked.json', 'first.exe', 'second.exe']);
});

test('resolver: cache write failure preserves disk entries and releases the cache lock', async t => {
  const dir = fresh();
  const blockCache = path.join(dir, 'blocked.json');
  const first = path.join(dir, 'first.exe');
  const second = path.join(dir, 'second.exe');
  fs.writeFileSync(first, 'first');
  fs.writeFileSync(second, 'second');
  const latest = JSON.stringify({ [first]: { mtimeMs: fs.statSync(first).mtimeMs, at: Date.now() } });
  fs.writeFileSync(blockCache, latest);
  const ctx = ctxWith(fakeBin, { blockCache });
  const lock = lockPath(blockCache, { lockDir: dir });
  const renameSync = fs.renameSync;
  t.mock.method(fs, 'renameSync', (...args: Parameters<typeof fs.renameSync>) => {
    if (args[1] === blockCache) throw Object.assign(new Error('cache write denied'), { code: 'EACCES' });
    return renameSync(...args);
  });

  await markBlocked(ctx, second);

  assert.equal(read(blockCache), latest, 'failed atomic writes preserve the disk cache');
  assert.equal(isBlocked(ctx, second), true, 'this context remembers the blocked tool');
  assert.match(ctx.logs.join('\n'), /cannot write .*cache write denied/);
  assert.equal(fs.existsSync(lock), false, 'failed writes release the cache lock');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['blocked.json', 'first.exe', 'second.exe']);
});

test('spawnTool: cmd shim quoting, EUNSAFE, timeout kills the process tree', {
  skip: !IS_WIN && 'Windows-specific cmd.exe handling',
}, async () => {
  const dir = mkdir(`sp ace&amp^x${n++}`);
  fs.writeFileSync(path.join(dir, 'echo.mjs'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
  const shim = path.join(dir, 'shim.cmd');
  fs.writeFileSync(shim, `@"${process.execPath}" "%~dp0echo.mjs" %*\r\n`);
  const args = ['plain', 'with space', 'a&b', 'c^d', 'C:\\dir with space\\x&y^z.md', 'trail\\'];
  const r = await spawnTool(shim, args, { cwd: dir });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), args);
  for (const bad of ['a!b', '50%', 'q"q', 'x\ny'])
    assert.equal((await spawnTool(shim, [bad], { cwd: dir })).error?.code, 'EUNSAFE', bad);
  assert.equal((await spawnTool(path.join(dir, 'a!.cmd'), [], { cwd: dir })).error?.code, 'EUNSAFE', '! in path');

  const pidFile = path.join(fresh(), 'pid');
  const t = await spawnTool(process.execPath, [FAKE, 'tree', pidFile], { cwd: TMP, timeoutMs: 3000 });
  assert.equal(t.error?.code, 'ETIMEDOUT');
  const pid = Number(read(pidFile));
  await new Promise(res => setTimeout(res, 500));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'grandchild killed');
});

const cliEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  ...process.env,
  PATH: '',
  Path: '',
  GOPATH: '',
  USERPROFILE: HOME,
  HOME,
  LOCALAPPDATA: HOME,
  AK_AUTO_FORMAT_BLOCK_CACHE: path.join(fresh(), 'b.json'),
  AK_AUTO_FORMAT_LOCK_DIR: fresh(),
  ...extra,
});
const runCli = (input: string, env: NodeJS.ProcessEnv) =>
  spawnSync(process.execPath, [script], { input, encoding: 'utf8', env, timeout: 30_000 });

test('missing tools are skipped; CLI exits 0 quietly on any input', () => {
  const dir = tmpRepo({ '.prettierrc': '{}' });
  const ctx = ctxWith(() => null);
  for (const x of ['a.ts', 'a.py', 'a.go', 'a.sh', 'a.md'])
    assert.equal(plan(path.join(dir, x), ctx).steps.length, 0, x);
  const file = path.join(dir, 'a.ts');
  fs.writeFileSync(file, 'const   x=1');
  const env = cliEnv();
  const r = runCli(JSON.stringify({ tool_name: 'Write', tool_input: { file_path: file } }), env);
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
  assert.equal(read(file), 'const   x=1', 'prettier unavailable: file untouched');
  for (const input of [
    '',
    'not json',
    '{}',
    'null',
    '42',
    '{"tool_input":{}}',
    '{"tool_input":{"file_path":42}}',
    JSON.stringify({ tool_input: { file_path: path.join(TMP, 'does-not-exist.ts') } }),
  ]) {
    const c = runCli(input, env);
    assert.equal(c.status, 0, input);
    assert.equal(c.stderr, '', input);
  }
});

test('CLI resolves a relative file_path against cwd and skips skip_dirs from plugin options', () => {
  const dir = tmpRepo();
  fs.mkdirSync(path.join(dir, 'vendor9'));
  const file = path.join(dir, 'vendor9', 'a.ts');
  fs.writeFileSync(file, 'const   x=1');
  const r = runCli(
    JSON.stringify({ tool_name: 'Write', cwd: dir, tool_input: { file_path: 'vendor9/a.ts' } }),
    cliEnv({ CLAUDE_PLUGIN_OPTION_SKIP_DIRS: 'vendor9' }),
  );
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '', 'third-party: no tool lookup, no note');
  assert.equal(read(file), 'const   x=1');
});

test('plugin options: skip_dirs, roots and apply_defaults reach the context', async () => {
  const base = { PATH: '' };
  const def = makeContext(base);
  assert.deepEqual(def.skipDirs, ['fork', 'external']);
  assert.deepEqual(def.roots, []);
  assert.equal(def.applyDefaults, true);
  const custom = makeContext({
    ...base,
    CLAUDE_PLUGIN_OPTION_SKIP_DIRS: ' third_party , vendor ',
    CLAUDE_PLUGIN_OPTION_ROOTS: ['a', 'b'].join(path.delimiter),
    CLAUDE_PLUGIN_OPTION_APPLY_DEFAULTS: 'false',
  });
  assert.deepEqual(custom.skipDirs, ['third_party', 'vendor']);
  assert.deepEqual(custom.roots, ['a', 'b']);
  assert.equal(custom.applyDefaults, false);
  assert.deepEqual(makeContext({ ...base, CLAUDE_PLUGIN_OPTION_SKIP_DIRS: '' }).skipDirs, [], 'empty disables');
  const data = fresh();
  assert.equal(
    makeContext({ ...base, CLAUDE_PLUGIN_DATA: data }).blockCache,
    path.join(data, 'ak-auto-format-blocked.json'),
  );

  const f = path.join(tmpRepo(), 'a.py');
  fs.writeFileSync(f, 'x = 1\n');
  const ctx = ctxWith('upper', { applyDefaults: false });
  assert.equal((await formatFile(f, ctx)).status, 'unchanged', 'apply_defaults off: no default style');
  assert.match(ctx.logs.join('\n'), /apply_defaults is off/);
  const g = path.join(tmpRepo({ 'pyproject.toml': '[tool.ruff]\n' }), 'a.py');
  fs.writeFileSync(g, 'x = 1\n');
  assert.equal(
    (await formatFile(g, ctxWith('upper', { applyDefaults: false }))).status,
    'written',
    'repo config still applies',
  );
});

// Real-tool checks (skipped when the tool is not installed).
const realCtx = (over: Partial<Context> = {}) =>
  makeContext(process.env, {
    lockDir: fresh(),
    blockCache: path.join(fresh(), 'b.json'),
    roots: [REPOS],
    log: () => {},
    isTracked: () => false,
    isIgnored: () => false,
    ...over,
  });
const has = (name: string) =>
  !!makeResolver({ env: process.env, home: os.homedir(), blockCache: path.join(TMP, 'none.json'), log: () => {} })(
    name,
  );

test('real biome/ruff: formatting keeps unused imports', {
  skip: !(has('biome') && has('ruff')) && 'biome/ruff not installed',
}, async () => {
  const dir = tmpRepo();
  const ts = path.join(dir, 'a.ts');
  fs.writeFileSync(ts, 'import fs from \'node:fs\'\nimport { unused } from "./x"\nconst   x = {a:1}\n');
  const py = path.join(dir, 'a.py');
  fs.writeFileSync(py, 'import os\nimport sys\nx=[1,2 ,3]\n');
  assert.equal((await formatFile(ts, realCtx())).status, 'written');
  assert.equal((await formatFile(py, realCtx())).status, 'written');
  assert.equal(read(ts), "import fs from 'node:fs';\nimport { unused } from './x';\nconst x = { a: 1 };\n");
  assert.equal(read(py), 'import os\nimport sys\n\nx = [1, 2, 3]\n');
});

test('real rustfmt/markdownlint: only the edited file changes', {
  skip: !(has('rustfmt') && has('markdownlint-cli2')) && 'rustfmt/markdownlint-cli2 not installed',
}, async () => {
  const dir = tmpRepo({ 'src/child.rs': 'fn   ugly( ){}\n', 'other.md': '# T\n\n*  a\n' });
  const main = path.join(dir, 'src', 'main.rs');
  fs.writeFileSync(main, 'mod child;\nfn main(){let x=1;}\n');
  assert.equal((await formatFile(main, realCtx())).status, 'written');
  assert.equal(read(main), 'mod child;\nfn main() {\n    let x = 1;\n}\n');
  assert.equal(read(path.join(dir, 'src', 'child.rs')), 'fn   ugly( ){}\n', 'child module untouched');
  const md = path.join(dir, 'a.md');
  fs.writeFileSync(md, '# T\n\n*  a\n');
  assert.equal((await formatFile(md, realCtx())).status, 'written');
  assert.equal(read(md), '# T\n\n* a\n');
  assert.equal(read(path.join(dir, 'other.md')), '# T\n\n*  a\n', 'sibling untouched');
});

const git = (cwd: string, ...a: string[]) =>
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...a], {
    cwd,
    encoding: 'utf8',
  });
const hasGit = git(TMP, '--version').status === 0;

test('N1: tracked files in repos without formatter config skip the default style', {
  skip: !hasGit && 'git not installed',
}, async () => {
  const dir = fresh();
  git(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, 'tracked.py'), 'x = 1\n');
  git(dir, 'add', 'tracked.py');
  git(dir, 'commit', '-qm', 'init');
  fs.writeFileSync(path.join(dir, 'new.py'), 'y = 2\n');
  assert.equal(gitTracked(path.join(dir, 'tracked.py'), dir), true);
  assert.equal(gitTracked(path.join(dir, 'new.py'), dir), false);
  assert.equal(gitTracked(path.join(dir, 'x.py'), null), false, 'no git root: untracked');

  const ctx = ctxWith('upper', { isTracked: undefined });
  assert.equal((await formatFile(path.join(dir, 'tracked.py'), ctx)).status, 'unchanged');
  assert.equal(read(path.join(dir, 'tracked.py')), 'x = 1\n', 'tracked: default style skipped');
  assert.match(ctx.logs.join('\n'), /tracked file .* default style skipped/);
  assert.equal((await formatFile(path.join(dir, 'new.py'), ctx)).status, 'written');
  assert.equal(read(path.join(dir, 'new.py')), 'Y = 2\n', 'untracked: default style applied');

  fs.writeFileSync(path.join(dir, 'pyproject.toml'), '[tool.ruff]\nline-length = 100\n');
  assert.equal(
    (await formatFile(path.join(dir, 'tracked.py'), ctx)).status,
    'unchanged',
    'no edit info: never whole-file',
  );
  const e: HookPayload = { tool_name: 'Edit', tool_input: { old_string: 'x = 0', new_string: 'x = 1' } };
  assert.equal((await formatFile(path.join(dir, 'tracked.py'), ctx, e)).status, 'written', 'edited range formatted');
  const sh = plan(path.join(dir, 'tracked.sh'), ctxWith(fakeBin, { isTracked: () => true }));
  assert.deepEqual(
    sh.steps.map(x => x.mode),
    ['lint'],
    'read-only lint kept for tracked files',
  );
});

test('N2: symlinked file formats the target and keeps the link', async t => {
  const dir = tmpRepo();
  const target = path.join(dir, 'real.py');
  const link = path.join(dir, 'link.py');
  fs.writeFileSync(target, 'x = 1\n');
  try {
    fs.symlinkSync(target, link, 'file');
  } catch (e) {
    t.skip(`symlink creation not permitted (${(e as NodeJS.ErrnoException).code}); file symlink case UNTESTED`);
    return;
  }
  assert.equal((await formatFile(link, ctxWith('upper'))).status, 'written');
  assert.ok(fs.lstatSync(link).isSymbolicLink(), 'link still a symlink');
  assert.equal(read(target), 'X = 1\n');
});

test('N2: hard-linked file updates every name', async () => {
  const dir = tmpRepo();
  const a = path.join(dir, 'a.py');
  const b = path.join(dir, 'b.py');
  fs.writeFileSync(a, 'x = 1\n');
  fs.linkSync(a, b);
  assert.equal((await formatFile(a, ctxWith('upper'))).status, 'written');
  assert.equal(read(b), 'X = 1\n', 'hard link not detached');
  assert.equal(fs.statSync(a).nlink, 2);
});

test('N7: ruff/black get --force-exclude; biome include gate parses the dry run', () => {
  const ctx = ctxWith(fakeBin);
  assert.ok(argsOf(plan(path.join(tmpRepo(), 'a.py'), ctx))[0].includes('--force-exclude'));
  assert.ok(
    argsOf(plan(path.join(tmpRepo({ 'pyproject.toml': '[tool.black]\n' }), 'a.py'), ctx))[0].includes(
      '--force-exclude',
    ),
  );
  const p = plan(path.join(tmpRepo({ 'biome.json': '{}' }), 'a.ts'), ctx);
  assert.deepEqual(
    p.steps.map(x => x.mode),
    ['gate', 'stdin'],
  );
  const sum = (o: Record<string, number>) =>
    `warning line\n${JSON.stringify({ summary: { changed: 0, unchanged: 0, ...o } })}\n`;
  assert.equal(biomeIncludes(sum({})), false);
  assert.equal(biomeIncludes(sum({ unchanged: 1 })), true);
  assert.equal(biomeIncludes('garbage'), null);
});

test('N7: real ruff/biome leave repo-excluded paths untouched', {
  skip: !(has('ruff') && has('biome')) && 'ruff/biome not installed',
}, async () => {
  const dir = tmpRepo({
    'pyproject.toml': '[tool.ruff]\nextend-exclude = ["gen"]\n',
    'biome.json': '{"files":{"includes":["**","!gen/**"]}}',
    'gen/a.py': 'x=1\n',
    'gen/a.ts': 'const   x=1\n',
    'src/a.py': 'x=1\n',
    'src/a.ts': 'const   x=1\n',
  });
  for (const f of ['gen/a.py', 'gen/a.ts']) {
    const r = await formatFile(path.join(dir, f), realCtx());
    assert.ok(['unchanged', 'excluded'].includes(r.status), `${f}: ${r.status}`);
  }
  assert.equal(read(path.join(dir, 'gen', 'a.py')), 'x=1\n');
  assert.equal(read(path.join(dir, 'gen', 'a.ts')), 'const   x=1\n');
  assert.equal((await formatFile(path.join(dir, 'src', 'a.py'), realCtx())).status, 'written');
  assert.equal((await formatFile(path.join(dir, 'src', 'a.ts'), realCtx())).status, 'written');
  assert.equal(read(path.join(dir, 'src', 'a.ts')), 'const x = 1;\n');
});

// ---- tracked files are only range-formatted, never whole-file ----
const edit = (new_string: string, extra: Record<string, unknown> = {}): HookPayload => ({
  tool_name: 'Edit',
  tool_input: { old_string: 'old', new_string, ...extra },
});
const argRuns = (log: string): string[][] =>
  read(log)
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(l => JSON.parse(l) as string[]);

test('R1: tracked file + Edit: ruff formats only the edited lines (--range)', async () => {
  const f = path.join(tmpRepo({ 'pyproject.toml': '[tool.ruff]\n' }), 'a.py');
  fs.writeFileSync(f, 'a\nb\nc\nd\n');
  assert.equal((await formatFile(f, ctxWith('range', { isTracked: () => true }), edit('c'))).status, 'written');
  assert.equal(read(f), 'a\nb\nC\nd\n', 'untouched lines keep their layout');
});

test('R2: MultiEdit unions edits bottom-up; structuredPatch preferred, stale patch falls back', async () => {
  const f = path.join(tmpRepo({ 'pyproject.toml': '[tool.ruff]\n' }), 'a.py');
  fs.writeFileSync(f, 'a\nb\nc\nd\ne\n');
  const log = path.join(fresh(), 'args.log');
  fs.writeFileSync(log, '');
  const ctx = ctxWith(['argslog', log], { isTracked: () => true });
  const rangeOf = () => argRuns(log).map(a => a.find(x => x.startsWith('--range=')));
  const multi: HookPayload = {
    tool_name: 'MultiEdit',
    tool_input: {
      edits: [
        { old_string: '1', new_string: 'b' },
        { old_string: '2', new_string: 'e\n' },
      ],
    },
  };
  assert.equal((await formatFile(f, ctx, multi)).status, 'unchanged');
  assert.deepEqual(rangeOf(), ['--range=5-6', '--range=2-3']);
  fs.writeFileSync(log, '');
  const patched: HookPayload = {
    ...edit('not-in-file'),
    tool_response: {
      structuredPatch: [{ oldStart: 1, oldLines: 4, newStart: 1, newLines: 4, lines: [' a', ' b', '-x', '+c', ' d'] }],
    },
  };
  await formatFile(f, ctx, patched);
  assert.deepEqual(rangeOf(), ['--range=3-4'], 'only + lines, not context lines');
  fs.writeFileSync(log, '');
  const stale: HookPayload = { ...edit('d'), tool_response: { structuredPatch: [{ newStart: 1, lines: ['+nope'] }] } };
  await formatFile(f, ctx, stale);
  assert.deepEqual(rangeOf(), ['--range=4-5'], 'stale patch: new_string search');
  fs.writeFileSync(log, '');
  fs.writeFileSync(f, 'a\r\nb\r\nc\r\n');
  await formatFile(f, ctx, edit('b\nc'));
  assert.deepEqual(rangeOf(), ['--range=2-4'], 'LF new_string found in a CRLF file');
});

test('R3: tracked files are never whole-file formatted', async () => {
  const ruff = { 'pyproject.toml': '[tool.ruff]\n' };
  const cases: [Record<string, string>, string, string, HookPayload | undefined, string][] = [
    [ruff, 'a.py', 'x  =  1\n', { tool_name: 'Write', tool_input: { content: 'x  =  1\n' } }, 'Write'],
    [ruff, 'a.py', 'x  =  1\n', undefined, 'no edit info'],
    [ruff, 'a.py', 'y\ny\n', edit('y'), 'ambiguous new_string'],
    [ruff, 'a.py', 'x  =  1\n', edit(''), 'pure deletion'],
    [ruff, 'a.py', 'x  =  1\n', edit('gone'), 'new_string no longer in file'],
    [{ 'biome.json': '{}' }, 'a.ts', 'const   x=1\n', edit('x=1'), 'biome: no range mode'],
    [{ 'dprint.json': '{}' }, 'a.ts', 'const   x=1\n', edit('x=1'), 'dprint: no range mode'],
    [{ 'rustfmt.toml': '' }, 'a.rs', 'fn  a(){}\n', edit('a(){}'), 'rustfmt: no range mode'],
    [{ 'taplo.toml': '' }, 'a.toml', 'a  =  1\n', edit('a  =  1'), 'taplo: no range mode'],
    [{ '.markdownlint.json': '{}' }, 'a.md', '# t\n', edit('# t'), 'markdownlint: no range mode'],
  ];
  for (const [files, name, body, e, label] of cases) {
    const f = path.join(tmpRepo(files), name);
    fs.writeFileSync(f, body);
    const r = await formatFile(f, ctxWith('upper', { isTracked: () => true }), e);
    assert.equal(r.status, 'unchanged', label);
    assert.equal(read(f), body, label);
  }
});

test('R4: untracked files keep whole-file formatting on Edit', async () => {
  const f = path.join(tmpRepo({ 'pyproject.toml': '[tool.ruff]\n' }), 'a.py');
  fs.writeFileSync(f, 'a\nb\n');
  assert.equal((await formatFile(f, ctxWith('upper'), edit('a'))).status, 'written');
  assert.equal(read(f), 'A\nB\n');
});

test('R5: prettier gets char offsets, black gets one --line-ranges per run, bottom-up', async () => {
  const log = path.join(fresh(), 'args.log');
  fs.writeFileSync(log, '');
  const ctx = ctxWith(['argslog', log], { isTracked: () => true });
  const ts = path.join(tmpRepo({ '.prettierrc': '{}' }), 'a.ts');
  fs.writeFileSync(ts, 'aa\nbb\ncc\n');
  await formatFile(ts, ctx, edit('bb'));
  const [p] = argRuns(log);
  assert.deepEqual(p.slice(p.indexOf('--range-start')), ['--range-start', '3', '--range-end', '5']);
  fs.writeFileSync(log, '');
  const py = path.join(tmpRepo({ 'pyproject.toml': '[tool.black]\n' }), 'a.py');
  fs.writeFileSync(py, 'a\nb\nc\nd\n');
  await formatFile(py, ctx, {
    tool_name: 'MultiEdit',
    tool_input: { edits: [{ new_string: 'a' }, { new_string: 'c\nd' }] },
  });
  assert.deepEqual(
    argRuns(log).map(r => r.filter(a => a.startsWith('--line-ranges='))),
    [['--line-ranges=3-4'], ['--line-ranges=1-1']],
  );
});

test('K1: a range result that changes lines outside the edit is discarded', async () => {
  const f = path.join(tmpRepo({ 'pyproject.toml': '[tool.ruff]\n' }), 'a.py');
  fs.writeFileSync(f, 'a\r\nb\r\nc\r\n');
  const ctx = ctxWith('upper', { isTracked: () => true }); // rewrites every line, like a widened range
  assert.equal((await formatFile(f, ctx, edit('b'))).status, 'unchanged');
  assert.equal(read(f), 'a\r\nb\r\nc\r\n');
  assert.match(ctx.logs.join('\n'), /outside edited lines 2-2/);
  assert.equal(hook.keepsOutside('a\nb\nc\n', 'a\nB\nc\n', { lineStart: 2, lineEnd: 3 }), true);
  assert.equal(
    hook.keepsOutside('a\r\nb\r\n', 'a\nB\n', { lineStart: 3, lineEnd: 4 }),
    false,
    'line endings rewritten',
  );
});

test('K2: overlapping or repeated hits are ambiguous, even with replace_all', () => {
  assert.ok(hook.editRanges('x\n}\n}\n}\n', edit('}\n}')).reason, 'overlapping hits count');
  assert.ok(hook.editRanges('v = 1\nv = 2\n', edit('v', { replace_all: true })).reason, 'replace_all');
  assert.deepEqual(
    hook.editRanges('a\nb\n', edit('b')).ranges?.map(r => [r.startLine, r.endLine]),
    [[2, 2]],
  );
});

test('K3: more edited ranges than the cap: no formatting', async () => {
  const f = path.join(tmpRepo({ 'pyproject.toml': '[tool.ruff]\n' }), 'a.py');
  const lines = Array.from({ length: 30 }, (_, i) => `l${i}`);
  fs.writeFileSync(f, `${lines.join('\n')}\n`);
  const edits = lines.filter((_, i) => i % 2 === 0).map(l => ({ new_string: l.length === 2 ? `${l}\n` : l }));
  const ctx = ctxWith('range', { isTracked: () => true });
  assert.equal((await formatFile(f, ctx, { tool_name: 'MultiEdit', tool_input: { edits } })).status, 'unchanged');
  assert.match(ctx.logs.join('\n'), /edited ranges \(max 12\)/);
});

test('K4: a failing later run keeps the ranges already formatted', async () => {
  const f = path.join(tmpRepo({ 'pyproject.toml': '[tool.ruff]\n' }), 'a.py');
  fs.writeFileSync(f, 'a\nb\nc\nd\n');
  const ctx = ctxWith('rangefail1', { isTracked: () => true });
  const multi: HookPayload = {
    tool_name: 'MultiEdit',
    tool_input: { edits: [{ new_string: 'a\n' }, { new_string: 'd\n' }] },
  };
  assert.equal((await formatFile(f, ctx, multi)).status, 'written');
  assert.equal(read(f), 'a\nb\nc\nD\n', 'line 4 kept, line 1 run failed');
});

test('K5: black on a blank-only file is unchanged, not excluded', async () => {
  const f = path.join(tmpRepo({ 'pyproject.toml': '[tool.black]\n' }), 'a.py');
  fs.writeFileSync(f, '\n');
  assert.equal((await formatFile(f, ctxWith('empty'))).status, 'unchanged');
});

test('R6: real ruff + git: only the edited lines of a tracked file change', {
  skip: !(hasGit && has('ruff')) && 'git/ruff not installed',
}, async () => {
  const dir = fresh();
  git(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, 'pyproject.toml'), '[tool.ruff]\nline-length = 100\n');
  const f = path.join(dir, 'a.py');
  fs.writeFileSync(f, 'x=1\ny  =  2\nz=[1,2 ,3]\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'init');
  const ctx = realCtx({ isTracked: undefined });
  assert.equal((await formatFile(f, ctx, edit('y  =  2'))).status, 'written');
  assert.equal(read(f), 'x=1\ny = 2\nz=[1,2 ,3]\n');
  assert.equal(
    (await formatFile(f, ctx, { tool_name: 'Write', tool_input: {} })).status,
    'unchanged',
    'Write: skipped',
  );
});

test('I1: gitignored untracked files skip the default style', { skip: !hasGit && 'git not installed' }, async () => {
  const dir = fresh();
  git(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'dist/\n');
  fs.mkdirSync(path.join(dir, 'dist'));
  fs.writeFileSync(path.join(dir, 'dist', 'a.py'), 'x = 1\n');
  fs.writeFileSync(path.join(dir, 'src.py'), 'y = 2\n');
  assert.equal(hook.gitIgnored(path.join(dir, 'dist', 'a.py'), dir), true);
  assert.equal(hook.gitIgnored(path.join(dir, 'src.py'), dir), false);
  assert.equal(hook.gitIgnored(path.join(dir, 'x.py'), null), false, 'no git root: not ignored');
  const ctx = ctxWith('upper', { isIgnored: undefined });
  assert.equal((await formatFile(path.join(dir, 'dist', 'a.py'), ctx)).status, 'unchanged');
  assert.equal(read(path.join(dir, 'dist', 'a.py')), 'x = 1\n');
  assert.match(ctx.logs.join('\n'), /gitignored/);
  assert.equal((await formatFile(path.join(dir, 'src.py'), ctx)).status, 'written');
});

test('I2: gitignored untracked files skip the repo formatter too', {
  skip: !hasGit && 'git not installed',
}, async () => {
  const dir = fresh();
  git(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'dist/\n');
  fs.writeFileSync(path.join(dir, 'pyproject.toml'), '[tool.ruff]\n');
  fs.mkdirSync(path.join(dir, 'dist'));
  fs.writeFileSync(path.join(dir, 'dist', 'a.py'), 'x = 1\n');
  fs.writeFileSync(path.join(dir, 'src.py'), 'y = 2\n');
  const ctx = ctxWith('upper', { isTracked: undefined, isIgnored: undefined });
  const p = plan(path.join(dir, 'dist', 'a.py'), ctx);
  assert.equal(p.source, 'repo');
  assert.deepEqual(p.steps, [], 'no format step for a gitignored file');
  assert.equal((await formatFile(path.join(dir, 'dist', 'a.py'), ctx)).status, 'unchanged');
  assert.equal(read(path.join(dir, 'dist', 'a.py')), 'x = 1\n');
  assert.match(ctx.logs.join('\n'), /gitignored file; repo formatter skipped/);
  assert.equal((await formatFile(path.join(dir, 'src.py'), ctx)).status, 'written', 'not ignored: formatted');
  assert.equal(read(path.join(dir, 'src.py')), 'Y = 2\n');
});

test('I3: real biome + git: a gitignored .ts file in a biome.json repo stays byte-identical', {
  skip: !(hasGit && has('biome')) && 'git/biome not installed',
}, async () => {
  const dir = fresh();
  git(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'dist/\n');
  fs.writeFileSync(path.join(dir, 'biome.json'), '{}');
  fs.mkdirSync(path.join(dir, 'dist'));
  const f = path.join(dir, 'dist', 'a.ts');
  fs.writeFileSync(f, 'const   x={a:1}');
  const before = fs.readFileSync(f);
  const ctx = realCtx({ isTracked: undefined, isIgnored: undefined });
  assert.equal((await formatFile(f, ctx)).status, 'unchanged');
  assert.ok(fs.readFileSync(f).equals(before), 'gitignored file byte-identical');
});

test('T1: taplo include/exclude from the repo config are honored', async () => {
  const dir = tmpRepo({
    'taplo.toml': 'exclude = ["gen/**"]\n[formatting]\nalign_entries = false\n',
    'gen/c.toml': 'a  =  1\n',
    'c.toml': 'a  =  1\n',
  });
  const ctx = ctxWith('upper');
  assert.equal((await formatFile(path.join(dir, 'gen', 'c.toml'), ctx)).status, 'excluded');
  assert.equal(read(path.join(dir, 'gen', 'c.toml')), 'a  =  1\n');
  assert.equal((await formatFile(path.join(dir, 'c.toml'), ctx)).status, 'written');
  const inc = tmpRepo({ 'taplo.toml': "include = [\n  'src/**/*.toml', # comment\n]\n" });
  const cfg = path.join(inc, 'taplo.toml');
  assert.equal(hook.taploExcluded(cfg, path.join(inc, 'c.toml')), true, 'not in include');
  assert.equal(hook.taploExcluded(cfg, path.join(inc, 'src', 'x', 'c.toml')), false);
});

test('T2: real taplo leaves config-excluded files untouched', {
  skip: !has('taplo') && 'taplo not installed',
}, async () => {
  const dir = tmpRepo({ 'taplo.toml': 'exclude = ["gen/**"]\n', 'gen/c.toml': 'a  =  1\n', 'c.toml': 'a  =  1\n' });
  assert.equal((await formatFile(path.join(dir, 'gen', 'c.toml'), realCtx())).status, 'excluded');
  assert.equal(read(path.join(dir, 'gen', 'c.toml')), 'a  =  1\n');
  assert.equal((await formatFile(path.join(dir, 'c.toml'), realCtx())).status, 'written');
  assert.equal(read(path.join(dir, 'c.toml')), 'a = 1\n');
});

test('B1: black empty output is a quiet exclusion; other tools still report it', async () => {
  const f = path.join(tmpRepo({ 'pyproject.toml': '[tool.black]\n' }), 'a.py');
  fs.writeFileSync(f, 'x = 1\n');
  const ctx = ctxWith('empty');
  assert.equal((await formatFile(f, ctx)).status, 'excluded');
  assert.doesNotMatch(ctx.logs.join('\n'), /produced no output/);
  assert.equal(read(f), 'x = 1\n');
  const g = path.join(tmpRepo({ 'pyproject.toml': '[tool.ruff]\n' }), 'a.py');
  fs.writeFileSync(g, 'x = 1\n');
  const ctx2 = ctxWith('empty');
  assert.equal((await formatFile(g, ctx2)).status, 'failed');
  assert.match(ctx2.logs.join('\n'), /produced no output/);
});

test('W1: writeInPlace compares under the open handle, truncates, keeps hard links', () => {
  const dir = fresh();
  const a = path.join(dir, 'a.py');
  const b = path.join(dir, 'b.py');
  fs.writeFileSync(a, 'long content here\n');
  fs.linkSync(a, b);
  assert.equal(hook.writeInPlace(a, Buffer.from('long content here\n'), 'short\n'), true);
  assert.equal(read(b), 'short\n', 'shorter output truncates');
  assert.equal(fs.statSync(a).nlink, 2);
  assert.equal(hook.writeInPlace(a, Buffer.from('stale\n'), 'other\n'), false, 'content changed: no write');
  assert.equal(read(a), 'short\n');
});

test('W2: short writes finish the formatted content without detaching hard links', async t => {
  const dir = tmpRepo({ 'a.py': 'hello world\n' });
  const a = path.join(dir, 'a.py');
  const b = path.join(dir, 'b.py');
  fs.linkSync(a, b);
  const writeSync = fs.writeSync;
  t.mock.method(fs, 'writeSync', (fd: number, buffer: Buffer, offset: number, length: number, position: number) =>
    writeSync(fd, buffer, offset, Math.min(2, length), position),
  );
  assert.equal((await handleFile(a, ctxWith('upper'))).status, 'written');
  assert.equal(read(a), 'HELLO WORLD\n');
  assert.equal(read(b), 'HELLO WORLD\n');
  assert.equal(fs.statSync(a).nlink, 2);
});

test('W3: a zero-byte write fails without truncating the hard-linked file', t => {
  const dir = fresh();
  const a = path.join(dir, 'a.py');
  const b = path.join(dir, 'b.py');
  const original = 'long content here\n';
  fs.writeFileSync(a, original);
  fs.linkSync(a, b);
  t.mock.method(fs, 'writeSync', () => 0);
  assert.throws(() => hook.writeInPlace(a, Buffer.from(original), 'short\n'), /no progress/);
  assert.equal(read(a), original);
  assert.equal(read(b), original);
});
