import type { Bound, Presence, Scalar, Span } from "./ast.js";
import type { RegexConstraint } from "./regex.js";
interface Located {
    readonly sources: readonly Span[];
}
export type Kind = "string" | "number" | "int" | "float" | "bool" | "null" | "any";
export interface Choice extends Located {
    readonly branches: readonly Atom[];
    readonly defaults?: readonly Atom[];
    readonly lastMarked?: readonly Atom[];
    readonly nestedDefaults?: true;
    readonly unresolvedDefaults?: true;
}
export interface Constraint extends Located {
    readonly kind: "scalar";
    readonly type: Kind;
    readonly literal?: Scalar;
    readonly lower?: Limit;
    readonly upper?: Limit;
    readonly regex?: readonly RegexConstraint[];
}
export interface Limit {
    readonly value: number;
    readonly inclusive: boolean;
}
export interface SiblingReference {
    readonly name: string;
    readonly span: Span;
}
export interface FieldValue {
    readonly presence: Presence;
    readonly value: Choice;
    readonly references?: readonly SiblingReference[];
}
export interface Struct extends Located {
    readonly kind: "struct";
    readonly fields: ReadonlyMap<string, FieldValue>;
    readonly pattern: Choice | undefined;
    readonly closed: boolean;
}
export interface List extends Located {
    readonly kind: "list";
    readonly prefix: readonly Choice[];
    readonly rest: Choice | undefined;
}
export type Atom = Constraint | Struct | List;
export declare class Budget {
    remaining: number;
    consume(span: Span): void;
}
export declare function choice(atom: Atom): Choice;
export declare function conflict(value: Choice): never;
export declare function isNumber(value: unknown): value is number;
export declare function acceptsScalar(value: unknown, scalar: Constraint): boolean;
export declare function bound(op: Bound, value: number, span: Span): Constraint;
export declare function withPresence(a: Presence, b: Presence): Presence;
export declare function joinSources(a: readonly Span[], b: readonly Span[]): readonly Span[];
export declare function viable(atom: Atom, budget: Budget, depth?: number): boolean;
export declare function meet(a: Choice, b: Choice, budget: Budget, depth?: number): Choice;
export {};
