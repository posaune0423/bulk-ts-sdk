import { assert } from "@std/assert";
import type { BulkClient } from "../../src/client.ts";
import type { OrderResponse } from "../../src/types/trade.ts";

export function restingOidFromOrderResponse(order: OrderResponse): string | undefined {
  const first = order.response.data.statuses[0];
  if (!first || !("resting" in first) || !first.resting) return undefined;
  return first.resting.oid;
}

export async function restingBuyPrice(client: BulkClient, symbol: string): Promise<number> {
  const [ticker, markets] = await Promise.all([
    client.market.ticker(symbol),
    client.market.exchangeInfo(),
  ]);
  assert(typeof ticker.lastPrice === "number", "ticker.lastPrice should be available");

  const market = markets.find((entry) => entry.symbol === symbol);
  const tickSize = market?.tickSize ?? 0.5;
  const decimals = decimalPlaces(tickSize);
  const rawPrice = ticker.lastPrice * 0.9;
  const price = Number((Math.floor(rawPrice / tickSize) * tickSize).toFixed(decimals));
  assert(price > 0, "computed resting price should be positive");
  return price;
}

function decimalPlaces(value: number): number {
  const [, decimals = ""] = value.toString().split(".");
  return decimals.length;
}
