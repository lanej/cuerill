# API

| Function or method | Contract |
| --- | --- |
| `parse(text, file?)` | Returns a typed AST with UTF-16 offsets and one-based line and column. Throws `CueError` on malformed or unsupported syntax. |
| `load(textOrSources)` | Parses and analyzes a source string or array of `{file, text}` values. Multi-file inputs must declare the same package name. The application supplies file content and controls discovery and trust. |
| `program.evaluate(name?)` | Returns `{ok: true, value}` or `{ok: false, error}`. With no selection, exports the package's regular fields. Select a named definition with `#Name` or a regular top-level field by its label. Unknown selectors throw `CueError`. |
| `program.exportJson(name?)` | Returns compact JSON sorted by UTF-16 key order, including integer-like property names. Conflicts and incomplete output throw `CueError`. Numeric serialization uses the JavaScript representation. |
| `program.compile(name)` | Specializes the semantic model into reusable closures. `check(input)` returns a boolean. `validate(input)` returns the first failure with an input path and contributing CUE spans. Reuse the compiled result across records. |
| `program.emitValidator(name)` | Returns source for a standalone ES module with a named `check(input)` export. Write it to an application build directory and import it normally. Runtime code generation is unnecessary. |
| `program.types(name)` | Returns a deterministic `Cue_Name` alias and `runtimeOnly` list. Save the declaration as TypeScript or in a declaration file. The alias describes data accepted by the shape validator and leaves numeric refinements, exact keys, defaults and regexes to runtime. |
| `compileCueValidator(text, name)` | Shortcut for `load(text).compile(name).check`. |

## Data and trust boundaries

Give validators values from a JSON parser or equivalent plain, enumerable-data trees. The compiler assumes input is ordinary data and accesses properties directly. JavaScript getters and proxies run with application authority and should be kept outside this interface. Cycles in data trees and unsupported numeric values are rejected when traversed. Reject precision-sensitive numbers at the host's JSON decoding boundary if a lossy decoder could already have rounded them.

An evaluated object has a null prototype, so keys such as `__proto__` are retained as data. Diagnostics carry string and numeric path segments, plus bounded source provenance. Diagnostic token coordinates use UTF-16 code units for editor integration.

To apply configuration layers, load multiple files from the same named package. Same-named fields are combined by unification. A field defined as `port: *8080 | int` can accept a concrete `port: 3000` supplied in another file. Definitions can constrain a concrete field in the package using `service: #Service & {...}`.

## Limits

The default limits are 64 source files, 1,000,000 UTF-16 code units per package, 100,000 tokens per file, 96 levels of syntax and semantic nesting, 128 alternatives per disjunction or conjunction product, and 250,000 work units per semantic operation. Compiled and emitted validators bound traversal, including depth, total work and string input. The caller controls file discovery, JSON decoding and I/O budgets. Limits can reject configurations within the supported grammar.

Cuerill's JSON export provides deterministic serialization under this version's policy. Applications with existing hashes should verify compatibility and version any change to their canonical form.
