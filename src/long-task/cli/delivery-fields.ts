/** Untrusted JSON fields; callers narrow individual values before use. */
export type Fields = Record<string, unknown>;

export function fields(value: unknown): Fields {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
}

export function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[\p{L}\p{N}._:/@+-]{1,256}$/u.test(value);
}
