import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Session } from 'node:inspector';
import Ajv from 'ajv';
import { z } from 'zod';
import { load, parse } from 'cuerill';

const schema = `
#Item: {id!: string, kind!: "stock", count!: int & >=0}
     | {id!: string, kind!: "order", active!: bool}
#Fleet: {items!: [...#Item]}
`.replace('\n     |', ' |');
const item = (kind, field, value) => ({
  type: 'object', additionalProperties: false, required: ['id', 'kind', field],
  properties: { id: { type: 'string' }, kind: { const: kind }, [field]: value },
});
const jsonSchema = {
  type: 'object', additionalProperties: false, required: ['items'],
  properties: { items: { type: 'array', items: { anyOf: [
    item('stock', 'count', { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    item('order', 'active', { type: 'boolean' }),
  ] } } },
};
const zod = () => z.strictObject({
  items: z.array(z.discriminatedUnion('kind', [
    z.strictObject({ id: z.string(), kind: z.literal('stock'), count: z.number().int().nonnegative() }),
    z.strictObject({ id: z.string(), kind: z.literal('order'), active: z.boolean() }),
  ])),
});
const ajv = new Ajv();
const cue = process.env.CUE_BIN;
const rust = process.env.RSCUE_BIN;
const crux = process.env.CRUX_CUE_ENTRY
  ? await import(pathToFileURL(process.env.CRUX_CUE_ENTRY).href) : undefined;
const cueTs = process.env.CUE_TS_DIST;
const deserializer = cueTs
  ? await import(pathToFileURL(join(cueTs, 'deserializer.js')).href) : undefined;
const lexer = cueTs ? await import(pathToFileURL(join(cueTs, 'lexer.js')).href) : undefined;
const parser = cueTs ? await import(pathToFileURL(join(cueTs, 'parser.js')).href) : undefined;

const sizes = (process.env.BENCH_SIZES ?? '32,641,2048').split(',').map(Number);
const samples = 7;
const gc = globalThis.gc ?? (globalThis.Bun && (() => Bun.gc(true)));
const sampleHeap = process.env.BENCH_ALLOCATIONS === '1';

function allocations(fn, count) {
  const inspector = new Session();
  inspector.connect();
  try {
    let startError;
    inspector.post('HeapProfiler.startSampling', {
      samplingInterval: 1024,
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true,
    }, error => { startError = error; });
    if (startError) throw startError;
    for (let i = 0; i < count; i++) fn();
    let bytes = 0;
    function total(node) {
      return node.selfSize + node.children.reduce((sum, child) => sum + total(child), 0);
    }
    inspector.post('HeapProfiler.stopSampling', (error, result) => {
      if (!error && result) bytes = total(result.profile.head);
    });
    return bytes / count;
  } finally {
    inspector.disconnect();
  }
}

function measure(label, fn, count) {
  for (let i = 0; i < Math.min(count, 100); i++) fn();
  const times = [];
  gc?.();
  const before = process.memoryUsage().heapUsed;
  for (let sample = 0; sample < samples; sample++) {
    const start = performance.now();
    for (let i = 0; i < count; i++) fn();
    times.push((performance.now() - start) / count);
  }
  gc?.();
  const after = process.memoryUsage();
  times.sort((a, b) => a - b);
  const sampled = sampleHeap ? allocations(fn, Math.max(50, count)) : null;
  console.log(JSON.stringify({ operation: label, ms: times[3], heapDeltaBytes: after.heapUsed - before, parentRssBytes: after.rss, sampledJsBytesPerOp: sampled }));
}

function command(binary, args, cwd) {
  const result = spawnSync(binary, args, { cwd, encoding: 'utf8', timeout: 20_000, maxBuffer: 8_000_000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(result.stderr);
  return result.stdout;
}

function expectData(output, datum) {
  assert.deepEqual(JSON.parse(JSON.stringify(output)), datum);
}

console.log(JSON.stringify({ node: process.version, bun: globalThis.Bun?.version, platform: process.platform, arch: process.arch, samples }));
const directory = mkdtempSync(join(tmpdir(), 'cuerill-bench-'));
try {
  for (const size of sizes) {
    const datum = { items: Array.from({ length: size }, (_, i) => i % 2
      ? { id: 'part-' + i, kind: 'order', active: true }
      : { id: 'part-' + i, kind: 'stock', count: i }) };
    const dataText = JSON.stringify(datum);
    const source = schema + '\nout: #Fleet & ' + dataText;
    writeFileSync(join(directory, 'schema.cue'), schema);
    writeFileSync(join(directory, 'config.cue'), source);
    writeFileSync(join(directory, 'data.json'), dataText);
    const compiled = load(schema).compile('#Fleet');
    const generated = load(schema).emitValidator('#Fleet');
    const aot = await import('data:text/javascript;base64,' + Buffer.from(generated).toString('base64'));
    const zodWarm = zod();
    const ajvWarm = ajv.compile(jsonSchema);
    assert.equal(compiled.check(datum), true);
    assert.equal(aot.check(datum), true);
    assert.equal(ajvWarm(datum), true);
    expectData(zodWarm.parse(datum), datum);
    const invalid = { items: [{ id: 'invalid', kind: 'stock', count: -1 }] };
    assert.equal(compiled.check(invalid), false);
    assert.equal(aot.check(invalid), false);
    assert.equal(ajvWarm(invalid), false);
    assert.equal(zodWarm.safeParse(invalid).success, false);
    const fullProgram = load(source);
    const expected = fullProgram.exportJson('out');
    expectData(JSON.parse(expected), datum);
    console.log(JSON.stringify({ records: size, bytes: dataText.length }));

    measure('cuerill parse schema', () => parse(schema), 1000);
    measure('cuerill cold compile schema', () => load(schema).compile('#Fleet'), 500);
    measure('cuerill cold emit standalone validator', () => load(schema).emitValidator('#Fleet'), 500);
    measure('ajv cold compile (new engine)', () => new Ajv().compile(jsonSchema), 3);
    measure('zod cold construct', zod, 200);

    const passes = Math.max(30, Math.floor(30_000 / size));
    measure('cuerill warm shape check', () => compiled.check(datum), passes);
    measure('cuerill AOT warm shape check', () => aot.check(datum), passes);
    measure('ajv warm shape check', () => ajvWarm(datum), passes);
    measure('zod warm shape parse and clone', () => zodWarm.safeParse(datum).success, passes);
    if (cue) {
      command(cue, ['vet', '-c', '-d', '#Fleet', 'schema.cue', 'data.json'], directory);
      measure('official CUE CLI shape vet (includes startup/parse)', () =>
        command(cue, ['vet', '-c', '-d', '#Fleet', 'schema.cue', 'data.json'], directory), 1);
    }

    measure('cuerill parse configuration', () => parse(source), passes);
    measure('cuerill evaluate and export preloaded configuration', () => fullProgram.exportJson('out'), passes);
    measure('cuerill load and export configuration JSON', () => load(source).exportJson('out'), Math.max(5, Math.floor(passes / 8)));
    if (cue) {
      const exportConfig = () => command(cue, ['export', '-e', 'out', 'config.cue'], directory);
      expectData(JSON.parse(exportConfig()), datum);
      measure('official CUE CLI load and export JSON', exportConfig, 1);
    }
    if (rust) {
      const exportConfig = () => command(rust, ['export', '-e', 'out', 'config.cue'], directory);
      expectData(JSON.parse(exportConfig()), datum);
      measure('rscue CLI load and export JSON', exportConfig, 1);
    }

    if (crux) {
      const native = () => crux.evaluateCue(schema, { path: '#Fleet', input: dataText, cache: true });
      expectData(native(), datum);
      measure('Crux FFI cached unify and materialize', native, 1);
      measure('Crux FFI fresh unify and materialize', () => crux.evaluateCue(schema, { path: '#Fleet', input: dataText }), 1);
    }

    if (deserializer && parser && lexer) {
      const plain = 'out: ' + dataText;
      expectData(deserializer.deserializeTs(plain).out, datum);
      measure('cue-ts parse data-only CUE', () => new parser.Parser(new lexer.Lexer(plain).tokenize()).parse(), passes);
      measure('cuerill parse data-only CUE', () => parse(plain), passes);
      measure('cue-ts deserialize data-only CUE', () => deserializer.deserializeTs(plain), passes);
      measure('cuerill load and materialize data-only CUE', () => load(plain).evaluate(), passes);
    }
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
