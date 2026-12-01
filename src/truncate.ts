/**
 * Keep WB tool payloads inside an LLM context budget.
 *
 * Lists and reports (sales, orders, stocks, statistics, product cards) are
 * sliced from the front until the pretty-printed JSON fits. Numbers are left
 * as JSON numbers — nothing is rounded. When the payload already fits, it is
 * returned unchanged.
 */
export const DEFAULT_MAX_RESPONSE_CHARS = 30_000;

const NUMERIC_SUMMARY_KEYS = new Set([
  "quantity",
  "quantityFull",
  "price",
  "finishedPrice",
  "forPay",
  "priceWithDisc",
  "totalPrice",
  "retail_amount",
  "retailAmount",
  "amount",
  "cost",
  "orders",
  "revenue",
]);

export function serializeToolResult(value: unknown): string {
  if (value === undefined) return "null";
  return JSON.stringify(value, null, 2) ?? "null";
}

export function parseMaxResponseChars(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_MAX_RESPONSE_CHARS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 256) {
    throw new Error(`Invalid WB_MAX_RESPONSE_CHARS "${raw.length > 32 ? raw.slice(0, 32) + "…" : raw}". Expected an integer >= 256.`);
  }
  return n;
}

interface ArrayHit {
  path: Array<string | number>;
  jsonLength: number;
}

function findArrays(value: unknown, path: Array<string | number>, out: ArrayHit[]): void {
  if (Array.isArray(value)) {
    out.push({ path, jsonLength: JSON.stringify(value)?.length ?? 0 });
    for (let i = 0; i < value.length; i++) findArrays(value[i], [...path, i], out);
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) findArrays(child, [...path, key], out);
  }
}

function getAt(root: unknown, path: Array<string | number>): unknown {
  let cur: unknown = root;
  for (const key of path) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string | number, unknown>)[key];
  }
  return cur;
}

/** Shallow-copy only the path to the array so the original result is not mutated. */
function withArray(result: unknown, path: Array<string | number>, sliced: unknown[]): unknown {
  if (path.length === 0) return sliced;
  const root = Array.isArray(result) ? [...result] : { ...(result as Record<string, unknown>) };
  let cursor: unknown = root;
  let source: unknown = result;
  for (let i = 0; i < path.length - 1; i++) {
    const key = path[i]!;
    source = (source as Record<string | number, unknown>)[key];
    const cloned = Array.isArray(source) ? [...source] : { ...(source as Record<string, unknown>) };
    (cursor as Record<string | number, unknown>)[key] = cloned;
    cursor = cloned;
  }
  (cursor as Record<string | number, unknown>)[path[path.length - 1]!] = sliced;
  return root;
}

function pathLabel(path: Array<string | number>): string {
  if (path.length === 0) return "$";
  return path.map((part) => (typeof part === "number" ? `[${part}]` : part)).join(".");
}

function numericTotals(items: unknown[]): Record<string, number> | undefined {
  const totals = new Map<string, number>();
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    for (const [key, val] of Object.entries(item as Record<string, unknown>)) {
      if (!NUMERIC_SUMMARY_KEYS.has(key)) continue;
      if (typeof val !== "number" || !Number.isFinite(val)) continue;
      totals.set(key, (totals.get(key) ?? 0) + val);
    }
  }
  if (totals.size === 0) return undefined;
  return Object.fromEntries(totals);
}

function formatNum(n: number): string {
  if (Number.isSafeInteger(n)) return String(n);
  return JSON.stringify(n);
}

function summaryText(
  returned: number,
  total: number,
  maxChars: number,
  totals?: Record<string, number>,
): string {
  const base =
    `Возвращены ${returned} из ${total} записей: ответ обрезан до ${maxChars} символов, ` +
    "чтобы не переполнить контекст. Числа в возвращённых записях не округлялись.";
  if (!totals) return base;
  const bits = Object.entries(totals).map(([key, value]) => `${key}=${formatNum(value)}`);
  return `${base} Итоги по полному набору: ${bits.join(", ")}.`;
}

export interface TruncationInfo {
  truncated: true;
  totalCount: number;
  returnedCount: number;
  path: string;
  maxResponseChars: number;
  summary: string;
  numericTotals?: Record<string, number>;
}

function applyMeta(payload: unknown, info: TruncationInfo): unknown {
  if (Array.isArray(payload)) {
    return {
      truncated: true,
      totalCount: info.totalCount,
      returnedCount: info.returnedCount,
      summary: info.summary,
      ...(info.numericTotals ? { numericTotals: info.numericTotals } : {}),
      items: payload,
    };
  }
  if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    const next: Record<string, unknown> = { ...obj, truncation: info };
    if (!("truncated" in obj)) next.truncated = true;
    if (!("totalCount" in obj)) next.totalCount = info.totalCount;
    if (!("returnedCount" in obj)) next.returnedCount = info.returnedCount;
    return next;
  }
  return {
    truncated: true,
    totalCount: info.totalCount,
    returnedCount: 0,
    summary: info.summary,
  };
}

function overflow(totalCount: number, maxChars: number, totals?: Record<string, number>): unknown {
  return {
    truncated: true,
    totalCount,
    returnedCount: 0,
    summary: summaryText(0, totalCount, maxChars, totals),
    ...(totals ? { numericTotals: totals } : {}),
  };
}

/**
 * Shrink `result` so `serializeToolResult(result)` fits into `maxChars`.
 * Already-small values are returned as-is (same JSON shape).
 */
export function boundToolResult(result: unknown, maxChars: number): unknown {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return result;
  if (serializeToolResult(result).length <= maxChars) return result;

  const hits: ArrayHit[] = [];
  findArrays(result, [], hits);
  hits.sort((a, b) => b.jsonLength - a.jsonLength);
  const target = hits[0];
  if (!target) {
    return {
      truncated: true,
      totalCount: 1,
      returnedCount: 0,
      summary:
        `Ответ больше лимита ${maxChars} символов и не содержит списка, который можно сократить. ` +
        "Сузьте фильтр запроса.",
    };
  }

  const full = getAt(result, target.path);
  if (!Array.isArray(full)) return result;
  const totalCount = full.length;
  const totals = numericTotals(full);
  const label = pathLabel(target.path);

  const build = (count: number): unknown => {
    const sliced = full.slice(0, count);
    const info: TruncationInfo = {
      truncated: true,
      totalCount,
      returnedCount: count,
      path: label,
      maxResponseChars: maxChars,
      summary: summaryText(count, totalCount, maxChars, totals),
      ...(totals ? { numericTotals: totals } : {}),
    };
    return applyMeta(withArray(result, target.path, sliced), info);
  };

  const emptySize = serializeToolResult(build(0)).length;
  if (emptySize > maxChars) return overflow(totalCount, maxChars, totals);

  const sample = Math.min(totalCount, 8);
  const sampleSize = sample > 0 ? serializeToolResult(build(sample)).length : emptySize;
  const perItem = Math.max(1, Math.ceil((sampleSize - emptySize) / Math.max(1, sample)));
  let guess = Math.min(totalCount, Math.max(0, Math.floor((maxChars - emptySize) / perItem)));

  // Move by chunks so a skewed row size still converges without stringifying
  // the entire payload.
  let guard = 0;
  while (guess > 0 && guard < 32) {
    const size = serializeToolResult(build(guess)).length;
    if (size <= maxChars) break;
    const drop = Math.max(1, Math.ceil((size - maxChars) / perItem));
    guess -= drop;
    guard += 1;
  }
  if (guess < 0) guess = 0;
  guard = 0;
  while (guess < totalCount && guard < 32) {
    const nextSize = serializeToolResult(build(guess + 1)).length;
    if (nextSize > maxChars) break;
    guess += 1;
    guard += 1;
  }

  let best = Math.max(0, guess);
  if (serializeToolResult(build(best)).length > maxChars) {
    let lo = 0;
    let hi = best;
    best = 0;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (serializeToolResult(build(mid)).length <= maxChars) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
  }
  const fitted = build(best);
  if (serializeToolResult(fitted).length <= maxChars) return fitted;
  return overflow(totalCount, maxChars, totals);
}
