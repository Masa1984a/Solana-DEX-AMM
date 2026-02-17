import {
  Connection,
  PublicKey,
  Keypair,
  TransactionInstruction,
  ComputeBudgetProgram,
  Transaction,
} from "@solana/web3.js";
import {
  Raydium,
  TxVersion,
  PoolUtils,
  ApiV3PoolInfoConcentratedItem,
  ClmmKeys,
} from "@raydium-io/raydium-sdk-v2";
import BN from "bn.js";
import Decimal from "decimal.js";

import {
  getAssociatedTokenAddress,
  createAssociatedTokenAccountInstruction,
  createTransferInstruction,
  createCloseAccountInstruction,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
} from "@solana/spl-token";

import {
  WSOL_MINT,
  USDC_MINT,
  SOL_USDC_POOL_ID,
  LAMPORTS_PER_SOL_NUM,
  USDC_DECIMALS,
} from "./constants";

/**
 * WebSocket を使わず HTTP ポーリングで TX 確認を待つ
 * Alchemy 等 signatureSubscribe 非対応の RPC でも動作する
 */
async function sendAndConfirmWithPolling(
  connection: Connection,
  tx: Transaction,
  signers: Keypair[],
  timeoutMs = 90_000
): Promise<string> {
  tx.sign(...signers);
  const rawTx = tx.serialize();

  const sig = await connection.sendRawTransaction(rawTx, {
    skipPreflight: false,
    preflightCommitment: "confirmed",
  });

  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, 3000));
    const status = await connection.getSignatureStatus(sig, {
      searchTransactionHistory: false,
    });
    const confirmation = status?.value?.confirmationStatus;
    if (confirmation === "confirmed" || confirmation === "finalized") {
      if (status!.value!.err) {
        throw new Error(
          `TX 実行失敗: ${JSON.stringify(status!.value!.err)}`
        );
      }
      return sig;
    }
    if (status?.value?.err) {
      throw new Error(`TX 実行失敗: ${JSON.stringify(status.value.err)}`);
    }
  }

  throw new Error(
    `TX 確認タイムアウト（${timeoutMs / 1000}秒）。` +
      `オンチェーンで手動確認してください。Signature: ${sig}`
  );
}

/**
 * Raydium SDK を初期化する
 */
async function initRaydium(
  connection: Connection,
  owner: Keypair
): Promise<Raydium> {
  return Raydium.load({
    connection,
    owner,
    cluster: "mainnet",
    disableFeatureCheck: true,
    disableLoadToken: false,
    apiRequestInterval: 30_000,
    apiRequestTimeout: 10_000,
  });
}

/**
 * プール情報を RPC から取得してログ表示する（STEP 2 用）
 */
export async function fetchAndLogPoolInfo(
  connection: Connection,
  owner: Keypair
): Promise<{
  raydium: Raydium;
  poolInfo: ApiV3PoolInfoConcentratedItem;
  poolKeys: ClmmKeys;
}> {
  const raydium = await initRaydium(connection, owner);

  console.log(`\n  プール情報を取得中... (RPC 経由)`);

  const { poolInfo, poolKeys } = await raydium.clmm.getPoolInfoFromRpc(
    SOL_USDC_POOL_ID.toBase58()
  );

  const price = poolInfo.price?.toFixed(4) ?? "N/A";
  const vault1Amount = poolInfo.mintAmountA?.toFixed(6) ?? "N/A";
  const vault2Amount = poolInfo.mintAmountB?.toFixed(6) ?? "N/A";

  console.log(`\n  📋 Raydium CLMM プール情報:`);
  console.log(`  ┌────────────────────────────────────────────────────┐`);
  console.log(`  │ Pool State: ${poolInfo.id.slice(0, 28)}...    │`);
  console.log(`  │ Owner:      Raydium CLMM (CAMMCzo5...rWqK)        │`);
  console.log(`  │ Vault 1 (WSOL):                                     │`);
  console.log(`  │   Mint:     WSOL (So111...112)                     │`);
  console.log(`  │   Amount:   ${String(vault1Amount).padEnd(16)} WSOL                   │`);
  console.log(`  │ Vault 2 (USDC):                                     │`);
  console.log(`  │   Mint:     USDC (EPjFWdd5...Dt1v)                 │`);
  console.log(`  │   Amount:   ${String(vault2Amount).padEnd(16)} USDC                   │`);
  console.log(`  │ 現在価格:   1 SOL ≈ ${String(price).padEnd(12)} USDC                │`);
  console.log(`  │ Observation: ${poolKeys.observationId.slice(0, 28)}... │`);
  console.log(`  └────────────────────────────────────────────────────┘`);
  console.log(`\n  💡 Vault の Authority が Pool State PDA であることに注目。`);
  console.log(`     この PDA の署名を生成できるのは CLMM プログラムだけ。`);

  return { raydium, poolInfo, poolKeys };
}

/**
 * TX #1: wSOL ATA 作成 + SOL 入金 + SyncNative を送信する
 *
 * raydium.clmm.swap() は呼び出し時点でオンチェーンの wSOL ATA を参照するため、
 * swap TX よりも先にこのセットアップ TX を確認済みにしておく必要がある。
 */
export async function executeSetup(
  connection: Connection,
  owner: Keypair,
  wsolDepositInstructions: TransactionInstruction[]
): Promise<string> {
  let retries = 3;

  while (retries > 0) {
    try {
      const { blockhash } = await connection.getLatestBlockhash("confirmed");

      const tx = new Transaction();
      tx.recentBlockhash = blockhash;
      tx.feePayer = owner.publicKey;
      tx.add(...wsolDepositInstructions);

      const sig = await sendAndConfirmWithPolling(connection, tx, [owner]);
      return sig;
    } catch (err: any) {
      retries--;
      if (err?.message?.includes("Blockhash not found") && retries > 0) {
        console.log(
          `  ⚠️  Blockhash 期限切れ。リトライ中 (残り ${retries} 回)...`
        );
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      if (err?.logs && err.logs.length > 0) {
        console.error(`\n  ❌ TX シミュレーション失敗 - ログ:`);
        err.logs.forEach((log: string) => console.error(`     ${log}`));
      }
      throw err;
    }
  }

  throw new Error("wSOL セットアップ TX の送信に失敗しました。");
}

/**
 * TX #2: Raydium CLMM Swap を構築・送信する
 *
 * 前提: executeSetup() が確認済みで wSOL ATA がオンチェーンに存在すること。
 *
 * checkCreateATAOwner: true を使用し、USDC ATA の作成は SDK に委ねる。
 * SDK が出力ミントのトークンプログラムを正しく判定してATAアドレスを導出するため、
 * アドレス不一致の問題が発生しない。
 */
export async function executeSwap(
  connection: Connection,
  owner: Keypair,
  usdcAtaExists: boolean,
  lamportsIn: number,
  slippageBps: number,
  priorityFee: number
): Promise<{ signature: string; expectedOut: number; minAmountOut: number }> {
  const raydium = await initRaydium(connection, owner);

  // ── 1. プール情報取得 (RPC) ──
  console.log(`\n  📡 プール情報を RPC から取得中...`);
  const { poolInfo, poolKeys, computePoolInfo, tickData } =
    await raydium.clmm.getPoolInfoFromRpc(SOL_USDC_POOL_ID.toBase58());

  // ── 2. 出力量の計算 ──
  const amountInBN = new BN(lamportsIn);
  const epochInfo = await connection.getEpochInfo();
  const slippage = slippageBps / 10_000;

  const computeResult = PoolUtils.computeAmountOut({
    poolInfo: computePoolInfo,
    tickArrayCache: tickData[SOL_USDC_POOL_ID.toBase58()],
    baseMint: WSOL_MINT,
    epochInfo,
    amountIn: amountInBN,
    slippage,
    priceLimit: new Decimal("0"),
    catchLiquidityInsufficient: false,
  });

  const expectedOut =
    Number(computeResult.amountOut.amount.toString()) /
    Math.pow(10, USDC_DECIMALS);
  const minAmountOut =
    Number(computeResult.minAmountOut.amount.toString()) /
    Math.pow(10, USDC_DECIMALS);

  // ── 3. Swap Instruction 詳細ログ ──
  console.log(`\n  📋 Raydium CLMM Swap_v2 Instruction:`);
  console.log(`  ┌────────────────────────────────────────────────────┐`);
  console.log(`  │ Program:     Raydium CLMM (CAMMCzo5...rWqK)        │`);
  console.log(`  │                                                     │`);
  console.log(`  │ Accounts（渡されるアカウント一覧）:                      │`);
  console.log(`  │   Payer:        ${owner.publicKey.toBase58().slice(0, 28)}...  │`);
  console.log(`  │   PoolState:    ${poolInfo.id.slice(0, 28)}...  │`);
  console.log(`  │   InputVault:   WSOL Vault                          │`);
  console.log(`  │   OutputVault:  USDC Vault                          │`);
  console.log(`  │   Observation:  ${poolKeys.observationId.slice(0, 28)}...  │`);
  console.log(`  │                                                     │`);
  console.log(`  │ Data（命令パラメータ）:                                 │`);
  console.log(`  │   amount:    ${lamportsIn.toLocaleString().padEnd(20)} lamports     │`);
  console.log(`  │   fixedSide: in (inputベース)                       │`);
  console.log(`  │   slippage:  ${slippageBps} BPS (${(slippageBps / 100).toFixed(2)}%)                     │`);
  console.log(`  │   tick配列:  ${computeResult.remainingAccounts.length} 個のアカウント                    │`);
  console.log(`  │                                                     │`);
  console.log(`  │ 💡 この Instruction が送信されると、CLMM 内部で:        │`);
  console.log(`  │    → 価格計算（tick + liquidity ベース）               │`);
  console.log(`  │    → Token Program への CPI（Transfer × 2）          │`);
  console.log(`  │    が自動的に実行される。                               │`);
  console.log(`  └────────────────────────────────────────────────────┘`);
  console.log(`\n  期待される出力: ≈ ${expectedOut.toFixed(USDC_DECIMALS)} USDC`);
  console.log(
    `  最低受取量（スリッページ考慮）: ${minAmountOut.toFixed(USDC_DECIMALS)} USDC`
  );

  // ── 4. SDK で Swap TX を構築 ──
  // checkCreateATAOwner: true → SDK が USDC ATA の存在確認 + 必要に応じて作成命令を付与
  // observationId は string なので PublicKey に変換
  const swapData = await raydium.clmm.swap({
    poolInfo,
    poolKeys,
    inputMint: WSOL_MINT,
    amountIn: amountInBN,
    amountOutMin: computeResult.minAmountOut.amount,
    priceLimit: new Decimal("0"),
    observationId: new PublicKey(poolKeys.observationId),
    ownerInfo: { useSOLBalance: false },
    remainingAccounts: computeResult.remainingAccounts,
    associatedOnly: false,
    checkCreateATAOwner: true,
    txVersion: TxVersion.LEGACY,
    computeBudgetConfig: {
      units: 400_000,
      microLamports: priorityFee,
    },
  });

  // ── 5. TX 構成ログ ──
  const sdkInstructions = swapData.builder.AllTxData.instructions;
  const swapOnlyInstructions = sdkInstructions.filter(
    (ix) => ix.programId.toBase58() !== ComputeBudgetProgram.programId.toBase58()
  );

  console.log(`\n  📋 TX #2 トランザクション構成:`);
  console.log(`  ┌────────────────────────────────────────────────────┐`);
  console.log(`  │ Instructions（実行順）:                               │`);
  console.log(`  │   1. SetComputeUnitLimit                            │`);
  console.log(`  │   2. SetComputeUnitPrice (Priority Fee)             │`);
  if (!usdcAtaExists) {
    console.log(`  │   3. CreateATA (USDC) ※SDK が正しいアドレスで作成   │`);
    console.log(`  │   4. Raydium CLMM Swap_v2                           │`);
  } else {
    console.log(`  │   3. Raydium CLMM Swap_v2 (USDC ATA は既存)         │`);
  }
  console.log(`  │                                                     │`);
  console.log(`  │ Signers:                                             │`);
  console.log(`  │   1. ${owner.publicKey.toBase58().slice(0, 40)}...  │`);
  console.log(`  └────────────────────────────────────────────────────┘`);

  // ── 6. SDK の instructions を使って HTTP ポーリングで送信 ──
  // SDK execute() は signatureSubscribe (WebSocket) を使うため Alchemy で動作しない。
  // 代わりに instructions を取り出して sendAndConfirmWithPolling で送信する。
  let signature = "";
  try {
    const { blockhash } = await connection.getLatestBlockhash("confirmed");
    const swapTx = new Transaction();
    swapTx.recentBlockhash = blockhash;
    swapTx.feePayer = owner.publicKey;
    swapTx.add(...sdkInstructions);

    signature = await sendAndConfirmWithPolling(connection, swapTx, [owner]);
  } catch (err: any) {
    if (err?.logs && err.logs.length > 0) {
      console.error(`\n  ❌ TX シミュレーション失敗 - ログ:`);
      err.logs.forEach((log: string) => console.error(`     ${log}`));
    }
    throw err;
  }

  return { signature, expectedOut, minAmountOut };
}

/**
 * TX #1 (USDC→SOL): Raydium CLMM Swap を構築・送信する
 *
 * USDC を inputMint として渡す。SDK が wSOL ATA を出力先として作成（checkCreateATAOwner: true）。
 * associatedOnly: false により、非標準アドレスの USDC アカウントも検出可能。
 *
 * 前提: ウォレットに USDC が存在すること（getParsedTokenAccountsByOwner で確認済み）。
 */
export async function executeSwapUsdcToSol(
  connection: Connection,
  owner: Keypair,
  usdcAmountRaw: bigint,
  slippageBps: number,
  priorityFee: number
): Promise<{ signature: string; expectedSolOut: number; minSolOut: number }> {
  const raydium = await initRaydium(connection, owner);

  // ── 1. プール情報取得 (RPC) ──
  console.log(`\n  📡 プール情報を RPC から取得中...`);
  const { poolInfo, poolKeys, computePoolInfo, tickData } =
    await raydium.clmm.getPoolInfoFromRpc(SOL_USDC_POOL_ID.toBase58());

  // ── 2. 出力量の計算 ──
  const amountInBN = new BN(usdcAmountRaw.toString());
  const epochInfo = await connection.getEpochInfo();
  const slippage = slippageBps / 10_000;

  const computeResult = PoolUtils.computeAmountOut({
    poolInfo: computePoolInfo,
    tickArrayCache: tickData[SOL_USDC_POOL_ID.toBase58()],
    baseMint: USDC_MINT,
    epochInfo,
    amountIn: amountInBN,
    slippage,
    priceLimit: new Decimal("0"),
    catchLiquidityInsufficient: false,
  });

  const expectedSolOut =
    Number(computeResult.amountOut.amount.toString()) / LAMPORTS_PER_SOL_NUM;
  const minSolOut =
    Number(computeResult.minAmountOut.amount.toString()) / LAMPORTS_PER_SOL_NUM;
  const usdcAmountUi =
    Number(usdcAmountRaw) / Math.pow(10, USDC_DECIMALS);

  // ── 3. Swap Instruction 詳細ログ ──
  console.log(`\n  📋 Raydium CLMM Swap_v2 Instruction (USDC → SOL):`);
  console.log(`  ┌────────────────────────────────────────────────────┐`);
  console.log(`  │ Program:     Raydium CLMM (CAMMCzo5...rWqK)        │`);
  console.log(`  │                                                     │`);
  console.log(`  │ Accounts（渡されるアカウント一覧）:                      │`);
  console.log(`  │   Payer:        ${owner.publicKey.toBase58().slice(0, 28)}...  │`);
  console.log(`  │   PoolState:    ${poolInfo.id.slice(0, 28)}...  │`);
  console.log(`  │   InputVault:   USDC Vault                          │`);
  console.log(`  │   OutputVault:  WSOL Vault                          │`);
  console.log(`  │   Observation:  ${poolKeys.observationId.slice(0, 28)}...  │`);
  console.log(`  │                                                     │`);
  console.log(`  │ Data（命令パラメータ）:                                 │`);
  console.log(`  │   amount:    ${usdcAmountUi.toFixed(USDC_DECIMALS).padEnd(20)} USDC     │`);
  console.log(`  │   fixedSide: in (inputベース)                       │`);
  console.log(`  │   slippage:  ${slippageBps} BPS (${(slippageBps / 100).toFixed(2)}%)                     │`);
  console.log(`  │   tick配列:  ${computeResult.remainingAccounts.length} 個のアカウント                    │`);
  console.log(`  └────────────────────────────────────────────────────┘`);
  console.log(`\n  期待される出力: ≈ ${expectedSolOut.toFixed(9)} SOL`);
  console.log(
    `  最低受取量（スリッページ考慮）: ${minSolOut.toFixed(9)} SOL`
  );

  // ── 4. SDK で Swap TX を構築 ──
  // inputMint: USDC_MINT → USDC が入力
  // checkCreateATAOwner: true → wSOL ATA を出力先として必要に応じて作成
  // associatedOnly: false → 非標準アドレスの USDC アカウントも受け入れる
  const swapData = await raydium.clmm.swap({
    poolInfo,
    poolKeys,
    inputMint: USDC_MINT,
    amountIn: amountInBN,
    amountOutMin: computeResult.minAmountOut.amount,
    priceLimit: new Decimal("0"),
    observationId: new PublicKey(poolKeys.observationId),
    ownerInfo: { useSOLBalance: false },
    remainingAccounts: computeResult.remainingAccounts,
    associatedOnly: false,
    checkCreateATAOwner: true,
    txVersion: TxVersion.LEGACY,
    computeBudgetConfig: {
      units: 400_000,
      microLamports: priorityFee,
    },
  });

  // ── 5. TX 構成ログ ──
  const sdkInstructions = swapData.builder.AllTxData.instructions;

  console.log(`\n  📋 TX #1 トランザクション構成 (USDC → SOL):`);
  console.log(`  ┌────────────────────────────────────────────────────┐`);
  console.log(`  │ Instructions（実行順）:                               │`);
  console.log(`  │   1. SetComputeUnitLimit                            │`);
  console.log(`  │   2. SetComputeUnitPrice (Priority Fee)             │`);
  console.log(`  │   3. CreateATA (wSOL) ※SDK が作成（未存在時のみ）  │`);
  console.log(`  │   4. Raydium CLMM Swap_v2                           │`);
  console.log(`  │                                                     │`);
  console.log(`  │ Signers:                                             │`);
  console.log(`  │   1. ${owner.publicKey.toBase58().slice(0, 40)}...  │`);
  console.log(`  └────────────────────────────────────────────────────┘`);

  // ── 6. HTTP ポーリングで送信 ──
  let signature = "";
  try {
    const { blockhash } = await connection.getLatestBlockhash("confirmed");
    const swapTx = new Transaction();
    swapTx.recentBlockhash = blockhash;
    swapTx.feePayer = owner.publicKey;
    swapTx.add(...sdkInstructions);

    signature = await sendAndConfirmWithPolling(connection, swapTx, [owner]);
  } catch (err: any) {
    if (err?.logs && err.logs.length > 0) {
      console.error(`\n  ❌ TX シミュレーション失敗 - ログ:`);
      err.logs.forEach((log: string) => console.error(`     ${log}`));
    }
    throw err;
  }

  return { signature, expectedSolOut, minSolOut };
}

/**
 * TX #3: wSOL ATA クローズを送信する
 */
export async function executeWsolClose(
  connection: Connection,
  owner: Keypair,
  closeInstruction: TransactionInstruction
): Promise<string> {
  let retries = 3;

  while (retries > 0) {
    try {
      const { blockhash } = await connection.getLatestBlockhash("confirmed");

      const tx = new Transaction();
      tx.recentBlockhash = blockhash;
      tx.feePayer = owner.publicKey;
      tx.add(closeInstruction);

      const sig = await sendAndConfirmWithPolling(connection, tx, [owner]);
      return sig;
    } catch (err: any) {
      retries--;
      if (err?.message?.includes("Blockhash not found") && retries > 0) {
        console.log(
          `  ⚠️  Blockhash 期限切れ。リトライ中 (残り ${retries} 回)...`
        );
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      throw err;
    }
  }

  throw new Error("wSOL クローズ TX の送信に失敗しました。");
}

/**
 * 非標準アドレスの USDC を標準 ATA に統合する
 *
 * Raydium SDK が associatedOnly: false で USDC ATA を非標準アドレスに作成した場合、
 * Phantom/Solflare/Jupiter がスワップ TX を構築する際に標準 ATA（残高 0）を
 * 入力アカウントとして使用してしまい失敗する。
 * この関数で USDC を標準 ATA に移してから非標準アカウントをクローズする。
 *
 * 戻り値: null = 統合不要（既に標準 ATA にある）
 */
export async function executeConsolidateUsdc(
  connection: Connection,
  owner: Keypair,
  priorityFee: number
): Promise<{ signature: string; amountMoved: bigint; rentRecovered: number } | null> {
  // ── 1. 標準 USDC ATA アドレスを計算（TOKEN_PROGRAM_ID ベース）
  const standardUsdcAta = await getAssociatedTokenAddress(
    USDC_MINT,
    owner.publicKey,
    false,
    TOKEN_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID
  );

  // ── 2. 全 USDC アカウントを検索（TOKEN_PROGRAM_ID / TOKEN_2022 両方）
  const allUsdcAccounts = await connection.getParsedTokenAccountsByOwner(
    owner.publicKey,
    { mint: USDC_MINT }
  );

  // ── 3. 非標準アカウントを抽出
  const nonStandardAccounts = allUsdcAccounts.value.filter(
    (a) => a.pubkey.toBase58() !== standardUsdcAta.toBase58()
  );

  if (nonStandardAccounts.length === 0) {
    return null; // 統合不要
  }

  // ── 4. Instructions を構築
  const instructions: TransactionInstruction[] = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priorityFee }),
  ];

  // 標準 ATA が未存在なら作成
  const standardAtaInfo = await connection.getAccountInfo(standardUsdcAta);
  if (!standardAtaInfo) {
    instructions.push(
      createAssociatedTokenAccountInstruction(
        owner.publicKey,
        standardUsdcAta,
        owner.publicKey,
        USDC_MINT,
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID
      )
    );
  }

  let totalAmountMoved = BigInt(0);
  let totalRentRecovered = 0;

  for (const { pubkey: nonStdAta, account: nonStdAccData } of nonStandardAccounts) {
    const tokenProgram = nonStdAccData.owner;
    const isToken2022 = tokenProgram.toBase58() === TOKEN_2022_PROGRAM_ID.toBase58();

    if (isToken2022) {
      // TOKEN_2022 → TOKEN_PROGRAM_ID の直接 Transfer は不可。
      // USDC ミントは TOKEN_PROGRAM_ID のみで発行されているため通常は発生しない。
      console.warn(
        `  ⚠️  TOKEN_2022 の USDC アカウント（${nonStdAta.toBase58().slice(0, 20)}...）は統合をスキップします。`
      );
      continue;
    }

    const parsedInfo = (nonStdAccData.data as any).parsed.info;
    const amount = BigInt(parsedInfo.tokenAmount.amount as string);

    // USDC 残高がある場合のみ Transfer
    if (amount > 0n) {
      totalAmountMoved += amount;
      instructions.push(
        createTransferInstruction(
          nonStdAta,
          standardUsdcAta,
          owner.publicKey,
          amount,
          [],
          TOKEN_PROGRAM_ID
        )
      );
    }

    // CloseAccount で非標準アカウントを閉じ rent を回収
    totalRentRecovered += nonStdAccData.lamports;
    instructions.push(
      createCloseAccountInstruction(
        nonStdAta,
        owner.publicKey,
        owner.publicKey,
        [],
        TOKEN_PROGRAM_ID
      )
    );
  }

  // Transfer/Close の命令がない場合はスキップ（TOKEN_2022 のみだった等）
  if (instructions.length <= 2) {
    return null;
  }

  // ── 5. TX を構築・送信
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction();
  tx.recentBlockhash = blockhash;
  tx.feePayer = owner.publicKey;
  tx.add(...instructions);

  let signature = "";
  try {
    signature = await sendAndConfirmWithPolling(connection, tx, [owner]);
  } catch (err: any) {
    if (err?.logs && err.logs.length > 0) {
      console.error(`\n  ❌ 統合 TX シミュレーション失敗:`);
      err.logs.forEach((log: string) => console.error(`     ${log}`));
    }
    throw err;
  }

  return { signature, amountMoved: totalAmountMoved, rentRecovered: totalRentRecovered };
}
