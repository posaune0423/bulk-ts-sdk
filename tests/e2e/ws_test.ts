import { assert } from "@std/assert";
import { BulkClient } from "../../src/client.ts";
import { getEnv } from "../helpers/env.ts";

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

    // 3. WS Post (cancelAll)
    const response = await client.trade.cancelAll(
      { symbols: ["BTC-USD"] },
      { via: "ws", throwOnReject: false },
    );
    assert(response.status === "ok");
  } finally {
    await client.ws.close();
  }
});
