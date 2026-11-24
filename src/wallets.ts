import type { Config } from './config.ts';

/**
 * One wallet the bot copies, with its own sizing.
 *  - tiers / mults: whale_tier cutoffs and multipliers for this wallet (flat = no cutoffs, one multiplier of 1).
 *  - scale: multiplies every bet from this wallet (0.5 = half the normal size while it is unproven).
 */
export interface WalletCfg {
  name: string;
  address: string; // lower case
  tiers: number[];
  mults: number[];
  scale: number;
  leagues: string[]; // only copy these leagues for this wallet (empty = the global LEAGUES setting)
  primary: boolean;
}

const ADDR = /^0x[0-9a-fA-F]{40}$/;

/**
 * EXTRA_WALLETS: more wallets to copy, separated by ";". Each is name:address:cutoffs:scale:leagues
 *   cutoffs = "flat" (same size for every bet) or tier cutoffs like 1500,3000 (uses TIER_MULTIPLIERS)
 *   scale   = bet size relative to the main wallet (1 = same, 0.5 = half). Optional, default 1.
 *   leagues = only copy these leagues for this wallet, e.g. nba or nba,nfl. Optional, default all.
 * Example: EXTRA_WALLETS=luckycat:0x0b5e2874b65238b1f1d331e7c91aab4ae3af9367:flat:1:nba
 */
export function parseExtraWallets(raw: string, mults: number[]): { wallets: WalletCfg[]; errors: string[] } {
  const wallets: WalletCfg[] = [];
  const errors: string[] = [];
  for (const part of raw.split(';').map((s) => s.trim()).filter(Boolean)) {
    const [name, address, cut, scaleRaw, leaguesRaw] = part.split(':').map((s) => s.trim());
    if (!name || !address || !ADDR.test(address)) { errors.push(`EXTRA_WALLETS entry "${part}" needs name:0xaddress:cutoffs:scale`); continue; }
    let tiers: number[] = [], m = [1];
    if (cut && cut.toLowerCase() !== 'flat') {
      tiers = cut.split(',').map(Number);
      if (tiers.some((x) => !Number.isFinite(x) || x <= 0) || tiers.some((x, i) => i > 0 && x <= tiers[i - 1]!)) { errors.push(`EXTRA_WALLETS "${name}": cutoffs must be "flat" or rising numbers like 1500,3000`); continue; }
      if (mults.length !== tiers.length + 1) { errors.push(`EXTRA_WALLETS "${name}": ${tiers.length} cutoffs need ${tiers.length + 1} TIER_MULTIPLIERS`); continue; }
      m = mults;
    }
    const scale = scaleRaw === undefined || scaleRaw === '' ? 1 : Number(scaleRaw);
    if (!Number.isFinite(scale) || scale <= 0 || scale > 2) { errors.push(`EXTRA_WALLETS "${name}": scale must be between 0 and 2`); continue; }
    const leagues = (leaguesRaw ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
    if (leagues.some((l) => !/^[a-z0-9]+$/.test(l))) { errors.push(`EXTRA_WALLETS "${name}": leagues must be codes like nba or nba,nfl`); continue; }
    wallets.push({ name, address: address.toLowerCase(), tiers, mults: m, scale, leagues, primary: false });
  }
  return { wallets, errors };
}

/** Every wallet the bot copies: the main TARGET_PROXY_WALLET first, then EXTRA_WALLETS. */
export function walletsOf(cfg: Pick<Config, 'TARGET_PROXY_WALLET' | 'TARGET_NAME' | 'TIER_THRESHOLDS_USD' | 'TIER_MULTIPLIERS' | 'SIZING_MODE' | 'EXTRA_WALLETS'>): WalletCfg[] {
  const tier = cfg.SIZING_MODE === 'whale_tier';
  const main: WalletCfg = {
    name: cfg.TARGET_NAME || `${cfg.TARGET_PROXY_WALLET.slice(0, 6)}…${cfg.TARGET_PROXY_WALLET.slice(-4)}`,
    address: cfg.TARGET_PROXY_WALLET.toLowerCase(),
    tiers: tier ? cfg.TIER_THRESHOLDS_USD : [],
    mults: tier ? cfg.TIER_MULTIPLIERS : [1],
    scale: 1,
    leagues: [],
    primary: true,
  };
  const extra = parseExtraWallets(cfg.EXTRA_WALLETS, cfg.TIER_MULTIPLIERS).wallets.filter((w) => w.address !== main.address);
  return [main, ...extra];
}

/** Which copied wallet a position or record belongs to. Positions from before multi-wallet have none = the main wallet. */
export const sameWallet = (posWallet: string | undefined, w: WalletCfg) => (posWallet ? posWallet === w.address : w.primary);

/** Words for a bet size, e.g. "2× bet", "½× bet". */
export function sizeWords(mult: number): string {
  return `${mult === 0.5 ? '½' : mult === 0.25 ? '¼' : String(Number(mult.toFixed(2)))}× bet`;
}
