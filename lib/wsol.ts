import {
  Connection,
  PublicKey,
  Keypair,
  SystemProgram,
  TransactionInstruction,
  LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import {
  createAssociatedTokenAccountInstruction,
  createSyncNativeInstruction,
  createCloseAccountInstruction,
  getAssociatedTokenAddress,
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { WSOL_MINT, TOKEN_ACCOUNT_RENT_LAMPORTS, LAMPORTS_PER_SOL_NUM } from "./constants";

/**
 * wSOL ATA のアドレスを導出する
 */
export async function getWsolAtaAddress(owner: PublicKey): Promise<PublicKey> {
  return getAssociatedTokenAddress(WSOL_MINT, owner);
}

/**
 * wSOL ATA 作成 + SOL 入金 のための Instructions を構築する
 *
 * 処理フロー:
 *   1. CreateAssociatedTokenAccount (wSOL ATA を新規作成)
 *   2. SystemProgram.transfer (SOL を wSOL ATA に送金)
 *   3. SyncNative (lamports → amount を同期)
 */
export async function buildWsolDepositInstructions(
  payer: PublicKey,
  wsolAta: PublicKey,
  lamportsToDeposit: number
): Promise<TransactionInstruction[]> {
  const instructions: TransactionInstruction[] = [];

  // #1 CreateAssociatedTokenAccount
  instructions.push(
    createAssociatedTokenAccountInstruction(
      payer,       // payer
      wsolAta,     // ATA address
      payer,       // owner
      WSOL_MINT,   // mint
      TOKEN_PROGRAM_ID,
      ASSOCIATED_TOKEN_PROGRAM_ID
    )
  );

  // #2 SystemProgram.transfer (SOL → wSOL ATA)
  instructions.push(
    SystemProgram.transfer({
      fromPubkey: payer,
      toPubkey: wsolAta,
      lamports: lamportsToDeposit,
    })
  );

  // #3 SyncNative
  instructions.push(createSyncNativeInstruction(wsolAta, TOKEN_PROGRAM_ID));

  return instructions;
}

/**
 * wSOL ATA の状態をログ出力する（SyncNative の効果説明）
 */
export function logWsolSyncEffect(
  wsolAta: PublicKey,
  lamportsToDeposit: number
): void {
  const total = TOKEN_ACCOUNT_RENT_LAMPORTS + lamportsToDeposit;
  const amount = lamportsToDeposit;

  console.log(`\n  📋 構築された Instructions:`);
  console.log(`  ┌────────────────────────────────────────────────────┐`);
  console.log(`  │ #1 CreateAssociatedTokenAccount                    │`);
  console.log(`  │    Mint:      WSOL (So111...112)                    │`);
  console.log(`  │    ATA:       ${wsolAta.toBase58().slice(0, 20)}...${wsolAta.toBase58().slice(-4)}    │`);
  console.log(`  │                                                     │`);
  console.log(`  │ #2 SystemProgram.Transfer                           │`);
  console.log(`  │    Amount:    ${lamportsToDeposit.toLocaleString()} lamports (${(lamportsToDeposit / LAMPORTS_PER_SOL_NUM).toFixed(3)} SOL)   │`);
  console.log(`  │                                                     │`);
  console.log(`  │ #3 SyncNative                                       │`);
  console.log(`  │    Account:   ${wsolAta.toBase58().slice(0, 20)}...                │`);
  console.log(`  │                                                     │`);
  console.log(`  │    💡 SyncNative の効果:                              │`);
  console.log(`  │    lamports = rent(${TOKEN_ACCOUNT_RENT_LAMPORTS.toLocaleString()}) + deposit(${lamportsToDeposit.toLocaleString()}) │`);
  console.log(`  │             = ${total.toLocaleString()}                              │`);
  console.log(`  │    → amount = lamports - rent = ${amount.toLocaleString()}            │`);
  console.log(`  │    → Token Program が ${(amount / LAMPORTS_PER_SOL_NUM).toFixed(3)} WSOL として認識    │`);
  console.log(`  └────────────────────────────────────────────────────┘`);
}

/**
 * 既存の wSOL ATA への SOL 追加入金のための Instructions を構築する
 * ATA が既に存在する場合に使用（CreateATA はスキップ）
 *
 * 処理フロー:
 *   1. SystemProgram.transfer (SOL を wSOL ATA に送金)
 *   2. SyncNative (lamports → amount を同期)
 */
export function buildWsolTopupInstructions(
  payer: PublicKey,
  wsolAta: PublicKey,
  lamportsToDeposit: number
): TransactionInstruction[] {
  return [
    SystemProgram.transfer({
      fromPubkey: payer,
      toPubkey: wsolAta,
      lamports: lamportsToDeposit,
    }),
    createSyncNativeInstruction(wsolAta, TOKEN_PROGRAM_ID),
  ];
}

/**
 * wSOL ATA クローズのための Instruction を構築する
 *
 * programId: アカウントを所有するトークンプログラム。
 *   getAccountInfo().owner で確認してから渡すこと。
 *   SDK が TOKEN_2022_PROGRAM_ID でアカウントを作成した場合は
 *   TOKEN_PROGRAM_ID（デフォルト）では InvalidAccountData になる。
 */
export function buildWsolCloseInstruction(
  wsolAta: PublicKey,
  destination: PublicKey,
  authority: PublicKey,
  programId: PublicKey = TOKEN_PROGRAM_ID
): TransactionInstruction {
  return createCloseAccountInstruction(
    wsolAta,
    destination,
    authority,
    [],
    programId
  );
}
