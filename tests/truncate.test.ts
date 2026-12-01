import { describe, it, expect } from "vitest";
import { boundToolResult, serializeToolResult } from "../src/truncate.js";

describe("boundToolResult", () => {
  it("leaves a small payload untouched", () => {
    const payload = { orders: [{ id: 1, price: 100 }] };
    expect(boundToolResult(payload, 30_000)).toEqual(payload);
    expect(serializeToolResult(boundToolResult(payload, 30_000))).not.toContain("truncated");
  });

  it("slices a nested list, keeps sibling fields, and sums the full set", () => {
    const orders = Array.from({ length: 30 }, (_, i) => ({
      id: i + 1,
      price: 250,
      note: "x".repeat(80),
    }));
    const payload = { next: 4242, orders };
    const bounded = boundToolResult(payload, 1200) as {
      truncated: boolean;
      totalCount: number;
      returnedCount: number;
      next: number;
      orders: Array<{ id: number; price: number }>;
      truncation: { truncated: boolean; summary: string; numericTotals: { price: number } };
    };
    expect(bounded.truncated).toBe(true);
    expect(bounded.totalCount).toBe(30);
    expect(bounded.returnedCount).toBe(bounded.orders.length);
    expect(bounded.returnedCount).toBeGreaterThan(0);
    expect(bounded.returnedCount).toBeLessThan(30);
    expect(bounded.next).toBe(4242);
    expect(bounded.orders[0]).toEqual({ id: 1, price: 250, note: "x".repeat(80) });
    expect(bounded.truncation.numericTotals.price).toBe(250 * 30);
    expect(bounded.truncation.summary).toContain("30");
    expect(serializeToolResult(bounded).length).toBeLessThanOrEqual(1200);
    expect(payload.orders).toHaveLength(30);
  });

  it("wraps a top-level array without rounding numbers", () => {
    const rows = Array.from({ length: 25 }, (_, i) => ({
      nmId: i,
      quantity: 3,
      finishedPrice: 10.25,
      warehouseName: "Коледино",
    }));
    const bounded = boundToolResult(rows, 900) as {
      truncated: boolean;
      totalCount: number;
      returnedCount: number;
      items: Array<{ finishedPrice: number; quantity: number }>;
      numericTotals: { quantity: number; finishedPrice: number };
    };
    expect(bounded.truncated).toBe(true);
    expect(bounded.totalCount).toBe(25);
    expect(bounded.returnedCount).toBe(bounded.items.length);
    expect(bounded.items[0]!.finishedPrice).toBe(10.25);
    expect(bounded.numericTotals.quantity).toBe(75);
    expect(bounded.numericTotals.finishedPrice).toBeCloseTo(10.25 * 25, 8);
    expect(serializeToolResult(bounded).length).toBeLessThanOrEqual(900);
  });
});
