import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = mkdtempSync(join(tmpdir(), 'cuerill-bun-aot-'));
const bun = process.execPath;
const worker = fileURLToPath(new URL('./bun-aot-worker.mjs', import.meta.url));
const duration = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];

function command(executable, args) {
  const start = performance.now();
  const result = spawnSync(executable, args, { cwd: directory, encoding: 'utf8', timeout: 60_000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(result.stderr || result.stdout);
  return { output: result.stdout, ms: performance.now() - start };
}

try {
  const variants = [
    { name: 'Bun source', executable: bun, args: [worker] },
    { name: 'Bun bytecode', executable: join(directory, 'bytecode'), args: [],
      build: ['build', '--compile', '--bytecode', worker, '--outfile', 'bytecode'] },
    { name: 'Bun native AOT', executable: join(directory, 'native-aot'), args: [],
      build: ['compile', worker, '--outfile', 'native-aot'] },
  ];
  const version = command(bun, ['--version']).output.trim();
  const majorMinor = version.split('.').slice(0, 2).map(Number);
  if (majorMinor[0] === 1 && majorMinor[1] < 5) {
    throw Error('Native machine-code AOT requires Bun 1.5 or newer');
  }
  console.log(JSON.stringify({ bun: version, platform: process.platform, arch: process.arch, records: 641 }));
  for (const variant of variants) {
    const build = variant.build ? command(bun, variant.build) : null;
    assert.equal(command(variant.executable, variant.args).output.trim(), 'ok');
    const cold = Array.from({ length: 11 }, () => command(variant.executable, variant.args).ms);
    const warm = Array.from({ length: 5 }, () =>
      JSON.parse(command(variant.executable, [...variant.args, '--warm']).output));
    assert.ok(warm.every(sample => sample.accepted === 2000));
    console.log(JSON.stringify({
      mode: variant.name,
      buildMs: build?.ms ?? null,
      executableBytes: build ? statSync(variant.executable).size : null,
      startupAndCheckMs: duration(cold),
      warmCheckMs: duration(warm.map(sample => sample.ms)),
      workerRssBytes: duration(warm.map(sample => sample.rss)),
    }));
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
