import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import * as fs from "fs";
import * as path from "path";
import { MIN_SOL_BALANCE, LAMPORTS_PER_SOL_NUM } from "./constants";

const WALLET_FILE = path.join(process.cwd(), "dev-wallet.json");

/**
 * dev-wallet.json から Keypair を読み込む
 */
export function loadWallet(): Keypair {
  if (!fs.existsSync(WALLET_FILE)) {
    console.error(`\n  ❌ エラー: dev-wallet.json が見つかりません。`);
    console.error(`\n  開発用ウォレットを作成してください:`);
    console.error(`     solana-keygen new --outfile dev-wallet.json`);
    console.error(`\n  作成後、少額の SOL を送金してください（最低 0.05 SOL 推奨）。`);
    process.exit(1);
  }

  try {
    const raw = fs.readFileSync(WALLET_FILE, "utf-8");
    const secretKey = Uint8Array.from(JSON.parse(raw));
    return Keypair.fromSecretKey(secretKey);
  } catch (err) {
    console.error(`\n  ❌ エラー: dev-wallet.json の読み込みに失敗しました。`);
    console.error(`  ファイルが正しい形式か確認してください（JSON配列の秘密鍵）。`);
    process.exit(1);
  }
}

/**
 * SOL 残高を確認し、不足時は終了する
 */
export async function checkBalance(
  connection: Connection,
  publicKey: PublicKey
): Promise<number> {
  const lamports = await connection.getBalance(publicKey);
  const sol = lamports / LAMPORTS_PER_SOL_NUM;

  if (sol < MIN_SOL_BALANCE) {
    console.error(`\n  ❌ エラー: SOL 残高が不足しています。`);
    console.error(`  現在残高: ${sol.toFixed(8)} SOL`);
    console.error(`  最低必要: ${MIN_SOL_BALANCE} SOL`);
    console.error(`\n  Phantom 等のウォレットから ${publicKey.toBase58()} へ送金してください。`);
    process.exit(1);
  }

  return lamports;
}

/**
 * readline を使った y/N 確認プロンプト
 */
export async function confirmPrompt(message: string): Promise<boolean> {
  const readline = await import("readline");
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    rl.question(message, (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase() === "y");
    });
  });
}
