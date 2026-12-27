import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import fc from 'fast-check';
import ts from 'typescript';
import { compileCueValidator, CueError, load, parse } from 'cuerill';

const registry = String.raw`
#ID: string & =~"^[a-z][a-z0-9-]*(\\.[a-z0-9][a-z0-9-]*)*$"
#Base: {id!: #ID}
#Record: {
  #Base
  kind!: "stand"
  area!: number & >0
  age?: int & >=0
} | {
  #Base
  kind!: "survey"
  successful!: bool
  points!: [number, ...number]
}
#Document: {records!: [...#Record], tags?: {[string]: #ID}}
`;

test('compiled validation and source-addressed errors', () => {
  const schema = load([{ file: 'registry.cue', text: registry }]);
  const validate = schema.compile('#Document');
  const content = {
    records: [
      { id: 'forest.north', kind: 'stand', area: 0.5 },
      { id: 'forest.north', kind: 'survey', successful: false, points: [1, 2, 3] },
    ],
    tags: { region: 'west' },
  };
  assert.equal(validate.check(content), true);
  assert.equal(compileCueValidator(registry, '#Document')(content), true);
  assert.deepEqual(validate.validate(content), { ok: true });
  const invalid = { records: [{ id: 'forest', kind: 'stand', area: -1 }] };
  const result = validate.validate(invalid);
  assert.equal(result.ok, false);
  assert.deepEqual(result.error.path, ['records', 0, 'area']);
  assert.deepEqual(result.error.sources.map(span => span.file), ['registry.cue', 'registry.cue']);
  for (const data of [
    { records: [{ id: 'forest', kind: 'stand', area: 1, extra: true }] },
    { records: [{ id: 'forest', kind: 'stand', area: 1, age: 1.5 }] },
    { records: [{ id: 'forest', kind: 'survey', successful: false, points: [] }] },
    { records: [{ id: 'forest', kind: 'survey', successful: false, points: [1, 'invalid'] }] },
    { records: [{ id: 'forest', kind: 'rain' }] },
    { records: [{ id: 'FOREST', kind: 'stand', area: 1 }] },
    { records: [{ id: 'forest\n', kind: 'stand', area: 1 }] },
    { records: [{ id: 'forest', kind: 'stand', area: Number.POSITIVE_INFINITY }] },
    { records: [], tags: { region: '123' } },
  ]) {
    assert.equal(validate.check(data), false);
    assert.equal(validate.validate(data).ok, false);
  }
  const types = schema.types('#Document');
  assert.match(types.declaration, /^export type Cue_Document/);
  assert.match(types.declaration, /"kind": "stand"/);
  assert.deepEqual(types.runtimeOnly, ['exact object keys', 'integer and safe range', 'numeric bounds', 'regular expressions']);
});

test('same-package assembly, definition intersection, defaults, and canonical JSON', () => {
  const input = [
    { file: 'schema.cue', text: 'package app\n#App: {port: *8080 | int} & {name!: string}\n' },
    { file: 'main.cue', text: 'package app\nlisten: 3000\nmirror: listen\napp: #App & {name: "sample"}\n' },
  ];
  const expected = '{"app":{"name":"sample","port":8080},"listen":3000,"mirror":3000}';
  assert.equal(load(input).exportJson(), expected);
  assert.equal(load(input.toReversed?.() ?? [...input].reverse()).exportJson(), expected);
  assert.equal(load('a: (1 | 2) & (*3 | 2)\na: *1 | int').exportJson(), '{"a":2}');
  assert.equal(load('x: {"2": 2, "10": 10, "__proto__": true}').exportJson(), '{"x":{"10":10,"2":2,"__proto__":true}}');
});

test('conflicts, required fields, and incompleteness are distinct', () => {
  const code = source => load(source).evaluate().error?.code;
  assert.equal(code('a: 1 & 2'), 'conflict');
  assert.equal(code('a: 1 | 2'), 'incomplete');
  assert.equal(code('a!: 1'), 'required');
  assert.equal(code('a: int & >=1 & <=1'), 'incomplete');
  assert.equal(code('#D:{a!:int}\nx:#D & {a:2, extra:0}'), 'conflict');
  assert.equal(load('a: {x?: 1} & {x?: 2}').exportJson(), '{"a":{}}');
  assert.equal(load('a: {x: 1 & 2} | {x: 3}').exportJson(), '{"a":{"x":3}}');
});

test('numeric boundaries never truncate a CUE integer literal', () => {
  assert.equal(load('x: 9007199254740991').exportJson(), '{"x":9007199254740991}');
  for (const literal of ['9007199254740992', '0.00000000000000000000001', '1e-400', '010']) {
    assert.throws(() => load('x: ' + literal), { name: 'CueError' });
  }
  const { check } = load('#N: int').compile('#N');
  assert.equal(check(Number.MAX_SAFE_INTEGER), true);
  assert.equal(check(Number.MAX_SAFE_INTEGER + 1), false);
  assert.equal(check(NaN), false);
});

test('unsupported syntax and bounded hostile inputs fail explicitly', () => {
  for (const source of [
    'import "strings"\nx: strings.MinRunes(1)',
    '#Node: {child?: #Node}',
    'x: y\ny: x',
    '#Root: #Missing',
    '#Invalid: 1 & 2\nconfig: 3',
    '"a": 0\nb: a',
    'int: 0\nb: int',
    '#Root: {field?: int, [string]: string}',
    '#Root: string & =~"(?=x)"',
    '#Root: =~"^(a+)+$"',
    '#Root: =~"[^]"',
    'x: (1\n)',
    'x\n: 1',
    'x: 1 y: 2',
    'x: ' + '['.repeat(100) + '1' + ']'.repeat(100),
    'x: ' + Array.from({ length: 129 }, (_, i) => i).join(' | '),
  ]) {
    assert.throws(() => load(source), CueError, source);
  }
  const validate = load('#T: _').compile('#T');
  const loop = [];
  loop.push(loop);
  assert.equal(validate.check(loop), false);
  assert.equal(validate.check([,]), false);
  assert.equal(validate.check(new Array(260_000).fill(1)), false);
  assert.equal(validate.check('\uD800'), false);
  const ast = parse('// comment\nx: [1, ...int]', 'example.cue');
  assert.deepEqual(ast.declarations[0].span, { file: 'example.cue', start: 11, end: 25, line: 2, column: 1 });
});

test('unification laws on bounded mixed scalar, disjunction, struct and list constraints', () => {
  const constraint = fc.constantFrom(
    '_', 'int', 'number', 'string', '>=0', '<10', '0', '1', '"a"', '(0|1|2)',
    '{n?:int}', '{n:1}', '{p?:string}', '[...int]', '[1, ...int]', '[1,2]',
  );
  const data = [0, 1, 2, 'a', 9, 10, null, {}, { n: 1 }, { n: 2 }, { p: 'a' }, [], [1], [1, 2], [2, 1]];
  const observations = expression => {
    let model;
    try {
      model = load('#T: ' + expression);
    } catch (error) {
      if (error instanceof CueError && error.diagnostic.code === 'conflict') return { matches: [], concrete: undefined };
      throw error;
    }
    const validate = model.compile('#T');
    const evaluation = model.evaluate('#T');
    return {
      matches: data.filter(validate.check),
      concrete: evaluation.ok ? model.exportJson('#T') : undefined,
    };
  };
  fc.assert(fc.property(constraint, constraint, constraint, (a, b, c) => {
    assert.deepEqual(observations(`(${a}) & (${a})`), observations(a));
    assert.deepEqual(observations(`(${a}) & (${b})`), observations(`(${b}) & (${a})`));
    assert.deepEqual(observations(`((${a}) & (${b})) & (${c})`), observations(`(${a}) & ((${b}) & (${c}))`));
  }), { numRuns: 700, seed: 245 });
});

test('standalone ahead-of-time validator agrees with the portable compiler', async () => {
  const model = load(registry);
  const compiled = model.compile('#Document');
  const module = model.emitValidator('#Document');
  const emitted = await import('data:text/javascript;base64,' + Buffer.from(module).toString('base64'));
  for (const datum of [
    { records: [] },
    { records: [{ kind: 'stand', id: 'a.b', age: 3, area: 2 }] },
    { records: [{ kind: 'stand', id: 'a.b', age: -1, area: 2 }] },
    { records: [{ kind: 'stand', id: 'a.β', area: 2 }] },
    { records: [{ kind: 'survey', id: 'a', points: [], successful: true }] },
    { records: [{ kind: 'survey', id: 'a', points: [1, 2], successful: true }], tags: { a: 'b' } },
    { other: [], records: [] },
    { records: [{ kind: 'unexpected' }] },
    { records: [{ kind: 'survey', points: [1] }] },
  ]) assert.equal(emitted.check(datum), compiled.check(datum), JSON.stringify(datum));
});

test('native and fallback Unicode checks preserve literal, anchored, and general string constraints', async () => {
  const schema = load(String.raw`
#Text: string
#Literal: "😀" & =~"[^ ]"
#ASCII: =~"^[a-z]+$"
#Digits: =~"^\\d{2}$"
#Negated: =~"^[^ ]+$"
`);
  const cases = [
    ['#Text', '😀', true],
    ['#Text', '\ud800', false],
    ['#Text', '\udc00', false],
    ['#Text', '😀\ud800x', false],
    ['#Text', '\udc00😀', false],
    ['#Literal', '😀', true],
    ['#Literal', '\ud83d', false],
    ['#ASCII', 'abc', true],
    ['#ASCII', 'abc\udc00', false],
    ['#ASCII', 'abc\n', false],
    ['#ASCII', 'abc\r\n', false],
    ['#ASCII', 'abc\u2028', false],
    ['#ASCII', 'abc\u2029', false],
    ['#Digits', '42', true],
    ['#Digits', '42\ud800', false],
    ['#Negated', '😀', true],
    ['#Negated', '😀\ud800', false],
  ];
  const checks = new Map();
  for (const [name] of cases) {
    if (checks.has(name)) continue;
    const source = schema.emitValidator(name);
    const { check } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
    const portable = runInNewContext(
      'delete String.prototype.isWellFormed;\n' + source.replace(/^export function /m, 'function ') + '\ncheck;',
    );
    checks.set(name, [schema.compile(name).check, check, portable]);
  }
  for (const [name, value, expected] of cases) {
    for (const check of checks.get(name)) {
      assert.equal(check(value), expected, name + ' ' + JSON.stringify(value));
    }
  }
});

test('ASCII-only checks still enforce both string length limits', async () => {
  const schema = load('#Batch: [...=~"^[a-z]+$"]');
  const source = schema.emitValidator('#Batch');
  const emitted = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
  const text = 'a'.repeat(1_000_000);
  for (const check of [schema.compile('#Batch').check, emitted.check]) {
    assert.equal(check(Array(8).fill(text)), true);
    assert.equal(check(Array(9).fill(text)), false);
    assert.equal(check([text + 'a']), false);
  }
});

test('struct checks preserve required fields and text budget across disjunctions', async () => {
  const schema = load(`
#Record: {items!: [...string], tag!: bool} | {items!: [...string]}
#Tagged: {kind!: "record", record!: #Record} | {kind!: "empty"}
#Direct: {items!: string, tag!: bool}
`);
  const emittedCheck = async name => {
    const source = schema.emitValidator(name);
    return (await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))).check;
  };
  const record = { items: Array(5).fill('x'.repeat(1_000_000)) };
  const value = { kind: 'record', record };
  for (const check of [schema.compile('#Tagged').check, await emittedCheck('#Tagged')]) {
    // The missing tag in the first record alternative must not consume five million text units.
    assert.equal(check(value), true);
    assert.equal(check({ kind: 'record', record: { items: Array(9).fill(record.items[0]) } }), false);
  }

  const direct = schema.compile('#Direct');
  const hidden = Object.defineProperty({ items: 'ok' }, 'tag', { value: true });
  for (const check of [direct.check, await emittedCheck('#Direct')]) {
    assert.equal(check({ items: 'ok', tag: true }), true);
    assert.equal(check(hidden), false);
  }
  assert.deepEqual(direct.validate(hidden).error.path, ['tag']);
});

test('standalone and closure validators spend the same text budget across retries', async () => {
  const schema = load(`
#Batch: [...(int | string)]
#Oversized: "short" | _
#Object: [...({a!: string, z!: int} | {a!: string, z!: string})]
#Nested: {z!: ({n!: int, maybe?: int} | {n!: int, extra!: int}), x!: [...string]}
`);
  const text = 'x'.repeat(900_000);
  const full = Array(8).fill('x'.repeat(1_000_000));
  const record = { n: 1, extra: 2 };
  const cases = [
    ['#Nested', { z: record, x: full }, false],
    ['#Nested', { x: full, z: record }, false],
    ['#Nested', { z: record, x: full.slice(1) }, true],
    ['#Batch', Array(8).fill(text), true],
    ['#Batch', Array(10).fill(text), false],
    ['#Oversized', 'x'.repeat(1_000_001), false],
    ['#Object', Array(8).fill({ z: 'text', a: text }), true],
    ['#Object', Array(8).fill({ a: text, z: 'text' }), false],
  ];
  for (const [name, input, expected] of cases) {
    const source = schema.emitValidator(name);
    const { check } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
    const closure = schema.compile(name);
    assert.equal(closure.check(input), expected, name + ' closure');
    assert.equal(closure.validate(input).ok, expected, name + ' diagnostic validator');
    assert.equal(check(input), expected, name + ' standalone');
  }
});

test('types preserve required and optional fields on pattern structs', () => {
  const schema = load('#Map: {[string]: int} & {id!: int, revision?: int}');
  const validate = schema.compile('#Map').check;
  assert.equal(validate({ id: 1, revision: 2, extension: 3 }), true);
  assert.equal(validate({}), false);

  const file = 'projection.ts';
  const source = schema.types('#Map').declaration + `
const withId: Cue_Map = { id: 1, revision: 2, extension: 3 };
const withoutOptional: Cue_Map = { id: 1 };
// @ts-expect-error id is required
const missingId: Cue_Map = {};
// @ts-expect-error extension values must be numeric
const invalidExtension: Cue_Map = { id: 1, extension: "bad" };
`;
  const options = { strict: true, noEmit: true, exactOptionalPropertyTypes: true };
  const host = ts.createCompilerHost(options);
  const readSource = host.getSourceFile.bind(host);
  host.getSourceFile = (name, version, ...rest) => name === file
    ? ts.createSourceFile(name, source, version)
    : readSource(name, version, ...rest);
  const diagnostics = ts.getPreEmitDiagnostics(ts.createProgram([file], options, host));
  assert.deepEqual(diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')), []);
});
