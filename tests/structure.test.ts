// Structure checks for every plugin component: manifest, hooks, skills, agents and eval cases.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readJson = (rel: string): unknown => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Minimal YAML frontmatter reader: top-level `key: value` lines only. */
function frontmatter(file: string): Record<string, string> {
  const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  assert.ok(m, `${file}: missing frontmatter`);
  const out: Record<string, string> = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (kv) out[kv[1]] = kv[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}
const listDir = (rel: string) => (fs.existsSync(path.join(ROOT, rel)) ? fs.readdirSync(path.join(ROOT, rel)) : []);

test('plugin.json has the required metadata', () => {
  const m = readJson('.claude-plugin/plugin.json');
  assert.ok(isObj(m));
  assert.equal(m.name, 'ak-auto-format');
  assert.equal(m.version, '0.2.0');
  assert.equal(m.license, 'MIT');
  assert.equal(m.repository, 'https://github.com/chirag127/auto-format-agent-plugin');
  assert.ok(typeof m.description === 'string' && m.description.length > 0 && m.description.length < 300);
  assert.ok(isObj(m.author) && m.author.name === 'chirag127');
  assert.ok(Array.isArray(m.keywords) && m.keywords.length > 0);
  assert.ok(isObj(m.engines) && m.engines['claude-code'] === '>=2.1.331');
  assert.ok(isObj(m.userConfig));
  for (const [key, opt] of Object.entries(m.userConfig)) {
    assert.match(key, /^[A-Za-z_]\w*$/, key);
    assert.ok(isObj(opt), key);
    for (const f of ['type', 'title', 'description']) assert.ok(typeof opt[f] === 'string' && opt[f], `${key}.${f}`);
    assert.notEqual(opt.sensitive, true, `${key}: no sensitive options in this plugin`);
  }
});

test('hooks.json: top-level "hooks" wrapper and every entry async', () => {
  const h = readJson('hooks/hooks.json');
  assert.ok(isObj(h) && isObj(h.hooks), 'top-level hooks wrapper');
  let count = 0;
  for (const [event, groups] of Object.entries(h.hooks)) {
    assert.ok(Array.isArray(groups), event);
    for (const g of groups) {
      assert.ok(isObj(g) && Array.isArray(g.hooks), event);
      for (const entry of g.hooks) {
        count++;
        assert.ok(isObj(entry), event);
        assert.equal(entry.async, true, `${event}: async must be true`);
        assert.equal(entry.type, 'command', event);
        for (const a of Array.isArray(entry.args) ? entry.args : []) {
          const rel = String(a).replace(/^\$\{CLAUDE_PLUGIN_ROOT\}\//, '');
          if (rel !== a) assert.ok(fs.existsSync(path.join(ROOT, rel)), `${event}: ${rel} exists`);
        }
      }
    }
  }
  assert.equal(count, 1, 'exactly one hook entry');
  const post = (h.hooks as Record<string, { matcher?: string; hooks: { timeout?: number }[] }[]>).PostToolUse;
  assert.equal(post[0].matcher, 'Edit|Write|MultiEdit');
  assert.equal(post[0].hooks[0].timeout, 30);
});

test('skills: frontmatter has name and a description under 300 characters', () => {
  for (const s of listDir('skills')) {
    const fm = frontmatter(path.join(ROOT, 'skills', s, 'SKILL.md'));
    assert.ok(fm.name, `${s}: name`);
    assert.ok(fm.description && fm.description.length < 300, `${s}: description`);
  }
});

test('agents: frontmatter has name and a description under 300 characters', () => {
  for (const a of listDir('agents').filter(f => f.endsWith('.md'))) {
    const fm = frontmatter(path.join(ROOT, 'agents', a));
    assert.ok(fm.name, `${a}: name`);
    assert.ok(fm.description && fm.description.length < 300, `${a}: description`);
  }
});

test('this plugin is hook-only: no skills, agents or bin/', () => {
  assert.deepEqual(listDir('skills'), []);
  assert.deepEqual(listDir('agents'), []);
  assert.ok(!fs.existsSync(path.join(ROOT, 'bin')), 'no bin/ folder');
});

test('evals: each case has a prompt.md and at least one typed grader', () => {
  const cases = listDir('evals').filter(c => c !== 'results');
  assert.ok(cases.length >= 2, 'at least two eval cases');
  for (const c of cases) {
    assert.ok(fs.existsSync(path.join(ROOT, 'evals', c, 'prompt.md')), `${c}: prompt.md`);
    const graders = listDir(path.join('evals', c, 'graders')).filter(f => f.endsWith('.md'));
    assert.ok(graders.length > 0, `${c}: graders`);
    for (const g of graders) {
      const fm = frontmatter(path.join(ROOT, 'evals', c, 'graders', g));
      assert.ok(['regex', 'tool_used', 'tool_order', 'file_exists', 'llm', 'baseline'].includes(fm.type), `${c}/${g}`);
    }
  }
});

test('.gitattributes forces LF so lint passes on a core.autocrlf=true checkout', () => {
  const lines = fs
    .readFileSync(path.join(ROOT, '.gitattributes'), 'utf8')
    .split(/\r?\n/)
    .map(l => l.trim());
  assert.ok(lines.includes('* text=auto eol=lf'), '* text=auto eol=lf');
});

test('okf/index.md declares OKF v0.3 frontmatter', () => {
  const fm = frontmatter(path.join(ROOT, 'okf', 'index.md'));
  assert.equal(fm.okf_version, '0.3');
  for (const k of ['type', 'title', 'description', 'tags']) assert.ok(fm[k], k);
});

test('okf/index.md links resolve to existing files (no self-referential or dangling links)', () => {
  const okf = path.join(ROOT, 'okf');
  const text = fs.readFileSync(path.join(okf, 'index.md'), 'utf8');
  const links: string[] = [];
  for (const m of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) links.push(m[1]);
  assert.ok(links.length > 0, 'okf/index.md has links');
  for (const link of links) {
    const target = path.resolve(okf, link.replace(/^['"](.*)['"]$/, '$1'));
    assert.ok(fs.existsSync(target), `okf link '${link}' resolves to missing file ${target}`);
  }
});
