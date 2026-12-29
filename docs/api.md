# API

| Function or method | Contract |
| --- | --- |
| `parse(text, file?)` | Returns a typed AST with UTF-16 offsets and one-based line and column. Throws `CueError` on malformed or unsupported syntax. |
| `load(textOrSources, options?)` | Parses and analyzes a source string or array of `{file, text}` values. Multi-file inputs must declare the same package name. Supply `options.resolveImport` to load imported packages from host-provided source files. |
| `loadModule(host, options?)` | Loads a named entry package from a host-supplied CUE module tree and returns the same program API as `load()`. |
| `program.evaluate(name?)` | Returns `{ok: true, value}` or `{ok: false, error}`. With no selection, exports the package root. The result can be a struct, list, or scalar. Select a named definition with `#Name` or a regular top-level field by its label. Unknown selectors throw `CueError`. |
| `program.exportJson(name?)` | Returns compact JSON sorted by UTF-16 key order, including integer-like property names. Conflicts and incomplete output throw `CueError`. Numeric serialization uses the JavaScript representation. |
| `program.compile(name)` | Specializes the semantic model into reusable closures. `check(input)` returns a boolean. `validate(input)` returns the first failure with an input path and contributing CUE spans. Reuse the compiled result across records. |
| `program.complete(name, input)` | Unifies a named schema with a plain JSON-compatible JavaScript value and returns an evaluation result. A successful result contains a new concrete value with applicable defaults resolved. The input is left intact. |
| `program.jsonSchema(name)` | Exports a deterministic JSON Schema draft 2020-12 object for the compiled validation shape. This describes decoded JSON, not CUE defaults/completion or evaluation. Use a Unicode-enabled, draft-2020-12 validator on plain parsed JSON with mutation/coercion disabled; runtime depth, aggregate work / UTF-16 text limits and host checks remain Cuerill responsibilities. |
| `program.types(nameOrNames, options?)` | Returns one or more deterministic aliases and a combined `runtimeOnly` list. A definition such as `#Document` exports `Document`. A name reserved in TypeScript uses a `$` prefix, such as `$number`. Update imports of previously generated `Cue_Name` aliases when regenerating declarations. Pass a selection name or a nonempty list of names with distinct generated aliases. Save the declaration as TypeScript or in a declaration file. The alias describes data accepted by the shape validator and leaves numeric refinements, exact keys, defaults, regexes, and selective label patterns to runtime. |
| `compileCueValidator(text, name)` | Shortcut for `load(text).compile(name).check`. |

Pass `{ normalizeUnions: true }` to make properties accessible across unions of closed structs without pattern fields. A variant that forbids a property found on another variant receives an optional `never` property. Enable TypeScript's `exactOptionalPropertyTypes` to reject a forbidden property explicitly set to `undefined`. Open structs and pattern maps keep their existing projection. Inherited TypeScript `Object` members such as `constructor` retain their usual projection on other variants. This option affects declaration generation only.

## Language version

Cuerill currently implements a subset of CUE **v0.17.0**. An unversioned source uses v0.17.0 by default. Read `program.languageVersion` for the effective version of the loaded root package.

- An ordinary standalone file can put `@version(v0.17.0)` ahead of its package clause or first declaration. The parsed AST retains the declaration and source span.
- Supply `load(source, { languageVersion: "v0.17.0" })` to set the fallback for files without version declarations or module metadata.
- A host that has read a package’s module manifest can pass `moduleLanguageVersion: { version: "v0.17.0", span }`. The optional span points to the declaration in the manifest. A file in a module that declares a language version cannot also declare `@version`, even when the versions match. The conflict diagnostic includes the file declaration first and the manifest declaration second when its span is available.
- Return `{ sources, moduleLanguageVersion }` from `resolveImport` to convey an imported package’s own module language version. Existing resolvers can still return the source array directly. The same fallback applies to imported files without either declaration.

Effective versions other than v0.17.0 produce an `unsupported` diagnostic during loading, before any configuration or validator is returned. File and module declarations take precedence over the fallback. Package version selection applies to evaluation, completion, compiled validation, and projections.

`loadModule()` checks the placement of file-level `@version` attributes in discovered sources before applying build tags or selecting a named package. This includes test and tool files and attributes after the package clause, imports, or other declarations. Field attributes, nested attributes, comments, and string contents do not declare the file's version.

## Loading imported packages

Use `resolveImport({ location, packageName })` to supply the selected package’s source files. The callback is synchronous and should return `undefined` for a missing package. Every returned file must declare `packageName`. The caller owns I/O, module dependency selection, and trust decisions. Cuerill passes through the authored location, including any major-version suffix, and resolves a location and package-name pair at most once per load.

```ts
import { load } from "cuerill";

const service = load(
  `import limits "example.test/platform/network:ports"
   #Service: { port: *8080 | limits.#Port }
  `,
  {
    resolveImport({ location, packageName }) {
      if (location === "example.test/platform/network" && packageName === "ports") {
        return [{ file: "ports.cue", text: "package ports\n#Port: int & >=1 & <=65535" }];
      }
    },
  },
);

service.complete("#Service", {}); // { ok: true, value: { port: 8080 } }
```

Each alias belongs to its source file, so files in one package can use different aliases for the same imported package. The default alias is its package name. Use dot selectors for definitions such as `limits.#Port`, and dot or string-index selection for regular fields. Missing packages, cycles, duplicate aliases and unused imports raise diagnostics. Give each file a distinct source name within any package that declares imports. A missing or nonregular selector is bottom and can be eliminated by a disjunction. Use the import alias as an expression to read the package root. For a list-valued package, a concrete numeric index selects an element. The built-in `strings`, `list`, `time`, and `encoding/json` imports are resolved internally. Other standard-library packages and projections that require re-expanding copied closed definitions remain outside the current subset.

## Loading a CUE module

Use `loadModule(host, { directory, packageName })` when you have a directory tree starting at a modern module’s `cue.mod/module.cue`. It loads the named package in the entry directory and inherits same-package files from ancestors within that module. The entry directory defaults to `"."`. If the entry directory has several named packages, select one with `packageName`.

```ts
import { loadModule, type ModuleFiles } from "cuerill";

function tree(files: Readonly<Record<string, string>>): ModuleFiles {
  return {
    readFile: path => files[path],
    listFiles(directory) {
      const prefix = directory === "." ? "" : directory + "/";
      return Object.keys(files).flatMap(path => {
        const name = path.slice(prefix.length);
        return path.startsWith(prefix) && !name.includes("/") ? [name] : [];
      });
    },
  };
}

const program = loadModule(tree({
  "cue.mod/module.cue": 'module: "example.test/service@v0"\nlanguage: version: "v0.17.0"',
  "defaults.cue": 'package service\nport: *8080 | int',
  "dev/service.cue": 'package service\nname: "dev"',
}), { directory: "dev" });

program.exportJson(); // {"name":"dev","port":8080}
```

The host returns module-relative POSIX files and lists immediate file basenames. Use `resolveModule({ module, version })` to provide the exact dependency snapshot, including that snapshot’s `cue.mod/module.cue`. The adapter tries root requirements before consulting the dependency graph as CUE v0.17 does. It opens snapshots as needed, uses each importing module’s major-version defaults, and retries with root defaults when the package is absent. Explicit major versions and package qualifiers participate in package identity. It passes each package’s `language.version` to the existing loader.

Pass `buildTags: ["prod"]` to enable tags in the root module. Files with `@if(prod && !debug)` are selected when that expression holds. Tags are unset by default and stay unset in dependency snapshots, matching official CUE. `@ignore()` excludes a file. Selection runs before files contribute to the package, including inherited files from ancestor directories. The host may supply tags that no loaded file uses. Excluded files still need valid syntax in Cuerill’s supported parser subset. Build tags select files only. Field-value injection with `@tag`, automatic system tags, and other file attributes are unsupported.

If the root host supplies `cue.mod/local-module.cue`, its dependency list takes precedence over `module.cue`. Omitted pins and explicit defaults are inherited for matching entries. A directory replacement such as `deps: "example.test/lib@v1": replaceWith: "../lib"` is resolved by the optional `resolveLocalModule({ module, directory })` host callback. The callback receives the authored path and returns a read-only `ModuleFiles` snapshot whose manifest declares the replaced module. A replacement without a pin can be imported by explicit major version. Dependency snapshots use their published manifests.

A replacement can also name a versioned module such as `example.test/fork@v1.2.0`. A pin for that target in the local dependency list takes precedence over the version in `replaceWith`. A major-only target needs a pin, and a bare target also needs a declared default major. The existing `resolveModule({ module, version })` callback supplies that snapshot. Imports under the replacement target link through the original namespace, including its subpackages. If a direct import of the target has no corresponding original package in the discovered graph, the loader reports a reference error.

The host owns I/O, trust, and snapshot retrieval. The adapter supports named packages and canonical module metadata. Repeated declarations in module manifests unify under CUE’s data-only rules. Struct fields compose, matching values agree, and conflicts report their source spans. Legacy imports discover the requested package in the exact import directory under the root host’s `cue.mod/gen`, `cue.mod/pkg`, and `cue.mod/usr`. Files with the requested package name compose across those directories. A nested `cue.mod` marker in the legacy tree enables same-package ancestor inheritance during linking. Dependencies referenced only by an ancestor must already be discovered elsewhere in the import graph. Use the optional `hasPath(path)` host callback for markers that have no listed files, such as an empty `cue.mod` directory. A vendored package and a selected module that both provide the import cause an ambiguity error. Root build tags and root module language declarations do not apply to vendored files. For a nested module outside the legacy tree, supply a host rooted at that module. Hidden, test, and tool files are skipped under normal package loading.

## File embeddings and root values

A CUE file can embed an expression at its top level. A struct embedding contributes fields to the package root. A scalar or list embedding supplies the root value and can unify with other embeddings across files in the same package. Incompatible values produce a conflict. For example, `load("[1, ...int]\n[1, 2]").exportJson()` returns `"[1,2]"`.

A field introduced by an embedding is available through the resulting package value. A bare reference inside a CUE declaration still needs a name bound in its lexical scope. Reading through an unresolved file-level alternative or combining embeddings that require shared closure can produce an unsupported diagnostic.

## Expressions embedded inside structs

An expression written inside braces can contribute fields or supply a scalar or list value. Struct embeddings unify with the receiver’s named fields. Fields declared in the receiver remain visible to its embedded expressions. Fields introduced only by an embedding are accessed through the resulting value.

```cue
server: {
    {port: *8080 | uint16}
    host: "localhost"
}
ports: {
    [...uint16]
    [80, 443]
}
```

An open struct embedding leaves an open data receiver open. A direct `close({...})` embedding closes the receiver’s labels after its sibling fields have been added, and leaves its children with their own closure. A closed definition can also close its descendants. The [compatibility matrix](compatibility.md) lists the combinations that still require shared evaluation or closure.

## Hidden fields and definitions

Use an unquoted `_field` as a package-private field and `_#Definition` as a package-private definition. They can supply authored CUE values and constraints. They stay out of JSON and generated public object properties. A quoted label such as `"_field"` remains a regular data field and can coexist with an unquoted `_field`.

```cue
_defaultPort: 8080
_#Port: uint16 & >=1
#Service: {
    port: *_defaultPort | _#Port
}
```

Optional hidden declarations (`?`) constrain their value when it is supplied. Required hidden declarations (`!`) must be supplied by a regular declaration in the same package for configuration export or validation. Quoted data labels cannot satisfy them. CUE’s `json.Marshal` skips unresolved hidden requirements. A direct field alias can read a hidden member supplied by a later authored conjunct. This also works through supported lexical and static selector paths, as in `#Service: {_port!: uint16, port: _port} & {_port: 8080}`. Where the source is fully described, compilation specializes the alias to its authored constraint. A hidden read inside a composed expression or through a receiver whose presence or shape cannot be proved may still report an unsupported diagnostic.

## String constraints and functions

Import `"strings"` to use `MinRunes`, `MaxRunes`, `Contains`, `HasPrefix`, and `HasSuffix` as string constraints. Supply the string as the first argument to call the predicate for a boolean result. Rune limits count Unicode code points, including each character of a decomposed sequence. They project to JSON Schema length limits and appear in the TypeScript runtime-only metadata.

```cue
import "strings"

#Label: strings.HasPrefix("id-") & strings.MinRunes(4) & strings.MaxRunes(16)
parts: strings.Split("one,two", ",")
```

The supported concrete calls also include trimming, conversion to code points, joining, repeating, replacing, counting, and indexing. `Index` and `LastIndex` return UTF-8 byte offsets. Output size and analysis work are bounded. See the [compatibility matrix](compatibility.md) for supported names.

Full scalar-returning calls also accept values supplied later to struct fields. For example, `#Input: {raw!: string, name: strings.TrimSpace(raw)}` derives a name during completion, and compiled validation checks that the supplied name matches. Arguments can use lexical fields, supported selectors, or supported `len` calls. For a constraint, use a partial call such as `#Input: {prefix!: string, name!: strings.HasPrefix(prefix)}`. Evaluation and completion use the resolved prefix to constrain `name`, and compiled validation checks each input against its own prefix. TypeScript projects the string type and records the live constraint in `runtimeOnly`. JSON Schema projects resolved results and fixed constraints. Calls taking or returning a list require resolved arguments.

## Calendar dates and timestamps

Import `"time"` to validate a calendar date with `time.Format(time.RFC3339Date)`. Use `time.Time` or `time.Time()` for timestamp validation. `time.Format` also accepts `time.RFC3339` and `time.RFC3339Nano`, or the corresponding literal layouts.

```cue
import "time"

#Window: {
    start!: time.Format(time.RFC3339Date)
    end!: time.Format(time.RFC3339Date) & >=start
    recorded!: time.Time
}
```

The validators preserve the original string. The timestamp forms follow CUE v0.17's parsing behavior, including comma fractions, variable fraction width, and some permissive hour and offset spellings. They reject leap seconds. Compare date-only values lexically for chronological order. Comparing two timestamp strings with different offsets does not compare instants.

Use `time.Time(value)` or `time.Format(value, layout)` for a concrete call. A valid argument yields `true`. An invalid one produces a conflict. TypeScript lists unresolved date and timestamp checks in `runtimeOnly`. JSON Schema export reports `unsupported` for these checks and can export a concrete validated string as a literal. Other layouts and time operations remain outside this subset.

## Duration strings

Use `time.Duration` or `time.Duration()` to validate a duration while preserving its original string. For example, `timeout: *"2s" | time.Duration` defaults to `"2s"` and accepts strings such as `"1.5s"` and `"2h45m"`. The syntax follows CUE v0.17 and accepts the units `ns`, `us` or `µs`, `ms`, `s`, `m`, and `h`.

`time.Duration("1.5s")` returns `true`, `time.ParseDuration("1.5s")` returns the integer `1500000000` in nanoseconds, and `time.FormatDuration(1500000000)` returns `"1.5s"`. Parse and format calls require concrete arguments. Use `exportJson()` for a nanosecond count outside the safe JavaScript integer range. Generated TypeScript uses `string` and reports duration validation in `runtimeOnly`. JSON Schema projects a fixed validated string as a literal.

## List functions

Import `"list"` to transform a list or check its present elements. The list-producing calls return fixed-length lists, even with an open list literal as input. `Slice` uses a half-open range, and a negative `FlattenN` depth flattens all nested lists. `SortStrings` and `IsSortedStrings` use UTF-8 ordering.

```cue
import "list"

parts: list.Concat([["base"], ["extra"]])
selected: list.Take(parts, 1)
valid: list.UniqueItems(parts)
```

Use the full argument lists for boolean predicates such as `list.MinItems(parts, 2)`. Use `list.MinItems(2)` and `list.MaxItems(4)` as constraints that apply after unification supplies a list. A length constraint by itself cannot be exported as a value. An open list can accept additional entries through a conjunct or external data, and configuration export checks its present entries. Length bounds project to JSON Schema and appear in TypeScript runtime-only metadata when the tuple shape does not express them.

```cue
import "list"

#Tags: [...string] & list.MinItems(1) & list.MaxItems(4)
tags: #Tags & ["embedded", "configuration"]
```

If later data revives a branch in a grouped disjunction and Cuerill cannot resolve the inherited preference, completion reports `unsupported`. Supply values that narrow the disjunction to a single branch to complete that configuration. Use `list.UniqueItems` or `list.UniqueItems()` as a list constraint. It compares nested lists by position and object fields independently of field order. Authored integers and floats are distinct, so `[1, 1.0]` satisfies this constraint in CUE source. JavaScript input uses the library's normal numeric representation, so it cannot express that distinction. JSON Schema projects uniqueness for that input model, and TypeScript lists it as a runtime constraint. List validators preserve the existing closure of their element schema. Use a definition or `close()` on a struct element to forbid extra fields. Comparisons that require unresolved structural alternatives, unsupported symbolic equality, or deferred closure report an explicit diagnostic.

`list.Sum`, `list.Product`, `list.Avg`, `list.Min`, and `list.Max` operate on the present numeric entries of a list. `list.Range(start, end, step)` accepts either step direction and excludes the end. These functions use exact decimal arithmetic and return CUE integers for integral results. Results that require decimal rounding or fall outside Cuerill's JavaScript representation fail explicitly. Range generation also shares the semantic work budget.

Use `list.IsSortedStrings` or `list.IsSortedStrings()` to require strings in nondecreasing UTF-8 order. Equal neighbors are allowed. An open list can acquire entries during unification or completion. Generated TypeScript preserves string element types and reports general ordering as a runtime constraint. JSON Schema can project an already sorted fixed tuple or a list limited to at most one item. Other ordering constraints report `unsupported` during schema export.

Use `list.Contains(value)` to require an equal list member. Multiple membership constraints each require a match. Equality compares whole values, including nested list positions and object fields independent of their order. Authored CUE retains numeric kinds. JSON Schema projects representable membership through `contains` and `const`. A needle such as `1.0` can match authored CUE floats, while JavaScript input has no integral float kind. Completion evaluates the schema and input together, like an inline CUE conjunct.

Use `list.MatchN(count, schema)` to require a number of list members to unify with a schema. The count can be an integer, a numeric bound, or a disjunction. A matcher can add regular fields when testing whether a member unifies. Use required fields (such as `state!`) to require them in the member. Matching leaves the original list unchanged. The full call `list.MatchN(items, count, schema)` returns a boolean.

```cue
import "list"

#Deployments: [..._] & list.MatchN(>=2, {state!: "ready"})
deployments: #Deployments & [{state: "ready"}, {state: "waiting"}, {state: "ready"}]
```

Generated TypeScript reports match counts as a runtime constraint. JSON Schema projects scalar matchers through `contains`, `minContains`, and `maxContains`. Structural matchers report an explicit error during JSON Schema export. Unresolved required fields across structural alternatives and deferred field references in a matcher require more CUE evaluation support.

List length constraints can read counts supplied elsewhere in the struct. For example, `#Order: {min!: int, items!: [...string] & list.MinItems(min)}` checks each order against its supplied minimum. Counts can use supported selectors, lengths, and integer arithmetic. Completion and compiled validation check concrete list lengths, while JSON Final can leave an incomplete count or an open list unresolved. TypeScript projects the list shape and records the length check in `runtimeOnly`. JSON Schema requires a fixed count.

## Regular expressions

Use CUE's `=~` and `!~` constraints for strings and pattern-field labels. For example, `=~"^([A-Z]+[0-9]+|none)$"` matches `"AB123"` and `"none"`. An unanchored expression searches for a substring. Matching uses Unicode code points, with RE2's ASCII behavior for Perl classes and word boundaries.

Expanded expressions share the operation's work budget across fields and alternatives. A single match is charged against the pattern size and input length. Budget exhaustion produces a `limit` diagnostic. JSON Schema export supports expressions that can be projected to bounded ECMAScript patterns and reports `unsupported` for the others. The [compatibility matrix](compatibility.md) lists the supported RE2 forms.

Unary `=~pattern` and `!~pattern` constrain a string field. The pattern can be a string literal or, inside a struct, a string supplied through a lexical field reference, a supported selector, or concatenation. For example, `#Rule: {prefix!: string, name!: =~("^" + prefix) & !~"test$"}` checks a field against both bounds. Completion resolves the pattern from authored fields, defaults, or supplied data. Compiled validation checks concrete inputs, including the pattern sources. TypeScript projects the string type and reports live bounds under `runtimeOnly`. JSON Schema projects portable fixed bounds and rejects live bounds it cannot resolve.

## JSON schema validation with CUE

Use `encoding/json.Validate` to check JSON text against a CUE constraint. It checks final validity, which permits incomplete regular fields and enforces missing required fields. For example, with `#Input: {unitPrice: int, total: unitPrice * 2}`, `json.Validate("{}", #Input)` can succeed while the multiplication is incomplete. Once the JSON supplies `unitPrice`, any supplied `total` must match the result. Explicit constraints on `total` apply even while the multiplication is incomplete.

The two-argument call returns `true` or a validation error. The schema-only form creates a reusable string constraint. Use `program.complete()` or `program.exportJson()` when you need to materialize a concrete configuration. CUE checks a bare schema reference for conflicts before applying the JSON. With an inline schema, the JSON can refine the expression directly. Unresolved selectors, guards, and root structural alternatives whose surviving arms all need an operand still report an unsupported diagnostic.

Infix `=~` and `!~` can read a pattern from a field, including a supported selector or a string expression. The value being matched is a string. The pattern can be a string or UTF-8 bytes. Fixed patterns are compiled during analysis. Live patterns use the same grammar, pattern-size limit, and shared work budget when both operands resolve.

```cue
#Rule: {
    value!: string
    pattern!: string
    matches: value =~ pattern
}
```

Completing `#Rule` with `{value: "item-42", pattern: "^item-"}` fills `matches` with `true`. The compiled validator checks the supplied result. JSON final validation can leave the comparison incomplete while one of its operands is missing.

## Data and trust boundaries

Give validation and completion values from a JSON parser or equivalent plain, enumerable-data trees. The compiler assumes input is ordinary data and accesses properties directly. Pass ordinary data without accessors or proxies. The compiler accesses properties directly, and proxies can run traps during completion. Cycles in data trees and unsupported numeric values are rejected when traversed. Reject precision-sensitive numbers at the host's JSON decoding boundary if a lossy decoder could already have rounded them.

An evaluated object has a null prototype, so keys such as `__proto__` are retained as data. Diagnostics carry string and numeric path segments, plus bounded source provenance. Diagnostic token coordinates use UTF-16 code units for editor integration.

To apply configuration layers, load multiple files from the same named package. Same-named fields are combined by unification. A field defined as `port: *8080 | int` can accept a concrete `port: 3000` supplied in another file. Definitions can constrain a concrete field in the package using `service: #Service & {...}`.

Completion treats supplied object fields as concrete data. A missing regular field can be filled by a concrete schema value or default. A required field declared with `!` still needs a value. A missing optional field remains absent, even if its constraint contains a default. Explicit values, including `null`, participate in unification. Invalid data returns a diagnostic, and unsuccessful completion yields no partial output.

Completion accepts finite numbers with safe integral values, well-formed strings, booleans, null, dense arrays, and plain objects with enumerable string-keyed data properties. It rejects accessors and cycles. Data diagnostics use a synthetic `<data>` source and an input path. Unification conflicts can be reported at the selected schema root. As with evaluation and compile, unknown selections throw `CueError`.

## Numbers

Decimal literals such as `.25`, `1.0`, `1.`, and `2e-3` retain CUE’s float kind during evaluation and unification. Bounds such as `>=.25` can constrain both integers and floats. A decimal must represent the same value after conversion to a JavaScript number and back to decimal text. Numeric literals outside the safe integer range or available decimal precision fail explicitly. An exponent makes a source literal a CUE float even without a decimal point. Base-10 digits can use CUE digit separators, as in `1_000` and `1.2e-1_0`. Binary, octal, and hexadecimal integers use `0b`, `0o`, and `0x` or `0X`. SI and IEC multipliers support `K`, `M`, `G`, `T`, and `P` with an optional `i`. A suffix makes the literal a CUE integer, as in `1.5Ki` for `1536`. Multiplier products must be exact safe integers. Products with a fractional remainder fail even where official CUE rounds sufficiently long inputs to an integer.

For JavaScript input, `compile()` and `complete()` treat integral numbers as CUE integers and fractional numbers as CUE floats. JavaScript cannot retain the spelling distinction between `1` and `1.0`. Evaluation returns JavaScript numbers, and canonical JSON uses JavaScript numeric serialization, including normalization of signed zero. TypeScript declarations represent numeric values with `number` or numeric literal types, with CUE float kind and bounds listed as runtime constraints.

## Shallow struct closure

`close({ settings: { mode: string } })` allows only `settings` at the outer boundary. The nested `settings` struct can still accept additional fields. Use `close()` on a nested struct to close that boundary explicitly. A direct receiver with conditional fields or finite dynamic labels needs its selectors resolved inside the call or by their own regular defaults. For example, `close({name:"a"|"b", (name):{count:3}} & {name:"b"})` admits field `b` and rejects other outer fields. A selector default also lets the call close the receiver while a supplied selector can still choose another branch. Within an authored disjunction, `close()` copies the selected regular fields and preserves their selector domains. It evaluates live aliases and computations at the outer receiver before copying. Nested fields can still read their own receiver, while reads of the copied outer receiver retain their constraints or concrete operands from the copy. Authored disjunctions that need later input to select an arm, or contain a nested expression mixing local and captured operands, report `unsupported`. A surrounding recursive definition can also close nested fields. The [compatibility matrix](compatibility.md) describes the supported argument forms.

## Quoted strings

Hash delimiters keep ordinary backslashes literal. For example, `#"C:\logs\app"#` preserves both backslashes, and `#"first\#nsecond"#` contains a newline because its escape uses the matching hash. Triple-quoted strings remove the indentation of the closing delimiter from each nonempty line. They can also use hash delimiters.

## Bytes

CUE single-quoted literals describe bytes. They support raw and multiline delimiters, byte escapes such as `\xff` and `\377`, Unicode escapes, and interpolation of concrete values. Byte constraints support equality, bytewise ordering, concatenation, integer repetition, concrete slices, and `len()`.

Give `compile()` or `complete()` a `Uint8Array` to supply bytes. For example, `load("#Packet: {payload!: bytes, size: len(payload)}").complete("#Packet", {payload: Uint8Array.of(0, 255)})` returns the JSON value `{payload: "AP8=", size: 2}`. Evaluation and JSON export use CUE’s base64 representation, and TypeScript describes the validator input as `Uint8Array`. A base64 string supplied to validation remains a string. JSON Schema export reports `unsupported` for byte constraints. Live byte interpolation and live byte slicing remain outside the supported subset.

## Universal field patterns

A `[string]: constraint` declaration applies to every ordinary field in its struct, including named declarations. For example, `{ [string]: int, count!: >=0 }` requires a nonnegative integer `count` and allows other integer-valued fields. Multiple `[string]` declarations combine by unification. An optional field whose constraints conflict may still be omitted.

Patterns admit matching fields within a closed struct. When several patterns narrow a named field to flat literal alternatives, export and completion can select a surviving default when the result is independent of the order in which those constraints are applied. Competing preferences with no surviving default can leave the value incomplete. Export reports `unsupported` when the bounded analysis cannot establish how layered defaults interact, including cases that require evaluating nested alternatives or depend on constraint application order. Recursive pattern evaluation remains unsupported.

## Field label bindings

Use `[ID=string]: {name: ID}` to bind the matching key to `ID`. With `#Catalog: {[ID=string]: {name: ID}}`, calling `program.complete("#Catalog", {oak: {}})` fills `{oak: {name: "oak"}}`. The compiled validator requires that completed shape and reports a mismatched name at its input path. Use `name!: ID` to require callers to supply the field during completion as well.

Bindings work with supported label predicates and as direct string constraints in nested structs and lists. TypeScript describes the string-valued shape and lists field label equality in `runtimeOnly`. JSON Schema export reports `unsupported` for a live field label binding. Concatenation and interpolation can use the bound key with concrete string operands. Dynamic field names and disjunction arms that read the binding require deferred evaluation and report `unsupported`. Binding names that shadow predeclared types also report `unsupported`.

## Explicit bottom

Use `_|_` for an impossible value. An optional field such as `secret?: _|_` may be omitted and rejects every supplied value. It projects to `"secret"?: never` in TypeScript and a false JSON Schema property. Fields whose names match inherited Object members, such as `constructor`, retain their own-property restriction at runtime because TypeScript includes the inherited member in ordinary object types. Impossible alternatives are removed from disjunctions.

A definition with incompatible constraints is retained as a schema. Selecting that definition cannot produce a concrete value. Package export without a selection reports a conflict if any definition is impossible. An independent named selection can still evaluate. An impossible schema rejects all inputs and an explicit bottom alias projects to TypeScript `never`.

## Local field references

Definitions can live inside structs. They are available in their lexical scope and may shadow an enclosing definition. A qualified selector such as `#API.#Request` selects the nested definition. A quoted key such as `api["#Request"]` selects ordinary data. A nested definition closes its own struct recursively. Merely declaring the definition leaves an otherwise open containing struct open, and the definition is omitted from data export.

```ts
const program = load(`
#API: {
  #Request: { id!: string, timeout: *30 | int }
}
`);

program.complete("#API.#Request", { id: "job-1" });
program.types("#API.#Request"); // export type Request
```

The string selection APIs accept dot-separated identifiers ending in a definition name. An exact package data label takes precedence. Intermediate receivers must be unambiguous structs. Direct scalar reads such as `b: a.#A` resolve after unification, so a later layer can refine the definition. Evaluation and completion can resolve a required or optional receiver once a later layer supplies it. A later layer can also narrow a receiver disjunction or eliminate its preferred arm. Compiled validation can check a statically narrowed receiver or select a scalar definition from a receiver with distinct data tags. Compilation reports `unsupported` if the receiver may be absent or its alternatives lack a provable discriminator. Static definition namespaces can combine across conjuncts and named embeddings. Repeated nested definitions with ordinary literal struct or list bodies combine their fields and elements before applying recursive closure. Ordinary named embeddings also share the nested definition body. An explicit `close()` in an authored conjunct still restricts its own labels, and an ellipsis leaves its receiver open. A hard scalar constraint can eliminate one of two flat preference groups after they combine. Hard scalar conjuncts also narrow nested scalar alternatives before choosing their inherited defaults. When narrowing leaves an inner group with one distinct branch, that group passes no implicit preference outward. An explicit mark on the outer alternative still applies. When three or more groups leave an unresolved choice, compiled validation can check an explicit value and completion can use it. Automatic selection reports `unsupported`. Arithmetic, comparisons, ordering and regex bounds, and string interpolation can read the refined scalar definition in a field expression. For example, with `x: {a: {#A: *1 | int}, b: a.#A + 1} & {a: {#A: 2}}`, `b` is `3`. Compiled expressions require a concrete scalar operand in each identifiable receiver alternative. JSON Final can leave the expression pending while it has no selected receiver. A scalar field can also choose between a live definition read and other scalar alternatives, including marked defaults and arithmetic arms. The choice is assembled after the definition resolves, so a later layer can refine or discard a preferred branch. Tagged input can select the definition during compiled validation. JSON Final can check the choice once its receiver is identified. When ordinary struct alternatives narrow to the same ordered literal constraints, Cuerill keeps the first matching branch’s nested preferences and combines the outer preference marks. Reordering the disjunction can therefore change the result, as in official CUE. The original products remain available when a later conjunct distinguishes them, including through recursive definition closure, ordinary embeddings, or an enclosing disjunction. Crossing disjunctions with competing structural products and other unproved refinements can still need branch-local selection. Cuerill reports these unresolved preferences explicitly and can still accept a value that resolves the choice. Composite definitions with deferred fields or patterns and overlapping embeddings that need to re-expand independent closure remain unsupported. Incomplete list validators that need branch-local evaluation, and definition-bearing operands to `list.Contains`, also report `unsupported`.

Bare references look for an unquoted field in the nearest enclosing struct, then continue toward the package scope. Forward references are allowed. Static selectors such as `local.options.port`, `local."http-port"`, and `#Defaults.port` can traverse unambiguous regular structs. Ordinary lookups require a concrete scalar in the analyzed schema. A direct scalar assignment can defer lookup until conjunctions and external data have been combined. This includes a sibling, a field in an enclosing struct, and a static path such as `settings.port` or `settings["port-number"]`. An integer literal index can select a supplied list element. An alias can also read a supplied key in an open map or through a matching pattern. A selector such as `copyOf: settings.port` can also defer a lookup from inside `settings`.

For example, `load('#Config: {settings!: {port!: int}, client: {listen: settings.port}}').complete('#Config', { settings: { port: 8080 } })` completes `client.listen` to `8080`. The source remains in its original lexical scope, and setting the destination alone does not supply it. Evaluation and completion report missing and conflicting values at the affected field. Compiled validation checks that each supplied scalar destination matches its source. A compiled validator checks concrete data, so the input must already include every regular or required destination. An optional destination may be omitted, and supplying it requires its full source path to be present. A static constraint such as `listen: settings.port & >0` also applies to the destination.

TypeScript projects the source's scalar type and reports live field alias equality in `runtimeOnly`. JSON Schema exports a fixed alias literal when the source path is guaranteed present. A live alias reports `unsupported` during JSON Schema export. Live package- and definition-qualified sources, multiple different live sources for one destination, unresolved structural alternatives, and reference cycles needing fixpoint evaluation remain outside the compiled subset.

```cue
service: {
    settings: {"http-port": 8080}
    port: settings."http-port"
    health: {port: service.port}
    metrics: {target: port}
}
```

## Live list and struct equality

Use `==` or `!=` to compare lists and structs supplied by local fields, static paths, or supported live indexes. For example, `#Pair: {left!: [...int], right!: [...int], equal: left == right}` computes `equal` during completion and checks the supplied boolean during compiled validation.

List order matters. Struct comparison uses regular field names and values independently of field order. Defaults can fill fields before comparison. Nested authored values preserve the distinction between CUE integers and floats, including numeric spellings read by `json.Validate`. TypeScript emits the boolean and lists the equality check in `runtimeOnly`. JavaScript numbers such as `1.0` lose their spelling, so validating a JavaScript projection can produce a different equality result when it contains an integral CUE float. See [Numbers](#numbers).

## Let bindings that read configuration fields

A standalone `let` can name a field, a static selector path, or a supported computation that reads fields supplied during completion. The same binding can be used in several constraints.

```cue
#Order: {
    quantity!: int
    let doubled = quantity * 2
    total: doubled + 1
    limit!: >=doubled
}
```

Completing `#Order` with `{quantity: 3, limit: 6}` fills `total` with `7`. Compiled validation checks the resulting relationships on concrete input. The bindings stay in CUE’s lexical scope and are omitted from the returned data. Live bindings that require resolving a shadowed capture in a different scope, and computations beyond the existing deferred operators, may report `unsupported`.

## Recursive struct definitions

A named struct can refer to itself or to other structs in the same lexical scope. For example, `#Node: {name!: string, children: [...#Node], next?: #Node | null}` describes a finite tree. Mutually recursive links can all be optional, or a cycle can pass through a map pattern or open list tail. For example, `#Directory: {entries: [...#Entry]}` can pair with `#Entry: {child!: #Directory}`. An empty directory terminates that cycle.

`complete()` fills regular defaults at each node, and compiled validation checks every supplied child against its closed definition. The evaluator and validator apply their usual work and depth limits. TypeScript emits recursive aliases, and JSON Schema uses local `$ref` definitions. A cycle made entirely of mandatory links fails explicitly. A cycle mixing mandatory and optional links without a map pattern or list tail reports `unsupported` because its result can depend on which definition CUE reads first. Live field computations and recursive links across lexical scopes remain outside this subset.

## Scalar alias cycles

Regular fields in the same struct can form a cycle of direct sibling aliases with an authored scalar constraint. For example, `#Pair: {a: b & int, b: a}` completes either supplied field into both fields. Each member contributes its scalar constraints. If the common constraint supplies a single default, completion can use it without external data. Conflicting values fail at a member of the cycle.

Compiled validation requires every regular member in the concrete input and checks that their values agree. TypeScript projects the common scalar types and records live equality in `runtimeOnly`. JSON Schema can project a fixed literal and reports live equality as unsupported. Unanchored cycles, members declared with `?` or `!`, composite aliases, nonlocal paths, and cycles through computations remain outside this subset. Defaults on multiple members require branch-local evaluation when several values still satisfy the shared constraint.

## Indexes supplied by related fields

A field can select a map entry or list element using a lexical reference. For example, `target: routes[environment].target` uses the supplied environment string, and `selected: options[choice.index]` uses the supplied nonnegative integer. The receiver and the key can come from different enclosing scopes. The selection can continue through static fields or indexes.

Authored evaluation and completion resolve the selection after unification. Compiled validators check that a supplied destination equals the selected scalar. A supplied destination requires the key, the selected entry, and the remaining path to be present. Tagged alternatives can occur in the receiver or along the static path after the index. For example, `route.targets[environment]` can read the targets belonging to the selected route variant. TypeScript projects a proven uniform composite shape or an explicitly constrained destination. When the result shape is unknown it uses `unknown` and records the runtime relationship in `runtimeOnly`. JSON Schema reports `unsupported` for a live selection. This subset supports one live index per assignment. Multiple live indexes, computed key expressions, and untagged or overlapping receiver alternatives remain outside this subset.

## Composite field aliases

Authored evaluation and completion can copy a struct or list constraint into another field. For example, `effective: profiles[environment]` selects a profile after another conjunct or external data supplies the key. The copied constraints still apply at the destination, including field constraints, defaults, and closure. An additional field can be supplied when the copied constraints admit it.

Compiled validation checks list length, order, and corresponding element values. For a struct copy with a known source shape, every supplied source field must appear in the destination with a matching value. Extra destination fields must satisfy the copied schema. For example, the copy may set an optional field that its source omits. This check also applies to structured items inside lists.

The compiled struct path needs a fully described source shape such as a closed struct or a map with a typed universal pattern. A live index can also use this check when every possible selection has the same described struct shape, including a typed map or a uniform list. Static suffixes such as `routes[environment].profile` can establish the same proof. Heterogeneous or unknown results and opaque fields remain outside the compiled struct subset. TypeScript can project a fixed source shape and records the live relationship. JSON Schema reports `unsupported` for live copies. Composite sources that need lexical rebinding, nested definitions or label bindings, and combinations requiring shared struct closure remain outside this subset.

## Bounds from related fields

A field can use a numeric or string field in its lexical scope as the operand of `<`, `<=`, `>`, or `>=`. For example, `#Window: {start!: number, end!: number & >=start}` checks that `end` is at least `start`. Completion resolves the source from the unified object and can use a concrete authored default. The reusable compiled validator compares the two supplied values, including when the schema is used for elements of a list. Two bounds can read each other when both fields have concrete values, or when both fields declare the same ordered type in a compiled schema. An absent optional destination imposes no bound. A supplied destination still needs its source, even if the source declaration is optional.

A bound can read a path such as `settings.min`, `limits[0].max`, or `settings["min-value"]`. Nested objects and list elements can read fields from their enclosing struct. Each occurrence of a reused definition sees its own lexical receiver.

Each struct alternative resolves bounds against its own fields and enclosing scopes. Completion can eliminate an alternative whose bound conflicts with supplied values and then use a surviving default or fallback. An incomplete bound in a field of the alternative itself can also eliminate a branch. An incomplete nested bound, a disjunctive destination that still needs its source, and competing defaults from multiple disjunctive conjuncts can require branch-local evaluation and report `unsupported`. Compiled validation can check both discriminated and overlapping alternatives, including inside lists. For a nested bound under an untagged alternative, compilation requires every arm to require the source at the same field path.

TypeScript emits the fields and lists the cross-field bound in `runtimeOnly`. JSON Schema exports the corresponding numeric limit if the source is fixed and present. JSON Schema export reports `unsupported` for a live sibling bound, which the compiled validator can check. Live package-qualified sources, data-dependent selectors, ambiguous source receivers, and bounds that combine with a deferred alias or length on the same field remain outside this subset.

## String ordering bounds

Use `>"a"` or `>="a" & <"z"` to constrain string values. A bound can also read a string sibling, as in `{start!: string, end!: >=start}`. Ordering follows the lexical order of UTF-8 bytes, equivalent to Unicode code point order for well-formed strings. This can compare normalized date strings in chronological order when their format sorts that way. Calendar validity needs its own constraint. [CUE language specification](https://cuelang.org/docs/reference/spec/#comparison-operators)

A concrete result that satisfies a string bound can project to a literal in TypeScript and JSON Schema. TypeScript lists unresolved string ordering bounds in `runtimeOnly`. JSON Schema reports `unsupported` for unresolved string bounds. A live source must have a uniformly numeric or uniformly string schema for compilation.

## Labels and selection

A parenthesized field label such as `(key): value` resolves to a string and can contribute constraints to an existing field. Select it through its enclosing struct. The generated name does not enter lexical scope.

A label can depend on a local regular or required field with an explicit finite string domain, including one supplied by a named definition. Direct references, string concatenation, and interpolation over those fields are supported. For example, `load('#D: {name: "blue" | "green", ("slot-" + name): *3 | int}').complete('#D', {name: "green"})` fills `"slot-green": 3`. A regular selector’s default can choose a name. Incoming field names alone cannot choose the selector. Compiled validation requires the selected concrete shape, and TypeScript and JSON Schema project its finite alternatives. Nonfinite and optional selectors, overlapping selector patterns, and labels that write any discriminator remain unsupported.

A field can derive a list from a lexical input list using a comprehension. A struct-valued field can derive a map with the source keys as output labels. Supply the inputs in a later CUE conjunct or through `complete()`. Compiled validators check the resulting fields against the same comprehension, including the order of list items and the presence of generated fields.

```cue
#Routes: {
  ports!: {[string]: int}
  routes: {
    for name, sourcePort in ports if sourcePort > 0 {
      "\(name)": {port: sourcePort}
    }
  }
}

#Listener: {
  port!: int
  if port > 1024 {
    tls: *true | bool
  }
}
```

Each deferred comprehension supplies a complete list or map constraint and reads one lexical iteration source. A map preserves each retained source key. Within one definition, `&` can combine multiple comprehensions and ordinary authored destination constraints, such as `[for n in items {{value:n}}] & [...{tag!:string}]`. Evaluation combines the authored and generated shapes before recursive closure. Explicit `close()` still restricts its own labels, and supplied data must satisfy the combined shape. Selective destination patterns can contribute overlapping constraints to a generated key before recursive closure. A rule can bind that key, as in `[k = =~"^api-"]: {name: k}`. A map can place deferred generators, static generators, and ordinary fields or patterns in one struct. A colocated deferred generator uses its iteration source from the enclosing scope. A `close()` emitted by a generator can share its labels with sibling contributions in the same map. A closure from a separate conjunct or an authored field or pattern remains independent. Supplied data must fit the resulting closure. Independent named embeddings that require closure replay report `unsupported`. An ordered conditional guard can compare local numeric or string fields with each other or with literals, and combine those comparisons with boolean guards to introduce named fields. The same struct can embed a resolved named definition, including one derived from an imported schema. Guard inputs and generated field names must be disjoint from the embedding’s fields. TypeScript reports comprehension expansion as a runtime constraint. JSON Schema reports `unsupported` for deferred comprehensions. The Final check in `json.Validate` can expand deferred lists and maps with a resolved source, including shared destination constraints. A generated regular field can be absent from the JSON if the schema supplies it. Required fields and definite conflicts still fail Final. A named schema can reject an invalid selector before applying the JSON. A pending generator can still be checked against the scalar list constraints supplied by another generator. Unresolved filters, computations inside an iteration, explicit generated closures combined with selective destination patterns, and partially resolved composite closure can report `unsupported`.

When a selector default activates conditional or dynamic fields, a direct alias can still use the selector’s original constraint. For example, with `#D: {k: *"a" | "b", if k == "a" {p: k}}`, completing `{p: "b"}` yields `{k: "a", p: "b"}`. A computation such as `p: "prefix-" + k` reads `"a"` as its operand. A compiled validator checks each selector in the supplied object, so passing `{k: "a", p: "b"}` back as input conflicts with the alias.

Quoted declaration labels, quoted dot selectors, and object keys supplied through JSON text, `complete()`, or `compile()` use Unicode NFC. Keys that normalize to the same name unify recursively, and conflicting values report an error. Computed field labels, bracket selectors, literal label predicates, and string values preserve their spelling. Use bracket selection to read a computed label whose spelling differs from NFC. Generated TypeScript and JSON Schema describe exact property names. To apply a generated contract to external data, use the value returned by completion or supply keys in canonical form. Authored export can also contain computed labels whose spelling differs from NFC. Quoted and external keys use the host's Unicode data and reject long runs of combining characters that may need CUE’s stream-safe normalization.

Bracket selection reads a struct field by concrete string or a present list element by nonnegative CUE integer. It can be chained with dot selection. A list tail constraint does not create elements. An index into a missing field or open tail of a live ordinary field requires data and fails explicitly. An indexed projection from a named value requires a concrete scalar or a fixed composite.

List slices use half-open bounds such as `items[1:3]`. Omitted bounds start at zero or end after the last present element. A slice produces a fixed-length list. A live open list needs an explicit end within its known prefix. A root definition can slice a literal list directly. When using that slice as a field in a closed schema, combine it with an explicit list constraint such as `#Window & [..._]`. Slice-only fields that require deferred closure fail explicitly.

## Core built-ins

Use `len(value)` to count UTF-8 bytes in a string, octets in a byte sequence, present elements in a list, or regular fields in a struct. The specified prefix determines the current size of an open list. Optional and required field constraints only contribute to a struct’s length once a field has a value. An assignment such as `#Config: {items!: [...int], count: len(items)}` computes `count` after `complete()` supplies `items`. The source can be a sibling, an enclosing field, or a static path such as `policy.items` or `groups[0]`. Compiled validation checks that the supplied count agrees with the source in the concrete input. It counts UTF-8 bytes for strings, elements for lists, and present fields for structs. Required counts must be supplied. Optional counts may be omitted. A length can also serve as an operand in a field computation such as `total: base + len(items)`, `present: len(items) > 0`, or `ready: enabled && len(items) > 0`.

TypeScript projects `number` and records live field length equality in `runtimeOnly`. A statically fixed length projects to a literal in both TypeScript and JSON Schema. JSON Schema reports `unsupported` for a live length relationship. Live package-qualified length sources, data-dependent selectors, lengths inside deferred calls other than the supported integer arithmetic operators, and deferred lengths in unresolved structural alternatives or from overlapping struct sources remain outside this subset.

Use `and([a, b])` to unify the present elements of a list, and `or([a, b])` to combine them as alternatives. Empty `and` yields top and empty `or` yields bottom. Both preserve supported CUE defaults and accept list comprehensions. CUE v0.17 can treat a direct `and()` result as incomplete in a concrete operand position. Binding it to a field can make it usable. Mixed-kind fold conflicts that need reevaluation, and first-class builtin values remain outside this subset.

## Computed string interpolation

A struct field can use CUE interpolation with sibling and enclosing scalars or static paths. For example, `url: "http://\(host):\(port)"` can use values supplied by another conjunct or by `complete()`. A length operand such as `len(items)` works in the same position. Compiled validators check that the supplied result matches the rendered string.

External JavaScript numbers use the spelling CUE derives from their JSON decimal tokens. Authored CUE can retain additional precision in the spelling, such as trailing zeros. Compiled validation rejects a live schema that depends on an authored spelling it cannot recover from JavaScript data. TypeScript records live string equality as a runtime constraint and JSON Schema reports `unsupported` for live interpolation. Dynamic labels, deferred arithmetic inside interpolation, live templates that depend on authored numeric spelling from an eagerly derived field or a list element, and unresolved structural alternatives remain outside this subset.

Interpolated arithmetic such as `label: "item-\(start + offset)"` can read live fields, supported selectors, and supported lengths. The same expression runs during completion and compiled validation. Authored and JSON text operands carry CUE decimal spellings, while supplied JavaScript numbers use the shortest decimal spelling of their value. Computations that require choosing between conflicting authored spellings report `unsupported`.

## Arithmetic

Concrete operands can use unary signs, numeric `+`, `-`, `*`, and `/`, integer `div`, `mod`, `quo`, and `rem`, and string concatenation with `+`. Use parentheses for calculated numeric bounds such as `>= (base * 2)`. Arithmetic keeps CUE's integer and float kinds and rejects numbers that would require rounding.

A computed field in a struct can read typed siblings, enclosing fields, and static field or list paths once another conjunct or `complete()` supplies the data. For example, `load('#Invoice: {cents!: int, dollars: cents / 100}').complete('#Invoice', { cents: 125 })` fills `dollars: 1.25`. A regular computed field can be filled. A required computed field such as `dollars!: cents / 100` must be supplied and must agree with the expression. Compiled validators check the result on concrete inputs and report disagreements at the computed field.

TypeScript lists live computed field equality in `runtimeOnly`, and JSON Schema export reports `unsupported` for it. Both project the literal when the operands are statically fixed. External JavaScript inputs represent integral numbers as CUE integers, so an integer input does not satisfy an integral-valued CUE float result. Live package-qualified paths, data-dependent selectors, operands without a uniform numeric or string source type in compiled validation, and deferred arithmetic in unresolved structural alternatives remain unsupported.

## Computed comparisons

A field such as `eligible: score >= minimum` fills a boolean during completion and checks the supplied boolean during compiled validation. Comparisons can read scalar siblings, enclosing fields, and static field or list paths. Equality supports strings, numbers, booleans, and null. Ordered comparisons use numeric or UTF-8 string order. An operand may use the arithmetic above, as in `affordable: price * quantity <= budget - reserve`. The arithmetic result must fit the same exact JavaScript representation as a standalone arithmetic field. A match such as `internal: name =~ "^int-"` uses the bounded regex engine with a fixed pattern.

TypeScript projects a boolean and lists live computed field equality in `runtimeOnly`. JSON Schema projects a statically fixed result and reports `unsupported` for live comparisons. Comparisons of live composites or bottom, live regex patterns, dynamic selectors, live package-qualified sources, and comparisons inside deferred expressions other than logical predicates, and comparisons in unresolved structural alternatives remain unsupported.

## Deferred logical predicates

Combine boolean fields and comparisons with `!`, `&&`, and `||`. For example, `eligible: enabled && !paused && (score >= minimum)` uses the supplied flags and scores during completion. Compiled validation requires a supplied `eligible` to match the boolean result.

CUE v0.17 resolves both operands before applying a logical operator. Even `true || flag` requires `flag` to resolve when the result field is supplied. A concrete non-boolean on the right is allowed when the operator does not use its value. TypeScript records live predicate equality as a runtime constraint. JSON Schema can project a fixed boolean result and reports `unsupported` for live predicates. Live composite operands, nested live calls, and unresolved structural alternatives remain outside the supported subset.

## Live fields in tagged alternatives

Compiled validators can check live aliases, lengths, arithmetic, predicates, and interpolation inside a struct disjunction when every enclosing disjunction has a common regular or required tag field. Each alternative can use a single literal or a finite set of literals. Strings, booleans, null, and supported numbers can be mixed if the sets are disjoint as JavaScript values. For example, `1` and `1.0` cannot distinguish two alternatives after decoding JSON. The validator reads the supplied tag and checks that alternative’s expressions within its own lexical scope, including fields in enclosing structs and list elements.

For example, `#Job: {kind: "batch", count!: int, total: count * 2} | {kind: "single", label!: string}` checks `total` only for a batch. `complete()` can fill `total` when the supplied data selects the batch variant. Compilation needs the tag and every regular or required result in concrete input. TypeScript records live relationships in `runtimeOnly`. JSON Schema projects fixed results and reports live ones as unsupported.

The same tag proof allows a live `len()` to read a struct whose shape varies by tag. An enclosing disjunction with overlapping, optional, or missing tags still needs branch-local evaluation for live aliases and computations. Existing bounds support for overlapping alternatives is described under [Bounds from related fields](#bounds-from-related-fields).

Static selectors can also read through a tagged receiver, such as `destination: route.options[0].target` when `route` has disjoint tags. Compilation checks the source path on the selected variant at runtime. A length expression such as `len(route.payload)` can read a differently shaped struct in each variant. TypeScript projects the possible leaf types, and arithmetic and ordered bounds still need compatible operand types across those variants. An optional destination can be omitted when its path is absent. A supplied destination needs a present source. An untagged or overlapping receiver still reports `unsupported`.

## Limits

The default limits are 64 source files, 1,000,000 UTF-16 code units across the load, including imported files, 100,000 tokens per file, 96 levels of syntax and semantic nesting, 128 alternatives per disjunction or conjunction product, and 250,000 work units per semantic operation. Compiled validators bound traversal, including depth, total work and string input. Completion bounds input by depth, work, and an aggregate limit of 1,000,000 UTF-16 code units for keys and strings. The caller controls file discovery, JSON decoding and I/O budgets. Limits can reject configurations within the supported grammar.

Cuerill's JSON export provides deterministic serialization under this version's policy. Applications with existing hashes should verify compatibility and version any change to their canonical form.
