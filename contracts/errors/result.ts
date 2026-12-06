// Result: how every port reports success or failure. Ports return
// Promise<Result<T>> instead of throwing, so a caller always handles the
// failure case and always gets a Nova error, never a vendor one.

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

export const ok = <T>(value: T): Ok<T> => ({ ok: true, value });

export const err = <E extends NovaError>(error: E): Err<E> => ({ ok: false, error });
