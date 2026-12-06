import type { NovaError } from "./errors.ts";
export interface Ok<T> {
    readonly ok: true;
    readonly value: T;
}
export interface Err<E extends NovaError = NovaError> {
    readonly ok: false;
    readonly error: E;
}
export type Result<T, E extends NovaError = NovaError> = Ok<T> | Err<E>;
export declare const ok: <T>(value: T) => Ok<T>;
export declare const err: <E extends NovaError>(error: E) => Err<E>;
