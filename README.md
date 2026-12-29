# Cuerill

Cuerill embeds a bounded subset of CUE in TypeScript applications. Use one CUE source to assemble configuration, define data contracts, generate TypeScript types, and validate JSON-compatible values. The strict TypeScript runtime has zero dependencies and runs in Node.js, Bun, and browser bundles.

This release candidate implements a bounded subset of CUE v0.17.0 for configuration, validation, and type generation. Check the [compatibility matrix](docs/compatibility.md) before adopting it. Use official CUE as the language oracle.

## Quick start

```ts
import { load } from 'cuerill';

const app = load(`
  #Service: {
    host!: string
    port: *8080 | (int & >=1 & <=65535)
  }
  service: #Service & {host: "localhost"}
`);

console.log(app.exportJson('service'));
// {"host":"localhost","port":8080}

const validate = app.compile('#Service');
console.log(validate.check({ host: 'localhost', port: 8080 })); // true
console.log(validate.validate({ host: 'localhost', port: 0 })); // error at ["port"]

const { declaration, runtimeOnly } = app.types('#Service');
console.log(declaration, runtimeOnly);
```

Use `app.complete(name, input)` when configuration arrives as a JavaScript object. For example, `app.complete('#Service', { host: 'localhost' })` resolves the schema's `port` default and returns an evaluation result with the completed object. [Completion contract](docs/api.md)

Use `String.raw` for TypeScript template strings that contain CUE interpolation, such as ``load(String.raw`app: "worker-\(1)"`)``. The CUE expression resolves to `"worker-1"`.

The configuration evaluator resolves defaults and emits concrete data. Compiled validators check the supplied shape in place and require concrete values for regular and required fields. They leave input identity and serialization untouched. Compile once per schema and reuse the result across inputs.

```sh
bun install --frozen-lockfile
bun run test
CUE_BIN=/path/to/cue bun run test:oracle
bun run build
bun examples/service.mjs
bun pm pack --dry-run
```

Bun 1.5 consumers can package an application that uses the library into a native executable with `bun compile`. The package includes a typed `aot` export alongside its portable JavaScript.

The development and CI oracle is CUE v0.17.0. Review builds use the normal npm tarball format and can be installed from the PR release artifact. Registry publication is a separate release step.

- [API and host integration](docs/api.md), including module loading with host-supplied dependencies
- [Language compatibility](docs/compatibility.md)
- [Prior art and architectural decision](docs/architecture.md)
- [Benchmark methodology and results](docs/benchmarks.md)
- [License](LICENSE) and [attribution](NOTICE)
