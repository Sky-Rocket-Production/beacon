import test from "node:test";
import assert from "node:assert/strict";

import { parseWalletAdd, parseWalletRemove } from "../src/wallet.ts";

test("wallet parsing mirrors vault address rules and normalizes the chain", () => {
  const evm = parseWalletAdd(" EVM 0x" + "a".repeat(40) + " ");
  assert.ok("change" in evm);
  assert.deepEqual(evm.change, { action: "add", chain: "evm", address: "0x" + "a".repeat(40) });
  const solana = parseWalletAdd("solana 4PfMoFrBo7QcAC678s5Vk8BYqjzub1HkyStuvbkuPvAS");
  assert.ok("change" in solana);
  const stellar = parseWalletAdd("stellar G" + "A".repeat(55));
  assert.ok("change" in stellar);
  const ton = parseWalletAdd("ton EQ" + "a".repeat(46));
  assert.ok("change" in ton);
  const generic = parseWalletAdd("cosmos cosmos1" + "a".repeat(30));
  assert.ok("change" in generic);

  const remove = parseWalletRemove(" Solana ");
  assert.ok("change" in remove);
  assert.deepEqual(remove.change, { action: "remove", chain: "solana" });
});

test("wallet parsing rejects wrong shapes, secret-like text and extra words", () => {
  assert.ok("error" in parseWalletAdd("evm"));
  assert.ok("error" in parseWalletAdd("evm " + "0x" + "a".repeat(40) + " extra"));
  assert.ok("error" in parseWalletAdd("evm 0x1234"));
  assert.ok("error" in parseWalletAdd("solana 0x" + "a".repeat(40)));
  assert.ok("error" in parseWalletAdd("Bad Chain 0x" + "a".repeat(40)));
  assert.ok("error" in parseWalletAdd("cosmos my_private_key_1234567890"));
  const secret = parseWalletAdd("cosmos private key material 1234567890");
  assert.ok("error" in secret);
  assert.ok("error" in parseWalletRemove("solana extra"));
  assert.ok("error" in parseWalletRemove(""));
  assert.ok("error" in parseWalletRemove("bad chain"));
});
