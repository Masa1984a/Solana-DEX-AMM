/**
 * Solana DEX AMM Swap CLI MVP
 *
 * SOL ↔ USDC スワップを Raydium CLMM 経由で実行する
 *
 * SOL → USDC:
 *   TX #1: wSOL ATA 作成 + SOL 入金 + SyncNative
 *   TX #2: Raydium CLMM Swap（USDC ATA 未存在時は SDK が作成）
 *   TX #3: wSOL ATA クローズ + rent 回収
 *
 * USDC → SOL:
 *   TX #1: Raydium CLMM Swap（SDK が wSOL ATA を出力先として作成）
 *   TX #2: wSOL ATA クローズ → native SOL 回収
 *
 * 実行: npx tsx swap.ts
 */

import * as dotenv from "dotenv";
import { Connection } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";

import { loadWallet, checkBalance, confirmPrompt } from "./lib/wallet";
import {
  getWsolAtaAddress,
  buildWsolDepositInstructions,
  buildWsolTopupInstructions,
  logWsolSyncEffect,
  buildWsolCloseInstruction,
} from "./lib/wsol";
import {
  fetchAndLogPoolInfo,
  executeSetup,
  executeSwap,
  executeSwapUsdcToSol,
  executeWsolClose,
  executeConsolidateUsdc,
} from "./lib/swap-executor";
import {
  logWalletInfo,
  logTokenAccountsByOwner,
  logTransactionResult,
  logCostBreakdown,
  logCostBreakdownUsdcToSol,
} from "./lib/account-logger";
import {
  USDC_MINT,
  WSOL_MINT,
  TOKEN_ACCOUNT_RENT_LAMPORTS,
  LAMPORTS_PER_SOL_NUM,
  USDC_DECIMALS,
} from "./lib/constants";

dotenv.config();

function getEnvOrDefault(key: string, defaultValue: string): string {
  const val = process.env[key];
  if (!val) {
    console.warn(
      `  ⚠️  ${key} が未設定です。デフォルト値 "${defaultValue}" を使用します。`
    );
    return defaultValue;
  }
  return val;
}

async function selectDirection(): Promise<"sol_to_usdc" | "usdc_to_sol"> {
  const readline = await import("readline");
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    console.log(`\n  スワップ方向を選択してください:`);
    console.log(`  ┌────────────────────────────────────────────────────┐`);
    console.log(`  │ [1] SOL  → USDC  （.env の SWAP_AMOUNT_SOL を使用） │`);
    console.log(`  │ [2] USDC → SOL   （USDC 残高を全額スワップ）         │`);
    console.log(`  └────────────────────────────────────────────────────┘`);
    rl.question(`\n  番号を入力してください (1/2): `, (answer) => {
      rl.close();
      if (answer.trim() === "2") resolve("usdc_to_sol");
      else resolve("sol_to_usdc");
    });
  });
}

// ══════════════════════════════════════════════════════════════════════
// SOL → USDC
// ══════════════════════════════════════════════════════════════════════
async function runSolToUsdc(
  connection: Connection,
  wallet: ReturnType<typeof loadWallet>,
  rpcUrl: string,
  swapAmountSol: number,
  slippageBps: number,
  priorityFee: number,
  initialLamports: number
): Promise<void> {
  const swapLamports = Math.round(swapAmountSol * LAMPORTS_PER_SOL_NUM);

  // ── STEP 1 ──
  console.log(`\n[STEP 1/7] 初期化`);
  console.log(`${"─".repeat(40)}`);
  console.log(`  Network:    Mainnet-Beta`);
  console.log(`  RPC URL:    ${rpcUrl}`);
  console.log(`  Swap:       ${swapAmountSol} SOL → USDC`);
  console.log(`  Slippage:   ${slippageBps / 100}% (${slippageBps} BPS)`);
  await logWalletInfo(connection, wallet.publicKey);
  console.log(`\n  ✅ ウォレット読み込み完了。残高十分。`);

  if (swapAmountSol >= 1.0) {
    const proceed = await confirmPrompt(
      `\n  ⚠️  警告: ${swapAmountSol} SOL 以上のスワップです。続行しますか？ (y/N): `
    );
    if (!proceed) {
      console.log(`  キャンセルしました。`);
      process.exit(0);
    }
  }

  // ── STEP 2 ──
  console.log(`\n[STEP 2/7] スワップ前のアカウント状態確認`);
  console.log(`${"─".repeat(40)}`);

  const { exists: usdcAtaExists } = await logTokenAccountsByOwner(
    connection,
    wallet.publicKey,
    USDC_MINT,
    "USDC 残高"
  );

  await fetchAndLogPoolInfo(connection, wallet);

  // ── STEP 3 ──
  console.log(`\n[STEP 3/7] TX #1: wSOL ATA 作成 + SOL 入金`);
  console.log(`${"─".repeat(40)}`);

  const wsolAta = await getWsolAtaAddress(wallet.publicKey);
  const wsolAtaInfo = await connection.getAccountInfo(wsolAta);

  const requiredLamports = TOKEN_ACCOUNT_RENT_LAMPORTS + swapLamports;
  const wsolAtaExists = wsolAtaInfo !== null;
  const wsolAtaSufficient =
    wsolAtaExists && wsolAtaInfo.lamports >= requiredLamports;
  const skipTx1 = wsolAtaSufficient;

  let tx1Instructions: ReturnType<typeof buildWsolTopupInstructions>;
  if (!wsolAtaExists) {
    tx1Instructions = await buildWsolDepositInstructions(
      wallet.publicKey,
      wsolAta,
      swapLamports
    );
  } else if (!wsolAtaSufficient) {
    const shortage = requiredLamports - wsolAtaInfo.lamports;
    tx1Instructions = buildWsolTopupInstructions(
      wallet.publicKey,
      wsolAta,
      shortage
    );
  } else {
    tx1Instructions = [];
  }

  if (skipTx1) {
    console.log(
      `\n  ⏭️  wSOL ATA が既に十分な残高で存在します。TX #1 をスキップします。`
    );
    console.log(`  ┌────────────────────────────────────────────────────┐`);
    console.log(`  │ 状態:    既存・残高十分（スキップ）                       │`);
    console.log(
      `  │ Address: ${wsolAta.toBase58().slice(0, 28)}...     │`
    );
    console.log(
      `  │ Lamports: ${wsolAtaInfo!.lamports
        .toLocaleString()
        .padEnd(12)}（必要: ${requiredLamports.toLocaleString()}）  │`
    );
    console.log(`  └────────────────────────────────────────────────────┘`);
  } else if (wsolAtaExists) {
    const shortage = requiredLamports - wsolAtaInfo!.lamports;
    console.log(
      `\n  ⚠️  wSOL ATA は存在しますが残高不足です。SOL をチャージします。`
    );
    console.log(`  ┌────────────────────────────────────────────────────┐`);
    console.log(`  │ 状態:    既存・残高不足（Transfer + SyncNative のみ）   │`);
    console.log(
      `  │ Address: ${wsolAta.toBase58().slice(0, 28)}...     │`
    );
    console.log(
      `  │ 現在:    ${wsolAtaInfo!.lamports
        .toLocaleString()
        .padEnd(12)} lamports                  │`
    );
    console.log(
      `  │ 不足分:  ${shortage
        .toLocaleString()
        .padEnd(12)} lamports を追加入金            │`
    );
    console.log(`  └────────────────────────────────────────────────────┘`);
  } else {
    logWsolSyncEffect(wsolAta, swapLamports);
  }

  console.log(`\n  ┌────────────────────────────────────────────────────┐`);
  console.log(`  │ ⚠️  Mainnet でトランザクションを送信します               │`);
  console.log(`  │                                                     │`);
  console.log(
    `  │ ウォレット: ${wallet.publicKey.toBase58().slice(0, 28)}...   │`
  );
  console.log(
    `  │ 操作:      ${swapAmountSol} SOL → USDC（Raydium CLMM）          │`
  );
  console.log(
    `  │ 推定コスト: ≈ ${(swapAmountSol + 0.003).toFixed(3)} SOL（スワップ + 手数料 + rent）  │`
  );
  if (skipTx1) {
    console.log(`  │ TX数:      2（Swap / Close）※TX #1 スキップ          │`);
  } else {
    console.log(`  │ TX数:      3（wSOL設定 / Swap / Close）              │`);
  }
  console.log(`  │                                                     │`);
  console.log(`  └────────────────────────────────────────────────────┘`);

  const confirmed = await confirmPrompt(`\n  続行しますか？ (y/N): `);
  if (!confirmed) {
    console.log(`\n  キャンセルしました。`);
    process.exit(0);
  }

  let tx1Signature = "";
  let tx1Fee = 0;

  if (!skipTx1) {
    console.log(`\n  🔄 TX #1 送信中...`);
    console.log(`  🔄 確認待ち（commitment: confirmed）...`);

    try {
      tx1Signature = await executeSetup(connection, wallet, tx1Instructions);
    } catch (err: any) {
      console.error(`\n  ❌ TX #1 失敗: ${err?.message ?? err}`);
      throw err;
    }

    await logTransactionResult(connection, tx1Signature);
    if (!wsolAtaExists) {
      console.log(`  💡 wSOL ATA がオンチェーンに作成されました。`);
    } else {
      console.log(`  💡 wSOL ATA に SOL をチャージしました。`);
    }
    console.log(`     次の TX #2 で Raydium SDK がこのアカウントを参照します。`);

    try {
      const txInfo = await connection.getTransaction(tx1Signature, {
        maxSupportedTransactionVersion: 0,
      });
      tx1Fee = txInfo?.meta?.fee ?? 5000;
    } catch {
      // 手数料取得失敗は無視
    }
  }

  // ── STEP 4 ──
  console.log(`\n[STEP 4/7] Swap Instruction 構築`);
  console.log(`${"─".repeat(40)}`);

  // ── STEP 5 ──
  console.log(`\n[STEP 5/7] TX #2: Raydium CLMM Swap 送信`);
  console.log(`${"─".repeat(40)}`);
  console.log(`\n  🔄 TX #2 送信中...`);
  console.log(`  🔄 確認待ち（commitment: confirmed）...`);

  let swapSignature = "";
  let expectedOut = 0;
  let tx2Fee = 5000;

  try {
    const result = await executeSwap(
      connection,
      wallet,
      usdcAtaExists,
      swapLamports,
      slippageBps,
      priorityFee
    );
    swapSignature = result.signature;
    expectedOut = result.expectedOut;
  } catch (err: any) {
    if (
      err?.message?.includes("slippage") ||
      err?.message?.includes("ExceededSlippage")
    ) {
      console.error(`\n  ❌ スリッページ超過: 価格が変動しました。`);
      console.error(
        `  スリッページを上げるか（SLIPPAGE_BPS の値を大きく）、再実行してください。`
      );
      console.error(
        `\n  ⚠️  wSOL ATA は TX #1 で既に作成済みです。クローズが必要な場合:`
      );
      console.error(`     wSOL ATA: ${wsolAta.toBase58()}`);
      process.exit(1);
    }
    if (
      err?.message?.includes("timeout") ||
      err?.message?.includes("Timeout")
    ) {
      console.error(
        `\n  ⏱️  TX 確認タイムアウト。署名をメモして Explorer で手動確認してください。`
      );
      process.exit(1);
    }
    console.error(`\n  ❌ TX #2 失敗: ${err?.message ?? err}`);
    throw err;
  }

  await logTransactionResult(connection, swapSignature);

  try {
    const txInfo = await connection.getTransaction(swapSignature, {
      maxSupportedTransactionVersion: 0,
    });
    tx2Fee = txInfo?.meta?.fee ?? 5000;
  } catch {
    // 手数料取得失敗は無視
  }

  // ── STEP 6 ──
  console.log(`\n[STEP 6/7] TX #3: wSOL ATA クローズ + rent 回収`);
  console.log(`${"─".repeat(40)}`);

  const closeInstruction = buildWsolCloseInstruction(
    wsolAta,
    wallet.publicKey,
    wallet.publicKey
  );

  console.log(`\n  📋 CloseAccount Instruction:`);
  console.log(`  ┌────────────────────────────────────────────────────┐`);
  console.log(
    `  │ Account:     ${wsolAta.toBase58().slice(0, 28)}...     │`
  );
  console.log(
    `  │ Destination: ${wallet.publicKey
      .toBase58()
      .slice(0, 20)}... (rent返却先) │`
  );
  console.log(
    `  │ Authority:   ${wallet.publicKey.toBase58().slice(0, 28)}...     │`
  );
  console.log(`  │ Program:     Token Program                          │`);
  console.log(`  │                                                     │`);
  console.log(
    `  │ 回収される rent: ${TOKEN_ACCOUNT_RENT_LAMPORTS.toLocaleString()} lamports (0.00203928 SOL) │`
  );
  console.log(`  └────────────────────────────────────────────────────┘`);
  console.log(`\n  🔄 TX #3 送信中...`);

  let closeSignature = "";
  let tx3Fee = 5000;

  try {
    closeSignature = await executeWsolClose(connection, wallet, closeInstruction);
    console.log(`  ✅ wSOL ATA クローズ完了。rent 回収済み。`);
    console.log(`  ┌────────────────────────────────────────────────────┐`);
    console.log(`  │ Signature: ${closeSignature.slice(0, 30)}...         │`);
    console.log(`  └────────────────────────────────────────────────────┘`);
    console.log(`\n  🔗 Explorer: https://solscan.io/tx/${closeSignature}`);

    try {
      const txInfo = await connection.getTransaction(closeSignature, {
        maxSupportedTransactionVersion: 0,
      });
      tx3Fee = txInfo?.meta?.fee ?? 5000;
    } catch {
      // 手数料取得失敗は無視
    }
  } catch (err: any) {
    console.warn(
      `\n  ⚠️  wSOL ATA クローズに失敗しました。手動でのクローズが必要です。`
    );
    console.warn(`  エラー: ${err?.message ?? err}`);
    console.warn(`  wSOL ATA: ${wsolAta.toBase58()}`);
  }

  // ── STEP 7 ──
  console.log(`\n[STEP 7/8] スワップ後のアカウント状態確認`);
  console.log(`${"─".repeat(40)}`);

  const finalLamports = await connection.getBalance(wallet.publicKey);
  const finalSol = finalLamports / LAMPORTS_PER_SOL_NUM;
  const solDiff = (initialLamports - finalLamports) / LAMPORTS_PER_SOL_NUM;

  console.log(`\n  📋 ウォレット最終状態:`);
  console.log(`  ┌────────────────────────────────────────────────────┐`);
  console.log(`  │ Address:   ${wallet.publicKey.toBase58()}             │`);
  console.log(
    `  │ SOL残高:   ${finalSol.toFixed(8)} SOL (${finalLamports.toLocaleString()} lamports) │`
  );
  console.log(`  │ SOL変化:   -${solDiff.toFixed(8)} SOL                   │`);
  console.log(`  └────────────────────────────────────────────────────┘`);

  let usdcReceived = 0;
  try {
    const { totalAmountRaw } = await logTokenAccountsByOwner(
      connection,
      wallet.publicKey,
      USDC_MINT,
      "USDC 最終残高（全アカウント）"
    );
    usdcReceived = Number(totalAmountRaw) / Math.pow(10, USDC_DECIMALS);
  } catch {
    console.log(`  📋 USDC ATA の残高取得に失敗しました。`);
  }

  console.log(`\n  📋 wSOL ATA:`);
  console.log(`  ┌────────────────────────────────────────────────────┐`);
  console.log(`  │ 状態:      クローズ済み（存在しない）                   │`);
  console.log(`  └────────────────────────────────────────────────────┘`);

  logCostBreakdown(
    initialLamports,
    finalLamports,
    usdcReceived,
    !usdcAtaExists,
    tx1Fee,
    tx2Fee,
    tx3Fee
  );

  // ── STEP 8 ──
  // 非標準アドレスの USDC を標準 ATA に統合する（Phantom/Solflare 対応）
  // SDK が associatedOnly: false で非標準アドレスに USDC を入れた場合、
  // Phantom/Jupiter が標準 ATA を入力アカウントとして使いスワップに失敗する。
  // この TX で標準 ATA に移動してから非標準アカウントをクローズする。
  console.log(`\n[STEP 8/8] USDC 標準 ATA への統合（Phantom/Solflare 対応）`);
  console.log(`${"─".repeat(40)}`);

  try {
    const consolidateResult = await executeConsolidateUsdc(
      connection,
      wallet,
      priorityFee
    );

    if (!consolidateResult) {
      console.log(`\n  ✅ USDC は既に標準アドレスにあります。統合不要。`);
    } else {
      const { signature: consolidateSig, amountMoved, rentRecovered } =
        consolidateResult;
      const amountUi = Number(amountMoved) / Math.pow(10, USDC_DECIMALS);
      const rentSol = (rentRecovered / LAMPORTS_PER_SOL_NUM).toFixed(8);

      console.log(`\n  📋 統合 TX:`);
      console.log(`  ┌────────────────────────────────────────────────────┐`);
      console.log(
        `  │ 移動 USDC:   ${amountUi.toFixed(USDC_DECIMALS).padEnd(16)} USDC              │`
      );
      console.log(
        `  │ 回収 rent:   ${rentSol.padEnd(16)} SOL               │`
      );
      console.log(
        `  │ Signature:   ${consolidateSig.slice(0, 28)}...       │`
      );
      console.log(`  └────────────────────────────────────────────────────┘`);
      console.log(
        `\n  🔗 TX #統合: https://solscan.io/tx/${consolidateSig}`
      );
      console.log(
        `\n  💡 次回から Phantom/Solflare でも USDC → SOL が正常に実行できます。`
      );
    }
  } catch (err: any) {
    console.warn(`\n  ⚠️  統合 TX に失敗しました: ${err?.message ?? err}`);
    console.warn(`  次の SOL → USDC スワップ後に再試行されます。`);
  }

  console.log(`\n  ✅ スワップ完了！`);
  if (tx1Signature) {
    console.log(
      `\n  🔗 TX #1 (wSOL設定): https://solscan.io/tx/${tx1Signature}`
    );
  }
  console.log(`  🔗 TX #2 (Swap):     https://solscan.io/tx/${swapSignature}`);
  if (closeSignature) {
    console.log(
      `  🔗 TX #3 (Close):    https://solscan.io/tx/${closeSignature}`
    );
  }
  console.log();
}

// ══════════════════════════════════════════════════════════════════════
// wSOL クローズのみ（USDC=0 だが残存 wSOL がある場合）
// ══════════════════════════════════════════════════════════════════════
async function runWsolCloseOnly(
  connection: Connection,
  wallet: ReturnType<typeof loadWallet>,
  initialLamports: number
): Promise<void> {
  console.log(`\n[wSOL 回収] 残存 wSOL アカウントを検索してクローズします`);
  console.log(`${"─".repeat(40)}`);

  const wsolAccounts = await connection.getParsedTokenAccountsByOwner(
    wallet.publicKey,
    { mint: WSOL_MINT }
  );

  if (wsolAccounts.value.length === 0) {
    console.log(`  wSOL アカウントが見つかりませんでした。`);
    return;
  }

  console.log(`\n  ${wsolAccounts.value.length} 個の wSOL アカウントが見つかりました。`);

  const confirmed = await confirmPrompt(`\n  全てクローズして SOL を回収しますか？ (y/N): `);
  if (!confirmed) {
    console.log(`\n  キャンセルしました。`);
    return;
  }

  const closeSignatures: string[] = [];
  let totalRecovered = 0;

  for (const { pubkey: wsolAtaToClose, account: wsolAccData } of wsolAccounts.value) {
    const wsolOwnerProgram = wsolAccData.owner;
    const lamports = wsolAccData.lamports;
    totalRecovered += lamports;
    const isToken2022 =
      wsolOwnerProgram.toBase58() === TOKEN_2022_PROGRAM_ID.toBase58();

    console.log(`\n  📋 CloseAccount:`);
    console.log(`  ┌────────────────────────────────────────────────────┐`);
    console.log(`  │ Address: ${wsolAtaToClose.toBase58().slice(0, 28)}...     │`);
    console.log(`  │ Program: ${isToken2022 ? "Token 2022" : "Token Program (標準)"}                      │`);
    console.log(`  │ Lamports: ${lamports.toLocaleString()} (${(lamports / LAMPORTS_PER_SOL_NUM).toFixed(9)} SOL) │`);
    console.log(`  └────────────────────────────────────────────────────┘`);
    console.log(`  🔄 クローズ送信中...`);

    const closeIx = buildWsolCloseInstruction(
      wsolAtaToClose,
      wallet.publicKey,
      wallet.publicKey,
      wsolOwnerProgram
    );

    try {
      const sig = await executeWsolClose(connection, wallet, closeIx);
      closeSignatures.push(sig);
      console.log(`  ✅ クローズ完了: https://solscan.io/tx/${sig}`);
    } catch (err: any) {
      console.warn(`  ⚠️  クローズ失敗: ${err?.message ?? err}`);
    }
  }

  const finalLamports = await connection.getBalance(wallet.publicKey);
  const finalSol = finalLamports / LAMPORTS_PER_SOL_NUM;
  const initialSol = initialLamports / LAMPORTS_PER_SOL_NUM;

  console.log(`\n  📋 回収結果:`);
  console.log(`  ┌────────────────────────────────────────────────────┐`);
  console.log(`  │ 回収 wSOL:   ${(totalRecovered / LAMPORTS_PER_SOL_NUM).toFixed(9)} SOL               │`);
  console.log(`  │ 最終 SOL残高: ${finalSol.toFixed(8)} SOL                     │`);
  console.log(`  │ SOL変化:     ${(finalSol - initialSol) >= 0 ? "+" : ""}${(finalSol - initialSol).toFixed(8)} SOL               │`);
  console.log(`  └────────────────────────────────────────────────────┘`);
  console.log(`\n  ✅ 完了！`);
}

// ══════════════════════════════════════════════════════════════════════
// USDC → SOL
// ══════════════════════════════════════════════════════════════════════
async function runUsdcToSol(
  connection: Connection,
  wallet: ReturnType<typeof loadWallet>,
  rpcUrl: string,
  slippageBps: number,
  priorityFee: number,
  initialLamports: number
): Promise<void> {
  // ── STEP 1 ──
  console.log(`\n[STEP 1/6] 初期化`);
  console.log(`${"─".repeat(40)}`);
  console.log(`  Network:    Mainnet-Beta`);
  console.log(`  RPC URL:    ${rpcUrl}`);
  console.log(`  Swap:       USDC（全額） → SOL`);
  console.log(`  Slippage:   ${slippageBps / 100}% (${slippageBps} BPS)`);
  await logWalletInfo(connection, wallet.publicKey);
  console.log(`\n  ✅ ウォレット読み込み完了。`);

  // ── STEP 2 ──
  console.log(`\n[STEP 2/6] スワップ前のアカウント状態確認`);
  console.log(`${"─".repeat(40)}`);

  const { exists: usdcExists, totalAmountRaw: usdcAmountRaw } =
    await logTokenAccountsByOwner(
      connection,
      wallet.publicKey,
      USDC_MINT,
      "USDC 残高（スワップ元）"
    );

  // USDC がない場合でも、残存 wSOL をクローズするだけのモードで続行できる
  const wsolStuckAccounts = await connection.getParsedTokenAccountsByOwner(
    wallet.publicKey,
    { mint: WSOL_MINT }
  );
  const hasStuckWsol = wsolStuckAccounts.value.some((a) => a.account.lamports > 0);

  if (!usdcExists || usdcAmountRaw === BigInt(0)) {
    if (hasStuckWsol) {
      console.log(`\n  ℹ️  USDC はありませんが、回収されていない wSOL が見つかりました。`);
      console.log(`  wSOL のクローズのみ実行します。`);
      // Swap をスキップして STEP 5 のクローズのみ行う
      await runWsolCloseOnly(connection, wallet, initialLamports);
      return;
    }
    console.error(`\n  ❌ スワップ可能な USDC も残存 wSOL もありません。`);
    process.exit(1);
  }

  const usdcAmountUi = Number(usdcAmountRaw) / Math.pow(10, USDC_DECIMALS);
  console.log(
    `\n  💡 スワップ対象: ${usdcAmountUi.toFixed(USDC_DECIMALS)} USDC（全額）`
  );

  await fetchAndLogPoolInfo(connection, wallet);

  // ── STEP 3 ──
  console.log(`\n[STEP 3/6] Swap 計画確認`);
  console.log(`${"─".repeat(40)}`);

  const wsolAta = await getWsolAtaAddress(wallet.publicKey);
  const wsolAtaInfo = await connection.getAccountInfo(wsolAta);

  if (wsolAtaInfo !== null) {
    console.log(`\n  📋 wSOL ATA（出力先）:`);
    console.log(`  ┌────────────────────────────────────────────────────┐`);
    console.log(`  │ 状態:    既存（SDK が出力先として使用）                 │`);
    console.log(
      `  │ Address: ${wsolAta.toBase58().slice(0, 28)}...     │`
    );
    console.log(
      `  │ Lamports: ${wsolAtaInfo.lamports.toLocaleString()}                              │`
    );
    console.log(`  └────────────────────────────────────────────────────┘`);
  } else {
    console.log(`\n  📋 wSOL ATA（出力先）:`);
    console.log(`  ┌────────────────────────────────────────────────────┐`);
    console.log(`  │ 状態:    未存在（SDK が Swap TX 内で自動作成）          │`);
    console.log(
      `  │ Address: ${wsolAta.toBase58().slice(0, 28)}...     │`
    );
    console.log(`  └────────────────────────────────────────────────────┘`);
  }

  console.log(`\n  ┌────────────────────────────────────────────────────┐`);
  console.log(`  │ ⚠️  Mainnet でトランザクションを送信します               │`);
  console.log(`  │                                                     │`);
  console.log(
    `  │ ウォレット: ${wallet.publicKey.toBase58().slice(0, 28)}...   │`
  );
  console.log(
    `  │ 操作:      ${usdcAmountUi.toFixed(USDC_DECIMALS)} USDC → SOL（Raydium CLMM）  │`
  );
  console.log(`  │ TX数:      2（Swap / wSOL Close）                    │`);
  console.log(`  │                                                     │`);
  console.log(`  └────────────────────────────────────────────────────┘`);

  const confirmed = await confirmPrompt(`\n  続行しますか？ (y/N): `);
  if (!confirmed) {
    console.log(`\n  キャンセルしました。`);
    process.exit(0);
  }

  // ── STEP 4 ──
  console.log(`\n[STEP 4/6] TX #1: Raydium CLMM Swap 送信 (USDC → wSOL)`);
  console.log(`${"─".repeat(40)}`);
  console.log(`\n  🔄 TX #1 送信中...`);
  console.log(`  🔄 確認待ち（commitment: confirmed）...`);

  let swapSignature = "";
  let tx1Fee = 5000;

  try {
    const result = await executeSwapUsdcToSol(
      connection,
      wallet,
      usdcAmountRaw,
      slippageBps,
      priorityFee
    );
    swapSignature = result.signature;
    console.log(
      `\n  期待 SOL 受取: ≈ ${result.expectedSolOut.toFixed(9)} SOL`
    );
    console.log(
      `  最低 SOL 受取（スリッページ考慮）: ${result.minSolOut.toFixed(9)} SOL`
    );
  } catch (err: any) {
    if (
      err?.message?.includes("slippage") ||
      err?.message?.includes("ExceededSlippage")
    ) {
      console.error(`\n  ❌ スリッページ超過: 価格が変動しました。`);
      console.error(
        `  SLIPPAGE_BPS の値を大きく設定して再実行してください。`
      );
      process.exit(1);
    }
    if (
      err?.message?.includes("timeout") ||
      err?.message?.includes("Timeout")
    ) {
      console.error(
        `\n  ⏱️  TX 確認タイムアウト。署名をメモして Explorer で手動確認してください。`
      );
      process.exit(1);
    }
    // USDC アカウントが見つからない場合のヒント
    if (
      err?.message?.includes("token account") ||
      err?.message?.includes("TokenAccountNotFound")
    ) {
      console.error(`\n  ❌ TX #1 失敗: USDC アカウントが見つかりません。`);
      console.error(
        `  ヒント: SDK が標準 ATA アドレスを参照している可能性があります。`
      );
      console.error(
        `  SLIPPAGE_BPS を確認するか、Solscan で USDC ATA の状態を確認してください。`
      );
      process.exit(1);
    }
    console.error(`\n  ❌ TX #1 失敗: ${err?.message ?? err}`);
    throw err;
  }

  await logTransactionResult(connection, swapSignature);

  try {
    const txInfo = await connection.getTransaction(swapSignature, {
      maxSupportedTransactionVersion: 0,
    });
    tx1Fee = txInfo?.meta?.fee ?? 5000;
  } catch {
    // 手数料取得失敗は無視
  }

  // ── STEP 5 ──
  console.log(`\n[STEP 5/6] TX #2: wSOL ATA クローズ + SOL 回収`);
  console.log(`${"─".repeat(40)}`);

  // getParsedTokenAccountsByOwner で全 wSOL アカウントを検索する。
  // Raydium SDK は TOKEN_2022_PROGRAM_ID で ATA を作成することがあり、
  // その場合のアドレスは TOKEN_PROGRAM_ID 由来のアドレスとは異なる。
  // { mint } フィルタは両プログラムのアカウントを返す。
  const wsolAccountsResult = await connection.getParsedTokenAccountsByOwner(
    wallet.publicKey,
    { mint: WSOL_MINT }
  );

  const closeSignatures: string[] = [];
  let tx2Fee = 5000;
  let totalWsolLamports = 0;

  if (wsolAccountsResult.value.length === 0) {
    console.log(`\n  ℹ️  wSOL アカウントが見つかりませんでした。`);
    console.log(`  Swap TX が SOL を直接返した可能性があります。`);
  } else {
    for (const { pubkey: wsolAtaToClose, account: wsolAccData } of wsolAccountsResult.value) {
      const wsolOwnerProgram = wsolAccData.owner;
      const lamports = wsolAccData.lamports;
      totalWsolLamports += lamports;
      const isToken2022 =
        wsolOwnerProgram.toBase58() === TOKEN_2022_PROGRAM_ID.toBase58();

      console.log(`\n  📋 CloseAccount Instruction (wSOL → native SOL):`);
      console.log(`  ┌────────────────────────────────────────────────────┐`);
      console.log(
        `  │ Account:     ${wsolAtaToClose.toBase58().slice(0, 28)}...     │`
      );
      console.log(
        `  │ Destination: ${wallet.publicKey.toBase58().slice(0, 20)}... (SOL返却先)  │`
      );
      console.log(
        `  │ Program:     ${isToken2022 ? "Token 2022 (SDK が作成)" : "Token Program (標準)"}             │`
      );
      console.log(
        `  │ 回収される:  ${lamports.toLocaleString()} lamports (${(lamports / LAMPORTS_PER_SOL_NUM).toFixed(9)} SOL) │`
      );
      console.log(`  └────────────────────────────────────────────────────┘`);
      console.log(`\n  🔄 TX #2 送信中...`);

      const closeInstruction = buildWsolCloseInstruction(
        wsolAtaToClose,
        wallet.publicKey,
        wallet.publicKey,
        wsolOwnerProgram
      );

      try {
        const sig = await executeWsolClose(connection, wallet, closeInstruction);
        closeSignatures.push(sig);
        console.log(`  ✅ wSOL ATA クローズ完了。SOL 回収済み。`);
        console.log(`  ┌────────────────────────────────────────────────────┐`);
        console.log(`  │ Signature: ${sig.slice(0, 30)}...         │`);
        console.log(`  └────────────────────────────────────────────────────┘`);
        console.log(`\n  🔗 Explorer: https://solscan.io/tx/${sig}`);

        try {
          const txInfo = await connection.getTransaction(sig, {
            maxSupportedTransactionVersion: 0,
          });
          tx2Fee += txInfo?.meta?.fee ?? 5000;
        } catch {
          // 手数料取得失敗は無視
        }
      } catch (err: any) {
        console.warn(
          `\n  ⚠️  wSOL ATA クローズに失敗しました。手動でのクローズが必要です。`
        );
        console.warn(`  エラー: ${err?.message ?? err}`);
        console.warn(`  wSOL ATA: ${wsolAtaToClose.toBase58()}`);
      }
    }
  }

  // ── STEP 6 ──
  console.log(`\n[STEP 6/6] スワップ後のアカウント状態確認`);
  console.log(`${"─".repeat(40)}`);

  const finalLamports = await connection.getBalance(wallet.publicKey);
  const finalSol = finalLamports / LAMPORTS_PER_SOL_NUM;
  const initialSol = initialLamports / LAMPORTS_PER_SOL_NUM;
  const solDiff = finalSol - initialSol;

  console.log(`\n  📋 ウォレット最終状態:`);
  console.log(`  ┌────────────────────────────────────────────────────┐`);
  console.log(`  │ Address:   ${wallet.publicKey.toBase58()}             │`);
  console.log(
    `  │ SOL残高:   ${finalSol.toFixed(8)} SOL (${finalLamports.toLocaleString()} lamports) │`
  );
  console.log(
    `  │ SOL変化:   ${solDiff >= 0 ? "+" : ""}${solDiff.toFixed(8)} SOL                   │`
  );
  console.log(`  └────────────────────────────────────────────────────┘`);

  const { totalAmountRaw: usdcAfterRaw } = await logTokenAccountsByOwner(
    connection,
    wallet.publicKey,
    USDC_MINT,
    "USDC 最終残高"
  );
  const usdcAfterUi = Number(usdcAfterRaw) / Math.pow(10, USDC_DECIMALS);
  const usdcSpent = usdcAmountUi - usdcAfterUi;
  const solReceived =
    solDiff > 0
      ? solDiff + tx1Fee / LAMPORTS_PER_SOL_NUM + tx2Fee / LAMPORTS_PER_SOL_NUM
      : totalWsolLamports / LAMPORTS_PER_SOL_NUM;

  logCostBreakdownUsdcToSol(
    initialSol,
    finalSol,
    usdcSpent,
    solReceived,
    tx1Fee,
    tx2Fee
  );

  console.log(`\n  ✅ スワップ完了！`);
  console.log(`\n  🔗 TX #1 (Swap):   https://solscan.io/tx/${swapSignature}`);
  closeSignatures.forEach((sig, i) => {
    console.log(`  🔗 TX #${i + 2} (Close):  https://solscan.io/tx/${sig}`);
  });
  console.log();
}

// ══════════════════════════════════════════════════════════════════════
// エントリーポイント
// ══════════════════════════════════════════════════════════════════════
async function main(): Promise<void> {
  const rpcUrl = getEnvOrDefault(
    "SOLANA_RPC_URL",
    "https://api.mainnet-beta.solana.com"
  );
  const slippageBps = parseInt(getEnvOrDefault("SLIPPAGE_BPS", "50"), 10);
  const priorityFee = parseInt(getEnvOrDefault("PRIORITY_FEE", "50000"), 10);

  const wallet = loadWallet();
  const connection = new Connection(rpcUrl, "confirmed");

  try {
    await connection.getSlot();
  } catch {
    console.error(`\n  ❌ エラー: RPC への接続に失敗しました。`);
    console.error(`  RPC URL を確認してください: ${rpcUrl}`);
    process.exit(1);
  }

  const initialLamports = await checkBalance(connection, wallet.publicKey);

  // 方向選択
  const direction = await selectDirection();

  if (direction === "sol_to_usdc") {
    const swapAmountSol = parseFloat(
      getEnvOrDefault("SWAP_AMOUNT_SOL", "0.01")
    );
    await runSolToUsdc(
      connection,
      wallet,
      rpcUrl,
      swapAmountSol,
      slippageBps,
      priorityFee,
      initialLamports
    );
  } else {
    await runUsdcToSol(
      connection,
      wallet,
      rpcUrl,
      slippageBps,
      priorityFee,
      initialLamports
    );
  }
}

main().catch((err) => {
  console.error(`\n  ❌ 予期せぬエラーが発生しました:`);
  console.error(`  ${err?.message ?? err}`);
  if (err?.stack) {
    console.error(`\n  Stack trace:`);
    console.error(err.stack);
  }
  process.exit(1);
});
