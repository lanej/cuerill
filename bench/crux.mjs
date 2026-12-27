import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const crux = process.env.CRUX_CHECKOUT && resolve(process.env.CRUX_CHECKOUT);
if (!crux) throw Error('Set CRUX_CHECKOUT to the pinned Crux integration checkout with dependencies installed');
const profiles = process.env.PROFILE_DIR && resolve(process.env.PROFILE_DIR);
if (profiles) mkdirSync(profiles, { recursive: true });

const importFromCrux = relative => import(pathToFileURL(join(crux, relative)).href);
const { parseDocument } = await importFromCrux('node_modules/yaml/dist/index.js');
const { documentSchema } = await importFromCrux('crux/knowledge/index.ts');
const baselineDist = resolve(process.env.CUERILL_BASELINE_DIST ?? join(crux, 'node_modules/cuerill/dist'));
const { load: loadBaseline } = await import(pathToFileURL(join(baselineDist, 'index.js')).href);
const { load: loadCandidate } = await import('cuerill');

const records = [];
let documents = 0;
function add(value) {
  documentSchema.parse(value);
  records.push(...value.records);
  documents++;
}
for (const file of [...new Bun.Glob('studies/**/knowledge/*.toml').scanSync({ cwd: crux })].sort()) {
  const input = Bun.TOML.parse(readFileSync(join(crux, file), 'utf8'));
  if (Object.hasOwn(input, 'records')) add(input);
}
for (const file of [...new Bun.Glob('studies/**/research/**/*.md').scanSync({ cwd: crux })].sort()) {
  const text = readFileSync(join(crux, file), 'utf8');
  const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!frontMatter) throw Error('Missing diary front matter: ' + file);
  const document = parseDocument(frontMatter[1], {
    version: '1.2', schema: 'core', strict: true, uniqueKeys: true, stringKeys: true, merge: false,
  });
  assert.equal(document.errors.length + document.warnings.length, 0, file);
  add(document.toJS({ maxAliasCount: 0 }));
}

const directory = mkdtempSync(join(tmpdir(), 'cuerill-crux-bench-'));
const schema = join(crux, 'crux/cue/knowledge.cue');
const source = readFileSync(schema, 'utf8');
const schemaPath = JSON.stringify(schema);
const data = JSON.stringify({ records });
const runner = `
import { readFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const iterations = Number(process.argv[3]);
if (!check(input) || check({records: [{kind: 'unknown'}]})) throw Error('Unexpected validator result');
for (let i = 0; i < 400; i++) check(input);
const samples = [];
for (let sample = 0; sample < 7; sample++) {
  const started = performance.now();
  let accepted = 0;
  for (let i = 0; i < iterations; i++) if (check(input)) accepted++;
  if (accepted !== iterations) throw Error('Validator acceptance changed');
  samples.push((performance.now() - started) / iterations);
}
samples.sort((a, b) => a - b);
console.log(JSON.stringify({ medianMs: samples[3], minMs: samples[0], maxMs: samples[6], rss: process.memoryUsage().rss }));
`;

const iterations = process.env.BENCH_ITERATIONS ?? '450';
const variants = [
  ['prototype', `import { compileCueValidator } from ${JSON.stringify(join(crux, 'crux/cue/compiled.ts'))};
const check = compileCueValidator(readSchema(${schemaPath}, 'utf8'), '#Document');`],
  ['baseline-closures', `import { load } from ${JSON.stringify(join(baselineDist, 'index.aot.ts'))};
const check = load(readSchema(${schemaPath}, 'utf8')).compile('#Document').check;`],
  ['candidate-closures', `import { load } from ${JSON.stringify(fileURLToPath(new URL('../dist/index.aot.ts', import.meta.url)))};
const check = load(readSchema(${schemaPath}, 'utf8')).compile('#Document').check;`],
  ['baseline-generated', "import { check } from './baseline-validator.mjs';"],
  ['candidate-generated', "import { check } from './candidate-validator.mjs';"],
];

function run(command, args, env = process.env) {
  const result = spawnSync(command, args, { cwd: directory, encoding: 'utf8', env, timeout: 120_000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(result.stderr || result.stdout);
  return result.stdout;
}

try {
  const input = join(directory, 'corpus.json');
  writeFileSync(input, data);
  writeFileSync(join(directory, 'baseline-validator.mjs'), loadBaseline(source).emitValidator('#Document'));
  writeFileSync(join(directory, 'candidate-validator.mjs'), loadCandidate(source).emitValidator('#Document'));
  console.log(JSON.stringify({
    bun: Bun.version, platform: process.platform, arch: process.arch, records: records.length, documents,
    corpusSha256: createHash('sha256').update(data).digest('hex'),
    crux: run('git', ['-C', crux, 'rev-parse', 'HEAD']).trim(),
  }));
  for (const [name, setup] of variants) {
    if (process.env.BENCH_VARIANT && !name.includes(process.env.BENCH_VARIANT)) continue;
    const entry = join(directory, name + '.mjs');
    const executable = join(directory, name);
    writeFileSync(entry, "import { readFileSync as readSchema } from 'node:fs';\n" + setup + runner);
    for (const mode of ['bun', 'aot']) {
      if (mode === 'aot') {
        run(process.execPath, ['compile', entry, '--outfile', executable]);
        if (profiles) {
          const diagnostics = run(process.execPath, ['check', '--aot', '--explain=json', entry]);
          writeFileSync(join(profiles, name + '-aot-explain.jsonl'), diagnostics);
        }
      }
      const command = mode === 'aot' ? executable : process.execPath;
      const args = mode === 'aot' ? [input, iterations] : [entry, input, iterations];
      const result = JSON.parse(run(command, args));
      console.log(JSON.stringify({ name, mode, ...result }));
      if (profiles) {
        run(command, args, { ...process.env,
          BUN_OPTIONS: `--cpu-prof --cpu-prof-dir=${profiles} --cpu-prof-name=${name}-${mode}.cpuprofile`,
        });
      }
    }
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
