export function validName(value: string): boolean {
  return Array.from(value).length <= 64 && value === value.trim()
    && /^\p{L}[\p{L}\p{M} '’·.‐‑-]*$/u.test(value);
}
