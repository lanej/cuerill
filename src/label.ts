import { fail, limits } from "./ast.js";
import type { LabelPattern, Span } from "./ast.js";
import { compileRegex } from "./regex.js";
import type { RegexExpression } from "./regex.js";

type LiteralMatcher = { readonly kind: "literal"; readonly text: string };
type RegexMatcher = { readonly kind: "regex"; readonly text: string; readonly expression: RegexExpression };
type CompoundMatcher = {
  readonly kind: "compound";
  readonly source: string;
  readonly steps: number;
  readonly regexWork?: number;
  readonly portable?: false;
  readonly literals?: readonly string[];
  readonly test: (key: string) => boolean;
};

export type LabelMatcher = LiteralMatcher | RegexMatcher | CompoundMatcher | { readonly kind: "all" };
type Predicate = LabelMatcher | { readonly kind: "none" };

export function labelSteps(matcher: LabelMatcher): number {
  return matcher.kind === "compound" ? matcher.steps : 1;
}

function workPerCharacter(matcher: LabelMatcher): number {
  switch (matcher.kind) {
    case "all":
    case "literal":
      return 0;
    case "compound":
      return matcher.regexWork ?? 0;
    case "regex":
      return matcher.expression.work ?? 0;
  }
}

export function labelRegexWork(matcher: LabelMatcher, key: string): number {
  return workPerCharacter(matcher) * (key.length + 1);
}

export function portableLabel(matcher: LabelMatcher): boolean {
  switch (matcher.kind) {
    case "all":
    case "literal":
      return true;
    case "compound":
      return matcher.portable !== false;
    case "regex":
      return matcher.expression.portable !== false;
  }
}

export function testLabel(matcher: LabelMatcher, key: string): boolean {
  switch (matcher.kind) {
    case "all":
      return true;
    case "literal":
      return key === matcher.text;
    case "regex":
      return matcher.expression.test(key);
    case "compound":
      return matcher.test(key);
  }
}

export function escapePatternLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function labelPatternSource(matcher: LabelMatcher): string {
  switch (matcher.kind) {
    case "all":
      return "^";
    case "literal":
      return "^" + escapePatternLiteral(matcher.text) + "$";
    case "regex":
      return matcher.expression.source;
    case "compound":
      return matcher.source;
  }
}

// A lookahead runs at the start of the key. Unanchored leaves can match
// anywhere, so the lookahead must search through all code points.
function assertionSource(source: string): string {
  return source.startsWith("^") ? source : "[\\s\\S]*?(?:" + source + ")";
}

export function literalLabels(matcher: LabelMatcher): readonly string[] | undefined {
  if (matcher.kind === "literal") {
    return [matcher.text];
  }

  return matcher.kind === "compound" ? matcher.literals : undefined;
}

function compoundSource(source: string, span: Span): string {
  if (source.length > 8192) {
    fail("limit", "CUE compound label pattern exceeds 8192 code units", span);
  }

  return source;
}

function finiteMatcher(candidates: readonly string[], span: Span): Predicate {
  const labels = new Set(candidates);
  const literals = [...labels].sort();
  const first = literals[0];
  if (first === undefined) {
    return { kind: "none" };
  }

  if (literals.length === 1) {
    return { kind: "literal", text: first };
  }

  return {
    kind: "compound",
    source: compoundSource("^(?:" + literals.map(escapePatternLiteral).join("|") + ")$", span),
    steps: 1,
    literals,
    test: (key) => labels.has(key),
  };
}

/** Match precisely the labels in one partition of independently tested patterns. */
export function labelPartition(
  matchers: readonly LabelMatcher[],
  included: readonly boolean[],
  span: Span,
  charge: (span: Span, units: number) => void,
): LabelMatcher | undefined {
  const test = (key: string) => matchers.every((matcher, index) => testLabel(matcher, key) === included[index]);
  for (const [index, matcher] of matchers.entries()) {
    const labels = included[index] === true ? literalLabels(matcher) : undefined;
    if (labels === undefined) continue;

    const result = finiteMatcher(
      labels.filter((key) => {
        for (const pattern of matchers) {
          charge(span, labelSteps(pattern) * (1 + Math.ceil(key.length / 32)) + labelRegexWork(pattern, key));
        }

        return test(key);
      }),
      span,
    );
    return result.kind === "none" ? undefined : result;
  }

  let steps = 1;
  let regexWork = 0;
  const assertions = matchers.map((matcher, index) => {
    steps += labelSteps(matcher);
    regexWork += workPerCharacter(matcher);
    const assertion = assertionSource(labelPatternSource(matcher));
    charge(span, 1 + Math.ceil(assertion.length / 32));
    return (included[index] === true ? "(?=" : "(?!") + assertion + ")";
  });

  return {
    kind: "compound",
    source: compoundSource("^" + assertions.join(""), span),
    steps,
    regexWork,
    ...(matchers.every(portableLabel) ? {} : { portable: false }),
    test,
  };
}

export function compileLabelPattern(label: LabelPattern, charge: (span: Span, units: number) => void): Predicate {
  let remaining: number = limits.alternatives;
  function compile(pattern: LabelPattern): Predicate {
    if (--remaining < 0) {
      fail("limit", "CUE label predicate term limit exceeded", pattern.span);
    }

    charge(pattern.span, 1);
    switch (pattern.kind) {
      case "all":
      case "none":
        return { kind: pattern.kind };
      case "literal":
      case "regex":
        if (pattern.text.length > 512) {
          fail("limit", "CUE label pattern exceeds 512 code units", pattern.span);
        }

        return pattern.kind === "literal"
          ? { kind: "literal", text: pattern.text }
          : {
              kind: "regex",
              text: pattern.text,
              expression: compileRegex(pattern.text, pattern.span, (units) => {
                charge(pattern.span, units);
              }).expression,
            };
      case "not": {
        const operand = compile(pattern.value);
        if (operand.kind === "all" || operand.kind === "none") {
          return { kind: operand.kind === "all" ? "none" : "all" };
        }

        return {
          kind: "compound",
          source: compoundSource("^(?!" + assertionSource(labelPatternSource(operand)) + ")", pattern.span),
          steps: 1 + labelSteps(operand),
          regexWork: workPerCharacter(operand),
          ...(portableLabel(operand) ? {} : { portable: false }),
          test: (key) => !testLabel(operand, key),
        };
      }
      case "and":
      case "or": {
        const intersection = pattern.kind === "and";
        const candidates = pattern.values.map(compile);
        const constant = intersection ? "none" : "all";
        if (candidates.some((candidate) => candidate.kind === constant)) {
          return { kind: constant };
        }

        const operands = candidates.filter((item) => item.kind !== "all" && item.kind !== "none");
        const [first, ...rest] = operands;
        if (!first) {
          return { kind: intersection ? "all" : "none" };
        }

        if (rest.length === 0) {
          return first;
        }

        const finite = operands.map(literalLabels);
        if (intersection) {
          const domain = finite.find((labels) => labels !== undefined);
          if (domain) {
            const matching = domain.filter((label) =>
              operands.every((item) => {
                charge(
                  pattern.span,
                  labelSteps(item) * (1 + Math.ceil(label.length / 32)) + labelRegexWork(item, label),
                );

                return testLabel(item, label);
              }),
            );
            if (matching.length === 0 && finite.some((labels) => labels === undefined)) {
              fail("unsupported", "A literal label domain eliminated by a predicate is unsupported", pattern.span);
            }

            return finiteMatcher(matching, pattern.span);
          }
        } else if (finite.every((labels) => labels !== undefined)) {
          return finiteMatcher(finite.flat(), pattern.span);
        }

        const assertions = operands.map((item) => "(?=" + assertionSource(labelPatternSource(item)) + ")").sort();
        const source = compoundSource(
          intersection ? "^" + assertions.join("") : "^(?:" + assertions.join("|") + ")",
          pattern.span,
        );

        return {
          kind: "compound",
          source,
          steps: 1 + operands.reduce((count, item) => count + labelSteps(item), 0),
          regexWork: operands.reduce((count, item) => count + workPerCharacter(item), 0),
          ...(operands.every(portableLabel) ? {} : { portable: false }),
          test: (key) => {
            for (const operand of operands) {
              if (testLabel(operand, key) !== intersection) {
                return !intersection;
              }
            }

            return intersection;
          },
        };
      }
    }
  }

  return compile(label);
}
