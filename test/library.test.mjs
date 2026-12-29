import assert from 'node:assert/strict';
import { test } from 'node:test';
import fc from 'fast-check';
import ts from 'typescript';
import { compileCueValidator, CueError, load, loadModule, parse } from 'cuerill';

test('struct ellipses retain source spans and remain distinct from quoted labels and list tails', () => {
  const source = 'options: {..., "...": 1, values: [...int]}';
  const [declaration] = parse(source, 'config.cue').declarations;
  const [ellipsis, quoted, values] = declaration.value.declarations;
  assert.equal(ellipsis.kind, 'ellipsis');
  assert.equal(ellipsis.span.file, 'config.cue');
  assert.equal(source.slice(ellipsis.span.start, ellipsis.span.end), '...');
  assert.equal(quoted.kind, 'field');
  assert.equal(quoted.name, '...');
  assert.equal(values.value.rest.type, 'int');
  assert.throws(() => parse('options: {...int}'), (error) => error instanceof CueError && error.diagnostic.code === 'syntax');
});

test('struct embeddings retain their expressions and source spans', () => {
  const source = '#D: {#Base, #Other & {nested: true}, [1, 2], ("dynamic"): 3, [string]: int}';
  const [definition] = parse(source, 'embedding.cue').declarations;
  const embedded = definition.value.declarations;
  assert.deepEqual(embedded.map(({ kind }) => kind), [
    'embedding', 'structEmbedding', 'structEmbedding', 'dynamicField', 'pattern',
  ]);
  assert.equal(embedded[1].value.kind, 'and');
  assert.equal(embedded[2].value.kind, 'list');
  assert.equal(embedded[1].span.file, 'embedding.cue');
  assert.equal(source.slice(embedded[1].span.start, embedded[1].span.end), '#Other & {nested: true}');
});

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
  assert.match(types.declaration, /^export type Document/);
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
  const wide = load('#Wide: 9007199254740993\nx: #Wide');
  assert.equal(wide.exportJson(), '{"x":9007199254740993}');
  assert.equal(wide.evaluate().error.code, 'unsupported');
  assert.deepEqual(wide.evaluate().error.path, ['x']);
  assert.equal(wide.compile('#Wide').check(9007199254740992), false);
  assert.equal(wide.compile('#Wide').check(9007199254740993n), false);
  assert.match(wide.types('#Wide').declaration, /type Wide = never/);
  assert.throws(() => wide.jsonSchema('#Wide'), error => error.diagnostic.code === 'unsupported');
  for (const literal of ['1e-1025', '010']) {
    assert.throws(() => load('x: ' + literal), { name: 'CueError' });
  }
  const { check } = load('#N: int').compile('#N');
  assert.equal(check(Number.MAX_SAFE_INTEGER), true);
  assert.equal(check(Number.MAX_SAFE_INTEGER + 1), false);
  assert.equal(check(NaN), false);
});

test('unsupported syntax and bounded hostile inputs fail explicitly', () => {
  for (const source of [
    'import "strings"\nx: strings.ToUpper("abc")',
    '#Node: {child: #Node}',
    'x: y\ny: x',
    '#Root: #Missing',
    '"a": 0\nb: a',
    'int: 0\nb: int',
    '#Root: string & =~"(?=x)"',
    '#Root: =~"^(?=a)a$"',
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
    '_', '_|_', 'int', 'number', 'string', '>=0', '<10', '0', '1', '"a"', '(0|1|2)', '>="a"', '<"\uE000"', '>"\uE000"', '<="𐀀"',
    '{n?:int}', '{n:1}', '{p?:string}', '[...int]', '[1, ...int]', '[1,2]',
  );
  const data = [0, 1, 2, '', 'a', 'aa', '\uE000', '𐀀', 9, 10, null, {}, { n: 1 }, { n: 2 }, { p: 'a' }, [], [1], [1, 2], [2, 1]];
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

test('Unicode checks preserve literal, anchored, and general string constraints', () => {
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
  const checks = new Map([...new Set(cases.map(([name]) => name))]
    .map(name => [name, schema.compile(name).check]));
  for (const [name, value, expected] of cases) {
    assert.equal(checks.get(name)(value), expected, name + ' ' + JSON.stringify(value));
  }
});

test('ASCII-only checks still enforce both string length limits', () => {
  const { check } = load('#Batch: [...=~"^[a-z]+$"]').compile('#Batch');
  const text = 'a'.repeat(1_000_000);
  assert.equal(check(Array(8).fill(text)), true);
  assert.equal(check(Array(9).fill(text)), false);
  assert.equal(check([text + 'a']), false);
});

test('struct checks preserve required fields and text budget across disjunctions', () => {
  const schema = load(`
#Record: {items!: [...string], tag!: bool} | {items!: [...string]}
#Tagged: {kind!: "record", record!: #Record} | {kind!: "empty"}
#Direct: {items!: string, tag!: bool}
`);
  const { check } = schema.compile('#Tagged');
  const record = { items: Array(5).fill('x'.repeat(1_000_000)) };
  const value = { kind: 'record', record };
  // The missing tag in the first record alternative must not consume five million text units.
  assert.equal(check(value), true);
  assert.equal(check({ kind: 'record', record: { items: Array(9).fill(record.items[0]) } }), false);

  const direct = schema.compile('#Direct');
  const hidden = Object.defineProperty({ items: 'ok' }, 'tag', { value: true });
  assert.equal(direct.check({ items: 'ok', tag: true }), true);
  assert.equal(direct.check(hidden), false);
  assert.deepEqual(direct.validate(hidden).error.path, ['tag']);
});

test('checks and diagnostics enforce the text budget across retries', () => {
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
    const validator = schema.compile(name);
    assert.equal(validator.check(input), expected, name + ' boolean check');
    assert.equal(validator.validate(input).ok, expected, name + ' diagnostic validator');
  }
});

function typeDiagnostics(source) {
  const file = 'projection.ts';
  const options = { strict: true, noEmit: true, exactOptionalPropertyTypes: true };
  const host = ts.createCompilerHost(options);
  const readSource = host.getSourceFile.bind(host);
  host.getSourceFile = (name, version, ...rest) => name === file
    ? ts.createSourceFile(name, source, version)
    : readSource(name, version, ...rest);
  return ts.getPreEmitDiagnostics(ts.createProgram([file], options, host))
    .map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
}

test('recursive type declarations retain nested field checks under strict TypeScript', () => {
  const program = load('#Node:{id!:int, children:[...#Node], next?:#Node|null}');
  const declaration = program.types('#Node').declaration;
  assert.deepEqual(typeDiagnostics(declaration + `
const tree: Node = { id: 1, children: [{ id: 2, children: [] }], next: null };
// @ts-expect-error the child must supply an id
const missingId: Node = { id: 1, children: [{ children: [] }] };
// @ts-expect-error nested ids are numeric
const wrongId: Node = { id: 1, children: [], next: { id: "nested", children: [] } };
`), []);
});

test('large guarded recursive groups prepare without growing the JavaScript call stack', () => {
  const length = 600;
  const source = Array.from({length}, (_, index) =>
    `#N${index}: { next?: #N${(index + 1) % length} }`
  ).join('\n');
  const program = load(source);
  const validator = program.compile('#N0');
  assert.equal(validator.check({next:{next:{}}}), true);
  assert.equal(validator.check({next:{next:1}}), false);
  assert.equal(Object.keys(program.jsonSchema('#N0').$defs).length, length + 1);
  assert.match(program.types('#N0').declaration, /type N599 = \{ "next"\?: N0 \}/);

  const cyclic = {};
  cyclic.next = cyclic;
  assert.equal(validator.check(cyclic), false);
  assert.equal(validator.validate(cyclic).error.code, 'limit');
});

test('types preserve required and optional fields on pattern structs', () => {
  const schema = load('#Map: {[string]: int} & {id!: int, revision?: int}');
  const validate = schema.compile('#Map').check;
  assert.equal(validate({ id: 1, revision: 2, extension: 3 }), true);
  assert.equal(validate({}), false);

  const source = schema.types('#Map').declaration + `
const withId: Map = { id: 1, revision: 2, extension: 3 };
const withoutOptional: Map = { id: 1 };
// @ts-expect-error id is required
const missingId: Map = {};
// @ts-expect-error extension values must be numeric
const invalidExtension: Map = { id: 1, extension: "bad" };
`;
  assert.deepEqual(typeDiagnostics(source), []);
});

test('type generation optionally normalizes closed unions and combines selections', () => {
  const schema = load(`
#Entry: {kind: "observation", supersedes?: string, confidence?: int & >0} | {kind: "alias", target!: string}
#Batch: {entries!: [...#Entry], limit: *10 | int}
#Map: {kind: "map", values!: int} | {[string]: string}
openUnion: {kind: "open"} | {kind: "other", tag!: string}
`);
  const options = { normalizeUnions: true };
  const selected = schema.types(['#Entry', '#Batch'], options);
  assert.deepEqual(selected, schema.types(['#Batch', '#Entry'], options));
  assert.match(selected.declaration, /^export type Batch = /);
  assert.deepEqual(selected.runtimeOnly, [
    'default selection', 'exact object keys', 'integer and safe range', 'numeric bounds',
  ]);
  assert.doesNotMatch(schema.types('#Entry').declaration, /supersedes"\?: never/);
  assert.match(schema.types('#Entry', options).declaration, /supersedes"\?: never/);
  for (const name of ['#Map', 'openUnion']) {
    assert.deepEqual(schema.types(name, options), schema.types(name));
  }
  assert.throws(() => schema.types(['#Entry', '#Entry']), /Duplicate generated type Entry/);
  assert.throws(() => schema.types([]), CueError);
  const deferred = load('#Deferred: {source!: int, alias: source}');
  assert.throws(() => deferred.types(['#Deferred', '#Deferred']), /Duplicate generated type Deferred/);

  const access = `
function previous(entry: Entry): string | undefined {
  return entry.supersedes;
}
`;
  assert.match(typeDiagnostics(schema.types('#Entry').declaration + access).join(' '), /Property 'supersedes' does not exist/);
  assert.deepEqual(typeDiagnostics(selected.declaration + access + `
function target(batch: Batch): string[] {
  return batch.entries.map(entry => entry.kind === "alias" ? entry.target : entry.supersedes ?? "");
}
const alias: Entry = { kind: "alias", target: "ok" };
// @ts-expect-error the alias branch forbids supersedes
const forbidden: Entry = { kind: "alias", target: "ok", supersedes: "old" };
// @ts-expect-error exact optional properties also reject explicit undefined
const undefinedField: Entry = { kind: "alias", target: "ok", supersedes: undefined };
// @ts-expect-error alias requires target
const missing: Entry = { kind: "alias" };
`), []);
});

test('type declarations preserve schema names and escape reserved identifiers', () => {
  const schema = load(`
#Document: int
#Record: {empty!: {}}
#number: int
#class: string
config: bool
Document: string
`);
  assert.equal(schema.types('#Document').declaration, 'export type Document = number;\n');
  const names = ['#Record', '#number', '#class', 'config'];
  const { declaration } = schema.types(names);
  assert.equal(declaration, schema.types([...names].reverse()).declaration);
  assert.deepEqual(typeDiagnostics(declaration + `
const record: Record = { empty: {} };
// @ts-expect-error the nested struct is closed and empty
const invalid: Record = { empty: { unexpected: 1 } };
const count: $number = 1;
const text: $class = "name";
const flag: config = true;
`), []);
  assert.throws(() => schema.types(['#Document', 'Document']), /Duplicate generated type Document/);
});

test('normalized unions preserve assignment of objects with inherited members', () => {
  const schema = load('#Entry: {kind: "custom", "constructor"!: string} | {kind: "plain", value!: int}');
  const { declaration } = schema.types('#Entry', { normalizeUnions: true });
  const validator = schema.compile('#Entry');
  assert.equal(validator.check({ kind: 'plain', value: 1 }), true);
  assert.equal(validator.check({ kind: 'plain', value: 1, constructor: 'custom' }), false);
  assert.deepEqual(typeDiagnostics(declaration + `
const plain: Entry = { kind: "plain", value: 1 };
const custom: Entry = { kind: "custom", constructor: "value" };
`), []);
});

test('bounds type generation across normalized branches', () => {
  const variants = Array.from({ length: 48 }, (_, index) =>
    `{${JSON.stringify('x'.repeat(1000) + index)}!: string}`);
  const schema = load('#Wide: ' + variants.join(' | '));
  assert.match(schema.types('#Wide').declaration, /^export type Wide = /);
  assert.throws(() => schema.types('#Wide', { normalizeUnions: true }), error =>
    error instanceof CueError && error.diagnostic.code === 'limit');
});

test('completing external data leaves the source and reusable schema intact', () => {
  const app = load('config: {nested: {mode: *"auto" | string}}');
  const data = Object.freeze(JSON.parse('{"nested":{},"__proto__":{"safe":true}}'));
  Object.freeze(data.nested);
  const first = app.complete('config', data);
  assert.equal(first.ok, true);
  assert.equal(Object.getPrototypeOf(first.value), null);
  assert.equal(first.value.__proto__.safe, true);
  assert.equal(first.value.nested.mode, 'auto');
  assert.deepEqual(data.nested, {});
  first.value.nested.mode = 'changed';
  assert.equal(app.complete('config', data).value.nested.mode, 'auto');
  assert.equal(app.compile('config').check(data), false);
  assert.equal(app.complete('config', { nested: { mode: 'manual' } }).value.nested.mode, 'manual');
  assert.throws(() => app.complete('missing', data), CueError);

  const required = load('#Config: {name!: string, port: *8080 | int}');
  const missing = required.complete('#Config', {});
  assert.equal(missing.error.code, 'required');
  assert.deepEqual(missing.error.path, ['name']);
  const conflict = required.complete('#Config', { name: 1 });
  assert.equal(conflict.error.code, 'conflict');
  assert.deepEqual(conflict.error.sources.map(source => source.file), ['<input>', '<data>']);
});

test('completion rejects non-JSON data and bounds traversal without invoking accessors', () => {
  const app = load('#Config: _');
  const getter = {
    get value() { throw new Error('completion invoked an accessor'); },
  };
  const cyclic = {};
  cyclic.self = cyclic;
  const shared = { value: 1 };
  assert.equal(app.complete('#Config', { left: shared, right: shared }).ok, true);
  let deep = {};
  for (let i = 0; i <= 96; i++) deep = { next: deep };
  for (const [input, code, path] of [
    [getter, 'type', ['value']],
    [cyclic, 'cycle', ['self']],
    [{ x: [,,] }, 'type', ['x', 0]],
    [{ x: Infinity }, 'type', ['x']],
    [{ x: 9007199254740992 }, 'type', ['x']],
    [{ x: undefined }, 'type', ['x']],
    [{ x: new Date() }, 'type', ['x']],
    [{ x: '\ud800' }, 'type', ['x']],
    [{ ['x'.repeat(600_000)]: 'x'.repeat(600_000) }, 'limit', null],
    [{ x: Array(250_000).fill(0) }, 'limit', null],
    [deep, 'limit', null],
  ]) {
    const result = app.complete('#Config', input);
    assert.equal(result.ok, false, code);
    assert.equal(result.error.code, code);
    if (path) assert.deepEqual(result.error.path, path);
  }
});

test('completion bounds comparisons through omitted optional fields', () => {
  const chain = name => Array.from({ length: 100 }, (_, i) =>
    `#${name}${i}: {next?: ${i === 0 ? 'int' : '#' + name + (i - 1)}}`).join('\n');
  const app = load(chain('A') + '\n' + chain('B') + '\n#Config: #A99 | #B99');
  const result = app.complete('#Config', {});
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'limit');
  assert.ok(result.error.path.every(part => part === 'next'));
});

test('static selectors retain label spans and concrete references work through completion', () => {
  const source = '#Config: {host!: string, options: {"http-port": 8080}, port: options."http-port"}';
  const ast = parse(source);
  const ref = ast.declarations[0].value.declarations[2].value;
  assert.equal(ref.kind, 'reference');
  assert.equal(ref.name, 'options');
  const [selector] = ref.selectors;
  assert.equal(selector.name, 'http-port');
  assert.equal(source.slice(selector.span.start, selector.span.end), '"http-port"');

  const app = load(source);
  const result = app.complete('#Config', { host: 'localhost' });
  assert.equal(result.ok, true);
  assert.equal(result.value.port, 8080);
  assert.equal(app.compile('#Config').check(result.value), true);
  assert.equal(app.complete('#Config', { host: 'localhost', port: 9000 }).error.code, 'conflict');
  assert.match(app.types('#Config').declaration, /"port": 8080/);

  const layered = load([
    { file: 'config.cue', text: 'package demo\nout: {port: config.port}' },
    { file: 'defaults.cue', text: 'package demo\nconfig: {port: 8080}' },
  ]);
  assert.equal(layered.exportJson('out'), '{"port":8080}');
});

test('local field reference depth and selector length are bounded', () => {
  const chain = Array.from({ length: 100 }, (_, i) => `f${i}: ${i === 99 ? '1' : 'f' + (i + 1)}`).join(', ');
  for (const source of [`x: {${chain}}`, 'x: root' + '.a'.repeat(97)]) {
    assert.throws(() => load(source), error => error instanceof CueError && error.diagnostic.code === 'limit');
  }
});

test('completion resolves deferred sibling fields independently on each call', () => {
  const schema = load('#Config: {input!: int, output: input, echo: output}');
  for (const input of [1, 4]) {
    const result = schema.complete('#Config', { input });
    assert.equal(result.ok, true);
    assert.equal(result.value.output, input);
    assert.equal(result.value.echo, input);
  }
  const conflict = schema.complete('#Config', { input: 1, output: 2 });
  assert.equal(conflict.error.code, 'conflict');
  assert.deepEqual(conflict.error.path, ['output']);
  const compiled = schema.compile('#Config');
  assert.equal(compiled.check({ input: 4, output: 4, echo: 4 }), true);
  assert.equal(compiled.check({ input: 4, output: 4, echo: 1 }), false);
  assert.match(schema.types('#Config').declaration, /"echo": number/);
  assert.ok(schema.types('#Config').runtimeOnly.includes('field alias equality'));

  const authored = load('#Config: {input: int, output: input} & {input: 3}');
  assert.equal(authored.compile('#Config').check({ input: 3, output: 3 }), true);
  assert.equal(authored.compile('#Config').check({ input: 3, output: 4 }), false);
  assert.match(authored.types('#Config').declaration, /"output": 3/);
});

test('deferred preparation bounds nested map patterns without a concrete input path', () => {
  const maps = Array.from({ length: 100 }, (_, i) =>
    `#Map${i}: {[string]: ${i === 0 ? 'int' : '#Map' + (i - 1)}}`).join('\n');
  const app = load(maps + '\n#Config: {source: int, copy: source}');
  assert.throws(() => app.compile('#Map99'), error =>
    error instanceof CueError && error.diagnostic.code === 'limit' && /deferred reference nesting/.test(error.message));
});

test('decimal syntax retains float kind, even when its JS value is integral', () => {
  const ast = parse('x: 1.0\ny: >=.25');
  assert.equal(ast.declarations[0].value.decimal, true);
  assert.equal(ast.declarations[0].value.value, 1);
  assert.equal(ast.declarations[1].value.value, 0.25);

  const app = load('#D: {rate!: float & >=.25, fixed: 1.0}');
  const types = app.types('#D');
  assert.match(types.declaration, /"rate": number/);
  assert.match(types.declaration, /"fixed": 1/);
  assert.deepEqual(types.runtimeOnly, ['CUE float kind', 'exact object keys', 'numeric bounds']);
});

test('JSON Schema export matches compiled validation on decoded JSON', async () => {
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const schema = load(`
#Record: { kind!: "item", name!: string & =~"^[a-z]+$", n!: int & >.5, rate?: float & <=0.9, pair!: [string, int], entries!: [...int], forbidden?: (string & int) } | {kind!: "map", data!: {[string]: number}}
#Any: _
open: { x!: int }
#Default: *"auto" | string
#Pattern: string & =~"[^\\\\x{20}]" & =~"^[a-z]+$"
#Float: float & >=0.1
#Empty: []
`);
  const ajv = new Ajv2020({ strict: false, ownProperties: true });
  for (const [name, cases] of [
    ['#Record', [
      {kind:'item', name:'abc', n:1, pair:['a',1], entries:[]},
      {kind:'item', name:'abc', n:1, rate:0.9, pair:['a',1], entries:[2]},
      {kind:'item', name:'abc', n:0, pair:['a',1], entries:[]},
      {kind:'item', name:'abc', n:1, pair:['a'], entries:[]},
      {kind:'item', name:'abc', n:1, pair:['a',1,2], entries:[]},
      {kind:'item', name:'abc', n:1, pair:['a',1], entries:[], forbidden:1},
      {kind:'item', name:'ABC', n:1, pair:['a',1], entries:[]},
      {kind:'item', name:'abc', n:1, rate:1, pair:['a',1], entries:[]},
      {kind:'item', name:'abc', n:1, pair:['a',1], entries:[], extra:true},
      {kind:'map', data:{a:0.25,b:1}},
      {kind:'map', data:{a:'bad'}},
      {kind:'map', data:{a:1e20}},
      {kind:'map'},
    ]],
    ['#Any', [null, [], { nested: [true, 0.4] }, { nested: [1e20] }, '\\ud800', '😀']],
    ['open', [{x:1, extra:0.5}, {x:1, extra:1e20}, {}, {x:1.5}]],
    ['#Default', ['auto', 'manual', 1]],
    ['#Pattern', ['abc', 'abc\\n', 'a b', 'A', '😀', '\\ud800']],
    ['#Float', [0.1, 0.9, 1, 0.01, 1e20]],
    ['#Empty', [[], [1], {}]],
  ]) {
    const first = schema.jsonSchema(name);
    assert.equal(JSON.stringify(first), JSON.stringify(schema.jsonSchema(name)));
    const check = schema.compile(name).check;
    const validate = ajv.compile(first);
    for (const value of cases) {
      assert.equal(validate(value), check(value), `${name}: ${JSON.stringify(value)}`);
    }
  }
});

test('numeric bases and multipliers preserve source spans, integer kind, and resource limits', () => {
  const text = 'mask: -0x_Ff\ncapacity: 1.125Ki\nthreshold: >=.0009765625Ki';
  const ast = parse(text, 'numbers.cue');
  const mask = ast.declarations[0].value;
  const capacity = ast.declarations[1].value;
  const threshold = ast.declarations[2].value;
  assert.equal(mask.value, -255);
  assert.equal(capacity.value, 1152);
  assert.equal(mask.decimal, undefined);
  assert.equal(capacity.decimal, undefined);
  assert.equal(threshold.value, 1);
  assert.equal(text.slice(mask.span.start, mask.span.end), '-0x_Ff');
  assert.equal(text.slice(capacity.span.start, capacity.span.end), '1.125Ki');

  for (const form of ['0x' + '0'.repeat(512), '0.' + '0'.repeat(512) + 'Ki']) {
    assert.throws(() => parse('x: ' + form), error =>
      error instanceof CueError && error.diagnostic.code === 'limit');
  }
  assert.equal(parse('x: 9.007199254740992P').declarations[0].value.value, 9007199254740992n);
});

test('close() marks an outer struct, preserving optional fields, source locations and nested openness', () => {
  const source = 'base: {settings: {mode: *"auto" | string}, note?: string}\nconfig: close(base)';
  const parsed = parse(source);
  const call = parsed.declarations[1].value;
  assert.equal(call.kind, 'close');
  assert.equal(source.slice(call.span.start, call.span.end), 'close(base)');
  assert.equal(call.value.kind, 'reference');

  const program = load(source);
  const validator = program.compile('config');
  const valid = { settings: { mode: 'auto', level: 1 } };
  assert.equal(validator.check(valid), true);
  assert.equal(validator.validate(valid).ok, true);
  const invalid = { ...valid, unexpected: 1 };
  const checked = validator.validate(invalid);
  assert.equal(validator.check(invalid), false);
  assert.equal(checked.ok, false);
  assert.deepEqual(checked.error.path, ['unexpected']);
  assert.equal(checked.error.sources[0].line, 2);

  const completed = program.complete('config', { settings: { level: 1 } });
  assert.equal(completed.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), valid);
  assert.equal(program.complete('config', invalid).ok, false);
  // Closing the alias must not mutate the source struct.
  assert.equal(program.compile('base').check(invalid), true);
});

test('close() keeps unsupported closure provenance explicit and bounds nested calls', () => {
  for (const source of [
    'x: close(*close({a: 1}) | {b: 2})',
    '#T: {n: {a: 1}}\nx: close(*#T | {b: 2})',
    'close: 1\nx: close({a: 1})',
    'x: close(_)',
  ]) {
    assert.throws(() => load(source), error => error instanceof CueError && error.diagnostic.code === 'unsupported');
  }
  assert.throws(() => load('x: ' + 'close('.repeat(100) + '{}' + ')'.repeat(100)),
    error => error instanceof CueError && error.diagnostic.code === 'limit');
  assert.throws(() => load('x: close({}, {})'), CueError);
});

test('close() rejects references needing deferred closure and bounds package alias provenance', () => {
  for (const source of [
    'x: {base: {a: 1}, copy: close(base)} & {base: {b: 1}}',
    '#T: {a: {n: {x: 1}}, b: close(a)}\nx: #T & {b: {n: {extra: 1}}}',
  ]) {
    assert.throws(() => load(source), error =>
      error instanceof CueError && error.diagnostic.code === 'unsupported' &&
      /unqualified package field/.test(error.message));
  }

  assert.throws(() => load('base: {item: {a: 1}, copy: close(base.item)}'),
    error => error instanceof CueError && error.diagnostic.code === 'unsupported' && /deferred closure/.test(error.message));

  const lines = ['item0: close({})'];
  for (let index = 1; index < 1000; index++) lines.push(`item${index}: close(item${index - 1})`);
  const result = load(lines.join('\n')).compile('item999').validate({ extra: true });
  assert.equal(result.ok, false);
  assert.equal(result.error.sources.length, 16);
  assert.equal(result.error.sources[0].line, 1000);
});

test('multiline strings retain UTF-16 spans and use the closing line for separator checks', () => {
  const text = 'message: #"""\r\n  😀\r\n  """#\r\nnext: 3';
  const ast = parse(text, 'strings.cue');
  const message = ast.declarations[0].value;
  assert.equal(message.value, '😀');
  assert.deepEqual(message.span, { file: 'strings.cue', start: 9, end: text.indexOf('\r\nnext'), line: 1, column: 10 });
  assert.equal(ast.declarations[1].span.line, 4);
  assert.throws(() => parse('message: """\n  😀\n  """ next: 3'), error =>
    error instanceof CueError && error.diagnostic.code === 'syntax' &&
    error.diagnostic.sources[0].line === 3 && error.diagnostic.sources[0].column === 7);
});

test('string parsing preserves interpolation spans and bounds delimiter handling', () => {
  for (const text of [String.raw`x: "a\(1)b"`, String.raw`x: #"a\#(1)b"#`]) {
    const expression = parse(text).declarations[0].value;
    assert.equal(expression.kind, 'interpolation');
    const [before, operand, after] = expression.parts;
    assert.equal(before, 'a');
    assert.equal(after, 'b');
    assert.equal(operand.kind, 'literal');
    assert.equal(operand.value, 1);
    assert.equal(text.slice(operand.span.start, operand.span.end), '1');
    assert.equal(text.slice(expression.span.start, expression.span.end), text.slice(3));
  }

  for (const text of [String.raw`x: '\xFG'`, String.raw`x: #"\##n"#`]) {
    assert.throws(() => parse(text), CueError);
  }

  const hashes = '#'.repeat(50_000);
  const body = 'prefix"' + hashes.slice(1) + 'suffix';
  const text = 'x: ' + hashes + '"' + body + '"' + hashes;
  assert.equal(parse(text).declarations[0].value.value, body);
  assert.throws(() => parse(text.slice(0, -1)), CueError);
  assert.throws(() => parse('x: ' + '#'.repeat(1_000_001)), error =>
    error instanceof CueError && error.diagnostic.code === 'limit');
});

test('bottom has source provenance and projects to validators, never, and a false schema', () => {
  const source = '#Impossible: _|_\nconfig: #Impossible | 1';
  const file = 'bottom.cue';
  const parsed = parse(source, file);
  const bottom = parsed.declarations[0].value;
  assert.equal(bottom.kind, 'bottom');
  assert.equal(source.slice(bottom.span.start, bottom.span.end), '_|_');

  const program = load([{ file, text: source }]);
  assert.deepEqual(program.evaluate('config'), { ok: true, value: 1 });
  assert.equal(program.evaluate().error.code, 'conflict');
  assert.deepEqual(program.evaluate('#Impossible').error.sources, [bottom.span]);
  const validator = program.compile('#Impossible');
  assert.equal(validator.check(null), false);
  assert.equal(validator.validate(null).error.code, 'conflict');
  assert.deepEqual(validator.validate(null).error.sources, [bottom.span]);
  assert.equal(program.complete('#Impossible', null).ok, false);
  assert.equal(program.types('#Impossible').declaration, 'export type Impossible = never;\n');
  assert.deepEqual(program.jsonSchema('#Impossible').allOf, [false]);

  const derived = load('#Impossible: 1 & 2\nconfig: 3');
  assert.equal(derived.evaluate().error.code, 'conflict');
  assert.equal(derived.evaluate('config').value, 3);
  assert.equal(derived.compile('#Impossible').check(1), false);
});

test('explicitly forbidden optional fields project to optional never', () => {
  const program = load('#Shape: {kind: "other", blocked?: _|_} | {kind: "known", blocked!: int}');
  const { declaration } = program.types('#Shape');
  assert.match(declaration, /"blocked"\?: never/);
  assert.deepEqual(typeDiagnostics(declaration + `
const other: Shape = { kind: "other" };
const known: Shape = { kind: "known", blocked: 1 };
function read(input: Shape): number | undefined { return input.blocked; }
// @ts-expect-error the other branch forbids blocked
const invalid: Shape = { kind: "other", blocked: 1 };
// @ts-expect-error exact optional properties reject explicit undefined
const undefinedValue: Shape = { kind: "other", blocked: undefined };
`), []);
});

test('forbidden Object member names remain runtime-only for TypeScript', () => {
  const program = load('#Shape: {"constructor"?: {bad: _|_}, "toString"?: [_|_], name!: string}');
  const types = program.types('#Shape');
  assert.ok(types.runtimeOnly.includes('forbidden own Object members'));
  assert.deepEqual(typeDiagnostics(types.declaration + '\nconst value: Shape = { name: "test" };'), []);
  const validator = program.compile('#Shape');
  assert.equal(validator.check({ name: 'test' }), true);
  assert.equal(validator.check({ name: 'test', constructor: null }), false);
  assert.equal(validator.check({ name: 'test', toString: 'value' }), false);
});

test('bottom projections do not require unresolved sibling data in impossible shapes', () => {
  const program = load(`
#Alias: {base: _|_, copy: base}
#Deferred: {base: int, copy: base, impossible: _|_}
#Shape: {id!: int, forbidden?: #Deferred}
config: 1
`);
  for (const name of ['#Alias', '#Deferred']) {
    const validator = program.compile(name);
    assert.equal(validator.check({}), false);
    assert.equal(validator.validate({}).error.code, 'conflict');
    assert.equal(program.complete(name, {}).ok, false);
    assert.deepEqual(program.jsonSchema(name).allOf, [false]);
  }

  const validator = program.compile('#Shape');
  assert.equal(validator.check({ id: 1 }), true);
  assert.equal(validator.check({ id: 1, forbidden: { base: 1, copy: 1 } }), false);
  assert.match(program.types('#Shape').declaration, /"forbidden"\?: never/);
  assert.equal(program.evaluate('config').value, 1);
});

test('deferred preparation shares viability checks across nested choices', () => {
  const depth = 60;
  const values = Array(5_000).fill(1);
  const source = '#Deferred: {base: int, copy: base}\nconfig: ' +
    '{a:'.repeat(depth) + JSON.stringify(values) + '}'.repeat(depth);
  let input = values;
  for (let index = 0; index < depth; index++) input = { a: input };

  assert.equal(load(source).compile('config').check(input), true);
});

test('named fields retain pattern provenance and required TypeScript members', () => {
  const schema = [
    '#Stats: {',
    '  [string]: int',
    '  [string]: >=0',
    '  count!: <=10',
    '  forbidden?: string',
    '}',
  ].join('\n');
  const program = load([{ file: 'stats.cue', text: schema }]);
  const validator = program.compile('#Stats');
  assert.equal(validator.check({ count: 0, other: 2 }), true);
  const negative = validator.validate({ count: -1 });
  assert.deepEqual(negative.error.path, ['count']);
  assert.ok(negative.error.sources.some(span => span.file === 'stats.cue' && span.line === 3));
  assert.equal(validator.check({ count: 1, forbidden: 1 }), false);
  const output = program.types('#Stats');
  assert.match(output.declaration, /"count": number/);
  assert.match(output.declaration, /"forbidden"\?: never/);
  assert.deepEqual(typeDiagnostics(output.declaration + `
const ok: Stats = { count: 1, extra: 2 };
// @ts-expect-error count is required
const missing: Stats = { extra: 2 };
// @ts-expect-error extra properties must be numeric
const invalid: Stats = { count: 1, extra: "two" };
// @ts-expect-error the explicit optional constraint conflicts with the pattern
const forbidden: Stats = { count: 1, forbidden: 2 };
`), []);
});

test('unsupported recursive universal pattern evaluation is bounded', () => {
  assert.throws(() => load('x: {[string]: a, a: 1, b: int}'), error =>
    error instanceof CueError && error.diagnostic.code === 'cycle');
});

test('universal constraints compose with named fields across package files', () => {
  const sources = [
    { file: 'limits.cue', text: 'package app\n[string]: int\n[string]: >=0' },
    { file: 'config.cue', text: 'package app\nquota: 16\ncopy: quota' },
  ];
  const expected = '{"copy":16,"quota":16}';
  assert.equal(load(sources).exportJson(), expected);
  assert.equal(load([...sources].reverse()).exportJson(), expected);
  const pattern = { file: 'more.cue', text: 'package app\n[string]: <=10' };
  assert.equal(load([...sources, pattern]).evaluate('quota').error.code, 'conflict');
});

test('selective label patterns retain known TypeScript fields and report dynamic constraints', () => {
  const model = load('#Item: {[=~"^x"]: int, x?: >=2, name!: string}');
  const { declaration, runtimeOnly } = model.types('#Item');
  assert.equal(declaration, 'export type Item = { "name": string; "x"?: number; [key: string]: unknown };\n');
  assert.ok(runtimeOnly.includes('selective field patterns'));
  const invalid = model.compile('#Item').validate({ name: 'ok', xy: 'bad' });
  assert.equal(invalid.ok, false);
  assert.deepEqual(invalid.error.path, ['xy']);
  assert.equal(invalid.error.sources[0].column, 19);
});

test('selective label matching rejects unsupported syntax and charges key work', () => {
  for (const source of [
    '#D: {[string & <"m"]: int}',
    '#D: {[*"x" | "z"]: int}',
    '#D: {[=~"(?P<label>x)"]: int}',
    '#D: {[=~"(?=x)x"]: int}',
  ]) {
    assert.throws(() => load(source), (error) => error.diagnostic?.code === 'unsupported', source);
  }
  const rules = Array.from({ length: 42 }, (_, i) => '[=~"^key' + i + '"]: int');
  const program = load('data: {' + rules.join(', ') + '}');
  const validator = program.compile('data');
  const expensive = { ['x'.repeat(300_000)]: 1 };
  assert.equal(validator.check(expensive), false);
  const result = validator.validate(expensive);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'limit');
  assert.equal(program.complete('data', expensive).error.code, 'limit');
});

test('compound label predicates bound syntax, external completion, and both validator paths', () => {
  const input = { ['x'.repeat(300_000)]: 1 };
  const union = (count) => Array.from({ length: count }, (_, i) => '!= "x' + i + '"').join(' & ');
  const source = 'data: { [' + union(41) + ']: int }';
  const program = load(source);
  const shape = program.compile('data');
  assert.equal(shape.check(input), false);
  assert.equal(shape.validate(input).error.code, 'limit');
  assert.equal(program.complete('data', input).error.code, 'limit');
  assert.throws(() => load('data: { [' + union(65) + ']: int }'), (error) => error.diagnostic?.code === 'limit');
});

test('dynamic label AST spans, lexical scope, and generated fields stay distinct', () => {
  const source = '#D: {key: "field", (key)!: int, ("maybe")?: bool}';
  const ast = parse(source, 'schema.cue');
  const [definition] = ast.declarations;
  const dynamic = definition.value.declarations[1];
  assert.equal(dynamic.kind, 'dynamicField');
  assert.equal(source.slice(dynamic.label.span.start, dynamic.label.span.end), 'key');
  assert.equal(dynamic.label.span.file, 'schema.cue');
  assert.equal(dynamic.presence, 'required');
  const program = load(source);
  assert.equal(program.types('#D').declaration, 'export type D = { "field": number; "key": "field"; "maybe"?: boolean };\n');
  assert.equal(program.compile('#D').check({ key: 'field', field: 1 }), true);
  assert.equal(program.compile('#D').check({ key: 'field' }), false);
  assert.throws(() => load('x: {("only"): 1, b: only}'), (error) => error.diagnostic?.code === 'reference');
});

test('labels requiring an unsupported late dependency fail explicitly', () => {
  const candidate = load('x: {(key): 1, key: "a" | "b"}');
  assert.equal(candidate.evaluate('x').error.code, 'incomplete');
  for (const source of [
    'x: {(key): 1, key: *"a" | string}',
    'x: {(key): 1, key?: "a"}',
    'x: {(1): 1}',
    'x: {(_): 1}',
    'x: {(null): 1}',
    'x: {(key): 1, key: string} & {key: "a"}',
    '#D: {key!: string, (key): int}',
    'x: {key: "key", (key): string}',
  ]) {
    assert.throws(() => load(source), (error) => error.diagnostic?.code === 'unsupported', source);
  }
  assert.throws(() => load('x: {(key): 1, key: other, other: key}'), (error) => error.diagnostic?.code === 'cycle');
});

test('reused long dynamic label values consume the shared analysis budget', () => {
  const key = JSON.stringify('x'.repeat(32_000));
  const fields = '(#Key): 1, '.repeat(300);
  assert.throws(
    () => load('#Key: ' + key + '\nx: {' + fields + '}'),
    (error) => error.diagnostic?.code === 'limit',
  );
});

test('bracket selection retains index source spans and rejects unresolved or cyclic projections', () => {
  const source = 'x: rows[1]["key"]';
  const [field] = parse(source, 'schema.cue').declarations;
  assert.equal(field.value.kind, 'reference');
  assert.deepEqual(field.value.selectors.map((selector) => [
    source.slice(selector.span.start, selector.span.end),
    selector.index.value,
  ]), [['[1]', 1], ['["key"]', 'key']]);

  for (const source of [
    'a: [1, ...int]\nx: a[1]',
    'a: [{b: 1}]\nx: a[0]',
    'a: [a[0]]\nx: a[0]',
    'x: [1]' + '[0]'.repeat(100),
  ]) {
    assert.throws(() => load(source), CueError, source);
  }
});

test('list slices retain bound locations and charge copied prefix elements', () => {
  const source = 'x: items[1:][0]';
  const [field] = parse(source, 'slice.cue').declarations;
  const [slice] = field.value.selectors;
  assert.equal(slice.kind, 'slice');
  assert.equal(source.slice(slice.span.start, slice.span.end), '[1:]');
  assert.equal(source.slice(slice.start.span.start, slice.start.span.end), '1');
  assert.equal(slice.end, undefined);
  const large = '#L: [' + '1,'.repeat(5_000) + ']\nx: #L' + '[:]'.repeat(70);
  assert.throws(() => load(large), (error) => error.diagnostic?.code === 'limit');
});

test('arithmetic AST retains operator coordinates and bounds numeric and string work', () => {
  const source = 'x: -2 + 3*4';
  const [field] = parse(source, 'arithmetic.cue').declarations;
  assert.equal(field.value.kind, 'arithmetic');
  assert.equal(field.value.first.value, -2);
  const [sum] = field.value.terms;
  assert.equal(source.slice(sum.span.start, sum.span.end), '+');
  assert.equal(sum.span.file, 'arithmetic.cue');
  assert.equal(sum.value.terms[0].op, '*');

  for (const text of [
    'x: ' + '1e-300*'.repeat(6) + '1',
    'x: ' + '-'.repeat(100) + '1',
    '#Part: ' + JSON.stringify('x'.repeat(25_000)) + '\nx: ' + '#Part + '.repeat(45) + '#Part',
  ]) {
    assert.throws(() => load(text), (error) => error.diagnostic?.code === 'limit', text.slice(0, 80));
  }
});

test('comparison parsing retains operator spans and analysis bounds repeated operand work', () => {
  const source = 'x: 1 + 2 <= 3 == true';
  const comparison = parse(source, 'comparisons.cue').declarations[0].value;
  assert.equal(comparison.kind, 'comparison');
  assert.equal(comparison.first.kind, 'arithmetic');
  assert.deepEqual(comparison.terms.map(({ op, span }) => [op, source.slice(span.start, span.end), span.column]),
    [['<=', '<=', 10], ['==', '==', 15]]);

  const long = 'a'.repeat(100_000);
  const comparisons = Array.from({ length: 100 }, (_, index) => `x${index}: text == text`).join('\n');
  assert.throws(() => load(`text: "${long}"\n${comparisons}`), (error) =>
    error instanceof CueError && error.diagnostic.code === 'limit');
});

test('logical tokens and negation preserve precedence, source spans and nesting limits', () => {
  const source = 'x: !false || true && 1 < 2';
  const result = parse(source, 'logic.cue').declarations[0].value;
  assert.equal(result.kind, 'logicalOr');
  const [left, right] = result.values;
  assert.equal(left.kind, 'not');
  assert.equal(source.slice(left.span.start, left.span.end), '!false');
  assert.equal(right.kind, 'logicalAnd');
  assert.equal(right.values[1].kind, 'comparison');
  assert.throws(() => parse('x: ' + '!'.repeat(100) + 'true'), (error) =>
    error instanceof CueError && error.diagnostic.code === 'limit');
});

test('comprehension clauses retain source locations and share the analysis budget', () => {
  const source = 'items: [for i, value in [1] let n = value+1 if n>1 {i+n}]';
  const expression = parse(source, 'comprehension.cue').declarations[0].value;
  assert.equal(expression.kind, 'comprehensionList');
  const item = expression.prefix[0];
  assert.equal(item.kind, 'comprehension');
  assert.deepEqual(item.clauses.map(({ kind, span }) => [kind, span.file, span.column]),
    [['for', 'comprehension.cue', 9], ['let', 'comprehension.cue', 29], ['if', 'comprehension.cue', 45]]);

  const items = Array(100).fill('1').join(',');
  assert.throws(() => load(`xs: [${items}]\nout: [for a in xs for b in xs for c in xs {a+b+c}]`), (error) =>
    error instanceof CueError && error.diagnostic.code === 'limit');
});

test('struct comprehensions expose their declarations and bound expansion work', () => {
  const source = 'x: {if true {value: 1}}';
  const declaration = parse(source, 'generated.cue').declarations[0].value.declarations[0];
  assert.equal(declaration.kind, 'comprehension');
  assert.equal(declaration.span.file, 'generated.cue');
  assert.equal(source.slice(declaration.span.start, declaration.span.end), 'if true {value: 1}');
  assert.equal(declaration.body.declarations[0].name, 'value');

  const items = Array(100).fill('1').join(',');
  assert.throws(() => load(`xs: [${items}]\nx: {for a in xs for b in xs for c in xs {value: a+b+c}}`),
    (error) => error instanceof CueError && error.diagnostic.code === 'limit');
});

test('generated pattern matching consumes the shared semantic work budget', () => {
  const iterations = Array(220).fill('1').join(',');
  const fields = Array.from({length: 550}, (_, index) => `item${index}: 1`).join(',');
  const source = `x: {for value in [${iterations}] {[=~"^item"]: >=value}, ${fields}}`;
  assert.throws(() => load(source), (error) =>
    error instanceof CueError && error.diagnostic.code === 'limit' && /semantic work/.test(error.message));

  const universalIterations = Array(300).fill('1').join(',');
  const universalFields = Array.from({length: 1000}, (_, index) => `item${index}: 1`).join(',');
  const conflicting = `x: {for value in [${universalIterations}] {[string]: false}, ${universalFields}}`;
  assert.throws(() => load(conflicting), (error) =>
    error instanceof CueError && error.diagnostic.code === 'limit' && /semantic work/.test(error.message));
});

test('closed comprehension embeddings consume the shared expansion budget', () => {
  const items = Array(60).fill('1').join(',');
  const source = `x: {for a in [${items}] for b in [${items}] for c in [${items}] {close({first: a, second: b, third: c})}}`;
  assert.throws(() => load(source), (error) =>
    error instanceof CueError && error.diagnostic.code === 'limit' && /semantic work/.test(error.message));
});

test('the import AST preserves aliases, groups and definition selectors', () => {
  const source = `package root
import (
  other "example.test/repo/other:shared"
  "example.test/repo/numbers"
)
#Value: other.#Value & numbers.maximum
`;
  const ast = parse(source, 'root.cue');
  assert.deepEqual(ast.imports.map(({ path, alias, span }) => [path, alias, span.file, span.line]), [
    ['example.test/repo/other:shared', 'other', 'root.cue', 3],
    ['example.test/repo/numbers', undefined, 'root.cue', 4],
  ]);
  assert.equal(ast.declarations[0].value.values[0].selectors[0].definition, true);
});

test('loading uses one lookup per package and keeps import names private to their file', () => {
  const requests = [];
  const shared = [{ file: 'common.cue', text: 'package common\n#Port: int & >=1 & <=65535\nbase: 80' }];
  const resolveImport = (request) => {
    requests.push(request);
    return shared;
  };
  const files = [
    { file: 'server.cue', text: 'package root\nimport p "example.test/app/common"\n#Server: {port!: p.#Port}\nport: p.base' },
    { file: 'metrics.cue', text: 'package root\nimport p "example.test/app/common:common"\nmetrics: port+p.base' },
    { file: 'local.cue', text: 'package root\np: {base: 81}\nlocal: p.base' },
  ];
  const program = load(files, { resolveImport });
  assert.deepEqual(requests, [{ location: 'example.test/app/common', packageName: 'common' }]);
  assert.equal(program.exportJson('local'), '81');
  assert.equal(program.exportJson('metrics'), '160');
  const { check, validate } = program.compile('#Server');
  assert.equal(check({ port: 443 }), true);
  const bad = validate({ port: 0 });
  assert.equal(bad.ok, false);
  assert.ok(bad.error.sources.some(({ file }) => file === 'common.cue'));
  assert.throws(
    () => load([...files, { file: 'undeclared.cue', text: 'package root\nleak: p.#Port' }], { resolveImport }),
    (error) => error instanceof CueError && error.diagnostic.code === 'reference' && error.diagnostic.sources[0].file === 'undeclared.cue',
  );
});

test('the import graph bounds source files, resolves cycles and diagnoses invalid resolver results', () => {
  const entry = 'import dep "example.test/root/dep"\nx: dep.value';
  const catches = (code, text) => (error) =>
    error instanceof CueError && error.diagnostic.code === code && error.message.includes(text);
  assert.throws(() => load(entry), catches('reference', 'Unable to resolve'));
  for (const [sources, code, message] of [
    [[], 'reference', 'empty package'],
    [[{ file: 'wrong.cue', text: 'package different\nvalue: 1' }], 'reference', 'must declare package dep'],
    [[{ file: 'cycle.cue', text: 'package dep\nimport dep "example.test/root/dep:dep"\nvalue: dep.value' }], 'cycle', 'Cyclic CUE import'],
    [[{ file: 'large.cue', text: 'package dep\n//' + 'x'.repeat(1_000_000) }], 'limit', 'source limit'],
  ]) {
    assert.throws(() => load(entry, { resolveImport: () => sources }), catches(code, message));
  }

  const files = Array.from({ length: 64 }, (_, index) => ({ file: `part-${index}.cue`, text: 'package dep\nvalue: 1' }));
  assert.throws(() => load(entry, { resolveImport: () => files }), catches('limit', 'source limit'));
  assert.throws(() => load('import "math"\nx: math.Pi'), catches('unsupported', 'standard-library package'));
});

test('builtin calls retain argument spans and bound string work', () => {
  const declaration = parse('n: __len("é🙂",)', 'length.cue').declarations[0];
  assert.equal(declaration.value.kind, 'builtin');
  assert.equal(declaration.value.name, 'len');
  assert.equal(declaration.value.predeclared, true);
  assert.equal(declaration.value.arguments[0].span.file, 'length.cue');
  assert.equal(declaration.value.arguments[0].span.column, 10);
  const text = 'é'.repeat(126_000);
  assert.throws(() => load(`a: "${text}"\nx: len(a)+len(a)`), (error) =>
    error instanceof CueError && error.diagnostic.code === 'limit' && /semantic work/.test(error.message));
});

test('standard string calls keep qualified AST spans and do not use the host resolver', () => {
  const source = 'import s "strings"\nx: s.Split("é🙂", "")[1]';
  const ast = parse(source, 'library.cue');
  const expression = ast.declarations[0].value;
  assert.equal(expression.kind, 'selection');
  assert.equal(expression.value.kind, 'call');
  assert.equal(expression.value.callee.name, 's');
  assert.equal(expression.value.callee.selectors[0].name, 'Split');
  assert.equal(expression.value.arguments[0].span.file, 'library.cue');
  const program = load(source, { resolveImport: () => assert.fail('standard package reached the host resolver') });
  assert.equal(program.exportJson('x'), '"🙂"');
  assert.throws(() => load('import "strings"\nx: strings.ToUpper("abc")'), (error) =>
    error instanceof CueError && error.diagnostic.code === 'unsupported' && /ToUpper/.test(error.message));
});

test('string computations and compiled content predicates bound their work', () => {
  for (const source of [
    'import "strings"\nx: strings.Repeat("xxx", 400000)',
    'import "strings"\nx: strings.Replace(strings.Repeat("x", 20000), "", strings.Repeat("y", 100), -1)',
    'import "strings"\nx: strings.Join([strings.Repeat("x", 600000), strings.Repeat("y", 600000)], "")',
  ]) {
    assert.throws(() => load(source), (error) => error instanceof CueError && error.diagnostic.code === 'limit', source);
  }

  const needle = 'x'.repeat(1500);
  const validator = load(`import "strings"\n#Schema: {word!: strings.Contains("${needle}")}`).compile('#Schema');
  const input = { word: 'z'.repeat(10000) + needle };
  assert.equal(validator.check(input), false);
  const diagnostic = validator.validate(input);
  assert.equal(diagnostic.ok, false);
  assert.equal(diagnostic.error.code, 'limit');
  assert.deepEqual(diagnostic.error.path, ['word']);
});


test('compiled sibling bounds charge the same work in checks and diagnostics', () => {
  const validator = load('#Windows: [...{start!: int, end!: >=start}]').compile('#Windows');
  const row = {start: 1, end: 2};
  const fits = Array(60_000).fill(row);
  assert.equal(validator.check(fits), true);
  assert.deepEqual(validator.validate(fits), {ok: true});

  const large = Array(63_000).fill(row);
  assert.equal(validator.check(large), false);
  const failure = validator.validate(large);
  assert.equal(failure.ok, false);
  assert.equal(failure.error.code, 'limit');
});


test('live string bounds charge shared comparison work to compiled checks and diagnostics', () => {
  const bounds = Array(330).fill('>=start').join(' & ');
  const schema = '#Window: {start!: string, end!: ' + bounds + '}';
  const validator = load(schema).compile('#Window');
  const short = {start: 'a', end: 'aa'};
  assert.equal(validator.check(short), true);
  assert.deepEqual(validator.validate(short), {ok: true});

  const long = 'a'.repeat(32_000);
  const input = {start: long, end: long};
  assert.equal(validator.check(input), false);
  const rejected = validator.validate(input);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, 'limit');
  assert.deepEqual(rejected.error.path, ['end']);
});


test('compiled timestamp checks bound work over fractional seconds', () => {
  const temporal = Array(280).fill('time.Time').join(' & ');
  const validator = load('import "time"\n#T: ' + temporal).compile('#T');
  assert.equal(validator.check('2024-02-29T00:00:00.123Z'), true);

  const value = '2024-02-29T00:00:00.' + '1'.repeat(32_000) + 'Z';
  assert.equal(validator.check(value), false);
  const failure = validator.validate(value);
  assert.equal(failure.ok, false);
  assert.equal(failure.error.code, 'limit');
});


test('compiled sibling bounds share validation work across failed structural alternatives', () => {
  const validator = load('#Limits: [...({a!: number, b!: >=a} | {a!: number, b!: <=a})]').compile('#Limits');
  const row = {a: 2, b: 1};
  const small = Array(500).fill(row);
  assert.equal(validator.check(small), true);
  assert.deepEqual(validator.validate(small), {ok: true});

  const large = Array(40_000).fill(row);
  assert.equal(validator.check(large), false);
  const failure = validator.validate(large);
  assert.equal(failure.ok, false);
  assert.equal(failure.error.code, 'limit');
});


test('compiled lexical bound reads share the structure traversal work budget', () => {
  const program = load('#Window: {limit!: int, rows!: [...{amount!: <=limit}]}');
  const validator = program.compile('#Window');
  const row = {amount: 1};
  const small = {limit: 2, rows: Array(500).fill(row)};
  assert.equal(validator.check(small), true);
  assert.deepEqual(validator.validate(small), {ok: true});

  const large = {limit: 2, rows: Array(63_000).fill(row)};
  assert.equal(validator.check(large), false);
  const failure = validator.validate(large);
  assert.equal(failure.ok, false);
  assert.equal(failure.error.code, 'limit');
  assert.equal(validator.check(small), true);
});

test('label binding diagnostics and projections keep the exact key check at runtime', () => {
  const source = '#Catalog: {[ID=string]: {name: ID}}';
  const program = load([{ file: 'catalog.cue', text: source }]);
  const validator = program.compile('#Catalog');
  const data = {oak: {name: 'pine'}};
  assert.equal(validator.check(data), false);
  const invalid = validator.validate(data);
  assert.equal(invalid.ok, false);
  assert.deepEqual(invalid.error.path, ['oak', 'name']);
  assert.equal(invalid.error.sources[0].file, 'catalog.cue');
  const generated = program.types('#Catalog');
  assert.ok(generated.runtimeOnly.includes('field label equality'));
  assert.match(generated.declaration, /\[key: string\].*"name": string/);
  assert.throws(() => program.jsonSchema('#Catalog'), error => error.diagnostic?.code === 'unsupported');
});

test('label binding work is shared by compiled checks and diagnostics', () => {
  const validator = load('#D: [...{[K=string]: K}]').compile('#D');
  const row = { x: 'x' };
  assert.equal(validator.check(Array(100).fill(row)), true);
  const input = Array(100_000).fill(row);
  assert.equal(validator.check(input), false);
  const result = validator.validate(input);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'limit');
});

test('computed field equality is diagnosed and projected only when statically fixed', () => {
  const p = load([{file: 'invoice.cue', text: '#Invoice: {cents!: int, dollars: cents / 100}'}]);
  const validator = p.compile('#Invoice');
  const data = {cents: 125, dollars: 1.5};
  assert.equal(validator.check(data), false);
  const failure = validator.validate(data);
  assert.equal(failure.ok, false);
  assert.equal(failure.error.code, 'conflict');
  assert.deepEqual(failure.error.path, ['dollars']);
  assert.equal(failure.error.sources[0].file, 'invoice.cue');
  assert.ok(p.types('#Invoice').runtimeOnly.includes('computed field equality'));
  assert.throws(() => p.jsonSchema('#Invoice'), error => error.diagnostic?.code === 'unsupported');

  const fixed = load('#D: {n!: 4, total: n * 2}');
  assert.match(fixed.types('#D').declaration, /"total": 8/);
  assert.equal(fixed.jsonSchema('#D').properties.total.const, 8);
});

test('arithmetic steps and lexical reads consume the same validation budget', () => {
  const schema = '#Shape: {rate!: int, lines!: [...{price!: int, total: (price + price) * rate}]}';
  const validator = load(schema).compile('#Shape');
  const row = {price: 3, total: 12};
  assert.equal(validator.check({rate: 2, lines: Array(100).fill(row)}), true);
  const large = {rate: 2, lines: Array(50_000).fill(row)};
  assert.equal(validator.check(large), false);
  assert.equal(validator.validate(large).error.code, 'limit');
});

test('live alias errors identify the destination and reference source span', () => {
  const source = '#D: {config?: {name?: string}, copy?: config.name}';
  const program = load([{file: 'aliases.cue', text: source}]);
  const validator = program.compile('#D');
  for (const [input, code] of [
    [{copy: 'blue'}, 'required'],
    [{config: {name: 'blue'}, copy: 'red'}, 'conflict'],
  ]) {
    assert.equal(validator.check(input), false);
    const result = validator.validate(input);
    assert.equal(result.ok, false);
    assert.deepEqual(result.error.path, ['copy']);
    assert.equal(result.error.code, code);
    assert.equal(result.error.sources[0].file, 'aliases.cue');
  }
  const projected = program.types('#D');
  assert.ok(projected.runtimeOnly.includes('field alias equality'));
  assert.match(projected.declaration, /"copy"\?: string/);
  assert.throws(() => program.jsonSchema('#D'), error => error.diagnostic?.code === 'unsupported');
});

test('live alias lookups and string equality charge shared validation work', () => {
  const validator = load('#D: [...{name!: string, copy!: name}]').compile('#D');
  const name = 'a'.repeat(80);
  const row = {name, copy: name};
  assert.equal(validator.check(Array(100).fill(row)), true);
  const input = Array(40_000).fill(row);
  assert.equal(validator.check(input), false);
  assert.equal(validator.validate(input).error.code, 'limit');
});

test('live alias checks reject struct sources explicitly', () => {
  const program = load('#D: {source!: _, copy!: source}');
  const validator = program.compile('#D');
  const input = {source: {item:1}, copy: {item:1}};
  assert.equal(validator.check({source: 1, copy: 1}), true);
  assert.equal(validator.check(input), false);
  assert.equal(validator.validate(input).error.code, 'unsupported');
  assert.equal(program.complete('#D', input).ok, true);
});

test('compiled live length checks expose destination diagnostics and projection limits', () => {
  const schema = '#D: {payload?: {name?: string}, size?: len(payload.name)}';
  const p = load([{file: 'lengths.cue', text: schema}]);
  const validator = p.compile('#D');
  for (const [input, code] of [
    [{size:0}, 'required'],
    [{payload:{name:'é🙂'},size:3}, 'conflict'],
  ]) {
    assert.equal(validator.check(input), false);
    const result = validator.validate(input);
    assert.equal(result.error.code, code);
    assert.deepEqual(result.error.path, ['size']);
    assert.equal(result.error.sources[0].file, 'lengths.cue');
  }
  assert.equal(validator.check({payload:{name:'é🙂'},size:6}), true);
  assert.ok(p.types('#D').runtimeOnly.includes('field length equality'));
  assert.throws(() => p.jsonSchema('#D'), error => error.diagnostic?.code === 'unsupported');

  const fixed = load('#D: {name!: "é", size: len(name)}');
  assert.equal(fixed.jsonSchema('#D').properties.size.const, 2);
  assert.match(fixed.types('#D').declaration, /"size": 2/);
});

test('compiled UTF-8 length work is bounded by the shared validation budget', () => {
  for (const [expression, small, large] of [
    ['len(text)', 200, 600_000],
    ['len(text) + 1', 201, 600_001],
    ['len(text) > 0', true, true],
  ]) {
    const validator = load(`#D: {text!: string, size!: ${expression}}`).compile('#D');
    assert.equal(validator.check({text: 'é'.repeat(100), size: small}), true, expression);
    const data = {text: 'é'.repeat(300_000), size: large};
    assert.equal(validator.check(data), false, expression);
    const diagnosed = validator.validate(data);
    assert.equal(diagnosed.error.code, 'limit', expression);
    assert.deepEqual(diagnosed.error.path, ['size']);
  }
});

test('deferred comparison diagnostics and projections describe runtime equality', () => {
  const schema = '#D: {state?: string, matches?: state == "ready"}';
  const p = load([{file:'checks.cue',text:schema}]);
  const validator = p.compile('#D');
  for (const [input, code] of [
    [{matches:true}, 'required'],
    [{state:'waiting',matches:true}, 'conflict'],
  ]) {
    assert.equal(validator.check(input), false);
    const result = validator.validate(input);
    assert.equal(result.error.code, code);
    assert.deepEqual(result.error.path, ['matches']);
    assert.equal(result.error.sources[0].file, 'checks.cue');
  }

  const generated = p.types('#D');
  assert.match(generated.declaration, /"matches"\?: boolean/);
  assert.ok(generated.runtimeOnly.includes('computed field equality'));
  assert.throws(() => p.jsonSchema('#D'), error => error.diagnostic?.code === 'unsupported');

  const fixed = load('#D: {state!: "ready", matches: state == "ready"}');
  assert.equal(fixed.jsonSchema('#D').properties.matches.const, true);
  assert.match(fixed.types('#D').declaration, /"matches": true/);
});

test('compiled regex comparisons share the work budget', () => {
  const v = load('#D: {value!: string, matched!: value =~ "^(a|b)+$"}').compile('#D');
  assert.equal(v.check({value:'ab',matched:true}), true);
  const input = {value:'ab'.repeat(160_000),matched:true};
  assert.equal(v.check(input), false);
  assert.equal(v.validate(input).error.code, 'limit');
});

test('live CUE regular expressions share compilation and match fuel across a batch', () => {
  const validator = load('#D: [...{value!: string, pattern!: string, matched!: value =~ pattern}]').compile('#D');
  const row = {value: 'ab'.repeat(600), pattern: '^(a|b)+$', matched: true};
  assert.equal(validator.check([row]), true);
  assert.equal(validator.validate([row]).ok, true);

  const batch = Array(240).fill(row);
  assert.equal(validator.check(batch), false);
  const explain = validator.validate(batch);
  assert.equal(explain.error.code, 'limit');
  assert.equal(explain.error.path.at(-1), 'matched');

  const oversized = [{value: 'a', pattern: 'a'.repeat(513), matched: false}];
  assert.equal(validator.check(oversized), false);
  assert.equal(validator.validate(oversized).error.code, 'limit');
});
test('preparation charges repeated comparison plans before specializing their operands', () => {
  const source = '#Item: {x!: int, ok: x >= 0' + ' == true'.repeat(1024) + '}\n'
    + '#Batch: [' + Array(300).fill('#Item').join(',') + ']';
  const program = load(source);
  for (const prepare of [() => program.types('#Batch'), () => program.compile('#Batch')]) {
    assert.throws(prepare, error => error.diagnostic?.code === 'limit' && /semantic work limit/.test(error.message));
  }
});

test('deferred logical predicates preserve eager reads and report the destination', () => {
  const p = load([{file:'rules.cue', text:'#D: {enabled!: bool, paused?: bool, allowed?: enabled || !paused}'}]);
  const v = p.compile('#D');
  const input = {enabled:true, allowed:true};
  assert.equal(v.check(input), false);
  const result = v.validate(input);
  assert.equal(result.error.code, 'required');
  assert.deepEqual(result.error.path, ['allowed']);
  assert.equal(result.error.sources[0].file, 'rules.cue');
  assert.equal(v.check({...input, paused:true}), true);
  assert.equal(v.check({enabled:true}), true);

  const types = p.types('#D');
  assert.match(types.declaration, /"allowed"\?: boolean/);
  assert.ok(types.runtimeOnly.includes('computed field equality'));
  assert.throws(() => p.jsonSchema('#D'), error => error.diagnostic?.code === 'unsupported');

  const fixed = load('#D: {enabled!: true, paused!: false, allowed: enabled && !paused}');
  assert.equal(fixed.jsonSchema('#D').properties.allowed.const, true);
  assert.match(fixed.types('#D').declaration, /"allowed": true/);
});

test('reused deferred logical chains share preparation and validation budgets', () => {
  const rules = '#Row: {enabled!: bool, allowed: enabled' + ' && true'.repeat(700) + '}\n';
  const limited = load(rules + '#D: [' + Array(400).fill('#Row').join(',') + ']');
  for (const prepare of [() => limited.types('#D'), () => limited.compile('#D')]) {
    assert.throws(prepare, error => error.diagnostic?.code === 'limit');
  }

  const check = load(rules + '#D: [...#Row]').compile('#D');
  const row = {enabled:true, allowed:true};
  assert.equal(check.check([row]), true);
  const input = Array(400).fill(row);
  assert.equal(check.check(input), false);
  assert.equal(check.validate(input).error.code, 'limit');
});

test('arithmetic comparisons preserve projection and compare rounded CUE results', () => {
  const fixed = load('#D: {price: 1.25, n: 4, valid: price * n == 5}');
  assert.equal(fixed.jsonSchema('#D').properties.valid.const, true);
  assert.match(fixed.types('#D').declaration, /"valid": true/);

  const dynamic = load('#D: {price!: number, n!: int, valid!: price * n == 5}');
  assert.match(dynamic.types('#D').declaration, /"valid": boolean/);
  assert.ok(dynamic.types('#D').runtimeOnly.includes('computed field equality'));
  assert.throws(() => dynamic.jsonSchema('#D'), error => error.diagnostic?.code === 'unsupported');

  const fraction = load([{file:'precision.cue',text:'#D: {n!: int, valid: n / 3 > 0.3333333333333333333333333333333332}'}]);
  const validator = fraction.compile('#D');
  assert.equal(validator.check({n:1,valid:true}), true);
  assert.equal(validator.validate({n:1,valid:true}).ok, true);
  const diagnostic = validator.validate({n:1,valid:false}).error;
  assert.equal(diagnostic.code, 'conflict');
  assert.deepEqual(diagnostic.path, ['valid']);
  assert.equal(diagnostic.sources[0].file, 'precision.cue');
  assert.equal(fraction.complete('#D', {n:1}).value.valid, true);
});

test('compiled arithmetic comparisons charge repeated concatenation to the shared work budget', () => {
  const expression = Array(12).fill('text').join(' + ');
  const validator = load('#D: [...{text!: string, matches: ' + expression + ' < "z"}]').compile('#D');
  const row = {text:'x'.repeat(15_000), matches:true};
  assert.equal(validator.check([row]), true);
  const data = Array(12).fill(row);
  assert.equal(validator.check(data), false);
  const result = validator.validate(data);
  assert.equal(result.error.code, 'limit');
  assert.match(result.error.message, /comparison work limit/);
  assert.equal(result.error.path.at(-1), 'matches');
});

test('compiled structural comparisons share the validation budget across fields', () => {
  const fields = ['left!: {message!:string}', 'right!: {message!:string}'];
  const equalities = Object.fromEntries(Array.from({length: 56}, (_, index) => ['equal' + index, true]));
  for (const key of Object.keys(equalities)) fields.push(key + ': left == right');

  const schema = '#D: {' + fields.join(', ') + '}';
  const validator = load(schema).compile('#D');
  const small = {message: 'sample'};
  assert.equal(validator.check({left: small, right: small, ...equalities}), true);

  const text = {message: 'x'.repeat(80_000)};
  const input = {left: text, right: text, ...equalities};
  assert.equal(validator.check(input), false);
  const validation = validator.validate(input);
  assert.equal(validation.error.code, 'limit');
  assert.match(validation.error.path.at(-1), /^equal\d+$/);
});

test('untagged deferred branches spend one shared validation budget', () => {
  const expression = Array(12).fill('text').join(' + ');
  const schema = '#D: [...({text!: string, matches: ' + expression + ' < "a"} | {text!: string, matches: true})]';
  const validator = load(schema).compile('#D');
  const row = {text:'x'.repeat(15_000), matches:true};
  assert.equal(validator.check([row]), true);
  assert.equal(validator.validate([row]).ok, true);

  const data = Array(12).fill(row);
  assert.equal(validator.check(data), false);
  assert.equal(validator.validate(data).error.code, 'limit');
});

test('live interpolation has required source diagnostics and type projection', () => {
  const source = String.raw`#D: {name?: string, display?: "hello \(name)"}`;
  const program = load([{file:'interpolation.cue',text:source}]);
  const validator = program.compile('#D');
  for (const [input, code] of [[{display:'hello'}, 'required'], [{name:'world',display:'hello'}, 'conflict']]) {
    assert.equal(validator.check(input), false);
    const result = validator.validate(input);
    assert.equal(result.error.code, code);
    assert.deepEqual(result.error.path, ['display']);
    assert.equal(result.error.sources[0].file, 'interpolation.cue');
  }

  assert.equal(validator.check({name:'world',display:'hello world'}), true);
  assert.match(program.types('#D').declaration, /"display"\?: string/);
  assert.ok(program.types('#D').runtimeOnly.includes('computed field equality'));
  assert.throws(() => program.jsonSchema('#D'), error => error.diagnostic?.code === 'unsupported');
});

test('computed label bindings bound the rendered string', () => {
  const program = load(String.raw`#D: {[K=string]: {name: "\(K)\(K)"}}`);
  const validator = program.compile('#D');
  assert.equal(validator.check({item:{name:'itemitem'}}), true);

  const key = 'x'.repeat(510_000);
  const completed = program.complete('#D', {[key]:{}});
  assert.equal(completed.error.code, 'limit');
  const input = {[key]:{name:key + key}};
  assert.equal(validator.check(input), false);
  assert.equal(validator.validate(input).ok, false);
});

test('compiled interpolation bounds generated text', () => {
  const program = load(String.raw`#D: {text!: string, value: "\(text)\(text)"}`);
  const validator = program.compile('#D');
  assert.equal(validator.check({text:'hello',value:'hellohello'}), true);
  const data = {text:'x'.repeat(510_000),value:''};
  assert.equal(validator.check(data), false);
  const result = validator.validate(data);
  assert.equal(result.error.code, 'limit');
  assert.deepEqual(result.error.path, ['value']);
});

test('live indexed aliases project runtime equality and diagnose missing and invalid keys', () => {
  const source = '#D: {index?: int, entries!: [...string], item?: entries[index] & string}';
  const program = load([{file:'indexes.cue',text:source}]);
  const validator = program.compile('#D');
  for (const [data, code] of [
    [{entries:['x'],item:'x'}, 'required'],
    [{entries:['x'],index:-1,item:'x'}, 'type'],
    [{entries:['x'],index:1,item:'x'}, 'required'],
    [{entries:['x'],index:0,item:'y'}, 'conflict'],
  ]) {
    assert.equal(validator.check(data), false);
    const result = validator.validate(data);
    assert.equal(result.error.code, code);
    assert.deepEqual(result.error.path, ['item']);
    assert.equal(result.error.sources[0].file, 'indexes.cue');
  }
  assert.equal(validator.check({entries:['x'],index:0,item:'x'}), true);
  assert.match(program.types('#D').declaration, /"item"\?: string/);
  assert.ok(program.types('#D').runtimeOnly.includes('field alias equality'));
  assert.throws(() => program.jsonSchema('#D'), error => error.diagnostic?.code === 'unsupported');
});

test('live indexed aliases share work across repeated key lookups', () => {
  const names = Array.from({length: 150}, (_, index) => 'value' + index);
  for (const [expression, optionType, entry, expected] of [
    ['options[key]', 'int', 1, 1],
    ['options[key + suffix]', 'int', 1, 1],
    ['options[key][suffix]', '{[string]:int}', {'':1}, 1],
    ['options[key][suffix] + 1', '{[string]:int}', {'':1}, 2],
    ['>=(options[key][suffix] + 1)', '{[string]:int}', {'':1}, 2],
  ]) {
    const destinations = Object.fromEntries(names.map(name => [name, expected]));
    const loads = names.map(name => name + ': ' + expression).join(',');
    const validator = load('#D: {key!: string, suffix!:string, options!: {[string]: ' + optionType + '}, ' + loads + '}').compile('#D');
    assert.equal(validator.check({key:'a',suffix:'',options:{a:entry},...destinations}), true);

    const key = 'a'.repeat(80_000);
    const data = {key,suffix:'',options:{[key]:entry},...destinations};
    assert.equal(validator.check(data), false);
    assert.equal(validator.validate(data).error.code, 'limit');
  }
});

test('list alias validation bounds nested equality work and projects alias constraints', () => {
  const program = load('#D: {source!: [...[...string]], copy: source}');
  const validator = program.compile('#D');
  assert.match(program.types('#D').declaration, /"copy": \[\.\.\.\(\[\.\.\.\(string\)\[\]\]\)\[\]\]/);
  assert.throws(() => program.jsonSchema('#D'), error => error.diagnostic?.code === 'unsupported');

  const small = [['a']];
  assert.equal(validator.check({source:small,copy:small}), true);
  const wide = Array(1000).fill('a');
  const large = Array(92).fill(wide);
  const data = {source:large,copy:large};
  assert.equal(validator.check(data), false);
  assert.equal(validator.validate(data).error.code, 'limit');

  const struct = load('#D: {source!: {item!: int}, copy: source}');
  assert.match(struct.types('#D').declaration, /"copy": \{ "item": number \}/);
  assert.ok(struct.types('#D').runtimeOnly.includes('composite field unification'));
  assert.equal(struct.compile('#D').check({source:{item:1},copy:{item:1}}), true);
});

test('compiled struct aliases report missing source fields at the copied destination', () => {
  const source = '#D: {source!: {id!: string, flag?: bool}, copy: source}';
  const program = load([{file:'copy.cue',text:source}]);
  const validator = program.compile('#D');
  const input = {source:{id:'fixed',flag:true},copy:{id:'fixed'}};
  assert.equal(validator.check(input), false);
  const result = validator.validate(input);
  assert.equal(result.error.code, 'conflict');
  assert.deepEqual(result.error.path, ['copy']);
  assert.equal(result.error.sources[0].file, 'copy.cue');
  assert.equal(validator.check({source:{id:'fixed'},copy:{id:'fixed',flag:true}}), true);
  assert.throws(() => program.jsonSchema('#D'), error => error.diagnostic?.code === 'unsupported');
});

test('live struct indexes project uniform shapes and keep equality checks at runtime', () => {
  const source = '#D: {key!: string, map!: {[string]: {name!: string, note?: string}}, result: map[key]}';
  const program = load([{file:'profiles.cue',text:source}]);
  assert.match(program.types('#D').declaration, /"result": \{ "name": string; "note"\?: string \}/);
  assert.ok(program.types('#D').runtimeOnly.includes('composite field unification'));
  assert.throws(() => program.jsonSchema('#D'), error => error.diagnostic?.code === 'unsupported');

  const validator = program.compile('#D');
  const data = {key:'one',map:{one:{name:'origin'}},result:{name:'origin',note:'copy'}};
  assert.equal(validator.check(data), true);
  const diagnostic = validator.validate({...data,result:{name:'other'}}).error;
  assert.equal(diagnostic.code, 'conflict');
  assert.deepEqual(diagnostic.path, ['result']);
  assert.equal(diagnostic.sources[0].file, 'profiles.cue');
});

test('repeated heterogeneous live indexes reuse the bounded shape inspection', () => {
  const profiles = Array(250).fill('#Profile').join(',');
  const names = Array.from({length:600}, (_, index) => 'r' + index);
  const fields = names.map(name => name + ': items[key]').join(',');
  const source = '#Profile:{name!:string}\n#D:{key!:int,items!:[' + profiles + ',int],' + fields + '}';
  const validator = load(source).compile('#D');
  const items = [...Array(250).fill({name:'profile'}),7];
  const values = Object.fromEntries(names.map(name => [name, 7]));
  const data = {key:250,items,...values};
  assert.equal(validator.check(data), true);
  assert.equal(validator.validate(data).ok, true);
});

test('portable negative unary regex bounds project to JSON Schema', async () => {
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const program = load('#Rule: {name!: !~"^bad", tag!: !~"^a$" & =~"[[:alpha:]]"}');
  const compiled = program.compile('#Rule');
  const validate = new Ajv2020({strict: false, ownProperties: true}).compile(program.jsonSchema('#Rule'));
  for (const [name, tag] of [['badger', 'ab'], ['good', 'a'], ['good', 'b'], ['good', 'é'], ['good', 'ab']]) {
    assert.equal(validate({name, tag}), compiled.check({name, tag}), JSON.stringify({name, tag}));
  }
});

test('resolved unary regex constraints preserve source diagnostics and share the work limit', () => {
  const program = load([{file: 'pattern.cue', text: '#Rule: {pattern!:string, value!: =~pattern}'}]);
  const validator = program.compile('#Rule');
  for (const [pattern, value, code] of [
    ['[', 'x', 'unsupported'],
    ['x'.repeat(513), 'x', 'limit'],
    ['^(x|xx)+$', 'x'.repeat(50_000), 'limit'],
  ]) {
    const input = {pattern, value};
    assert.equal(validator.check(input), false);
    for (const result of [validator.validate(input), program.complete('#Rule', input)]) {
      assert.equal(result.ok, false);
      assert.equal(result.error.code, code);
      assert.deepEqual(result.error.path, ['value']);
      assert.ok(result.error.sources.some(source => source.file === 'pattern.cue'));
    }
  }
});

test('fixed non-string unary regex patterns fail explicitly', () => {
  for (const bound of ["=~2", "!~'a'"]) {
    assert.throws(() => load('#Rule: {value?: ' + bound + '}'), error => {
      return error.diagnostic?.code === 'unsupported' && /string pattern/.test(error.diagnostic.message);
    });
  }
});

test('live arithmetic interpolation shares validation work limits and reports the destination', () => {
  const denominator = '9'.repeat(480);
  const source = '#Rule: {n!:int, text:"\\(n/' + denominator + ')"}\n#Batch:[...#Rule]';
  const program = load([{file: 'arithmetic.cue', text: source}]);
  const compiled = program.compile('#Batch');
  const record = {n: 1, text: '1E-480'};
  assert.equal(compiled.check([record]), true);
  const records = Array.from({length: 8000}, () => record);
  assert.equal(compiled.check(records), false);
  for (const result of [compiled.validate(records), program.complete('#Batch', records)]) {
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'limit');
    assert.equal(typeof result.error.path[0], 'number');
    assert.equal(result.error.path[1], 'text');
    assert.ok(result.error.sources.some(source => source.file === 'arithmetic.cue'));
  }
});

test('computed interpolation uses the spelling of supplied JavaScript numbers', () => {
  const program = load(String.raw`#Rule: {n:*1.20 | number, text:"\(n+0.2)"}`);
  const compiled = program.compile('#Rule');
  assert.equal(program.complete('#Rule', {}).value.text, '1.40');
  assert.equal(program.complete('#Rule', {n: 1.2}).value.text, '1.4');
  assert.equal(compiled.check({n: 1.2, text: '1.4'}), true);
  assert.equal(compiled.check({n: 1.2, text: '1.40'}), false);
});

test('live string calls charge their output and report the associated field', () => {
  const source = 'import "strings"\n#Rule: {raw!:string, n!:int, text: strings.Repeat(raw,n)}';
  const program = load([{file: 'strings.cue', text: source}]);
  const compiled = program.compile('#Rule');
  assert.equal(compiled.check({raw: 'abc', n: 2, text: 'abcabc'}), true);
  const data = {raw: 'éé', n: 500_001, text: ''};
  assert.equal(compiled.check(data), false);
  for (const outcome of [compiled.validate(data), program.complete('#Rule', data)]) {
    assert.equal(outcome.ok, false);
    assert.equal(outcome.error.code, 'limit');
    assert.deepEqual(outcome.error.path, ['text']);
    assert.ok(outcome.error.sources.some(source => source.file === 'strings.cue'));
  }
});

test('live strings validators use the shared work budget and field diagnostics', () => {
  const source = 'import "strings"\n#Rule: {part!:string, name!:strings.Contains(part)}';
  const program = load([{file: 'pattern.cue', text: source}]);
  const validator = program.compile('#Rule');
  assert.equal(validator.check({part: 'é', name: 'xéy'}), true);
  const wrong = validator.validate({part: 'é', name: 'xy'});
  assert.equal(wrong.error.code, 'conflict');
  assert.deepEqual(wrong.error.path, ['name']);
  assert.equal(wrong.error.sources[0].file, 'pattern.cue');

  const data = {part: 'a'.repeat(2048), name: 'a'.repeat(4096)};
  assert.equal(validator.check(data), false);
  for (const result of [validator.validate(data), program.complete('#Rule', data)]) {
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'limit');
    assert.deepEqual(result.error.path, ['name']);
  }
});

test('live list length validation shares the arithmetic work budget', () => {
  const source = 'import "list"\n#Rule:{n!: int, xs!: list.MaxItems(n' +
    ' + 0'.repeat(160) + ')}\n#Batch:[...#Rule]';
  const program = load([{file: 'list.cue', text: source}]);
  const compiled = program.compile('#Batch');
  const example = {n: 1, xs: [1]};
  assert.equal(compiled.check([example]), true);

  const records = Array.from({length: 600}, () => example);
  assert.equal(compiled.check(records), false);
  for (const result of [compiled.validate(records), program.complete('#Batch', records)]) {
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'limit');
    assert.equal(typeof result.error.path[0], 'number');
    assert.equal(result.error.path[1], 'xs');
    assert.ok(result.error.sources.some(source => source.file === 'list.cue'));
  }
});

test('language version selection preserves the existing fallback and tracks file source locations', () => {
  const source = '// Configuration\r\n@version(\r\n  v0.17.0\r\n), package app\r\nx: 1';
  const file = parse(source, 'app.cue');
  assert.equal(file.packageName, 'app');
  assert.equal(file.languageVersion.version, 'v0.17.0');
  const { span } = file.languageVersion;
  assert.equal(span.file, 'app.cue');
  assert.equal(span.line, 2);
  assert.equal(span.column, 1);
  assert.equal(source.slice(span.start, span.end), '@version(\r\n  v0.17.0\r\n)');
  const explicit = load([{file: 'app.cue',text: source}], {languageVersion:'v0.18.0'});
  assert.equal(explicit.languageVersion, 'v0.17.0');
  assert.deepEqual(explicit.evaluate('x'), {ok: true, value: 1});
  assert.equal(load('x:1').languageVersion, 'v0.17.0');
  assert.equal(parse('x:"@version(v0.18.0)"').languageVersion, undefined);

  for (const malformed of [
    '@version()\nx:1',
    '@version (v0.17.0)\nx:1',
    '@version(v0.17)\nx:1',
    '@version(v0.17.0-alpha.01)\nx:1',
    '@version(// comment\n v0.17.0)\nx:1',
    '@version("v0.17.0" // comment\n)\nx:1',
    '@version(v0.17.0) x:1',
    '@version(v0.17.0)\n@version(v0.17.0)\nx:1',
    'package p\n@version(v0.17.0)\nx:1',
  ]) {
    assert.throws(() => parse(malformed), error => error.diagnostic?.code === 'syntax', malformed);
  }

  assert.throws(() => load('@version(v0.17.0\u00a0)\nx:1'), error => error.diagnostic?.code === 'unsupported');
  assert.throws(() => load('x:1', {languageVersion:'v0.18.0'}), error =>
    error.diagnostic?.code === 'unsupported' && /v0\.18\.0/.test(error.diagnostic.message));
  assert.throws(() => load([{file:'future.cue',text:'@version(v0.18.0)\nx:1'}]), error =>
    error.diagnostic?.code === 'unsupported' && error.diagnostic.sources[0].file === 'future.cue');
});

test('module language version is authoritative for the root and each resolved import', () => {
  const range = {file:'dep/cue.mod/module.cue',start:27,end:36,line:2,column:18};
  const source = 'package app\nimport "example.test/dep"\nx:dep.value';
  const sources = [{file:'dep/config.cue',text:'package dep\nvalue:3'}];
  const moduleLanguageVersion = {version:'v0.17.0',span:range};
  const loaded = load(source, {
    languageVersion:'v0.18.0',
    moduleLanguageVersion: {version:'v0.17.0'},
    resolveImport: () => ({sources,moduleLanguageVersion}),
  });
  assert.equal(loaded.languageVersion, 'v0.17.0');
  assert.deepEqual(loaded.evaluate('x'), {ok:true,value:3});
  assert.deepEqual(load(source, {resolveImport: () => sources}).evaluate('x'), loaded.evaluate('x'));

  const checkModuleError = error => {
    assert.equal(error.diagnostic?.code, 'unsupported');
    assert.deepEqual(error.diagnostic.sources, [range]);
    return true;
  };
  assert.throws(() => load(source, {
    resolveImport: () => ({sources,moduleLanguageVersion:{version:'v0.18.0',span:range}}),
  }), checkModuleError);
  assert.throws(() => load('x:1', {moduleLanguageVersion:{version:'v0.18.0',span:range}}), checkModuleError);

  const marked = {file:'dep/config.cue',text:'@version(v0.17.0)\npackage dep\nvalue:3'};
  for (const run of [
    () => load([marked], {moduleLanguageVersion}),
    () => load(source, {resolveImport: () => ({sources:[marked],moduleLanguageVersion})}),
  ]) {
    assert.throws(run, error => {
      assert.equal(error.diagnostic?.code, 'conflict');
      assert.match(error.diagnostic.message, /v0\.17\.0/);
      assert.deepEqual(error.diagnostic.sources, [parse(marked.text, marked.file).languageVersion.span, range]);
      return true;
    });
  }

  assert.throws(() => load([
    {file:'ready.cue',text:'@version(v0.17.0)\npackage app\nx:1'},
    {file:'future.cue',text:'package app\ny:2'},
  ], {languageVersion: 'v0.18.0'}), error =>
    error.diagnostic?.code === 'unsupported' && error.diagnostic.sources[0].file === 'future.cue');
});

function moduleTree(files) {
  return {
    readFile: path => files[path],
    listFiles: directory => Object.keys(files).reverse().flatMap(path => {
      const parts = path.split('/');
      const file = parts.pop();
      return (parts.join('/') || '.') === directory ? [file] : [];
    }),
  };
}

test('module host loads named entry instances, pins dependencies and inherits only matching ancestor files', () => {
  const host = moduleTree({
    'cue.mod/module.cue': 'module: "example.test/app@v0"\nlanguage: version: "v0.17.0"\ndeps: "dep.test/net@v1": {v:"v1.2.0",default:true}',
    'defaults.cue': 'package app\n#Config: {port!: int, name: *"default" | string}',
    'env/policy.cue': 'package app\nlabel:"enforced"',
    'env/dev/app.cue': 'package app\nimport "dep.test/net/ports:limits"\nx: #Config & {port:limits.#HTTPS}',
    'env/dev/other.cue': 'package other\nfuture: @notImplemented',
    'env/dev/_ignored.cue': 'package app\n@notImplemented',
    'env/dev/unit_test.cue': 'package app\n@notImplemented',
    'env/dev/dev_tool.cue': 'package app\n@notImplemented',
  });
  const dependency = moduleTree({
    'cue.mod/module.cue':'module:"dep.test/net@v1"\nlanguage: version:"v0.17.0"',
    'root.cue':'package limits\n#HTTPS:443',
    'ports/package.cue':'package limits\n#HTTP:80',
  });
  const requests = [];
  const input = {...host,resolveModule: req => { requests.push(req); return dependency; }};
  assert.throws(() => loadModule(input, {directory:'env/dev'}), error => error.diagnostic?.code === 'conflict');
  for (const index of [0, 1]) {
    const program = loadModule(input, {directory:'env/dev',packageName:'app'});
    assert.deepEqual(requests[index], {module:'dep.test/net@v1',version:'v1.2.0'});
    assert.equal(program.languageVersion, 'v0.17.0');
    assert.equal(program.exportJson(), '{"label":"enforced","x":{"name":"default","port":443}}');
    assert.equal(program.compile('#Config').check({port:443,name:'default'}), true);
  }
  assert.equal(requests.length, 2);
  assert.throws(() => loadModule(input, {directory:'env/no-package',packageName:'app'}), error =>
    error.diagnostic?.code === 'reference');
});

test('module build attributes select inherited root files before parsing the package', () => {
  const host = moduleTree({
    'cue.mod/module.cue': 'module:"example.test/app@v0"\nlanguage: version:"v0.17.0"',
    'defaults.cue': '@if(prod && (!debug || trace))\npackage app\nselectedPort:443',
    'env/main.cue': 'package app\nservice: {port:selectedPort}',
    'env/dev.cue': '@if(!prod || (debug && !trace)),package app\nselectedPort:80',
    'env/alt.cue': '@if(alt)\npackage alternative\nvalue: unresolvedOther',
    'env/bom.cue': '\uFEFF@if(!prod)\npackage app\nbom:2',
    'env/ignored.cue': '@ignore(")")\npackage unrelated\nvalue: unresolvedIgnored',
  });
  for (const [buildTags, port] of [[[],80],[['prod'],443],[['prod','debug'],80],[['debug','trace','prod'],443]]) {
    const options = {directory:'env',buildTags};
    const actual = loadModule(host, options);
    assert.equal(actual.exportJson(), JSON.stringify({...(!buildTags.includes('prod') ? {bom:2} : {}),selectedPort:port,service:{port}}));
    assert.equal(loadModule(host, options).exportJson(), actual.exportJson());
  }
  assert.throws(() => loadModule(host,{directory:'env',buildTags:['alt']}), error =>
    error.diagnostic?.code === 'conflict');
});

test('module build attributes report source positions and bound nested conditions', () => {
  const source = (text) => moduleTree({
    'cue.mod/module.cue': 'module:"example.test/app@v0"\nlanguage: version:"v0.17.0"',
    'base.cue': 'package app\nbase:1',
    'tagged.cue': text,
  });
  for (const [text, code, line] of [
    ['// file header\n@if(prod || 5)\npackage app', 'syntax', 2],
    ['@if(prod && 5)\npackage app', 'syntax', 1],
    ['@if(prod)\n@if(debug)\npackage app', 'syntax', 2],
    ['@if(!prod) package app', 'syntax', 1],
    ['@if((prod\n))\npackage app', 'syntax', 1],
    ['@if(' + '!'.repeat(100) + 'prod)\npackage app', 'limit', 1],
    ['@if(!prod)\npackage app\nvalue: @unsupported', 'unsupported', 3],
    ['@if(prod)\npackage app\nvalue:{', 'syntax', 3],
    ['@ignore()\npackage app\nimport (', 'syntax', 3],
    ['@ignore(0x)\npackage app', 'syntax', 1],
    ['@ignore(2e)\npackage app', 'syntax', 1],
    ['@if(prod)\npackage\napp', 'syntax', 3],
    ['@if(!prod)\npackage app\nvalue: \uFEFF1', 'syntax', 3],
    ['@if(!prod)\n@unknown()\npackage app', 'unsupported', 2],
    ['@if(!prod)\n@version(v0.17.0)\npackage app', 'syntax', 2],
  ]) {
    assert.throws(() => loadModule(source(text)), error =>
      error.diagnostic?.code === code && error.diagnostic.sources[0].file === 'tagged.cue' &&
      error.diagnostic.sources[0].line === line, text);
  }
  assert.throws(() => loadModule(source('package app'),{buildTags:['prod=true']}), error =>
    error.diagnostic?.code === 'syntax');
  const tagged = '@if(!prod),package app\nvalue: @unsupported';
  const offset = tagged.indexOf('@unsupported');
  assert.throws(() => loadModule(source(tagged)), error =>
    error.diagnostic?.code === 'unsupported' && error.diagnostic.sources[0].start === offset &&
    error.diagnostic.sources[0].column === offset - tagged.indexOf('\n'));
});

test('module header version diagnostics run before build and package selection', () => {
  const manifest = 'module:"example.test/app@v0"\nlanguage: version:"v0.17.0"';
  for (const header of ['@version(v0.17.0)\n@if(prod)', '@version(v0.18.0)\n@ignore()', '@version(v0.17.0)']) {
    const host = moduleTree({
      'cue.mod/module.cue': manifest,
      'main.cue': 'package app\nx:1',
      'peer.cue': header + '\npackage other\ny:2',
    });
    assert.throws(() => loadModule(host,{packageName:'app'}), error => {
      assert.equal(error.diagnostic?.code, 'conflict');
      const [attribute, version] = error.diagnostic.sources;
      assert.equal(attribute.file,'peer.cue');
      assert.equal(attribute.line,1);
      assert.match(header.slice(attribute.start,attribute.end), /^@version\(v0\.1[78]\.0\)$/);
      assert.equal(version.file,'cue.mod/module.cue');
      assert.equal(manifest.slice(version.start,version.end),'"v0.17.0"');
      return true;
    }, header);
  }
});

test('module version placement inspection bounds nested lexical input', () => {
  const host = moduleTree({
    'cue.mod/module.cue': 'module:"example.test/app@v0"\nlanguage:version:"v0.17.0"',
    'main.cue': 'package app\nx:1',
    'peer_tool.cue': 'package other\nx:' + '['.repeat(100) + '"@version(v0.17.0)"' + ']'.repeat(100),
  });
  assert.throws(() => loadModule(host,{packageName:'app'}), error =>
    error.diagnostic?.code === 'limit' && error.diagnostic.sources[0].file === 'peer_tool.cue');
});

test('module host reports unsupported versions, pin mismatches, missing sources, and import cycles', () => {
  const root = moduleTree({
    'cue.mod/module.cue':'module:"example.test/root@v0"\nlanguage: version:"v0.17.0"\ndeps: "dep.test/lib@v1": v:"v1.2.0"',
    'root.cue':'package root\nimport "dep.test/lib@v1"\nx:lib.value',
  });
  assert.throws(() => loadModule(root), error =>
    error.diagnostic?.code === 'reference' && /v1\.2\.0/.test(error.diagnostic.message));
  const invalid = (module,version) => ({...root, resolveModule: () => moduleTree({
    'cue.mod/module.cue':'module:'+JSON.stringify(module)+'\nlanguage: version:' + JSON.stringify(version),
    'lib.cue':'package lib\nvalue:3',
  })});
  assert.throws(() => loadModule(invalid('dep.test/wrong@v1','v0.17.0')), error => error.diagnostic?.code === 'conflict');
  assert.throws(() => loadModule(invalid('dep.test/lib@v1','v0.18.0')), error =>
    error.diagnostic?.code === 'unsupported' && error.diagnostic.sources[0].file === 'dep.test/lib@v1.2.0/cue.mod/module.cue');
  assert.throws(() => loadModule(moduleTree({
    'cue.mod/module.cue':'module:"example.test/root@v0"\nlanguage: version:"v0.17.0"\ndeps: "dep.test/lib@v1": v:"v2.0.0"',
    'root.cue':'package root\nx:1',
  })), error => error.diagnostic?.code === 'conflict');
  assert.throws(() => loadModule(moduleTree({
    'cue.mod/module.cue':'module:"example.test/root@v0"\nlanguage: version:"v0.17.0"',
    'root.cue':'package root\nimport "example.test/root/sub"\nx:sub.value',
    'sub/sub.cue':'package sub\nimport "example.test/root@v0:root"\nvalue:root.x',
  })), error => error.diagnostic?.code === 'cycle' && error.diagnostic.sources[0].file === 'sub/sub.cue');
});

test('module host leaves unused dependency snapshots unopened and checks module metadata', () => {
  const base = 'module:"example.test/root@v0"\nlanguage: version:"v0.17.0"';
  const input = moduleTree({
    'cue.mod/module.cue': base + '\ndeps: "dep.test/unused@v0": v:"v0.1.0"',
    'root.cue':'package root\nx:1',
  });
  assert.equal(loadModule({...input,resolveModule: () => assert.fail('unused dependency was opened')}).exportJson('x'), '1');
  assert.throws(() => loadModule(moduleTree({
    'cue.mod/module.cue': base + '\ncustom: x: 42',
    'root.cue':'package root\nx:1',
  })), error => error.diagnostic?.code === 'type');
});

test('local module overlays change pins through the host and validate replacements', () => {
  const manifest = 'module:"example.test/app@v0"\nlanguage:version:"v0.17.0"\ndeps:"dep.test/lib@v1":v:"v1.0.0"';
  const root = (local,body = 'import "dep.test/lib"\nout:lib.x') => moduleTree({
    'cue.mod/module.cue': manifest,
    'cue.mod/local-module.cue': local,
    'app.cue': 'package app\n'+body,
  });
  const dep = (identity) => moduleTree({
    'cue.mod/module.cue': 'module:'+JSON.stringify(identity)+'\nlanguage:version:"v0.17.0"',
    'cue.mod/local-module.cue': 'this nested local override is ignored',
    'lib.cue': 'package lib\nx:8',
  });
  const pin = root('deps:"dep.test/lib@v1":v:"v1.2.0"');
  assert.equal(loadModule({...pin,resolveModule: req => {
    assert.deepEqual(req,{module:'dep.test/lib@v1',version:'v1.2.0'});
    return dep('dep.test/lib@v1');
  }}).exportJson('out'),'8');

  const replacement = 'deps:"dep.test/lib@v1":replaceWith:"../dep"';
  assert.equal(loadModule(root(replacement,'out:1')).exportJson('out'),'1');
  const malformed = () => moduleTree({'cue.mod/module.cue':'{'});
  assert.equal(loadModule({...root(replacement,'out:1'),resolveLocalModule:malformed}).exportJson('out'),'1');
  assert.throws(() => loadModule({...root(replacement),resolveLocalModule:malformed}),error =>
    error.diagnostic?.code === 'syntax' && error.diagnostic.sources[0].file === '../dep/cue.mod/module.cue');
  for (const directory of ['\\foo','\\\\server','\\\\server\\.share']) {
    const invalid = 'deps:"dep.test/lib@v1":replaceWith:'+JSON.stringify(directory);
    assert.throws(() => loadModule(root(invalid,'out:1')),error => error.diagnostic?.code === 'unsupported');
  }
  const unc = '\\\\server\\share';
  const remoteDirectory = 'deps:"dep.test/lib@v1":replaceWith:'+JSON.stringify(unc);
  assert.equal(loadModule({...root(remoteDirectory),resolveLocalModule: request => {
    assert.equal(request.directory,unc);
    return dep('dep.test/lib@v1');
  }}).exportJson('out'),'8');
  assert.throws(() => loadModule({...root(replacement,'out:1'),resolveLocalModule: () => dep('wrong.test/dep@v1')}),error =>
    error.diagnostic?.code === 'conflict' && error.diagnostic.sources[0].file === '../dep/cue.mod/module.cue');

  const local = root(replacement);
  assert.equal(loadModule({...local,resolveLocalModule: request => {
    assert.deepEqual(request,{module:'dep.test/lib@v1',directory:'../dep'});
    return dep('dep.test/lib@v1');
  },resolveModule: () => assert.fail('registry resolution must not bypass a local replacement')}).exportJson('out'),'8');
  assert.throws(() => loadModule(root('deps:"dep.test/lib@v1": replaceWith:"alt.test/lib@v1.2.0"')),error =>
    error.diagnostic?.code === 'reference' && error.diagnostic.sources[0].file === 'cue.mod/local-module.cue');
});

test('manifest data unifies repeated root and local dependency declarations', () => {
  const identity = 'module:"example.test/app@v0"';
  const manifest = [
    identity,
    'language:version:"v0.17.0"',
    identity,
    'language:{version:"v0.17.0"}',
    'deps:"dep.test/lib@v1":v:"v1.2.0"',
    'deps:"dep.test/lib@v1":default:true',
    'custom:"example.test/tool":{items:[{a:1}], hidden?:_|_}',
    'custom:"example.test/tool":{items:[{b:2}], _owner:true}',
  ].join('\n');
  const local = [
    'deps:"dep.test/lib@v1":{}',
    'deps:"dep.test/lib@v1":v:"v1.2.0"',
    'deps:"dep.test/lib@v1":replaceWith:"./lib"',
  ].join('\n');
  const files = moduleTree({
    'cue.mod/module.cue': manifest,
    'cue.mod/local-module.cue': local,
    'app.cue': 'package app\nimport "dep.test/lib"\nvalue:lib.value',
  });
  const replacement = moduleTree({
    'cue.mod/module.cue': '{module:"dep.test/lib@v1",language:{version:"v0.17.0"}}',
    'lib.cue': 'package lib\nvalue:42',
  });
  const host = {...files,resolveLocalModule(request) {
    assert.deepEqual(request,{module:'dep.test/lib@v1',directory:'./lib'});
    return replacement;
  }};
  assert.equal(loadModule(host).exportJson(),'{"value":42}');
  assert.equal(loadModule(host).exportJson(),'{"value":42}');

  const invalid = {...host,readFile(path) {
    if (path === 'cue.mod/local-module.cue') return local+'\ndeps:"dep.test/lib@v1":v:"v1.3.0"';
    return files.readFile(path);
  }};
  assert.throws(() => loadModule(invalid),error => {
    const {code,path,sources} = error.diagnostic;
    assert.equal(code,'conflict');
    assert.deepEqual(path,['deps']);
    assert.ok(sources.every(span => span.file === 'cue.mod/local-module.cue'));
    assert.ok(sources.some(span => span.line === 2));
    assert.ok(sources.some(span => span.line === 4));
    return true;
  });
  const incompatibleLanguage = {...host,readFile(path) {
    if (path === 'cue.mod/local-module.cue') return local+'\nlanguage?:version:"v0.16.0"';
    return files.readFile(path);
  }};
  assert.throws(() => loadModule(incompatibleLanguage),error => {
    assert.equal(error.diagnostic.code,'conflict');
    assert.deepEqual(error.diagnostic.path,['language']);
    assert.deepEqual(new Set(error.diagnostic.sources.map(({file}) => file)),
      new Set(['cue.mod/local-module.cue','cue.mod/module.cue']));
    return true;
  });
});

test('module manifests reject expressions even in ignored metadata and keep declaration provenance', () => {
  const base = 'module:"example.test/app@v0"\nlanguage:version:"v0.17.0"';
  const inputs = (manifest) => moduleTree({'cue.mod/module.cue':manifest,'app.cue':'package app\nvalue:42'});
  for (const source of [
    'package _\n'+base,
    base+'\ndescription:"a"+"b"',
    base+'\ndeps:"dep.test/lib@v1":{v:"v1.0.0"} & {default:true}',
    base+'\ncustom:"example.test/tool":{value?:(1)}',
    base+'\ncustom:"example.test/tool":{value:--1}',
  ]) {
    assert.throws(() => loadModule(inputs(source)),error =>
      error.diagnostic?.code === 'unsupported' && error.diagnostic.sources[0].file === 'cue.mod/module.cue');
  }
  const signed = base+'\ncustom:"example.test/tool":{value:-//'+'/'.repeat(30000)+'\n1}';
  assert.equal(loadModule(inputs(signed)).exportJson(),'{"value":42}');
  assert.throws(() => loadModule(inputs(base+'\nmodule:"example.test/other@v0"')),error => {
    assert.equal(error.diagnostic.code,'conflict');
    assert.deepEqual(error.diagnostic.path,['module']);
    assert.deepEqual(error.diagnostic.sources.map(({line}) => line),[1,3]);
    return true;
  });
});

test('module hosts compose legacy vendor directories and preserve exact import identity', () => {
  const manifest = 'module:"example.test/app@v0"\nlanguage:version:"v0.17.0"\ndeps:"unused.test/lib@v1":v:"v1.0.0"';
  const files = {
    'cue.mod/module.cue': manifest,
    'app.cue': 'package app\nimport "dep.test/lib@v1:rules"\nconfig:rules.#Config',
    'cue.mod/gen/dep.test/lib/rules.cue': 'package rules\n#Config:{name:*"vendor"|string,...}',
    'cue.mod/pkg/dep.test/lib/rules.cue': 'package rules\nimport "dep.test/helper"\n#Config:{port:helper.port,...}',
    'cue.mod/usr/dep.test/lib/rules.cue': '@if(!prod)\npackage rules\n#Config:{enabled:true,...}',
    'cue.mod/pkg/dep.test/helper/dep.cue': 'package helper\nport:443',
    'cue.mod/pkg/dep.test/lib/_ignored.cue': 'package rules\n@bad',
    'cue.mod/pkg/dep.test/lib/ignored_test.cue': 'package rules\n#Config:{testOnly:true,...}',
    'cue.mod/pkg/dep.test/lib/ignored_tool.cue': 'package rules\n#Config:{toolOnly:true,...}',
  };
  const resolveModule = () => assert.fail('an unrelated snapshot was opened');
  const host = {...moduleTree(files),resolveModule};
  const program = loadModule(host,{buildTags:['prod']});
  assert.equal(program.exportJson(),'{"config":{"enabled":true,"name":"vendor","port":443}}');
  assert.equal(program.exportJson(),loadModule(host).exportJson());
  const invalid = {...files,'cue.mod/usr/dep.test/lib/rules.cue':'package rules\n#Config:{port:80,...}'};
  assert.throws(() => loadModule({...moduleTree(invalid),resolveModule}).exportJson(),error => {
    assert.equal(error.diagnostic.code,'conflict');
    assert.ok(error.diagnostic.sources.some(({file}) => file === 'cue.mod/pkg/dep.test/lib/rules.cue'));
    assert.ok(error.diagnostic.sources.some(({file}) => file === 'cue.mod/usr/dep.test/lib/rules.cue'));
    return true;
  });
});

test('module lookup tries root pins before the transitive minimum version graph', () => {
  const common = value => moduleTree({
    'cue.mod/module.cue':'module:"dep.test/common@v1"\nlanguage: version:"v0.17.0"',
    'common.cue':'package common\nvalue:' + value,
  });
  const bridge = (name, required) => moduleTree({
    'cue.mod/module.cue':`module:"dep.test/${name}@v0"\nlanguage: version:"v0.17.0"\ndeps: {"dep.test/common@v1": v:"${required}", "dep.test/unused@v0": v:"v0.2.0"}`,
    [name+'.cue']:`package ${name}\nimport "dep.test/common"\nvalue:common.value`,
  });
  const mounts = new Map([
    ['dep.test/left@v0:v0.1.0',bridge('left','v1.2.0')],
    ['dep.test/right@v0:v0.1.0',bridge('right','v1.10.0')],
    ['dep.test/common@v1:v1.2.0',common(12)],
    ['dep.test/common@v1:v1.10.0',common(110)],
  ]);
  for (const pinned of [true, false]) {
    const root = moduleTree({
      'cue.mod/module.cue': 'module:"example.test/root@v0"\nlanguage: version:"v0.17.0"\n' +
        'deps: {"dep.test/left@v0": v:"v0.1.0","dep.test/right@v0": v:"v0.1.0"' +
        (pinned ? ',"dep.test/common@v1": v:"v1.2.0"' : '') + '}',
      'root.cue':'package root\nimport ("dep.test/left"\n"dep.test/right")\nx:left.value & right.value',
    });
    const program = loadModule({...root,resolveModule: ({module,version}) => mounts.get(module+':'+version)});
    assert.equal(program.exportJson('x'), pinned ? '12' : '110');
  }
});
