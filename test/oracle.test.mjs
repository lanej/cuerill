import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CueError, load, loadModule } from 'cuerill';

const cue = process.env.CUE_BIN ?? 'cue';
function reference(source, args = ['export', '-']) {
  const result = spawnSync(cue, args, { input: source, encoding: 'utf8', timeout: 10_000 });
  if (result.error) throw result.error;
  return result;
}

test('differential export against official CUE', () => {
  const cases = [
    readFileSync(new URL('fixtures/upstream-defaults.cue', import.meta.url), 'utf8'),
    '#App: {port: *8080 | int, name!: string}\nx: #App & {name:"app"}',
    '#App: {name: string} & {port: int}\nx: #App & {name:"app", port: 8080}',
    '#App: {name: string}\n#App: {port: int}\nx: #App & {name:"app", port: 8080}',
    '#App: {tags!: {[string]: int}}\nx: #App & {tags: {blue:1, green:2}}',
    '#App: {x?: int}\nx: #App & {unknown?: string}',
    '#App: {x?: int}\nx: #App & {unknown?: string} & {unknown: "x"}',
    '#App: {x!: int}\nx: #App & {x:1, extra:2}',
    '#App: {values!: [...{x!: int}]}\nx: #App & {values: [{x:1, extra:2}]}',
    '#App: {values!: [...{x!: int}]}\nx: #App & {values: [{x:1}]}',
    '#Base: {a!: int}\n#App: {#Base, b!: string}\nx: #App & {a:1,b:"ok"}',
    'a: (1 | 2) & (*3 | 2)\na: *1 | int',
    'x: ((*1 | 2 | 3) & (2 | 3)) & (*2 | 3)',
    'x: (*(1 & 2) | 2 | 3) & (*2 | 3)',
    'x: ((*1 | 2 | 3) & (*4 | 2 | 3)) & (*2 | 3)',
    'x: ((*1 | 2 | 3) & (*3 | 2 | 1)) & (*2 | 3)',
    'x: (*1 | 2 | 3) & ((1 | *2 | 3) & (*2 | 3))',
    'x: ((*1 | 2 | 3) & (*int | 2 | 3)) & (*2 | 3)',
    'x: ((1 | *2 | 3) & (2 | *4)) | (*3 | 2)',
    'x: ((*2 | 3) | 3) & (2 | 3)',
    'x: {a!: (1 & 2)} | {b: 3}',
    'x: ({a!: 1} & {a!: 2}) | {b: 3}',
    'x: {a?: (1 & 2)} | {b: 3}',
    'x: ({a!: 1} | {b: 3}) & {a!: 2}',
    'a: 1 & 2',
    'a: int & >0 & <2',
    'a: *1 | int\na: 0',
    'a: 1 | 2',
    'a: {x: 1 & 2} | {x: 3}',
    'a: [1, ...int] & [1, 2]',
    'a: [1, ...int] & [1, ...string]',
    'a: [1, ...int] & [1, "x"]',
    'n: 42\na: n',
    'a: "✓"\naz: "\\uFEFF"',
    'a: 9007199254740991',
  ];
  for (const source of cases) {
    const baseline = reference(source);
    const library = load(source);
    assert.equal(library.evaluate().ok, baseline.status === 0, source + '\n' + baseline.stderr);
    if (baseline.status === 0) assert.deepEqual(JSON.parse(library.exportJson()), JSON.parse(baseline.stdout), source);
  }
});

test('differential shape validation across generated boundary data', () => {
  const schema = String.raw`
#Name: string & =~"^[a-z][a-z0-9-]*(\\.[a-z0-9][a-z0-9-]*)*$"
#Element: {id!: #Name, count!: int & >=0 & <5, tags?: [...string]}
#Fleet: {items!: [...#Element]}
`;
  const check = load(schema).compile('#Fleet').check;
  for (const id of ['abc', 'abc.x-2', 'abc\n', 'abc\r', 'abc\r\n', 'abc\u2028', 'abc\u2029', 'É', '1bad', '', 'a..b']) {
    for (const count of [-1, 0, 2.5, 4, 5]) {
      const input = { items: [{ id, count, tags: ['x'] }] };
      const [integer, decimal] = String(count).split('.');
      const cueCount = decimal === undefined ? integer : integer + '.' + decimal;
      const source = schema + `\nresult: #Fleet & {items: [{id: ${JSON.stringify(id)}, count: ${cueCount}, tags: ["x"]}]}`;
      assert.equal(check(input), reference(source, ['export', '-e', 'result', '-']).status === 0, JSON.stringify(input));
    }
  }
});

test('hidden fields and definitions preserve local identity and stay out of CUE data', () => {
  const cases = [
    '_name: "svc"\nname: _name',
    '_value: int\nx: 1',
    '_value: 1 & 2\nx: 1',
    'x: {_value: 1 & 2, public: 1}',
    'x: {_value: string, public: 1}',
    'a: {_value: 1, value: 3, "_value": 2}\nx: a._value\ny: a["_value"]',
    '_value: 1\n#D: {_value: 2, result: _value}\nx: #D',
    '_config: {a: 1}\nx: _config & {b: 2}',
    '#D: {a: 1}\nx: #D & {_value: 2}',
    '#D: {[string]: int}\nx: #D & {_value: "text"}',
    'x: [{_hidden: 1, a: 2} == {_hidden: 2, a: 2}]',
    '_hidden: [1, 2]\nx: len(_hidden)',
    'x: len({_hidden: 1, a: 2})',
    'x: {for k,v in {_private: 1, a: 2} {(k): v}}',
    'x: {a: 1, _p: a+1, b: _p}',
    'x: {_p: 1} & {_p: 2}',
    'x: {_p: {a: 1}} & {_p: {b: 2}}\ny: x._p',
    '#D: {_p: {a: 1}}\nx: #D & {_p: {b: 2}}',
    '#D: {_p: {a: 1}}\nx: #D._p & {b: 2}',
    '#D: {_#A: {a!: int}, x: _#A}\nx: #D & {x: {a: 1}}',
    '_#D: {a!: int}\nx: _#D & {a: 1, b: 2}',
    '_#Node: {value!: int, next?: _#Node}\n#Root: _#Node\nx: #Root & {value: 1, next: {value: 2}}',
    'import "encoding/json"\nx: json.Marshal({_p: 1, b: 2, a: 3})',
    'x: *{_p: 1 & 2, a: 1} | {a: 2}',
  ];
  for (const source of cases) {
    const official = reference(source);
    const model = load(source);
    const actual = model.evaluate();
    assert.equal(actual.ok, official.status === 0, source + '\n' + official.stderr);
    if (actual.ok) assert.deepEqual(JSON.parse(model.exportJson()), JSON.parse(official.stdout), source);
  }
  const invalid = load('x: {_private: 1 & 2, public: 1}').evaluate();
  assert.deepEqual(invalid.error.path, ['x', '_private']);
});

test('quoted underscore labels remain data across compilation, completion and projections', () => {
  const schema = '_#Limit: int & >=0\n#D: {_max: 3, limit: _max, "_max"!: _#Limit}';
  const model = load(schema);
  const validator = model.compile('#D');
  for (const input of [{_max: 0}, {_max: 1, limit: 3}, {_max: -1}, {_max: 3, limit: 4}, {limit: 3}, {_max: 4, extra: 1}]) {
    const source = schema + '\nx: #D & ' + JSON.stringify(input);
    const official = reference(source, ['export', '-e', 'x', '-']);
    const completed = model.complete('#D', input);
    const valid = official.status === 0;
    assert.equal(completed.ok, valid, source);
    const materialized = {...input, limit: input.limit ?? 3};
    assert.equal(validator.check(materialized), valid, source);
    assert.equal(validator.validate(materialized).ok, valid, source);
    if (completed.ok) assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), JSON.parse(official.stdout), source);
  }
  const privateOnly = load('#D: {_private: 1, name!: string}');
  assert.deepEqual(privateOnly.jsonSchema('#D').required, ['name']);
  assert.doesNotMatch(privateOnly.types('#D').declaration, /_private/);
  assert.equal(privateOnly.compile('#D').check({name: 'svc', _private: 1}), false);
  const invalid = load('#D: {_private: 1 & 2, name!: string}').compile('#D').validate({name: 'svc'});
  assert.deepEqual(invalid.error.path, ['_private']);
  const recursive = load('_#Node: {value!: int, next?: _#Node}\n#Root: {node!: _#Node}');
  assert.match(recursive.types('#Root').declaration, /type Node = /);
  assert.doesNotMatch(recursive.types('#Root').declaration, /#Node/);
  assert.equal(recursive.compile('#Root').check({node: {value: 1, next: {value: 2}}}), true);
  for (const source of [
    'x: {_p?: int, p: *0 | _p} & {_p: 2}',
    'x: {_#A?: {p: int}, v: _#A} & {_#A: {p: 1}}',
  ]) assert.throws(() => load(source), error => error.diagnostic?.code === 'unsupported', source);
});

test('hidden declarations unify across files and remain distinct across packages', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cuerill-hidden-oracle-'));
  const root = [
    {file: 'first.cue', text: 'package app\n_pin?: int & >=0\n_pin!: int\nroot: _pin'},
    {file: 'second.cue', text: 'package app\n_pin: 3'},
  ];
  const packages = {
    left: [{file: 'left/pkg.cue', text: 'package shared\nPublic: {_private: 1, name: "svc"}\nNeeds: {_private!: int}\nread: Public._private\n_#Only: {tag: "private"}'}],
    right: [{file: 'right/pkg.cue', text: 'package shared\nPublic: {_private: 2, name: "svc"}'}],
  };
  const prefix = 'package app\nimport a "example.test/app/left:shared"\n';
  const imports = {
    resolveImport({location}) { return packages[location.split('/').at(-1)]; },
  };
  try {
    for (const subdir of ['cue.mod', 'left', 'right']) mkdirSync(join(directory, subdir));
    writeFileSync(join(directory, 'cue.mod/module.cue'), 'module: "example.test/app@v0"\nlanguage: version: "v0.17.0"');
    for (const {file, text} of [...root, ...packages.left, ...packages.right]) writeFileSync(join(directory, file), text);

    for (const body of [
      'x: a.Public & {_private: 3, name: "svc"}',
      'x: a.Public & b.Public',
      'x: a.Needs & b.Public',
      'x: (a.Public & {_private: 3})._private',
      'x: a.read',
      'x: a.Public._private',
      'x: a._#Only',
    ]) {
      const text = prefix + (body.includes('b.Public') ? 'import b "example.test/app/right:shared"\n' : '') + body;
      writeFileSync(join(directory, 'main.cue'), text);
      const oracle = spawnSync(cue, ['export', 'first.cue', 'second.cue', 'main.cue'], {
        cwd: directory, encoding: 'utf8', timeout: 10_000,
      });
      if (oracle.error) throw oracle.error;
      const model = load([...root, {file: 'main.cue', text}], imports);
      assert.equal(model.evaluate().ok, oracle.status === 0, text + '\n' + oracle.stderr);
      if (oracle.status === 0) assert.deepEqual(JSON.parse(model.exportJson()), JSON.parse(oracle.stdout), text);
    }
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('hidden presence meets match official CUE through closure and defaults', () => {
  const cases = [
    'x: {_v?: 1 & 2, p: 1}',
    'x: {_v!: 1 & 2, p: 1}',
    'x: {_v?: 2, _v: 2, p: _v}',
    'x: {_v!: 2, _v: 2, p: _v}',
    'x: {_v?: int} & {_v: "1"}',
    'x: {_v!: int} & {_v: "1"}',
    'x: {_v!: int} & {_v: int}',
    'x: {_v?: 2} & {_v!: 2}',
    'x: {_v?: 1} & {_v?: 2}',
    'x: *{_v!: int, p: 1} | {p: 2}',
    'x: *{_v!: _|_, p: 1} | {p: 2}',
    'x: (*{_v!: int, p: 1} | {p: 2}) & {_v: 2}',
    'x: {o: {_v!: 2, _v: 2}, p: o._v}',
    'x: {_v?: int} & {_v: 2}\ny: x._v',
    'x: { _#D?: int, p: 1 }',
    'x: { _#D!: int, p: 1 }',
    'x: {_#D?: int} & {_#D: 1}\ny: x._#D',
    'x: close({_v?: int}) & {_v: 1}',
    '#D: {_v?: int}\nx: #D & {_v: 1}',
    '#D: {_v?: int}\nx: #D & {_v: "s"}',
    '#D: {_v!: int}\nx: #D & {"_v": 1}',
    '#D: {_v?: int}\nx: {#D, _v: "s"}',
    'x: {_hidden: {_v!: int}, p: 1}',
    'x: {_v?: 1, p: 1} == {p: 1}',
  ];
  for (const source of cases) {
    const official = reference(source);
    const model = load(source);
    const result = model.evaluate();
    assert.equal(result.ok, official.status === 0, source + '\n' + official.stderr);
    if (result.ok) assert.deepEqual(JSON.parse(model.exportJson()), JSON.parse(official.stdout), source);
  }
  const nested = load('x: {visible: {_required!: int}}').evaluate();
  assert.equal(nested.error.code, 'required');
  assert.deepEqual(nested.error.path, ['x', 'visible', '_required']);
});

test('external values cannot satisfy required hidden fields with quoted data', () => {
  const schemas = [
    '#D: {_pin!: int, "_pin"!: int}',
    '#D: {_pin?: _|_, "_pin"!: int}',
    '#D: {_pin!: int, "_pin"!: int} & {_pin: 2}',
    '#D: {_pin!: int, "_pin"!: int} | {name!: string}',
    '#D: {_#Pin!: int, "_pin"!: int}',
  ];
  for (const schema of schemas) {
    const model = load(schema);
    const validator = model.compile('#D');
    for (const input of [{_pin: 2}, {name: 'test'}, {}, {_pin: 'no'}]) {
      const source = schema + '\nx: #D & ' + JSON.stringify(input);
      const official = reference(source, ['export', '-e', 'x', '-']);
      const complete = model.complete('#D', input);
      const valid = official.status === 0;
      assert.equal(complete.ok, valid, source);
      assert.equal(validator.check(input), valid, source);
      assert.equal(validator.validate(input).ok, valid, source);
      if (complete.ok) assert.deepEqual(JSON.parse(JSON.stringify(complete.value)), JSON.parse(official.stdout), source);
    }
  }
  const missing = load(schemas[0]);
  const input = {_pin: 2};
  for (const result of [missing.complete('#D', input), missing.compile('#D').validate(input)]) {
    assert.equal(result.error.code, 'required');
    assert.deepEqual(result.error.path, ['_pin']);
  }
  assert.match(missing.types('#D').declaration, /type D = never/);
  assert.deepEqual(missing.jsonSchema('#D').allOf, [false]);
  const present = load(schemas[2]);
  assert.match(present.types('#D').declaration, /"_pin": number/);
  assert.deepEqual(present.jsonSchema('#D').required, ['_pin']);
});

test('JSON marshaling and validation use official CUE hidden presence rules', () => {
  const cases = [
    'x: json.Marshal({_v!: int, p: 1})',
    'x: json.Marshal({_v!: _|_, p: 1})',
    'x: json.Marshal({_v?: _|_, p: 1})',
    'x: json.MarshalStream([{_v!: int, p: 1}, {_v?: _|_, p: 2}])',
    '#D: {_v!: int, p!: string}\nx: json.Validate("{\\"p\\":\\"yes\\"}", #D)',
    '#D: {_v?: _|_, p!: string}\nx: json.Validate("{\\"p\\":\\"yes\\"}", #D)',
    '#D: {_v!: int, p!: string} & {_v: 2}\nx: json.Validate("{\\"p\\":\\"yes\\"}", #D)',
  ];
  for (const body of cases) {
    const source = 'import "encoding/json"\n' + body;
    const official = reference(source, ['export', '-e', 'x', '-']);
    const model = load(source);
    assert.equal(model.evaluate('x').ok, official.status === 0, source);
    if (official.status === 0) assert.deepEqual(JSON.parse(model.exportJson('x')), JSON.parse(official.stdout), source);
  }
  const schema = 'import "encoding/json"\n#Inner: {_pin!: int, "_pin"!: int}\n#D: {payload!: json.Validate(#Inner)}';
  const model = load(schema);
  const input = {payload: '{"_pin":2}'};
  assert.equal(model.compile('#D').check(input), false);
  assert.equal(model.complete('#D', input).ok, false);
});

test('deferred hidden aliases read authored conjuncts, scopes, and static selectors', () => {
  const sources = [
    'x: {_p?: int, p: _p} & {_p: 2}',
    'x: {_p!: int, p: _p} & {_p: 2}',
    'x: {_p: *1 | int, p: _p} & {_p: 2}',
    'x: {_p: *1 | int, p: _p} & {_p: 2} & {p: 3}',
    'x: {_p?: int, p?: _p}',
    'x: {_p?: int, p: _p}',
    'x: *{_p?: int, y: _p} | {y: 2}',
    'x: *{_p!: int, y: _p} | {y: 2}',
    'x: *{_p!: int, y: 1} | {y: 2}',
    'x: {_p?: int, child: {p: _p}} & {_p: 2}',
    'x: {_p?: int, p: x._p} & {_p: 2}',
    'x: {_p?: [...int], p: _p} & {_p: [1, 2]}',
    'x: {_p?: {a: int}, p: _p} & {_p: {a: 2, b: 3}}',
    'x: {_p?: {child: {v: int}}, p: _p.child.v} & {_p: {child: {v: 2}}}',
    'x: {c: {_p?: int, "_p": 3}, p: c._p} & {c: {_p: 2}}',
    'x: {c: {_p: *1 | int}, p: c._p} & {c: {_p: 2}}',
    'x: {_#A?: int, p: _#A} & {_#A: 2}',
    'x: {_p?: int, _q?: int, p: _p & _q} & {_p: 2, _q: 2}',
    'x: {_p?: int, _q?: int, p: _p & _q} & {_p: 2, _q: 3}',
    'x: {_p?: int, p: _p} & {_p: int, p: _p} & {_p: 2}',
    'x: {c: {_p: 3}, value: c._p}\ny: x.value',
    'x: {_p: [1, 2], v: _p[0]}\ny: x.v',
  ];
  for (const source of sources) {
    const oracle = reference(source);
    const model = load(source);
    const actual = model.evaluate();
    assert.equal(actual.ok, oracle.status === 0, source + '\n' + oracle.stderr);
    if (actual.ok) assert.deepEqual(JSON.parse(model.exportJson()), JSON.parse(oracle.stdout), source);
  }

  const missing = load('x: {_p?: int, out: _p} & {"_p": 2}').evaluate('x');
  assert.equal(missing.error.code, 'incomplete');
  assert.deepEqual(missing.error.path, ['out']);
  assert.match(missing.error.message, /_p/);
});

test('deferred hidden alias contracts specialize without reading JavaScript private substitutes', () => {
  const cases = [
    ['{_p?: int, p: _p} & {_p: 2}', [{}, {p: 2}, {p: 3}, {_p: 2, p: 2}]],
    ['{_p?: int, p?: _p}', [{}, {p: 2}, {_p: 2}]],
    ['{_p?: int, child: {p: _p}} & {_p: 2}', [{}, {child: {p: 2}}, {child: {p: 3}}]],
    ['{c: {_p?: int, "_p": 3}, p: c._p} & {c: {_p: 2}}', [{}, {p: 2, c: {_p: 3}}, {p: 3, c: {_p: 3}}, {p: 2, c: {_p: 2}}]],
    ['{_p?: {a: 2}, p: _p} & {_p: {a: 2}}', [{}, {p: {a: 2}}, {p: {a: 2, b: 1}}]],
    ['{_p?: [...int], p: _p} & {_p: [1, 2]}', [{}, {p: [1, 2]}, {p: [1, 3]}, {p: [1]}]],
    ['*{_p?: int, y: _p} | {y: 2}', [{}, {y: 2}, {y: 1}]],
  ];
  for (const [expr, inputs] of cases) {
    const schema = '#D: ' + expr;
    const model = load(schema);
    const validator = model.compile('#D');
    for (const input of inputs) {
      const source = schema + '\nx: #D & ' + JSON.stringify(input);
      const oracle = reference(source, ['export', '-e', 'x', '-']);
      const result = model.complete('#D', input);
      const valid = oracle.status === 0;
      assert.equal(result.ok, valid, source + '\n' + oracle.stderr);
      if (result.ok) {
        const expected = JSON.parse(oracle.stdout);
        assert.deepEqual(JSON.parse(JSON.stringify(result.value)), expected, source);
        assert.equal(validator.check(expected), true, source);
      }
      const completeInput = valid && Object.keys(JSON.parse(oracle.stdout)).length === Object.keys(input).length;
      if (!valid || completeInput) {
        assert.equal(validator.check(input), valid, source);
        assert.equal(validator.validate(input).ok, valid, source);
      }
    }
  }
  const shaped = load('#D: {_p?: int, p: _p} & {_p: 2}');
  assert.match(shaped.types('#D').declaration, /"p": 2/);
  assert.equal(shaped.jsonSchema('#D').properties.p.const, 2);
  const optionalReceiver = load('#D: {c?: {_p: 2}, p: c._p}');
  assert.throws(() => optionalReceiver.compile('#D'), error => error.diagnostic?.code === 'unsupported');
});

test('JSON text validation resolves deferred hidden aliases from authored schemas', () => {
  const schema = 'import "encoding/json"\n#Inner: {_pin!: int, value: _pin} & {_pin: 2}\n#D: {payload!: json.Validate(#Inner)}';
  const model = load(schema);
  const validator = model.compile('#D');
  for (const payload of ['{"value":2}', '{"value":3}', '{"_pin":2,"value":2}', '{}']) {
    const input = {payload};
    const source = schema + '\nx: #D & ' + JSON.stringify(input);
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(validator.check(input), oracle.status === 0, source);
    assert.equal(model.complete('#D', input).ok, oracle.status === 0, source);
  }
});

test('file embeddings manifest concrete scalar and list roots with official CUE', () => {
  const cases = [
    '[1, 2]', '1', 'null', "'abc'", '"hello"', 'true', '*2 | int',
    'package _\n1', 'package p\n[1, 2]',
    '#List: [1, ...int]\n#List\n[1, 2]',
    'let v = 2\nv', 'import "strings"\nstrings.Join(["a", "b"], "-")',
    '1\n1', '1\n2', '1\n_|_', 'int', '[1, 2]\n{}', '{}\n[1, 2]',
    '[1, 2]\n#D: {a: 1}', '[1, 2]\n#D: 1 & 2',
    '[1, 2]\n_v: 1', '[1, 2]\n_v: 1 & 2', '[1, 2]\n_v!: int',
    '[1, 2]\n_v?: _|_', '[1, 2]\na?: 1', '[1, 2]\na!: 1', '[1, 2]\na: 1',
    '[string]: int\n1', '[1, 2]\nfor k in [] {(k): 1}', '[1, 2]\nif true {}',
  ];
  for (const source of cases) {
    const oracle = reference(source);
    const model = load(source);
    assert.equal(model.evaluate().ok, oracle.status === 0, source + '\n' + oracle.stderr);
    if (oracle.status === 0) assert.deepEqual(JSON.parse(model.exportJson()), JSON.parse(oracle.stdout), source);
  }
  const named = load('[1, 2]\n#Element: uint8');
  assert.equal(named.compile('#Element').check(255), true);
  assert.equal(named.compile('#Element').check(256), false);
});

test('file struct embeddings preserve lexical visibility, closure, patterns and named fields', () => {
  const cases = [
    '{a: 1}\nb: 2',
    'a: 1\n{b: a+1}',
    '#A: {x: 1}\n#A\ny: 2',
    '#A: {x: {a: 1}}\n#A\nx: {b: 2}',
    '#A: {record: {id: 1}}\n#A\nrecord: {extra: 2}\ny: record & {third: 3}',
    'close({a: 1})\nb: 2',
    'close({record: {id: 1}})\nrecord: {extra: 2}\ny: record & {third: 3}',
    '{a: 1}\na: *2 | int\nb: a',
    '{a: 1, child: {p: 1}}\n{a: 1, child: {q: 2}}',
    'let f = {tag: "x"}\n*{tag: "y"} | f',
    '(1 | {a: 2})\na: 2',
    '({a: 1} | [2])\na?: 2',
    '({a: 1} | *[2])\na?: 2',
    '#R: {[string]: int}\n#R\na: 1',
    '#R: {[string]: int}\n#R\na: "no"',
    '#R: {x: 1}\n(#R | 1)\nx: 1\ny: 2',
    '{a: 1}\nfor k in ["b"] {(k): 2}',
    '{_p: 1}\n_p: 2',
  ];
  for (const source of cases) {
    const oracle = reference(source);
    const model = load(source);
    assert.equal(model.evaluate().ok, oracle.status === 0, source + '\n' + oracle.stderr);
    if (oracle.status === 0) assert.deepEqual(JSON.parse(model.exportJson()), JSON.parse(oracle.stdout), source);
  }
  for (const source of ['{a: 1}\nb: a+1', '#A: {x: 1}\n#A\ny: x+2']) {
    assert.notEqual(reference(source).status, 0, source);
    assert.throws(() => load(source), error => error.diagnostic?.code === 'reference', source);
  }
  assert.equal(load('{a: 1}').evaluate('a').value, 1);
  assert.equal(load('1 | {a: 2}\na: 2').evaluate('a').value, 2);
  assert.throws(() => load('({a: 1} | {a: 2})\na: *2 | int\nb: a'), error => error.diagnostic?.code === 'unsupported');
});

test('struct embeddings unify values and preserve CUE closure and lexical scope', () => {
  const cases = [
    'x: {2}',
    'x: {[...int], [1, 2]}',
    'x: {(*1 | int)}',
    '#List: [1, ...int]\nx: {#List, [1, 2]}',
    '#Number: int\nx: {#Number, 2}',
    '#List: {[...{value: int}]}\nx: #List & [{value: 1, extra: true}]',
    '#List: {[...{value: int}]}\nx: #List & [{value: 1}]',
    'x: {[1, 2], optional?: 3, [string]: int}',
    'x: {[1, 2], required!: int}',
    'x: {[1, 2], _private!: int}',
    'x: {[1, 2], _private: 3}',
    'x: {[1, 2], if true {}}',
    'x: {[1, 2], for k in [] {(k): 1}}',
    'x: {{a: 1}, for k in ["b"] {(k): 2}}',
    'x: {let v = 2, v}',
    'x: {{a: 1}, [string]: int, b: 2} & {c: 3}',
    'x: {{a: 1}, a: *2 | int, b: a}',
    'x: {a: 1, {b: a + 1}}',
    'x: {({a: 1} | 2), a: 1}',
    'x: {({a: 1} | *2), a?: 2}',
    'x: {close({a: 1}), b: 2}',
    'x: {close({a: 1}), b: 2} & {c: 3}',
    'x: {close({r: {a: 1}}), r: {b: 2}, q: {k: 1}} & {r: {c: 3}, q: {j: 2}}',
    '#Base: {r: {a: 1}}\nx: {#Base, r: {b: 2}}',
    '#Base: {r: {a: 1}, ...}\nx: {#Base, q: {k: 1}} & {q: {j: 2}}',
    '#Base: {r: {a: 1}, ...}\nx: {#Base, r: {b: 2}} & {r: {c: 3}}',
    '#Pattern: {[=~"^x"]: int}\nx: {#Pattern, fixed: 1} & {x1: 3}',
    '#Pattern: {[=~"^x"]: int}\nx: {#Pattern, fixed: 1} & {y1: 3}',
    '#Base: {a: 1}\nx: {#Base & {a: 1}}',
    'x: close({{[=~"^x"]: int}, fixed: 1}) & {x1: 2}',
    'x: close({{[=~"^x"]: int}, fixed: 1}) & {y1: 2}',
  ];
  for (const source of cases) {
    const official = reference(source, ['export', '-e', 'x', '-']);
    const model = load(source);
    assert.equal(model.evaluate('x').ok, official.status === 0, source + '\n' + official.stderr);
    if (official.status === 0) assert.deepEqual(JSON.parse(model.exportJson('x')), JSON.parse(official.stdout), source);
  }

  const invisible = 'x: {{a: 1}, b: a}';
  assert.notEqual(reference(invisible).status, 0);
  assert.throws(() => load(invisible), error => error.diagnostic?.code === 'reference');

  for (const source of [
    'x: {({a: 1} | {a: 2}), a: int, b: a} & {a: 1}',
    'x: {(close({a: 1}) | 2), a: 1}',
    '#Pattern: {r: {id: 1}, [=~"^x"]: int}\nx: {#Pattern, {r: {extra: true}}}',
  ]) {
    assert.equal(reference(source).status, 0, source);
    assert.throws(() => load(source), error => error.diagnostic?.code === 'unsupported', source);
  }
});

test('embedded constraints share defaults and closure across completion, validation and generated types', () => {
  const source = '#Service: {{port: *8080 | uint16}, labels: {[...string]}, region!: string}';
  const model = load(source);
  const validator = model.compile('#Service');
  assert.match(model.types('#Service').declaration, /"region": string/);
  assert.match(model.types('#Service').declaration, /"port": 8080 \| number/);
  assert.match(model.types('#Service').declaration, /"labels": \[\.\.\.\(string\)\[\]\]/);
  for (const input of [
    { region: 'west', labels: [] },
    { region: 'west', labels: ['backend'], port: 9000 },
    { region: 'west', labels: ['backend'], port: 70000 },
    { region: 'west', labels: [1] },
    { labels: [] },
    { region: 'west', labels: [], extra: true },
  ]) {
    const official = reference(source + '\nx: #Service & ' + JSON.stringify(input), ['export', '-e', 'x', '-']);
    const completed = model.complete('#Service', input);
    assert.equal(completed.ok, official.status === 0, JSON.stringify(input) + '\n' + official.stderr);
    if (completed.ok) {
      const expected = JSON.parse(official.stdout);
      assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected);
      assert.equal(validator.check(expected), true);
    } else {
      assert.equal(validator.check(input), false);
    }
  }
});

test('file embeddings compose across package files and imports can select the root value', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cuerill-file-embedding-oracle-'));
  const packages = {
    listdata: [
      {file: 'listdata/first.cue', text: 'package listdata\n#List: [1, ...int]\n#List'},
      {file: 'listdata/second.cue', text: 'package listdata\n[1, 2]'},
    ],
    objectdata: [
      {file: 'objectdata/first.cue', text: 'package objectdata\n{record: {id: 1}}'},
      {file: 'objectdata/second.cue', text: 'package objectdata\n_extra: 5\nvisible: _extra'},
    ],
  };
  try {
    for (const subdir of ['cue.mod', ...Object.keys(packages)]) mkdirSync(join(directory, subdir));
    writeFileSync(join(directory, 'cue.mod/module.cue'), 'module: "example.test/root@v0"\nlanguage: version: "v0.17.0"');
    for (const {file, text} of Object.values(packages).flat()) writeFileSync(join(directory, file), text);
    for (const inputs of Object.values(packages)) {
      const oracle = spawnSync(cue, ['export', ...inputs.map(({file}) => file)], {cwd: directory, encoding: 'utf8', timeout: 10_000});
      if (oracle.error) throw oracle.error;
      assert.equal(oracle.status, 0, oracle.stderr);
      assert.deepEqual(JSON.parse(load(inputs).exportJson()), JSON.parse(oracle.stdout));
    }
    for (const body of [
      'import "example.test/root/listdata"\nlistdata',
      'import "example.test/root/listdata"\nfirst: listdata[0]\nwhole: listdata',
      'import "example.test/root/objectdata"\nobjectdata\nadded: 6',
      'import "example.test/root/objectdata"\nroot: objectdata & {record: {new: 2}, _extra: 9}',
      'import "example.test/root/objectdata"\nx: objectdata.record.id',
    ]) {
      const text = 'package app\n' + body;
      const file = 'app.cue';
      writeFileSync(join(directory, file), text);
      const oracle = spawnSync(cue, ['export', file], {cwd: directory, encoding: 'utf8', timeout: 10_000});
      if (oracle.error) throw oracle.error;
      const model = load([{file, text}], {resolveImport: ({packageName}) => packages[packageName]});
      assert.equal(oracle.status, 0, text + '\n' + oracle.stderr);
      assert.deepEqual(JSON.parse(model.exportJson()), JSON.parse(oracle.stdout), text);
    }
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('predeclared integer ranges and reserved aliases match official CUE at exact boundaries', () => {
  const cases = [
    ['uint', ['0', '-1', '1.0', '9007199254740993']],
    ['rune', ['0', '-1', '0xD800', '0x10FFFF', '0x110000', '1.0']],
  ];
  for (const width of [8n, 16n, 32n, 64n, 128n]) {
    const signed = 1n << (width - 1n);
    const unsigned = 1n << width;
    cases.push(
      ['int' + width, [-signed - 1n, -signed, signed - 1n, signed, '1.0']],
      ['uint' + width, [-1n, 0n, unsigned - 1n, unsigned, '0.0']],
    );
  }
  for (const [name, numbers] of cases) {
    for (const alias of [name, '__' + name]) {
      for (const number of numbers) {
        const source = 'x: ' + alias + ' & ' + number;
        const expected = reference(source, ['export', '-e', 'x', '-']);
        const model = load(source);
        if (expected.status === 0) {
          assert.equal(model.exportJson('x'), expected.stdout.trim(), source);
        } else {
          assert.equal(model.evaluate('x').ok, false, source);
        }
      }
    }
  }
});

test('predeclared float ranges use exact decimal bounds and preserve both numeric kinds', () => {
  const ranges = [
    ['float32', '3.40282346638528859811704183484516925440e38', '3.40282346638528859811704183484516925441e38'],
    ['float64', '1.797693134862315708145274237317043567981e308', '1.797693134862315708145274237317043567982e308'],
  ];
  for (const [name, edge, outside] of ranges) {
    for (const literal of ['1', '1.0', '1e-500', edge, '-' + edge, outside, '-' + outside]) {
      const source = 'import "encoding/json"\nx: json.Validate(' + JSON.stringify(literal) + ', __' + name + ')';
      const expected = reference(source, ['export', '-e', 'x', '-']);
      assert.equal(load(source).evaluate('x').ok, expected.status === 0, source);
    }
    for (const kind of ['int', 'float']) {
      const value = kind === 'int' ? '1' : '1.0';
      const source = 'x: ' + name + ' & ' + kind + ' & ' + value;
      const expected = reference(source, ['export', '-e', 'x', '-']);
      assert.equal(expected.status, 0, source);
      assert.equal(load(source).evaluate('x').value, 1, source);
    }
  }
});

test('predeclared ranges follow lexical scoping and share completion and compiled constraints', () => {
  const scoped = [
    'uint8: 300\nx: {shadowed: uint8 & 300, reserved: __uint8 & 255}',
    'let uint8 = "local"\nx: uint8',
    '"uint8": 300\nx: uint8 & 255',
    'x: [for n in [0, 1, 255] {uint8 & n}]',
    'x: [for uint8 in [256] {uint8}]',
    'x: [for n in [] {uint8}]',
    "x: __bytes & 'abc'",
  ];
  for (const source of scoped) {
    const expected = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(expected.status, 0, source + '\n' + expected.stderr);
    assert.deepEqual(JSON.parse(load(source).exportJson('x')), JSON.parse(expected.stdout), source);
  }

  const schema = '#Packet: {count!: uint8, signed!: int16, code: *128 | uint16}';
  const model = load(schema);
  const validator = model.compile('#Packet');
  for (const input of [
    {count: 0, signed: -32768}, {count: 255, signed: 32767}, {count: -1, signed: 1},
    {count: 256, signed: 1}, {count: 0, signed: 32768}, {count: 0, signed: -32769},
    {count: 1.5, signed: 1}, {count: 0, signed: 0, code: 65535}, {count: 0, signed: 0, code: 65536},
  ]) {
    const source = schema + '\nx: #Packet & ' + JSON.stringify(input);
    const expected = reference(source, ['export', '-e', 'x', '-']);
    const valid = expected.status === 0;
    const completed = model.complete('#Packet', input);
    assert.equal(completed.ok, valid, source);
    assert.equal(validator.check({...input, code: input.code ?? 128}), valid, source);
    assert.equal(validator.validate({...input, code: input.code ?? 128}).ok, valid, source);
    if (completed.ok) assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), JSON.parse(expected.stdout), source);
  }

  assert.match(model.types('#Packet').declaration, /"count": number/);
  assert.ok(model.types('#Packet').runtimeOnly.includes('numeric bounds'));
  assert.deepEqual(model.jsonSchema('#Packet').properties.count, {type: 'integer', minimum: 0, maximum: 255});
  assert.throws(() => load('#N: uint64').jsonSchema('#N'), error => error.diagnostic?.code === 'unsupported');
});

test('nested right-hand defaults fail closed in configuration export', () => {
  const source = 'x: (*1 | 2 | 3) & (2 | 3) & ((*2 | 3) | 3)';
  const official = reference(source);
  assert.notEqual(official.status, 0);
  assert.match(official.stderr, /incomplete value/);
  const program = load(source);
  const result = program.evaluate();
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'unsupported');
  assert.equal(program.compile('x').check(2), true);
  assert.equal(program.compile('x').check(3), true);
});

test('external data completion against official CUE export with a JSON data file', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cuerill-oracle-complete-'));
  const schemaPath = join(directory, 'schema.cue');
  const dataPath = join(directory, 'input.json');
  const cases = [
    ['{host!: string, port: *8080 | int}', { host: 'localhost' }],
    ['{host!: string, port: *8080 | int}', { host: 'localhost', port: 3000 }],
    ['{host!: string, port: *8080 | int}', { port: 3000 }],
    ['{host!: string, port: *8080 | int}', { host: 'localhost', port: '3000' }],
    ['{port!: *8080 | int}', {}],
    ['{port?: *8080 | int}', {}],
    ['{port?: *8080 | int}', { port: 4000 }],
    ['{host!: string, port: *8080 | int}', { host: 'localhost', extra: 1 }],
    ['{child: {port: *443 | int}, items!: [...{visible: *true | bool}]}', { items: [{}, { visible: false }] }],
    ['{items!: [1, ...int]}', { items: [1, 2] }],
    ['{items!: [1, ...int]}', { items: [1, 2.5] }],
    ['{rate: *0.125 | (number & >=.1 & <.75)}', {}],
    ['{rate: *0.125 | (number & >=.1 & <.75)}', { rate: 0.25 }],
    ['{rate: *0.125 | (number & >=.1 & <.75)}', { rate: 0.75 }],
    ['{rate!: float & >=.5 & <2.}', { rate: 1.25 }],
    ['{rate!: float & >=.5 & <2.}', { rate: 1 }],
    ['{rate!: 1.0}', { rate: 1 }],
    ['{rate: *125e-3 | (number & >=1e-1 & <75e-2)}', {}],
    ['{rate: *125e-3 | (number & >=1e-1 & <75e-2)}', { rate: 0.75 }],
    ['{values!: {[string]: {n: *2 | int}}}', { values: { first: {}, other: { n: 3 } } }],
    ['{kind: "a", a: *1 | int} | {kind: "b", b: *2 | int}', { kind: 'b' }],
    ['*{kind: "a", a: *1 | int} | {kind: "b", b: *2 | int}', {}],
    ['{kind: "a", a: *1 | int} | {kind: "b", b: *2 | int}', {}],
    ['{a: 1} | {a: 1, b?: 2}', { a: 1 }],
    ['{a: 1, b?: 2} | {a: 1, b?: 2}', { a: 1 }],
    ['{source!: int, alias: source}', { source: 5 }],
    ['{source!: int, alias: source}', { source: 5, alias: 6 }],
    ['{source!: int, alias: source}', { alias: 6 }],
    ['{source: int, alias: source, next: alias}', { source: 5 }],
    ['{source: *1 | int, alias: source}', { alias: 6 }],
    ['{source?: int, alias: source}', { source: 6 }],
    ['{source?: int, alias: source}', {}],
    ['{nested!: {source!: int, alias: source}}', { nested: { source: 4 } }],
    ['{items!: [...{source!: int, alias: source}]}', { items: [{ source: 3 }, { source: 4 }] }],
    ['{x: {a: 1, b?: 2}} | {x: {a: 1, b?: 3}}', { x: {} }],
    ['{a: *1 | 2} | {a: 1}', {}],
    ['{a: []} | {a: [...int]}', {}],
    ['{a: [...int]} | {a: [...number]}', {}],
    ['{[string]: int} | {[string]: number}', {}],
    ['{zero: *5 | int, flag: *true | bool, empty: *"x" | string, nullable: *"x" | null, fraction!: number}', {
      zero: 0, flag: false, empty: '', nullable: null, fraction: 2.5,
    }],
  ];
  try {
    for (const [definition, input] of cases) {
      const source = '#Config: ' + definition;
      const json = JSON.stringify(input);
      writeFileSync(schemaPath, source);
      writeFileSync(dataPath, json);
      const official = reference(undefined, ['export', '-d', '#Config', schemaPath, dataPath]);
      const result = load([{ file: 'schema.cue', text: source }]).complete('#Config', input);
      const label = source + '\n' + json + '\n' + official.stderr;
      assert.equal(result.ok, official.status === 0, label + JSON.stringify(result));
      if (result.ok) assert.deepEqual(JSON.parse(JSON.stringify(result.value)), JSON.parse(official.stdout), label);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('local references and static selectors agree with official CUE export', () => {
  const valid = [
    'x: {copy: port, port: 8080}',
    'x: {a: 1, inner: {echo: a}, separate: {a: 2, echo: a}}',
    'a: 1\nx: {a: 2, inner: {echo: a}}\ny: {echo: a}',
    'x: {a: int, a: 8, copy: a}',
    'limit: 5\nx: {a: limit, list: [{echo: a}, limit]}',
    'a: 9\nx: {"a": 1, b: a, c: x."a"}',
    'x: {a: 1, "a": 1, b: a}',
    'x: {copy: inner."long-key", inner: {"long-key": 1}}',
    'x: {inner: {v: 1}, b: inner.\nv}',
    'x: {inner: {child: {v: 1}}, b: inner.child.v}',
    'x: {a: 1, b: x.a}',
    'x: {l: {a: r.b, c: 2}, r: {b: l.c}}',
    'x: b.port\nb: {port: 2, copy: x}',
    'b: {port: 2, copy: x}\nx: b.port',
    'x: #B.port\n#B: {port: 2, copy: x}',
    'x: {r: {b: l.c}, l: {a: r.b, c: 2}}',
    '#Defaults: {port: 80}\nx: {port: #Defaults.port}',
    '#Defaults: {port: 80, alias: #Defaults.port}\nx: #Defaults',
    'a: 7\nx: {a: 1}\nx: {b: a}',
    'x: {inner: {a: 1}} & {inner: {other: 2}}\ny: x.inner.other',
    '#Base: {port: 80}\n#Schema: {#Base, extra: 1}\nx: #Schema.port',
  ];
  for (const source of valid) {
    const official = reference(source);
    assert.equal(official.status, 0, source + '\n' + official.stderr);
    assert.deepEqual(JSON.parse(load(source).exportJson()), JSON.parse(official.stdout), source);
  }

  const invalid = [
    ['x: {"a": 1, b: a}', 'reference'],
    ['x: {a: 1} & {b: a}', 'reference'],
    ['x: {a: 1}\nx: {b: a}', 'reference'],
    ['x: {a: b, b: a}', 'cycle'],
    ['x: {a: x.a}', 'cycle'],
  ];
  for (const [source, expected] of invalid) {
    assert.notEqual(reference(source).status, 0, source);
    assert.throws(() => load(source), error => error instanceof CueError && error.diagnostic.code === expected, source);
  }
});

test('guarded recursive structs complete and validate finite trees like official CUE', async () => {
  const schema = `
#Node: {
  name!: string
  rank: *0 | int
  children: [...#Node]
  next?: #Node | null
  branches?: {[string]: #Node}
}
#Envelope: {root!: #Node}
`;
  const program = load(schema);
  const validator = program.compile('#Envelope');
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const projection = program.jsonSchema('#Envelope');
  const checkJson = new Ajv2020({strict:false, ownProperties:true}).compile(projection);
  assert.match(JSON.stringify(projection), /"\$ref":"#\/\$defs\/Recursive1"/);
  assert.match(program.types('#Node').declaration, /export type Node = .*"children": \[\.\.\.\(Node\)\[\]\]/);
  const projected = program.types(['#Envelope', '#Node']).declaration;
  assert.match(projected, /export type Envelope/);
  assert.match(projected, /export type Node/);
  assert.equal((projected.match(/type Node =/g) ?? []).length, 1);
  for (const root of [
    {name:'a'},
    {name:'a',children:[{name:'b'},{name:'c',rank:2,children:[{name:'d'}]}]},
    {name:'a',next:{name:'b',next:null},branches:{east:{name:'c',branches:{deeper:{name:'d'}}}}},
    {name:'a',children:[{name:'b',next:{name:'d',unexpected:true}}]},
    {name:'a',children:[{rank:3}]},
    {name:'a',branches:{invalid:{name:5}}},
    {name:'a',next:[]},
  ]) {
    const input = {root};
    const source = schema + '\nout: #Envelope & ' + JSON.stringify(input);
    const official = reference(source, ['export', '-e', 'out', '-']);
    const completed = program.complete('#Envelope', input);
    assert.equal(completed.ok, official.status === 0, source + '\n' + official.stderr);
    assert.equal(validator.check(input), validator.validate(input).ok, source);
    assert.equal(validator.check(input), checkJson(input), source);
    if (!completed.ok) continue;

    const expected = JSON.parse(official.stdout);
    assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, source);
    assert.deepEqual(JSON.parse(load(source).exportJson('out')), expected, source);
    assert.equal(validator.check(expected), true, source);
    assert.equal(checkJson(expected), true, source);
  }
});

test('recursive definitions retain lexical identity, closure, and depth limits', async () => {
  const schema = `
#A: {#Node: {a!: int, next?: #Node}, root!: #Node}
#B: {#Node: {b!: string, next?: #Node}, root!: #Node}
#Both: {one!: #A, two!: #B}
`;
  const program = load(schema);
  const validator = program.compile('#Both');
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const checkJson = new Ajv2020({strict:false, ownProperties:true}).compile(program.jsonSchema('#Both'));
  const both = {one:{root:{a:1,next:{a:2}}},two:{root:{b:'root',next:{b:'leaf'}}}};
  for (const [input, valid] of [[both, true], [{...both,two:{root:{b:'root',next:{a:1}}}}, false]]) {
    const source = schema + '\nout:#Both & ' + JSON.stringify(input);
    const official = reference(source, ['export','-e','out','-']);
    assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
    assert.equal(validator.check(input), valid);
    assert.equal(checkJson(input), valid);
  }
  assert.match(program.types('#Both').declaration, /type Node2 =/);

  const node = load('#Node:{id!:int, next?:#Node}');
  const recursive = node.compile('#Node');
  let value = {id:1};
  for (let index = 0; index < 110; index++) value = {id:index,next:value};
  assert.equal(recursive.check(value), false);
  assert.equal(recursive.validate(value).error.code, 'limit');
  assert.equal(node.complete('#Node', value).error.code, 'limit');
  const cyclic = {id:0};
  cyclic.next = cyclic;
  assert.equal(recursive.check(cyclic), false);
  assert.equal(node.complete('#Node', cyclic).error.code, 'cycle');
  assert.throws(() => load('#Node:{id!:int,next:#Node}'), (error) => error.diagnostic?.code === 'cycle');
});

test('recursive nodes resolve live fields in their own lexical occurrence', () => {
  const schema = String.raw`
#Node: {
  n!: int
  twice: n*2
  copy: n
  valid: n > 0
  text: "\(n)"
  meta: {again:n*3}
  next?: #Node
  children: [...#Node]
  count: len(children)
  cap?: >=n
  branches?: {[string]: #Node}
}
`;
  const program = load(schema);
  const validator = program.compile('#Node');
  const good = {n:1,next:{n:2,cap:2},children:[{n:3}],branches:{a:{n:4}}};
  for (const input of [
    good,
    {n:0,next:{n:-2,next:{n:3}}},
    {...good,next:{n:2,twice:3}},
    {...good,next:{n:2,meta:{again:3}}},
    {...good,children:[{n:3,count:1}]},
    {...good,branches:{a:{n:4,copy:1}}},
    {...good,next:{n:2,cap:1}},
    {...good,next:{n:2,extra:true}},
    {...good,next:{}},
  ]) {
    const source = schema + '\nx:#Node & ' + JSON.stringify(input);
    const official = reference(source, ['export','-e','x','-']);
    const completed = program.complete('#Node', input);
    assert.equal(completed.ok, official.status === 0, source + '\n' + official.stderr);
    if (!completed.ok) continue;

    const expected = JSON.parse(official.stdout);
    assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, source);
    assert.deepEqual(JSON.parse(load(source).exportJson('x')), expected, source);
    assert.equal(validator.check(expected), true, source);
    assert.equal(validator.validate(expected).ok, true, source);
  }

  const completed = program.complete('#Node', good).value;
  const wrong = {...completed,next:{...completed.next,meta:{again:3}}};
  assert.equal(validator.check(wrong), false);
  assert.deepEqual(validator.validate(wrong).error.path, ['next','meta','again']);
  assert.throws(() => program.jsonSchema('#Node'), error => error.diagnostic?.code === 'unsupported');
  const generated = program.types('#Node');
  assert.match(generated.declaration, /"next"\?: Node/);
  assert.match(generated.declaration, /"twice": number/);
  assert.ok(generated.runtimeOnly.includes('computed field equality'));
  assert.ok(generated.runtimeOnly.includes('field alias equality'));

  let deep = {n:1, twice:2, copy:1, valid:true, text:'1', meta:{again:3}, children:[], count:0};
  for (let depth = 0; depth < 110; depth++) deep = {...deep,next:deep};
  assert.equal(validator.check(deep), false);
  assert.equal(validator.validate(deep).error.code, 'limit');
  assert.equal(program.complete('#Node', deep).error.code, 'limit');
});

test('JSON validation follows computations reachable through mutual recursion', () => {
  const schema = `
import "encoding/json"
#A:{name!:string, next?:#B}
#B:{n!:int, out:n*2, next?:#A}
#Envelope:{doc!:json.Validate(#A)}
`;
  const program = load(schema);
  const validator = program.compile('#A');
  const json = program.compile('#Envelope');
  assert.throws(() => program.jsonSchema('#A'), error => error.diagnostic?.code === 'unsupported');
  const generated = program.types(['#A', '#B']);
  assert.match(generated.declaration, /"out": number/);
  assert.deepEqual(generated.declaration.match(/type [AB] =/g), ['type A =', 'type B =']);
  const fixture = {name:'root',next:{n:2,next:{name:'leaf',next:{n:5}}}};
  const completed = program.complete('#A', fixture);
  assert.equal(completed.ok, true);
  assert.equal(validator.check(completed.value), true);
  assert.equal(validator.check({...fixture,next:{n:2,out:7}}), false);
  for (const tree of [
    fixture,
    completed.value,
    {name:'root',next:{n:5,out:7}},
    {name:'root',next:{out:4}},
    {name:'root',next:{n:2,next:{name:'leaf',next:{n:5,out:9}}}},
  ]) {
    const input = {doc:JSON.stringify(tree)};
    const source = schema + '\nx:#Envelope & ' + JSON.stringify(input);
    const official = reference(source, ['export','-e','x','-']);
    const valid = official.status === 0;
    assert.equal(json.check(input), valid, source + '\n' + official.stderr);
    assert.equal(json.validate(input).ok, valid, source);
    assert.equal(program.complete('#Envelope', input).ok, valid, source);
  }
});

test('mutually recursive definitions validate optional links and required links through list and map guards', async () => {
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  for (const [first, second, input, bad] of [
    [
      '#A:{name!:string,next?:#B}',
      '#B:{id!:int,next?:#A}',
      {name:'a',next:{id:3,next:{name:'leaf'}}},
      {name:'a',next:{id:3,next:{id:5}}},
    ],
    [
      '#A:{name!:string,items:[...#B]}',
      '#B:{id!:int,child!:#A}',
      {name:'dir',items:[{id:3,child:{name:'nested'}}]},
      {name:'dir',items:[{id:3,child:{name:'nested',extra:true}}]},
    ],
    [
      '#A:{entries:{[string]:#B}}',
      '#B:{name!:string,index!:#A}',
      {entries:{nested:{name:'item',index:{entries:{}}}}},
      {entries:{nested:{name:'item',index:{entries:{other:{name:'missing-index'}}}}}},
    ],
  ]) {
    for (const order of [[first,second],[second,first]]) {
      const schema = order.join('\n');
      const program = load(schema);
      const validator = program.compile('#A');
      const json = new Ajv2020({strict:false, ownProperties:true}).compile(program.jsonSchema('#A'));
      assert.match(program.types('#A').declaration, /\btype B =/);
      assert.match(program.types(['#B', '#A']).declaration, /export type B =/);
      for (const data of [input,bad]) {
        const source = schema + '\nout:#A & ' + JSON.stringify(data);
        const official = reference(source, ['export','-e','out','-']);
        const result = program.complete('#A', data);
        assert.equal(result.ok, official.status === 0, source + '\n' + official.stderr);
        assert.equal(validator.check(data), validator.validate(data).ok, source);
        assert.equal(validator.check(data), json(data), source);
        if (result.ok) {
          const expected = JSON.parse(official.stdout);
          assert.deepEqual(JSON.parse(JSON.stringify(result.value)), expected, source);
          assert.deepEqual(JSON.parse(load(source).exportJson('out')), expected, source);
          assert.equal(validator.check(expected), true, source);
          assert.equal(json(expected), true, source);
        }
      }
    }
  }
});

test('mandatory cycles and order-sensitive optional return links fail explicitly', () => {
  const first = '#A:{child!:#B}';
  const second = '#B:{parent?:#A}';
  const expression = '\nout:#A & {child:{parent:{child:{}}}}';
  const forward = first + '\n' + second;
  const reverse = second + '\n' + first;
  assert.equal(reference(forward + expression, ['export','-e','out','-']).status, 0);
  assert.notEqual(reference(reverse + expression, ['export','-e','out','-']).status, 0);
  for (const source of [forward,reverse]) {
    assert.throws(() => load(source), error => error.diagnostic?.code === 'unsupported' &&
      /evaluation order/.test(error.message));
  }
  assert.throws(() => load('#A:{child!:#B}\n#B:{parent!:#A}'), error => error.diagnostic?.code === 'cycle');

  const shadowed = '#A:{local:{#B:int,value!:#B}}\n#B:{root!:#A}';
  const complete = {root:{local:{value:1}}};
  const official = reference(shadowed + '\nout:#B & ' + JSON.stringify(complete), ['export','-e','out','-']);
  assert.equal(official.status, 0, official.stderr);
  assert.equal(load(shadowed).compile('#B').check(complete), true);
});

test('refinements of mutually recursive structs see every body regardless of declaration order', () => {
  const first = '#A:{name!:string,next?:#B}';
  const second = '#B:{id!:int,next?:#A}';
  const refine = '#K:#A & {name:"start",next:{id:2,next:{name:"end"}}}';
  for (const lines of [[first,refine,second], [refine,second,first], [second,first,refine]]) {
    const schema = lines.join('\n');
    const source = schema + '\nout:#K';
    const official = reference(source, ['export','-e','out','-']);
    assert.equal(official.status, 0, source + '\n' + official.stderr);
    const expected = JSON.parse(official.stdout);
    const program = load(source);
    assert.deepEqual(JSON.parse(program.exportJson('out')), expected, source);
    assert.equal(program.compile('#K').check(expected), true, source);
  }
});

test('anchored scalar alias cycles share values and constraints across a receiver', () => {
  const cases = [
    ['a:b & int, b:c, c:a & >=0, doubled:a * 2', [
      {}, {a:3}, {b:4}, {c:5}, {a:3,b:3,c:3,doubled:6}, {a:3,b:4}, {b:-1}, {c:2,doubled:5},
    ]],
    ['a:b & (*1|int), b:a', [{}, {a:3}, {b:4}, {a:5,b:5}, {a:5,b:6}]],
    ['a:b & (*1|2), b:a & (2|3)', [{}, {a:2,b:2}, {b:3}]],
    ['a:b, b:a, a:int, checksum:b', [{a:4}, {b:7}, {a:5,b:5,checksum:5}]],
    ['a:b & =~"^job-", b:a & string', [{b:'job-1'}, {a:'bad'}, {a:'job-1',b:'job-2'}]],
    ['a:b & bool, b:a', [{a:false}, {a:false,b:false}, {a:false,b:true}]],
    ['a:b & null, b:a', [{}, {a:null}, {a:null,b:null}, {b:0}]],
    ['#Port:int & >=0, a:b & #Port, b:a & _', [{a:80}, {b:443}, {b:-1}]],
    ['a:a & >=-2', [{}, {a:-1}, {a:-3}]],
  ];
  for (const [shape, samples] of cases) {
    const schema = '#D:{' + shape + '}';
    const program = load(schema);
    const validator = program.compile('#D');
    for (const input of samples) {
      const source = schema + '\nout:#D & ' + JSON.stringify(input);
      const official = reference(source, ['export','-e','out','-']);
      const completed = program.complete('#D', input);
      assert.equal(completed.ok, official.status === 0, source + '\n' + official.stderr);
      const checked = validator.validate(input);
      assert.equal(validator.check(input), checked.ok, source);
      if (completed.ok) {
        const expected = JSON.parse(official.stdout);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, source);
        assert.deepEqual(JSON.parse(load(source).exportJson('out')), expected, source);
        assert.equal(validator.check(expected), true, source);
        assert.equal(checked.ok, Object.keys(expected).length === Object.keys(input).length, source);
      } else {
        assert.equal(checked.ok, false, source);
        assert.ok(checked.error.sources.length > 0, source);
      }
    }
  }
});

test('scalar alias cycle preparation preserves occurrence scope and reports unresolved preferences', () => {
  const schema = '#Row:{a:b & int,b:a}\n#D:{rows!: [...#Row]}';
  const input = {rows:[{b:2},{a:4},{b:8}]};
  const source = schema + '\nout:#D & ' + JSON.stringify(input);
  const official = reference(source, ['export','-e','out','-']);
  assert.equal(official.status, 0, official.stderr);
  const program = load(schema);
  const completed = program.complete('#D', input);
  assert.equal(completed.ok, true);
  const expected = JSON.parse(official.stdout);
  assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected);
  const validator = program.compile('#D');
  assert.equal(validator.check(expected), true);
  const swapped = {rows:[{a:2,b:4},{a:4,b:2},{a:8,b:8}]};
  assert.equal(validator.check(swapped), false);
  assert.deepEqual(validator.validate(swapped).error.path, ['rows',0,'b']);
  assert.match(program.types('#Row').declaration, /"a": number; "b": number/);
  assert.ok(program.types('#Row').runtimeOnly.length > 0);
  assert.throws(() => program.jsonSchema('#Row'), (error) => error.diagnostic?.code === 'unsupported');

  const ambiguous = '#D:{a:b & (*1|int),b:a & (*2|int)}';
  const candidate = load(ambiguous);
  assert.notEqual(reference(ambiguous + '\nout:#D', ['export','-e','out','-']).status, 0);
  assert.equal(candidate.evaluate('#D').error.code, 'unsupported');
  const seeded = reference(ambiguous + '\nout:#D & {b:3}', ['export','-e','out','-']);
  assert.equal(seeded.status, 0, seeded.stderr);
  const seededValue = candidate.complete('#D', {b:3});
  assert.equal(seededValue.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(seededValue.value)), JSON.parse(seeded.stdout));
  assert.equal(candidate.compile('#D').check({a:3,b:3}), true);

  for (const shape of ['a!:b & int,b!:a', 'a?:b & int,b?:a', 'a:b & {n:int},b:a']) {
    assert.throws(() => load('#D:{' + shape + '}'), (error) => error.diagnostic?.code === 'cycle', shape);
  }

  const deep = Array.from({length:110}, (_, index) =>
    `field${index}:field${(index + 1) % 110}${index === 0 ? ' & int' : ''}`);
  assert.throws(() => load('#D:{' + deep.join(',') + '}'), (error) => error.diagnostic?.code === 'limit');
});

test('deferred sibling references agree with official CUE after authored unification', () => {
  const cases = [
    'x: {base: int, copy: base} & {base: 7}',
    'x: {base: int, copy: base, echo: copy} & {base: 7}',
    'x: {base: int, copy: base} & {copy: 7}',
    'x: {base: int, copy: base} & {base: 7, copy: 8}',
    'x: {base: *3 | int, copy: base} & {copy: 7}',
    'x: {base: *3 | int, copy: base} & {base: 7}',
    'x: {base?: int, copy: base} & {base: 7}',
    'x: {base!: int, copy: base} & {base: 7}',
    'x: {base?: int, copy: base}',
    'x: {base!: int, copy: base}',
    'x: {copy: x.base}\nx: {base: 7}',
    'x: {copy: x.base}',
    'x: {settings: {copy: settings.port}} & {settings: {port: 7}}',
    '#Settings: {settings: {port: 7}}\n#Settings: {settings: {copy: settings.port}}\nx: #Settings',
    'x: {a: x.b} & {b: x.a}',
    'x: {items: [...{source!: int, copy: source}]}',
    'x: {nested?: {source!: int, copy: source}}',
  ];
  for (const source of cases) {
    const official = reference(source);
    const result = load(source).evaluate();
    assert.equal(result.ok, official.status === 0, source + '\n' + official.stderr + JSON.stringify(result));
    if (result.ok) assert.deepEqual(JSON.parse(JSON.stringify(result.value)), JSON.parse(official.stdout), source);
  }
});

test('deferred scalar aliases can be narrowed by a static constraint', () => {
  const schema = '#D: {base!: int, copy: base & >0}';
  const program = load(schema);
  const check = program.compile('#D').check;
  for (const input of [{base: 7, copy: 7}, {base: 7, copy: 8}, {base: -7, copy: -7}]) {
    const source = schema + '\nx: #D & ' + JSON.stringify(input);
    assert.equal(check(input), reference(source, ['export', '-e', 'x', '-']).status === 0, source);
  }
  assert.deepEqual({...program.complete('#D', {base: 7}).value}, {base: 7, copy: 7});
});

test('definition-qualified references do not read the narrowed instance', () => {
  const source = '#Base: {base: int, copy: #Base.base}\n#Higher: #Base & {base: 1}\nx: #Higher';
  const official = reference(source);
  assert.notEqual(official.status, 0);
  assert.match(official.stderr, /copy: incomplete value int/);
  assert.throws(() => load(source), error =>
    error instanceof CueError && error.diagnostic.code === 'unsupported');
});

test('fixed repeats and leading-zero braces agree with official RE2', () => {
  const cases = [
    ['^[a-z]{001}$', ['a{001}', 'a', '']],
    ['^[a-z]{000}$', ['a{000}', 'a', '']],
    ['^a{0}$', ['', 'a', 'a{0}']],
    ['^a{12}$', ['a'.repeat(12), 'a{12}', 'a']],
    ['a{01}', ['prefix a{01} suffix', 'prefix a suffix']],
    ['^a{01}b{2}$', ['a{01}bb', 'abb', 'a{01}b{2}']],
    ['^[a{001}]$', ['a', '{', '0', '}', 'a{001}']],
    [String.raw`^a\{001\}$`, ['a{001}', 'a']],
    [String.raw`^\x{001}$`, ['\u0001', 'x{001}']],
  ];
  for (const [pattern, inputs] of cases) {
    const schema = '#Text: =~' + JSON.stringify(pattern);
    const validator = load(schema).compile('#Text');
    for (const input of inputs) {
      const source = schema + '\nvalue: #Text & ' + JSON.stringify(input);
      const official = reference(source);
      const expected = official.status === 0;
      const label = pattern + ' with ' + JSON.stringify(input);
      assert.equal(validator.check(input), expected, label);
      assert.equal(load(source).evaluate().ok, expected, label);
    }
  }
});

test('decimal literals and bounds agree with official CUE evaluation', () => {
  const cases = [
    '.5', '-.5', '1.', '01.5', '-0.0', '0.0000001', '0.00000000000000000000001',
    '0.10 & .1', '1. & 1.0', '0.1 & 0.10000000000000002',
    '1 & 1.0', '1 | 1.0', 'int & 1.0', 'float & 1', 'float & 1.0',
    'number & 1.0', '>=1.0 & 1', '1.0 & <=1', '>.5 & 0.5',
    'int & >0.5 & <1.5 & 1', 'int & >1.5 & <2.5 & 2',
    'int & >-1.5 & < -0.5 & -1',
    '(int & >.5 & <.75) | 3',
    '(int & >=.5 & <=.5) | 3',
    '(int & >.5 & <1.5) | 3',
    '(>0.1 & <0.1) | 3',
    '(.1 & >=.1 & <=.10)',
    '(*.1 | number) & <0.2',
  ];
  for (const expr of cases) {
    const source = 'x: ' + expr;
    const official = reference(source);
    const program = load(source);
    assert.equal(program.evaluate().ok, official.status === 0, source + '\n' + official.stderr);
    if (official.status === 0) {
      assert.deepEqual(JSON.parse(program.exportJson()), JSON.parse(official.stdout), source);
    }
  }
});

test('decimal validators agree with CUE at numeric boundary values', () => {
  for (const constraint of ['>=.1 & <.75', '>-1.5 & <=.5', 'int & >.5 & <2.5', '>=1e-1 & <75e-2', 'float & >=.5', '1.0', '0.10']) {
    const schema = '#N: ' + constraint;
    const validator = load(schema).compile('#N');
    for (const input of [-1.5, -1, -0.5, 0, 0.09999999999999999, 0.1, 0.10000000000000002, 0.5, 0.75, 1, 1.25, 2, 2.5]) {
      const source = schema + '\nx: #N & ' + JSON.stringify(input);
      const expected = reference(source).status === 0;
      assert.equal(validator.check(input), expected, source);
      assert.equal(validator.validate(input).ok, expected, source);
    }
  }
});

test('decimals beyond JavaScript precision retain exact text and report conversion errors', () => {
  const outside = ['0.10000000000000001', '9007199254740991.1', '1E-400'];
  for (const decimal of outside) {
    const source = 'x: ' + decimal;
    assert.equal(reference(source, ['export', '-e', 'x', '-']).stdout.trim(), decimal, source);
    const program = load(source);
    assert.equal(program.exportJson('x'), decimal, source);
    assert.equal(program.evaluate('x').error.code, 'unsupported', source);
  }
  assert.throws(() => load('x: 1e-1025'), error => error.diagnostic.code === 'limit');
  assert.throws(() => load('x: 0.' + '0'.repeat(512) + '1'), error =>
    error instanceof CueError && error.diagnostic.code === 'limit');
  assert.notEqual(reference('x: <-.5').status, 0);
  assert.throws(() => load('x: <-.5'), CueError);
});

test('base-10 exponents and digit separators agree with official CUE', () => {
  const expressions = [
    '1.25e1', '1E+2', '-1e-2', '1.e2', '.1e2', '01_2e0', '1e+_2',
    '1_000', '1._5', '1.0_0', '1e1_2', '5e-324', '0e2147483647',
    'float & 1e0', 'int & 1e0', '1 | 1e0',
    '1.0 & 10e-1', '0.1 & 1e-1', '*1e-2 | number',
    'int & >5e-1 & <15e-1 & 1', '>=1e0 & 1', '1.5 & <1e0',
  ];
  for (const expr of expressions) {
    const source = 'x: ' + expr;
    const official = reference(source);
    const app = load(source);
    assert.equal(app.evaluate().ok, official.status === 0, source + '\n' + official.stderr);
    if (official.status === 0) assert.deepEqual(JSON.parse(app.exportJson()), JSON.parse(official.stdout), source);
  }

  for (const expr of ['0_1e0', '1_e2', '1__0', '1.0_', '1e2_', '._5', '0e2147483648']) {
    const source = 'x: ' + expr;
    assert.notEqual(reference(source).status, 0, source);
    assert.throws(() => load(source), CueError, source);
  }

  for (const expr of ['1e-324', '1.0000000000000001e0']) {
    const source = 'x: ' + expr;
    const official = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(official.status, 0, source);
    assert.equal(load(source).exportJson('x'), official.stdout.trim(), source);
    assert.equal(load(source).evaluate('x').error.code, 'unsupported', source);
  }
});

test('wide integral values agree with official CUE without decoding oracle numbers as JavaScript numbers', () => {
  const cases = [
    ['9007199254740993', '9007199254740993'],
    ['0x20_0000_0000_0001', '9007199254740993'],
    ['0o' + (9007199254740993n).toString(8), '9007199254740993'],
    ['0b' + (9007199254740993n).toString(2), '9007199254740993'],
    ['-0x20000000000000', '-9007199254740992'],
    ['9.007199254740992P', '9007199254740992'],
    ['10Pi', '11258999068426240'],
    ['9007199254740993 & int', '9007199254740993'],
    ['9007199254740993 & >9007199254740992', '9007199254740993'],
    ['-9007199254740993 & < -9007199254740992', '-9007199254740993'],
    ['9007199254740993 & <=9007199254740992', undefined],
    ['int & >9007199254740992 & <9007199254740993', undefined],
    ['9007199254740993 == 9007199254740992', 'false'],
    ['9007199254740993 == 9007199254740993.0', 'true'],
    ['[9007199254740993] == [9007199254740992]', 'false'],
    ['9007199254740993.0 & int', undefined],
    ['9007199254740993.0 <= 9007199254740993', 'true'],
    ['9007199254740994 + 1', '9007199254740995'],
    ['9007199254740993 - 9007199254740992', '1'],
    ['9007199254740993 + 1 > 9007199254740993', 'true'],
    ['div(9007199254740995, 2)', '4503599627370497'],
    ['"n=\\(9007199254740993)"', '"n=9007199254740993"'],
    ['list.Sum([9007199254740993, 1])', '9007199254740994'],
    ['list.Product([9007199254740993, 2])', '18014398509481986'],
    ['list.Max([9007199254740993, 9007199254740992])', '9007199254740993'],
    ['list.Range(9007199254740992,9007199254740995,1)', '[9007199254740992,9007199254740993,9007199254740994]'],
    ['list.Avg([9007199254740993, 9007199254740995])', '9007199254740994'],
    ['list.UniqueItems & [9007199254740993,9007199254740992]', '[9007199254740993,9007199254740992]'],
    ['list.Contains(9007199254740993) & [9007199254740993]', '[9007199254740993]'],
    ['json.Marshal([9007199254740993,9.007199254740992e15,9007199254740993 / 1])', '"[9007199254740993,9007199254740992,9007199254740993.0]"'],
    ['json.Validate("9007199254740993", >9007199254740992)', 'true'],
    ['json.Validate(>9007199254740992) & "9007199254740993"', '"9007199254740993"'],
    ['json.Unmarshal("9007199254740993")', '9007199254740993'],
  ];
  for (const [expression, expected, oracleExpected = expected] of cases) {
    const imports = expression.startsWith('list.') ? 'import "list"\n' : expression.startsWith('json.') ? 'import "encoding/json"\n' : '';
    const source = imports + 'x: ' + expression;
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(oracle.status === 0, expected !== undefined, source + '\n' + oracle.stderr);
    const model = load(source);
    if (expected === undefined) {
      assert.equal(model.evaluate('x').ok, false, source);
    } else {
      const output = oracle.stdout.trim();
      assert.equal(output.startsWith('[') ? output.replace(/\s/g, '') : output, oracleExpected, source);
      assert.equal(model.exportJson('x'), expected, source);
    }
  }

  for (const expression of ['9007199254740993.0', '9.007199254740992e15', '9007199254740993 / 1']) {
    const source = 'x: ' + expression;
    assert.equal(reference(source, ['export', '-e', 'x', '-']).status, 0, source);
    const model = load(source);
    assert.equal(model.evaluate().error.code, 'unsupported', source);
    assert.match(model.exportJson('x'), /^900719925474099[23]$/, source);
  }

  for (const expression of ['1e1025', '9'.repeat(513)]) {
    assert.throws(() => load('x:' + expression), (error) => error.diagnostic.code === 'limit');
  }
});

test('wide integer bounds preserve the safe external JavaScript validation contract', () => {
  const safe = [Number.MIN_SAFE_INTEGER, -1, 0, 1, Number.MAX_SAFE_INTEGER];
  for (const expr of ['int & <9007199254740993', 'int & >=9007199254740993', 'number & > -9007199254740993', 'int & <= -9007199254740993']) {
    const source = '#Bound: ' + expr;
    const program = load(source);
    const compiled = program.compile('#Bound');
    for (const n of safe) {
      const oracle = reference(source + '\nx: #Bound & ' + String(n), ['export', '-e', 'x', '-']);
      const expected = oracle.status === 0;
      assert.equal(compiled.check(n), expected, source + ' / ' + n);
      assert.equal(compiled.validate(n).ok, expected, source);
      assert.equal(program.complete('#Bound', n).ok, expected, source);
    }
    assert.equal(compiled.check(9007199254740992), false, source);
    assert.equal(compiled.check(9007199254740993n), false, source);
  }
  const schema = load('#Record: {n: *9007199254740993 | int}');
  assert.equal(schema.exportJson('#Record'), '{"n":9007199254740993}');
  assert.equal(schema.complete('#Record', {}).error.code, 'unsupported');
  assert.equal(schema.complete('#Record', {n:9007199254740992}).error.code, 'type');
  assert.equal(schema.complete('#Record', {n:1}).ok, true);
});

test('exact fractional values retain precision through arithmetic, references and JSON text', () => {
  const cases = [
    ['0.100000000000000010 & 0.10000000000000001', '0.10000000000000001', '0.100000000000000010'],
    ['0.100000000000000010 == 0.10000000000000001', 'true'],
    ['0.10000000000000001 == 0.1', 'false'],
    ['0.10000000000000001 > 0.1', 'true'],
    ['-0.10000000000000001 & < -0.1', '-0.10000000000000001'],
    ['0.10000000000000001 & <=0.1', undefined],
    ['0.10000000000000001 & int', undefined],
    ['0.10000000000000001 & float', '0.10000000000000001'],
    ['0.10000000000000001 - 0.1', '1e-17', '1E-17'],
    ['0.10000000000000001 + 0.2', '0.30000000000000001'],
    ['0.10000000000000001*2', '0.20000000000000002'],
    ['0.10000000000000001 / .01', '10.000000000000001'],
    ['0.12345678901234567 + .7', '0.82345678901234567'],
    ['1e-320*1e-20', '1E-340'],
    ['[0.10000000000000001] == [0.100000000000000010]', 'true'],
    ['int & >1.0000000000000000001 & <2.0000000000000000001 & 2', '2'],
    ['int & >1.0000000000000000001 & <1.9999999999999999999 & 2', undefined],
    ['int & > -2.0000000000000000001 & < -1.9999999999999999999 & -2', '-2'],
    ['int & > -1.9999999999999999999 & < -1.0000000000000000001 & -2', undefined],
    ['list.Max([0.1,0.10000000000000001])', '0.10000000000000001'],
    ['list.Range(0.10000000000000001,0.10000000000000004,0.00000000000000001)', '[0.10000000000000001,0.10000000000000002,0.10000000000000003]'],
    ['list.UniqueItems & [0.10000000000000001,0.100000000000000010]', undefined],
    ['json.Marshal([0.100000000000000010,1e-400])', '"[0.100000000000000010,1E-400]"'],
    ['json.Unmarshal("0.10000000000000001")', '0.10000000000000001'],
    ['json.Validate(>0.1) & "0.10000000000000001"', '"0.10000000000000001"'],
    ['"n=\\(0.100000000000000010)"', '"n=0.100000000000000010"'],
  ];

  for (const [expression, expected, oracleExpected = expected] of cases) {
    const imports = expression.startsWith('list.') ? 'import "list"\n' : expression.startsWith('json.') ? 'import "encoding/json"\n' : '';
    const source = imports + 'x: ' + expression;
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(oracle.status === 0, expected !== undefined, source + '\n' + oracle.stderr);
    const model = load(source);
    if (expected === undefined) {
      assert.equal(model.evaluate('x').ok, false, source);
    } else {
      const output = oracle.stdout.trim();
      const canonical = model.exportJson('x');
      assert.equal(output.startsWith('[') ? output.replace(/\s/g, '') : output, oracleExpected, source);
      assert.equal(canonical, expected, source);
    }
  }

  const referenceSource = 'n: 0.10000000000000001\nx: {limit: n, sum: n + 0.2, meets: n < 0.10000000000000002}';
  const oracle = reference(referenceSource, ['export', '-e', 'x', '-']);
  assert.equal(oracle.status, 0, oracle.stderr);
  assert.match(oracle.stdout, /"sum": 0\.30000000000000001/);
  assert.equal(load(referenceSource).exportJson('x'), '{"limit":0.10000000000000001,"meets":true,"sum":0.30000000000000001}');
});

test('exact fractional constraints compare JavaScript inputs without rounding either endpoint', () => {
  const schema = '#Bound: >0.10000000000000001 & <0.10000000000000003\n#Exact: 0.10000000000000001\n#Default: {n: *0.10000000000000001 | number}';
  const model = load(schema);
  const validator = model.compile('#Bound');
  for (const value of [0.1, 0.10000000000000002, 0.10000000000000003, 0.11]) {
    const source = schema + '\nx: #Bound & ' + JSON.stringify(value);
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    const expected = oracle.status === 0;
    assert.equal(validator.check(value), expected, source);
    assert.equal(validator.validate(value).ok, expected, source);
    assert.equal(model.complete('#Bound', value).ok, expected, source);
  }
  assert.equal(model.compile('#Exact').check(0.1), false);
  assert.equal(model.evaluate('#Exact').error.code, 'unsupported');
  assert.equal(model.complete('#Default', {}).error.code, 'unsupported');
  assert.equal(model.exportJson('#Default'), '{"n":0.10000000000000001}');
  assert.equal(model.complete('#Default', {n:0.1}).ok, true);
  assert.match(model.types('#Exact').declaration, /type Exact = never/);
  assert.throws(() => model.jsonSchema('#Bound'), (error) => error.diagnostic.code === 'unsupported');
});

test('closed unions projected to TypeScript still agree with CUE validation', () => {
  const schema = '#Entry: {kind: "observation", supersedes?: string} | {kind: "alias", target!: string}';
  const program = load(schema);
  const { declaration } = program.types('#Entry', { normalizeUnions: true });
  assert.match(declaration, /supersedes"\?: never/);
  const validator = program.compile('#Entry');
  for (const [input, expected] of [
    [{ kind: 'observation' }, true],
    [{ kind: 'observation', supersedes: 'old' }, true],
    [{ kind: 'alias', target: 'new' }, true],
    [{ kind: 'alias' }, false],
    [{ kind: 'alias', target: 'new', supersedes: 'old' }, false],
    [{ kind: 'observation', target: 'new' }, false],
  ]) {
    const data = JSON.stringify(input);
    const official = reference(schema + '\nresult: #Entry & ' + data, ['export', '-e', 'result', '-']);
    assert.equal(official.status === 0, expected, data + '\n' + official.stderr);
    assert.equal(validator.check(input), expected, data);
    assert.equal(validator.validate(input).ok, expected, data);
  }
});

test('base-prefixed and scaled integer literals agree with official CUE', () => {
  const forms = [
    '0xBad_Face', '-0X_Ff', '0b_0101_0001', '0o_0755', '-0b_1', '-0o755', '0x0', '-0x0',
    '0x1f_ffff_ffff_ffff', '-0x1f_ffff_ffff_ffff', '0o' + Number.MAX_SAFE_INTEGER.toString(8),
    '0b' + Number.MAX_SAFE_INTEGER.toString(2), '0x1e', '0x1E',
    '0K', '-0Ki', '1K', '1Mi', '1G', '1Ti', '1P', '1Pi', '1_0Ki',
    '-1.5Ki', '00.1K', '01.K', '1._2K', '.1K', '.0009765625Ki',
    '9.007199254740991P', '7.99999999999999911182158029987476766109466552734375Pi',
    '0.00000000000000088817841970012523233890533447265625Pi',
  ];
  for (const value of [1, 2, 7, 15, 32, 64, 95, 255, 1024, 90_071, 2 ** 32 + 15]) {
    for (const [base, prefix] of [[2, '0b'], [8, '0o'], [16, '0x']]) {
      const digits = value.toString(base).split('').join('_');
      forms.push(prefix + digits, '-' + prefix + digits);
    }
  }

  const source = 'values: [' + forms.join(', ') + ']';
  const expected = reference(source);
  assert.equal(expected.status, 0, expected.stderr);
  assert.deepEqual(JSON.parse(load(source).exportJson()), JSON.parse(expected.stdout));

  for (const expression of [
    'int & 1.5Ki', 'float & 1.5Ki', 'float & 0x1e', '0b10 & 2.0',
    '>=1.5Ki & 1536.0', '>=1.5Ki & 1535.9999', 'int & > -0o_10 & -7', '*0x10 | int',
  ]) {
    const authored = 'x: ' + expression;
    const oracle = reference(authored);
    const program = load(authored);
    assert.equal(program.evaluate().ok, oracle.status === 0, authored);
    if (oracle.status === 0) assert.deepEqual(JSON.parse(program.exportJson()), JSON.parse(oracle.stdout), authored);
  }
});

test('malformed bases and multipliers fail explicitly, including precision loss', () => {
  for (const form of [
    '0b2', '0b10_2', '0o8', '0O1', '0B1', '0x', '0b_', '0x__1', '0xF_', '0x_F__F', '0xFG',
    '00K', '0_1K', '1_K', '1__0K', '.1_K', '1e2K', '1Ki2', '0x1Ki', '1k', '1KI', '1Ei',
    '1.3Ki', '-1.3Ki', '.0001K',
  ]) {
    const source = 'x: ' + form;
    assert.notEqual(reference(source).status, 0, source);
    assert.throws(() => load(source), CueError, source);
  }

  // Official CUE can round the product at 34 significant digits.
  for (const form of ['0.0009765625000000000000000000000000001Ki']) {
    const source = 'x: ' + form;
    assert.equal(reference(source).status, 0, source);
    assert.throws(() => load(source), error =>
      error instanceof CueError && error.diagnostic.code === 'unsupported', source);
  }
});

test('base-prefixed and scaled bounds agree across compilation and completion', () => {
  const schema = '#Config: {size!: int & >=0x_FF & <=2Ki, offset!: int & > -0o_10, bucket: *0.5Ki | int}';
  const program = load(schema);
  const validator = program.compile('#Config');
  for (const input of [
    { size: 255, offset: -7 },
    { size: 2048, offset: 0, bucket: 3 },
    { size: 254, offset: -7, bucket: 1 },
    { size: 2049, offset: -7, bucket: 1 },
    { size: 1024, offset: -8, bucket: 1 },
    { size: 255.5, offset: 0, bucket: 1 },
  ]) {
    const data = JSON.stringify(input);
    const oracle = reference(schema + '\nx: #Config & ' + data, ['export', '-e', 'x', '-']);
    const completed = program.complete('#Config', input);
    assert.equal(completed.ok, oracle.status === 0, data);
    if (completed.ok) {
      const value = JSON.parse(JSON.stringify(completed.value));
      assert.deepEqual(value, JSON.parse(oracle.stdout), data);
      assert.equal(validator.check(value), true, data);
      assert.equal(validator.validate(value).ok, true, data);
    } else {
      assert.equal(validator.check(input), false, data);
      assert.equal(validator.validate(input).ok, false, data);
    }
  }
});

test('shallow close() agrees with official CUE for values, conjunctions, and package struct operands', () => {
  for (const source of [
    'x: close({nested: {a: 1}}) & {nested: {b: 2}}',
    'x: close({a: 1}) & {b: 2}',
    'x: close({}) & {a?: int}',
    'x: close({}) & {a!: int}',
    'x: close({[string]: int}) & {a: 2}',
    'x: close({[string]: int}) & {a: "no"}',
    'x: close({[string]: {a: 1}}) & {n: {b: 2}}',
    'x: close({a: 1} & {b: 2})',
    'x: close({a: 1} & {b: 2}) & {extra: 3}',
    'x: close({a: 1}) & close({b: 2})',
    'x: close(close({n: {a: 1}})) & {n: {b: 2}}',
    'x: close({n: close({a: 1})}) & {n: {b: 2}}',
    'x: close({n: {a: 1}}) & {n: {b!: 2}}',
    '#T: close({x: {a: 1}})\nx: #T & {x: {b: 2}}',
    '#Nested: {a: 1}\nx: close({n: #Nested}) & {n: {b: 2}}',
    'base: {n: {a: 1}}\nx: close(base) & {n: {b: 2}}',
    'base: {a: 1}\nbase: {b: 2}\nx: close(base) & {c: 3}',
    '"close": 3\nx: close({a: 1})',
    'x: close(\n{a: 1},\n)',
    'x: close(3)',
    'x: close(3) | {ok: 1}',
    'x: close({a: 1} & {a: 2}) | {ok: 1}',
    'x: close(3 | 4) | {ok: 1}',
    '#T: {a: close({n: {x: 1}})}\nx: #T & {a: {n: {y: 2}}}',
    '#D: close({n: {a: 1}})\n#T: close({#D})\nx: #T & {n: {b: 2}}',
    '#D: close({n: {a: 1}})\n#T: #D\nx: #T & {n: {b: 2}}',
    '#D: close({n: {a: 1}})\n#T: {a: #D}\nx: #T & {a: {n: {b: 2}}}',
    '#T: (close({n: {a: 1}}) | {z: 2}) & {n: {c: 3}}\nx: #T & {n: {b: 2}}',
    '#T: close({n: {a: 1}}) & {n: {b: 2}}\nx: #T & {n: {c: 3}}',
    '#T: {s: close({[string]: {a: 1}})}\nx: #T & {s: {x: {b: 2}}}',
    'base: {a: {n: {x: 1}}}\n#T: close(base)\nx: #T & {a: {n: {y: 2}}}',
    'x: {config: close({input!: int, output: input})} & {config: {input: 3}}',
  ]) {
    const expected = reference(source, ['export', '-e', 'x', '-']);
    const program = load(source);
    assert.equal(program.evaluate('x').ok, expected.status === 0, source + '\n' + expected.stderr);
    if (expected.status === 0) assert.deepEqual(JSON.parse(program.exportJson('x')), JSON.parse(expected.stdout), source);
  }
});

test('close() materializes a selected struct from a disjunction before applying outer constraints', () => {
  for (const source of [
    'x: close(*{a:1} | {b:2})',
    'x: close(*{a:1} | {b:2}) & {b:9, extra:5}',
    'x: close(*{a:1} | {b:2}) & {a:3}',
    'x: close(*{a:1} | {b:2}) | {ok:1}',
    'x: close({a:1} | {b:2}) & {b:2}',
    'x: close({a:1} | {b:2}) | {ok:1}',
    'x: close((*{a:1} | {b:2}) & {a:2, b:2}) & {extra:5}',
    'x: close(({a:1} | {a:2}) & {a:1}) & {extra:5}',
    'x: close({a:1} | {a:1}) & {extra:5}',
    'x: close(*{a:1} | 3) & {extra:5}',
    'x: close(*3 | {a:1}) | {ok:1}',
    'x: close(*{n:{a:1}} | {b:2}) & {n:{b:2}}',
    'x: close(*{n:close({a:1})} | {b:2}) & {n:{b:2}}',
    'x: close(*{a:1, [=~"^b"]: int} | {c:2}) & {b0:"bad"}',
    'x: close(*{a:1, b?:int, c!:string} | {d:2}) & {b:"free"}',
    'x: close(*{a:1, n:{b!:int}} | {d:2})',
    'x: close(*{a:1, n:{b?:int}} | {d:2}) & {n:{b:"bad"}}',
    'x: close(*{a:1, [=~"^b"]: int} | {c:2}) & {b0:2, extra:3}',
    'base: *{a:1} | {b:2}\nx: close(base) & {extra:5}',
    'base: ({a:1} | {a:2}) & {a:1}\nx: close(base) & {extra:5}',
    'base: close(*{a:1} | {b:2})\nx: close(base) & {extra:5}',
    'x: close(close(*{a:1} | {b:2})) & {extra:5}',
    'x: close(close(*{a:1} | {b:2}) & {q:2}) & {extra:5}',
    'x: close(or([{a:1}])) & {extra:5}',
    '#T: close(*{a:1} | {b:2})\nx: #T & {extra:5}',
    '#T: close(*{a:1} | {b:2}) & {a:3}\nx: #T | {ok:1}',
    '#T: close(*{n:{a:1}} | {b:2}) & {s:3}\nx: #T & {n:{extra:5}}',
    '#T: {config: close(*{n:{a:1}} | {b:2})}\nx: #T & {config:{n:{extra:5}}}',
    '#T: close(*{n:{a:1}} | {b:2})\nx: {#T} & {n:{extra:5}}',
  ]) {
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    const program = load(source);
    const result = program.evaluate('x');
    assert.equal(result.ok, oracle.status === 0, source + '\n' + oracle.stderr);
    if (result.ok) assert.deepEqual(JSON.parse(program.exportJson('x')), JSON.parse(oracle.stdout), source);
  }
});

test('close() with selected structs agrees with CUE during completion and compiled validation', () => {
  const schema = 'base: close(*{name: string, settings: {level: int}, count: *2 | int} | {fallback: true})\n#Config: close(*{name: string, settings: {level: int}, count: *2 | int} | {fallback: true})';
  const program = load(schema);
  for (const selection of ['base', '#Config']) {
    const validator = program.compile(selection);
    for (const input of [
      { name: 'service', settings: {level: 1}, count: 2 },
      { name: 'service', settings: {level: 1, note: 'extra'}, count: 2 },
      { name: 'service', settings: {level: 1}, count: 2, extra: true },
      { name: 'service', settings: {level: 'bad'}, count: 2 },
      { fallback: true },
    ]) {
      const source = schema + '\nx: ' + selection + ' & ' + JSON.stringify(input);
      const oracle = reference(source, ['export', '-e', 'x', '-']);
      assert.equal(validator.check(input), oracle.status === 0, source + '\n' + oracle.stderr);
      assert.equal(validator.validate(input).ok, oracle.status === 0, source);
      const completed = program.complete(selection, input);
      assert.equal(completed.ok, oracle.status === 0, source);
      if (completed.ok) assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), JSON.parse(oracle.stdout), source);
    }
  }
});

test('close() resolves package selectors and replaces only inherited definition closure', () => {
  for (const source of [
    'base: {nested:{n:{a:1}}}\nx: close(base.nested) & {extra:2}',
    'base: {nested:{n:{a:1}}}\nx: close(base.nested) & {n:{b:2}}',
    'base: {nested:{n:{a:1}}}\nx: close(base["nested"]) & {n:{b:2}}',
    'base: [{n:{a:1}}]\nx: close(base[0]) & {n:{b:2}}',
    'base: [{n:{a:1}}]\nx: close(base[0]) & {extra:2}',
    'base: close({nested:{n:{a:1}}})\nx: close(base.nested) & {n:{b:2}}',
    'base: {n:{a:1}}\n#T: close(base.n)\nbase: {n:{b:2}}\nx: #T',
    'base: {n:{a:1}}\nx: close(base.n & {b:1}) & {c:1}',
    'base: {n:*{a:1}|{b:2}}\nx: close(base.n) & {extra:2}',
    'base: {n:close(*{a:1}|{b:2})}\nx: close(base.n) & {extra:2}',
    '#T: {n:{a:1}}\nx: close(#T) & {n:{b:2}}',
    '#T: {n:{deep:{a:1}}}\nx: close(#T.n) & {deep:{b:2}}',
    '#T: {n:{deep:{a:1}}}\nbase: #T\nx: close(base.n) & {deep:{b:2}}',
    '#T: {#Nested:{n:{a:1}}}\nx: close(#T.#Nested) & {n:{b:2}}',
    '#T: {n:{a:1}}\nbase: #T\nx: close(base) & {n:{b:2}}',
    '#T: {n:close({a:1})}\nx: close(#T) & {n:{b:2}}',
    '#Inner: {a:1}\n#T: {n:#Inner}\nx: close(#T) & {n:{b:2}}',
    '#T: {n:{a:1}}\nx: close(#T & {n:{a:1}}) & {n:{b:2}}',
    '#T: {n:{a:1}}\n#R: close(#T)\nx: #R & {n:{b:2}}',
    '#T: {n:{a:1}}\n#R: close(#T)\nx: {#R} & {n:{b:2}}',
    '#T: {a:1,b!:int}\nx: close(#T)',
    '#T: {a:1,b!:int}\nx: close(#T) & {b:2}',
    '#T: {a:1,[=~"^b"]:int}\nx: close(#T) & {b:2}',
    '#T: {a:1,[=~"^b"]:int}\nx: close(#T) & {c:2}',
  ]) {
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    const program = load(source);
    assert.equal(program.evaluate('x').ok, oracle.status === 0, source + '\n' + oracle.stderr);
    if (oracle.status === 0) assert.deepEqual(JSON.parse(program.exportJson('x')), JSON.parse(oracle.stdout), source);
  }
});

test('close() references agree with CUE through completion and compiled validation', () => {
  const schema = '#Template: {nested: {key!: string}, count?: int}\nbase: [#Template]\n#Config: close(base[0])';
  const program = load(schema);
  const validator = program.compile('#Config');
  for (const data of [
    { nested: { key: 'test' } },
    { nested: { key: 'test', note: 'nested remains open' }, count: 2 },
    { nested: { key: 'test' }, extra: true },
    { nested: { key: 'test' }, count: 'bad' },
    { nested: {} },
    {},
  ]) {
    const source = schema + '\nx: #Config & ' + JSON.stringify(data);
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    const expected = oracle.status === 0;
    assert.equal(validator.check(data), expected, source + '\n' + oracle.stderr);
    assert.equal(validator.validate(data).ok, expected, source);
    const completed = program.complete('#Config', data);
    assert.equal(completed.ok, expected, source);
    if (completed.ok) assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), JSON.parse(oracle.stdout), source);
  }
});

test('close() agrees with official CUE for external shapes', () => {
  const schema = '#Config: close({nested!: {name!: string}, count?: int})';
  const program = load(schema);
  const validator = program.compile('#Config');
  for (const input of [
    { nested: { name: 'test' } },
    { nested: { name: 'test', note: 'nested fields stay open' }, count: 2 },
    { nested: { name: 'test' }, extra: true },
    { nested: { name: 'test' }, count: 'two' },
    { nested: {} },
  ]) {
    const json = JSON.stringify(input);
    const oracle = reference(schema + '\nvalue: #Config & ' + json, ['export', '-e', 'value', '-']);
    assert.equal(validator.check(input), oracle.status === 0, json);
    assert.equal(validator.validate(input).ok, oracle.status === 0, json);
    assert.equal(program.complete('#Config', input).ok, oracle.status === 0, json);
  }
});

test('close() reads finite fields before applying shallow closure to the receiver', () => {
  const dynamic = '{name: "a" | "b", ("slot-" + name): {count: *3 | int}}';
  const defaulted = '{name: *"a" | "b", ("slot-" + name): {count: *3 | int}}';
  const conditional = '{active: bool, if active {nest: {port: *3 | int}}}';
  const cases = [
    `x: close(${dynamic}) & {name:"b"}`,
    `x: close(${dynamic} & {name:"b"}) & {"slot-b":{extra:true}}`,
    `x: close(${dynamic} & {name:"b"}) & {extra:true}`,
    `x: close(${dynamic} & {name:"b"}) & {"slot-a":{}}`,
    `base: ${dynamic} & {name:"b"}\nx: close(base) & {"slot-b":{extra:true}}`,
    `base: ${dynamic} & {name:"b"}\nx: close(base) & {extra:true}`,
    `base: ${defaulted}\nx: close(base) & {name:"b","slot-b":{extra:true}}`,
    `#Base: ${defaulted}\nx: close(#Base) & {name:"b","slot-b":{extra:true}}`,
    `x: close(close(${defaulted})) & {name:"b","slot-b":{extra:true}}`,
    `x: close(${conditional}) | {fallback:2}`,
    `x: close(${conditional} & {active:true}) & {nest:{extra:true}}`,
    `x: close(${conditional} & {active:true}) & {extra:true}`,
    `x: close({box:${conditional}}) & {box:{active:true, extra:true}}`,
    'x: close({active!: *true | false, if active {port: 3}}) & {active:true}',
    'x: close({active!: *true | false, if active {port: 3}} & {active:true})',
    'x: close({active: *true | false, if active {port: 3}, port?: 2})',
    'x: close({active: *true | false, if active {port: 3}, port?: 2}) & {active:false}',
    'x: close({active: *false | true, if active {port: 3, ...}}) & {active:true, extra:true}',
    'x: close({active: *true | false, if active {port: 3, ...}}) & {active:false, extra:true}',
    'x: close({a:*true|false, b:bool, if a && b {port:3}} & {b:true})',
    'x: close({a:*true|false, b:bool, if a && b {port:3}}) & {b:true}',
    'x: close({a:*true|false, b:bool, if a && b {port:3}}) | {fallback:2}',
  ];
  for (const source of cases) {
    const expected = reference(source, ['export', '-e', 'x', '-']);
    const model = load(source);
    assert.equal(model.evaluate('x').ok, expected.status === 0, source + '\n' + expected.stderr);
    if (expected.status === 0) assert.deepEqual(JSON.parse(model.exportJson('x')), JSON.parse(expected.stdout), source);
  }
});

test('close() materializes default-selected fields in authored disjunctions while preserving selector domains', () => {
  const defaulted = '{active: *true | false, if active {positive: true, note?: int}}';
  const cases = [
    `x: close(*${defaulted} | {alternate:2}) & {extra:3}`,
    `x: close(*${defaulted} | {alternate:2}) & {active:false}`,
    `x: close(*${defaulted} | {alternate:2}) & {active:false, positive:false}`,
    `x: close(*${defaulted} | {alternate:2}) & {active:false, note:"allowed"}`,
    `x: close(${defaulted} | *{alternate:2}) & {extra:3}`,
    'x: close(*{name:*"a"|"b",(name):1} | {alternate:2}) & {name:"b", b:3}',
    'x: close(*{name:*"a"|"b",(name):1} | {alternate:2}) & {name:"b", a:3}',
    'x: close({active:bool, if active {positive:true}} | *{alternate:2}) & {extra:3}',
  ];
  for (const source of cases) {
    const expected = reference(source, ['export', '-e', 'x', '-']);
    const model = load(source);
    assert.equal(model.evaluate('x').ok, expected.status === 0, source + '\n' + expected.stderr);
    if (expected.status === 0) assert.deepEqual(JSON.parse(model.exportJson('x')), JSON.parse(expected.stdout), source);
  }

  for (const source of [
    'x: close(*{active:bool,if active {positive:true}} | {alternate:2}) & {active:true}',
    'x: close(*{active:*true|false,if active {positive:true},positive?:false} | {alternate:2}) & {active:false}',
  ]) {
    assert.equal(reference(source, ['export', '-e', 'x', '-']).status, 0, source);
    assert.throws(() => load(source), error =>
      error.diagnostic?.code === 'unsupported' && /late field selection/.test(error.message), source);
  }
});

test('close() materializes live fields from an authored disjunction and preserves nested local reads', () => {
  const cases = [
    ['*{mode:*"a"|"b", if mode=="a" {alias:mode, computed:"p-"+mode}} | {fallback:true}', [
      {}, {mode:'b'}, {mode:'b',alias:'b'}, {computed:'p-b'}, {mode:'b',computed:'p-a'},
    ]],
    ['*{base:*1|2, total:base+1, count:len("ok"), limit!:>=base} | {fallback:true}', [
      {}, {base:2}, {base:2,total:2}, {base:2,total:3}, {limit:0},
    ]],
    ['*{outer:*1|2, nested:{local:*3|4, localTotal:local+1, captured:outer+1, limit?:>=outer}} | {fallback:true}', [
      {}, {outer:2,nested:{local:4}}, {outer:2,nested:{local:4,localTotal:5,captured:2}},
      {outer:2,nested:{local:4,localTotal:4}}, {outer:2,nested:{limit:1}},
    ]],
    ['*{mode:*"a"|"b", if mode=="a" {nested:{inner:*"x"|"y",("g-"+inner):mode}}} | {fallback:true}', [
      {}, {mode:'b',nested:{inner:'y'}}, {mode:'b',nested:{inner:'y','g-y':'b'}},
    ]],
    ['*{mode:*"a"|"b", if mode=="a" {items:[{alias:mode, label:"p-"+mode}]}} | {fallback:true}', [
      {}, {mode:'b'}, {mode:'b',items:[{alias:'b'}]}, {mode:'b',items:[{label:'p-b'}]},
    ]],
    ['{base:1,total:base+1} | {base:1,total:2}', [{}, {base:2}, {total:3}]],
  ];
  for (const [shape, inputs] of cases) {
    const schema = '#D: close(' + shape + ')';
    const model = load(schema);
    const validator = model.compile('#D');
    for (const input of inputs) {
      const source = schema + '\nx: #D & ' + JSON.stringify(input);
      const expected = reference(source, ['export', '-e', 'x', '-']);
      const result = model.complete('#D', input);
      assert.equal(result.ok, expected.status === 0, source + '\n' + expected.stderr);
      assert.equal(load(source).evaluate('x').ok, result.ok, source);
      if (result.ok) {
        const exported = JSON.parse(expected.stdout);
        assert.deepEqual(JSON.parse(JSON.stringify(result.value)), exported, source);
        assert.deepEqual(JSON.parse(load(source).exportJson('x')), exported, source);
        assert.equal(validator.check(exported), true, source);
      }
      assert.equal(validator.check(input), validator.validate(input).ok, source);
    }
  }
});

test('close() reports inputs that would require reselecting a materialized disjunction arm', () => {
  const cases = [
    ['x: close(*{a!:int,b:a+1}|{fallback:true}) & {a:2}', /materialization after unification/],
    ['x: close(*{a:*1|2,nested:{b:*2|3,c:a+b}}|{fallback:true}) & {nested:{b:3}}', /local and captured operands/],
  ];
  for (const [source, diagnostic] of cases) {
    const expected = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(expected.status, 0, source + '\n' + expected.stderr);
    assert.throws(() => load(source), error =>
      error.diagnostic?.code === 'unsupported' && diagnostic.test(error.message), source);
  }
});

test('close() shares generated field closure across completion, compiled checks, and projections', async () => {
  const schema = `
#Config: close({
  name: *"a" | "b"
  ("slot-" + name): {count: *3 | int}
  [=~"^meta-"]: string
})
`;
  const model = load(schema);
  const validator = model.compile('#Config');
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const checkJson = new Ajv2020({strict: false, ownProperties: true}).compile(model.jsonSchema('#Config'));
  const cases = [
    [{}, false],
    [{name:'b'}, false],
    [{name:'b', 'slot-b':{extra:true}}, false],
    [{name:'b', 'slot-b':{count:5, extra:true}, 'meta-tag':'test'}, true],
    [{name:'b', 'slot-a':{count:5}}, false],
    [{name:'b', 'slot-b':{count:'bad'}}, false],
    [{name:'b', 'slot-b':{count:5}, 'meta-tag':2}, false],
    [{name:'b', 'slot-b':{count:5}, extra:true}, false],
  ];
  for (const [input, accepted] of cases) {
    const source = schema + '\nx: #Config & ' + JSON.stringify(input);
    const expected = reference(source, ['export', '-e', 'x', '-']);
    const result = model.complete('#Config', input);
    assert.equal(result.ok, expected.status === 0, source + '\n' + expected.stderr);
    assert.equal(validator.check(input), accepted, source);
    assert.equal(validator.validate(input).ok, accepted, source);
    assert.equal(checkJson(input), accepted, source + '\n' + JSON.stringify(checkJson.errors));
    if (result.ok) {
      const completed = JSON.parse(expected.stdout);
      assert.deepEqual(JSON.parse(JSON.stringify(result.value)), completed, source);
      assert.equal(validator.check(completed), true, source);
      assert.equal(checkJson(completed), true, source);
    }
  }
  assert.match(model.types('#Config').declaration, /"slot-b": \{ "count": 3 \| number/);
});

test('CUE bytes preserve octets through literal forms, operations, and JSON export', () => {
  const cases = [
    "x: ''",
    "x: 'hello'",
    String.raw`x: '\x00\xff\377\u00ff\U0001F604'`,
    String.raw`x: '\uD83D\uDE04'`,
    String.raw`x: '\'\\\/'`,
    String.raw`x: #'literal\xff\#xff'#`,
    "x: '''\n\ta\\xFF\n\tb\n\t'''",
    String.raw`x: 'a\(true)\(123)\("α")\('\xff')'`,
    String.raw`x: "\('\xe2\x82')"`,
    String.raw`x: "\('\xef\xbb\xbf')"`,
    "x: bytes & 'alpha'",
    "x: 'abc' + 'α'",
    "x: 'α' * 2",
    "x: 2 * 'α'",
    "x: '' * 2",
    "x: 'a' & 'b'",
    "x: 'a' & \"a\"",
    "x: 'a' | \"YQ==\"",
    "x: *'a' | \"YQ==\"",
    "x: 'a' == \"a\"",
    String.raw`x: 'a' == '\x61'`,
    String.raw`x: '\xff' > '\x7f'`,
    String.raw`x: >='\x80' & '\xff'`,
    String.raw`x: <'\x80' & '\xff'`,
    "x: len('α')",
    "value: 'abc'\nx: value[1:]",
    String.raw`x: 'α'[1:2]`,
    "x: 'abc'[1]",
    "x: 'abc'[1:9]",
    "bytes: 'abc'\nx: bytes",
    "x: {bytes:'a',copy:bytes}",
    "import \"list\"\nx:['a','b'] & list.UniqueItems",
    "import \"list\"\nx:['a','a'] & list.UniqueItems",
    String.raw`import "encoding/json"
x: json.Marshal({data:'\xff'})
`,
  ];
  for (const source of cases) {
    const expected = reference(source, ['export', '-e', 'x', '-']);
    let actual;
    try {
      actual = JSON.parse(load(source).exportJson('x'));
    } catch (error) {
      assert.ok(error instanceof CueError, source);
      assert.notEqual(expected.status, 0, source + '\n' + expected.stdout);
      continue;
    }
    assert.equal(expected.status, 0, source + '\n' + expected.stderr);
    assert.deepEqual(actual, JSON.parse(expected.stdout), source);
  }

  for (const source of [String.raw`x:'\400'`, String.raw`x:'\12'`, String.raw`x:'\uD800'`, String.raw`x:'\"'`]) {
    assert.notEqual(reference(source).status, 0, source);
    assert.throws(() => load(source), error => error.diagnostic?.code === 'syntax', source);
  }
});

test('compiled byte constraints distinguish Uint8Array data from base64 strings', () => {
  const bytes = (...values) => Uint8Array.of(...values);
  const emit = (value) => {
    if (value instanceof Uint8Array) {
      return "'" + Array.from(value, (byte) => '\\x' + byte.toString(16).padStart(2, '0')).join('') + "'";
    }

    if (Array.isArray(value)) return '[' + value.map(emit).join(',') + ']';

    if (value !== null && typeof value === 'object') {
      return '{' + Object.entries(value).map(([key, field]) => JSON.stringify(key) + ':' + emit(field)).join(',') + '}';
    }

    return JSON.stringify(value);
  };
  const cases = [
    ['bytes', [bytes(), bytes(97), 'YQ==', [97], {0:97}]],
    ["bytes & '\\x00\\xff'", [bytes(0,255), bytes(0,254), 'AP8=']],
    ["bytes & >='\\x80' & <'\\xff'", [bytes(127), bytes(128), bytes(254), bytes(255), bytes(128,0)]],
    ["{a!:bytes,b!:>=a}", [{a:bytes(128),b:bytes(255)}, {a:bytes(128),b:bytes(127)}, {a:bytes(128),b:'gA=='}]],
    ["{a!:bytes,b!:>=(a+'b')}", [{a:bytes(97),b:bytes(97,98)}, {a:bytes(97),b:bytes(97,97)}]],
    ["{a!:bytes,total:a+a,count:len(a),copy:a,matched:a=='a'}", [
      {a:bytes(97),total:bytes(97,97),count:1,copy:bytes(97),matched:true},
      {a:bytes(97),total:bytes(97,96),count:1,copy:bytes(97),matched:true},
      {a:bytes(97),total:bytes(97,97),count:1,copy:bytes(98),matched:true},
      {a:bytes(98),total:bytes(98,98),count:1,copy:bytes(98),matched:false},
    ]],
    ["{a!:bytes,n!:int,total:a*n}", [
      {a:bytes(97),n:2,total:bytes(97,97)}, {a:bytes(97),n:2,total:bytes(97,98)}, {a:bytes(97),n:0,total:bytes()},
    ]],
    ["{values!:[...bytes] & list.Contains('a') & list.UniqueItems}", [
      {values:[bytes(97),bytes(98)]}, {values:[bytes(97),bytes(97)]}, {values:[bytes(98)]}, {values:['YQ==']},
    ]],
    ["{packet!:bytes, \"é\"!:bytes}", [{packet:bytes(255),['e\u0301']:bytes(128)}]],
    ["{kind!: 'a', a!:int} | {kind!: 'b', b!:int}", [
      {kind:bytes(97),a:1}, {kind:bytes(98),b:2}, {kind:bytes(97),b:2}, {kind:'YQ==',a:1},
    ]],
  ];
  for (const [shape, inputs] of cases) {
    const source = (shape.includes('list.') ? 'import "list"\n' : '') + '#D:' + shape;
    const model = load(source);
    const validator = model.compile('#D');
    for (const input of inputs) {
      const authored = source + '\nx:#D & ' + emit(input);
      const expected = reference(authored, ['export', '-e', 'x', '-']);
      const valid = expected.status === 0;
      const result = model.complete('#D', input);
      assert.equal(result.ok, valid, authored + '\n' + expected.stderr);
      assert.equal(validator.check(input), valid, authored);
      assert.equal(validator.validate(input).ok, valid, authored);
      if (result.ok) assert.deepEqual(JSON.parse(JSON.stringify(result.value)), JSON.parse(expected.stdout), authored);
    }
  }

  const model = load("#D:{packet!:bytes & 'a'}");
  assert.match(model.types('#D').declaration, /"packet": Uint8Array/);
  assert.ok(model.types('#D').runtimeOnly.includes('byte literal'));
  assert.throws(() => model.jsonSchema('#D'), error => error.diagnostic?.code === 'unsupported');

  const excessive = new Uint8Array(1_000_001);
  assert.equal(model.compile('#D').check({packet:excessive}), false);
  assert.equal(model.complete('#D', {packet:excessive}).error.code, 'limit');
  assert.throws(() => load("x: 'a' * 1000001"), error => error.diagnostic?.code === 'limit');
});

test('JSON text validators keep byte values distinct from their encoded strings', () => {
  const schema = 'import "encoding/json"\n#Byte:{packet!:bytes}\n#String:{packet!:string}';
  for (const [definition, valid] of [['#Byte', false], ['#String', true]]) {
    const source = schema + '\nx: json.Validate(' + JSON.stringify('{"packet":"YQ=="}') + ', ' + definition + ')';
    const expected = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(expected.status === 0, valid, source + '\n' + expected.stderr);
    assert.equal(load(source).evaluate('x').ok, valid, source);
  }

  const wrapped = schema + '\n#D:{payload!:json.Validate(#Byte)}';
  const model = load(wrapped);
  const input = {payload:'{"packet":"YQ=="}'};
  assert.equal(model.compile('#D').check(input), false);
  assert.equal(model.complete('#D', input).ok, false);
});

test('raw and multiline strings agree with official CUE on escapes, indentation and composition', () => {
  const cases = [
    String.raw`x: #"first "quoted" \(literal) \#n \#U0001F604"#`,
    String.raw`x: ##"\#n\##n"#more"##`,
    String.raw`x: #"a\#"#b"#`,
    'one: #"""#\nempty: ##""##\nleading: ##""quote"##',
    'x: """\n"""',
    'x: """\n\n"""',
    'x: """\n  a\n\n  b\n  """',
    'x: """\n  a\n    \n  b\n  """',
    'x: """\n\t a\n\t  b\n\t """',
    'x: """\r\n  a\r\n  b\r\n  """',
    'x: """\n  a """ b\n  """',
    'x: #"""\n  """\n  a\\n\\#n\n  """#',
    'x: ("""\n  alpha\n  """) & "alpha"\ny: ["x", """\n  beta\n  """, "z"]',
    'x: *"""\n  alpha\n  """ | string\ny: 1',
    '#"quoted key"#: 1\n"""\n  another key\n  """: 2',
    String.raw`#Pattern: =~#"^\d+$"#` + '\nx: #Pattern & "12"',
    String.raw`x: "\a\v\U0001F604\uD800\uDC00\u0000\uFEFF"`,
    'x: "a\rb"\ny: #"a\rb"#\nz: "a\rb\\t"',
    'x: #"a\\\r#n"#',
    'x: #"""\n  \\\r#n\n  """#',
  ];
  for (const source of cases) {
    const expected = reference(source);
    assert.equal(expected.status, 0, source + '\n' + expected.stderr);
    const program = load(source);
    assert.deepEqual(JSON.parse(program.exportJson()), JSON.parse(expected.stdout), source);
  }

  const invalid = [
    'x: "unterminated',
    'x: ##"bad"#',
    'x: """missing opening newline"""',
    'x: """\nmissing closing newline"""',
    'x: """\n  a\n \n  """',
    'x: """\n  a\n""" y: 1',
    'x: """\n  a\r\n\r\n  b\r\n  """',
    'x: """\n  a\\\n  b\n  """',
    'x: """\n  a\\\n  """',
    'x: #"""\n  a\\#\n  b\n  """#',
    String.raw`x: #"\#q"#`,
    String.raw`x: "\uD800"`,
    'x: "\\uD800\r\\uDC00"',
    'x: "\\u0\r041"',
    String.raw`x: "\U00110000"`,
    String.raw`x: "\xff"`,
    'x: "a\u0000b"',
    'x: "a\ufeffb"',
    'obj: {"a": 1}\nx: obj.#"a"#',
    'obj: {"a": 1}\nx: obj."""\na\n"""',
  ];
  for (const source of invalid) {
    assert.notEqual(reference(source).status, 0, source);
    assert.throws(() => load(source), { name: 'CueError' }, source);
  }
});

test('raw string literals enforce the same value in validation and external completion', () => {
  const schema = '#Config: {message: *#"""\n  literal \\n and "quotes"\n  """# | string, id!: #"a\\"#}';
  const program = load(schema);
  const validator = program.compile('#Config');
  for (const input of [
    { id: 'a\\' },
    { id: 'a\\', message: 'override' },
    { id: 'a' },
    { id: 'a\\', message: 1 },
  ]) {
    const authored = schema + '\nx: #Config & ' + JSON.stringify(input);
    const expected = reference(authored, ['export', '-e', 'x', '-']);
    const actual = program.complete('#Config', input);
    assert.equal(actual.ok, expected.status === 0, JSON.stringify(input));
    if (actual.ok) {
      const value = JSON.parse(JSON.stringify(actual.value));
      assert.deepEqual(value, JSON.parse(expected.stdout), JSON.stringify(input));
      assert.equal(validator.check(value), true);
      assert.equal(validator.validate(value).ok, true);
    } else {
      assert.equal(validator.check(input), false);
      assert.equal(validator.validate(input).ok, false);
    }
  }
});

test('combined configuration agrees across CUE, completion, compiled validation, and JSON Schema', async () => {
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const authored = String.raw`
#Route: {kind!: "direct", retry?: int} | {kind!: "queued", queue!: string}
#Config: close({
  capacity: *1.5Ki | (int & >=0x100)
  greeting: *#"""
    literal \n and "quotes"
    """# | string
  settings!: {mode!: string}
  route!: #Route
})
`;
  const program = load(authored);
  const compiled = program.compile('#Config');
  const jsonSchema = program.jsonSchema('#Config');
  const checkJson = new Ajv2020({ strict: false, ownProperties: true }).compile(jsonSchema);
  const { declaration } = program.types(['#Route', '#Config'], { normalizeUnions: true });
  assert.match(declaration, /^export type Config = /m);
  assert.match(declaration, /^export type Route = /m);
  assert.match(declaration, /"queue"\?: never/);
  const direct = { settings: { mode: 'fast', extension: 1 }, route: { kind: 'direct' } };
  const cases = [
    [direct, true],
    [{ ...direct, capacity: 256, greeting: 'custom', route: { kind: 'queued', queue: 'test' } }, true],
    [{ ...direct, capacity: 255 }, false],
    [{ ...direct, extra: true }, false],
    [{ ...direct, route: { kind: 'direct', queue: 'forbidden' } }, false],
    [{ ...direct, route: { kind: 'queued' } }, false],
    [{ ...direct, settings: {} }, false],
  ];
  for (const [data, valid] of cases) {
    const input = JSON.stringify(data);
    const oracle = reference(authored + '\nx: #Config & ' + input, ['export', '-e', 'x', '-']);
    assert.equal(oracle.status === 0, valid, input + '\n' + oracle.stderr);
    const completed = program.complete('#Config', data);
    assert.equal(completed.ok, oracle.status === 0, input + '\n' + oracle.stderr);
    const value = completed.ok ? JSON.parse(JSON.stringify(completed.value)) : data;
    if (completed.ok) {
      assert.deepEqual(value, JSON.parse(oracle.stdout), input);
    }

    assert.equal(compiled.check(value), oracle.status === 0, input);
    assert.equal(compiled.validate(value).ok, oracle.status === 0, input);
    assert.equal(checkJson(value), oracle.status === 0, input);
  }
});

test('explicit bottom agrees with official CUE in selection, conjunctions, and alternatives', () => {
  for (const [source, selection, valid] of [
    ['x: _|_\ny: 2', undefined, false],
    ['x: _|_\ny: 2', 'y', true],
    ['x: _|_\ny: 2', 'x', false],
    ['#B: _|_\nx: 1', undefined, false],
    ['#B: _|_\nx: 1', 'x', true],
    ['#B: _|_\nx: 1', '#B', false],
    ['#B: 1 & 2\nx: 1', undefined, false],
    ['#B: 1 & 2\nx: 1', 'x', true],
    ['#B: {blocked!: _|_}\nx: 1', undefined, false],
    ['#B: {blocked!: _|_}\nx: 1', 'x', true],
    ['#B: _|_\nx: #B | 2', 'x', true],
    ['base: _|_\nx: base | 2', 'x', true],
    ['#B: {leaf: _|_}\nx: #B.leaf | 2', 'x', true],
    ['x: {base: _|_, copy: base | 2}', 'x', false],
    ['#A: _|_\nx: #A.unknown | 3', 'x', true],
    ['#B: {bad?: _|_, leaf: 2}\nx: #B.leaf', 'x', true],
    ['#B: {nested: {leaf: 2, copy: #B.nested.leaf}}\nx: #B.nested.leaf', 'x', true],
    ['x: _|_ | 2', undefined, true],
    ['x: * _|_ | 2', undefined, true],
    ['x: *_|_ | 2 | 3', undefined, false],
    ['x: *2 | _|_', undefined, true],
    ['x: _|_ & 0', undefined, false],
    ['x: _|_ | _|_', undefined, false],
    ['x: {bad?: _|_}', undefined, true],
    ['x: {bad?: _|_} & {bad: 1}', undefined, false],
    ['x: {bad!: _|_} | {safe: 2}', undefined, true],
    ['x: {bad!: _|_}', undefined, false],
    ['x: [1, ..._|_]', undefined, true],
    ['x: [1, ..._|_] & [1, 2]', undefined, false],
    ['x: {[string]: _|_}', undefined, true],
    ['x: {[string]: _|_} & {a: 3}', undefined, false],
    ['x: _ | _ | 1', undefined, false],
  ]) {
    const args = selection ? ['export', '-e', selection, '-'] : ['export', '-'];
    const expected = reference(source, args);
    assert.equal(expected.status === 0, valid, source + '\n' + expected.stderr);
    const program = load(source);
    assert.equal(program.evaluate(selection).ok, valid, source);
    if (valid) assert.deepEqual(JSON.parse(program.exportJson(selection)), JSON.parse(expected.stdout), source);
  }
});

test('selectors through an impossible struct reject order-sensitive projections', () => {
  for (const [source, valid] of [
    ['#B: {bad: _|_, leaf: 2}\nx: #B.leaf', false],
    ['#B: {bad!: _|_, leaf: 2}\nx: #B.leaf | 3', true],
    ['#B: {nested: {bad: _|_, leaf: 2}}\nx: #B.nested.leaf', false],
    ['#A: #B\n#B: close({bad: _|_, leaf: 2})\nx: #A.leaf | 3', true],
    ['#B: {bad: 1 & 2, leaf: 2}\nx: #B.leaf', false],
    ['base: {bad: _|_, leaf: 2}\nx: base.leaf | 3', true],
    ['x: base.leaf | 3\nbase: {bad: _|_, leaf: 2}', false],
  ]) {
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(oracle.status === 0, valid, source + '\n' + oracle.stderr);
    assert.throws(() => load(source), error =>
      error instanceof CueError && error.diagnostic.code === 'unsupported', source);
  }
});

test('external values agree with official CUE for forbidden fields and bottom list tails', async () => {
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const schema = '#Shape: {kind!: "other", blocked?: _|_, values: [1, ..._|_]} | {kind!: "known", blocked!: int}';
  const program = load(schema);
  const validator = program.compile('#Shape');
  const jsonCheck = new Ajv2020({ strict: false, ownProperties: true }).compile(program.jsonSchema('#Shape'));
  for (const [data, valid] of [
    [{ kind: 'other' }, true],
    [{ kind: 'other', values: [1] }, true],
    [{ kind: 'known', blocked: 0 }, true],
    [{ kind: 'other', blocked: 0 }, false],
    [{ kind: 'other', blocked: null, values: [1] }, false],
    [{ kind: 'other', values: [1, 2] }, false],
    [{ kind: 'known' }, false],
  ]) {
    const input = JSON.stringify(data);
    const oracle = reference(schema + '\nx: #Shape & ' + input, ['export', '-e', 'x', '-']);
    assert.equal(oracle.status === 0, valid, input);
    const completed = program.complete('#Shape', data);
    assert.equal(completed.ok, valid, input);
    const value = completed.ok ? JSON.parse(JSON.stringify(completed.value)) : data;
    assert.equal(validator.check(value), valid, input);
    assert.equal(validator.validate(value).ok, valid, input);
    assert.equal(jsonCheck(value), valid, input);
    if (completed.ok) assert.deepEqual(value, JSON.parse(oracle.stdout), input);
  }
});

test('an open struct still forbids an own __proto__ property constrained to bottom', async () => {
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  for (const shape of ['_|_', '{bad: _|_}', '[_|_]']) {
    const source = 'shape: {"__proto__"?: ' + shape + ', id!: int}';
    const program = load(source);
    const validator = program.compile('shape');
    const jsonCheck = new Ajv2020({ strict: false, ownProperties: true }).compile(program.jsonSchema('shape'));
    for (const [input, valid] of [
      ['{"id":1,"extension":true}', true],
      ['{"id":1,"__proto__\\n":true}', true],
      ['{"id":1,"__proto__":{"bad":1}}', false],
      ['{"id":1,"__proto__":[1]}', false],
    ]) {
      const data = JSON.parse(input);
      const oracle = reference(source + '\nx: shape & ' + input, ['export', '-e', 'x', '-']);
      assert.equal(oracle.status === 0, valid, input + '\n' + oracle.stderr);
      assert.equal(validator.check(data), valid, input);
      assert.equal(validator.validate(data).ok, valid, input);
      assert.equal(program.complete('shape', data).ok, valid, input);
      assert.equal(jsonCheck(data), valid, input);
    }
  }
});

test('universal patterns constrain named fields and combine across declarations in official CUE', () => {
  for (const [source, valid] of [
    ['x: {[string]: int, count: 1}', true],
    ['x: {count: "bad", [string]: int}', false],
    ['x: {[string]: int, count?: "bad"}', true],
    ['x: {[string]: int, count!: "bad"}', false],
    ['x: {[string]: int, [string]: >=0, count: 0}', true],
    ['x: {[string]: int, [string]: >=0, count: -1}', false],
    ['x: {[string]: int, [string]: string, count?: int}', true],
    ['x: {[string]: int, [string]: string} & {count: 1}', false],
    ['x: {[string]: 1, a: int, b: a}', true],
    ['limit: 2\nx: {[string]: limit, value: int, echo: value}', true],
    ['[string]: int\n#Marker: "ok"\nconfig: 2', true],
    ['[string]: int\nconfig: "bad"', false],
    ['#A: {count: 1}\n#B: {#A, [string]: int}\nx: #B & {other: 2}', true],
    ['#A: {count: "bad"}\n#B: {#A, [string]: int}\nx: #B', false],
    ['x: close({[string]: int, count: 1}) & {other: 2}', true],
    ['x: close({[string]: int, count: 1}) & {other: "bad"}', false],
    ['x: close({count: 1}) & {[string]: int} & {other: 2}', false],
    ['x: {[string]: *1 | int, count: int}', true],
    ['x: {[string]: *1 | int, count: *2 | int}', false],
    ['x: {count: *2 | int, [string]: *1 | int}', false],
    ['x: {[string]: *1 | int, [string]: *2 | int, count: int}', false],
    ['x: {[string]: *1 | int, [string]: *1 | int, count: *1 | int}', true],
    ['x: {[string]: 1 | 2 | 3, [string]: 1 | 2, count: *1 | int}', true],
    ['x: {[string]: int, count: *"bad" | 2}', true],
    ['x: {[string]: *(1|2) | 3, count: *2 | 1}', true],
    ['x: {[string]: int, "": 1, "λ": 2}', true],
    ['x: {[string]: {a: 1}, n: {b: 2}}', true],
    ['#D: {[string]: {a: 1}, n: {b: 2}}\nx: #D & {n: {c: 3}}', false],
  ]) {
    const expected = reference(source);
    assert.equal(expected.status === 0, valid, source + '\n' + expected.stderr);
    const program = load(source);
    assert.equal(program.evaluate().ok, valid, source);
    if (valid) assert.deepEqual(JSON.parse(program.exportJson()), JSON.parse(expected.stdout), source);
  }
});

test('mixed universal patterns agree across CUE, completion, validation and schema export', async () => {
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const schema = '#Config: close({[string]: number, [string]: >=0, quota!: int & <=0x10, fallback: *1.5 | number, off?: string})';
  const program = load(schema);
  const validator = program.compile('#Config');
  const json = new Ajv2020({ strict: false, ownProperties: true }).compile(program.jsonSchema('#Config'));
  for (const [input, valid] of [
    [{ quota: 0 }, true],
    [{ quota: 16, extra: 2.5 }, true],
    [{ quota: 4, fallback: 1 }, true],
    [{ quota: 4, '': 2, 'λ': 0 }, true],
    [{ quota: -1 }, false],
    [{ quota: 17 }, false],
    [{ quota: 3.5 }, false],
    [{ quota: 4, extra: -1 }, false],
    [{ quota: 4, extra: 'wrong' }, false],
    [{ quota: 4, off: 'forbidden' }, false],
    [{ quota: 4, off: 1 }, false],
    [{ fallback: 2 }, false],
  ]) {
    const data = JSON.stringify(input);
    const oracle = reference(schema + '\nx: #Config & ' + data, ['export', '-e', 'x', '-']);
    assert.equal(oracle.status === 0, valid, data + '\n' + oracle.stderr);
    const completed = program.complete('#Config', input);
    assert.equal(completed.ok, valid, data);
    const value = completed.ok ? JSON.parse(JSON.stringify(completed.value)) : input;
    if (completed.ok) assert.deepEqual(value, JSON.parse(oracle.stdout), data);
    assert.equal(validator.check(value), valid, data);
    assert.equal(validator.validate(value).ok, valid, data);
    assert.equal(json(value), valid, data);
  }
});

test('forward and reversed selectors read fields constrained by universal patterns', () => {
  for (const source of [
    'a: x.inner.n\nx: {[string]: {n: 1}, inner: {n: int}}',
    'x: {[string]: {n: 1}, inner: {n: int}}\na: x.inner.n',
    'a: x.inner.n\nx: {[string]: {n: 1}, inner: {}}',
    '#A: {a: #B.inner.n}\n#B: {[string]: {n: 1}, inner: {n: int}}\nx: #A',
  ]) {
    const expected = reference(source);
    assert.equal(expected.status, 0, source + '\n' + expected.stderr);
    assert.deepEqual(JSON.parse(load(source).exportJson()), JSON.parse(expected.stdout), source);
  }
});

test('unresolved pattern defaults fail explicitly while concrete completion remains valid', () => {
  for (const [source, oracleSucceeds] of [
    ['x: {[string]: (((*1|int)&(*2|int)) | 2) & (*1|int), a: int}', false],
    ['x: {[string]: int, a: (((*1|int)&(*2|int)) | 2) & (*1|int)}', false],
    ['x: {[string]: *1 | int, [string]: *2 | int, a: *3 | int}', false],
    ['x: {[string]: *1 | int, [string]: 2 | 3, a: *3 | int}', false],
    ['x: {[string]: *1 | int, [string]: *2 | int} & {a: *3 | int}', false],
    ['x: {[string]: {a: *1 | int}, [string]: {a: *2 | int}, member: {a: *3 | int}}', false],
    ['x: {[string]: int, [string]: ((*1|2)|3), a: *3 | int}', true],
  ]) {
    const oracle = reference(source);
    assert.equal(oracle.status === 0, oracleSucceeds, source);
    const program = load(source);
    const result = program.evaluate('x');
    assert.equal(result.ok, false, source);
    assert.equal(result.error.code, 'unsupported', source);
  }

  const schema = '#D: {[string]: *1 | int, [string]: *2 | int, a: *3 | int}';
  const program = load(schema);
  const actual = program.complete('#D', { a: 4 });
  const oracle = reference(schema + '\nx: #D & {a: 4}', ['export', '-e', 'x', '-']);
  assert.equal(oracle.status, 0, oracle.stderr);
  assert.equal(actual.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(actual.value)), JSON.parse(oracle.stdout));
  assert.equal(program.compile('#D').check({ a: 4 }), true);
});

test('exported mixed patterns preserve the exact own __proto__ refinement in Ajv', async () => {
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const schema = '#Shape: {[string]: int, "__proto__"?: 2}';
  const program = load(schema);
  const compiled = program.compile('#Shape');
  const json = new Ajv2020({ strict: true, ownProperties: true }).compile(program.jsonSchema('#Shape'));
  for (const [input, valid] of [
    ['{}', true],
    ['{"__proto__":2}', true],
    ['{"__proto__":3}', false],
    ['{"__proto__\\n":3}', true],
    ['{"__proto__":"2"}', false],
  ]) {
    const data = JSON.parse(input);
    const oracle = reference(schema + '\nx: #Shape & ' + input, ['export', '-e', 'x', '-']);
    assert.equal(oracle.status === 0, valid, input + '\n' + oracle.stderr);
    assert.equal(compiled.check(data), valid, input);
    assert.equal(compiled.validate(data).ok, valid, input);
    assert.equal(program.complete('#Shape', data).ok, valid, input);
    assert.equal(json(data), valid, input);
  }
});

test('selective label patterns constrain written fields and their references', () => {
  for (const [source, valid] of [
    ['x: {[=~"^pref"]: int, prefix: 1, plain: "ok"}', true],
    ['x: {[=~"^pref"]: int, prefix: "bad", plain: "ok"}', false],
    ['x: {[=~"tail$"]: int, detail: 1, tailwind: "ok"}', true],
    ['x: {["a.b"]: 1, "a.b": int, axb: 2}', true],
    ['x: {["λ"]: *1 | int, "λ": int, x: 2}', true],
    ['x: {[=~"^in"]: {value: 1}, inner: {value: int}, echo: inner.value}', true],
    ['a: x.inner.value\nx: {[=~"^in"]: {value: 1}, inner: {value: int}}', true],
    ['x: {[=~"^x"]: *1|int, [=~"z$"]: *2|int, xz: int}', false],
    ['x: {[=~"^x"]: *1|int} & {[=~"z$"]: >=2, xz: 2}', true],
    ['x: {[=~"^x"]: *1|int} & {[=~"z$"]: >=2, xz: int}', false],
    ['x: {[=~"^x"]: {a: 1}, [=~"z$"]: {b: 2}, xz: {}}', true],
    ['prefix: {[=~"^x"]: int}\nx: close(prefix) & {xa: 2}', true],
    ['x: close({}) & {[=~"^x"]: int} & {xa: 2}', false],
    ['x: close({[=~"^x"]: int}) & {[string]: >=0} & {xa: -2}', false],
    ['[=~"^opt"]: int\n#Option: "ok"\noption: 3\nother: "ok"', true],
  ]) {
    const oracle = reference(source);
    assert.equal(oracle.status === 0, valid, source + '\n' + oracle.stderr);
    const result = load(source).evaluate();
    assert.equal(result.ok, valid, source + '\n' + JSON.stringify(result));
    if (result.ok) assert.deepEqual(JSON.parse(JSON.stringify(result.value)), JSON.parse(oracle.stdout), source);
  }
});

test('selective label closures and overlapping rules agree across runtime and JSON Schema', async () => {
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const schemas = [
    [
      '#D: #A & #B\n#A: {[=~"^x"]: int, ["__proto__"]: 1, id!: string}\n#B: {[=~"z$"]: >=0, "__proto__"?: int, id!: string}',
      [
        [{ id: 'ok' }, true], [{ id: 'ok', xz: 0 }, true], [{ id: 'ok', xz: -1 }, false],
        [{ id: 'ok', xa: 2 }, false], [{ id: 'ok', z: 2 }, false], [{ id: 'ok', xz: 'bad' }, false],
        [{ id: 'ok', xz: 2.5 }, false], [{}, false],
        [JSON.parse('{"id":"ok","__proto__":1}'), true],
        [JSON.parse('{"id":"ok","__proto__":2}'), false],
      ],
    ],
    [
      '#D: {[=~"^x"]: int} & {[=~"z$"]: >=0}',
      [[{ xa: -1, z: 1 }, true], [{ xa: -1, z: -1 }, false], [{ xz: -1 }, false], [{ other: 2 }, false]],
    ],
    [
      '#D: close({[=~"^x"]: int, mark: *1|int}) & {[string]: >=0, never?: _|_}',
      [
        [{}, true], [{ x: 2 }, true], [{ x: 2.5 }, false], [{ x: -2 }, false],
        [{ other: 2 }, false], [{ mark: 2 }, true], [{ mark: -1 }, false], [{ never: 0 }, false],
      ],
    ],
    [
      'config: {[=~"^p"]: {q!: int}, [""]: int}',
      [[{ pa: { q: 1, extra: 2 }, '': 3 }, true], [{ pa: {} }, false], [{ '': 'bad' }, false], [{ other: 'ok' }, true]],
    ],
    [
      '#D: {[=~"^p"]: {q!: int}}',
      [[{ pa: { q: 1 } }, true], [{ pa: { q: 1, extra: 2 } }, false], [{ pa: {} }, false]],
    ],
    [
      '#D: {[=~"^x"]: int, [=~"^x"]: >=2, [=~"z$"]: <=3}',
      [[{ xz: 2 }, true], [{ xc: 3 }, true], [{ z: 3 }, true], [{ xz: 4 }, false], [{ xz: 1 }, false]],
    ],
    [
      '#D: {[=~"^x"]: {a!: int}, x: {b!: int}}',
      [[{ x: { a: 1, b: 2 } }, true], [{ x: { a: 1, b: 2 }, xy: { a: 1 } }, true], [{ x: { a: 1, b: 2 }, xy: { a: 1, b: 2 } }, false]],
    ],
    [
      '#D: {["x"]: {a!: int}, x: {b!: int}}',
      [[{ x: { a: 1, b: 2 } }, true], [{ x: { a: 1 } }, false]],
    ],
    [
      '#D: {[string]: {a!: int}, [=~"^z"]: _, x: {b!: int}, "__proto__"?: {b!: int}}',
      [
        [{ x: { a: 1, b: 2 }, y: { a: 1 } }, true],
        [{ x: { a: 1, b: 2 }, y: { a: 1, b: 2 } }, false],
        [JSON.parse('{"x":{"a":1,"b":2},"__proto__":{"a":1,"b":2}}'), true],
      ],
    ],
    [
      '#D: {[=~"z$"]: {a!: int}, "x.z": {b!: int}, "": int}',
      [
        [{ 'x.z': { a: 1, b: 2 }, yxz: { a: 1 }, '': 1 }, true],
        [{ 'x.z': { a: 1, b: 2 }, xyxz: { a: 1, b: 1 } }, false],
      ],
    ],
    [
      '#D: close({x?: int}) & {[=~"^x"]: >=0} & {[string]: <=9}',
      [[{}, true], [{ x: 4 }, true], [{ x: -1 }, false], [{ x: 10 }, false], [{ xx: 1 }, false]],
    ],
  ];
  for (const [schema, inputs] of schemas) {
    const name = schema.startsWith('#D') ? '#D' : 'config';
    const program = load(schema);
    const compiled = program.compile(name);
    const projected = new Ajv2020({ strict: true, ownProperties: true }).compile(program.jsonSchema(name));
    for (const [input, valid] of inputs) {
      const data = JSON.stringify(input);
      const context = schema + '\n' + data;
      const oracle = reference(schema + '\nx: ' + name + ' & ' + data, ['export', '-e', 'x', '-']);
      assert.equal(oracle.status === 0, valid, context + '\n' + oracle.stderr);
      const result = program.complete(name, input);
      assert.equal(result.ok, valid, context);
      const value = result.ok ? JSON.parse(JSON.stringify(result.value)) : input;
      if (result.ok) assert.deepEqual(value, JSON.parse(oracle.stdout), context);
      assert.equal(compiled.check(value), valid, context);
      assert.equal(compiled.validate(value).ok, valid, context);
      assert.equal(projected(value), valid, context + '\n' + JSON.stringify(projected.errors));
    }
  }
});

test('recursive closure groups identical selectors and rejects unmodeled structural overlap', () => {
  const input = { xz: { q: 1, z: 2 } };
  for (const [schema, valid, supported] of [
    ['#D: {[=~"^x"]: {q!: int}, [=~"^x"]: {z!: int}}', true, true],
    ['#D: {["xz"]: {q!: int}, ["xz"]: {z!: int}, ["other"]: {a!: int}}', true, true],
    ['#D: {["xz"]: {q!: int}, [=~"^p"]: {a!: int}} & {["xz"]: {z!: int}}', true, true],
    ['#D: #A & #B\n#A: {[=~"^x"]: {q!: int}}\n#B: {[=~"z$"]: {z!: int}}', false, true],
    ['#D: {[=~"^x"]: {q!: int}, [=~"z$"]: {z!: int}}', true, false],
    ['#D: {[string]: {q!: int}, [=~"z$"]: {z!: int}}', true, false],
    ['#D: close({[=~"^x"]: {q!: int}, [=~"z$"]: {z!: int}})', true, true],
  ]) {
    const data = JSON.stringify(input);
    const oracle = reference(schema + '\nx: #D & ' + data, ['export', '-e', 'x', '-']);
    assert.equal(oracle.status === 0, valid, schema + '\n' + oracle.stderr);
    if (!supported) {
      assert.throws(() => load(schema), (error) =>
        error.diagnostic?.code === 'unsupported' && /structural label patterns/.test(error.message), schema);
      continue;
    }
    const program = load(schema);
    const result = program.complete('#D', input);
    assert.equal(result.ok, valid, schema);
    if (result.ok) assert.deepEqual(JSON.parse(JSON.stringify(result.value)), JSON.parse(oracle.stdout), schema);
    assert.equal(program.compile('#D').check(input), valid, schema);
  }
});

test('compound label predicates agree with CUE, including grouping, defaults, and empty selectors', async () => {
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const cases = [
    [
      '#D: {[(=~"^x" & !~"z$") | ("λ" | "x.z")]: int}',
      [[{}, true], [{ x: 1, xa: 2, 'λ': 3, 'x.z': 4 }, true], [{ xz: 1 }, false], [{ 'x.z': 'bad' }, false], [{ z: 1 }, false]],
    ],
    [
      '#D: #A & #B\n#A: {[!= "reserved"]: int}\n#B: {[(=~"z$" | "__proto__") & !~"^private"]: >=0}',
      [
        [{ z: 0 }, true], [JSON.parse('{"__proto__":1}'), true], [{ q: 2 }, false],
        [{ z: -1 }, false], [{ privatez: 1 }, false], [{ reserved: 1 }, false],
      ],
    ],
    [
      '#D: {["x" | "a$b"]: *3 | int, x: int, "a$b"!: int}',
      [[{ 'a$b': 1 }, true], [{ 'a$b': 3, x: 2 }, true], [{ 'axb': 1 }, false], [{ x: 1 }, false]],
    ],
    [
      '#D: {[(string | "unused") & _]: int, x!: >=0}',
      [[{ x: 0, y: 1 }, true], [{ x: -1 }, false], [{ x: 1, y: 'bad' }, false]],
    ],
    [
      '#D: close({[!~"z$"]: {a!: int}, "x.y": {b!: int}})',
      [
        [{ 'x.y': { a: 1, b: 2 }, xzy: { a: 1, extra: 2 } }, true],
        [{ 'x.y': { a: 1, b: 2 }, '': { a: 1 } }, true],
        [{ 'x.y': { a: 1, b: 2 }, yz: { a: 1 } }, false],
        [{ 'x.y': { a: 1, b: 2 }, 'z\n': { a: 1 } }, true],
        [{ 'x.y': { a: 1 } }, false],
      ],
    ],
    [
      '#D: {[("x" & "y") | "z" | _|_]: int}',
      [[{}, true], [{ z: 1 }, true], [{ z: "bad" }, false], [{ x: 1 }, false], [{ '': 1 }, false]],
    ],
    [
      '#D: {[("x" | "z" | "axb") & !~"xb$" & !="x"]: int}',
      [[{}, true], [{ z: 1 }, true], [{ z: "bad" }, false], [{ x: 1 }, false], [{ axb: 1 }, false]],
    ],
    [
      '#D: {["x" | "z"]: {a!: int}, ["b" | "c"]: {b!: int}}',
      [[{ x: { a: 1 }, c: { b: 2 } }, true], [{ z: { a: 1, b: 1 } }, false], [{ b: { b: 1, a: 1 } }, false]],
    ],
    [
      '#D: {[!~"x" & =~"x"]: int}',
      [[{}, true], [{ x: 1 }, false], [{ z: 1 }, false]],
    ],
    [
      '#D: {[(=~"^[a-z]+" & !~"z$") | "🚀"]: int}',
      [[{ a2: 1, '🚀': 2 }, true], [{ abcxyz: 2 }, false], [{ 'δ': 2 }, false]],
    ],
  ];
  for (const [source, inputs] of cases) {
    const program = load(source);
    const validator = program.compile('#D');
    const schema = new Ajv2020({ strict: true, ownProperties: true }).compile(program.jsonSchema('#D'));
    for (const [input, valid] of inputs) {
      const data = JSON.stringify(input);
      const context = source + '\n' + data;
      const oracle = reference(source + '\nx: #D & ' + data, ['export', '-e', 'x', '-']);
      assert.equal(oracle.status === 0, valid, context + '\n' + oracle.stderr);
      const completion = program.complete('#D', input);
      assert.equal(completion.ok, valid, context);
      const value = completion.ok ? JSON.parse(JSON.stringify(completion.value)) : input;
      if (completion.ok) assert.deepEqual(value, JSON.parse(oracle.stdout), context);
      assert.equal(validator.check(value), valid, context);
      assert.equal(validator.validate(value).ok, valid, context);
      assert.equal(schema(value), valid, context + '\n' + JSON.stringify(schema.errors));
    }
  }
});


test('bottom and contradictory finite selectors fail explicitly when their CUE outcomes diverge', () => {
  for (const [label, oracleAccepts] of [
    ['_|_', false],
    ['"x" & "z"', false],
    ['"x" & !="x"', true],
    ['("x" | "z") & !="x" & !="z"', false],
  ]) {
    const source = '#D: {[' + label + ']: int}';
    const result = reference(source + '\nx: #D & {x: 1}', ['export', '-e', 'x', '-']);
    assert.equal(result.status === 0, oracleAccepts, source + '\n' + result.stderr);
    assert.throws(() => load(source), (error) => error.diagnostic?.code === 'unsupported', source);
  }
});

test('concrete dynamic labels agree with CUE across scope, presence, and patterns', () => {
  for (const [source, valid] of [
    ['x: {(key): 1, key: "value"}', true],
    ['x: {(x.lookup.key): 1, lookup: {key: "value"}}', true],
    ['key: "outer"\nx: {key: "inner", child: {(key): 1}}', true],
    ['key: "outer"\nx: {child: {(key): 1}}', true],
    ['name: "value"\n#Key: name\n(#Key): 1', true],
    ['x: {(*"a" | string): 1, (string & "b"): 2}', true],
    ['x: {("a")?: 1}', true],
    ['x: {("a")!: 1}', false],
    ['x: {("a"): 1, b: a}', false],
    ['x: {(key): 1, key: "a", b: x.a}', true],
    ['y: x.a\nx: {(key): 1, key: "a"}', true],
    ['x: {key: "a", a?: int, (key): 1, b: a}', true],
    ['x: {key: "a", a: int, (key)?: 1, b: a}', true],
    ['x: {key: "a", a: 2, (key): 1}', false],
    ['x: {key: "key", (key): "key"}', true],
    ['x: {key: "key", (key): "other"}', false],
    ['x: {key: "a", ["key"]: "a", (key): 1}', true],
    ['x: {key: "a", (key): 1, [=~"^a"]: >=2}', false],
    ['x: {("key"): "a", (x.key): 1}', true],
    ['x: {("#foo"): 1, ("_foo"): 2, (""): 3, ("λ"): 4}', true],
    ['x: {("a"): 1, ("a"): int}', true],
  ]) {
    const expected = reference(source);
    assert.equal(expected.status === 0, valid, source + '\n' + expected.stderr);
    if (valid) {
      assert.deepEqual(JSON.parse(load(source).exportJson()), JSON.parse(expected.stdout), source);
    } else {
      assert.throws(() => load(source).exportJson(), CueError, source);
    }
  }
});

test('resolved dynamic fields are admitted by closure and share validation and completion', async () => {
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const source = '#Key: "quota"\n#D: {(#Key)!: int, [=~"^q"]: >=0, ("allow")?: bool, ("__proto__")?: 2, ("v"): *3 | int}';
  const model = load(source);
  const compiled = model.compile('#D');
  const schema = new Ajv2020({ strict: true, ownProperties: true }).compile(model.jsonSchema('#D'));
  for (const [input, valid] of [
    [{ quota: 4 }, true],
    [{ quota: 4, q1: 1, allow: true }, true],
    [{ quota: 0, q1: 1.5 }, true],
    [{ quota: 0.5 }, false],
    [{ quota: -1 }, false],
    [{ quota: 4, allow: 1 }, false],
    [{ quota: 4, other: 1 }, false],
    [{ quota: 4, v: 5 }, true],
    [{}, false],
    [JSON.parse('{"quota":4,"__proto__":2}'), true],
    [JSON.parse('{"quota":4,"__proto__":1}'), false],
  ]) {
    const data = JSON.stringify(input);
    const expected = reference(source + '\nx: #D & ' + data, ['export', '-e', 'x', '-']);
    assert.equal(expected.status === 0, valid, data + '\n' + expected.stderr);
    const completion = model.complete('#D', input);
    assert.equal(completion.ok, valid, data);
    const actual = completion.ok ? JSON.parse(JSON.stringify(completion.value)) : input;
    if (completion.ok) assert.deepEqual(actual, JSON.parse(expected.stdout), data);
    assert.equal(compiled.check(actual), valid, data);
    assert.equal(compiled.validate(actual).ok, valid, data);
    assert.equal(schema(actual), valid, data + '\n' + JSON.stringify(schema.errors));
  }
});

test('finite dynamic labels match official CUE after authored and external unification', async () => {
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const cases = [
    ['{name: "blue" | "green", (name)!: int}', [
      {name: 'blue', blue: 1},
      {name: 'green', green: 2},
      {name: 'green', green: 'wrong'},
      {name: 'blue', green: 2},
      {name: 'blue', blue: 1, green: 2},
      {name: 'blue'},
      {blue: 1},
    ]],
    ['{name: *"blue" | "green", (name): *3 | int}', [
      {},
      {name: 'green'},
      {blue: 4},
      {green: 4},
      {name: 'green', green: 4},
      {name: 'green', blue: 4},
    ]],
    ['{name!: *"blue" | "green", (name)?: int}', [
      {},
      {name: 'blue'},
      {name: 'blue', blue: 1},
      {name: 'blue', blue: 'wrong'},
      {name: 'green', blue: 1},
    ]],
    ['{name: "blue" | "green", ("slot-" + name): *3 | int, [=~"^slot-"]: >0}', [
      {name: 'blue'},
      {name: 'blue', 'slot-blue': 2, 'slot-green': 5},
      {name: 'blue', 'slot-blue': 0},
      {name: 'blue', 'slot-green': -1},
      {name: 'blue', spare: 2},
    ]],
    ['{name: "blue" | "green", blue?: >0, (name): *3 | int, ...}', [
      {name: 'blue', spare: 2},
      {name: 'blue', blue: 0},
      {name: 'green', blue: 1},
      {name: 'green', blue: 0},
    ]],
    [String.raw`{name:"blue"|"green", zone:*"east"|"west", "slot-\(name)-\(zone)": {count: *1 | int}, if zone=="west" {remote: true}}`, [
      {name: 'blue'},
      {name: 'blue', zone: 'west'},
      {name: 'green', zone: 'east', 'slot-green-east': {count: 9}},
      {name: 'green', zone: 'west', 'slot-green-east': {count: 9}},
      {name: 'green', zone: 'west', remote: false},
    ]],
  ];
  for (const [shape, inputs] of cases) {
    const schema = '#D: ' + shape;
    const model = load([{file:'labels.cue', text:schema}]);
    const validator = model.compile('#D');
    const checkJson = new Ajv2020({strict: false, ownProperties: true}).compile(model.jsonSchema('#D'));
    for (const input of inputs) {
      const source = schema + '\nx: #D & ' + JSON.stringify(input);
      const expected = reference(source, ['export', '-e', 'x', '-']);
      const result = model.complete('#D', input);
      assert.equal(result.ok, expected.status === 0, source + '\n' + expected.stderr);
      assert.equal(load(source).evaluate('x').ok, result.ok, source);
      if (result.ok) {
        const value = JSON.parse(expected.stdout);
        assert.deepEqual(JSON.parse(JSON.stringify(result.value)), value, source);
        assert.deepEqual(JSON.parse(load(source).exportJson('x')), value, source);
        assert.equal(validator.check(value), true, source);
        assert.equal(checkJson(value), true, source + '\n' + JSON.stringify(checkJson.errors));
      }
      assert.equal(validator.check(input), checkJson(input), source + '\n' + JSON.stringify(checkJson.errors));
      assert.equal(validator.validate(input).ok, validator.check(input), source);
    }
  }

  const model = load([{file:'labels.cue', text:'#D: {name: "blue" | "green", (name)!: int}'}]);
  const result = model.compile('#D').validate({name:'green', green:'wrong'});
  assert.equal(result.ok, false);
  assert.deepEqual(result.error.path, ['green']);
  assert.equal(result.error.sources[0].file, 'labels.cue');
  assert.match(model.types('#D').declaration, /"green": number; "name": "green"/);
});

test('finite dynamic labels keep per-record scope and reject unresolved source dependencies', () => {
  const schema = String.raw`#D:[...{name:"blue"|"green", "slot-\(name)": {id:name}}]`;
  const data = [{name:'blue'}, {name:'green'}, {name:'blue', 'slot-blue':{id:'blue'}}];
  const expected = reference(schema + '\nx: #D & ' + JSON.stringify(data), ['export', '-e', 'x', '-']);
  assert.equal(expected.status, 0, expected.stderr);
  const model = load(schema);
  const result = model.complete('#D', data);
  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(result.value)), JSON.parse(expected.stdout));
  const validator = model.compile('#D');
  assert.equal(validator.check(result.value), true);
  assert.equal(validator.check([{name:'blue', 'slot-blue':{id:'green'}}]), false);

  for (const source of [
    '#D:{name:string,(name):int}',
    '#D:{name?:"blue"|"green",(name):int}',
    '#D:{name:"name"|"green",(name):int}',
    '#D:{name:"blue"|"green",(name):int,[string]:string}',
  ]) {
    assert.throws(() => load(source), error => error.diagnostic?.code === 'unsupported', source);
  }

  const values = Array.from({length: 12}, (_, index) => JSON.stringify('k' + index)).join('|');
  const tooMany = String.raw`#D:{left:${values},right:${values},"\(left)-\(right)":1}`;
  assert.throws(() => load(tooMany), error => error.diagnostic?.code === 'limit');
});

test('definition-backed dynamic label domains work in JSON text validation', () => {
  const schema = `
import "encoding/json"
#Names: *"blue" | "green"
#D: {name: #Names, (name): {count: *3 | int}}
#Wrap: {text!: json.Validate(#D)}
`;
  const model = load(schema);
  const validator = model.compile('#Wrap');
  for (const data of [{}, {blue:{}}, {green:{}}, {name:'green'}, {name:'green', green:{count:1}}, {name:'blue',green:{}}]) {
    const input = {text:JSON.stringify(data)};
    const source = schema + '\nx: #Wrap & ' + JSON.stringify(input);
    const expected = reference(source, ['export', '-e', 'x', '-']);
    const valid = expected.status === 0;
    assert.equal(model.complete('#Wrap', input).ok, valid, source + '\n' + expected.stderr);
    assert.equal(validator.check(input), valid, source);
    assert.equal(validator.validate(input).ok, valid, source);
  }
  assert.deepEqual(JSON.parse(JSON.stringify(model.complete('#D', {}).value)), {name:'blue',blue:{count:3}});
});

test('dynamic label dependencies resolve across same-package files', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cuerill-oracle-labels-'));
  const files = [
    { file: join(directory, 'fields.cue'), text: 'package settings\n(label): 7\ncopy: count\n' },
    { file: join(directory, 'names.cue'), text: 'package settings\nlabel: "count"\ncount: int\n' },
  ];
  try {
    for (const file of files) writeFileSync(file.file, file.text);
    const expected = reference('', ['export', ...files.map(({ file }) => file)]);
    assert.equal(expected.status, 0, expected.stderr);
    assert.deepEqual(JSON.parse(load(files).exportJson()), JSON.parse(expected.stdout));
    assert.deepEqual(JSON.parse(load([...files].reverse()).exportJson()), JSON.parse(expected.stdout));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('bracket selection agrees with official CUE across structs, lists, and selector chains', () => {
  for (const [source, valid] of [
    ['x: [1, 2][0]', true],
    ['x: [1, 2][*1 | int]', true],
    ['a: [1, 2]\ni: *1 | int\nx: a[i]', true],
    ['a: {b: 1}\nk: *"b" | string\nx: a[k]', true],
    ['a: [{b: [1, 2]}]\ni: 0\nx: a[i].b[1]', true],
    ['a: [[1, 2]]\nx: a[0]', true],
    ['#D: [{b: 1}]\nx: #D[0]', true],
    ['#Use: #D[0]\n#D: [{b: 1}]\nx: #Use', true],
    ['#Use: #D["node"]\n#D: {node: {b: 1}}\nx: #Use', true],
    ['#Use: #D[0] & {c: 2}\n#D: [{b: 1}]\nx: #Use', false],
    ['#Use: #D[0]["absent"] | 9\n#D: [{b: 1}]\nx: #Use', true],
    ['#D: [{b: 1}]\n#Use: #D[0]["absent"] | 9\nx: #Use', true],
    ['#Use: #D["nested"]["absent"] | 9\n#D: {nested: {b: 1}}\nx: #Use', true],
    ['#D: {nested: {b: 1}}\n#Use: #D["nested"]["absent"] | 9\nx: #Use', true],
    ['#Use: #D["a"]["absent"] | 9\n#D: close({a: {b: 1}})\nx: #Use', true],
    ['#D: close({a: {b: 1}})\n#Use: #D["a"]["absent"] | 9\nx: #Use', true],
    ['#Use: #D[1] | 9\n#D: [1, ...int]\nx: #Use', true],
    ['#D: *{a: 1} | {a: 2}\nx: #D["a"]', true],
    ['a: {("a.b"): 2}\nx: a["a.b"]', true],
    ['a: {(key): 2, key: "λ"}\nx: a[a.key]', true],
    ['#D: {b: 1}\nx: #D["b"]', true],
    ['#D: {b: 1}\nx: #D["absent"] | 9', true],
    ['a: [1, ...int] & [int, 2]\nx: a[1]', true],
    ['a: [1, ...int]\nx: a[0]', true],
    ['a: [1, ...int]\nx: a[1]', false],
    ['a: [a[1], 1]\nx: a[0]', true],
    ['#A: [#A[1], 1]\nx: #A[0]', true],
    ['x: [[1, 2]][0][1]', true],
    ['x: [1, 2][2] | 7', true],
    ['x: [1, 2][-1] | 7', true],
    ['x: [1, 2][1.0] | 7', true],
    ['x: [1, 2][1e0] | 7', true],
    ['x: [1, 2][1Ki] | 7', true],
    ['x: [1, 2][0x1]', true],
    ['x: [1, 2][1 | 0]', false],
    ['x: [1, 2]["0"]', false],
    ['x: {a!: 1}["a"]', false],
    ['x: {a?: 1}["a"]', false],
    ['x: "abc"[0]', false],
    ['x: {a: 1}["missing"] | 7', true],
    ['x: {a: 1, b: _|_}["a"]', true],
    ['x: [1, _|_][0]', true],
    ['a: [1, _|_]\nx: a[0]', false],
    ['x: (*[1] | [2])[0]', true],
    ['x: {a: {b: 1}}["a"]', true],
    ['x: [1][0,]', true],
    ['x: [1][0\n]', true],
  ]) {
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(oracle.status === 0, valid, source + '\n' + oracle.stderr);
    if (valid) {
      assert.deepEqual(JSON.parse(load(source).exportJson('x')), JSON.parse(oracle.stdout), source);
    } else {
      assert.throws(() => load(source).exportJson('x'), CueError, source);
    }
  }
});

test('index selections drive generated contracts and share scalar sibling completion', async () => {
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const source = '#Options: [{value: 3}, {value: 5}]\n#Which: 1\n#D: {limit!: int & >=3, choice: #Options[#Which]["value"]}';
  const model = load(source);
  const validate = model.compile('#D');
  const json = new Ajv2020({ strict: true, ownProperties: true }).compile(model.jsonSchema('#D'));
  assert.match(model.types('#D').declaration, /"choice": 5/);
  for (const [input, valid] of [
    [{limit: 3}, true], [{limit: 5, choice: 5}, true], [{limit: 2}, false],
    [{limit: 3, choice: 3}, false], [{limit: 4, unexpected: 1}, false],
  ]) {
    const data = JSON.stringify(input);
    const oracle = reference(source + '\nx: #D & ' + data, ['export', '-e', 'x', '-']);
    assert.equal(oracle.status === 0, valid, data + '\n' + oracle.stderr);
    const done = model.complete('#D', input);
    assert.equal(done.ok, valid, data);
    const value = done.ok ? JSON.parse(JSON.stringify(done.value)) : input;
    if (done.ok) assert.deepEqual(value, JSON.parse(oracle.stdout), data);
    assert.equal(validate.check(value), valid, data);
    assert.equal(validate.validate(value).ok, valid, data);
    assert.equal(json(value), valid, data);
  }

  const authored = 'settings: {key: "source", source!: int, copy: settings[key]}';
  const deferred = load(authored);
  const oracle = reference(authored + '\nsettings: {source: 4}', ['export', '-e', 'settings', '-']);
  assert.equal(oracle.status, 0, oracle.stderr);
  const done = deferred.complete('settings', {source: 4});
  assert.equal(done.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(done.value)), JSON.parse(oracle.stdout));
});

test('list slices agree with CUE on bounds, open prefixes, and composition', () => {
  for (const [source, valid] of [
    ['x: [0, 1, 2][1:2]', true],
    ['x: [1, 2][:]', true],
    ['x: [1, 2][2:]', true],
    ['x: [1, 2][2:2]', true],
    ['x: [1, 2][3:]', false],
    ['x: [1, 2][1:3]', false],
    ['x: [1, 2][2:1] | [9]', true],
    ['x: [1, 2][-1:2] | [9]', true],
    ['x: [1, 2]["0":2] | [9]', true],
    ['x: "abc"[1:2] | [9]', true],
    ['x: {a: 1}[0:1] | [9]', true],
    ['x: [1, 2][1:2:2]', false],
    ['x: [1, 2][1:2,]', false],
    ['x: [1, 2][:\n]', true],
    ['x: [1, 2][:1\n]', false],
    ['x: [1, 2][1\n:2]', true],
    ['x: [1, 2][1:\n2]', true],
    ['x: [1, ...int][:]', true],
    ['x: [1, ...int][1:]', true],
    ['x: [1, ...int][:2]', false],
    ['x: [1, ...int][1:1]', true],
    ['x: [1, ...int][:] & [1, 2]', false],
    ['a: [1, ...int]\nx: a[:1] & [1]', true],
    ['a: [1, ...int]\nx: a[:1] & [1, 2]', false],
    ['a: [1, ...int]\nx: a[:1][0]', true],
    ['#A: [1, ...int]\nx: #A[1:]', true],
    ['#A: [1, ...int]\nx: #A[:2] | [9]', true],
    ['#A: [1, ...int]\nx: #A[:1] & [1]', true],
    ['#A: [int, 2]\nx: #A[:1] & [7]', true],
    ['#A: [int, 2]\n#H: #A[:1] & [7]\nx: #H & [7]', true],
    ['#D: {a: [int, 2], b: #D["a"][:1] & [7]}\nx: #D & {a: [8, 2]}', true],
    ['x: [1, _|_, 2][2:]', true],
    ['a: [1, _|_, 2]\nx: a[2:]', false],
    ['k: *1 | int\nx: [1, 2][k:]', true],
    ['x: [1, 2][1 | 1:]', true],
    ['x: [{b: 1}, {b: 2}][0x1:1Ki] | [9]', true],
    ['x: [{b: 1}, {b: 2}, {b: 3}][1:][:1][0].b', true],
    ['#H: [1, 2][:1]\nx: #H & [1]', true],
    ['#H: [1, 2][:1]\nx: #H & [1, 2]', false],
    ['#D: [1, 2]\n#H: {a: #D[:1] & [_]}\nx: #H & {a: [1]}', true],
    ['x: close({inner: {a: [1, 2][:1]}}) & {inner: {a: [1], extra: 2}}', true],
    ['#D: [1, 2]\n#H: #D[:1][0]\nx: #H & 1', true],
  ]) {
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(oracle.status === 0, valid, source + '\n' + oracle.stderr);
    if (valid) {
      assert.deepEqual(JSON.parse(load(source).exportJson('x')), JSON.parse(oracle.stdout), source);
    } else {
      assert.throws(() => load(source).exportJson('x'), CueError, source);
    }
  }
});

test('list slice shapes agree with CUE completion and generated contracts', async () => {
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const source = '#Window: [int, string, bool, ...number][1:]\n#D: {window!: #Window & [..._], fallback: [1, 2, 3][:2] & [1, 2]}';
  const model = load(source);
  const validator = model.compile('#D');
  const projected = new Ajv2020({ strict: true, ownProperties: true }).compile(model.jsonSchema('#D'));
  assert.match(model.types('#D').declaration, /"window": \[string, boolean\]/);
  for (const [input, valid] of [
    [{ window: ['ok', true] }, true], [{ window: ['ok', false], fallback: [1, 2] }, true],
    [{ window: ['ok'] }, false], [{ window: ['ok', true, 2] }, false], [{ window: [true, 'ok'] }, false],
    [{ window: ['ok', false], fallback: [1, 3] }, false], [{ window: ['ok', true], extra: 1 }, false],
  ]) {
    const data = JSON.stringify(input);
    const oracle = reference(source + '\nx: #D & ' + data, ['export', '-e', 'x', '-']);
    assert.equal(oracle.status === 0, valid, data + '\n' + oracle.stderr);
    const completion = model.complete('#D', input);
    assert.equal(completion.ok, valid, data);
    const result = completion.ok ? JSON.parse(JSON.stringify(completion.value)) : input;
    if (completion.ok) assert.deepEqual(result, JSON.parse(oracle.stdout), data);
    assert.equal(validator.check(result), valid, data);
    assert.equal(validator.validate(result).ok, valid, data);
    assert.equal(projected(result), valid, data);
  }
});

test('list slices with unsupported deferred bounds or closure fail explicitly', () => {
  for (const [source, oracleAccepts] of [
    ['x: [1, 2][0.0:2]', true],
    ['x: [1, 2][1.0:1.0] | [9]', true],
    ['config: {a: [1, ...int], s: a[:]}\nx: config & {a: [1, 2]}', true],
    ['#D: [1, 2]\n#H: #D[:1]\nx: #H & [1]', false],
    ['#H: {a: [1, 2][:1]}\nx: #H & {a: [1]}', false],
    ['#H: {a: [1][:0]}\nx: #H & {a: []}', false],
    ['#L: [1, 2][:1]\n#H: {a: #L}\nx: #H & {a: [1]}', false],
    ['#H: {a: #L}\n#L: [1, 2][:1]\nx: #H & {a: [1]}', false],
    ['x: close({a: [1, 2][:1]}) & {a: [1]}', false],
  ]) {
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(oracle.status === 0, oracleAccepts, source + '\n' + oracle.stderr);
    assert.throws(() => load(source), (error) => error.diagnostic?.code === 'unsupported', source);
  }
});

test('concrete arithmetic agrees with CUE precedence, kinds, defaults, and references', () => {
  for (const [source, valid] of [
    ['x: 1+2*3', true],
    ['x: (1+2)*3', true],
    ['x: 20/4*2', true],
    ['x: 9-3-2', true],
    ['x: --2 + +3', true],
    ['x: 1--2', true],
    ['x: 1/-2', true],
    ['x: 1 +\n 2', true],
    ['x: 4 / 2 // comment after division', true],
    ['x: 0.1+0.2', true],
    ['x: .3-0.1', true],
    ['x: 1e-200*1e-100', true],
    ['x: float & (1.5*2)', true],
    ['x: int & (1.5*2)', false],
    ['x: float & (6/3)', true],
    ['x: int & (6/3)', false],
    ['x: float & (0.1-0.1)', true],
    ['x: int & (0.1-0.1)', false],
    ['x: 1K-1Ki+0x10*0b10', true],
    ['x: (9007199254740991 + 1) - 1', true],
    ['x: (9007199254740991 * 2) - 9007199254740991', true],
    ['x: (1e-320 * 1e-20) * 1e12 * 1e8', true],
    ['x: (1/0) | 2', true],
    ['x: 0/0', false],
    ['x: 1+"bad" | 2', true],
    ['x: [1]+[2] | 2', true],
    ['x: (1|2)+1', false],
    ['x: (*1|2)+1', true],
    ['x: *1+2 | 4', false],
    ['x: *(1+2) | 4', true],
    ['x: *-(1+2) | 4', true],
    ['x: (*"a"|string) + "β"', true],
    ['rate: .3\nx: rate - .1', true],
    ['base: 4\nx: {scale: 2, amount: base*scale}', true],
    ['x: {key: "new", (key + "-name"): 2}', true],
    ['x: [1, 2][2 - 1]', true],
    ['x: [1, 2][0:(2-1)]', true],
    ['x: 4 & >=(2*2)', true],
    ['x: 3 & >=(2*2)', false],
    ['x: 2 & >=(*1|int)', true],
    ['x: <1+2', false],
    ['x: >=(1/0) | 7', true],
    ['x: >=(_|_) | 7', true],
    ['x: >=true | 7', true],
    ['x: [div(-5,3), div(5,-3), div(-5,-3), mod(-5,3), mod(5,-3), mod(-5,-3)]', true],
    ['x: [quo(-5,3), quo(5,-3), rem(-5,3), rem(5,-3)]', true],
    ['x: quo(8, 3,) + rem(5, 2)', true],
    ['x: div(4\n2)', true],
    ['x: quo(4\n\n2\n)', true],
    ['x: div(1, 0) | 9', true],
    ['x: mod(5.0, 2) | 9', true],
    ['x: div(2)', false],
    ['div: 4\nx: div + 1', true],
  ]) {
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(oracle.status === 0, valid, source + '\n' + oracle.stderr);
    if (valid) {
      assert.deepEqual(JSON.parse(load(source).exportJson('x')), JSON.parse(oracle.stdout), source);
    } else {
      assert.throws(() => load(source).exportJson('x'), CueError, source);
    }
  }
});

test('arithmetic results agree across CUE completion, compiled validation, and JSON Schema', async () => {
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const source = '#Base: 5\n#D: {count!: int & >=(#Base * 2), tariff: 0.1 + 0.2, title: "batch" + "-a", slot: mod(8,3)}';
  const model = load(source);
  const compiled = model.compile('#D');
  const projected = new Ajv2020({ strict: true, ownProperties: true }).compile(model.jsonSchema('#D'));
  const declared = model.types('#D').declaration;
  assert.match(declared, /"tariff": 0\.3/);
  assert.match(declared, /"title": "batch-a"/);
  assert.match(declared, /"slot": 2/);
  for (const [input, valid] of [
    [{count: 10}, true], [{count: 20, tariff: 0.3, title: 'batch-a', slot: 2}, true],
    [{count: 9}, false], [{count: 10.5}, false], [{count: 10, tariff: 0.30000000000000004}, false],
    [{count: 10, title: 'batch-b'}, false], [{count: 10, slot: 1}, false], [{count: 10, extra: true}, false],
  ]) {
    const data = JSON.stringify(input);
    const oracle = reference(source + '\nx: #D & ' + data, ['export', '-e', 'x', '-']);
    assert.equal(oracle.status === 0, valid, data + '\n' + oracle.stderr);
    const completion = model.complete('#D', input);
    assert.equal(completion.ok, valid, data);
    const value = completion.ok ? JSON.parse(JSON.stringify(completion.value)) : input;
    if (completion.ok) assert.deepEqual(value, JSON.parse(oracle.stdout), data);
    assert.equal(compiled.check(value), valid, data);
    assert.equal(compiled.validate(value).ok, valid, data);
    assert.equal(projected(value), valid, data);
  }
});

test('decimal arithmetic matches CUE rounding, evaluation order, and quotient spelling', () => {
  const operands = ['0', '0.000', '1', '-3', '0.01', '-0.01', '1000.5', '1e34', '1.00e-35',
    '9.9999999999999999999999999999999995', '-9.9999999999999999999999999999999995',
    '1.2222222222222222222222222222222225', '33333333333333333333333333333333335'];
  const expressions = operands.flatMap(left => operands.flatMap(right =>
    ['+', '-', '*', '/'].filter(op => op !== '/' || Number(right) !== 0)
      .map(op => left + ' ' + op + ' ' + right)));
  expressions.push('(1 / 3) * 3', '1 + 1e-40', '1 / 6', 'quo(1234567890123456789012345678901234567890, 1)');
  const preamble = 'import "encoding/json"\n';
  const source = preamble + 'x: json.Marshal([' + expressions.join(',') + '])';
  const official = reference(source, ['export', '-e', 'x', '-']);
  assert.equal(official.status, 0, official.stderr);
  const expected = JSON.parse(official.stdout).slice(1, -1).split(',');
  for (const [index, expression] of expressions.entries()) {
    const program = load(preamble + 'x: json.Marshal(' + expression + ')');
    assert.equal(program.evaluate('x').value, expected[index], expression);
  }

  const quotient = load('x: 1 / 3');
  assert.equal(quotient.exportJson('x'), '0.3333333333333333333333333333333333');
  assert.equal(quotient.evaluate('x').error.code, 'unsupported');

  const schema = '#D: {n!: int, valid: n / 3 > 0.3333333333333333333333333333333332}';
  const program = load(schema);
  const validator = program.compile('#D');
  for (const n of [-1, 0, 1, 2]) {
    const oracle = reference(schema + '\nx: #D & {n: ' + n + '}', ['export', '-e', 'x', '-']);
    assert.equal(oracle.status, 0, oracle.stderr);
    const output = JSON.parse(oracle.stdout);
    const completion = program.complete('#D', {n});
    assert.equal(completion.value?.valid, output.valid);
    assert.equal(validator.check(output), true);
    assert.equal(validator.check({...output, valid: !output.valid}), false);
  }

  assert.throws(() => load('x: 1e-1024 / 3'), error => error.diagnostic?.code === 'limit');
});

test('arithmetic that requires unsupported late data fails explicitly', () => {
  for (const source of [
    'config: {count!: int, amount: count * 2}\nx: config & {count: 4}',
    'div: 4\nx: div(3, 2) | 9',
  ]) {
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(oracle.status, 0, source + '\n' + oracle.stderr);
    assert.throws(() => load(source), (error) => error.diagnostic?.code === 'unsupported', source);
  }
});

test('string interpolation agrees with official CUE on scalar spelling and literal boundaries', () => {
  const cases = [
    String.raw`who: "CUE"
x: "Hello, \(who)! \(true) \(false) \(0x2a) \(1.0K)"`,
    String.raw`x: ["\(1.00)", "\(-1.0e3)", "\(.001_0)", "\(0.00)", "\(-0.00)", "\(0e7)", "\(0e-7)", "\(0e-2001)", "\(.00000010)"]`,
    String.raw`x: ["\(0e100000)", "\(0e100001)", "\(0.0e-100000)", "\(0e-2147483648)", "\(0.0e-100000 / 1)"]`,
    String.raw`x: #"literal \(2), expanded \#(2)"#
y: ##"literal \#(3), expanded \##(3)"##
z: "nested \("a\(3)b")"`,
    String.raw`x: """
    before \(
1 + // an embedded comment
2) after
    \("first\nsecond")
    end
    """
y: "newlines \(1 +
2)"
z: #"\#("last")"#`,
    String.raw`n: 1.00
x: "\(n)"
y: "\(10 + 2 * 3) \(mod(-5, 3))"
z: "\((*"selected" | string))"`,
    String.raw`n: 1.200 + 1.00
x: ["\(n)", "\(10 / 2)", "\(100 / 1)", "\(1e4 + 1e4)", "\(0.0 * -1)", "\(0.00 / 3)", "\(1.0 - 1.0)"]`,
    String.raw`x: "\(null)" | "fallback"
y: "\([1])" | "fallback"
z: "\(1 & 2)" | "fallback"`,
    String.raw`n: 7
x: {"key-\(n)": true}
y: x["key-\(n)"]
regex: "ab" & =~"^a\("b")$"`,
    'x: "a\r\\(1)\rb"\ny: #"a\r\\#(1)\rb"#\nz: "a\r\\(1)\rb\\n"',
    String.raw`x: "\("\u0000")\(1)"
y: "\(1)\(2)"
z: "\\(3)"`,
  ];
  for (const source of cases) {
    const official = reference(source);
    assert.equal(official.status, 0, source + '\n' + official.stderr);
    assert.deepEqual(JSON.parse(load(source).exportJson()), JSON.parse(official.stdout), source);
  }
});

test('interpolated labels and values flow through completion, validation and generated types', () => {
  const schema = String.raw`#Config: { "mode-\(1)"!: "enabled-\(true)", name: *"node-\(2)" | string }`;
  const program = load(schema);
  const input = { 'mode-1': 'enabled-true' };
  const expected = reference(schema + '\nx: #Config & {"mode-1": "enabled-true"}', ['export', '-e', 'x', '-']);
  assert.equal(expected.status, 0, expected.stderr);
  const completed = program.complete('#Config', input);
  assert.equal(completed.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), JSON.parse(expected.stdout));
  assert.equal(program.compile('#Config').check(completed.value), true);
  assert.equal(program.compile('#Config').check({ ...completed.value, 'mode-1': 'enabled-false' }), false);
  assert.match(program.types('#Config').declaration, /"mode-1": "enabled-true"/);
});

test('interpolation rejects invalid syntax, unresolved operands, and unsupported positions explicitly', () => {
  const cases = [
    [String.raw`x: "\(1`, 'syntax'],
    [String.raw`x: "\(1,)"`, 'syntax'],
    [String.raw`x: "\(null)\(missing)" | "fallback"`, 'reference'],
    [String.raw`x: "\(1 | 2)"`, 'unsupported'],
    [String.raw`x: "\(1.00 | 1.0)"`, 'unsupported'],
    [String.raw`x: "\((1.00 & 1.0) + 1)"`, 'unsupported'],
    [String.raw`x: {["key-\(1)"]: int, "key-1": 1}`, 'unsupported'],
    [String.raw`x: ({"key-1": true})."key-\(1)"`, 'unsupported'],
  ];
  for (const [source, code] of cases) {
    const result = reference(source);
    if (code !== 'unsupported') assert.notEqual(result.status, 0, source);
    assert.throws(() => load(source).exportJson(), (error) => error instanceof CueError && error.diagnostic.code === code, source);
  }
});

test('interpolation retains embedded source spans and bounds recursion and output', () => {
  const embedded = String.raw`x: "🚀 \(1 +
  missing)"`;
  assert.throws(() => load(embedded), (error) => {
    assert.equal(error.diagnostic.code, 'reference');
    const span = error.diagnostic.sources[0];
    assert.equal(span.start, embedded.indexOf('missing'));
    assert.deepEqual([span.line, span.column], [2, 3]);
    return true;
  });

  let nested = '1';
  for (let index = 0; index < 100; index++) nested = '"\\(' + nested + ')"';
  assert.throws(() => load('x: ' + nested), (error) => error.diagnostic.code === 'limit');

  const long = 'a'.repeat(400_000);
  assert.throws(() => load('n: "' + long + '"\n' + String.raw`x: "\(n)\(n)\(n)"`),
    (error) => error.diagnostic.code === 'limit' && /interpolation exceeds the string limit/.test(error.message));
});

test('concrete comparisons agree with official CUE on precedence, numeric kinds, and UTF-8 order', () => {
  const cases = [
    'n: *3 | int\nx: n == 3.0\ny: 2 + 3 * 4 >= 14 == true\nz: true & 1 + 2 == 3',
    'x: [1 < 2, 2 <= 2, 3 > 2.99, 0.0 == 0, 1 != "1", null == null, false != null]',
    'x: ["\uE000" < "😀", "😀" > "\uFFFF", "é" != "e\u0301", "ß" < "é", "ab" >= "a", "abc" <= "abc"]',
    String.raw`p: "^a+b$"
x: ["aaab" =~ p, "aaaa" !~ p, "a" =~ "^\("a")$", "a{001}" =~ "^a{001}$"]`,
    'x: 1\ny: x < 2\nz: "comparison-\\(x == 1)"',
    'x: [1 == _|_, (2 & 3) == _|_, _|_ == _|_, _|_ != false]',
  ];
  for (const source of cases) {
    const official = reference(source);
    assert.equal(official.status, 0, source + '\n' + official.stderr);
    assert.deepEqual(JSON.parse(load(source).exportJson()), JSON.parse(official.stdout), source);
  }
});

test('composite equality agrees with CUE on field presence, defaults, and numeric kinds', () => {
  const cases = [
    '#Left: {b: [1, ...int], a: *"yes" | string, optional?: bool}\nx: #Left == {a: "yes", b: [1]}',
    'left: {"__proto__": "plain", b: true}\nx: left == {b: true, "__proto__": "plain"}',
    'x: [{a: 1} == {a: 1.0}, [1] != [1.0], [1, 2] != [1], {a: 1} != {b: 1}, [] != {}, null != {}]',
    'x: [{a?: _|_} == {}, {[string]: int} == {}, [1, ...int] == [1, ...string]]',
    'x: {a!: 1, a: 1} == {a: 1}',
  ];
  for (const source of cases) {
    const official = reference(source);
    assert.equal(official.status, 0, source + '\n' + official.stderr);
    assert.deepEqual(JSON.parse(load(source).exportJson()), JSON.parse(official.stdout), source);
  }
});

test('concrete comparison results constrain compiled validators and completed default fields', () => {
  const schema = '#Output: {ready!: (1 + 2 == 3), pass: *("rill" =~ "^rill$") | bool}';
  const program = load(schema);
  const input = { ready: true };
  const official = reference(schema + '\nx: #Output & {ready: true}', ['export', '-e', 'x', '-']);
  assert.equal(official.status, 0, official.stderr);
  const result = program.complete('#Output', input);
  assert.equal(result.ok, true);
  assert.deepEqual({ ...result.value }, JSON.parse(official.stdout));
  const validate = program.compile('#Output');
  assert.equal(validate.check(result.value), true);
  assert.equal(validate.check({ ...result.value, ready: false }), false);
  assert.match(program.types('#Output').declaration, /"ready": true/);
  assert.equal(program.jsonSchema('#Output').properties.ready.const, true);
});

test('comparisons distinguish definite conflicts from operands that require later data', () => {
  for (const source of [
    'x: 1 < "a"',
    'x: 1 < 2 < 3',
    'x: 1 =~ "a"',
    'x: [1 & 2] == [1]',
    'x: (1 & 2) == (3 & 4)',
  ]) {
    assert.notEqual(reference(source).status, 0, source);
    const result = load(source).evaluate();
    assert.equal(result.ok, false, source);
    assert.equal(result.error.code, 'conflict', source);
    const fallback = source.replace('x: ', 'x: (') + ') | true';
    const official = reference(fallback);
    assert.equal(official.status, 0, official.stderr);
    assert.deepEqual(JSON.parse(load(fallback).exportJson()), JSON.parse(official.stdout), fallback);
  }

  for (const source of [
    'x: int == 1',
    'x: {} == {required!: bool}',
    'x: null == [int]',
    'x: (1 | 2) == 1',
    'x: int == _|_',
  ]) {
    assert.notEqual(reference(source).status, 0, source);
    assert.throws(() => load(source), (error) => error instanceof CueError && error.diagnostic.code === 'unsupported', source);
  }

  const late = '#State: {ready: bool, label: ready == true}\nx: #State & {ready: true}';
  assert.equal(reference(late).status, 0);
  assert.deepEqual(JSON.parse(load(late).exportJson()), JSON.parse(reference(late).stdout));
  assert.throws(() => load('x: "abc" =~ "(?P<word>abc)"'), (error) => error.diagnostic.code === 'unsupported');
});

test('logical operators agree with official CUE on precedence, defaults and type behavior', () => {
  const cases = [
    'x: [!false, !!true, true && false, false || true, true || false && false, (true || false) && false]',
    'x: [!false == true, 1 + 2 == 3 && 4 > 2, true & false || true, true | false || true]',
    'ready: *true | bool\nx: ready && !false\ny: !(*false | bool)',
    String.raw`x: ["ok" =~ "^ok$" && 1 < 2, "value=\(true || false)"]`,
    'x: [true || 1, false && "unused", true || [1, ...int], false && {optional?: int}]',
    'x: [false && "unused" && true, true || 1 || false, false || false || true]',
    'x: [(!(1)) | 2, (!(int)) | 2, (!(int | string)) | 2, (!(1 & 2)) | 2]',
  ];
  for (const source of cases) {
    const official = reference(source);
    assert.equal(official.status, 0, source + '\n' + official.stderr);
    assert.deepEqual(JSON.parse(load(source).exportJson()), JSON.parse(official.stdout), source);
  }
});

test('logical operators require the right operand to resolve in the pinned CUE evaluator', () => {
  for (const expression of ['true || (1 / 0)', 'false && (1 & 2)', 'true || _|_', 'false || 1', '1 && false']) {
    const source = 'x: ' + expression;
    assert.notEqual(reference(source).status, 0, source);
    const result = load(source).evaluate();
    assert.equal(result.ok, false, source);
    assert.equal(result.error.code, 'conflict', source);

    const fallback = `x: (${expression}) | 123`;
    const official = reference(fallback);
    assert.equal(official.status, 0, official.stderr);
    assert.deepEqual(JSON.parse(load(fallback).exportJson()), JSON.parse(official.stdout), fallback);
  }

  for (const source of [
    'x: (true || int) | false',
    'x: false && [int]',
    'x: true || {required!: bool}',
    'x: true || (1 | 2)',
    'x: !bool',
    'x: !(true | false)',
  ]) {
    assert.notEqual(reference(source).status, 0, source);
    assert.throws(() => load(source), (error) => error instanceof CueError && error.diagnostic.code === 'unsupported', source);
  }

  const unknown = 'x: true || missing';
  assert.notEqual(reference(unknown).status, 0);
  assert.throws(() => load(unknown), (error) => error.diagnostic.code === 'reference');
  const late = '#D: {flag: bool, result: !flag}\nx: #D & {flag: false}';
  assert.equal(reference(late).status, 0);
  assert.deepEqual(JSON.parse(load(late).exportJson()), JSON.parse(reference(late).stdout));
});

test('logical constraints flow through completion, compiled validation and generated types', () => {
  const schema = '#Toggle: {enabled!: (2 < 3 && !false), ready: *(false || true) | bool}';
  const program = load(schema);
  const official = reference(schema + '\nx: #Toggle & {enabled: true}', ['export', '-e', 'x', '-']);
  assert.equal(official.status, 0, official.stderr);
  const result = program.complete('#Toggle', { enabled: true });
  assert.equal(result.ok, true);
  assert.deepEqual({ ...result.value }, JSON.parse(official.stdout));
  assert.equal(program.compile('#Toggle').check(result.value), true);
  assert.equal(program.compile('#Toggle').check({ enabled: false, ready: true }), false);
  assert.match(program.types('#Toggle').declaration, /"enabled": true/);
  assert.equal(program.jsonSchema('#Toggle').properties.enabled.const, true);
});

test('identical scalar branches lose inherited preference inside an enclosing disjunction', () => {
  for (const expression of [
    '(*false | bool) & (false && true)',
    '(*false | bool) & false',
    '(*false | false)',
    '(*1 | int) & 1',
    '(*1.0 | 1.00)',
    '(*"stable" | string) & "stable"',
  ]) {
    const source = `x: (${expression}) | 999`;
    const official = reference(source);
    assert.notEqual(official.status, 0, source);
    assert.match(official.stderr, /incomplete value/);
    const model = load(source);
    const result = model.evaluate();
    assert.equal(result.ok, false, source);
    assert.equal(result.error.code, 'incomplete', source);
    assert.equal(model.compile('x').check(999), true, source);

    const marked = `x: *(${expression}) | 999`;
    const markedOfficial = reference(marked);
    assert.equal(markedOfficial.status, 0, markedOfficial.stderr);
    assert.deepEqual(JSON.parse(load(marked).exportJson()), JSON.parse(markedOfficial.stdout), marked);
  }
});

test('parentheses cannot move a preference mark into disjunction position', () => {
  for (const source of ['x: (*false) | true', 'x: ((*(!true))) | true', 'x: *(*false) | 999']) {
    const official = reference(source);
    assert.notEqual(official.status, 0, source);
    assert.match(official.stderr, /preference mark not allowed/);
    assert.throws(() => load(source), (error) => error instanceof CueError && error.diagnostic.code === 'syntax', source);
  }

  const source = 'x: [*(!true) | true, (*false | bool) | 999, ((*false | bool) & bool) | 999, (*1 | 1.0) | 999]';
  const official = reference(source);
  assert.equal(official.status, 0, official.stderr);
  assert.deepEqual(JSON.parse(load(source).exportJson()), JSON.parse(official.stdout));
});

test('equivalent composite alternatives lose inherited preference without ignoring shape constraints', () => {
  for (const expression of [
    '*{a: false && true} | {a: false}',
    '*[false && true] | [false]',
    '*{a: false, b?: int} | {a: false, b?: int}',
    '*[false, ...bool] | [false, ...bool]',
    '*{b: [1, 2], a: {n: 1.0}} | {a: {n: 1.00}, b: [1, 2]}',
    '*close({x: false}) | close({x: false})',
    '*{a: *false | bool} | {a: *false | bool}',
  ]) {
    const source = `x: (${expression}) | 999`;
    const official = reference(source);
    assert.notEqual(official.status, 0, source);
    assert.match(official.stderr, /incomplete value/);
    const result = load(source).evaluate();
    assert.equal(result.ok, false, source);
    assert.equal(result.error.code, 'incomplete', source);
  }

  for (const expression of [
    '*{a: false, b?: int} | {a: false, b?: string}',
    '*[false] | [false, ...bool]',
    '*close({a: false}) | {a: false}',
    '*{a: 1.0} | {a: 1}',
    '*{a: *false | bool} | {a: false}',
    '*{a: *false | bool} | {a: *true | bool}',
  ]) {
    const source = `x: (${expression}) | 999`;
    const official = reference(source);
    assert.equal(official.status, 0, source + '\n' + official.stderr);
    assert.deepEqual(JSON.parse(load(source).exportJson()), JSON.parse(official.stdout), source);
  }
});

test('crossed structural defaults preserve the first equivalent product through later schema layers', () => {
  const cases = [
    ['*1|2','*2|1','(#A | *#B) & ({f:<=3} | {f:9})',[{}, {f:2}, {f:3}]],
    ['*1|2','*2|1','({f:<=3} | {f:9}) & (#A | *#B)',[{}, {f:1}, {f:3}]],
    ['*(*3|1)|*2|4','*(*3|1)|2|*4','((#A | *#B) & {f:>=1}) & ({f:<=3} | {f:9})',[{}, {f:1}, {f:4}]],
    ['*(*3|1)|*2|4','*(*3|1)|2|*4','((#B | *#A) & {f:>=1}) & ({f:<=3} | {f:9})',[{}, {f:2}, {f:4}]],
    ['*1|2','*2|1','((#A | *#B) & (*{f:<=3} | {f:2})) | {f:99}',[{}, {f:2}, {f:4}, {f:99}]],
  ];
  for (const [a,b,body,inputs] of cases) {
    const schema = '#A:{f:'+a+'}\n#B:{f:'+b+'}\n#Rule:'+body;
    const program = load(schema);
    const compiled = program.compile('#Rule');
    for (const input of inputs) {
      const document = JSON.stringify(input);
      const source = schema+'\nout:#Rule & '+document;
      const official = reference(source,['export','-e','out','-']);
      const valid = official.status === 0;
      const authored = load(source).evaluate('out');
      const completed = program.complete('#Rule',input);
      assert.equal(authored.ok,valid,source);
      assert.equal(completed.ok,valid,source);
      if (valid) {
        const output = JSON.parse(official.stdout);
        assert.deepEqual(JSON.parse(JSON.stringify(authored.value)),output,source);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)),output,source);
        assert.equal(compiled.check(output),true,source);
        assert.equal(compiled.validate(output).ok,true,source);
      } else if (Object.hasOwn(input,'f')) {
        assert.equal(compiled.check(input),false,source);
        assert.equal(compiled.validate(input).ok,false,source);
      }
    }
  }

  const schema = '#A:{f:*1|2}\n#B:{f:*2|1}\n#Rule:((#A | *#B) & (*{f:<=3} | {f:2})) | {f:99}';
  for (const [constraint, expected] of [['{f:int}',{f:1}], ['{f:>=2}',undefined]]) {
    for (const terms of [['#Rule',constraint], [constraint,'#Rule']]) {
      const source = schema+'\nout:'+terms.join(' & ');
      const official = reference(source,['export','-e','out','-']);
      const result = load(source).evaluate('out');
      assert.equal(result.ok,official.status === 0,source);
      if (expected === undefined) {
        assert.equal(result.error.code,'incomplete',source);
      } else {
        assert.deepEqual(JSON.parse(JSON.stringify(result.value)),expected,source);
        assert.deepEqual(JSON.parse(official.stdout),expected,source);
      }
    }
  }

  const different = '#A:{f:*1|2|4}\n#B:{f:*2|3|5}\n#Rule:(#A | *#B) & ({f:<=3} | {f:9})';
  const program = load(different);
  const validator = program.compile('#Rule');
  for (const [input, expected] of [[{}, {f:1}], [{f:2},{f:2}], [{f:3},undefined]]) {
    const authored = different+'\nout:#Rule & '+JSON.stringify(input);
    const oracle = reference(authored,['export','-e','out','-']);
    const result = load(authored).evaluate('out');
    const completed = program.complete('#Rule',input);
    assert.equal(oracle.status === 0,expected !== undefined,authored);
    assert.equal(result.ok,expected !== undefined,authored);
    assert.equal(completed.ok,expected !== undefined,authored);
    if (expected === undefined) {
      assert.equal(validator.check(input),false,authored);
      assert.equal(validator.validate(input).ok,false,authored);
    } else {
      assert.deepEqual(JSON.parse(oracle.stdout),expected,authored);
      assert.deepEqual(JSON.parse(JSON.stringify(result.value)),expected,authored);
      assert.deepEqual(JSON.parse(JSON.stringify(completed.value)),expected,authored);
      assert.equal(validator.check(expected),true,authored);
      assert.equal(validator.validate(expected).ok,true,authored);
    }
  }

  const nested = '#A:{cfg:{f:*1|2}}\n#B:{cfg:{f:*2|1}}\n#Rule:((#A|*#B)&(*{cfg:{f:<=3}}|{cfg:{f:2}})) | {cfg:{f:99}}';
  const named = load(nested);
  for (const input of [{},{cfg:{f:2}},{cfg:{f:2,extra:1}},{cfg:{f:99}}]) {
    const source = nested+'\nout:#Rule & '+JSON.stringify(input);
    const official = reference(source,['export','-e','out','-']);
    const result = named.complete('#Rule',input);
    assert.equal(result.ok,official.status === 0,source);
    if (result.ok) assert.deepEqual(JSON.parse(JSON.stringify(result.value)),JSON.parse(official.stdout),source);
  }

  const unproved = '#A:{f:*2|int}\n#B:{f:*1|int}\n#Rule:(#A | *#B) & ({f:>=1} | *{f:<=2})';
  const oracle = reference(unproved+'\nout:#Rule',['export','-e','out','-']);
  assert.equal(oracle.status,0,oracle.stderr);
  assert.deepEqual(JSON.parse(oracle.stdout),{f:2});
  const unknown = load(unproved);
  assert.equal(unknown.complete('#Rule',{}).error.code,'unsupported');
  assert.equal(unknown.complete('#Rule',{f:2}).ok,true);
  assert.equal(unknown.compile('#Rule').check({f:2}),true);
});

test('equivalent declared shapes with distinct extensions reject uncertain nested defaults', () => {
  for (const expression of [
    '*[false, ...bool] | [false, ...int]',
    '*{[string]: bool} | {[string]: int}',
    '*{[string]: bool, a: true} | {a: true}',
    '*[false][:] | [false]',
    '*[false][:] | [false][:]',
    '*{a: *false | bool} | {a: bool | *false}',
    '*{a: *false | true} | {a: false | true}',
    '*{a: (*false | bool) & false} | {a: false}',
  ]) {
    const source = `x: (${expression}) | 999`;
    const official = reference(source);
    assert.notEqual(official.status, 0, source);
    assert.match(official.stderr, /incomplete value/);
    assert.throws(() => load(source), (error) => error instanceof CueError && error.diagnostic.code === 'unsupported', source);

    const outerDefault = `x: (${expression}) | *999`;
    const marked = reference(outerDefault);
    assert.equal(marked.status, 0, marked.stderr);
    assert.deepEqual(JSON.parse(load(outerDefault).exportJson()), JSON.parse(marked.stdout), outerDefault);
  }
});

test('list comprehensions agree with CUE on order, scopes, guards and lazy bindings', () => {
  const cases = [
    'x: [0, if true {1}, if false {1 / 0}, if true { !!true }, 2]',
    'x: [for index, value in [4,5,6] let n = value*2 if n > 8 {index+n}]',
    'x: [for v in [1,2] let unused = 1 / 0 let v = v+1 for v in [v, v+2] {v}]',
    'x: [for v in [1,2] for w in [3,4] if v != w {v*10+w}]',
    'x: [for _, v in [1,2] { [for w in [v,v+10] {w}] }]',
    'x: [for _, _ in [1,2] {true}, if true let _ = 7 {false}]',
    'x: [for i, i in [4,5] {i}]',
    'x: [for v in [1,...int], if v > 0, {v}, 2, ...int]',
    'x: [for v in [int, string, 1 & 2] {true}]',
    'x: [for v in [ [1],[2] ] {v[0]}]',
    'x: [for v in [{a:1},{a:2}] {v.a}]',
    'x: {values: [1,2], out: [for v in values {v+1}]}',
    '#D: {values: [3,4], out: [for v in values {v-1}]}\nx: #D',
    'x: [for v in [1,2] {a: v, b: a+10, index: [v][0]}]',
    'x: [for v in [1,2] { "v": v, "k\u0065y": v*2 }]',
    'x: [for v in [1,2] {v, >=1}, if true {}]',
    'x: [for v in xs\n if v > 1\n {v}]\nxs: [1,2,3]\ny: x[1]',
    String.raw`#D: {b: 2, a: 1, extra?: int}
x: [for k, v in #D {"\(k):\(v)"}]`,
    String.raw`x: [for k, v in {narrow?: int, "zed": 1, narrow: 2} {"\(k):\(v)"}]`,
    String.raw`x: [for v in ["b","a"] { ("key-\(v)"): v }]`,
  ];
  for (const source of cases) {
    const official = reference(source);
    assert.equal(official.status, 0, source + '\n' + official.stderr);
    assert.deepEqual(JSON.parse(load(source).exportJson()), JSON.parse(official.stdout), source);
  }

  for (const source of [
    'x: [for v in [1,2] {v}][1]',
    'x: [for v in (0 | *[3,4]) {v}]',
    'x: [for v in {a!:int} {v}] | [2]',
    'x: [if _|_ {1}] | [2]',
    'x: [for v in null {3}] | [4]',
  ]) {
    const official = reference(source);
    assert.equal(official.status, 0, source + '\n' + official.stderr);
    assert.deepEqual(JSON.parse(load(source).exportJson()), JSON.parse(official.stdout), source);
  }
});

test('comprehensions check names in skipped clauses and reject deferred or unsupported iteration', () => {
  for (const source of [
    'x: [if false {missing}]',
    'x: [for v in [] {a: missing}]',
    'x: [if false for a in missing {a}]',
    'x: [if true let unused = missing {1}]',
    'x: [if false let n = n {1}]',
    'x: [for v in 1 {v}, if false {missing}] | [2]',
    'x: [if false {#Missing}]',
  ]) {
    const official = reference(source);
    assert.notEqual(official.status, 0, source);
    assert.match(official.stderr, /not found/);
    assert.throws(() => load(source), (error) => error instanceof CueError && error.diagnostic.code === 'reference', source);
  }

  for (const source of [
    'x: [for v\n in [1] {v}]',
    'x: [for v in\n [1] {v}]',
    'x: [for v in [1] let n\n = v {n}]',
    'x: [for\n v in [1] {v}]',
    'x: [if\n true {1}]',
    'x: [for v in [1] let\n n = v {n}]',
  ]) {
    assert.notEqual(reference(source).status, 0, source);
    assert.throws(() => load(source), (error) => error instanceof CueError && error.diagnostic.code === 'syntax', source);
  }

  for (const source of [
    'x: [for v in ([1] | [2]) {v}]',
    'x: [for k, v in ({b:2} & {a:1}) {k}]',
    'key: "b"\nx: [for k, v in {(key):2, a:1} {k}]',
    'x: [if false {1} else {2}]',
    'x: [if false {a: 1, 2}]',
    'x: [for v in [1] {let q = v, q}]',
  ]) {
    assert.throws(() => load(source), (error) => error instanceof CueError && error.diagnostic.code === 'unsupported', source);
  }
});

test('supplied list and map comprehensions agree with official CUE across entry points', () => {
  const cases = [
    [
      '{out:[for i,n in items let v = n*2 if n > 0 {{index:i,value:v}}],items!: [...int]}',
      [
        [{items:[1,-2,3]}, true],
        [{items:[]}, true],
        [{items:[2],out:[{index:0,value:4}]}, true],
        [{items:[2],out:[{index:0}]}, true, false],
        [{items:[2],out:[{index:0,value:3}]}, false],
        [{items:[2],out:[{index:0,value:4,extra:true}]}, false],
        [{}, false],
      ],
    ],
    [
      String.raw`{out:{for name,service in services if service.port > 0 {"\(name)": {port:service.port,protocol:*"https"|string}}},services!: {[string]:{port!:int}}}`,
      [
        [{services:{west:{port:0},east:{port:443}}}, true],
        [{services:{}}, true],
        [{services:{east:{port:443}},out:{east:{protocol:'http'}}}, true, false],
        [{services:{east:{port:443}},out:{east:{port:443,protocol:'http'}}}, true],
        [{services:{east:{port:443}},out:{other:{port:443}}}, false],
        [{services:{east:{port:443}},out:{}}, true, false],
        [{services:{east:{}}}, false],
      ],
    ],
    [
      '{first: out[0], out:[for n in items {n+1}],items!: [...int]}',
      [[{items:[2,4]}, true], [{items:[]}, false], [{items:[2],out:[3],first:5}, false]],
    ],
    [
      '{base!:int,items!:[...{v!:int,d:v+base}],out:[for n in items {n.d}],if base > 3 {active:true}}',
      [[{base:4,items:[{v:2}]}, true], [{base:3,items:[{v:2}]}, true], [{base:4,items:[{v:2}],active:false}, false]],
    ],
    [
      '{items!:[...{v!:int,d:v+base}],base!:int,out:[for n in items {n.d}]}',
      [[{base:4,items:[{v:2}]}, true], [{base:4,items:[{v:2,d:6}],out:[7]}, false]],
    ],
    [
      String.raw`{base!:int,items!:{[string]:{v:base*2}},out:{for key,item in items {"\(key)":item.v}}}`,
      [[{base:3,items:{west:{}}}, true], [{base:3,items:{west:{v:6}},out:{west:7}}, false]],
    ],
    [
      '{items!:[...{#A:*1|int,v!:int}],out:[for n in items {n.#A}]}',
      [[{items:[{v:2}]}, true], [{items:[{v:2}],out:[3]}, true], [{items:[{}]}, false]],
    ],
    [
      '{items: [...int], out:[for n in items {n}]}',
      [[{}, true], [{items:[2,3]}, true]],
    ],
  ];
  for (const [body, inputs] of cases) {
    const schema = '#Rule:' + body;
    const program = load(schema);
    const validator = program.compile('#Rule');
    for (const [input, valid, compiledInput] of inputs) {
      const document = JSON.stringify(input);
      for (const layers of [['#Rule', document], [document, '#Rule']]) {
        const source = schema + '\nx:' + layers.join(' & ');
        const official = reference(source, ['export','-e','x','-']);
        assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
        const authored = load(source).evaluate('x');
        const completed = program.complete('#Rule', input);
        assert.equal(authored.ok, valid, source);
        assert.equal(completed.ok, valid, source);
        if (valid) {
          const expected = JSON.parse(official.stdout);
          assert.deepEqual(JSON.parse(JSON.stringify(authored.value)), expected, source);
          assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, source);
          assert.equal(validator.check(expected), true, source);
          assert.equal(validator.validate(expected).ok, true, source);
        }
        if (!valid || compiledInput === false) {
          assert.equal(validator.check(input), false, source);
          assert.equal(validator.validate(input).ok, false, source);
        }
      }
    }
  }
});

test('ordered conditional fields agree with official CUE on narrowing and closure', () => {
  const cases = [
    [
      '{if port > 1024 {tls: *true|bool}, port!:int}',
      [[{port:80}, true], [{port:1024}, true], [{port:2048}, true], [{port:2048,tls:false}, true],
       [{port:80,tls:true}, false], [{}, false], [{port:'2048'}, false]],
    ],
    [
      String.raw`{port!:int, if port > 1024 {name:"\(port)"}}`,
      [[{port:80}, true], [{port:2048}, true], [{port:2048,name:'wrong'}, false]],
    ],
    [
      '{port:*80|int, if port > 1024 {tls: true}}',
      [[{}, true], [{port:80}, true], [{port:2048}, true], [{port:2048,tls:false}, false]],
    ],
    [
      '{port!:int, tls:true, if port > 1024 {tls: false}}',
      [[{port:80}, true], [{port:2048}, false]],
    ],
    [
      '{amount!: number, if amount >= 1.25 {flag:true}}',
      [[{amount:1.24}, true], [{amount:1.25}, true], [{amount:2}, true]],
    ],
    [
      '{key!: string, if key < "m" {flag:true}}',
      [[{key:'alpha'}, true], [{key:'m'}, true], [{key:'omega'}, true]],
    ],
  ];
  for (const [body, inputs] of cases) {
    const schema = '#Rule:' + body;
    const program = load(schema);
    const validator = program.compile('#Rule');
    for (const [input, valid] of inputs) {
      const document = JSON.stringify(input);
      for (const layers of [['#Rule', document], [document, '#Rule']]) {
        const source = schema + '\nx:' + layers.join(' & ');
        const official = reference(source, ['export','-e','x','-']);
        assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
        const authored = load(source).evaluate('x');
        const completed = program.complete('#Rule', input);
        assert.equal(authored.ok, valid, source);
        assert.equal(completed.ok, valid, source);
        const output = valid ? JSON.parse(official.stdout) : input;
        if (valid) {
          assert.deepEqual(JSON.parse(JSON.stringify(authored.value)), output, source);
          assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), output, source);
        }

        assert.equal(validator.check(output), valid, source);
        assert.equal(validator.validate(output).ok, valid, source);
      }
    }
  }

  const fixed = 'x:{port:int & 2048, if port > 1024 {tls:true}}';
  const official = reference(fixed, ['export','-e','x','-']);
  assert.equal(official.status, 0, official.stderr);
  assert.deepEqual(JSON.parse(load(fixed).exportJson('x')), JSON.parse(official.stdout));

  for (const constraint of ['port: <1024', 'port: >1024']) {
    const source = 'x: {port:int, if port > 1024 {tls:true}} & {' + constraint + '}';
    assert.notEqual(reference(source).status, 0);
    assert.equal(load(source).evaluate('x').error.code, 'incomplete');
  }
});

test('joint ordered conditional fields apply the same branches as official CUE after unification', () => {
  const cases = [
    [
      'low!:int, high!:int, enabled!:bool, if high > low && enabled {mirror:low+1, cfg:{secure:*true|bool}}',
      [
        [{low:1,high:2,enabled:true}, true],
        [{low:1,high:2,enabled:true,mirror:2,cfg:{secure:false}}, true],
        [{low:1,high:2,enabled:true,mirror:3}, false],
        [{low:1,high:2,enabled:true,cfg:{extra:true}}, false],
        [{low:1,high:2,enabled:false}, true],
        [{low:2,high:2,enabled:true}, true],
        [{low:2,high:2,enabled:true,mirror:3}, false],
        [{low:1,enabled:false}, false],
      ],
    ],
    [
      'low:*1|int, high:*2|int, enabled:*false|bool, if low <= high {ok:true}, if !(low >= high || !enabled) {more:low}',
      [[{}, true], [{enabled:true}, true], [{high:1,enabled:true}, true], [{low:3,enabled:true}, true],
       [{low:0,high:3,enabled:true,more:0}, true], [{low:0,high:3,enabled:true,more:1}, false]],
    ],
    [
      'low!:number, high!:number, if low >= -1.25 && high < 2.5 {ok:true}',
      [[{low:-1.25,high:2.49}, true], [{low:-1,high:2.5}, true], [{low:-1.3,high:2.48}, true],
       [{low:-1,high:2.5,ok:true}, false], [{low:-1,high:"2.49"}, false]],
    ],
    [
      'a!:string, b!:string, if a < b || b < "m" {ok:true}',
      [[{a:"é",b:"😀"}, true], [{a:"é",b:"é"}, true], [{a:"😀",b:"é",ok:true}, false],
       [{a:"z",b:"k",ok:true}, true], [{a:"a"}, false]],
    ],
    [
      'a:1, b!:int, if a < b {sum:a+b}',
      [[{b:2}, true], [{b:1}, true], [{b:3,sum:4}, true], [{b:3,sum:5}, false]],
    ],
    [
      'low!:int, high!:int, ok:false, if low < high {ok:true}',
      [[{low:1,high:2}, false], [{low:2,high:2}, true], [{low:3,high:2}, true]],
    ],
  ];
  for (const [body, inputs] of cases) {
    const schema = '#Rule:{'+body+'}';
    const program = load(schema);
    const validator = program.compile('#Rule');
    for (const [input, valid] of inputs) {
      const document = JSON.stringify(input);
      for (const operands of [['#Rule',document],[document,'#Rule']]) {
        const source = schema+'\nout:'+operands.join(' & ');
        const official = reference(source,['export','-e','out','-']);
        assert.equal(official.status === 0,valid,source+'\n'+official.stderr);
        const authored = load(source).evaluate('out');
        const completed = program.complete('#Rule',input);
        assert.equal(authored.ok,valid,source);
        assert.equal(completed.ok,valid,source);
        const output = valid ? JSON.parse(official.stdout) : input;
        if (valid) {
          assert.deepEqual(JSON.parse(JSON.stringify(authored.value)),output,source);
          assert.deepEqual(JSON.parse(JSON.stringify(completed.value)),output,source);
        }
        assert.equal(validator.check(output),valid,source);
        assert.equal(validator.validate(output).ok,valid,source);
        for (const field of Object.keys(output).filter(name => !Object.hasOwn(input,name))) {
          const incomplete = {...output};
          delete incomplete[field];
          assert.equal(validator.check(incomplete),false,source);
          assert.equal(validator.validate(incomplete).ok,false,source);
        }
      }
    }
  }

  const projection = load('#Rule:{low!:int,high!:int,if low < high {ok:true}}');
  const generated = projection.types('#Rule');
  assert.match(generated.declaration,/"high": number; "low": number/);
  assert.ok(generated.runtimeOnly.includes('cross-field numeric bounds'));
  assert.throws(() => projection.jsonSchema('#Rule'),error =>
    error.diagnostic?.code === 'unsupported' && /live CUE field references/.test(error.message));

  const incomplete = load('out:{low: int, high:int, if low < high {ok:true}} & {low:1}');
  assert.equal(incomplete.evaluate('out').error.code,'incomplete');
  const comparisons = Array.from({length:8},(_,i)=>'low < '+i).join(' && ');
  assert.throws(() => load('#Rule:{low:int, if '+comparisons+' {ok:true}}'),error =>
    error.diagnostic?.code === 'limit' && /conditional field alternatives/.test(error.message));
});

test('selective comprehension destinations share closure across matching patterns', () => {
  const generator = String.raw`for k,n in items if n > 0 {"\(k)":{value:n}}`;
  const declarations = '[=~"^a"]:{enabled:*true|bool}, [=~"-blue$"]:{tag!:string}';
  const types = '#Rule:{items!:{[string]:int},out:';
  const cases = [
    [
      [
        '{'+generator+'} & {'+declarations+'}',
        '{'+declarations+'} & {'+generator+'}',
        '{'+generator+', '+declarations+'}',
        '{'+declarations+', '+generator+'}',
      ],
      [
        {items:{}},
        {items:{'api-red':1,'worker-red':2}},
        {items:{'api-blue':2},out:{'api-blue':{enabled:false,tag:'public'}}},
        {items:{'api-blue':2}},
        {items:{'api-blue':2},out:{'api-blue':{tag:'public',extra:1}}},
        {items:{'api-blue':2},out:{'api-blue':{value:3,tag:'public'}}},
        {items:{'api-blue':0},out:{'api-blue':{tag:'external'}}},
        {items:{'api-red':2},out:{'worker-red':{tag:'closed'}}},
      ],
    ],
    [
      ['{[string]:{base?:"shared"}, [=~"^a"]:{named?:bool}, '+generator+'}'],
      [
        {items:{apple:2},out:{apple:{base:'shared',named:true},banana:{base:'shared'}}},
        {items:{apple:2},out:{apple:{unknown:1}}},
        {items:{apple:2},out:{banana:{named:true}}},
        {items:{},out:{apple:{base:'shared',named:true}}},
        {items:{apple:2},out:{apple:{base:'wrong'}}},
      ],
    ],
    [
      ['{[=~"^a"]:{info:{kind:"api"}}, [!~"^a"]:{info:{kind:"other"}}, '+generator+'}'],
      [{items:{apple:2,banana:3}}, {items:{apple:2},out:{apple:{info:{kind:'other'}}}}, {items:{}}],
    ],
  ];
  for (const [destinations,inputs] of cases) for (const destination of destinations) {
    const schema = types+destination+'}';
    const program = load(schema);
    const validator = program.compile('#Rule');
    for (const input of inputs) {
      const document = JSON.stringify(input);
      const source = schema+'\nx:#Rule & '+document;
      const official = reference(source,['export','-e','x','-']);
      const valid = official.status === 0;
      const authored = load(source).evaluate('x');
      const completed = program.complete('#Rule',input);
      assert.equal(authored.ok,valid,source);
      assert.equal(completed.ok,valid,source);
      const output = valid ? JSON.parse(official.stdout) : input;
      if (valid) {
        assert.deepEqual(JSON.parse(JSON.stringify(authored.value)),output,source);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)),output,source);
      }
      assert.equal(validator.check(output),valid,source);
      assert.equal(validator.validate(output).ok,valid,source);

      const final = 'import "encoding/json"\n'+schema+'\nx:json.Validate('+JSON.stringify(document)+',#Rule)';
      const checked = reference(final,['export','-e','x','-']);
      assert.equal(load(final).evaluate('x').ok,checked.status === 0,final);
    }
  }

  const staticGenerator = String.raw`for k,n in {apple:5} {"\(k)":{other:n}}`;
  const selectiveBinding = String.raw`[k = =~"^a"]:{key:k}, [j = =~"e$"]:{suffix:"label-\(j)"}`;
  for (const declarations of [
    [staticGenerator,generator,selectiveBinding,'if true {fallback:{value:0}}'],
    [selectiveBinding,generator,staticGenerator],
  ]) {
    const schema = types+'{'+declarations.join(',')+'}}';
    const program = load(schema);
    const validator = program.compile('#Rule');
    for (const input of [{items:{apple:2}},{items:{},out:{apple:{key:'other'}}},{items:{banana:5}}]) {
      const source = schema+'\nx:#Rule & '+JSON.stringify(input);
      const official = reference(source,['export','-e','x','-']);
      const completed = program.complete('#Rule',input);
      assert.equal(completed.ok,official.status === 0,source);
      const output = completed.ok ? JSON.parse(official.stdout) : input;
      if (completed.ok) assert.deepEqual(JSON.parse(JSON.stringify(completed.value)),output,source);
      assert.equal(validator.check(output),completed.ok,source);
      assert.equal(validator.validate(output).ok,completed.ok,source);
    }
  }

  const tooMany = Array.from({length:8},(_,i) => '[=~"^a.*'+i+'"]:{extra?:int}').join(',');
  const bounded = load(types+'{'+generator+','+tooMany+'}}');
  assert.equal(bounded.complete('#Rule',{items:{apple:1}}).error.code,'limit');

  const explicit = types+String.raw`{for k,n in items if n > 0 {"\(k)":close({v:n})}} & {[=~"^a"]:{tag!:string}}`+'}';
  const data = {items:{apple:2},out:{apple:{v:2,tag:'public'}}};
  const final = 'import "encoding/json"\n'+explicit+'\nx:json.Validate('+JSON.stringify(JSON.stringify(data))+',#Rule)';
  assert.equal(reference(final,['export','-e','x','-']).status,0,final);
  assert.throws(() => load(final),error => error.diagnostic?.code === 'unsupported',final);
});

test('colocated generators share explicit closure before meeting separate constraints', () => {
  const loop = (source,body) => String.raw`for k,n in ${source} {"\(k)":${body}}`;
  const left = loop('items','close({v:n})');
  const right = loop('more','{m:n}');
  const pattern = '[=~"^a"]:{tag:"api"}';
  const records = [
    {items:{apple:2},more:{apple:3}},
    {items:{apple:2},more:{banana:3}},
    {items:{apple:2},more:{apple:3},out:{apple:{extra:1}}},
    {items:{apple:2},more:{apple:3},out:{apple:{m:8}}},
  ];
  const cases = [
    ['{'+left+','+right+'}',records],
    ['{'+right+','+left+'}',records],
    ['{'+left+','+pattern+'}',records],
    ['{'+left+'} & {'+right+'}',records],
    ['{'+left+','+right+'} & {apple:{separate:1}}',records],
    ['{'+left+', apple:close({m:3})}',records],
    ['{'+left+', [=~"^a"]:close({m:3})}',records],
    ['{'+loop('items','{p:close({v:n})}')+','+loop('more','{p:{m:n}}')+'}',records],
    ['{'+loop('items','close({v:n,...})')+','+loop('more','close({m:n})')+'}',records],
    ['{'+loop('more','close({m:n})')+','+loop('items','close({v:n,...})')+'}',records],
  ];
  for (const [destination,inputs] of cases) {
    const schema = '#Rule:{items!:{[string]:int},more!:{[string]:int},out:'+destination+'}';
    compareComprehensionClosure(schema, inputs.map(input => {
      const referenceResult = reference(schema+'\nx:#Rule & '+JSON.stringify(input),['export','-e','x','-']);
      return [input,referenceResult.status === 0];
    }));
  }

  const direct = 'items:{apple:2}\nmore:{apple:3}\nout:{'+left+','+right+'}';
  const official = reference(direct,['export','-e','out','-']);
  assert.equal(official.status,0,official.stderr);
  assert.deepEqual(JSON.parse(load(direct).exportJson('out')),JSON.parse(official.stdout));
});

test('grouped map closure checks all Final sources and supports empty optional-only output', () => {
  const loop = (source,body) => String.raw`for k,n in ${source} {"\(k)":${body}}`;
  const notIterable = '#Rule:{a?:{[string]:int},b!:int,out:{'+loop('a','{v:n}')+','+loop('b','{v:n}')+'}}';
  const invalid = 'import "encoding/json"\n'+notIterable+'\nx:json.Validate('+JSON.stringify(JSON.stringify({b:1}))+',#Rule)';
  assert.notEqual(reference(invalid,['export','-e','x','-']).status,0);
  assert.equal(load(invalid).evaluate('x').ok,false);

  for (const [declarations,listsAllowed] of [['a?:int',false],['a?:int,...',true]]) {
    const schema = '#Rule:{items!:{[string]:int},out:{'+loop('items','{v:n}')+','+declarations+'}}';
    const program = load(schema);
    const validator = program.compile('#Rule');
    for (const [out,valid] of [[42,true],[null,true],[[],true],[[1],listsAllowed]]) {
      const input = {items:{},out};
      const json = JSON.stringify(input);
      const source = schema+'\nx:#Rule & '+json;
      const final = 'import "encoding/json"\n'+schema+'\nx:json.Validate('+JSON.stringify(json)+',#Rule)';
      assert.equal(reference(source,['export','-e','x','-']).status === 0,valid,source);
      assert.equal(reference(final,['export','-e','x','-']).status === 0,valid,final);
      assert.equal(load(source).evaluate('x').ok,valid,source);
      assert.equal(load(final).evaluate('x').ok,valid,final);
      assert.equal(program.complete('#Rule',input).ok,valid,source);
      assert.equal(validator.check(input),valid,source);
      assert.equal(validator.validate(input).ok,valid,source);
    }
  }
});

test('deferred comprehensions share inherited closure with authored destination fields', () => {
  const cases = [
    [
      'items!:[...int]', '[for n in items {{v:n}}]', '[...{tag!:string, options:{strict:*true|bool}}]',
      [
        [{items:[1],out:[{tag:'one'}]}, true],
        [{items:[1],out:[{tag:'one',v:1,options:{strict:false}}]}, true],
        [{items:[1],out:[{tag:'one',v:1,options:{strict:true,extra:1}}]}, false],
        [{items:[1],out:[{tag:'one',extra:true}]}, false],
        [{items:[1]}, false],
        [{items:[]}, true],
      ],
    ],
    [
      'items!:[...int]', '[for n in items {{p:{v:n,...}}}]', '[{p:{tag:"one"}}]',
      [
        [{items:[1],out:[{p:{extra:true}}]}, true],
        [{items:[1,2]}, false],
        [{items:[]}, false],
      ],
    ],
    [
      'items!:[...int]', '[for n in items {close({v:n})}]', '[...{tag!:string}]',
      [[{items:[1],out:[{tag:'one'}]}, false], [{items:[]}, true]],
    ],
    [
      'items!:[...int]', '[for n in items {{v:n}}]', '[...close({tag!:string})]',
      [[{items:[1],out:[{tag:'one'}]}, false], [{items:[]}, true]],
    ],
    [
      'items!:{[string]:int}', String.raw`{for k,n in items if n > 0 {"\(k)":{v:n}}}`, '{[string]:{tag?:string}}',
      [
        [{items:{a:1}}, true],
        [{items:{a:1},out:{a:{tag:'one'}}}, true],
        [{items:{a:1},out:{b:{tag:'two'}}}, true],
        [{items:{a:1},out:{b:{v:2}}}, false],
        [{items:{a:1},out:{a:{unexpected:1}}}, false],
        [{items:{a:0},out:{a:{tag:'zero'}}}, true],
      ],
    ],
    [
      'items!:{[string]:int}', String.raw`{for k,n in items {"\(k)":{v:n}}}`, '{a:{tag!:string}}',
      [
        [{items:{a:1},out:{a:{tag:'one'}}}, true],
        [{items:{a:1},out:{a:{tag:'one'},b:{tag:'two'}}}, false],
        [{items:{a:1}}, false],
      ],
    ],
  ];
  for (const [source, generated, destination, inputs] of cases) {
    for (const parts of [[generated,destination],[destination,generated]]) {
      const schema = '#Rule:{' + source + ', out:' + parts.join(' & ') + '}';
      compareComprehensionClosure(schema, inputs);
    }

    // Duplicate receiver declarations exercise the same lexical field grouping.
    const schema = '#Rule:{' + source + ', out:' + generated + ', out:' + destination + '}';
    compareComprehensionClosure(schema, inputs);
  }
});

test('multiple deferred comprehensions close their unified output once', () => {
  const list = [
    '[for n in left {{a:n}}]', '[for n in right {{b:n+1}}]', '[...{tag:*"ok"|string}]',
  ];
  for (const order of [[0,1,2],[0,2,1],[1,0,2],[1,2,0],[2,0,1],[2,1,0]]) {
    const schema = '#Rule:{left!:[...int],right!:[...int],out:' + order.map((index) => list[index]).join(' & ') + '}';
    compareComprehensionClosure(schema, [
      [{left:[1,2],right:[3,4]}, true],
      [{left:[1],right:[3],out:[{a:1,b:4,tag:'ok'}]}, true],
      [{left:[1],right:[3],out:[{a:1,b:3}]}, false],
      [{left:[1],right:[3],out:[{extra:true}]}, false],
      [{left:[1,2],right:[3]}, false],
      [{left:[],right:[]}, true],
    ]);
    const validator = load(schema).compile('#Rule');
    assert.equal(validator.check({left:[1],right:[3],out:[{a:1,b:4}]}), false);
  }

  const map = [
    String.raw`{for k,n in left {"\(k)":{a:n}}}`,
    String.raw`{for k,n in right if n > 0 {"\(k)":{b:n+1}}}`,
  ];
  for (const order of [map,map.toReversed()]) {
    const schema = '#Rule:{left!:{[string]:int},right!:{[string]:int},out:' + order.join(' & ') + '}';
    compareComprehensionClosure(schema, [
      [{left:{both:1,one:2},right:{both:3,two:4,skip:0}}, true],
      [{left:{both:1},right:{both:3},out:{both:{a:1,b:4}}}, true],
      [{left:{both:1},right:{both:3},out:{both:{a:1,b:4,extra:true}}}, false],
      [{left:{both:1},right:{both:3},out:{new:{b:1}}}, false],
      [{left:{},right:{}}, true],
    ]);
  }
});

function compareComprehensionClosure(schema, inputs) {
  const program = load([{file:'closure.cue',text:schema}]);
  const validator = program.compile('#Rule');
  for (const [input, valid] of inputs) {
    const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
    const oracle = reference(source, ['export','-e','x','-']);
    assert.equal(oracle.status === 0, valid, source + '\n' + oracle.stderr);
    const authored = load(source).evaluate('x');
    const completed = program.complete('#Rule', input);
    assert.equal(authored.ok, valid, source);
    assert.equal(completed.ok, valid, source);
    const candidate = valid ? JSON.parse(oracle.stdout) : input;
    if (valid) {
      assert.deepEqual(JSON.parse(JSON.stringify(authored.value)), candidate, source);
      assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), candidate, source);
    }
    assert.equal(validator.check(candidate), valid, source);
    const checked = validator.validate(candidate);
    assert.equal(checked.ok, valid, source);
    if (!valid) {
      assert.ok(checked.error.sources.some(({file}) => file === 'closure.cue'), source);
    }
  }
}

test('comprehension layers in separate files retain both sources and one closure', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cuerill-comprehension-layers-'));
  try {
    const base = {
      file:join(directory, 'base.cue'),
      text:'package shapes\n#Rule:{items!:[...int],out:[for n in items {{value:n}}]}',
    };
    const added = {
      file:join(directory, 'added.cue'),
      text:'package shapes\n#Rule:{out:[...{tag:*"ok"|string}]}\nx:#Rule & {items:[1,2]}',
    };
    for (const {file,text} of [base,added]) writeFileSync(file, text);
    for (const files of [[base,added],[added,base]]) {
      const official = reference('', ['export','-e','x',...files.map(({file}) => file)]);
      assert.equal(official.status, 0, official.stderr);
      const expected = JSON.parse(official.stdout);
      const program = load(files);
      assert.deepEqual(JSON.parse(program.exportJson('x')), expected);
      assert.deepEqual(JSON.parse(JSON.stringify(program.complete('#Rule', {items:[1,2]}).value)), expected);
      const validator = program.compile('#Rule');
      assert.equal(validator.check(expected), true);
      const invalid = {items:[1,2],out:[{value:1,tag:'ok'},{value:2,tag:'ok',extra:true}]};
      const checked = validator.validate(invalid);
      assert.equal(checked.ok, false);
      assert.equal(validator.check(invalid), false);
      assert.deepEqual(checked.error.path, ['out']);
      for (const {file} of files) assert.ok(checked.error.sources.some((span) => span.file === file));
    }
  } finally {
    rmSync(directory, {recursive:true, force:true});
  }
});

test('compiled selectors can read fields from a jointly closed comprehension', () => {
  const schema = '#Rule:{items!:[...int],out:[for n in items {{v:n}}] & [...{tag:*"ok"|string}], first:out[0].tag, firstNumber:out[0].v}';
  compareComprehensionClosure(schema, [
    [{items:[1]}, true],
    [{items:[1],out:[{tag:'one'}]}, true],
    [{items:[1],out:[{tag:'two'}],first:'one'}, false],
    [{items:[1],firstNumber:2}, false],
    [{items:[]}, false],
  ]);
  const model = load(schema);
  assert.match(model.types('#Rule').declaration, /"tag": [^;]*string/);
  assert.ok(model.types('#Rule').runtimeOnly.includes('comprehension expansion'));
});

test('selective comprehension validation reports the destination and its source', () => {
  const schema = String.raw`#Rule:{items!:{[string]:int},out:{for k,n in items {"\(k)":{v:n}}} & {[=~"^a"]:{z?:int}}}`;
  const input = {items:{a:1},out:{a:{v:1,z:'invalid'}}};
  const official = reference(schema+'\nx:#Rule & '+JSON.stringify(input),['export','-e','x','-']);
  assert.notEqual(official.status,0);
  const program = load([{file:'routes.cue',text:schema}]);
  const validator = program.compile('#Rule');
  const result = validator.validate(input);
  assert.equal(validator.check(input),false);
  assert.equal(result.ok,false);
  assert.deepEqual(result.error.path,['out','a','z']);
  assert.ok(result.error.sources.some(({file})=>file === 'routes.cue'));
});

test('deferred comprehension work is bounded and skipped bodies still resolve names', () => {
  const unknown = '#Rule:{items!:[...int], out:[for n in items if false {missing}]}';
  assert.notEqual(reference(unknown + '\nx:#Rule & {items:[]}').status, 0);
  assert.throws(() => load(unknown), (error) => error.diagnostic?.code === 'reference');

  const model = load([{file:'generated.cue',text:'#Rule:{items!:[...int],out:[for n in items {n*2}]}'}]);
  const validator = model.compile('#Rule');
  const items = Array(45_000).fill(1);
  const input = {items, out:Array(items.length).fill(2)};
  const completion = model.complete('#Rule', {items});
  const validation = validator.validate(input);
  assert.equal(completion.error.code, 'limit');
  assert.equal(validation.error.code, 'limit');
  assert.deepEqual(validation.error.path, ['out']);
  assert.equal(validation.error.sources[0].file, 'generated.cue');
  assert.equal(validator.check(input), false);
  assert.throws(() => model.jsonSchema('#Rule'), (error) => error.diagnostic?.code === 'unsupported');
  assert.ok(model.types('#Rule').runtimeOnly.includes('comprehension expansion'));

  const joined = load('#Rule:{items!:[...int],out:[for n in items {{a:n}}] & [for n in items {{b:n}}]}');
  const compiled = joined.compile('#Rule');
  const completed = joined.complete('#Rule', {items});
  assert.equal(completed.error.code, 'limit');
  const output = {items, out:items.map((value) => ({a:value,b:value}))};
  assert.equal(compiled.validate(output).error.code, 'limit');
  assert.equal(compiled.check(output), false);
});

test('JSON Final resolves deferred list and map comprehensions with their destination shape', () => {
  const cases = [
    ['items!:[...int],out:[for n in items if n>0 {n+1}]', [
      [{},false,false], [{items:[]},true,true], [{items:[1,-1]},true,true],
      [{items:[1,-1],out:[2]},true,true], [{items:[1,-1],out:[0,2]},false,false],
      [{items:[1],out:false},false,false],
    ]],
    ['items:[...int],out:[for n in items {n+1}]', [
      [{},true,true], [{out:[]},true,true], [{out:[1]},false,false], [{out:false},false,false],
    ]],
    ['items:_,out:[for n in items {n+1}]', [
      [{},true,true], [{out:[1]},true,true], [{out:false},false,false], [{items:1},false,false],
    ]],
    ['items:int,out:[for n in items {n+1}]', [[{},false,false], [{items:1},false,false]]],
    ['items:[int,2],out:[for n in items {n}]', [
      [{},true,true], [{out:[1,2]},true,true], [{out:[1,3]},false,false], [{out:[2]},false,false],
    ]],
    ['items!:[...int],out:[for n in items {{value:n+1}}] & [...{tag!:string}]', [
      [{items:[1]},false,false], [{items:[1],out:[{tag:'one'}]},true,true],
      [{items:[1],out:[{value:2}]},false,false], [{items:[]},true,true],
    ]],
    ['left!:[...int],right!:[...int],out:[for n in left {{a:n}}] & [for n in right {{b:n}}] & [...{tag?:string}]', [
      [{left:[1],right:[2]},true,true], [{left:[1],right:[2],out:[{a:1,b:2}]},true,true],
      [{left:[1],right:[2],out:[{a:1,b:2,extra:1}]},false,true], [{left:[],right:[2]},false,false],
    ]],
    [String.raw`items!:{[string]:int},out:{for k,n in items if n>0 {"\(k)":{id:n}}} & {[string]:{tag!:string}}`, [
      [{items:{a:1}},false,false], [{items:{a:1},out:{a:{tag:'x'}}},true,true],
      [{items:{a:1},out:{a:{id:1}}},false,false], [{items:{a:0},out:{}},true,true],
      [{items:{a:1},out:{b:{tag:'z'}}},false,false],
    ]],
    [String.raw`items:{[string]:int},out:{for k,n in items {"\(k)":n+1}}`, [
      [{},true,true], [{out:false},true,true], [{out:[]},true,true], [{out:[1]},false,true],
      [{items:{a:1},out:false},false,false], [{items:{b:1},out:{b:2}},true,true], [{items:{b:1},out:{b:3}},false,false],
    ]],
    [String.raw`items?:{[string]:int},out:{for k,n in items {"\(k)":n}}`, [
      [{},true,true], [{out:false},true,true], [{items:{a:1},out:false},false,false],
    ]],
    ['items!:[...int],out?:[for n in items {n+1}]', [
      [{},false,false], [{items:[1]},true,true], [{items:[1],out:[2]},true,true], [{items:[1],out:[1]},false,false],
    ]],
    ['items!:[...int],out!:[for n in items {n+1}]', [
      [{items:[1]},false,false], [{items:[1],out:[2]},true,true], [{items:[1],out:[1]},false,false],
    ]],
  ];
  for (const [rule, inputs] of cases) {
    for (const [input, named, inline] of inputs) compareFinalComprehension(rule, JSON.stringify(input), named, inline);
  }

  compareFinalComprehension(
    'items!:[...int],out:[for n in items {n+1}]',
    '{"items":[9007199254740993],"out":[9007199254740994]}',
    true, true,
  );
  compareFinalComprehension(
    'items!:[...int],out:[for n in items {n+1}]',
    '{"items":[9007199254740993],"out":[9007199254740992]}',
    false, false,
  );
});

test('JSON Final preserves named-schema preflight for generated selectors', () => {
  for (const source of ['items:[...int]','items:*[]|[...int]','items!:[...int]']) {
    const eager = !source.includes('!');
    const rule = source + ',out:[for n in items {n+1}],first:out[0]';
    compareFinalComprehension(rule, '{}', false, false);
    compareFinalComprehension(rule, '{"items":[]}', false, false);
    compareFinalComprehension(rule, '{"items":[1],"first":2}', !eager, true);
    compareFinalComprehension(rule, '{"items":[1],"first":1}', false, false);
  }

  const map = String.raw`items:{[string]:int},out:{for k,n in items {"\(k)":n+1}},first:out.a`;
  compareFinalComprehension(map, '{}', false, true);
  compareFinalComprehension(map, '{"items":{"a":1},"first":2}', false, true);
  compareFinalComprehension(map, '{"items":{"b":1}}', false, true);
});

test('JSON Final keeps resolved scalar contributions when another comprehension is pending', () => {
  const generators = ['[for n in a {n}]', '[for n in b {n}]'];
  for (const parts of [generators,generators.toReversed()]) {
    for (const a of ['a?:[...int]', 'a:_']) {
      const fields = a + ',b:[...int],out:' + parts.join(' & ');
      compareFinalComprehension(fields, '{"b":[1]}', true, true);
      compareFinalComprehension(fields, '{"b":[1],"out":[1]}', true, true);
      compareFinalComprehension(fields, '{"b":[1],"out":[2]}', false, false);
      compareFinalComprehension(fields, '{"b":[1],"out":[]}', false, false);
      compareFinalComprehension(fields, '{"b":[1],"out":[1,2]}', false, false);
      compareFinalComprehension(fields + ',first:out[0]', '{"b":[1],"first":1}', true, true);
      compareFinalComprehension(fields + ',first:out[0]', '{"b":[1],"first":2}', false, false);
      compareFinalComprehension(fields + ',first:out[0]', '{"b":[],"first":1}', false, false);
    }
  }
});

test('JSON Final reports unresolved generated closure and self-shadowing explicitly', () => {
  for (const [fields, json] of [
    ['items:_,out:[for n in items {n}]', '{"out":[{"v":1}]}'],
    [String.raw`items:_,out:{for k,n in items {"\(k)":n}}`, '{"out":{"a":{"v":1}}}'],
    ['items:_,out:[for n in items {n}] & [...{v?:int}]', '{"out":[{"z":1}]}'],
  ]) {
    const schema = '{' + fields + '}';
    const prefix = 'import "encoding/json"\n';
    const call = 'x:json.Validate(' + JSON.stringify(json) + ',';
    const named = prefix + '#Rule:' + schema + '\n' + call + '#Rule)';
    assert.notEqual(reference(named, ['export','-e','x','-']).status, 0);
    assert.throws(() => load(named), error => error.diagnostic?.code === 'unsupported');
    const inline = prefix + call + schema + ')';
    assert.equal(reference(inline, ['export','-e','x','-']).status, 0);
    assert.equal(load(inline).evaluate('x').ok, true);
  }

  const shadowed = 'import "encoding/json"\n#Rule:{items!:[...{n:int}],out:[for v in items {{v:v.n+1}}]}\n' +
    'x:json.Validate(' + JSON.stringify('{"items":[{"n":1}]}') + ',#Rule)';
  assert.equal(reference(shadowed, ['export','-e','x','-']).status, 0);
  assert.throws(() => load(shadowed), error => error.diagnostic?.code === 'unsupported');
});

test('JSON Final bounds comprehension expansion and reports unsupported replay explicitly', () => {
  const exact = 'import "encoding/json"\nx:json.Validate(';
  const unresolved = exact + '"{}",{items:[int,2],out:[for n in items if n > 0 {n+1}]})';
  assert.equal(reference(unresolved, ['export','-e','x','-']).status, 0);
  assert.throws(() => load(unresolved), error => error.diagnostic?.code === 'unsupported');

  const data = JSON.stringify({items:Array(45_000).fill(1)});
  const huge = exact + JSON.stringify(data) + ',{items!:[...int],out:[for n in items {n+1}]})';
  assert.throws(() => load(huge), error => error.diagnostic?.code === 'limit');
});

function compareFinalComprehension(fields, json, namedValid, inlineValid) {
  const schema = '{' + fields + '}';
  for (const [named, valid] of [[true,namedValid],[false,inlineValid]]) {
    const source = 'import "encoding/json"\n' + (named ? '#Rule:' + schema + '\n' : '') +
      'x:json.Validate(' + JSON.stringify(json) + ',' + (named ? '#Rule' : schema) + ')';
    const oracle = reference(source, ['export','-e','x','-']);
    assert.equal(oracle.status === 0, valid, source + '\n' + oracle.stderr);
    assert.equal(load(source).evaluate('x').ok, valid, source);
  }
}

test('generated list constraints agree with CUE through completion, validation and projection', () => {
  const schema = '#D: {values!: [for v in [1,2] {v}, ...int], mode: *"ready" | string}';
  const program = load(schema);
  const validator = program.compile('#D');
  for (const values of [[1, 2], [1, 2, 3], [1], [1, 3], [1, 2, 'x']]) {
    const input = { values, mode: 'ready' };
    const official = reference(schema + '\nx: #D & ' + JSON.stringify(input), ['export', '-e', 'x', '-']);
    assert.equal(validator.check(input), official.status === 0, JSON.stringify(input));
    const actual = program.complete('#D', { values });
    assert.equal(actual.ok, official.status === 0, JSON.stringify(input));
    if (actual.ok) assert.deepEqual({ ...actual.value }, JSON.parse(official.stdout));
  }

  assert.match(program.types('#D').declaration, /\[1, 2, \.\.\.\(number\)\[\]\]/);
  assert.deepEqual(program.jsonSchema('#D').properties.values.prefixItems.map((item) => item.const), [1, 2]);
});


test('generated comprehensions preserve lexical bindings across many iterations', () => {
  const cases = Array.from({ length: 24 }, (_, offset) => {
    const values = JSON.stringify([offset - 2, offset, offset + 1, offset + 4]);
    return `[for i, v in ${values} let n = v + i if mod(n, 2) == 0 { [for n in [n, n + 1] {"i": i, "n": n}] }]`;
  });
  // Quoted labels keep the yielded fields from shadowing loop bindings.
  const source = 'x: [' + cases.join(',') + ']';
  const official = reference(source);
  assert.equal(official.status, 0, official.stderr);
  assert.deepEqual(JSON.parse(load(source).exportJson()), JSON.parse(official.stdout));
});

test('struct comprehensions agree with CUE on generated fields and lexical scope', () => {
  const cases = [
    'x: {if true {a: 1}, b: 2, if false {c: 1/0}}',
    'x: {a: int, b: a, if true {a: 1}}',
    'x: {a: int, if true {a: int, b: a}, a: 1}',
    'x: {if true {a: int, b: a}, if true {a: 1}}',
    'x: {if true {a!: int}, if true {a: 1}}',
    'x: {for n in [1,1] {a: n}, a: int}',
    'x: {for n in [1,2] {a: n}} | {backup: true}',
    'x: {if true {{a: 1} & {a: int}}}',
    'x: {if null {a: 1}} | {backup: true}',
    'if false {bad: 1/0}\nif true {x: 1}',
    'if true {x:1}, x: int',
    '#D: {if true {a:1}}, x: #D.a',
    's: {if true {a:1}}, x: s.a',
    'x: [if true {if true {v: 1}}]',
    String.raw`values: [1,2,3]
x: {if true {for i, v in values let n = i+v if n>1 {("p\(n)"): {"n": n + v}}}}`,
    String.raw`x: {[=~"^p"]: int, for v in [1,2] {("p\(v)"): v}, note: "ignored by the pattern"}`,
    String.raw`x: {a: *1 | int, b: "b-\(a)", if true {a: 2}}`,
    'x: {flag: true, if flag {flag: true, enabled: flag}}',
  ];
  for (const source of cases) {
    const official = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(official.status, 0, source + '\n' + official.stderr);
    assert.deepEqual(JSON.parse(load(source).exportJson('x')), JSON.parse(official.stdout), source);
  }
});

test('standalone let bindings follow CUE lexical and comprehension scope', () => {
  const cases = [
    'let base = limit + 1\nlet limit = 79\nx: base',
    'let n =\n  7\nx: n',
    'let n = // continue on the next line\n  7\nx: n',
    'let n = 1\nx: {let n = n+1, value: n}',
    'let settings = {port: 80}\nx: {let n = settings.port, value: n}',
    'let name = "alias"\n"name": "field"\nx: name',
    'x: [for n in [1,2] {let next = n+1, value: next}]',
    'x: [for n in [1] let next=n+1 {next: 4, value: next}]',
    'x: {if false {let skip = 1/0, value: skip}}',
    'let list = [1,2,3]\nx: [for n in list {n+2}]',
    'x: {let list = [1,2], count: len(list)}',
    'import "strings"\nlet joined = strings.Join(["a","b"], "-")\nx: joined',
    String.raw`x: "\({let n = 2, output: n}.output)"`,
    String.raw`let authored = 1.20
let copy = authored
x: "\(copy)"`,
    String.raw`let literal = [1.20]
x: "\(literal[0])"`,
  ];
  for (const source of cases) {
    const official = reference(source);
    assert.equal(official.status, 0, source + '\n' + official.stderr);
    assert.deepEqual(JSON.parse(load(source).exportJson()), JSON.parse(official.stdout), source);
  }
});

test('standalone let bindings stay private to their CUE file', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cuerill-let-files-'));
  try {
    const files = [
      { file: join(directory, 'first.cue'), text: 'package cfg\nlet k = 1\na: k\nshared: 8' },
      { file: join(directory, 'second.cue'), text: 'package cfg\nlet k = shared + 1\nb: k' },
    ];
    const args = ['export', ...files.map((entry) => entry.file)];
    for (const { file, text } of files) writeFileSync(file, text);

    const official = reference(undefined, args);
    assert.equal(official.status, 0, official.stderr);
    assert.deepEqual(JSON.parse(load(files).exportJson()), JSON.parse(official.stdout));
    assert.deepEqual(JSON.parse(load([...files].reverse()).exportJson()), JSON.parse(official.stdout));

    files[1].text = 'package cfg\nb: k';
    writeFileSync(files[1].file, files[1].text);
    assert.match(reference(undefined, args).stderr, /reference "k" not found/);
    assert.throws(() => load(files), (error) => error instanceof CueError && error.diagnostic.code === 'reference');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('standalone lets supply reusable constraints to completion and generated contracts', () => {
  const schema = `
let ceiling = 100
let validPort = int & >0 & <=ceiling
#Service: {port!: validPort, let preset = "local", mode: *preset | string}
`;
  const program = load(schema);
  const { check } = program.compile('#Service');
  for (const input of [{port: 1}, {port: 100, mode: 'custom'}, {port: 101}, {port: 0}]) {
    const label = JSON.stringify(input);
    const official = reference(schema + '\nx: #Service & ' + label, ['export', '-e', 'x', '-']);
    const result = program.complete('#Service', input);
    assert.equal(result.ok, official.status === 0, label + '\n' + official.stderr);
    assert.equal(check({ mode: 'local', ...input }), result.ok, label);
    if (result.ok) assert.deepEqual({ ...result.value }, JSON.parse(official.stdout), label);
  }
  assert.match(program.types('#Service').declaration, /"port": number/);
  assert.equal(program.jsonSchema('#Service').properties.port.maximum, 100);
});

test('live let bindings reuse lexical fields and computations after unification', () => {
  const cases = [
    ['let alias = source, result: alias, let source = amount, amount!: int', {amount: 4}, {amount: 4, result: 5}],
    ['amount!: int, let scaled = amount * 2, result: scaled + 1', {amount: 4}, {amount: 4, result: 10}],
    ['amount: *4 | int, let scaled = amount * 2, result: scaled', {}, {amount: 8, result: 8}],
    ['amount!: int, let minimum = amount + 1, result!: int & >=minimum', {amount: 4, result: 5}, {amount: 4, result: 4}],
    ['amount!: int, let scaled = amount * 2, result: scaled > 4', {amount: 4}, {amount: 4, result: false}],
    ['amount!: int, let positive = amount > 0, result: !positive', {amount: -1}, {amount: -1, result: false}],
    ['items!: [...int], let source = items, result: len(source) + 1', {items: [1, 2]}, {items: [1, 2], result: 4}],
    ['items!: [...int], let count = len(items), result: count > 0', {items: []}, {items: [], result: true}],
    ['source!: {port: int}, let selected = source, result: selected.port', {source: {port: 3}}, {source: {port: 3}, result: 4}],
    ['source!: {ports: [...int]}, let selected = source.ports, result: selected[0]', {source: {ports: [7]}}, {source: {ports: [7]}, result: 8}],
    ['amount!: int, let source = amount, nested: {result: source}', {amount: 4, nested: {}}, {amount: 4, nested: {result: 5}}],
    [String.raw`amount!: int, let captured = amount, result: "value=\(captured)"`, {amount: 4}, {amount: 4, result: 'value=5'}],
    [String.raw`amount!: int, let formatted = "value=\(amount)", result: formatted`, {amount: 4}, {amount: 4, result: 'value=5'}],
  ];
  for (const [fields, input, invalid] of cases) {
    const schema = '#Config: {' + fields + '}';
    const model = load(schema);
    const compiled = model.compile('#Config');
    const wrapped = load('import "encoding/json"\n' + schema + '\n#Wrap: {doc!: json.Validate(#Config)}').compile('#Wrap');
    for (const [value, expected] of [[input, true], [invalid, false]]) {
      const data = JSON.stringify(value);
      const source = schema + '\nx: #Config & ' + data;
      const official = reference(source, ['export', '-e', 'x', '-']);
      assert.equal(official.status === 0, expected, source + '\n' + official.stderr);
      const completed = model.complete('#Config', value);
      assert.equal(completed.ok, expected, source);
      assert.equal(load(source).evaluate('x').ok, expected, source);
      const final = completed.ok ? completed.value : value;
      assert.equal(compiled.check(final), expected, source);
      assert.equal(wrapped.check({doc: JSON.stringify(final)}), expected, source);
      if (completed.ok) {
        const expectedValue = JSON.parse(official.stdout);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expectedValue, source);
        assert.deepEqual(JSON.parse(load(source).exportJson('x')), expectedValue, source);
      }
    }
  }

  const shadow = '#Config: {amount!: int, let captured = amount, nested: {amount: 7, result: captured}}';
  const official = reference(shadow + '\nx: #Config & {amount: 4}', ['export', '-e', 'x', '-']);
  assert.equal(official.status, 0, official.stderr);
  assert.equal(JSON.parse(official.stdout).nested.result, 4);
  assert.throws(() => load(shadow), (error) => error instanceof CueError && error.diagnostic.code === 'unsupported');
});

test('standalone let errors agree with CUE even in inactive bodies', () => {
  for (const [source, code] of [
    ['let bad = 2\nx: 1', 'reference'],
    ['let n = 1\nlet n = 2\nx: n', 'reference'],
    ['let n = n\nx: n', 'reference'],
    ['let a = b\nlet b = a\nx: 1', 'cycle'],
    ['x: {if false {let a = b, let b = a, v: a}}', 'cycle'],
    ['x: {if false {let bad = unknown, v: bad}}', 'reference'],
    ['x: {if false {let unused = 1, v: 1}}', 'reference'],
    ['let n = 1\nx: {n: 2}\ny: n', 'reference'],
    ['n: 1\nx: {let n = 2, v: n}', 'reference'],
    ['x: [for n in [1] {let n = n+1, v: n}]', 'reference'],
    ['x: [for n in [1] let v=n+1 {let v = v+1, out: v}]', 'reference'],
    ['let n = 1\nx: [for n in [2] {v: n}]\ny: n', 'reference'],
  ]) {
    const official = reference(source);
    assert.notEqual(official.status, 0, source);
    assert.throws(() => load(source), (error) => error instanceof CueError && error.diagnostic.code === code, source);
  }
});

test('standalone let capture cannot freeze a float spelling before CUE unification', () => {
  for (const fields of [
    String.raw`value: 1.20, let proxy = value, copy: "\(proxy)"`,
    String.raw`value: 1.20, let proxy = "\(value)", copy: proxy`,
  ]) {
    const schema = '#Config: {' + fields + '}';
    const model = load(schema);
    for (const copy of ['1.2', '1.20']) {
      const data = {value: 1.2, copy};
      const official = reference(schema + '\nx: #Config & ' + JSON.stringify(data), ['export', '-e', 'x', '-']);
      assert.equal(model.complete('#Config', data).ok, official.status === 0, schema + '\n' + official.stderr);
    }
    assert.throws(() => model.compile('#Config'), (error) => error instanceof CueError &&
      error.diagnostic.code === 'unsupported' && /numeric spelling/.test(error.message), schema);
  }
  const options = [
    String.raw`value: 1.20, let proxy = {v: value}, copy: "\(proxy.v)"`,
    String.raw`value: 1.20, let proxy = [value], copy: "\(proxy[0])"`,
    String.raw`value: 1.20, let proxy = [for n in [value] {n}], copy: "\(proxy[0])"`,
  ];
  for (const fields of options) {
    const schema = '#Config: {' + fields + '}';
    const result = reference(schema + '\nx: #Config & {value: 1.2, copy: "1.20"}', ['export', '-e', 'x', '-']);
    assert.notEqual(result.status, 0, schema);
    assert.throws(() => load(schema), (error) => error instanceof CueError &&
      error.diagnostic.code === 'unsupported' && /numeric spelling/.test(error.message), schema);
  }
  const schema = String.raw`#Config: {values: [1.20], let proxy = [for n in values {n}], copy: "\(proxy[0])"}`;
  const result = reference(schema + '\nx: #Config & {values: [1.2], copy: "1.20"}', ['export', '-e', 'x', '-']);
  assert.notEqual(result.status, 0, schema);
  assert.throws(() => load(schema), (error) => error instanceof CueError &&
    error.diagnostic.code === 'unsupported' && /numeric spelling/.test(error.message), schema);
});

test('struct comprehensions preserve closed definitions and authored field patterns', () => {
  const schema = String.raw`
#Service: {
  [=~"^metric"]: int
  for value in [1,2] {
    ("metric\(value)")!: >=value
  }
  if true { mode: *"ready" | string }
}
`;
  const cases = [
    { metric1: 1, metric2: 2 },
    { metric1: 2, metric2: 3, metric3: 4 },
    { metric1: 0, metric2: 2 },
    { metric1: 1 },
    { metric1: 1, metric2: 2, spare: true },
    { metric1: 1, metric2: 2, metric3: 'bad' },
  ];
  const program = load(schema);
  const { check } = program.compile('#Service');
  for (const input of cases) {
    const official = reference(schema + '\nx: #Service & ' + JSON.stringify(input), ['export', '-e', 'x', '-']);
    const result = program.complete('#Service', input);
    assert.equal(result.ok, official.status === 0, JSON.stringify(input));
    assert.equal(check({ ...input, mode: 'ready' }), official.status === 0, JSON.stringify(input));
    if (result.ok) assert.deepEqual({ ...result.value }, JSON.parse(official.stdout), JSON.stringify(input));
  }

  assert.match(program.types('#Service').declaration, /"metric1": number/);
  const projected = program.jsonSchema('#Service');
  assert.ok(projected.required.includes('metric2'));
  assert.equal(projected.properties.metric2.minimum, 2);
});

test('required boolean guards expand conditional fields after data arrives', () => {
  const schema = `
#Service: {
  enabled!: bool
  if enabled {
    port!: int & >0
    mode: *"auto" | string
  }
  if !enabled { reason?: string }
}
`;
  const program = load(schema);
  const { check } = program.compile('#Service');
  for (const input of [
    { enabled: true, port: 80 },
    { enabled: true, port: 80, mode: 'custom' },
    { enabled: true, port: 0 },
    { enabled: true },
    { enabled: false },
    { enabled: false, reason: 'paused' },
    { enabled: false, port: 80 },
    { enabled: false, reason: 1 },
    { enabled: 'true', port: 80 },
    { port: 80 },
  ]) {
    const data = JSON.stringify(input);
    const source = schema + '\nresult: #Service & ' + data;
    const official = reference(source, ['export', '-e', 'result', '-']);
    const completed = program.complete('#Service', input);
    const authored = load(source).evaluate('result');
    assert.equal(completed.ok, official.status === 0, data + '\n' + official.stderr);
    assert.equal(authored.ok, completed.ok, data);
    if (!completed.ok) {
      assert.equal(check(input), false, data);
      continue;
    }

    const expected = JSON.parse(official.stdout);
    assert.deepEqual({ ...completed.value }, expected, data);
    assert.deepEqual(JSON.parse(load(source).exportJson('result')), expected, data);
    assert.equal(check(expected), true, data);
    assert.equal(check(input), !Object.hasOwn(expected, 'mode') || Object.hasOwn(input, 'mode'), data);
  }

  const declarations = program.types('#Service').declaration;
  assert.match(declarations, /"enabled": false; "reason"\?: string/);
  assert.match(declarations, /"enabled": true; .*"port": number/);
  const projected = program.jsonSchema('#Service');
  assert.deepEqual(projected.anyOf.map((branch) => branch.required), [
    ['enabled'],
    ['enabled', 'mode', 'port'],
  ]);
  assert.deepEqual(projected.anyOf.map((branch) => branch.properties.enabled.const), [false, true]);
});

test('conditional fields follow open and nested struct semantics against CUE', () => {
  for (const source of [
    'x: {enabled!: bool, if enabled {port!: int}} & {enabled: false, port: "allowed"}',
    'x: {enabled!: bool, if enabled {port!: int}} & {enabled: true, port: 80}',
    'x: {enabled!: bool, if enabled {port: _|_}} & {enabled: false}',
    'x: {enabled!: bool, if enabled {port: _|_}} & {enabled: true}',
    'x: {enabled!: bool, port?: int, if enabled {port!: >0}} & {enabled: true, port: 80}',
    '#Item: {enabled!: bool, if enabled {port!: int}}\nx: [...#Item] & [{enabled:true,port:80},{enabled:false}]',
  ]) {
    const official = reference(source, ['export', '-e', 'x', '-']);
    const program = load(source);
    assert.equal(program.evaluate('x').ok, official.status === 0, source + '\n' + official.stderr);
    if (official.status === 0) {
      assert.deepEqual(JSON.parse(program.exportJson('x')), JSON.parse(official.stdout), source);
    }
  }
});

test('conditional fields reject live guards outside the finite discriminator subset', () => {
  for (const schema of [
    '#D: {enabled?: bool, if enabled {port!: int}}',
    '#D: {kind: string, if kind == "tcp" {port!: int}}',
    '#D: {kind: *"tcp" | string, if kind == "tcp" {port!: int}}',
    '#D: {enabled!: bool, if enabled {enabled: true}}',
  ]) {
    assert.throws(() => load(schema), (error) => error instanceof CueError && error.diagnostic.code === 'unsupported', schema);
  }
  assert.throws(
    () => load('#D: {enabled!: bool, if enabled {port: missing}}'),
    (error) => error instanceof CueError && error.diagnostic.code === 'reference',
  );
});

test('conditional fields cannot infer a guard from an authored incomplete bool', () => {
  const schema = '#D: {enabled!: bool, if enabled {port!: int}}\n';
  for (const guard of ['bool', 'true | false']) {
    const source = schema + 'config: #D & {enabled: ' + guard + ', port: 80}';
    const official = reference(source, ['export', '-e', 'config', '-']);
    assert.notEqual(official.status, 0, source);
    assert.equal(load(source).evaluate('config').ok, false, source);
  }
  const source = schema + 'config: #D & {enabled: *false | bool}';
  const official = reference(source, ['export', '-e', 'config', '-']);
  assert.equal(official.status, 0, official.stderr);
  assert.deepEqual(JSON.parse(load(source).exportJson('config')), JSON.parse(official.stdout));
});

test('defaulted conditional discriminators choose fields during completion and export', async () => {
  const schema = `
#Endpoint: {
  kind: *"tcp" | "unix"
  if kind == "tcp" { port!: int, host: *"localhost" | string }
  if kind == "unix" { path!: string }
}
`;
  const program = load(schema);
  const { check } = program.compile('#Endpoint');
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const checkJson = new Ajv2020({ strict: false, ownProperties: true }).compile(program.jsonSchema('#Endpoint'));
  for (const input of [
    { port: 80 },
    { kind: 'tcp', port: 80 },
    { kind: 'unix', path: '/tmp/service' },
    { kind: 'unix', port: 80 },
    { path: '/tmp/service' },
    { port: '80' },
    {},
  ]) {
    const data = JSON.stringify(input);
    const source = schema + '\nx: #Endpoint & ' + data;
    const official = reference(source, ['export', '-e', 'x', '-']);
    const result = program.complete('#Endpoint', input);
    assert.equal(result.ok, official.status === 0, data + '\n' + official.stderr);
    assert.equal(load(source).evaluate('x').ok, result.ok, data);
    if (result.ok) {
      const expected = JSON.parse(official.stdout);
      assert.deepEqual({ ...result.value }, expected, data);
      assert.deepEqual(JSON.parse(load(source).exportJson('x')), expected, data);
      assert.equal(check(expected), true, data);
      assert.equal(checkJson(expected), true, data);
    } else {
      assert.equal(check(input), false, data);
      assert.equal(checkJson(input), false, data);
    }
  }
  assert.equal(check({port: 80, host: 'localhost'}), false);
  assert.equal(checkJson({port: 80, host: 'localhost'}), false);
  assert.match(program.types('#Endpoint').declaration, /"kind": "tcp"; "port": number/);
});

test('defaulted conditional fields retain independent alternatives and required guards', () => {
  for (const source of [
    '#D:{enabled:*true|false, if enabled {count:10}}\nx:#D',
    '#D:{enabled!:*true|false, if enabled {count:10}}\nx:#D',
    '#D:{enabled!:*true|false, if enabled {count:10}}\nx:#D & {enabled:bool}',
    '#D:{enabled!:*true|false, if enabled {count:10}}\nx:#D & {enabled:false}',
    '#D:{mode:*"tcp"|"unix", if mode=="tcp" {port!:int}, if mode=="unix" {path!:string}}\nx:(*#D | {path:string}) & {path:"x"}',
    '#D:{mode:*"tcp"|"unix", if mode=="tcp" {port!:int}, if mode=="unix" {path!:string}}\nx:(*{nested:#D} | {nested:{path:string}}) & {nested:{path:"x"}}',
    '#D:{mode:*"tcp"|"unix", if mode=="tcp" {port!:int}, if mode=="unix" {path!:string}}\nx:(*#D | {path:string}) & {path:"x"} & {mode:"unix"}',
    '#D:{mode:*"tcp"|"unix", if mode=="tcp" {port:80}}\nx:[...#D] & [{}]',
    '#D:{mode:*"tcp"|"unix", if mode=="tcp" {port:80}}\nx:[#D.mode,#D.port,len(#D)]',
    '#D:{mode:*"tcp"|"unix", if mode=="unix" {path:"p"}}\nx:[#D.path | 9, #D["path"] | 9]',
    '#D:{mode:*"tcp"|"unix", if mode=="tcp" {port:80}}\n#R:{end:#D,configuredCount:len(#D)}\nx:#R & {end:{mode:"unix"}}',
    '#D:{mode:*"tcp"|"unix", if mode=="tcp" {port:80}}\nx:#D & {mode?:"unix"}',
    '#D:{mode:*"tcp"|*"unix"|"local", if mode=="tcp" {port:80}}\nx:#D',
    '#D:{mode:*"tcp"|*"unix"|"local", if mode=="tcp" {port:80}}\nx:*#D | {other:1}',
    '#D:{mode!:*"tcp"|"unix", if mode=="tcp" {port:80}}\nx:*{nested:#D} | {other:1}',
    '#D:{mode:*"tcp"|*"unix"|"local", if mode=="tcp" {port:80}}\nx:#D & {mode:"tcp"|"local"}',
    '#A:{mode:*"tcp"|"unix", if mode=="tcp" {port:80},...}\n#B:{mode:*"unix"|"tcp", if mode=="unix" {path:"p"},...}\nx:#A & #B',
    '#D:{k:*"a"|"b"|"c", if k=="a" {p?:int}}\nx:#D & {k:*"b"|string} & {k:*"c"|"a"} & {k:"a"}',
  ]) {
    const official = reference(source, ['export', '-e', 'x', '-']);
    const program = load(source);
    assert.equal(program.evaluate('x').ok, official.status === 0, source + '\n' + official.stderr);
    if (official.status === 0) assert.deepEqual(JSON.parse(program.exportJson('x')), JSON.parse(official.stdout), source);
  }
});

test('grouped or competing discriminator defaults need branch-local evaluation', () => {
  for (const [source, exports] of [
    ['#D:{k:(*"a"|"b")|*"c", if k=="a" {p:1}}\nx:#D & {k:*"b"|"a"}', false],
    ['#D:{k:*"a"|"b", if k=="a" {p:1}}\nx:#D & {k:(*"b"|"a")|*"c"}', false],
    ['#D:{k:*"a"|"b"|"c", if k=="a" {p?:int}}\nx:#D & {k:*"b"|string} & {k:*"c"|"a"}', false],
    ['#D:{k:*"a"|"b"|"c", if k=="a" {p?:int}}\nx:#D & {k:*"b"|string} & {k:"a"|"c"}', true],
  ]) {
    const official = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(official.status === 0, exports, source + '\n' + official.stderr);
    let result;
    try {
      result = load(source).evaluate('x');
    } catch (error) {
      if (!error.diagnostic) throw error;
      result = { ok: false, error: error.diagnostic };
    }
    assert.equal(result.error?.code, 'unsupported', source);
  }
});

test('authored list.MatchN reports conditional guard domains explicitly', () => {
  const schema = 'import "list"\n#D:{k:*"a"|"b",if k=="a" {p:1}}';
  for (const [list, schemaArgument] of [['[#D]', '{k:"b"}'], ['[{p:1}]', '#D']]) {
    for (const count of [0, 1]) {
      const source = schema + '\nx:' + list + ' & list.MatchN(' + count + ',' + schemaArgument + ')';
      const official = reference(source, ['export', '-e', 'x', '-']);
      assert.equal(official.status === 0, count === 1, source + '\n' + official.stderr);
      assert.equal(load(source).evaluate('x').error?.code, 'unsupported', source);
    }
  }
  const program = load(schema + '\n#List:[..._] & list.MatchN(1,#D)');
  for (const project of [program.compile, program.jsonSchema, program.types]) {
    assert.throws(() => project('#List'), (error) => error.diagnostic?.code === 'unsupported');
  }
});

test('finite discriminators select conditional fields in completion and validation', async () => {
  const schema = `
#Endpoint: {
  kind: "tcp" | "unix" | "tls"
  if kind == "tcp" || "tls" == kind { port!: int & >0, host: *"localhost" | string }
  if !(kind != "unix") { path!: string }
  if kind == "tls" && kind != "unix" { cert!: string }
}
`;
  const program = load(schema);
  const { check } = program.compile('#Endpoint');
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const projected = program.jsonSchema('#Endpoint');
  const checkJson = new Ajv2020({ strict: false, ownProperties: true }).compile(projected);
  for (const input of [
    { kind: 'tcp', port: 80 },
    { kind: 'unix', path: '/tmp/socket' },
    { kind: 'tls', port: 443, cert: 'example' },
    { kind: 'tls', port: 443 },
    { kind: 'tcp', port: 80, cert: 'inactive' },
    { kind: 'unix', port: 80, path: '/tmp/socket' },
    { kind: 'unknown', port: 80 },
    { kind: 1, port: 80 },
    { kind: ['tcp'], port: 80 },
    { port: 80, host: 'localhost' },
  ]) {
    const data = JSON.stringify(input);
    const official = reference(schema + '\nx: #Endpoint & ' + data, ['export', '-e', 'x', '-']);
    const outcome = program.complete('#Endpoint', input);
    assert.equal(outcome.ok, official.status === 0, data + '\n' + official.stderr);
    if (outcome.ok) {
      const completed = JSON.parse(official.stdout);
      assert.deepEqual({ ...outcome.value }, completed, data);
      assert.equal(check(completed), true, data);
      assert.equal(checkJson(completed), true, data);
    } else {
      assert.equal(check(input), false, data);
      assert.equal(checkJson(input), false, data);
    }
  }
  assert.deepEqual(projected.anyOf.map((variant) => variant.properties.kind.const), ['tcp', 'unix', 'tls']);
  assert.match(program.types('#Endpoint').declaration, /"kind": "unix"; "path": string/);
});

test('finite discriminator domains narrow through authored conjuncts without inferring a guard from shape', () => {
  const cases = [
    '#D:{kind!:"tcp"|"unix", if kind=="tcp" {port!:int}}\nx:#D & {kind:"tcp",port:80}',
    '#D:{kind:"tcp"|"unix", if kind=="tcp" {port!:int}}\nx:#D & {port:80}',
    '#D:{kind:"tcp"|"unix", if kind=="tcp" {port!:int}}\nx:#D & {kind:string,port:80}',
    '#D:{kind:"tcp"|"unix", if kind=="tcp" {port!:int}}\nx:#D & {kind:"tcp"|"udp",port:80}',
    '#D:{kind:"tcp"|"unix"|"local", if kind=="tcp" {port!:int}}\nx:#D & {kind:"tcp"|"unix",port:80} & {kind:"tcp"|"local"}',
    '#D:{kind:"tcp"|"unix", if kind=="tcp" {port!:int}}\nx:#D & {kind!:"tcp",port:80}',
    '#D:{kind!:"tcp"|"unix", if kind=="tcp" {port!:int}}\nx:#D & {kind!:"tcp",port:80}',
    '#D:{enabled:bool, if enabled {port!:int}}\nx:#D & {enabled:false}',
    '#D:{enabled:bool, if enabled {port!:int}}\nx:#D & {port:80}',
    'x: {flag: bool, if flag {value: 1}} & {flag: true}',
    '#D:{state:1|-1, if state == -1 {port!:int}}\nx:#D & {state:-1,port:80}',
    '#D:{state:1|-1, if state == -1 {port!:int}}\nx:#D & {state:<0,port:80}',
    '#D:{state:"enabled"|null, if state != null {port!:int}}\nx:#D & {state:null}',
    '#D:{kind:"a"|"b",if kind=="a"{...}}\nx:#D & {kind:"a",extra:true}',
    '#A:{kind:"tcp"|"unix", if kind=="tcp" {p:1}, ...}\n#B:{kind!:"tcp"|"tls", if kind=="tcp" {q:2}, ...}\nx:#A & #B',
    '#A:{kind!:"tcp"|"unix", if kind=="tcp" {p:1}, ...}\n#B:{kind!:"tcp"|"tls", if kind=="tcp" {q:2}, ...}\nx:#A & #B',
  ];
  for (const source of cases) {
    const official = reference(source, ['export', '-e', 'x', '-']);
    const program = load(source);
    assert.equal(program.evaluate('x').ok, official.status === 0, source + '\n' + official.stderr);
    if (official.status === 0) assert.deepEqual(JSON.parse(program.exportJson('x')), JSON.parse(official.stdout), source);
  }
});

test('selectors and builtin reads cannot observe a conditional arm before its receiver resolves', () => {
  const pending = '#D:{k:"a"|"b", independent:9, if k=="a" {p!:int}}\nout:#D & {p:2}\n';
  const conflicting = '#D:{k:"a"|"b", if k=="a" {p:k}}\nout:#D & {k:"a",p:"b"}\n';
  for (const [schema, expressions] of [
    [pending, ['out.p', 'out["independent"]', 'len(out)']],
    [conflicting, ['out.k', 'len(out)']],
  ]) {
    for (const expression of expressions) {
      const source = schema + 'x:' + expression;
      assert.notEqual(reference(source, ['export', '-e', 'x', '-']).status, 0, source);
      assert.throws(() => load(source), (error) => error instanceof CueError &&
        error.diagnostic.code === 'unsupported' && /unresolved conditional fields/.test(error.message), source);
    }
  }

  const source = '#D:{k:"a"|"b",if k=="a" {p!:int}}\nout:#D & {k!:"a",p:2}\nx:[out.k, out.p, len(out)]';
  const official = reference(source, ['export', '-e', 'x', '-']);
  assert.equal(official.status, 0, official.stderr);
  assert.deepEqual(JSON.parse(load(source).exportJson('x')), JSON.parse(official.stdout));
});

test('multiple finite conditional fields match CUE across receivers and projections', async () => {
  const cases = [
    ['{enabled!:bool, mode!:"batch"|"interactive", if enabled {token!:string}, if enabled && mode == "batch" {queue:*"default"|string}}', [
      [{enabled:true,mode:'batch',token:'t',queue:'priority'}, true],
      [{enabled:true,mode:'batch',token:'t'}, false],
      [{enabled:true,mode:'interactive',token:'t'}, true],
      [{enabled:true,mode:'interactive'}, false],
      [{enabled:false,mode:'batch'}, true],
      [{enabled:false,mode:'batch',queue:'inactive'}, false],
      [{mode:'batch',token:'t',queue:'provided'}, false],
    ]],
    ['{enabled!:bool, admin!:bool, if enabled {port!:int}, if admin {key!:string}, if enabled == admin {match:"same"}}', [
      [{enabled:false,admin:false,match:'same'}, true],
      [{enabled:true,admin:true,port:80,key:'k',match:'same'}, true],
      [{enabled:true,admin:false,port:80}, true],
      [{enabled:false,admin:true,key:'k'}, true],
      [{enabled:true,admin:true,port:80,key:'k',match:'different'}, false],
      [{enabled:true,admin:false,port:80,match:'same'}, false],
    ]],
    ['{enabled!:bool, mode!:"batch"|"interactive", if !(enabled && mode != "interactive") || false {note:"safe"}}', [
      [{enabled:false,mode:'batch',note:'safe'}, true],
      [{enabled:true,mode:'interactive',note:'safe'}, true],
      [{enabled:true,mode:'batch'}, true],
      [{enabled:true,mode:'batch',note:'safe'}, false],
    ]],
    ['({a:bool,if a {one:1}}) & ({b:bool,if b {two:2}})', [
      [{a:true,b:true,one:1,two:2}, true], [{a:false,b:true,two:2}, true],
      [{a:true,b:false,one:1}, true], [{a:false,b:false}, true],
      [{a:false,b:true,one:1,two:2}, false], [{a:false,b:true}, false],
    ]],
    ['{x!: bool, y!: bool, if x {value:1}, if y {value:2}}', [
      [{x:false,y:false}, true], [{x:true,y:false,value:1}, true], [{x:false,y:true,value:2}, true],
      [{x:true,y:true,value:1}, false], [{x:true,y:true,value:2}, false],
    ]],
    ['{a!:bool, b:true, if a && b {result:2}}', [
      [{a:true,b:true,result:2}, true], [{a:true,result:2}, false], [{a:false,b:true}, true],
      [{a:false,b:true,result:2}, false], [{a:true,b:false,result:2}, false],
    ]],
    ['{a!:bool, b!:true, if a && b {result:2}}', [
      [{a:true,b:true,result:2}, true], [{a:true,result:2}, false], [{a:false,b:true}, true],
    ]],
  ];
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  for (const [shape, inputs] of cases) {
    const schema = '#D: ' + shape;
    const model = load(schema);
    const validator = model.compile('#D');
    const checkJson = new Ajv2020({ strict: false, ownProperties: true }).compile(model.jsonSchema('#D'));
    for (const [input, valid] of inputs) {
      const source = schema + '\nx: #D & ' + JSON.stringify(input);
      const official = reference(source, ['export', '-e', 'x', '-']);
      const completed = model.complete('#D', input);
      assert.equal(completed.ok, official.status === 0, source + '\n' + official.stderr);
      if (completed.ok) {
        const output = JSON.parse(official.stdout);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), output, source);
        assert.deepEqual(JSON.parse(load(source).exportJson('x')), output, source);
        assert.equal(validator.check(output), true, source);
        assert.equal(checkJson(output), true, source);
        if (valid) assert.deepEqual(output, input, source);
      }

      assert.equal(validator.check(input), valid, source);
      assert.equal(validator.validate(input).ok, valid, source);
      assert.equal(checkJson(input), valid, source);
    }
  }

  const model = load('#D:{a!:bool, b!:bool, if a && b {payload!:int}}');
  assert.match(model.types('#D').declaration, /"a": true; "b": true; "payload": number/);
});

test('each conditional discriminator needs its own supplied value or surviving default', () => {
  const schemas = [
    ['#D:{enabled:*true|bool, mode:*"batch"|"interactive", if enabled && mode=="batch" {queue:"default"}}', [
      {}, {enabled:false}, {mode:'interactive'}, {queue:'default'}, {enabled:false,queue:'default'}, {mode:'interactive',queue:'default'},
    ]],
    ['#D:{a:*true|bool,b:bool,if a || b {result:1}}', [
      {}, {a:true}, {a:false}, {b:false}, {b:true}, {result:1}, {b:false,result:1},
    ]],
    ['#D:{a!:*true|bool,b:*true|bool,if a && b {result:1}}', [
      {}, {b:true}, {a:false}, {a:true}, {a:true,b:false}, {result:1},
    ]],
    ['#D:{enabled:*true|bool,mode:*"batch"|"interactive",if enabled && mode=="batch" {port!:int},if mode=="interactive" {shell:"zsh"}}', [
      {}, {port:80}, {enabled:false}, {mode:'interactive'}, {mode:'interactive',port:80},
    ]],
  ];
  for (const [schema, inputs] of schemas) {
    const model = load(schema);
    for (const input of inputs) {
      const source = schema + '\nx: #D & ' + JSON.stringify(input);
      const official = reference(source, ['export', '-e', 'x', '-']);
      const result = model.complete('#D', input);
      assert.equal(result.ok, official.status === 0, source + '\n' + official.stderr);
      if (result.ok) {
        const expected = JSON.parse(official.stdout);
        assert.deepEqual(JSON.parse(JSON.stringify(result.value)), expected, source);
        assert.deepEqual(JSON.parse(load(source).exportJson('x')), expected, source);
        assert.equal(model.compile('#D').check(expected), true, source);
      }
    }
  }

  const schema = '#D:{a:"x"|"y",b:"m"|"n",if a=="x" && b=="m" {p:1}}';
  for (const constraint of ['{a:"x"|"z", b:"m"|"q"}', '{a:"x", b:"m"}', '{a:"x", b:string, p:1}', '{a:"x", p:1}']) {
    const source = schema + '\nx: #D & ' + constraint;
    const official = reference(source, ['export', '-e', 'x', '-']);
    const model = load(source);
    assert.equal(model.evaluate('x').ok, official.status === 0, source + '\n' + official.stderr);
    if (official.status === 0) assert.deepEqual(JSON.parse(model.exportJson('x')), JSON.parse(official.stdout), source);
  }
});

test('JSON validation checks direct conditional guards before applying data', () => {
  const shapes = [
    ['{a!:bool,b!:bool,if a && b {value:1}}', [
      {a:true,b:true,value:1}, {a:false,b:true}, {a:true,b:false},
    ]],
    ['{a:*true|bool,b:*true|bool,if a && b {value:1}}', [
      {}, {a:true,b:true,value:1}, {a:true,b:true}, {a:false,b:true}, {a:false,b:true,value:1},
    ]],
    ['{item?: {a!:bool,b!:bool,if a && b {value:1}}}', [
      {}, {item:{a:false,b:true}}, {item:{a:false,b:true,value:1}},
    ]],
  ];
  for (const [shape, rows] of shapes) {
    const schema = 'import "encoding/json"\n#D: ' + shape + '\n#Wrap: {doc!:json.Validate(#D)}';
    const model = load(schema);
    const validator = model.compile('#Wrap');
    for (const row of rows) {
      const input = {doc:JSON.stringify(row)};
      const source = schema + '\nx: #Wrap & ' + JSON.stringify(input);
      const official = reference(source, ['export', '-e', 'x', '-']);
      const valid = official.status === 0;
      assert.equal(model.complete('#Wrap', input).ok, valid, source + '\n' + official.stderr);
      assert.equal(validator.check(input), valid, source);
      const result = validator.validate(input);
      assert.equal(result.ok, valid, source);
      if (shape.startsWith('{a!:bool')) assert.equal(result.error.code, 'unsupported', source);
    }
  }
});

test('finite conditional fields bound discriminator expansion', () => {
  const values = Array.from({ length: 129 }, (_, n) => JSON.stringify('variant-' + n)).join(' | ');
  const schema = '#D: {kind: ' + values + ', if kind == "variant-0" {p!: int}}';
  assert.throws(() => load(schema), (error) => error instanceof CueError && error.diagnostic.code === 'limit');

  const names = Array.from({ length: 8 }, (_, n) => 'flag' + n);
  const guards = names.map(name => name + '!:bool');
  const conditions = names.map(name => 'if ' + name + ' {' + name + 'value:true}');
  assert.throws(() => load('#D:{' + [...guards, ...conditions].join(',') + '}'),
    (error) => error.diagnostic?.code === 'limit' && /conditional field alternatives/.test(error.message));
});

test('struct comprehension checks inactive names and rejects unresolved expansion explicitly', () => {
  for (const source of [
    'x: {if false {a: missing}}',
    'x: {if true {a: 1}, b: a}',
    'if true {a:1}, x: a',
    'x: ({if null {a: 1}, if false {b: missing}}) | {good: true}',
  ]) {
    const official = reference(source);
    assert.notEqual(official.status, 0, source);
    assert.match(official.stderr, /not found/);
    assert.throws(() => load(source), (error) => error instanceof CueError && error.diagnostic.code === 'reference', source);
  }

  for (const source of [
    'x: {flag: true, if flag {flag: false}}',
    'x: {a: int, if true {a: 1}, if a > 0 {b: 2}}',
    'x: {if true {1}}',
    'name: "known"\nx: {(name):1, if true {a:2}}',
  ]) {
    assert.throws(() => load(source), (error) => error instanceof CueError && error.diagnostic.code === 'unsupported', source);
  }
});

test('package comprehensions contribute to declared fields across files', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cuerill-package-comprehension-'));
  try {
    const files = [
      { file: join(directory, 'declarations.cue'), text: 'package demo\nconfig: int\nx: config' },
      { file: join(directory, 'generated.cue'), text: 'package demo\nif true {config: 42, unbound: "visible by selection"}' },
    ];
    for (const { file, text } of files) writeFileSync(file, text);
    const official = reference('', ['export', ...files.map(({ file }) => file)]);
    assert.equal(official.status, 0, official.stderr);
    const program = load(files);
    assert.deepEqual(JSON.parse(program.exportJson()), JSON.parse(official.stdout));
    assert.equal(program.evaluate('unbound').value, 'visible by selection');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('generated fields preserve default provenance across authored and generated conjuncts', () => {
  const cases = [
    'x: {a:*3|int, if true {a:*1|int}, if true {a:*2|int}}',
    'x: {if true {a:*2|int}, a:*1|int, if true {a:*3|int}}',
  ];
  for (const source of cases) {
    const official = reference(source);
    assert.notEqual(official.status, 0, source);
    assert.match(official.stderr, /incomplete value/);
    const program = load(source);
    const result = program.evaluate();
    assert.equal(result.ok, false, source);
    assert.equal(result.error.code, 'incomplete', source);
    assert.equal(program.compile('x').check({a: 2}), true);
  }
});

test('a failed package comprehension preserves independent generated selections', () => {
  for (const source of [
    'if true {a:1}\nif _|_ {b:3}\nx:2',
    'if _|_ {b:3}\nif true {a:1}\nx:2',
    'for v in [1,null] if v < 2 {b:v}\nif true {a:1}\nx:2',
  ]) {
    assert.notEqual(reference(source).status, 0, source);
    assert.notEqual(reference(source, ['export', '-e', 'b', '-']).status, 0, source);
    const official = reference(source, ['export', '-e', 'a', '-']);
    assert.equal(official.status, 0, official.stderr);
    const program = load(source);
    assert.equal(program.evaluate().ok, false);
    assert.equal(JSON.parse(program.exportJson('a')), JSON.parse(official.stdout));
    assert.throws(() => program.exportJson('b'), (error) => error.diagnostic.code === 'reference');
  }
});

test('repeated generated aliases share their deferred sibling connection', () => {
  const schema = '#D: {for n in [1,2] {a: int, b: a}}';
  const official = reference(schema + '\nx: #D & {a:2}', ['export', '-e', 'x', '-']);
  assert.equal(official.status, 0, official.stderr);
  const program = load(schema);
  const actual = program.complete('#D', {a: 2});
  assert.equal(actual.ok, true);
  assert.deepEqual({ ...actual.value }, JSON.parse(official.stdout));
  const compiled = program.compile('#D');
  assert.equal(compiled.check({a:2, b:2}), true);
  assert.equal(compiled.check({a:2, b:3}), false);
  const fixed = load(schema + '\n#Fixed: #D & {a:2}').compile('#Fixed');
  assert.equal(fixed.check({a:2, b:2}), true);
  assert.equal(fixed.check({a:2, b:3}), false);
});

test('already grouped generated defaults fail closed while concrete narrowing still works', () => {
  for (const body of [
    'a: *1 | int, a: *2 | int',
    'a: (*1 | int) & (*2 | int)',
    'if true {a: *1 | int}, if true {a: *2 | int}',
    '{a: *1 | int} & {a: *2 | int}',
  ]) {
    const source = `x: {a: *3 | int, if true {${body}}}`;
    const official = reference(source);
    assert.notEqual(official.status, 0, source);
    assert.match(official.stderr, /incomplete value/);
    const program = load(source);
    const result = program.evaluate();
    assert.equal(result.ok, false, source);
    assert.equal(result.error.code, 'unsupported', source);
    assert.equal(program.compile('x').check({a: 2}), true);

    const narrowed = `x: {a: *3 | int, a: 3, if true {${body}}}`;
    const concrete = reference(narrowed);
    assert.equal(concrete.status, 0, narrowed + '\n' + concrete.stderr);
    assert.deepEqual(JSON.parse(load(narrowed).exportJson()), JSON.parse(concrete.stdout), narrowed);
  }

  const reversed = 'x: {if true {a: (((*1 | int) & (*2 | int)) | 2)}, if true {a: *3 | int}}';
  const official = reference(reversed);
  assert.notEqual(official.status, 0, reversed);
  assert.match(official.stderr, /incomplete value/);
  const reversedProgram = load(reversed);
  const result = reversedProgram.evaluate();
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'unsupported');

  for (const a of [1, 2, 3, 4]) {
    const completed = reversedProgram.complete('x', {a});
    const concrete = reference(reversed + `\ncheck: x & {a: ${a}}`, ['export', '-e', 'check', '-']);
    assert.equal(concrete.status, 0, concrete.stderr);
    assert.equal(completed.ok, true);
    assert.deepEqual({ ...completed.value }, JSON.parse(concrete.stdout));
  }
});

test('generated patterns constrain sibling fields and retain iteration bindings', () => {
  const cases = [
    'x: {if true {[string]:int}, a:1, b:2}',
    'x: {if true {[string]:int}, a:"wrong"} | {fallback:true}',
    'x: {for n in [1,2,3] {[string]: >=n}, a:3}',
    'x: {for n in [1,2,3] {[string]: >=n}, a:2} | {fallback:true}',
    'x: {a:int, b:a, if true {["a"]:1}}',
    'x: {if true {a:int, ["a"]: *1 | int}, a: 3}',
    'x: {if true {a:int, ["a"]: *1 | int}, if true {["a"]: >=2}, a:2}',
    'x: {if true {if true {["p"]:int}}, p:2}',
    'x: {if true {{[=~"^p"]: int} & {note:"local"}}, p1:2}',
    'x: {["a"]: <=3, if true {["a"]: >=2}, a:3}',
    'x: {["a"]: <=3, if true {["a"]: >=2}, a:1} | {fallback:true}',
    'x: {a:true, if a {["a"]: bool}, b:a}',
    'x: {a:true, if a {a:true, ["a"]: bool}, b:a}',
    'x: {a:true, if a {["n"]: int}, n:2}',
    'x: {if false {[string]: int}, n: "unchanged"}',
    'if true {["metric"]: int}\nmetric: 1\nx: metric',
    's: {if true {[string]: int}, a:1}, x: s.a',
  ];
  for (const source of cases) {
    const official = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(official.status, 0, source + '\n' + official.stderr);
    assert.deepEqual(JSON.parse(load(source).exportJson('x')), JSON.parse(official.stdout), source);
  }
});

test('generated pattern constraints agree in completion, compilation and JSON Schema', async () => {
  const source = String.raw`
#Device: {
  label!: string
  if true {[=~"^port-"]: int & >=1}
  for n in [10, 20] {[=~"^port-"]: <=n}
  if true {["state"]: "ready" | "offline"}
}
`;
  const model = load(source);
  const check = model.compile('#Device').check;
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const projected = new Ajv2020({ strict: true, ownProperties: true }).compile(model.jsonSchema('#Device'));
  const cases = [
    { label: 'router' },
    { label: 'router', 'port-1': 1, 'port-2': 10, state: 'ready' },
    { label: 'router', 'port-1': 11 },
    { label: 'router', 'port-1': 0 },
    { label: 'router', state: 'unknown' },
    { label: 'router', reserved: true },
    { label: 'router', 'port-1': true },
  ];
  for (const data of cases) {
    const official = reference(source + '\nx: #Device & ' + JSON.stringify(data), ['export', '-e', 'x', '-']);
    const completed = model.complete('#Device', data);
    assert.equal(completed.ok, official.status === 0, JSON.stringify(data));
    assert.equal(check(data), official.status === 0, JSON.stringify(data));
    assert.equal(projected(data), official.status === 0, JSON.stringify(data));
    if (completed.ok) assert.deepEqual({ ...completed.value }, JSON.parse(official.stdout));
  }
});

test('generated patterns retain nested definition closure', () => {
  const source = '#D: {if true {[=~"^slot-"]: {port!:int}}}';
  const program = load(source);
  for (const input of [
    { 'slot-a': { port: 1 } },
    { 'slot-a': { port: 1, extra: false } },
    { 'slot-a': {} },
    { other: { port: 1 } },
  ]) {
    const official = reference(source + '\nx: #D & ' + JSON.stringify(input), ['export', '-e', 'x', '-']);
    assert.equal(program.compile('#D').check(input), official.status === 0, JSON.stringify(input));
    assert.equal(program.complete('#D', input).ok, official.status === 0, JSON.stringify(input));
  }
});

test('generated patterns reject re-expansion and unresolved body composition explicitly', () => {
  const cases = [
    'x: {a:true, if a {["a"]: false}} | {fallback:true}',
    'x: {a:true, if a {a:true, ["a"]: false}} | {fallback:true}',
    'x: {if true {["a"]:true}, a:bool, if a {b:2}}',
    'x: {if true {{[string]:int} & {a:1}}}',
  ];
  for (const source of cases) {
    assert.equal(reference(source).status, 0, source);
    assert.throws(() => load(source), (error) => error instanceof CueError && error.diagnostic.code === 'unsupported', source);
  }

  const unresolved = 'x: {for n in [1,2] {["a"]: *n | int}, a:int}';
  assert.notEqual(reference(unresolved).status, 0, unresolved);
  const program = load(unresolved);
  assert.equal(program.evaluate().ok, false);
  const source = unresolved + '\ny: x & {a: 3}';
  const concrete = reference(source, ['export', '-e', 'y', '-']);
  assert.equal(concrete.status, 0, concrete.stderr);
  const result = program.complete('x', {a: 3});
  assert.equal(result.ok, true);
  assert.deepEqual({ ...result.value }, JSON.parse(concrete.stdout));
});

test('overlapping literal patterns resolve surviving defaults and preserve all valid inputs', () => {
  const cases = [
    ['{mode: *"dev"|"stage"|"prod", [string]: "stage"|"prod", ["mode"]: *"prod"|"stage"}', "prod", "stage", "dev"],
    ['{["mode"]: *"prod"|"stage", [string]: "stage"|"prod", mode: *"dev"|"stage"|"prod"}', "prod", "stage", "dev"],
    ['{mode: *1|2|3, [string]: 2|3} & {["mode"]: *2|3}', 2, 3, 1],
    ['{mode: *1|2|3, [string]: 2|3, ["mode"]: *2|3, [string]: >=2}', 2, 3, 1],
    ['{mode: *1|2|3|4, [string]: 1|*2|3|4, ["mode"]: 3|*4}', 4, 3, 2],
    ['{mode: *1.5|2.5|3.5, [string]: 2.5|3.5, ["mode"]: *2.5|3.5}', 2.5, 3.5, 1.5],
    ['{if true {mode: *1|2|3, [string]: 2|3}, if true {["mode"]: *2|3}}', 2, 3, 1],
  ];

  for (const [schema, preferred, other, rejected] of cases) {
    const source = 'x: ' + schema;
    const model = load(source);
    const validator = model.compile('x');
    const official = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(official.status, 0, official.stderr);
    assert.deepEqual(JSON.parse(official.stdout), {mode: preferred}, schema);
    assert.deepEqual(JSON.parse(model.exportJson('x')), {mode: preferred}, schema);

    for (const data of [{}, {mode: preferred}, {mode: other}, {mode: rejected}]) {
      const input = JSON.stringify(data);
      const pinned = reference(source + '\ny: x & ' + input, ['export', '-e', 'y', '-']);
      const completed = model.complete('x', data);
      assert.equal(completed.ok, pinned.status === 0, schema + ' ' + input);
      if (completed.ok) assert.deepEqual({...completed.value}, JSON.parse(pinned.stdout), schema + ' ' + input);
      assert.equal(validator.check(data), data.mode !== undefined && pinned.status === 0, schema + ' ' + input);
    }
  }

  // CUE distinguishes an integer literal from an integral float before export.
  const typed = 'x: {a: *1|2|2.0, [string]: 2|2.0, ["a"]: 2|*2.0}';
  const chosen = reference(typed);
  assert.equal(chosen.status, 0, chosen.stderr);
  assert.deepEqual(JSON.parse(load(typed).exportJson()), JSON.parse(chosen.stdout));
});

test('competing literal pattern defaults stay incomplete when no preference survives', () => {
  const cases = [
    ['x: {a: *1|2|3, [string]: *2|3, ["a"]: 2|*3}', 'incomplete'],
    ['x: {a: *1|2|3, [string]: *2|3} & {["a"]: 2|*3}', 'incomplete'],
    ['x: {a: *1|2|3, [string]: 1|*2|3, ["a"]: 2|*3}', 'unsupported'],
    ['x: {a: *1|2|2.0, [string]: 2|2.0, ["a"]: 2|2.0}', 'unsupported'],
  ];
  for (const [source, code] of cases) {
    const official = reference(source);
    assert.notEqual(official.status, 0, source);
    assert.match(official.stderr, /incomplete value/, source);
    const model = load(source);
    const unresolved = model.evaluate('x');
    assert.equal(unresolved.ok, false, source);
    assert.equal(unresolved.error.code, code, source);
    const completed = model.complete('x', {a: 2});
    assert.equal(completed.ok, true, source);
    assert.deepEqual({...completed.value}, {a: 2}, source);
  }
});

test('literal pattern default proof remains bounded while supplied values are accepted', () => {
  const repeated = Array.from({length: 6}, () => '[string]: 2|3').join(', ');
  const source = 'x: {a: *1|2|3, [string]: 2|3, ["a"]: *2|3, ' + repeated + '}';
  const official = reference(source);
  assert.equal(official.status, 0, official.stderr);
  assert.deepEqual(JSON.parse(official.stdout), {x: {a: 2}});

  const model = load(source);
  const unresolved = model.evaluate('x');
  assert.equal(unresolved.ok, false);
  assert.equal(unresolved.error.code, 'unsupported');
  const supplied = reference(source + '\ny: x & {a: 3}', ['export', '-e', 'y', '-']);
  assert.equal(supplied.status, 0, supplied.stderr);
  const completed = model.complete('x', {a: 3});
  assert.equal(completed.ok, true);
  assert.deepEqual({...completed.value}, JSON.parse(supplied.stdout));
});

test('generated pattern defaults narrow against named values before competing', () => {
  for (const source of [
    'x: {if true {a:>=2,["a"]: *1 | int}, if true {[string]: *2 | int}}',
    'x: {if true {a:<=1,[string]: *2 | int}, if true {[=~"^a$"]: *1 | int}}',
    'x: {if true {a: *1 | int, ["a"]: *2 | int}, if true {[string]: >=2}}',
    'x: {if true {a: *2 | int, [string]: *1 | int}, if true {[=~"^a$"]: <=1}}',
  ]) {
    const official = reference(source);
    assert.equal(official.status, 0, official.stderr);
    assert.deepEqual(JSON.parse(load(source).exportJson()), JSON.parse(official.stdout), source);
  }
});

test('repeated generated defaults cannot replace an eliminated field default ambiguously', () => {
  const cases = [
    'x: {if true {[string]:<=2, a:*3|int}, if true {["a"]:*2|1|3}, if true {["a"]:*2|1|3}}',
    'x: {if true {[string]:<=2, a:*3|int}, if true {["a"]:*2|1|3, [=~"^a"]:*2|1|3}}',
    'x: {if true {["a"]:*1|2|3, a:*3|int}, if true {["a"]:*1|2|3}, if true {[string]:<=2}}',
  ];
  for (const source of cases) {
    const official = reference(source);
    assert.notEqual(official.status, 0, source);
    assert.match(official.stderr, /incomplete value/);
    const model = load(source);
    const unresolved = model.evaluate();
    assert.equal(unresolved.ok, false, source);
    assert.equal(unresolved.error.code, 'unsupported', source);
    for (const data of [{a: 1}, {a: 2}, {a: 3}]) {
      const expected = reference(source + '\ny: x & ' + JSON.stringify(data), ['export', '-e', 'y', '-']);
      const completed = model.complete('x', data);
      assert.equal(completed.ok, expected.status === 0, source);
      assert.equal(model.compile('x').check(data), expected.status === 0, source);
      if (completed.ok) assert.deepEqual({ ...completed.value }, JSON.parse(expected.stdout));
    }
  }

  const single = 'x: {if true {[string]:<=2, a:*3|int}, if true {["a"]:*2|1|3}}';
  const official = reference(single);
  assert.equal(official.status, 0, official.stderr);
  assert.deepEqual(JSON.parse(load(single).exportJson()), JSON.parse(official.stdout));
});

test('struct ellipses admit additional keys only at the marked receiver', async () => {
  const schema = String.raw`
#Config: {
  port!: int
  mode: *"local" | string
  closed!: {count!: int}
  open!: {count!: int, ...}
  entries!: [...{count!: int, ...}]
  [=~"^metric"]: int
  ...
}
`;
  const program = load(schema);
  const { check } = program.compile('#Config');
  const projected = program.jsonSchema('#Config');
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const checkJson = new Ajv2020({ strict: false, ownProperties: true }).compile(projected);
  const base = { port: 80, closed: {count: 1}, open: {count: 2}, entries: [] };
  for (const input of [
    base,
    { ...base, extra: { nested: [true, null] }, metric1: 3 },
    { ...base, open: { count: 2, extra: 'ok' }, entries: [{ count: 3, extra: true }] },
    { ...base, closed: { count: 1, stray: true } },
    { ...base, metric1: 'invalid' },
    { ...base, open: { stray: true } },
    { ...base, entries: [{ count: 'invalid' }] },
    { ...base, port: 'invalid' },
  ]) {
    const data = JSON.stringify(input);
    const official = reference(schema + '\nx: #Config & ' + data, ['export', '-e', 'x', '-']);
    const actual = program.complete('#Config', input);
    assert.equal(actual.ok, official.status === 0, data + '\n' + official.stderr);
    assert.equal(check({ mode: 'local', ...input }), actual.ok, data);
    assert.equal(checkJson({ mode: 'local', ...input }), actual.ok, data);
    if (actual.ok) assert.deepEqual(JSON.parse(JSON.stringify(actual.value)), JSON.parse(official.stdout), data);
  }

  assert.notEqual(projected.additionalProperties, false);
  assert.equal(projected.properties.closed.additionalProperties, false);
  assert.notEqual(projected.properties.open.additionalProperties, false);
  assert.match(program.types('#Config').declaration, /"open": \{ "count": number; \[key: string\]: unknown \}/);
});

test('struct ellipses preserve separate closure and travel through embeddings', () => {
  for (const source of [
    '#D:{...}\n#D:{port!:int}\nx:#D & {port:80,extra:true}',
    '#D:{port!:int,...} & {name!:string}\nx:#D & {port:80,name:"a",extra:true}',
    '#A:{port!:int,...}\n#B:{port!:int}\nx:#A & #B & {port:80,extra:true}',
    '#A:{port!:int,...}\n#B:{port!:int}\n#D:#A & #B\n#E:{#D}\nx:#E & {port:80,extra:true}',
    '#A:{port!:int,...}\n#B:{port!:int}\n#D:{#A,#B}\nx:#D & {port:80,extra:true}',
    '#A:{port!:int}\nx:{#A,port:80,...} & {extra:true}',
    '#A:{p:{a:1,...}}\n#B:{p:{b:2}}\n#D:{#A,#B}\nx:#D & {p:{extra:3}}',
    '#A:close({p:{a:1},...})\nx:#A & {p:{extra:2},extra:3}',
    '#A:close({p:{a:1},...})\nx:{#A} & {p:{extra:2},extra:3}',
    '#D:{...} & close({a:1})\nx:#D & {b:2}',
    '#D:{items:[...{port!:int}],...}\nx:#D & {items:[{port:80,extra:true}]}',
    '#D:*{n:1}|{n:1,...}\nx:#D & {extra:2}',
  ]) {
    const official = reference(source, ['export', '-e', 'x', '-']);
    const program = load(source);
    assert.equal(program.evaluate('x').ok, official.status === 0, source + '\n' + official.stderr);
    if (official.status === 0) assert.deepEqual(JSON.parse(program.exportJson('x')), JSON.parse(official.stdout), source);
  }
});

test('struct comprehensions contribute ellipses only when their guards are selected', () => {
  for (const source of [
    '#D:{if true {..., x:1}}\nx:#D & {extra:true}',
    '#D:{if false {...}}\nx:#D & {extra:true}',
    '#D:{for n in [1,2] {if n==2 {...}}}\nx:#D & {extra:true}',
    '#D:{for n in [1,2] {if n==3 {...}}}\nx:#D & {extra:true}',
    '#A:{...}\nx:{if true {#A}} & {extra:true}',
    '#D:{enabled!:bool, if enabled {...}}\nx:#D & {enabled:true,extra:true}',
    '#D:{enabled!:bool, if enabled {...}}\nx:#D & {enabled:false,extra:true}',
  ]) {
    const official = reference(source, ['export', '-e', 'x', '-']);
    const program = load(source);
    assert.equal(program.evaluate('x').ok, official.status === 0, source + '\n' + official.stderr);
    if (official.status === 0) assert.deepEqual(JSON.parse(program.exportJson('x')), JSON.parse(official.stdout), source);
  }

  const program = load('#D:{enabled!:bool, if !enabled {...}}');
  const { check } = program.compile('#D');
  for (const input of [{enabled:true}, {enabled:true,extra:true}, {enabled:false,extra:true}, {extra:true}]) {
    const data = JSON.stringify(input);
    const official = reference('#D:{enabled!:bool, if !enabled {...}}\nx:#D & '+data, ['export', '-e', 'x', '-']);
    assert.equal(program.complete('#D', input).ok, official.status === 0, data + '\n' + official.stderr);
    assert.equal(check(input), official.status === 0, data);
  }
});

test('ellipsis embeddings reject closure interactions they cannot preserve', () => {
  const composed = '#Closed:{a:1}\n#Integers:{[string]:int,...}\n#Both:#Closed & #Integers\n';
  const referenceShape = reference(composed + 'x: #Both & {a:1}', ['export', '-e', 'x', '-']);
  assert.equal(referenceShape.status, 0, referenceShape.stderr);
  const plain = load(composed);
  assert.equal(plain.compile('#Both').check({a: 1}), true);
  assert.equal(plain.compile('#Both').check({a: 1, extra: 2}), false);
  assert.equal(plain.complete('#Both', {a: 1, extra: 'bad'}).ok, false);

  const embedded = composed + '#D:{#Both}\nx:#D & {extra:"bad"}';
  const invalid = reference(embedded, ['export', '-e', 'x', '-']);
  assert.match(invalid.stderr, /mismatched types string and int/);
  assert.throws(() => load(embedded), (error) => error instanceof CueError && error.diagnostic.code === 'unsupported');
  const locallyOpen = '#Closed:{a:1}\n#Integers:{[string]:int}\n#Both:#Closed & #Integers\n#D:{#Both,...}\nx:#D & {extra:"bad"}';
  assert.match(reference(locallyOpen, ['export', '-e', 'x', '-']).stderr, /mismatched types string and int/);
  assert.throws(() => load(locallyOpen), (error) => error instanceof CueError && error.diagnostic.code === 'unsupported');

  for (const source of [
    '#A:close({a:1,...})\n#D:{#A,p:{a:1}}\nx:#D & {p:{extra:3}}',
    '#A:{...}\n#B:close({p:{a:1}})\n#D:{#A,#B}\nx:#D & {p:{extra:3}}',
    '#A:close({a:1})\n#D:{#A,...} & {p:{a:1}}\nx:#D & {p:{extra:3}}',
    '#D:{if true {close({a:1,...})},p:{a:1}}\nx:#D & {p:{extra:3}}',
    '#D:{if true {close({a:1})},if true {...},p:{a:1}}\nx:#D & {p:{extra:3}}',
    '#A:{p:{a:1,...}}\n#B:{p:{a:1}}\n#C:#A & #B\n#D:{#C}\nx:#D & {p:{extra:3}}',
    '#A:{p:[{a:1,...}],...}\n#B:{p:[{b:2}],...}\n#D:{if true {#A},if true {#B}}\nx:#D',
  ]) {
    const official = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(official.status, 0, source + '\n' + official.stderr);
    assert.throws(() => load(source), (error) => error instanceof CueError && error.diagnostic.code === 'unsupported', source);
  }
});

test('overlapping named embeddings share closure inside one receiver', () => {
  const schema = `
#Base: {
  port!: int
  settings: {active: *true | bool}
  workers!: [...{name!: string}]
}
#Limits: {
  port!: >0
  settings: {workers: *2 | int}
  workers!: [...{threads!: int & >0}]
}
#Service: {#Base, #Limits, port!: <=65535, settings: {mode: "local"}}
`;
  const program = load(schema);
  const { check } = program.compile('#Service');
  for (const input of [
    { port: 80, workers: [{ name: 'one', threads: 2 }] },
    { port: 80, workers: [{ name: 'one', threads: 2 }], settings: { active: false } },
    { port: 80, workers: [{ name: 'one', threads: 2 }], settings: { unknown: true } },
    { port: 80, workers: [{ name: 'one', threads: 2, extra: true }] },
    { port: 80, workers: [{ name: 'one' }] },
    { port: 0, workers: [] },
    { port: 65536, workers: [] },
    { workers: [] },
  ]) {
    const data = JSON.stringify(input);
    const official = reference(schema + '\nx: #Service & ' + data, ['export', '-e', 'x', '-']);
    const result = program.complete('#Service', input);
    assert.equal(result.ok, official.status === 0, data + '\n' + official.stderr);
    if (result.ok) {
      const expected = JSON.parse(official.stdout);
      assert.deepEqual(JSON.parse(JSON.stringify(result.value)), expected, data);
      assert.equal(check(expected), true, data);
      assert.equal(check({ ...expected, settings: { ...expected.settings, unknown: 1 } }), false, data);
    } else {
      assert.equal(check(input), false, data);
    }
  }

  const declaration = program.types('#Service').declaration;
  assert.match(declaration, /"port": number/);
  assert.match(declaration, /"name": string; "threads": number/);
  const projected = program.jsonSchema('#Service');
  assert.equal(projected.properties.port.maximum, 65535);
  assert.equal(projected.properties.settings.additionalProperties, false);
  assert.deepEqual(projected.properties.workers.items.required, ['name', 'threads']);
});

test('named embedding overlaps follow CUE defaults, references, and conjunction boundaries', () => {
  for (const source of [
    '#A:{p?:int}\n#B:{p?:string}\n#D:{#A,#B}\nx:#D',
    '#A:{p?:int}\n#B:{p?:string}\n#D:{#A,#B}\nx:#D & {p:1}',
    '#A:{p!:int}\n#B:{p!:string}\n#D:{#A,#B}\nx:#D',
    '#A:{p:*1|int}\n#B:{p:*2|int}\n#D:{#A,#B}\nx:#D',
    '#A:{p:*1|int}\n#B:{p:*2|int}\n#D:{#A,#B,p:3}\nx:#D',
    '#A:{p:*1|int}\n#B:{p:*2|int}\n#D:{#A,#B,p:<2}\nx:#D',
    '#A:{p:*2|int}\n#B:{p:*1|int}\n#D:{#A,#B,p:<2}\nx:#D',
    '#A:{p:*1|int}\n#B:{p:>1}\n#D:{#A,#B}\nx:#D',
    '#A:{p:*1|int}\n#B:{p:>1}\n#D:{#A,#B}\nx:#D & {p:2}',
    '#A:{n:*1|int,a:n}\n#D:{#A,n:2}\nx:#D',
    '#A:{n:*1|int}\n#D:{#A,n:int,v:n}\nx:#D',
    '#A:{p:{a:1}}\n#D:{#A,p:{b:2}}\nx:#D.p.a',
    '#A:{p:{a:1}}\n#D:{#A,p:{b:2}}\nx:{#D,p:{c:3}}',
    '#A:{p:{a:1}}\n#D:{#A,p:{b:2}}\nx:{#D,p:{c:3}}\nx:{p:{d:4}}',
    '#A:{p:{a:1}}\n#D:{#A} & {p:{b:2}}\nx:#D',
    '#A:{p:{a:1}}\n#B:{p:{b:2}}\n#D:{#A,#B,[string]:{c:3}}\nx:#D',
    '#A:{p:{a:1}}\nx:{#A,["p"]:{c:1}}',
    '#A:{p:*1|int}\n#B:{p:*2|int}\n#D:{#A,#B,["p"]:<2}\nx:#D',
  ]) {
    const official = reference(source, ['export', '-e', 'x', '-']);
    const program = load(source);
    assert.equal(program.evaluate('x').ok, official.status === 0, source + '\n' + official.stderr);
    if (official.status === 0) {
      assert.deepEqual(JSON.parse(program.exportJson('x')), JSON.parse(official.stdout), source);
    }
  }
});

test('named embedding overlaps reject previously grouped or nested competing defaults', () => {
  for (const source of [
    '#A:{p:*2|int}\n#B:{p:*2|int}\n#D:{#A,#B,p:(*1|int)&>1}\nx:#D',
    '#A:{p:int}\n#B:{p:(*1|2)|3}\n#D:{#A,#B,p:*(1|2)|int}\nx:#D',
  ]) {
    const official = reference(source, ['export', '-e', 'x', '-']);
    assert.match(official.stderr, /incomplete value/, source);
    assert.throws(() => load(source), (error) => error instanceof CueError && error.diagnostic.code === 'unsupported', source);
  }

  const source = '#A:{p:{x:*1|int}}\n#B:{p:{x:*2|int}}\n#D:{#A,#B,p:{x:<2}}\nx:#D';
  const official = reference(source, ['export', '-e', 'x', '-']);
  assert.equal(official.status, 0, official.stderr);
  assert.throws(() => load(source), (error) => error instanceof CueError && error.diagnostic.code === 'unsupported');
});

test('unproven named embedding closure remains explicitly unsupported', () => {
  for (const source of [
    '#A:{p:close({a:1})}\n#B:{p:{b:2}}\n#D:{#A,#B}\nx:#D',
    '#A:{p:{[string]:int}}\n#B:{p:{b:2}}\n#D:{#A,#B}\nx:#D',
    '#A:{p:{a:1}|{a:2}}\n#B:{p:{b:2}}\n#D:{#A,#B}\nx:#D & {p:{a:1}}',
    '#A:{p:[{a:1}]}\n#D:{#A,["p"]:_}\nx:#D & {p:[{c:3}]}',
    '#A:{p:[[{a:1}]]}\n#D:{#A,[string]:_}\nx:#D & {p:[[{c:3}]]}',
    '#A:{p:[{a:1}]}\n#D:{#A,["p"]:[{z:4}],p:_}\nx:#D & {p:[{c:3}]}',
    '#A:{p:{list:[{a:1}]}}\n#D:{#A,p:{list:_}}\nx:#D & {p:{list:[{c:3}]}}',
    '#A:{p:{list:[{a:1}]}}\n#D:{#A,["p"]:{list:_}}\nx:#D & {p:{list:[{c:3}]}}',
  ]) {
    const official = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(official.status, 0, source + '\n' + official.stderr);
    assert.throws(() => load(source), (error) => error instanceof CueError && error.diagnostic.code === 'unsupported', source);
  }
});

test('closed comprehension embeddings join fields in the receiver and constrain later conjuncts', () => {
  const cases = [
    'if true {close({a:1})}, b:2',
    '#A: {a:1}, if true {#A}, b:2',
    'x: {if true {close({a:1})}, b:2}',
    'x: {if true {close({a:1})}, if true {b:2}}',
    '#A: {a:1}, x: {if true {#A, close({b:2})}}',
    '#A: {a:1}, x: {if true {#A}, if true {close({b:2})}}',
    'x: {if true {close({a:1})}} & {b:2}',
    'x: {if true {close({a:1})}} & {if true {close({b:2})}}',
    'x: {if false {close({a:1})}} & {b:2}',
    String.raw`x: {for n in [1,2] {close({("item\(n)"): n})}, b:3}`,
    'x: {if true {close({a:1, n:{x:1}})}, n:{y:2}}',
    'x: {if true {close({a:1, n:{x:1}})}} & {n:{y:2}}',
    '#A: {n:{x:1}}, x: {if true {#A}} & {n:{y:2}}',
  ];
  for (const source of cases) {
    const official = reference(source);
    const program = load(source);
    assert.equal(program.evaluate().ok, official.status === 0, source + '\n' + official.stderr);
    if (official.status === 0) {
      assert.deepEqual(JSON.parse(program.exportJson()), JSON.parse(official.stdout), source);
    }
  }
});

test('closed comprehension embeddings agree in completion, compiled validation and schema projections', async () => {
  const cases = [
    [
      'x',
      'x: {if true {close({n!: {a!: int}, mode: *"ready" | string})}, sibling!: bool}',
      [
        [{ n: { a: 1 }, sibling: true }, true],
        [{ n: { a: 1, extra: true }, sibling: true }, true],
        [{ n: { a: 1 }, sibling: true, extra: true }, false],
        [{ n: { a: "wrong" }, sibling: true }, false],
        [{ n: {} }, false],
      ],
    ],
    [
      'x',
      '#Body: {n!: {a!: int}, mode: *"ready" | string, [=~"^p-"]: int}\nx: {if true {#Body}, [=~"^q-"]: bool}',
      [
        [{ n: { a: 1 }, 'p-1': 2, 'q-1': true }, true],
        [{ n: { a: 1, extra: true } }, false],
        [{ n: { a: 1 }, 'p-1': false }, false],
        [{ n: { a: 1 }, 'q-1': 2 }, false],
        [{ n: { a: 1 }, extra: true }, false],
      ],
    ],
    [
      'x',
      '#Body: {a!: int, mode: *"ready" | string}\nx: {if true {#Body}, n: {a!: int}}',
      [
        [{ a: 1, n: { a: 1 } }, true],
        [{ a: 1, n: { a: 1, extra: true } }, false],
      ],
    ],
    [
      'x',
      '#Body: close({n!: {a!: int}, mode: *"ready" | string})\nx: {if true let body = #Body {body}, sibling!: {b!: int}}',
      [
        [{ n: { a: 1 }, sibling: { b: 2 } }, true],
        [{ n: { a: 1, extra: true }, sibling: { b: 2 } }, false],
        [{ n: { a: 1 }, sibling: { b: 2, extra: true } }, false],
      ],
    ],
    [
      'x',
      '#Body: close({n!: {a!: int}, mode: *"ready" | string})\nx: {for body in [#Body] {body}}',
      [
        [{ n: { a: 1 } }, true],
        [{ n: { a: 1, extra: true } }, false],
      ],
    ],
    [
      'x',
      '#Body: close({n!: {a!: int}, mode: *"ready" | string})\nx: {if true {#Body | _|_}}',
      [
        [{ n: { a: 1 } }, true],
        [{ n: { a: 1, extra: true } }, false],
      ],
    ],
    [
      '#Receiver',
      '#Receiver: {if true {close({n!: {a!: int}, mode: *"ready" | string})}, [=~"^p-"]: int}',
      [
        [{ n: { a: 1 }, 'p-1': 2 }, true],
        [{ n: { a: 1, extra: true } }, false],
        [{ n: { a: 1 }, extra: true }, false],
      ],
    ],
    [
      'x',
      'x: {if true {close({a!: int, mode: *"ready" | string})}, [=~"^p-"]: int}',
      [
        [{ a: 1, 'p-1': 1 }, true],
        [{ a: 1, 'p-1': true }, false],
        [{ a: 1, extra: true }, false],
        [{ 'p-1': 1 }, false],
      ],
    ],
  ];

  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const ajv = new Ajv2020({ strict: true, ownProperties: true });
  for (const [name, schema, inputs] of cases) {
    const model = load(schema);
    const { check } = model.compile(name);
    const projection = ajv.compile(model.jsonSchema(name));
    assert.match(model.types(name).declaration, /"mode": "ready" \| string/);
    for (const [input, expected] of inputs) {
      const source = schema + '\nresult: ' + name + ' & ' + JSON.stringify(input);
      const official = reference(source, ['export', '-e', 'result', '-']);
      const label = source + '\n' + official.stderr;
      assert.equal(official.status === 0, expected, label);
      const completed = model.complete(name, input);
      assert.equal(completed.ok, expected, label);
      assert.equal(check({ ...input, mode: 'ready' }), expected, label);
      assert.equal(projection({ ...input, mode: 'ready' }), expected, label);
      if (completed.ok) assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), JSON.parse(official.stdout), label);
    }
  }
});

test('closed comprehension compositions that need shared or intersecting closures fail explicitly', () => {
  const cases = [
    '#A: {n:{x:1}}, x: {if true {#A}, n:{y:2}}',
    'x: {if true {close({a:1}) & {b:2}}, b:2}',
    '#A: {[=~"^[ab]"]: int}, #B: {[=~"^[bc]"]: int}, x: {if true {#A & #B}}',
    '#A: {[string]: {a:int}}, x: {if true {#A}, [=~"^p"]: {b:int}}',
    '#A: {n:[{a:1}]}, x: {if true {#A}, ["n"]:_}, out:x & {n:[{b:2}]}',
    '#A: {[string]:[{a:1}]}, x: {if true {#A}, [string]:_}, out:x & {n:[{b:2}]}',
    '#A: {a:1}, x: [if true {#A, close({b:2})}]',
    '#A: close({n:{a:1}}), x: {if true let body = (#A & _) {body}}',
    '#A: close({n:{a:1}}), x: {for body in [(#A & _)] {body}}',
    '#A: close({n:{a:1}}), x: {if true let body = ((#A & _) | _|_) {body}}',
  ];
  for (const source of cases) {
    const official = reference(source);
    assert.equal(official.status, 0, source + '\n' + official.stderr);
    assert.throws(() => load(source), (error) => error instanceof CueError && error.diagnostic.code === 'unsupported', source);
  }
});

test('package comprehension closure preserves an independent package field', () => {
  const schema = '#Body: {marker: 1, generated: {n: 1}}\nif true {#Body}\nscope: {profile: {a: 1}}';
  const program = load(schema);
  const input = { profile: { extra: 1 } };
  const official = reference(schema + '\nresult: scope & ' + JSON.stringify(input), ['export', '-e', 'result', '-']);
  assert.equal(official.status, 0, official.stderr);
  const expected = JSON.parse(official.stdout);
  const completed = program.complete('scope', input);
  assert.equal(completed.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected);
  assert.equal(program.compile('scope').check(expected), true);
  assert.equal(program.complete('generated', { extra: 1 }).ok, false);
});

test('list comprehension embeddings of definitions and close() preserve their distinct closure', () => {
  for (const [source, expected] of [
    ['#A: close({n:{a:1}})\nx: [if true {#A}] & [{n:{b:2}}]', false],
    ['x: [if true {close({n:{a:1}})}] & [{n:{b:2}}]', true],
  ]) {
    const official = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(official.status === 0, expected, source + '\n' + official.stderr);
    const result = load(source).evaluate('x');
    assert.equal(result.ok, expected, source);
    if (result.ok) assert.deepEqual(JSON.parse(JSON.stringify(result.value)), JSON.parse(official.stdout), source);
  }
});

function importFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'cuerill-import-oracle-'));
  const sources = [
    { file: 'common/one.cue', text: 'package common\n#Port: int & >=1\nbase: 8000'},
    { file: 'common/two.cue', text: 'package common\n#Port: <=9000\n"build-id": "b1"'},
    { file: 'profile/profile.cue', text: `package service
import "example.test/app/common"
#Service: {
  name!: string
  port: *(common.base+80) | common.#Port
  nested?: {selected!: bool}
}
#Shallow: close({record: {id: 1}})
#Closed: {record: {id: 1}}
shallowAlias: #Shallow
closedAlias: #Closed
shallowList: [#Shallow]
shallowObject: {value: #Shallow}
joinedStruct: {value: #Shallow} & {value: _}
joinedField: {value: #Shallow, value: _}
joinedList: [#Shallow] & [_]
directClose: close({record: {id: 1}})
details: {tags: ["authored", ...string], mode: "test"}
preferred: *{q: 1} | {q: 2}
unresolved: {q: int}
optional?: int
required!: int
` },
    { file: 'profile/alternate.cue', text: 'package alternate\nlabel: "alternate"' },
    { file: 'wrapper/wrapper.cue', text: `package wrapper
import "example.test/app/profile:service"
copy: service.#Shallow
box: {nested: service.#Shallow}
items: [service.#Shallow]
stable: 17
` },
  ];
  mkdirSync(join(directory, 'cue.mod'));
  writeFileSync(join(directory, 'cue.mod/module.cue'), 'module: "example.test/app@v0"\nlanguage: version: "v0.17.0"');
  for (const subdir of ['common', 'profile', 'wrapper']) mkdirSync(join(directory, subdir));
  for (const { file, text } of sources) writeFileSync(join(directory, file), text);
  return {
    directory,
    resolveImport({ location, packageName }) {
      if (packageName === 'common' && location === 'example.test/app/common') return sources.slice(0, 2);
      if (packageName === 'service' && location === 'example.test/app/profile') return [sources[2]];
      if (packageName === 'alternate' && location === 'example.test/app/profile@v0') return [sources[3]];
      if (packageName === 'wrapper' && location === 'example.test/app/wrapper') return [sources[4]];
    },
    exportRoot(files, selection, input) {
      for (const { file, text } of files) writeFileSync(join(directory, file), text);
      const projection = input === undefined ? ['-e', selection] : ['input.json', '-d', selection];
      if (input !== undefined) writeFileSync(join(directory, 'input.json'), JSON.stringify(input));
      const result = spawnSync(cue, ['export', ...files.map(({ file }) => file), ...projection], {
        cwd: directory, encoding: 'utf8', timeout: 10_000,
      });
      if (result.error) throw result.error;
      return result;
    },
  };
}

test('host-resolved imports match CUE for transitive constraints, file names and aliased selections', () => {
  const fixture = importFixture();
  const files = [
    { file: 'main.cue', text: `package root
import (
  defs "example.test/app/profile:service"
  common "example.test/app/common:common"
  alternate "example.test/app/profile@v0:alternate"
)
#App: defs.#Service
selected: common["build-id"]
mode: defs.details.mode
variant: alternate.label
tag: defs.details.tags[0]
tags: defs.details.tags[:]
fallbackIndex: defs.details.tags[5] | "fallback"
fallbackField: defs.details["missing"] | "fallback"
preferred: defs.preferred.q
narrowed: defs.unresolved.q & 2
inside: {common: {base: 5}, local: common.base}
numbers: [for n in [1, 2] {n + common.base}]
` },
    { file: 'side.cue', text: `package root
import defs "example.test/app/common"
extra: defs.base
common: {base: 2}
` },
    { file: 'local.cue', text: 'package root\nlocal: common.base' },
  ];
  try {
    const program = load(files, fixture);
    for (const name of [
      'selected', 'mode', 'tag', 'tags', 'fallbackIndex', 'fallbackField', 'preferred', 'narrowed',
      'inside', 'numbers', 'extra', 'local', 'variant',
    ]) {
      const official = fixture.exportRoot(files, name);
      assert.equal(official.status, 0, name + '\n' + official.stderr);
      assert.deepEqual(JSON.parse(program.exportJson(name)), JSON.parse(official.stdout), name);
    }

    const { check } = program.compile('#App');
    for (const input of [
      { name: 'app' },
      { name: 'app', port: 8450, nested: { selected: true } },
      { name: 'app', port: 9999 },
      { name: 'app', nested: { selected: true, extra: 1 } },
      { name: 'app', extra: true },
      { port: 8080 },
    ]) {
      const label = JSON.stringify(input);
      const official = fixture.exportRoot([
        ...files, { file: 'evaluate.cue', text: 'package root\nresult: #App & ' + label },
      ], 'result');
      const completed = program.complete('#App', input);
      assert.equal(completed.ok, official.status === 0, label + '\n' + official.stderr);
      assert.equal(check({ port: 8080, ...input }), official.status === 0, label);
      if (completed.ok) assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), JSON.parse(official.stdout), label);
    }

    assert.match(program.types('#App').declaration, /"name": string/);
    assert.ok(program.jsonSchema('#App').properties.port.anyOf.some((branch) => branch.maximum === 9000));
  } finally {
    rmSync(fixture.directory, { recursive: true, force: true });
  }
});

test('imported shallow definitions retain recursive embedding provenance when selected through a binding', () => {
  const fixture = importFixture();
  const cases = [
    ['{if true let item = service.#Shallow {item}}', { record: { extra: 2 } }],
    ['service.#Shallow', { record: { extra: 2 } }],
    ['service.#Shallow.record', { extra: 2 }],
    ['service.#Shallow["record"]', { extra: 2 }],
    ['service.shallowAlias', { record: { extra: 2 } }],
    ['service.shallowList[0]', { record: { extra: 2 } }],
    ['service.shallowObject.value', { record: { extra: 2 } }],
  ];
  try {
    for (const [expr, extra] of cases) {
      const source = 'import "example.test/app/profile:service"\nx: ' + expr;
      const program = load(source, fixture);
      for (const [input, expected] of [[{}, true], [extra, false]]) {
        const official = fixture.exportRoot([{ file: 'main.cue', text: source }], 'x', input);
        const completed = program.complete('x', input);
        assert.equal(official.status === 0, expected, expr + '\n' + official.stderr);
        assert.equal(completed.ok, expected, expr);
        if (completed.ok) {
          assert.deepEqual(JSON.parse(program.exportJson('x')), JSON.parse(official.stdout), expr);
          assert.equal(program.compile('x').check(completed.value), true, expr);
        }
      }
    }
  } finally {
    rmSync(fixture.directory, { recursive: true, force: true });
  }
});

test('CUE agrees on file-local import errors and nonregular package selectors', () => {
  const fixture = importFixture();
  const imports = 'package root\nimport deps "example.test/app/profile:service"\n';
  const cases = [
    [imports + 'x: 1'],
    [imports + 'x: {deps: {foo: 1}, y: deps.foo}'],
    [imports + 'deps: 1\nx: deps.details.mode'],
    [imports + 'import deps "example.test/app/common"\nx: deps.base'],
    [imports + 'x: deps.details.mode', 'package root\ny: deps.details.mode'],
  ];
  try {
    for (const [main, side] of cases) {
      const sources = [{ file: 'main.cue', text: main }];
      if (side !== undefined) sources.push({ file: 'side.cue', text: side });
      const official = fixture.exportRoot(sources, 'x');
      assert.notEqual(official.status, 0, main);
      assert.throws(() => load(sources, fixture), (error) => error instanceof CueError && error.diagnostic.code === 'reference', main);
    }

    for (const selector of ['deps["#Service"]', 'deps.optional', 'deps.required', 'deps.missing', 'deps.#Missing', 'deps.details.missing']) {
      const source = imports + 'x: ' + selector;
      const unresolved = [{ file: 'main.cue', text: source }];
      const fallback = [{ file: 'main.cue', text: source + ' | 9' }];
      assert.notEqual(fixture.exportRoot(unresolved, 'x').status, 0, selector);
      assert.equal(load(unresolved, fixture).evaluate('x').ok, false, selector);
      const official = fixture.exportRoot(fallback, 'x');
      assert.equal(official.status, 0, official.stderr);
      assert.deepEqual(JSON.parse(load(fallback, fixture).exportJson('x')), JSON.parse(official.stdout), selector);
    }

    const inactive = [{ file: 'main.cue', text: imports + 'x: {if false {y: deps.details.mode}}' }];
    const official = fixture.exportRoot(inactive, 'x');
    assert.equal(official.status, 0, official.stderr);
    assert.deepEqual(JSON.parse(load(inactive, fixture).exportJson('x')), JSON.parse(official.stdout));
  } finally {
    rmSync(fixture.directory, { recursive: true, force: true });
  }
});

test('a local reference to a copied imported shallow definition requires re-expansion', () => {
  const fixture = importFixture();
  const alias = 'import "example.test/app/profile:service"\n#Local: service.#Shallow';
  const source = alias + '\nx: #Local & {record: {extra: 1}}';
  try {
    const official = fixture.exportRoot([{ file: 'main.cue', text: source }], 'x');
    assert.equal(official.status, 0, official.stderr);
    const schema = load(alias, fixture);
    assert.equal(schema.complete('#Local', { record: { extra: 1 } }).ok, false);
    assert.throws(() => load(source, fixture), (error) =>
      error instanceof CueError && error.diagnostic.code === 'unsupported' && /re-expansion/.test(error.message));
  } finally {
    rmSync(fixture.directory, { recursive: true, force: true });
  }
});

test('transitive copies of shallow imported definitions require re-expansion', () => {
  const fixture = importFixture();
  const header = 'import "example.test/app/wrapper"\n';
  try {
    for (const expr of [
      'wrapper.copy.record & {extra: 2}',
      'wrapper.box.nested.record & {extra: 2}',
      'wrapper.items[0].record & {extra: 2}',
    ]) {
      const sources = [{ file: 'main.cue', text: header + 'x: ' + expr }];
      const official = fixture.exportRoot(sources, 'x');
      assert.equal(official.status, 0, expr + '\n' + official.stderr);
      assert.throws(() => load(sources, fixture), (error) =>
        error instanceof CueError && error.diagnostic.code === 'unsupported' && /re-expansion/.test(error.message), expr);
    }

    const whole = [{ file: 'main.cue', text: header + 'x: wrapper.box & {nested: {record: {extra: 2}}}' }];
    assert.notEqual(fixture.exportRoot(whole, 'x').status, 0);
    assert.equal(load(whole, fixture).evaluate('x').ok, false);
    assert.equal(load(header + 'x: wrapper.stable', fixture).exportJson('x'), '17');
  } finally {
    rmSync(fixture.directory, { recursive: true, force: true });
  }
});

test('ordinary imports distinguish direct close(), definition aliases and container re-exports', () => {
  const fixture = importFixture();
  const header = 'import "example.test/app/profile:service"\n';
  try {
    const source = [{ file: 'main.cue', text: header + 'x: service.directClose & {record: {extra: 2}}' }];
    const official = fixture.exportRoot(source, 'x');
    assert.equal(official.status, 0, official.stderr);
    assert.deepEqual(JSON.parse(load(source, fixture).exportJson('x')), JSON.parse(official.stdout));
    for (const expr of [
      'service.shallowAlias.record & {extra: 2}',
      'service.closedAlias.record & {extra: 2}',
      'service.shallowList[0].record & {extra: 2}',
      'service.shallowObject.value.record & {extra: 2}',
    ]) {
      const sources = [{ file: 'main.cue', text: header + 'x: ' + expr }];
      const observed = fixture.exportRoot(sources, 'x');
      assert.equal(observed.status, 0, expr + '\n' + observed.stderr);
      assert.throws(() => load(sources, fixture), (error) =>
        error instanceof CueError && error.diagnostic.code === 'unsupported' && /re-expansion/.test(error.message), expr);
    }

    for (const expr of [
      'service.shallowList & [{record: {extra: 2}}]',
      'service.shallowObject & {value: {record: {extra: 2}}}',
      'service.joinedStruct & {value: {record: {extra: 2}}}',
      'service.joinedStruct.value & {record: {extra: 2}}',
      'service.joinedField & {value: {record: {extra: 2}}}',
      'service.joinedList & [{record: {extra: 2}}]',
    ]) {
      const sources = [{ file: 'main.cue', text: header + 'x: ' + expr }];
      assert.notEqual(fixture.exportRoot(sources, 'x').status, 0);
      assert.throws(() => load(sources, fixture), (error) =>
        error instanceof CueError && error.diagnostic.code === 'unsupported' && /re-expansion/.test(error.message), expr);
    }
  } finally {
    rmSync(fixture.directory, { recursive: true, force: true });
  }
});

test('core builtins match CUE for sizes, list folds, defaults and bottom', () => {
  const cases = [
    'len("Héllo🙂")', 'len("e\\u0301")', 'len("")',
    'len([int, string])', 'len([1,...int])', 'len([...int])', 'len([_|_])', 'len({x:_|_})',
    'len({x:1,x:int,y?:int,z!:string,[=~"^q"]:int})', 'len(*"a" | "long")',
    'len("abc" | "xyz")', 'len("abc" | "xyz") | 42', 'len(string) | 42', 'len(int) | 42',
    'len(*[1,...int] | [1,2])', 'len([for i in [1,2] {i}])',
    'and([]) & 5', 'and([1,2]) | 5', 'and([int,>=1]) & 3', 'and([1,...int])', 'and([...int]) & 1',
    'and([_|_,1]) | 5', 'and(*[1] | [2])', 'and([1] | [1])', 'and([1] | [2]) | 5',
    'and([*1|int, int])', 'and([*1|int, *2|int])', 'and([{a:1},{b:2}])',
    'and([close({a:1}),{b:2}]) | 5',
    'or([]) | 5', 'or([1])', 'or([1,2]) & 2', 'or([_|_,1])', 'or([1,...int])',
    'or([*1|2, 3])', 'or([*1|2, *1|3])', 'or([*1|2, *2|3])',
    'or([*1|int, 2]) & 5', 'or([*{a:1}|{a:2},{b:3}])',
    'or([{x:1&2},{a:3}])', 'or([1] | [2]) | 42', 'or(*[1] | [2])', 'or(1) | 5',
    'or([for i in [1,2] {i}]) & 2',
    '__len("🙂")', '__and([1])', '__or([1])', 'len() | 5', 'or([],[]) | 5',
    'close(and([{a:1}])) | 9', 'close(and([{a:1},{b:2}])) | 9',
    'close(and([{a:1}]) & {b:2})',
    'close(or([_|_,{a:1}]))', 'close(or([{a:1},{a:1}]))',
    'close(or([*{a:1}|{a:2}]))', 'close(or([{a:1},{a:2}])) | 9',
    'len(and([[1]])) | 9', 'or(and([[1]])) | 9', 'and(and([[1]])) | 9',
    'and([[1]])[0] | 9', 'and([{a:1}]).a | 9', 'and([[1,2]])[:] | 9',
    'and([1])+1 | 9', '!and([false]) | 9', '1==and([1]) | 9',
    'true&&and([true]) | 9', '>=and([1])&2 | 9',
    String.raw`"\(and([1]))" | 9`, '[1,2][and([0])] | 9',
    '[if and([true]) {1}] | 9', '[for v in and([[1]]) {v}] | 9',
    'len(and([[1]]) & [1])', 'len([and([[1]])][0])', 'or([[1]])[0]',
    'len(or([[1]]) | [1])', 'len([or([[1]])] | [[1]])',
  ].map((expression) => 'x: ' + expression).concat([
    'v:[1,...int], x:len(v), v:[1,2]',
    'v:{a:1}, x:len(v), v:{b:2}',
    'v: [int,>=1], x: and(v) & 3',
    'v: [1,2], x: or(v) & 2',
    'x:{s:{a:1}, count:len(s)} & {s:{b:2}}',
    'x:{s:[1,...int], count:len(s)} & {s:[1,2]}',
    'x:{s:[1,2], count:len(s), doubled: count*2}',
    'x:{s:"aé", count:len(s)}',
    'len: 3, x:len("a") | 5',
    'and: 3, x:and([1]) | 5',
    'or: 3, x:__or([1])',
    'a:and([{a:1}]), x:close(a)',
    'a:and([[1]]), x:len(a)',
    '#D:{a:1}, x:{if true {and([#D])}}',
    '#D:close({n:{a:1}}), x:{if true {and([#D])}} & {n:{b:2}}',
    '#D:close({n:{a:1}}), x:{if true {or([#D])}} & {n:{b:2}}',
  ]);
  for (const source of cases) {
    const official = reference(source, ['export', '-e', 'x', '-']);
    const result = load(source).evaluate('x');
    assert.equal(result.ok, official.status === 0, source + '\n' + official.stderr);
    if (result.ok) assert.deepEqual(JSON.parse(JSON.stringify(result.value)), JSON.parse(official.stdout), source);
  }
});

test('direct sibling lengths resolve through completion and compiled checks', async () => {
  const cases = [
    [
      '#Config: {data: [1,...int], count: len(data), count: len(data)}',
      [[{}, true], [{ data: [1,2,3] }, true], [{ data: [1,2,3], count: 3 }, true], [{ data: [1,2], count: 1 }, false]],
      false,
    ],
    [
      '#Config: {data: {[string]: string}, count: len(data)}',
      [[{ data: { k: 'v', other: 'x' } }, true], [{ data: { k: 'v' }, count: 0 }, false]],
      false,
    ],
    [
      '#Config: {data!: string, count: len(data)}',
      [[{ data: 'é🙂' }, true], [{ data: 'é🙂', count: 2 }, false]],
      false,
    ],
    [
      '#Config: {data!: [int, string], count: len(data)}',
      [[{ data: [1,'é'] }, true], [{ data: [1,'é'], count: 2 }, true], [{ data: [1,'é'], count: 1 }, false]],
      true,
    ],
    [
      '#Config: {data: {name: string}, count: len(data)}',
      [[{ data: { name: 'a' } }, true], [{ data: { name: 'a' }, count: 1 }, true], [{ data: { name: 'a' }, count: 0 }, false]],
      true,
    ],
  ];
  const directory = mkdtempSync(join(tmpdir(), 'cuerill-length-oracle-'));
  const schemaPath = join(directory, 'schema.cue');
  const dataPath = join(directory, 'input.json');
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const ajv = new Ajv2020({ strict: true, ownProperties: true, strictTuples: false });
  try {
    for (const [schema, inputs, projects] of cases) {
      writeFileSync(schemaPath, schema);
      const program = load([{ file: 'schema.cue', text: schema }]);
      const validator = program.compile('#Config');
      if (!projects) assert.throws(() => program.jsonSchema('#Config'), error => error.diagnostic.code === 'unsupported');
      const json = projects ? ajv.compile(program.jsonSchema('#Config')) : undefined;
      for (const [input, expected] of inputs) {
        writeFileSync(dataPath, JSON.stringify(input));
        const official = reference(undefined, ['export', '-d', '#Config', schemaPath, dataPath]);
        const label = schema + '\n' + JSON.stringify(input) + '\n' + official.stderr;
        assert.equal(official.status === 0, expected, label);
        const result = program.complete('#Config', input);
        assert.equal(result.ok, expected, label);
        if (result.ok) {
          assert.deepEqual(JSON.parse(JSON.stringify(result.value)), JSON.parse(official.stdout), label);
          assert.equal(validator.check(result.value), true, label);
          if (json) assert.equal(json(result.value), true, label);
        } else {
          assert.equal(validator.check(input), false, label);
        }
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('list folds project the same reusable runtime and TypeScript contracts', () => {
  const schema = `
#Switch: and([{kind!: or(["ready", "off"])}, {count!: and([int, >=1, <=3])}])
`;
  const program = load(schema);
  const validator = program.compile('#Switch');
  for (const input of [
    { kind: 'ready', count: 1 }, { kind: 'off', count: 3 },
    { kind: 'unknown', count: 1 }, { kind: 'ready', count: 4 },
    { kind: 'ready', count: 2.25 }, { kind: 'ready', count: 2, extra: true },
  ]) {
    const label = JSON.stringify(input);
    const official = reference(schema + '\nx: #Switch & ' + label, ['export', '-e', 'x', '-']);
    assert.equal(validator.check(input), official.status === 0, label + '\n' + official.stderr);
  }
  assert.match(program.types('#Switch').declaration, /"kind": "off" \| "ready"/);
  assert.equal(program.jsonSchema('#Switch').properties.count.maximum, 3);
});

test('fixed length operands stay available to other expressions during analysis', () => {
  const source = '#D: {a: [1], payload: {text: "é"}, n: len(a)+1, ready: len(payload.text)>0, '
    + 'message: "\\(n) \\(ready)", bottom: len(a)==_|_}\nout: #D';
  const official = reference(source, ['export', '-e', 'out', '-']);
  assert.equal(official.status, 0, official.stderr);
  const program = load(source);
  const result = program.evaluate('out');
  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(result.value)), JSON.parse(official.stdout));
  assert.equal(program.compile('#D').check(result.value), true);
  assert.equal(program.jsonSchema('#D').properties.n.const, 2);

  const text = 'a'.repeat(130_000);
  const long = 'x: {text: ' + JSON.stringify(text) + ', count: len(text) + 1}';
  const longOfficial = reference(long, ['export', '-e', 'x', '-']);
  assert.equal(longOfficial.status, 0, longOfficial.stderr);
  const longResult = load(long).evaluate('x');
  assert.equal(longResult.ok, true);
  assert.equal(longResult.value.count, JSON.parse(longOfficial.stdout).count);

  const fields = Array.from({length: 1500}, (_, index) => 'k' + index + ':0').join(',');
  const projections = Array.from({length: 55}, (_, index) => 'n' + index + ':len(a)+1').join(',');
  const largeStruct = 'x:{a:close({' + fields + '}),' + projections + '}';
  const structOfficial = reference(largeStruct, ['export', '-e', 'x', '-']);
  assert.equal(structOfficial.status, 0, structOfficial.stderr);
  const structResult = load(largeStruct).evaluate('x');
  assert.equal(structResult.ok, true);
  assert.equal(structResult.value.n54, JSON.parse(structOfficial.stdout).n54);
});

test('live list folds requiring reevaluation fail explicitly', () => {
  const source = 'x: {s: [int], answer: or(s)} & {s:[2]}';
  const official = reference(source, ['export', '-e', 'x', '-']);
  assert.equal(official.status, 0, source + '\n' + official.stderr);
  assert.throws(() => load(source), (error) => error.diagnostic.code === 'unsupported', source);
});

test('qualified live length sources remain outside direct sibling completion', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cuerill-qualified-length-'));
  const schemaPath = join(directory, 'schema.cue');
  const dataPath = join(directory, 'input.json');
  try {
    writeFileSync(dataPath, '{"items": [1,2]}');
    for (const source of [
      'x: {items: [...int], count: len(x.items)}',
      'x: {key: "items", items: [...int], count: len(x[key])}',
    ]) {
      writeFileSync(schemaPath, source);
      const official = reference(undefined, ['export', '-d', 'x', schemaPath, dataPath]);
      assert.equal(official.status, 0, source + '\n' + official.stderr);
      assert.equal(JSON.parse(official.stdout).count, 0, source);
      assert.throws(() => load(source), (error) => error instanceof CueError && error.diagnostic.code === 'unsupported', source);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('folds requiring additional materialization remain explicit across aliases and slices', () => {
  for (const source of [
    'x: and(or([[1,"x"]])) | 99',
    'x: and(or([[1,"x"]])[:]) | 99',
    'x: and(or([[1,"x"]]) & [..._]) | 99',
    'x: and([or([[1,"x"]])][0]) | 99',
    'a: or([[1,"x"]]), x: and(a) | 99',
    'x: and(or([{a:[1,"x"]}]).a) | 99',
    'x: and(or([[[1,"x"]]])[0]) | 99',
    'x:and([1,"x"] | or([[1,"x"]])) | 99',
    'x:and(*[1,"x"] | or([[1,"x"]])) | 99',
    'x:and(*[1,"x"] | [[]]) | 99',
    'x:and(([1,"x"] | [[]]) & [1,"x"]) | 99',
    'x: and([1])==_|_ | 99',
  ]) {
    const official = reference(source, ['export', '-e', 'x', '-']);
    assert.notEqual(official.status, 0, source);
    assert.throws(() => load(source), (error) => error instanceof CueError && error.diagnostic.code === 'unsupported', source);
  }

  for (const expression of [
    'and([1,"x"]) | 99',
    'and(or([[1,2]])) | 99',
    'and(or([[1,>2]])) | 99',
    'and(or([[1,_|_,"x"]])) | 99',
    'and(or([[{k:1},{k:"x"}]])) | 99',
  ]) {
    const source = 'x: ' + expression;
    const official = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(official.status, 0, source + '\n' + official.stderr);
    assert.deepEqual(JSON.parse(load(source).exportJson('x')), JSON.parse(official.stdout), source);
  }
});

test('encoding/json text functions and decoders agree with official CUE', () => {
  const documents = [
    '', ' 1\n ', '1.0', '1e+2', '-0', 'null', 'false', '{}',
    '[1,{"name" \n : "value", "list":[true,null,[],{}]}]',
    '{ "x":1, "x":1 }', '{ "x":1, "x":2 }', '{"x":1,"\\u0078":2}',
    '{"__proto__":1,"#info":"public","new\\nline":1}',
    '{"x":', '{"x":1,}', '[1,]', '"a\\u003cb\\u003e"', '"\\uD83d\\uDE04"', '"\\ud800"',
    '"\\/"', '"\\u0000"', '"<>&\u2028\u2029"', '1true{} []', '01', '1e',
    '{"a" : [ {}, [], false ] }\r\n',
  ];
  for (const member of ['Valid', 'Compact', 'Indent', 'HTMLEscape', 'Unmarshal', 'UnmarshalStream']) {
    for (const document of documents) {
      const args = JSON.stringify(document) + (member === 'Indent' ? ', ">", "  "' : '');
      const source = 'import codec "encoding/json"\nx: codec.' + member + '(' + args + ')';
      const oracle = reference(source, ['export', '-e', 'x', '-']);
      const evaluated = load(source).evaluate('x');
      assert.equal(evaluated.ok, oracle.status === 0, source + '\n' + oracle.stderr);
      if (evaluated.ok) assert.deepEqual(JSON.parse(JSON.stringify(evaluated.value)), JSON.parse(oracle.stdout), source);
    }
  }

  for (const expression of [
    'json.Unmarshal("1.0") & float',
    'json.Unmarshal("1.0") & int',
    'json.Unmarshal("1") & int',
    'json.Unmarshal("1") & float',
    'json.UnmarshalStream("1.0 1")[0] & float',
    'json.Unmarshal("{\\"n\\":{\\"a\\":1}}") & {n:{b:2}}',
    'json.Unmarshal("{") | "fallback"',
    'json.UnmarshalStream("1 {") | "fallback"',
    'json.Compact("{") | "fallback"',
    'json.Indent("{", "", "  ") | "fallback"',
    'json.Valid(2) | "fallback"',
  ]) {
    const source = 'import "encoding/json"\nx: ' + expression;
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    const program = load(source);
    assert.equal(program.evaluate('x').ok, oracle.status === 0, expression + '\n' + oracle.stderr);
    if (oracle.status === 0) assert.deepEqual(JSON.parse(program.exportJson('x')), JSON.parse(oracle.stdout), expression);
  }

  for (const text of ['1E-400', '0.10000000000000001']) {
    const prefix = 'import "encoding/json"\nx: json.';
    const arg = JSON.stringify(text);
    const valid = prefix + 'Valid(' + arg + ')';
    const decoded = prefix + 'Unmarshal(' + arg + ')';
    assert.equal(reference(valid, ['export', '-e', 'x', '-']).stdout.trim(), 'true');
    assert.equal(load(valid).evaluate('x').value, true);
    assert.equal(reference(decoded, ['export', '-e', 'x', '-']).stdout.trim(), text);
    assert.equal(load(decoded).exportJson('x'), text);
    assert.equal(load(decoded).evaluate('x').error.code, 'unsupported');
  }
});

test('encoding/json marshaling matches official CUE bytes with authored field order and numeric spelling', () => {
  const expressions = [
    'json.Marshal({z:1, a:2, "10":1, "2":2, "0":0})',
    'json.Marshal({z:1, z:1, note?:string, a:2})',
    'json.Marshal({z:1, lazy:*{b:2,a:3}|{x:2}, a:0})',
    'json.Marshal({z:1,a:2} & {m:3,b:4})',
    'json.Marshal({m:3,b:4} & {z:1,a:2})',
    'json.Marshal({z:1,k?:2,y:3} & {m:1,k?:2,b:3})',
    'json.Marshal({z:1,k!:2,y:3} & {k:2,b:3})',
    'json.Marshal({z:1,y:3} & {y:3,a:4,z:1})',
    'json.Marshal({z:1,"\\U00010000":3} & {"\\uffff":2})',
    'json.Marshal({z:1,a:2}|{a:2,z:1})',
    'json.Marshal({z:1,a:b,b:2})',
    'json.Marshal(close({z:1,a:2}))',
    'json.Marshal({[string]:int})',
    'json.Marshal(["<>&\\u2028\\u2029","\\b\\f\\t\\n\\r\\u0000"])',
    'json.Marshal([1.0,1e2,1e-7,1.0000,0.0,-0.0,1.2e+1,1/2,0e+12,0x10,1.2K])',
    'json.Marshal([-0.0*3,0.0*-1,0.0/-2,-0.0+-0.0])',
    'json.Marshal([1,...int])',
    'json.MarshalStream([1,{z:1,a:2},...int])',
    'json.MarshalStream(*[]|[1])',
    'json.MarshalStream([{}]|[{}])',
    'json.Marshal({x!:1}) | "fallback"',
    'json.Marshal({x:int}) | "fallback"',
    'json.MarshalStream([int]) | "fallback"',
    'json.MarshalStream({x:1}) | "fallback"',
    'json.Marshal({z:1,a:2}|{z:3,a:4}) | "fallback"',
    'json.Marshal(json.Unmarshal("{\\"z\\":1,\\"a\\":2}"))',
  ];
  for (const expression of expressions) {
    const source = 'import "encoding/json"\nx: ' + expression;
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(oracle.status, 0, source + '\n' + oracle.stderr);
    const evaluated = load(source).evaluate('x');
    assert.equal(evaluated.ok, true, source);
    assert.equal(evaluated.value, JSON.parse(oracle.stdout), source);
  }

  for (const expression of ['json.Marshal(a & b)', 'json.MarshalStream([a,b])', 'json.Marshal([a,[b]])']) {
    const source = 'import "encoding/json"\na: {z:1,a:2}\nb: {m:3,b:4}\nx: ' + expression;
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(oracle.status, 0, oracle.stderr);
    assert.equal(load(source).evaluate('x').value, JSON.parse(oracle.stdout), expression);
  }
});

test('marshaling keeps canonical export independent and rejects unproven spellings or field order', () => {
  const program = load('import "encoding/json"\na: {"10":1,"2":2,z:3,b:4}\nx: json.Marshal(a)');
  assert.equal(program.exportJson('a'), '{"10":1,"2":2,"b":4,"z":3}');
  assert.equal(program.evaluate('x').value, '{"10":1,"2":2,"z":3,"b":4}');

  for (const expression of ['json.Marshal(1.0 & 1.00)', 'json.Marshal({n:{z:1,a:2}} & {n:{m:3,b:4}})']) {
    const source = 'import "encoding/json"\nx: ' + expression;
    assert.equal(reference(source, ['export', '-e', 'x', '-']).status, 0, expression);
    assert.throws(() => load(source), (error) => error.diagnostic.code === 'unsupported', expression);
  }

  const oversized = 'import "encoding/json"\nimport "strings"\nx: json.Marshal(strings.Repeat("\\u0000", 200000))';
  assert.throws(() => load(oversized), (error) => error.diagnostic.code === 'limit');
});

test('encoding/json.Validate shares final CUE validation for typed JSON and authored schemas', () => {
  const cases = [
    ['{}', '{x:int}'],
    ['{}', '{x!:int}'],
    ['{}', '{x:1|2}'],
    ['{}', '{x!:*1|int}'],
    ['{}', '{n:{x!:int}}'],
    ['{}', '{n?:{x!:int}}'],
    ['{}', '{n:[int, {x!:int}]}'],
    ['{}', '{n:[int, ...{x!:int}]}'],
    ['{}', '{x!:int}|{y!:int}'],
    ['{}', '*{x!:int}|{y:int}'],
    ['{}', '{x!:int}|{x!:int}'],
    ['{}', '{x!:int}|{x!:string}'],
    ['{}', '{x!:int,[=~"^z"]:int}|{x!:int,[=~"^z"]:int}'],
    ['{}', 'close({x!:int,[=~"^z"]:int})|close({x!:int,[=~"^z"]:int})'],
    ['{}', '{x!:int,#T:int}|{x!:int,#T:string}'],
    ['{}', '{n:[{x!:int}]|[{x!:int}]}'],
    ['{}', '{n:[{x!:int}]|[{y!:int}]}'],
    ['{}', '{a:1&2}|{b!:int}'],
    ['{}', '{#T:{n!:int}}'],
    ['{}', '{#T:{n:1&2}}'],
    ['{}', '{x?:_|_}'],
    ['{"tag":"a"}', '{tag:"a",x!:int}|{tag:"b",x!:int}'],
    ['{"x":2}', 'close({x?:int})'],
    ['{"x":2}', 'close({})'],
    ['[1]', '[int,...int]'],
    ['[]', '[int,...int]'],
    ['1.0', 'int'],
    ['1.0', 'float'],
    ['1', 'float'],
    ['{"n":1,"n":1}', '_'],
    ['{"n":1,"n":2}', '_'],
    ['{"n":1,}', '_'],
    ['{}', '{a:int,b:a}'],
    ['{"a":1}', '{a:int,b:a}'],
    ['{}', '{a!:int,b:a}'],
    ['{"n":3,"x":2}', '{n:int,x:>n}'],
    ['{"n":3,"x":4}', '{n:int,x:>n}'],
    ['{"x":"bad"}', '{n:int,x:>n}'],
    ['{"x":1,"m":2}', '{n:int,m:int,x:>n & >m}'],
    ['{"x":1}', '{n:number|string,x:>n}'],
    ['{}', '{n:list.MinItems(2) & [...int]}'],
    ['{}', '{n:list.Contains(2) & [1,...int]}'],
    ['[1,1]', 'list.UniqueItems|[1,1]'],
    ['[1]', 'list.Contains(2)|list.Contains(3)'],
    ['{"id":"a","next":{"id":"b"}}', '#Node'],
    ['{"id":"a","next":{}}', '#Node'],
  ];

  for (const [data, schema] of cases) {
    const imports = schema.includes('list.') ? 'import ("encoding/json"\n"list")' : 'import "encoding/json"';
    const definition = schema === '#Node' ? '\n#Node: {id!:string, next?:#Node}' : '';
    const call = 'json.Validate(' + JSON.stringify(data) + ', ' + schema + ')';
    const source = imports + definition + '\nx: ' + call;
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    const result = load(source).evaluate('x');
    assert.equal(result.ok, oracle.status === 0, source + '\n' + oracle.stderr);
    if (result.ok) assert.equal(result.value, true, source);

    const fallback = load(imports + definition + '\nx: *(' + call + ') | false').evaluate('x');
    assert.equal(fallback.value, oracle.status === 0, source);
  }
});

test('partial json.Validate shares typed decoding and final validation with compiled checks and completion', () => {
  const cases = [
    ['{qty!:int}', ['{}', '{"qty":1}', '{"qty":1.0}', '{"qty":"2"}', '{"qty":1,"qty":2}', '{"qty":2,"qty":2}', 'bad']],
    ['close({n:{x!:int}})', ['{}', '{"extra":1}', '{"n":{"x":1}}', '{"n":{}}', '{"n":{"x":1,"extra":2}}']],
    ['{qty:int}', ['{}', 'null', '{"qty":1}']],
    ['float', ['1', '1.0', '1e0']],
    ['{tag:"a",x!:int}|{tag:"b",y!:int}', ['{}', '{"tag":"a"}', '{"tag":"a","x":1}', '{"tag":"b","y":2}']],
    ['[{x!:int},...int]', ['[{}]', '[{"x":1}]', '[{"x":1},3]', '[{"x":1},{}]']],
    ['{lower:int,val:>lower}', ['{}', '{"lower":4,"val":5}', '{"lower":4,"val":2}', '{"val":"works until bound exists"}']],
    ['{a:int,b:a}', ['{}', '{"a":1,"b":2}', '{"a":1,"b":1}']],
    ['#Node', ['{"id":"a","next":{"id":"b"}}', '{"id":"a","next":{}}']],
    ['{x!:json.Validate({y!:int})}', ['{"x":"{\\"y\\":1}"}', '{"x":"{}"}', '{"x":"{\\"y\\":\\"bad\\"}"}', '{"x":"no"}']],
    ['string', ['"\\ud800"', '"\\uD83D\\uDE04"', '"\\/"']],
  ];
  for (const [schema, documents] of cases) {
    const recursive = schema === '#Node' ? '\n#Node: {id!:string, next?:#Node}' : '';
    const source = 'import "encoding/json"' + recursive + '\n#Envelope: {doc!: json.Valid & json.Validate(' + schema + ')}';
    const program = load(source);
    const compiled = program.compile('#Envelope');
    for (const doc of documents) {
      const data = {doc};
      const config = source + '\nx: #Envelope & ' + JSON.stringify(data);
      const oracle = reference(config, ['export', '-e', 'x', '-']);
      const expected = oracle.status === 0;
      assert.equal(compiled.check(data), expected, config + '\n' + oracle.stderr);
      assert.equal(compiled.validate(data).ok, expected, config);
      assert.equal(program.complete('#Envelope', data).ok, expected, config);
      assert.equal(load(config).evaluate('x').ok, expected, config);
    }
  }

  const listSource = 'import ("encoding/json"\n"list")\nx: list.MatchN(["{}", "{\\"y\\":\\"bad\\"}"], 1, json.Validate({y!:int}))';
  const oracle = reference(listSource, ['export', '-e', 'x', '-']);
  assert.equal(oracle.status, 0, oracle.stderr);
  assert.equal(load(listSource).evaluate('x').value, JSON.parse(oracle.stdout));
});

test('partial json.Validate shares work budgets and preserves structured errors', () => {
  const program = load([{file:'record.cue', text:'import "encoding/json"\n#Envelope: {doc!: json.Validate([...int])}\n#Batch: [...#Envelope]'}]);
  const validator = program.compile('#Envelope');
  const oversizedExponent = {doc:'[1e-1025]'};
  assert.equal(validator.check(oversizedExponent), false);
  const result = validator.validate(oversizedExponent);
  assert.equal(result.error.code, 'limit');
  assert.deepEqual(result.error.path, ['doc']);
  assert.ok(result.error.sources.some(({file,line}) => file === 'record.cue' && line === 2));
  assert.equal(program.complete('#Envelope', oversizedExponent).error.code, 'limit');

  const documents = Array.from({length:150}, () => ({doc:JSON.stringify(Array.from({length:1000}, () => 0))}));
  const batch = program.compile('#Batch');
  assert.equal(batch.check(documents), false);
  assert.equal(batch.validate(documents).error.code, 'limit');
  assert.equal(program.complete('#Batch', documents).error.code, 'limit');
  assert.throws(() => program.jsonSchema('#Envelope'), (error) => error.diagnostic.code === 'unsupported');
  assert.ok(program.types('#Envelope').runtimeOnly.includes('JSON text schema validation'));
});

test('encoding/json.Validate reports unsupported and bounded cases explicitly', () => {
  const importJson = 'import "encoding/json"\nx: ';
  const wide = JSON.stringify(Array.from({ length: 35_000 }, () => 0));
  assert.throws(() => load(importJson + 'json.Validate(' + JSON.stringify(wide) + ', [...int])'),
    (error) => error.diagnostic.code === 'limit' && error.diagnostic.sources[0].line >= 1);
  const exact = importJson + 'json.Validate("9007199254740993", number)';
  assert.equal(reference(exact, ['export', '-e', 'x', '-']).status, 0);
  assert.equal(load(exact).evaluate('x').value, true);
});

test('encoding/json.Valid is a bounded reusable validator', () => {
  const schema = 'import "encoding/json"\n#Request: {body!: json.Valid, copy?: json.Valid()}\n#Batch: [...#Request]';
  const program = load(schema);
  const validator = program.compile('#Request');
  for (const input of [
    { body: '{"a": 1}', copy: '[]' }, { body: '1e99999' }, { body: '"\\ud800"' },
    { body: 'not json' }, { body: 'true', copy: 'bad' }, { body: 1 }, {},
  ]) {
    const source = schema + '\nx: #Request & ' + JSON.stringify(input);
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    const expected = oracle.status === 0;
    assert.equal(validator.check(input), expected, source + '\n' + oracle.stderr);
    assert.equal(validator.validate(input).ok, expected, source);
    assert.equal(program.complete('#Request', input).ok, expected, source);
    assert.equal(load(source).evaluate('x').ok, expected, source);
  }
  for (const depth of [10_000, 10_001]) {
    const text = '['.repeat(depth) + ']'.repeat(depth);
    const source = 'import "encoding/json"\nx: json.Valid(' + JSON.stringify(text) + ')';
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(oracle.status, 0, oracle.stderr);
    assert.equal(load(source).evaluate('x').value, JSON.parse(oracle.stdout), String(depth));
  }

  const deep = '['.repeat(100) + '0' + ']'.repeat(100);
  assert.throws(() => load('import "encoding/json"\nx: json.Unmarshal(' + JSON.stringify(deep) + ')'),
    (error) => error.diagnostic.code === 'limit');

  const doc = '"' + 'a'.repeat(65_000) + '"';
  const batch = program.compile('#Batch');
  const input = Array.from({ length: 40 }, () => ({ body: doc }));
  assert.equal(batch.check(input), false);
  assert.equal(batch.validate(input).error.code, 'limit');
  assert.equal(program.complete('#Batch', input).error.code, 'limit');
  assert.throws(() => program.jsonSchema('#Request'), (error) => error.diagnostic.code === 'unsupported');
  assert.ok(program.types('#Request').runtimeOnly.includes('JSON text validity'));
});

test('native strings calls agree with CUE for Unicode, counting, splitting and replacement', () => {
  const cases = [
    's.Contains("é🙂", "🙂")', 's.HasPrefix("abc","z")', String.raw`s.HasSuffix("a\n", "a")`,
    's.MinRunes("é🙂",2)', 's.MinRunes("é🙂",3)', 's.MaxRunes("é",1)', 's.MaxRunes("🙂",1)',
    's.MaxRunes("",-1)', 's.MinRunes("",-1)', 's.MinRunes("abc",2.0) | 7',
    's.TrimPrefix("aba","a")', 's.TrimSuffix("aba","a")',
    's.TrimSpace("\\u0085 x \\ufeff")', 's.TrimSpace("\\u1680 x \\u2000 \\u3000")',
    's.Runes("é🙂")', 's.Runes("")', 's.Split("é🙂","")', 's.Split("", "")',
    's.Split("a,b,", ",")', 's.Split("x||y||","||")[1]',
    's.Join(["a","b"], "|")', 's.Join(["a",...string], "|")', 's.Join([*"a"|"b"], "|")', 's.Join([string], "|") | 9',
    's.Join(and([["a","b"]]),"-") | 9', 's.Join([and(["a"])],"-")', 's.TrimSpace(and([" a "]))',
    's.Count("é🙂","")', 's.Count("aaa","aa")', 's.Index("é🙂a","a")', 's.LastIndex("é🙂é","é")',
    's.Index("é🙂","x")', 's.LastIndex("é🙂","")', 's.Index("é🙂","")',
    's.Replace("é🙂","","-",-1)', 's.Replace("é🙂","","-",2)', 's.Replace("aaa","a","xy",2)',
    's.Replace("aaa","a","xy",0)', 's.Repeat("xxx",2)', 's.Repeat("xxx",-1) | 42',
    's.HasPrefix(*"abc"|"xyz","a")', 's.Contains("abc"|"axy","a") | 42',
    's.Contains(and(["abc"]),"a")', 's["Contains"]("abc","a")', 's."HasPrefix"("abc","a")',
    '*(s.MinRunes(3) & s.MaxRunes(2)) | 11',
  ];
  for (const expression of cases) {
    const source = 'import s "strings"\nx: ' + expression;
    const official = reference(source, ['export', '-e', 'x', '-']);
    const result = load(source).evaluate('x');
    assert.equal(result.ok, official.status === 0, source + '\n' + official.stderr);
    if (result.ok) assert.deepEqual(JSON.parse(JSON.stringify(result.value)), JSON.parse(official.stdout), source);
  }
});

test('strings validators preserve defaults and agree with CUE across completion and schema projections', async () => {
  const schema = String.raw`
import s "strings"
#Record: {
  label!: s.HasPrefix("🙂") & s.HasSuffix("z") & s.MinRunes(3) & s.MaxRunes(5)
  tag: *"pre.a+end" | (s.Contains(".a+") & s.HasSuffix("end"))
  anchored?: s.HasPrefix("x") & =~"^x[a-z]+$"
}
#Impossible: s.MinRunes(4) & s.MaxRunes(2)
`;
  const program = load([{ file: 'strings.cue', text: schema }]);
  const { check, validate } = program.compile('#Record');
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const ajv = new Ajv2020({ strict: true, ownProperties: true });
  const projected = ajv.compile(program.jsonSchema('#Record'));
  const inputs = [
    { label: '🙂éz' }, { label: '🙂éz' }, { label: '🙂🙂🙂🙂z' },
    { label: '🙂🙂🙂🙂🙂z' }, { label: '🙂z' }, { label: '🙂éz\n' },
    { label: 'é🙂z' }, { label: '🙂éz', tag: 'a+end' }, { label: '🙂éz', tag: 'x.a+end' },
    { label: '🙂éz', tag: 'x.a+end\n' }, { label: '🙂éz', anchored: 'xyz' },
    { label: '🙂éz', anchored: 'x1' }, { label: 42 },
  ];
  const directory = mkdtempSync(join(tmpdir(), 'cuerill-strings-oracle-'));
  const schemaPath = join(directory, 'schema.cue');
  const dataPath = join(directory, 'input.json');
  try {
    writeFileSync(schemaPath, schema);
    for (const input of inputs) {
      writeFileSync(dataPath, JSON.stringify(input));
      const official = reference(undefined, ['export', '-d', '#Record', schemaPath, dataPath]);
      const label = JSON.stringify(input) + '\n' + official.stderr;
      const result = program.complete('#Record', input);
      assert.equal(result.ok, official.status === 0, label);
      const completed = { tag: 'pre.a+end', ...input };
      assert.equal(check(completed), official.status === 0, label);
      assert.equal(projected(completed), official.status === 0, label);
      if (result.ok) assert.deepEqual(JSON.parse(JSON.stringify(result.value)), JSON.parse(official.stdout), label);
    }

    const bad = validate({ label: '🙂z', tag: 'pre.a+end' });
    assert.equal(bad.ok, false);
    assert.deepEqual(bad.error.path, ['label']);
    assert.ok(bad.error.sources.some(({ file, line }) => file === 'strings.cue' && line === 4));
    assert.match(program.types('#Record').declaration, /"label": string/);
    assert.ok(program.types('#Record').runtimeOnly.includes('string rune bounds'));
    assert.ok(program.types('#Record').runtimeOnly.includes('string content constraints'));
    assert.equal(ajv.compile(program.jsonSchema('#Impossible'))('abc'), false);
    assert.equal(program.compile('#Impossible').check('abc'), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('strings alias visibility agrees with CUE across files', () => {
  const main = 'package root\nimport s "strings"\nx: s.TrimSpace("  a  ")';
  const directory = mkdtempSync(join(tmpdir(), 'cuerill-strings-scope-'));
  const first = join(directory, 'first.cue');
  const second = join(directory, 'second.cue');
  try {
    writeFileSync(first, main);
    for (const [side, expected] of [
      ['package root\ns: {data: 7}\ny: s.data', true],
      ['package root\ny: s.Contains("a","a")', false],
    ]) {
      writeFileSync(second, side);
      const official = reference(undefined, ['export', first, second]);
      assert.equal(official.status === 0, expected, official.stderr);
      const files = [{ file: 'first.cue', text: main }, { file: 'second.cue', text: side }];
      if (expected) assert.deepEqual(JSON.parse(load(files).exportJson()), JSON.parse(official.stdout));
      else assert.throws(() => load(files), (error) => error instanceof CueError && error.diagnostic.code === 'reference');
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('list transformations agree with CUE on present entries, defaults and bounds', () => {
  const expressions = [
    'l.Concat([[1,...int],[2],[]])',
    'l.Concat([[*1|2]]) & [2]',
    'l.Concat([*[1]|[2]])',
    'l.Concat([[1]|[2]]) | 9',
    'l.Concat([[1],2]) | 9',
    'l.Reverse([1,2,...int])',
    'l.Reverse(*[1,2]|[3])',
    'l.Reverse([1]|[2]) | 9',
    'l.Reverse([int,1]) & [1,2]',
    'l.Reverse([*1|2]) & [2]',
    'l.Take([1,2,...int],4)',
    'l.Take([1,2],0)',
    'l.Take([1,2],-1) | 9',
    'l.Take([1,2],1.0) | 9',
    'l.Take([1,_|_],1) | 9',
    'l.Drop([1,2,...int],1)',
    'l.Drop([1,2,...int],4)',
    'l.Drop([1,2],-1) | 9',
    'l.Drop([_|_,1],1) | 9',
    'l.Slice([1,2,3],1,2)',
    'l.Slice([1,2,...int],1,2)',
    'l.Slice([1,2],2,2)',
    'l.Slice([1,2],2,1) | 9',
    'l.Slice([1,2],-1,1) | 9',
    'l.Slice([1,2,...int],0,3) | 9',
    'l.Repeat([int],2) & [1,2]',
    'l.Repeat([*1|2],2) & [2,2]',
    'l.Repeat([1,...int],2)',
    'l.Repeat([],2)',
    'l.Repeat([1],-1) | 9',
    'l.FlattenN([1,[[2,3],[]],[4]],1)',
    'l.FlattenN([1,[[2,3],[]],[4]],-1)',
    'l.FlattenN([1,[2,...int],...int],1)',
    'l.FlattenN([*[1]|2],1)',
    'l.FlattenN([[1]|[2]],1) & [[1]]',
    'l.FlattenN([[*1|2]],0) & [[2]]',
    'l.FlattenN([*1|2],1) & [2]',
    'l.FlattenN([1,int,[2]],-1) & [1,3,2]',
    'l.FlattenN([{m:_|_}],0) | 9',
    'l.SortStrings(["𐀀","","é","a","","a"])',
    'l.SortStrings([*"a"|"c","b"])',
    'l.SortStrings([string,"a"]) | 9',
    'l["Reverse"]([1,2])',
    'and(l.Reverse([1,2])) | 99',
  ];
  for (const expression of expressions) {
    const source = 'import l "list"\nx: ' + expression;
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    const actual = load(source).evaluate('x');
    assert.equal(actual.ok, oracle.status === 0, source + '\n' + oracle.stderr);
    if (actual.ok) assert.deepEqual(JSON.parse(JSON.stringify(actual.value)), JSON.parse(oracle.stdout), source);
  }
});


test('mixed-kind folds of transformed lists fail explicitly when CUE defers the conflict', () => {
  for (const expression of [
    'and(l.Reverse([1,"x"])) | 99',
    'and(l.Reverse(or([[1,2.0]]))) | 99',
    'and(l.FlattenN([[1,"x"]],1)) | 99',
    'and(l.Concat([[1],["x"]])) | 99',
  ]) {
    const source = 'import l "list"\nx: ' + expression;
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    assert.notEqual(oracle.status, 0, source);
    assert.match(oracle.stderr, /incomplete value/);
    assert.throws(
      () => load(source),
      (error) => error instanceof CueError && error.diagnostic.code === 'unsupported',
      source,
    );
  }
});

test('full list predicates agree with CUE on length, UTF-8 order and typed equality', () => {
  const expressions = [
    'l.MinItems([int],1)', 'l.MinItems([1,...int],2)', 'l.MinItems([_|_],1) | 9',
    'l.MinItems([1|2],1)', 'l.MinItems([], -1)', 'l.MaxItems([1,...int],0)',
    'l.MaxItems([], -1)', 'l.MaxItems([], 0.0) | 9', 'l.MaxItems([],0,0) | 9',
    'l.IsSortedStrings(["a","","𐀀"])', 'l.IsSortedStrings(["a","a"])', 'l.IsSortedStrings([])',
    'l.IsSortedStrings(["𐀀",""])', 'l.IsSortedStrings(["a",...string])', 'l.IsSortedStrings([1]) | 9',
    'l.Contains([1,...int],1)', 'l.Contains([1],1.0)', 'l.Contains([1],_|_) | 9',
    'l.Contains([1],int) | 9', 'l.Contains([1],1|2) | 9', 'l.Contains([{x:1}],{x:1,a?:2})',
    'l.Contains([[1,...int]],[1,...string])', 'l.Contains([[1]],[1.0])', 'l.Contains([{x:1}],{x:1.0})',
    'l.UniqueItems([])', 'l.UniqueItems([int])', 'l.UniqueItems([1,1.0])', 'l.UniqueItems([1.0,1.00])',
    'l.UniqueItems([{a:1,b:2},{b:2,a:1}])', 'l.UniqueItems([{a:1},{a:1.0}])',
    'l.UniqueItems([[1,...int],[1,...string]])', 'l.UniqueItems([*1|2,1])', 'l.UniqueItems([_|_]) | 9',
  ];
  for (const expression of expressions) {
    const source = 'import l "list"\nx: ' + expression;
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    const actual = load(source).evaluate('x');
    assert.equal(oracle.status, 0, source + '\n' + oracle.stderr);
    assert.equal(actual.ok, true, source);
    assert.equal(actual.value, JSON.parse(oracle.stdout), source);
  }
});

test('list-produced contracts agree with CUE across completion and projections', async () => {
  const schema = `
import l "list"
#Record: {
  pair!: l.Concat([[int], [string]]) & l.Reverse([string, int])
  count: l.Take([2, 3], 1)
}
`;
  const program = load([{ file: 'list.cue', text: schema }]);
  const validator = program.compile('#Record');
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const projected = new Ajv2020({ strict: true, ownProperties: true }).compile(program.jsonSchema('#Record'));
  const directory = mkdtempSync(join(tmpdir(), 'cuerill-list-oracle-'));
  const schemaPath = join(directory, 'schema.cue');
  const dataPath = join(directory, 'input.json');
  try {
    writeFileSync(schemaPath, schema);
    for (const input of [{ pair: [42, 'x'] }, { pair: [0, ''], count: [2] }, { pair: [1] }, { pair: ['x', 1] }, { pair: [1, 'x'], count: [3] }, {}]) {
      writeFileSync(dataPath, JSON.stringify(input));
      const oracle = reference(undefined, ['export', '-d', '#Record', schemaPath, dataPath]);
      const completed = program.complete('#Record', input);
      assert.equal(completed.ok, oracle.status === 0, JSON.stringify(input) + '\n' + oracle.stderr);
      const candidate = { count: [2], ...input };
      assert.equal(validator.check(candidate), completed.ok);
      assert.equal(validator.validate(candidate).ok, completed.ok);
      assert.equal(projected(candidate), completed.ok);
      if (completed.ok) assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), JSON.parse(oracle.stdout));
    }
    assert.match(program.types('#Record').declaration, /"pair": \[number, string\]/);
    const invalid = validator.validate({ pair: ['wrong', 'x'], count: [2] });
    assert.equal(invalid.ok, false);
    assert.deepEqual(invalid.error.path, ['pair', 0]);
    assert.ok(invalid.error.sources.some(({ file }) => file === 'list.cue'));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('list calls respect file-local aliases and reject unsupported use or excessive expansion', () => {
  const sources = [
    { file: 'first.cue', text: 'package config\nimport l "list"\na: l.Take([1,2],1)' },
    { file: 'second.cue', text: 'package config\nimport ls "list"\nb: ls.Drop([1,2],1)' },
  ];
  const program = load(sources, { resolveImport() { assert.fail('standard-library names resolve internally'); } });
  assert.deepEqual(JSON.parse(program.exportJson()), { a: [1], b: [2] });
  assert.throws(
    () => load([sources[0], { file: 'second.cue', text: 'package config\nb: l.Drop([1,2],1)' }]),
    (error) => error instanceof CueError && error.diagnostic.code === 'reference',
  );

  for (const expression of [
    'l.Sort([1], int)', 'l.UniqueItems([<1, <1])', 'l.Contains([{a:1}],{a:<1})', 'l.Take(and([[1,2]]),1)',
    'l.SortStrings([and(["a"]), "b"])',
  ]) {
    assert.throws(
      () => load('import l "list"\nx: ' + expression),
      (error) => error instanceof CueError && error.diagnostic.code === 'unsupported',
      expression,
    );
  }

  for (const expression of [
    'l.Repeat([1,2],9007199254740991)',
  ]) {
    assert.throws(
      () => load('import l "list"\nx: ' + expression),
      (error) => error instanceof CueError && error.diagnostic.code === 'limit',
      expression,
    );
  }
});

test('list length validators distinguish constraints, present entries and later conjuncts', () => {
  const expressions = [
    'l.MinItems(0)', 'l.MaxItems(0)', 'l.MaxItems(-1)',
    'l.MinItems(3) & l.MaxItems(2)',
    'l.MinItems(0) & [...int]', 'l.MinItems(2) & [1,...int]', 'l.MaxItems(0) & [1,...int]',
    'l.MinItems(2) & [1,...int] & [1,2]', '[1,2] & ([1,...int] & l.MinItems(2))',
    '(l.MinItems(2) & [1,...int] | 9) & [1,2]',
    '*(l.MinItems(2) & [1,...int]) | [8,9]',
    '(*(l.MinItems(2) & [1,...int]) | [8,9]) & [1,2]',
    '*(l.MinItems(3) & l.MaxItems(2)) | 9',
    '(*(l.MinItems(2)&[1,...int]) | *9) | 99',
    '((l.MinItems(2)&[1,...int]) | *8) | 9',
    '((l.MinItems(2)&[1,...int]) | *8) | (*9 | 10)',
    '*(*(l.MinItems(2)&[1,...int]) | 8) | 9',
    '(*(l.MinItems(2)&[1,...int]) | *9) | 9',
    '(*(l.MinItems(2)&[1,...int]) | *9) & 9',
    'l.FlattenN([[[[1,...int]&l.MinItems(2)]]],-1) | 9',
    '(*[1] | [2,3]) & l.MinItems(2)',
    'l.MinItems(*2|3) & [1,2]', 'l.MinItems(2|3) & [1,2] | 9', 'l.MinItems(2.0) & [1,2] | 9',
    'l.MinItems(-1) & []', 'l.MaxItems(-1) & [] | 9', 'l.MaxItems(0) & [...int]',
    '[l.MinItems(2) & [1,...int]] | 9',
    '[[l.MinItems(2) & [1,...int]]] | 9',
    '[[l.MaxItems(0) & [1,...int]]] | 9',
    '{a?: l.MinItems(2) & [1,...int]} | 9',
    '{a!: l.MinItems(2) & [1,...int]} | 9',
    'len(l.MinItems(2)) | 9', 'len(l.MinItems(2)&[1,...int])',
    'len(l.MinItems(2)&[1])', 'len(*(l.MinItems(2)&[1,...int]) | [8,9])',
    '(*(l.MinItems(2)&[1,...int]) | [8,9])[0]',
    '(*(l.MinItems(2)&[1,...int]) | [8,9])[0:1]',
    '(*(l.MinItems(2)&[1,...int]) | 9)+1',
    '!(*(l.MinItems(2)&[1,...int]) | true)',
    '[for v in (*(l.MinItems(2)&[1,...int]) | [8,9]) {v}]',
    '(l.MinItems(2)&[1,...int])[0]', '(l.MinItems(2)&[1,...int])[0:1]',
    '(l.MinItems(0))[0:0] | 9', '[for v in l.MinItems(0) {v}] | 9',
    'l.Take(l.MinItems(2),1) | 9', 'l.Reverse(l.MinItems(2)&[1,...int]) | 9',
    '(l.MinItems(2)&[1,...int]) == _|_',
    'l["MinItems"](1) & [1]', 'l.Concat([l.MinItems(0)]) | 9',
  ];
  for (const expression of expressions) {
    const source = 'import l "list"\nx: ' + expression;
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    const actual = load(source).evaluate('x');
    assert.equal(actual.ok, oracle.status === 0, source + '\n' + oracle.stderr);
    if (actual.ok) assert.deepEqual(JSON.parse(JSON.stringify(actual.value)), JSON.parse(oracle.stdout), source);
  }

  const source = 'import (\n"list"\n"strings"\n)\nx: strings.Join(list.MinItems(2) & ["a",...string], ",") | 9';
  const oracle = reference(source, ['export', '-e', 'x', '-']);
  assert.equal(oracle.status, 0, oracle.stderr);
  assert.equal(load(source).exportJson('x'), oracle.stdout.trim());
});

test('list length contracts agree with official CUE on external data and schema projection', async () => {
  const schema = `
import "list"
#Record: {
  entries!: [1, ...int] & list.MinItems(2) & list.MaxItems(3)
  loose!: list.MinItems(1)
  labels: *["go"] | (list.MinItems(1) & list.MaxItems(2) & [...string])
  empty?: list.MaxItems(0)
}
#Never: list.MinItems(4) & list.MaxItems(1)
#Huge: list.MinItems(9007199254740991)
#Candidate: (list.MinItems(2) & [1,...int]) | [9]
#Fallback: *(list.MinItems(2) & [1,...int]) | [9]
`;
  const program = load([{ file: 'bounds.cue', text: schema }]);
  const compiled = program.compile('#Record');
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const ajv = new Ajv2020({ strict: true, strictTuples: false, ownProperties: true });
  const jsonSchema = program.jsonSchema('#Record');
  const projected = ajv.compile(jsonSchema);
  const directory = mkdtempSync(join(tmpdir(), 'cuerill-list-length-oracle-'));
  const schemaPath = join(directory, 'schema.cue');
  const dataPath = join(directory, 'input.json');
  try {
    writeFileSync(schemaPath, schema);
    const valid = { entries: [1,2], loose: [true] };
    for (const input of [
      valid,
      { ...valid, entries: [1,2,3], labels: ['a','b'], empty: [] },
      { ...valid, entries: [1] },
      { ...valid, entries: [1,2,3,4] },
      { ...valid, entries: [1,'2'] },
      { ...valid, entries: [3,2] },
      { ...valid, loose: [] },
      { ...valid, loose: [null, { p: false }] },
      { ...valid, loose: 'text' },
      { ...valid, labels: [] },
      { ...valid, labels: ['a','b','c'] },
      { ...valid, empty: [null] },
    ]) {
      writeFileSync(dataPath, JSON.stringify(input));
      const oracle = reference(undefined, ['export', '-d', '#Record', schemaPath, dataPath]);
      const result = program.complete('#Record', input);
      const context = JSON.stringify(input) + '\n' + oracle.stderr;
      const candidate = { labels: ['go'], ...input };
      assert.equal(result.ok, oracle.status === 0, context);
      assert.equal(compiled.check(candidate), result.ok, context);
      assert.equal(compiled.validate(candidate).ok, result.ok, context);
      assert.equal(projected(candidate), result.ok, context);
      if (result.ok) assert.deepEqual(JSON.parse(JSON.stringify(result.value)), JSON.parse(oracle.stdout), context);
    }

    assert.equal(program.exportJson('#Fallback'), '[9]');
    for (const input of [[1, 2], [1], [9]]) {
      // CUE accepts a list at the root via an expression. Data files are object-shaped.
      const source = schema + '\nx: #Candidate & ' + JSON.stringify(input);
      const oracle = reference(source, ['export', '-e', 'x', '-']);
      const result = program.complete('#Candidate', input);
      assert.equal(result.ok, oracle.status === 0, source + '\n' + oracle.stderr);
      assert.equal(program.compile('#Candidate').check(input), result.ok);
    }

    const bad = compiled.validate({ ...valid, entries: [1], labels: ['go'] });
    assert.equal(bad.ok, false);
    assert.deepEqual(bad.error.path, ['entries']);
    assert.ok(bad.error.sources.some(({ file, line }) => file === 'bounds.cue' && line === 4));
    const type = program.types('#Record');
    assert.ok(type.runtimeOnly.includes('list length bounds'));
    assert.match(type.declaration, /"entries": \[1, \.\.\.\(number\)\[\]\]/);
    assert.equal(jsonSchema.properties.entries.minItems, 2);
    assert.equal(jsonSchema.properties.entries.maxItems, 3);
    assert.equal(program.evaluate('#Never').error.code, 'incomplete');
    assert.equal(program.compile('#Never').check([]), false);
    assert.equal(ajv.compile(program.jsonSchema('#Never'))([]), false);
    assert.match(program.types('#Never').declaration, / = never;/);
    assert.equal(program.compile('#Huge').check([]), false);
    assert.equal(program.complete('#Huge', []).ok, false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('list length unification projects consistent commutative and idempotent constraints', () => {
  const schema = `
import "list"
#A: (list.MinItems(2) & list.MaxItems(4)) & ([1,...int] & list.MinItems(3))
#B: ([1,...int] & list.MinItems(3)) & (list.MaxItems(4) & list.MinItems(2))
#C: #A & #A
`;
  const program = load(schema);
  const a = program.jsonSchema('#A');
  for (const name of ['#B', '#C']) assert.deepEqual(program.jsonSchema(name), a);
  for (const input of [[1,2], [1,2,3], [1,2,3,4], [1,2,3,4,5]]) {
    for (const name of ['#A', '#B', '#C']) {
      const oracle = reference(schema + '\nx: ' + name + ' & ' + JSON.stringify(input), ['export', '-e', 'x', '-']);
      assert.equal(program.compile(name).check(input), oracle.status === 0, name + JSON.stringify(input) + '\n' + oracle.stderr);
    }
  }
});

test('reviving a bounded list preserves validation and surfaces ambiguous inherited defaults', () => {
  const schema = `
import l "list"
#S: ({a:l.MinItems(2)&[1,...int], x:1} | *{a:[1,...int], x:2}) | ({a:[1,...int], x:3} | *{a:[1,...int],x:4})
`;
  const program = load(schema);

  const short = reference(schema + '\nr: #S & {a:[1]}', ['export', '-e', 'r', '-']);
  assert.equal(short.status, 0, short.stderr);
  const unchanged = program.complete('#S', { a: [1] });
  assert.equal(unchanged.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(unchanged.value)), JSON.parse(short.stdout));

  const long = reference(schema + '\nr: #S & {a:[1,2]}', ['export', '-e', 'r', '-']);
  assert.notEqual(long.status, 0);
  assert.match(long.stderr, /incomplete value/);
  const unresolved = program.complete('#S', { a: [1, 2] });
  assert.equal(unresolved.ok, false);
  assert.equal(unresolved.error.code, 'unsupported');
  assert.match(unresolved.error.message, /inherited defaults/);

  const explicit = { a: [1, 2], x: 2 };
  const chosen = reference(schema + '\nr: #S & ' + JSON.stringify(explicit), ['export', '-e', 'r', '-']);
  assert.equal(chosen.status, 0, chosen.stderr);
  const resolved = program.complete('#S', explicit);
  assert.equal(resolved.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(resolved.value)), JSON.parse(chosen.stdout));
  assert.equal(program.compile('#S').check(explicit), true);
  assert.equal(program.compile('#S').check({ a: [1], x: 1 }), false);
});

test('numeric list reducers agree with CUE on kinds, boundaries and spelling', () => {
  const expressions = [
    'l.Sum([])', 'l.Product([])', 'l.Avg([]) | 9', 'l.Min([]) | 9', 'l.Max([]) | 9',
    'l.Sum([1,...int])', 'l.Sum([1,int]) | 9', 'l.Sum([1,"x"]) | 9', 'l.Sum([_|_]) | 9',
    'l.Sum([*1|2,3])', 'l.Sum([1|2,3]) | 9', 'l.Sum([1,2.0]) & int',
    'l.Sum([1,2.0]) & float', 'l.Product([1,2.0]) & int', 'l.Product([1,2.0]) & float',
    'l.Avg([1.00,3]) & int', 'l.Avg([1,3]) & float', 'l.Avg([1,4])', 'l.Avg([-1,1])',
    'l.Min([1.0,1]) & int', 'l.Max([1.0,1]) & float', 'l.Max([2.00e2,1]) & int',
    'l.Min([-8.25,-8.20,5,...number]) & float',
    'l.Sum([9007199254740991,1,-1])', 'l.Product([9007199254740991,9007199254740991,0])',
    'l.Avg([9007199254740991,9007199254740991])', 'l.Sum([0.1,0.2,-0.3])', 'l.Product([0,-1.0])',
    String.raw`"\(l.Min([0.10,0.1]))"`, String.raw`"\(l.Min([0.1,0.10]))"`,
    String.raw`"\(l.Min([2.0e-8]))"`, String.raw`"\(l.Max([.9,0.900]))"`,
    String.raw`"\(l.Sum([.10,.20]))"`, String.raw`"\(l.Sum([1.00,2.0]))"`,
    String.raw`"\(l.Product([2.50,1.00]))"`, String.raw`"\(l.Product([0,-1.0]))"`,
    String.raw`"\(l.Avg([1.00,3.50]))"`, String.raw`"\(l.Avg([1,3]))"`,
  ];
  for (const expression of expressions) {
    const source = 'import l "list"\nx: ' + expression;
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    const actual = load(source).evaluate('x');
    assert.equal(actual.ok, oracle.status === 0, source + '\n' + oracle.stderr);
    if (actual.ok) assert.equal(JSON.stringify(actual.value), JSON.stringify(JSON.parse(oracle.stdout)), source);
  }
});

test('list.Range agrees with CUE on exact steps, direction, result kinds and exclusive limits', () => {
  const expressions = [
    'l.Range(0,5,2)', 'l.Range(5,0,-2)', 'l.Range(-4,0,2)', 'l.Range(-2,-5,-.75)',
    'l.Range(0,5,-1) | 9', 'l.Range(5,0,1) | 9', 'l.Range(0,0,1)', 'l.Range(0,0,-1)',
    'l.Range(0,0,0) | 9', 'l.Range(0,1,0.0) | 9',
    'l.Range(0.1,0.35,0.1)', 'l.Range(0.1,0.3,0.1)', 'l.Range(0,0.3,0.1)',
    'l.Range(0,2,0.5) & [int,float,int,float]', 'l.Range(0,3,1.0) & [...int]',
    'l.Range(0.0,3,1) & [...float]', 'l.Range(0,3.0,1) & [...int]',
    'l.Range(9007199254740990,9007199254740991,10)', 'l.Range(0,2,1|2) | 9',
    'l.Range(0,2,*1|2)', 'l.Range(0,2,int) | 9', 'l.Range(0,2,1,2) | 9',
    String.raw`"\(l.Range(0.00,2,0.5)[0])"`, String.raw`"\(l.Range(0,2,0.50)[1])"`,
    String.raw`"\(l.Range(0,2,0.50)[2])"`, String.raw`"\(l.Range(1.0,1.01,0.0010)[1])"`,
  ];
  for (const expression of expressions) {
    const source = 'import l "list"\nx: ' + expression;
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    const actual = load(source).evaluate('x');
    assert.equal(actual.ok, oracle.status === 0, source + '\n' + oracle.stderr);
    if (actual.ok) assert.deepEqual(JSON.parse(JSON.stringify(actual.value)), JSON.parse(oracle.stdout), source);
  }
});

test('numeric list results feed bounds, tuple contracts and external data', async () => {
  const source = `
import l "list"
#Record: {
  series!: l.Range(0, 2, .50)
  threshold!: >=l.Avg([2, 4])
  total: l.Sum([.10,.20])
}
`;
  const program = load([{ file: 'numeric-list.cue', text: source }]);
  const compiled = program.compile('#Record');
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const projected = new Ajv2020({ strict: true, ownProperties: true }).compile(program.jsonSchema('#Record'));
  for (const input of [
    { series: [0, 0.5, 1, 1.5], threshold: 3 },
    { series: [0, 0.5, 1, 1.5], threshold: 3.01 },
    { series: [0, 0.5, 1.5], threshold: 3 },
    { series: [0, 0.5, 1, 1.5], threshold: 2.99 },
    { series: [0, 0.5, 1, 1.5], threshold: 3, total: 0.31 },
  ]) {
    const oracle = reference(source + '\nx: #Record & ' + JSON.stringify(input), ['export', '-e', 'x', '-']);
    const actual = program.complete('#Record', input);
    const candidate = { total: 0.3, ...input };
    assert.equal(actual.ok, oracle.status === 0, JSON.stringify(input) + '\n' + oracle.stderr);
    assert.equal(compiled.check(candidate), actual.ok);
    assert.equal(compiled.validate(candidate).ok, actual.ok);
    assert.equal(projected(candidate), actual.ok);
    if (actual.ok) assert.deepEqual(JSON.parse(JSON.stringify(actual.value)), JSON.parse(oracle.stdout));
  }
  assert.match(program.types('#Record').declaration, /"series": \[0, 0.5, 1, 1.5\]/);
});

test('numeric list operations round each step and bound range expansion', () => {
  const expressions = [
    'list.Avg([1,2,2])',
    'list.Product([0.00000000000000000000000000000001,9007199254740991,9007199254740991,9007])',
    'list.Range(1,1.000000000000000000000000000000002,6e-34)',
    'list.Range(1.000000000000000000000000000000002,1,-6e-34)',
  ];
  const source = 'import ("list"\n"encoding/json")\nx: json.Marshal([' + expressions.join(',') + '])';
  const official = reference(source, ['export', '-e', 'x', '-']);
  assert.equal(official.status, 0, official.stderr);
  assert.equal(load(source).evaluate('x').value, JSON.parse(official.stdout));

  for (const expression of ['list.Range(0.1,1,1e-40)', 'list.Range(0,9007199254740991,1)']) {
    assert.throws(() => load('import "list"\nx: ' + expression), error => error.diagnostic?.code === 'limit');
  }
});

test('UniqueItems constraints agree with CUE on authored values, choices and later conjuncts', () => {
  const expressions = [
    'l.UniqueItems', 'l.UniqueItems()', 'l.UniqueItems & []', 'l.UniqueItems() & [1]',
    'l["UniqueItems"] & [1,2]', 'l."UniqueItems" & [1,2]',
    'l.UniqueItems & [1,1]', 'l.UniqueItems & [null,null]', 'l.UniqueItems & ["1",1,true]',
    'l.UniqueItems & [1,1.0]', 'l.UniqueItems & [1,1.0,1.00]',
    'l.UniqueItems & [{a:1,b:2},{b:2,a:1}]', 'l.UniqueItems & [{a:1},{a:1.0}]',
    'l.UniqueItems & [{a:1,b?:int},{a:1}]', 'l.UniqueItems & [{a:1,b!:int},{a:1}]',
    'l.UniqueItems & [[1,...int],[1,...string]]', 'l.UniqueItems & [l.UniqueItems & [1],[1]]',
    'l.UniqueItems & [l.MinItems(1)&[1],[1]]', 'l.UniqueItems & [[1,2],[2,1]]',
    '(l.UniqueItems & [int,int]) | 9', '(l.UniqueItems & [int,string]) | 9',
    '(l.UniqueItems & [1|2,1|2]) | 9', '(l.UniqueItems & [1|2,2|1]) | 9',
    '*(l.UniqueItems & [{a:int},{a:int}]) | 9', '*(l.UniqueItems & [{a:1,b!:int},{a:1,b!:int}]) | 9', '*(l.UniqueItems & [*1|2,1]) | 9',
    '(*(l.UniqueItems & [1,1,...int]) | *9) | 99',
    '[[l.UniqueItems & [1,1,...int]]] | 9', '[[l.UniqueItems & [int,int]]] | 9',
    '[[l.UniqueItems & [[1],[1]]]] | 9', '{a:{b:l.UniqueItems & [[1],[1]]}} | 9',
    '[[l.UniqueItems & [*1|2,1]]] | 9', '{a:{b:l.UniqueItems & [*1|2,1]}} | 9',
    '[[[l.UniqueItems & [1,*1|2]]]] | 9', '[[[l.UniqueItems & [*1|2,*1|2]]]] | 9',
    '[[[l.UniqueItems & [close({a:1}),close({a:1})]]]] | 9',
    '[[[l.UniqueItems & [{a:1},close({a:1})]]]] | 9',
    '[[[l.UniqueItems & [close({a:1}),{a:1}]]]] | 9',
    '[[[l.UniqueItems & [close({a:[1]}),close({a:[1]})]]]] | 9',
    '(l.UniqueItems & [1,1,...int]) | 9', '(l.UniqueItems & [int,int] | 9) & [1,2]',
    '(l.UniqueItems & [*1|2,1]) & [2,1]',
    'l.UniqueItems & [[1,...int],[1,...int]] & [[1,2],[1,3]]',
    'l.UniqueItems & [{a:1},{a:1}] & [{a:1,b:2},{a:1,c:3}]',
    'l.UniqueItems & l.MinItems(2) & [...int] & [1,2]',
    'len(l.UniqueItems) | 9', 'len(l.UniqueItems & [1,1])', '(l.UniqueItems & [1,1])[0]',
    '(l.UniqueItems & [1,1]) == _|_', 'l.Reverse(l.UniqueItems & [1,1]) | 9',
    'l.UniqueItems([int,int])', 'l.UniqueItems([int,string])', 'l.UniqueItems([1|2,1|2])',
    'l.UniqueItems([1,1|1])', 'l.UniqueItems([1|2|1,1|2])', 'l.UniqueItems([1.0|1.00,1.0])',
    'l.UniqueItems([int|int,int])', 'l.UniqueItems([{a:1|1},{a:1}])',
    'l.UniqueItems([*1|*1,1])', 'l.UniqueItems([1|1.0,1|1.0|1])',
    '[[[l.UniqueItems & [1,*1|1]]]] | 9',
  ];
  for (const expression of expressions) {
    const source = 'import l "list"\nx: ' + expression;
    const official = reference(source, ['export', '-e', 'x', '-']);
    const actual = load(source).evaluate('x');
    assert.equal(actual.ok, official.status === 0, source + '\n' + official.stderr);
    if (actual.ok) assert.deepEqual(JSON.parse(JSON.stringify(actual.value)), JSON.parse(official.stdout), source);
  }
});

test('UniqueItems agrees across completion, compiled checks and JSON Schema', async () => {
  const source = `
import "list"
#Record: {
  items!: list.UniqueItems & list.MinItems(1) & [..._]
  tags: list.UniqueItems() & (*[] | [...string])
}
`;
  const program = load([{ file: 'unique.cue', text: source }]);
  const compiled = program.compile('#Record');
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const jsonSchema = program.jsonSchema('#Record');
  const projected = new Ajv2020({ strict: true, ownProperties: true }).compile(jsonSchema);
  for (const items of [
    [], [0], [1,1], [1,1.5], ['1',1], [null,false], [null,null],
    [[1,2],[2,1]], [[1,2],[1,2]], [{a:1,b:[2]},{b:[2],a:1}], [{a:[1]},{a:[2]}],
    ['[]',[]], ['int:1:1',1], [{'a:0':[]},{a:'0:[]'}],
  ]) {
    const input = { items };
    const oracle = reference(source + '\nx: #Record & ' + JSON.stringify(input), ['export', '-e', 'x', '-']);
    const result = program.complete('#Record', input);
    const candidate = { tags: [], ...input };
    const label = JSON.stringify(input) + '\n' + oracle.stderr;
    assert.equal(result.ok, oracle.status === 0, label);
    assert.equal(compiled.check(candidate), result.ok, label);
    assert.equal(compiled.validate(candidate).ok, result.ok, label);
    assert.equal(projected(candidate), result.ok, label);
    if (result.ok) assert.deepEqual(JSON.parse(JSON.stringify(result.value)), JSON.parse(oracle.stdout), label);
  }

  assert.equal(jsonSchema.properties.items.uniqueItems, true);
  assert.ok(program.types('#Record').runtimeOnly.includes('unique list items'));
  const invalid = compiled.validate({ items: [{id: 2},{id: 2}], tags: [] });
  assert.equal(invalid.ok, false);
  assert.deepEqual(invalid.error.path, ['items', 1]);
  assert.ok(invalid.error.sources.some(({ file, line }) => file === 'unique.cue' && line === 4));
});

test('UniqueItems bounds key work and avoids pairwise work on concrete arrays', () => {
  const schema = load('import "list"\n#Only: list.UniqueItems\n#Either: (list.UniqueItems & [..._]) | [..._]');
  const validator = schema.compile('#Only');
  const values = Array.from({ length: 12000 }, (_, i) => i);
  assert.equal(validator.check(values), true);
  assert.equal(validator.validate(values).ok, true);
  assert.equal(validator.check([...values, 0]), false);
  assert.equal(validator.validate([...values, 0]).ok, false);
  const nested = [1];
  nested[Symbol.iterator] = () => { throw new Error('unexpected data iterator'); };
  assert.equal(validator.check([nested, [2]]), true);
  assert.equal(validator.validate([nested, [2]]).ok, true);

  const text = 'a'.repeat(250000);
  const large = [text, 'b'];
  const either = schema.compile('#Either');
  assert.equal(either.check(large), false);
  const exhausted = either.validate(large);
  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.error.code, 'limit');
  assert.equal(schema.complete('#Only', large).error.code, 'limit');
});

test('a disjunctive uniqueness check needing shared definition closure fails explicitly', () => {
  const source = `
import l "list"
#T: {a:l.UniqueItems & [{q:1},{q:1}], x:1} | {a:[{q:1},{q:1}], x:2}
`;
  const directory = mkdtempSync(join(tmpdir(), 'cuerill-unique-closure-'));
  try {
    const schemaPath = join(directory, 'schema.cue');
    const dataPath = join(directory, 'data.json');
    const input = { a: [{q:1}, {q:1,r:2}], x: 1 };
    writeFileSync(schemaPath, source);
    writeFileSync(dataPath, JSON.stringify(input));
    const oracle = reference(undefined, ['export', '-d', '#T', schemaPath, dataPath]);
    assert.equal(oracle.status, 0, oracle.stderr);
    assert.deepEqual(JSON.parse(oracle.stdout), input);
    assert.throws(() => load(source), (error) =>
      error instanceof CueError && error.diagnostic.code === 'unsupported' && /shared closure/.test(error.message));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('list validators preserve source element closure on external objects', () => {
  const source = `
import "list"
#Item: {q: int}
#Open: {items: list.UniqueItems & [...{q: int}]}
#OpenLength: {items: list.MinItems(1) & [...{q: int}]}
#Defined: {items: list.UniqueItems & [...#Item]}
#Closed: {items: list.UniqueItems & [...close({q: int})]}
#Plain: {items: [...{q: int}]}
`;
  const directory = mkdtempSync(join(tmpdir(), 'cuerill-unique-elements-'));
  const program = load(source);
  try {
    const schemaPath = join(directory, 'schema.cue');
    const dataPath = join(directory, 'data.json');
    const input = { items: [{q: 1}, {q: 1, extra: 2}] };
    writeFileSync(schemaPath, source);
    writeFileSync(dataPath, JSON.stringify(input));
    for (const name of ['#Open', '#OpenLength', '#Defined', '#Closed', '#Plain']) {
      const oracle = reference(undefined, ['export', '-d', name, schemaPath, dataPath]);
      const completed = program.complete(name, input);
      assert.equal(completed.ok, oracle.status === 0, name + '\n' + oracle.stderr);
      assert.equal(program.compile(name).check(input), completed.ok, name);
      if (completed.ok) assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), JSON.parse(oracle.stdout));
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('IsSortedStrings constraints agree with CUE on present strings, defaults and late conjuncts', () => {
  const expressions = [
    'l.IsSortedStrings', 'l.IsSortedStrings()', 'l.IsSortedStrings & []',
    'l.IsSortedStrings & ["a","a"]', 'l.IsSortedStrings() & ["","𐀀"]',
    'l.IsSortedStrings & ["𐀀",""]', 'l["IsSortedStrings"] & ["a"]',
    'l.IsSortedStrings & ["b","a"]', 'l.IsSortedStrings & [1]',
    'l.IsSortedStrings & [string]', 'l.IsSortedStrings & ["a",...int]',
    '(l.IsSortedStrings & [_,_]) | 9', '(l.IsSortedStrings & [int]) | 9',
    '(l.IsSortedStrings & ["z",string,"a"]) | 9', '(l.IsSortedStrings & [string,"z","a"]) | 9',
    '(l.IsSortedStrings & ["z",*"a"|"z"]) | 9', '(l.IsSortedStrings & ["z",*1|"z"]) | 9',
    '((l.IsSortedStrings & ["z",*"a"|"z"]) | 9) & ["z","z"]',
    '(*(l.IsSortedStrings & ["b",*"a"|"z"]) | *9) | 99',
    '[[l.IsSortedStrings & ["b",*"a"|"z"]]] | 9', '[[l.IsSortedStrings & ["b","a",string]]] | 9',
    '[[l.IsSortedStrings & [int,string]]] | 9', '[[l.IsSortedStrings & [string,int]]] | 9',
    '[[l.IsSortedStrings & [1|"a"]]] | 9', '[[l.IsSortedStrings & [*1|"a"]]] | 9',
    '[[l.IsSortedStrings & [true|1]]] | 9', '[[l.IsSortedStrings & ["b","a"]]] | 9',
    'len(l.IsSortedStrings & [1])', 'len(l.IsSortedStrings & ["z","a"])',
    'len(l.IsSortedStrings & [_|_]) | 9', 'len(l.IsSortedStrings & [_|_] & [...string]) | 9',
    'len(l.IsSortedStrings & [1] & ["a"]) | 9', 'len(l.UniqueItems & [_|_,1]) | 9',
    'len(l.MinItems(2) & [_|_]) | 9', 'len(l.MaxItems(1) & [_|_]) | 9',
    'l.IsSortedStrings & [_|_] | 9', '(l.IsSortedStrings & [_|_])[0] | 9',
    '(l.IsSortedStrings & ["z","a"])[0]', '(l.IsSortedStrings & [string]) == _|_',
    'l.Reverse(l.IsSortedStrings & ["z","a"]) | 9', 'l.MinItems(l.IsSortedStrings & [string],1) | 9',
    'l.IsSortedStrings & l.UniqueItems & ["a","a"]',
    'l.IsSortedStrings & l.MinItems(3) & ["a",...string] & ["a","b","c"]',
    'l.IsSortedStrings([*1|"a"]) | 9', 'l.IsSortedStrings(["","𐀀"])',
  ];
  for (const expression of expressions) {
    const source = 'import l "list"\nx: ' + expression;
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    const actual = load(source).evaluate('x');
    assert.equal(actual.ok, oracle.status === 0, source + '\n' + oracle.stderr);
    if (actual.ok) assert.deepEqual(JSON.parse(JSON.stringify(actual.value)), JSON.parse(oracle.stdout), source);
  }
});

test('sorted list contracts agree across completion and compiled checks with source-addressed errors', () => {
  const source = `
import "list"
#Order: list.IsSortedStrings
#Record: {
  tags!: #Order & list.MinItems(1)
  ids: list.IsSortedStrings() & (*["a","z"] | [...string])
  unique?: #Order & list.UniqueItems & [...string]
}
`;
  const program = load([{ file: 'sorted.cue', text: source }]);
  const validator = program.compile('#Record');
  const valid = { tags: ['a', 'a', '', '𐀀'] };
  for (const input of [
    valid, { tags: [''] }, { tags: ['𐀀',''] }, { tags: ['a',1] },
    { tags: [] }, { tags: null }, { tags: ['b','a'] }, { tags: ['é','é'] },
    { ...valid, ids: ['a','α'] }, { ...valid, ids: ['z','a'] },
    { ...valid, unique: ['a','a'] }, { ...valid, unique: ['b','a'] }, { ...valid, unique: ['a','b'] },
  ]) {
    const oracle = reference(source + '\nx: #Record & ' + JSON.stringify(input), ['export', '-e', 'x', '-']);
    const actual = program.complete('#Record', input);
    const candidate = { ids: ['a','z'], ...input };
    assert.equal(actual.ok, oracle.status === 0, JSON.stringify(input) + '\n' + oracle.stderr);
    assert.equal(validator.check(candidate), actual.ok);
    assert.equal(validator.validate(candidate).ok, actual.ok);
    if (actual.ok) assert.deepEqual(JSON.parse(JSON.stringify(actual.value)), JSON.parse(oracle.stdout));
  }
  const descending = validator.validate({ tags: ['b','a'], ids: ['a','z'] });
  assert.equal(descending.error.code, 'conflict');
  assert.deepEqual(descending.error.path, ['tags', 1]);
  assert.ok(descending.error.sources.some(({ file, line }) => file === 'sorted.cue' && line === 3));
  const nonString = validator.validate({ tags: ['a',1], ids: ['a','z'] });
  assert.equal(nonString.error.code, 'type');
  assert.deepEqual(nonString.error.path, ['tags', 1]);
  const generated = program.types('#Record');
  assert.match(generated.declaration, /"tags": \[\.\.\.\(string\)\[\]\]/);
  assert.ok(generated.runtimeOnly.includes('sorted string items'));
  assert.throws(
    () => program.jsonSchema('#Record'),
    (error) => error instanceof CueError && error.diagnostic.code === 'unsupported' && /ordering/.test(error.message),
  );
});

test('JSON Schema projects sorted lists only where order is statically representable', async () => {
  const program = load(`
import "list"
#Small: list.IsSortedStrings & list.MaxItems(1)
#Tuple: list.IsSortedStrings & ["a","b"]
#Impossible: list.IsSortedStrings & ["b","a"]
#General: list.IsSortedStrings & ["a",...string]
`);
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const ajv = new Ajv2020({ strict: true, ownProperties: true });
  for (const name of ['#Small', '#Tuple', '#Impossible']) {
    const check = program.compile(name).check;
    const projected = ajv.compile(program.jsonSchema(name));
    for (const input of [[],['a'],[1],['a','b'],['b','a'],['a',2],{}]) {
      assert.equal(projected(input), check(input), name + JSON.stringify(input));
    }
  }
  assert.match(program.types('#Impossible').declaration, / = never;/);
  assert.ok(!program.types('#Tuple').runtimeOnly.includes('sorted string items'));
  assert.throws(() => program.jsonSchema('#General'), (error) => error.diagnostic.code === 'unsupported');
});

test('sorted list checks and diagnostics share the ordering work budget', () => {
  const program = load('import "list"\n#S: list.IsSortedStrings\n#Either: (list.IsSortedStrings & [..._]) | [..._]');
  const check = program.compile('#S');
  const long = 'a'.repeat(450000);
  const values = [long + '0', long + '1'];
  assert.equal(check.check(values), true);
  assert.equal(check.validate(values).ok, true);

  // UTF-16 validation can finish before the ordering work consumes the remaining budget.
  const rows = Array.from({ length: 90000 }, () => 'abcdefgh');
  const validation = check.validate(rows);
  assert.equal(check.check(rows), false);
  assert.equal(validation.error.code, 'limit');
  const alternative = program.compile('#Either');
  assert.equal(alternative.check(rows), false);
  assert.equal(alternative.validate(rows).error.code, 'limit');
  assert.equal(program.complete('#S', rows).error.code, 'limit');
});

test('list length survives conflicting elements but not incompatible shapes', () => {
  for (const expression of ['len([1] & [2]) | 9', 'len([_|_] & [...string]) | 9', 'len([1,2] & [1]) | 9']) {
    const source = 'x: ' + expression;
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    const actual = load(source).evaluate('x');
    assert.equal(actual.ok, oracle.status === 0, source + '\n' + oracle.stderr);
    if (actual.ok) assert.equal(actual.value, JSON.parse(oracle.stdout), source);
  }
});

test('list.Contains constraints and calls agree with CUE on equality, alternatives and late data', () => {
  const expressions = [
    'l.Contains(1)', 'l.Contains(int)', 'l.Contains() | 9',
    'l.Contains("a") & []', 'l.Contains("a") & ["a"]', 'l.Contains(1) & [1.0]',
    'l.Contains(1.0) & [1.00]', 'l.Contains(null) & [null]',
    'l.Contains({x:1}) & [{x:1,y:2}]', 'l.Contains({x:1,y?:2}) & [{x:1}]',
    'l.Contains([1]) & [[1,...int]]', 'l.Contains({x:1}) & [close({x:1})]',
    'l.Contains(int) & [int] | 9', '[[l.Contains(int) & [1]]] | 9', 'l.Contains(*1|2) & [1]', 'l.Contains(1|2) & [1] | 9',
    'l.Contains({x:int}) & [{x:1}] | 9', 'l.Contains({x!:1}) & [{x:1}] | 9',
    'l.Contains({x:int}) & [{x:int}] | 9',
    '(l.Contains("a") & ["b",...string] | 9) & ["b","a"]',
    '(l.Contains("a") & [string] | 9) & ["a"]',
    '[[l.Contains("a") & [string]]] | 9', '[[l.Contains("a") & ["b",...string]]] | 9',
    '[[l.Contains("a") & ["b",*"b"|"a"]]] | 9',
    '((l.Contains("a") & ["b",...string]) | *9) | 8',
    'l.Contains("a") & l.Contains("b") & ["a","b"]',
    'l.Contains("a") & l.Contains("b") & ["a"] | 9',
    'l.Contains("a") & l.IsSortedStrings & ["a","b"]',
    'l.Contains("a") & l.IsSortedStrings & ["b","a"] | 9',
    'len(l.Contains("a") & ["b"])', '(l.Contains("a") & ["b"]) == _|_',
    'l.Contains(["a",string],"a")', 'l.Contains([int,1],1)', 'l.Contains([string],"a")',
    'l.Contains([1|2],1)', 'l.Contains([*1|2],1)', 'l.Contains([1],*1|2)',
    'l.Contains([{x!:1}],{x!:1})', 'l.Contains([{x:int}],{x:int})',
    'l.Contains([["b","a"]], l.IsSortedStrings & ["b","a"])',
    'l.Contains(l.IsSortedStrings & ["b","a"]) & [["b","a"]]',
    'l.Contains([{a:["b","a"]}], {a:l.IsSortedStrings & ["b","a"]})',
    'l.Contains([[1]], l.MinItems(2) & [1])',
    'l.Contains([[1]], l.MinItems(2) & [1,...int]) | 9',
    'l.Contains([[1]], l.MaxItems(0) & [1,...int]) | 9',
    'l.Contains([{a:["a"]}], {a:l.IsSortedStrings & [string]}) | 9',
    'l.Contains([[["a"]]], [l.IsSortedStrings & [string]]) | 9',
    'l.Contains([{}], l.UniqueItems & [int,int]) | 9',
    'l.Contains([{}], l.UniqueItems & [1,*1|2]) | 9',
    'l.Contains([{}], l.UniqueItems & [*1|2,1]) | 9',
    'l.Contains([{}], l.UniqueItems & [{a:1},{a:1}]) | 9',
    'l.Contains([{}], l.UniqueItems & [{a:1},close({a:1})]) | 9',
    '[[l.Contains(l.UniqueItems & [1,*1|2]) & []]] | 9',
    'l.Contains([{}], [l.UniqueItems]) | 9',
    'l.Contains([{}], {a:l.Contains(int)&[1]}) | 9',
    'l.Contains([{}], {a:l.IsSortedStrings}) | 9',
    'l.Contains([["a"]], l.IsSortedStrings & [string]) | 9',
    '((l.Contains(1) & [>=1]) | *9) | 8', '{a!:l.Contains(1)&[>=1]} | 9',
  ];
  for (const expression of expressions) {
    const source = 'import l "list"\nx: ' + expression;
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    const actual = load(source).evaluate('x');
    assert.equal(actual.ok, oracle.status === 0, source + '\n' + oracle.stderr);
    if (actual.ok) assert.deepEqual(JSON.parse(JSON.stringify(actual.value)), JSON.parse(oracle.stdout), source);
  }
});

test('membership agrees across completion, compiled validation and portable schema projection', async () => {
  const source = `
import "list"
#Record: {
  entries!: list.Contains({b:[1,false],a:"x"}) & list.Contains(null) & [..._]
  tags: list.Contains("a") & (*["a"] | [...string])
}
#IntegralFloat: list.Contains(1.0)
#NestedFloat: list.Contains({a:[1.0]})
#BadOrder: list.Contains({a:list.IsSortedStrings & ["z","a"]})
#BadLength: list.Contains(list.MinItems(2) & ["a"])
`;
  const program = load([{ file: 'contains.cue', text: source }]);
  const compiled = program.compile('#Record');
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const ajv = new Ajv2020({ strict: true, ownProperties: true });
  const jsonSchema = program.jsonSchema('#Record');
  const projected = ajv.compile(jsonSchema);
  const equal = { a: 'x', b: [1,false] };
  const required = [equal, null];
  for (const input of [
    { entries: required }, { entries: [1,null,equal], tags: ['z','a'] },
    { entries: [] }, { entries: [equal] }, { entries: [null] },
    { entries: [{a:'x',b:[1,false],c:true}, null] },
    { entries: [{a:'x',b:[false,1]}, null] }, { entries: [{a:'x',b:[1.5,false]}, null] },
    { entries: required, tags: ['b'] }, { entries: required, tags: [] }, { entries: required, tags: ['a','a'] },
  ]) {
    const oracle = reference(source + '\nx: #Record & ' + JSON.stringify(input), ['export', '-e', 'x', '-']);
    const result = program.complete('#Record', input);
    const candidate = { tags: ['a'], ...input };
    const label = JSON.stringify(input) + '\n' + oracle.stderr;
    assert.equal(result.ok, oracle.status === 0, label);
    assert.equal(compiled.check(candidate), result.ok, label);
    assert.equal(compiled.validate(candidate).ok, result.ok, label);
    assert.equal(projected(candidate), result.ok, label);
    if (result.ok) assert.deepEqual(JSON.parse(JSON.stringify(result.value)), JSON.parse(oracle.stdout), label);
  }
  assert.ok(program.types('#Record').runtimeOnly.includes('required list members'));
  const bad = compiled.validate({ entries: [equal], tags: ['a'] });
  assert.equal(bad.error.code, 'conflict');
  assert.deepEqual(bad.error.path, ['entries']);
  assert.ok(bad.error.sources.some(({ file, line }) => file === 'contains.cue' && line === 4));
  for (const [name, input] of [
    ['#IntegralFloat',[1]], ['#NestedFloat',[{a:[1]}]],
    ['#BadOrder',[{a:['z','a']}]], ['#BadLength',[['a']]],
  ]) {
    assert.equal(program.compile(name).check(input), false);
    assert.equal(ajv.compile(program.jsonSchema(name))(input), false);
  }
});

test('membership shares validation fuel across checks and diagnostics', () => {
  const program = load('import "list"\n#T: list.Contains("needle")\n#Either: (list.Contains("needle") & [..._]) | [..._]');
  const validator = program.compile('#T');
  const large = ['a'.repeat(250000), 'needle'];
  assert.equal(validator.check(large), false);
  assert.equal(validator.validate(large).error.code, 'limit');
  assert.equal(program.compile('#Either').check(large), false);
  assert.equal(program.compile('#Either').validate(large).error.code, 'limit');
  assert.equal(program.complete('#T', large).error.code, 'limit');
  assert.equal(validator.check(['needle', 'a'.repeat(250000)]), true);
});

test('list.MatchN uses final unification and preserves both arguments as schemas', () => {
  const expressions = [
    'l.MatchN([1,2,"x"],2,int)',
    'l.MatchN([1,2,"x"],<2,int)',
    'l.MatchN([1.0],0,1)',
    'l.MatchN([1],1.0,int)',
    'l.MatchN([1],0 | *1,int)',
    'l.MatchN([1,2],2,1 | *2)',
    'l.MatchN([*1|2],1,2)',
    'l.MatchN([int],1,>=0)',
    'l.MatchN([[1,...int]],1,[int,int])',
    'l.MatchN([[...int]],1,l.MinItems(1))',
    'l.MatchN([l.MinItems(1)&[...int]],1,_)',
    'l.MatchN([l.MinItems(1)&[...int]],1,int)',
    'l.MatchN([l.MinItems(1)&[]],1,_)',
    'l.MatchN([l.IsSortedStrings&[string]],1,_)',
    'l.MatchN([l.IsSortedStrings&[string]],1,int)',
    'l.MatchN([l.IsSortedStrings&[1]],1,_)',
    'l.MatchN([[string]],1,l.IsSortedStrings)',
    'l.MatchN([[1]],1,l.Contains(int))',
    'l.MatchN([[int,int]],1,l.UniqueItems)',
    'l.MatchN([[1,*1|2]],1,l.UniqueItems)',
    'l.MatchN([[*1|2,1]],1,l.UniqueItems)',
    'l.MatchN([[1,1]],1,l.UniqueItems)',
    'l.MatchN([l.MatchN(1,int)&["x"]],1,_)',
    'l.MatchN([l.MinItems(1)],1,_)',
    'l.MatchN([{}],1,{a:int})',
    'l.MatchN([{}],0,{a!:int})',
    'l.MatchN([{a:1,b:2}],0,close({a:int}))',
    'l.MatchN([{a:1}],1,{a:int,b:int})',
    'l.MatchN([{a:"x"}],0,{a:int | bool})',
    'l.MatchN([{}],0,{a: _|_})',
    'l.MatchN([{}],1,{a?: _|_})',
    'l.MatchN([],0,_|_)',
    'l.MatchN([1],1,_)',
    'l.MatchN([1],string,_)',
    'l.MatchN(1,int) & [1,"x"]',
    'l.MatchN(1,int) & ["x"]',
    'l.MatchN(1,int) & [1,"x"] & l.MatchN(1,string)',
    'l.MatchN(1,int) & (["x"] | [2])',
    'l.MatchN(1,int) & (*["x"] | [2])',
    'l.MatchN(1,int) & l.MatchN(1,int) & [1]',
    '(l.MatchN(1,int) & ["x",...int] | 9) & ["x",1]',
    '(l.MatchN(1,int) & [int] | 9) & [1]',
    'len(l.MatchN(1,int) & ["x"])',
  ];
  for (const expression of expressions) {
    const source = 'import l "list"\nx: ' + expression;
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    const actual = load(source).evaluate('x');
    assert.equal(actual.ok, oracle.status === 0, source + '\n' + oracle.stderr);
    if (actual.ok) assert.deepEqual(JSON.parse(JSON.stringify(actual.value)), JSON.parse(oracle.stdout), source);
  }
});

test('list.MatchN completion checks structural matchers without modifying members', () => {
  const source = `
import "list"
#Item: {kind!: "primary", score: int & >=1}
#Record: {entries!: list.MatchN(1, #Item) & [..._]}
`;
  const program = load([{file: 'match.cue', text: source}]);
  const compiled = program.compile('#Record');
  for (const entries of [
    [{kind:'primary'}], [{kind:'primary',score:1}], [{kind:'secondary'},{kind:'primary'}],
    [{kind:'primary',score:0},{kind:'primary',score:2}], [{kind:'primary',unlisted:true}],
    [{kind:'primary',score:0}], [{score:1}], [{}], [null], [], [{kind:'primary'},{kind:'primary'}],
  ]) {
    const input = {entries};
    const oracle = reference(source + '\nx: #Record & ' + JSON.stringify(input), ['export', '-e', 'x', '-']);
    const actual = program.complete('#Record', input);
    const label = JSON.stringify(input) + '\n' + oracle.stderr;
    assert.equal(actual.ok, oracle.status === 0, label);
    assert.equal(compiled.check(input), actual.ok, label);
    assert.equal(compiled.validate(input).ok, actual.ok, label);
    if (actual.ok) assert.deepEqual(JSON.parse(JSON.stringify(actual.value)), JSON.parse(oracle.stdout), label);
  }
  const {error} = compiled.validate({entries: []});
  assert.equal(error.code, 'conflict');
  assert.deepEqual(error.path, ['entries']);
  assert.ok(error.sources.some(({file,line}) => file === 'match.cue' && line === 4));
  assert.ok(program.types('#Record').runtimeOnly.includes('list schema match counts'));
  assert.throws(() => program.jsonSchema('#Record'), (error) => error.diagnostic.code === 'unsupported');
});

test('JSON Schema projects scalar list.MatchN matchers and integer count constraints', async () => {
  const source = `
import "list"
#Record: list.MatchN(0 | (>=2 & <4), int) & list.MatchN(<=1, "x") & list.Contains(null)
#Floats: list.MatchN(1, float)
#Impossible: list.MatchN(1.0, int)
#Unbounded: list.MatchN(int, _)
`;
  const program = load(source);
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const ajv = new Ajv2020({ strict: true, ownProperties: true });
  for (const name of ['#Record','#Floats','#Impossible','#Unbounded']) {
    const compiled = program.compile(name);
    const projected = ajv.compile(program.jsonSchema(name));
    for (const input of [[],[null],[0],[1.5],[null,1],[null,1,2],[null,1,2,3],[null,1,2,3,4],['x','x',null],[null,'x',1,2]]) {
      const oracle = reference(source + '\nx: ' + name + ' & ' + JSON.stringify(input), ['export', '-e', 'x', '-']);
      const label = name + ' ' + JSON.stringify(input) + '\n' + oracle.stderr;
      assert.equal(compiled.check(input), oracle.status === 0, label);
      assert.equal(compiled.validate(input).ok, oracle.status === 0, label);
      assert.equal(projected(input), oracle.status === 0, label);
    }
  }
});

test('list.MatchN bounds work and finalizes resolved structural matchers', () => {
  const source = 'import "list"\n#Count: list.MatchN(int, {value:int})';
  const program = load(source);
  const validator = program.compile('#Count');
  const input = Array.from({length: 90_000}, () => ({value:1}));
  assert.equal(validator.check(input), false);
  assert.equal(validator.validate(input).error.code, 'limit');
  assert.equal(program.complete('#Count', input).error.code, 'limit');
  for (const expression of [
    'list.MatchN([{}], 1, {a!:int} | {b!:int})',
    'list.MatchN([{}], 0, {a!:int} | {a!:int})',
    'list.MatchN([{tag:"x"}], 0, {tag:"x", a!:int} | {tag:"y", b!:int})',
  ]) {
    const source = 'import "list"\nx: ' + expression;
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(oracle.status, 0, oracle.stderr);
    assert.equal(load(source).evaluate('x').value, JSON.parse(oracle.stdout), source);
  }

  const tagged = 'import "list"\n#Count: list.MatchN(1, {tag:"x", a!:int} | {tag:"y", b!:int})';
  const schema = load(tagged);
  const compiled = schema.compile('#Count');
  for (const input of [[{}], [{tag:'x'}], [{tag:'x',a:1}], [{tag:'y',a:1}], [{tag:'z'}], []]) {
    const source = tagged + '\nx: #Count & ' + JSON.stringify(input);
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    const expected = oracle.status === 0;
    assert.equal(compiled.check(input), expected, source + '\n' + oracle.stderr);
    assert.equal(compiled.validate(input).ok, expected, source);
    assert.equal(schema.complete('#Count', input).ok, expected, source);
  }
});

test('bounded RE2 agrees on grouping, alternation, repetition and Unicode runes', () => {
  const cases = [
    ['^([A-Z]+[0-9]+|none)$', ['A1', 'AB123', 'none', '1A', 'a1', 'none\n']],
    ['^(ab|a)*?b$', ['b', 'ab', 'aabb', 'abab', 'abaa', 'aab\n']],
    ['(ab|a)+c', ['zzabczz', 'zaabaac', 'abc', 'ab', 'zzz']],
    ['(a?)*$', ['', 'xx', 'xa', 'aaa']],
    ['^a|b$', ['ax', 'xb', 'xabx', 'ba']],
    ['^a(b|c{2,3})?d$', ['ad', 'abd', 'accd', 'acccd', 'acd', 'accccd']],
    ['^(?:😀a){2,}$', ['😀a😀a', '😀a', '😀a😀a😀a', '😀😀a']],
    ['^(aa|b){0}$', ['', 'a', 'b']],
    ['a{01,02}', ['a{01,02}', 'aaa']],
    ['a{1,02}', ['a{1,02}', 'aaa']],
    ['^.{2}$', ['a😀', '😀😀', 'a\r', 'a\u2028', 'a\u2029', 'a\n', '😀']],
    ['^[]-]$', [']', '-', 'a', '[']],
    ['^[[:alpha:]_][[:word:]]+\\z', ['foo_bar', 'a1', '_0', '1x', '_', 'án', 'xy\n']],
    [String.raw`\A\w+\s\d+\z`, ['x 7', 'x\t7', 'x\f7', 'x\r7', 'x\n7', 'x\v7', 'x\u00a07', 'β 1', 'x ٧']],
    [String.raw`^(?:\W|\D){1,2}$`, ['_', 'é', '1', '⛄_', '😀😀']],
    [String.raw`\b(cat|dog)\b`, ['cat', 'dog!', 'cat42', '_dog', 'écatβ', 'concatenate']],
    [String.raw`\Bcat\B`, ['cat', 'scats', '_cat_', 'cat!', 'έcatβ']],
    [String.raw`^\x41\x{00000001F600}\101\0$`, ['A😀A\0', 'A😀A', 'A😀B\0']],
    ['^[^[:digit:][:space:]]+$', ['😀', '𐐷a', 'a 7', '7', '\v', '\n', '\u00a0']],
  ];

  for (const [pattern, inputs] of cases) {
    const schema = '#Text: string & =~' + JSON.stringify(pattern);
    const program = load(schema);
    const validator = program.compile('#Text');
    for (const input of inputs) {
      const label = pattern + ' with ' + JSON.stringify(input);
      const expression = JSON.stringify(input) + ' =~ ' + JSON.stringify(pattern);
      const oracle = reference('x: ' + expression, ['export', '-e', 'x', '-']);
      assert.equal(oracle.status, 0, label + '\n' + oracle.stderr);
      const expected = JSON.parse(oracle.stdout);
      assert.equal(validator.check(input), expected, label);
      assert.equal(validator.validate(input).ok, expected, label);
      assert.equal(program.complete('#Text', input).ok, expected, label);
      assert.equal(load(schema + '\nx: #Text & ' + JSON.stringify(input)).evaluate().ok, expected, label);
      for (const operator of ['=~', '!~']) {
        assert.equal(load('x: ' + JSON.stringify(input) + ' ' + operator + ' ' + JSON.stringify(pattern)).evaluate('x').value,
          operator === '=~' ? expected : !expected, label + ' ' + operator);
      }
    }
  }
});

test('inline RE2 flags agree on LF boundaries, scope, and dot matching', () => {
  const cases = [
    ['(?m)^cat$', ['cat', 'x\ncat\ny', 'x\rcat\ry', 'x\u2028cat\u2029y', 'cat\r\n', 'cat\n']],
    ['(?m)^(cat|dog)+$', ['catdog', 'x\ndogcat\ny', 'x\rdog\ry', 'dog\r\n', 'cat\n']],
    [String.raw`(?m)\Acat\z`, ['cat', 'x\ncat', 'cat\n', 'cat\r']],
    ['(?m)^a$(?-m:$)', ['x\na', 'a\n', 'x\na\n', 'a']],
    ['^(?s:a.b).c$', ['a\nbxc', 'a\nb\nc', 'a\rb\u2028c', 'a😀bxc']],
    ['(?s)^a.(?-s:.)b$', ['a\nxb', 'ax\nb', 'a\r\u2029b', 'a😀\nb']],
    ['^a(?s).b|^c.d$', ['a\nb', 'c\nd', 'a\u2029b', 'c\rd']],
    ['^(a(?s).b|c.d)e.f$', ['c\ndexf', 'a\nbexf', 'c\nd e f', 'a\nbe\nf']],
    ['^(?U)a+?b$', ['ab', 'aaaaab', 'aaaaa', 'ba']],
    ['^a(?s){2}$', ['a', 'aa', 'aaa', 'a\na']],
    ['^a*(?s)*$', ['', 'aaa', 'a\na', 'b']],
    ['(?m)^$', ['', 'x', 'x\n\ny', '\r', '\n']],
  ];

  for (const [pattern, inputs] of cases) {
    const schema = '#Text: string & =~' + JSON.stringify(pattern);
    const program = load(schema);
    const validator = program.compile('#Text');
    for (const input of inputs) {
      const expression = JSON.stringify(input) + ' =~ ' + JSON.stringify(pattern);
      const oracle = reference('x: ' + expression, ['export', '-e', 'x', '-']);
      assert.equal(oracle.status, 0, expression + '\n' + oracle.stderr);
      const expected = JSON.parse(oracle.stdout);
      assert.equal(validator.check(input), expected, expression);
      assert.equal(validator.validate(input).ok, expected, expression);
      assert.equal(program.complete('#Text', input).ok, expected, expression);
      assert.equal(load(schema + '\nx: #Text & ' + JSON.stringify(input)).evaluate().ok, expected, expression);
      assert.equal(load('x: ' + expression).evaluate('x').value, expected, expression);
    }
  }

  for (const pattern of ['(?m-:x)', '(?m--s:x)', '(?m)*', '(?x)x']) {
    const expression = '"x" =~ ' + JSON.stringify(pattern);
    const oracle = reference('x: ' + expression, ['export', '-e', 'x', '-']);
    assert.notEqual(oracle.status, 0, pattern);
    assert.throws(() => load('x: ' + expression), (error) => error.diagnostic.code === 'unsupported', pattern);
  }
});

test('Unicode RE2 classes and case folding use the official CUE Unicode edition', () => {
  const cases = [
    ['(?i)^(k|s|σ|𐐀)$', ['K', 'K', 'ſ', 'ς', 'Σ', '𐐨', 'ß', 'İ']],
    ['^(?i:k)(?-i:s)$', ['Ks', 'KS', 'ks', 'kſ']],
    ['^(?i:k(?-i:s)k)k$', ['KsKk', 'kskK', 'KSKk', 'kskk']],
    ['(?i)^([A-Z]+|\\d+)$', ['Kſ', 'aa', 'é', 'İ', '42', '٧']],
    ['(?i)^[^a-z]+$', ['K', 'ſ', 'Ä', '😀', '123', 'ı']],
    ['(?i)^[[:upper:]]$', ['K', 'K', 'ſ', 'Ä', 'δ', 'ß']],
    ['(?i)^[[:^upper:]\\W]$', ['K', 'ſ', '!', 'é', 'a', '0']],
    ['(?i)^\\bK\\b$', ['K', 'K', ' K ', ' K ', 'xK']],
    ['(?i)^ss$', ['SS', 'ſS', 'ß', 'ẞ']],
    ['^\\pL\\p{decimal-number}+$', ['𐐀७42', 'a٤', '字４', '😀4', 'AⅥ']],
    ['^\\p{gReeK}+$', ['Ωα', 'µ', 'λσ1', 'AA']],
    ['(?i)^\\p{Greek}+$', ['Ωα', 'µ', 'Μ', 'A']],
    ['^\\P{^Han}+$', ['字漢', '😀', 'あ', 'a漢']],
    ['^[a\\p{^Han}]+$', ['a😀', '漢', 'a漢', 'あ']],
    ['(?i)^\\P{Lu}$', ['K', 'µ', 'ǅ', 'a', '0', '😀']],
    ['^\\p{Cased_Letter}\\p{ASCII}\\p{Any}$', ['ǅx😀', 'Aa\n', 'Ωéx', '漢x😀']],
    ['^\\p{Assigned}$', ['🫨', '🫩', 'A', '😀', '𑼀', '\u0378']],
    ['^\\p{Kawi}$', ['𑼀', 'A', '🫩']],
    ['^\\p{^Any}$', ['a', '', '😀']],
  ];

  for (const [pattern, inputs] of cases) {
    const schema = '#Text: =~' + JSON.stringify(pattern);
    const program = load(schema);
    const validator = program.compile('#Text');
    for (const input of inputs) {
      const comparison = JSON.stringify(input) + ' =~ ' + JSON.stringify(pattern);
      const oracle = reference('x: ' + comparison, ['export', '-e', 'x', '-']);
      assert.equal(oracle.status, 0, comparison + '\n' + oracle.stderr);
      const expected = JSON.parse(oracle.stdout);
      assert.equal(validator.check(input), expected, comparison);
      assert.equal(validator.validate(input).ok, expected, comparison);
      assert.equal(program.complete('#Text', input).ok, expected, comparison);
      assert.equal(load(schema + '\nx: #Text & ' + JSON.stringify(input)).evaluate().ok, expected, comparison);
      assert.equal(load('x: ' + comparison).evaluate('x').value, expected, comparison);
    }
  }

  for (const pattern of ['\\p{Old_Italic}', '\\p{IsGreek}', '[a-\\p{Greek}]', '\\p{}', '\\p{L']) {
    const comparison = '"a" =~ ' + JSON.stringify(pattern);
    assert.notEqual(reference('x: ' + comparison).status, 0, pattern);
    assert.throws(() => load('x: ' + comparison), (error) => error.diagnostic.code === 'unsupported', pattern);
  }
});

test('Unicode regex constraints retain work limits and apply to closed label patterns', () => {
  const source = '#Table: {[=~"(?i)^\\\\p{Greek}+$"]: int}';
  const program = load(source);
  const validator = program.compile('#Table');
  for (const data of [{ µ: 2 }, { Ω: 1 }, { K: 1 }, { Ω: false }]) {
    const oracle = reference(source + '\nx: #Table & ' + JSON.stringify(data), ['export', '-e', 'x', '-']);
    const expected = oracle.status === 0;
    assert.equal(validator.check(data), expected);
    assert.equal(validator.validate(data).ok, expected);
    assert.equal(program.complete('#Table', data).ok, expected);
  }

  const wide = '\\pL'.repeat(130);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.throws(() => load('#Text: =~' + JSON.stringify(wide)), (error) => error.diagnostic.code === 'limit');
  }

  const match = load('#Text: =~' + JSON.stringify('(?i)^(\\p{Greek}+)+$'));
  const long = 'Ω'.repeat(100_000) + 'b';
  const compiled = match.compile('#Text');
  assert.equal(compiled.check(long), false);
  assert.equal(compiled.validate(long).error.code, 'limit');
  assert.equal(match.complete('#Text', long).error.code, 'limit');
});

test('new regex label patterns share matching through closures, completion and validation', () => {
  const source = String.raw`
#Table: {
  [=~"^(cache|store)-[0-9]+$" & !~"^cache-(0|9)+$"]: int
  [=~"^(meta|docs)$"]: string
}
`;
  const program = load(source);
  const validator = program.compile('#Table');
  for (const data of [
    { 'cache-01': 7, 'store-9': 0, meta: 'info' },
    { 'cache-9': 3 }, { 'cache-90': 3 }, { 'cache-1': false },
    { 'stores-9': 3 }, { 'store-9\n': 3 }, { 'store-٩': 3 },
    { meta: 3 }, { docs: 'also allowed' },
  ]) {
    const oracle = reference(source + '\nx: #Table & ' + JSON.stringify(data), ['export', '-e', 'x', '-']);
    const expected = oracle.status === 0;
    const input = JSON.stringify(data) + '\n' + oracle.stderr;
    assert.equal(program.complete('#Table', data).ok, expected, input);
    assert.equal(validator.check(data), expected, input);
    assert.equal(validator.validate(data).ok, expected, input);
  }
  assert.throws(() => program.jsonSchema('#Table'), (error) => error.diagnostic.code === 'unsupported');
});

test('portable regex projection agrees with Ajv and rejects bounded-engine-only patterns', async () => {
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const ajv = new Ajv2020({ strict: true, ownProperties: true });
  const source = String.raw`
#Name: =~"^(?:cache|store)$"
#Suffix: =~"^x|y$"
#Line: =~"(?m)^cat$"
#DotAll: =~"(?s)^a.b$"
#Unicode: =~"(?i)^\\p{Greek}$"
#Pair: =~"^..$"
#Space: =~"^[[:space:]]$"
#Word: =~"^\\b[a-z]{3}\\b$"
#Labels: {[=~"^a|b$" & !~"^(aa|bb)$"]: int}
#Linear: =~"^(a+)+$"
`;
  const program = load(source);
  for (const name of ['#Name','#Suffix','#Line','#DotAll','#Unicode','#Pair','#Space','#Word','#Labels']) {
    const check = program.compile(name).check;
    const projected = ajv.compile(program.jsonSchema(name));
    const strings = ['µ','Ω','a','x\ncat\ny','x\r cat','a\nb','cache','store','ax','xb','aa','bb','ab','axy','xyb','cat','x','a😀','😀😀','a\u2028','a\n','\r','\v','\u00a0'];
    const data = name === '#Labels' ? strings.map(key => ({[key]: 1})) : strings;
    for (const input of data) {
      assert.equal(projected(input), check(input), name + ' / ' + JSON.stringify(input));
    }
  }
  assert.throws(() => program.jsonSchema('#Linear'), (error) => error.diagnostic.code === 'unsupported');
});

test('regex expansion and matching share the semantic and validation budgets', () => {
  const pattern = '^(a+)+$';
  const contract = 'word!: =~' + JSON.stringify(pattern);
  const program = load([{file: 'regex.cue', text: '#Field: {' + contract + '}\n#Batch: [...#Field]'}]);
  const short = 'a'.repeat(80);
  const long = {word: 'a'.repeat(100_000) + 'b'};
  const validator = program.compile('#Field');
  assert.equal(validator.check({word: short}), true);
  assert.equal(validator.check({word: short + 'b'}), false);
  assert.equal(validator.validate({word: short + 'b'}).error.code, 'type');
  assert.equal(validator.check(long), false);
  const diagnostic = validator.validate(long).error;
  assert.equal(diagnostic.code, 'limit');
  assert.deepEqual(diagnostic.path, ['word']);
  assert.ok(diagnostic.sources.some(({file}) => file === 'regex.cue'));
  assert.equal(program.complete('#Field', long).error.code, 'limit');

  const batch = program.compile('#Batch');
  const repeated = Array.from({length: 2000}, () => ({word: short}));
  assert.equal(batch.check(repeated), false);
  assert.equal(batch.validate(repeated).error.code, 'limit');

  const name = 'a'.repeat(70_000) + 'b';
  const selector = load('#T: {[!~' + JSON.stringify(pattern) + ']: int}');
  const names = selector.compile('#T');
  assert.equal(names.check({[name]: 1}), false);
  assert.equal(names.validate({[name]: 1}).error.code, 'limit');
  assert.equal(selector.complete('#T', {[name]: 1}).error.code, 'limit');

  assert.throws(() => load('#T: =~"^(?:abcde){1000}$"'), (error) => error.diagnostic.code === 'limit');
  assert.throws(() => load('#T: =~"^' + '('.repeat(65) + 'a' + ')'.repeat(65) + '$"'),
    (error) => error.diagnostic.code === 'limit');
});

test('invalid regexes and unimplemented RE2 syntax fail explicitly', () => {
  for (const pattern of [
    '^(a)\\1$', '^a{1001}$', '^(a{100}){11}$', 'a{4,2}', 'a++', '[z-a]', '[^]', String.raw`[\b]`, '(',
    'a)', '(?<=a)b', String.raw`\q`, '^(?:a|[)$', 'a(?i-x)b', String.raw`^\p{Nonexistent}+$`,
  ]) {
    assert.throws(() => load('#T: =~' + JSON.stringify(pattern)), (error) =>
      error instanceof CueError && error.diagnostic.code === 'unsupported', pattern);
  }
});

test('nested definitions have lexical scopes distinct from data labels and export fields', () => {
  const cases = [
    '#T: 1\nx: {out: #T, #T: 2, inner: { #T: 3, out: #T }}',
    'x: {#N: int, out: #N, #N: 2}',
    'x: {#N: *2 | int, out: #N}',
    'x: {#N: policy, policy: 2, out: #N}',
    'x: {#N: {field!: int}, value: 2}',
    'x: {#N: 3, "#N":4, result: #N}\ny: [x.#N, x."#N", x["#N"]]',
    'x: {"#A": {#B:5}}\ny: x["#A"].#B',
    'x: {#A: int, #B: {#S: string}} & {#A: 2}\ny: [x.#A, x.#B.#S & "ok"]',
    'x: {#A: 1} & {#B: 2}\ny: [x.#A, x.#B]',
    'x: {#A: 2, y: x.#A}',
    '#R: {#A: {#B: 2}, y: #R.#A.#B}\nx: #R',
    '#R: {x: 2}\ny: #R & {#A: 3}\nz: y.#A',
    'r: {#S:{x:1}, #S:{y:2}}\nx:r.#S',
    '#R: {#S:{x:1}}\nx: #R & {#S:{y:2}}',
    'x: close({x: 2}) & {#A: 3}\nz: x.#A',
    '#R: {[string]: int, #Label: "tag"}\nx: #R & {(#R.#Label): 1}',
    '#R: {#Item: {mode!: "on", options: {enabled: bool}}}\nx: #R.#Item & {mode:"on",options: {enabled: true}}',
    '#R: {#Item: {mode!: "on", options: {enabled: bool}}}\nx: #R.#Item & {mode:"on",options: {enabled: true, other: true}}',
    '#R: {#Meta: {#A: 3}, #Meta, x: 2}\nx: #R\ny: x.#A',
    'x: {#Item: {a: int}, #Item, b: 2} & {a: 1}',
    'x: [for n in [1,2] {{#Item:n, value:#Item}}]\ny: x[1].#Item',
    'x: {for n in [1] {#Item: n}}\ny: x.#Item',
    'x: len({#A: 1, "#A": 2, value: 3})',
    'x: {#A: 3,a:2} == {#A: 4,a:2}',
    'x: {#A: 1, field: true} | {#A: 2, field: true}',
    'x: *{#A: 1, field: true} | {#A: 2, field: true}',
    'x: {#A: 1 & 2, field: false} | {field: true}',
    'x: {#A: {v: 1&2}}',
    'x: {#A: 1} & {#A: 2}',
    'x: {#A: _|_}',
    'import "list"\nx: {#A: list.Contains(1) & [2]}',
    'import "list"\nx: {#A: list.MinItems(1) & [...int]}',
    'import "list"\nx: list.MatchN([{#T:1,a:2}],1,{#T:2,a:2})',
  ];
  for (const source of cases) {
    const oracle = reference(source);
    const actual = load(source).evaluate();
    assert.equal(actual.ok, oracle.status === 0, source + '\n' + oracle.stderr);
    if (actual.ok) assert.deepEqual(JSON.parse(JSON.stringify(actual.value)), JSON.parse(oracle.stdout), source);
  }
});

test('qualified nested schema APIs preserve type names, hidden definitions and recursive closure', async () => {
  const source = `
#Package: {
  #Settings: { mode!: "service", port: *80 | int, transport!: {id!: string} }
  settings?: #Settings
}
config: {
  #Settings: { host!: string }
  "#Settings": "a separate data field"
}
"#Package.#Settings": "ordinary package data with punctuation"
`.replace('\\n"#Package.#Settings": "ordinary package data with punctuation"', '');
  const program = load(source);
  const name = '#Package.#Settings';
  const {default: Ajv2020} = await import('ajv/dist/2020.js');
  const ajv = new Ajv2020({strict: true, ownProperties: true});
  const projected = ajv.compile(program.jsonSchema(name));
  const validator = program.compile(name);
  for (const input of [
    {mode: 'service', transport: {id:'http'}},
    {mode: 'service', port: 81, transport: {id:'http'}},
    {mode: 'service', port: 1.5, transport: {id:'http'}},
    {mode: 'service', transport: {id:'http', timeout: 5}},
    {mode: 'service', transport: {id:5}},
    {mode: 'client', transport: {id:'http'}},
    {mode: 'service', transport: {id:'http'}, '#Settings': 3},
  ]) {
    const oracle = reference(source + '\nx: ' + name + ' & ' + JSON.stringify(input), ['export','-e','x','-']);
    const result = program.complete(name, input);
    const label = JSON.stringify(input) + '\n' + oracle.stderr;
    assert.equal(result.ok, oracle.status === 0, label);
    if (result.ok) assert.deepEqual(JSON.parse(JSON.stringify(result.value)), JSON.parse(oracle.stdout), label);

    const dense = {port:80, ...input};
    assert.equal(validator.check(dense), result.ok, label);
    assert.equal(validator.validate(dense).ok, result.ok, label);
    assert.equal(projected(dense), result.ok, label);
  }

  const text = program.types(name).declaration;
  assert.match(text, /^export type Settings = /);
  assert.doesNotMatch(text, /#Package|#Settings/);
  assert.throws(() => program.types([name, 'config.#Settings']), (error) =>
    error.diagnostic?.code === 'unsupported' && /Duplicate generated type Settings/.test(error.message));
  assert.equal(program.compile('config.#Settings').check({host: 'localhost'}), true);
  assert.equal(program.evaluate('config').value['#Settings'], 'a separate data field');
  const exact = load('a: {#N:1}\n"a.#N": 2');
  assert.equal(exact.evaluate('a.#N').value, 2);
});

test('qualified nested definitions resolve live fields independently on every use', () => {
  const schema = String.raw`
#API:{
  namespace:{
    #Job:{
      n: *2 | int
      doubled: n*2
      text: "\(n)"
      next?: #Job
    }
    job!: #Job
  }
}
#Alias:#API.namespace.#Job
`;
  const program = load(schema);
  for (const [selection, inputs] of [
    ['#API.namespace.#Job', [{}, {n:4,next:{n:5}}, {n:4,doubled:5}, {next:{extra:true}}]],
    ['#Alias', [{}, {n:4,next:{n:5}}, {next:{n:4,doubled:5}}]],
    ['#API', [{namespace:{job:{}}}, {namespace:{job:{n:4,next:{n:5}}}}, {namespace:{job:{n:4,doubled:5}}}]],
  ]) {
    const compiled = program.compile(selection);
    for (const input of inputs) {
      const source = schema + '\nx: ' + selection + ' & ' + JSON.stringify(input);
      const oracle = reference(source, ['export','-e','x','-']);
      const result = program.complete(selection, input);
      assert.equal(result.ok, oracle.status === 0, source + '\n' + oracle.stderr);
      if (!result.ok) continue;

      const expected = JSON.parse(oracle.stdout);
      assert.deepEqual(JSON.parse(JSON.stringify(result.value)), expected, source);
      assert.deepEqual(JSON.parse(load(source).exportJson('x')), expected, source);
      assert.equal(compiled.check(expected), true);
      assert.equal(compiled.validate(expected).ok, true);
    }
  }

  const type = program.types('#API.namespace.#Job');
  assert.match(type.declaration, /^export type Job = /);
  assert.match(type.declaration, /"next"\?: Job/);
  assert.ok(type.runtimeOnly.includes('computed field equality'));
  assert.throws(() => program.jsonSchema('#API.namespace.#Job'), error => error.diagnostic?.code === 'unsupported');
});

test('hidden live definitions preserve incompleteness and reject definite conflicts', () => {
  for (const body of [
    'n:int, doubled:n*2',
    'n:2|3, doubled:n*2, doubled:5',
    'n:*2|int, doubled:n*2, doubled:4',
    'n:*2|int, doubled:n*2, doubled:5',
    'n:*0|int, quotient:1/n',
    'n:int, count:len(n)',
    'label:string, count:len(label)',
    'n:*2|int, doubled!:n*2, doubled!:5',
    'n:*2|int, doubled?:n*2, doubled?:5',
  ]) {
    const source = '#API:{#Job:{' + body + '},version:1}';
    const oracle = reference(source + '\nx:#API', ['export','-e','x','-']);
    const program = load(source);
    assert.equal(program.evaluate('#API').ok, oracle.status === 0, source + '\n' + oracle.stderr);
    assert.equal(program.complete('#API', {}).ok, oracle.status === 0, source);
    assert.equal(program.compile('#API').check({version:1}), oracle.status === 0, source);
  }

  const scoped = '#API:{n!:int,#Job:{doubled:n*2},job!:#Job}';
  const oracle = reference(scoped + '\nx:#API & {n:2, job:{}}', ['export','-e','x','-']);
  assert.equal(oracle.status, 0, oracle.stderr);
  const qualified = load(scoped);
  assert.equal(qualified.complete('#API.#Job', {}).error.code, 'unsupported');
  assert.throws(() => qualified.compile('#API.#Job'), error => error.diagnostic?.code === 'unsupported');

  const refined = '#API:{#Job:{n:*2|int, doubled:n*2},v:1}\nx:#API & {#Job:{n:3}}';
  const refinedOracle = reference(refined, ['export','-e','x','-']);
  assert.equal(refinedOracle.status, 0, refinedOracle.stderr);
  assert.throws(() => load(refined), error => error.diagnostic?.code === 'unsupported');
});

test('captured nested definitions read their enclosing receiver during completion and validation', () => {
  const schema = String.raw`
#Service:{
  base!: int
  name!: string
  #Job:{out:base*2, label:"\(name)"}
  job!:#Job
  detail:{
    #Check:{value:base*2, value:6}
    ready: true
  }
}
#Both:{first!: #Service, second!: #Service}
`;
  const program = load(schema);
  const validator = program.compile('#Service');
  for (const [input, supplied] of [
    [{base:3,name:'east',job:{}}, {base:3,name:'east',job:{out:6,label:'east'},detail:{ready:true}}],
    [{base:2,name:'east',job:{}}, {base:2,name:'east',job:{out:4,label:'east'},detail:{ready:true}}],
    [{base:3,name:'west',job:{out:4}}, {base:3,name:'west',job:{out:4,label:'west'},detail:{ready:true}}],
    [{base:3,name:'west',job:{}}, {base:3,name:'west',job:{out:6,label:'west'},detail:{ready:true}}],
  ]) {
    for (const [data, compiled] of [[input, false], [supplied, true]]) {
      const source = schema + '\nx:#Service & ' + JSON.stringify(data);
      const official = reference(source, ['export','-e','x','-']);
      const result = program.complete('#Service', data);
      const valid = official.status === 0;
      assert.equal(result.ok, valid, source + '\n' + official.stderr);
      if (result.ok) {
        const expected = JSON.parse(official.stdout);
        assert.deepEqual(JSON.parse(JSON.stringify(result.value)), expected);
        assert.deepEqual(JSON.parse(load(source).exportJson('x')), expected);
        assert.equal(validator.check(expected), true);
        assert.equal(validator.validate(expected).ok, true);
      }
      if (compiled) {
        assert.equal(validator.check(data), valid);
        assert.equal(validator.validate(data).ok, valid);
      }
    }
  }
  const first = {base:3,name:'east',job:{out:6,label:'east'},detail:{ready:true}};
  const second = {base:3,name:'west',job:{out:6,label:'west'},detail:{ready:true}};
  const both = program.compile('#Both');
  assert.equal(both.check({first,second}), true);
  assert.equal(both.check({first,second:{...second,job:first.job}}), false);

  const hidden = {base:2,name:'east',job:{out:4,label:'east'},detail:{ready:true}};
  assert.deepEqual(validator.validate(hidden).error.path, ['detail','#Check']);
  assert.throws(() => program.jsonSchema('#Service'), error => error.diagnostic?.code === 'unsupported');
  assert.ok(program.types('#Service').runtimeOnly.includes('live definition captures'));
});

test('hidden captures participate in fallback, recursion, and JSON final validation', () => {
  const schema = `
import "encoding/json"
#Choice:*{kind:"a",n:*1|int,#D:{check:n*2,check:6}} | {kind:"b",n:3}
#Node:{n!:int,next?:#Node,#D:{check:n*2,check:6}}
#Envelope:{text!:json.Validate(#Node)}
`;
  const program = load(schema);
  for (const [name, input, expected] of [
    ['#Choice', {}, {kind:'b',n:3}],
    ['#Choice', {kind:'a',n:3}, {kind:'a',n:3}],
    ['#Choice', {kind:'a',n:2}, undefined],
    ['#Node', {n:3,next:{n:3}}, {n:3,next:{n:3}}],
    ['#Node', {n:3,next:{n:2}}, undefined],
    ['#Envelope', {text:'{"n":3,"next":{"n":3}}'}, {text:'{"n":3,"next":{"n":3}}'}],
    ['#Envelope', {text:'{"n":3,"next":{"n":2}}'}, undefined],
  ]) {
    const source = schema + '\nx:' + name + ' & ' + JSON.stringify(input);
    const official = reference(source, ['export','-e','x','-']);
    const valid = expected !== undefined;
    assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
    const result = program.complete(name, input);
    assert.equal(result.ok, valid, source);
    if (result.ok) assert.deepEqual(JSON.parse(JSON.stringify(result.value)), expected, source);
    const validator = program.compile(name);
    const concrete = expected ?? input;
    assert.equal(validator.check(concrete), valid, source);
    assert.equal(validator.validate(concrete).ok, valid, source);
  }

  const validator = program.compile('#Node');
  let deep = {n:3};
  for (let depth = 0; depth < 110; depth++) deep = {n:3,next:deep};
  assert.equal(validator.check(deep), false);
  assert.equal(validator.validate(deep).error.code, 'limit');
});

test('inconsistent nested definitions reject invisible configurations in all projections', async () => {
  const source = '#Bad: {inner: {#T: 1 & 2}, ready: true}\nx: #Bad';
  const oracle = reference(source);
  assert.notEqual(oracle.status, 0);
  assert.match(oracle.stderr, /#T/);
  const program = load([{file:'nested.cue',text:source}]);
  const data = {inner:{},ready:true};
  const invalid = program.complete('#Bad', data);
  assert.deepEqual(invalid.error.path, ['inner','#T']);
  assert.equal(invalid.error.code, 'conflict');
  assert.ok(invalid.error.sources.some(({file}) => file === 'nested.cue'));
  const validator = program.compile('#Bad');
  assert.equal(validator.check(data), false);
  assert.deepEqual(validator.validate(data).error.path, ['inner','#T']);
  assert.match(program.types('#Bad').declaration, /"inner": never/);
  const {default: Ajv2020} = await import('ajv/dist/2020.js');
  assert.equal(new Ajv2020({strict: true}).compile(program.jsonSchema('#Bad'))(data), false);
});

test('imported definitions retain an ellipsis through completion and projection', () => {
  const fixture = importFixture();
  const library = {
    file: 'profile/open.cue',
    text: 'package service\n#Open: {meta!: {name!: string}, ...}',
  };
  const files = [{
    file: 'main.cue',
    text: 'package root\nimport defs "example.test/app/profile:service"\n#App: defs.#Open',
  }];
  writeFileSync(join(fixture.directory, library.file), library.text);
  try {
    const program = load(files, {
      resolveImport(request) {
        const loaded = fixture.resolveImport(request);
        return request.packageName === 'service' && loaded ? [...loaded, library] : loaded;
      },
    });
    const { check } = program.compile('#App');
    for (const input of [
      {meta: {name: 'app'}, extra: true},
      {meta: {name: 'app', extra: true}},
    ]) {
      const official = fixture.exportRoot(files, '#App', input);
      const result = program.complete('#App', input);
      assert.equal(result.ok, official.status === 0, JSON.stringify(input) + '\n' + official.stderr);
      assert.equal(check(input), result.ok, JSON.stringify(input));
      if (result.ok) assert.deepEqual(JSON.parse(JSON.stringify(result.value)), JSON.parse(official.stdout));
    }
    assert.notEqual(program.jsonSchema('#App').additionalProperties, false);
  } finally {
    rmSync(fixture.directory, { recursive: true, force: true });
  }
});

test('imported package namespaces retain reusable nested definitions', () => {
  const fixture = importFixture();
  const library = {
    file: 'profile/nested.cue',
    text: `package service
#API: { #Request: { id!: string, body!: { count: int } }, #Version: 3 }
namespace: { #Flag: bool, "#Flag": "data" }
`,
  };
  writeFileSync(join(fixture.directory, library.file), library.text);
  try {
    for (const [expression, answer] of [
      ['defs.#API.#Request & {id:"test",body:{count:2}}', {id:'test',body:{count:2}}],
      ['defs.#API.#Request & {id:"test",body:{count:2,extra:true}}', undefined],
      ['[defs.#API.#Version, defs.namespace.#Flag & true, defs.namespace."#Flag"]', [3,true,'data']],
    ]) {
      const files = [{file:'main.cue',text:`package root
import defs "example.test/app/profile:service"
x: ${expression}
`}];
      const program = load(files, {
        resolveImport: (request) => {
          const loaded = fixture.resolveImport(request);
          return request.packageName === 'service' && loaded ? [...loaded, library] : loaded;
        },
      });
      const oracle = fixture.exportRoot(files, 'x');
      const actual = program.evaluate('x');
      assert.equal(actual.ok, oracle.status === 0, expression + '\n' + oracle.stderr);
      if (actual.ok) {
        assert.deepEqual(JSON.parse(JSON.stringify(actual.value)), JSON.parse(oracle.stdout), expression);
        assert.deepEqual(JSON.parse(JSON.stringify(actual.value)), answer, expression);
      }
    }
  } finally {
    rmSync(fixture.directory, {recursive:true,force:true});
  }
});

test('nested definition cycles and lexically missing names are explicit', () => {
  for (const [expression, code] of [
    ['r: {#A: #B, #B: #A, value: 1}', 'cycle'],
    ['r: {#A:2, "#A": 4}\nx: r.#B', 'reference'],
    ['r: {#A:2}\nx: r."#A"', 'reference'],
    ['r: {value:#A} & {#A: 2}', 'reference'],
  ]) {
    assert.throws(() => load(expression), (error) => error.diagnostic?.code === code, expression);
  }

  const chain = Array.from({length:100}, (_,i) => '#Alias' + i + ': #Alias' + (i+1)).join(', ');
  assert.throws(() => load('r: {' + chain + ', #Alias100: 1}'), (error) => error.diagnostic?.code === 'limit');
});

test('scalar definition reads follow the unified receiver in either conjunct order', () => {
  const cases = [
    ['{a:{#A:*1|int},b:a.#A}', '{a:{#A:2}}', {a:{},b:2}],
    ['{#A:*1|int,b:#A}', '{#A:2}', {b:2}],
    ['{a:[{#A:*1|int}],b:a[0].#A}', '{a:[{#A:2}]}', {a:[{}],b:2}],
    [
      '{a:{#A:*1|int},nested:{a:{#A:*3|int},b:a.#A},b:a.#A}',
      '{a:{#A:2},nested:{a:{#A:4}}}',
      {a:{},nested:{a:{},b:4},b:2},
    ],
  ];
  for (const [base, refinement, expected] of cases) {
    for (const layers of [[base, refinement], [refinement, base]]) {
      const schema = '#Rule: ' + layers.join(' & ');
      const program = load(schema);
      const validator = program.compile('#Rule');
      for (const [input, valid] of [
        [{}, true],
        [expected, true],
        [{...expected,b:3}, false],
        [{...expected,extra:true}, false],
      ]) {
        const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
        const official = reference(source, ['export','-e','x','-']);
        assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
        const authored = load(source).evaluate('x');
        const completed = program.complete('#Rule', input);
        assert.equal(authored.ok, valid, source);
        assert.equal(completed.ok, valid, source);
        if (valid) {
          assert.deepEqual(JSON.parse(official.stdout), expected);
          assert.deepEqual(JSON.parse(JSON.stringify(authored.value)), expected);
          assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected);
        }
        const concrete = valid ? expected : input;
        assert.equal(validator.check(concrete), valid, source);
        assert.equal(validator.validate(concrete).ok, valid, source);
      }
    }
  }
});

test('package composition preserves scalar definition refinements and error provenance', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cuerill-layered-'));
  try {
    const files = [
      {file:join(directory, 'base.cue'),text:'package app\n#Rule: {a:{#A:*1|int}, b:a.#A}'},
      {file:join(directory, 'refinement.cue'),text:'package app\n#Rule: {a:{#A:2}}\nx:#Rule'},
    ];
    for (const {file, text} of files) writeFileSync(file, text);
    for (const order of [files, files.toReversed()]) {
      const official = reference('', ['export','-e','x',...order.map(({file}) => file)]);
      assert.equal(official.status, 0, official.stderr);
      const program = load(order);
      assert.deepEqual(JSON.parse(program.exportJson('x')), JSON.parse(official.stdout));
      const rejected = program.complete('#Rule', {a:{},b:3});
      assert.equal(rejected.ok, false);
      assert.deepEqual(rejected.error.path, ['b']);
      assert.ok(rejected.error.sources.some(({file}) => file === files[0].file));
      assert.ok(rejected.error.sources.some(({file}) => file === files[1].file));
    }
  } finally {
    rmSync(directory, {recursive:true, force:true});
  }
});

test('refined scalar definition reads preserve surviving structural defaults', () => {
  const primary = '{cap:{#V:*2|4},count:cap.#V,tier:"primary"}';
  const fallback = '{cap:{#V:*3|5},count:cap.#V,tier:"fallback"}';
  for (const [preference, bound, input, tier] of [
    ['*', '>=3', {name:'app'}, 'primary'],
    ['*', '3', {name:'app'}, 'fallback'],
    ['*', '>=3', {name:'app',count:3}, 'fallback'],
    ['*', '6', {name:'app'}, undefined],
    ['', '>=3', {name:'app'}, undefined],
    ['*', '3', {}, undefined],
  ]) {
    const base = '(' + preference + primary + ' | ' + fallback + ')';
    const refinement = '{cap:{#V:' + bound + '},name!:string}';
    for (const layers of [[base, refinement], [refinement, base]]) {
      const schema = '#Rule:' + layers.join(' & ');
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const official = reference(source, ['export','-e','x','-']);
      const valid = tier !== undefined;
      assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
      const program = load(schema);
      const completed = program.complete('#Rule', input);
      const authored = load(source).evaluate('x');
      assert.equal(completed.ok, valid, source);
      assert.equal(authored.ok, valid, source);
      if (valid) {
        const expected = JSON.parse(official.stdout);
        assert.equal(expected.tier, tier);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected);
        assert.deepEqual(JSON.parse(JSON.stringify(authored.value)), expected);
        const validator = program.compile('#Rule');
        assert.equal(validator.check(expected), true);
        assert.equal(validator.validate(expected).ok, true);
      }
    }
  }
});

test('later conjuncts supply or narrow scalar definition receivers without exposing the namespace', () => {
  const cases = [
    ['{a!:{#V:*1|int},v:a.#V}', '{a:{#V:2}}', {a:{},v:2}],
    ['{a?:{#V:2},v:a.#V}', '{a:{}}', {a:{},v:2}],
    ['{a:({#V:1}|{#V:2}),v:a.#V}', '{a:{#V:2}}', {a:{},v:2}],
    ['{a:(*{#V:1}|{#V:2}),v:a.#V}', '{a:{#V:2}}', {a:{},v:2}],
    ['{a:{#D:{#V:*1|int}},v:a.#D.#V}', '{a:{#D:{#V:2}}}', {a:{},v:2}],
  ];
  for (const [base, refinement, expected] of cases) {
    for (const layers of [[base, refinement], [refinement, base]]) {
      const schema = '#Rule:' + layers.join(' & ');
      const model = load(schema);
      const validator = model.compile('#Rule');
      for (const [input, valid] of [[{}, true], [{...expected,v:1}, false], [{...expected,a:{extra:true}}, false]]) {
        const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
        const official = reference(source, ['export','-e','x','-']);
        assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
        const authored = load(source).evaluate('x');
        const completed = model.complete('#Rule', input);
        assert.equal(authored.ok, valid, source);
        assert.equal(completed.ok, valid, source);
        if (valid) {
          assert.deepEqual(JSON.parse(official.stdout), expected, source);
          assert.deepEqual(JSON.parse(JSON.stringify(authored.value)), expected);
          assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected);
        }
        const concrete = valid ? expected : input;
        assert.equal(validator.check(concrete), valid, source);
        assert.equal(validator.validate(concrete).ok, valid, source);
      }
    }
  }
});

test('definition namespace refinements retain their provenance across files', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cuerill-namespace-'));
  try {
    const files = [
      {file:join(directory, 'base.cue'),text:'package app\n#Rule:{a!:{#D:{#V:*1|int}},v:a.#D.#V}'},
      {file:join(directory, 'refinement.cue'),text:'package app\n#Rule:{a:{#D:{#V:2}}}\nx:#Rule'},
    ];
    for (const {file, text} of files) writeFileSync(file, text);
    for (const order of [files, files.toReversed()]) {
      const official = reference('', ['export','-e','x',...order.map(({file}) => file)]);
      assert.equal(official.status, 0, official.stderr);
      const model = load(order);
      const expected = JSON.parse(official.stdout);
      assert.deepEqual(JSON.parse(model.exportJson('x')), expected);
      assert.equal(model.compile('#Rule').check(expected), true);
      const error = model.complete('#Rule', {v:1}).error;
      assert.deepEqual(error.path, ['v']);
      assert.ok(error.sources.some(({file}) => file === files[0].file));
      assert.ok(error.sources.some(({file}) => file === files[1].file));
    }
  } finally {
    rmSync(directory, {recursive:true, force:true});
  }
});

test('tagged definition receivers select a scalar constraint from supplied data in compiled validation', () => {
  const schema = String.raw`#Rule: {
  receiver!: {#D:{#V:1}, tag:"small"} | {#D:{#V:2}, tag:"large"}
  value: receiver.#D.#V
  doubled: value * 2
}`;
  const model = load([{file:'tagged.cue',text:schema}]);
  const validator = model.compile('#Rule');
  const cases = [
    [{receiver:{tag:'small'}}, true],
    [{receiver:{tag:'large'},value:2,doubled:4}, true],
    [{receiver:{tag:'large'},value:1,doubled:2}, false],
    [{receiver:{tag:'small'},value:2,doubled:4}, false],
    [{receiver:{tag:'large'},value:2,doubled:5}, false],
    [{receiver:{tag:'unknown'},value:1,doubled:2}, false],
    [{receiver:{}}, false],
    [{}, false],
  ];
  for (const [input, valid] of cases) {
    const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
    const official = reference(source, ['export','-e','x','-']);
    assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
    const completed = model.complete('#Rule', input);
    const authored = load(source).evaluate('x');
    assert.equal(completed.ok, valid, source);
    assert.equal(authored.ok, valid, source);
    if (valid) {
      const expected = JSON.parse(official.stdout);
      assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected);
      assert.deepEqual(JSON.parse(JSON.stringify(authored.value)), expected);
      assert.equal(validator.check(expected), true);
      assert.equal(validator.validate(expected).ok, true);
    } else {
      assert.equal(validator.check(input), false);
      assert.equal(validator.validate(input).ok, false);
    }
  }

  const wrongArm = validator.validate({receiver:{tag:'small'},value:2,doubled:4});
  assert.deepEqual(wrongArm.error.path, ['value']);
  assert.equal(wrongArm.error.sources[0].file, 'tagged.cue');
  assert.ok(wrongArm.error.sources.some(({line}) => line === 2));
  assert.throws(() => model.jsonSchema('#Rule'), (error) => error.diagnostic?.code === 'unsupported');
});

test('definition-only namespaces share closure across named embeddings', () => {
  const base = '#Base:{a:{#D:{#V:*1|int}},v:a.#D.#V}';
  const refined = '#Refined:{a:{#D:{#V:2,#Extra:4}},name!:string}';
  for (const parts of [['#Base','#Refined'], ['#Refined','#Base']]) {
    const schema = [base, refined, '#Rule:{' + parts.join(',') + '}'].join('\n');
    const model = load(schema);
    const validator = model.compile('#Rule');
    for (const [input, valid] of [[{name:'ok'}, true], [{name:'ok',v:1}, false], [{name:'ok',a:{newField:3}}, false], [{}, false]]) {
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const official = reference(source, ['export','-e','x','-']);
      assert.equal(official.status === 0, valid, official.stderr);
      const result = model.complete('#Rule', input);
      const authored = load(source).evaluate('x');
      assert.equal(result.ok, valid, source);
      assert.equal(authored.ok, valid, source);
      if (valid) {
        const expected = JSON.parse(official.stdout);
        assert.deepEqual(expected, {a:{},v:2,name:'ok'});
        assert.deepEqual(JSON.parse(JSON.stringify(result.value)), expected);
        assert.deepEqual(JSON.parse(JSON.stringify(authored.value)), expected);
        assert.equal(validator.check(expected), true);
      } else {
        assert.equal(validator.check(input), false);
      }
    }
  }
});

test('nested definition bodies share recursive closure after three authored layers', () => {
  const layers = [
    '{ns:{#Item:{name!:string, size:*1|int, config:{a:1}, items:[{a:1}]}}}',
    '{ns:{#Item:{size:*2|int, config:{b:2}, items:[{b:2}]}}}',
    '{ns:{#Item:{size:2, config:{c:3}, items:[{c:3}], optional?:bool}}}',
  ];
  const inputs = [
    [{name:'ok'}, true],
    [{name:'ok', optional:true}, true],
    [{name:'ok', size:1}, false],
    [{name:'ok', config:{unexpected:1}}, false],
    [{name:'ok', items:[{unexpected:1}]}, false],
    [{name:'ok', extra:true}, false],
    [{name:'ok', optional:3}, false],
    [{}, false],
  ];
  for (const order of [[0,1,2],[0,2,1],[1,0,2],[1,2,0],[2,0,1],[2,1,0]]) {
    const schema = '#Root:' + order.map((index) => layers[index]).join(' & ');
    const model = load(schema);
    const name = '#Root.ns.#Item';
    const validator = model.compile(name);
    assert.match(model.types(name).declaration, /"name": string/);
    for (const [input, valid] of inputs) {
      const source = schema + '\nout:' + name + ' & ' + JSON.stringify(input);
      const oracle = reference(source, ['export','-e','out','-']);
      assert.equal(oracle.status === 0, valid, source + '\n' + oracle.stderr);
      const authored = load(source).evaluate('out');
      const completed = model.complete(name, input);
      assert.equal(authored.ok, valid, source);
      assert.equal(completed.ok, valid, source);
      const expected = valid ? JSON.parse(oracle.stdout) : input;
      if (valid) {
        assert.deepEqual(JSON.parse(JSON.stringify(authored.value)), expected, source);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, source);
      }
      assert.equal(validator.check(expected), valid, source);
      assert.equal(validator.validate(expected).ok, valid, source);
    }
  }
});

test('layered nested definitions retain explicit closure and ellipses at their own receivers', () => {
  const cases = [
    ['{a:1}', '{b:2}', '', true],
    ['{a:1}', '{b:2}', '& {extra:3}', false],
    ['{a:1,...}', '{b:2}', '& {extra:3}', true],
    ['{p:{a:1,...}}', '{p:{b:2}}', '& {p:{extra:3}}', true],
    ['{p:{a:1,...}}', '{p:{b:2}}', '& {extra:3}', false],
    ['{p:{f:*1|int}}', '{p:{f:*2|int}}', '& {p:{f:>=2}}', true],
    ['close({a:1})', '{b:2}', '', false],
    ['close({p:{a:1}})', '{p:{b:2}}', '& {p:{extra:3}}', true],
    ['{p:close({a:1})}', '{p:{b:2}}', '', false],
    ['{p:#Independent}', '{p:{b:2}}', '', false],
    ['close({a:1})', '{b?:int}', '', true],
  ];
  for (const [a, b, additional, valid] of cases) {
    for (const [left, right] of [[a,b],[b,a]]) {
      const source = '#Independent:{a:1}\nns:{#S:' + left + '} & {#S:' + right + '}\nout:ns.#S ' + additional;
      const official = reference(source, ['export','-e','out','-']);
      assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
      const result = load(source).evaluate('out');
      assert.equal(result.ok, valid, source);
      if (result.ok) assert.deepEqual(JSON.parse(JSON.stringify(result.value)), JSON.parse(official.stdout), source);
      else assert.notEqual(result.error.code, 'unsupported', source);
    }
  }

  for (const source of [
    'ns:close({#S:{a:1}}) & close({#S:{b:2}})\nout:ns.#S',
    'ns:{#Top:{#S:{a:1}}} & {#Top:{#S:{b:2}}}\nout:ns.#Top.#S',
    'ns:{#Top:{#S:{b:2}}} & {#Top:{#S:{a:1}}}\nout:ns.#Top.#S',
  ]) {
    const official = reference(source, ['export','-e','out','-']);
    assert.equal(official.status, 0, source + '\n' + official.stderr);
    assert.deepEqual(JSON.parse(load(source).exportJson('out')), JSON.parse(official.stdout), source);
  }

  for (const required of [
    'ns:{#S:close({a:1})} & {#S:{b!:int}}',
    'ns:{#S:{b!:int}} & {#S:close({a:1})}',
  ]) {
    assert.notEqual(reference(required, ['export','-e','ns','-']).status, 0);
    assert.equal(load(required).evaluate('ns').error.code, 'conflict');
  }

  for (const [first, second] of [
    ['{p:{f:*1|int}}','{p:{f:*2|int}}'],
    ['{p:{f:*2|int}}','{p:{f:*1|int}}'],
  ]) {
    const schema = '#R:{ns:{#S:' + first + '}} & {ns:{#S:' + second + '}} & {ns:{#S:{p:{f:>=2}}}}';
    const source = schema + '\nout:#R.ns.#S';
    const official = reference(source, ['export','-e','out','-']);
    assert.equal(official.status, 0, source + '\n' + official.stderr);
    const expected = JSON.parse(official.stdout);
    assert.deepEqual(expected, {p:{f:2}});
    const model = load(source);
    assert.deepEqual(JSON.parse(model.exportJson('out')), expected);
    assert.deepEqual(JSON.parse(JSON.stringify(model.complete('#R.ns.#S', {}).value)), expected);
    assert.equal(model.compile('#R.ns.#S').check(expected), true);
    assert.equal(model.compile('#R.ns.#S').check({p:{f:3}}), true);
  }

  const independent = '#A:{ns:{#S:{a:1}}}\n#B:{ns:{#S:{b:2}}}\nns:#A & #B';
  assert.notEqual(reference(independent, ['export','-e','ns','-']).status, 0);
  assert.equal(load(independent).evaluate('ns').error.code, 'conflict');
});

test('layered scalar defaults leave explicit values available when selection needs reevaluation', () => {
  const schema = '#R:{ns:{#S:{list:[{f:*1|int}]}}} & {ns:{#S:{list:[{f:*3|int}]}}} & {ns:{#S:{list:[{f:2|*3}]}}}';
  const name = '#R.ns.#S';
  const model = load(schema);
  assert.notEqual(reference(schema + '\nout:' + name, ['export','-e','out','-']).status, 0);
  assert.equal(model.evaluate(name).error.code, 'unsupported');
  assert.equal(model.complete(name, {}).error.code, 'unsupported');
  const validator = model.compile(name);
  for (const [f, valid] of [[2,true],[3,true],[4,false]]) {
    const input = {list:[{f}]};
    const official = reference(schema + '\nout:' + name + ' & ' + JSON.stringify(input), ['export','-e','out','-']);
    assert.equal(official.status === 0, valid, official.stderr);
    const result = model.complete(name, input);
    assert.equal(result.ok, valid);
    assert.equal(validator.check(input), valid);
    assert.equal(validator.validate(input).ok, valid);
    if (result.ok) assert.deepEqual(JSON.parse(JSON.stringify(result.value)), JSON.parse(official.stdout));
  }
});

test('composite nested definition closure spans named embeddings and preserves file provenance', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cuerill-composite-closure-'));
  try {
    const base = {file:join(directory, 'base.cue'),text:'package shapes\n#Base:{ns:{#S:{name!:string, n:*1|int, p:{a:1}}}}'};
    const extra = {file:join(directory, 'extra.cue'),text:'package shapes\n#Extra:{ns:{#S:{n:2, p:{b:2}}}}'};
    for (const embeddings of ['#Base,#Extra','#Extra,#Base']) {
      const root = {file:join(directory, 'root.cue'),text:'package shapes\n#R:{' + embeddings + '}\nout:#R.ns.#S & {name:"ok"}'};
      const files = [root,base,extra];
      for (const {file, text} of files) writeFileSync(file, text);
      for (const order of [files,files.toReversed()]) {
        const official = reference('', ['export','-e','out',...order.map(({file}) => file)]);
        assert.equal(official.status, 0, official.stderr);
        const model = load(order);
        const expected = JSON.parse(official.stdout);
        assert.deepEqual(JSON.parse(model.exportJson('out')), expected);
        assert.deepEqual(JSON.parse(JSON.stringify(model.complete('#R.ns.#S', {name:'ok'}).value)), expected);
        const validator = model.compile('#R.ns.#S');
        assert.equal(validator.check(expected), true);
        const invalid = validator.validate({...expected, n:1});
        assert.equal(invalid.ok, false);
        assert.deepEqual(invalid.error.path, ['n']);
        for (const {file} of [base,extra]) assert.ok(invalid.error.sources.some((span) => span.file === file));
      }
    }
  } finally {
    rmSync(directory, {recursive:true, force:true});
  }
});

test('missing or indistinguishable definition receivers remain explicit', () => {
  const cases = [
    ['{a!: {#V:1},v:a.#V}', [{}, {a:{}}], [false, true], false],
    ['{a?: {#V:1},v:a.#V}', [{}, {a:{}}], [false, true], true],
    ['{a: (*{#V:1}|{#V:2}),v:a.#V}', [{}, {v:2}], [true, false], true],
    ['{a: ({#V:1}|{#V:2}),v:a.#V}', [{}, {v:2}], [false, false], true],
  ];
  for (const [body, inputs, statuses, needsProof] of cases) {
    const schema = '#Rule:' + body;
    const program = load(schema);
    for (const [index, input] of inputs.entries()) {
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const official = reference(source, ['export','-e','x','-']);
      const result = program.complete('#Rule', input);
      assert.equal(official.status === 0, statuses[index], source + '\n' + official.stderr);
      assert.equal(result.ok, statuses[index], source);
      if (result.ok) assert.deepEqual(JSON.parse(JSON.stringify(result.value)), JSON.parse(official.stdout));
    }
    if (needsProof) assert.throws(() => program.compile('#Rule'), (error) => error.diagnostic?.code === 'unsupported');
  }
});

test('compound scalar definition operands follow refined definitions across layer permutations', () => {
  const base = String.raw`{
    a: {#V:*1|number, #Text:*"p"|string}
    #Local: *8|int
    computed: a.#V * 2
    ready: a.#V + 1 > 2
    title: "\(a.#Text)-\(a.#V)-\(#Local)"
    bounded!: >=a.#V
    prefix!: =~a.#Text
  }`;
  const lower = '{a:{#V:>=1.5}}';
  const final = '{a:{#V:1.75,#Text:"^ok"}, #Local:9}';
  for (const layers of [
    [base, lower, final], [base, final, lower], [lower, base, final],
    [lower, final, base], [final, base, lower], [final, lower, base],
  ]) {
    const schema = '#Rule:' + layers.join(' & ');
    const model = load(schema);
    const validator = model.compile('#Rule');
    const validData = {bounded:2,prefix:'okay'};
    for (const [input, valid] of [
      [validData, true],
      [{...validData,computed:4}, false],
      [{...validData,ready:false}, false],
      [{...validData,title:'old'}, false],
      [{...validData,bounded:1}, false],
      [{...validData,prefix:'bad'}, false],
      [{prefix:'okay'}, false],
    ]) {
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const official = reference(source, ['export','-e','x','-']);
      const authored = load(source).evaluate('x');
      const completed = model.complete('#Rule', input);
      assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
      assert.equal(authored.ok, valid, source);
      assert.equal(completed.ok, valid, source);
      if (valid) {
        const expected = JSON.parse(official.stdout);
        assert.deepEqual(expected, {a:{},computed:3.5,ready:true,title:'^ok-1.75-9',...validData});
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected);
        assert.deepEqual(JSON.parse(JSON.stringify(authored.value)), expected);
        assert.equal(validator.check(expected), true);
        assert.equal(validator.validate(expected).ok, true);
      } else {
        assert.equal(validator.check(input), false);
        assert.equal(validator.validate(input).ok, false);
      }
    }
  }
});

test('compiled compound definition operands preserve numeric kinds and authored spelling across tagged choices', () => {
  const schema = String.raw`#Rule: {
    a!: {tag:"first", #V:*2|int, #Text:"one"} | {tag:"second", #V:*3.0|number, #Text:"two"}
    num: a.#V / 4
    greater: a.#V + 1 > 3
    equalTo: a.#V == 3
    label: "\(a.#Text)-\(a.#V)"
    calculated: "\(a.#V + 0.5)"
    limit!: >=a.#V
  }`;
  const model = load([{file:'compound.cue',text:schema}]);
  const validator = model.compile('#Rule');
  for (const [tag, limit, completeOutput] of [
    ['first', 2, {num:0.5,greater:false,equalTo:false,label:'one-2',calculated:'2.5'}],
    ['second', 3, {num:0.75,greater:true,equalTo:true,label:'two-3.0',calculated:'3.5'}],
  ]) {
    const data = {a:{tag},limit};
    const expected = {...data,...completeOutput};
    for (const [input, valid] of [
      [data, true],
      [expected, true],
      [{...expected,limit:limit-1}, false],
      [{...expected,num:9}, false],
      [{...expected,greater:!expected.greater}, false],
      [{...expected,equalTo:!expected.equalTo}, false],
      [{...expected,label:'bad'}, false],
      [{...expected,calculated:'bad'}, false],
    ]) {
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const official = reference(source, ['export','-e','x','-']);
      const completed = model.complete('#Rule', input);
      assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
      assert.equal(completed.ok, valid, source);
      if (valid) {
        assert.deepEqual(JSON.parse(official.stdout), expected, source);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, source);
        assert.deepEqual(JSON.parse(load(source).exportJson('x')), expected, source);
      }
      const output = valid ? expected : input;
      assert.equal(validator.check(output), valid, source);
      assert.equal(validator.validate(output).ok, valid, source);
    }
  }

  const kindSchema = '#Kind:{a!: {tag:"int",#V:2}|{tag:"float",#V:2.0}, ok:div(a.#V,2)==1}';
  const kindModel = load(kindSchema);
  const kindValidator = kindModel.compile('#Kind');
  for (const [tag, valid] of [['int', true], ['float', false]]) {
    const data = {a:{tag},ok:true};
    const official = reference(kindSchema + '\nx:#Kind & ' + JSON.stringify(data), ['export','-e','x','-']);
    assert.equal(official.status === 0, valid, official.stderr);
    assert.equal(kindModel.complete('#Kind', data).ok, valid);
    assert.equal(kindValidator.check(data), valid);
    assert.equal(kindValidator.validate(data).ok, valid);
  }
});

test('JSON Final postpones compound definition reads until a receiver is selected', () => {
  const body = String.raw`{
    a!: {tag:"x",#V:2.0} | {tag:"y",#V:3}
    value: a.#V + 0.5
    label: "\(a.#V)"
    ready: a.#V > 2
  }`;
  for (const named of [true, false]) {
    const schema = 'import "encoding/json"\n' +
      (named ? '#Item:' + body + '\n' : '') +
      '#Rule:{doc!:json.Validate(' + (named ? '#Item' : body) + ')}';
    const model = load(schema);
    const validator = model.compile('#Rule');
    for (const [json, valid] of [
      [{}, false],
      [{a:{},value:'pending'}, true],
      [{a:{tag:'x'},value:2.5,label:'2.0',ready:false}, true],
      [{a:{tag:'x'},label:'2'}, false],
      [{a:{tag:'y'},value:3.5,label:'3',ready:true}, true],
      [{a:{tag:'y'},ready:false}, false],
      [{a:{tag:'unknown'},value:3.5}, false],
    ]) {
      const input = {doc:JSON.stringify(json)};
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const official = reference(source, ['export','-e','x','-']);
      assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
      assert.equal(model.complete('#Rule', input).ok, valid, source);
      assert.equal(validator.check(input), valid, source);
      assert.equal(validator.validate(input).ok, valid, source);
    }
  }
});

test('JSON Final rejects boolean definition bounds while compatible kinds can remain incomplete', () => {
  for (const op of ['>=', '<=', '=~', '!~']) {
    for (const [kind, valid] of [['bool', false], ['string', true], ['int', true], ['int|bool', true]]) {
      const body = '{receiver:{#V:' + kind + '},value:' + op + 'receiver.#V}';
      for (const named of [true, false]) {
        const schema = 'import "encoding/json"\n' +
          (named ? '#Item:' + body + '\n' : '') +
          '#Rule:{doc!:json.Validate(' + (named ? '#Item' : body) + ')}';
        const model = load(schema);
        const validator = model.compile('#Rule');
        for (const json of [{}, {receiver:{},value:'present'}]) {
          const input = {doc:JSON.stringify(json)};
          const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
          const official = reference(source, ['export','-e','x','-']);
          assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
          assert.equal(model.complete('#Rule', input).ok, valid, source);
          assert.equal(validator.check(input), valid, source);
          assert.equal(validator.validate(input).ok, valid, source);
        }
      }
    }
  }
});

test('ambiguous, nonconcrete and cyclic compound definition operands remain explicit', () => {
  const cases = [
    ['{a:{#V:int},v:a.#V+1}', 'incomplete'],
    ['{a:{#V:1|2},v:a.#V+1}', 'incomplete'],
    ['{a:({#V:1}|{#V:2}),v:a.#V+1}', 'unsupported'],
  ];
  for (const [body, code] of cases) {
    const schema = '#Rule:' + body;
    const official = reference(schema + '\nx:#Rule', ['export','-e','x','-']);
    assert.notEqual(official.status, 0, schema);
    const model = load(schema);
    assert.equal(model.complete('#Rule', {}).error.code, code, schema);
    assert.throws(() => model.compile('#Rule'), (error) => error.diagnostic?.code === 'unsupported', schema);
  }

  const cycle = 'x:{a:{#V:v},v:a.#V+1}';
  assert.notEqual(reference(cycle, ['export','-e','x','-']).status, 0);
  assert.throws(() => load(cycle), (error) => error.diagnostic?.code === 'cycle');

  const schema = '#Rule:{a!: {tag:"int",#V:2},v:a.#V/2}';
  const integer = schema + '\nx:#Rule & {a:{tag:"int"},v:1}';
  const float = schema + '\nx:#Rule & {a:{tag:"int"},v:1.0}';
  assert.notEqual(reference(integer, ['export','-e','x','-']).status, 0);
  assert.equal(reference(float, ['export','-e','x','-']).status, 0);
  const model = load(schema);
  assert.equal(model.compile('#Rule').check({a:{tag:'int'},v:1}), false);
  assert.equal(JSON.parse(load(float).exportJson('x')).v, 1);
});

test('deferred scalar disjunctions recompute marked and inherited defaults after schema refinement', () => {
  const cases = [
    ['*a.#V|4', {}, 2],
    ['a.#V|*4', {}, 4],
    ['*(a.#V+1)|4', {}, 3],
    ['*(a.#V|2)|4', {}, 2],
    ['a.#V|4', {value:2}, 2],
    ['a.#V|4', {value:1}, undefined],
    ['(*a.#V|4)&(2|*4)', {}, undefined],
    ['(*a.#V|4)&(2|*4)&2', {}, 2],
    ['(*a.#V|4)&(2|*4)&(*2|4)', {}, undefined],
    ['(*a.#V|4)&(2|*4)&(*2|4)', {value:4}, 4],
    ['*(a.#V/0)|4', {}, 4],
  ];
  for (const [expression, input, expected] of cases) {
    const base = '{a:{#V:*1|int},value:' + expression + '}';
    const refinement = '{a:{#V:2}}';
    for (const parts of [[base, refinement], [refinement, base]]) {
      const schema = '#Rule:' + parts.join(' & ');
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const official = reference(source, ['export','-e','x','-']);
      const valid = expected !== undefined;
      assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
      const program = load(schema);
      const completed = program.complete('#Rule', input);
      const authored = load(source).evaluate('x');
      assert.equal(completed.ok, valid, source);
      assert.equal(authored.ok, valid, source);
      const validator = program.compile('#Rule');
      if (valid) {
        const concrete = {a:{},value:expected};
        assert.deepEqual(JSON.parse(official.stdout), concrete);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), concrete);
        assert.deepEqual(JSON.parse(JSON.stringify(authored.value)), concrete);
        assert.equal(validator.check(concrete), true);
        assert.equal(validator.validate(concrete).ok, true);
      } else if (Object.hasOwn(input, 'value')) {
        assert.equal(validator.check({a:{},...input}), false);
      } else {
        assert.equal(completed.error.code, 'incomplete', source);
      }
    }
  }
});

test('filtering an inner choice discards its preference before an outer choice inherits it', () => {
  const cases = [
    ['{r:{#V:3},value:(*r.#V|1)|2,value:>=2}', {}],
    ['{r:{#V:3},value:>=2,value:(*r.#V|1)|2}', {}],
    ['{r:{#V:3},value:(*r.#V|1)|2}&{value:>=2}', {}],
    ['{r!:{tag:"i",#V:1}|{tag:"j",#V:2},value:(*r.#V|1)|3}&{value:>=2}', {r:{tag:'j'}}],
  ];
  for (const [body, supplied] of cases) {
    const schema = '#Rule:' + body;
    const program = load(schema);
    const validator = program.compile('#Rule');
    const receiver = supplied.r ?? {};
    const concreteValues = Object.hasOwn(receiver, 'tag') ? [2, 3] : [3, 2];
    for (const [input, valid] of [
      [supplied, false],
      ...concreteValues.map((value) => [{...supplied,value}, true]),
    ]) {
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const oracle = reference(source, ['export','-e','x','-']);
      assert.equal(oracle.status === 0, valid, source + '\n' + oracle.stderr);
      const completed = program.complete('#Rule', input);
      const authored = load(source).evaluate('x');
      assert.equal(completed.ok, valid, source);
      assert.equal(authored.ok, valid, source);
      if (valid) {
        const output = {r:receiver,value:input.value};
        assert.deepEqual(JSON.parse(oracle.stdout), output);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), output);
        assert.equal(validator.check(output), true);
      }
    }
  }

  const schema = '#Rule:{r:{#V:*2|int},v:(*r.#V|2)&(*4|int)&>=2,v:*4|int}';
  const oracle = reference(schema + '\nx:#Rule', ['export','-e','x','-']);
  assert.notEqual(oracle.status, 0);
  assert.equal(load(schema).complete('#Rule', {}).error.code, 'unsupported');
  for (const v of [2, 4]) {
    const model = load(schema);
    assert.equal(model.complete('#Rule', {v}).ok, true);
    assert.equal(model.compile('#Rule').check({r:{},v}), true);
  }
});

test('compiled layered choices select tagged definitions and preserve optional fallbacks', () => {
  const cases = [
    [
      '{a!:({tag:"one",#V:2}|{tag:"two",#V:3}),value:*(a.#V+1)|5}',
      [
        [{a:{tag:'one'}}, 3],
        [{a:{tag:'two'}}, 4],
        [{a:{tag:'one'},value:5}, 5],
        [{a:{tag:'one'},value:4}, undefined],
        [{a:{tag:'two'},value:3}, undefined],
        [{a:{tag:'missing'},value:5}, undefined],
      ],
    ],
    [
      '{a?:{#V:2},value:*a.#V|4}',
      [[{}, 4], [{a:{}}, 2], [{a:{},value:4}, 4], [{value:2}, undefined], [{value:3}, undefined]],
    ],
  ];
  for (const [body, inputs] of cases) {
    const schema = '#Rule:' + body;
    const program = load([{file:'layered.cue',text:schema}]);
    const validator = program.compile('#Rule');
    for (const [input, expected] of inputs) {
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const oracle = reference(source, ['export','-e','x','-']);
      const completed = program.complete('#Rule', input);
      const valid = expected !== undefined;
      assert.equal(oracle.status === 0, valid, source + '\n' + oracle.stderr);
      assert.equal(completed.ok, valid, source);
      if (valid) {
        const concrete = {...input,value:expected};
        assert.deepEqual(JSON.parse(oracle.stdout), concrete);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), concrete);
        assert.equal(validator.check(concrete), true, source);
        assert.equal(validator.validate(concrete).ok, true, source);
      } else {
        assert.equal(validator.check(input), false, source);
        const failure = validator.validate(input);
        assert.equal(failure.ok, false);
        assert.equal(failure.error.sources[0].file, 'layered.cue');
      }
    }
    assert.ok(program.types('#Rule').runtimeOnly.includes('layered field choice'));
    assert.throws(() => program.jsonSchema('#Rule'), (error) => error.diagnostic?.code === 'unsupported');
  }

  const untilSupplied = '#Rule:{a!:{#V:2}|{#V:3},value:a.#V|5}';
  const program = load(untilSupplied);
  assert.throws(() => program.compile('#Rule'), (error) => error.diagnostic?.code === 'unsupported');
  const source = untilSupplied + '\nx:#Rule & {a:{},value:5}';
  assert.notEqual(reference(source, ['export','-e','x','-']).status, 0);
  assert.equal(program.complete('#Rule', {a:{},value:5}).ok, false);
});

test('duplicate field declarations retain grouped preferences with a live definition arm', () => {
  for (const values of [
    ['value:*a.#V|4', 'value:2|*4', 'value:*2|4'],
    ['value:*2|4', 'value:*a.#V|4', 'value:2|*4'],
  ]) {
    const schema = '#Rule:{a:{#V:2},' + values.join(',') + '}';
    const program = load(schema);
    const validator = program.compile('#Rule');
    for (const [input, valid] of [[{}, false], [{value:2}, true], [{value:4}, true], [{value:1}, false]]) {
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const oracle = reference(source, ['export','-e','x','-']);
      const completed = program.complete('#Rule', input);
      assert.equal(oracle.status === 0, valid, source + '\n' + oracle.stderr);
      assert.equal(completed.ok, valid, source);
      assert.equal(validator.check({a:{}, ...input}), valid, source);
      if (valid) assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), JSON.parse(oracle.stdout));
    }
  }
});

test('JSON Final checks layered choices once data identifies the receiver', () => {
  const body = '{a!:({tag:"one",#V:2}|{tag:"two",#V:3}),value:*a.#V|5}';
  for (const named of [true, false]) {
    const schema = 'import "encoding/json"\n' +
      (named ? '#Item:' + body + '\n' : '') +
      '#Rule:{doc!:json.Validate(' + (named ? '#Item' : body) + ')}';
    const program = load(schema);
    const validator = program.compile('#Rule');
    for (const [data, valid] of [
      [{a:{tag:'one'},value:2}, true],
      [{a:{tag:'two'},value:3}, true],
      [{a:{tag:'one'},value:5}, true],
      [{a:{tag:'one'},value:3}, false],
      [{a:{tag:'missing'},value:5}, false],
    ]) {
      const input = {doc:JSON.stringify(data)};
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const oracle = reference(source, ['export','-e','x','-']);
      assert.equal(oracle.status === 0, valid, source + '\n' + oracle.stderr);
      assert.equal(program.complete('#Rule', input).ok, valid, source);
      assert.equal(validator.check(input), valid, source);
      assert.equal(validator.validate(input).ok, valid, source);
    }
  }
});

test('named JSON Final does not revive a choice whose pre-data alternatives all failed', () => {
  const cases = [
    ['{r?:{#V:1},v:r.#V|5,v:1|2}', {r:{}}],
    ['{r!:{#V:1},v:r.#V|5,v:1|2}', {r:{}}],
    ['{r:({tag:"i",#V:1}|{tag:"j",#V:2}),v:r.#V|5,v:1|2}', {r:{tag:'i'}}],
  ];
  for (const [body, data] of cases) {
    for (const named of [true, false]) {
      const schema = 'import "encoding/json"\n' +
        (named ? '#Item:' + body + '\n' : '') +
        '#Rule:{doc!:json.Validate(' + (named ? '#Item' : body) + ')}';
      const input = {doc:JSON.stringify(data)};
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const oracle = reference(source, ['export','-e','x','-']);
      const expected = !named;
      assert.equal(oracle.status === 0, expected, source + '\n' + oracle.stderr);
      const model = load(schema);
      const validator = model.compile('#Rule');
      assert.equal(model.complete('#Rule', input).ok, expected, source);
      assert.equal(validator.check(input), expected, source);
      assert.equal(validator.validate(input).ok, expected, source);
    }
  }
});

test('layered choices preserve provenance across files and bound their product', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cuerill-choice-'));
  try {
    const files = [
      {file:join(directory, 'base.cue'),text:'package app\n#Rule:{a:{#V:*1|int},value:*a.#V|4}'},
      {file:join(directory, 'refinement.cue'),text:'package app\n#Rule:{a:{#V:2}}\nx:#Rule'},
    ];
    for (const {file, text} of files) writeFileSync(file, text);
    for (const order of [files, files.toReversed()]) {
      const oracle = reference('', ['export','-e','x',...order.map(({file}) => file)]);
      assert.equal(oracle.status, 0, oracle.stderr);
      const program = load(order);
      const expected = JSON.parse(oracle.stdout);
      assert.deepEqual(expected, {a:{},value:2});
      assert.deepEqual(JSON.parse(program.exportJson('x')), expected);
      assert.equal(program.compile('#Rule').check(expected), true);

      const failed = program.complete('#Rule', {value:1});
      assert.equal(failed.ok, false);
      assert.deepEqual(failed.error.path, ['value']);
      assert.ok(failed.error.sources.some(({file}) => file === files[0].file));
      assert.ok(failed.error.sources.some(({file}) => file === files[1].file));
    }
  } finally {
    rmSync(directory, {recursive:true, force:true});
  }

  const alternatives = Array.from({length:11}, (_, index) => index + 10).join('|');
  const body = '{a!:({tag:"x",#V:1}|{tag:"y",#V:2}),value:(a.#V|' + alternatives + ')&(1|' + alternatives + ')}';
  const budgeted = load('#Rule:' + body);
  const input = {a:{tag:'x'},value:1};
  const result = budgeted.complete('#Rule', {a:input.a});
  const validator = budgeted.compile('#Rule');
  const failure = validator.validate(input);
  assert.equal(result.error.code, 'limit');
  assert.deepEqual(result.error.path, ['value']);
  assert.equal(failure.error.code, 'limit');
  assert.deepEqual(failure.error.path, ['value']);
  assert.equal(validator.check(input), false);
});

test('hard refinements replay nested scalar defaults in authored schema layers', () => {
  const cases = [
    ['(*3|1)|2','int','>=2', {}, false],
    ['(*3|1)|2','int','>=2', {value:2}, true],
    ['(*3|1)|2','int','>=2', {value:3}, true],
    ['(*3|1)|2','int','>=2', {value:1}, false],
    ['*(*3|1)|2','int','>=2', {}, true],
    ['*(*3|1)|2','int','<=2', {}, true],
    ['*(*3|1)|2','<=2','>=2', {}, true],
    ['*(*3|1)|*2','int','>=2', {}, false],
    ['((*3|1)|2)|4','int','>=4', {}, true],
    ['(*"abc"|"xyz")|"def"','string','=~"^[ad]"', {}, false],
    ['*(*"abc"|"xyz")|"def"','string','=~"^[ad]"', {}, true],
    ['*(*"abc"|"xyz")|"def"','string','=~"^[ad]"', {value:'xyz'}, false],
    ['*(*1.5|0.5)|2.5','number','>=1.5', {}, true],
  ];
  for (const [group, first, last, input, valid] of cases) {
    const layers = [group,first,last].map((part) => '{namespace:{#Item:{name!:string,value:' + part + '}}}');
    for (const order of [[0,1,2],[0,2,1],[1,0,2],[1,2,0],[2,0,1],[2,1,0]]) {
      const schema = '#Rule:' + order.map((index) => layers[index]).join(' & ');
      const name = '#Rule.namespace.#Item';
      const data = {name:'ok',...input};
      const source = schema + '\nout:' + name + ' & ' + JSON.stringify(data);
      const oracle = reference(source, ['export','-e','out','-']);
      assert.equal(oracle.status === 0, valid, source + '\n' + oracle.stderr);
      const authored = load(source).evaluate('out');
      const program = load(schema);
      const completed = program.complete(name, data);
      const validator = program.compile(name);
      assert.equal(authored.ok, valid, source);
      assert.equal(completed.ok, valid, source);
      if (valid) {
        const expected = JSON.parse(oracle.stdout);
        assert.deepEqual(JSON.parse(JSON.stringify(authored.value)), expected, source);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, source);
        assert.equal(validator.check(expected), true, source);
        assert.equal(validator.validate(expected).ok, true, source);
      } else {
        assert.equal(validator.check(data), false, source);
        assert.equal(validator.validate(data).ok, false, source);
        if (!Object.hasOwn(input, 'value')) assert.equal(completed.error.code, 'incomplete', source);
      }
    }
  }
});

test('direct nested scalar definitions replay a hard filter without weakening the result', () => {
  for (const source of [
    'p:{#V:(*3|1)|2} & {#V:>=2}\nout:p.#V',
    'p:{#V:>=2} & {#V:(*3|1)|2}\nout:p.#V',
    'p:{#V:*(*3|1)|2} & {#V:<=2}\nout:p.#V',
    'p:{#V:<=2} & {#V:*(*3|1)|2}\nout:p.#V',
  ]) {
    const official = reference(source, ['export','-e','out','-']);
    const actual = load(source).evaluate('out');
    assert.equal(actual.ok, official.status === 0, source + '\n' + official.stderr);
    if (actual.ok) assert.equal(actual.value, JSON.parse(official.stdout), source);
    else assert.equal(actual.error.code, 'incomplete', source);
  }
});

test('nested scalar default groups preserve source locations across files and embeddings', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cuerill-nested-defaults-'));
  try {
    const base = {file:join(directory, 'base.cue'),text:'package app\n#Base:{ns:{#Item:{value:*(*3|1)|2}}}'};
    const refine = {file:join(directory, 'refine.cue'),text:'package app\n#Refine:{ns:{#Item:{value:<=2}}}'};
    for (const pair of ['#Base,#Refine', '#Refine,#Base']) {
      const root = {file:join(directory, 'root.cue'),text:'package app\n#Rule:{' + pair + '}\nout:#Rule.ns.#Item'};
      const files = [root,base,refine];
      for (const {file,text} of files) writeFileSync(file, text);
      for (const order of [files,files.toReversed()]) {
        const oracle = reference('', ['export','-e','out',...order.map(({file}) => file)]);
        assert.equal(oracle.status, 0, oracle.stderr);
        const expected = JSON.parse(oracle.stdout);
        assert.deepEqual(expected,{value:1});
        const program = load(order);
        assert.deepEqual(JSON.parse(program.exportJson('out')), expected);
        const validator = program.compile('#Rule.ns.#Item');
        assert.equal(validator.check(expected), true);
        const failure = validator.validate({value:3});
        assert.equal(failure.ok, false);
        assert.deepEqual(failure.error.path, ['value']);
        for (const {file} of [base,refine]) assert.ok(failure.error.sources.some((span) => span.file === file));
      }
    }
  } finally {
    rmSync(directory, {recursive:true, force:true});
  }
});

test('equivalent narrowed structs retain the first branch and its nested preferences', () => {
  const declarations = '#A:{f:(*3|1)|2}\n#B:{f:*(*3|1)|2}\n';
  for (const [arms, expected] of [['#A | *#B', undefined], ['#B | *#A', {f:3}], ['*#B | #A', {f:3}]]) {
    for (const filter of ['{f:>=2}', '{f:>=2} & {f:<=3}', '{f:<=3} & {f:>=2}']) {
      const source = declarations + 'out:(' + arms + ') & ' + filter;
      compareMergedStruct(source, expected, {f:2});
    }
  }
});

test('narrowing can make differently declared struct arms equivalent', () => {
  const cases = [
    ['#A:{f:3|1|2,g?:string}\n#B:{f:*(*3|1)|2,g?:string}\nout:(#A | *#B) & {f:<=2}', undefined],
    ['#A:{f:*(*3|1)|2,g?:string}\n#B:{f:(1|*3)|2,g?:string}\nout:(#A | *#B) & ({f:>=2}&{f:<=3})', {f:3}],
    ['#A:{f:*3|1|2,g?:string}\n#B:{f:(1|*3)|2,g:"A"}\nout:(#A | *#B) & {f:>=2,g:"A"}', {f:3,g:'A'}, {f:2,g:'A'}],
    ['#A:{f:*3|1|2,g?:string}\n#B:{f:3|1|2,g:"A"}\nout:(#A | *#B) & {f:>=2,g:"A"}', {f:3,g:'A'}, {f:2,g:'A'}],
  ];
  for (const [source, expected, supplied = {f:2}] of cases) compareMergedStruct(source, expected, supplied);
});

function compareMergedStruct(source, expected, supplied) {
  const official = reference(source, ['export','-e','out','-']);
  const program = load(source);
  const result = program.evaluate('out');
  assert.equal(official.status === 0, expected !== undefined, source + '\n' + official.stderr);
  assert.equal(result.ok, expected !== undefined, source);
  if (expected !== undefined) {
    assert.deepEqual(JSON.parse(official.stdout), expected, source);
    assert.deepEqual(JSON.parse(JSON.stringify(result.value)), expected, source);
  } else {
    assert.equal(result.error.code, 'incomplete', source);
  }
  const schema = source.replace('out:', '#Rule:');
  const actual = load(schema);
  const authored = schema + '\nout:#Rule & ' + JSON.stringify(supplied);
  const resultWithData = reference(authored, ['export','-e','out','-']);
  assert.equal(resultWithData.status, 0, resultWithData.stderr);
  assert.deepEqual(JSON.parse(resultWithData.stdout), supplied);
  const completed = actual.complete('#Rule', supplied);
  assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), supplied);
  const validator = actual.compile('#Rule');
  assert.equal(validator.check(supplied), true);
  assert.equal(validator.validate(supplied).ok, true);
  assert.equal(validator.check({...supplied, f:4}), false);
}

test('a later refinement can distinguish previously equivalent struct products', () => {
  const definitions = '#A:{f:2|3|*4|1}\n#B:{f:*4|*3|2|1}\n';
  for (const [arms, expected] of [['#B | *#A', undefined], ['#A | *#B', {f:3}]]) {
    const narrowed = '(' + arms + ') & {f:>=1}';
    const sources = [
      [definitions + 'out:' + narrowed, expected],
      [definitions + '#R:' + narrowed + '\nout:#R', expected],
      [definitions + 'r:{#R:' + narrowed + '}\nout:r.#R', expected],
      [definitions + 'out:{(' + narrowed + ')}', expected],
      [definitions + '#R:' + narrowed + '\nout:{#R}', expected],
      [definitions + 'out:{(' + narrowed + '), extra?:int}', expected],
      [definitions + 'out:(' + narrowed + ' | {f:9})', expected],
      [definitions + 'out:(*(' + narrowed + ') | {f:9})', expected],
      [definitions + 'out:(' + narrowed + ' | *{f:9})', undefined],
    ];
    for (const [source, result] of sources) {
      compareMergedStruct(source + ' & {f:<=3}', result, {f:2});
    }
  }
});

test('interacting structural disjunctions replay only proved preferences', () => {
  const sources = [
    ['#A:{f:2|3|*4|1}\n#B:{f:*4|*3|2|1}\n' +
      '#L:(#A|*#B)&{f:>=1}\n#R:(#B|*#A)&{f:>=1}\n#Rule:#L & #R & {f:<=3}', undefined, 'unsupported'],
    ['#A:{f:*(*3|1)|*2|4}\n#B:{f:*3|*4|*2|1}\n' +
      '#Rule:((#A|*#B)&{f:>=1}) & ({f:<=3}|*{f:<=2})', undefined, 'incomplete'],
    ['#A:{f:*(*3|1)|*2|4}\n#B:{f:*3|*4|*2|1}\n' +
      '#Rule:((#B|*#A)&{f:>=1}) & ({f:<=3}|*{f:<=2})', {f:2}],
  ];
  for (const [source, expected, unresolved] of sources) {
    const oracle = reference(source + '\nout:#Rule', ['export','-e','out','-']);
    assert.equal(oracle.status === 0, expected !== undefined, source + '\n' + oracle.stderr);
    if (expected !== undefined) assert.deepEqual(JSON.parse(oracle.stdout), expected, source);

    const program = load(source);
    const completed = program.complete('#Rule', {});
    if (expected === undefined) {
      assert.equal(completed.error.code, unresolved, source);
    } else {
      assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, source);
    }
    const validator = program.compile('#Rule');
    for (const f of [1,2,3,4]) {
      const input = {f};
      const official = reference(source + '\nout:#Rule & ' + JSON.stringify(input), ['export','-e','out','-']);
      assert.equal(official.status === 0, f < 4, source + '\n' + official.stderr);
      assert.equal(program.complete('#Rule', input).ok, f < 4, source);
      assert.equal(validator.check(input), f < 4, source);
      assert.equal(validator.validate(input).ok, f < 4, source);
    }
  }
});

test('an outer disjunction preserves explicit overrides of unresolved structural defaults', () => {
  const source = '#A:{f:2|3|*4|1}\n#B:{f:*4|*3|2|1}\n' +
    '#L:(#A|*#B)&{f:>=1}\n#R:(#B|*#A)&{f:>=1}\n';
  for (const mark of ['', '*']) {
    const schema = source + '#Rule:(#L & #R) | ' + mark + '{f:9}';
    const program = load(schema);
    const validator = program.compile('#Rule');
    for (const f of [1,2,3,4,9,10]) {
      const input = {f};
      const official = reference(schema + '\nout:#Rule & ' + JSON.stringify(input), ['export','-e','out','-']);
      assert.equal(official.status === 0, f !== 10, schema + '\n' + official.stderr);
      assert.equal(program.complete('#Rule', input).ok, f !== 10, schema);
      assert.equal(validator.check(input), f !== 10, schema);
      assert.equal(validator.validate(input).ok, f !== 10, schema);
    }
  }
});

test('retained struct products still count toward the unification alternative limit', () => {
  const alternatives = Array.from({length:12}, (_, index) => index % 2 === 0 ? '#A' : '*#B').join('|');
  const filters = Array.from({length:12}, (_, index) => '{f:<=' + (index + 3) + '}').join('|');
  const source = '#A:{f:2|3|*4|1}\n#B:{f:*4|*3|2|1}\n' +
    '#Rule:(' + alternatives + ') & {f:>=1}\nout:#Rule & (' + filters + ')';
  assert.throws(() => load(source), error =>
    error.diagnostic?.code === 'limit' && /disjunction product/.test(error.diagnostic.message));
});

test('JSON Final observes refinement of equivalent struct products through definitions', () => {
  const definitions = 'import "encoding/json"\n#A:{f:2|3|*4|1}\n#B:{f:*4|*3|2|1}\n';
  for (const [arms, accepted] of [['#B | *#A', true], ['#A | *#B', false]]) {
    const rule = '{item:#Item & {f:<=3}, other:item.f+1}';
    for (const named of [false, true]) {
      const source = definitions + '#Item:(' + arms + ') & {f:>=1}\n' +
        (named ? '#Rule:' + rule + '\n' : '') +
        'out:json.Validate(' + JSON.stringify('{"other":2}') + ',' + (named ? '#Rule' : rule) + ')';
      const official = reference(source, ['export','-e','out','-']);
      assert.equal(official.status === 0, accepted, source + '\n' + official.stderr);
      const result = load(source).evaluate('out');
      assert.equal(result.ok, accepted, source);
      if (accepted) assert.equal(result.value, true, source);
    }
  }
});

test('unproven disjunctive refinements keep explicit values available for nested scalar groups', () => {
  const schema = '#Root:{ns:{#Item:{value:*(*3|1)|2}}} & {ns:{#Item:{value:<=2|4}}}';
  const selection = '#Root.ns.#Item';
  const program = load(schema);
  assert.equal(program.complete(selection, {}).error.code, 'unsupported');
  const validator = program.compile(selection);
  for (const [value, valid] of [[1,true],[2,true],[3,false],[4,false]]) {
    const input = {value};
    const source = schema + '\nout:' + selection + ' & ' + JSON.stringify(input);
    const official = reference(source, ['export','-e','out','-']);
    assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
    assert.equal(program.complete(selection, input).ok, valid, source);
    assert.equal(validator.check(input), valid, source);
    assert.equal(validator.validate(input).ok, valid, source);
  }
});

test('JSON Final checks supplied values after narrowing nested preference groups', () => {
  for (const group of ['(*3|1)|2', '*(*3|1)|2']) {
    const rule = '#Root:{ns:{#Item:{value!: ' + group + '}}} & {ns:{#Item:{value:>=2}}}';
    for (const [input, named, inline] of [[{},true,false],[{value:1},false,false],[{value:2},true,true],
      [{value:3},true,true],[{value:4},false,false]]) {
      const text = JSON.stringify(JSON.stringify(input));
      for (const [schema, valid] of [['#Root.ns.#Item', named],['{value!: (' + group + ') & >=2}', inline]]) {
        const source = 'import "encoding/json"\n' + rule + '\nx:json.Validate(' + text + ',' + schema + ')';
        const official = reference(source, ['export','-e','x','-']);
        assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
        assert.equal(load(source).evaluate('x').ok, valid, source);
      }
    }
  }
});

test('JSON Final reads a concrete value when nested default branches converge', () => {
  const shape = String.raw`{v:*(*2|int)|3,other:"\(v)"} & {v:2}`;
  for (const input of [{other:4},{other:'3'},{other:'2'},{other:'2',v:2},{}]) {
    for(const named of [true,false]) {
      const source = 'import "encoding/json"\n' + (named ? '#Rule:' + shape + '\n' : '') +
        'x:json.Validate(' + JSON.stringify(JSON.stringify(input)) + ',' + (named ? '#Rule' : '(' + shape + ')') + ')';
      const official = reference(source, ['export','-e','x','-']);
      assert.equal(load(source).evaluate('x').ok, official.status === 0, source + '\n' + official.stderr);
    }
  }
});

test('hard refinements share one work budget across nested preference replays', () => {
  const grouped = Array.from({length:30}, (_, index) => '(*2|' + (index + 8) + ')').join('|');
  const names = Array.from({length:30}, (_, index) => 'f' + index);
  const base = '#Defaults:' + grouped + '\n#Rule:{ns:{#Item:{' +
    names.map((name) => name + ':#Defaults').join(',') + '}}}';
  const filter = '{ns:{#Item:{' + names.map((name) => name + ':>=0').join(',') + '}}}';
  assert.equal(load(base + ' & ' + filter).evaluate('#Rule.ns.#Item').ok, true);
  assert.throws(
    () => load(base + ' & ' + Array(20).fill(filter).join(' & ')),
    error => error.diagnostic?.code === 'limit',
  );
});

test('nested schema reevaluation and definition equality limits fail explicitly', () => {
  const cases = [
    'r: {a:{#A:*"one"|string}, (a.#A):3} & {a:{#A:"two"}}',
    'import "list"\nx: *{#A:list.MinItems(1)&[...int]} | 9',
    'import "list"\n#X: {#A:list.MinItems(1)&[...int]} | 9\nx:#X & {}',
    'import "list"\nx: list.Contains([{#A:1,a:2}], {#A:2,a:2})',
    'import "list"\nx: list.Contains([{#A:1,a:2}], {a:2})',
    'import "list"\nx: (*{#A:[...int],v:1} | {#A:[1],v:2}) & {#A:list.MinItems(1)}',
    'import "list"\n#R: *{#A:[...int],v:1} | {#A:[1],v:2}\nx: #R & {#A:list.MinItems(1)}',
    'import "list"\nx: (*{v:1} | {v:2}) & {#A:list.MinItems(1)&[...int]}',
    'import "list"\nx: (*{v:1} | {v:2}) & {child:{#A:list.MinItems(1)&[...int]},v:1}',
    'r:{#S:{[string]:int}} & {#S:{y:2}}',
    '#Embed:{#Q:{a:1}}\nns:{#Top:{#Q:{#D:{c:3}}}} & {#Top:{#Embed}}\nout:ns.#Top.#Q',
    '#A:{p:{#S:{a:1}}}\n#B:{p:{#S:close({b:2})}}\n#R:{#A,#B}\nx:#R.p.#S',
  ];
  for (const source of cases) {
    assert.throws(() => load(source), (error) => error.diagnostic?.code === 'unsupported', source);
  }

  const min = 'import "list"\nx: {#A:list.MinItems(1)&[...int]}';
  const oracle = reference(min, ['export','-e','x','-']);
  assert.equal(oracle.status, 0, oracle.stderr);
  assert.equal(load(min).exportJson('x'), '{}');

  const unequal = reference(cases[3], ['export','-e','x','-']);
  assert.equal(unequal.status, 0, unequal.stderr);
  assert.equal(JSON.parse(unequal.stdout), false);
});

test('deferred cross-struct references agree with official CUE after authored unification', () => {
  const cases = [
    'x: {base: int, nested: {copy: base}} & {base: 7}',
    'x: {server:{port:int}, listen:server.port} & {server:{port:8080}}',
    'x: {server:{port:int}, client:{listen:server.port}} & {server:{port:8080}}',
    'x: {server!:{port!:int}, client:{listen:server.port}} & {server:{port:8080}}',
    'x: {server:{}, client:{listen:server.port}} & {server:{port:8080}}',
    'x: {server:_, client:{listen:server.port}} & {server:{port:8080}}',
    'x: {server:{}, client:{listen:server.port}}',
    'x: {server:{port:*80|int}, client:{listen:server.port}}',
    'x: {server:{port:*80|int}, client:{listen:server.port}} & {server:{port:8080}}',
    'x: {server:{port:int}, client:{listen:x.server.port}} & {server:{port:8080}}',
    'x: {server:{"port-number":int}, client:{listen:server["port-number"]}} & {server:{"port-number":8080}}',
    'x: {servers:[...{port:int}], client:{listen:servers[0].port}} & {servers:[{port:8080}]}',
    'x: {server:{port:int}, client:{listen:server.port}} & {server:{port:8080},client:{listen:3000}}',
    'x: {server:{port:int}, client:{listen:server.port}} & {client:{listen:3000}}',
    'x: {server:{port:1, forward:client.listen}, client:{listen:server.port}}',
    'x: {server:{port:1}, client:{listen:server.port, next:listen+1}}',
    'x: {server:*{port:1}|{port:2}, client:{listen:server.port}}',
    'x: ({server:{port:int}, client:{listen:server.port}} | {other:0}) & {server:{port:8},client:{}}',
    'x: {server:{port:client.listen}, client:{listen:server.port}}',
    '#Base: {server:{port!:int}, client:{listen:server.port}}\n#Config: {#Base, name!:string}\nx:#Config & {server:{port:8080},name:"demo"}',
    '#Config: {p!:int,["client"]:{listen:p}}\nx:#Config & {p:8,client:{}}',
    '#Config: {p!:int,[=~"^client"]:{listen:p}}\nx:#Config & {p:8,clientA:{},clientB:{}}',
  ];
  for (const source of cases) {
    const official = reference(source, ['export','-e','x','-']);
    const actual = load(source).evaluate('x');
    assert.equal(actual.ok, official.status === 0, source + '\n' + official.stderr);
    if (actual.ok) assert.deepEqual(JSON.parse(JSON.stringify(actual.value)), JSON.parse(official.stdout), source);
  }
});

test('completion isolates scoped paths across reusable schema occurrences and calls', () => {
  const source = `
#Service: {
  server!: { port!: int }
  client: { listen: server.port, echo: listen }
}
#Config: { services!: [...#Service] }
`;
  const schema = load([{file:'scoped.cue',text:source}]);
  for (const input of [
    {services:[{server:{port:3000}},{server:{port:8080}}]},
    {services:[{server:{port:8080}},{server:{port:3000}}]},
    {services:[{server:{port:3000},client:{listen:3000}}]},
    {services:[{server:{port:3000},client:{listen:4000}}]},
    {services:[{client:{listen:4000}}]},
    {services:[{server:{}}]},
    {services:[]},
  ]) {
    const official = reference(source + '\nx:#Config & ' + JSON.stringify(input), ['export','-e','x','-']);
    const actual = schema.complete('#Config', input);
    assert.equal(actual.ok, official.status === 0, JSON.stringify(input) + '\n' + official.stderr);
    if (actual.ok) assert.deepEqual(JSON.parse(JSON.stringify(actual.value)), JSON.parse(official.stdout));
  }
  const failure = schema.complete('#Config', {services:[{server:{port:3000},client:{listen:4000}}]});
  assert.equal(failure.error.code, 'conflict');
  assert.deepEqual(failure.error.path, ['services',0,'client','listen']);
  assert.ok(failure.error.sources.some(({file,line}) => file === 'scoped.cue' && line === 4));
  const validator = schema.compile('#Config');
  assert.equal(validator.check({services:[
    {server:{port:3000},client:{listen:3000,echo:3000}},
    {server:{port:8080},client:{listen:8080,echo:8080}},
  ]}), true);
  assert.equal(validator.check({services:[
    {server:{port:3000},client:{listen:3000,echo:3000}},
    {server:{port:8080},client:{listen:3000,echo:3000}},
  ]}), false);
});

test('static authored cross-struct aliases project to precise validators, types and JSON Schema', async () => {
  const source = '#Config: {server!: {port!: int}, client: {listen: server.port}} & {server!: {port!: 443}}';
  const program = load(source);
  const compiled = program.compile('#Config');
  const {default: Ajv2020} = await import('ajv/dist/2020.js');
  const projected = new Ajv2020({strict:true}).compile(program.jsonSchema('#Config'));
  assert.match(program.types('#Config').declaration, /"listen": 443/);
  for (const input of [
    {server:{port:443},client:{listen:443}},
    {server:{port:443},client:{listen:444}},
    {server:{port:444},client:{listen:443}},
    {server:{port:443},client:{listen:443,extra:true}},
  ]) {
    const official = reference(source + '\nx:#Config & ' + JSON.stringify(input), ['export','-e','x','-']);
    assert.equal(compiled.check(input), official.status === 0, JSON.stringify(input) + '\n' + official.stderr);
    assert.equal(compiled.validate(input).ok, compiled.check(input));
    assert.equal(projected(input), compiled.check(input));
  }
});

test('scoped aliases preserve their lexical receiver under definition reuse', () => {
  const source = `
#Service: {port!: int, client: {listen: port}}
#Config: {port:99, service:#Service}
`;
  const input = {service:{port:8080}};
  const official = reference(source + '\nx:#Config & ' + JSON.stringify(input), ['export','-e','x','-']);
  assert.equal(official.status, 0, official.stderr);
  const result = load(source).complete('#Config', input);
  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(result.value)), JSON.parse(official.stdout));
  assert.equal(result.value.service.client.listen, 8080);
});

test('compiling a scoped alias cannot freeze the default of a live receiver', () => {
  const source = '#Config: {server: *{port:80}|{port:443}, client:{listen:server.port}}';
  const program = load(source);
  const validator = program.compile('#Config');
  for (const input of [{}, {server:{port:443}}]) {
    const official = reference(source + '\nx:#Config & ' + JSON.stringify(input), ['export','-e','x','-']);
    assert.equal(official.status, 0, official.stderr);
    const result = program.complete('#Config', input);
    assert.equal(result.ok, true);
    const completed = JSON.parse(JSON.stringify(result.value));
    assert.deepEqual(completed, JSON.parse(official.stdout));
    assert.equal(validator.check(completed), true);
    const wrongPort = completed.server.port === 80 ? 443 : 80;
    const mismatched = { ...completed, client: { listen: wrongPort } };
    assert.equal(validator.check(mismatched), false);
    assert.deepEqual(validator.validate(mismatched).error.path, ['client','listen']);
    const mismatch = reference(source + '\nx:#Config & ' + JSON.stringify(mismatched), ['export','-e','x','-']);
    assert.notEqual(mismatch.status, 0);
  }

  assert.ok(program.types('#Config').runtimeOnly.length > 0);
  assert.throws(() => program.jsonSchema('#Config'), (error) => error.diagnostic.code === 'unsupported');
});


test('deferred sibling bounds agree with CUE completion and both compiled validation paths', () => {
  const cases = [
    ['#Window: {start!: number, end!: number & >=start}', [
      {start: 2, end: 3}, {start: 2, end: 2}, {start: 2, end: 1},
      {start: 0.25, end: 0.5}, {start: 0.25, end: 0.2}, {start: 2}, {end: 2},
    ]],
    ['#Window: {upper!: number, middle!: number & <upper & >=lower, lower!: int}', [
      {lower: -2, middle: -2, upper: 1.25},
      {lower: -2, middle: 1.25, upper: 1.25},
      {lower: -2, middle: -2.5, upper: 1.25},
    ]],
    ['#Window: {start!: number & <=end, end!: number & >=start}', [
      {start: 1, end: 2}, {start: 1, end: 1}, {start: 2, end: 1},
    ]],
    ['#Window: {lower?: 2, middle?: >lower, upper?: >=middle}', [
      {}, {lower: 2}, {middle: 3}, {lower: 2, middle: 2}, {lower: 2, middle: 3},
      {lower: 2, upper: 3}, {lower: 2, middle: 3, upper: 3}, {lower: 2, middle: 3, upper: 2},
    ]],
    ['#Bounds: {start!: number, end!: <=start}\n#Window: {rows!: [...#Bounds]}', [
      {rows: [{start: 1, end: 1}, {start: 4, end: 3}]},
      {rows: [{start: 1, end: 1}, {start: 3, end: 4}]},
      {rows: [{start: 0.6, end: 0.2}]},
    ]],
  ];
  for (const [schema, data] of cases) {
    const model = load(schema);
    const validator = model.compile('#Window');
    for (const input of data) {
      const source = schema + '\nx: #Window & ' + JSON.stringify(input);
      const official = reference(source, ['export', '-e', 'x', '-']);
      const label = schema + ' with ' + JSON.stringify(input);
      assert.equal(validator.check(input), official.status === 0, label);
      assert.equal(validator.validate(input).ok, official.status === 0, label);
      const completed = model.complete('#Window', input);
      assert.equal(completed.ok, official.status === 0, label);
      if (completed.ok) assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), JSON.parse(official.stdout), label);
    }
  }

  const text = '#Window: {rows!: [...{start!: number, end!: >=start}]}';
  const model = load([{file: 'window.cue', text}]);
  const invalid = {rows: [{start: 2.5, end: 1.5}]};
  for (const result of [model.compile('#Window').validate(invalid), model.complete('#Window', invalid)]) {
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'conflict');
    assert.deepEqual(result.error.path, ['rows', 0, 'end']);
    assert.ok(result.error.sources.some(span =>
      span.file === 'window.cue' && text.slice(span.start, span.end) === '>=start'));
  }
});

test('sibling bounds narrow defaults after supplied values and keep live constraints out of JSON Schema', () => {
  const schema = '#Window: {start: *1|3, end: (*2|4) & >=start}';
  const model = load(schema);
  for (const input of [{}, {start: 3}, {start: 3, end: 2}, {start: 3, end: 4}]) {
    const official = reference(schema + '\nx: #Window & ' + JSON.stringify(input), ['export', '-e', 'x', '-']);
    const result = model.complete('#Window', input);
    assert.equal(result.ok, official.status === 0, JSON.stringify(input));
    if (result.ok) assert.deepEqual({...result.value}, JSON.parse(official.stdout));
  }
  const types = model.types('#Window');
  assert.match(types.declaration, /"start": 1 \| 3/);
  assert.match(types.declaration, /"end": 2 \| 4/);
  assert.ok(types.runtimeOnly.includes('cross-field numeric bounds'));

  assert.throws(() => model.jsonSchema('#Window'), (error) =>
    error instanceof CueError && error.diagnostic.code === 'unsupported' &&
    error.diagnostic.message.includes('live CUE field references'));

  const patterned = '#Window: {[=~"^row"]: {start!: number, end!: >=start}}';
  assert.ok(load(patterned).types('#Window').runtimeOnly.includes('cross-field numeric bounds'));
  for (const input of [{row: {start: 2, end: 3}}, {row: {start: 2, end: 1}}]) {
    const oracle = reference(patterned + '\nx: #Window & ' + JSON.stringify(input), ['export', '-e', 'x', '-']);
    const program = load(patterned);
    assert.equal(program.compile('#Window').check(input), oracle.status === 0);
    assert.equal(program.complete('#Window', input).ok, oracle.status === 0);
  }

  const staticSource = '#Window: {start!: 3, end!: >=start}';
  const fixed = load(staticSource).jsonSchema('#Window');
  assert.equal(fixed.properties.end.minimum, 3);
  const official = reference(staticSource + '\nx: #Window & {start:3, end:2}', ['export', '-e', 'x', '-']);
  assert.notEqual(official.status, 0);
  assert.equal(load(staticSource).compile('#Window').check({start: 3, end: 2}), false);
});

test('deferred numeric bounds fail explicitly for cyclic, nonnumeric, and incomplete sources', () => {
  const cases = [
    ['#Window: {start: >=end, end: <=start}', {}, 'cycle'],
    ['#Window: {start: bool, end: >=start}', {start: true, end: true}, 'unsupported'],
    ['#Window: {start!: number, end: >=start}', {end: 2}, 'incomplete'],
    ['#Window: {start: 1|3, end: >=start}', {end: 2}, 'incomplete'],
  ];
  for (const [schema, input, code] of cases) {
    const oracle = reference(schema + '\nx: #Window & ' + JSON.stringify(input), ['export', '-e', 'x', '-']);
    assert.notEqual(oracle.status, 0, schema + ': ' + oracle.stderr);
    const native = load(schema).complete('#Window', input);
    assert.equal(native.ok, false, schema);
    assert.equal(native.error.code, code, schema);
  }
});


test('a branch with an incomplete bound leaves its alternative available', () => {
  const schema = '#Window: *{start: int, end: <=start} | {start: 10, end: 0}';
  const model = load(schema);
  for (const input of [{}, {start: 4, end: 1}, {start: 10, end: 0}]) {
    const oracle = reference(schema + '\nx: #Window & ' + JSON.stringify(input), ['export', '-e', 'x', '-']);
    assert.equal(oracle.status, 0, oracle.stderr);
    const completed = model.complete('#Window', input);
    assert.equal(completed.ok, true, JSON.stringify(input));
    assert.deepEqual({...completed.value}, JSON.parse(oracle.stdout));
  }

  // A disjunction inside the destination can keep the enclosing branch
  // incomplete in CUE, even when an alternative could export by itself.
  const nested = '#Window: {start: 0, end: int, mode: 0} | {start!: int, end: >=start & (*0|1), mode: 1}';
  const oracle = reference(nested + '\nx: #Window & {end: 1}', ['export', '-e', 'x', '-']);
  assert.notEqual(oracle.status, 0, oracle.stderr);
  assert.match(oracle.stderr, /incomplete value/);
  const unresolved = load(nested).complete('#Window', {end: 1});
  assert.equal(unresolved.ok, false);
  assert.equal(unresolved.error.code, 'unsupported');

  for (const [rule, expected] of [
    ['{a: int, b!: <=a, note: 0} | {note: 1}', {note: 1}],
    ['{a!: 1, b!: <=a, note: 0} | {note: 1}', {note: 1}],
    ['*{a?: int, b?: <=a, note: 0} | {note: 1}', {note: 0}],
  ]) {
    const source = '#Window: ' + rule;
    const oracle = reference(source + '\nx: #Window', ['export', '-e', 'x', '-']);
    assert.equal(oracle.status, 0, oracle.stderr);
    const result = load(source).complete('#Window', {});
    assert.equal(result.ok, true, rule);
    assert.deepEqual({...result.value}, JSON.parse(oracle.stdout));
    assert.deepEqual({...result.value}, expected);
  }

  const missing = '#Window: {a: int, b: >=a} | {a: int, b: <=a}';
  const incomplete = load(missing).complete('#Window', {b: 1});
  assert.equal(incomplete.ok, false);
  assert.equal(incomplete.error.code, 'incomplete');
});

test('compiled sibling bounds check each tagged or overlapping CUE struct alternative', () => {
  const cases = [
    ['import "time"\n#Row: {kind!: "window", start!: time.Format(time.RFC3339Date), end!: time.Format(time.RFC3339Date) & >=start} | {kind!: "point", stamp!: time.Time}\n#Window: {rows!: [...#Row]}', [
      {rows: [{kind: 'window', start: '2024-02-29', end: '2024-03-01'}, {kind: 'point', stamp: '2024-01-01T00:00:00Z'}]},
      {rows: [{kind: 'window', start: '2024-03-01', end: '2024-02-29'}]},
      {rows: [{kind: 'window', start: '2023-02-29', end: '2024-03-01'}]},
      {rows: [{kind: 'point', stamp: '2024-01-01'}]},
      {rows: [{kind: 'neither', stamp: '2024-01-01T00:00:00Z'}]},
    ]],
    ['#Window: {kind!: "domain", a!: string, b!: <a} | {kind!: "domain", a!: string, b!: >a}', [
      {kind: 'domain', a: '\uE000', b: '𐀀'},
      {kind: 'domain', a: '𐀀', b: '\uE000'},
      {kind: 'domain', a: 'same', b: 'same'},
      {kind: 'domain', b: 'missing'},
    ]],
    ['#Window: [...({a!: number, b!: >=a} | {a!: number, b!: <=a})]', [
      [{a: 1.5, b: 2}, {a: 2, b: 1.5}, {a: 1.5, b: 1.5}],
      [{a: 2, b: 1.5}, {a: 1.5, b: 2}],
      [{a: 2, b: 1.5}, {a: 1}],
    ]],
  ];

  for (const [schema, inputs] of cases) {
    const model = load(schema);
    const validator = model.compile('#Window');
    for (const input of inputs) {
      const source = schema + '\nx: #Window & ' + JSON.stringify(input);
      const oracle = reference(source, ['export', '-e', 'x', '-']);
      assert.equal(validator.check(input), oracle.status === 0, source);
      assert.equal(validator.validate(input).ok, oracle.status === 0, source);
      const completed = model.complete('#Window', input);
      assert.equal(completed.ok, oracle.status === 0, source);
      if (completed.ok) assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), JSON.parse(oracle.stdout));
    }
  }

  const schema = cases[0][0];
  const program = load([{file: 'window.cue', text: schema}]);
  const failure = program.compile('#Window').validate({rows: [{kind: 'window', start: '2024-03-01', end: '2024-02-29'}]});
  assert.equal(failure.ok, false);
  assert.equal(failure.error.code, 'conflict');
  assert.deepEqual(failure.error.path, ['rows', 0, 'end']);
  assert.ok(failure.error.sources.some(span => span.file === 'window.cue' && schema.slice(span.start, span.end) === '>=start'));
  const types = program.types('#Window');
  assert.match(types.declaration, /"kind": "window"/);
  assert.match(types.declaration, /"kind": "point"/);
  assert.ok(types.runtimeOnly.includes('cross-field string bounds'));
  assert.throws(() => program.jsonSchema('#Window'), (error) =>
    error instanceof CueError && error.diagnostic.code === 'unsupported');
});

test('bound-driven completion preserves CUE disjunction preferences and surviving ambiguity', () => {
  const cases = [
    '#Window: *{a!: int, b!: >=a, note: "high"} | {a!: int, b!: <=a, note: "low"}',
    '#Window: {a!: int, b!: >=a, note: "high"} | *{a!: int, b!: <=a, note: "low"}',
    '#Window: {a!: int, b!: >=a, note: "high"} | {a!: int, b!: <=a, note: "low"}',
    '#Window: *({a!: int, b!: >=a, note: "high"} | {a!: int, b!: <=a, note: "low"}) | {a!: int, b!: int, note: "other"}',
    '#Window: *{a: *1|3, b: >=a, note: "preferred"} | {a: 3, b: 3, note: "fallback"}',
    '#Window: *{a: 1, b: >=a, note: string} | {a: 1, b: 3, note: "fallback"}',
  ];

  for (const schema of cases) {
    const model = load(schema);
    for (const input of [{a: 2, b: 3}, {a: 3, b: 2}, {a: 3, b: 3}, {b: 3}]) {
      const source = schema + '\nx: #Window & ' + JSON.stringify(input);
      const oracle = reference(source, ['export', '-e', 'x', '-']);
      const result = model.complete('#Window', input);
      assert.equal(result.ok, oracle.status === 0, source);
      if (result.ok) assert.deepEqual({...result.value}, JSON.parse(oracle.stdout));
    }
  }
});

test('deferred conflicts recompute defaults across flat struct disjunctions', () => {
  const relation = '(*{a!:int, b!:>=a, tag:"x"} | {a!:int, b!:<=a, tag:"y"} | {a!:int, b!:<a, tag:"z"})';
  const policies = [
    '(*{a!:int, b!:int, tag:"x"} | *{a!:int, b!:int, tag:"y"} | {a!:int, b!:int, tag:"z"})',
    '({tag:"x"} | *{tag:"z"} | {tag:"y"})',
    '({tag:"x"} | {tag:"y"} | {tag:"z"})',
  ];
  for (const policy of policies) {
    for (const conjuncts of [[relation, policy], [policy, relation]]) {
      const schema = '#Window: ' + conjuncts.join(' & ');
      const model = load(schema);
      const validator = model.compile('#Window');
      for (const input of [{a:2,b:1}, {a:2,b:2}, {a:2,b:3}, {a:2,b:1,tag:'z'}, {a:2,b:1,tag:'x'}]) {
        const source = schema + '\nx: #Window & ' + JSON.stringify(input);
        const official = reference(source, ['export', '-e', 'x', '-']);
        const completed = model.complete('#Window', input);
        assert.equal(completed.ok, official.status === 0, source + '\n' + official.stderr);
        if (completed.ok) {
          const expected = JSON.parse(official.stdout);
          assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, source);
          assert.deepEqual(JSON.parse(load(source).exportJson('x')), expected, source);
          assert.equal(validator.check(expected), true, source);
        }
      }

      for (const [tag, accepted] of [['x', false], ['y', true], ['z', true]]) {
        const input = {a:2,b:1,tag};
        assert.equal(validator.check(input), accepted, schema);
        assert.equal(validator.validate(input).ok, accepted, schema);
      }
    }
  }

  const nested = '#Window: ' + relation + ' & ' + policies[0] + '\n#Batch: {items!: [...#Window]}';
  const input = {items: [{a:2,b:1}, {a:2,b:3}, {a:2,b:1,tag:'z'}]};
  const source = nested + '\nx: #Batch & ' + JSON.stringify(input);
  const official = reference(source, ['export', '-e', 'x', '-']);
  assert.equal(official.status, 0, official.stderr);
  assert.deepEqual(JSON.parse(official.stdout), {items: [{a:2,b:1,tag:'y'}, {a:2,b:3,tag:'x'}, {a:2,b:1,tag:'z'}]});
  const completed = load(nested).complete('#Batch', input);
  assert.equal(completed.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), JSON.parse(official.stdout));
});

test('composed defaults preserve branch-pair ancestry across cross-products', () => {
  const cases = [
    ['(*{a!:int, b!:>=a, tier:"high"} | {a!:int, b!:<=a, tier:"low"}) & (*{note:"preferred"} | {note:"fallback"})',
      [{a:2,b:1}, {a:2,b:2}, {a:2,b:3}, {a:2,b:1,note:'fallback'}]],
    ['(*{a:int, result:a+1} | {a:int, result:a+2}) & ({result:3, note:"three"} | *{result:4, note:"four"} | {result:5, note:"five"})',
      [{a:1}, {a:2}, {a:3}, {a:4}, {a:2,result:4}]],
  ];
  for (const [shape, inputs] of cases) {
    const schema = '#D: ' + shape;
    const model = load(schema);
    for (const input of inputs) {
      const source = schema + '\nx: ' + JSON.stringify(input) + ' & #D';
      const official = reference(source, ['export', '-e', 'x', '-']);
      const result = model.complete('#D', input);
      assert.equal(result.ok, official.status === 0, source + '\n' + official.stderr);
      if (result.ok) {
        assert.deepEqual(JSON.parse(JSON.stringify(result.value)), JSON.parse(official.stdout), source);
        assert.deepEqual(JSON.parse(load(source).exportJson('x')), JSON.parse(official.stdout), source);
      }
    }
  }
});

test('larger marked conjunctions keep deferred default ambiguity explicit', () => {
  const schema = '#D: (*{a!:int, b!:>=a, tag:"x"} | {a!:int, b!:<=a, tag:"y"} | {a!:int, b!:<a, tag:"z"})' +
    ' & (*{tag:"y"} | {tag:"x"} | {tag:"z"}) & (*{note:"first"} | {note:"second"})';
  const model = load(schema);
  const result = model.complete('#D', {a:2,b:1});
  assert.equal(result.error.code, 'unsupported');
  assert.match(result.error.message, /defaults across disjunctive CUE conjuncts/);
  const validator = model.compile('#D');
  assert.equal(validator.check({a:2,b:1,tag:'y',note:'first'}), true);
  assert.equal(validator.check({a:2,b:1,tag:'z',note:'second'}), true);
  assert.equal(validator.check({a:2,b:1,tag:'x',note:'first'}), false);
});

test('nested sibling bounds need an identified arm or a common required source', () => {
  for (const sourceDeclaration of ['a?: int', 'a!: int', 'a!: 1']) {
    const schema = '#Window: {e: {b: int}} | {e: {' + sourceDeclaration + ', b: >=a}}';
    const input = {e: {b: 1}};
    const oracle = reference(schema + '\nx: #Window & ' + JSON.stringify(input), ['export', '-e', 'x', '-']);
    assert.notEqual(oracle.status, 0, schema);

    const model = load(schema);
    const completed = model.complete('#Window', input);
    assert.equal(completed.ok, false);
    assert.equal(completed.error.code, 'unsupported');
    assert.throws(() => model.compile('#Window'), (error) =>
      error instanceof CueError && error.diagnostic.code === 'unsupported');
  }

  const preferred = '#Window: *{e: {a?: int, b: >=a}} | {e: {a: 1, b: int}}';
  const unresolved = load(preferred).complete('#Window', {e: {b: 1}});
  assert.equal(unresolved.ok, false);
  assert.equal(unresolved.error.code, 'unsupported');

  const safe = [
    ['#Window: {kind!: "plain", e!: {b!: int}} | {kind!: "interval", e!: {a!: int, b!: >=a}}', [
      {kind: 'plain', e: {b: 1}}, {kind: 'interval', e: {a: 1, b: 2}}, {kind: 'interval', e: {a: 2, b: 1}},
    ]],
    ['#Window: {e!: {a!: int, b!: >=a}} | {e!: {a!: int, b!: <=a}}', [
      {e: {a: 1, b: 1}}, {e: {a: 1, b: 2}}, {e: {a: 2, b: 1}}, {e: {b: 1}},
    ]],
  ];
  for (const [schema, inputs] of safe) {
    const model = load(schema);
    const validator = model.compile('#Window');
    for (const input of inputs) {
      const source = schema + '\nx: #Window & ' + JSON.stringify(input);
      const oracle = reference(source, ['export', '-e', 'x', '-']);
      assert.equal(validator.check(input), oracle.status === 0, source);
      assert.equal(validator.validate(input).ok, oracle.status === 0, source);
      const completed = model.complete('#Window', input);
      assert.equal(completed.ok, oracle.status === 0, source);
      if (completed.ok) assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), JSON.parse(oracle.stdout));
    }
  }
});

test('fixed bounds inside CUE alternatives project precisely to JSON Schema', async () => {
  const {default: Ajv2020} = await import('ajv/dist/2020.js');
  const schema = '#Window: ({a!: int, b!: >=a} & {a!: 3}) | ({a!: int, b!: <=a} & {a!: 1})';
  const model = load(schema);
  const shape = new Ajv2020().compile(model.jsonSchema('#Window'));
  for (const input of [{a: 3, b: 3}, {a: 3, b: 2}, {a: 1, b: 1}, {a: 1, b: 2}]) {
    const source = schema + '\nx: #Window & ' + JSON.stringify(input);
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(shape(input), oracle.status === 0, source);
    assert.equal(model.compile('#Window').check(input), oracle.status === 0, source);
  }


});


test('fixed string bounds follow CUE byte order and compose with other scalar constraints', () => {
  const cases = [
    ['#Bound: >"a" & <="b"', ['', 'a', 'aa', 'b', 'ba']],
    ['#Bound: >"\uE000" & <="💡"', ['z', '\uE000', '𐀀', '💡', '🚀']],
    ['#Bound: >="e\u0301" & <"é"', ['e', 'e\u0301', 'e\u0301x', 'é']],
    ['#Bound: >="" & <"a"', ['', '\0', 'a']],
    ['#Bound: (<"a" & >"b") | "fallback"', ['a', 'b', 'fallback']],
    ['#Bound: string & >"ac" & =~"^a[a-z]+$"', ['ac', 'ad', 'a𐀀', 'bd']],
    ['#Bound: >"a" & >="ac" & <="z" & <"af"', ['ab', 'ac', 'ae', 'af', 'z']],
  ];
  for (const [schema, values] of cases) {
    const model = load(schema);
    const validator = model.compile('#Bound');
    for (const input of values) {
      const source = schema + '\nx: #Bound & ' + JSON.stringify(input);
      const official = reference(source, ['export', '-e', 'x', '-']);
      assert.equal(validator.check(input), official.status === 0, source);
      assert.equal(validator.validate(input).ok, official.status === 0, source);
      const result = model.complete('#Bound', input);
      assert.equal(result.ok, official.status === 0, source);
      if (result.ok) assert.equal(result.value, JSON.parse(official.stdout));
    }
  }

  for (const source of [
    'x: (*"before" | "during" | "later") & >"c" & <="during"',
    'x: {mode: *"dev"|"prod"|"stage", [string]: "prod"|"stage", ["mode"]: *"prod"|"stage", [string]: >="p"}',
    'import "list"\nx: list.MatchN(["a","b"], 1, >"a")',
  ]) {
    const oracle = reference(source);
    assert.equal(oracle.status, 0, oracle.stderr);
    assert.deepEqual(JSON.parse(load(source).exportJson()), JSON.parse(oracle.stdout));
  }
});

test('string sibling bounds agree with CUE across completion, validation, and independent occurrences', () => {
  const cases = [
    ['#Window: {start!: string, end!: >=start}', [
      {start: '2026-12-25', end: '2026-12-27'}, {start: '2026-12-27', end: '2026-12-25'},
      {start: '\uE000', end: '𐀀'}, {start: '𐀀', end: '\uE000'}, {start: '', end: ''},
      {start: 'a', end: 1}, {start: 1, end: 'a'}, {end: 'b'},
    ]],
    ['#Window: {start?: "aa", end?: >start}', [
      {}, {end: 'ab'}, {start: 'aa'}, {start: 'aa', end: 'aa'}, {start: 'aa', end: 'ab'},
    ]],
    ['#Window: {start!: string & <=end, end!: string & >=start}', [
      {start: 'e\u0301', end: 'é'}, {start: 'é', end: 'e\u0301'}, {start: 'é', end: 'é'},
    ]],
    ['#Row: {min!: string, max!: string, value!: >=min & <max}\n#Window: {rows!: [...#Row]}', [
      {rows: [{min: 'a', max: 'c', value: 'b'}, {min: '\uE000', max: '🚀', value: '𐀀'}]},
      {rows: [{min: 'a', max: 'c', value: 'c'}]},
    ]],
  ];

  for (const [schema, inputs] of cases) {
    const model = load(schema);
    const validator = model.compile('#Window');
    for (const input of inputs) {
      const source = schema + '\nx: #Window & ' + JSON.stringify(input);
      const oracle = reference(source, ['export', '-e', 'x', '-']);
      const result = model.complete('#Window', input);
      assert.equal(result.ok, oracle.status === 0, source);
      assert.equal(validator.check(input), oracle.status === 0, source);
      assert.equal(validator.validate(input).ok, oracle.status === 0, source);
      if (result.ok) assert.deepEqual(JSON.parse(JSON.stringify(result.value)), JSON.parse(oracle.stdout));
    }
  }

  const source = '#Window: {start: *"a"|"c", end: (*"b"|"d") & >=start}';
  const model = load(source);
  for (const input of [{}, {start: 'c'}, {start: 'c', end: 'b'}]) {
    const oracle = reference(source + '\nx: #Window & ' + JSON.stringify(input), ['export', '-e', 'x', '-']);
    const completed = model.complete('#Window', input);
    assert.equal(completed.ok, oracle.status === 0);
    if (completed.ok) assert.deepEqual({...completed.value}, JSON.parse(oracle.stdout));
  }
  const invalid = model.compile('#Window').validate({start: 'c', end: 'b'});
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, 'conflict');
  assert.deepEqual(invalid.error.path, ['end']);
  assert.ok(invalid.error.sources.some(span => source.slice(span.start, span.end) === '>=start'));
});

test('string ordering bounds remain explicit in TypeScript and JSON Schema', () => {
  const cases = [
    ['#Bound: >"a"', 'string ordering bounds'],
    ['#Bound: {min!: string, max!: >=min}', 'cross-field string bounds'],
    ['#Bound: {[=~"^row"]: {min!: string, max!: >=min}}', 'cross-field string bounds'],
    ['#Bound: {[=~"^row"]: >"a"}', 'string ordering bounds'],
  ];
  for (const [schema, marker] of cases) {
    const model = load(schema);
    assert.ok(model.types('#Bound').runtimeOnly.includes(marker), schema);
    assert.throws(() => model.jsonSchema('#Bound'), (error) =>
      error instanceof CueError && error.diagnostic.code === 'unsupported', schema);
  }

  const fixed = load('#Bound: "b" & >"a"');
  assert.equal(fixed.jsonSchema('#Bound').const, 'b');
  assert.doesNotMatch(fixed.types('#Bound').runtimeOnly.join(','), /string ordering/);
});

test('string bound equivalence accounts for unmaterialized field constraints', () => {
  const different = 'x: {a: "b", z?: >"a"} | {a: "b", z?: <"a"}';
  const distinct = load(different).evaluate('x');
  assert.equal(distinct.ok, false);
  assert.equal(distinct.error.code, 'unsupported');

  const equivalent = 'x: {a: "b", z?: >"a" & >=""} | {a: "b", z?: >"a"}';
  const oracle = reference(equivalent);
  assert.equal(oracle.status, 0, oracle.stderr);
  assert.deepEqual(JSON.parse(load(equivalent).exportJson()), JSON.parse(oracle.stdout));
});


test('CUE calendar dates match the oracle across completion and both compiled paths', () => {
  const schema = 'import clock "time"\n#Date: clock.Format(clock.RFC3339Date)';
  const program = load(schema, {
    resolveImport() { throw Error('The built-in time package must not call the host resolver'); },
  });
  const validator = program.compile('#Date');
  for (const input of [
    '0000-02-29', '0001-01-01', '1900-02-29', '2000-02-29', '2024-02-29', '2023-02-29',
    '2024-04-31', '2024-06-30', '2024-00-04', '2024-13-04', '2024-01-00',
    '2024-1-01', '2024-01-1', '2024-01-01\n', ' 2024-01-01', '２０２４-01-01',
    '-001-01-01', '10000-01-01', '9999-12-31', 20240229, null,
  ]) {
    const source = schema + '\nx: #Date & ' + JSON.stringify(input);
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    const result = program.complete('#Date', input);
    assert.equal(result.ok, oracle.status === 0, source);
    assert.equal(validator.check(input), oracle.status === 0, source);
    assert.equal(validator.validate(input).ok, oracle.status === 0, source);
    if (result.ok) assert.equal(result.value, JSON.parse(oracle.stdout), source);
  }
});

test('CUE duration grammar agrees across completion, compiled validation, and direct calls', () => {
  const inputs = [
    '', '0', '+0', '-0', '00', '0.0', '0ns', '-0s', '+1ns', '2h45m30.25s', '1m1h',
    '1.5h2.25m', '-.5ns', '1.s', '.s', '1µs', '1μs', '1us', ' 1s', '1s\n', '1s ',
    '1d', '1MS', '1e3s', '１s', '1s-2ms', '1s..1s', '1s0', null, 0,
    '2562047h47m16.854775807s', '2562047h47m16.854775808s', '-2562047h47m16.854775808s',
    '-2562047h47m16.854775809s', '9223372036854775808ns9223372036854775808ns',
  ];
  for (const constraint of ['clock.Duration', 'clock.Duration()', 'clock["Duration"]']) {
    const schema = 'import clock "time"\n#D: ' + constraint;
    const model = load(schema);
    const checked = model.compile('#D');
    for (const input of inputs) {
      const source = schema + '\nx: #D & ' + JSON.stringify(input);
      const oracle = reference(source, ['export', '-e', 'x', '-']);
      const valid = oracle.status === 0;
      const completed = model.complete('#D', input);
      assert.equal(completed.ok, valid, source);
      assert.equal(checked.check(input), valid, source);
      assert.equal(checked.validate(input).ok, valid, source);
      if (completed.ok) assert.equal(completed.value, JSON.parse(oracle.stdout), source);
      if (constraint === 'clock.Duration') {
        const call = 'import clock "time"\nx: clock.Duration(' + JSON.stringify(input) + ')';
        const expected = reference(call, ['export', '-e', 'x', '-']);
        assert.equal(load(call).evaluate('x').ok, expected.status === 0, call);
        if (expected.status === 0) assert.equal(load(call).evaluate('x').value, true, call);
      }
    }
  }
});

test('CUE duration conversion preserves signed nanoseconds and formatting boundaries', () => {
  const parse = [
    '0', '+0', '1.5h2.25m', '-.5ns', '0.333333333333333333h', '0.9999999999999999999ns',
    '0.' + '0'.repeat(340) + '1h', '9223372036854775807ns', '-9223372036854775808ns',
    '9223372036854775808ns', '9223372036854775808ns9223372036854775808ns1ns',
    '9223372036854775808ns9223372036854775807ns', '-9223372036854775809ns', '1d',
  ].map(value => 'ParseDuration(' + JSON.stringify(value) + ')');
  const format = [
    '0', '1', '999', '1000', '1001', '999999', '1000000', '1000001', '999999999',
    '1000000000', '-1000000001', '60000000000', '3600000000000', '3660000000001', '2K',
    '9223372036854775807', '9223372036854775808', '-9223372036854775808', '-9223372036854775809',
    '18446744073709551615', '18446744073709551616', '-18446744073709551615', '-18446744073709551616',
    '1000.0', '"1000"', 'true',
  ].map(value => 'FormatDuration(' + value + ')');
  for (const call of [...parse, ...format]) {
    const source = 'import "time"\nx: time.' + call;
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    const model = load(source);
    if (oracle.status === 0) {
      assert.equal(model.exportJson('x'), oracle.stdout.trim(), source);
    } else {
      assert.equal(model.evaluate('x').ok, false, source);
    }
  }
});

test('duration schemas share defaults, diagnostics, projection limits, and validation budgets', () => {
  const schema = 'import "time"\n#Config: {timeout: *"1.5s" | time.Duration, retry!: time.Duration}';
  const model = load(schema, {file: 'config.cue'});
  const validator = model.compile('#Config');
  const result = model.complete('#Config', {retry: '100ms'});
  assert.equal(result.ok, true);
  assert.deepEqual({...result.value}, {timeout: '1.5s', retry: '100ms'});
  assert.equal(validator.check(result.value), true);
  const bad = validator.validate({timeout: '1.5s', retry: '5d'});
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.error.path, ['retry']);
  assert.ok(bad.error.sources.some(span => schema.slice(span.start, span.end) === 'time.Duration'));
  assert.ok(model.types('#Config').runtimeOnly.includes('duration validation'));
  assert.throws(() => model.jsonSchema('#Config'), error => error.diagnostic?.code === 'unsupported');
  const fixed = load('import "time"\n#D: time.Duration & "1s"');
  assert.equal(fixed.jsonSchema('#D').const, '1s');

  const list = load('import "time"\n#D: [...time.Duration]');
  const large = Array(12).fill('0'.repeat(90_000) + 's');
  const bounded = list.compile('#D');
  assert.equal(bounded.check(large), false);
  assert.equal(bounded.validate(large).error.code, 'limit');
  assert.equal(list.complete('#D', large).error.code, 'limit');
});

test('CUE time layouts preserve the oracle timestamp grammar rather than normalizing it', () => {
  const inputs = [
    '0000-02-29T0:00:00Z', '2023-02-29T23:59:59Z', '2024-02-29T23:59:59Z',
    '2024-02-29T24:00:00Z', '2024-02-29T23:60:00Z', '2024-02-29T23:59:60Z',
    '2024-02-29T9:20:30,12345678901+24:60', '2024-02-29T09:20:30.12345678901-24:60',
    '2024-02-29T00:00:00+25:00', '2024-02-29T00:00:00-00:61',
    '2024-02-29T00:00:00+00:01', '2024-02-29T08:05:02.5+00:00',
    '2024-02-29T08:5:02Z', '2024-02-29T08:05:2Z', '2024-02-29T08:05:02Z\n',
    '2024-02-29t08:05:02Z', '2024-02-29 08:05:02Z', '2024-02-29T08:05:02z',
    '2024-02-29T08:05:02', '2024-02-29T08:05:02.Z', '2024-02-29T08:05:02,ZA',
    '2024-02-29T08:05:02+0100', '2024-02-29T08:05:02Z+00:00', '2024-02-29T08:05:02+0:00',
    '2024-02-29T08:05:02Z ', '2024-02-29', null,
  ];
  for (const constraint of ['time.Time', 'time.Time()', 'time.Format(time.RFC3339)', 'time.Format(time.RFC3339Nano)']) {
    const schema = 'import "time"\n#Time: ' + constraint;
    const program = load(schema);
    const validator = program.compile('#Time');
    for (const input of inputs) {
      const source = schema + '\nx: #Time & ' + JSON.stringify(input);
      const oracle = reference(source, ['export', '-e', 'x', '-']);
      const result = program.complete('#Time', input);
      assert.equal(result.ok, oracle.status === 0, source);
      assert.equal(validator.check(input), oracle.status === 0, source);
      assert.equal(validator.validate(input).ok, oracle.status === 0, source);
      if (result.ok) assert.equal(result.value, JSON.parse(oracle.stdout), source);
    }
  }
});

test('time calls distinguish successful predicates from bottom and reject unsupported layouts explicitly', () => {
  for (const expression of [
    'time.Time(and(["2024-02-29T00:00:00Z"]))',
    'time.Format(and(["2024-02-29"]), time.RFC3339Date)',
    'time.Format("2024-02-29", and([time.RFC3339Date]))',
    'time.Format(and([time.RFC3339Date])) & "2024-02-29"',
    'time.Time("2024-02-29T00:00:00Z")',
    'time.Format("2024-02-29", time.RFC3339Date)',
    'time.Time("bad") | false',
    'time.Format("2023-02-29", time.RFC3339Date) | false',
    'time.Time(7) | false',
    'time.Time(string) | false',
    'time.Format(string, time.RFC3339Date) | false',
    'time.Format() | false',
    'time["Time"] & "2026-12-27T01:02:03Z"',
    'time.RFC3339Date',
    'time.RFC3339Nano',
  ]) {
    const source = 'import "time"\nx: ' + expression;
    const oracle = reference(source);
    assert.equal(oracle.status, 0, oracle.stderr);
    assert.deepEqual(JSON.parse(load(source).exportJson()), JSON.parse(oracle.stdout), source);
  }

  for (const expression of [
    'time.Format("2006-1-2") & "2024-2-9"',
    'time.Format("15:04") & "17:23"',
    'time.Parse(time.RFC3339Date, "2026-12-27")',
  ]) {
    const source = 'import "time"\nx: ' + expression;
    const oracle = reference(source);
    assert.equal(oracle.status, 0, oracle.stderr);
    assert.throws(() => load(source), (error) => error instanceof CueError && error.diagnostic.code === 'unsupported', source);
  }

  const ambiguous = 'import "time"\nx: time.Time(and(["2024-02-29T00:00:00Z"])) | 9';
  const oracle = reference(ambiguous);
  assert.notEqual(oracle.status, 0, oracle.stderr);
  assert.match(oracle.stderr, /incomplete value/);
  const evaluated = load(ambiguous).evaluate();
  assert.equal(evaluated.ok, false);
  assert.equal(evaluated.error.code, 'incomplete');

  for (const layout of ['string', '7']) {
    const source = 'import "time"\nx: time.Format(' + layout + ') | false';
    const oracle = reference(source);
    assert.notEqual(oracle.status, 0, source);
    assert.match(oracle.stderr, /incomplete value/);
    assert.throws(() => load(source), (error) => error instanceof CueError && error.diagnostic.code === 'unsupported');
  }
});

test('time validators compose with defaults, sibling bounds, and projection contracts', () => {
  const schema = `import "time"
#Window: {
  start: (*"2023-02-29" | "2024-02-29" | string) & time.Format(time.RFC3339Date)
  end!: time.Format(time.RFC3339Date) & >=start
  recorded!: time.Time
}`;
  const program = load([{file: 'window.cue', text: schema}]);
  const validator = program.compile('#Window');
  const saved = '2025-01-01T12:34:56Z';
  for (const input of [
    {end: '2024-03-01', recorded: saved},
    {end: '2024-02-28', recorded: saved},
    {start: '2024-02-28', end: '2024-02-29', recorded: saved},
    {start: '2024-02-29', end: '2024-02-30', recorded: saved},
    {start: '2024-02-29', end: '2024-03-01', recorded: '2025-01-01T12:60:56Z'},
  ]) {
    const source = schema + '\nx: #Window & ' + JSON.stringify(input);
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    const result = program.complete('#Window', input);
    assert.equal(result.ok, oracle.status === 0, source);
    assert.equal(validator.check(input), Object.hasOwn(input, 'start') && oracle.status === 0, source);
    if (result.ok) assert.deepEqual({...result.value}, JSON.parse(oracle.stdout), source);
  }

  const failure = validator.validate({start: '2024-02-29', end: '2024-03-01', recorded: 'invalid'});
  assert.equal(failure.ok, false);
  assert.deepEqual(failure.error.path, ['recorded']);
  assert.ok(failure.error.sources.some(span => span.file === 'window.cue' && schema.slice(span.start, span.end) === 'time.Time'));

  const hidden = load('import "time"\n#Window: {[=~"^date"]: time.Format(time.RFC3339Date), stamp!: time.Time}');
  for (const marker of ['calendar date validation', 'timestamp validation']) {
    assert.ok(program.types('#Window').runtimeOnly.includes(marker));
    assert.ok(hidden.types('#Window').runtimeOnly.includes(marker));
  }
  assert.throws(() => hidden.jsonSchema('#Window'), (error) => error instanceof CueError && error.diagnostic.code === 'unsupported');
  const fixed = load('import "time"\n#Date: time.Time & "2025-01-01T12:34:56Z"');
  assert.equal(fixed.jsonSchema('#Date').const, saved);
  assert.deepEqual(fixed.types('#Date').runtimeOnly, []);
});


test('qualified sibling bounds follow lexical scope through fields and literal indexes', () => {
  const cases = [
    ['#Window: {bounds!: {from!: number, to!: number}, action!: {date!: >=bounds.from & <=bounds.to}}', [
      {bounds: {from: 1, to: 4}, action: {date: 3}},
      {bounds: {from: 1, to: 4}, action: {date: 0}},
      {bounds: {from: 1, to: 4}, action: {date: 5}},
      {bounds: {}, action: {date: 3}},
    ]],
    ['#Window: {limits!: [...{upper!: int}], value!: <=limits[1]["upper"]}', [
      {limits: [{upper: 1}, {upper: 3}], value: 3},
      {limits: [{upper: 1}, {upper: 3}], value: 4},
      {limits: [{upper: 1}], value: 3},
    ]],
    ['#Window: {limit!: int, rows!: [...{amount!: <=limit}]}', [
      {limit: 4, rows: [{amount: 2}, {amount: 4}]},
      {limit: 4, rows: [{amount: 2}, {amount: 5}]},
      {limit: 4, rows: []},
    ]],
    ['#Window: {limit!: int, groups!: {[=~"^node"]: {rows!: [...{amount!: <=limit}]}}}', [
      {limit: 4, groups: {nodeA: {rows: [{amount: 1}]}, nodeB: {rows: [{amount: 4}]}}},
      {limit: 4, groups: {nodeA: {rows: [{amount: 1}]}, nodeB: {rows: [{amount: 5}]}}},
    ]],
    ['import "time"\n#Window: {bounds!: {"from-date"!: time.Format(time.RFC3339Date)}, action!: {date!: time.Format(time.RFC3339Date) & >=bounds["from-date"]}}', [
      {bounds: {'from-date': '2024-02-29'}, action: {date: '2024-03-01'}},
      {bounds: {'from-date': '2024-02-29'}, action: {date: '2024-02-28'}},
      {bounds: {'from-date': '2023-02-29'}, action: {date: '2024-03-01'}},
    ]],
  ];
  for (const [schema, inputs] of cases) {
    const program = load(schema);
    const validator = program.compile('#Window');
    for (const input of inputs) {
      const source = schema + '\nx: #Window & ' + JSON.stringify(input);
      const oracle = reference(source, ['export', '-e', 'x', '-']);
      assert.equal(validator.check(input), oracle.status === 0, source);
      assert.equal(validator.validate(input).ok, oracle.status === 0, source);
      const completed = program.complete('#Window', input);
      assert.equal(completed.ok, oracle.status === 0, source);
      if (completed.ok) assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), JSON.parse(oracle.stdout));
    }
  }
});

test('compiled qualified bounds retain the source of each reused receiver', () => {
  const text = `
#Item: {
  limit!: int
  child!: { value!: <=limit }
}
#Window: { limit: 100, items!: [...#Item] }
`;
  const program = load([{file: 'limits.cue', text}]);
  const validator = program.compile('#Window');
  const first = {limit: 1, child: {value: 1}};
  const second = {limit: 3, child: {value: 2}};
  for (const items of [[first, second], [second, first], [{limit: 1, child: {value: 2}}, second], [second, {limit: 1, child: {value: 2}}]]) {
    const input = {limit: 100, items};
    const oracle = reference(text + '\nx: #Window & ' + JSON.stringify(input), ['export', '-e', 'x', '-']);
    assert.equal(validator.check(input), oracle.status === 0, JSON.stringify(input));
    assert.equal(validator.validate(input).ok, oracle.status === 0, JSON.stringify(input));
    assert.equal(program.complete('#Window', input).ok, oracle.status === 0, JSON.stringify(input));
  }

  const invalid = {limit: 100, items: [second, {limit: 1, child: {value: 2}}]};
  for (const result of [validator.validate(invalid), program.complete('#Window', invalid)]) {
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'conflict');
    assert.deepEqual(result.error.path, ['items', 1, 'child', 'value']);
    assert.ok(result.error.sources.some(span => span.file === 'limits.cue' && text.slice(span.start, span.end) === '<=limit'));
  }
  assert.equal(validator.check({limit: 100, items: [first, second]}), true);
});

test('optional and open-list bound sources remain live when their value is fixed', () => {
  for (const [schema, inputs] of [
    ['#Window: {bounds?: {from!: 3}, value!: >=bounds.from}', [
      {value: 4}, {bounds: {from: 3}, value: 4}, {bounds: {from: 3}, value: 2},
    ]],
    ['#Window: {bounds!: {from?: 3}, value!: >=bounds.from}', [
      {bounds: {}, value: 4}, {bounds: {from: 3}, value: 4}, {bounds: {from: 3}, value: 2},
    ]],
    ['#Window: {bounds!: [...3], value!: >=bounds[1]}', [
      {bounds: [3], value: 4}, {bounds: [3, 3], value: 4}, {bounds: [3, 3], value: 2},
    ]],
  ]) {
    const program = load(schema);
    const validator = program.compile('#Window');
    for (const input of inputs) {
      const source = schema + '\nx: #Window & ' + JSON.stringify(input);
      const oracle = reference(source, ['export', '-e', 'x', '-']);
      assert.equal(validator.check(input), oracle.status === 0, source);
      assert.equal(validator.validate(input).ok, oracle.status === 0, source);
      assert.equal(program.complete('#Window', input).ok, oracle.status === 0, source);
    }
    assert.ok(program.types('#Window').runtimeOnly.includes('cross-field numeric bounds'));
    assert.throws(() => program.jsonSchema('#Window'), error => error instanceof CueError && error.diagnostic.code === 'unsupported');
  }

  const schema = '#Window: {bounds!: {from!: 3}, value!: >=bounds.from}';
  const fixed = load(schema);
  assert.equal(fixed.jsonSchema('#Window').properties.value.minimum, 3);
  assert.ok(!fixed.types('#Window').runtimeOnly.includes('cross-field numeric bounds'));
});

test('qualified bounds honor local fallbacks and protect incomplete descendant arms', () => {
  const flat = '#Window: *{bounds!: {from!: number}, value!: >=bounds.from} | {value!: number}';
  const program = load(flat);
  for (const input of [{value: 2}, {bounds: {from: 3}, value: 2}, {bounds: {from: 1}, value: 2}]) {
    const source = flat + '\nx: #Window & ' + JSON.stringify(input);
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(program.compile('#Window').check(input), oracle.status === 0, source);
    assert.equal(program.complete('#Window', input).ok, oracle.status === 0, source);
  }

  for (const schema of [
    '#Window: {child!: {value!: int}} | {child!: {value!: >=bounds.from}, bounds!: {from!: int}}',
    '#Window: {child!: {value!: int}} | {[string]: {value!: >=policy.from, policy?: {from!: int}}}',
  ]) {
    const data = {child: {value: 2}};
    const oracle = reference(schema + '\nx: #Window & ' + JSON.stringify(data), ['export', '-e', 'x', '-']);
    assert.notEqual(oracle.status, 0, schema);
    const model = load(schema);
    const completed = model.complete('#Window', data);
    assert.equal(completed.ok, false, schema);
    assert.equal(completed.error.code, 'unsupported', schema);
    assert.throws(() => model.compile('#Window'), error => error instanceof CueError && error.diagnostic.code === 'unsupported');
  }

  const self = 'window: {limit!: int, child!: {value!: <=window.limit}}';
  const oracle = reference(self + '\nx: window & {limit: 2, child: {value: 1}}', ['export', '-e', 'x', '-']);
  assert.notEqual(oracle.status, 0);
  assert.throws(() => load(self), error => error instanceof CueError && error.diagnostic.code === 'unsupported');
});

test('label bindings fill values and validate exact keys against official CUE', () => {
  const schemas = [
    ['{[K=string]: K}', [
      {oak: 'oak', pine: 'pine'}, {oak: 'pine'}, {'': '', '北': '北'},
      JSON.parse('{"__proto__":"__proto__","constructor":"constructor"}'),
    ]],
    ['{[K=string]: {name: K, pair: [K, int], note?: K}}', [
      {oak: {pair: ['oak', 3]}, pine: {name:'pine', pair: ['pine', 4], note: 'pine'}},
      {oak: {name: 'pine', pair: ['oak', 3]}}, {oak: {pair: ['pine', 3]}},
      {oak: {pair: ['oak', 3], note: 'pine'}}, {oak: {pair: ['oak', 3], extra: true}},
    ]],
    ['{[K=string]: {name!: K}}', [{oak: {}}, {oak: {name: 'oak'}}, {oak: {name: 'pine'}}]],
    ['{[K=string]: K & "oak"}', [{oak: 'oak'}, {pine: 'oak'}, {pine: 'pine'}]],
    ['{[K=string]: {name: K}, oak: {}}', [{}, {oak: {}}, {oak: {name: 'pine'}}]],
    ['{[K= =~"^x"]: {name: K}, other?: string}', [
      {xyz: {}, other: 'ok'}, {xyz: {name: 'xyz'}}, {xyz: {name: 'bad'}}, {other: 'ok'}, {absent: {}},
    ]],
    ['{[K=string]: {name: K}} & {[N=string]: {other: N}}', [
      {oak: {}}, {oak: {name: 'oak', other: 'oak'}}, {oak: {name: 'oak', other: 'pine'}},
    ]],
    ['{[K=string]: {name: K}, [string]: {active: *true | bool}}', [
      {oak: {}}, {oak: {name: 'oak', active: false}}, {oak: {name: 'pine', active: false}},
    ]],
    ['{[K=string]: {[N=string]: {parent: K, key: N}}}', [
      {oak: {branch: {}}, pine: {branch: {}}}, {oak: {branch: {parent: 'pine', key: 'branch'}}},
    ]],
    ['{[K=string]: {[K=string]: {key: K}}}', [{oak: {branch: {}}}, {oak: {branch: {key: 'oak'}}}]],
    ['{[K=string]: {"K": "field", value: K}}', [{oak: {}}, {oak: {K: 'field', value: 'oak'}}]],
  ];

  for (const [shape, inputs] of schemas) {
    const source = '#D: ' + shape;
    const program = load(source);
    const validator = program.compile('#D');
    for (const input of inputs) {
      const text = JSON.stringify(input);
      const unified = source + '\nout: #D & ' + text;
      const official = reference(unified, ['export', '-e', 'out', '-']);
      const completed = program.complete('#D', input);
      const authored = load(unified).evaluate('out');
      assert.equal(completed.ok, official.status === 0, unified + '\n' + official.stderr);
      assert.equal(authored.ok, completed.ok, unified);
      const actual = validator.validate(input);
      assert.equal(validator.check(input), actual.ok, unified);
      if (official.status === 0) {
        const expected = JSON.parse(official.stdout);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, unified);
        assert.deepEqual(JSON.parse(JSON.stringify(authored.value)), expected, unified);
        assert.equal(validator.check(completed.value), true, unified);
        if (actual.ok) {
          assert.deepEqual(input, expected, unified);
        } else {
          assert.notDeepEqual(input, expected, unified);
        }
      } else {
        assert.equal(actual.ok, false, unified);
      }
    }
  }
});

test('label-bound strings compose from map keys and concrete text', () => {
  const cases = [
    [String.raw`{[K=string]: {name: "item-\(K)", tag: "[" + K + "]" + K}}`, [
      [{blue:{}}, false],
      [{blue:{name:'item-blue',tag:'[blue]blue'}}, true],
      [{blue:{name:'item-red',tag:'[blue]blue'}}, false],
      [{blue:{name:'item-blue',tag:'[blue]red'}}, false],
      [{é:{name:'item-é',tag:'[é]é'},'🐈':{name:'item-🐈',tag:'[🐈]🐈'}}, true],
      [{'':{name:'item-',tag:'[]'}}, true],
    ]],
    [String.raw`{[K= =~"^api"]: {id!: "v\(2)-\(K)", tags:["prefix-" + K, "\(K)-\(true)"]}}`, [
      [{api:{id:'v2-api',tags:['prefix-api','api-true']}}, true],
      [{api:{id:'v2-api'}}, false],
      [{api:{id:'wrong',tags:['prefix-api','api-true']}}, false],
      [{other:{id:'v2-other',tags:['prefix-other','other-true']}}, false],
      [{api:{}}, false],
    ]],
    [String.raw`{[K=string]: {nested:{[J=string]: {id: K + ":" + J, both: "\(J)/\(K)"}}}}`, [
      [{outer:{nested:{inner:{}}}}, false],
      [{outer:{nested:{inner:{id:'outer:inner',both:'inner/outer'}}}}, true],
      [{outer:{nested:{inner:{id:'outer:inner',both:'outer/inner'}}}}, false],
      [{outer:{nested:{inner:{id:'inner:outer',both:'inner/outer'}}}}, false],
    ]],
    [String.raw`{[K=string]: "/" + K & =~"^/api", [J= =~"^api"]: "/\(J)"}`, [
      [{api:'/api'}, true],
      [{api:'/wrong'}, false],
      [{other:'/other'}, false],
    ]],
    [String.raw`{[K=string]: "/" + K, [J= =~"^api"]: "-\(J)"}`, [
      [{api:'/api'}, false],
      [{api:'-api'}, false],
      [{other:'/other'}, true],
    ]],
  ];
  for (const [shape, casesForShape] of cases) {
    const schema = '#D: ' + shape;
    const program = load([{file:'labels.cue', text:schema}]);
    const validator = program.compile('#D');
    for (const [input, valid] of casesForShape) {
      const source = schema + '\nx: #D & ' + JSON.stringify(input);
      const official = reference(source, ['export', '-e', 'x', '-']);
      const completed = program.complete('#D', input);
      assert.equal(completed.ok, official.status === 0, source + '\n' + official.stderr);
      if (completed.ok) {
        const expected = JSON.parse(official.stdout);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, source);
        assert.deepEqual(JSON.parse(load(source).exportJson('x')), expected, source);
        assert.equal(validator.check(expected), true, source);
        if (valid) assert.deepEqual(expected, input, source);
      }

      assert.equal(validator.check(input), valid, source);
      assert.equal(validator.validate(input).ok, valid, source);
    }
    assert.ok(program.types('#D').runtimeOnly.includes('field label equality'));
    assert.throws(() => program.jsonSchema('#D'), error => error.diagnostic?.code === 'unsupported');
  }

  const model = load([{file:'labels.cue', text:String.raw`#D:{[K=string]: {name:"item-\(K)"}}`}]);
  const error = model.compile('#D').validate({blue:{name:'item-red'}}).error;
  assert.deepEqual(error.path, ['blue','name']);
  assert.equal(error.sources[0].file, 'labels.cue');
});

test('quoted labels and dot selectors normalize while computed labels and string expressions preserve spelling', () => {
  const decomposed = 'e\u0301';
  const cases = [
    `x: {"${decomposed}": "${decomposed}", "é": "\\u0065\\u0301"}\ny: x."${decomposed}"`,
    `x: {"${decomposed}": {a: 1}, "é": {b: 2}}\ny: x["é"].b`,
    `x: {"${decomposed}": 1}\ny: x["${decomposed}"]`,
    `x: {"${decomposed}": 1, ("${decomposed}"): 2}\ny: x["${decomposed}"]`,
    `x: {["${decomposed}"]: 2, "é": 1}`,
    `x: {["${decomposed}"]: 2, ("${decomposed}"): 1}`,
    `x: {[K=string]: "id-\\(K)", ("${decomposed}"): _, "é": _}`,
    `x: "é" == "${decomposed}"`,
  ];
  for (const source of cases) {
    const official = reference(source);
    if (official.status === 0) {
      assert.deepEqual(JSON.parse(load(source).exportJson()), JSON.parse(official.stdout), source);
    } else {
      assert.throws(() => load(source).exportJson(), CueError, source);
    }
  }

  const text = '{"e\u0301":{"a":"e\u0301"},"é":{"b":2}}';
  const source = 'import "encoding/json"\nx: json.Unmarshal(' + JSON.stringify(text) + ')';
  const official = reference(source);
  assert.equal(official.status, 0, official.stderr);
  assert.deepEqual(JSON.parse(load(source).exportJson()), JSON.parse(official.stdout));
});

test('label normalization rejects stream-safe boundary cases with a diagnostic', () => {
  const label = 'e' + '\u0315'.repeat(31);
  const source = 'x: {' + JSON.stringify(label) + ': 1}';
  const official = reference(source);
  assert.equal(official.status, 0, official.stderr);
  assert.deepEqual(Object.keys(JSON.parse(official.stdout).x), ['e' + '\u0315'.repeat(30) + '\u034f\u0315']);
  assert.throws(() => load(source), error =>
    error.diagnostic?.code === 'unsupported' && /stream-safe/.test(error.message));

  const model = load('#D: {[string]: int}');
  const validator = model.compile('#D');
  for (const key of [label, 'e' + '\u0344'.repeat(9), 'e' + '\u0315\u0300'.repeat(4096)]) {
    const input = {[key]: 1};
    assert.equal(model.complete('#D', input).error.code, 'unsupported');
    assert.equal(validator.check(input), false);
    const result = validator.validate(input);
    assert.equal(result.error.code, 'unsupported');
    assert.deepEqual(result.error.path, [key]);
  }

  const computed = 'x: {(' + JSON.stringify(label) + '): ' + JSON.stringify(label) + '}';
  const expected = reference(computed);
  assert.equal(expected.status, 0, expected.stderr);
  assert.deepEqual(JSON.parse(load(computed).exportJson()), JSON.parse(expected.stdout));
});

test('external object labels normalize and unify across completion, compiled checks, and CUE JSON files', () => {
  const decomposed = 'e\u0301';
  const cases = [
    [String.raw`{[K=string]: {id: "item-\(K)"}}`, {[decomposed]:{}}, true, false],
    [String.raw`{[K=string]: {id: "item-\(K)"}}`, {[decomposed]:{id:'item-é'}}, true, true],
    [String.raw`{[K=string]: {id: "item-\(K)"}}`, {[decomposed]:{id:'item-' + decomposed}}, false, false],
    [String.raw`{[K= =~"^é"]: {id:"item-\(K)"}, ...}`, {[decomposed]:{id:'wrong'}}, false, false],
    ['{"é"!: {a!: int, b!: string}}', {[decomposed]:{a:1}, é:{b:decomposed}}, true, true],
    ['{"é"!: [{a!: int, b!: string}]}', {[decomposed]:[{a:1}], é:[{b:decomposed}]}, true, true],
    ['{"é"!: int}', {[decomposed]:1, é:1}, true, true],
    ['{"é"!: int}', {[decomposed]:2, é:1}, false, false],
    ['{"é"!: "a", value!: int} | {"é"!: "b", label!: string}', {[decomposed]:'a', value:1}, true, true],
    ['{obj!: {"é"!: int}, copy: obj."é"}', {obj:{[decomposed]:1}, copy:1}, true, true],
    ['{nested: {copy: parent."é"}, parent!: {"é"!: int}}',
      {nested:{copy:1}, parent:{[decomposed]:1}}, true, true],
    ['{"é"!: {a!: int, b!: string}}', {é:{b:decomposed}, [decomposed]:{a:1}}, true, true],
    ['{value!: _}', {value:[{[decomposed]:1, é:2}]}, false, false],
    ['{value!: _}', {value:[{[decomposed]:decomposed}]}, true, true],
  ];
  const directory = mkdtempSync(join(tmpdir(), 'cuerill-label-normalization-'));
  const schemaPath = join(directory, 'schema.cue');
  const dataPath = join(directory, 'data.json');
  try {
    for (const [shape, input, completes, checks] of cases) {
      const schema = '#D: ' + shape;
      const text = JSON.stringify(input);
      writeFileSync(schemaPath, schema);
      writeFileSync(dataPath, text);
      const official = reference('', ['export', '-d', '#D', schemaPath, dataPath]);
      assert.equal(official.status === 0, completes, schema + '\n' + text + '\n' + official.stderr);
      const model = load(schema);
      const result = model.complete('#D', input);
      const validator = model.compile('#D');
      assert.equal(result.ok, completes, schema + '\n' + text);
      assert.equal(validator.check(input), checks, schema + '\n' + text);
      assert.equal(validator.validate(input).ok, checks, schema + '\n' + text);
      if (result.ok) {
        const expected = JSON.parse(official.stdout);
        assert.deepEqual(JSON.parse(JSON.stringify(result.value)), expected, schema + '\n' + text);
      }
      assert.equal(JSON.stringify(input), text);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }

  const model = load([{file:'labels.cue', text:String.raw`#D: {[K=string]: {id:"item-\(K)"}}`}]);
  const result = model.compile('#D').validate({[decomposed]:{id:'wrong'}});
  assert.equal(result.ok, false);
  assert.deepEqual(result.error.path, ['é', 'id']);
  assert.equal(result.error.sources[0].file, 'labels.cue');
});

test('JSON validation uses the same label-bound constraints', () => {
  const schema = String.raw`import "encoding/json"
#D: {[K=string]: {id: "api-" + K, route: "/\(K)"}}
#Wrap: {doc!:json.Validate(#D)}`;
  const model = load(schema);
  const validator = model.compile('#Wrap');
  for (const row of [
    {green:{}}, {green:{id:'api-green',route:'/green'}}, {green:{id:'api-red'}}, {green:{route:'/red'}},
    {['e\u0301']:{id:'api-é',route:'/é'}}, {['e\u0301']:{id:'api-e\u0301',route:'/e\u0301'}},
  ]) {
    const input = {doc:JSON.stringify(row)};
    const source = schema + '\nx:#Wrap & ' + JSON.stringify(input);
    const official = reference(source, ['export', '-e', 'x', '-']);
    const valid = official.status === 0;
    assert.equal(model.complete('#Wrap', input).ok, valid, source + '\n' + official.stderr);
    assert.equal(validator.check(input), valid, source);
    assert.equal(validator.validate(input).ok, valid, source);
  }
});

test('unsupported label binding uses and conflicting declarations fail explicitly', () => {
  for (const value of ['K | "alt"', 'K[0]', 'len(K)', '"a" * K']) {
    assert.throws(() => load('#D: {[K=string]: {value: ' + value + '}}'),
      error => error.diagnostic?.code === 'unsupported', value);
  }

  const conflict = '#D: {[K=string]: {K: "field", value: K}}';
  assert.notEqual(reference(conflict, ['eval', '-']).status, 0);
  assert.throws(() => load(conflict), error => error.diagnostic?.code === 'reference');
});

test('label bindings that shadow predeclared names report unsupported', () => {
  for (const name of ['int', 'number', 'float', 'bool']) {
    const source = '#D: {[' + name + '=string]: ' + name + '}';
    const official = reference(source + '\nout: #D & {oak: "oak"}', ['export', '-e', 'out', '-']);
    assert.equal(official.status, 0, official.stderr);
    assert.throws(() => load(source), error => error.diagnostic?.code === 'unsupported', source);
  }
  for (const name of ['string', 'true', 'false', 'null']) {
    const source = '#D: {[' + name + '=string]: ' + name + '}';
    assert.notEqual(reference(source, ['eval', '-']).status, 0);
    assert.throws(() => load(source), error => error.diagnostic?.code === 'unsupported', source);
  }
});

test('deferred field arithmetic agrees with CUE after authored and data unification', () => {
  const cases = [
    ['{n!: int, total: n * 2, next: total + 1}', [
      {n: 4}, {n: 4, total: 8, next: 9}, {n: 4, total: 3, next: 4}, {n: 4, total: 8, next: 10},
    ]],
    ['{n!: int, total!: n * 2}', [{n: 4}, {n: 4, total: 8}, {n: 4, total: 7}]],
    ['{n?: int, total?: n * 2}', [{}, {n: 2}, {n: 2, total: 4}, {total: 4}]],
    ['{cfg?: {low?: 2}, total?: cfg.low * 2}', [
      {}, {cfg: {}, total: 4}, {cfg: {low: 2}, total: 4}, {cfg: {low: 2}, total: 5},
    ]],
    ['{items!: [...2], total?: items[1] * 2}', [
      {items: [2]}, {items: [2], total: 4}, {items: [2, 2], total: 4},
    ]],
    ['{cfg!: {factor!: int}, rows!: [...{count!: int, amount: count * cfg.factor}]}', [
      {cfg: {factor: 2}, rows: [{count: 3}, {count: 5}]},
      {cfg: {factor: 2}, rows: [{count: 3, amount: 6}, {count: 5, amount: 10}]},
      {cfg: {factor: 2}, rows: [{count: 3, amount: 10}, {count: 5, amount: 6}]},
    ]],
    ['{prefix: *"task" | string, id: prefix + "-1"}', [
      {}, {prefix: 'task', id: 'task-1'}, {prefix: 'job'}, {prefix: 'job', id: 'task-1'},
    ]],
    ['{n!: number, value: n + 0.1}', [{n: 0.2}, {n: 0.2, value: 0.3}, {n: 0.2, value: 0.30000000000000004}]],
    ['{n!: int, value: n / 4}', [{n: 5}, {n: 5, value: 1.25}, {n: 5, value: 1.2}, {n: 4, value: 1}]],
    ['{n!: number, value!: n * 2}', [{n: 0.5, value: 1}, {n: 0.25, value: 0.5}, {n: 2, value: 4}]],
    ['{n!: number, value!: n + 0.0}', [{n: 1, value: 1}, {n: 0.5, value: 0.5}]],
    ['{n: 1 | 1, value: n + 1}', [{}, {n: 1, value: 2}]],
    ['{n: *1 | *1, value: n + 1}', [{}]],
    ['{n: "a" | "a", value: n + "z"}', [{}, {n: 'a', value: 'az'}]],
    ['{n: 1.25 | 1.250, value: n + 0.25}', [{}, {n: 1.25, value: 1.5}]],
    ['{n!: int, value: n / 0}', [{n: 5, value: 0}]],
    ['{n!: int, value: div(n, -3) + rem(n, 2)}', [{n: -5}, {n: -5, value: 1}, {n: -5, value: 2}]],
    ['{n!: int, value: -(n + 3) * 2 & int}', [{n: 5}, {n: 5, value: -16}, {n: 5, value: 16}]],
    ['{base!: int, amount: base * 2, amount: base + 3}', [{base: 3}, {base: 3, amount: 6}, {base: 5, amount: 10}]],
    ['{base!: number, amount: base * 2, amount: *4 | number}', [{base: 3}, {base: 3, amount: 6}, {base: 3, amount: 4}]],
  ];

  for (const [shape, samples] of cases) {
    const source = '#D: ' + shape;
    const program = load(source);
    const validator = program.compile('#D');
    for (const input of samples) {
      const unified = source + '\nout: #D & ' + JSON.stringify(input);
      const oracle = reference(unified, ['export', '-e', 'out', '-']);
      const completed = program.complete('#D', input);
      const authored = load(unified).evaluate('out');
      assert.equal(completed.ok, oracle.status === 0, unified + '\n' + oracle.stderr);
      assert.equal(authored.ok, completed.ok, unified);

      const checked = validator.validate(input);
      assert.equal(validator.check(input), checked.ok, unified);
      if (oracle.status === 0) {
        const expected = JSON.parse(oracle.stdout);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, unified);
        assert.deepEqual(JSON.parse(JSON.stringify(authored.value)), expected, unified);
        assert.equal(validator.check(completed.value), true, unified);
        if (checked.ok) assert.deepEqual(input, expected, unified);
        else assert.notDeepEqual(input, expected, unified);
      } else {
        assert.equal(checked.ok, false, unified);
      }
    }
  }
});

test('deferred arithmetic reports cycles and unrepresentable results', () => {
  const cyclic = '#D: {a: b + 1, b: a - 1}';
  const oracle = reference(cyclic + '\nout: #D & {}', ['export', '-e', 'out', '-']);
  assert.match(oracle.stderr, /cycle/);
  assert.equal(load(cyclic).complete('#D', {}).error.code, 'cycle');

  const quotient = '#D: {n!: int, value: n / 3}';
  const supportedByCue = reference(quotient + '\nout: #D & {n: 1}', ['export', '-e', 'out', '-']);
  assert.equal(supportedByCue.status, 0, supportedByCue.stderr);
  assert.equal(load(quotient).complete('#D', {n: 1}).error.code, 'unsupported');
  assert.equal(load(quotient).compile('#D').validate({n: 1, value: 1 / 3}).error.code, 'unsupported');
});

test('compiled computations and references dispatch within tagged CUE alternatives', () => {
  const schema = String.raw`
#Job: {
  kind: "batch"
  count!: int
  values!: [...string]
  details!: { name!: string }
  total: count * 2
  positive: total > 0
  summary: "batch \(details.name)"
  name: details.name
  size: len(values)
} | {
  kind: "range"
  start!: int
  end!: int
  settings: { width: end - start }
}
#Queue: {
  factor!: int
  jobs!: [...(#Job | {
    kind: "scaled"
    input!: int
    output: input * factor
  })]
}
`;
  const program = load(schema);
  const validator = program.compile('#Queue');
  const supplied = {
    factor: 3,
    jobs: [
      {kind: 'batch', count: 2, values: ['item'], details: {name: 'north'}},
      {kind: 'range', start: 3, end: 10},
      {kind: 'scaled', input: 5},
      {kind: 'scaled', input: 2},
    ],
  };
  const compare = (input) => {
    const source = schema + '\nout: #Queue & ' + JSON.stringify(input);
    const official = reference(source, ['export', '-e', 'out', '-']);
    const completed = program.complete('#Queue', input);
    assert.equal(completed.ok, official.status === 0, source + '\n' + official.stderr);
    assert.equal(validator.check(input), validator.validate(input).ok);
    if (!completed.ok) {
      assert.equal(validator.check(input), false);
      return;
    }

    const expected = JSON.parse(official.stdout);
    assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected);
    assert.deepEqual(JSON.parse(load(source).exportJson('out')), expected);
    assert.equal(validator.check(expected), true);
    assert.equal(validator.validate(expected).ok, true);
    return expected;
  };
  const full = compare(supplied);
  assert.ok(full, 'The official CUE fixture must export before mutations');
  assert.equal(validator.check(supplied), false);
  assert.deepEqual(compare(full), full);
  for (const [index, field, value] of [
    [0, 'total', 3],
    [0, 'positive', false],
    [0, 'summary', 'batch south'],
    [0, 'name', 'south'],
    [0, 'size', 2],
    [1, 'settings', {width: 8}],
    [2, 'output', 6],
    [3, 'output', 15],
    [3, 'kind', 'unknown'],
  ]) {
    const bad = structuredClone(full);
    bad.jobs[index][field] = value;
    compare(bad);
    const checked = validator.validate(bad);
    assert.equal(checked.ok, false);
    assert.deepEqual(checked.error.path, ['jobs', index, field, ...(field === 'settings' ? ['width'] : [])]);
    assert.ok(checked.error.sources.length > 0);
  }
  const types = program.types('#Queue');
  assert.match(types.declaration, /"kind": "batch"/);
  assert.match(types.declaration, /"output": number/);
  assert.ok(types.runtimeOnly.length > 0);
  assert.throws(() => program.jsonSchema('#Queue'), (error) => error.diagnostic?.code === 'unsupported');
});

test('untagged structural alternatives resolve deferred rules against each arm', () => {
  const cases = [
    ['{kind:"same", n!:int, total:n*2} | {kind:"same", text!:string}', [
      [{kind:'same', n:3, total:6}, true], [{kind:'same', n:3, total:7}, false],
      [{kind:'same', text:'message'}, true], [{kind:'same', n:3}, false],
    ]],
    ['{n!:int, total:n*2} | {n!:int, total:n+10}', [
      [{n:4, total:8}, true], [{n:4, total:14}, true], [{n:4, total:9}, false], [{n:4}, false],
    ]],
    ['{job:({kind:"a", n!:int, total:n*2}|{kind:"b"})}|{other!:bool}', [
      [{job:{kind:'a', n:3, total:6}}, true], [{job:{kind:'a', n:3, total:7}}, false],
      [{job:{kind:'b'}}, true], [{other:true}, true], [{other:true, job:{kind:'b'}}, false],
    ]],
    ['{kind:"a", job:({n!:int, total:n*2}|{text!:string})}|{kind:"b"}', [
      [{kind:'a',job:{n:3,total:6}}, true], [{kind:'a',job:{n:3,total:7}}, false],
      [{kind:'a',job:{text:'x'}}, true], [{kind:'b'}, true],
    ]],
    ['{source!:number, target:source}|{other:true}', [
      [{source:3,target:3}, true], [{source:3,target:4}, false],
      [{source:3}, false], [{other:true}, true],
    ]],
    ['{source!:[...int], target:len(source)}|{other:true}', [
      [{source:[1,2],target:2}, true], [{source:[1,2],target:3}, false], [{other:true}, true],
    ]],
    ['{source!:[...int], target:source}|{source!:{n!:int}, target:source}', [
      [{source:[1,2],target:[1,2]}, true], [{source:[1,2],target:[2,1]}, false],
      [{source:{n:3},target:{n:3}}, true], [{source:{n:3},target:{n:2}}, false],
    ]],
    ['{text!:string, length:len(text), acceptable:len(text)>1, id:"a\\(text)"}|' +
      '{text!:string, length:len(text), acceptable:len(text)<2, id:"b\\(text)"}', [
      [{text:'é',length:2,acceptable:true,id:'aé'}, true], [{text:'é',length:2,acceptable:false,id:'bé'}, true],
      [{text:'é',length:2,acceptable:true,id:'bé'}, false], [{text:'é',length:1,acceptable:true,id:'aé'}, false],
    ]],
    ['{values!:[...({n!:int, r:n+1}|{n!:int, r:n+10})]}', [
      [{values:[{n:2,r:3},{n:3,r:13}]}, true], [{values:[{n:2,r:3},{n:3,r:12}]}, false],
    ]],
    ['{n!:int, result: >=(n+1)}|{n!:int, result: <=(n-1)}', [
      [{n:2,result:3}, true], [{n:2,result:1}, true], [{n:2,result:2}, false],
    ]],
  ];
  for (const [shape, casesForShape] of cases) {
    const schema = '#D: ' + shape;
    const model = load(schema);
    const validator = model.compile('#D');
    for (const [input, valid] of casesForShape) {
      const source = schema + '\nx: #D & ' + JSON.stringify(input);
      const official = reference(source, ['export', '-e', 'x', '-']);
      const completed = model.complete('#D', input);
      assert.equal(completed.ok, official.status === 0, source + '\n' + official.stderr);
      if (completed.ok) assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), JSON.parse(official.stdout), source);
      if (valid) assert.deepEqual(JSON.parse(official.stdout), input, source);
      assert.equal(validator.check(input), valid, source);
      assert.equal(validator.validate(input).ok, valid, source);
    }
    assert.ok(model.types('#D').runtimeOnly.length > 0, schema);
    assert.throws(() => model.jsonSchema('#D'), error => error.diagnostic?.code === 'unsupported', schema);
  }
});

test('untagged completion applies defaults after branch-local computations', () => {
  const cases = [
    ['*{n:*2|int,result:n+1}|{n:*5|int,result:n+2}', [{}, {n:4}, {n:4,result:6}, {n:4,result:8}]],
    ['*{n?:int,result:n+1}|{result:4}', [{}, {n:2}, {result:3}, {result:4}]],
    ['*{n?:int,result:{value:n+1}}|{result:{value:4}}', [{}, {n:2}, {result:{value:4}}]],
    ['{n:int,result:n+1}|{n:int,result:n+2}', [{n:3}, {n:3,result:4}, {n:3,result:5}]],
  ];
  for (const [shape, inputs] of cases) {
    const schema = '#D: ' + shape;
    const model = load(schema);
    for (const input of inputs) {
      const source = schema + '\nx: #D & ' + JSON.stringify(input);
      const official = reference(source, ['export', '-e', 'x', '-']);
      const completed = model.complete('#D', input);
      const authored = load(source).evaluate('x');
      assert.equal(completed.ok, official.status === 0, source + '\n' + official.stderr);
      assert.equal(authored.ok, completed.ok, source);
      if (completed.ok) {
        const expected = JSON.parse(official.stdout);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, source);
        assert.deepEqual(JSON.parse(load(source).exportJson('x')), expected, source);
      }
    }
  }
});

test('overlapping alternatives reject compilation when a peer can omit fields filled by another arm', () => {
  for (const [shape, data] of [
    ['{kind?:"a", n!:int, total:n*2}|{kind?:"b", n!:int}', {n:1}],
    ['{n:int, total:n+1, extra:1}|{n:int, total:int}', {n:2,total:3}],
    ['{n:int, total:n+1, extra?:{field:1}}|{n:int, total:int, extra?:{...}}', {n:2,total:3,extra:{}}],
    ['{n:int, payload:{total:n+1, extra:1}}|{n:int, payload:{total:int}}', {n:2,payload:{total:3}}],
  ]) {
    const schema = '#D: ' + shape;
    const source = schema + '\nx: #D & ' + JSON.stringify(data);
    const official = reference(source, ['export', '-e', 'x', '-']);
    assert.notEqual(official.status, 0, source);
    assert.match(official.stderr, /incomplete value/, source);
    const model = load(schema);
    assert.equal(model.complete('#D', data).ok, false, source);
    assert.throws(() => model.compile('#D'), error =>
      error.diagnostic?.code === 'unsupported' && /can fill different fields/.test(error.message), source);
  }
});

test('JSON final validation fails closed when live untagged alternatives remain unresolved', () => {
  const schema = 'import "encoding/json"\n#D: {n!:int, total:n+1}|{n!:int, total:n+3}\n#Wrap: {doc!:json.Validate(#D)}';
  const input = {doc: JSON.stringify({n:2,total:3})};
  const source = schema + '\nx: #Wrap & ' + JSON.stringify(input);
  const referenceResult = reference(source, ['export', '-e', 'x', '-']);
  assert.notEqual(referenceResult.status, 0);
  assert.match(referenceResult.stderr, /empty disjunction/);

  const model = load(schema);
  const validator = model.compile('#Wrap');
  assert.equal(model.complete('#Wrap', input).error.code, 'unsupported');
  assert.equal(validator.check(input), false);
  assert.equal(validator.validate(input).error.code, 'unsupported');
});

test('tagged alternatives preserve list equality and struct copy contracts', () => {
  const schema = '#D: {kind:"record", source!: {a!:int,b?:int}, copy: source} | ' +
    '{kind:"list", source!: [...int], copy: source}';
  const program = load(schema);
  const validator = program.compile('#D');
  for (const [input, valid, complete] of [
    [{kind:'record', source:{a:1,b:2}, copy:{a:1,b:2}}, true, true],
    [{kind:'record', source:{a:1,b:2}, copy:{a:1}}, false, true],
    [{kind:'record', source:{a:1}, copy:{a:1,b:2}}, true, true],
    [{kind:'record', source:{a:1}, copy:{a:2}}, false, false],
    [{kind:'list', source:[1,2], copy:[1,2]}, true, true],
    [{kind:'list', source:[1,2], copy:[1]}, false, false],
    [{kind:'list', source:[1,2], copy:[2,1]}, false, false],
  ]) {
    const source = schema + '\nout: #D & ' + JSON.stringify(input);
    const oracle = reference(source, ['export', '-e', 'out', '-']);
    assert.equal(oracle.status === 0, complete, oracle.stderr);
    assert.equal(validator.check(input), valid, source);
    assert.equal(validator.validate(input).ok, valid, source);
    const completed = program.complete('#D', input);
    assert.equal(completed.ok, complete, source);
    if (completed.ok) {
      assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), JSON.parse(oracle.stdout));
      assert.equal(validator.check(completed.value), true, source);
    }
  }
});

test('compiled dispatch proves disjoint finite JSON scalar tag sets', () => {
  const schema = [
    '#D: {version:1, mode:true|1|1.5|"one", n!:int, total:n*2} |',
    '{version:1, mode:false|2|2.5|null|"two", n!:int, total:n+10}',
  ].join(' ');
  const program = load(schema);
  const validator = program.compile('#D');
  for (const [tags, total] of [
    [[true, 1, 1.5, 'one'], 8],
    [[false, 2, 2.5, null, 'two'], 14],
    [[0, '', '1', undefined, [], {}], undefined],
  ]) {
    for (const mode of tags) {
      for (const result of total === undefined ? [8, 14] : [total, total + 1]) {
        const input = {version:1, mode, n:4, total:result};
        const source = schema + '\nout: #D & ' + JSON.stringify(input);
        const official = reference(source, ['export', '-e', 'out', '-']);
        const valid = total !== undefined && result === total;
        // Missing regular tags can be filled only when CUE finds a concrete value.
        assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
        assert.equal(validator.check(input), valid, source);
        const checked = validator.validate(input);
        assert.equal(checked.ok, valid, source);
        if (!checked.ok && total !== undefined) assert.deepEqual(checked.error.path, ['total']);
      }
    }
  }

  const oversizedTag = {version:1, mode:'x'.repeat(1_000_001), n:4, total:8};
  assert.equal(validator.check(oversizedTag), false);
  const checked = validator.validate(oversizedTag);
  assert.equal(checked.ok, false);
  assert.deepEqual(checked.error.path, ['mode']);
});

test('boolean conditionals and finite tagged length sources support live validation', () => {
  const schema = [
    '#D: {',
    '  enabled!:bool',
    '  if enabled {n!:int, total:n*2}',
    '  payload!: ({kind:0|1, text!:string} | {kind:2|3, left!:int, right!:int})',
    '  size:len(payload)',
    '}',
  ].join('\n');
  const program = load(schema);
  const validator = program.compile('#D');
  for (const [input, valid] of [
    [{enabled:true, n:5, total:10, payload:{kind:1,text:'ok'}, size:2}, true],
    [{enabled:true, n:5, total:11, payload:{kind:1,text:'ok'}, size:2}, false],
    [{enabled:true, n:5, total:10, payload:{kind:1,text:'ok'}, size:3}, false],
    [{enabled:false, payload:{kind:3,left:1,right:2}, size:3}, true],
    [{enabled:false, payload:{kind:3,left:1,right:2}, size:2}, false],
    [{enabled:false, n:5, total:10, payload:{kind:3,left:1,right:2}, size:3}, false],
  ]) {
    const source = schema + '\nout: #D & ' + JSON.stringify(input);
    const official = reference(source, ['export', '-e', 'out', '-']);
    assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
    assert.equal(validator.check(input), valid, source);
    assert.equal(validator.validate(input).ok, valid, source);
    assert.equal(program.complete('#D', input).ok, valid, source);
  }
});

test('compiled guard tuples preserve live computations and diagnostics', () => {
  const schema = '#D: {enabled!:bool, mode!:"batch"|"interactive", if enabled && mode=="batch" {amount!:int, total:amount*2}}';
  const model = load([{file:'jobs.cue', text:schema}]);
  const validator = model.compile('#D');
  for (const [input, valid] of [
    [{enabled:true,mode:'batch',amount:3,total:6}, true],
    [{enabled:true,mode:'batch',amount:3,total:7}, false],
    [{enabled:true,mode:'batch',amount:3}, false],
    [{enabled:true,mode:'interactive'}, true],
    [{enabled:true,mode:'interactive',amount:3,total:6}, false],
    [{enabled:false,mode:'batch'}, true],
    [{enabled:false,mode:'interactive'}, true],
    [{enabled:false,mode:'unsupported'}, false],
    [{enabled:true,amount:3,total:6}, false],
  ]) {
    const source = schema + '\nx: #D & ' + JSON.stringify(input);
    const official = reference(source, ['export', '-e', 'x', '-']);
    const completed = model.complete('#D', input);
    assert.equal(completed.ok, official.status === 0, source + '\n' + official.stderr);
    if (completed.ok) {
      const expected = JSON.parse(official.stdout);
      assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, source);
      assert.equal(validator.check(expected), true, source);
      if (valid) assert.deepEqual(expected, input, source);
    }

    assert.equal(validator.check(input), valid, source);
    assert.equal(validator.validate(input).ok, valid, source);
  }

  const failure = validator.validate({enabled:true,mode:'batch',amount:3,total:7}).error;
  assert.deepEqual(failure.path, ['total']);
  assert.equal(failure.code, 'conflict');
  assert.equal(failure.sources[0].file, 'jobs.cue');
  const oversized = {enabled:true, mode:'b'.repeat(1_000_001), amount:3,total:6};
  assert.equal(validator.check(oversized), false);
  assert.deepEqual(validator.validate(oversized).error.path, ['mode']);
  assert.ok(model.types('#D').runtimeOnly.includes('computed field equality'));
  assert.throws(() => model.jsonSchema('#D'), error => error.diagnostic?.code === 'unsupported');
});

test('compound guarded receivers support nested reads and copied values', () => {
  const schema = [
    '#Job: {enabled!:bool, mode!:"batch"|"interactive",',
    'if enabled && mode=="batch" {detail:{id!:int, code:id+1}, options:{priority!:int}}}',
    '#D: {job!: #Job, result?: job.detail.code, copy?: job.options, size:len(job)}',
  ].join('\n');
  const model = load(schema);
  const validator = model.compile('#D');
  const batch = {enabled:true,mode:'batch',detail:{id:2,code:3},options:{priority:1}};
  const quiet = {enabled:false,mode:'batch'};
  for (const [input, valid] of [
    [{job:batch,result:3,copy:{priority:1},size:4}, true],
    [{job:batch,result:4,size:4}, false],
    [{job:batch,copy:{priority:2},size:4}, false],
    [{job:batch,size:2}, false],
    [{job:quiet,size:2}, true],
    [{job:quiet,result:3,size:2}, false],
  ]) {
    const source = schema + '\nx: #D & ' + JSON.stringify(input);
    const official = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
    assert.equal(validator.check(input), valid, source);
    assert.equal(validator.validate(input).ok, valid, source);
    assert.equal(model.complete('#D', input).ok, valid, source);
  }
});

test('defaulted conditional guards complete independent live fields and validate JSON data', () => {
  const schema = 'import "encoding/json"\n' +
    '#D: {enabled:*true|bool, mode:*"batch"|"interactive", ' +
    'if enabled && mode=="batch" {n!:int, total:n*2}}\n#Wrap: {doc!:json.Validate(#D)}';
  const model = load(schema);
  const validator = model.compile('#D');
  const json = model.compile('#Wrap');
  for (const input of [
    {n:3}, {n:3,total:6}, {n:3,total:7}, {enabled:true,mode:'batch',n:3,total:6},
    {enabled:false}, {enabled:false,n:3}, {mode:'interactive'}, {},
  ]) {
    const source = schema + '\nx: #D & ' + JSON.stringify(input);
    const official = reference(source, ['export', '-e', 'x', '-']);
    const result = model.complete('#D', input);
    assert.equal(result.ok, official.status === 0, source + '\n' + official.stderr);
    if (result.ok) {
      const expected = JSON.parse(official.stdout);
      assert.deepEqual(JSON.parse(JSON.stringify(result.value)), expected, source);
      assert.deepEqual(JSON.parse(load(source).exportJson('x')), expected, source);
      assert.equal(validator.check(expected), true, source);
    }

    const wrapper = {doc:JSON.stringify(input)};
    const jsonSource = schema + '\nx: #Wrap & ' + JSON.stringify(wrapper);
    const jsonOfficial = reference(jsonSource, ['export', '-e', 'x', '-']);
    const valid = jsonOfficial.status === 0;
    assert.equal(model.complete('#Wrap', wrapper).ok, valid, jsonSource + '\n' + jsonOfficial.stderr);
    assert.equal(json.check(wrapper), valid, jsonSource);
    assert.equal(json.validate(wrapper).ok, valid, jsonSource);
  }
});

test('reading a guard distinguishes its supplied value from an implicit default', () => {
  const schema = '#D: {k:*"a"|"b", if k=="a" {p:k}}';
  const model = load(schema);
  const validator = model.compile('#D');
  for (const [input, valid] of [[{k:'a',p:'a'}, true], [{k:'a',p:'b'}, false], [{k:'b'}, true]]) {
    const source = schema + '\nx: #D & ' + JSON.stringify(input);
    const official = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
    assert.equal(model.complete('#D', input).ok, valid, source);
    assert.equal(validator.check(input), valid, source);
  }

  const input = {p:'b'};
  const source = schema + '\nx: #D & ' + JSON.stringify(input);
  const official = reference(source, ['export', '-e', 'x', '-']);
  assert.equal(official.status, 0, official.stderr);
  const expected = JSON.parse(official.stdout);
  assert.deepEqual(expected, {k:'a',p:'b'});
  const completed = model.complete('#D', input);
  assert.equal(completed.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected);
  assert.deepEqual(JSON.parse(load(source).exportJson('x')), expected);
  assert.equal(validator.check(expected), false);
  assert.equal(validator.validate(expected).ok, false);

  const authored = '#D:{k:"a"|"b", if k=="a" {p:k}}\nx:#D & {k:*"a"|"b", p:"b"}';
  const authoredOracle = reference(authored, ['export', '-e', 'x', '-']);
  assert.equal(authoredOracle.status, 0, authoredOracle.stderr);
  assert.deepEqual(JSON.parse(load(authored).exportJson('x')), JSON.parse(authoredOracle.stdout));
});

test('defaulted guard domains flow through local, enclosing, and qualified aliases', () => {
  const cases = [
    ['{flag:*true|bool, if flag {out:flag, copy:out}}', [
      {}, {out:false}, {copy:false}, {out:false,copy:true}, {flag:true,out:false}, {flag:false},
    ]],
    ['{outer:{name:*"a"|"b", if name=="a" {nested:{out:name}}}, copied:outer.name}', [
      {}, {outer:{nested:{out:'b'}}}, {outer:{nested:{out:'b'}},copied:'b'},
      {outer:{name:'a',nested:{out:'b'}}}, {outer:{name:'b'},copied:'b'},
      {outer:{name:'b'},copied:'a'},
    ]],
    ['{name:*"a"|"b", zone:*"east"|"west", if name=="a" && zone=="east" {label:name, region:zone}}', [
      {}, {label:'b',region:'west'}, {name:'a',label:'b'}, {zone:'east',label:'b'},
      {zone:'east',region:'west'}, {name:'b',zone:'east',label:'a'},
    ]],
    ['close({name:*"a"|"b", ("slot-"+name):name})', [
      {}, {'slot-a':'b'}, {name:'a','slot-a':'b'}, {name:'b','slot-b':'b'},
    ]],
    ['{name:*"a"|"b"|"c", if name=="a" {out:name}} & {name:"a"|"b"}', [
      {}, {out:'b'}, {out:'c'}, {name:'a',out:'b'},
    ]],
  ];
  for (const [shape, inputs] of cases) {
    const schema = 'import "encoding/json"\n#D:' + shape + '\n#Wrap:{doc!:json.Validate(#D)}';
    const model = load([{file:'selectors.cue', text:schema}]);
    const validator = model.compile('#D');
    const json = model.compile('#Wrap');
    for (const input of inputs) {
      const source = schema + '\nx: #D & ' + JSON.stringify(input);
      const expected = reference(source, ['export', '-e', 'x', '-']);
      const result = model.complete('#D', input);
      assert.equal(result.ok, expected.status === 0, source + '\n' + expected.stderr);
      assert.equal(load(source).evaluate('x').ok, result.ok, source);
      if (result.ok) {
        assert.deepEqual(JSON.parse(JSON.stringify(result.value)), JSON.parse(expected.stdout), source);
      }
      assert.equal(validator.validate(input).ok, validator.check(input), source);

      const wrapper = {doc:JSON.stringify(input)};
      const jsonSource = schema + '\nx: #Wrap & ' + JSON.stringify(wrapper);
      const expectedJson = reference(jsonSource, ['export', '-e', 'x', '-']);
      const valid = expectedJson.status === 0;
      assert.equal(model.complete('#Wrap', wrapper).ok, valid, jsonSource + '\n' + expectedJson.stderr);
      assert.equal(json.check(wrapper), valid, jsonSource);
      assert.equal(json.validate(wrapper).ok, valid, jsonSource);
    }
  }
});

test('guard computations select the default as a concrete operand', () => {
  const cases = [
    ['{key:*"a"|"bb", if key=="a" {out:len(key)}}', [1, 2]],
    ['{key:*"a"|"b", if key=="a" {out:"prefix-"+key}}', ['prefix-a', 'prefix-b']],
    [String.raw`{key:*"a"|"b", if key=="a" {out:"\(key)"}}`, ['a', 'b']],
    ['{amount:*1|2, if amount==1 {out:amount+1}}', [2, 3]],
    ['{amount:*1|2, if amount==1 {out!:>=amount}}', [1, 0, 2]],
    ['{flag:*true|false, if flag {out:!flag}}', [false, true]],
    ['{index:*"a"|"b", table:{a:1,b:2}, if index=="a" {out:table[index]}}', [1, 2]],
  ];
  for (const [shape, values] of cases) {
    const schema = 'import "encoding/json"\n#D:' + shape + '\n#Wrap:{doc!:json.Validate(#D)}';
    const model = load(schema);
    const validateJson = model.compile('#Wrap');
    for (const input of [{}, ...values.map((out) => ({out}))]) {
      const source = schema + '\nx: #D & ' + JSON.stringify(input);
      const expected = reference(source, ['export', '-e', 'x', '-']);
      const result = model.complete('#D', input);
      assert.equal(result.ok, expected.status === 0, source + '\n' + expected.stderr);
      if (result.ok) {
        assert.deepEqual(JSON.parse(JSON.stringify(result.value)), JSON.parse(expected.stdout), source);
      }
      const wrapper = {doc:JSON.stringify(input)};
      const jsonSource = schema + '\nx: #Wrap & ' + JSON.stringify(wrapper);
      const expectedJson = reference(jsonSource, ['export', '-e', 'x', '-']);
      const valid = expectedJson.status === 0;
      assert.equal(validateJson.check(wrapper), valid, jsonSource + '\n' + expectedJson.stderr);
      assert.equal(validateJson.validate(wrapper).ok, valid, jsonSource);
    }
  }
});

test('overlapping tag sets preserve branch checks without requiring scalar dispatch', () => {
  for (const [first, second, tag] of [['1|2', '2|3', 2], ['1.0', '1', 1], ['-0', '0', 0], ['"a"|string', '"b"', 'b']]) {
    const schema = '#D:{tag:' + first + ',n!:int,result:n*2}|{tag:' + second + ',m!:int,result:m+1}';
    const validator = load(schema).compile('#D');
    for (const input of [{tag,n:3,result:6}, {tag,m:3,result:4}, {tag,n:3,result:4}, {tag,m:3,result:6}]) {
      const source = schema + '\nout: #D & ' + JSON.stringify(input);
      const official = reference(source, ['export', '-e', 'out', '-']);
      const valid = official.status === 0;
      assert.equal(validator.check(input), valid, source + '\n' + official.stderr);
      assert.equal(validator.validate(input).ok, valid, source);
    }
  }

  const schema = '#D:{tag:1.0,decimal!:int}|{tag:1,integer!:int}';
  const validator = load(schema).compile('#D');
  for (const [input, valid] of [[{tag:1,decimal:2}, false], [{tag:1,integer:2}, true]]) {
    const source = schema + '\nout: #D & ' + JSON.stringify(input);
    assert.equal(reference(source, ['export', '-e', 'out', '-']).status === 0, valid, source);
    assert.equal(validator.check(input), valid, source);
    assert.equal(validator.validate(input).ok, valid, source);
  }
});

test('live selectors traverse tagged receivers without losing the selected branch', () => {
  const schema = String.raw`
#Entry: {
  route!: {
    kind: 1
    options!: [{port!: int, name!: string, target!: string}]
  } | {
    kind: 2|3
    options!: [{port!: int, name!: string, target!: int}]
  }
  target: route.options[0].target
  port: route.options[0].port * 2
  ready: route.options[0].port > 0
  display: "to \(route.options[0].name)"
  min!: >=route.options[0].port
  count: len(route.options)
}
#D:{entries!: [...#Entry]}
`;
  const program = load(schema);
  const validator = program.compile('#D');
  const input = {entries:[
    {route:{kind:1, options:[{port:80, name:'alpha', target:'job'}]}, min:80},
    {route:{kind:3, options:[{port:443, name:'beta', target:5}]}, min:444},
  ]};
  const compare = (data) => {
    const source = schema + '\nout: #D & ' + JSON.stringify(data);
    const official = reference(source, ['export', '-e', 'out', '-']);
    const completed = program.complete('#D', data);
    assert.equal(completed.ok, official.status === 0, source + '\n' + official.stderr);
    assert.equal(validator.check(data), validator.validate(data).ok, source);
    if (!completed.ok) {
      assert.equal(validator.check(data), false, source);
      return;
    }

    const expected = JSON.parse(official.stdout);
    assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, source);
    assert.deepEqual(JSON.parse(load(source).exportJson('out')), expected, source);
    assert.equal(validator.check(expected), true, source);
    return expected;
  };
  const full = compare(input);
  assert.ok(full);
  assert.deepEqual(compare(full), full);
  assert.equal(validator.check(input), false);
  for (const [index, key, value] of [
    [0, 'target', 5], [1, 'target', 'job'], [0, 'port', 886], [1, 'port', 160],
    [0, 'ready', false], [1, 'display', 'to alpha'], [1, 'min', 440], [1, 'count', 2],
  ]) {
    const mutated = structuredClone(full);
    mutated.entries[index][key] = value;
    assert.equal(compare(mutated), undefined);
    assert.deepEqual(validator.validate(mutated).error.path, ['entries', index, key]);
  }
  assert.match(program.types('#Entry').declaration, /"target": (?:number \| string|string \| number)/);
  assert.throws(() => program.jsonSchema('#D'), (error) => error.diagnostic?.code === 'unsupported');
});

test('completion resolves live fields before selecting a tagged default', () => {
  const schema = String.raw`#Task: *{kind: "repeat", n!: int, out: n * 2, valid: n > 0, text: "\(n)", duplicate: out} | {kind: "next", n!: int, out: n + 1, valid: n > 0, text: "\(n)", duplicate: out}`;
  const program = load(schema);
  const compiled = program.compile('#Task');
  for (const input of [{n:3}, {n:3,out:4}, {n:3,out:8}, {kind:'next',n:2}, {kind:'repeat',n:2,out:2}, {}]) {
    const source = schema + '\nx: #Task & ' + JSON.stringify(input);
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    const completed = program.complete('#Task', input);
    assert.equal(completed.ok, oracle.status === 0, source + '\n' + oracle.stderr);
    if (completed.ok) {
      const expected = JSON.parse(oracle.stdout);
      assert.deepEqual({ ...completed.value }, expected, source);
      assert.deepEqual(JSON.parse(load(source).exportJson('x')), expected, source);
      assert.equal(compiled.check(expected), true);
      assert.equal(compiled.validate(expected).ok, true);
      assert.equal(compiled.check({...expected, out: expected.out + 10}), false);
    }
  }
});

test('tagged alternatives distinguish incomplete operands from incomplete result fields', () => {
  for (const preferred of [
    'n: int, out: n + 1',
    'n!: int, out: n + 1',
    'n: int, out!: n + 1',
    'n: 0, out: 1 / n',
    'n: *2 | int, out: n + 1',
    'n: *2 | int, inner: {out: n + 1}',
    'n: [1,2], out: len(n)',
    'n: 1, out: n + 1, required!: string',
    'n: string, out: n',
    'n!: int, inner: {out: n + 1}',
  ]) {
    const source = 'x: *{kind: "a", ' + preferred + '} | {kind: "b", n: 1, out: n+1}';
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    const plan = load(source);
    const result = plan.evaluate('x');
    assert.equal(result.ok, oracle.status === 0, source + '\n' + oracle.stderr);
    if (result.ok) assert.deepEqual(JSON.parse(plan.exportJson('x')), JSON.parse(oracle.stdout), source);
  }

  const untagged = 'x: *{kind: "same", n: *2 | int, out: n+1} | {kind: "same", n: *5 | int, out: n+2}';
  const oracle = reference(untagged, ['export', '-e', 'x', '-']);
  assert.equal(oracle.status, 0, oracle.stderr);
  assert.deepEqual(JSON.parse(load(untagged).exportJson('x')), JSON.parse(oracle.stdout));
});

test('tagged deferred selects preserve optional source presence and reject ambiguous receivers', () => {
  const schema = '#D:{route!:({mode:true,value!:int}|{mode:false}),copy?:route.value,twice?:route.value*2}';
  const program = load(schema);
  const validator = program.compile('#D');
  for (const [data, valid] of [
    [{route:{mode:true,value:4}}, true],
    [{route:{mode:true,value:4},copy:4,twice:8}, true],
    [{route:{mode:true,value:4},copy:5,twice:8}, false],
    [{route:{mode:false}}, true],
    [{route:{mode:false},copy:4}, false],
    [{route:{mode:false},twice:8}, false],
  ]) {
    const source = schema + '\nout:#D & ' + JSON.stringify(data);
    const official = reference(source, ['export', '-e', 'out', '-']);
    assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
    assert.equal(program.complete('#D', data).ok, valid, source);
    assert.equal(validator.check(data), valid, source);
    assert.equal(validator.validate(data).ok, valid, source);
  }

  for (const unsupported of [
    '#D:{route!:({value!:int}|{value!:string}),copy:route.value}',
    '#D:{route!:({mode:true,value!:int}|{mode:false,value!:string}),doubled:route.value*2}',
  ]) {
    assert.throws(() => load(unsupported).compile('#D'), (error) => error.diagnostic?.code === 'unsupported', unsupported);
  }

  const arms = Array.from({length:16}, (_, index) => {
    const values = Array.from({length:9}, (_, offset) => index * 9 + offset);
    return `{mode:${index}, value:${values.join('|')}}`;
  });
  const wide = '#D:{route!:(' + arms.join('|') + '),copy:route.value}';
  assert.throws(() => load(wide).compile('#D'), (error) => error.diagnostic?.code === 'limit');
});

test('a tagged receiver can select differently shaped struct length sources', () => {
  const schema = '#D:{route!:({tag:"a",payload!:{a!:int}}|{tag:"b",payload!:{b!:int,c!:int}}), size:len(route.payload)}';
  const program = load(schema);
  const validator = program.compile('#D');
  for (const [route, size] of [[{tag:'a',payload:{a:1}}, 1], [{tag:'b',payload:{b:1,c:2}}, 2]]) {
    const source = schema + '\nout:#D & ' + JSON.stringify({route});
    const official = reference(source, ['export', '-e', 'out', '-']);
    assert.equal(official.status, 0, source + '\n' + official.stderr);
    const completed = program.complete('#D', {route});
    assert.equal(completed.ok, true);
    assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), JSON.parse(official.stdout));
    assert.equal(validator.check({route,size}), true);
    assert.equal(validator.check({route,size:size+1}), false);
    assert.deepEqual(validator.validate({route,size:size+1}).error.path, ['size']);
  }

  const overlapping =
    '#D:{route!:({tag:"a",payload!:({a!:int}|{b!:int,c!:int})}|{tag:"b",payload!:{d!:int}}), size:len(route.payload)}';
  assert.throws(() => load(overlapping).compile('#D'), (error) => error.diagnostic?.code === 'unsupported');
});

test('compiled scalar aliases honor presence and lexical paths against CUE', () => {
  const cases = [
    ['{source!: int | string | bool | null, copy!: source}', [
      {source: 3, copy: 3}, {source: 3, copy: '3'}, {source: false, copy: false},
      {source: null, copy: null}, {source: 'a', copy: 'b'}, {source: false},
    ]],
    ['{source?: 2, copy?: source}', [
      {}, {source: 2}, {source: 2, copy: 2}, {copy: 2}, {source: 2, copy: 1},
    ]],
    ['{bounds?: {value?: "open"}, copy?: bounds.value}', [
      {}, {bounds: {}, copy: 'open'}, {bounds: {value: 'open'}, copy: 'open'},
    ]],
    ['{items!: [..."item"], copy?: items[1]}', [
      {items: ['item']}, {items: ['item'], copy: 'item'}, {items: ['item','item'], copy: 'item'},
      {items: ['item','item'], copy: 'other'},
    ]],
    ['{source: *"open" | string, copy: source}', [
      {}, {source: 'closed'}, {source: 'open', copy: 'open'}, {source: 'closed', copy: 'open'},
    ]],
    ['{source!: number, copy: source}', [{source: 0.5}, {source: 0.5, copy: 0.5}, {source: 0.5, copy: 1}]],
    ['{source!: string, nested!: {value!: source}}', [
      {source: '北', nested: {value: '北'}}, {source: '北', nested: {value: '北海'}},
    ]],
    ['{settings!: {"port-number"!: int}, copy: settings["port-number"]}', [
      {settings: {'port-number': 41}}, {settings: {'port-number': 41}, copy: 41},
      {settings: {'port-number': 41}, copy: 42},
    ]],
    ['{options!: {[string]: int}, copy?: options["id"]}', [
      {options: {}}, {options: {}, copy: 3}, {options: {id: 3}}, {options: {id: 3}, copy: 3},
      {options: {id: 3}, copy: 4},
    ]],
    ['{options!: {[K=string]: K}, copy?: options["key"]}', [
      {options: {}}, {options: {}, copy: 'key'}, {options: {key: 'key'}, copy: 'key'},
    ]],
    ['{options!: {[string]: {value!: int}}, copy?: options.item.value}', [
      {options: {item: {value: 3}}, copy: 3}, {options: {item: {value: 3}}, copy: 4},
      {options: {}, copy: 4},
    ]],
    ['{source!: string, [=~"^item"]: {name: source}}', [
      {source: 'ok', itemOne: {}, itemTwo: {}},
      {source: 'ok', itemOne: {name: 'ok'}, itemTwo: {name: 'ok'}},
      {source: 'ok', itemOne: {name: 'ok'}, itemTwo: {name: 'bad'}},
    ]],
  ];
  for (const [shape, inputs] of cases) {
    const source = '#D: ' + shape;
    const program = load(source);
    const validator = program.compile('#D');
    for (const input of inputs) {
      const unified = source + '\nout: #D & ' + JSON.stringify(input);
      const official = reference(unified, ['export', '-e', 'out', '-']);
      const completed = program.complete('#D', input);
      assert.equal(completed.ok, official.status === 0, unified + '\n' + official.stderr);
      const validation = validator.validate(input);
      assert.equal(validator.check(input), validation.ok, unified);
      if (!completed.ok) {
        assert.equal(validation.ok, false, unified);
        continue;
      }

      const expected = JSON.parse(official.stdout);
      assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, unified);
      assert.equal(validator.check(completed.value), true, unified);
      if (validation.ok) assert.deepEqual(input, expected, unified);
      else assert.notDeepEqual(input, expected, unified);
    }
  }
});

test('live package-qualified aliases keep their original receiver explicit', () => {
  const source = 'base: {source!: int, copy: base.source}';
  const official = reference(source + '\nout: base & {source: 3, copy: 3}', ['export', '-e', 'out', '-']);
  assert.notEqual(official.status, 0);
  assert.match(official.stderr, /source/);
  assert.throws(() => load(source).compile('base'), error =>
    error.diagnostic?.code === 'unsupported' && /original package receiver/.test(error.message));
});

test('an optional alias of an impossible selector can remain absent', () => {
  for (const [shape, receiver] of [
    ['{items!: [1], copy?: items[1]}', {items: [1]}],
    ['{data!: {}, copy?: data.key}', {data: {}}],
    ['{data!: close({[=~"^x"]: int}), copy?: data.y}', {data: {x: 1}}],
  ]) {
    const source = '#D: ' + shape;
    const program = load(source);
    const validator = program.compile('#D');
    for (const input of [receiver, {...receiver, copy: 1}]) {
      const official = reference(source + '\nout: #D & ' + JSON.stringify(input), ['export', '-e', 'out', '-']);
      assert.equal(validator.check(input), official.status === 0, source + '\n' + official.stderr);
      assert.equal(program.complete('#D', input).ok, official.status === 0, source);
    }
    assert.match(program.types('#D').declaration, /"copy"\?: never/);
  }
});

test('direct and composed live length checks match CUE on lexical paths and field presence', () => {
  const cases = [
    ['{items!: [1,...int], base!: int, total: base + len(items), present: len(items) > 1}', [
      {items:[1], base:1}, {items:[1,2], base:1, total:3, present:true},
      {items:[1,2], base:1, total:2, present:true}, {items:[1,2], base:1, total:3, present:false},
    ]],
    ['{name!: string, peer!: string, same: len(name) == len(peer), extra: -len(name) + 1}', [
      {name:'🙂', peer:'éé'}, {name:'🙂', peer:'éé', same:true, extra:-3},
      {name:'🙂', peer:'é', same:true, extra:-3}, {name:'é', peer:'ab', same:true, extra:-1},
    ]],
    ['{groups!: [...[...int]], count?: len(groups[1]) * 2}', [
      {groups:[[1]]}, {groups:[[1]], count:0}, {groups:[[1],[3,4]], count:4},
    ]],
    ['{options!: {[string]: string}, ready?: true || (len(options.name) > 0)}', [
      {options:{}}, {options:{}, ready:true}, {options:{name:''}, ready:true}, {options:{name:'é'}, ready:false},
    ]],
    ['{items?: [1], present?: len(items) == 1}', [
      {}, {present:true}, {items:[1]}, {items:[1], present:true}, {items:[1], present:false},
    ]],
    ['{base!: int, data!: [...{text!: string, score: base + len(text)}]}', [
      {base:3, data:[{text:'é'}]}, {base:3, data:[{text:'é', score:5}, {text:'', score:3}]},
      {base:3, data:[{text:'é', score:4}]},
    ]],
    ['{v!: [...int] | string | int, count?: len(v) + 1, ok?: true || len(v) > 0}', [
      {v:3}, {v:3, count:1}, {v:3, ok:true}, {v:[1,2], count:3, ok:true}, {v:'é', count:3, ok:true},
    ]],
    ['{v!: 1, ok?: true || len(v) > 0}', [{v:1}, {v:1, ok:true}]],
    ['{data: *{kind!: "one", x: 1} | {kind!: "two", x!: int, y!: int}, count: len(data) + 1}', [
      {data:{kind:'one', x:1}, count:3}, {data:{kind:'two', x:1, y:2}, count:4},
      {data:{kind:'two', x:1, y:2}, count:3},
    ]],
    ['{policy!: {items!: [...int]}, count: len(policy.items)}', [
      {policy: {items: []}}, {policy: {items: [1,2]}, count: 2}, {policy: {items: [1,2]}, count: 1},
    ]],
    ['{data!: {n!: int, count: len(data)}}', [
      {data: {n:1}}, {data: {n:1,count:2}}, {data: {n:1,count:1}},
    ]],
    ['{items?: [...int], count?: len(items)}', [
      {}, {count: 0}, {items: []}, {items: [], count: 0}, {items: [1,2], count: 2},
    ]],
    ['{items?: [1], count?: len(items)}', [
      {}, {count: 1}, {items: [1], count: 1}, {items: [1], count: 2},
    ]],
    ['{items!: [...int], count!: len(items) & >=1}', [
      {items: [1]}, {items: [1], count: 1}, {items: [], count: 0}, {items: [1,2], count: 2},
    ]],
    ['{options!: {[string]: string}, size?: len(options.name)}', [
      {options: {}}, {options: {}, size: 0}, {options: {name: 'é🙂'}, size: 6},
      {options: {name: 'é🙂'}, size: 3},
    ]],
    ['{groups!: [...[...int]], count?: len(groups[1])}', [
      {groups: [[1]], count: 1}, {groups: [[1]]}, {groups: [[1],[1,2]], count: 2},
    ]],
    ['{items!: [1], count?: len(items[1])}', [{items:[1]}, {items:[1], count:1}]],
    ['{items!: [...{text!: string, size: len(text)}]}', [
      {items: [{text:'é',size:2},{text:'🙂',size:4},{text:'',size:0}]},
      {items: [{text:'é',size:4},{text:'🙂',size:2}]},
    ]],
    ['{data!: {[string]: int}, size: len(data)}', [
      {data: {}}, {data: {own:1}, size:1},
      JSON.parse('{"data":{"__proto__":1,"constructor":2},"size":2}'),
    ]],
    ['{data!: {#Hidden: 1, "#Visible": 2, item!: int}, count: len(data)}', [
      {data: {item: 3}}, {data: {'#Visible':2,item:3}, count:2}, {data: {'#Visible':2,item:3}, count:3},
    ]],
    ['{v!: [...int] | string, count: len(v)}', [
      {v: [1,2]}, {v: [1,2], count: 2}, {v: '🌲', count: 4}, {v: '🌲', count: 1},
    ]],
  ];
  for (const [shape, inputs] of cases) {
    const source = '#D: ' + shape;
    const program = load(source);
    const validator = program.compile('#D');
    for (const input of inputs) {
      const unified = source + '\nout: #D & ' + JSON.stringify(input);
      const official = reference(unified, ['export', '-e', 'out', '-']);
      const completed = program.complete('#D', input);
      assert.equal(completed.ok, official.status === 0, unified + '\n' + official.stderr);
      const authored = load(unified).evaluate('out');
      assert.equal(authored.ok, completed.ok, unified);
      const checked = validator.validate(input);
      assert.equal(validator.check(input), checked.ok, unified);
      if (completed.ok) {
        const expected = JSON.parse(official.stdout);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, unified);
        assert.deepEqual(JSON.parse(JSON.stringify(authored.value)), expected, unified);
        assert.equal(validator.check(completed.value), true, unified);
        if (checked.ok) assert.deepEqual(input, expected, unified);
        else assert.notDeepEqual(input, expected, unified);
      } else {
        assert.equal(checked.ok, false, unified);
      }
    }
  }
});

test('generated length fields cannot discard an enclosing source with the same name', () => {
  const source = '#D: {a!: [...int], nested!: {b: len(a), if true {a: [...int], b: len(a)}}}';
  const input = {a:[1], nested:{a:[1,2], b:1}};
  const official = reference(source + '\nout: #D & ' + JSON.stringify(input), ['export','-e','out','-']);
  assert.notEqual(official.status, 0);
  assert.match(official.stderr, /conflicting values/);

  const program = load(source);
  const completed = program.complete('#D', input);
  assert.equal(completed.ok, false);
  assert.equal(completed.error.code, 'unsupported');
  assert.throws(() => program.compile('#D'), error => error.diagnostic?.code === 'unsupported');
});

test('live lengths reject unresolved struct source alternatives and accept tagged sources', () => {
  const input = {data:{}, count:0};
  for (const type of ['*{x:1} | {[string]:int}', '{x:1} | {}', '*{x:1} | _', '*{x!:1} | {}']) {
    const source = '#D: {data: ' + type + ', count: len(data)}';
    const oracle = reference(source + '\nout: #D & ' + JSON.stringify(input), ['export','-e','out','-']);
    assert.notEqual(oracle.status, 0, source);
    assert.throws(() => load(source).compile('#D'), error =>
      error.diagnostic?.code === 'unsupported' && /unambiguous struct source/.test(error.message), source);
  }

  for (const expression of ['len(data) + 1', 'len(data) == 0']) {
    const source = '#D: {data: *{x:1} | {}, count: ' + expression + '}';
    const input = {data:{}, count:expression.endsWith('1') ? 1 : true};
    const oracle = reference(source + '\nout: #D & ' + JSON.stringify(input), ['export','-e','out','-']);
    assert.notEqual(oracle.status, 0, source);
    assert.throws(() => load(source).compile('#D'), error =>
      error.diagnostic?.code === 'unsupported' && /unambiguous struct source/.test(error.message), source);
  }

  const source = '#D: {data!: *{kind!: "one", x: 1} | {kind!: "two", x!: int, y!: int}, count: len(data)}';
  const validator = load(source).compile('#D');
  for (const data of [
    {data:{kind:'one',x:1},count:2}, {data:{kind:'two',x:1,y:2},count:3}, {data:{kind:'two',x:1,y:2},count:2},
  ]) {
    const oracle = reference(source + '\nout: #D & ' + JSON.stringify(data), ['export','-e','out','-']);
    assert.equal(validator.check(data), oracle.status === 0, oracle.stderr);
  }
});

test('deferred scalar comparisons agree with CUE after authored and external unification', () => {
  const cases = [
    ['{score!: int, minimum!: int, eligible: score >= minimum}', [
      {score: 7, minimum: 5}, {score: 7, minimum: 5, eligible: true},
      {score: 3, minimum: 5, eligible: false}, {score: 3, minimum: 5, eligible: true},
    ]],
    ['{min!: int, entries!: [...{score!: number, eligible!: (score >= min) & bool}]}', [
      {min: 5, entries: [{score: 5.25, eligible: true}, {score: 4.25, eligible: false}]},
      {min: 5, entries: [{score: 5.25, eligible: false}, {score: 4.25, eligible: true}]},
      {min: 5, entries: [{score: 5.25}]},
    ]],
    ['{policy!: {asOf!: string}, event!: {date!: string, valid: date <= policy.asOf}}', [
      {policy: {asOf: '2025-12-31'}, event: {date: '2025-12-30'}},
      {policy: {asOf: '2025-12-31'}, event: {date: '2025-12-30', valid: true}},
      {policy: {asOf: '\uE000'}, event: {date: '😀', valid: false}},
      {policy: {asOf: '\uE000'}, event: {date: '😀', valid: true}},
    ]],
    ['{state!: bool | null | string | int, ready?: state == true, absent?: state == null}', [
      {state: false}, {state: false, ready: false}, {state: true, ready: true},
      {state: 1, ready: false}, {state: 1, ready: true}, {state: null, absent: true},
      {state: 'true', ready: false, absent: false},
    ]],
    ['{source?: {item?: "rill"}, match?: source.item == "rill"}', [
      {}, {source: {}}, {source: {}, match: true}, {match: true},
      {source: {item: 'rill'}, match: true}, {source: {item: 'rill'}, match: false},
    ]],
    ['{source!: {[string]: int}, match?: source["value"] != 0}', [
      {source: {}}, {source: {}, match: false}, {source: {value: 0}, match: false},
      {source: {value: 2}, match: true}, {source: {value: 2}, match: false},
    ]],
    ['{values!: [...int], match?: values[1] == 2}', [
      {values: [1]}, {values: [1], match: false}, {values: [1,2], match: true},
    ]],
    ['{name!: string, internal: name =~ "^int-(api|job)$", external: name !~ "^int-(api|job)$"}', [
      {name: 'int-api'}, {name: 'int-job', internal: true, external: false},
      {name: 'web', internal: false, external: true}, {name: 'int-api', internal: false, external: true},
    ]],
    ['{score: *5 | int, min: 4, first: score > min, second: first != false}', [
      {}, {score: 3}, {score: 3, min: 4, first: false, second: false},
      {score: 3, min: 4, first: false, second: true},
    ]],
    ['{score!: int, flag: score > 4 == true}', [
      {score: 5}, {score: 5, flag: true}, {score: 1, flag: false},
    ]],
  ];

  for (const [shape, inputs] of cases) {
    const source = '#D: ' + shape;
    const program = load(source);
    const validator = program.compile('#D');
    for (const input of inputs) {
      const unified = source + '\nout: #D & ' + JSON.stringify(input);
      const official = reference(unified, ['export', '-e', 'out', '-']);
      const completed = program.complete('#D', input);
      const authored = load(unified).evaluate('out');
      assert.equal(completed.ok, official.status === 0, unified + '\n' + official.stderr);
      assert.equal(authored.ok, completed.ok, unified);
      const checked = validator.validate(input);
      assert.equal(validator.check(input), checked.ok, unified);
      if (!completed.ok) {
        assert.equal(checked.ok, false, unified);
        continue;
      }

      const expected = JSON.parse(official.stdout);
      assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, unified);
      assert.deepEqual(JSON.parse(JSON.stringify(authored.value)), expected, unified);
      assert.equal(validator.check(completed.value), true, unified);
      if (checked.ok) assert.deepEqual(input, expected, unified);
      else assert.notDeepEqual(input, expected, unified);
    }
  }
});

test('deferred comparison preserves numeric kind rules', () => {
  const data = {n: 1};
  const source = '#D: {n!: int, same: n == 1.0}';
  const oracle = reference(source + '\nout: #D & {n:1}', ['export', '-e', 'out', '-']);
  assert.equal(oracle.status, 0, oracle.stderr);
  assert.equal(load(source).complete('#D', data).value.same, JSON.parse(oracle.stdout).same);
  assert.equal(load(source).compile('#D').check({n: 1, same: true}), true);

});

test('deferred logical predicates compose scalar fields and comparisons like official CUE', () => {
  const cases = [
    ['{enabled!: bool, paused!: bool, allowed: enabled && !paused}', [
      {enabled:true,paused:false}, {enabled:true,paused:false,allowed:true},
      {enabled:true,paused:true,allowed:true}, {enabled:false,paused:false,allowed:false},
    ]],
    ['{score!: int, min!: int, name!: string, allowed: (score >= min) && (name =~ "^int-")}', [
      {score:5,min:4,name:'int-api'}, {score:5,min:4,name:'int-api',allowed:true},
      {score:5,min:4,name:'public',allowed:false}, {score:1,min:4,name:'int-api',allowed:true},
    ]],
    ['{enabled: *true | bool, rows!: [...{score!: int, allowed!: enabled && (score >= 3)}]}', [
      {enabled:true,rows:[{score:3,allowed:true},{score:2,allowed:false}]},
      {enabled:false,rows:[{score:3,allowed:false},{score:2,allowed:false}]},
      {enabled:true,rows:[{score:3,allowed:false},{score:2,allowed:true}]},
      {rows:[{score:3}]},
    ]],
    ['{left!: bool, right!: bool, tail!: bool, decision: !left || right && tail}', [
      {left:false,right:false,tail:false}, {left:true,right:true,tail:true,decision:true},
      {left:true,right:true,tail:false,decision:true},
    ]],
    ['{source?: bool, decision?: true || source}', [
      {}, {decision:true}, {source:false,decision:true}, {source:false,decision:false},
    ]],
    ['{source!: string, decision: true || source}', [
      {source:'unused'}, {source:'unused',decision:true}, {source:'unused',decision:false},
    ]],
    ['{source!: string, decision: false || source}', [{source:'invalid',decision:false}]],
    ['{source!: bool, decision: source || [1]}', [
      {source:true}, {source:true,decision:true}, {source:false,decision:true},
    ]],
    ['{source!: bool, decision: source || _|_}', [{source:true,decision:true}]],
    ['{source!: bool, decision: source && (true || "unused")}', [
      {source:true}, {source:false,decision:false}, {source:false,decision:true},
    ]],
    ['{policy!: {enabled!: bool}, data!: {[string]: bool}, decision?: policy.enabled && !data.paused}', [
      {policy:{enabled:true},data:{paused:false},decision:true},
      {policy:{enabled:false},data:{paused:false},decision:false},
      {policy:{enabled:false},data:{},decision:false}, {policy:{enabled:false},data:{}},
    ]],
  ];

  for (const [shape, inputs] of cases) {
    const source = '#D: ' + shape;
    const program = load(source);
    const validator = program.compile('#D');
    for (const input of inputs) {
      const unified = source + '\nout: #D & ' + JSON.stringify(input);
      const official = reference(unified, ['export', '-e', 'out', '-']);
      const completed = program.complete('#D', input);
      assert.equal(completed.ok, official.status === 0, unified + '\n' + official.stderr);
      const authored = load(unified).evaluate('out');
      assert.equal(authored.ok, completed.ok, unified);
      const checked = validator.validate(input);
      assert.equal(validator.check(input), checked.ok, unified);
      if (!completed.ok) {
        assert.equal(checked.ok, false, unified);
        continue;
      }

      const expected = JSON.parse(official.stdout);
      assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, unified);
      assert.deepEqual(JSON.parse(JSON.stringify(authored.value)), expected, unified);
      assert.equal(validator.check(completed.value), true, unified);
      if (checked.ok) assert.deepEqual(input, expected, unified);
      else assert.notDeepEqual(input, expected, unified);
    }
  }
});

test('deferred comparison arithmetic agrees with official CUE across completion and validation', () => {
  const cases = [
    ['{price!: number, quantity!: int, budget!: number, valid: price * quantity <= budget}', [
      {price:1.25,quantity:4,budget:5}, {price:1.25,quantity:4,budget:5,valid:true},
      {price:1.25,quantity:5,budget:5,valid:false}, {price:1.25,quantity:5,budget:5,valid:true},
    ]],
    ['{left!: number, right!: number, valid: left + 0.1 == right / 10}', [
      {left:0.2,right:3}, {left:0.2,right:3,valid:true}, {left:0.2,right:3,valid:false},
      {left:0.2,right:4,valid:false},
    ]],
    ['{enabled!: bool, limits!: {min!: int}, rows!: [...{values!: [...int], shift!: int, valid: enabled && len(values) - shift >= limits.min}]}', [
      {enabled:true,limits:{min:1},rows:[{values:[1,2],shift:1},{values:[1],shift:1}]},
      {enabled:true,limits:{min:1},rows:[{values:[1,2],shift:1,valid:true},{values:[1],shift:1,valid:false}]},
      {enabled:false,limits:{min:1},rows:[{values:[1,2],shift:1,valid:false}]},
      {enabled:true,limits:{min:1},rows:[{values:[1,2],shift:1,valid:false}]},
    ]],
    ['{base?: 1, valid?: true || (-base < 0)}', [
      {}, {valid:true}, {base:1}, {base:1,valid:true}, {base:1,valid:false},
    ]],
    ['{n!: int, valid: mod(n, 3) == 2}', [
      {n:-1}, {n:-1,valid:true}, {n:-1,valid:false}, {n:3,valid:false},
    ]],
    ['{prefix!: string, suffix!: string, valid: prefix + suffix =~ "^é[0-9]+$"}', [
      {prefix:'é',suffix:'12'}, {prefix:'é',suffix:'12',valid:true},
      {prefix:'e',suffix:'12',valid:false}, {prefix:'é',suffix:'-2',valid:true},
    ]],
    ['{n!: int, d!: int, valid?: true || n / d > 1}', [
      {n:0,d:0}, {n:0,d:0,valid:true}, {n:1,d:2,valid:true},
    ]],
    ['{mode: *"full" | "compact", offset: *1 | 2, max!: int, valid: offset + 1 <= max && mode == "full"}', [
      {max:2}, {mode:'full',offset:1,max:2,valid:true},
      {mode:'compact',offset:2,max:2,valid:false}, {mode:'full',offset:2,max:2,valid:true},
    ]],
  ];
  for (const [shape, inputs] of cases) {
    const source = '#D: ' + shape;
    const program = load(source);
    const validator = program.compile('#D');
    for (const input of inputs) {
      const unified = source + '\nout: #D & ' + JSON.stringify(input);
      const official = reference(unified, ['export', '-e', 'out', '-']);
      const completed = program.complete('#D', input);
      const authored = load(unified).evaluate('out');
      const checked = validator.validate(input);
      assert.equal(completed.ok, official.status === 0, unified + '\n' + official.stderr);
      assert.equal(authored.ok, completed.ok, unified);
      assert.equal(validator.check(input), checked.ok, unified);
      if (!completed.ok) {
        assert.equal(checked.ok, false, unified);
        continue;
      }

      const expected = JSON.parse(official.stdout);
      assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, unified);
      assert.deepEqual(JSON.parse(JSON.stringify(authored.value)), expected, unified);
      assert.equal(validator.check(completed.value), true, unified);
      if (checked.ok) assert.deepEqual(input, expected, unified);
      else assert.notDeepEqual(input, expected, unified);
    }
  }
});

test('string repetition in arithmetic comparisons fails explicitly', () => {
  for (const expression of ['text * 0', '0 * text']) {
    const source = '#D: {text!: string, valid: ' + expression + ' == ""}';
    const official = reference(source + '\nout: #D & {text: "foo"}', ['export', '-e', 'out', '-']);
    assert.equal(official.status, 0, official.stderr);
    assert.equal(JSON.parse(official.stdout).valid, true);

    const program = load(source);
    assert.throws(() => program.compile('#D'), error => error.diagnostic?.code === 'unsupported' &&
      /string repetition/.test(error.message));
    assert.equal(program.complete('#D', {text:'foo'}).error.code, 'unsupported');
  }
});

test('invalid repetition counts still eliminate disjunction branches', () => {
  for (const expression of ['"a" * 1.0', '(-1) * "a"']) {
    const source = 'x: (' + expression + ') | "fallback"';
    const official = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(official.status, 0, official.stderr);
    const value = load(source).evaluate('x');
    assert.equal(value.ok, true);
    assert.equal(value.value, JSON.parse(official.stdout));
  }
});

test('deferred interpolation agrees with CUE on lexical sources, completion, and validation', () => {
  const cases = [
    [String.raw`{host!: string, port!: int, url: "http://\(host):\(port)"}`, [
      {host:'localhost',port:8080}, {host:'localhost',port:8080,url:'http://localhost:8080'},
      {host:'localhost',port:8080,url:'http://localhost:80'},
    ]],
    [String.raw`{count!: number, enabled!: bool, label: "\(count):\(enabled)"}`, [
      {count:1.25,enabled:true}, {count:-1e-7,enabled:false,label:'-1E-7:false'},
      {count:-1e-7,enabled:false,label:'-1e-7:false'}, {count:0,enabled:false,label:'0:false'},
    ]],
    [String.raw`{value: *"auto" | string, label: "mode=\(value)"}`, [
      {}, {value:'test'}, {value:'auto',label:'mode=auto'}, {value:'test',label:'mode=auto'},
    ]],
    [String.raw`{value?: "fixed", display?: #"value=\#(value)"#}`, [
      {}, {display:'value=fixed'}, {value:'fixed'}, {value:'fixed',display:'value=fixed'},
      {value:'fixed',display:'value=other'},
    ]],
    [String.raw`{settings!: {[string]: string}, value?: "\(settings.name)"}`, [
      {settings:{}}, {settings:{},value:''}, {settings:{name:'é'},value:'é'}, {settings:{name:'é'},value:'e'},
    ]],
    [String.raw`{prefix!: string, rows!: [...{name!: string, key!: "\(prefix)-\(len(name))-\(name)"}]}`, [
      {prefix:'id',rows:[{name:'é',key:'id-2-é'},{name:'🙂',key:'id-4-🙂'}]},
      {prefix:'id',rows:[{name:'é',key:'id-1-é'}]}, {prefix:'id',rows:[{name:'é'}]},
    ]],
    [String.raw`{items: [1], suffix!: string, key: "\(len(items))-\(suffix)"}`, [
      {suffix:'x'}, {items:[1],suffix:'x',key:'1-x'}, {items:[1],suffix:'x',key:'2-x'},
    ]],
    [String.raw`{items!: [...string], second?: "\(items[1])"}`, [
      {items:[]}, {items:['first'],second:''}, {items:['first','second'],second:'second'},
    ]],
    [String.raw`{item!: string | int | bool | null, text?: "\(item)"}`, [
      {item:null}, {item:null,text:'null'}, {item:true,text:'true'}, {item:123,text:'123'},
      {item:'abcd',text:'abcd'}, {item:'abcd',text:'123'},
    ]],
    [String.raw`{value!: string, text: """
      upper:
      \(value)
      lower
      """}`, [
      {value:'α'}, {value:'β',text:'upper:\nβ\nlower'}, {value:'β',text:'upper:β\nlower'},
    ]],
    [String.raw`{settings!: {name!: string}, name: settings.name, text: "name=\(name)"}`, [
      {settings:{name:'abc'}}, {settings:{name:'abc'},name:'abc',text:'name=abc'},
      {settings:{name:'abc'},name:'xyz',text:'name=xyz'},
    ]],
  ];
  for (const [shape, inputs] of cases) {
    const source = '#D: ' + shape;
    const program = load(source);
    const validator = program.compile('#D');
    for (const input of inputs) {
      const unified = source + '\nout: #D & ' + JSON.stringify(input);
      const official = reference(unified, ['export', '-e', 'out', '-']);
      const completed = program.complete('#D', input);
      const authored = load(unified).evaluate('out');
      const validated = validator.validate(input);
      assert.equal(completed.ok, official.status === 0, unified + '\n' + official.stderr);
      assert.equal(authored.ok, completed.ok, unified);
      assert.equal(validator.check(input), validated.ok, unified);
      if (!completed.ok) {
        assert.equal(validated.ok, false, unified);
        continue;
      }

      const expected = JSON.parse(official.stdout);
      assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, unified);
      assert.deepEqual(JSON.parse(JSON.stringify(authored.value)), expected, unified);
      assert.equal(validator.check(completed.value), true, unified);
      if (validated.ok) assert.deepEqual(input, expected, unified);
      else assert.notDeepEqual(input, expected, unified);
    }
  }
});

test('live interpolation fails explicitly when authored decimal spelling can change', () => {
  const source = String.raw`#D: {price: *1.20 | number, text: "\(price)"}`;
  const expected = reference(source + '\nout: #D', ['export', '-e', 'out', '-']);
  assert.equal(expected.status, 0, expected.stderr);
  const program = load(source);
  assert.equal(program.complete('#D', {}).value.text, JSON.parse(expected.stdout).text);

  const supplied = {price: 1.2};
  const withData = reference(source + '\nout: #D & ' + JSON.stringify(supplied), ['export', '-e', 'out', '-']);
  assert.equal(withData.status, 0, withData.stderr);
  assert.equal(program.complete('#D', supplied).value.text, JSON.parse(withData.stdout).text);
  assert.throws(() => program.compile('#D'), error =>
    error.diagnostic?.code === 'unsupported' && /numeric spelling/.test(error.message));
});

test('a fixed lexical decimal is interpolated after external unification', () => {
  const source = String.raw`#D: {price: 1.20, text: "\(price)"}`;
  const program = load(source);
  assert.throws(() => program.compile('#D'), error =>
    error.diagnostic?.code === 'unsupported' && /numeric spelling/.test(error.message));

  for (const data of [{}, {price:1.2}, {price:1.2,text:'1.20'}, {price:1.2,text:'1.2'}]) {
    const expected = reference(source + '\nout: #D & ' + JSON.stringify(data), ['export', '-e', 'out', '-']);
    const actual = program.complete('#D', data);
    assert.equal(actual.ok, expected.status === 0, expected.stderr);
    if (actual.ok) assert.equal(actual.value.text, JSON.parse(expected.stdout).text);
  }
});

test('static consumers preserve authored interpolation and reject later respelling explicitly', () => {
  const source = String.raw`#D: {rate: 1.20, text: "\(rate)", copy: [text], (text): "key"}`;
  const official = reference(source + '\nout: #D', ['export', '-e', 'out', '-']);
  assert.equal(official.status, 0, official.stderr);
  const program = load(source);
  const actual = program.complete('#D', {});
  assert.equal(actual.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(actual.value)), JSON.parse(official.stdout));

  const changed = reference(source + '\nout: #D & {rate: 1.2}', ['export', '-e', 'out', '-']);
  assert.equal(changed.status, 0, changed.stderr);
  assert.notDeepEqual(JSON.parse(changed.stdout), JSON.parse(official.stdout));
  assert.equal(program.complete('#D', {rate:1.2}).error.code, 'unsupported');
});

test('eager consumers can read conjoined authored interpolations', () => {
  for (const fields of [String.raw`text: "\(rate)", text: "\(rate)"`, String.raw`text: "\(rate)" & "\(rate)"`]) {
    const source = 'out: {rate:1.20, ' + fields + ', copy:[text]}';
    const expected = reference(source, ['export', '-e', 'out', '-']);
    assert.equal(expected.status, 0, expected.stderr);
    const actual = load(source).evaluate('out');
    assert.equal(actual.ok, true);
    assert.deepEqual(JSON.parse(JSON.stringify(actual.value)), JSON.parse(expected.stdout));
  }
});

test('static interpolation reuses operand resolution within the existing work budget', () => {
  for (const [part, count] of [[String.raw`\(a)`, 25000], [String.raw`\(1)`, 40000]]) {
    const source = 'x:{a:1,text:"' + part.repeat(count) + '"}';
    const result = load(source).evaluate('x');
    assert.equal(result.ok, true);
    assert.equal(result.value.text.length, count);
  }
});

test('live templates do not freeze a decimal spelling before authored unification', () => {
  const schema = String.raw`#D: {n: 1.2, suffix!: string, display: "\(n)-\(suffix)"}`;
  const source = schema + '\nout: #D & {n: 1.20, suffix: "x", display: "1.2-x"}';
  const expected = reference(source, ['export', '-e', 'out', '-']);
  assert.notEqual(expected.status, 0);
  assert.equal(load(source).evaluate('out').ok, false);
});

test('live interpolation explicitly rejects numeric spelling lost through eager derived fields', () => {
  for (const [fields, source, imports, operand = 'result'] of [
    ['n: 1.20, result: n', 'n: 1.2', ''],
    ['box: {n: 1.20}, result: box.n', 'box: {n: 1.2}', ''],
    ['n: 1.20, result: n * 1.0', 'n: 1.2', ''],
    ['n: 1.20, result: *n | number', 'n: 1.2', ''],
    ['n: 1.20, result: list.Sum([n])', 'n: 1.2', 'import "list"\n'],
    ['n: 1.20, result: [n]', 'n: 1.2', '', 'result[0]'],
    ['n: 1.20, result: [for i in [n] {i}]', 'n: 1.2', '', 'result[0]'],
  ]) {
    const template = String.raw`"\(${operand})-\(suffix)"`;
    const schema = imports + '#D: {' + fields + ', suffix!: string, text: ' + template + '}';
    const authored = schema + '\nout: #D & {' + source + ', suffix: "x"}';
    const expected = reference(authored, ['export', '-e', 'out', '-']);
    assert.equal(expected.status, 0, expected.stderr);
    let diagnostic;
    try {
      const result = load(authored).evaluate('out');
      assert.equal(result.ok, false, authored);
      diagnostic = result.error;
    } catch (error) {
      diagnostic = error.diagnostic;
    }
    assert.equal(diagnostic?.code, 'unsupported', authored);
    assert.match(diagnostic.message, /numeric spelling/, authored);
  }
});

test('indexed bounds match CUE for numeric and string thresholds, defaults, and lexical scope', () => {
  const cases = [
    ['{tier!:string, limits!:{[string]:int}, amount:>=limits[tier]}', [
      {tier:'small',limits:{small:5},amount:7}, {tier:'small',limits:{small:5},amount:4},
      {tier:'missing',limits:{small:5},amount:7},
    ]],
    ['{tier!:string, edges!:{[string]:[int,int]}, i!:int, amount:>=edges[tier][i] & <edges[tier][i+1]}', [
      {tier:'small',edges:{small:[4,10]},i:0,amount:4}, {tier:'small',edges:{small:[4,10]},i:0,amount:10},
      {tier:'small',edges:{small:[4,10]},i:1,amount:11},
    ]],
    ['{tier!:string, floors!:{[string]:string}, name!:>=floors[tier] & <"zzz"}', [
      {tier:'small',floors:{small:'café'},name:'caff'}, {tier:'small',floors:{small:'café'},name:'cafe'},
    ]],
    ['{tier:*"small"|string, limits!:{[string]:int}, amount:(*5|7) & >=limits[tier]}', [
      {limits:{small:4}}, {limits:{small:6}}, {tier:'large',limits:{large:7}},
      {limits:{small:8},amount:7},
    ]],
    ['{i!:int,items!:[...{points!:[...int], value!:>points[i]}]}', [
      {i:0,items:[{points:[2],value:3},{points:[4],value:5}]},
      {i:0,items:[{points:[2],value:3},{points:[4],value:4}]},
    ]],
    ['{key:"a",tab:{a:1},out:>tab[key]}', [
      {out:2}, {out:1},
    ]],
    ['*{tag:"a",key:string,limits:{a:2},out:>=limits[key],out:3} | {tag:"b",out:4}', [
      {}, {tag:'a',key:'a'}, {tag:'a',key:'missing',out:3},
    ]],
    ['*{tag:"a",key:"missing",limits:{a:2},out:>=limits[key],out:3} | {tag:"b",out:4}', [
      {}, {tag:'a',key:'missing',out:3},
    ]],
    ['{key?:string, limits!:{[string]:int}, amount?:>=limits[key]}', [
      {limits:{a:2}}, {limits:{a:2},amount:2}, {key:'a',limits:{a:2},amount:2},
    ]],
  ];
  for (const [shape, inputs] of cases) {
    const schema = '#D:' + shape;
    const model = load(schema);
    const validator = model.compile('#D');
    for (const input of inputs) {
      const source = schema + '\nx:#D & ' + JSON.stringify(input);
      const official = reference(source, ['export','-e','x','-']);
      const completed = model.complete('#D', input);
      const valid = official.status === 0;
      assert.equal(completed.ok, valid, source + '\n' + official.stderr);
      if (completed.ok) {
        const expected = JSON.parse(official.stdout);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, source);
        assert.deepEqual(JSON.parse(load(source).exportJson('x')), expected, source);
        assert.equal(validator.check(expected), true, source);
        assert.equal(validator.validate(expected).ok, true, source);
      } else {
        assert.equal(validator.check(input), false, source);
        assert.equal(validator.validate(input).ok, false, source);
      }
    }
  }

  const model = load([{file:'limits.cue',text:'#D:{tier!:string, limits!:{[string]:int}, amount!:>=limits[tier]}'}]);
  const validator = model.compile('#D');
  const error = validator.validate({tier:'missing',limits:{small:5},amount:7}).error;
  assert.equal(error.code, 'required');
  assert.deepEqual(error.path, ['amount']);
  assert.equal(error.sources[0].file, 'limits.cue');
  assert.ok(model.types('#D').runtimeOnly.includes('cross-field numeric bounds'));
  assert.throws(() => model.jsonSchema('#D'), error => error.diagnostic?.code === 'unsupported');
});

test('JSON final validation distinguishes incomplete indexed bounds from invalid indexes', () => {
  for (const [shape, inputs] of [
    ['{tier?:string,limits!:{[string]:int},amount:>=limits[tier]}', [
      {limits:{small:5},amount:7}, {tier:'missing',limits:{small:5},amount:7},
      {tier:'small',limits:{small:5},amount:7}, {tier:'small',limits:{small:5},amount:4},
    ]],
    ['{tier!:string,limits:{small:5},amount:>=limits[tier]}', [
      {tier:'missing',limits:{small:5},amount:7}, {tier:'small',limits:{small:5},amount:7},
    ]],
    ['{tier!:string,limits:{small:5,...},amount:>=limits[tier]}', [
      {tier:'missing',limits:{small:5},amount:7},
    ]],
    ['{tier!:string,limits:{[=~"^small"]:int},amount:>=limits[tier]}', [
      {tier:'missing',limits:{small:5},amount:7}, {tier:'small-new',limits:{small:5},amount:7},
    ]],
    ['{i?:int,limits!:[...int],amount:>=limits[i]}', [
      {limits:[5],amount:7}, {i:-1,limits:[5],amount:7},
      {i:1,limits:[5],amount:7}, {i:0,limits:[5],amount:4}, {i:0,limits:[5],amount:7},
    ]],
  ]) {
    const schema = 'import "encoding/json"\n#D:' + shape + '\n#Wrap:{doc!:json.Validate(#D)}';
    const parser = load(schema);
    const validator = parser.compile('#Wrap');
    for (const data of inputs) {
      const input = {doc:JSON.stringify(data)};
      const source = schema + '\nx:#Wrap & ' + JSON.stringify(input);
      const official = reference(source, ['export','-e','x','-']);
      const valid = official.status === 0;
      assert.equal(parser.complete('#Wrap', input).ok, valid, source + '\n' + official.stderr);
      assert.equal(validator.check(input), valid, source);
      assert.equal(validator.validate(input).ok, valid, source);
    }
  }
});

test('live lookups supply operands to arithmetic, predicates, length, and interpolation', () => {
  const cases = [
    ['{sku!:string,prices!:{[string]:int},count!:int,total:prices[sku]*count}', [
      {sku:'x',prices:{x:3},count:2}, {sku:'x',prices:{x:3},count:2,total:5},
      {sku:'missing',prices:{x:3},count:2,total:6},
    ]],
    ['{sku!:string,prices:{single:2,bulk:1},count!:int,total:prices[sku]*count}', [
      {sku:'bulk',count:2}, {sku:'single',count:3},
    ]],
    ['{row!:int,col!:int,grid!:[...[...int]],total:grid[row][col]+1}', [
      {row:1,col:0,grid:[[1],[2,3]]}, {row:1,col:3,grid:[[1],[2]],total:3},
    ]],
    ['{key!:string,flags!:{[string]:bool},threshold!:int,values!:{[string]:int},done:flags[key]&&(values[key]+1>threshold)}', [
      {key:'r',flags:{r:true},threshold:2,values:{r:4}},
      {key:'r',flags:{r:false},threshold:2,values:{r:4}},
      {key:'r',flags:{r:true},threshold:2,values:{r:1},done:true},
    ]],
    ['{key!:string,groups!:{[string]:[...int]},v:len(groups[key])+1}', [
      {key:'g',groups:{g:[1,2]}}, {key:'g',groups:{g:[]}}, {key:'g',groups:{},v:1},
    ]],
    ['{key!:string,groups!:{[string]:[...int]},size:len(groups[key])}', [
      {key:'g',groups:{g:[1,2]}}, {key:'g',groups:{g:[1,2]},size:1},
    ]],
    ['{zone!:string,choices!:{[string]:string},counts!:{[string]:int},doubled:counts[choices[zone]+"-x"]*2}', [
      {zone:'east',choices:{east:'one'},counts:{'one-x':5}},
      {zone:'east',choices:{east:'one'},counts:{'two-x':5},doubled:10},
    ]],
    ['{selection!:string,rates!:{[string]:int},jobs!:[...{units!:int,cost:rates[selection]*units}]}', [
      {selection:'x',rates:{x:2},jobs:[{units:1},{units:3}]},
      {selection:'x',rates:{x:2},jobs:[{units:1},{units:3,cost:2}]},
    ]],
    [String.raw`{sku!:string,names!:{[string]:string},label:"item=\(names[sku])"}`, [
      {sku:'x',names:{x:'desk'}}, {sku:'x',names:{x:'chair'},label:'item=desk'},
    ]],
    [String.raw`{sku!:string,flags!:{[string]:bool},label:"item=\(flags[sku])"}`, [
      {sku:'x',flags:{x:true}}, {sku:'x',flags:{x:false}},
    ]],
  ];
  for (const [shape, inputs] of cases) {
    const schema = '#D:' + shape;
    const model = load(schema);
    const validator = model.compile('#D');
    for (const input of inputs) {
      const source = schema + '\n' + 'x:#D & ' + JSON.stringify(input);
      const official = reference(source, ['export','-e','x','-']);
      const completed = model.complete('#D', input);
      const valid = official.status === 0;
      assert.equal(completed.ok, valid, source + '\n' + official.stderr);
      if (completed.ok) {
        const expected = JSON.parse(official.stdout);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, source);
        assert.deepEqual(JSON.parse(load(source).exportJson('x')), expected, source);
        assert.equal(validator.check(expected), true, source);
        assert.equal(validator.validate(expected).ok, true, source);
      } else {
        assert.equal(validator.check(input), false, source);
        assert.equal(validator.validate(input).ok, false, source);
      }
    }
  }
});

test('lookup operands preserve source diagnostics and declare remaining runtime constraints', () => {
  const expression = '#D:{key!:string,table!:{[string]:int},total:table[key]*2}';
  const model = load([{file:'operands.cue',text:expression}]);
  const validator = model.compile('#D');
  const missing = validator.validate({key:'missing',table:{x:3},total:6}).error;
  assert.equal(missing.code, 'required');
  assert.deepEqual(missing.path, ['total']);
  assert.equal(missing.sources[0].file, 'operands.cue');
  assert.equal(validator.check({key:'x',table:{x:3},total:6}), true);
  assert.ok(model.types('#D').runtimeOnly.includes('computed field equality'));
  assert.throws(() => model.jsonSchema('#D'), error => error.diagnostic?.code === 'unsupported');

  const numeric = load(String.raw`#D:{key!:string,table!:{[string]:number},text:"\(table[key])"}`);
  assert.equal(numeric.complete('#D',{key:'x',table:{x:2}}).value.text, '2');
  assert.throws(() => numeric.compile('#D'), error => error.diagnostic?.code === 'unsupported');
});

test('chained live selectors agree with CUE across lists, maps, and tagged receivers', () => {
  const cases = [
    ['{row!:int,col!:int,grid!:[...[...string]],value:grid[row][col]}', [
      {row:1,col:0,grid:[['a'],['b','c']]},
      {row:1,col:0,grid:[['a'],['b','c']],value:'a'},
      {row:1,col:3,grid:[['a'],['b','c']],value:'b'},
      {row:-1,col:0,grid:[['a']],value:'a'},
      {row:1,col:0,grid:[['a']],value:'a'},
    ]],
    ['{zone!:string,slot!:int,groups!:{[string]:{items!:[...string]}},value:groups[zone].items[slot-1]}', [
      {zone:'east',slot:2,groups:{east:{items:['a','b']}}},
      {zone:'west',slot:2,groups:{east:{items:['a','b']}},value:'b'},
      {zone:'east',slot:2,groups:{east:{items:['a']}},value:'b'},
      JSON.parse('{"zone":"__proto__","slot":1,"groups":{"__proto__":{"items":["own"]}}}'),
    ]],
    ['{row:*0|int,col:*0|int,data!:[...[[...int]]],value:data[row+1][0][col]}', [
      {data:[[[1]],[[2,3]]]}, {row:1,col:1,data:[[[1]],[[2]],[[3,4]]]},
    ]],
    ['{region!:string,key!:string,branches!:{[string]:({tag:"a",data!:{[string]:int}}|{tag:"b",data!:{[string]:string}})},value:branches[region].data[key]}', [
      {region:'east',key:'web',branches:{east:{tag:'a',data:{web:80}},west:{tag:'b',data:{web:'http'}}}},
      {region:'west',key:'web',branches:{east:{tag:'a',data:{web:80}},west:{tag:'b',data:{web:'http'}}}},
      {region:'west',key:'web',branches:{west:{tag:'b',data:{web:'http'}}},value:'wrong'},
    ]],
    ['{offset!:int,rows!:[...{key!:string,data!:[...{[string]:int}],out:data[offset][key]}]}', [
      {offset:1,rows:[{key:'a',data:[{a:1},{a:2}]},{key:'b',data:[{b:3},{b:4}]}]},
      {offset:1,rows:[{key:'a',data:[{a:1},{a:2}],out:1}]},
    ]],
    ['{x!:int,y!:int,grid!:[...[...int]],value:grid[x][y/1]}', [
      {x:0,y:0,grid:[[1]],value:1},
    ]],
  ];
  for (const [shape, inputs] of cases) {
    const schema = '#D:' + shape;
    const model = load(schema);
    const validator = model.compile('#D');
    for (const input of inputs) {
      const source = schema + '\nx:#D & ' + JSON.stringify(input);
      const official = reference(source, ['export','-e','x','-']);
      const completed = model.complete('#D', input);
      const valid = official.status === 0;
      assert.equal(completed.ok, valid, source + '\n' + official.stderr);
      if (completed.ok) {
        const expected = JSON.parse(official.stdout);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, source);
        assert.deepEqual(JSON.parse(load(source).exportJson('x')), expected, source);
        assert.equal(validator.check(expected), true, source);
        assert.equal(validator.validate(expected).ok, true, source);
      } else {
        assert.equal(validator.check(input), false, source);
        assert.equal(validator.validate(input).ok, false, source);
      }
    }
  }
});

test('a chain can transfer a uniform composite contract and report invalid stages', () => {
  const schema = '#D:{row!:int,col!:int,grid!:[...[...{port!:int,note?:string}]],copy:grid[row][col]}';
  const model = load([{file:'grid.cue',text:schema}]);
  const check = model.compile('#D');
  assert.match(model.types('#D').declaration, /"copy": \{ "note"\?: string; "port": number \}/);
  assert.ok(model.types('#D').runtimeOnly.includes('composite field unification'));
  assert.throws(() => model.jsonSchema('#D'), error => error.diagnostic?.code === 'unsupported');
  const grid = [[{port:80,note:'source'}]];
  for (const [input, valid] of [
    [{row:0,col:0,grid,copy:{port:80,note:'source'}}, true],
    [{row:0,col:0,grid,copy:{port:80}}, true],
    [{row:0,col:0,grid,copy:{port:81,note:'source'}}, false],
    [{row:0,col:-1,grid,copy:{port:80}}, false],
    [{row:0,col:1,grid,copy:{port:80}}, false],
    [{row:1,col:0,grid,copy:{port:80}}, false],
  ]) {
    const source = schema + '\nx:#D & ' + JSON.stringify(input);
    const official = reference(source, ['export','-e','x','-']);
    const result = model.complete('#D', input);
    assert.equal(result.ok, official.status === 0, source + '\n' + official.stderr);
    if (result.ok) {
      assert.deepEqual(JSON.parse(JSON.stringify(result.value)), JSON.parse(official.stdout), source);
      assert.equal(check.check(result.value), true, source);
    }

    // Validation checks an already completed copy, including fields present in its source.
    const concrete = result.ok && input.copy.note === undefined ? result.value : input;
    assert.equal(check.check(concrete), valid);
    assert.equal(check.validate(concrete).ok, valid);
  }
  const error = check.validate({row:0,col:-1,grid,copy:{port:80}}).error;
  assert.equal(error.code, 'type');
  assert.deepEqual(error.path, ['copy']);
  assert.equal(error.sources[0].file, 'grid.cue');
  assert.equal(check.check({row:0,col:0,grid,copy:{port:80}}), false);
});

test('computed list indexes and map keys agree with official CUE', () => {
  const cases = [
    ['{offset!:int,items!:[...string],pick:items[offset+1]}', [
      {offset:0,items:['a','b']}, {offset:0,items:['a','b'],pick:'b'},
      {offset:0,items:['a','b'],pick:'a'}, {offset:2,items:['a']},
      {offset:-2,items:['a'],pick:'a'}, {offset:-1,items:['a']},
    ]],
    ['{prefix!:string, tier!:string, routes!:{[string]:{ports!:[...int]}}, port:routes[prefix+tier].ports[0]}', [
      {prefix:'prod-',tier:'web',routes:{'prod-web':{ports:[80,81]}}},
      {prefix:'prod-',tier:'web',routes:{'prod-web':{ports:[]}},port:80},
      {prefix:'prod-',tier:'web',routes:{'prod-api':{ports:[80]}},port:80},
      JSON.parse('{"prefix":"__","tier":"proto__","routes":{"__proto__":{"ports":[80]}}}'),
    ]],
    ['{key!:string, options!:({kind:"a", data:{[string]:{port:int}}}|{kind:"b", data:{[string]:{port:int}}}), selected:options.data[key+"1"]}', [
      {key:'a',options:{kind:'a',data:{a1:{port:80}}}},
      {key:'b',options:{kind:'b',data:{b1:{port:81}}},selected:{port:81}},
      {key:'a',options:{kind:'b',data:{b1:{port:81}}},selected:{port:81}},
    ]],
    ['{seen!:[...int], items!:[...string], pick:items[len(seen)-1]}', [
      {seen:[1,2],items:['a','b']}, {seen:[],items:['a'],pick:'a'},
    ]],
    ['{seen!:[...int], items!:[...string], pick:items[len(seen)]}', [
      {seen:[1],items:['a','b']}, {seen:[1,2],items:['a','b'],pick:'b'},
    ]],
    ['{offset!:int, items!:[...string], pick:items[quo(offset,2)]}', [
      {offset:3,items:['a','b']}, {offset:9,items:['a','b'],pick:'b'},
    ]],
    ['{offset!:int, items!:[...string], pick:items[offset+1.0]}', [
      {offset:0,items:['a','b'],pick:'b'},
    ]],
    ['{offset!:int, items!:[...string], pick:items[offset/1]}', [
      {offset:1,items:['a','b'],pick:'b'},
    ]],
    ['{offset:*0|int,items!:[...string],pick:items[+offset+1]}', [
      {items:['a','b']}, {offset:1,items:['a','b','c']},
    ]],
    ['{start!:{offset!:int}, rows!:[...{delta!:int, items!:[...int], pick:items[start.offset+delta]}]}', [
      {start:{offset:1},rows:[{delta:0,items:[1,2]},{delta:1,items:[3,4,5]}]},
      {start:{offset:1},rows:[{delta:1,items:[1,2],pick:2}]},
    ]],
  ];
  for (const [shape, inputs] of cases) {
    const schema = '#D:' + shape;
    const program = load(schema);
    const compiled = program.compile('#D');
    for (const input of inputs) {
      const source = schema + '\nx:#D & ' + JSON.stringify(input);
      const official = reference(source, ['export','-e','x','-']);
      const result = program.complete('#D', input);
      const valid = official.status === 0;
      assert.equal(result.ok, valid, source + '\n' + official.stderr);
      if (result.ok) {
        const expected = JSON.parse(official.stdout);
        assert.deepEqual(JSON.parse(JSON.stringify(result.value)), expected, source);
        assert.deepEqual(JSON.parse(load(source).exportJson('x')), expected, source);
        assert.equal(compiled.check(expected), true, source);
        assert.equal(compiled.validate(expected).ok, true, source);
      } else {
        assert.equal(compiled.check(input), false, source);
        assert.equal(compiled.validate(input).ok, false, source);
      }
    }
  }

  const bad = load([{file:'indexes.cue',text:'#D:{i!:int,items!:[...string],pick:items[i+1.0] & string}'}]);
  const error = bad.compile('#D').validate({i:0,items:['a','b'],pick:'b'}).error;
  assert.equal(error.code, 'type');
  assert.deepEqual(error.path, ['pick']);
  assert.equal(error.sources[0].file, 'indexes.cue');
  assert.ok(bad.types('#D').runtimeOnly.includes('field alias equality'));
  assert.throws(() => bad.jsonSchema('#D'), error => error.diagnostic?.code === 'unsupported');
});

test('data-dependent indexes agree with CUE during completion and compiled validation', () => {
  const cases = [
    ['{key!: string, routes!: {[string]: {target!: string}}, target: routes[key].target}', [
      {key:'prod',routes:{prod:{target:'web'}}},
      {key:'prod',routes:{prod:{target:'web'}},target:'web'},
      {key:'prod',routes:{prod:{target:'web'}},target:'worker'},
      {key:'staging',routes:{prod:{target:'web'}},target:'web'},
      {key:'constructor',routes:{},target:'web'},
      JSON.parse('{"key":"__proto__","routes":{"__proto__":{"target":"own"}},"target":"own"}'),
    ]],
    ['{position!: int, available!: [...string], selected?: available[position]}', [
      {position:1,available:['red','blue']}, {position:1,available:['red','blue'],selected:'blue'},
      {position:1,available:['red','blue'],selected:'red'}, {position:-1,available:['red']},
      {position:-1,available:['red'],selected:'red'}, {position:2,available:['red'],selected:'red'},
      {position:1.5,available:['red','blue'],selected:'blue'},
    ]],
    ['{key?: "blue", colors!: {[string]: string}, selected?: colors[key]}', [
      {colors:{blue:'sky'}}, {colors:{blue:'sky'},selected:'sky'}, {key:'blue',colors:{blue:'sky'},selected:'sky'},
    ]],
    ['{key: "blue" | "blue", colors!: {[string]: string}, selected: colors[key]}', [
      {colors:{blue:'sky'}}, {key:'blue',colors:{blue:'sky'},selected:'sky'},
    ]],
    ['{index: *0 | *0, colors!: [...string], selected: colors[index]}', [
      {colors:['sky']}, {index:0,colors:['sky'],selected:'sky'},
    ]],
    ['{key: *"blue" | string, colors!: {[string]: string}, selected: colors[key]}', [
      {colors:{blue:'sky'}}, {key:'green',colors:{green:'forest'}}, {key:'green',colors:{green:'forest'},selected:'forest'},
      {key:'green',colors:{green:'forest'},selected:'sky'},
    ]],
    ['{key: "blue", colors!: {[string]: string}, selected: colors[key]}', [
      {colors:{blue:'sky'}}, {key:'blue',colors:{blue:'sky'},selected:'sky'},
      {key:'blue',colors:{},selected:'sky'}, {key:'blue',colors:{blue:'sky'},selected:'ocean'},
    ]],
    ['{selection!: {index!: int}, entries!: [...{local!: int, values!: [...int], selected: values[selection.index]}]}', [
      {selection:{index:1},entries:[{local:0,values:[1,2]},{local:0,values:[3,4]}]},
      {selection:{index:1},entries:[{local:0,values:[1,2],selected:2},{local:0,values:[3,4],selected:4}]},
      {selection:{index:1},entries:[{local:0,values:[1,2],selected:1}]},
    ]],
    ['{key!: string, config!: {entries!: {[string]: [string, ...string]}}, pick!: config.entries[key][0]}', [
      {key:'é',config:{entries:{é:['éclair','other']}},pick:'éclair'},
      {key:'é',config:{entries:{é:['éclair','other']}},pick:'other'},
      {key:'é',config:{entries:{é:['éclair','other']}}},
    ]],
    ['{key!: string | int | bool, inputs!: {[string]: int}, result?: inputs[key]}', [
      {key:'0',inputs:{'0':7},result:7}, {key:0,inputs:{'0':7},result:7},
      {key:true,inputs:{'true':7},result:7}, {key:0,inputs:{'0':7}},
    ]],
  ];
  for (const [shape, inputs] of cases) {
    const source = '#D: ' + shape;
    const program = load(source);
    const validator = program.compile('#D');
    for (const input of inputs) {
      const unified = source + '\nout: #D & ' + JSON.stringify(input);
      const expected = reference(unified, ['export', '-e', 'out', '-']);
      const completed = program.complete('#D', input);
      const evaluated = load(unified).evaluate('out');
      const validated = validator.validate(input);
      assert.equal(completed.ok, expected.status === 0, unified + '\n' + expected.stderr);
      assert.equal(evaluated.ok, completed.ok, unified);
      assert.equal(validator.check(input), validated.ok, unified);
      if (!completed.ok) {
        assert.equal(validated.ok, false, unified);
        continue;
      }

      const concrete = JSON.parse(expected.stdout);
      assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), concrete, unified);
      assert.deepEqual(JSON.parse(JSON.stringify(evaluated.value)), concrete, unified);
      assert.equal(validator.check(completed.value), true, unified);
      if (validated.ok) assert.deepEqual(input, concrete, unified);
      else assert.notDeepEqual(input, concrete, unified);
    }
  }
});

test('live indexes select tagged maps, lists and suffixes using supplied values', () => {
  const schemas = [
    [
      '#D:{key!:string|int,route!:({kind:true,data!:{[string]:int}}|{kind:false,data!:[...string]}),selected?:route.data[key]}',
      [
        [{key:'x',route:{kind:true,data:{x:7}},selected:7}, true],
        [{key:'x',route:{kind:true,data:{x:7}},selected:8}, false],
        [{key:'missing',route:{kind:true,data:{x:7}},selected:7}, false],
        [{key:'missing',route:{kind:true,data:{x:7}}}, true],
        [{key:1,route:{kind:false,data:['x','y']},selected:'y'}, true],
        [{key:1,route:{kind:false,data:['x','y']},selected:'x'}, false],
        [{key:'1',route:{kind:false,data:['x','y']},selected:'y'}, false],
        [{key:2,route:{kind:false,data:['x','y']},selected:'y'}, false],
      ],
    ],
    [
      '#D:{key!:string,data!:({tag:"east",port!:int}|{tag:"west",path!:string}),selected:data[key]}',
      [
        [{key:'port',data:{tag:'east',port:3}}, false],
        [{key:'port',data:{tag:'east',port:3},selected:3}, true],
        [{key:'path',data:{tag:'west',path:'/run'},selected:'/run'}, true],
        [{key:'tag',data:{tag:'west',path:'/run'},selected:'west'}, true],
        [{key:'port',data:{tag:'west',path:'/run'},selected:3}, false],
      ],
    ],
    [
      '#D:{key!:int,data!:[...({tag:1,details!:{value!:int}}|{tag:2,details!:{value!:string}})],selected:data[key].details.value}',
      [
        [{key:0,data:[{tag:1,details:{value:7}},{tag:2,details:{value:'x'}}],selected:7}, true],
        [{key:1,data:[{tag:1,details:{value:7}},{tag:2,details:{value:'x'}}],selected:'x'}, true],
        [{key:1,data:[{tag:1,details:{value:7}},{tag:2,details:{value:'x'}}],selected:7}, false],
      ],
    ],
    [
      '#D:{key!:"value",route!:({mode:1,value!:int|string}|{mode:2,value!:bool|null}),selected:route[key]}',
      [
        [{key:'value',route:{mode:1,value:'x'},selected:'x'}, true],
        [{key:'value',route:{mode:2,value:null},selected:null}, true],
        [{key:'value',route:{mode:2,value:false},selected:null}, false],
      ],
    ],
  ];
  for (const [schema, samples] of schemas) {
    const program = load(schema);
    const validator = program.compile('#D');
    for (const [input, valid] of samples) {
      const source = schema + '\nout:#D & ' + JSON.stringify(input);
      const official = reference(source, ['export', '-e', 'out', '-']);
      const completed = program.complete('#D', input);
      assert.equal(completed.ok, official.status === 0, source + '\n' + official.stderr);
      assert.equal(validator.check(input), valid, source);
      const checked = validator.validate(input);
      assert.equal(checked.ok, valid, source);
      if (!checked.ok) assert.deepEqual(checked.error.path, ['selected'], source);
      if (completed.ok) {
        const expected = JSON.parse(official.stdout);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, source);
        assert.deepEqual(JSON.parse(load(source).exportJson('out')), expected, source);
        assert.equal(validator.check(expected), true, source);
      } else {
        assert.equal(valid, false, source);
      }
    }
  }
});

test('tagged live indexes transfer a uniform composite contract across variants', () => {
  const schema = '#Target:{port!:int, note?:string}\n' +
    '#D:{key!:string|int,route!:({kind:"map",data!:{[string]:#Target}}|' +
    '{kind:"list",data!:[...#Target]}),selected:route.data[key]}';
  const program = load(schema);
  const validator = program.compile('#D');
  assert.match(program.types('#D').declaration, /"selected": \{ "note"\?: string; "port": number \}/);
  for (const [input, valid] of [
    [{key:'x',route:{kind:'map',data:{x:{port:7}}},selected:{port:7,note:'copy'}}, true],
    [{key:0,route:{kind:'list',data:[{port:7,note:'source'}]},selected:{port:7,note:'source'}}, true],
    [{key:0,route:{kind:'list',data:[{port:7,note:'source'}]},selected:{port:7}}, false],
    [{key:0,route:{kind:'list',data:[{port:7}]},selected:{port:8}}, false],
  ]) {
    const source = schema + '\nout:#D & ' + JSON.stringify(input);
    const official = reference(source, ['export', '-e', 'out', '-']);
    assert.equal(validator.check(input), valid, source);
    assert.equal(validator.validate(input).ok, valid, source);
    const result = program.complete('#D', input);
    assert.equal(result.ok, official.status === 0, source + '\n' + official.stderr);
    if (result.ok) {
      assert.deepEqual(JSON.parse(JSON.stringify(result.value)), JSON.parse(official.stdout), source);
      assert.equal(validator.check(result.value), true, source);
    }
  }
});

test('live indexed aliases reject unresolved receiver alternatives and unknown struct shapes', () => {
  const union = '#D: {key!: int, values!: [1] | [...int], selected: values[key]}';
  assert.throws(() => load(union).compile('#D'), error =>
    error.diagnostic?.code === 'unsupported' && /unambiguous receiver/.test(error.message));
  const nestedUnion = '#D:{key!:int,route!:({tag:1,data!:([1]|[...int])}|{tag:2,data!:[...int]}),selected:route.data[key]}';
  assert.throws(() => load(nestedUnion).compile('#D'), error =>
    error.diagnostic?.code === 'unsupported' && /unambiguous receiver/.test(error.message));

  for (const [schema, data] of [
    ['#D: {key!: string, values!: {[string]: *{x!:1,y!:1} | {x!:1}}, selected: values[key].x}',
      {key:'a', values:{a:{x:1}}, selected:1}],
    ['#D: {key!: int, values!: [...(*{x!:1,y!:1} | {x!:1})], selected: values[key].x}',
      {key:0, values:[{x:1}], selected:1}],
    ['#D: {key!: int, values!: [...{box!: *{x!:1,y!:1} | {x!:1}}], selected: values[key].box.x}',
      {key:0, values:[{box:{x:1}}], selected:1}],
  ]) {
    const official = reference(schema + '\nout: #D & ' + JSON.stringify(data), ['export', '-e', 'out', '-']);
    assert.notEqual(official.status, 0, schema);
    assert.throws(() => load(schema).compile('#D'), error =>
      error.diagnostic?.code === 'unsupported' && /unambiguous receiver along its suffix/.test(error.message), schema);
  }

  const shape = '#D: {key!: int, values!: [..._], selected: values[key]}';
  const input = {key:0, values:[{id:1}], selected:{id:1}};
  const expected = reference(shape + '\nout: #D & ' + JSON.stringify(input), ['export', '-e', 'out', '-']);
  assert.equal(expected.status, 0, expected.stderr);
  const program = load(shape);
  assert.equal(program.complete('#D', input).ok, true);
  const validator = program.compile('#D');
  assert.equal(validator.check(input), false);
  assert.equal(validator.validate(input).error.code, 'unsupported');
});

test('composite field assignments preserve source constraints during authored evaluation and completion', () => {
  const cases = [
    ['{profiles!: {[string]: {port!: int}}, environment!: string, effective: profiles[environment]}', [
      {profiles:{prod:{port:8080}},environment:'prod'}, {profiles:{prod:{port:8080}},environment:'prod',effective:{}},
      {profiles:{prod:{port:8080}},environment:'prod',effective:{port:8080}},
      {profiles:{prod:{port:8080}},environment:'prod',effective:{port:8081}},
      {profiles:{prod:{port:8080}},environment:'prod',effective:{port:8080,extra:true}},
    ]],
    ['{source!: {n: *2 | int}, copy: source}', [
      {source:{}}, {source:{},copy:{n:3}}, {source:{n:2},copy:{n:3}},
      {source:{n:2},copy:{n:2}}, {source:{n:2},copy:{n:2,extra:true}},
    ]],
    ['{source!: {[string]: int}, copy: source}', [
      {source:{x:1},copy:{y:2}}, {source:{x:1},copy:{x:1,y:2}},
      {source:{x:1},copy:{y:'wrong'}}, {source:{x:1},copy:{x:2}},
    ]],
    ['{options!: {profile!: {name!: string}}, copy?: options.profile}', [
      {options:{profile:{name:'p'}}}, {options:{profile:{name:'p'}},copy:{}},
      {options:{profile:{name:'p'}},copy:{name:'p'}}, {options:{profile:{name:'p'}},copy:{name:'q'}},
    ]],
    ['{options!: [...{profile!: {ports!: [...int]}}], n!: int, copy: options[n].profile}', [
      {options:[{profile:{ports:[80,443]}}],n:0}, {options:[{profile:{ports:[80,443]}}],n:0,copy:{ports:[80,443]}},
      {options:[{profile:{ports:[80,443]}}],n:0,copy:{ports:[80]}}, {options:[],n:0},
    ]],
    ['{source!: {x!: int}, copy!: source}', [
      {source:{x:1}}, {source:{x:1},copy:{}}, {source:{x:1},copy:{x:1}},
    ]],
  ];
  for (const [shape, inputs] of cases) {
    const source = '#D: ' + shape;
    const program = load(source);
    for (const data of inputs) {
      const authored = source + '\nout: #D & ' + JSON.stringify(data);
      const oracle = reference(authored, ['export', '-e', 'out', '-']);
      const completed = program.complete('#D', data);
      const evaluated = load(authored).evaluate('out');
      assert.equal(completed.ok, oracle.status === 0, authored + '\n' + oracle.stderr);
      assert.equal(evaluated.ok, completed.ok, authored);
      if (completed.ok) {
        const expected = JSON.parse(oracle.stdout);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, authored);
        assert.deepEqual(JSON.parse(JSON.stringify(evaluated.value)), expected, authored);
      }
    }
  }
});

test('compiled list aliases match CUE for nested lists, order and length', () => {
  const cases = [
    ['{source!: [...int], copy: source}', [
      {source:[]}, {source:[1,2]}, {source:[1,2],copy:[1,2]},
      {source:[1,2],copy:[2,1]}, {source:[1,2],copy:[1]}, {source:[1,2],copy:[1,2,3]},
    ]],
    ['{source!: [...([int] | [int, int])], copy: source}', [
      {source:[[1],[2,3]],copy:[[1],[2,3]]}, {source:[[1],[2,3]],copy:[[1],[3,2]]},
    ]],
    ['{source!: [...[...string]], copy?: source}', [
      {source:[[],['é','🙂']]}, {source:[[],['é','🙂']],copy:[[],['é','🙂']]},
      {source:[[],['é','🙂']],copy:[[],['é','é']]},
    ]],
    ['{key!: string, groups!: {[string]: [...int]}, copy!: groups[key]}', [
      {key:'one',groups:{one:[1,2]},copy:[1,2]}, {key:'one',groups:{one:[1,2]},copy:[1,3]},
      {key:'one',groups:{one:[1,2]}}, {key:'other',groups:{one:[1,2]},copy:[1,2]},
    ]],
  ];
  for (const [shape, inputs] of cases) {
    const source = '#D: ' + shape;
    const program = load(source);
    const validator = program.compile('#D');
    for (const data of inputs) {
      const authored = source + '\nout: #D & ' + JSON.stringify(data);
      const oracle = reference(authored, ['export', '-e', 'out', '-']);
      const completed = program.complete('#D', data);
      const checked = validator.validate(data);
      assert.equal(completed.ok, oracle.status === 0, authored + '\n' + oracle.stderr);
      assert.equal(validator.check(data), checked.ok, authored);
      if (completed.ok) {
        const expected = JSON.parse(oracle.stdout);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, authored);
        assert.equal(validator.check(completed.value), true, authored);
        if (checked.ok) assert.deepEqual(data, expected, authored);
        else assert.notDeepEqual(data, expected, authored);
      } else {
        assert.equal(checked.ok, false, authored);
      }
    }
  }
});

test('composite alias scope rebinding and shared struct closure report unsupported', () => {
  for (const source of [
    'out: {source: {n: *1 | int, label: n}, copy: source & {n:2}}',
    '#D: {source: {n: 1}, copy: source & {extra: 2}}\nout: #D',
    '#D: {source: [{n: 1}], copy: source & [{extra: 2}]}\nout: #D',
  ]) {
    const oracle = reference(source, ['export', '-e', 'out', '-']);
    assert.equal(oracle.status, 0, oracle.stderr);
    const result = load(source).evaluate('out');
    assert.equal(result.error.code, 'unsupported', source);
  }
});

test('external data cannot erase the shared-closure diagnostic from authored composite aliases', () => {
  for (const [shape, data] of [
    ['{source!: {a!:int}, copy: source & {b:2}}', {source:{a:2},copy:{a:2}}],
    ['{source!: [...{a!:int}], copy: source & [{b:2}]}', {source:[{a:2}],copy:[{a:2}]}],
  ]) {
    const schema = '#D: ' + shape;
    const oracle = reference(schema + '\nout: #D & ' + JSON.stringify(data), ['export', '-e', 'out', '-']);
    assert.equal(oracle.status, 0, oracle.stderr);
    const result = load(schema).complete('#D', data);
    assert.equal(result.error.code, 'unsupported', shape);
    assert.match(result.error.message, /shared closure/, shape);
  }
});

test('compiled struct aliases copy source fields and allow schema-valid destination extensions', () => {
  const cases = [
    ['{source!: {host!: string, tls?: bool}, copy: source}', [
      {source:{host:'a'}}, {source:{host:'a'},copy:{host:'a',tls:true}},
      {source:{host:'a',tls:true},copy:{host:'a'}}, {source:{host:'a',tls:true},copy:{host:'a',tls:true}},
      {source:{host:'a'},copy:{host:'a',extra:true}}, {source:{host:'a'},copy:{host:'b'}},
    ]],
    ['{source!: {[string]: int}, copy: source}', [
      {source:{x:1},copy:{x:1,y:2}}, {source:{x:1},copy:{y:2}}, {source:{x:1},copy:{x:1,y:'bad'}},
      JSON.parse('{"source":{"__proto__":1},"copy":{"__proto__":1,"constructor":2}}'),
      {source:{constructor:2},copy:{}},
    ]],
    ['{source!: {settings!: {ports!: [...int], secure?: bool}}, copy: source}', [
      {source:{settings:{ports:[80]}},copy:{settings:{ports:[80],secure:true}}},
      {source:{settings:{ports:[80]}},copy:{settings:{ports:[80,443]}}},
      {source:{settings:{ports:[80,443],secure:false}},copy:{settings:{ports:[443,80],secure:false}}},
    ]],
    ['{source!: [...{host!: string, tls?: bool}], copy?: source}', [
      {source:[{host:'a'}]}, {source:[{host:'a'}],copy:[{host:'a',tls:true}]},
      {source:[{host:'a',tls:true}],copy:[{host:'a'}]}, {source:[{host:'a'}],copy:[]},
      {source:[{host:'a'}],copy:[{host:'a'},{host:'b'}]},
    ]],
    ['{profiles!: {[string]: {port!: int, tls?: bool}}, copy: profiles["prod"]}', [
      {profiles:{prod:{port:8080}}}, {profiles:{prod:{port:8080}},copy:{port:8080,tls:true}},
      {profiles:{prod:{port:8080}},copy:{port:8081}}, {profiles:{},copy:{port:8080}},
    ]],
    ['{source!: {mode: *"auto" | string, note?: string}, copy: source}', [
      {source:{}}, {source:{},copy:{mode:'manual'}}, {source:{mode:'auto'},copy:{mode:'manual'}},
      {source:{mode:'auto'},copy:{mode:'auto',note:'log'}},
    ]],
  ];
  for (const [shape, inputs] of cases) {
    const source = '#D: ' + shape;
    const program = load(source);
    const validator = program.compile('#D');
    for (const data of inputs) {
      const authored = source + '\nout: #D & ' + JSON.stringify(data);
      const oracle = reference(authored, ['export', '-e', 'out', '-']);
      const completed = program.complete('#D', data);
      const checked = validator.validate(data);
      assert.equal(completed.ok, oracle.status === 0, authored + '\n' + oracle.stderr);
      assert.equal(validator.check(data), checked.ok, authored);
      if (completed.ok) {
        const expected = JSON.parse(oracle.stdout);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, authored);
        const replay = source + '\nout: #D & ' + JSON.stringify(completed.value);
        const replayOracle = reference(replay, ['export', '-e', 'out', '-']);
        assert.equal(validator.check(completed.value), replayOracle.status === 0, replay);
        if (checked.ok) assert.deepEqual(data, expected, authored);
        else assert.notDeepEqual(data, expected, authored);
      } else {
        assert.equal(checked.ok, false, authored);
      }
    }
  }
});

test('composite copies retain recursive definition closure through top-valued fields', () => {
  for (const [source, data] of [
    ['#D:{source!:_,copy:source}', {source:{a:1},copy:{a:1,b:2}}],
    ['#D:{source!:{bag!:_},copy:source}', {source:{bag:{a:1}},copy:{bag:{a:1,b:2}}}],
    ['#D:{source!:[..._],copy:source}', {source:[{a:1}],copy:[{a:1,b:2}]}],
    ['#D:{source!:{[string]:_},copy:source}', {source:{key:{a:1}},copy:{key:{a:1,b:2}}}],
  ]) {
    const authored = source + '\nout: #D & ' + JSON.stringify(data);
    const oracle = reference(authored, ['export', '-e', 'out', '-']);
    assert.notEqual(oracle.status, 0, authored);
    assert.equal(load(source).complete('#D', data).ok, false, authored);
    assert.equal(load(authored).evaluate('out').ok, false, authored);
  }

  for (const source of [
    'out:{v:{bag:_},copy:v} & {v:{bag:{a:1}},copy:{bag:{a:1,b:2}}}',
    'out:close({v:{bag:_},copy:v}) & {v:{bag:{a:1}},copy:{bag:{a:1,b:2}}}',
    '#S:{bag!:_}\nout:{source:#S,copy:source.bag} & {source:{bag:{a:1}},copy:{a:1,b:2}}',
    '#S:{bag!:_}\nout:{source:#S,copy:source} & {source:{bag:{a:1}},copy:{bag:{a:1,b:2}}}',
  ]) {
    const oracle = reference(source, ['export', '-e', 'out', '-']);
    assert.equal(oracle.status, 0, oracle.stderr);
    const evaluated = load(source).evaluate('out');
    assert.equal(evaluated.ok, true);
    assert.deepEqual(JSON.parse(JSON.stringify(evaluated.value)), JSON.parse(oracle.stdout), source);
  }
});

test('composite list aliases respect validators that stop inherited closure', () => {
  const data = {source:[{a:1}],copy:[{a:1,b:2}]};
  for (const constraint of ['list.UniqueItems()', 'list.MinItems(1)', 'list.MaxItems(3)']) {
    for (const element of ['_', '{a!:int}']) {
      const schema = 'import "list"\n#D:{source!: ' + constraint + ' & [...' + element + '], copy:source}';
      const oracle = reference(schema + '\nout:#D & ' + JSON.stringify(data), ['export','-e','out','-']);
      assert.equal(oracle.status, 0, oracle.stderr);
      const actual = load(schema).complete('#D', data);
      assert.equal(actual.ok, true, schema);
      assert.deepEqual(JSON.parse(JSON.stringify(actual.value)), JSON.parse(oracle.stdout), schema);
    }
  }

  const closed = '#D:{source!: [...{a!:int}], copy:source}';
  const oracle = reference(closed + '\nout:#D & ' + JSON.stringify(data), ['export','-e','out','-']);
  assert.notEqual(oracle.status, 0);
  assert.equal(load(closed).complete('#D', data).ok, false);
});

test('compiled struct aliases explicitly reject incomplete shape proofs', () => {
  for (const source of [
    '#D: {source!:{bag!:_}, copy:source}',
    '#D: {source!:{bag!:*{x!:1,y!:1}|{x!:1}}, copy:source}',
    'out: {source:{bag:{x:int}}, copy:source}',
  ]) {
    const selection = source.startsWith('#D') ? '#D' : 'out';
    assert.throws(() => load(source).compile(selection), error =>
      error.diagnostic?.code === 'unsupported' && /fully described source shape|unambiguous nested structural/.test(error.message));
  }
});

test('recursive closure cannot erase structural choices inside a copied map', () => {
  const source = '#D: {source!: {[string]: {[string]: int} | {x: string}}, copy: source}';
  const data = {source:{x:{a:1}},copy:{}};
  const authored = source + '\nout: #D & ' + JSON.stringify(data);
  const oracle = reference(authored, ['export','-e','out','-']);
  assert.notEqual(oracle.status, 0, authored);
  assert.match(oracle.stderr, /incomplete value/);
  const result = load(source).complete('#D', data);
  assert.equal(result.error.code, 'unsupported');
  assert.match(result.error.message, /unambiguous nested structural/);

  const narrowed = '#D: {source!: {value!: close({a!:int}) | close({b!:int})}, copy: source}';
  const concrete = {source:{value:{a:1}},copy:{}};
  const narrowedOracle = reference(narrowed + '\nout: #D & ' + JSON.stringify(concrete), ['export','-e','out','-']);
  assert.equal(narrowedOracle.status, 0, narrowedOracle.stderr);
  const completed = load(narrowed).complete('#D', concrete);
  assert.equal(completed.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), JSON.parse(narrowedOracle.stdout));
});

test('compiled live indexes transfer uniform composite constraints and preserve source fields', () => {
  const profile = '#Profile: {host!: string, tls?: bool}\n';
  const cases = [
    ['{env!: string, profiles!: {[string]: #Profile}, effective: profiles[env]}', [
      {env:'prod',profiles:{prod:{host:'web'}}},
      {env:'prod',profiles:{prod:{host:'web'}},effective:{host:'web',tls:true}},
      {env:'prod',profiles:{prod:{host:'web',tls:true}},effective:{host:'web'}},
      {env:'prod',profiles:{prod:{host:'web'}},effective:{host:'other'}},
      {env:'prod',profiles:{prod:{host:'web'}},effective:{host:'web',extra:true}},
      {env:'staging',profiles:{prod:{host:'web'}},effective:{host:'web'}},
    ]],
    ['{pick!: int, options!: [...#Profile], effective: options[pick]}', [
      {pick:0,options:[{host:'a'},{host:'b'}],effective:{host:'a',tls:true}},
      {pick:0,options:[{host:'a'},{host:'b'}],effective:{host:'b'}},
    ]],
    ['{env: *"prod" | string, config!: {profiles!: {[string]: {mode: *"auto" | string}}}, effective: config.profiles[env]}', [
      {config:{profiles:{prod:{}}},effective:{mode:'manual'}},
      {env:'prod',config:{profiles:{prod:{mode:'manual'}}},effective:{mode:'manual'}},
      {env:'prod',config:{profiles:{prod:{mode:'manual'}}},effective:{mode:'auto'}},
    ]],
    ['{pick!: int, options!: [#Profile, #Profile], effective: options[pick]}', [
      {pick:1,options:[{host:'a'},{host:'b'}],effective:{host:'b',tls:true}},
      {pick:1,options:[{host:'a'},{host:'b'}],effective:{host:'a'}},
      {pick:2,options:[{host:'a'},{host:'b'}],effective:{host:'b'}},
    ]],
    ['{env!: string, profiles!: {primary?: #Profile, fallback?: #Profile}, effective?: profiles[env]}', [
      {env:'primary',profiles:{primary:{host:'a'}},effective:{host:'a',tls:true}},
      {env:'fallback',profiles:{primary:{host:'a'}}},
      {env:'fallback',profiles:{primary:{host:'a'}},effective:{host:'a'}},
    ]],
    ['{env!: string, routes!: {[string]: {profile!: #Profile}}, effective: routes[env].profile}', [
      {env:'prod',routes:{prod:{profile:{host:'web'}}}},
      {env:'prod',routes:{prod:{profile:{host:'web'}}},effective:{host:'web',tls:true}},
      {env:'prod',routes:{prod:{profile:{host:'web',tls:false}}},effective:{host:'web',tls:true}},
    ]],
    ['{env!: string, profiles!: {[string]: [...#Profile]}, effective: profiles[env]}', [
      {env:'prod',profiles:{prod:[{host:'web'}]},effective:[{host:'web',tls:true}]},
      {env:'prod',profiles:{prod:[{host:'web'}]},effective:[{host:'web'},{host:'extra'}]},
    ]],
    ['{env!: string, profiles!: {[string]: #Profile, primary?: #Profile}, effective: profiles[env]}', [
      {env:'primary',profiles:{primary:{host:'web'}},effective:{host:'web',tls:true}},
      {env:'other',profiles:{other:{host:'web'}},effective:{host:'web',tls:true}},
    ]],
  ];
  for (const [shape, inputs] of cases) {
    const source = profile + '#D: ' + shape;
    const program = load(source);
    const validator = program.compile('#D');
    for (const data of inputs) {
      const authored = source + '\nout: #D & ' + JSON.stringify(data);
      const oracle = reference(authored, ['export', '-e', 'out', '-']);
      const completed = program.complete('#D', data);
      const checked = validator.validate(data);
      assert.equal(completed.ok, oracle.status === 0, authored + '\n' + oracle.stderr);
      assert.equal(validator.check(data), checked.ok, authored);
      if (!completed.ok) {
        assert.equal(checked.ok, false, authored);
        continue;
      }

      const expected = JSON.parse(oracle.stdout);
      assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, authored);
      const replay = source + '\nout: #D & ' + JSON.stringify(completed.value);
      const replayOracle = reference(replay, ['export', '-e', 'out', '-']);
      assert.equal(validator.check(completed.value), replayOracle.status === 0, replay);
      if (checked.ok) assert.deepEqual(data, expected, authored);
      else assert.notDeepEqual(data, expected, authored);
    }
  }
});

test('compiled live indexes do not infer one struct schema for heterogeneous candidates', () => {
  const source = '#D: {pick!: int, options!: [{id!: int, tag?: string}, {id!: int}], selected: options[pick]}';
  const program = load(source);
  const validator = program.compile('#D');
  for (const [pick, success] of [[0,true],[1,false]]) {
    const data = {pick,options:[{id:1},{id:1}],selected:{id:1,tag:'one'}};
    const authored = source + '\nout: #D & ' + JSON.stringify(data);
    const oracle = reference(authored, ['export', '-e', 'out', '-']);
    assert.equal(oracle.status === 0, success, authored);
    assert.equal(program.complete('#D', data).ok, success, authored);
    assert.equal(validator.check(data), false);
    assert.equal(validator.validate(data).error.code, 'unsupported');
  }
  assert.match(program.types('#D').declaration, /"selected": unknown/);
});

test('computed ordering bounds match CUE with exact arithmetic and defaults', () => {
  const cases = [
    ['{floor!: number, fee!: number, ceiling!: number, amount: >=(floor + fee) & <ceiling}', [
      {floor: 0.1, fee: 0.2, ceiling: 1, amount: 0.3},
      {floor: 0.1, fee: 0.2, ceiling: 1, amount: 0.29999999999999993},
      {floor: 0.1, fee: 0.2, ceiling: 1, amount: 1},
    ]],
    ['{denominator!: int, amount: <(1 / denominator)}', [
      {denominator: 3, amount: 0.3333333333333333},
      {denominator: 3, amount: 0.33333333333333337},
      {denominator: 0, amount: 0},
    ]],
    ['{count!: int, amount: <(count + 9007199254740992)}', [
      {count: 1, amount: 9007199254740991},
      {count: -3, amount: 9007199254740991},
    ]],
    ['{prefix!: string, suffix!: string, output!: >=(prefix + suffix)}', [
      {prefix: 'caf', suffix: 'é', output: 'café'},
      {prefix: 'caf', suffix: 'é', output: 'cafe'},
    ]],
    ['{fee: *2|number, costs!: {[string]: number}, key!: string, amount: (*5|8) & >=(costs[key] + fee)}', [
      {key: 'x', costs: {x: 3}},
      {key: 'x', costs: {x: 4}},
      {key: 'x', costs: {x: 7}},
      {key: 'missing', costs: {x: 7}, amount: 8},
    ]],
    ['{items!: [...int], amount: >=len(items) & <=(len(items) + 2)}', [
      {items: [1, 2], amount: 2},
      {items: [1, 2], amount: 4},
      {items: [1, 2], amount: 5},
    ]],
    ['*{tag: "x", base?: int, amount: 3 & >=(base + 1)} | {tag: "y", amount: 4}', [
      {},
      {tag: 'x', base: 2},
      {tag: 'x', base: 3},
    ]],
  ];

  for (const [shape, inputs] of cases) {
    const schema = '#D: ' + shape;
    const model = load(schema);
    const check = model.compile('#D');
    for (const input of inputs) {
      const source = schema + '\nx: #D & ' + JSON.stringify(input);
      const official = reference(source, ['export', '-e', 'x', '-']);
      const completed = model.complete('#D', input);
      assert.equal(completed.ok, official.status === 0, source + '\n' + official.stderr);
      if (completed.ok) {
        const expected = JSON.parse(official.stdout);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, source);
        assert.deepEqual(JSON.parse(load(source).exportJson('x')), expected, source);
        assert.equal(check.check(expected), true, source);
        assert.equal(check.validate(expected).ok, true, source);
      } else {
        assert.equal(check.check(input), false, source);
        assert.equal(check.validate(input).ok, false, source);
      }
    }
  }

  const model = load([{file: 'price.cue', text: '#D: {floor!: number, fee!: number, amount!: >=(floor + fee)}'}]);
  const failure = model.compile('#D').validate({floor: 2, fee: 3, amount: 4}).error;
  assert.equal(failure.code, 'conflict');
  assert.deepEqual(failure.path, ['amount']);
  assert.equal(failure.sources[0].file, 'price.cue');
  assert.ok(model.types('#D').runtimeOnly.includes('computed field bounds'));
  assert.throws(() => model.jsonSchema('#D'), error => error.diagnostic?.code === 'unsupported');

  const fixed = load('#D: {amount!: >=(0.1 + 0.2)}');
  assert.equal(fixed.jsonSchema('#D').properties.amount.minimum, 0.3);
});

test('JSON final validation distinguishes incomplete computed bounds from invalid operands', () => {
  const cases = [
    ['{i?:int, floors!: [...number], out: >=(floors[i] + 1)}', [
      {floors: [5], out: 7},
      {i: 0, floors: [5], out: 7},
      {i: 0, floors: [5], out: 5},
      {i: 1, floors: [5], out: 7},
      {i: -1, floors: [5], out: 7},
    ]],
    ['{fee?:number, i?:int, floors!: [...number], out: >=(fee + floors[i])}', [
      {i: 0, floors: [5], out: 'no concrete threshold'},
      {i: 1, floors: [5], out: 7},
      {i: -1, floors: [5], out: 7},
    ]],
    ['{fee?:number, key!:string, floors!: {a: number}, out: >=(fee + floors[key])}', [
      {key: 'a', floors: {a: 5}, out: 7},
      {key: 'missing', floors: {a: 5}, out: 7},
    ]],
    ['{i?:int, floors!: [...[...number]], out: >=len(floors[i])}', [
      {floors: [[5]], out: 0},
      {i: 0, floors: [[5]], out: 0},
      {i: 1, floors: [[5]], out: 2},
    ]],
    ['{fee?:number, divisor?:number, out: >=(fee + (divisor / 0))}', [
      {out: 5},
      {divisor: 1, out: 5},
    ]],
  ];
  for (const [shape, inputs] of cases) {
    const schema = 'import "encoding/json"\n#D: ' + shape + '\n#Wrap: {doc!: json.Validate(#D)}';
    const model = load(schema);
    const validator = model.compile('#Wrap');
    for (const data of inputs) {
      const input = {doc: JSON.stringify(data)};
      const source = schema + '\nx: #Wrap & ' + JSON.stringify(input);
      const official = reference(source, ['export', '-e', 'x', '-']);
      const valid = official.status === 0;
      assert.equal(model.complete('#Wrap', input).ok, valid, source + '\n' + official.stderr);
      assert.equal(validator.check(input), valid, source);
      assert.equal(validator.validate(input).ok, valid, source);
    }
  }
});

test('JSON final validation retains explicit constraints while computations wait for operands', () => {
  const cases = [
    ['{a: int, b: a+1}', [
      [{}, true], [{b: 'pending'}, true], [{a: 3, b: 4}, true], [{a: 3, b: 'pending'}, false],
    ]],
    ['{a?:int, b!: int & (a+1)}', [
      [{}, false], [{b: 'invalid'}, false], [{b: 3}, true], [{a: 3, b: 4}, true], [{a: 3, b: 3}, false],
    ]],
    ['{a!: int, b: a+1}', [
      [{b: 3}, false], [{a: 2, b: 3}, true],
    ]],
    ['{a: int, b: a/0, c: a/2}', [
      [{}, true], [{b: 4, c: false}, true], [{a: 2, b: 4, c: 1}, false],
    ]],
    ['{a: int, b: a+(1/0)}', [
      [{}, false], [{a: 2}, false],
    ]],
    ['{a: int, b: !a}', [
      [{}, false], [{a: 1, b: true}, false],
    ]],
    ['{a?:int, b: !a}', [
      [{b: true}, true], [{a: 1, b: true}, false],
    ]],
    ['{a: *int|bool, b: !a}', [
      [{}, false], [{a: true, b: false}, false],
    ]],
    ['{a: string, b: -a}', [
      [{}, false], [{b: 2}, false],
    ]],
    ['{a: float, b: div(a, 2)}', [
      [{}, false], [{a: 2.5}, false],
    ]],
    ['{a?:int, z:_, b:mod(a,z)}', [
      [{z: false}, true], [{a: 2, z: false}, false], [{a: 2, z: 2, b: 0}, true],
    ]],
    ['{a: int|string, z:_, b:mod(a,z)}', [
      [{z: false, b: false}, true], [{a: 2, z: false}, false],
    ]],
    ['{a: int, b: div(a, 2.0)}', [
      [{}, false], [{a: 2}, false],
    ]],
    ['{a: int, b: >=a, c: !b}', [
      [{}, true], [{b: 2}, true], [{a: 2}, false],
    ]],
    ['{a: int, b: a>1 && false}', [
      [{}, true], [{b: 'pending'}, true], [{a: 3, b: false}, true], [{a: 3, b: true}, false],
    ]],
    ['{a: int, b: a>1 && ("bad" > 4)}', [
      [{}, false], [{a: 0}, false], [{a: 3}, false],
    ]],
    ['{a: int, let predicate = a>1, b: !predicate}', [
      [{}, true], [{b: 4}, true], [{a: 1, b: true}, true], [{a: 1, b: false}, false],
    ]],
    [String.raw`{a?: int, b: "item-\(a)"}`, [
      [{}, true], [{b: 5}, true], [{a: 2, b: 'item-2'}, true], [{a: 2, b: 'item-3'}, false],
    ]],
    ['{a?:string, b: len(a), c: len(a)+1}', [
      [{}, true], [{b: 'pending', c: false}, true], [{a: 'é', b: 2, c: 3}, true], [{a: 'é', b: 1}, false],
    ]],
    ['{a: string|int, b: len(a)}', [
      [{b: 'pending'}, true], [{a: 'abc', b: 3}, true], [{a: 3, b: 3}, false],
    ]],
    ['{a: [...int], b: len(a)}', [
      [{b: 0}, true], [{b: 'invalid'}, false], [{a: [1, 2], b: 2}, true], [{a: [1, 2], b: 0}, false],
    ]],
    ['{a:int, b:a+1, nested:{c:b*2}, cap:>=b}', [
      [{b: 5, nested: {c: 4}, cap: 0}, true], [{a: 4, nested: {c: 4}}, false],
      [{a: 4, b: 5, nested: {c: 10}, cap: 4}, false],
    ]],
    ['{a:int, b:>=a, c:b*2}', [
      [{b: 3, c: 999}, true], [{a: 2, b: 3, c: 6}, true], [{a: 2, b: 3, c: 999}, false],
    ]],
    ['{a:int, b:>=a, c:>=b, d:c*2}', [
      [{b: 3, c: 1, d: 99}, true], [{a: 2, b: 3, c: 1, d: 2}, false],
    ]],
    ['{a?:int, b:>=a, c:len(b)}', [
      [{b: 3}, true], [{a: 2, b: 3}, false],
    ]],
    ['{a:>=b, b:>=a}', [
      [{a: 2}, true], [{b: 2}, true], [{a: 2, b: 2}, true], [{a: 2, b: 3}, false],
    ]],
    ['{a:int, b:a+1, c:b, d:c*2}', [
      [{b: 5, c: 5, d: 1}, true], [{b: 5, c: 4}, false], [{a: 4, b: 5, c: 5, d: 1}, false],
    ]],
  ];
  for (const [shape, inputs] of cases) {
    const schema = 'import "encoding/json"\n#D: ' + shape + '\n#Wrap: {doc!: json.Validate(#D)}';
    const model = load(schema);
    const validator = model.compile('#Wrap');
    for (const [data, expected] of inputs) {
      const input = {doc: JSON.stringify(data)};
      const source = schema + '\nx: #Wrap & ' + JSON.stringify(input);
      const official = reference(source, ['export', '-e', 'x', '-']);
      assert.equal(official.status === 0, expected, source + '\n' + official.stderr);
      assert.equal(load(source).evaluate('x').ok, expected, source);
      assert.equal(model.complete('#Wrap', input).ok, expected, source);
      assert.equal(validator.check(input), expected, source);
      assert.equal(validator.validate(input).ok, expected, source);
    }
  }

  const model = load('#D: {a: int, b: a+1}');
  assert.equal(model.complete('#D', {}).error.code, 'incomplete');
  assert.equal(model.compile('#D').check({b: 2}), false);
});

test('JSON validation checks bare schema references before refining them with JSON data', () => {
  for (const [shape, data] of [
    ['{a: *0|int, b: 1/a}', {a: 2}],
    ['{a: *int|bool, b: !a}', {a: true}],
    ['{a: *"s"|int, b: -a}', {a: 2}],
    ['{a: *"s"|int, b: div(a, 2)}', {a: 2}],
  ]) {
    const text = JSON.stringify(JSON.stringify(data));
    for (const [argument, expected] of [['#D', false], ['#D & {}', true], [shape, true]]) {
      const source = 'import "encoding/json"\n#D: ' + shape + '\nx: json.Validate(' + text + ', ' + argument + ')';
      const official = reference(source, ['export', '-e', 'x', '-']);
      assert.equal(official.status === 0, expected, source + '\n' + official.stderr);
      assert.equal(load(source).evaluate('x').ok, expected, source);
    }
  }
});

test('JSON final validation rejects provisional structural alternatives that need branch-local checks', () => {
  const cases = [
    ['*{kind:"left", a: *0|int, b: 1/a} | {kind:"right", a: int, b: 1/a}', {kind: 'right', a: 2}],
    ['{kind:"left", a: int, b: a+1} | {kind:"right", a: int, b: a+1}', {kind: 'right', a: 2}],
    ['{a:int, b:a+1} | {a:string, b:len(a)}', {a: 2}],
  ];
  for (const [shape, data] of cases) {
    const text = JSON.stringify(JSON.stringify(data));
    for (const argument of ['#D', '#D & {}', '(' + shape + ')']) {
      const source = 'import "encoding/json"\n#D: ' + shape + '\nx: json.Validate(' + text + ', ' + argument + ')';
      const official = reference(source, ['export', '-e', 'x', '-']);
      assert.notEqual(official.status, 0, source);
      assert.throws(() => load(source), error => error.diagnostic?.code === 'unsupported', source);
    }
  }
});

test('live structural equality compares completed lists and structs against official CUE', () => {
  const cases = [
    ['left!: [...int], right!: [...int], same: left == right', [
      {left: [1, 2], right: [1, 2]},
      {left: [1, 2], right: [2, 1]},
      {left: [1, 2], right: [1, 2, 3]},
    ]],
    ['left!: {x:int,...}, right!: {x:int,...}, same: left != right', [
      {left: {x: 1, extra: [2, 3]}, right: {extra: [2, 3], x: 1}},
      {left: {x: 1}, right: {x: 1, extra: [2, 3]}},
    ]],
    ['left!: _, right!: _, same: left == right', [
      {left: null, right: []},
      {left: {x: 1}, right: [1]},
      {left: [null, {a: false}], right: [null, {a: false}]},
      {left: [{é: 1}], right: [{'e\u0301': 1}]},
    ]],
    ['left!: {p:*1|int}, right!: {p:*1|int}, same: left == right', [
      {left: {}, right: {}},
      {left: {}, right: {p: 2}},
    ]],
    ['left!: [...int], same: left == [1, 2]', [{left: [1, 2]}, {left: [1]}]],
    ['left!: {n:int}, same: {n:2} == left', [{left: {n: 2}}, {left: {n: 1}}]],
    ['table!:{[string]:[...int]}, key!:string, expected!:[...int], same: table[key] == expected', [
      {table: {entry: [1, 2]}, key: 'entry', expected: [1, 2]},
      {table: {entry: [2, 1]}, key: 'entry', expected: [1, 2]},
    ]],
    ['left: {on:bool, if on {n:1}}, right: {on:bool, if on {n:1}}, same: left == right', [
      {left: {on: true}, right: {on: true}},
      {left: {on: true}, right: {on: false}},
    ]],
    ['left: {_private:1, a:1}, right: {_private:2, a:1}, same: left == right', [{}]],
    ['left: [...int], right: [...int], same: !(left != right) && left != [3]', [
      {}, {left: [3], right: [3]}, {left: [2], right: [2]},
    ]],
  ];
  for (const [fields, inputs] of cases) {
    const schema = '#Config: {' + fields + '}';
    const program = load(schema);
    const validator = program.compile('#Config');
    assert.match(program.types('#Config').declaration, /"same": (?:boolean|true|false)/);
    for (const input of inputs) {
      const source = schema + '\nx: #Config & ' + JSON.stringify(input);
      const official = reference(source, ['export', '-e', 'x', '-']);
      assert.equal(official.status, 0, source + '\n' + official.stderr);
      const expected = JSON.parse(official.stdout);
      const completed = program.complete('#Config', input);
      assert.equal(completed.ok, true, source);
      assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, source);
      assert.deepEqual(JSON.parse(load(source).exportJson('x')), expected, source);
      assert.equal(validator.check(expected), true, source);
      const incompatible = {...expected, same: !expected.same};
      assert.equal(program.complete('#Config', incompatible).ok, false, source);
      assert.equal(validator.check(incompatible), false, source);
      const explanation = validator.validate(incompatible);
      assert.equal(explanation.error.code, 'conflict', source);
      assert.deepEqual(explanation.error.path, ['same'], source);
    }
  }
});

test('structural predicates retain nested CUE numeric kinds and partial JSON semantics', () => {
  const cases = [
    ['{left!:_,right!:_,same:left==right}', '{"left":[1],"right":[1.0],"same":false}', true],
    ['{left!:_,right!:_,same:left==right}', '{"left":[1],"right":[1.0],"same":true}', false],
    ['{left!:_,right!:_,same:left==right}', '{"left":{"item":1.0},"right":{"item":1.00},"same":true}', true],
    ['{left!:_,right!:_,same:left==right}', '{"left":1,"right":1.0,"same":true}', true],
    ['{left:{item:int},right:{item:int},same:left==right}', '{"same":false}', true],
    ['{left:{item!:int},right:{item!:int},same:left==right}', '{"same":false}', false],
    ['{left:[...int],right:[...int],same:left==right}', '{"same":true}', true],
    ['{left:[...int],right:[...int],same:left==right}', '{"same":false}', false],
  ];
  for (const [shape, text, valid] of cases) {
    const schema = 'import "encoding/json"\n#Config:' + shape + '\n#Wrap:{doc!:json.Validate(#Config)}';
    const input = {doc: text};
    const source = schema + '\nx:#Wrap & ' + JSON.stringify(input);
    const official = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
    const model = load(schema);
    assert.equal(model.complete('#Wrap', input).ok, valid, source);
    const compiled = model.compile('#Wrap');
    assert.equal(compiled.check(input), valid, source);
    assert.equal(compiled.validate(input).ok, valid, source);
  }
});

test('live CUE match operators read supplied, computed, and indexed patterns', () => {
  const cases = [
    ['value!:string, pattern!:string, matched: value =~ pattern', [
      {value: 'abc', pattern: '^a'}, {value: 'abc', pattern: 'z'}, {value: 'Ω', pattern: '^\\p{Greek}$'},
      {value: 'name.example', pattern: '^[a-z][a-z0-9-]*(\\.[a-z0-9][a-z0-9-]*)*$'},
    ]],
    ['value!:string, pattern!:string, matched: value !~ pattern', [
      {value: 'abc', pattern: '^a'}, {value: 'abc', pattern: 'z'}, {value: '🙂', pattern: 'a|🙂'},
    ]],
    ['value!:string, prefix!:string, matched: value =~ ("^" + prefix)', [
      {value: 'abc', prefix: 'a'}, {value: 'abc', prefix: 'z'},
    ]],
    ['value!:string, options: {pattern!:string}, matched: value =~ options.pattern', [
      {value: 'abc', options: {pattern: 'b'}},
    ]],
    ['value!:string, key!:string, rules!:{[string]:string}, matched: value =~ rules[key]', [
      {value: 'abc', key: 'accepted', rules: {accepted: 'bc'}},
    ]],
    ['value!:string, pattern: *"^x"|string, matched: !(value =~ pattern)', [
      {value: 'x'}, {value: 'a'}, {value: 'a', pattern: '^a'},
    ]],
    ['value!:string, pattern!:string, matched: value =~ pattern == true', [
      {value: 'abc', pattern: 'b'},
    ]],
  ];
  for (const [fields, inputs] of cases) {
    const schema = '#Rule: {' + fields + '}';
    const model = load(schema);
    const validator = model.compile('#Rule');
    assert.match(model.types('#Rule').declaration, /"matched": boolean/);
    assert.throws(() => model.jsonSchema('#Rule'), error => error.diagnostic?.code === 'unsupported');
    for (const input of inputs) {
      const source = schema + '\nx: #Rule & ' + JSON.stringify(input);
      const official = reference(source, ['export', '-e', 'x', '-']);
      assert.equal(official.status, 0, source + '\n' + official.stderr);
      const expected = JSON.parse(official.stdout);
      const completed = model.complete('#Rule', input);
      assert.equal(completed.ok, true, source);
      assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), expected, source);
      assert.deepEqual(JSON.parse(load(source).exportJson('x')), expected, source);
      assert.equal(validator.check(expected), true, source);
      const wrong = {...expected, matched: !expected.matched};
      assert.equal(validator.check(wrong), false, source);
      assert.equal(validator.validate(wrong).error.code, 'conflict', source);
      assert.deepEqual(validator.validate(wrong).error.path, ['matched'], source);
      assert.equal(model.complete('#Rule', wrong).ok, false, source);
    }
  }
});

test('live CUE matches support UTF-8 byte patterns and reject misplaced or invalid operands', () => {
  const schema = '#Rule: {value!: string, pattern!: bytes, matched: value =~ pattern}';
  const source = schema + "\nx: #Rule & {value: \"π\", pattern: '^π$'}";
  const official = reference(source, ['export', '-e', 'x', '-']);
  assert.equal(official.status, 0, official.stderr);
  assert.deepEqual(JSON.parse(load(source).exportJson('x')), JSON.parse(official.stdout));
  const model = load(schema);
  const validator = model.compile('#Rule');
  const pattern = new TextEncoder().encode('^π$');
  assert.equal(model.complete('#Rule', {value: 'π', pattern}).value.matched, true);
  assert.equal(validator.check({value: 'π', pattern, matched: true}), true);
  assert.equal(validator.check({value: 'π', pattern, matched: false}), false);
  const invalid = {value: 'π', pattern: Uint8Array.of(255), matched: false};
  assert.equal(validator.check(invalid), false);
  assert.equal(validator.validate(invalid).error.code, 'type');

  for (const [fields, data] of [
    ['value!:string, pattern!:_, matched: true || (value =~ pattern)', {value: 'a', pattern: 1, matched: true}],
    ['value!:string, pattern!:string, matched: false && (value =~ pattern)', {value: 'a', pattern: '[', matched: false}],
    ['value!:_, pattern!:string, matched: value =~ pattern', {value: false, pattern: 'a', matched: false}],
    ['value!:string, key!:string, rules!:{[string]: string}, matched: value =~ rules[key]', {
      value: 'a', key: 'missing', rules: {other: 'a'}, matched: false,
    }],
  ]) {
    const schema = '#Rule: {' + fields + '}';
    const source = schema + '\nx: #Rule & ' + JSON.stringify(data);
    assert.notEqual(reference(source, ['export', '-e', 'x', '-']).status, 0, source);
    const model = load(schema);
    assert.equal(model.complete('#Rule', data).ok, false, source);
    const compiled = model.compile('#Rule');
    assert.equal(compiled.check(data), false, source);
    assert.deepEqual(compiled.validate(data).error.path, ['matched'], source);
  }
});

test('JSON final validation waits for both match operands before compiling a live pattern', () => {
  const schema = 'import "encoding/json"\n#Rule: {value:string, pattern:string, matched: value =~ pattern}\n'
    + '#Wrap: {doc!: json.Validate(#Rule)}';
  const model = load(schema);
  const validator = model.compile('#Wrap');
  for (const [data, valid] of [
    [{}, true],
    [{pattern: '[', matched: false}, true],
    [{value: 'abc', matched: false}, true],
    [{value: 'abc', pattern: '[', matched: false}, false],
    [{value: 'abc', pattern: '^a', matched: true}, true],
    [{value: 'abc', pattern: '^a', matched: false}, false],
  ]) {
    const input = {doc: JSON.stringify(data)};
    const source = schema + '\nx: #Wrap & ' + JSON.stringify(input);
    const official = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
    assert.equal(model.complete('#Wrap', input).ok, valid, source);
    assert.equal(validator.check(input), valid, source);
    assert.equal(validator.validate(input).ok, valid, source);
  }
});

test('JSON final comparison checks a resolved match before an incomplete comparison suffix', () => {
  for (const op of ['=~', '!~']) {
    for (const pattern of ['pattern', '"["']) {
      const schema = 'import "encoding/json"\n#Rule: {value:string, pattern:string, expected:bool, matched:'
        + ' value ' + op + ' ' + pattern + ' == expected}\n#Wrap: {doc!: json.Validate(#Rule)}';
      const model = load(schema);
      const validator = model.compile('#Wrap');
      for (const [data, valid] of [
        [{pattern: '['}, true],
        [{value: 'abc', pattern: '['}, false],
        [{value: 'abc', pattern: 'a'}, pattern === 'pattern'],
      ]) {
        const input = {doc: JSON.stringify(data)};
        const source = schema + '\nx: #Wrap & ' + JSON.stringify(input);
        const official = reference(source, ['export', '-e', 'x', '-']);
        assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
        assert.equal(model.complete('#Wrap', input).ok, valid, source);
        assert.equal(validator.check(input), valid, source);
        assert.equal(validator.validate(input).ok, valid, source);
      }
    }
  }
});

test('unary regex bounds resolve patterns in authored values, completion, and compiled validation', () => {
  const cases = [
    ['{pattern!:string, value!: =~pattern}', [
      {pattern: '^a', value: 'abc'}, {pattern: '^a', value: 'ba'}, {pattern: '^a', value: 1},
      {pattern: '[', value: 'a'}, {pattern: '^a'}, {value: 'a'}, {pattern: '^\\p{Greek}$', value: 'Ω'},
    ]],
    ['{prefix!:string, let P = "^" + prefix, value!: !~P & =~"z$"}', [
      {prefix: 'a', value: 'bz'}, {prefix: 'a', value: 'az'}, {prefix: 'a', value: 'b'},
    ]],
    ['{options!: {pattern!:string}, result!: {value!: =~options.pattern}}', [
      {options: {pattern: 'b'}, result: {value: 'abc'}}, {options: {pattern: '^b'}, result: {value: 'abc'}},
    ]],
    ['{key!:string, patterns!:{[string]:string}, value!: =~patterns[key]}', [
      {key: 'chosen', patterns: {chosen: 'b'}, value: 'abc'}, {key: 'missing', patterns: {other: 'b'}, value: 'abc'},
    ]],
    ['{pattern?:string, let Bound = !~pattern, value?: Bound}', [
      {}, {pattern: '['}, {pattern: 'a', value: 'b'}, {pattern: 'a', value: 'a'}, {value: 'b'},
    ]],
    ['{pattern: *"^a"|string, value!: =~pattern}', [
      {value: 'abc'}, {value: 'zzz'}, {pattern: '^z', value: 'zzz'},
    ]],
  ];
  for (const [shape, inputs] of cases) {
    const schema = '#Rule: ' + shape;
    const program = load(schema);
    const validator = program.compile('#Rule');
    assert.match(program.types('#Rule').declaration, /"value"\??: string/);
    assert.ok(program.types('#Rule').runtimeOnly.includes('computed field bounds'));
    assert.throws(() => program.jsonSchema('#Rule'), error => error.diagnostic?.code === 'unsupported');
    for (const input of inputs) {
      const source = schema + '\nx: #Rule & ' + JSON.stringify(input);
      const official = reference(source, ['export', '-e', 'x', '-']);
      const valid = official.status === 0;
      const evaluated = load(source).evaluate('x');
      const completion = program.complete('#Rule', input);
      assert.equal(evaluated.ok, valid, source + '\n' + official.stderr);
      assert.equal(completion.ok, valid, source);
      // compile() checks supplied values while completion may fill defaults.
      const concrete = valid ? JSON.parse(official.stdout) : input;
      if (valid) {
        assert.deepEqual(JSON.parse(JSON.stringify(evaluated.value)), concrete, source);
        assert.deepEqual(JSON.parse(JSON.stringify(completion.value)), concrete, source);
      }
      assert.equal(validator.check(concrete), valid, source);
      assert.equal(validator.validate(concrete).ok, valid, source);
    }
  }
});

test('CUE Final distinguishes an unresolved unary regex subject from a value that must match', () => {
  const cases = [
    ['{pattern:string, value: =~pattern}', [
      [{}, true], [{value: 1}, true], [{pattern: '['}, true], [{pattern: '^a'}, true],
      [{pattern: '[', value: 'a'}, false], [{pattern: '^a', value: 'a'}, true], [{pattern: '^a', value: 1}, false],
    ]],
    ['{pattern:_, value: int & !~pattern}', [
      [{pattern: '['}, false], [{pattern: 1}, true], [{pattern: 1, value: 2}, false],
    ]],
    ['{pattern?:string, value?: !~pattern}', [
      [{}, true], [{value: 'a'}, true], [{pattern: '['}, true],
      [{pattern: '^a', value: 'a'}, false], [{pattern: '^a', value: 'z'}, true],
    ]],
    ['{pattern:string, value!: !~pattern}', [
      [{pattern: '['}, false], [{pattern: '^a', value: 'z'}, true],
    ]],
  ];
  for (const [shape, inputs] of cases) {
    const schema = 'import "encoding/json"\n#Rule: ' + shape + '\n#Doc: {text!: json.Validate(#Rule)}';
    const program = load(schema);
    const validator = program.compile('#Doc');
    for (const [input, valid] of inputs) {
      const data = {text: JSON.stringify(input)};
      const source = schema + '\nx: #Doc & ' + JSON.stringify(data);
      const official = reference(source, ['export', '-e', 'x', '-']);
      assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
      assert.equal(program.complete('#Doc', data).ok, valid, source);
      assert.equal(validator.check(data), valid, source);
      assert.equal(validator.validate(data).ok, valid, source);
    }
  }
});

test('fixed negative unary regex bounds preserve matches in unions and intersections', () => {
  for (const expression of ['=~"^a$" | !~"^a$"', '=~"^a$" & !~"^a$"', '!~"^a$"', '!~"^(a|b)+$"']) {
    const schema = '#Rule: {value!: ' + expression + '}';
    const program = load(schema);
    for (const value of ['a', 'b', 'a\n', 'abba', 'é', 4]) {
      const input = {value};
      const source = schema + '\nx: #Rule & ' + JSON.stringify(input);
      const valid = reference(source, ['export', '-e', 'x', '-']).status === 0;
      assert.equal(program.complete('#Rule', input).ok, valid, source);
      assert.equal(program.compile('#Rule').check(input), valid, source);
    }
  }
});

test('a named JSON validation schema checks resolved regex constraints before applying data', () => {
  const cases = [
    ['[', 'value: "a" & =~pattern', {pattern: 'a'}, false],
    ['[', 'value: "b" & !~pattern', {pattern: 'a'}, false],
    ['[', 'matches: "a" =~ pattern', {pattern: 'a'}, false],
    ['[', 'value!: "a" & =~pattern', {pattern: 'a', value: 'a'}, false],
    ['[', 'value?: "a" & =~pattern', {pattern: 'a', value: 'a'}, true],
    ['^b', 'value!: "a" & =~pattern', {pattern: 'a', value: 'a'}, false],
    ['^a', 'value!: "a" & =~pattern', {pattern: 'a', value: 'a'}, true],
  ];
  for (const [pattern, constraint, input, namedValid] of cases) {
    const shape = '{pattern: *' + JSON.stringify(pattern) + ' | string, ' + constraint + '}';
    const schema = 'import "encoding/json"\n#Rule: ' + shape;
    const text = JSON.stringify(JSON.stringify(input));
    for (const [argument, valid] of [[shape, true], ['#Rule', namedValid]]) {
      const source = schema + '\nx: json.Validate(' + text + ', ' + argument + ')';
      const official = reference(source, ['export', '-e', 'x', '-']);
      assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
      if (valid || pattern !== '[') {
        assert.equal(load(source).evaluate('x').ok, valid, source);
      } else {
        assert.throws(() => load(source).evaluate('x'), error => {
          return error.diagnostic?.code === 'unsupported' && /RE2 expression/.test(error.diagnostic.message);
        }, source);
      }
    }
  }
});

test('arithmetic in live string interpolation uses CUE numeric spelling and lexical field paths', () => {
  const cases = [
    [String.raw`{n!:int, result:"x\(n+1)y"}`, [{n: 4}, {n: -5}]],
    [String.raw`{n!:number, result:"x\(n+0.20)y"}`, [{n: 1.2}, {n: 0}, {n: -0.2}, {n: 1e-7}]],
    [String.raw`{n!:number, result:"x\(n*3)y"}`, [{n: 1e-7}, {n: 1.234567}, {n: -1.5}]],
    [String.raw`{n!:int, result:"x\(n/3)y-\(div(n, 3))"}`, [{n: 1}, {n: -4}, {n: 9}]],
    [String.raw`{n!:number, result:"x\(-n)y"}`, [{n: 1.25}, {n: 0}, {n: -1.25}]],
    [String.raw`{parts!:[...string], result:"x\(len(parts)+2)y"}`, [{parts: []}, {parts: ['a', 'b']}]],
    [String.raw`{n!:number, node!:{m!:number, let Sum = n+m, result:"x\(Sum)y"}}`, [{n: 1.5, node: {m: 0.25}}]],
    [String.raw`{a!:string, b!:string, result:"x\(a+b)y-\(a)"}`, [{a: 'α', b: '🙂'}]],
    [String.raw`{index!:int, values!:[...int], result:"x\(values[index]+2)y"}`, [{index: 1, values: [9, 11]}]],
    [String.raw`{n:1.200, add!:number, result:"x\(n+add)y"}`, [{add: 0.2}]],
    [String.raw`{n: *1.20|number, result:"x\(n+0.2)y"}`, [{}, {n: 2}]],
  ];
  const run = (schema, data) => {
    const source = schema + '\nx: #Rule & ' + JSON.stringify(data);
    const expected = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(expected.status, 0, source + '\n' + expected.stderr);

    return {source, value: JSON.parse(expected.stdout)};
  };
  for (const [shape, inputs] of cases) {
    const schema = '#Rule:' + shape;
    const program = load(schema);
    const compiled = program.compile('#Rule');
    const types = program.types('#Rule');
    assert.match(types.declaration, /"result": string/);
    assert.ok(types.runtimeOnly.includes('computed field equality'));
    assert.throws(() => program.jsonSchema('#Rule'), error => error.diagnostic?.code === 'unsupported');
    for (const input of inputs) {
      const {source, value} = run(schema, input);
      const result = program.complete('#Rule', input);
      assert.equal(result.ok, true, source + '\n' + JSON.stringify(result));
      assert.deepEqual(JSON.parse(JSON.stringify(result.value)), value, source);
      assert.deepEqual(JSON.parse(load(source).exportJson('x')), value, source);

      const container = value.node ?? value;
      delete container.result;
      const {value: concrete} = run(schema, value);
      assert.equal(compiled.check(concrete), true, source + '\n' + JSON.stringify(compiled.validate(concrete)));
      (concrete.node ?? concrete).result += '!';
      assert.equal(compiled.check(concrete), false, source);
      assert.deepEqual(compiled.validate(concrete).error.path, value.node ? ['node', 'result'] : ['result'], source);
    }
  }
});

test('JSON Final preserves arithmetic interpolation spelling and checks definite operand failures', () => {
  const cases = [
    [String.raw`{n:number,m:number,result:"\(n*m)"}`, '{}', true],
    [String.raw`{n:number,m:number,result:"\(n*m)"}`, '{"n":1.20,"m":2.0,"result":"2.400"}', true],
    [String.raw`{n:number,m:number,result:"\(n*m)"}`, '{"n":1.20,"m":2.0,"result":"2.4"}', false],
    [String.raw`{n:number,m:number,result:"\(n*m)"}`, '{"n":1.20,"result":3}', true],
    [String.raw`{n:number,m:number,result:string & "\(n*m)"}`, '{"n":1.20,"result":3}', false],
    [String.raw`{n:int,m:int,result:"\(n + div(m, 0))"}`, '{"m":2}', false],
    [String.raw`{n:int,m:int,result:"\(n + div(m, 0))"}`, '{"n":1,"m":2,"result":"3"}', false],
  ];
  for (const [shape, text, valid] of cases) {
    const schema = 'import "encoding/json"\n#Rule:' + shape + '\n#Doc:{text!:json.Validate(#Rule)}';
    const input = {text};
    const source = schema + '\nx:#Doc & ' + JSON.stringify(input);
    const expected = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(expected.status === 0, valid, source + '\n' + expected.stderr);
    const program = load(schema);
    assert.equal(program.complete('#Doc', input).ok, valid, source);
    const compiled = program.compile('#Doc');
    assert.equal(compiled.check(input), valid, source);
    assert.equal(compiled.validate(input).ok, valid, source);
  }
});

test('arithmetic interpolation renders byte results through CUE string conversion', () => {
  const schema = String.raw`#Rule:{left!:bytes,right!:bytes,text:"\(left+right)"}`;
  const program = load(schema);
  const validator = program.compile('#Rule');
  for (const [cue, left, right] of [
    ["{left:'α',right:'β'}", [206, 177], [206, 178]],
    [String.raw`{left:'\xff',right:'x'}`, [255], [120]],
  ]) {
    const source = schema + '\nx: #Rule & ' + cue;
    const expected = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(expected.status, 0, expected.stderr);
    const value = JSON.parse(expected.stdout);
    const input = {left: Uint8Array.from(left), right: Uint8Array.from(right)};
    assert.equal(program.complete('#Rule', input).value.text, value.text, source);
    assert.equal(validator.check({...input, text: value.text}), true, source);
    assert.equal(validator.check({...input, text: value.text + '?'}), false, source);
  }
});

test('already concrete interpolation arithmetic preserves authored decimal spelling', () => {
  for (const shape of [
    String.raw`{n:[1.200],text:"\(n[0]*1.00)"}`,
    String.raw`{base:1.2,n:base+0.01,text:"\(n+0.5)"}`,
    String.raw`{n:1.200,m:n,text:"\(m+0.5)"}`,
  ]) {
    const source = '#Rule:' + shape + '\nx:#Rule';
    const expected = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(expected.status, 0, expected.stderr);
    assert.deepEqual(JSON.parse(load(source).exportJson('x')), JSON.parse(expected.stdout), source);
  }
});

test('live scalar strings calls share authored evaluation, completion, and compiled validation', () => {
  const cases = [
    ['raw!:string, value: s.TrimSpace(raw)', [{raw: '\u0085 \u2002hello\t'}, {raw: '\uFEFFa '}, {raw: ''}]],
    ['raw!:string, prefix!:string, value: s.TrimPrefix(raw,prefix)', [{raw: 'πhello', prefix: 'π'}, {raw: 'ab', prefix: 'z'}]],
    ['raw!:string, suffix!:string, value: s.TrimSuffix(raw,suffix)', [{raw: 'hello🙂', suffix: '🙂'}, {raw: 'a', suffix: ''}]],
    ['raw!:string, n!:int, value: s.Repeat(raw,n)', [{raw: 'é', n: 3}, {raw: '🙂', n: 0}, {raw: 'a', n: -1}]],
    ['raw!:string, old!:string, new!:string, n!:int, value: s.Replace(raw,old,new,n)', [
      {raw: '🙂é🙂', old: '', new: '|', n: -1}, {raw: 'aaab', old: 'a', new: 'Ω', n: 2},
    ]],
    ['raw!:string, sub!:string, value: s.Count(raw,sub)', [{raw: 'aaaa', sub: 'aa'}, {raw: '🙂é', sub: ''}]],
    ['raw!:string, sub!:string, value: s.Index(raw,sub)', [{raw: '🙂éa', sub: 'a'}, {raw: 'aa', sub: 'z'}]],
    ['raw!:string, sub!:string, value: s.LastIndex(raw,sub)', [{raw: 'x🙂xé', sub: 'x'}, {raw: 'x🙂xé', sub: ''}]],
    ['raw!:string, sub!:string, value: s.Contains(raw,sub)', [{raw: 'a🙂', sub: '🙂'}, {raw: 'z', sub: 'a'}]],
    ['raw!:string, sub!:string, value: s.HasPrefix(raw,sub)', [{raw: 'a🙂', sub: 'a'}, {raw: 'a🙂', sub: '🙂'}]],
    ['raw!:string, sub!:string, value: s.HasSuffix(raw,sub)', [{raw: 'a🙂', sub: '🙂'}, {raw: 'a🙂', sub: 'a'}]],
    ['raw!:string, n!:int, value: s.MinRunes(raw,n)', [{raw: '🙂é', n: 2}, {raw: '🙂é', n: 3}]],
    ['raw!:string, n!:int, value: s.MaxRunes(raw,n)', [{raw: '🙂é', n: 2}, {raw: '🙂é', n: 1}]],
    ['raw: *" default "|string, let Clean = s.TrimSpace(raw), value: Clean', [{}, {raw: ' custom '}]],
    ['raw!:string, parts!: [...string], value: s.Repeat(raw,len(parts))', [{raw: 'a', parts: ['x','y']}]],
    ['key!:string, texts!:{[string]:string}, value: s.TrimSpace(texts[key])', [
      {key: 'id', texts: {id: ' value '}}, {key: 'missing', texts: {id: ' value '}},
    ]],
  ];
  for (const [fields, inputs] of cases) {
    const schema = 'import s "strings"\n#Rule: {' + fields + '}';
    const program = load(schema);
    const compiled = program.compile('#Rule');
    assert.match(program.types('#Rule').declaration, /"value": (string|number|boolean)/);
    assert.throws(() => program.jsonSchema('#Rule'), error => error.diagnostic?.code === 'unsupported');
    for (const input of inputs) {
      const data = JSON.stringify(input).replaceAll('\u0085', '\\u0085').replaceAll('\uFEFF', '\\uFEFF');
      const source = schema + '\nx:#Rule & ' + data;
      const official = reference(source, ['export', '-e', 'x', '-']);
      const completed = program.complete('#Rule', input);
      const evaluated = load(source).evaluate('x');
      const valid = official.status === 0;
      assert.equal(completed.ok, valid, source + '\n' + official.stderr);
      assert.equal(evaluated.ok, valid, source + '\n' + official.stderr);
      if (!valid) {
        assert.equal(compiled.check({...input, value: ''}), false, source);
        continue;
      }

      const value = JSON.parse(official.stdout);
      assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), value, source);
      assert.deepEqual(JSON.parse(JSON.stringify(evaluated.value)), value, source);
      assert.equal(compiled.check(value), true, source);
      const bad = {...value};
      if (typeof value.value === 'string') bad.value += '!';
      else if (typeof value.value === 'number') bad.value += 1;
      else bad.value = !value.value;

      assert.equal(compiled.check(bad), false, source);
      assert.deepEqual(compiled.validate(bad).error.path, ['value'], source);
    }
  }
});

test('JSON Final handles partial strings calls, argument kinds, and intrinsic default errors', () => {
  const statements = [
    ['raw:string, n:number, value: strings.Repeat(raw,n)', [
      ['{}', true], ['{"n":-1}', true], ['{"n":1.0}', false], ['{"value":false}', true],
      ['{"n":-1,"raw":"x"}', false], ['{"raw":"é","n":2,"value":"éé"}', true],
      ['{"raw":"é","n":2,"value":"é"}', false],
    ]],
    ['raw:int, value: strings.TrimSpace(raw)', [['{}', false], ['{"raw":1}', false]]],
    ['raw?:string, value?: strings.TrimSpace(raw)', [
      ['{}', true], ['{"value":"x"}', true], ['{"raw":" x ","value":"x"}', true],
    ]],
    ['raw: *"x"|string, n: *-1|int, value: strings.Repeat(raw,n)', [
      ['{"n":2,"value":"xx"}', false],
    ]],
    ['raw:string, value: strings.Repeat(raw,int)', [
      ['{}', true], ['{"raw":"x"}', true], ['{"raw":"x","value":false}', true],
    ]],
    ['raw:string, value: strings.Repeat(raw,1|2)', [['{"raw":"x","value":false}', true]]],
    ['raw:string, value: strings.TrimPrefix(raw,string)', [['{}', true], ['{"value":false}', true]]],
    ['raw:string, value: strings.TrimPrefix(raw,1)', [['{}', false]]],
    ['raw:int, n:string, value: strings.Repeat(raw,len(n))', [['{}', true], ['{"n":"x"}', false]]],
    ['n:string, value: strings.TrimSpace(len(n))', [['{}', true], ['{"n":"x"}', false]]],
    ['raw:string|int, n:number, value: strings.Repeat(raw,n)', [
      ['{"n":1.0}', true], ['{"raw":"x","n":1.0}', false], ['{"raw":1,"n":1.0}', false],
    ]],
    ['raw:string|int, value: strings.Repeat(raw,1&2)', [['{}', false]]],
    ['raw?:string, n:number, value: strings.Repeat(raw,n)', [['{"n":1.0}', true], ['{"raw":"x","n":1.0}', false]]],
    ['index:int, items:[...string], value: strings.TrimSpace(items[index])', [
      ['{"items":[" a "]}', true], ['{"index":1,"items":[" a "]}', false],
    ]],
  ];
  for (const [fields, cases] of statements) {
    const schema = 'import ("strings"\n"encoding/json")\n#Rule: {' + fields + '}\n#Doc:{text!:json.Validate(#Rule)}';
    for (const [text, valid] of cases) {
      const input = {text};
      const source = schema + '\nx:#Doc & ' + JSON.stringify(input);
      const official = reference(source, ['export', '-e', 'x', '-']);
      assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
      const program = load(schema);
      const compiled = program.compile('#Doc');
      assert.equal(program.complete('#Doc', input).ok, valid, source);
      assert.equal(compiled.check(input), valid, source);
      assert.equal(compiled.validate(input).ok, valid, source);
    }
  }
});

test('field-supplied string validators share evaluation, completion, and compiled validation', () => {
  const cases = [
    ['prefix!:string, name!:s.HasPrefix(prefix)', [
      {prefix: 'π', name: 'πapp'}, {prefix: 'π', name: 'app'}, {prefix: '', name: ''},
      {prefix: 'a', name: 1}, {name: 'app'}, {prefix: 'a'},
    ]],
    ['opts!: {suffix!:string}, nested!: {name!: s.HasSuffix(opts.suffix)}', [
      {opts: {suffix: '🙂'}, nested: {name: 'ok🙂'}}, {opts: {suffix: '🙂'}, nested: {name: 'ok'}},
    ]],
    ['key!:string, patterns!: {[string]:string}, name!:s.Contains(patterns[key])', [
      {key: 'k', patterns: {k: '😀'}, name: 'a😀b'}, {key: 'k', patterns: {k: '😀'}, name: 'abc'},
      {key: 'missing', patterns: {k: 'a'}, name: 'a'},
    ]],
    ['parts!: [...string], let Minimum = s.MinRunes(len(parts)), name!: Minimum', [
      {parts: ['a','b'], name: 'é😀'}, {parts: ['a','b'], name: '😀'},
    ]],
    ['max!:int, name!: s.MaxRunes(max)', [
      {max: 2, name: 'e\u0301'}, {max: 1, name: 'e\u0301'}, {max: -1, name: ''},
    ]],
    ['prefix: *"api-"|string, name: (*"api-app" | string) & s.HasPrefix(prefix)', [
      {}, {name: 'api-b'}, {name: 'wrong'}, {prefix: 'host-', name: 'host-b'},
    ]],
    ['prefix?:string, name?:s.HasPrefix(prefix)', [
      {}, {prefix: 'a'}, {name: 'a'}, {prefix: 'a', name: 'a'},
    ]],
    ['min!:string, prefix!:string, name!: >=min & s.HasPrefix(prefix) & s.HasSuffix("z")', [
      {min: 'ab', prefix: 'a', name: 'acz'}, {min: 'ab', prefix: 'a', name: 'aaz'},
      {min: 'ab', prefix: 'a', name: 'bcz'}, {min: 'ab', prefix: 'a', name: 'aca'},
    ]],
  ];
  for (const [fields, inputs] of cases) {
    const schema = 'import s "strings"\n#Rule: {' + fields + '}';
    const program = load(schema);
    const validator = program.compile('#Rule');
    const types = program.types('#Rule');
    assert.match(types.declaration, /"name"\??:.*string/);
    assert.ok(types.runtimeOnly.includes('computed string constraints'));
    assert.throws(() => program.jsonSchema('#Rule'), error => error.diagnostic?.code === 'unsupported');
    for (const input of inputs) {
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const official = reference(source, ['export', '-e', 'x', '-']);
      const expected = official.status === 0;
      const evaluated = load(source).evaluate('x');
      const result = program.complete('#Rule', input);
      assert.equal(evaluated.ok, expected, source + '\n' + official.stderr);
      assert.equal(result.ok, expected, source);
      const concrete = expected ? JSON.parse(official.stdout) : input;
      if (expected) {
        assert.deepEqual(JSON.parse(JSON.stringify(evaluated.value)), concrete, source);
        assert.deepEqual(JSON.parse(JSON.stringify(result.value)), concrete, source);
      }

      assert.equal(validator.check(concrete), expected, source + '\n' + JSON.stringify(validator.validate(concrete)));
      assert.equal(validator.validate(concrete).ok, expected, source);
    }
  }
});

test('JSON Final preserves the type of partial strings validators before checking a concrete value', () => {
  const cases = [
    ['p:string, name:strings.HasPrefix(p)', [
      ['{}', true], ['{"name":8}', false], ['{"name":"x"}', true], ['{"p":"a"}', true],
      ['{"p":"a","name":"abc"}', true], ['{"p":"a","name":"bad"}', false],
    ]],
    ['p?:string, name?:strings.HasPrefix(p)', [
      ['{}', true], ['{"name":8}', true], ['{"name":"x"}', true], ['{"p":"a","name":8}', false],
    ]],
    ['p:string|int, name:strings.HasPrefix(p)', [
      ['{"name":8}', true], ['{"p":1}', true], ['{"p":1,"name":"abc"}', false],
    ]],
    ['p:int, name:strings.HasPrefix(p)', [
      ['{}', true], ['{"name":8}', false], ['{"name":"x"}', false], ['{"p":1}', true],
    ]],
    ['p:1, name:strings.HasPrefix(p)', [['{}', true], ['{"name":"x"}', false]]],
    ['max:number, name:strings.MaxRunes(max)', [
      ['{"max":1.0}', true], ['{"max":1.0,"name":"a"}', false],
      ['{"max":1,"name":"😀"}', true], ['{"max":-1,"name":""}', false],
    ]],
    ['p:*"a"|string, name!:"b" & strings.HasPrefix(p)', [['{"p":"b","name":"b"}', false]]],
    ['p:*"a"|string, name?:"b" & strings.HasPrefix(p)', [['{"p":"b","name":"b"}', true]]],
  ];
  for (const [fields, casesForSchema] of cases) {
    const schema = 'import ("strings"\n"encoding/json")\n#Rule: {' + fields + '}\n#Doc:{text!:json.Validate(#Rule)}';
    const program = load(schema);
    const compiled = program.compile('#Doc');
    for (const [text, valid] of casesForSchema) {
      const input = {text};
      const source = schema + '\nx:#Doc & ' + JSON.stringify(input);
      const official = reference(source, ['export', '-e', 'x', '-']);
      assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
      assert.equal(program.complete('#Doc', input).ok, valid, source);
      assert.equal(compiled.check(input), valid, source);
      assert.equal(compiled.validate(input).ok, valid, source);
    }
  }
});

test('JSON Final leaves string validator conjunctions provisional until expressions resolve', () => {
  const cases = [
    ['p?:string,n?:int,name:strings.HasPrefix(p) & strings.MinRunes(n)', [
      ['{"p":"a","name":"b"}', true], ['{"p":"a","n":1,"name":"b"}', false],
      ['{"p":"a","name":2}', false], ['{"name":2}', true],
      ['{"n":2,"name":"b"}', true], ['{"p":"b","n":1,"name":"b"}', true],
    ]],
    ['p:string,n:int,name:strings.HasPrefix(p) & strings.MinRunes(n)', [
      ['{"p":"a","name":"b"}', false], ['{"p":"a","name":"a"}', true], ['{"name":2}', false],
    ]],
    ['n?:int,name:strings.HasPrefix("a") & strings.MinRunes(n)', [
      ['{"name":"b"}', true], ['{"name":2}', false], ['{"name":"b","n":1}', false],
    ]],
    ['n?:int,name:strings.HasPrefix("a"),name:strings.MinRunes(n)', [
      ['{"name":"b"}', true], ['{"name":"b","n":1}', false],
    ]],
    ['p?:string,n?:string,name:strings.HasPrefix(p) & >=n', [
      ['{"name":"b","p":"a"}', true], ['{"name":"b","n":"c"}', false], ['{"name":"b","p":"a","n":"a"}', false],
    ]],
    ['p?:string,n?:string,name:strings.HasPrefix(p) & >=(n+"x")', [
      ['{"name":"b","p":"a"}', true], ['{"name":"b","n":"c"}', false], ['{"name":"b","p":"a","n":"a"}', false],
    ]],
    ['p?:string,n?:string,name:strings.HasPrefix(p) & =~n', [
      ['{"name":"b","p":"a"}', true], ['{"name":"b","n":"^a"}', false], ['{"name":"b","p":"a","n":"a"}', false],
    ]],
    ['p?:string,name:strings.HasPrefix(p) & =~"^a"', [['{"name":"b"}', false], ['{"name":"a"}', true]]],
    ['p?:string,name:strings.HasPrefix(p) & >"c"', [['{"name":"b"}', false], ['{"name":"d"}', true]]],
    ['n?:int,name:strings.HasPrefix("a") & strings.MinRunes(n) & "b"', [
      ['{"name":"b"}', true], ['{"name":"x"}', false],
    ]],
    ['p:string|int,n:number,name:strings.HasPrefix(p) & strings.MinRunes(n)', [
      ['{"n":1.0,"name":"b"}', false], ['{"n":1.0}', true], ['{"n":1,"name":"b"}', true],
    ]],
    ['p:string,q:string,name:strings.HasPrefix(p) & strings.TrimSpace(q)', [
      ['{"p":"a","name":"b"}', true], ['{"p":"a","q":"b","name":"b"}', false],
    ]],
    [String.raw`p:string,q:string,name:strings.HasPrefix(p) & "\(q)"`, [
      ['{"p":"a","name":"b"}', true], ['{"p":"a","q":"b","name":"b"}', false],
    ]],
    ['p:string,q:string,name:strings.HasPrefix(p) & (q=="x")', [
      ['{"p":"a","name":"b"}', true], ['{"p":"a","q":"b","name":"b"}', false],
    ]],
  ];
  for (const [fields, inputs] of cases) {
    const schema = 'import ("strings"\n"encoding/json")\n#Rule: {' + fields + '}\n#Doc:{text!:json.Validate(#Rule)}';
    const program = load(schema);
    const compiled = program.compile('#Doc');
    for (const [text, valid] of inputs) {
      const input = {text};
      const source = schema + '\nx:#Doc & ' + JSON.stringify(input);
      const expected = reference(source, ['export', '-e', 'x', '-']);
      assert.equal(expected.status === 0, valid, source + '\n' + expected.stderr);
      assert.equal(program.complete('#Doc', input).ok, valid, source);
      assert.equal(compiled.check(input), valid, source);
    }
  }
});

test('string tests retain provenance across independently authored struct conjuncts', () => {
  for (const shape of [
    '{name:strings.HasPrefix("a")} & {n?:int,name:strings.MinRunes(n)}',
    '{n?:int,name:strings.MinRunes(n)} & {name:strings.HasPrefix("a")}',
  ]) {
    const schema = 'import ("strings"\n"encoding/json")\n#Rule: ' + shape + '\n#Doc:{text!:json.Validate(#Rule)}';
    const program = load(schema);
    const compiled = program.compile('#Doc');
    for (const [text, valid] of [
      ['{"name":"b"}', true], ['{"name":"b","n":1}', false], ['{"name":"a","n":1}', true],
    ]) {
      const data = {text};
      const source = schema + '\nx:#Doc & ' + JSON.stringify(data);
      const official = reference(source, ['export', '-e', 'x', '-']);
      assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
      assert.equal(program.complete('#Doc', data).ok, valid, source);
      assert.equal(compiled.check(data), valid, source);
    }
  }
});

test('JSON Final reports validator groups requiring unmodeled branch-local checks', () => {
  const cases = [
    ['({name:strings.HasPrefix("a")} & {name:"b"}) & {n?:int,name:strings.MinRunes(n)}', '{}'],
    ['{n?:int,name:strings.HasPrefix("a") & strings.MinRunes(n) & =~"c"}', '{"name":"b"}'],
    ['{name:strings.HasPrefix("a") & =~"c"} & {n?:int,name:strings.MinRunes(n)}', '{"name":"b"}'],
  ];
  for (const [shape, text] of cases) {
    for (const argument of [shape, '#Rule']) {
      const source = 'import ("strings"\n"encoding/json")\n#Rule:' + shape +
        '\nx:json.Validate(' + JSON.stringify(text) + ',' + argument + ')';
      const official = reference(source, ['export', '-e', 'x', '-']);
      assert.equal(official.status, 0, source + '\n' + official.stderr);
      assert.throws(() => load(source), error => error.diagnostic?.code === 'unsupported', source);
    }
  }
});

test('live list length validators constrain authored and supplied lists', () => {
  const cases = [
    ['min!:int,xs!:L.MinItems(min)', [
      {min: 2, xs: []}, {min: 2, xs: [1, 'a']}, {min: -1, xs: []}, {min: 2, xs: 2}, {xs: []}, {min: 2},
    ]],
    ['max!:int,xs!:L.MaxItems(max)', [
      {max: 0, xs: []}, {max: 0, xs: [1]}, {max: -1, xs: []}, {max: 2, xs: [1, 2]},
    ]],
    ['limits!: {min!:int, max!:int}, node!: {xs!: [...string] & L.MinItems(limits.min) & L.MaxItems(limits.max)}', [
      {limits: {min: 1, max: 2}, node: {xs: ['a']}},
      {limits: {min: 1, max: 2}, node: {xs: []}},
      {limits: {min: 1, max: 2}, node: {xs: ['a', 'b', 'c']}},
      {limits: {min: 1, max: 2}, node: {xs: [1]}},
    ]],
    ['key!:string, limits!:{[string]:int}, let Cap = L.MaxItems(limits[key]), xs!:Cap', [
      {key: 'cap', limits: {cap: 1}, xs: [7]}, {key: 'cap', limits: {cap: 1}, xs: [7, 8]},
      {key: 'missing', limits: {cap: 1}, xs: []},
    ]],
    ['parts!: [...int], xs!: L.MinItems(len(parts)+1)', [
      {parts: [1, 2], xs: ['a', 'b', 'c']}, {parts: [1, 2], xs: ['a', 'b']},
    ]],
    ['max: *2|int, xs: (*[1, 2]|[...int]) & L.MaxItems(max)', [
      {}, {xs: [1, 2, 3]}, {max: 3, xs: [1, 2, 3]}, {max: 1, xs: [1]},
    ]],
    ['max?:int,xs?:L.MaxItems(max)', [
      {}, {max: -1}, {xs: []}, {max: 0, xs: []}, {max: 0, xs: [1]},
    ]],
    ['n!:int,xs!:L.MinItems(div(n,2)) & L.MaxItems(2)', [
      {n: 4, xs: [1, 2]}, {n: 4, xs: [1]}, {n: 4, xs: [1, 2, 3]}, {n: 6, xs: [1, 2]},
    ]],
    ['n!:int,xs!:L.MinItems(n/2)', [{n: 2, xs: [1]}, {n: 3, xs: [1, 2]}]],
  ];
  for (const [fields, inputs] of cases) {
    const schema = 'import L "list"\n#Rule: {' + fields + '}';
    const program = load(schema);
    const validator = program.compile('#Rule');
    const types = program.types('#Rule');
    assert.match(types.declaration, /"xs"\??:/);
    assert.ok(types.runtimeOnly.includes('list length bounds'));
    assert.throws(() => program.jsonSchema('#Rule'), error => error.diagnostic?.code === 'unsupported');
    for (const input of inputs) {
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const official = reference(source, ['export', '-e', 'x', '-']);
      const valid = official.status === 0;
      const result = program.complete('#Rule', input);
      const evaluated = load(source).evaluate('x');
      assert.equal(evaluated.ok, valid, source + '\n' + official.stderr);
      assert.equal(result.ok, valid, source + '\n' + JSON.stringify(result));
      const concrete = valid ? JSON.parse(official.stdout) : input;
      if (valid) {
        assert.deepEqual(JSON.parse(JSON.stringify(result.value)), concrete, source);
        assert.deepEqual(JSON.parse(JSON.stringify(evaluated.value)), concrete, source);
      }

      assert.equal(validator.check(concrete), valid, source + '\n' + JSON.stringify(validator.validate(concrete)));
      assert.equal(validator.validate(concrete).ok, valid, source);
    }
  }
});

test('JSON Final distinguishes list shape from live count completeness', () => {
  const cases = [
    ['n:int,xs:list.MinItems(n)', [
      ['{}', true], ['{"xs":[]}', true], ['{"xs":1}', false], ['{"n":2}', true],
      ['{"n":2,"xs":[1]}', false], ['{"n":2,"xs":[1,2]}', true],
    ]],
    ['n?:int,xs:list.MinItems(n)', [
      ['{"xs":1}', true], ['{"n":-1,"xs":[]}', true], ['{"n":1,"xs":[]}', false],
    ]],
    ['n:int,xs:[1,...int] & list.MinItems(n)', [
      ['{"n":2}', true], ['{"n":2,"xs":[1]}', false], ['{"n":2,"xs":[1,2]}', true],
    ]],
    ['n:number,xs:list.MinItems(n)', [
      ['{"n":1.0}', true], ['{"n":1.0,"xs":[]}', false],
    ]],
    ['n:string,xs:[...int] & list.MinItems(n)', [
      ['{}', false], ['{"n":"x"}', false], ['{"n":"x","xs":[1]}', false],
    ]],
    ['n:int,xs:list.MaxItems(n)', [['{"n":-1}', true], ['{"n":-1,"xs":[]}', false]]],
    ['n?:int,xs:[...int]&list.MinItems(2)&list.MaxItems(n)', [
      ['{"xs":[]}', true], ['{"n":1,"xs":[]}', false], ['{"n":3,"xs":[1,2]}', true],
    ]],
    ['n:int,m?:int,xs:list.MinItems(n)&list.MaxItems(m)', [
      ['{"n":2,"xs":[]}', true], ['{"n":2,"m":0}', true], ['{"n":2,"m":0,"xs":[]}', false],
    ]],
    ['n:int,xs:list.MinItems(n),observed:len(xs)', [
      ['{"n":2}', true], ['{"n":2,"observed":1}', true], ['{"n":2,"xs":[1,2],"observed":2}', true],
      ['{"n":2,"xs":[1,2],"observed":1}', false],
    ]],
  ];
  for (const [fields, inputs] of cases) {
    const schema = 'import ("list"\n"encoding/json")\n#Rule:{' + fields + '}\n#Doc:{text!:json.Validate(#Rule)}';
    const program = load(schema);
    const compiled = program.compile('#Doc');
    for (const [text, valid] of inputs) {
      const data = {text};
      const source = schema + '\nx:#Doc & ' + JSON.stringify(data);
      const official = reference(source, ['export', '-e', 'x', '-']);
      assert.equal(official.status === 0, valid, source + '\n' + official.stderr);
      assert.equal(program.complete('#Doc', data).ok, valid, source);
      assert.equal(compiled.check(data), valid, source);
      assert.equal(compiled.validate(data).ok, valid, source);
    }
  }
});

test('JSON Final keeps fixed list tests provisional beside unresolved live counts', () => {
  for (const [test, items] of [
    ['list.UniqueItems()', [1,1]],
    ['list.IsSortedStrings()', ['z','a']],
    ['list.Contains(1)', [2,3]],
    ['list.MatchN(2,int)', [1]],
  ]) {
    for (const count of ['n?:int', 'n:int']) {
      const schema = 'import ("list"\n"encoding/json")\n#Rule: {' + count +
        ',xs:list.MinItems(n) & ' + test + '}\n#Doc:{text!:json.Validate(#Rule)}';
      const program = load(schema);
      const compiled = program.compile('#Doc');
      for (const [data, valid] of [[{xs:items}, count.includes('?')], [{n:1,xs:items}, false]]) {
        const input = {text: JSON.stringify(data)};
        const source = schema + '\nx:#Doc & ' + JSON.stringify(input);
        const expected = reference(source, ['export', '-e', 'x', '-']);
        assert.equal(expected.status === 0, valid, source + '\n' + expected.stderr);
        assert.equal(program.complete('#Doc', input).ok, valid, source);
        assert.equal(compiled.check(input), valid, source);
        assert.equal(compiled.validate(input).ok, valid, source);
      }
    }
  }

  const schema = 'import ("list"\n"encoding/json")\n' +
    '#Rule:{n?:int,xs:[1,1] & list.MinItems(n) & list.UniqueItems()}';
  for (const [text, valid] of [['{}', true], ['{"n":2}', false]]) {
    const source = schema + '\nx:json.Validate(' + JSON.stringify(text) + ',#Rule)';
    assert.equal(reference(source, ['export', '-e', 'x', '-']).status === 0, valid, source);
    assert.equal(load(source).evaluate('x').ok, valid, source);
  }
});

test('live list bounds report unsupported when fixed tests can prune a provisional list alternative', () => {
  const shapes = [
    '{xs:list.UniqueItems() | [1,2]} & {n?:int,xs:list.MinItems(n)}',
    '{n?:int,xs:([1,1]|[2]) & list.UniqueItems() & list.MaxItems(n)}',
    '{n?:int,xs:((list.UniqueItems() & [1,1]) | [1,2]) & list.MinItems(n)}',
  ];
  for (const shape of shapes) {
    for (const argument of [shape, '#Rule']) {
      const text = JSON.stringify('{"xs":[1,1]}');
      const source = 'import ("list"\n"encoding/json")\n#Rule:' + shape +
        '\nx:json.Validate(' + text + ',' + argument + ')';
      const oracle = reference(source, ['export', '-e', 'x', '-']);
      assert.equal(oracle.status, 0, source + '\n' + oracle.stderr);
      assert.throws(() => load(source), error => error.diagnostic?.code === 'unsupported', source);
    }
  }
});

test('live list membership uses lexical data in evaluation, completion, and compilation', () => {
  const cases = [
    ['needle!:string, xs!: [...string] & L.Contains(needle)', [
      {needle: 'a', xs: ['a']}, {needle: 'b', xs: ['a']}, {needle: 'a', xs: []}, {xs: ['a']},
    ]],
    ['needle!: {name!:string, tags!:[...int]}, node!: {xs!: L.Contains(needle)}', [
      {needle: {name: 'a', tags: [1, 2]}, node: {xs: [{tags: [1, 2], name: 'a'}]}},
      {needle: {name: 'a', tags: [1, 2]}, node: {xs: [{tags: [2, 1], name: 'a'}]}},
      {needle: {name: 'a', tags: [1, 2]}, node: {xs: [{tags: [1, 2], name: 'a', extra: true}]}},
    ]],
    ['key!:string, catalog!:{[string]:string}, let Match = L.Contains(catalog[key]), xs!:Match', [
      {key: 'a', catalog: {a: 'b'}, xs: ['a', 'b']},
      {key: 'a', catalog: {a: 'b'}, xs: ['a']},
      {key: 'z', catalog: {a: 'b'}, xs: ['b']},
    ]],
    ['needle: *"a"|string, xs: (*["a"]|[...string]) & L.Contains(needle)', [
      {}, {xs: ['b']}, {needle: 'b', xs: ['b']}, {needle: 'b'},
    ]],
    ['parts!: [...string], xs!: L.Contains(len(parts)+1) & L.MinItems(2)', [
      {parts: ['a', 'b'], xs: [1, 3]}, {parts: ['a', 'b'], xs: [3]}, {parts: ['a', 'b'], xs: [2, 4]},
    ]],
    ['a!:number, b!:number, xs!: L.Contains(a) & L.Contains(b)', [
      {a: 3, b: 1.5, xs: [1.5, 3]}, {a: 3, b: 1.5, xs: [3]},
    ]],
    ['needle?:bool, xs?:L.Contains(needle)', [
      {}, {needle: true}, {xs: [true]}, {needle: false, xs: [false]},
    ]],
  ];
  for (const [fields, inputs] of cases) {
    const schema = 'import L "list"\n#Rule: {' + fields + '}';
    const program = load(schema);
    const validator = program.compile('#Rule');
    assert.ok(program.types('#Rule').runtimeOnly.includes('required list members'));
    assert.throws(() => program.jsonSchema('#Rule'), error => error.diagnostic?.code === 'unsupported');
    for (const input of inputs) {
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const official = reference(source, ['export', '-e', 'x', '-']);
      const valid = official.status === 0;
      const completed = program.complete('#Rule', input);
      const evaluated = load(source).evaluate('x');
      assert.equal(evaluated.ok, valid, source + '\n' + JSON.stringify(evaluated) + '\n' + official.stderr);
      assert.equal(completed.ok, valid, source + '\n' + JSON.stringify(completed) + '\n' + official.stderr);
      const concrete = valid ? JSON.parse(official.stdout) : input;
      if (valid) {
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), concrete, source);
        assert.deepEqual(JSON.parse(JSON.stringify(evaluated.value)), concrete, source);
      }

      assert.equal(validator.check(concrete), valid, source + '\n' + JSON.stringify(validator.validate(concrete)));
      assert.equal(validator.validate(concrete).ok, valid, source);
    }
  }
});

test('JSON Final resolves live list members and defers incomplete operands', () => {
  for (const fields of ['needle:_', 'needle:string', 'needle?:string', 'needle:string|int', 'needle:{tag!:string}']) {
    for (const input of [
      {xs: ['x']}, {xs: 42}, {needle: 'x', xs: []}, {needle: 'x', xs: ['x']},
      {needle: {tag: 'x'}, xs: [{tag: 'x'}]}, {needle: {tag: 'x'}, xs: [{tag: 'y'}]},
    ]) {
      const schema = 'import ("list"\n"encoding/json")\n#Rule:{' + fields + ', xs:list.Contains(needle)}';
      const source = schema + '\nx:json.Validate(' + JSON.stringify(JSON.stringify(input)) + ',#Rule)';
      const official = reference(source, ['export', '-e', 'x', '-']);
      const result = load(source).evaluate('x');
      assert.equal(result.ok, official.status === 0, source + '\n' + JSON.stringify(result) + '\n' + official.stderr);
    }
  }
});

test('JSON Final preserves list shape and distinguishes invalid live members from pending ones', () => {
  const cases = [
    ['n:int,xs:list.Contains(n),after:len(xs)', [
      {xs: [1], after: 999}, {xs: 1, after: 999}, {n: 1, xs: [1], after: 999}, {n: 1, xs: [1], after: 1},
    ]],
    ['n:string,xs:list.Contains(-n)', [{}, {n: 'x', xs: []}]],
    ['n:int,xs:list.Contains(n/0)', [{n: 1}, {n: 1, xs: []}]],
    ['n:int,xs:list.Contains(n+(1/0))', [{xs: []}]],
    ['n:int,xs:list.Contains(len(n))', [{n: 1, xs: []}]],
    ['arr:[...int],i:int,xs:list.Contains(arr[i])', [
      {arr: [1], xs: [1]}, {arr: [1], i: 0, xs: [1]}, {arr: [1], i: 1, xs: [1]}, {arr: [1], i: -1, xs: [1]},
    ]],
    ['obj:{},k:string,xs:list.Contains(obj[k])', [{obj: {}, k: 'x', xs: [1]}]],
  ];
  for (const [fields, inputs] of cases) {
    const schema = 'import ("list"\n"encoding/json")\n#Rule:{' + fields + '}';
    for (const input of inputs) {
      const source = schema + '\nx:json.Validate(' + JSON.stringify(JSON.stringify(input)) + ',#Rule)';
      const official = reference(source, ['export', '-e', 'x', '-']);
      const result = load(source).evaluate('x');
      assert.equal(result.ok, official.status === 0, source + '\n' + JSON.stringify(result) + '\n' + official.stderr);
    }
  }
});

test('JSON Final respects open lookup keys and list indexability before applying data', () => {
  const cases = [
    ['obj:{},k:string,xs:list.Contains(obj[k])', {obj: {x: 1}, k: 'y', xs: [1]}],
    ['n:int,xs:list.Contains(n),after:xs[0]', {}],
    ['n:int,xs:list.Contains(n),after:xs[0]', {n: 1, xs: [1], after: 1}],
    ['n:int,xs:[...int] & list.Contains(n),after:xs[0]', {n: 1, xs: [1], after: 1}],
  ];
  for (const [fields, input] of cases) {
    for (const named of [true, false]) {
      const rule = '{' + fields + '}';
      const schema = 'import ("list"\n"encoding/json")' + (named ? '\n#Rule:' + rule : '');
      const source = schema + '\nx:json.Validate(' + JSON.stringify(JSON.stringify(input)) + ',' + (named ? '#Rule' : rule) + ')';
      const official = reference(source, ['export', '-e', 'x', '-']);
      assert.equal(load(source).evaluate('x').ok, official.status === 0, source + '\n' + official.stderr);
    }
  }
});

test('JSON Final reports unsupported when a live membership validator supplies no indexable list', () => {
  const schema = 'import ("list"\n"encoding/json")';
  const rule = '{n:int,xs:list.Contains(n),after:xs[0]}';
  for (const [input, valid] of [[{n: 2}, false], [{n: 2, after: 999}, true]]) {
    const source = schema + '\nx:json.Validate(' + JSON.stringify(JSON.stringify(input)) + ',' + rule + ')';
    assert.equal(reference(source, ['export', '-e', 'x', '-']).status === 0, valid, source);
    const run = () => load(source).evaluate('x');
    try {
      const result = run();
      assert.equal(result.error?.code, 'unsupported', source + '\n' + JSON.stringify(result));
    } catch (error) {
      if (!error.diagnostic) throw error;

      assert.equal(error.diagnostic.code, 'unsupported', source);
    }
  }
});

test('live list membership preserves CUE numeric kinds and validation diagnostics', () => {
  const schema = 'import "list"\n#Rule:{needle!:number,xs!:list.Contains(needle)}';
  for (const data of ['{needle:1.0,xs:[1]}', '{needle:1,xs:[1.0]}', '{needle:1.0,xs:[1.0]}']) {
    const text = schema + '\nx:#Rule & ' + data;
    const official = reference(text, ['export', '-e', 'x', '-']);
    assert.equal(load(text).evaluate('x').ok, official.status === 0, text + '\n' + official.stderr);
  }

  const program = load('import "list"\n#Rule:{needle!:string,xs!:list.Contains(needle)}');
  const validator = program.compile('#Rule');
  const conflict = validator.validate({needle: 'x', xs: ['y']});
  assert.equal(conflict.error.code, 'conflict');
  assert.deepEqual(conflict.error.path, ['xs']);
  assert.ok(conflict.error.sources.length > 0);

  const large = {needle: 'x', xs: ['a'.repeat(250000), 'x']};
  assert.equal(validator.check(large), false);
  assert.equal(validator.validate(large).error.code, 'limit');
  assert.equal(program.complete('#Rule', large).error.code, 'limit');
});

test('live duration conversions derive configuration values from fields and selectors', () => {
  const cases = [
    ['timeout!:string,nanos:clock.ParseDuration(timeout),formatted:clock.FormatDuration(nanos)', [
      {timeout: '250ms'}, {timeout: '-1.000000001s'}, {timeout: '+0'}, {timeout: '1d'}, {},
      {timeout: '250ms', nanos: 1}, {timeout: '250ms', nanos: 250000000, formatted: '0.25s'},
    ]],
    ['settings!:{timeout!:string},node:{let Nanoseconds = clock.ParseDuration(settings.timeout),nanos:Nanoseconds}', [
      {settings: {timeout: '.25us'}}, {settings: {timeout: 'invalid'}}, {settings: {timeout: '1s'}, node: {nanos: 1}},
    ]],
    ['key!:string, catalog!:{[string]:int},formatted:clock["FormatDuration"](catalog[key])', [
      {key: 'fast', catalog: {fast: 1001}}, {key: 'fast', catalog: {slow: 1}},
      {key: 'fast', catalog: {fast: 1001}, formatted: '1001ns'},
    ]],
    ['timeout: *"500ms"|string,nanos:clock.ParseDuration(timeout)', [
      {}, {timeout: '1m'}, {timeout: '9223372036854775808ns'},
    ]],
    ['items!:[...string],formatted:clock.FormatDuration(len(items))', [
      {items: []}, {items: ['x', 'y']}, {items: ['x', 'y'], formatted: '3ns'},
    ]],
  ];
  for (const [fields, inputs] of cases) {
    const schema = 'import clock "time"\n#Rule: {' + fields + '}';
    const model = load(schema);
    const validator = model.compile('#Rule');
    assert.ok(model.types('#Rule').runtimeOnly.includes('computed field equality'));
    assert.throws(() => model.jsonSchema('#Rule'), error => error.diagnostic?.code === 'unsupported');
    for (const input of inputs) {
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const oracle = reference(source, ['export', '-e', 'x', '-']);
      const valid = oracle.status === 0;
      const evaluated = load(source).evaluate('x');
      const completed = model.complete('#Rule', input);
      assert.equal(evaluated.ok, valid, source + '\n' + oracle.stderr);
      assert.equal(completed.ok, valid, source + '\n' + JSON.stringify(completed) + '\n' + oracle.stderr);
      const concrete = valid ? JSON.parse(oracle.stdout) : input;
      if (valid) {
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), concrete, source);
        assert.deepEqual(JSON.parse(JSON.stringify(evaluated.value)), concrete, source);
      }
      assert.equal(validator.check(concrete), valid, source);
      assert.equal(validator.validate(concrete).ok, valid, source);
    }
  }
});

test('live duration conversions retain exact authored numbers and CUE Final argument kinds', () => {
  const cases = [
    ['n!:int,out:time.FormatDuration(n)', 'n:9223372036854775808'],
    ['n!:int,out:time.FormatDuration(n)', 'n:-9223372036854775809'],
    ['n!:int,out:time.FormatDuration(n)', 'n:18446744073709551616'],
    ['n!:number,out:time.FormatDuration(n)', 'n:1000.0'],
    ['text!:string,n:time.ParseDuration(text),out:time.FormatDuration(n)', 'text:"-9223372036854775808ns"'],
  ];
  for (const [schema, data] of cases) {
    const source = 'import "time"\n#Rule:{' + schema + '}\nx:#Rule & {' + data + '}';
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    if (oracle.status === 0) {
      const actual = load(source).exportJson('x');
      const officialFields = oracle.stdout.trim().slice(1, -1).split(',').map(field => field.replaceAll(/\s/g, '')).sort();
      assert.deepEqual(actual.slice(1, -1).split(','), officialFields, source);
    } else {
      assert.equal(load(source).evaluate('x').ok, false, source);
    }
  }

  const inputs = [
    ['text:string,n:time.ParseDuration(text)', [
      '{}', '{"n":42}', '{"n":"42"}', '{"text":"1ns","n":1}', '{"text":"1ns","n":1.0}', '{"text":"bad"}',
      '{"text":"9223372036854775807ns","n":9223372036854775807}',
    ]],
    ['text?:string,n:time.ParseDuration(text)', ['{}', '{"n":42}', '{"text":"1ns","n":1}']],
    ['n:number,text:time.FormatDuration(n)', ['{}', '{"n":1000,"text":"1µs"}', '{"n":1000.0}', '{"n":-9223372036854775808,"text":"-2562047h47m16.854775808s"}']],
    ['n:string,text:time.FormatDuration(n)', ['{}', '{"n":"1","text":"1ns"}']],
  ];
  for (const [fields, values] of inputs) {
    for (const json of values) {
      const source = 'import ("time"\n"encoding/json")\n#Rule:{' + fields + '}\nx:json.Validate(' + JSON.stringify(json) + ',#Rule)';
      const oracle = reference(source, ['export', '-e', 'x', '-']);
      const actual = load(source).evaluate('x');
      assert.equal(actual.ok, oracle.status === 0, source + '\n' + JSON.stringify(actual) + '\n' + oracle.stderr);
    }
  }
});

test('live duration conversion diagnostics agree with the compiled work budget', () => {
  const schema = 'import "time"\n#Rule:{text!:string,n:time.ParseDuration(text)}';
  const program = load(schema);
  const validator = program.compile('#Rule');
  const conflict = validator.validate({text: '1ms', n: 1});
  assert.equal(conflict.error.code, 'conflict');
  assert.deepEqual(conflict.error.path, ['n']);
  assert.ok(conflict.error.sources.some(span => schema.slice(span.start, span.end) === 'time.ParseDuration(text)'));

  const large = {text: '0.' + '0'.repeat(250000) + '1s', n: 0};
  assert.equal(validator.check(large), false);
  assert.equal(validator.validate(large).error.code, 'limit');
  assert.equal(program.complete('#Rule', {text: large.text}).error.code, 'limit');

  const exact = '9223372036854775807ns';
  assert.equal(validator.check({text: exact, n: Number.MAX_SAFE_INTEGER}), false);
  assert.equal(program.complete('#Rule', {text: exact}).error.code, 'unsupported');
});

test('JSON Final reports unsupported for fixed validators on a live duration conversion field', () => {
  for (const named of [false, true]) {
    const schema = '{n:int,out:time.FormatDuration(n)&time.Duration}';
    const preamble = 'import ("time"\n"encoding/json")\n' + (named ? '#Rule:' + schema + '\n' : '');
    const source = preamble + 'x:json.Validate("{\\"out\\":\\"bad\\"}",' + (named ? '#Rule' : schema) + ')';
    assert.equal(reference(source, ['export', '-e', 'x', '-']).status, 0, source);
    assert.throws(() => load(source).evaluate('x'), error => error.diagnostic?.code === 'unsupported', source);
  }
});

test('nested standard-library calls derive configuration in evaluation, completion, and compilation', () => {
  const cases = [
    ['timeout!:string, normalized:time.FormatDuration(time.ParseDuration(strings.TrimSpace(timeout)))', [
      {timeout: ' 0.25s '}, {timeout: ' -0.000000001s '}, {timeout: 'bad'}, {}, {timeout: '1s', normalized: '1000ms'},
      {timeout: '-9223372036854775808ns'},
    ]],
    ['settings!:{delay!:string},node:{normalized:time.FormatDuration(time.ParseDuration(settings.delay))}', [
      {settings: {delay: '1001ns'}}, {settings: {delay: 'bad'}}, {settings: {delay: '1s'}, node: {normalized: '1ms'}},
    ]],
    ['key!:string, values!:{[string]:string}, result:strings.Count(strings.TrimSpace(values[key]),strings.TrimSpace(key))', [
      {key: 'a', values: {a: ' aa '}}, {key: 'z', values: {a: 'a'}},
      {key: 'a', values: {a: ' aa '}, result: 1},
    ]],
    ['text: *" a "|string, let Trimmed = strings.TrimSpace(text), normalized:strings.Repeat(Trimmed,2)', [
      {}, {text: ' ø '}, {text: ' a ', normalized: ' a a '},
    ]],
    ['fields!:[...string],text:strings.Repeat("a",strings.Count(strings.TrimSpace(fields[0]),"a"))', [
      {fields: [' aa ']}, {fields: []}, {fields: [' aa '], text: 'a'},
    ]],
    ['prefix!:string, value!:strings.HasPrefix(strings.TrimSpace(prefix))', [
      {prefix: ' a ', value: 'abc'}, {prefix: ' a ', value: 'zab'}, {value: 'abc'},
    ]],
  ];
  for (const [fields, inputs] of cases) {
    const modules = ['time', 'strings'].filter(module => fields.includes(module + '.'));
    const schema = 'import (' + modules.map(module => JSON.stringify(module)).join('\n') + ')\n#Rule:{' + fields + '}';
    const model = load(schema);
    const validator = model.compile('#Rule');
    assert.throws(() => model.jsonSchema('#Rule'), error => error.diagnostic?.code === 'unsupported');
    for (const input of inputs) {
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const oracle = reference(source, ['export', '-e', 'x', '-']);
      const valid = oracle.status === 0;
      const evaluated = load(source).evaluate('x');
      const completed = model.complete('#Rule', input);
      assert.equal(evaluated.ok, valid, source + '\n' + JSON.stringify(evaluated) + '\n' + oracle.stderr);
      assert.equal(completed.ok, valid, source + '\n' + JSON.stringify(completed) + '\n' + oracle.stderr);
      const concrete = valid ? JSON.parse(oracle.stdout) : input;
      if (valid) {
        assert.deepEqual(JSON.parse(JSON.stringify(evaluated.value)), concrete, source);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), concrete, source);
      }
      assert.equal(validator.check(concrete), valid, source);
      assert.equal(validator.validate(concrete).ok, valid, source);
    }
  }
});

test('JSON Final distinguishes pending nested scalar arguments from concrete failures', () => {
  const cases = [
    ['raw:string,out:time.FormatDuration(time.ParseDuration(raw))',
      ['{}', '{"out":"bad"}', '{"out":4}', '{"raw":"1s","out":"1s"}', '{"raw":"bad"}', '{"raw":"-9223372036854775808ns","out":"-2562047h47m16.854775808s"}']],
    ['raw:string,out:strings.Repeat(strings.TrimSpace(raw),-1)',
      ['{}', '{"out":"bad"}', '{"raw":"x"}', '{"raw":"x","out":""}']],
    ['raw:string,out:strings.Repeat(strings.TrimSpace(raw),strings.Count(4,""))',
      ['{}', '{"out":"bad"}', '{"raw":"x"}', '{"raw":"x","out":""}']],
    ['num:int,out:time.FormatDuration(time.ParseDuration(num))',
      ['{}', '{"out":"bad"}', '{"num":4}']],
    ['raw:string,out:strings.HasPrefix(strings.TrimSpace(raw))',
      ['{}', '{"out":"x"}', '{"out":4}', '{"raw":" a ","out":"abc"}', '{"raw":" a ","out":"zzz"}']],
  ];
  for (const [fields, inputs] of cases) {
    for (const named of [true, false]) {
      const schema = '{' + fields + '}';
      const modules = ['time', 'strings'].filter(module => fields.includes(module + '.')).concat('encoding/json');
      const sourcePrefix = 'import (' + modules.map(module => JSON.stringify(module)).join('\n') + ')\n' +
        (named ? '#Rule:' + schema + '\n' : '');
      for (const input of inputs) {
        const source = sourcePrefix + 'x:json.Validate(' + JSON.stringify(input) + ',' + (named ? '#Rule' : schema) + ')';
        const oracle = reference(source, ['export', '-e', 'x', '-']);
        const actual = load(source).evaluate('x');
        assert.equal(actual.ok, oracle.status === 0, source + '\n' + JSON.stringify(actual) + '\n' + oracle.stderr);
      }
    }
  }
});

test('JSON Final reports unsupported for fixed built-in tests on a nested scalar call field', () => {
  const fields = '{n:int,out:strings.TrimSpace(time.FormatDuration(n))&time.Duration}';
  for (const named of [true, false]) {
    const preamble = 'import ("time"\n"strings"\n"encoding/json")\n' + (named ? '#Rule:' + fields + '\n' : '');
    const source = preamble + 'x:json.Validate("{\\"out\\":\\"bad\\"}",' + (named ? '#Rule' : fields) + ')';
    assert.equal(reference(source, ['export', '-e', 'x', '-']).status, 0, source);
    assert.throws(() => load(source).evaluate('x'), error => error.diagnostic?.code === 'unsupported', source);
  }
});

test('nested scalar calls share the compiled work budget and retain destination diagnostics', () => {
  const schema = 'import ("time"\n"strings")\n#Rule:{raw!:string,out:time.FormatDuration(time.ParseDuration(strings.TrimSpace(raw)))}';
  const model = load(schema);
  const validator = model.compile('#Rule');
  const conflict = validator.validate({raw: '250ms', out: '1s'});
  assert.equal(conflict.error.code, 'conflict');
  assert.deepEqual(conflict.error.path, ['out']);
  assert.ok(conflict.error.sources.some(span => schema.slice(span.start, span.end).startsWith('time.FormatDuration(')));

  const raw = '0.' + '0'.repeat(250000) + '1s';
  assert.equal(validator.check({raw, out: '0s'}), false);
  assert.equal(validator.validate({raw, out: '0s'}).error.code, 'limit');
  assert.equal(model.complete('#Rule', {raw}).error.code, 'limit');
});

test('field arithmetic and ordering bounds use live scalar call results', () => {
  const cases = [
    ['timeout!:string, twice:2*time.ParseDuration(strings.TrimSpace(timeout))', [
      {timeout: ' 250ms '}, {timeout: '-1ns'}, {timeout: '0'}, {timeout: 'bad'}, {}, {timeout: '1ns', twice: 3},
    ]],
    ['settings!:{timeout!:string},node:{let Nanoseconds=time.ParseDuration(settings.timeout),adj:10-Nanoseconds}', [
      {settings: {timeout: '4ns'}}, {settings: {timeout: '1s'}, node: {adj: 4}}, {settings: {timeout: 'bad'}},
    ]],
    ['timeout: *"400ms"|string, capped!: int & >=time.ParseDuration(timeout) & <=(2*time.ParseDuration(timeout))', [
      {capped: 400000000}, {capped: 800000000}, {capped: 399999999}, {capped: 800000001},
      {timeout: '8ns', capped: 9}, {timeout: 'bad', capped: 50},
    ]],
    ['prefix!:string, suffix!:string, out:strings.TrimSpace(prefix)+"."+strings.TrimSpace(suffix)', [
      {prefix: ' x ', suffix: ' ø '}, {prefix: ' a ', suffix: ' b ', out: 'ab'}, {prefix: ' x '},
    ]],
    ['text!:string, scale!:int, out:div(time.ParseDuration(text),scale)-strings.Count(text,"n")', [
      {text: '10ns', scale: 2}, {text: '1ns', scale: 0}, {text: '3ns', scale: 2, out: 3},
    ]],
    ['key!:string,values!:{[string]:string},out:strings.TrimSpace(values[key]) + "!", sorted!: >=(strings.TrimSpace(values[key])+"a")', [
      {key: 'b', values: {b: ' z '}, sorted: 'zb'}, {key: 'b', values: {b: ' z '}, sorted: 'z'},
      {key: 'missing', values: {b: ' z '}, sorted: 'zb'},
    ]],
  ];
  for (const [fields, inputs] of cases) {
    const modules = ['time', 'strings'].filter(module => fields.includes(module + '.'));
    const schema = 'import (' + modules.map(module => JSON.stringify(module)).join('\n') + ')\n#Rule:{' + fields + '}';
    const model = load(schema);
    const compiled = model.compile('#Rule');
    assert.throws(() => model.jsonSchema('#Rule'), error => error.diagnostic?.code === 'unsupported');
    for (const input of inputs) {
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const oracle = reference(source, ['export', '-e', 'x', '-']);
      const valid = oracle.status === 0;
      const evaluated = load(source).evaluate('x');
      const completed = model.complete('#Rule', input);
      assert.equal(evaluated.ok, valid, source + '\n' + JSON.stringify(evaluated) + '\n' + oracle.stderr);
      assert.equal(completed.ok, valid, source + '\n' + JSON.stringify(completed) + '\n' + oracle.stderr);
      const concrete = valid ? JSON.parse(oracle.stdout) : input;
      if (valid) {
        assert.deepEqual(JSON.parse(JSON.stringify(evaluated.value)), concrete, source);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), concrete, source);
      }
      assert.equal(compiled.check(concrete), valid, source + '\n' + JSON.stringify(compiled.validate(concrete)));
      assert.equal(compiled.validate(concrete).ok, valid, source);
    }
  }
});

test('live scalar calls retain exact arithmetic and distinguish pending operands in JSON Final', () => {
  const schema = 'import "time"\n#Rule:{raw!:string,out:time.ParseDuration(raw)-9223372036854775800}';
  const input = {raw: '9223372036854775807ns'};
  const model = load(schema);
  const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
  const oracle = reference(source, ['export', '-e', 'x', '-']);
  assert.equal(oracle.status, 0, oracle.stderr);
  const expected = JSON.parse(oracle.stdout);
  assert.equal(expected.out, 7);
  assert.equal(model.complete('#Rule', input).value.out, 7);
  assert.equal(model.compile('#Rule').check(expected), true);

  const cases = [
    ['raw:string,out:time.ParseDuration(raw)*2',
      ['{}', '{"out":"bad"}', '{"raw":"bad"}', '{"raw":"3ns","out":6}', '{"raw":"3ns","out":6.0}', '{"raw":"9223372036854775807ns","out":18446744073709551614}']],
    ['raw:string,out:div(time.ParseDuration(raw),0)', ['{}', '{"out":4}', '{"raw":"1s"}']],
    ['raw:string,out:int & >=time.ParseDuration(raw)', ['{}', '{"out":4}', '{"out":"bad"}', '{"raw":"5ns","out":4}']],
    ['raw:int,out:time.ParseDuration(raw)*2', ['{}', '{"out":4}', '{"raw":1}']],
    ['raw:string,out:strings.TrimSpace(raw)+"!"', ['{}', '{"out":4}', '{"raw":" hi ","out":"hi!"}', '{"raw":"hi","out":"bad"}']],
  ];
  for (const [fields, inputs] of cases) {
    for (const named of [true, false]) {
      const module = fields.includes('time.') ? 'time' : 'strings';
      const rule = '{' + fields + '}';
      const preamble = 'import (' + JSON.stringify(module) + '\n"encoding/json")\n' + (named ? '#Rule:' + rule + '\n' : '');
      for (const input of inputs) {
        const source = preamble + 'x:json.Validate(' + JSON.stringify(input) + ',' + (named ? '#Rule' : rule) + ')';
        const official = reference(source, ['export', '-e', 'x', '-']);
        const actual = load(source).evaluate('x');
        assert.equal(actual.ok, official.status === 0, source + '\n' + JSON.stringify(actual) + '\n' + official.stderr);
      }
    }
  }
});

test('arithmetic call operands share validation work and report a JSON Final validator boundary', () => {
  const schema = 'import "time"\n#Rule:{raw!:string,out:time.ParseDuration(raw)*2}';
  const model = load(schema);
  const compiled = model.compile('#Rule');
  const invalid = compiled.validate({raw: '250ms', out: 1});
  assert.equal(invalid.error.code, 'conflict');
  assert.deepEqual(invalid.error.path, ['out']);
  assert.ok(invalid.error.sources.some(span => schema.slice(span.start, span.end) === 'time.ParseDuration(raw)*2'));

  const raw = '0.' + '0'.repeat(250000) + '1s';
  assert.equal(compiled.check({raw, out: 0}), false);
  assert.equal(compiled.validate({raw, out: 0}).error.code, 'limit');
  assert.equal(model.complete('#Rule', {raw}).error.code, 'limit');

  for (const named of [true, false]) {
    const rule = '{n:int,out:(time.FormatDuration(n) + "") & time.Duration}';
    const source = 'import ("time"\n"encoding/json")\n' + (named ? '#Rule:' + rule + '\n' : '') +
      'x:json.Validate("{\\"out\\":\\"bad\\"}",' + (named ? '#Rule' : rule) + ')';
    assert.equal(reference(source, ['export', '-e', 'x', '-']).status, 0, source);
    assert.throws(() => load(source).evaluate('x'), error => error.diagnostic?.code === 'unsupported', source);
  }
});

test('supported scalar calls accept field arithmetic through evaluation, completion and compilation', () => {
  const cases = [
    ['raw!:string,retry:time.FormatDuration(2*time.ParseDuration(strings.TrimSpace(raw)))', [
      {raw: ' 250ms '}, {raw: ' -1ns '}, {raw: 'bad'}, {}, {raw: '1s', retry: '1s'},
    ]],
    ['cfg!:{raw!:string},node:{let Shifted=time.ParseDuration(cfg.raw)-9223372036854775800, text:time.FormatDuration(Shifted)}', [
      {cfg: {raw: '9223372036854775807ns'}}, {cfg: {raw: '9223372036854775808ns'}},
      {cfg: {raw: '9223372036854775807ns'}, node: {text: '8ns'}},
    ]],
    ['raw!:string,scale!:int,out:strings.Repeat(raw,div(scale,2)+1)', [
      {raw: 'x', scale: 4}, {raw: 'x', scale: -4}, {raw: 'x'}, {raw: 'x', scale: 4, out: 'xx'},
    ]],
    ['prefix!:string, suffix!:string,out!:strings.HasPrefix(strings.TrimSpace(prefix)+suffix)', [
      {prefix: ' ab ', suffix: '!', out: 'ab!c'}, {prefix: ' ab ', suffix: '!', out: 'abc'}, {suffix: '!', out: '!c'},
    ]],
    ['key!:string,values!:{[string]:int},prefix!:string, out:strings.Repeat(strings.TrimSpace(prefix)+"!",values[key]-1)', [
      {key: 'a', values: {a: 3}, prefix: ' ø '}, {key: 'missing', values: {a: 3}, prefix: 'ø'},
      {key: 'a', values: {a: 1}, prefix: 'ø', out: 'ø!'},
    ]],
    ['n!:int,out:time.FormatDuration(n/2)', [
      {n: 4}, {n: 5}, {n: 0},
    ]],
    ['raw!:string,out:"<" + time.FormatDuration(time.ParseDuration(raw)*2) + ">"', [
      {raw: '20ns'}, {raw: 'invalid'}, {raw: '20ns', out: '<20ns>'},
    ]],
  ];
  for (const [fields, inputs] of cases) {
    const modules = ['time', 'strings'].filter(module => fields.includes(module + '.'));
    const schema = 'import (' + modules.map(module => JSON.stringify(module)).join('\n') + ')\n#Rule:{' + fields + '}';
    const model = load(schema);
    const compiled = model.compile('#Rule');
    assert.throws(() => model.jsonSchema('#Rule'), error => error.diagnostic?.code === 'unsupported');
    for (const input of inputs) {
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const official = reference(source, ['export', '-e', 'x', '-']);
      const valid = official.status === 0;
      const evaluated = load(source).evaluate('x');
      const completed = model.complete('#Rule', input);
      assert.equal(evaluated.ok, valid, source + '\n' + JSON.stringify(evaluated) + '\n' + official.stderr);
      assert.equal(completed.ok, valid, source + '\n' + JSON.stringify(completed) + '\n' + official.stderr);
      const concrete = valid ? JSON.parse(official.stdout) : input;
      if (valid) {
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), concrete, source);
        assert.deepEqual(JSON.parse(JSON.stringify(evaluated.value)), concrete, source);
      }
      assert.equal(compiled.check(concrete), valid, source + '\n' + JSON.stringify(compiled.validate(concrete)));
      assert.equal(compiled.validate(concrete).ok, valid, source);
    }
  }
});

test('JSON Final distinguishes incomplete arithmetic call arguments from invalid ones', () => {
  const cases = [
    ['raw:string,out:time.FormatDuration(2*time.ParseDuration(raw))', [
      '{}', '{"out":3}', '{"raw":"bad"}', '{"raw":"4ns","out":"8ns"}',
    ]],
    ['n:int,out:time.FormatDuration(n/2)', ['{}', '{"out":"bad"}', '{"n":2,"out":"1ns"}', '{"n":2,"out":"0s"}']],
    ['n:int,out:time.FormatDuration(div(n,0))', ['{}', '{"out":"bad"}', '{"n":2}']],
    ['n:int,out:strings.HasPrefix(strings.Repeat("x",div(n,2)+1))', [
      '{}', '{"out":3}', '{"out":"abc"}', '{"out":"xxx","n":4}', '{"out":"xx", "n":4}',
    ]],
    ['n:int,out:time.FormatDuration(n-9223372036854775800)', [
      '{}', '{"n":9223372036854775807,"out":"7ns"}', '{"n":9223372036854775807.0,"out":"7ns"}',
    ]],
  ];
  for (const [fields, inputs] of cases) {
    const modules = ['time', 'strings'].filter(module => fields.includes(module + '.')).concat('encoding/json');
    for (const named of [true, false]) {
      const rule = '{' + fields + '}';
      const preamble = 'import (' + modules.map(module => JSON.stringify(module)).join('\n') + ')\n' +
        (named ? '#Rule:' + rule + '\n' : '');
      for (const input of inputs) {
        const source = preamble + 'x:json.Validate(' + JSON.stringify(input) + ',' + (named ? '#Rule' : rule) + ')';
        const official = reference(source, ['export', '-e', 'x', '-']);
        const actual = load(source).evaluate('x');
        assert.equal(actual.ok, official.status === 0, source + '\n' + JSON.stringify(actual) + '\n' + official.stderr);
      }
    }
  }
});

test('arithmetic call arguments share work limits and preserve the fixed-test Final boundary', () => {
  const schema = 'import "time"\n#Rule:{raw!:string,out:time.FormatDuration(time.ParseDuration(raw)*2)}';
  const model = load(schema);
  const compiled = model.compile('#Rule');
  const invalid = compiled.validate({raw: '250ms', out: '250ms'});
  assert.equal(invalid.error.code, 'conflict');
  assert.deepEqual(invalid.error.path, ['out']);
  assert.ok(invalid.error.sources.some(span => schema.slice(span.start, span.end) === 'time.FormatDuration(time.ParseDuration(raw)*2)'));

  const raw = '0.' + '0'.repeat(250000) + '1s';
  assert.equal(compiled.check({raw, out: '0s'}), false);
  assert.equal(compiled.validate({raw, out: '0s'}).error.code, 'limit');
  assert.equal(model.complete('#Rule', {raw}).error.code, 'limit');

  const fields = '{raw:string,out:strings.TrimSpace(raw+"") & time.Duration}';
  for (const named of [true, false]) {
    const source = 'import ("strings"\n"time"\n"encoding/json")\n' + (named ? '#Rule:' + fields + '\n' : '') +
      'x:json.Validate("{\\"out\\":\\"bad\\"}",' + (named ? '#Rule' : fields) + ')';
    assert.equal(reference(source, ['export', '-e', 'x', '-']).status, 0, source);
    assert.throws(() => load(source).evaluate('x'), error => error.diagnostic?.code === 'unsupported', source);
  }
});

test('live scalar calls in comparisons and logical predicates agree across evaluation paths', () => {
  const cases = [
    ['timeout!:string,budgetNs!:int,fits:time.ParseDuration(timeout)<=budgetNs', [
      {timeout: '250ms', budgetNs: 250000000}, {timeout: '250ms', budgetNs: 249999999},
      {timeout: 'bad', budgetNs: 1}, {timeout: '250ms'}, {timeout: '250ms', budgetNs: 1, fits: true},
    ]],
    ['raw!:string,enabled!:bool,ok:enabled && !strings.Contains(strings.TrimSpace(raw), " ")', [
      {raw: ' a ', enabled: true}, {raw: ' a b ', enabled: true}, {raw: ' a ', enabled: false},
      {raw: ' a ', enabled: true, ok: false},
    ]],
    ['cfg!:{delay!:string},node:{let Twice=2*time.ParseDuration(cfg.delay),ok:Twice-1==11}', [
      {cfg: {delay: '6ns'}}, {cfg: {delay: '5ns'}}, {cfg: {delay: 'invalid'}},
    ]],
    ['provided!:string, pattern!:string,match:strings.TrimSpace(provided)=~strings.TrimSpace(pattern)', [
      {provided: ' ab ', pattern: ' ^a '}, {provided: ' ba ', pattern: ' ^a '},
      {provided: 'x', pattern: '['}, {pattern: ' ^a '},
    ]],
    ['raw!:string,fits:time.ParseDuration(raw)-9223372036854775800<=7', [
      {raw: '9223372036854775807ns'}, {raw: '-9223372036854775808ns'}, {raw: '9223372036854775808ns'},
    ]],
    ['key!:string,vals!:{[string]:string},ok:strings.TrimSpace(vals[key])+key==strings.TrimSpace(key+"!")', [
      {key: 'a', vals: {a: 'a! '}}, {key: 'a', vals: {a: ' a'}}, {key: 'missing', vals: {a: 'a'}},
    ]],
    ['text: *" a "|string,ok: strings.TrimSpace(text)=="a" || strings.HasSuffix(text,"!")', [
      {}, {text: 'b!'}, {text: 'b'}, {text: ' a ', ok: false},
    ]],
  ];
  for (const [fields, inputs] of cases) {
    const modules = ['time', 'strings'].filter(module => fields.includes(module + '.'));
    const schema = 'import (' + modules.map(module => JSON.stringify(module)).join('\n') + ')\n#Rule:{' + fields + '}';
    const model = load(schema);
    const compiled = model.compile('#Rule');
    assert.throws(() => model.jsonSchema('#Rule'), error => error.diagnostic?.code === 'unsupported');
    for (const input of inputs) {
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const official = reference(source, ['export', '-e', 'x', '-']);
      const valid = official.status === 0;
      const evaluated = load(source).evaluate('x');
      const completed = model.complete('#Rule', input);
      assert.equal(evaluated.ok, valid, source + '\n' + JSON.stringify(evaluated) + '\n' + official.stderr);
      assert.equal(completed.ok, valid, source + '\n' + JSON.stringify(completed) + '\n' + official.stderr);
      const concrete = valid ? JSON.parse(official.stdout) : input;
      if (valid) {
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), concrete, source);
        assert.deepEqual(JSON.parse(JSON.stringify(evaluated.value)), concrete, source);
      }
      assert.equal(compiled.check(concrete), valid, source + '\n' + JSON.stringify(compiled.validate(concrete)));
      assert.equal(compiled.validate(concrete).ok, valid, source);
    }
  }
});

test('JSON Final distinguishes incomplete calls from invalid predicate operands', () => {
  const cases = [
    ['raw:string,ok:time.ParseDuration(raw)<=5', [
      '{}', '{"ok":1}', '{"raw":"bad"}', '{"raw":"5ns","ok":true}', '{"raw":"6ns","ok":true}', '{"raw":"6ns","ok":false}',
    ]],
    ['raw:string,ok:!strings.Contains(strings.TrimSpace(raw),"a")', [
      '{}', '{"ok":1}', '{"raw":" x ","ok":true}', '{"raw":" a ","ok":true}',
    ]],
    ['raw:string,ok:(time.ParseDuration(raw)+1)<=3', [
      '{}', '{"raw":"bad"}', '{"raw":"2ns","ok":true}', '{"raw":"3ns","ok":true}',
    ]],
    ['n:int,ok:time.ParseDuration(n)<=5', ['{}', '{"ok":false}', '{"n":1}']],
    ['raw:string,enabled:bool,ok:enabled && strings.Contains(raw,"x")', [
      '{}', '{"enabled":false,"ok":true}', '{"enabled":false,"ok":false}', '{"enabled":true,"raw":"x","ok":true}',
    ]],
    ['raw:string,pattern:string,ok:strings.TrimSpace(raw)=~strings.TrimSpace(pattern)', [
      '{}', '{"pattern":"["}', '{"raw":"x","pattern":"["}', '{"raw":" xa ","pattern":" ^x ","ok":true}',
    ]],
  ];
  for (const [fields, inputs] of cases) {
    const modules = ['time', 'strings'].filter(module => fields.includes(module + '.')).concat('encoding/json');
    for (const named of [true, false]) {
      const rule = '{' + fields + '}';
      const preamble = 'import (' + modules.map(module => JSON.stringify(module)).join('\n') + ')\n' +
        (named ? '#Rule:' + rule + '\n' : '');
      for (const input of inputs) {
        const source = preamble + 'x:json.Validate(' + JSON.stringify(input) + ',' + (named ? '#Rule' : rule) + ')';
        const official = reference(source, ['export', '-e', 'x', '-']);
        if (input === '{"raw":"x","pattern":"["}') {
          assert.notEqual(official.status, 0, source);
          assert.throws(() => load(source).evaluate('x'), error => error.diagnostic?.code === 'unsupported', source);
        } else {
          const actual = load(source).evaluate('x');
          assert.equal(actual.ok, official.status === 0, source + '\n' + JSON.stringify(actual) + '\n' + official.stderr);
        }
      }
    }
  }
});

test('predicates with scalar calls share bounded diagnostics and the Final fixed-test boundary', () => {
  const schema = 'import "time"\n#Rule:{raw!:string,out:time.ParseDuration(raw)<=1}';
  const model = load(schema);
  const compiled = model.compile('#Rule');
  const invalid = compiled.validate({raw: '1ns', out: false});
  assert.equal(invalid.error.code, 'conflict');
  assert.deepEqual(invalid.error.path, ['out']);
  assert.ok(invalid.error.sources.some(span => schema.slice(span.start, span.end) === 'time.ParseDuration(raw)<=1'));

  const raw = '0.' + '0'.repeat(250000) + '1s';
  assert.equal(compiled.check({raw, out: true}), false);
  assert.equal(compiled.validate({raw, out: true}).error.code, 'limit');
  assert.equal(model.complete('#Rule', {raw}).error.code, 'limit');

  const fields = '{raw:string,out:(strings.TrimSpace(raw)=="x") & time.Duration}';
  for (const named of [true, false]) {
    const source = 'import ("strings"\n"time"\n"encoding/json")\n' + (named ? '#Rule:' + fields + '\n' : '') +
      'x:json.Validate("{\\"out\\":\\"bad\\"}",' + (named ? '#Rule' : fields) + ')';
    assert.equal(reference(source, ['export', '-e', 'x', '-']).status, 0, source);
    assert.throws(() => load(source).evaluate('x'), error => error.diagnostic?.code === 'unsupported', source);
  }
});

test('live scalar calls render field interpolation in evaluation, completion and compilation', () => {
  const cases = [
    [String.raw`timeout!:string,label:"retry=\(time.FormatDuration(2*time.ParseDuration(timeout)))"`, [
      {timeout: '250ms'}, {timeout: '-1ns'}, {timeout: 'bad'}, {}, {timeout: '250ms', label: 'retry=250ms'},
    ]],
    [String.raw`raw!:string,label:"nanoseconds=\(time.ParseDuration(raw)); compare=\(time.ParseDuration(raw)-9223372036854775800)"`, [
      {raw: '9223372036854775807ns'}, {raw: '9223372036854775808ns'}, {raw: '-9223372036854775808ns'},
    ]],
    [String.raw`key!:string,lookup!:{[string]:string},label:"\(strings.TrimSpace(lookup[key]))?\(strings.HasPrefix(lookup[key],key))"`, [
      {key: 'a', lookup: {a: ' a '}}, {key: 'a', lookup: {a: 'a '}}, {key: 'missing', lookup: {a: 'a'}},
    ]],
    [String.raw`title: *" a "|string,node:{let clean = strings.TrimSpace(title),label:#"clean=\#(clean); count=\#(strings.Count(title,"a")+1)"#}`, [
      {}, {title: ' aa '}, {title: ' ø ', node: {label: 'clean=ø; count=2'}},
    ]],
    [String.raw`text!:string,ratio!:number,label:"\(strings.Count(text,"a") / ratio) :: \(text)"`, [
      {text: 'aaa', ratio: 2}, {text: 'a', ratio: 3}, {text: 'a', ratio: 0},
    ]],
    [String.raw`text!:string,label:"status=\(strings.HasSuffix(strings.TrimSpace(text),"!"))"`, [
      {text: ' x! '}, {text: ' x '}, {text: ' x ', label: 'status=true'},
    ]],
  ];
  for (const [fields, inputs] of cases) {
    const modules = ['time', 'strings'].filter(module => fields.includes(module + '.'));
    const schema = 'import (' + modules.map(module => JSON.stringify(module)).join('\n') + ')\n#Rule:{' + fields + '}';
    const model = load(schema);
    const compiled = model.compile('#Rule');
    assert.throws(() => model.jsonSchema('#Rule'), error => error.diagnostic?.code === 'unsupported');
    for (const input of inputs) {
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const official = reference(source, ['export', '-e', 'x', '-']);
      const valid = official.status === 0;
      const evaluated = load(source).evaluate('x');
      const completed = model.complete('#Rule', input);
      assert.equal(evaluated.ok, valid, source + '\n' + JSON.stringify(evaluated) + '\n' + official.stderr);
      assert.equal(completed.ok, valid, source + '\n' + JSON.stringify(completed) + '\n' + official.stderr);
      const concrete = valid ? JSON.parse(official.stdout) : input;
      if (valid) {
        assert.deepEqual(JSON.parse(JSON.stringify(evaluated.value)), concrete, source);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), concrete, source);
      }
      assert.equal(compiled.check(concrete), valid, source + '\n' + JSON.stringify(compiled.validate(concrete)));
      assert.equal(compiled.validate(concrete).ok, valid, source);
    }
  }
});

test('JSON Final distinguishes pending calls in interpolation from hard errors', () => {
  const cases = [
    [String.raw`raw:string,label:"retry=\(time.FormatDuration(time.ParseDuration(raw)*2))"`, [
      '{}', '{"label":4}', '{"raw":"bad"}', '{"raw":"250ms","label":"retry=500ms"}', '{"raw":"250ms","label":"retry=250ms"}',
    ]],
    [String.raw`raw?:string,label:"\(time.ParseDuration(raw)-1)"`, [
      '{}', '{"label":"bad"}', '{"raw":"1ns","label":"0"}', '{"raw":"2ns","label":"0"}',
    ]],
    [String.raw`n:int,label:"\(time.ParseDuration(n))"`, ['{}', '{"label":4}', '{"n":1}']],
    [String.raw`raw:string,label:"\(strings.TrimSpace(raw)) \(time.ParseDuration("bad"))"`, [
      '{}', '{"label":""}', '{"raw":"a"}',
    ]],
    [String.raw`n:int,label:"\(strings.Repeat("a",n))"`, [
      '{}', '{"label":"bad"}', '{"n":-1}', '{"n":2,"label":"aa"}', '{"n":2,"label":"a"}',
    ]],
    [String.raw`raw:string,label:"\(time.ParseDuration(raw)/2)"`, [
      '{"raw":"9223372036854775807ns","label":"4611686018427387903.5"}', '{"raw":"1ns","label":"0.5"}',
    ]],
  ];
  for (const [fields, inputs] of cases) {
    const modules = ['time', 'strings'].filter(module => fields.includes(module + '.')).concat('encoding/json');
    for (const named of [true, false]) {
      const rule = '{' + fields + '}';
      const preamble = 'import (' + modules.map(module => JSON.stringify(module)).join('\n') + ')\n' +
        (named ? '#Rule:' + rule + '\n' : '');
      for (const input of inputs) {
        const source = preamble + 'x:json.Validate(' + JSON.stringify(input) + ',' + (named ? '#Rule' : rule) + ')';
        const official = reference(source, ['export', '-e', 'x', '-']);
        const actual = load(source).evaluate('x');
        assert.equal(actual.ok, official.status === 0, source + '\n' + JSON.stringify(actual) + '\n' + official.stderr);
      }
    }
  }
});

test('scalar calls in interpolation share work limits and the JSON Final fixed-test boundary', () => {
  const schema = String.raw`import "time"
#Rule:{raw!:string,label:"ns=\(time.ParseDuration(raw))"}`;
  const model = load(schema);
  const compiled = model.compile('#Rule');
  const invalid = compiled.validate({raw: '1ns', label: 'ns=0'});
  assert.equal(invalid.error.code, 'conflict');
  assert.deepEqual(invalid.error.path, ['label']);
  assert.ok(invalid.error.sources.some(span => schema.slice(span.start, span.end) === String.raw`"ns=\(time.ParseDuration(raw))"`));

  const raw = '0.' + '0'.repeat(250000) + '1s';
  assert.equal(compiled.check({raw, label: 'ns=0'}), false);
  assert.equal(compiled.validate({raw, label: 'ns=0'}).error.code, 'limit');
  assert.equal(model.complete('#Rule', {raw}).error.code, 'limit');

  const fields = String.raw`{raw:string,label:"\(strings.TrimSpace(raw))" & time.Duration}`;
  for (const named of [true, false]) {
    const source = 'import ("strings"\n"time"\n"encoding/json")\n' + (named ? '#Rule:' + fields + '\n' : '') +
      'x:json.Validate("{\\"label\\":\\"bad\\"}",' + (named ? '#Rule' : fields) + ')';
    assert.equal(reference(source, ['export', '-e', 'x', '-']).status, 0, source);
    assert.throws(() => load(source).evaluate('x'), error => error.diagnostic?.code === 'unsupported', source);
  }
});

test('JSON Final defers an unrenderable value after an incomplete interpolation part', () => {
  const cases = [
    String.raw`{a:string,out:"\(strings.TrimSpace(a))/\(null)"}`,
    String.raw`{a:string,b:null,out:"\(strings.TrimSpace(a))/\(b)"}`,
    String.raw`{a:string,b:null,out:"\(b)/\(strings.TrimSpace(a))"}`,
    String.raw`{a:string,out:"\(strings.TrimSpace(a))/\(time.ParseDuration("bad"))"}`,
  ];
  for (const rule of cases) {
    for (const named of [false, true]) {
      const duration = rule.includes('time.') ? '\n"time"' : '';
      const preamble = 'import ("strings"\n"encoding/json"' + duration + ')\n' + (named ? '#Rule:' + rule + '\n' : '');
      for (const input of ['{}', '{"a":"x"}', '{"out":"x"}', '{"a":"x","out":"x"}']) {
        const source = preamble + 'x:json.Validate(' + JSON.stringify(input) + ',' + (named ? '#Rule' : rule) + ')';
        const official = reference(source, ['export', '-e', 'x', '-']);
        const actual = load(source).evaluate('x');
        assert.equal(actual.ok, official.status === 0, source + '\n' + JSON.stringify(actual) + '\n' + official.stderr);
      }
    }
  }
});

test('live JSON decoding agrees in authored evaluation, completion and compiled validation', () => {
  const cases = [
    ['', 'raw!:string,decoded:json.Unmarshal(raw)', [
      {raw: '{"retries":3,"options":{"enabled":true}}'},
      {raw: '{"a":1}', decoded: {}},
      {raw: '{"a":1}', decoded: {a: 1, extra: true}},
      {raw: '{"a":{"x":1}}', decoded: {a: {x: 1, y: 2}}},
      {raw: '{"a":1}', decoded: {a: 2}},
      {raw: '[1,2]', decoded: [1, 2, 3]},
      {raw: 'null'}, {raw: 'true'}, {raw: '0.25'}, {raw: '"text"'},
      {raw: '{"a":1,"a":2}'}, {raw: '{"a":1,"a":1}'}, {raw: '{"a":1.0,"a":1}'},
      {raw: '{"e\\u0301":1,"é":2}'}, {raw: '{"e\\u0301":1,"é":1}'},
      {raw: '{"a":'}, {raw: '1 2'}, {},
    ]],
    ['#Payload:{retries!:int,mode?:"safe" | "fast"}\n', 'raw!:string,decoded:json.Unmarshal(raw) & #Payload', [
      {raw: '{"retries":3}'}, {raw: '{"mode":"safe"}', decoded: {retries: 3}},
      {raw: '{"retries":"3"}'}, {raw: '{"retries":3,"mode":"invalid"}'},
      {raw: '{"retries":3,"extra":true}'}, {raw: '{"retries":3}', decoded: {mode: 'fast'}},
    ]],
    ['', 'key!:string, source!:{[string]:string}, node:{let Value=json.Unmarshal(source[key]),decoded:Value}', [
      {key: 'p', source: {p: '{"active":true}'}},
      {key: 'p', source: {p: 'broken'}},
      {key: 'p', source: {q: '{"active":true}'}},
    ]],
    ['', 'raw: *" 3 "|string,decoded:json.UnmarshalStream(strings.TrimSpace(raw))', [
      {}, {raw: '1\n{"v":[2,false]}\nnull'}, {raw: ' '}, {raw: '[1]\ninvalid'},
      {raw: '1\n2', decoded: [1, 2]}, {raw: '1\n2', decoded: [1, 2, 3]},
    ]],
    ['', 'raw!:string,decoded:json.UnmarshalStream(raw) & [...int]', [
      {raw: '1\n2'}, {raw: '1\ntrue'}, {raw: ''}, {raw: '1\n2', decoded: [1, 3]},
    ]],
  ];
  for (const [definitions, fields, inputs] of cases) {
    const schema = 'import ("encoding/json"' + (fields.includes('strings.') ? '\n"strings"' : '') + ')\n' +
      definitions + '#Rule:{' + fields + '}';
    const model = load(schema);
    const compiled = model.compile('#Rule');
    assert.ok(model.types('#Rule').runtimeOnly.includes('decoded JSON unification'));
    assert.throws(() => model.jsonSchema('#Rule'), error => error.diagnostic?.code === 'unsupported');
    for (const input of inputs) {
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const official = reference(source, ['export', '-e', 'x', '-']);
      const valid = official.status === 0;
      const evaluated = load(source).evaluate('x');
      const completed = model.complete('#Rule', input);
      assert.equal(evaluated.ok, valid, source + '\n' + JSON.stringify(evaluated) + '\n' + official.stderr);
      assert.equal(completed.ok, valid, source + '\n' + JSON.stringify(completed) + '\n' + official.stderr);
      const concrete = valid ? JSON.parse(official.stdout) : input;
      if (valid) {
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), concrete, source);
        assert.deepEqual(JSON.parse(JSON.stringify(evaluated.value)), concrete, source);
      }
      assert.equal(compiled.check(concrete), valid, source + '\n' + JSON.stringify(compiled.validate(concrete)));
      assert.equal(compiled.validate(concrete).ok, valid, source);
    }
  }
});

test('live JSON decoding preserves authored precision and defers incomplete inputs in JSON Final', () => {
  const schema = 'import "encoding/json"\n#Rule:{raw!:string,decoded:json.Unmarshal(raw)}';
  for (const data of ['9223372036854775807', '0.3333333333333333333333333333333333']) {
    const source = schema + '\nx:#Rule & {raw:' + JSON.stringify(data) + '}';
    const official = reference(source, ['export', '-e', 'x.decoded', '-']);
    assert.equal(official.status, 0, source + '\n' + official.stderr);
    assert.equal(load(source).exportJson('x'), '{"decoded":' + official.stdout.trim() + ',"raw":' + JSON.stringify(data) + '}', source);
  }

  for (const fn of ['Unmarshal', 'UnmarshalStream']) {
    for (const named of [true, false]) {
      const rule = '{raw:string,decoded:json.' + fn + '(raw)}';
      const schema = 'import "encoding/json"\n' + (named ? '#Rule:' + rule + '\n' : '');
      for (const input of [
        '{}', '{"decoded":3}', '{"raw":"wrong"}',
        '{"raw":"1","decoded":1.0}', '{"raw":"1.0","decoded":1.0}',
        JSON.stringify({raw: '{"a":1}', decoded: {b: 2}}),
        JSON.stringify({raw: '{"a":1}', decoded: {}}),
        '{"raw":"9223372036854775807","decoded":9223372036854775807}',
      ]) {
        const source = schema + 'x:json.Validate(' + JSON.stringify(input) + ',' + (named ? '#Rule' : rule) + ')';
        const official = reference(source, ['export', '-e', 'x', '-']);
        const actual = load(source).evaluate('x');
        assert.equal(actual.ok, official.status === 0, source + '\n' + JSON.stringify(actual) + '\n' + official.stderr);
      }
    }
  }
});

test('live JSON decoding rejects shared recursive closure it cannot model', () => {
  const cases = [
    ['raw!:string,out:json.Unmarshal(raw) & {port!:int}', {raw: '{"port":1,"extra":2}'}],
    ['raw!:string,out:json.Unmarshal(raw),out:{port!:int}', {raw: '{"port":1,"extra":2}'}],
    ['raw!:string,out:{port!:int},out:json.Unmarshal(raw)', {raw: '{"port":1,"extra":2}'}],
    ['a!:string,b!:string,out:json.Unmarshal(a) & json.Unmarshal(b)', {a: '{"a":1}', b: '{"b":2}'}],
  ];
  for (const [fields, data] of cases) {
    const schema = 'import "encoding/json"\n#Rule:{' + fields + '}';
    const source = schema + '\nx:#Rule & ' + JSON.stringify(data);
    const official = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(official.status, 0, source + '\n' + official.stderr);
    try {
      assert.equal(load(source).evaluate('x').error?.code, 'unsupported', source);
    } catch (error) {
      if (!error.diagnostic) throw error;

      assert.equal(error.diagnostic.code, 'unsupported', source);
    }
  }
});

test('live JSON decoding checks complete output, preserves source paths, and bounds work', () => {
  const schema = 'import "encoding/json"\n#Rule:{raw!:string,decoded:json.Unmarshal(raw)}';
  const model = load(schema);
  const compiled = model.compile('#Rule');
  const raw = '{"nested":{"a":1}}';
  assert.equal(model.complete('#Rule', {raw, decoded: {nested: {}}}).ok, true);
  assert.equal(compiled.check({raw, decoded: {nested: {}}}), false);
  const incorrect = compiled.validate({raw, decoded: {nested: {a: 2}}});
  assert.equal(incorrect.error.code, 'conflict');
  assert.deepEqual(incorrect.error.path, ['decoded']);
  assert.ok(incorrect.error.sources.some(span => schema.slice(span.start, span.end) === 'json.Unmarshal(raw)'));

  const large = '[' + '0,'.repeat(65000) + '0]';
  assert.equal(compiled.check({raw: large, decoded: []}), false);
  assert.equal(compiled.validate({raw: large, decoded: []}).error.code, 'limit');
  assert.equal(model.complete('#Rule', {raw: large}).error.code, 'limit');
});

test('live JSON decoding preserves named preflight and reports pending closure boundaries', () => {
  for (const [fields, input] of [
    ['raw:*"{}"|string,out:json.Unmarshal(raw),selected:out.x', {raw: '{"x":1}', out: {}, selected: 1}],
    ['raw:*"[]"|string,out:json.Unmarshal(raw),selected:out[0]', {raw: '[1]', selected: 1}],
    ['raw:*" "|string,out:json.UnmarshalStream(raw),selected:out[0]', {raw: '1', selected: 1}],
  ]) {
    for (const named of [false, true]) {
      const rule = '{' + fields + '}';
      const source = 'import "encoding/json"\n' + (named ? '#Rule:' + rule + '\n' : '') +
        'x:json.Validate(' + JSON.stringify(JSON.stringify(input)) + ',' + (named ? '#Rule' : rule) + ')';
      const official = reference(source, ['export', '-e', 'x', '-']);
      assert.equal(load(source).evaluate('x').ok, official.status === 0, source + '\n' + official.stderr);
    }
  }

  const schema = 'import "encoding/json"\n#Shape:{x?:int}\n';
  const cases = [
    ['#Rule:{raw:string,out:json.Unmarshal(raw)}\n', '#Rule', {out: [{x: 1}]}, false],
    ['#Rule:{raw:string,out:json.UnmarshalStream(raw)}\n', '#Rule', {out: {x: {y: 1}}}, false],
    ['#Rule:{raw:string,out:json.Unmarshal(raw)}\n', '#Rule', {out: [[1]]}, false],
    ['#Rule:{raw:string,out:json.Unmarshal(raw)}\n', '#Rule', {out: {x: [1]}}, false],
    ['#Rule:{raw:string,out:json.Unmarshal(raw) & #Shape}\n', '#Rule', {out: {extra: 1}}, true],
    ['', '{raw:string,out:json.Unmarshal(raw) & #Shape}', {out: {extra: 1}}, true],
  ];
  for (const [definition, rule, input, valid] of cases) {
    const source = schema + definition + 'x:json.Validate(' + JSON.stringify(JSON.stringify(input)) + ',' + rule + ')';
    assert.equal(reference(source, ['export', '-e', 'x', '-']).status === 0, valid, source);
    assert.throws(() => load(source).evaluate('x'), error => error.diagnostic?.code === 'unsupported', source);
  }

  const selector = 'import "encoding/json"\n#Rule:{raw!:string,out:json.Unmarshal(raw),selected:out.x}';
  const data = {raw: '{"x":1}'};
  const source = selector + '\nx:#Rule & ' + JSON.stringify(data);
  const official = reference(source, ['export', '-e', 'x', '-']);
  assert.equal(official.status, 0, source + '\n' + official.stderr);
  const model = load(selector);
  assert.equal(model.complete('#Rule', data).value.selected, 1);
  assert.throws(() => model.compile('#Rule'), error => error.diagnostic?.code === 'unsupported');
});

test('live JSON decoding accepts UTF-8 bytes and rejects malformed encodings explicitly', () => {
  const schema = 'import "encoding/json"\n#Rule:{raw!:bytes,out:json.Unmarshal(raw)}';
  const text = '{"name":"café","enabled":true}';
  const source = schema + '\nx:#Rule & {raw:\'' + text + '\'}';
  const official = reference(source, ['export', '-e', 'x', '-']);
  assert.equal(official.status, 0, source + '\n' + official.stderr);

  const model = load(schema);
  const raw = new TextEncoder().encode(text);
  const concrete = {...JSON.parse(official.stdout), raw};
  assert.deepEqual({...load(source).evaluate('x').value.out}, concrete.out);
  assert.deepEqual({...model.complete('#Rule', {raw}).value.out}, concrete.out);
  assert.equal(model.compile('#Rule').check(concrete), true);
  const invalid = new Uint8Array([34, 192, 128, 34]);
  assert.equal(model.complete('#Rule', {raw: invalid}).error.code, 'unsupported');
  assert.equal(model.compile('#Rule').validate({raw: invalid,out: 'x'}).error.code, 'unsupported');
});

test('live JSON marshaling agrees in authored evaluation, completion and compiled validation', () => {
  const cases = [
    ['src!:_,out:json.Marshal(src)', [
      {src: {z: 1, a: {b: 2, a: 3}}}, {src: {'2': 2, '10': 10}},
      {src: [0.25, -0.1, 8e-7, -1e-7, null, true]}, {src: '<>&\u2028\u2029\n'}, {src: null},
      {src: {z: 1, a: 2}, out: '{"a":2,"z":1}'}, {},
    ]],
    ['src!:[..._],out:json.MarshalStream(src)', [
      {src: [1, {z: 1, a: 2}, 'a\nb', null]}, {src: []}, {src: [1], out: '1'}, {src: '1'},
    ]],
    ['src: *3|int,out:json.Marshal(src)', [{}, {src: 8}, {src: 3, out: '3.0'}]],
    ['key!:string, cfg!:{[string]:_},nested:{let Raw=cfg[key],out:json.Marshal(Raw)}', [
      {key: 'p', cfg: {p: {z: 1, a: 2}}}, {key: 'p', cfg: {q: 3}},
    ]],
    ['src!:_,first:json.Marshal(src),second:json.Marshal(first)', [{src: {z: 1, a: 2}}]],
  ];
  for (const [fields, inputs] of cases) {
    const schema = 'import "encoding/json"\n#Rule:{' + fields + '}';
    const model = load(schema);
    const compiled = model.compile('#Rule');
    assert.ok(model.types('#Rule').runtimeOnly.includes('marshaled JSON equality'));
    assert.throws(() => model.jsonSchema('#Rule'), error => error.diagnostic?.code === 'unsupported');
    for (const input of inputs) {
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const official = reference(source, ['export', '-e', 'x', '-']);
      const valid = official.status === 0;
      const evaluated = load(source).evaluate('x');
      const completed = model.complete('#Rule', input);
      assert.equal(evaluated.ok, valid, source + '\n' + JSON.stringify(evaluated) + '\n' + official.stderr);
      assert.equal(completed.ok, valid, source + '\n' + JSON.stringify(completed) + '\n' + official.stderr);
      const concrete = valid ? JSON.parse(official.stdout) : input;
      if (valid) {
        assert.deepEqual(JSON.parse(JSON.stringify(evaluated.value)), concrete, source);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), concrete, source);
      }
      assert.equal(compiled.check(concrete), valid, source);
      assert.equal(compiled.validate(concrete).ok, valid, source);
    }
  }
});

test('live JSON marshaling preserves authored numbers and bytes', () => {
  const schema = 'import "encoding/json"\n#Rule:{src!:_,out:json.Marshal(src)}';
  const model = load(schema);
  for (const [operand, external] of [
    ["'\\xff\\x00'", new Uint8Array([255, 0])],
    ['[9223372036854775807,1.0,1e-400]', undefined],
    ['*[0.25,{"é":true}] | int', [0.25, {é: true}]],
  ]) {
    const source = schema + '\nx:#Rule & {src:' + operand + '}';
    const official = reference(source, ['export', '-e', 'x.out', '-']);
    assert.equal(official.status, 0, source + '\n' + official.stderr);
    const expected = JSON.parse(official.stdout);
    assert.equal(JSON.parse(load(source).exportJson('x')).out, expected, source);
    if (external !== undefined) {
      const completed = model.complete('#Rule', {src: external});
      assert.equal(completed.ok && completed.value.out, expected);
      assert.equal(model.compile('#Rule').check({src: external, out: expected}), true);
    }
  }
});

test('live JSON marshaling distinguishes incomplete operands from conflicts in JSON Final', () => {
  for (const fn of ['Marshal', 'MarshalStream']) {
    for (const [named, explicit] of [[false, false], [true, false], [true, true]]) {
      const rule = '{src:_,out:' + (explicit ? 'string & ' : '') + 'json.' + fn + '(src)}';
      const declaration = named ? '#Rule:' + rule + '\n' : '';
      const target = named ? '#Rule' : rule;
      for (const input of [
        {}, {out: 'unsettled'}, {out: 1}, {out: true}, {src: 'x'}, {src: [1]}, {src: [1], out: '[1]'}, {src: [1], out: '1\n'},
        {src: {z: 1, a: 2}, out: '{"z":1,"a":2}'},
      ]) {
        const source = 'import "encoding/json"\n' + declaration +
          'x:json.Validate(' + JSON.stringify(JSON.stringify(input)) + ',' + target + ')';
        const official = reference(source, ['export', '-e', 'x', '-']);
        const evaluated = load(source).evaluate('x');
        assert.equal(evaluated.ok, official.status === 0, source + '\n' + JSON.stringify(evaluated) + '\n' + official.stderr);
      }
    }
  }
});

test('live JSON marshaling distinguishes pending selectors from invalid named selectors', () => {
  for (const [selector, shape, inputs] of [
    ['.key', '_', [{}, {src: {}}, {src: {other: 1}}, {src: {key: 1}}, {src: 'bad'}]],
    ['[0]', '_', [{}, {src: [1]}, {src: 'bad'}]],
    ['.key', '*{}|_', [{}, {src: {key: 1}}]],
    ['[0]', '*[]|_', [{}, {src: [1]}]],
    ['.key', '{...}', [{}, {src: {}}, {src: {key: 1}}]],
    ['.key', '{[string]:_}', [{}, {src: {}}, {src: {key: 1}}]],
    ['[0]', '[..._]', [{}, {src: [1]}]],
  ]) {
    const rule = '{src:' + shape + ',out:json.Marshal(src' + selector + ')}';
    for (const named of [false, true]) {
      const schema = 'import "encoding/json"\n' + (named ? '#Rule:' + rule + '\n' : '');
      for (const input of inputs) {
        const source = schema + 'x:json.Validate(' + JSON.stringify(JSON.stringify(input)) + ',' + (named ? '#Rule' : rule) + ')';
        const official = reference(source, ['export', '-e', 'x', '-']);
        const evaluated = load(source).evaluate('x');
        assert.equal(evaluated.ok, official.status === 0, source + '\n' + JSON.stringify(evaluated) + '\n' + official.stderr);
      }
    }
  }
});

test('live JSON marshaling rejects ambiguous field order and reports validation provenance', () => {
  const schema = 'import "encoding/json"\n#Rule:{src!:_,out:json.Marshal(src)}';
  const model = load(schema);
  const compiled = model.compile('#Rule');
  const invalid = compiled.validate({src: {z: 1, a: 2}, out: '{"a":2,"z":1}'});
  assert.equal(invalid.error.code, 'conflict');
  assert.deepEqual(invalid.error.path, ['out']);
  assert.ok(invalid.error.sources.some(span => schema.slice(span.start, span.end) === 'json.Marshal(src)'));

  const shaped = schema.replace('src!:_', 'src!:{z!:int,a!:int}');
  const actual = load(shaped).complete('#Rule', {src: {a: 2, z: 1}});
  assert.equal(actual.error.code, 'unsupported');
  assert.throws(() => load(shaped).compile('#Rule'), error => error.diagnostic?.code === 'unsupported');

  const decoded = schema.replace('src!:_', 'raw!:string,src:json.Unmarshal(raw)');
  const official = reference(decoded + '\nx:#Rule & {raw:"{\\"z\\":1,\\"a\\":2}"}', ['export', '-e', 'x', '-']);
  assert.equal(official.status, 0, official.stderr);
  const completed = load(decoded).complete('#Rule', {raw: '{"z":1,"a":2}'});
  assert.equal(completed.ok && completed.value.out, JSON.parse(official.stdout).out);
  assert.throws(() => load(decoded).compile('#Rule'), error => error.diagnostic?.code === 'unsupported');

  const data = {src: 'x'.repeat(1_000_000), out: ''};
  assert.equal(compiled.check(data), false);
  assert.equal(compiled.validate(data).error.code, 'limit');
  assert.equal(model.complete('#Rule', {src: data.src}).error.code, 'limit');
});

test('live list slices agree in authored evaluation, completion and compiled validation', () => {
  for (const [fields, inputs] of [
    ['src!:[...int],out:src[:] & [..._]', [
      {src: [1,2]}, {src: [], out: []}, {src: [1,2], out: [1,2]}, {src: [1,2], out: [1,3]}, {src: 'bad'},
    ]],
    ['src:[1,...int],out:src[1:] & [..._]', [
      {}, {src: [1,2,3]}, {src: [1,2], out: [2]}, {src: [1,2], out: []},
    ]],
    ['src!:[...int],start!:int,end!:int,out:src[start:end] & [..._]', [
      {src: [1,2], start: 1, end: 2}, {src: [1,2], start: 2, end: 2}, {src: [1,2], start: 1, end: 3},
      {src: [1,2], start: 1, end: 2, out: [2]}, {src: [1,2], start: 2, end: 1}, {src: [1,2], start: -1, end: 0},
      {src: [1,2], start: 0.5, end: 1}, {src: [1,2], start: 0},
    ]],
    ['src!:[...int],start:*1|int,nested:{out:src[start:start+1] & [..._]}', [
      {src: [1,2]}, {src: [1,2], start: 0}, {src: [1,2], start: 2},
    ]],
    ['keys!:{[string]:[...int]},key!:string,out:keys[key][1:] & [..._]', [
      {keys: {p: [1,2]}, key: 'p'}, {keys: {p: [1,2]}, key: 'q'},
    ]],
    ['src!:[...[...int]],out:src[1:] & [..._]', [
      {src: [[1],[2,3]]}, {src: [[1],[2,3]], out: [[2,3]]}, {src: [[1],[2,3]], out: [[3,2]]},
    ]],
    ['src!:[...int],out:src[1:len(src)] & [..._]', [
      {src: [1,2,3]}, {src: [1]}, {src: []},
    ]],
  ]) {
    const schema = '#Rule:{' + fields + '}';
    const model = load(schema);
    const compiled = model.compile('#Rule');
    assert.ok(model.types('#Rule').runtimeOnly.includes('list slice equality'));
    assert.throws(() => model.jsonSchema('#Rule'), error => error.diagnostic?.code === 'unsupported');
    for (const input of inputs) {
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const oracle = reference(source, ['export', '-e', 'x', '-']);
      const valid = oracle.status === 0;
      const evaluated = load(source).evaluate('x');
      const completed = model.complete('#Rule', input);
      assert.equal(evaluated.ok, valid, source + '\n' + JSON.stringify(evaluated) + '\n' + oracle.stderr);
      assert.equal(completed.ok, valid, source + '\n' + JSON.stringify(completed) + '\n' + oracle.stderr);
      const data = valid ? JSON.parse(oracle.stdout) : input;
      if (valid) {
        assert.deepEqual(JSON.parse(JSON.stringify(evaluated.value)), data, source);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), data, source);
      }

      assert.equal(compiled.check(data), valid, source);
      assert.equal(compiled.validate(data).ok, valid, source);
    }
  }
});

test('JSON Final distinguishes unresolved live slice indexes from out-of-range indexes', () => {
  for (const fields of [
    'src:[...int],hi:int,out:src[:hi] & [..._]',
    'src!:[...int],lo!:int,hi!:int,out:src[lo:hi] & [..._]',
    'src:[...int],lo:int,out:src[lo:1] & [..._]',
    'src:[...int],lo:string,hi:int,out:src[lo:hi] & [..._]',
    'src:[...int],lo:int,hi:string,out:src[lo:hi] & [..._]',
    'src:[...int],lo:string|int,hi:int,out:src[lo:hi] & [..._]',
    'src:[...int],lo:int,hi:int|string,out:src[lo:hi] & [..._]',
    'src:[...int],lo:*1|int,hi:int,out:src[lo:hi] & [..._]',
    'src:[...int],hi:int,out:src[1:hi] & [..._]',
    'src:[...int],lo:int,hi:int,out:src[lo:hi] & [..._]',
  ]) {
    for (const named of [false, true]) {
      const rule = '{' + fields + '}';
      for (const input of [
        {}, {out: [1]}, {out: 1}, {src: [1]}, {src: [1], lo: 0, hi: 1}, {src: [1], lo: 0, hi: 2},
        {src: [1], lo: -1, hi: 1}, {src: [1], lo: 0, hi: 1, out: []}, {src: [1], lo: 0, hi: 1, out: [1]},
        {hi: -1}, {hi: 1}, {lo: 0}, {lo: 2},
      ]) {
        const source = 'import "encoding/json"\n' + (named ? '#Rule:' + rule + '\n' : '') +
          'x:json.Validate(' + JSON.stringify(JSON.stringify(input)) + ',' + (named ? '#Rule' : rule) + ')';
        const oracle = reference(source, ['export', '-e', 'x', '-']);
        const result = load(source).evaluate('x');
        assert.equal(result.ok, oracle.status === 0, source + '\n' + JSON.stringify(result) + '\n' + oracle.stderr);
      }
    }
  }
});

test('JSON Final checks selectors on the named schema slice before applying data', () => {
  for (const named of [true, false]) {
    const fields = '{src:[...int],lo:*0|int,hi:*0|int,out:src[lo:hi] & [..._],after:out[0]}';
    const source = 'import "encoding/json"\n' + (named ? '#Rule:' + fields + '\n' : '') +
      'x:json.Validate(' + JSON.stringify('{"src":[1,2],"lo":0,"hi":1}') + ',' + (named ? '#Rule' : fields) + ')';
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(oracle.status === 0, !named, oracle.stderr);
    assert.equal(load(source).evaluate('x').ok, !named, source);
  }
});

test('live list slices report destination diagnostics and reject unresolved closure explicitly', () => {
  const schema = '#Rule:{src!:[...int],hi!:int,out:src[:hi] & [..._]}';
  const model = load(schema);
  const validator = model.compile('#Rule');
  const failure = validator.validate({src: [1,2], hi: 3, out: [1,2]});
  assert.equal(failure.error.code, 'conflict');
  assert.deepEqual(failure.error.path, ['out']);
  assert.ok(failure.error.sources.some(span => schema.slice(span.start, span.end) === 'src[:hi]'));

  const src = Array(75000).fill(1);
  const oversized = {src, hi: src.length, out: src};
  assert.equal(validator.check(oversized), false);
  assert.equal(validator.validate(oversized).error.code, 'limit');
  assert.deepEqual(validator.validate(oversized).error.path, ['out']);

  const wildcard = load('#Rule:{src!:[..._],lo!:_,out:src[lo:1] & [..._]}').compile('#Rule');
  assert.equal(wildcard.validate({src: [1], lo: 0.1, out: []}).error.code, 'unsupported');

  const bare = '#Rule:{src!:[...int],out:src[:]}';
  assert.throws(() => load(bare).compile('#Rule'), error => error.diagnostic?.code === 'unsupported');
  assert.equal(load(bare).complete('#Rule', {src: [1]}).error.code, 'unsupported');
  const structs = '#Rule:{src!:[...{x!:int}],out:src[:] & [..._]}';
  assert.equal(load(structs).complete('#Rule', {src: [{x: 1}]}).error.code, 'unsupported');

  const forFinal = 'import "encoding/json"\nx:json.Validate(' + JSON.stringify('{"src":[1,2]}') +
    ',{src:[...int],out:src[:] & [..._]})';
  assert.throws(() => load(forFinal), error => error.diagnostic?.code === 'unsupported');
});

test('live Split and Runes agree in evaluation, completion and compiled validation', () => {
  for (const [fields, inputs] of [
    ['raw!:string,sep!:string,out:strings.Split(raw,sep)', [
      {raw: 'a,β,,', sep: ','}, {raw: 'a::b::::', sep: '::'}, {raw: '', sep: ','}, {raw: '', sep: ''},
      {raw: 'a💫e\u0301', sep: ''}, {raw: 'split me', sep: '\u0000'}, {raw: 'same', sep: 'same'},
      {raw: 'a,b', sep: ',', out: ['a','b']}, {raw: 'a,b', sep: ',', out: ['b','a']},
      {raw: 'a,b', sep: ',', out: ['a']}, {raw: 'a,b', sep: ',', out: ['a','b','']}, {raw: 'missing separator'},
    ]],
    ['raw!:string,out:strings.Runes(raw)', [
      {raw: 'a💫é'}, {raw: ''}, {raw: '🇺🇳'}, {raw: 'a💫é', out: [97,128171,233]},
      {raw: 'a💫é', out: [97,55357,233]}, {raw: 'a', out: ['a']},
    ]],
    ['raw:*"alpha,beta"|string,out:strings.Split(raw,",") & [string,...string]', [
      {}, {raw: 'x,y'}, {raw: 'x,y', out: ['x','y']},
    ]],
    ['raw!:string,sep!:string,sub:{let Parts=strings.Split(strings.TrimSpace(raw),sep),out:Parts,first:out[0]}', [
      {raw: ' a,b ', sep: ','}, {raw: '💫', sep: ''}, {raw: '', sep: ','},
    ]],
    ['raw!:string,suffix!:string,out:strings.Runes(raw+suffix)', [
      {raw: 'a', suffix: '💫'}, {raw: '', suffix: '\u0000'}, {raw: 'raw', suffix: 1},
    ]],
  ]) {
    const schema = 'import "strings"\n#Rule:{' + fields + '}';
    const model = load(schema);
    const compiled = model.compile('#Rule');
    assert.ok(model.types('#Rule').runtimeOnly.includes('string list equality'));
    assert.throws(() => model.jsonSchema('#Rule'), error => error.diagnostic?.code === 'unsupported');
    for (const input of inputs) {
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const oracle = reference(source, ['export', '-e', 'x', '-']);
      const valid = oracle.status === 0;
      const evaluated = load(source).evaluate('x');
      const completed = model.complete('#Rule', input);
      assert.equal(evaluated.ok, valid, source + '\n' + JSON.stringify(evaluated) + '\n' + oracle.stderr);
      assert.equal(completed.ok, valid, source + '\n' + JSON.stringify(completed) + '\n' + oracle.stderr);
      const data = valid ? JSON.parse(oracle.stdout) : input;
      if (valid) {
        assert.deepEqual(JSON.parse(JSON.stringify(evaluated.value)), data, source);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), data, source);
      }

      assert.equal(compiled.check(data), valid, source);
      assert.equal(compiled.validate(data).ok, valid, source);
    }
  }
});

test('JSON Final distinguishes pending string lists, argument conflicts and invalid indexes', () => {
  const cases = [
    ['raw:_,sep:_,out:strings.Split(raw,sep)', [
      {}, {out: true}, {raw: 'a', out: [42]}, {raw: 1}, {sep: 1},
      {raw: 'a,b', sep: ',', out: ['a','b']}, {raw: 'a,b', sep: ',', out: ['b','a']},
    ]],
    ['raw:string,sep:int,out:strings.Split(raw,sep)', [{}, {raw: 'a'}, {sep: 1}]],
    ['raw:_,out:strings.Runes(raw)', [{}, {out: true}, {raw: 1}, {raw: '💫', out: [128171]}, {raw: '💫', out: [1]}]],
    ['raw:_,sep:_,out:strings.Split(strings.TrimSpace(raw),sep)', [
      {}, {raw: 'x'}, {raw: 1}, {sep: 1}, {raw: 'x', sep: 1}, {raw: ' x ', sep: ',', out: ['x']},
    ]],
    ['raw:_,sep:_,out:strings.Split(raw,sep) & list.MinItems(2)', [
      {}, {out: [1]}, {out: ['a']}, {raw: 'a', sep: ','}, {raw: 'a,b', sep: ','},
    ]],
    ['raw:_,sep:_,out:strings.Split(raw,sep) & list.UniqueItems()', [
      {out: ['a','a']}, {raw: 'a,a', sep: ','}, {raw: 'a,b', sep: ','},
    ]],
    ['raw:string,sep:string,out:strings.Split(raw,sep) & list.Contains(sep),first:out[0]', [
      {}, {raw: 'a'}, {sep: ','}, {raw: ',a', sep: ','}, {raw: 'a', sep: ''}, {raw: 'a,', sep: ','},
    ]],
    ['raw:*""|string,out:strings.Split(raw,""),first:out[0]', [{}, {raw: 'a'}, {raw: ''}]],
    ['raw:*""|string,out:strings.Split(raw,""),alias:out,first:alias[0]', [{}, {raw: 'a'}, {raw: ''}]],
    ['raw:*""|string,out:strings.Runes(raw),alias:out & [...int],first:alias[0]', [{}, {raw: 'a'}]],
    ['raw!:string,sep!:string,out:strings.Split(raw,sep),first:out[0]', [
      {raw: '', sep: ''}, {raw: '', sep: ','}, {raw: 'a', sep: '', first: 'a'}, {raw: 'a', sep: '', first: 'b'},
    ]],
  ];
  for (const [fields, inputs] of cases) {
    for (const named of [false, true]) {
      const rule = '{' + fields + '}';
      for (const input of inputs) {
        const imports = 'import ("encoding/json"\n"strings"' + (fields.includes('list.') ? '\n"list"' : '') + ')\n';
        const source = imports + (named ? '#Rule:' + rule + '\n' : '') +
          'x:json.Validate(' + JSON.stringify(JSON.stringify(input)) + ',' + (named ? '#Rule' : rule) + ')';
        const oracle = reference(source, ['export', '-e', 'x', '-']);
        const actual = load(source).evaluate('x');
        assert.equal(actual.ok, oracle.status === 0, source + '\n' + JSON.stringify(actual) + '\n' + oracle.stderr);
      }
    }
  }
});

test('compiled string lists preserve destination diagnostics and share work limits', () => {
  const schema = 'import "strings"\n#Rule:{raw!:string,out:strings.Split(raw,"")}';
  const model = load(schema);
  const validator = model.compile('#Rule');
  const wrong = validator.validate({raw: 'ab', out: ['b','a']});
  assert.equal(wrong.error.code, 'conflict');
  assert.deepEqual(wrong.error.path, ['out']);
  assert.ok(wrong.error.sources.some(span => schema.slice(span.start, span.end) === 'strings.Split(raw,"")'));

  const count = 80000;
  const data = {raw: 'a'.repeat(count), out: Array(count).fill('a')};
  assert.equal(validator.check(data), false);
  const exhausted = validator.validate(data);
  assert.equal(exhausted.error.code, 'limit');
  assert.deepEqual(exhausted.error.path, ['out']);
  assert.match(exhausted.error.message, /stringList work limit/);
  assert.equal(model.complete('#Rule', {raw: 'a'.repeat(300000)}).error.code, 'limit');
});

test('live strings.Join agrees in authored evaluation, completion and compiled validation', () => {
  for (const [definitions, fields, inputs] of [
    ['', 'xs!:[...string],sep!:string,out:strings.Join(xs,sep)', [
      {xs: ['α','💫'], sep: '/'}, {xs: [], sep: '/'}, {xs: ['','a',''], sep: '::'},
      {xs: ['a','b'], sep: ''}, {xs: ['a'], sep: '/', out: 'a/'}, {xs: ['a',2], sep: '/'},
      {xs: ['a'], sep: 1}, {xs: ['a']}, {xs: ['a','b'], sep: '/', out: 'b/a'},
    ]],
    ['', 'xs:*["a"]|[...string],out:strings.Join(xs,"/")', [
      {}, {xs: ['a','b']}, {xs: ['a','b'], out: 'a/b'},
    ]],
    ['', 'xs:["a",...string],out:strings.Join(xs,"/")', [
      {}, {xs: ['a','b']}, {xs: ['a','b'], out: 'a/b'}, {xs: ['x','b']},
    ]],
    ['', 'a!:string,b:*"β"|string,node:{let Joined=strings.Join([a,b],"·"),out:Joined}', [
      {a: 'a'}, {a: 'a', b: ''}, {a: 'a', b: 'α', node: {out: 'a·α'}},
    ]],
    ['#Labels:["α","β"]\n', 'sep!:string,out:strings.Join(#Labels,strings.TrimSpace(sep))', [
      {sep: ' / '}, {sep: ' '}, {sep: ' / ', out: 'α/β'},
    ]],
    ['', 'raw!:string,sep!:string,out:strings.Join(strings.Split(strings.TrimSpace(raw),sep),"/")', [
      {raw: ' a,b ', sep: ','}, {raw: '', sep: ''}, {raw: 'α,β', sep: ','}, {raw: 'a,b', sep: ',', out: 'ab'},
    ]],
    ['', 'raw!:string,parts:strings.Split(raw,","),out:strings.Join(parts,"/")', [
      {raw: 'α,β'}, {raw: ''}, {raw: 'α,β', parts: ['α','β'], out: 'α/β'}, {raw: 'α,β', parts: ['α'], out: 'α'},
    ]],
    ['', 'raw!:string,out:strings.Join(strings.Runes(raw),"/")', [
      {raw: ''}, {raw: 'α'},
    ]],
    ['', 'map!:{[string]:[...string]},key!:string,out:strings.Join(map[key],"/")', [
      {map: {p: ['a','b']}, key: 'p'}, {map: {p: ['a','b']}, key: 'q'},
    ]],
  ]) {
    const schema = 'import "strings"\n' + definitions + '#Rule:{' + fields + '}';
    const model = load(schema);
    const compiled = model.compile('#Rule');
    assert.ok(model.types('#Rule').runtimeOnly.includes('computed field equality'));
    assert.throws(() => model.jsonSchema('#Rule'), error => error.diagnostic?.code === 'unsupported');
    for (const input of inputs) {
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const oracle = reference(source, ['export', '-e', 'x', '-']);
      const valid = oracle.status === 0;
      const evaluated = load(source).evaluate('x');
      const completed = model.complete('#Rule', input);
      assert.equal(evaluated.ok, valid, source + '\n' + JSON.stringify(evaluated) + '\n' + oracle.stderr);
      assert.equal(completed.ok, valid, source + '\n' + JSON.stringify(completed) + '\n' + oracle.stderr);
      const data = valid ? JSON.parse(oracle.stdout) : input;
      if (valid) {
        assert.deepEqual(JSON.parse(JSON.stringify(evaluated.value)), data, source);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), data, source);
      }

      assert.equal(compiled.check(data), valid, source);
      assert.equal(compiled.validate(data).ok, valid, source);
    }
  }
});

test('JSON Final checks Join argument kinds and defers incomplete elements in order', () => {
  for (const [fields, inputs] of [
    ['xs:_,sep:_,out:strings.Join(xs,sep)', [
      {}, {out: 4}, {xs: 42}, {sep: 42}, {xs: [1]}, {xs: [1], sep: '/'}, {xs: [], sep: '/'},
      {xs: ['a'], sep: '/', out: 'a'}, {xs: ['a'], sep: '/', out: 'wrong'},
    ]],
    ['xs:[1,string],sep:string,out:strings.Join(xs,sep)', [{}, {sep: '/'}]],
    ['xs:[string,1],sep:string,out:strings.Join(xs,sep)', [{}, {sep: '/'}, {xs: ['a',1], sep: '/'}]],
    ['xs:_,sep:_,out:strings.Join(xs,strings.TrimSpace(sep))', [
      {}, {xs: 42}, {sep: 42}, {xs: 42, sep: '/'}, {xs: ['a'], sep: '/'}, {xs: ['a'], sep: 1},
    ]],
    ['a:string,b:_,out:strings.Join([a,b],"/")', [{}, {b: 1}, {a: 'a', b: 1}, {a: 'a', b: 'b', out: 'a/b'}]],
    ['raw:_,parts:strings.Split(raw,","),out:strings.Join(parts,"/")', [
      {}, {out: 1}, {raw: 1}, {raw: 'a,b', out: 'a/b'}, {raw: 'a,b', out: 'a'},
    ]],
    ['raw:_,out:strings.Join(strings.Split(raw,","),"/")', [{}, {out: 1}, {raw: 1}, {raw: 'a,b', out: 'a/b'}]],
    ['raw:string,sep:string,out:strings.Join([raw,time.FormatDuration(time.ParseDuration(sep))],",")', [
      {}, {out: 1}, {sep: 'bad'}, {sep: '1h'}, {raw: 'a', sep: 'bad'}, {raw: 'a', sep: '1h', out: 'a,1h0m0s'},
    ]],
    ['raw:string,sep:string,out:strings.Join([raw,time.ParseDuration("bad")],sep)', [
      {}, {raw: 'x'}, {sep: '/'}, {raw: 'x', sep: '/'},
    ]],
    ['raw:string,sep:string,out:strings.Join([time.ParseDuration("bad"),raw],strings.TrimSpace(sep))', [
      {}, {raw: 'x'}, {sep: '/'}, {raw: 'x', sep: '/'},
    ]],
    ['xs:[...string] & list.MinItems(2),sep:string,out:strings.Join(xs,sep)', [
      {}, {sep: '/'}, {sep: '/',xs: []}, {sep: '/',xs: ['a']}, {sep: '/',xs: ['a','b']},
    ]],
    ['xs:["a",...string] & list.MinItems(2),sep:string,out:strings.Join(xs,sep)', [
      {sep: '/'}, {sep: '/',xs: ['a']}, {sep: '/',xs: ['a','b']},
    ]],
    ['xs:[...string] & list.MinItems(2) & list.MaxItems(1),sep:string,out:strings.Join(xs,sep)', [
      {sep: '/'}, {sep: '/',xs: []}, {sep: '/',xs: ['a']}, {sep: '/',xs: ['a','b']},
    ]],
    ['xs:[..._|_] & list.MinItems(2),sep:string,out:strings.Join(xs,sep)', [
      {sep: '/'}, {sep: '/',xs: []},
    ]],
    ['xs:_,sep:_,out:strings.Join(xs,sep) & list.MinItems(1)', [
      {}, {out: []}, {xs: ['a'], sep: '/'}, {xs: ['a'], sep: '/', out: []},
    ]],
  ]) {
    for (const named of [false, true]) {
      const rule = '{' + fields + '}';
      for (const input of inputs) {
        const extras = (fields.includes('time.') ? '\n"time"' : '') + (fields.includes('list.') ? '\n"list"' : '');
        const source = 'import ("encoding/json"\n"strings"' + extras + ')\n' + (named ? '#Rule:' + rule + '\n' : '') +
          'x:json.Validate(' + JSON.stringify(JSON.stringify(input)) + ',' + (named ? '#Rule' : rule) + ')';
        const oracle = reference(source, ['export', '-e', 'x', '-']);
        const actual = load(source).evaluate('x');
        assert.equal(actual.ok, oracle.status === 0, source + '\n' + JSON.stringify(actual) + '\n' + oracle.stderr);
      }
    }
  }
});

test('JSON Final rejects Join validator groupings it cannot defer explicitly', () => {
  for (const [extra, result, text] of [
    ['', 'strings.MinRunes(2) & =~"z"', '{"out":"a"}'],
    ['', '(strings.MinRunes(2) | "a")', '{"out":""}'],
    ['\n"time"', 'time.Duration', '{"out":"bad"}'],
  ]) {
    const source = 'import ("encoding/json"\n"strings"' + extra + ')\nx:json.Validate(' + JSON.stringify(text) +
      ',{xs:_,sep:_,out:strings.Join(xs,sep) & ' + result + '})';
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(oracle.status, 0, oracle.stderr);
    assert.throws(() => load(source), error => error.diagnostic?.code === 'unsupported');
  }

});

test('compilation rejects cyclic strings.Join dependencies', () => {
  for (const [fields, data] of [
    ['out:strings.Join([out],",")', {out: 'a'}],
    ['a:strings.Join([b],","),b:strings.Join([a],",")', {a: 'a', b: 'a'}],
  ]) {
    const schema = 'import "strings"\n#Rule:{' + fields + '}';
    const source = schema + '\nx:#Rule & ' + JSON.stringify(data);
    assert.notEqual(reference(source, ['export', '-e', 'x', '-']).status, 0, source);
    assert.throws(() => load(schema).compile('#Rule'), error => error.diagnostic?.code === 'cycle', source);
  }
});

test('Join cycles that CUE can anchor with supplied values remain explicit', () => {
  for (const fields of [
    'xs:["a"],out:strings.Join(xs,out)',
    'xs:strings.Split(out,"/"),out:strings.Join(xs,"/")',
  ]) {
    const schema = 'import "strings"\n#Rule:{' + fields + '}';
    const source = schema + '\nx:#Rule & {out:"a"}';
    const oracle = reference(source, ['export', '-e', 'x', '-']);
    assert.equal(oracle.status, 0, source + '\n' + oracle.stderr);
    const model = load(schema);
    assert.equal(model.complete('#Rule', {out: 'a'}).error.code, 'unsupported');
    assert.throws(() => model.compile('#Rule'), error => error.diagnostic?.code === 'unsupported', source);
  }
});

test('compiled Join preserves diagnostics and bounds output growth', () => {
  const schema = 'import "strings"\n#Rule:{xs!:[...string],sep!:string,out:strings.Join(xs,sep)}';
  const model = load(schema);
  const compiled = model.compile('#Rule');
  const wrong = compiled.validate({xs: ['a','b'], sep: '/', out: 'a'});
  assert.equal(wrong.error.code, 'conflict');
  assert.deepEqual(wrong.error.path, ['out']);
  assert.ok(wrong.error.sources.some(span => schema.slice(span.start, span.end) === 'strings.Join(xs,sep)'));
  const tooLong = {xs: ['a','b','c'], sep: '-'.repeat(550000)};
  assert.equal(model.complete('#Rule', tooLong).error.code, 'limit');
  assert.equal(compiled.check({...tooLong, out: ''}), false);
  assert.equal(compiled.validate({...tooLong, out: ''}).error.code, 'limit');
});

test('live numeric reducers agree with CUE in evaluation, completion and compiled validation', () => {
  const common = [
    {xs: [0.1,0.2,-0.3]}, {xs: [-2,4,1]}, {xs: [2,2]}, {xs: []}, {xs: [0]}, {xs: ['2']},
    {xs: [2,2], out: 99}, {}, {xs: [null]},
  ];
  for (const [fields, inputs] of [
    ...['Sum','Product','Avg','Min','Max'].map(name => ['xs!:[...number],out:list.' + name + '(xs)', common]),
    ['xs!:[...number],out:list.Sum(xs) & out', [{xs:[1,2]}, {xs:[1,2],out:3}, {xs:[1,2],out:4}]],
    ['xs!:[...number],out:out & list.Sum(xs)', [{xs:[1,2]}, {xs:[1,2],out:3}, {xs:[1,2],out:4}]],
    ['xs:[1,...number],out:list.Sum(xs)', [{}, {xs: [1,2,3]}, {xs: [1,2], out: 3}]],
    ['xs:*[2,4]|[...number],sub:{let Total=list.Avg(xs),out:Total}', [{}, {xs: [8,4]}, {xs: [8,4], sub: {out: 6}}]],
    ['xs!:[...number],region:xs[1:] & [..._],out:list.Sum(region)', [
      {xs: [1,2,3]}, {xs: [1]}, {xs: []}, {xs: [1,2,3], region: [2,3], out: 5},
    ]],
    ['table!:{[string]:[...number]},key!:string,out:list.Max(table[key])', [
      {table: {a:[1,3]}, key: 'a'}, {table: {a:[1,3]}, key: 'b'},
    ]],
  ]) {
    const schema = 'import "list"\n#Rule:{' + fields + '}';
    const model = load(schema);
    const validator = model.compile('#Rule');
    assert.ok(model.types('#Rule').runtimeOnly.includes('computed field equality'));
    assert.throws(() => model.jsonSchema('#Rule'), error => error.diagnostic?.code === 'unsupported');
    for (const input of inputs) {
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const oracle = reference(source, ['export', '-e', 'x', '-']);
      const valid = oracle.status === 0;
      const evaluated = load(source).evaluate('x');
      const completed = model.complete('#Rule', input);
      assert.equal(evaluated.ok, valid, source + '\n' + JSON.stringify(evaluated) + '\n' + oracle.stderr);
      assert.equal(completed.ok, valid, source + '\n' + JSON.stringify(completed) + '\n' + oracle.stderr);
      const data = valid ? JSON.parse(oracle.stdout) : input;
      if (valid) {
        assert.deepEqual(JSON.parse(JSON.stringify(evaluated.value)), data, source);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), data, source);
      }
      assert.equal(validator.check(data), valid, source);
      assert.equal(validator.validate(data).ok, valid, source);
    }
  }
});

test('numeric reducer export preserves exact results beyond the JavaScript contract', () => {
  for (const [name, args, js] of [
    ['Avg','[1,2,2]', [1,2,2]],
    ['Sum','[9007199254740991,2]', [9007199254740991,2]],
    ['Product','[0.00000000000000000000000000000001,9007199254740991,9007199254740991,9007]',
      [1e-32,9007199254740991,9007199254740991,9007]],
  ]) {
    const schema = 'import "list"\n#Rule:{xs!:[...number],out:list.' + name + '(xs)}';
    const source = schema + '\nx:#Rule & {xs:' + args + '}';
    const oracle = reference(source, ['export', '-e', 'x.out', '-']);
    assert.equal(oracle.status, 0, source + '\n' + oracle.stderr);
    assert.ok(load(source).exportJson('x').includes('"out":' + oracle.stdout.trim() + ','), source);
    const model = load(schema);
    assert.equal(model.complete('#Rule', {xs: js}).error.code, 'unsupported', source);
    const validator = model.compile('#Rule');
    const input = {xs: js, out: 0};
    assert.equal(validator.check(input), false, source);
    assert.equal(validator.validate(input).error.code, 'unsupported', source);
  }
});

test('JSON Final numeric reducers preserve incomplete elements, source bounds and empty cases', () => {
  for (const [shape, name, inputs, constraint = '', operand = 'xs'] of [
    ['[...number]', 'Sum', [{}, {xs: []}, {xs: [0.1,0.2]}, {xs: [0.1,0.2], out: 0.3}, {xs: [1], out: 2}]],
    ['[...number]', 'Avg', [{}, {xs: [1,2]}, {xs: [1,2,2]}]],
    ['[...number]', 'Min', [{}, {xs: [-1,-2]}]],
    ['[number,"wrong"]', 'Sum', [{}, {out: true}, {xs: [1,'wrong']}]],
    ['["wrong",number]', 'Sum', [{}, {xs: ['wrong',1]}]],
    ['[...number] & list.MinItems(2)', 'Sum', [{}, {out: true}, {xs: []}, {xs: [1]}, {xs: [1,2]}]],
    ['[1,...number] & list.MinItems(2) & list.MaxItems(1)', 'Product', [{}, {xs: [1]}, {xs: [1,2]}]],
    ['[number]', 'Sum', [{out: []}, {xs: [1]}, {xs: [1],out: []}], ' & list.MinItems(1)'],
    ['_', 'Sum', [{}, {xs: [[1]]}, {xs: []}, {xs: 'wrong'}], '', 'xs[0]'],
    ['_', 'Sum', [{}, {xs: {parts:[1]}}, {xs: {}}, {xs: 'wrong'}], '', 'xs.parts'],
    ['_', 'Max', [{}, {out: 'pending'}, {xs: null}, {xs: [1,'wrong']}, {xs: [-1,-2]}]],
  ]) {
    for (const named of [true, false]) {
      const rule = '{xs:' + shape + ',out:list.' + name + '(' + operand + ')' + constraint + '}';
      for (const input of inputs) {
        const source = 'import ("encoding/json"\n"list")\n' + (named ? '#Rule:' + rule + '\n' : '') +
          'x:json.Validate(' + JSON.stringify(JSON.stringify(input)) + ',' + (named ? '#Rule' : rule) + ')';
        const oracle = reference(source, ['export', '-e', 'x', '-']);
        const result = load(source).evaluate('x');
        assert.equal(result.ok, oracle.status === 0, source + '\n' + JSON.stringify(result) + '\n' + oracle.stderr);
      }
    }
  }
});

test('compiled numeric reductions share work limits and preserve destination provenance', () => {
  const schema = 'import "list"\n#Rule:{xs!:[...number],out:list.Sum(xs)}';
  const model = load(schema);
  const validator = model.compile('#Rule');
  const wrong = validator.validate({xs: [0.1,0.2], out: 0.30000000000000004});
  assert.equal(wrong.error.code, 'conflict');
  assert.deepEqual(wrong.error.path, ['out']);
  assert.ok(wrong.error.sources.some(span => schema.slice(span.start, span.end) === 'list.Sum(xs)'));

  const xs = Array(60000).fill(1);
  assert.equal(model.complete('#Rule', {xs}).error.code, 'limit');
  assert.equal(validator.check({xs, out: xs.length}), false);
  const exhausted = validator.validate({xs, out: xs.length});
  assert.equal(exhausted.error.code, 'limit');
  assert.deepEqual(exhausted.error.path, ['out']);
});

test('JSON Final reports fixed string tests on pending reductions explicitly', () => {
  for (const named of [false, true]) {
    const rule = '{xs:[number],out:list.Sum(xs) & time.Duration}';
    const source = 'import ("encoding/json"\n"list"\n"time")\n' + (named ? '#Rule:' + rule + '\n' : '') +
      'x:json.Validate(' + JSON.stringify('{"out":"bad"}') + ',' + (named ? '#Rule' : rule) + ')';
    assert.equal(reference(source, ['export', '-e', 'x', '-']).status, 0);
    assert.throws(() => load(source), error => error.diagnostic?.code === 'unsupported');
  }
});

test('JSON Final reports grouped string validators and fixed regex on pending reductions explicitly', () => {
  const rule = '{xs:[number],s:string,out:list.Sum(xs) & strings.HasPrefix(s) & =~"^z"}';
  for (const named of [false, true]) {
    const source = 'import ("encoding/json"\n"list"\n"strings")\n' + (named ? '#Rule:' + rule + '\n' : '') +
      'x:json.Validate(' + JSON.stringify('{"out":"bad"}') + ',' + (named ? '#Rule' : rule) + ')';
    assert.equal(reference(source, ['export', '-e', 'x', '-']).status, 0);
    assert.throws(() => load(source), error => error.diagnostic?.code === 'unsupported');
  }
});

test('JSON Final reports unresolved dynamic reducer indexes explicitly and resolves concrete ones', () => {
  for (const [shape, key, input] of [
    ['_', '_', {out:'bad'}], ['_', 'null', {}], ['int', 'int', {}],
    ['[...[...number]]', 'bool', {}], ['_', 'string', {}],
  ]) {
    const rule = '{xs:' + shape + ',key:' + key + ',out:list.Sum(xs[key])}';
    for (const named of [false, true]) {
      const source = 'import ("encoding/json"\n"list")\n' + (named ? '#Rule:' + rule + '\n' : '') +
        'x:json.Validate(' + JSON.stringify(JSON.stringify(input)) + ',' + (named ? '#Rule' : rule) + ')';
      assert.throws(() => load(source), error => error.diagnostic?.code === 'unsupported' &&
        /dynamic list reducer receiver and index/.test(error.diagnostic.message), source);
    }
  }

  for (const [rule, inputs] of [
    ['{xs:[...[...number]],key:int,out:list.Sum(xs[key])}', [
      {xs:[[1,2]],key:0,out:3}, {xs:[[1]],key:1}, {xs:[],key:0}, {xs:[[1,2]],key:0,out:4},
    ]],
    ['{xs:{[string]:[...number]},key:string,out:list.Sum(xs[key])}', [
      {xs:{a:[1,2]},key:'a',out:3}, {xs:{a:[1,2]},key:'a',out:4},
    ]],
  ]) {
    for (const input of inputs) {
      const source = 'import ("encoding/json"\n"list")\nx:json.Validate(' +
        JSON.stringify(JSON.stringify(input)) + ',' + rule + ')';
      const oracle = reference(source, ['export', '-e', 'x', '-']);
      assert.equal(load(source).evaluate('x').ok, oracle.status === 0, source + '\n' + oracle.stderr);
    }
  }
});

test('live list transformations agree in evaluation, completion and compiled validation', () => {
  for (const [fields, inputs] of [
    ['xs!:[...int],out:list.Reverse(xs)', [{xs:[1,2,3]}, {xs:[]}, {xs:[1,2],out:[2,1]}, {xs:[1,2],out:[1,2]}]],
    ['xs!:[...int],out:list.Reverse(xs) & out', [{xs:[1,2]}, {xs:[1,2],out:[2,1]}, {xs:[1,2],out:[1,2]}]],
    ['xs!:[...int],out:out & list.Reverse(xs)', [{xs:[1,2]}, {xs:[1,2],out:[2,1]}, {xs:[1,2],out:[1,2]}]],
    ['xs!:[...[...int]],out:list.Concat(xs)', [{xs:[[1,2],[],[3]]}, {xs:[]}, {xs:[[1],[]],out:[1]}, {xs:[[1],[2]],out:[2,1]}]],
    ['xs!:[..._],n!:int,out:list.FlattenN(xs,n)', [
      {xs:[1,[2,[3]],4],n:1}, {xs:[1,[2,[3]],4],n:-1}, {xs:[1,[2,[3]],4],n:0},
      {xs:[[],[1,[2]]],n:2,out:[1,2]}, {xs:[1,[2,[3]],4],n:1,out:[1,2,3,4]},
    ]],
    ['xs!:[...string],n!:int,out:list.Repeat(xs,n)', [
      {xs:['α','b'],n:2}, {xs:[],n:5}, {xs:['a'],n:0}, {xs:['a'],n:-1},
      {xs:['a'],n:2,out:['a','a']}, {xs:['a'],n:2,out:['a']},
    ]],
    ['n!:int,out:list.Repeat(["x","y"],n)', [{n:0}, {n:1}, {n:2,out:['x','y','x','y']}, {n:-1}]],
    ['xs!:[...int],n:*1|int,out:list.Take(xs,n)', [
      {xs:[1,2,3]}, {xs:[1,2],n:5}, {xs:[1,2],n:-1}, {xs:[1,2],n:0,out:[]},
    ]],
    ['xs!:[...int],n!:int,node:{let Tail=list.Drop(xs,n),out:Tail}', [
      {xs:[1,2],n:1}, {xs:[1,2],n:4}, {xs:[1,2],n:0}, {xs:[1,2],n:-1},
    ]],
    ['xs!:[...int],n!:int,out:list.Slice(xs,n,n+1)', [
      {xs:[1,2,3],n:1}, {xs:[1,2,3],n:3}, {xs:[1,2,3],n:-1}, {xs:[1,2,3],n:1,out:[1]},
    ]],
    ['xs!:[...string],out:list.SortStrings(xs),first:out[0]', [
      {xs:['β','A','a','é','e\u0301']}, {xs:['💫','z']}, {xs:[]}, {xs:['b','a'],first:'b'},
    ]],
    ['table!:{[string]:[...int]},key!:string,out:list.Reverse(table[key])', [
      {table:{p:[1,2]},key:'p'}, {table:{p:[1,2]},key:'missing'},
    ]],
    ['xs:[1,...int],out:list.Reverse(xs)', [{}, {xs:[1,2,3]}, {xs:[1,2,3],out:[3,2,1]}]],
  ]) {
    const schema = 'import "list"\n#Rule:{' + fields + '}';
    const model = load(schema);
    const compiled = model.compile('#Rule');
    if (fields.startsWith('xs!:[...[...int]]')) assert.match(model.types('#Rule').declaration, /"out": \[\.\.\.\(number\)\[\]\]/);

    assert.ok(model.types('#Rule').runtimeOnly.includes('computed field equality'));
    assert.throws(() => model.jsonSchema('#Rule'), error => error.diagnostic?.code === 'unsupported');
    for (const input of inputs) {
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const oracle = reference(source, ['export', '-e', 'x', '-']);
      const valid = oracle.status === 0;
      const evalResult = load(source).evaluate('x');
      const completed = model.complete('#Rule', input);
      assert.equal(evalResult.ok, valid, source + '\n' + JSON.stringify(evalResult) + '\n' + oracle.stderr);
      assert.equal(completed.ok, valid, source + '\n' + JSON.stringify(completed) + '\n' + oracle.stderr);
      const data = valid ? JSON.parse(oracle.stdout) : input;
      if (valid) {
        assert.deepEqual(JSON.parse(JSON.stringify(evalResult.value)), data, source);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), data, source);
      }

      assert.equal(compiled.check(data), valid, source);
      assert.equal(compiled.validate(data).ok, valid, source);
    }
  }
});

test('JSON Final distinguishes pending list transformations from concrete conflicts', () => {
  for (const [fields, inputs] of [
    ['xs:_,out:list.Reverse(xs)', [{}, {out: true}, {xs: [1,2],out:[2,1]}, {xs: 1}, {xs:[1,2],out:[1,2]}]],
    ['xs:[...int] & list.MinItems(2),out:list.Reverse(xs)', [{}, {xs:[]}, {xs:[1,2],out:[2,1]}]],
    ['xs:_,n:_,out:list.FlattenN(xs,n)', [{}, {xs:1}, {xs:1,n:1}, {xs:[1,[2]],n:1}, {xs:[1,[2]],n:'one'}]],
    ['xs:int,n:int,out:list.FlattenN(xs,n)', [{n:1}, {xs:1,n:1}]],
    ['xs:[[...int]&list.MinItems(2)],out:list.FlattenN(xs,1)', [
      {}, {out:[]}, {out:[1]}, {out:[[1]]}, {out:[[1,2]]}, {xs:[[]]}, {xs:[[1,2]],out:[1,2]},
    ]],
    ['xs:_,n:_,out:list.Repeat(xs,n) & list.MinItems(2)', [{}, {out:[]}, {xs:[1],n:2}, {xs:[1],n:1}]],
    ['xs:_,n:_,out:list.Take(xs,n)', [{xs:[1]},{n:1},{n:-1},{xs:[1],n:-1},{xs:[1],n:2,out:[1]}]],
    ['xs:_,out:list.Concat(xs)', [{}, {xs:[[]]}, {xs:[[1],[2]]}, {xs:[[1],1]}]],
    ['xs:*[]|[...string],out:list.SortStrings(xs),first:out[0]', [{}, {xs:['z','a']}, {xs:[]}]],
    ['xs:[string,int],out:list.SortStrings(xs)', [{}, {xs:['a',1]}]],
    ['xs:[[...int]&list.MinItems(2)],out:list.SortStrings(xs)', [{}, {xs:[[1,2]]}]],
  ]) {
    for (const named of [true, false]) {
      const rule = '{' + fields + '}';
      for (const input of inputs) {
        const source = 'import ("encoding/json"\n"list")\n' + (named ? '#Rule:' + rule + '\n' : '') +
          'x:json.Validate(' + JSON.stringify(JSON.stringify(input)) + ',' + (named ? '#Rule' : rule) + ')';
        const oracle = reference(source, ['export', '-e', 'x', '-']);
        const result = load(source).evaluate('x');
        assert.equal(result.ok, oracle.status === 0, source + '\n' + JSON.stringify(result) + '\n' + oracle.stderr);
      }
    }
  }
});

test('live list transforms bound output expansion and report copied struct closure explicitly', () => {
  const schema = 'import "list"\n#Rule:{xs!:[...int],n!:int,out:list.Repeat(xs,n)}';
  const model = load(schema);
  const compiled = model.compile('#Rule');
  const wrong = compiled.validate({xs:[1,2],n:2,out:[1,2]});
  assert.equal(wrong.error.code, 'conflict');
  assert.deepEqual(wrong.error.path, ['out']);
  assert.ok(wrong.error.sources.some(span => schema.slice(span.start, span.end) === 'list.Repeat(xs,n)'));

  const oversized = {xs:[1,2],n:250000};
  assert.equal(model.complete('#Rule', oversized).error.code, 'limit');
  assert.equal(compiled.check({...oversized,out:[]}), false);
  assert.equal(compiled.validate({...oversized,out:[]}).error.code, 'limit');

  const closure = 'import "list"\n#Rule:{xs!:[...{x!:int}],out:list.Reverse(xs)}';
  const example = {xs:[{x:1}]};
  const oracle = reference(closure + '\nx:#Rule & ' + JSON.stringify(example), ['export', '-e', 'x', '-']);
  assert.equal(oracle.status, 0, oracle.stderr);
  const shaped = load(closure);
  assert.equal(shaped.complete('#Rule', example).error.code, 'unsupported');
  assert.equal(shaped.compile('#Rule').validate(JSON.parse(oracle.stdout)).error.code, 'unsupported');
});

test('JSON Final reports grouped string tests on pending list transformations explicitly', () => {
  for (const [module, fields] of [
    ['time','xs:_,out:list.Reverse(xs) & time.Duration'],
    ['strings','xs:_,s:string,out:list.Reverse(xs) & strings.HasPrefix(s) & =~"^z"'],
  ]) {
    for (const named of [true, false]) {
      const rule = '{' + fields + '}';
      const source = 'import ("encoding/json"\n"list"\n' + JSON.stringify(module) + ')\n' +
        (named ? '#Rule:' + rule + '\n' : '') +
        'x:json.Validate(' + JSON.stringify('{"out":"bad"}') + ',' + (named ? '#Rule' : rule) + ')';
      assert.equal(reference(source, ['export', '-e', 'x', '-']).status, 0, source);
      assert.throws(() => load(source), error => error.diagnostic?.code === 'unsupported', source);
    }
  }
});

test('compiled list transforms reject fractions in wildcard integer arguments', () => {
  for (const [call, xs, out] of [
    ['list.Take(xs,n)', [1,2], []], ['list.Drop(xs,n)', [1,2], [1,2]],
    ['list.Slice(xs,n,1)', [1,2], [1]], ['list.Repeat(xs,n)', [1], [1]],
    ['list.FlattenN(xs,n)', [[1]], [1]],
  ]) {
    const schema = 'import "list"\n#Rule:{xs!:_,n!:_,out:' + call + '}';
    const data = {xs,n:0.5,out};
    assert.notEqual(reference(schema + '\nx:#Rule & ' + JSON.stringify(data), ['export', '-e', 'x', '-']).status, 0);
    const validator = load(schema).compile('#Rule');
    assert.equal(validator.check(data), false, call);
    assert.equal(validator.validate(data).ok, false, call);
  }
});

test('live list transforms report supplied-value recursion explicitly', () => {
  for (const [fields, input] of [
    ['xs:[1],out:list.Take(xs,len(out))', {out:[1]}],
    ['xs:[1],n:len(out),out:list.Repeat(xs,n)', {n:1,out:[1]}],
  ]) {
    const schema = 'import "list"\n#Rule:{' + fields + '}';
    const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
    assert.equal(reference(source, ['export', '-e', 'x', '-']).status, 0, source);
    let completed;
    try {
      completed = load(schema).complete('#Rule', input);
    } catch (error) {
      completed = {error: error.diagnostic};
    }
    assert.equal(completed.error.code, 'unsupported', source);
    assert.throws(() => load(schema).compile('#Rule'), error => error.diagnostic?.code === 'unsupported', source);
  }
});

test('JSON Final reports pending named list transform closure explicitly', () => {
  for (const [fields, input] of [
    ['xs:[[...int]&list.MinItems(2)],out:list.Concat(xs)', {out:[[1,2]]}],
    ['xs:[string,[...int]&list.MinItems(2)],out:list.SortStrings(xs)', {out:[[1,2]]}],
  ]) {
    const rule = '{' + fields + '}';
    const preamble = 'import ("encoding/json"\n"list")\n';
    const call = 'x:json.Validate(' + JSON.stringify(JSON.stringify(input)) + ',';
    const named = preamble + '#Rule:' + rule + '\n' + call + '#Rule)';
    assert.notEqual(reference(named, ['export', '-e', 'x', '-']).status, 0, named);
    assert.throws(() => load(named), error => error.diagnostic?.code === 'unsupported', named);
    const inline = preamble + call + rule + ')';
    const referenceInline = reference(inline, ['export', '-e', 'x', '-']);
    assert.equal(load(inline).evaluate('x').ok, referenceInline.status === 0, inline + '\n' + referenceInline.stderr);
  }
});

test('nested live list transforms share authored, completion, and compiled semantics', () => {
  for (const [fields, inputs] of [
    ['xs!:[...int],n!:int,out:list.Reverse(list.Take(xs,n))', [
      {xs:[1,2,3],n:2}, {xs:[1,2,3],n:0}, {xs:[1],n:-1},
      {xs:[1,2,3],n:2,out:[1,2]}, {xs:[1,2,3],n:2,out:[2,1]},
    ]],
    ['xs!:[...[...int]],n!:int,out:list.Slice(list.Concat(list.Reverse(xs)),n,n+1)', [
      {xs:[[3,4],[],[1,2]],n:0}, {xs:[[3,4],[],[1,2]],n:3},
      {xs:[[1]],n:1}, {xs:[[],[]],n:0},
    ]],
    ['xs!:[...string],n!:int,out:list.SortStrings(list.Repeat(list.Drop(xs,1),n))', [
      {xs:['unused','β','a'],n:2}, {xs:['unused','é','💫'],n:1}, {xs:[],n:3},
      {xs:['unused','b','a'],n:2,out:['a','b','a','b']},
    ]],
    ['table!:{[string]:[..._]},key!:string,n!:int,node:{let Flat=list.FlattenN(table[key],n),out:list.Take(Flat,2)}', [
      {table:{a:[[1],[2,3]]},key:'a',n:1}, {table:{a:[[1,[2]]]},key:'a',n:2},
      {table:{a:[[1]]},key:'missing',n:1},
    ]],
    ['n!:_,m!:int,out:list.Drop(list.Repeat([1,2],n),m)', [
      {n:2,m:1}, {n:0,m:1}, {n:0.5,m:0,out:[1,2]}, {n:1,m:-1},
    ]],
    ['xs!:[...int],out:list.Take(list.Reverse(xs),2) & out', [
      {xs:[1,2,3]}, {xs:[1,2,3],out:[3,2]}, {xs:[1,2,3],out:[1,2]},
    ]],
  ]) {
    const schema = 'import "list"\n#Rule:{' + fields + '}';
    const model = load(schema);
    const compiled = model.compile('#Rule');
    if (fields.startsWith('xs!:[...[...int]]')) {
      assert.match(model.types('#Rule').declaration, /"out": \[\.\.\.\(number\)\[\]\]/);
    }

    for (const input of inputs) {
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const oracle = reference(source, ['export', '-e', 'x', '-']);
      const valid = oracle.status === 0;
      const evaluated = load(source).evaluate('x');
      const completed = model.complete('#Rule', input);
      assert.equal(evaluated.ok, valid, source + '\n' + JSON.stringify(evaluated) + '\n' + oracle.stderr);
      assert.equal(completed.ok, valid, source + '\n' + JSON.stringify(completed) + '\n' + oracle.stderr);
      const data = valid ? JSON.parse(oracle.stdout) : input;
      if (valid) {
        assert.deepEqual(JSON.parse(JSON.stringify(evaluated.value)), data, source);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), data, source);
      }

      assert.equal(compiled.check(data), valid, source);
      assert.equal(compiled.validate(data).ok, valid, source);
    }
  }
});

test('JSON Final retains pending and conflicting stages of a list transform chain', () => {
  for (const [fields, inputs] of [
    ['xs:_,n:_,out:list.Reverse(list.Take(xs,n))', [
      {}, {out:true}, {xs:[1,2],out:true}, {xs:[1,2],n:1,out:[1]}, {xs:[1,2],n:-1}, {xs:[1,2],n:1,out:[2]},
    ]],
    ['xs:_,out:list.Take(list.Reverse(xs),"bad")', [{}, {out:true}, {xs:[1]}, {xs:1}]],
    ['xs:_,n:int,m:int,out:list.Repeat(list.Take(xs,n),div(m,0))', [{}, {m:1}, {xs:[1],n:1,m:1}]],
    ['xs:_,n:int,m:string,out:list.Repeat(list.Take(xs,n),time.ParseDuration(m))', [
      {}, {m:'bad'}, {m:'1ns'}, {xs:[1],n:1,m:'1ns',out:[1]}, {xs:[1],n:1,m:'bad'},
    ]],
    ['xs:[string],out:list.Reverse(list.SortStrings(xs))', [{}, {out:true}, {xs:['a'],out:['a']}, {xs:['a'],out:[]}]],
    ['xs:[string],out:list.Take(list.Reverse(xs),0)', [{}, {out:true}, {out:[]}, {xs:['a'],out:['a']}]],
    ['xs:[[...int]&list.MinItems(2)],out:list.Reverse(list.FlattenN(xs,1))', [
      {}, {out:[]}, {out:[[1,2]]}, {xs:[[1,2]],out:[2,1]},
    ]],
  ]) {
    const rule = '{' + fields + '}';
    for (const named of [true, false]) {
      for (const input of inputs) {
        const timeImport = fields.includes('time.') ? '\n"time"' : '';
        const source = 'import ("encoding/json"\n"list"' + timeImport + ')\n' + (named ? '#Rule:' + rule + '\n' : '') +
          'x:json.Validate(' + JSON.stringify(JSON.stringify(input)) + ',' + (named ? '#Rule' : rule) + ')';
        const oracle = reference(source, ['export', '-e', 'x', '-']);
        const result = load(source).evaluate('x');
        assert.equal(result.ok, oracle.status === 0, source + '\n' + JSON.stringify(result) + '\n' + oracle.stderr);
      }
    }
  }
});

test('nested list transforms charge intermediate expansion even when the result is empty', () => {
  const schema = 'import "list"\n#Rule:{xs!:[...int],n!:int,out:list.Take(list.Repeat(xs,n),0)}';
  const model = load(schema);
  const compiled = model.compile('#Rule');
  const small = {xs:[1,2],n:8,out:[]};
  const oracle = reference(schema + '\nx:#Rule & ' + JSON.stringify(small), ['export', '-e', 'x', '-']);
  assert.equal(oracle.status, 0, oracle.stderr);
  assert.equal(compiled.check(small), true);

  const oversized = {xs:[1,2],n:250000,out:[]};
  assert.equal(model.complete('#Rule', oversized).error.code, 'limit');
  assert.equal(compiled.check(oversized), false);
  assert.equal(compiled.validate(oversized).error.code, 'limit');
});

test('live numeric reducers consume nested transforms in evaluation, completion and compiled validation', () => {
  for (const [fields, inputs, path = ['out']] of [
    ['xs!:[...number],n!:int,out:list.Sum(list.Take(xs,n))', [
      {xs:[0.1,0.2,9],n:2}, {xs:[1,2],n:0}, {xs:[1,2],n:2,out:3}, {xs:[1,2],n:2,out:1},
      {xs:[1],n:-1}, {xs:[1],n:1.5},
    ]],
    ['xs!:[...number],n!:int,out:list.Product(list.Repeat(list.Drop(xs,1),n))', [
      {xs:[8,-2,3],n:2}, {xs:[],n:2}, {xs:[0,2],n:0}, {xs:[0,2],n:2,out:2},
    ]],
    ['xs:*[5,3,1]|[...number],n:*2|int,out:list.Avg(list.Reverse(list.Take(xs,n)))', [
      {}, {xs:[3,9,100]}, {xs:[1,2],n:0}, {xs:[1,2],n:2,out:1.5}, {xs:[1,2],n:2,out:1},
    ]],
    ['table!:{[string]:[...[...number]]},key!:string,node:{let Parts=list.Concat(table[key]),out:list.Min(Parts)}', [
      {table:{x:[[],[2,1],[4]]},key:'x'}, {table:{x:[[]]},key:'x'}, {table:{x:[[1]]},key:'missing'},
      {table:{x:[[1],[2]]},key:'x',node:{out:2}},
    ], ['node','out']],
    ['xs!:[..._],n!:int,out:list.Max(list.FlattenN(xs,n))', [
      {xs:[1,[-3,[4]]],n:2}, {xs:[1,[-3,[4]]],n:1}, {xs:[1,[5]],n:1}, {xs:[],n:2},
    ]],
    ['n!:int,out:list.Sum(list.Repeat([1,2],n)) & out', [{n:5}, {n:0}, {n:2,out:4}]],
    ['xs!:[...string],out:list.Sum(list.SortStrings(xs))', [{xs:[]}, {xs:['b','a']}]],
  ]) {
    const schema = 'import "list"\n#Rule:{' + fields + '}';
    const model = load(schema);
    const validator = model.compile('#Rule');
    assert.match(model.types('#Rule').declaration, /"out": number/);
    assert.ok(model.types('#Rule').runtimeOnly.includes('computed field equality'));
    assert.throws(() => model.jsonSchema('#Rule'), error => error.diagnostic?.code === 'unsupported');
    for (const input of inputs) {
      const source = schema + '\nx:#Rule & ' + JSON.stringify(input);
      const oracle = reference(source, ['export', '-e', 'x', '-']);
      const valid = oracle.status === 0;
      const evaluated = load(source).evaluate('x');
      const completed = model.complete('#Rule', input);
      assert.equal(evaluated.ok, valid, source + '\n' + JSON.stringify(evaluated) + '\n' + oracle.stderr);
      assert.equal(completed.ok, valid, source + '\n' + JSON.stringify(completed) + '\n' + oracle.stderr);
      const data = valid ? JSON.parse(oracle.stdout) : input;
      if (valid) {
        assert.deepEqual(JSON.parse(JSON.stringify(evaluated.value)), data, source);
        assert.deepEqual(JSON.parse(JSON.stringify(completed.value)), data, source);
      }

      assert.equal(validator.check(data), valid, source);
      assert.equal(validator.validate(data).ok, valid, source);
      if (valid) {
        const destination = path.slice(0,-1).reduce((value, key) => value[key], data);
        destination.out += 1;
        const wrong = validator.validate(data);
        assert.equal(validator.check(data), false, source);
        assert.equal(wrong.error.code, 'conflict', source);
        assert.deepEqual(wrong.error.path, path, source);
        assert.ok(wrong.error.sources.some(span => schema.slice(span.start, span.end).match(/^list\.(Sum|Product|Avg|Min|Max)\(/)), source);
      }
    }
  }
});

test('JSON Final reducers over transformed lists preserve argument errors and pending nested minima', () => {
  for (const [fields, inputs] of [
    ['xs:_,n:_,out:list.Sum(list.Take(xs,n))', [
      {}, {out:true}, {xs:[1,2]}, {xs:[1,2],n:1,out:1}, {xs:[1,2],n:1,out:2}, {xs:[1,2],n:-1},
    ]],
    ['xs:_,n:int,m:int,out:list.Sum(list.Repeat(list.Take(xs,n),div(m,0)))', [
      {}, {m:1}, {xs:[1],n:1,m:1},
    ]],
    ['xs:[[...int]&list.MinItems(2)],out:list.Sum(list.FlattenN(xs,1))', [
      {}, {out:true}, {out:3}, {xs:[[1,2]],out:3}, {xs:[[1,2]],out:4},
    ]],
    ['xs:[[...int]&list.MinItems(2)],out:list.Sum(list.Reverse(xs))', [
      {}, {out:true}, {xs:[[1,2]]}, {xs:[[]]},
    ]],
    ['xs:[number,"bad"],out:list.Product(list.Reverse(xs))', [{}, {out:true}, {xs:[1,'bad']}]],
  ]) {
    const rule = '{' + fields + '}';
    for (const named of [true, false]) {
      for (const input of inputs) {
        const source = 'import ("encoding/json"\n"list")\n' + (named ? '#Rule:' + rule + '\n' : '') +
          'x:json.Validate(' + JSON.stringify(JSON.stringify(input)) + ',' + (named ? '#Rule' : rule) + ')';
        const oracle = reference(source, ['export', '-e', 'x', '-']);
        const result = load(source).evaluate('x');
        assert.equal(result.ok, oracle.status === 0, source + '\n' + JSON.stringify(result) + '\n' + oracle.stderr);
      }
    }
  }
});

test('reducers of transformed lists preserve exact export and charge intermediate expansions', () => {
  const schema = 'import "list"\n#Rule:{xs!:[...number],n!:int,out:list.Sum(list.Take(list.Repeat(xs,n),2))}';
  const model = load(schema);
  const validator = model.compile('#Rule');
  const exact = schema + '\nx:#Rule & {xs:[9007199254740991,2],n:1}';
  const oracle = reference(exact, ['export', '-e', 'x.out', '-']);
  assert.equal(oracle.status, 0, oracle.stderr);
  assert.ok(load(exact).exportJson('x').includes('"out":' + oracle.stdout.trim() + ','));
  const unsafe = {xs:[9007199254740991,2],n:1};
  assert.equal(model.complete('#Rule', unsafe).error.code, 'unsupported');
  assert.equal(validator.check({...unsafe,out:0}), false);
  assert.equal(validator.validate({...unsafe,out:0}).error.code, 'unsupported');

  const huge = {xs:[1,2],n:250000};
  assert.equal(model.complete('#Rule', huge).error.code, 'limit');
  assert.equal(validator.check({...huge,out:3}), false);
  assert.equal(validator.validate({...huge,out:3}).error.code, 'limit');
});

test('language-version loading preserves v0.17 CUE reducer, division, and embedding behavior', () => {
  const source = [
    'import "list"',
    '#Base:{enabled:bool}',
    '#Rule:{sum:int & list.Sum([1.5,2.5]), feature:{#Base,enabled:true,label:"rollout"}}',
    'ratio: float & (10/5)',
    'x: #Rule & {}',
  ].join('\n');
  const result = reference(source, ['export', '-e', 'x', '-']);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  const ratio = reference(source, ['export', '-e', 'ratio', '-']);
  assert.equal(ratio.status, 0, ratio.stderr);
  const baseline = load(source);
  for (const program of [
    baseline,
    load('@version(v0.17.0)\n' + source),
    load(source, {languageVersion:'v0.17.0'}),
    load(source, {moduleLanguageVersion:{version:'v0.17.0'}}),
  ]) {
    assert.equal(program.languageVersion, 'v0.17.0');
    assert.deepEqual(JSON.parse(program.exportJson('x')), data);
    assert.equal(JSON.parse(program.exportJson('ratio')), JSON.parse(ratio.stdout));
    assert.deepEqual(JSON.parse(JSON.stringify(program.complete('#Rule', {}).value)), data);
    assert.equal(program.compile('#Rule').check(data), true);
    assert.deepEqual(program.types('#Rule'), baseline.types('#Rule'));
    assert.deepEqual(program.jsonSchema('#Rule'), baseline.jsonSchema('#Rule'));
  }
});

const versionOracle = process.env.CUE_VERSION_ORACLE;
test('standalone version metadata selects older semantics in the official v0.18 loader', {skip: !versionOracle}, () => {
  const directory = mkdtempSync(join(tmpdir(), 'cuerill-language-version-'));
  const run = (source, args = [], file = '-') => {
    const result = spawnSync(versionOracle, ['export', ...args, file], {
      cwd: directory, input: source, encoding: 'utf8', timeout: 10000,
    });
    if (result.error) throw result.error;
    return result;
  };
  const source = '#Base:{a:int}\nx:{#Base, a:1,b:2}';
  try {
    for (const declaration of [
      '@version(v0.17.0)\n', '@version(\nv0.17.0\n), ', '@version("v0.17.0")\n',
      "@version('v0.17.0')\n", '@version(#"v0.17.0"#)\n', String.raw`@version("\u00760.17.0")` + '\n',
    ]) {
      const official = run(declaration + source, ['--language-version=v0.18.0']);
      assert.equal(official.status, 0, official.stderr);
      assert.deepEqual(JSON.parse(load(declaration + source, {languageVersion:'v0.18.0'}).exportJson()), JSON.parse(official.stdout));
    }
    const changed = run('@version(v0.18.0)\n' + source);
    assert.notEqual(changed.status, 0);
    assert.match(changed.stderr, /field not allowed/);
    assert.throws(() => load('@version(v0.18.0)\n' + source), err => err.diagnostic?.code === 'unsupported');

    for (const [expression, kinds] of [
      ['x: float & (10/5)', /mismatched types float and int/],
      ['import "list"\nx: int & list.Sum([1.5,2.5])', /mismatched types int and float/],
    ]) {
      const older = reference(expression, ['export', '-e', 'x', '-']);
      const newer = run('@version(v0.17.0)\n' + expression, ['-e','x']);
      assert.equal(older.status, 0, older.stderr);
      assert.notEqual(newer.status, 0);
      assert.match(newer.stderr, kinds);
      assert.deepEqual(JSON.parse(load('@version(v0.17.0)\n' + expression).exportJson('x')), JSON.parse(older.stdout));
    }

    mkdirSync(join(directory, 'cue.mod'));
    writeFileSync(join(directory, 'cue.mod/module.cue'), 'module: "example.test/app@v0"\nlanguage: version: "v0.17.0"');
    writeFileSync(join(directory, 'app.cue'), source);
    const officialModule = run('', ['--language-version=v0.18.0'], 'app.cue');
    assert.equal(officialModule.status, 0, officialModule.stderr);
    const opts = {languageVersion:'v0.18.0',moduleLanguageVersion:{version:'v0.17.0'}};
    assert.deepEqual(JSON.parse(load(source, opts).exportJson()), JSON.parse(officialModule.stdout));

    writeFileSync(join(directory, 'app.cue'), '@version(v0.17.0)\n' + source);
    const conflicting = run('', [], 'app.cue');
    assert.notEqual(conflicting.status, 0);
    assert.match(conflicting.stderr, /@version.*module/);
    assert.throws(() => load('@version(v0.17.0)\n' + source, opts), err => err.diagnostic?.code === 'conflict');
  } finally {
    rmSync(directory, {recursive:true,force:true});
  }
});

test('version conflicts in module peers agree with official CUE before file selection', {skip: !versionOracle}, () => {
  const directory = mkdtempSync(join(tmpdir(), 'cuerill-module-version-'));
  const manifest = 'module:"example.test/app@v0"\nlanguage: version:"v0.17.0"';
  const main = 'package app\nx:1';
  try {
    mkdirSync(join(directory,'cue.mod'));
    writeFileSync(join(directory,'cue.mod/module.cue'),manifest);
    writeFileSync(join(directory,'main.cue'),main);
    const misplaced = /@version must be the first file attribute/;
    for (const [file, preamble, line, code, diagnostic, column = 1] of [
      ['peer.cue','@version(v0.17.0)\n@if(prod)\npackage other',1,'conflict',/@version.*module/],
      ['peer.cue','@version(v0.18.0)\n@ignore()\npackage other',1,'conflict',/@version.*module/],
      ['peer.cue','@version(v0.17.0)\npackage other',1,'conflict',/@version.*module/],
      ['peer.cue','@version(foo)\n@ignore()\npackage other',1,'syntax',/invalid @version attribute/],
      ['peer.cue','@if(prod)\n@version(v0.17.0)\npackage other',2,'syntax',misplaced],
      ['peer.cue','@if(prod)\npackage other\n@version(v0.17.0)',3,'syntax',misplaced],
      ['peer.cue','@version(v0.17.0)\npackage other\n@version(v0.17.0)',3,'syntax',misplaced],
      ['peer.cue','@version(v0.17.0)\n@version(v0.17.0)\npackage other',2,'syntax',/repeated @version attribute/],
      ['peer.cue','@version(foo)\n@version(v0.17.0)\npackage other',1,'syntax',/invalid @version attribute/],
      ['peer_test.cue','package other\n@version(v0.17.0)',2,'syntax',misplaced],
      ['peer_tool.cue','@version(v0.17.0)\npackage other',1,'conflict',/@version.*module/],
      ['peer.cue','package other\nimport "list"\n@version(v0.17.0)\nlocal:list.Sum([])',3,'syntax',misplaced],
      ['peer.cue','package other\nimport (\n"list"\n)\n@version(v0.17.0)\nlocal:list.Sum([])',5,'syntax',misplaced],
      ['peer.cue','package other\nlocal:{value:1}\n@version(v0.17.0)',3,'syntax',misplaced],
      ['peer.cue','package other\nlocal: 1, @version(v0.17.0)',2,'syntax',misplaced,11],
      ['peer.cue','package other\nimport "list" @version(v0.17.0)\nlocal:list.Sum([])',2,'syntax',/expected ','/,15],
      ['peer_test.cue','package other\nlocal:1,\n@version(v0.17.0)',3,'syntax',misplaced],
      ['peer_tool.cue','@if(other)\npackage other\nlocal:[1] @tag(value) // comment\n@version(v0.17.0)',4,'syntax',misplaced],
    ]) {
      const peer = preamble + '\ny:2';
      writeFileSync(join(directory,file),peer);
      const result = spawnSync(versionOracle,['export','.:app'],{
        cwd:directory,encoding:'utf8',timeout:10000,
      });
      rmSync(join(directory,file));
      if (result.error) throw result.error;
      assert.notEqual(result.status,0,preamble);
      assert.match(result.stderr,diagnostic);
      assert.ok(result.stderr.includes(file + ':' + line + ':' + column),result.stderr);
      const files = {'cue.mod/module.cue':manifest,'main.cue':main,[file]:peer};
      assert.throws(() => loadModule({
        readFile: path => files[path],
        listFiles: path => path === '.' ? ['main.cue',file] : undefined,
      },{packageName:'app'}), error => {
        assert.equal(error.diagnostic?.code,code);
        const [source] = error.diagnostic.sources;
        assert.deepEqual([source.file,source.line,source.column],[file,line,column]);
        return true;
      },preamble);
    }

    for (const declarations of [
      'local: 1 @version(v0.17.0)',
      'local: 1. @version(v0.17.0)',
      'local: {\n@version(v0.17.0)\nvalue: 1\n}',
      'local: [{value: 1 @version(v0.17.0)}]',
      'local: "@version(v0.17.0)" // @version(v0.17.0)',
      'local: """\n@version(v0.17.0)\n"""',
      'local: """\nfirst\\\nsecond @version(v0.17.0)\n"""',
      'local: #"@version(v0.17.0)"#',
      String.raw`local: "\("@version(v0.17.0)")"`,
    ]) {
      const peer = 'package other\n' + declarations;
      writeFileSync(join(directory,'peer.cue'),peer);
      const result = spawnSync(versionOracle,['export','.:app'],{
        cwd:directory,encoding:'utf8',timeout:10000,
      });
      if (result.error) throw result.error;
      assert.equal(result.status,0,result.stderr);
      const files = {'cue.mod/module.cue':manifest,'main.cue':main,'peer.cue':peer};
      const program = loadModule({
        readFile: path => files[path],
        listFiles: path => path === '.' ? ['main.cue','peer.cue'] : undefined,
      },{packageName:'app'});
      assert.deepEqual(JSON.parse(program.exportJson()),JSON.parse(result.stdout),declarations);
    }
  } finally {
    rmSync(directory,{recursive:true,force:true});
  }
});

test('module adapter agrees with CUE on inherited package instances and a pinned dependency snapshot', () => {
  const temp = mkdtempSync(join(tmpdir(), 'cuerill-modules-'));
  const files = new Map([
    ['cue.mod/module.cue','module:"example.test/app@v0"\nlanguage: version:"v0.17.0"\ndeps: {"dep.test/net@v1": v:"v1.2.0", "dep.test/shared@v1": {v:"v1.0.0",default:true}, "dep.test/shared@v2": v:"v2.0.0"}'],
    ['cue.mod/local-module.cue','deps: {"dep.test/net@v1": replaceWith:"./net", "dep.test/shared@v1": replaceWith:"./shared1", "dep.test/shared@v2": replaceWith:"./shared2"}'],
    ['defaults.cue','package app\n#Config:{port!:int,name:*"app"|string}\nregion:"default"'],
    ['env/policy.cue','package app\nlayer:"inherited"'],
    ['prod.cue','@if(prod &&\n (!audit || inspect))\npackage app\nmode:"prod"'],
    ['env/dev/local.cue','@if(!prod || (audit && !inspect)),package app\nmode:"local"'],
    ['env/dev/ignored.cue','@ignore(")")\npackage app\nimport skipped "ignored.test/not-installed"\nmode:skipped.name'],
    ['env/dev/app.cue','package app\nimport "dep.test/net/ports@v1:limits"\nx:#Config & {port:limits.#HTTPS}'],
    ['env/dev/preview.cue','package preview\npreview:true'],
    ['env/dev/_ignored.cue','package app\nignored:true'],
    ['net/cue.mod/module.cue','module:"dep.test/net@v1"\nlanguage: version:"v0.17.0"\ndeps: "dep.test/shared@v2": v:"v2.0.0"'],
    ['net/shared.cue','package limits\n#HTTPS:443'],
    ['net/ports/prod.cue','@if(prod)\npackage limits\n#HTTPS:9'],
    ['net/ports/default.cue','@if(!prod)\npackage limits\n#HTTPS:443'],
    ['net/ports/port.cue','package limits\nimport "dep.test/shared/flags"\n#HTTP:80\n#HTTPS:flags.port'],
    ['shared1/cue.mod/module.cue','module:"dep.test/shared@v1"\nlanguage: version:"v0.17.0"'],
    ['shared1/flags/flags.cue','package flags\nport:443'],
    ['shared2/cue.mod/module.cue','module:"dep.test/shared@v2"\nlanguage: version:"v0.17.0"'],
    ['shared2/root.cue','package shared\nport:80'],
  ]);
  try {
    for (const [relative, text] of files) {
      const parent = relative.split('/').slice(0,-1).join('/');
      mkdirSync(join(temp,parent),{recursive:true});
      writeFileSync(join(temp,relative),text);
    }
    const disk = root => ({
      readFile(path) {
        try {
          return readFileSync(join(root,path),'utf8');
        } catch (error) {
          if (error.code === 'ENOENT') return undefined;
          throw error;
        }
      },
      listFiles(directory) {
        try {
          return readdirSync(join(root,directory),{withFileTypes:true}).filter(entry=>entry.isFile()).map(entry=>entry.name);
        } catch (error) {
          if (error.code === 'ENOENT') return undefined;
          throw error;
        }
      },
    });
    const root = disk(temp);
    const packages = {...root,
      resolveLocalModule: ({module,directory}) => {
        const roots = new Map([
          ['dep.test/net@v1','./net'],
          ['dep.test/shared@v1','./shared1'],
          ['dep.test/shared@v2','./shared2'],
        ]);
        assert.equal(directory,roots.get(module));
        return disk(join(temp,directory));
      },
      resolveModule: () => assert.fail('a local replacement must resolve through the local host'),
    };
    for (const [name, buildTags, mode] of [
      ['app',[],'local'], ['app',['prod'],'prod'], ['app',['prod','audit'],'local'],
      ['app',['prod','audit','inspect'],'prod'], ['preview',[],undefined],
    ]) {
      const options = {directory:'env/dev',packageName:name,buildTags};
      const actual = loadModule(packages, options);
      const expected = spawnSync(cue,['export',...buildTags.flatMap(tag => ['-t',tag]),'./env/dev:'+name],{
        cwd:temp,encoding:'utf8',timeout:10_000,env:{...process.env,CUE_REGISTRY:'none'},
      });
      assert.equal(expected.status,0,expected.stderr);
      assert.deepEqual(JSON.parse(actual.exportJson()),JSON.parse(expected.stdout));
      assert.equal(actual.exportJson(),loadModule(packages,options).exportJson());
      if (name === 'app') {
        assert.deepEqual(JSON.parse(actual.exportJson('mode')),mode);
        assert.deepEqual(JSON.parse(JSON.stringify(actual.complete('#Config',{port:443}).value)),{name:'app',port:443});
        assert.equal(actual.compile('#Config').check({name:'app',port:443}),true);
      }
    }
  } finally {
    rmSync(temp,{recursive:true,force:true});
  }
});


test('data-driven fields compose with layered definitions from a pinned module', () => {
  const directory = mkdtempSync(join(tmpdir(),'cuerill-layered-module-'));
  const dependency = new Map([
    ['cue.mod/module.cue','module:"dep.test/catalog@v1"\nlanguage:version:"v0.17.0"'],
    ['defaults.cue','package policies\n#Defaults:{settings:{#Bias:*2|int},bias:settings.#Bias}'],
  ]);
  const files = new Map([
    ['cue.mod/module.cue','module:"example.test/app@v0"\nlanguage:version:"v0.17.0"\ndeps:"dep.test/catalog@v1":v:"v1.2.0"'],
    ['cue.mod/local-module.cue','deps:"dep.test/catalog@v1":replaceWith:"./catalog"'],
    ['base.cue','package app\nimport "dep.test/catalog@v1:policies"\n#Base:policies.#Defaults'],
    ['env/refinement.cue','package app\n#Local:{#Base,settings:{#Bias:3}}'],
    ['env/rules.cue',[
      'package app',
      '#Rule:{',
      '    #Local',
      '    port!:int',
      '    if port > 1024 {tls:*true|bool}',
      '    items!:[...int]',
      '    out:[for n in items if n > 0 {n*2}]',
      '    services!:{[string]:int}',
      String.raw`    routes:{for name,endpoint in services if endpoint > 0 {"\(name)":{port:endpoint,enabled:*true|bool}}}`,
      '}',
    ].join('\n')],
  ]);
  const fileView = sources => ({
    readFile: path => sources.get(path),
    listFiles: dir => [...sources.keys()].flatMap(path => {
      const components = path.split('/');
      const file = components.pop();
      return (components.join('/') || '.') === dir ? [file] : [];
    }).reverse(),
  });
  const host = {
    ...fileView(files),
    resolveLocalModule(request) {
      assert.deepEqual(request,{module:'dep.test/catalog@v1',directory:'./catalog'});
      return fileView(dependency);
    },
    resolveModule: () => assert.fail('Expected the pinned module to use its local replacement'),
  };
  const write = (path,text) => {
    const file = join(directory,path);
    mkdirSync(join(directory,...path.split('/').slice(0,-1)),{recursive:true});
    writeFileSync(file,text);
  };
  const options = {directory:'env',packageName:'app'};

  try {
    for (const [path,text] of files) write(path,text);
    for (const [path,text] of dependency) write('catalog/' + path,text);
    const program = loadModule(host,options);
    const validator = program.compile('#Rule');
    assert.equal(program.languageVersion,'v0.17.0');
    assert.equal(program.evaluate('#Base').value.bias,2);
    const types = program.types('#Rule');
    assert.deepEqual(types,loadModule(host,options).types('#Rule'));
    assert.match(types.declaration,/"bias": 3/);
    for (const name of ['port','items','services']) {
      assert.ok(types.declaration.includes(JSON.stringify(name) + ':'),types.declaration);
    }
    assert.ok(types.runtimeOnly.includes('comprehension expansion'));
    assert.ok(types.runtimeOnly.includes('numeric bounds'));

    const concrete = {
      port:2048,items:[1],out:[2],settings:{},bias:3,tls:true,
      routes:{https:{port:443,enabled:true}},
    };
    for (const [data,valid] of [
      [{port:2048,items:[1,-2,3]},true],
      [{port:1024,items:[1,-2,3]},true],
      [{port:2048,items:[],tls:false},true],
      [concrete,true],
      [{...concrete,port:1024},false],
      [{...concrete,bias:2},false],
      [{...concrete,out:[3]},false],
      [{...concrete,routes:{...concrete.routes,unknown:{port:443,enabled:true}}},false],
      [{...concrete,extra:true},false],
      [{items:[]},false],
    ]) {
      const input = {services:{https:443,disabled:0},...data};
      const text = 'package app\nresult:#Rule & ' + JSON.stringify(input);
      write('env/result.cue',text);
      files.set('env/result.cue',text);
      const official = spawnSync(cue,['export','-e','result','./env:app'],{
        cwd:directory,encoding:'utf8',timeout:10_000,env:{...process.env,CUE_REGISTRY:'none'},
      });
      if (official.error) throw official.error;
      assert.equal(official.status === 0,valid,text + '\n' + official.stderr);
      const authored = loadModule(host,options);
      const evaluation = authored.evaluate('result');
      const completion = program.complete('#Rule',input);
      assert.equal(evaluation.ok,valid,text);
      assert.equal(completion.ok,valid,text);
      const checked = valid ? JSON.parse(official.stdout) : input;
      assert.equal(validator.check(checked),valid,text);
      assert.equal(validator.validate(checked).ok,valid,text);
      if (valid) {
        const exported = authored.exportJson('result');
        assert.deepEqual(JSON.parse(exported),checked,text);
        assert.deepEqual(JSON.parse(JSON.stringify(completion.value)),checked,text);
        assert.equal(loadModule(host,options).exportJson('result'),exported,text);
      }
    }
  } finally {
    rmSync(directory,{recursive:true,force:true});
  }
});

test('ordered guards reject embeddings that need to refine the guard or generated field', () => {
  for (const [embedded, message] of [
    ['port:int',/independent of embedded constraints/],
    ['tls:bool',/embeddings and generated fields/],
  ]) {
    const schema = '#Base:{' + embedded + '}\n#Rule:{#Base,port!:int,if port > 1024 {tls:true}}';
    const source = schema + '\nx:#Rule & {port:2048}';
    const official = reference(source,['export','-e','x','-']);
    assert.equal(official.status,0,official.stderr);
    assert.throws(() => load(source), error =>
      error.diagnostic?.code === 'unsupported' && message.test(error.diagnostic.message), source);
  }
});

test('build attributes preserve official CUE package discovery and syntax errors', () => {
  const temp = mkdtempSync(join(tmpdir(), 'cuerill-build-attrs-'));
  const manifest = 'module:"example.test/app@v0"\nlanguage: version:"v0.17.0"';
  const defaultRoot = 'package app\nx:1';
  try {
    mkdirSync(join(temp,'cue.mod'));
    mkdirSync(join(temp,'sub'));
    for (const [leaf, sibling, qualifier, accepted, root = defaultRoot] of [
      ['@if(prod)\npackage app\ny:2', undefined, ':app', true],
      ['@ignore(@meta(")"); 123)\npackage other\ny:2', undefined, ':app', true],
      ['@if(prod)\npackage app\ny:2', undefined, '', false],
      ['@if(prod)\npackage app\ny:2', 'package other\nz:3', '', false],
      ['package sub\ny:2', 'package other\nz:3', '', false],
      ['@if(prod)\npackage sub\ny:2', 'package other\nz:3', '', true, 'package sub\nx:1'],
      ['@ignore()\npackage sub\ny:2', 'package other\nz:3', '', true, 'package sub\nx:1'],
      ['@if(prod)\npackage app\ny: {', 'package other\nz:3', '', false],
      ['@ignore()\npackage app\nimport (', 'package other\nz:3', '', false],
      ['@ignore(2e)\npackage app', 'package other\nz:3', '', false],
      ['\uFEFF@if(!π && !_# && !#)\npackage app\ny:2', undefined, '', true],
    ]) {
      const files = new Map([['cue.mod/module.cue',manifest],['root.cue',root],['sub/a.cue',leaf]]);
      if (sibling !== undefined) files.set('sub/b.cue',sibling);
      else rmSync(join(temp,'sub/b.cue'),{force:true});

      for (const [relative,text] of files) writeFileSync(join(temp,relative),text);
      const expected = spawnSync(cue,['export','./sub'+qualifier],{
        cwd:temp,encoding:'utf8',timeout:10_000,env:{...process.env,CUE_REGISTRY:'none'},
      });
      assert.equal(expected.status === 0,accepted,leaf+'\n'+expected.stderr);
      const host = {
        readFile: file => files.get(file),
        listFiles: directory => [...files.keys()].flatMap(path => {
          const index = path.lastIndexOf('/');
          return (index === -1 ? '.' : path.slice(0,index)) === directory ? [path.slice(index+1)] : [];
        }),
      };
      const options = {directory:'sub',...(qualifier ? {packageName:qualifier.slice(1)} : {})};
      if (accepted) {
        assert.deepEqual(JSON.parse(loadModule(host,options).exportJson()),JSON.parse(expected.stdout),leaf);
      } else {
        assert.throws(() => loadModule(host,options),err =>
          ['syntax','conflict','reference'].includes(err.diagnostic?.code),leaf);
      }
    }
  } finally {
    rmSync(temp,{recursive:true,force:true});
  }
});


test('local module manifests retain selected pins and replace module instances as in official CUE', () => {
  const temp = mkdtempSync(join(tmpdir(), 'cuerill-local-module-'));
  const source = 'module:"example.test/app@v0"\nlanguage:version:"v0.17.0"';
  const fixture = new Map([
    ['replacement/cue.mod/module.cue','module:"dep.test/lib@v1"\nlanguage:version:"v0.17.0"'],
    ['replacement/lib.cue','package lib\nimport "dep.test/lib/sub@v1"\nx:sub.x'],
    ['replacement/sub/sub.cue','package sub\nx:42'],
  ]);
  try {
    const writeFixture = (files) => {
      for (const [relative,text] of files) {
        mkdirSync(join(temp,relative,'..'),{recursive:true});
        writeFileSync(join(temp,relative),text);
      }
    };
    const basePin = 'deps:"dep.test/lib@v1":v:"v1.2.0"';
    const replacement = 'deps:"dep.test/lib@v1":replaceWith:"./replacement"';
    writeFixture(fixture);
    for (const [base, local, location, accepted, selfMajor = "@v1"] of [
      [basePin,replacement,'dep.test/lib',true],
      [basePin,'language?:version:"v0.17.0"\n'+replacement,'dep.test/lib',true],
      [basePin,'language?:version:"v0.16.0"\n'+replacement,'dep.test/lib',false],
      [basePin,'language:version?:_|_\n'+replacement,'dep.test/lib',false],
      [basePin,'language?:42\n'+replacement,'dep.test/lib',false],
      [basePin,'language:version:"v0.16.0"\n'+replacement,'dep.test/lib',false],
      [basePin+'\n'+basePin+'\n'+basePin.replace('v:"v1.2.0"','default:true'),replacement+'\ndeps:"dep.test/lib@v1":{}','dep.test/lib',true],
      [basePin+'\n'+basePin.replace('v1.2.0','v1.3.0'),replacement,'dep.test/lib',false],
      [basePin,replacement+'\ndeps:"dep.test/lib@v1":v:"v1.3.0"\ndeps:"dep.test/lib@v1":v:"v1.4.0"','dep.test/lib',false],
      [basePin,'deps:"dep.test/lib@v1":{v:null,replaceWith:"./replacement"}','dep.test/lib',false],
      [basePin,'deps:"dep.test/lib@v1":{v:"",replaceWith:"./replacement"}','dep.test/lib',false],
      ['', 'deps:{"dep.test/lib@v1":{v:"v1.0.0",default:true,replaceWith:"./replacement"}, "dep.test/lib@v2":{default:true,replaceWith:"./other"}}','dep.test/lib@v1',false],
      ['',replacement,'dep.test/lib@v1',true],
      ['',replacement,'dep.test/lib@v1',false,''],
      [basePin,replacement,'dep.test/lib@v1',true,''],
      ['',replacement,'dep.test/lib',false],
      [basePin,'','dep.test/lib',false],
      ['', 'deps:"dep.test/lib":{v:"v1.3.0",replaceWith:"./replacement"}','dep.test/lib',true],
      [basePin,'module:"wrong.test/root@v0"\n'+replacement,'dep.test/lib',false],
    ]) {
      const files = new Map([
        ['cue.mod/module.cue',source+'\n'+base],
        ['cue.mod/local-module.cue',local],
        ['app.cue','package app\nimport '+JSON.stringify(location)+'\nvalue:lib.x'],
      ]);
      writeFixture(files);
      writeFileSync(join(temp,'replacement/lib.cue'), 'package lib\nimport "dep.test/lib/sub'+selfMajor+'"\nx:sub.x');
      const expected = spawnSync(cue,['export','.'],{
        cwd:temp,encoding:'utf8',timeout:10_000,env:{...process.env,CUE_REGISTRY:'none'},
      });
      assert.equal(expected.status === 0,accepted,expected.stderr);
      const tree = (root) => ({
        readFile(path) {
          try {
            return readFileSync(join(root,path),'utf8');
          } catch (error) {
            if (error.code === 'ENOENT') return undefined;
            throw error;
          }
        },
        listFiles(path) {
          try {
            return readdirSync(join(root,path),{withFileTypes:true}).filter(item => item.isFile()).map(item => item.name);
          } catch (error) {
            if (error.code === 'ENOENT') return undefined;
            throw error;
          }
        },
      });
      const host = {...tree(temp),resolveLocalModule: ({module,directory}) => {
        assert.equal(module,'dep.test/lib@v1');
        assert.equal(directory,'./replacement');
        return tree(join(temp,directory));
      }};
      if (accepted) {
        const loaded = loadModule(host);
        assert.deepEqual(JSON.parse(loaded.exportJson()),JSON.parse(expected.stdout));
        assert.equal(loaded.exportJson(),loadModule(host).exportJson());
      } else {
        assert.throws(() => loadModule(host),error => ['reference','conflict','type','unsupported'].includes(error.diagnostic?.code));
      }
    }
  } finally {
    rmSync(temp,{recursive:true,force:true});
  }
});

test('versioned module replacements agree with official CUE on pins and package identity', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'cuerill-replacement-registry-'));
  const snapshots = new Map();
  const images = new Map();
  const original = 'example.test/original@v1';
  const physical = 'example.test/snapshot@v1';
  const rootFiles = new Map([
    ['cue.mod/module.cue','module:"example.test/app@v0"\nlanguage:version:"v0.17.0"\ndeps:"'+original+'":v:"v1.0.0"'],
    ['app.cue','package app\nimport ("example.test/original@v1:lib"\n"example.test/original/sub@v1")\nresult:lib.#Item & sub.#Defaults\nselected:lib.version'],
  ]);
  let registry;
  try {
    const write = (root, files) => {
      for (const [name,text] of files) {
        mkdirSync(join(root,name,'..'),{recursive:true});
        writeFileSync(join(root,name),text);
      }
    };
    for (const [repo, version, value] of [['snapshot','v1.1.0',11],['snapshot','v1.4.0',14],['bridge','v1.1.0',11]]) {
      const module = 'example.test/'+repo+'@v1';
      const files = new Map([
        ['cue.mod/module.cue','module:"'+module+'"\nlanguage:version:"v0.17.0"\nsource:kind:"self"'],
        ['lib.cue','package lib\nimport "example.test/'+repo+'/sub@v1"\n#Item: sub.#Item\nversion:'+value],
        ['sub/sub.cue','package sub\n#Item:{_n:int,value:_n}\n#Defaults:{_n:42,...}\nn:'+value],
      ]);
      snapshots.set(module+':'+version,files);
      const moduleRoot = join(temp,repo+'-'+version);
      const image = join(temp,repo+'-'+version+'-oci');
      write(moduleRoot,files);
      const published = spawnSync(cue,['mod','publish',version,'--out',image],{
        cwd:moduleRoot,encoding:'utf8',timeout:10_000,env:{...process.env,CUE_REGISTRY:'127.0.0.1:1+insecure'},
      });
      assert.equal(published.status,0,published.stderr);
      const descriptor = JSON.parse(readFileSync(join(image,'index.json'),'utf8')).manifests[0];
      images.set(repo+':'+version,{repo,image,descriptor});
    }

    registry = Bun.serve({
      hostname:'127.0.0.1',
      port:0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === '/v2/') return new Response();
        const match = /^\/v2\/example\.test\/(snapshot|bridge)\/(manifests|blobs)\/([A-Za-z0-9:.]+)$/.exec(path);
        if (!match) return new Response(null,{status:404});

        const [,repo,kind,reference] = match;
        const isManifest = kind === 'manifests';
        const tagged = images.get(repo+':'+reference);
        const digest = tagged?.descriptor.digest ?? reference;
        if (!/^sha256:[a-f0-9]{64}$/.test(digest)) return new Response(null,{status:404});
        const candidates = tagged ? [tagged] : [...images.values()].filter(image => image.repo === repo);
        for (const {image,descriptor} of candidates) {
          if (isManifest && descriptor.digest !== digest) continue;
          try {
            const bytes = readFileSync(join(image,'blobs',digest.replace(':','/')));
            return new Response(request.method === 'HEAD' ? null : bytes,{
              headers:{
                'Content-Type':isManifest ? descriptor.mediaType : 'application/octet-stream',
                'Content-Length':String(bytes.length),
                'Docker-Content-Digest':digest,
              },
            });
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
          }
        }
        return new Response(null,{status:404});
      },
    });
    const tree = (files) => ({
      readFile: path => files.get(path),
      listFiles: directory => [...files.keys()].flatMap(path => {
        const end = path.lastIndexOf('/');
        return (end < 0 ? '.' : path.slice(0,end)) === directory ? [path.slice(end+1)] : [];
      }),
    });
    const bridge = new Map([
      ['cue.mod/module.cue','module:"example.test/ctx@v1"\nlanguage:version:"v0.17.0"\ndeps:"'+original+'":{v:"v1.0.0",default:true}'],
      ['ctx.cue','package ctx\nimport "example.test/snapshot/sub"\n#Item:sub.#Item\nout:sub.n'],
    ]);
    const host = {...tree(rootFiles),resolveLocalModule: ({module,directory}) => {
      assert.equal(module,'example.test/ctx@v1');
      assert.equal(directory,'./ctx');
      return tree(bridge);
    },resolveModule: ({module,version}) => {
      const snapshot = snapshots.get(module+':'+version);
      assert.ok(snapshot,module+':'+version);
      return tree(snapshot);
    }};
    const root = join(temp,'root');
    write(join(root,'ctx'),bridge);
    const app = rootFiles.get('app.cue');
    const bridgeProgram = bridge.get('ctx.cue');
    const manifest = rootFiles.get('cue.mod/module.cue');
    const extraImports = 'physical "example.test/snapshot@v1:lib"\nphysicalSub "example.test/snapshot/sub@v1"';
    const withDirect = app.replace('"example.test/original/sub@v1")','"example.test/original/sub@v1"\n'+extraImports+')');
    for (const [target, targetPin, selected, direct] of [
      ['example.test/snapshot@v1.1.0','',11],
      ['example.test/snapshot@v1.1.0',',"'+physical+'":v:"v1.4.0"',14],
      ['example.test/snapshot@v1.4.0',',"'+physical+'":v:"v1.1.0"',11],
      ['example.test/snapshot@v1',',"'+physical+'":v:"v1.4.0"',14],
      ['example.test/snapshot',',"'+physical+'":{v:"v1.4.0",default:true}',14],
      ['example.test/snapshot@v1.1.0',',"'+physical+'":v:"v1.4.0"',14,'separate'],
      ['example.test/snapshot@v1.1.0',',"'+physical+'":v:"v1.4.0"',14,'mixed'],
      ['example.test/snapshot@v1.1.0',',"'+physical+'":v:"v1.4.0"',undefined,'physical-only'],
      ['example.test/snapshot@v1.1.0',',"'+physical+'":v:"v1.4.0"',14,'contextual'],
      ['example.test/snapshot@v1.1.0',',"'+physical+'":v:"v1.4.0"',undefined,'contextual-bare'],
      ['example.test/snapshot@v1.1.0',',"'+physical+'":v:"v1.4.0"',undefined,'contextual-unpinned'],
      ['example.test/snapshot',',"'+physical+'":v:"v1.4.0"',undefined],
      ['example.test/snapshot@v1','',undefined],
      ['example.test/bridge@v1.1.0',',"'+physical+'":v:"v1.4.0","example.test/bridge@v1":{v:"v1.1.0",replaceWith:"example.test/snapshot@v1.4.0"}',11,'chain'],
    ]) {
      const contextual = direct?.startsWith('contextual');
      const chain = direct === 'chain';
      bridge.set('ctx.cue',chain ?
        'package ctx\nimport (b "example.test/bridge/sub@v1"\nc "example.test/snapshot/sub@v1")\nout:[b.n,c.n]' :
        bridgeProgram);
      write(join(root,'ctx'),bridge);
      rootFiles.set('cue.mod/module.cue',direct === 'contextual-unpinned' ? manifest.split('\ndeps:')[0] : manifest);
      const local = contextual || chain ? ',"example.test/ctx@v1":replaceWith:"./ctx"' : '';
      rootFiles.set('cue.mod/local-module.cue','deps:{"'+original+'":replaceWith:'+JSON.stringify(target)+targetPin+local+'}');
      if (direct === 'physical-only') {
        rootFiles.set('app.cue','package app\nimport physical "example.test/snapshot@v1:lib"\nout:physical.version');
      } else if (direct === 'contextual-unpinned' || chain) {
        rootFiles.set('app.cue','package app\nimport "example.test/ctx@v1"\nresult:ctx.out');
      } else if (contextual) {
        const major = direct === 'contextual' ? '@v1' : '';
        rootFiles.set('app.cue','package app\nimport ("example.test/ctx@v1"\nphysicalSub "example.test/snapshot/sub'+major+'")\nresult:ctx.#Item & physicalSub.#Defaults');
      } else {
        rootFiles.set('app.cue',direct === undefined ? app :
          withDirect+'\ndirect:physical.version\nseparate:physical.#Item & physicalSub.#Defaults'+
          (direct === 'mixed' ? '\nmixed:lib.#Item & physicalSub.#Defaults' : ''));
      }
      write(root,rootFiles);
      const processHandle = Bun.spawn([cue,'export','.'],{
        cwd:root,stdout:'pipe',stderr:'pipe',
        env:{...process.env,CUE_REGISTRY:'127.0.0.1:'+registry.port+'+insecure',CUE_CACHE_DIR:join(temp,'cache')},
      });
      const timer = setTimeout(() => processHandle.kill(),10_000);
      try {
        const [status,stdout,stderr] = await Promise.all([
          processHandle.exited, new Response(processHandle.stdout).text(), new Response(processHandle.stderr).text(),
        ]);
        if (selected === undefined) {
          assert.notEqual(status,0,stderr);
          assert.throws(() => loadModule(host).exportJson(),target);
        } else {
          assert.equal(status,0,JSON.stringify({target,targetPin,direct})+"\n"+stderr);
          const expected = JSON.parse(stdout);
          const separately = direct === undefined ? {} : {direct:selected,separate:{value:42}};
          const mixed = direct === 'mixed' ? {mixed:{value:42}} : {};
          if (chain) assert.deepEqual(expected,{result:[selected,selected]});
          else assert.deepEqual(expected,contextual ? {result:{value:42}} : {result:{value:42},selected,...separately,...mixed});
          assert.deepEqual(JSON.parse(loadModule(host).exportJson()),expected);
        }
      } finally {
        clearTimeout(timer);
      }
    }

  } finally {
    registry?.stop(true);
    // The official loader makes downloaded modules read-only.
    const restoreDirectoryWrites = (root) => {
      chmodSync(root,0o700);
      for (const entry of readdirSync(root,{withFileTypes:true})) {
        if (entry.isDirectory()) restoreDirectoryWrites(join(root,entry.name));
      }
    };
    restoreDirectoryWrites(temp);
    rmSync(temp,{recursive:true,force:true});
  }
});


test('manifest data form unifies fields and agrees with CUE on its syntax boundary', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cuerill-manifest-data-'));
  const base = 'module:"example.test/app@v0"\nlanguage:version:"v0.17.0"';
  const app = 'package app\nvalue:42';
  try {
    mkdirSync(join(directory,'cue.mod'));
    writeFileSync(join(directory,'app.cue'),app);
    for (const [manifest, accepted] of [
      [base+'\n'+base,true],
      ['\uFEFF'+base,true],
      ['{'+base.replace('\n',',')+'}',true],
      [base+'\ncustom:"example.test/tool":{n:[{a:1}], _ok:true}\ncustom:"example.test/tool":{n:[{b:2}],ignored?:_|_}',true],
      [base+'\ncustom:"example.test/tool":{n!:- 1,n:-1}',true],
      [base+'\ncustom:"example.test/tool":{{a:1}, bytes:\'x\'}',true],
      [base+'\nmodule:"example.test/other@v0"',false],
      [base+'\ncustom:"example.test/tool":{n:1,n:1.0}',false],
      [base+'\ncustom:"example.test/tool":{n:[1,2],n:[1]}',false],
      [base+'\ncustom:"example.test/tool":{n:\'x\',n:"x"}',false],
      [base+'\ncustom:"example.test/tool":{n!:1}',false],
      [base+'\ncustom:"example.test/tool":{n:[1,...]}',false],
      [base+'\ncustom:"example.test/tool":{n:(1)}',false],
      [base+'\ncustom:"example.test/tool":{n?:--1}',false],
      [base+'\ncustom:"example.test/tool":{["x"]:1}',false],
      [base+'\ncustom:"example.test/tool":{n:1} & {q:2}',false],
      ['package _\n'+base,false],
    ]) {
      writeFileSync(join(directory,'cue.mod/module.cue'),manifest);
      const official = spawnSync(cue,['export','.'],{
        cwd:directory,encoding:'utf8',timeout:10_000,env:{...process.env,CUE_REGISTRY:'none'},
      });
      assert.equal(official.status === 0,accepted,manifest+'\n'+official.stderr);
      const files = new Map([['cue.mod/module.cue',manifest],['app.cue',app]]);
      const host = {readFile: name => files.get(name),listFiles: path => path === '.' ? ['app.cue'] : []};
      if (accepted) {
        assert.equal(loadModule(host).exportJson(),JSON.stringify(JSON.parse(official.stdout)));
      } else {
        assert.throws(() => loadModule(host),error =>
          error instanceof CueError && error.diagnostic.sources[0].file === 'cue.mod/module.cue',manifest);
      }
    }
  } finally {
    rmSync(directory,{recursive:true,force:true});
  }
});


test('legacy vendor packages agree with official CUE on composition, identities, and overlap', () => {
  const directory = mkdtempSync(join(tmpdir(),'cuerill-legacy-vendor-'));
  const base = 'module:"example.test/app@v0"\nlanguage:version:"v0.17.0"';
  const tree = files => ({
    readFile: name => files.get(name),
    listFiles: dir => [...files.keys()].flatMap(name => {
      const i = name.lastIndexOf('/');
      return (i < 0 ? '.' : name.slice(0,i)) === dir ? [name.slice(i+1)] : [];
    }),
  });
  const vendorPackage = 'cue.mod/pkg/dep.test/lib';
  const generatedPackage = 'cue.mod/gen/dep.test/lib';
  const nestedCase = (marker, genLeaf = 'package sub', parentImport = 'none') => ({
    import: parentImport === 'discovered' ? '("dep.test/lib/sub"\n"dep.test/helper")' : '"dep.test/lib/sub"',
    expr: parentImport === 'discovered' ? 'sub & {other:helper.value}' : 'sub',
    paths: [
      [vendorPackage+'/sub/sub.cue','@version(v0.17.0)\npackage sub\npkgLeaf:true'],
      [vendorPackage+'/parent.cue',parentImport === 'none'
        ? 'package sub\npkgParent:true'
        : 'package sub\nimport "dep.test/helper"\npkgParent:helper.value'],
      [generatedPackage+'/parent.cue','package sub\ngenParent:true'],
      [generatedPackage+'/sub/sub.cue',genLeaf+'\ngenLeaf:true'],
      ['cue.mod/gen/dep.test/scope.cue','package sub\ngenScope:true'],
      ['cue.mod/pkg/dep.test/helper/helper.cue','package helper\nvalue:42'],
      ...(marker === 'manifest' ? [[vendorPackage+'/cue.mod/module.cue','{}']] : []),
      ...(marker === 'file' ? [[vendorPackage+'/cue.mod','']] : []),
    ],
    emptyMarker: marker === 'empty' ? vendorPackage+'/cue.mod' : undefined,
    error: parentImport === 'undiscovered' ? 'reference' : undefined,
  });
  const cases = [
    nestedCase('manifest'),
    nestedCase('file','@ignore()\npackage other'),
    nestedCase('empty','package other'),
    nestedCase('manifest','package sub','undiscovered'),
    nestedCase('manifest','package sub','discovered'),
    {
      ...nestedCase('manifest'),
      import: '("dep.test/lib/sub"\n"encoding/json")',
      expr: 'json.Marshal(sub)',
    },
    {
      ...nestedCase('manifest'),
      paths: nestedCase('manifest').paths.map(([name,text]) =>
        name === vendorPackage+'/sub/sub.cue' ? [vendorPackage+'/sub/sub_tool.cue',text] : [name,text]),
    },
    {
      import: '"dep.test/lib"',
      expr: 'lib.value',
      paths: [
        [vendorPackage+'/lib.cue','package lib\nvalue:42'],
        [vendorPackage+'/bad.cue','package other\nx:)'],
      ],
      error: 'unsupported',
      errorFile: vendorPackage+'/bad.cue',
    },
    {
      import: '"dep.test/lib"',
      expr: 'lib.value',
      pins: 'deps:{"dep.test/lib@v1":v:"v1.2.0","dep.test/lib@v2":v:"v2.1.0"}',
      local: 'deps:{"dep.test/lib@v1":replaceWith:"./replacement","dep.test/lib@v2":replaceWith:"./replacement2"}',
      paths: [[vendorPackage+'/vendor.cue','package lib\nvalue:42']],
      replacement: [
        ['cue.mod/module.cue','module:"dep.test/lib@v1"\nlanguage:version:"v0.17.0"'],
        ['lib.cue','package lib\nvalue:1'],
      ],
      secondMajor: true,
    },
    {
      import: '"dep.test/lib@v1:rules"',
      expr: 'rules.value',
      paths: [
        ['cue.mod/gen/dep.test/lib/a.cue','package rules\nvalue:gen:1'],
        ['cue.mod/pkg/dep.test/lib/a.cue','package rules\nimport "dep.test/helper"\nvalue:pkg:helper.value'],
        ['cue.mod/usr/dep.test/lib/a.cue','@if(!prod)\npackage rules\nvalue:usr:3'],
        ['cue.mod/pkg/dep.test/helper/helper.cue','package helper\nvalue:2'],
        ['cue.mod/gen/dep.test/lib/other.cue','package other\nvalue:4'],
      ],
      tags: ['prod'],
    },
    {
      import: 'rules "dep.test/lib/sub:rules"',
      expr: 'rules.value',
      paths: [
        ['cue.mod/pkg/dep.test/lib/base.cue','package rules\nvalue:0'],
        ['cue.mod/pkg/dep.test/lib/sub/sub.cue','package rules\nvalue:42'],
      ],
    },
    ...['', '@v1'].map(major => ({
      import: '(a "dep.test/lib:rules"\nb "dep.test/lib'+major+':rules")',
      expr: 'a.#Read & b.#Input',
      paths: [
        ['cue.mod/pkg/dep.test/lib/lib.cue','package rules\n#Read:{_n:int,value:_n}\n#Input:{_n:42,...}'],
      ],
      error: major ? 'incomplete' : undefined,
    })),
    {
      import: '"example.test/app/conflict"',
      expr: 'conflict.value',
      paths: [
        ['conflict/real.cue','package conflict\nvalue:1'],
        ['cue.mod/gen/example.test/app/conflict/vendor.cue','package conflict\nvalue:2'],
      ],
      error: 'conflict',
    },
    {
      import: '"dep.test/lib"',
      expr: 'lib.value',
      pins: 'deps:"dep.test/lib@v1":v:"v1.2.0"',
      local: 'deps:"dep.test/lib@v1":replaceWith:"./replacement"',
      paths: [['cue.mod/pkg/dep.test/lib/vendor.cue','package lib\nvalue:2']],
      replacement: [
        ['cue.mod/module.cue','module:"dep.test/lib@v1"\nlanguage:version:"v0.17.0"'],
        ['lib.cue','package lib\nvalue:1'],
      ],
      error: 'conflict',
    },
  ];
  try {
    for (const [index,item] of cases.entries()) {
      const root = join(directory,String(index));
      const files = new Map([
        ['cue.mod/module.cue',base+'\n'+(item.pins??'')],
        ['app.cue','package app\nimport '+item.import+'\nout:'+item.expr],
        ['tags.cue','@if(prod || !prod)\npackage app'],
        ...item.paths,
      ]);
      if (item.local) files.set('cue.mod/local-module.cue',item.local);
      const write = (dir, sources) => {
        for (const [name,text] of sources) {
          mkdirSync(join(dir,name,'..'),{recursive:true});
          writeFileSync(join(dir,name),text);
        }
      };
      write(root,files);
      const host = tree(files);
      if (item.emptyMarker) {
        mkdirSync(join(root,item.emptyMarker),{recursive:true});
        host.hasPath = path => path === item.emptyMarker;
      }
      if (item.replacement) {
        const replacement = new Map(item.replacement);
        write(join(root,'replacement'),replacement);
        const second = new Map(replacement);
        if (item.secondMajor) {
          second.set('cue.mod/module.cue',replacement.get('cue.mod/module.cue').replace('@v1','@v2'));
          write(join(root,'replacement2'),second);
        }
        host.resolveLocalModule = ({module,directory}) => {
          if (item.secondMajor && module === 'dep.test/lib@v2' && directory === './replacement2') return tree(second);
          assert.equal(module,'dep.test/lib@v1');
          assert.equal(directory,'./replacement');
          return tree(replacement);
        };
      }
      const buildTags = item.tags ?? [];
      const result = spawnSync(cue,['export',...buildTags.flatMap(tag=>['-t',tag]),'.'],{
        cwd:root,encoding:'utf8',timeout:10_000,
        env:{...process.env,CUE_REGISTRY:'none',CUE_CACHE_DIR:join(root,'cache')},
      });
      assert.equal(result.status === 0,item.error === undefined,item.import+'\n'+result.stderr);
      if (item.error === undefined) {
        const program = loadModule(host,{buildTags});
        assert.deepEqual(JSON.parse(program.exportJson()),JSON.parse(result.stdout),item.import);
        assert.equal(loadModule(host,{buildTags}).exportJson(),program.exportJson());
      } else {
        assert.throws(() => loadModule(host,{buildTags}).exportJson(),error =>
          error.diagnostic?.code === item.error &&
          (item.errorFile === undefined || error.diagnostic.sources[0].file === item.errorFile),item.import);
      }
    }
  } finally {
    rmSync(directory,{recursive:true,force:true});
  }
});
