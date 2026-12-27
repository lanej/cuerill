# API

| Function or method | Contract |
| --- | --- |
| `parse(text, file?)` | Returns a typed AST with UTF-16 offsets and one-based line and column. Throws `CueError` on malformed or unsupported syntax. |
| `load(textOrSources)` | Parses and analyzes a source string or array of `{file, text}` values. Multi-file inputs must declare the same package name. The application supplies file content and controls discovery and trust. |
| `program.evaluate(name?)` | Returns `{ok: true, value}` or `{ok: false, error}`. With no selection, exports the package's regular fields. Select a named definition with `#Name` or a regular top-level field by its label. Unknown selectors throw `CueError`. |
| `program.exportJson(name?)` | Returns compact JSON sorted by UTF-16 key order, including integer-like property names. Conflicts and incomplete output throw `CueError`. Numeric serialization uses the JavaScript representation (including loss of the lexical float kind of an integral-valued float). |
| `program.compile(name)` | Specializes the semantic model into reusable closures. `check(input)` returns a boolean. `validate(input)` returns the first failure with an input path and contributing CUE spans. Reuse the compiled result across records. |
| `program.complete(name, input)` | Unifies a named schema with a plain JSON-compatible JavaScript value and returns an evaluation result. A successful result contains a new concrete value with applicable defaults resolved. The input is left intact. |
| `program.types(name)` | Returns a deterministic `Cue_Name` alias and `runtimeOnly` list. Save the declaration as TypeScript or in a declaration file. The alias describes data accepted by the shape validator and leaves numeric refinements, exact keys, defaults and regexes to runtime. |
| `compileCueValidator(text, name)` | Shortcut for `load(text).compile(name).check`. |

## Data and trust boundaries

Give validation and completion values from a JSON parser or equivalent plain, enumerable-data trees. The compiler assumes input is ordinary data and accesses properties directly. Pass ordinary data without accessors or proxies. The compiler accesses properties directly, and proxies can run traps during completion. Cycles in data trees and unsupported numeric values are rejected when traversed. Reject precision-sensitive numbers at the host's JSON decoding boundary if a lossy decoder could already have rounded them.

Source decimal and exponential literals must round-trip to the same decimal
value through JavaScript's shortest numeric spelling. This supports ordinary
values such as `0.25`, `1e-23`, and `-2.5e0` and rejects unsafe integral values,
overflow, underflow, and authored precision loss such as `0.10000000000000001`.
Cuerill retains authored CUE integer versus float kinds in the semantic model
(e.g. `int & 1.0` conflicts). External JavaScript values use integer kind when
`Number.isInteger` is true and float kind otherwise, so a decoded `1.0` and
`1` cannot be distinguished. An integral-valued authored float may evaluate
to a JavaScript integer, but this projection does not round-trip its CUE kind.
This is not an arbitrary-precision CUE numeric implementation.

An evaluated object has a null prototype, so keys such as `__proto__` are retained as data. Diagnostics carry string and numeric path segments, plus bounded source provenance. Diagnostic token coordinates use UTF-16 code units for editor integration.

To apply configuration layers, load multiple files from the same named package. Same-named fields are combined by unification. A field defined as `port: *8080 | int` can accept a concrete `port: 3000` supplied in another file. Definitions can constrain a concrete field in the package using `service: #Service & {...}`.

Completion treats supplied object fields as concrete data. A missing regular field can be filled by a concrete schema value or default. A required field declared with `!` still needs a value. A missing optional field remains absent, even if its constraint contains a default. Explicit values, including `null`, participate in unification. Invalid data returns a diagnostic, and unsuccessful completion yields no partial output.

Completion accepts finite numbers with safe integral values, well-formed strings, booleans, null, dense arrays, and plain objects with enumerable string-keyed data properties. It rejects accessors and cycles. Data diagnostics use a synthetic `<data>` source and an input path. Unification conflicts can be reported at the selected schema root. As with evaluation and compile, unknown selections throw `CueError`.

## Local field references

Bare references look for an unquoted field in the nearest enclosing struct, then continue toward the package scope. Forward references are allowed. Static selectors such as `local.options.port`, `local."http-port"`, and `#Defaults.port` can traverse unambiguous regular structs. Ordinary lookups require a concrete scalar in the analyzed schema. A direct assignment such as `copy: source` inside a struct can defer a sibling scalar lookup until conjunctions and external data have been combined. A selector such as `copyOf: settings.port` can also defer a lookup from inside `settings`.

For example, `load('#Config: {input!: int, output: input}').complete('#Config', { input: 4 })` produces an object with `input` and `output` both set to `4`. A constraint on the receiving field cannot supply the source. Evaluation and completion report missing or conflicting references. Compiling or generating types requires deferred sources to resolve to concrete scalars without external input. Definition-qualified references still require a concrete source in the original definition. More complex unresolved expressions, disjunctions of structs containing deferred references, and general recursion remain outside this slice.

```cue
service: {
    settings: {"http-port": 8080}
    port: settings."http-port"
    health: {port: service.port}
    metrics: {target: port}
}
```

## Limits

The default limits are 64 source files, 1,000,000 UTF-16 code units per package, 100,000 tokens per file, 96 levels of syntax and semantic nesting, 128 alternatives per disjunction or conjunction product, and 250,000 work units per semantic operation. Compiled validators bound traversal, including depth, total work and string input. Completion bounds input by depth, work, and an aggregate limit of 1,000,000 UTF-16 code units for keys and strings. The caller controls file discovery, JSON decoding and I/O budgets. Limits can reject configurations within the supported grammar.

Cuerill's JSON export provides deterministic serialization under this version's policy. Applications with existing hashes should verify compatibility and version any change to their canonical form.
