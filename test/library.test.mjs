import assert from 'node:assert/strict';
import { test } from 'node:test';
import fc from 'fast-check';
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

test('trial compiler behavior and source-addressed errors', () => {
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
