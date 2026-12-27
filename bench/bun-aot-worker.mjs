import { load } from 'cuerill';

const schema = `
#Item: {id!: string, kind!: "stock", count!: int & >=0} | {id!: string, kind!: "order", active!: bool}
#Fleet: {items!: [...#Item]}
`;
const { check } = load(schema).compile('#Fleet');

const rows = Array.from({ length: 641 }, (_, i) => i % 2
  ? {id: 'part-' + i, kind: 'order', active: true}
  : {id: 'part-' + i, kind: 'stock', count: i});
const valid = {items: rows};
const invalid = {items: [{id: 'invalid', kind: 'stock', count: -1}]};
if (!check(valid) || check(invalid)) throw Error('Incorrect validation');
if (process.argv.includes('--warm')) {
  for (let i = 0; i < 200; i++) check(valid);
  let accepted = 0;
  const start = performance.now();
  for (let i = 0; i < 2000; i++) if (check(valid)) accepted++;
  if (accepted !== 2000) throw Error('Validation changed during the timed workload');
  console.log(JSON.stringify({ ms: (performance.now() - start) / 2000, rss: process.memoryUsage().rss, accepted }));
} else {
  console.log('ok');
}
