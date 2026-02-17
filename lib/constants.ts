import { PublicKey } from "@solana/web3.js";

// ── Program IDs ──
export const RAYDIUM_CLMM_PROGRAM_ID = new PublicKey(
  "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK"
);
export const TOKEN_PROGRAM_ID_STR = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const ASSOCIATED_TOKEN_PROGRAM_ID_STR =
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const SYSTEM_PROGRAM_ID_STR = "11111111111111111111111111111111";

// ── Token Mint Addresses ──
export const WSOL_MINT = new PublicKey(
  "So11111111111111111111111111111111111111112"
);
export const USDC_MINT = new PublicKey(
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
);

// ── Raydium CLMM Pool（SOL-USDC）──
// 注意: プールアドレスは Raydium SDK のプール検索機能で取得するのが望ましい。
// 以下は参考値（実装時にSDKから動的取得を推奨）
export const SOL_USDC_POOL_ID = new PublicKey(
  "8sLbNZoA1cfnvMJLPfp98ZLAnFSYCFApfJKMbiXNLwxj"
);

// ── Rent exemption for Token Account ──
export const TOKEN_ACCOUNT_RENT_LAMPORTS = 2_039_280;

// ── Minimum SOL balance required ──
export const MIN_SOL_BALANCE = 0.01;

// ── SOL decimals ──
export const LAMPORTS_PER_SOL_NUM = 1_000_000_000;

// ── USDC decimals ──
export const USDC_DECIMALS = 6;
