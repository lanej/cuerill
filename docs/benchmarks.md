# Benchmarks

Run the synthetic workload with Bun. It emits JSON Lines and uses 32, 641 and 2,048 generated records by default.

```sh
bun install --frozen-lockfile
bun run bench
CUE_BIN=/path/to/cue bun run bench
```

Set `RSCUE_BIN` to include an existing rscue binary in the CLI export comparison. Set `CUE_TS_DIST` to an absolute output directory built from the pinned cue-ts revision in the ADR. Compile its lexer, parser and deserializer with TypeScript's NodeNext module target. The cue-ts package was unavailable from the registry during this run.

```sh
bun run build
BENCH_ALLOCATIONS=1 BENCH_SIZES=641 node --expose-gc bench/run.mjs
```

Heap delta measures retained JavaScript heap before and after a timed batch and collection. Parent RSS includes the runtime and earlier benchmark phases. The optional Node inspector pass measures sampled JavaScript allocation bytes per operation separately from timing. It cannot attribute native Go allocations or child process memory and is sensitive to JIT activity and sample interval. Run individual sizes in fresh processes when comparing RSS. See the JSON output for measured heap deltas and allocation samples.

## Bun 1.5.0 on macOS arm64

Median milliseconds per operation, seven batches. Source parsing, cold compile, warm checks and export are timed independently. CLI rows include process startup. Ajv and Cuerill return boolean results. Zod produces a parsed copy. Each comparator is checked against the expected result before timing.

| Operation | 32 records | 641 records | 2,048 records |
| --- | ---: | ---: | ---: |
| Cuerill warm closures | 0.00267 | 0.0445 | 0.165 |
| Ajv warm | 0.000529 | 0.0061 | 0.0226 |
| Zod warm parse and clone | 0.00214 | 0.0445 | 0.144 |
| Cuerill parse configuration | 0.0271 | 0.515 | 1.74 |
| Cuerill export after load | 0.00909 | 0.176 | 0.606 |
| Cuerill load and export | 0.0907 | 2 | 7.26 |
| Official CUE CLI load and export | 4.73 | 11.9 | 26.4 |
| cue-ts parse data-only CUE | 0.0206 | 0.422 | 1.42 |
| Cuerill parse data-only CUE | 0.0243 | 0.533 | 1.77 |
| cue-ts deserialize data-only CUE | 0.0232 | 0.49 | 1.69 |
| Cuerill load and materialize data-only CUE | 0.0332 | 0.732 | 2.46 |

The CLI results include end-to-end overhead for that entrypoint.

## Bun native AOT

Run `bun run bench:aot` with Bun 1.5 or later. All three modes use `load(schema).compile('#Fleet')` against the same 641-record input. Startup includes parsing the schema, compiling the validator, and checking valid and invalid input. Warm timing reuses the validator after 200 checks. [Bun native AOT documentation](https://bun.com/docs/compiler/aot)

| Mode | Startup and smoke checks (ms) | Warm check (ms) | Worker RSS (MB) |
| --- | ---: | ---: | ---: |
| Bun source | 8.86 | 0.0310 | 27.7 |
| Bun executable with bytecode | 7.25 | 0.0327 | 26.4 |
| Bun native AOT executable | 5.79 | 0.0349 | 14.5 |

Measured with Bun 1.5.0 on macOS arm64. The native AOT executable was 55.4 MB and took 117 ms to build.
