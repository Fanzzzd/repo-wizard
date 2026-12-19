export function merge<T extends object>(base: T, patch: object): T {
  return { ...base, ...patch };
}
