# ADR 001. Extract the Crux specializer behind a native CUE value model

**Status** Accepted for the initial compatibility slice.

The primary target is to embed the CUE forms exercised by Crux without a native runtime and use the same semantic model for concrete configuration, validation and TypeScript generation. PR #245 provided a starting validator for explicitly present fields, scalar constraints, disjoint struct embeddings and tagged unions. It measured parsed shape validation on 641 authored records. Its Go FFI path also paid JSON serialization, unification and materialization costs. These are different operations. [Crux trial PR #245](https://github.com/lanej/parcel-coordination/pull/245)

## Prior art and reuse

| Project and inspected revision | What can be reused | Decision |
| --- | --- | --- |
| [cue-ts](https://github.com/llbbl/cue-ts/tree/5514c099146ecd5250951df2efc61f296e0b8b46), Apache-2.0, archived | `src/parser.ts`, `src/lexer.ts` and `src/ast.ts` offer a typed parse-only path and a fused data deserializer. `src/compiled-schema.ts` contains a separate validation parser with skip routines. | Use as a parsing and deserialization baseline. Extending it would require replacing the validator's schema parser, adding CUE's structural semantics, and altering the grammar and field model for the Crux subset. The archived upstream and split parser paths lower the benefit of extension. |
| [cue-msgpack-bench](https://github.com/llbbl/cue-msgpack-bench/tree/b5d7940), README declares MIT, archived | `src/benchmark/runner.ts` distinguishes parsing, fused deserialization and precompiled validators. | Reuse the comparison design. Keep this library's benchmarks headless with matched inputs and separately identified phases. |
| [Aontu](https://github.com/aontu-lang/aontu/tree/5fe57156b01688bf099de9c55b51d9f98106f7c4), MIT | `ts/src/val` implements a value lattice, references, conjunction and preferences. Its TS and Go ports share a specification suite. | Aontu is purpose-built as a dialect with its own reference syntax, features and runtime dependency stack. Replacing those semantics to target official CUE would be a parallel engine. Reuse the idea of a portable shared conformance corpus. |
| [rscue](https://github.com/rawkode/rscue/tree/fa1cf61f50ca816fad6a5f4ce39aab1af0267997), MIT or Apache-2.0 | Separate parser, evaluator, exporter and conformance crates. `crates/conformance` records upstream oracle and divergence results. | Valuable second oracle and external benchmark. Embedding its Rust parser or evaluator in TypeScript would require a foreign runtime. A direct port of its broader implementation would precede the Crux steel thread and couple this library to another evaluator's behavior. |
| [cuetsy](https://github.com/grafana-cold-storage/cuetsy/tree/e2437c45679b4faa188cdba03287e6de56727e9d), Apache-2.0, archived | `generator.go` maps the Go CUE value API to TypeScript declarations and exposes runtime-only representability problems. | Use the representability distinction as design input. The generator requires evaluated Go CUE values. |
| [Official CUE](https://github.com/cue-lang/cue/tree/v0.17.0), Apache-2.0 | `doc/ref/spec.md`, parser and typed AST, `internal/core/adt`, evaluator and upstream fixtures. | Use the versioned spec, executable and permissively licensed fixture material as development and CI references. Preserve upstream attribution. |

No inspected project supplies the required pure JavaScript evaluator and fail-closed Crux shape compiler through a reasonable extension. The narrowest viable extraction is the trial's specialized closure and tagged dispatch design, with parser and semantics split out. No third-party implementation is bundled.

## Boundaries

`parser.ts` assigns source spans before reference resolution. `analyze.ts` binds package fields and definitions and turns parsed expressions into value choices. `value.ts` computes conjunction and closure over the supported lattice. `evaluate.ts` projects concrete data and owns deterministic JSON output. `compiler.ts` builds in-process closures and diagnostics from the same choices. `emit.ts` emits standalone specialized boolean checks. `types.ts` projects deterministic aliases. `index.ts` accepts text supplied by the caller and composes the stages. Filesystem policy, imports, canonical study hashes, and business constraints remain with the embedding application.

## Consequences

The bounded subset can be tested end to end and used on platforms without Go. Closed struct interaction, disjunction preference, numeric precision and recursive references are explicit compatibility work for subsequent releases. Keep the shape check distinct from configuration completion. Investment in native JIT paths, broader syntax, and full conformance should be justified by matched measurements or a consumer case with a failing oracle fixture. Changing Crux's authoritative validators or publishing to npm requires separate compatibility and release decisions.
