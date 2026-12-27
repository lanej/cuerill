import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CueError, load } from 'cuerill';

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
    ['x: {inner: {}, b: inner.unknown}', 'reference'],
    ['x: {a: b, b: a}', 'cycle'],
    ['x: {a: x.a}', 'cycle'],
  ];
  for (const [source, expected] of invalid) {
    assert.notEqual(reference(source).status, 0, source);
    assert.throws(() => load(source), error => error instanceof CueError && error.diagnostic.code === expected, source);
  }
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

test('deferred references outside a single direct sibling remain unsupported', () => {
  for (const source of [
    'x: {base: int, nested: {copy: base}} & {base: 7}',
    'x: {base: int, copy: base & >0} & {base: 7}',
  ]) {
    assert.equal(reference(source).status, 0, source);
    assert.throws(() => load(source), error => error instanceof CueError && error.diagnostic.code === 'unsupported', source);
  }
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
