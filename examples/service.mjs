import { load } from 'cuerill';

const app = load([
  { file: 'schema.cue', text: `package demo
#Service: {host!: string, port: *8080 | (int & >=1 & <=65535)}
` },
  { file: 'service.cue', text: `package demo
service: #Service & {host: "localhost"}
` },
]);

const result = app.evaluate('service');
if (!result.ok) throw Error(result.error.message);
if (!app.compile('#Service').check(result.value)) throw Error('Invalid service');
console.log(app.exportJson('service'));
console.log(app.types('#Service').declaration);
