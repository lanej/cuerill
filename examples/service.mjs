import { load } from 'cuerill';

const app = load([
  { file: 'schema.cue', text: `package demo
#Service: {host!: string, port: *8080 | (int & >=1 & <=65535)}
` },
  { file: 'service.cue', text: `package demo
service: #Service & {host: "localhost"}
` },
]);

const result = app.complete('#Service', { host: 'localhost' });
if (!result.ok) throw Error(result.error.message);
if (!app.compile('#Service').check(result.value)) throw Error('Invalid service');
const authored = app.evaluate('service');
if (!authored.ok || JSON.stringify(result.value) !== JSON.stringify(authored.value)) {
  throw Error('External and authored configuration disagree');
}
console.log(JSON.stringify(result.value));
console.log(app.types('#Service').declaration);
