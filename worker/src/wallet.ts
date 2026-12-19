/// <reference types="@cloudflare/workers-types" />

import type { Env } from "./env.ts";
import { client } from "./github.ts";
import { githubCreds } from "./roles.ts";

export const VAULT_REPO = "Sky-Rocket-Production/vault";
export const WALLET_WORKFLOW = "wallets.yml";
export const WALLET_PENDING_TTL_MS = 10 * 60_000;

export type WalletAction = "add" | "remove";

export interface WalletChange {
  action: WalletAction;
  chain: string;
  address?: string;
}

const CHAIN_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
// These mirror vault/scripts/vault.py so a typo fails in chat before a workflow run.
const CHAIN_PATTERNS: Record<string, RegExp> = {
  evm: /^0x[0-9a-fA-F]{40}$/,
  solana: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/,
  stellar: /^G[A-Z2-7]{55}$/,
  ton: /^(EQ|UQ)[A-Za-z0-9_-]{46}$/,
};
const GENERIC_ADDRESS = /^[A-Za-z0-9]{20,128}$/;
const SECRET_LIKE = /(private[_ -]?key|seed phrase|mnemonic|api[_ -]?key|token)/i;

export function parseChain(raw: string): { chain: string } | { error: string } {
  const chain = raw.trim().toLowerCase();
  if (!CHAIN_PATTERN.test(chain)) return { error: "Chain must be 1-32 lowercase letters, digits or dashes." };
  return { chain };
}

export function parseAddress(chain: string, raw: string): { address: string } | { error: string } {
  const address = raw.trim();
  if (!address) return { error: "Address is required." };
  if (SECRET_LIKE.test(address)) return { error: "That looks like a secret, not a public receiving address." };
  const pattern = CHAIN_PATTERNS[chain] ?? GENERIC_ADDRESS;
  if (!pattern.test(address)) return { error: `That does not look like a valid ${chain} address.` };
  return { address };
}

export function parseWalletAdd(text: string): { change: WalletChange } | { error: string } {
  const parts = text.trim().split(/\s+/).filter(Boolean);
  if (parts.length !== 2) {
    return { error: "Send the chain and public address separated by a space, for example:\nevm 0x..." };
  }
  const chain = parseChain(parts[0]);
  if ("error" in chain) return chain;
  const address = parseAddress(chain.chain, parts[1]);
  if ("error" in address) return address;
  return { change: { action: "add", chain: chain.chain, address: address.address } };
}

export function parseWalletRemove(text: string): { change: WalletChange } | { error: string } {
  const parts = text.trim().split(/\s+/).filter(Boolean);
  if (parts.length !== 1) return { error: "Send only the chain to remove, for example:\nsolana" };
  const chain = parseChain(parts[0]);
  if ("error" in chain) return chain;
  return { change: { action: "remove", chain: chain.chain } };
}

/** Ask the vault wallets workflow to validate the change, sign a commit and open a pull request. */
export async function requestWalletChange(env: Env, change: WalletChange): Promise<void> {
  const inputs =
    change.action === "add"
      ? { action: change.action, chain: change.chain, address: change.address ?? "" }
      : { action: change.action, chain: change.chain };
  await client(githubCreds(env)).post(
    `/repos/${VAULT_REPO}/actions/workflows/${WALLET_WORKFLOW}/dispatches`,
    { ref: "main", inputs },
  );
}
