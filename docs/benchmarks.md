# Benchmarks

Run the independent synthetic workload with Bun. It emits JSON Lines and uses 32, 641 and 2,048 records by default. The 641-record case is generated and is independent of the separate 641-record authored Crux result.

```sh
bun install --frozen-lockfile
bun run bench
CUE_BIN=/path/to/cue bun run bench
CRUX_CUE_ENTRY=/path/to/parcel-coordination/crux/cue/index.ts bun run bench
```

The Crux adapter uses PR #245's unchanged Bun FFI wrapper. Build its bridge with `bun run build:cue` in that checkout. Set `RSCUE_BIN` to include an existing rscue binary in the CLI export comparison. Set `CUE_TS_DIST` to an absolute output directory built from the pinned cue-ts revision in the ADR. Compile its lexer, parser and deserializer with TypeScript's NodeNext module target. The cue-ts package was unavailable from the registry during this run.

```sh
bun run build
BENCH_ALLOCATIONS=1 BENCH_SIZES=641 node --expose-gc bench/run.mjs
```

Heap delta measures retained JavaScript heap before and after a timed batch and collection. Parent RSS includes the runtime and earlier benchmark phases. The optional Node inspector pass measures sampled JavaScript allocation bytes per operation separately from timing. It cannot attribute native Go allocations or child process memory and is sensitive to JIT activity and sample interval. Run individual sizes in fresh processes when comparing RSS. See the JSON output for measured heap deltas and allocation samples.

## Bun 1.5.0 on macOS arm64

Median milliseconds per operation, seven batches. Source parsing, cold compile, warm checks and export are timed independently. CLI rows include process startup. Ajv and Cuerill return boolean results. Zod produces a parsed copy. FFI rows include schema unification and materializing a returned JSON value. Each comparator is checked against the expected result before timing.

| Operation | 32 records | 641 records | 2,048 records |
| --- | ---: | ---: | ---: |
| Cuerill warm closures | 0.00267 | 0.0445 | 0.165 |
| Cuerill warm standalone JS | 0.0015 | 0.0293 | 0.113 |
| Ajv warm | 0.000529 | 0.0061 | 0.0226 |
| Zod warm parse and clone | 0.00214 | 0.0445 | 0.144 |
| Cuerill parse configuration | 0.0271 | 0.515 | 1.74 |
| Cuerill export after load | 0.00909 | 0.176 | 0.606 |
| Cuerill load and export | 0.0907 | 2 | 7.26 |
| Official CUE CLI load and export | 4.73 | 11.9 | 26.4 |
| Crux FFI cached unify and materialize | 0.339 | 6.57 | 21.7 |
| Crux FFI fresh unify and materialize | 0.33 | 6.32 | 21.9 |
| cue-ts parse data-only CUE | 0.0206 | 0.422 | 1.42 |
| Cuerill parse data-only CUE | 0.0243 | 0.533 | 1.77 |
| cue-ts deserialize data-only CUE | 0.0232 | 0.49 | 1.69 |
| Cuerill load and materialize data-only CUE | 0.0332 | 0.732 | 2.46 |

At 641 records, schema compile took 0.00573 ms and standalone emission took 0.00743 ms. Standalone validation took 0.0293 ms and Zod's parse-and-clone path took 0.0445 ms. The warm Ajv target remains open. The CLI and FFI results demonstrate end-to-end overhead for those entrypoints. Use the Crux integration benchmark for the authored schema and corpus.

## Bun native AOT

Run `bun run bench:aot` with Bun 1.5 or later. All three paths validate the same 641-record input with the same Cuerill-generated module, including positive and negative smoke checks. Startup includes one full validation and warm timing starts after 200 validations. [Bun native AOT documentation](https://bun.com/docs/compiler/aot)

| Mode | Startup and one check (ms) | Warm check (ms) | Worker RSS (MB) |
| --- | ---: | ---: | ---: |
| Bun source | 6.05 | 0.0275 | 31.1 |
| Bun executable with bytecode | 6.71 | 0.0301 | 30.8 |
| Bun native AOT executable | 5.90 | 0.0284 | 22.6 |

Bun 1.5.0 on macOS arm64. Native AOT used about 27% less worker RSS than source execution in this run. Warm throughput was similar. The native executable was 54 MB on disk and took 68 ms to build. These measurements support the memory case for native AOT on this workload.
