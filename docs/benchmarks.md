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

## Profile the authored Crux workload

Use a Crux integration checkout at commit `812636e7cc57b1e3bbe6c0b47e47fb56553ef315` with its locked dependencies installed. The harness assembles the same 138 documents and 638 records as the original trial, checks the input against its existing Zod schema, and prints a corpus digest without writing record contents to the output. It compares the trial prototype, the locked Cuerill release candidate, and the current build. Each engine runs in its own process in both Bun source mode and a machine-code executable built with `bun compile`.

```sh
bun run build
CRUX_CHECKOUT=/path/to/crux bun bench/crux.mjs
CRUX_CHECKOUT=/path/to/crux PROFILE_DIR=/tmp/cuerill-cpu bun bench/crux.mjs
```

CPU profiles are collected in a separate invocation from the timed samples. Schema compilation, loading and parsing the JSON fixture, native executable startup, and the 400 warmup validations are outside the warm timings. `BENCH_ITERATIONS` controls the number of validations in each of the seven timed batches.

### Authored workload results

Bun 1.5.0, macOS arm64, corpus SHA-256 `016ac9065def964c4bb2357bb1170ce489ee80c62e5aaddbc37bec5397e73b28`. Each entry is milliseconds per 638-record batch, the median of three independent runs, each with seven samples of 450 validations.

| Validator | Bun source | Bun native AOT |
| --- | ---: | ---: |
| Crux trial prototype | 0.189 | 0.222 |
| Cuerill RC closures | 1.085 | 0.381 |
| Cuerill optimized closures | 0.250 | 0.313 |
| Cuerill RC standalone JS | 1.063 | 0.209 |
| Cuerill optimized standalone JS | 0.203 | 0.211 |

On Bun source, Cuerill’s Unicode well-formedness regex accounted for 71% of sampled time in the RC closure validator. The prototype omits that check. Use the engine’s well-formedness operation when available and check surrogate pairs directly on older runtimes. Equality with a known CUE string literal and a proven whole-string ASCII match already establish well-formedness, so those paths skip the separate scan. Per-string and aggregate text limits still apply. The closure compiler specializes common string constraints once and executes a single regex directly when the schema has one. Authored CUE regexes retain their RE2-compatible meaning.

On native AOT, struct traversal accounted for about 61% of samples in the optimized closure validator. Its warm time improved by about 18%. The generated executable’s warm time was effectively flat. It remained faster than the prototype executable in this run. [Bun profiling documentation](https://bun.com/docs/project/benchmarking)

Crux’s original `bun run bench:cue` was also rerun with its pinned tarball and with the locally packed candidate. On that harness the 638-record batch moved from 0.898 to 0.254 ms for Cuerill closures and from 0.860 to 0.250 ms for standalone JS. The prototype took 0.199 ms and Zod took 0.351 ms in the candidate run. The harnesses use different warmups, batch sizes, and module loading. Compare before and after within each harness.

### Closing the native AOT gap

To compare with a previous local build, set `CUERILL_BASELINE_DIST` to its saved build directory. Keep the build under its original TypeScript and package configuration so Bun applies the same type rules to its AOT entry. With `PROFILE_DIR` set, the harness saves Bun’s compiler diagnostics next to the CPU profiles.

The native closure profile put 61% of samples in struct traversal. The closure path did a separate required-field scan before looking up each field’s validator. It now counts required fields during traversal when failure is terminal. Inside a disjunction that can retry, it still checks presence first, so a missing field leaves the child validation budget available to the next alternative.

The generated validator’s native profile also sampled a forwarding function for the identifier constraint about 16% of the time. A singleton choice now calls its branch directly. Bun’s compiler report flagged checked array accesses for the validator’s two budget counters. The generated code now uses named properties for both. [Bun compiler diagnostics](https://bun.com/docs/compiler/explain)

| Validator | Bun JIT, before → after | Bun native AOT, before → after |
| --- | ---: | ---: |
| Closures | 0.252 → 0.224 | 0.315 → 0.271 |
| Standalone | 0.204 → 0.198 | 0.211 → 0.194 |

Milliseconds per warm 638-record batch, using the same corpus digest, Bun version, machine, and three-run procedure above. Native AOT saved 14% for closures and 8% for standalone. The remaining closure gap narrowed from 0.063 ms to 0.047 ms. The generated native executable finished about 2% ahead of the generated JIT path on this workload. Indexed key loops and cached ordered layouts offered less benefit in isolated trials.
