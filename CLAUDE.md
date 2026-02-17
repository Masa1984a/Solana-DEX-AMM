# CLAUDE.md - Solana DEX AMM Swap MVP

このファイルは Claude Code がプロジェクトを理解・修正しやすくするためのガイドです。

---

## プロジェクト概要

**目的**: Solana Mainnet 上で SOL ↔ USDC スワップを TypeScript CLI で実行する学習用MVP
**プロトコル**: Raydium CLMM (Concentrated Liquidity Market Maker)
**実行**: `npx tsx swap.ts`（起動後にスワップ方向を選択）

---

## ディレクトリ構成と各ファイルの役割

```
swap.ts                 # エントリーポイント。方向選択後に runSolToUsdc / runUsdcToSol を呼ぶ
lib/
  constants.ts          # Program ID・Mint Address・数値定数。変更が最も少ない
  wallet.ts             # dev-wallet.json からの Keypair 読み込みと残高確認
  wsol.ts               # wSOL ATA の作成 (Instructions 構築) とクローズ
  swap-executor.ts      # Raydium SDK 呼び出し。最も複雑。変更時は型定義を参照
  account-logger.ts     # コンソールへのボックス形式ログ出力ユーティリティ
dev-wallet.json         # ⚠️ .gitignore 済み。存在しない場合は生成手順を案内
.env                    # ⚠️ .gitignore 済み。.env.example を参照
```

---

## 環境変数（.env）

```env
SOLANA_RPC_URL=https://api.mainnet-beta.solana.com
SWAP_AMOUNT_SOL=0.01   # SOL → USDC 方向でのみ使用
SLIPPAGE_BPS=50
PRIORITY_FEE=50000
```

未設定時はデフォルト値で動作しワーニングを出す。`.env.example` が参照元。

---

## 処理フロー

### SOL → USDC（8ステップ）

| STEP | 内容 | TX |
|---|---|---|
| 1 | 初期化・ウォレット確認 | - |
| 2 | スワップ前アカウント確認・プール情報取得 | - |
| 3 | TX #1: wSOL ATA 作成 + SOL 入金 + SyncNative | TX #1 |
| 4 | Swap Instruction 構築（ログ表示のみ） | - |
| 5 | TX #2: Raydium CLMM Swap（wSOL → USDC） | TX #2 |
| 6 | TX #3: wSOL ATA クローズ + rent 回収 | TX #3 |
| 7 | スワップ後アカウント状態確認・コスト表示 | - |
| 8 | **TX #統合: 非標準 USDC ATA → 標準 ATA への統合**（Phantom/Solflare 対応） | TX #統合 |

### USDC → SOL（6ステップ）

| STEP | 内容 | TX |
|---|---|---|
| 1 | 初期化・ウォレット確認 | - |
| 2 | USDC 残高確認（USDC=0 かつ残存 wSOL あり → クローズのみモードへ） | - |
| 3 | Swap 計画確認・確認プロンプト | - |
| 4 | TX #1: Raydium CLMM Swap（USDC → wSOL） | TX #1 |
| 5 | TX #2: wSOL ATA クローズ → native SOL 回収 | TX #2 |
| 6 | スワップ後アカウント状態確認・コスト表示 | - |

### 残存 wSOL クローズのみモード（runWsolCloseOnly）

USDC=0 だが前回スワップで wSOL が残っている場合に自動で移行。
`getParsedTokenAccountsByOwner` で全 wSOL アカウントを検索し、各アカウントを正しい
プログラム ID でクローズして native SOL を回収する。

---

## Raydium SDK v2 CLMM Swap の実装パターン

**ファイル**: `lib/swap-executor.ts`

SDK の API は変更が頻繁なため、型定義ファイルで実際のシグネチャを確認すること:
```
node_modules/@raydium-io/raydium-sdk-v2/lib/raydium-d17571a9.d.ts  # Clmm クラス (line 254~)
node_modules/@raydium-io/raydium-sdk-v2/lib/raydium/clmm/utils/pool.d.ts  # PoolUtils
node_modules/@raydium-io/raydium-sdk-v2/lib/api-f871a7d4.d.ts  # ClmmKeys, MakeTxData
```

### 確認済みの正しいAPI呼び出し順序

```typescript
// Step 1: SDK 初期化
const raydium = await Raydium.load({ connection, owner, cluster: "mainnet", ... });

// Step 2: プール情報 + tick データを RPC から一括取得
const { poolInfo, poolKeys, computePoolInfo, tickData } =
  await raydium.clmm.getPoolInfoFromRpc(poolId.toBase58());

// Step 3: 出力量と必要な tick 配列を計算
const epochInfo = await connection.getEpochInfo();
const result = PoolUtils.computeAmountOut({
  poolInfo: computePoolInfo,
  tickArrayCache: tickData[poolId.toBase58()],
  baseMint: WSOL_MINT,   // SOL→USDC の場合。USDC→SOL の場合は USDC_MINT
  epochInfo,
  amountIn: new BN(lamports),   // BN 型（bn.js）
  slippage: bps / 10_000,       // 0.005 = 50BPS
  priceLimit: new Decimal("0"), // Decimal 型（decimal.js パッケージ）
  catchLiquidityInsufficient: false,
});
// result.amountOut.amount: BN
// result.minAmountOut.amount: BN
// result.remainingAccounts: PublicKey[]

// Step 4: Swap instruction を構築
const swapData = await raydium.clmm.swap({
  poolInfo, poolKeys,
  inputMint: WSOL_MINT,           // SOL→USDC の場合。USDC→SOL は USDC_MINT
  amountIn: new BN(lamports),
  amountOutMin: result.minAmountOut.amount,
  priceLimit: new Decimal("0"),
  observationId: new PublicKey(poolKeys.observationId), // string → PublicKey 変換必須
  ownerInfo: { useSOLBalance: false },
  remainingAccounts: result.remainingAccounts,
  associatedOnly: false,
  checkCreateATAOwner: true,      // SDK が出力 ATA を必要に応じて作成
  txVersion: TxVersion.LEGACY,   // enum 値。"LEGACY" の文字列ではない
  computeBudgetConfig: { units: 400_000, microLamports: priorityFee },
});

// Step 5: SDK ビルダーから instructions を取り出す
const sdkInstructions = swapData.builder.AllTxData.instructions;
// execute() の戻り値は { txId: string }（signature プロパティは存在しない）
```

### よくある型エラーと対処

| エラー | 原因 | 対処 |
|---|---|---|
| `Decimal is not exported` | Raydium SDK は Decimal を再エクスポートしない | `import Decimal from "decimal.js"` |
| `Type 'string' is not assignable to TxVersion` | 文字列リテラルを渡している | `TxVersion.LEGACY`（enum）を使う |
| `Property 'transactions' does not exist` | Legacy では `transaction`（単数形） | `swapData.transaction` または `swapData.builder.AllTxData.instructions` |
| `Property 'signature' does not exist` | execute の戻り値は `txId` | `const { txId } = await execute()` |
| BN.js に型定義がない | `@types/bn.js` が未インストール | `npm i -D @types/bn.js` |

---

## トランザクション構成詳細

### SOL → USDC: TX #1（wSOL セットアップ）
```
1. CreateAssociatedTokenAccount (wSOL ATA)  ※未存在時のみ
2. SystemProgram.Transfer (SOL → wSOL ATA)
3. SyncNative (lamports → amount 同期)
```
wSOL ATA が既存かつ残高十分な場合はこの TX をスキップ。

### SOL → USDC: TX #2（メインスワップ）
```
1. SetComputeUnitLimit      ← SDK が付与
2. SetComputeUnitPrice      ← SDK が付与
3. CreateATA (USDC) ※未存在時のみ ← checkCreateATAOwner: true で SDK が自動付与
4. Raydium CLMM Swap_v2
```

**なぜ TX を分ける必要があるか**: `raydium.clmm.swap()` 呼び出し時に SDK がオンチェーンで
wSOL ATA を参照する。まだ存在しない場合は `user do not have token account` エラーになる。
TX #1 で wSOL ATA を確認済みにしてから TX #2 を呼ぶ必要がある。

### SOL → USDC: TX #3（wSOL クローズ）
```
1. CloseAccount (wSOL ATA → rent 返却)
```

### SOL → USDC: TX #統合（USDC 標準 ATA への統合）
```
1. SetComputeUnitLimit / SetComputeUnitPrice
2. CreateATA (標準 USDC ATA) ※未存在時のみ
3. Transfer (非標準 USDC ATA → 標準 USDC ATA)
4. CloseAccount (非標準 USDC ATA → rent 回収)
```

**なぜ必要か**: Raydium SDK は `associatedOnly: false` のため、出力 USDC ATA を
標準アドレス（TOKEN_PROGRAM_ID ベースの PDA）ではない非標準アドレスに作成することがある。
Phantom/Solflare/Jupiter は標準 ATA を数学的に導出して入力に使うため、
非標準 ATA に残高があっても残高 0 として扱われスワップに失敗する。

### USDC → SOL: TX #1（メインスワップ）
```
1. SetComputeUnitLimit / SetComputeUnitPrice  ← SDK が付与
2. CreateATA (wSOL) ※未存在時のみ             ← SDK が自動付与
3. Raydium CLMM Swap_v2 (USDC → wSOL)
```

### USDC → SOL: TX #2（wSOL クローズ）
```
1. CloseAccount (wSOL ATA → native SOL 回収)
```
**注意**: SDK が wSOL を作成するアドレスは毎回異なる可能性がある（非標準アドレス）。
`getAccountInfo(標準アドレス)` ではなく `getParsedTokenAccountsByOwner({ mint: WSOL_MINT })`
で全 wSOL アカウントを検索してからクローズすること。

---

## wSOL / USDC アカウントの「標準」vs「非標準」問題

### ATA アドレスの決まり方
```
ATA = PDA([owner, tokenProgramId, mint], AssociatedTokenProgram)
```
`tokenProgramId` が異なると ATA アドレスも変わる。

| tokenProgramId | アドレス | 呼び方 |
|---|---|---|
| `TOKEN_PROGRAM_ID` (Tokenkeg...) | 通常 Phantom/Jupiter が参照するアドレス | 標準 ATA |
| `TOKEN_2022_PROGRAM_ID` (TokenzQ...) | 別アドレス | 非標準 ATA |
| その他（Raydium が選んだアドレス） | さらに別アドレス | 非標準 ATA |

### 対処パターン
- wSOL クローズ時: `getParsedTokenAccountsByOwner({ mint: WSOL_MINT })` で実際のアドレスを取得し、
  `account.owner`（プログラム ID）を `buildWsolCloseInstruction` の `programId` に渡す
- USDC 統合時: `executeConsolidateUsdc()` が非標準 → 標準への Transfer と CloseAccount を実行

---

## TX 送信方式（WebSocket 非使用）

Alchemy 等 `signatureSubscribe`（WebSocket）非対応の RPC でも動作するよう、
全 TX は `sendAndConfirmWithPolling`（HTTP ポーリング）で送信している。

```typescript
// lib/swap-executor.ts 内の実装
async function sendAndConfirmWithPolling(connection, tx, signers, timeoutMs = 90_000) {
  // sendRawTransaction → getSignatureStatus を 3 秒おきにポーリング
  // confirmed または finalized になったら return sig
}
```

SDK の `execute({ sendAndConfirm: true })` は使用しない。
代わりに `swapData.builder.AllTxData.instructions` を取り出して手動で TX を構築・送信する。

---

## ログフォーマット

`account-logger.ts` が提供するボックス形式ログの書き方:

```
[STEP X/8] ステップ名
────────────────────────
  📋 ラベル:
  ┌──────────────────────────────────────────────────┐
  │ Key:   Value                                      │
  └──────────────────────────────────────────────────┘
  ✅ 結果メッセージ
```

新しいログを追加する際は `account-logger.ts` の既存関数を参考に、
`boxLine(content)` を使って行を揃えること（max 52 文字）。

---

## 型チェック

```bash
npx tsc --noEmit   # エラーがゼロになることを確認してから実行
```

---

## 依存パッケージのメモ

| パッケージ | 用途 | 注意 |
|---|---|---|
| `@raydium-io/raydium-sdk-v2` | CLMM swap | API 変更が頻繁。型定義で確認 |
| `@solana/web3.js` | Connection / Transaction / Keypair 等 | v1 系（v2 と混同しない） |
| `@solana/spl-token` | ATA 作成・SyncNative・CloseAccount・Transfer | |
| `bn.js` | BN 型（Raydium SDK が要求） | `@types/bn.js` も必要 |
| `decimal.js` | Decimal 型（PoolUtils.computeAmountOut が要求） | |
| `dotenv` | .env 読み込み | |

---

## セキュリティ

- `dev-wallet.json` と `.env` は絶対にコミットしない（.gitignore 済み）
- ログに秘密鍵を出力しない（公開鍵のみ）
- Mainnet 送信前の確認プロンプト（`swap.ts` 内）を削除しない
- 1 SOL 以上のスワップ時の追加確認も維持する

---

## よくある修正作業

### RPC URL を変更したい
→ `.env` の `SOLANA_RPC_URL` を変更（Helius / QuickNode 等）

### スワップ量・スリッページを変更したい
→ `.env` の `SWAP_AMOUNT_SOL` / `SLIPPAGE_BPS` を変更

### プールアドレスを変更したい
→ `lib/constants.ts` の `SOL_USDC_POOL_ID` を変更

### Raydium SDK のバージョンが上がってエラーになった
→ `node_modules/@raydium-io/raydium-sdk-v2/lib/raydium-d17571a9.d.ts` の
   `Clmm` クラス（`declare class Clmm`）の `swap` メソッドシグネチャを確認する

### wSOL CloseAccount で `InvalidAccountData` が出る
→ `getAccountInfo(標準アドレス)` ではなく `getParsedTokenAccountsByOwner({ mint: WSOL_MINT })`
   で実際のアドレスを取得し、`account.owner` を `programId` に渡してクローズする

### Phantom/Solflare で USDC → SOL スワップが失敗する
→ USDC が非標準 ATA にある可能性。`npx tsx swap.ts` → `[1] SOL → USDC` を実行すると
   STEP 8 の統合 TX が自動的に非標準 → 標準に移動する
