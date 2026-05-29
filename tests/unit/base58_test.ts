import { assertEquals } from "@std/assert";
import { encodeBase58 } from "../../src/utils/base58.ts";

Deno.test("encodeBase58 encodes empty and leading-zero byte arrays", () => {
  assertEquals(encodeBase58(new Uint8Array()), "");
  assertEquals(encodeBase58(new Uint8Array([0])), "1");
  assertEquals(encodeBase58(new Uint8Array([0, 0, 1])), "112");
});

Deno.test("encodeBase58 encodes known Bitcoin alphabet vectors", () => {
  assertEquals(encodeBase58(new TextEncoder().encode("hello world")), "StV1DL6CwTryKyV");
  assertEquals(encodeBase58(new Uint8Array([255, 255, 255, 255])), "7YXq9G");
});
