import { assertEquals, assertThrows } from "@std/assert";
import { toKeychainCancelAll, toKeychainLimitOrder, toKeychainMarketOrder } from "../../src/builders/orders.ts";
import { KeychainSigner } from "../../src/signing/keychain_signer.ts";
import { normalizeSignedTransaction } from "../../src/signing/normalize_signed_transaction.ts";
import type { KeychainOrderInput, SignedTransaction } from "../../src/types/trade.ts";

const DUMMY_PRIVATE_KEY = "J1vPZ1J1vPZ1J1vPZ1J1vPZ1J1vPZ1J1vPZ1J1vPZ1J1";
const TARGET_ACCOUNT_PUBLIC_KEY = "FutbP5VsfSpkEmPi5CYTNxogQbTq6FmCt47PbW6aygRx";

type NativeSignerFixture = {
  pubkey: string;
  sign(input: KeychainOrderInput): SignedTransaction;
  signGroup(inputs: KeychainOrderInput[]): SignedTransaction;
  signAll(inputs: KeychainOrderInput[]): SignedTransaction[];
  signOrder(actions: KeychainOrderInput[], nonce: number): SignedTransaction;
};

function newSignerForNativeFixture(nativeSigner: NativeSignerFixture): KeychainSigner {
  const TestKeychainSigner = KeychainSigner as unknown as new (
    nativeSigner: NativeSignerFixture,
  ) => KeychainSigner;
  return new TestKeychainSigner(nativeSigner);
}

Deno.test("KeychainSigner - signs grouped actions with one nonce", () => {
  const signer = KeychainSigner.fromPrivateKey(DUMMY_PRIVATE_KEY);
  const order = toKeychainLimitOrder({
    symbol: "BTC-USD",
    side: "buy",
    price: 100000,
    size: 0.1,
  });
  const cancelAll = toKeychainCancelAll({ symbols: ["BTC-USD"] });

  const signed = signer.signGroup([order, cancelAll]);

  assertEquals(Array.isArray(signed.actions), true);
  assertEquals(signed.actions.length, 2);
  assertEquals(typeof signed.signature, "string");
  assertEquals(signed.account, signer.accountPublicKey);
  assertEquals(signed.signer, signer.accountPublicKey);
});

Deno.test("KeychainSigner - signs each action separately", () => {
  const signer = KeychainSigner.fromPrivateKey(DUMMY_PRIVATE_KEY);
  const first = toKeychainLimitOrder({
    symbol: "BTC-USD",
    side: "buy",
    price: 100000,
    size: 0.1,
  });
  const second = toKeychainLimitOrder({
    symbol: "ETH-USD",
    side: "sell",
    price: 5000,
    size: 1,
  });

  const signed = signer.signAll([first, second]);

  assertEquals(signed.length, 2);
  assertEquals(signed.every((tx) => Array.isArray(tx.actions)), true);
  assertEquals(signed.map((tx) => tx.actions.length), [1, 1]);
});

Deno.test("KeychainSigner - signs market order as API market action", () => {
  const signer = KeychainSigner.fromPrivateKey(DUMMY_PRIVATE_KEY);
  const order = toKeychainMarketOrder({
    symbol: "BTC-USD",
    side: "sell",
    size: 0.1,
    reduceOnly: true,
  });

  const signed = signer.sign(order);

  assertEquals(signed.actions, [
    {
      m: {
        c: "BTC-USD",
        b: false,
        sz: 0.1,
        r: true,
        i: false,
      },
    },
  ]);
});

Deno.test("KeychainSigner - signs target account orders with agent wallet signer", () => {
  const signer = KeychainSigner.fromPrivateKey(DUMMY_PRIVATE_KEY, TARGET_ACCOUNT_PUBLIC_KEY);
  const order = toKeychainLimitOrder({
    symbol: "BTC-USD",
    side: "buy",
    price: 100000,
    size: 0.1,
  });

  const signed = signer.sign(order);

  assertEquals(signed.account, TARGET_ACCOUNT_PUBLIC_KEY);
  assertEquals(signed.signer, "JBUKNNfH8HsWadjZhagVbFcxn3XBiHnf2VmHjRXnqwK4");
  assertEquals(signed.actions, [
    {
      l: {
        c: "BTC-USD",
        b: true,
        px: 100000,
        sz: 0.1,
        tif: "GTC",
        r: false,
        i: false,
      },
    },
  ]);
  assertEquals(typeof signed.signature, "string");
});

Deno.test("KeychainSigner - signs target account grouped actions with one nonce", () => {
  const signer = KeychainSigner.fromPrivateKey(DUMMY_PRIVATE_KEY, TARGET_ACCOUNT_PUBLIC_KEY);
  const order = toKeychainLimitOrder({
    symbol: "BTC-USD",
    side: "buy",
    price: 100000,
    size: 0.1,
  });
  const cancelAll = toKeychainCancelAll({ symbols: ["BTC-USD"] });

  const signed = signer.signGroup([order, cancelAll]);

  assertEquals(signed.account, TARGET_ACCOUNT_PUBLIC_KEY);
  assertEquals(signed.signer, "JBUKNNfH8HsWadjZhagVbFcxn3XBiHnf2VmHjRXnqwK4");
  assertEquals(signed.actions.length, 2);
  assertEquals(signed.actions[1], { cxa: { c: ["BTC-USD"] } });
});

Deno.test("KeychainSigner - signs target account actions separately with distinct nonces", () => {
  const signer = KeychainSigner.fromPrivateKey(DUMMY_PRIVATE_KEY, TARGET_ACCOUNT_PUBLIC_KEY);
  const first = toKeychainLimitOrder({
    symbol: "BTC-USD",
    side: "buy",
    price: 100000,
    size: 0.1,
  });
  const second = toKeychainLimitOrder({
    symbol: "ETH-USD",
    side: "sell",
    price: 5000,
    size: 1,
  });

  const signed = signer.signAll([first, second]);

  assertEquals(signed.length, 2);
  assertEquals(signed.every((tx) => tx.account === TARGET_ACCOUNT_PUBLIC_KEY), true);
  assertEquals(signed.every((tx) => tx.signer === "JBUKNNfH8HsWadjZhagVbFcxn3XBiHnf2VmHjRXnqwK4"), true);
  assertEquals(signed[1].nonce > signed[0].nonce, true);
});

Deno.test("KeychainSigner - native keychain rejects legacy market order shape without price", () => {
  const signer = KeychainSigner.fromPrivateKey(DUMMY_PRIVATE_KEY);
  const legacyMarketOrder = {
    type: "order",
    symbol: "BTC-USD",
    isBuy: false,
    size: 0.1,
    reduceOnly: true,
    iso: false,
    orderType: {
      type: "market",
    },
  } as unknown as KeychainOrderInput;

  assertThrows(
    () => signer.sign(legacyMarketOrder),
    Error,
    "order.price is required",
  );
});

Deno.test("KeychainSigner - rejects agent wallet signing when native binding lacks support", () => {
  const signer = newSignerForNativeFixture({
    pubkey: "account",
    sign: () => {
      throw new Error("unused");
    },
    signGroup: () => {
      throw new Error("unused");
    },
    signAll: () => {
      throw new Error("unused");
    },
    signOrder: () => {
      throw new Error("unused");
    },
  });

  assertThrows(
    () => signer.sign({ type: "agentWalletCreation", agent: "agent-public-key", remove: false }),
    Error,
    "agent wallet signing",
  );
});

Deno.test("KeychainSigner - rejects agent wallet management from target-account signer", () => {
  const signer = KeychainSigner.fromPrivateKey(DUMMY_PRIVATE_KEY, TARGET_ACCOUNT_PUBLIC_KEY);

  assertThrows(
    () => signer.sign({ type: "agentWalletCreation", agent: "agent-public-key", remove: false }),
    Error,
    "main-wallet signing key",
  );
});

Deno.test("normalizeSignedTransaction - falls back to an empty action list for invalid encoded actions", () => {
  const normalized = normalizeSignedTransaction({
    actions: "not-json",
    nonce: 1,
    account: "account",
    signer: "signer",
    signature: "signature",
  });

  assertEquals(normalized.actions, []);
});
