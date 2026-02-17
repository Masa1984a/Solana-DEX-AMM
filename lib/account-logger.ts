import {
  Connection,
  PublicKey,
  LAMPORTS_PER_SOL,
  TransactionInstruction,
} from "@solana/web3.js";
import { getAccount, getMint } from "@solana/spl-token";
import { LAMPORTS_PER_SOL_NUM, USDC_DECIMALS } from "./constants";

const LINE = "─".repeat(52);
const BOX_TOP = "┌" + "─".repeat(52) + "┐";
const BOX_BTM = "└" + "─".repeat(52) + "┘";

function boxLine(content: string): string {
  const padded = content.padEnd(52);
  return `│ ${padded} │`;
}

function shortenAddress(addr: string, len = 8): string {
  if (addr.length <= len * 2 + 3) return addr;
  return `${addr.slice(0, len)}...${addr.slice(-4)}`;
}

export async function logWalletInfo(
  connection: Connection,
  publicKey: PublicKey
): Promise<number> {
  const lamports = await connection.getBalance(publicKey);
  const sol = lamports / LAMPORTS_PER_SOL;

  console.log(`\n  📋 ウォレット情報:`);
  console.log(`  ${BOX_TOP}`);
  console.log(`  ${boxLine(`Address:   ${publicKey.toBase58()}`)}`);
  console.log(
    `  ${boxLine(`SOL残高:   ${sol.toFixed(8)} SOL (${lamports.toLocaleString()} lamports)`)}`
  );
  console.log(
    `  ${boxLine(`Owner:     System Program (${shortenAddress("11111111111111111111111111111111")})}`)}`
  );
  console.log(`  ${BOX_BTM}`);

  return lamports;
}

export async function logTokenAccountInfo(
  connection: Connection,
  ataAddress: PublicKey,
  label: string,
  decimals = USDC_DECIMALS
): Promise<void> {
  console.log(`\n  📋 ${label}:`);
  console.log(`  ${BOX_TOP}`);

  try {
    const account = await getAccount(connection, ataAddress);
    const amount = Number(account.amount) / Math.pow(10, decimals);

    console.log(`  ${boxLine(`状態:      存在する`)}`);
    console.log(`  ${boxLine(`Address:   ${ataAddress.toBase58()}`)}`);
    console.log(
      `  ${boxLine(`Owner:     ${shortenAddress(account.owner.toBase58())}`)}`
    );
    console.log(`  ${boxLine(`Mint:      ${account.mint.toBase58()}`)}`);
    console.log(`  ${boxLine(`Amount:    ${amount.toFixed(decimals)} (raw: ${account.amount})`)}`);
    console.log(
      `  ${boxLine(`Authority: ${account.owner.toBase58()}`)}`
    );
  } catch {
    console.log(`  ${boxLine(`状態:      存在しない（新規作成が必要）`)}`);
    console.log(`  ${boxLine(`Address:   ${ataAddress.toBase58()}`)}`);
    console.log(`  ${boxLine(`Amount:    0`)}`);
  }

  console.log(`  ${BOX_BTM}`);
}

export async function logTokenAccountInfoByAddress(
  connection: Connection,
  ataAddress: PublicKey,
  label: string,
  decimals = USDC_DECIMALS
): Promise<{ exists: boolean; amount: bigint }> {
  console.log(`\n  📋 ${label}:`);
  console.log(`  ${BOX_TOP}`);

  try {
    const account = await getAccount(connection, ataAddress);
    const amount = Number(account.amount) / Math.pow(10, decimals);

    console.log(`  ${boxLine(`状態:      存在する`)}`);
    console.log(`  ${boxLine(`Address:   ${ataAddress.toBase58()}`)}`);
    console.log(
      `  ${boxLine(`Owner:     Token Program (${shortenAddress(account.owner.toBase58())})}`)}`
    );
    console.log(`  ${boxLine(`Mint:      ${account.mint.toBase58()}`)}`);
    console.log(
      `  ${boxLine(`Amount:    ${amount.toFixed(decimals)} (raw: ${account.amount})`)} `
    );
    console.log(
      `  ${boxLine(`Authority: ${account.owner.toBase58()}`)}`
    );
    console.log(`  ${BOX_BTM}`);
    return { exists: true, amount: account.amount };
  } catch {
    console.log(`  ${boxLine(`状態:      存在しない（新規作成が必要）`)}`);
    console.log(`  ${boxLine(`Address:   ${ataAddress.toBase58()}`)}`);
    console.log(`  ${BOX_BTM}`);
    return { exists: false, amount: BigInt(0) };
  }
}

/**
 * ウォレットが持つ特定ミントの全トークンアカウントを検索してログ表示する。
 * SDK が計算するアドレスとコードが計算するアドレスが異なる場合でも正しく残高を表示できる。
 */
export async function logTokenAccountsByOwner(
  connection: Connection,
  owner: PublicKey,
  mint: PublicKey,
  label: string,
  decimals = USDC_DECIMALS
): Promise<{ exists: boolean; totalAmountRaw: bigint }> {
  const result = await connection.getParsedTokenAccountsByOwner(owner, { mint });

  console.log(`\n  📋 ${label}:`);
  console.log(`  ${BOX_TOP}`);

  if (result.value.length === 0) {
    console.log(`  ${boxLine(`状態:      存在しない（受取なし）`)}`);
    console.log(`  ${boxLine(`Mint:      ${shortenAddress(mint.toBase58())}`)}`);
    console.log(`  ${BOX_BTM}`);
    return { exists: false, totalAmountRaw: BigInt(0) };
  }

  let totalAmountRaw = BigInt(0);
  for (const { pubkey, account } of result.value) {
    const info = (account.data as any).parsed.info;
    const amountRaw = BigInt(info.tokenAmount.amount as string);
    const amountUi = Number(amountRaw) / Math.pow(10, decimals);
    totalAmountRaw += amountRaw;

    console.log(`  ${boxLine(`状態:      存在する`)}`);
    console.log(`  ${boxLine(`Address:   ${pubkey.toBase58()}`)}`);
    console.log(`  ${boxLine(`Amount:    ${amountUi.toFixed(decimals)} USDC (raw: ${amountRaw})`)}`);
  }
  console.log(`  ${BOX_BTM}`);

  return { exists: true, totalAmountRaw };
}

export function logInstructions(instructions: TransactionInstruction[]): void {
  console.log(`\n  📋 構築された Instructions:`);
  console.log(`  ${BOX_TOP}`);

  instructions.forEach((ix, i) => {
    const programStr = shortenAddress(ix.programId.toBase58());
    console.log(`  ${boxLine(`#${i + 1} Program: ${ix.programId.toBase58()}`)}`);
    console.log(
      `  ${boxLine(`     Accounts: ${ix.keys.length}個, Data: ${ix.data.length} bytes`)}`
    );
    ix.keys.slice(0, 4).forEach((key, ki) => {
      const role = key.isSigner ? "[署名者]" : key.isWritable ? "[書込可]" : "[読取]";
      console.log(
        `  ${boxLine(`     [${ki}] ${role} ${shortenAddress(key.pubkey.toBase58())}`)}`
      );
    });
    if (ix.keys.length > 4) {
      console.log(`  ${boxLine(`     ... 他 ${ix.keys.length - 4} アカウント`)}`);
    }
    if (i < instructions.length - 1) {
      console.log(`  ${boxLine(`     `)}`);
    }
  });

  console.log(`  ${BOX_BTM}`);
}

export async function logTransactionResult(
  connection: Connection,
  signature: string
): Promise<void> {
  const result = await connection.getTransaction(signature, {
    maxSupportedTransactionVersion: 0,
  });
  const fee = result?.meta?.fee ?? 0;
  const slot = result?.slot ?? 0;

  console.log(`\n  ✅ トランザクション成功！`);
  console.log(`  ${BOX_TOP}`);
  console.log(`  ${boxLine(`Signature: ${signature.slice(0, 44)}...`)}`);
  console.log(`  ${boxLine(`           ${signature.slice(44)}`)}`);
  console.log(`  ${boxLine(`Slot:      ${slot.toLocaleString()}`)}`);
  console.log(`  ${boxLine(`Fee:       ${fee.toLocaleString()} lamports`)}`);
  console.log(`  ${boxLine(`Explorer:  https://solscan.io/tx/${signature.slice(0, 20)}...`)}`);
  console.log(`  ${BOX_BTM}`);
  console.log(`\n  🔗 Full Explorer URL:`);
  console.log(`     https://solscan.io/tx/${signature}`);
}

export function logCostBreakdownUsdcToSol(
  solBefore: number,
  solAfter: number,
  usdcSpent: number,
  solReceived: number,
  tx1Fee: number,
  tx2Fee: number
): void {
  const tx1FeeSol = tx1Fee / LAMPORTS_PER_SOL_NUM;
  const tx2FeeSol = tx2Fee / LAMPORTS_PER_SOL_NUM;
  const totalFee = tx1FeeSol + tx2FeeSol;
  const effectiveRate = usdcSpent > 0 ? usdcSpent / solReceived : 0;

  console.log(`\n  📋 コスト内訳:`);
  console.log(`  ${BOX_TOP}`);
  console.log(`  ${boxLine(`スワップ USDC:            ${usdcSpent.toFixed(6)} USDC`)}`);
  console.log(`  ${boxLine(`受取 SOL:                 ${solReceived.toFixed(9)} SOL`)}`);
  console.log(`  ${boxLine(`TX手数料 #1（Swap）:      ${tx1FeeSol.toFixed(8)} SOL`)}`);
  console.log(`  ${boxLine(`TX手数料 #2（Close）:     ${tx2FeeSol.toFixed(8)} SOL`)}`);
  console.log(`  ${boxLine("─".repeat(45))}`);
  console.log(`  ${boxLine(`SOL増減:                  +${(solAfter - solBefore).toFixed(8)} SOL`)}`);
  console.log(`  ${boxLine(`実効レート:               1 SOL ≈ ${effectiveRate.toFixed(2)} USDC`)}`);
  console.log(`  ${BOX_BTM}`);
}

export function logCostBreakdown(
  solBefore: number,
  solAfter: number,
  usdcReceived: number,
  usdcAtaCreated: boolean,
  tx1Fee: number,
  tx2Fee: number,
  tx3Fee: number
): void {
  const swapSol = 0.01;
  const usdcAtaRent = usdcAtaCreated ? 0.00203928 : 0;
  const tx1FeeSol = tx1Fee / LAMPORTS_PER_SOL_NUM;
  const tx2FeeSol = tx2Fee / LAMPORTS_PER_SOL_NUM;
  const tx3FeeSol = tx3Fee / LAMPORTS_PER_SOL_NUM;
  const totalCost = swapSol + usdcAtaRent + tx1FeeSol + tx2FeeSol + tx3FeeSol;
  const effectiveRate = usdcReceived > 0 ? usdcReceived / swapSol : 0;

  console.log(`\n  📋 コスト内訳:`);
  console.log(`  ${BOX_TOP}`);
  console.log(`  ${boxLine(`スワップ用 WSOL:          ${swapSol.toFixed(8)} SOL`)}`);
  console.log(
    `  ${boxLine(`USDC ATA rent:           ${usdcAtaRent.toFixed(8)} SOL${usdcAtaCreated ? "（初回のみ）" : "（既存のため不要）"}`)}`
  );
  console.log(`  ${boxLine(`wSOL ATA rent:           0.00000000 SOL（回収済み）`)}`);
  console.log(`  ${boxLine(`TX手数料 #1（wSOL設定）:  ${tx1FeeSol.toFixed(8)} SOL`)}`);
  console.log(`  ${boxLine(`TX手数料 #2（Swap）:      ${tx2FeeSol.toFixed(8)} SOL`)}`);
  console.log(`  ${boxLine(`TX手数料 #3（Close）:     ${tx3FeeSol.toFixed(8)} SOL`)}`);
  console.log(`  ${boxLine("─".repeat(45))}`);
  console.log(`  ${boxLine(`SOL消費合計:              ${totalCost.toFixed(8)} SOL`)}`);
  console.log(`  ${boxLine(`USDC受取:                ${usdcReceived.toFixed(6)} USDC`)}`);
  console.log(`  ${boxLine(`実効レート:               1 SOL ≈ ${effectiveRate.toFixed(2)} USDC`)}`);
  console.log(`  ${BOX_BTM}`);
}
