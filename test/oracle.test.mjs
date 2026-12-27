import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { load } from 'cuerill';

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
