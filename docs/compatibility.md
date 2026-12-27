# CUE compatibility

Reference oracle v0.17.0. Supported syntax is exercised against the upstream CUE CLI in CI. Rejections due to scope or resource limits are part of the release-candidate contract.

| Area | Supported in 0.1.0-rc.1 | Explicit exclusions and boundaries |
| --- | --- | --- |
| Files and packages | Anonymous single file, named package, composition of files with the same name, top-level selection | Imports, registries, package discovery, build tags, modules and tool commands |
| Literals | Double-quoted strings with CUE escapes, hash-delimited and indentation-sensitive multiline strings, booleans, null, safe decimal integer literals | Floating-point and scientific notation in CUE source, arbitrary precision, bytes, interpolation, escaped line continuations |
| Types and constraints | `_`, `string`, `bool`, `number`, `int`, integer-valued numeric bounds, narrow RE2 matching | `float`, literal bottom syntax, comparisons as general expressions, arithmetic, builtins, string ordering, decimal bounds |
| Numeric data | Finite JavaScript numbers, with safe range enforced for integral values | Lossless CUE arbitrary precision and distinguishing spelling such as `1.0` from `1` after external JSON decoding |
| Regex | Character classes, selected RE2 escapes, fixed repeats, literal braces for leading-zero counts, narrow anchored single-variable repeats, the segmented ASCII identifier form from the prototype | Arbitrary RE2 syntax and execution, backreferences, lookarounds, alternation, Unicode properties, arbitrary repeated groups |
| Structs | Open data structs, recursively closed definitions, duplicate fields, explicit required and optional fields, standalone `[string]` maps, named struct embedding with disjoint fields | Mixed pattern and named declarations in one struct literal, multiple patterns, overlapping embeddings, dynamic and hidden labels, ellipses, `close()` |
| Lists | Fixed lists and typed open tails, including nonempty prefixes | Comprehensions, indexing, slicing, list builtins |
| Unification and disjunctions | Scalar constraints, structural meets, concrete conflict checking, marked alternatives, defaults narrowed by unification | Full CUE subsumption and general graph evaluation. Export rejects residual ambiguity, incompleteness, nested right-hand defaults whose conjunction retains multiple alternatives, and alternatives with the same JSON projection whose equivalence cannot be established. |
| References | Acyclic top-level definitions, lexical lookup in sibling and enclosing structs, static selectors through unambiguous regular structs to concrete scalars, and direct sibling scalar assignments resolved after conjunction or completion | Deferred cross-struct and definition-qualified selections, aliases inside unresolved structural alternatives, references in compound expressions, dynamic selectors and indexing, nested definitions, predeclared type shadowing, recursive references and fixpoints |
| TypeScript output | Deterministic aliases, scalar literals, unions, tuples, variadic tails, maps and named fields, including their intersections | Whole-program declaration bundling, nominal refinements, static exactness for closed structs |
| External data | In-place shape checks and completion by unifying plain JSON-compatible values with a named schema | Arbitrary JavaScript objects, coercion, precision beyond the supported JavaScript number range, and the evaluation exclusions above |

Canonical JSON and generated types are Cuerill interfaces. Configuration export selects defaults, omits optional fields and rejects missing required values. The release targets trusted CUE schema authors and bounded untrusted data. Runtime limits and the narrowed regex grammar apply to authored CUE input as well.
