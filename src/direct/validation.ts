export type JsonRecord = Record<string, unknown>;

export const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const recordOf = (value: unknown): JsonRecord => (isRecord(value) ? value : {});

// Some wire fields allow empty strings. Apply nonblank and length checks only
// where the field requires them, without normalizing the original value.
export const isString = (value: unknown): value is string => typeof value === "string";
export const hasText = (value: unknown): value is string => isString(value) && value.trim().length > 0;
