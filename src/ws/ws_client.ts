import { BulkTimeoutError, BulkWsError } from "../errors.ts";
import { safeJsonParse } from "../utils/json.ts";
import { WsRouter } from "./router.ts";
import { topicOf } from "./subscriptions.ts";
import type {
  SubscriptionHandle,
  WsClientOutbound,
  WsHandler,
  WsMessageForSubscription,
  WsPostOptions,
  WsSubscription,
} from "../types/ws.ts";
import type { OrderResponse, SignedTransaction } from "../types/trade.ts";

type WsClientConfig = {
  url: string;
  timeoutMs: number;
};

export class WsClient {
  private ws: WebSocket | null = null;
  private connectPromise: Promise<void> | null = null;
  private readonly router = new WsRouter();
  private readonly topicRefCounts = new Map<string, number>();
  private nextRequestId = 1;
  private postQueue: Promise<void> = Promise.resolve();
  private readonly pendingPosts = new Map<
    number,
    {
      resolve: (response: OrderResponse) => void;
      reject: (error: unknown) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(private readonly config: WsClientConfig) {}

  connect(): Promise<void> {
    if (this.ws?.readyState === WebSocket.OPEN) {
      return Promise.resolve();
    }

    if (this.ws?.readyState === WebSocket.CONNECTING && this.connectPromise) {
      return this.connectPromise;
    }

    const promise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (callback: () => void) => {
        if (settled) return;
        settled = true;
        if (this.connectPromise === promise) {
          this.connectPromise = null;
        }
        callback();
      };

      try {
        const socket = new WebSocket(this.config.url);
        this.ws = socket;
        socket.onopen = () => {
          if (this.ws !== socket) return;
          settle(resolve);
        };
        socket.onerror = (event) => {
          if (this.ws !== socket) return;
          const message = (event as ErrorEvent).message || "Unknown error";
          settle(() => reject(new BulkWsError(`WebSocket error: ${message}`)));
        };
        socket.onmessage = (event) => {
          if (this.ws === socket) this.handleMessage(event.data);
        };
        socket.onclose = () => {
          if (this.ws !== socket) return;
          settle(() => reject(new BulkWsError("WebSocket closed before open")));
          this.handleClose(socket);
        };
      } catch (error) {
        if (!settled) {
          settled = true;
          this.connectPromise = null;
          reject(error);
        }
      }
    });

    this.connectPromise = promise;
    return promise;
  }

  close(): Promise<void> {
    const ws = this.ws;
    if (!ws) return Promise.resolve();

    if (ws.readyState === WebSocket.CLOSED) {
      this.handleClose(ws);
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      const resolveClosed = () => {
        ws.removeEventListener("close", resolveClosed);
        ws.removeEventListener("error", resolveClosed);
        this.handleClose(ws);
        resolve();
      };
      ws.addEventListener("close", resolveClosed, { once: true });
      ws.addEventListener("error", resolveClosed, { once: true });
      if (ws.readyState === WebSocket.CLOSING) return;
      ws.close();
    });
  }

  async subscribe<S extends WsSubscription>(
    subscription: S,
    handler: WsHandler<WsMessageForSubscription<S>>,
  ): Promise<SubscriptionHandle>;
  async subscribe<T>(
    subscription: WsSubscription,
    handler: WsHandler<T>,
  ): Promise<SubscriptionHandle>;
  async subscribe(
    subscription: WsSubscription,
    handler: WsHandler<never>,
  ): Promise<SubscriptionHandle> {
    await this.ensureConnected();

    const topics = topicOf(subscription);
    let shouldSendSubscribe = false;
    for (const topic of topics) {
      this.router.add(topic, handler);
      const count = this.topicRefCounts.get(topic) ?? 0;
      this.topicRefCounts.set(topic, count + 1);
      shouldSendSubscribe ||= count === 0;
    }

    if (shouldSendSubscribe) {
      this.send({
        method: "subscribe",
        subscription: [subscription],
      });
    }

    let unsubscribed = false;

    return {
      topics,
      unsubscribe: () => {
        if (unsubscribed) return Promise.resolve();
        unsubscribed = true;
        for (const topic of topics) {
          this.router.remove(topic, handler);
          if (this.releaseTopic(topic)) {
            this.send({
              method: "unsubscribe",
              topic,
            });
          }
        }
        return Promise.resolve();
      },
    };
  }

  async post(
    tx: SignedTransaction,
    options: WsPostOptions = {},
  ): Promise<OrderResponse> {
    const queued = this.postQueue.then(
      () => this.postNow(tx, options),
      () => this.postNow(tx, options),
    );
    this.postQueue = queued.then(
      () => undefined,
      () => undefined,
    );
    return await queued;
  }

  private async postNow(
    tx: SignedTransaction,
    options: WsPostOptions = {},
  ): Promise<OrderResponse> {
    await this.ensureConnected();
    const id = this.nextRequestId++;
    const timeoutMs = options.timeoutMs ?? this.config.timeoutMs;

    const promise = new Promise<OrderResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingPosts.delete(id);
        reject(new BulkTimeoutError(`WS post timed out: ${id}`));
      }, timeoutMs);
      this.pendingPosts.set(id, { resolve, reject, timer });
    });

    try {
      this.send({
        method: "post",
        request: {
          type: "action",
          payload: this.toWsTransaction(tx),
        },
        id,
      });
    } catch (error) {
      const pending = this.pendingPosts.get(id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingPosts.delete(id);
        pending.reject(error);
      }
    }

    return await promise;
  }

  private async ensureConnected(): Promise<void> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      await this.connect();
    }
  }

  private send(message: WsClientOutbound): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new BulkWsError("WebSocket is not open");
    }
    this.ws.send(JSON.stringify(message));
  }

  private handleMessage(data: string): void {
    const message = safeJsonParse(data);
    if (!this.isRecord(message)) return;

    // Handle post response
    if (message.type === "post" && typeof message.id === "number") {
      const pending = this.pendingPosts.get(message.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingPosts.delete(message.id);
        const payload = this.extractPostPayload(message);
        if (payload !== undefined) {
          pending.resolve(payload);
        } else {
          pending.reject(new BulkWsError(`Invalid post response: ${data}`));
        }
      }
      return;
    }

    if (message.type === "error") {
      this.rejectPendingPostsFromError(message, data);
      return;
    }

    // Handle subscription messages
    const topic = message.topic;
    if (typeof topic === "string") {
      this.router.dispatch(topic, message);
      return;
    }

    // Handle subscription responses
    const method = message.method;
    if (method === "subscribe" || method === "unsubscribe") {
      // Could log or resolve subscription promise here if we had one
      return;
    }
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
  }

  private extractPostPayload(message: Record<string, unknown>): OrderResponse | undefined {
    const dataField = message.data;
    if (!this.isRecord(dataField)) return undefined;
    const payload = dataField.payload;
    if (payload === undefined || !this.isRecord(payload)) return undefined;
    return payload as OrderResponse;
  }

  private rejectPendingPostsFromError(message: Record<string, unknown>, rawData: string): void {
    if (this.pendingPosts.size === 0) return;

    const error = this.isRecord(message.error) ? message.error : undefined;
    const messageText = typeof error?.message === "string"
      ? error.message
      : typeof message.error === "string"
      ? message.error
      : rawData;
    const code = typeof error?.code === "number" || typeof error?.code === "string" ? ` ${error.code}` : "";
    const wsError = new BulkWsError(`WebSocket error${code}: ${messageText}`);

    if (typeof message.id === "number") {
      const pending = this.pendingPosts.get(message.id);
      if (pending) {
        this.rejectPendingPost(message.id, pending, wsError);
      }
      return;
    }

    for (const [id, pending] of this.pendingPosts) {
      this.rejectPendingPost(id, pending, wsError);
    }
  }

  private rejectPendingPost(
    id: number,
    pending: { reject: (error: unknown) => void; timer: ReturnType<typeof setTimeout> },
    error: BulkWsError,
  ): void {
    clearTimeout(pending.timer);
    this.pendingPosts.delete(id);
    pending.reject(error);
  }

  private toWsTransaction(tx: SignedTransaction): SignedTransaction {
    return {
      ...tx,
      actions: tx.actions.map((action) => this.toWsAction(action)),
    };
  }

  private toWsAction(action: unknown): unknown {
    if (!this.isRecord(action)) return action;

    if (this.isRecord(action.l)) {
      return { ...action, l: this.stringifyDecimalFields(action.l, ["px", "sz"]) };
    }
    if (this.isRecord(action.m)) {
      return { ...action, m: this.stringifyDecimalFields(action.m, ["sz"]) };
    }
    if (this.isRecord(action.mod)) {
      return { ...action, mod: this.stringifyDecimalFields(action.mod, ["amount", "sz"]) };
    }
    if (this.isRecord(action.st)) {
      return { ...action, st: this.stringifyDecimalFields(action.st, ["sz", "tr", "lim"]) };
    }
    if (this.isRecord(action.tp)) {
      return { ...action, tp: this.stringifyDecimalFields(action.tp, ["sz", "tr", "lim"]) };
    }
    if (this.isRecord(action.rng)) {
      return { ...action, rng: this.stringifyDecimalFields(action.rng, ["sz", "pmin", "pmax", "lmin", "lmax"]) };
    }
    if (this.isRecord(action.trig)) {
      const trigger = this.stringifyDecimalFields(action.trig, ["tr"]);
      if (Array.isArray(trigger.actions)) {
        trigger.actions = trigger.actions.map((nestedAction) => this.toWsAction(nestedAction));
      }
      return { ...action, trig: trigger };
    }
    if (this.isRecord(action.trl)) {
      return { ...action, trl: this.stringifyDecimalFields(action.trl, ["sz", "lim"]) };
    }
    if (this.isRecord(action.of)) {
      const onFill = { ...action.of };
      if (Array.isArray(onFill.actions)) {
        onFill.actions = onFill.actions.map((nestedAction) => this.toWsAction(nestedAction));
      }
      return { ...action, of: onFill };
    }

    return action;
  }

  private stringifyDecimalFields(payload: Record<string, unknown>, fields: string[]): Record<string, unknown> {
    const next = { ...payload };
    for (const field of fields) {
      if (typeof next[field] === "number") {
        next[field] = String(next[field]);
      }
    }
    return next;
  }

  private releaseTopic(topic: string): boolean {
    const count = this.topicRefCounts.get(topic);
    if (count === undefined) return false;
    if (count > 1) {
      this.topicRefCounts.set(topic, count - 1);
      return false;
    }
    this.topicRefCounts.delete(topic);
    return true;
  }

  private handleClose(socket = this.ws): void {
    if (socket !== this.ws) return;
    this.connectPromise = null;
    // Reject all pending posts
    for (const [_id, pending] of this.pendingPosts) {
      clearTimeout(pending.timer);
      pending.reject(new BulkWsError("WebSocket closed while post was pending"));
    }
    this.pendingPosts.clear();
    this.topicRefCounts.clear();
    this.router.clear();
    this.ws = null;
  }
}
