// Fake formatter for the hook tests: node fake-tool.ts <mode> <extra> ...toolArgs. Reads stdin.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const [mode, extra = '', ...args] = process.argv.slice(2);
let input = '';
for await (const c of process.stdin) input += String(c);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

if (mode === 'upper') process.stdout.write(input.toUpperCase());
if (mode === 'same') process.stdout.write(input);
if (mode === 'sleep') {
  await sleep(Number(extra));
  process.stdout.write(input.toUpperCase());
}
if (mode === 'touch') {
  fs.appendFileSync(extra, '// concurrent edit\n');
  process.stdout.write(input.toUpperCase());
}
if (mode === 'args') process.stdout.write(JSON.stringify(args));
if (mode === 'mdfix') {
  // The tool args start after <extra>, so the ':<path>' arg may sit in `extra` itself.
  const all = [extra, ...args];
  const target = (all.find(a => a.startsWith(':')) ?? ':').slice(1);
  fs.writeFileSync(target, fs.readFileSync(target, 'utf8').toUpperCase());
  const base = target.split(/[\\/]/).pop();
  for (const f of fs.readdirSync(process.cwd())) if (f.endsWith('.md') && f !== base) fs.writeFileSync(f, 'CLOBBERED');
}
// 'empty': black --force-exclude on an excluded path exits 0 with no output.
if (mode === 'argslog') {
  fs.appendFileSync(extra, `${JSON.stringify(args)}\n`);
  process.stdout.write(input);
}
if (mode === 'range' || mode === 'rangefail1') {
  const all = [extra, ...args];
  const flag = all.find(a => a.startsWith('--range=')) ?? '--range=0-0';
  const [s, e] = flag.slice(8).split('-').map(Number);
  if (mode === 'rangefail1' && s === 1) process.exit(2);
  process.stdout.write(
    input
      .split('\n')
      .map((l, i) => (i + 1 >= s && i + 1 < e ? l.toUpperCase() : l))
      .join('\n'),
  );
}
if (mode === 'tree') {
  const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  fs.writeFileSync(extra, String(g.pid));
  await sleep(60000);
}
