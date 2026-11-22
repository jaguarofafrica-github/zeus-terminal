/**
 * Phase 7 — Orca Whirlpools swap provider (DEVNET ONLY).
 *
 * Execution route, spiked and verified live 2026-11-21:
 * - Jupiter has NO devnet route (lite-api returns TOKEN_NOT_TRADABLE
 *   for SOL → devUSDC), so Jupiter is not used in this build.
 * - Orca Whirlpools SDK (@orca-so/whirlpools + @solana/kit) against the
 *   verified devnet SOL/devUSDC whirlpool. A 0.05 SOL quote returns a
 *   real route (est. out ~1.13 devUSDC) and 5 instructions.
 *
 * The provider only ever talks to devnet. Any other network throws
 * before any RPC call. Signing happens here and nowhere else: the
 * caller's keypair bytes are used to build a kit signer, the
 * transaction is simulated first, then sent and confirmed by polling
 * signature status over plain HTTPS RPC (no websocket — the VM egress
 * does not reliably carry wss). A trade is only reported as executed
 * after confirmation.
 */
import {
  appendTransactionMessageInstructions,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createTransactionMessage,
  devnet,
  address,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type GetAccountInfoApi,
  type GetEpochInfoApi,
  type GetMinimumBalanceForRentExemptionApi,
  type GetMultipleAccountsApi,
  type Rpc,
  type TransactionSigner,
} from "@solana/kit";
import {
  swapInstructions,
  WhirlpoolDeployment,
} from "@orca-so/whirlpools";

/** Devnet RPC (public). Test SOL only — never mainnet in this build. */
export const DEVNET_RPC_URL = "https://api.devnet.solana.com";
/** Verified devnet SOL/devUSDC whirlpool (pool vaults: 326.5 SOL +
 * 7,964 devUSDC at spike time). */
export const DEVNET_POOL_ADDRESS = "3KBZiL2g8C7tiJ32hTv5v3KM7aK9htpqTw4cTXz1HvPt";
/** Wrapped SOL mint (Orca input mint for SOL). */
export const WSOL_MINT = "So11111111111111111111111111111111111111112";
/** devUSDC mint (6 decimals, test token). */
export const DEVUSDC_MINT = "BRjpCHtyQLNCo8gqRUr8jtdAj5AjPYQaoqbvcZiHok1k";
export const DEVUSDC_DECIMALS = 6;
export const DEVUSDC_SYMBOL = "devUSDC";

/** Quote for an exact-input swap through the devnet pool. */
export interface OrcaQuote {
  /** Raw input amount (lamports for SOL, base units for devUSDC). */
  inputRaw: bigint;
  /** Estimated output (raw base units). */
  estimatedOutRaw: bigint;
  /** Minimum output at the slippage tolerance (raw base units). */
  minOutRaw: bigint;
  /** Trade fee charged by the pool (raw input-token units). */
  tradeFeeRaw: bigint;
  /** devUSDC per SOL at the quote (pool price, raw-unit adjusted). */
  devUsdcPerSol: number;
}

export interface SwapExecution {
  /** Confirmed transaction signature (base58). */
  signature: string;
  estimatedOutRaw: bigint;
  minOutRaw: bigint;
  tradeFeeRaw: bigint;
}

/** Port the live engine depends on — mockable in tests. */
export interface OrcaSwapPort {
  quote(
    inputMint: string,
    inputAmountRaw: bigint,
    slippageBps: number,
  ): Promise<OrcaQuote>;
  executeSwap(opts: {
    secretKey: Uint8Array;
    inputMint: string;
    inputAmountRaw: bigint;
    slippageBps: number;
  }): Promise<SwapExecution>;
}

export class OrcaSwapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrcaSwapError";
  }
}

type OrcaRpc = Rpc<
  GetAccountInfoApi &
    GetMultipleAccountsApi &
    GetMinimumBalanceForRentExemptionApi &
    GetEpochInfoApi
>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class OrcaSwapProvider implements OrcaSwapPort {
  private rpc: OrcaRpc;

  constructor(rpcUrl: string = DEVNET_RPC_URL) {
    // Devnet only — the constructor is only ever called with the devnet
    // URL in this build; anything else is a programming error.
    if (rpcUrl !== DEVNET_RPC_URL) {
      throw new OrcaSwapError(`Orca provider is devnet-only; refusing RPC ${rpcUrl}.`);
    }
    this.rpc = createSolanaRpc(devnet(rpcUrl)) as unknown as OrcaRpc;
  }

  /** Kit signer from raw 64-byte secret key (in-memory only). Async in
   * this kit version — createKeyPairSignerFromBytes returns a Promise. */
  static async signerFromSecretKey(secretKey: Uint8Array): Promise<TransactionSigner<string>> {
    return createKeyPairSignerFromBytes(new Uint8Array(secretKey));
  }

  async quote(
    inputMint: string,
    inputAmountRaw: bigint,
    slippageBps: number,
  ): Promise<OrcaQuote> {
    if (inputAmountRaw <= 0n) {
      throw new OrcaSwapError("Swap amount must be greater than 0.");
    }
    // The quote math depends only on pool state, not on the signer, so
    // the SDK default signer is used here (proven by the spike).
    let res;
    try {
      res = await swapInstructions(
        this.rpc,
        { inputAmount: inputAmountRaw, mint: address(inputMint) },
        address(DEVNET_POOL_ADDRESS),
        { slippageToleranceBps: slippageBps, whirlpoolDeployment: WhirlpoolDeployment.devnet },
      );
    } catch (err) {
      throw new OrcaSwapError(
        `Could not get a swap quote: ${err instanceof Error ? err.message : "unknown error"}`,
      );
    }
    const q = res.quote as {
      tokenIn: bigint;
      tokenEstOut: bigint;
      tokenMinOut: bigint;
      tradeFee: bigint;
    };
    if (q.tokenEstOut <= 0n) {
      throw new OrcaSwapError("Swap quote returned zero output — pool has no route for this trade.");
    }
    return {
      inputRaw: q.tokenIn,
      estimatedOutRaw: q.tokenEstOut,
      minOutRaw: q.tokenMinOut,
      tradeFeeRaw: q.tradeFee,
      devUsdcPerSol: poolRate(q.tokenIn, q.tokenEstOut, inputMint),
    };
  }

  /**
   * Build, simulate, sign, send and confirm a swap. Returns only after
   * confirmation. Throws on any failure — the caller must treat a throw
   * as "no trade happened" and must NOT record a success.
   */
  async executeSwap(opts: {
    secretKey: Uint8Array;
    inputMint: string;
    inputAmountRaw: bigint;
    slippageBps: number;
  }): Promise<SwapExecution> {
    if (opts.inputAmountRaw <= 0n) {
      throw new OrcaSwapError("Swap amount must be greater than 0.");
    }
    const signer = await OrcaSwapProvider.signerFromSecretKey(opts.secretKey);
    let res;
    try {
      res = await swapInstructions(
        this.rpc,
        { inputAmount: opts.inputAmountRaw, mint: address(opts.inputMint) },
        address(DEVNET_POOL_ADDRESS),
        {
          slippageToleranceBps: opts.slippageBps,
          signer,
          whirlpoolDeployment: WhirlpoolDeployment.devnet,
        },
      );
    } catch (err) {
      throw new OrcaSwapError(
        `Could not build the swap: ${err instanceof Error ? err.message : "unknown error"}`,
      );
    }
    const q = res.quote as {
      tokenIn: bigint;
      tokenEstOut: bigint;
      tokenMinOut: bigint;
      tradeFee: bigint;
    };

    // Build a v0 transaction from the SDK instructions. Piped in one
    // expression — the kit message types change at each step, so
    // reassigning a single `let` variable does not typecheck.
    const { value: latestBlockhash } = await (
      this.rpc as unknown as {
        getLatestBlockhash: () => { send: () => Promise<{ value: unknown }> };
      }
    )
      .getLatestBlockhash()
      .send();
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(signer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash as never, m),
      (m) => appendTransactionMessageInstructions(res.instructions, m),
    );
    const signed = await signTransactionMessageWithSigners(message);
    // The kit RPC methods take the wire transaction as a base64 string,
    // NOT the signed message object — passing the object made the RPC
    // reject it with "invalid type: map, expected a string" (found live
    // on the first funded proof attempt, 2026-11-21).
    const wireTx = getBase64EncodedWireTransaction(signed);

    // Simulate first: a failing simulation means the swap would fail —
    // do not send. (The send below also runs preflight, so a simulation
    // failure is caught twice rather than never.)
    try {
      const sim = await (
        this.rpc as unknown as {
          simulateTransaction: (
            tx: string,
            config: Record<string, unknown>,
          ) => { send: () => Promise<{ value: { err: unknown } }> };
        }
      ).simulateTransaction(wireTx, { commitment: "confirmed", encoding: "base64" }).send();
      if (sim.value.err) {
        throw new OrcaSwapError(
          `Swap simulation failed: ${JSON.stringify(sim.value.err)} — no transaction was sent.`,
        );
      }
    } catch (err) {
      if (err instanceof OrcaSwapError) throw err;
      // The kit RPC surface for simulation differs across versions; if
      // the explicit simulation call itself is unavailable, fall through
      // to the send — its preflight simulation still protects us.
    }

    const signature = getSignatureFromTransaction(signed);
    try {
      await (
        this.rpc as unknown as {
          sendTransaction: (
            tx: string,
            config: Record<string, unknown>,
          ) => { send: () => Promise<string> };
        }
      ).sendTransaction(wireTx, { encoding: "base64", preflightCommitment: "confirmed", skipPreflight: false }).send();
    } catch (err) {
      throw new OrcaSwapError(
        `Swap was not accepted: ${err instanceof Error ? err.message : "unknown error"}`,
      );
    }
    await this.waitForConfirmation(signature);
    return {
      signature,
      estimatedOutRaw: q.tokenEstOut,
      minOutRaw: q.tokenMinOut,
      tradeFeeRaw: q.tradeFee,
    };
  }

  /** Poll signature status until confirmed/finalized, or time out. */
  private async waitForConfirmation(signature: string): Promise<void> {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const res = await (
        this.rpc as unknown as {
          getSignatureStatuses: (
            sigs: string[],
          ) => { send: () => Promise<{ value: ({ confirmationStatus: string | null; err: unknown } | null)[] }> };
        }
      ).getSignatureStatuses([signature]).send();
      const status = res.value[0];
      if (status?.err) {
        throw new OrcaSwapError(
          `Swap transaction failed on-chain: ${JSON.stringify(status.err)}`,
        );
      }
      if (status && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")) {
        return;
      }
      if (Date.now() > deadline) {
        throw new OrcaSwapError(
          "Swap was sent but not confirmed within 60s — check the signature on Solscan before retrying.",
        );
      }
      await sleep(2000);
    }
  }
}

/**
 * Pool price as devUSDC per SOL, from a quote. For a SOL input the
 * quote is SOL → devUSDC; for a devUSDC input it is the inverse.
 * Raw amounts are converted with the mints' decimals (SOL 9, devUSDC 6).
 */
export function poolRate(inputRaw: bigint, outputRaw: bigint, inputMint: string): number {
  const inUi = Number(inputRaw) / (inputMint === WSOL_MINT ? 1e9 : 1e6);
  const outUi = Number(outputRaw) / (inputMint === WSOL_MINT ? 1e6 : 1e9);
  if (inUi <= 0 || outUi <= 0) return 0;
  return inputMint === WSOL_MINT ? outUi / inUi : inUi / outUi;
}
