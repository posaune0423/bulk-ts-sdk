import { assert } from "@std/assert";
import { BulkClient } from "../../src/client.ts";
import { getEnv } from "../helpers/env.ts";
import { restingBuyPrice, restingOidFromOrderResponse } from "./helpers.ts";

const env = getEnv();
const client = new BulkClient({
  httpUrl: env.BULK_HTTP_URL,
  wsUrl: env.BULK_WS_URL,
  privateKey: env.MAIN_WALLET_PRIVATE_KEY,
});

type TickerWsMessage = { topic: string; data: { ticker?: { lastPrice?: number }; lastPrice?: number } };
type CandleWsMessage = { topic: string };

async function withTimeout<T>(promise: Promise<T>, message: string, timeoutMs = 10000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

Deno.test("E2E: WebSocket - Connection & Subscriptions", async () => {
  await client.ws.connect();
  let orderId: string | undefined;

  try {
    // 1. Ticker Subscription
    const tickerPromise = new Promise<TickerWsMessage>((resolve) => {
      client.ws.subscribe({ type: "ticker", symbol: "BTC-USD" }, (msg: unknown) => {
        if ((msg as TickerWsMessage).topic === "ticker.BTC-USD") resolve(msg as TickerWsMessage);
      });
    });

    const tickerMsg = await withTimeout(tickerPromise, "Ticker timeout");
    assert(tickerMsg !== undefined);
    assert(typeof (tickerMsg.data.ticker?.lastPrice ?? tickerMsg.data.lastPrice) === "number");

    // 2. Candle Subscription
    const candlePromise = new Promise<CandleWsMessage>((resolve) => {
      client.ws.subscribe({ type: "candle", symbol: "BTC-USD", interval: "1m" }, (msg: unknown) => {
        if ((msg as CandleWsMessage).topic === "candle.BTC-USD.1m") resolve(msg as CandleWsMessage);
      });
    });

    const candleMsg = await withTimeout(candlePromise, "Candle timeout");
    assert(candleMsg !== undefined);

    // 3. WS Post (place and cancel one order)
    const price = await restingBuyPrice(client, "BTC-USD");
    const order = await client.trade.placeLimitOrder(
      { symbol: "BTC-USD", side: "buy", price, size: 0.001, tif: "ALO" },
      { via: "ws" },
    );
    orderId = restingOidFromOrderResponse(order);
    assert(orderId !== undefined, "WS order should rest on the book");

    const cancel = await client.trade.cancelOrder(
      { symbol: "BTC-USD", orderId },
      { via: "ws", throwOnReject: false },
    );
    assert(cancel.status === "ok");
    orderId = undefined;
  } finally {
    if (orderId !== undefined) {
      await client.trade.cancelOrder(
        { symbol: "BTC-USD", orderId },
        { via: "ws", throwOnReject: false },
      );
    }
    await client.ws.close();
  }
});
