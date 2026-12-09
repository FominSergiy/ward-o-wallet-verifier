// CHAIN-PRIMITIVE FALLBACK: Chainalysis Sanctions Oracle.
//
// The Chainalysis-maintained smart contract at
// 0x40C57923924B5c5c5455c48D93317139ADDaC8fb is deployed on Ethereum,
// Arbitrum, Polygon, Optimism, and most other EVM chains (Base uses
// 0x3A91A31cB3dC49b4db9Ce721F50a9D076c8D739B). It exposes a single
// view function `isSanctioned(address) -> bool` that returns true iff the
// queried address is on OFAC SDN or other government sanctions lists
// Chainalysis maintains as a public good.
//
// NOTE: Chainalysis stopped updating these on-chain contracts in March 2026.
// Use `checkSanctionsHttp` below (or point at another maintained
// `isSanctioned(address)` contract) for post-March 2026 updates.
//
// Why this is not a "hard-coded vendor URL" violation of the self-discovery
// pitch:
//   - There is no HTTP endpoint, no API key, no rate plan, no commercial
//     relationship. The address is part of the public EVM substrate.
//   - We read on-chain state via the SAME RPC infrastructure already used by
//     onchain_viem.ts for getCode / getTransactionCount.
//   - CDP Bazaar by design surfaces *services* — on-chain primitives cannot be
//     discovered through the catalog. Trust model = identical to viem.getCode.
//
// See docs/features/synthesis-signal-lift.md for the full design rationale.

import {
  type Address,
  createPublicClient,
  http,
  type PublicClient,
  type Transport,
} from "viem";
import { arbitrum, base, mainnet, optimism, polygon } from "viem/chains";
import type { Chain } from "./types.ts";

export const CHAINALYSIS_ORACLE_ADDRESS =
  "0x40C57923924B5c5c5455c48D93317139ADDaC8fb" as const;

export const CHAINALYSIS_ORACLE_ADDRESS_BASE =
  "0x3A91A31cB3dC49b4db9Ce721F50a9D076c8D739B" as const;

const ORACLE_ABI = [
  {
    name: "isSanctioned",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "addr", type: "address" }],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;

// Default RPCs for the Chainalysis oracle. Cloudflare-eth and the default
// public Base RPC silently revert the readContract call for this contract —
// publicnode.com handles the call across all major chains. The env-var
// overrides are kept in sync with onchain_viem.ts so operators can point both
// at the same private RPC if desired.
const DEFAULT_RPCS: Record<string, string> = {
  eth: Deno.env.get("RPC_URL_ETH_ORACLE") ?? Deno.env.get("RPC_URL_ETH") ??
    "https://ethereum-rpc.publicnode.com",
  base: Deno.env.get("RPC_URL_BASE_ORACLE") ?? Deno.env.get("RPC_URL_BASE") ??
    "https://base-rpc.publicnode.com",
  polygon: Deno.env.get("RPC_URL_POLYGON_ORACLE") ??
    Deno.env.get("RPC_URL_POLYGON") ??
    "https://polygon-bor-rpc.publicnode.com",
  arbitrum: Deno.env.get("RPC_URL_ARBITRUM_ORACLE") ??
    Deno.env.get("RPC_URL_ARBITRUM") ??
    "https://arbitrum-one-rpc.publicnode.com",
  optimism: Deno.env.get("RPC_URL_OPTIMISM_ORACLE") ??
    Deno.env.get("RPC_URL_OPTIMISM") ??
    "https://optimism-rpc.publicnode.com",
};

const VIEM_CHAINS = {
  eth: mainnet,
  base,
  polygon,
  arbitrum,
  optimism,
} as const;

export type OracleSupportedChain = keyof typeof VIEM_CHAINS;

export const ORACLE_SUPPORTED_CHAINS: readonly OracleSupportedChain[] = [
  "eth",
  "base",
  "polygon",
  "arbitrum",
  "optimism",
] as const;

export class OracleUnsupportedChainError extends Error {
  constructor(public readonly chain: string) {
    super(`Chainalysis sanctions oracle not supported on chain "${chain}"`);
    this.name = "OracleUnsupportedChainError";
  }
}

export interface OracleResult {
  source: "chainalysis_oracle";
  oracleAddress: string;
  chain: Chain;
  isSanctioned: boolean;
  checkedAt: string;
  rpcUrl: string;
}

export interface CheckSanctionsOracleOpts {
  /** Pre-built viem client (used by tests). */
  client?: PublicClient;
  /** Inject only the transport — useful when tests stub HTTP responses. */
  transport?: Transport;
}

function isSupported(chain: string): chain is OracleSupportedChain {
  return chain in VIEM_CHAINS;
}

function buildClient(chain: OracleSupportedChain, transport?: Transport): {
  client: PublicClient;
  rpcUrl: string;
} {
  const rpcUrl = DEFAULT_RPCS[chain];
  // deno-lint-ignore no-explicit-any
  const client = createPublicClient({
    chain: VIEM_CHAINS[chain],
    transport: transport ?? http(rpcUrl),
  }) as any;
  return { client, rpcUrl };
}

/**
 * Calls `isSanctioned(address)` on the Chainalysis oracle for the given chain.
 *
 * Throws on RPC errors / unsupported chains rather than silently returning
 * false — callers must decide how to react to inconclusive results (the
 * verifier policy is to proceed with the full x402 flow and let synthesis
 * weigh the failure as `sanctions` unresolved).
 */
export async function checkSanctionsOracle(
  address: string,
  chain: Chain,
  opts: CheckSanctionsOracleOpts = {},
): Promise<OracleResult> {
  if (!isSupported(chain)) {
    throw new OracleUnsupportedChainError(chain);
  }

  const built = opts.client
    ? { client: opts.client, rpcUrl: DEFAULT_RPCS[chain] }
    : buildClient(chain, opts.transport);

  const oracleAddress = chain === "base"
    ? CHAINALYSIS_ORACLE_ADDRESS_BASE
    : CHAINALYSIS_ORACLE_ADDRESS;

  const isSanctioned = await built.client.readContract({
    address: oracleAddress,
    abi: ORACLE_ABI,
    functionName: "isSanctioned",
    args: [address as Address],
  });

  return {
    source: "chainalysis_oracle",
    oracleAddress,
    chain,
    isSanctioned: isSanctioned as boolean,
    checkedAt: new Date().toISOString(),
    rpcUrl: built.rpcUrl,
  };
}

export function isOracleSupportedChain(chain: string): boolean {
  return isSupported(chain);
}

export const DEFAULT_SANCTIONS_API_URL = "https://eaglevirtual.com";

export interface HttpSanctionsResult {
  source: "eagle_virtual";
  endpoint: string;
  chain: Chain;
  isSanctioned: boolean;
  status: "SANCTIONED" | "NONE" | "UNSANCTIONED";
  listedBy: string[];
  checkedAt: string;
}

export interface CheckSanctionsHttpOpts {
  /** Override base URL (defaults to https://eaglevirtual.com). */
  baseUrl?: string;
  /** Optional server-side Bearer key (works keyless when omitted). */
  apiKey?: string;
  /** Request timeout in ms (defaults to 5000). */
  timeoutMs?: number;
  /** Inject fetch implementation for offline tests. */
  fetchFn?: typeof fetch;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Optional keyless HTTP alternative to `checkSanctionsOracle` for callers
 * replacing the retired Chainalysis oracle (stopped updating March 2026).
 * Covers 10 official government sanctions lists across EVM and non-EVM chains.
 *
 * Throws on non-2xx status, incomplete payloads (`complete !== true`), or
 * unexpected status strings instead of returning false silently.
 */
export async function checkSanctionsHttp(
  address: string,
  chain: Chain,
  opts: CheckSanctionsHttpOpts = {},
): Promise<HttpSanctionsResult> {
  const trimmed = address.trim();
  if (!trimmed) {
    throw new Error("Sanctions HTTP check requires a non-empty address");
  }
  let parsedBase: URL;
  try {
    parsedBase = new URL((opts.baseUrl ?? DEFAULT_SANCTIONS_API_URL).trim());
  } catch {
    throw new Error("Sanctions API baseUrl must be a valid https:// URL");
  }
  if (parsedBase.protocol !== "https:" || parsedBase.username || parsedBase.password) {
    throw new Error("Sanctions API baseUrl must use an https:// origin without credentials");
  }
  const basePath = parsedBase.pathname.replace(/\/+$/, "");
  const endpointUrl = new URL(parsedBase.origin);
  endpointUrl.pathname = `${basePath}/v1/check/${encodeURIComponent(trimmed)}`;
  endpointUrl.searchParams.set("only", "sanctions");
  const endpoint = endpointUrl.toString();
  const headers: Record<string, string> = { Accept: "application/json" };
  const apiKey = opts.apiKey?.trim();
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const timeoutMs = opts.timeoutMs ?? 5_000;
  const doFetch = opts.fetchFn ?? fetch;
  const response = await doFetch(endpoint, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`Sanctions API returned HTTP ${response.status}`);
  }

  const payload: unknown = await response.json();
  if (!isPlainRecord(payload) || !isPlainRecord(payload.sanctions)) {
    throw new Error("Sanctions API returned unexpected payload");
  }
  const { complete, status, listed_by } = payload.sanctions;
  if (complete !== true) {
    throw new Error("Sanctions API data incomplete");
  }
  if (
    status !== "SANCTIONED" && status !== "NONE" && status !== "UNSANCTIONED"
  ) {
    throw new Error("Sanctions API returned unexpected status");
  }

  const listedBy = Array.isArray(listed_by)
    ? listed_by.filter((item): item is string => typeof item === "string")
    : [];
  return {
    source: "eagle_virtual",
    endpoint,
    chain,
    isSanctioned: status === "SANCTIONED",
    status,
    listedBy,
    checkedAt: new Date().toISOString(),
  };
}
