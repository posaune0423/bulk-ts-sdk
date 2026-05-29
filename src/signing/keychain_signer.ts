import { encodeBase58 } from "@std/encoding/base58";
import { Buffer } from "node:buffer";
import { createPrivateKey, sign as signMessage } from "node:crypto";
import {
  finalizePreparedTransaction,
  NativeKeypair,
  NativeSigner,
  prepareOrder,
  prepareOrderGroup,
} from "bulk-keychain";
import { normalizeSignedTransaction } from "./normalize_signed_transaction.ts";
import type {
  KeychainOrderInput,
  KeychainSignedTransaction,
  KeychainSignInput,
  SignedTransaction,
} from "../types/trade.ts";

// RFC 8410 PKCS#8 header for a 32-byte Ed25519 seed. bulk-keychain can prepare
// target-account messages, but its TS NativeSigner cannot sign those prepared
// messages yet, so this adapts the keychain seed to Node's Ed25519 signer.
const ED25519_PKCS8_PREFIX = new Uint8Array([
  0x30,
  0x2e,
  0x02,
  0x01,
  0x00,
  0x30,
  0x05,
  0x06,
  0x03,
  0x2b,
  0x65,
  0x70,
  0x04,
  0x22,
  0x04,
  0x20,
]);

interface INativeSigner {
  pubkey: string;
  sign(input: KeychainOrderInput): SignedTransaction | KeychainSignedTransaction;
  signGroup(inputs: KeychainOrderInput[]): SignedTransaction | KeychainSignedTransaction;
  signAll(inputs: KeychainOrderInput[]): (SignedTransaction | KeychainSignedTransaction)[];
  signOrder(
    actions: KeychainOrderInput[],
    nonce: number,
  ): SignedTransaction | KeychainSignedTransaction;
}

type NativeSignerWithAgentWallet = INativeSigner & {
  signAgentWallet(agent: string, remove: boolean): SignedTransaction | KeychainSignedTransaction;
};

function supportsAgentWalletSigning(signer: INativeSigner): signer is NativeSignerWithAgentWallet {
  return "signAgentWallet" in signer && typeof signer.signAgentWallet === "function";
}

export class KeychainSigner {
  private lastNonce = 0;

  private constructor(
    private readonly nativeSigner: INativeSigner,
    private readonly targetAccountPublicKey?: string,
    private readonly keypair?: NativeKeypair,
  ) {}

  static fromPrivateKey(privateKey: string, targetAccountPublicKey?: string): KeychainSigner {
    const keypair = NativeKeypair.fromBase58(privateKey);
    const nativeSigner = new NativeSigner(keypair);
    return new KeychainSigner(nativeSigner, targetAccountPublicKey, keypair);
  }

  get accountPublicKey(): string {
    return this.targetAccountPublicKey ?? this.nativeSigner.pubkey;
  }

  sign(input: KeychainSignInput): SignedTransaction {
    if (input.type === "agentWalletCreation") {
      if (this.shouldSignForTargetAccount()) {
        throw new Error(
          "manageAgentWallet must be signed by the main-wallet signing key, not an agent-wallet target-account signer.",
        );
      }
      if (!supportsAgentWalletSigning(this.nativeSigner)) {
        throw new Error("Native bulk-keychain signer does not support agent wallet signing.");
      }
      const signed = this.nativeSigner.signAgentWallet(input.agent, input.remove);
      return normalizeSignedTransaction(signed);
    }

    return this.signActions([input]);
  }

  signGroup(inputs: KeychainOrderInput[]): SignedTransaction {
    return this.signActions(inputs);
  }

  signAll(inputs: KeychainOrderInput[]): SignedTransaction[] {
    if (this.shouldSignForTargetAccount()) {
      return inputs.map((input) => this.signPreparedOrder(input, this.nextNonce()));
    }

    return this.nativeSigner.signAll(inputs).map(normalizeSignedTransaction);
  }

  private signActions(actions: KeychainOrderInput[]): SignedTransaction {
    if (this.shouldSignForTargetAccount()) {
      const firstAction = actions[0];
      if (!firstAction) {
        throw new Error("At least one signing action is required.");
      }

      const nonce = this.nextNonce();
      const prepared = actions.length === 1
        ? prepareOrder(firstAction, {
          account: this.accountPublicKey,
          signer: this.nativeSigner.pubkey,
          nonce,
        })
        : prepareOrderGroup(actions, {
          account: this.accountPublicKey,
          signer: this.nativeSigner.pubkey,
          nonce,
        });
      return this.finalizePrepared(prepared);
    }

    const signed = this.nativeSigner.signOrder(
      actions,
      this.nextNonce(),
    );
    return normalizeSignedTransaction(signed);
  }

  private nextNonce(): number {
    const nonce = Date.now() * 1000;
    this.lastNonce = nonce <= this.lastNonce ? this.lastNonce + 1 : nonce;
    return this.lastNonce;
  }

  private shouldSignForTargetAccount(): boolean {
    return this.targetAccountPublicKey !== undefined && this.targetAccountPublicKey !== this.nativeSigner.pubkey;
  }

  private signPreparedOrder(input: KeychainOrderInput, nonce: number): SignedTransaction {
    const prepared = prepareOrder(input, {
      account: this.accountPublicKey,
      signer: this.nativeSigner.pubkey,
      nonce,
    });
    return this.finalizePrepared(prepared);
  }

  private finalizePrepared(prepared: ReturnType<typeof prepareOrder>): SignedTransaction {
    if (!this.keypair) {
      throw new Error(
        "Signing for a separate accountPublicKey requires a private key-backed signer.",
      );
    }

    const pkcs8 = new Uint8Array(ED25519_PKCS8_PREFIX.length + this.keypair.secretKey().byteLength);
    pkcs8.set(ED25519_PKCS8_PREFIX);
    pkcs8.set(this.keypair.secretKey(), ED25519_PKCS8_PREFIX.length);
    const privateKey = createPrivateKey({ key: Buffer.from(pkcs8), format: "der", type: "pkcs8" });
    const signature = encodeBase58(signMessage(null, prepared.messageBytes, privateKey));
    return normalizeSignedTransaction(finalizePreparedTransaction(prepared, signature));
  }
}
