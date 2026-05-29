import { assert, assertEquals } from "@std/assert";
import { BulkClient } from "../../src/client.ts";
import { KeychainSigner } from "../../src/signing/keychain_signer.ts";
import type { OrderResponse } from "../../src/types/trade.ts";
import { getEnv } from "../helpers/env.ts";

const env = getEnv();

type AccountWithAgentWallets = {
  authorizedAgentWallets?: string[];
};

async function getAgentWallets(client: BulkClient, accountPublicKey: string): Promise<string[]> {
  const account = await client.account.fullAccount(accountPublicKey);
  return (account as AccountWithAgentWallets).authorizedAgentWallets ?? [];
}

function restingOidFromOrderResponse(order: OrderResponse): string | undefined {
  const first = order.response.data.statuses[0];
  if (!first || !("resting" in first) || !first.resting) return undefined;
  return first.resting.oid;
}

async function waitForAgentPresence(
  client: BulkClient,
  accountPublicKey: string,
  agentPublicKey: string,
  expectedPresent: boolean,
  deadline = Date.now() + 30_000,
  lastAgents: string[] = [],
): Promise<string[]> {
  if (Date.now() >= deadline) {
    return lastAgents;
  }

  const agents = await getAgentWallets(client, accountPublicKey);
  if (agents.includes(agentPublicKey) === expectedPresent) {
    return agents;
  }

  await new Promise((resolve) => setTimeout(resolve, 1000));
  return waitForAgentPresence(client, accountPublicKey, agentPublicKey, expectedPresent, deadline, agents);
}

async function waitForOpenOrderPresence(
  client: BulkClient,
  accountPublicKey: string,
  orderId: string,
  expectedPresent: boolean,
  deadline = Date.now() + 15_000,
): Promise<boolean> {
  if (Date.now() >= deadline) {
    return false;
  }

  const openOrders = await client.account.openOrders(accountPublicKey);
  const found = openOrders.some((order) => order.orderId === orderId);
  if (found === expectedPresent) {
    return true;
  }

  await new Promise((resolve) => setTimeout(resolve, 1000));
  return waitForOpenOrderPresence(client, accountPublicKey, orderId, expectedPresent, deadline);
}

/**
 * E2E test for Agent Wallet registration.
 *
 * Flow:
 * 1. Register a new Agent Wallet using the Main Wallet.
 * 2. Place and cancel an order for the main account using the Agent Wallet.
 * 3. Remove the Agent Wallet in cleanup only when this test registered it.
 */
Deno.test({
  name: "E2E: Agent Wallet Registration",
  async fn(): Promise<void> {
    if (env.AGENT_WALLET_PRIVATE_KEY === undefined || env.MAIN_WALLET_PUBLIC_KEY === undefined) {
      console.info(
        "Skipping agent wallet E2E: AGENT_WALLET_PRIVATE_KEY and MAIN_WALLET_PUBLIC_KEY are required.",
      );
      return;
    }

    // 1. Setup Clients
    const mainClient = new BulkClient({
      httpUrl: env.BULK_HTTP_URL,
      wsUrl: env.BULK_WS_URL,
      privateKey: env.MAIN_WALLET_PRIVATE_KEY,
    });
    const mainAccountPublicKey = env.MAIN_WALLET_PUBLIC_KEY;
    assertEquals(mainClient.accountPublicKey, mainAccountPublicKey);

    const agentSigner = KeychainSigner.fromPrivateKey(env.AGENT_WALLET_PRIVATE_KEY);
    const agentPubkey = agentSigner.accountPublicKey;

    console.log("Main account public key:", mainAccountPublicKey);
    console.log("Agent wallet public key:", agentPubkey);

    const existingAgents = await getAgentWallets(mainClient, mainAccountPublicKey);
    const wasAlreadyRegistered = existingAgents.includes(agentPubkey);
    if (!wasAlreadyRegistered) {
      // 2. Register Agent Wallet
      console.log("Registering Agent Wallet...");
      const regRes = await mainClient.trade.manageAgentWallet({
        agent: agentPubkey,
        remove: false,
      });
      assertEquals(regRes.status, "ok");
      console.log("Agent registered.");
    }

    let orderId: string | undefined;
    const agentClient = new BulkClient({
      httpUrl: env.BULK_HTTP_URL,
      wsUrl: env.BULK_WS_URL,
      privateKey: env.AGENT_WALLET_PRIVATE_KEY,
      accountPublicKey: mainAccountPublicKey,
    });

    let orderCleanupError: unknown;
    try {
      const registeredAgents = await waitForAgentPresence(mainClient, mainAccountPublicKey, agentPubkey, true);
      assert(
        registeredAgents.includes(agentPubkey),
        "Agent should be visible in account state after registration",
      );

      // 4. Verify Agent Wallet can place and cancel an order for the Main Wallet account.
      console.log("Placing target-account order with Agent Wallet...");
      const order = await agentClient.trade.placeLimitOrder({
        symbol: "BTC-USD",
        side: "buy",
        price: 50000.5,
        size: 0.001,
        tif: "ALO",
      });
      assertEquals(order.status, "ok");
      orderId = restingOidFromOrderResponse(order);
      assert(orderId !== undefined, "Agent-wallet order should rest on the book");

      const orderAppeared = await waitForOpenOrderPresence(agentClient, mainAccountPublicKey, orderId, true);
      assert(orderAppeared, "Agent-wallet order should be visible in main account open orders");

      console.log("Cancelling target-account order with Agent Wallet...");
      const cancel = await agentClient.trade.cancelOrder({
        symbol: "BTC-USD",
        orderId,
      });
      assertEquals(cancel.status, "ok");
      const cancelledOrderId = orderId;
      orderId = undefined;

      const orderRemoved = await waitForOpenOrderPresence(agentClient, mainAccountPublicKey, cancelledOrderId, false);
      assert(orderRemoved, "Agent-wallet order should be removed from main account open orders");
    } finally {
      if (orderId !== undefined) {
        try {
          await agentClient.trade.cancelOrder({ symbol: "BTC-USD", orderId });
        } catch (error) {
          orderCleanupError = error;
        }
      }

      if (!wasAlreadyRegistered) {
        // 5. Remove Agent Wallet
        console.log("Removing Agent Wallet...");
        const remRes = await mainClient.trade.manageAgentWallet({
          agent: agentPubkey,
          remove: true,
        });
        assertEquals(remRes.status, "ok");
        console.log("Agent removal submitted. Waiting for account state propagation...");

        const agents = await waitForAgentPresence(mainClient, mainAccountPublicKey, agentPubkey, false);
        console.log("Registered Agents after removal:", agents);
        assert(!agents.includes(agentPubkey), "Agent should be removed from account state");
      }
    }

    if (orderCleanupError !== undefined) {
      throw orderCleanupError;
    }
  },
});
