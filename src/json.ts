/** Copy mutable containers in a JSON tree without serializing large strings. */
export function copyJson<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(copyJson) as T;
  const copy = { ...value };
  for (const key in copy) {
    if (Object.hasOwn(copy, key) && typeof copy[key] === "object") copy[key] = copyJson(copy[key]);
  }
  return copy;
}
