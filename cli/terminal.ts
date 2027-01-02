// Event and agent text can end up in a terminal. Keep control characters in that data from acting on the reader's
// terminal: C0 controls (except newline and tab), DEL and C1 controls all become a visible replacement character.
const CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

export const visible = (text: string) => text.replace(CONTROLS, "\uFFFD");

/** Copy a plain JSON-like value with every string, including object keys, passed through `visible`. */
export function visibleTree<T>(value: T): T {
  if (typeof value === "string") return visible(value) as T;
  if (Array.isArray(value)) return value.map((item) => visibleTree(item)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [visible(key), visibleTree(item)]),
    ) as T;
  }
  return value;
}
