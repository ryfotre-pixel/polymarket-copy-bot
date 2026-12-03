// Local dashboard for the copy bot. Read-only: it reads the bot's files and your account balance,
// and never places or changes orders. Only this computer can open it (it listens on 127.0.0.1).
//
//   npm run dashboard      then open http://localhost:4321
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { createServer } from 'node:http';
import { PolymarketUS } from 'polymarket-us';
import { loadConfig } from '../src/config.ts';
import { scaledForBankroll } from '../src/sizing.ts';
import { sendNtfy } from '../src/notify.ts';
import { walletsOf } from '../src/wallets.ts';

const PORT = Number(process.env.DASHBOARD_PORT ?? 4321);
const cfg = loadConfig();
const LIVE_WALLETS = walletsOf(cfg);

/** Data folders the page can switch between. `start` is the bankroll that run started with. */
const SOURCES: Record<string, { dir: string; label: string; start: number; added?: number; wallet?: string; name?: string; sized?: boolean; tiers?: number[] }> = {
  live: { dir: 'data', label: 'Live run', start: cfg.USER_BANKROLL_USD + cfg.ADDED_FUNDS_USD, added: cfg.ADDED_FUNDS_USD, name: LIVE_WALLETS.map((w) => (w.address === '0x2879ded7fe05df00eddbb2fba412a0d30964411a' ? 'chongchong37' : w.name)).join(' + '), sized: cfg.SIZING_MODE === 'whale_tier' },
  sized: { dir: 'data-sized', label: 'chongchong37 sized (dry run)', start: cfg.USER_BANKROLL_USD, wallet: '0x2879ded7fe05df00eddbb2fba412a0d30964411a', name: 'chongchong37', sized: true, tiers: [3000, 8000] },
  w9674: { dir: 'data-w9674', label: 'Wallet 0x9674 (dry run)', start: 100, wallet: '0x9674de4a6cf9988c629cafac79c6803984e11302', name: '0x9674…1302' },
  w9674sized: { dir: 'data-w9674-sized', label: 'Wallet 0x9674 sized (dry run)', start: 100, wallet: '0x9674de4a6cf9988c629cafac79c6803984e11302', name: '0x9674…1302', sized: true, tiers: [300, 600] },
  dry3: { dir: 'data-run3-dry', label: 'Dry run 3 (archive)', start: 90 },
};

interface LogRow { at: string; event: string; [k: string]: any }

function readLog(dir: string): LogRow[] {
  const f = `${dir}/trades.log`;
  if (!existsSync(f)) return [];
  const out: LogRow[] = [];
  for (const line of readFileSync(f, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* half-written line */ }
  }
  return out;
}

const mtime = (f: string) => (existsSync(f) ? statSync(f).mtime.toISOString() : undefined);

function build(srcKey: string) {
  const src = SOURCES[srcKey] ?? SOURCES.live!;
  const stateFile = `${src.dir}/state.json`;
  const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { positions: {}, results: { settled: 0, wins: 0, losses: 0, realizedPnlUsd: 0 }, entry: { fills: 0, slipSum: 0 } };
  const results = state.results ?? { settled: 0, wins: 0, losses: 0, realizedPnlUsd: 0 };
  let entry = state.entry ?? { fills: 0, slipSum: 0 };
  const log = readLog(src.dir);

  // Bets: every buy/dry_buy that filled, joined with its settlement.
  const settledBySlug = new Map<string, LogRow>();
  for (const r of log) if (r.event === 'settled') settledBySlug.set(r.usSlug, r);
  // One bet per position: top-ups (sized bot) are merged into the first buy of the same market.
  const fills = log.filter((r) => (r.event === 'buy' || r.event === 'dry_buy') && r.fill?.filledQty > 0);
  const byPos = new Map<string, LogRow[]>();
  const when = (x: LogRow): string => x.originalAt ?? x.at; // repaired buys keep their real time
  fills.sort((a, b) => when(a).localeCompare(when(b)));
  for (const r of fills) {
    // a new position starts after the previous one settled
    const key = `${r.usSlug}#${[...settledBySlug.values()].filter((s) => s.usSlug === r.usSlug && s.at < when(r)).length}`;
    if (!byPos.has(key)) byPos.set(key, []);
    byPos.get(key)!.push(r);
  }
  // Copied sells (the wallet sold, so we sold): they close all or part of a bet before the game ends.
  const sells = log.filter((r) => (r.event === 'sell' || r.event === 'dry_sell') && r.fill?.filledQty > 0);
  const bets = [...byPos.values()].map((rs) => {
    const r = rs[0]!, lastR = rs.at(-1)!;
    let s = settledBySlug.get(r.usSlug);
    if (s && s.at < when(r)) s = undefined; // that settlement belonged to an earlier position
    const qty = rs.reduce((a, x) => a + x.fill.filledQty, 0);
    const notional = rs.reduce((a, x) => a + x.fill.filledQty * x.fill.avgPrice, 0);
    const cost = notional + rs.reduce((a, x) => a + (x.fill.feeUsd ?? 0), 0); // fees included
    const sold = sells.filter((x) => x.usSlug === r.usSlug && x.at >= when(r) && (!s || x.at <= s.at));
    const soldQty = sold.reduce((a, x) => a + x.fill.filledQty, 0);
    const soldPnl = sold.reduce((a, x) => a + x.fill.filledQty * x.fill.avgPrice - (x.fill.feeUsd ?? 0), 0) - cost * Math.min(1, soldQty / qty);
    const closedBySell = !s && soldQty >= qty - 1e-6;
    const pnl = s ? +(s.pnl + (sold.length ? soldPnl : 0)).toFixed(2) : closedBySell ? +soldPnl.toFixed(2) : null;
    const endAt = s?.at ?? (closedBySell ? sold.at(-1)!.at : null);
    const slips = rs.filter((x) => +x.whale?.price).map((x) => x.fill.avgPrice - +x.whale.price);
    return {
      at: when(r), usSlug: r.usSlug, side: r.side, qty: +qty.toFixed(4), price: notional / qty, cost: +cost.toFixed(2),
      whalePrice: +r.whale?.price, whaleUsd: lastR.whaleStake ?? r.whale?.usdc_size, team: r.whale?.outcome, title: r.whale?.title, game: r.whale?.event_slug,
      slip: slips.length ? slips.reduce((a, b) => a + b, 0) / slips.length : null, simulated: !!r.fill.simulated, backfilled: !!r.backfilled,
      // Bets from an extra wallet have their own sizing, so they stay out of the main wallet's tier stats.
      wallet: r.wallet ?? null, walletAddr: String(r.whale?.proxy_wallet ?? '').toLowerCase() || null,
      tier: typeof lastR.tier === 'number' && (!r.wallet || r.wallet === LIVE_WALLETS[0]!.name || srcKey !== 'live') ? lastR.tier : null, topUps: rs.length - 1,
      status: pnl === null ? 'open' : pnl > 0 ? 'won' : pnl < 0 ? 'lost' : 'push', pnl, settledAt: endAt, soldEarly: sold.length > 0,
    };
  });
  // Record per copied wallet (only shown when the live bot copies more than one).
  const walletNames = srcKey === 'live' && LIVE_WALLETS.length > 1 ? LIVE_WALLETS.map((w) => w.name) : [];
  const byWallet = walletNames.map((name, i) => {
    const bs = bets.filter((b) => (b.wallet ?? LIVE_WALLETS[0]!.name) === name), done = bs.filter((b) => b.status !== 'open');
    return { name, primary: i === 0, bets: bs.length, won: done.filter((b) => b.status === 'won').length, lost: done.filter((b) => b.status === 'lost').length, open: bs.length - done.length, pnl: +done.reduce((a, b) => a + (b.pnl ?? 0), 0).toFixed(2) };
  });
  const tierStats = bets.some((b) => b.tier !== null)
    ? [0, 1, 2].map((k) => {
        const bs = bets.filter((b) => b.tier === k), done = bs.filter((b) => b.status !== 'open');
        return { tier: k, bets: bs.length, won: done.filter((b) => b.status === 'won').length, lost: done.filter((b) => b.status === 'lost').length, open: bs.length - done.length, staked: +done.reduce((a, b) => a + b.cost, 0).toFixed(2), pnl: +done.reduce((a, b) => a + (b.pnl ?? 0), 0).toFixed(2) };
      })
    : null;

  // Older runs saved no copy-cost totals; work them out from the bets instead.
  if (!entry.fills) {
    const withSlip = bets.filter((b) => b.slip !== null);
    entry = { fills: withSlip.length, slipSum: withSlip.reduce((a, b) => a + (b.slip as number), 0) };
  }

  // Bankroll over time: start, then one point per settled game.
  let bank = src.start;
  const equity = [{ at: log[0]?.at ?? new Date().toISOString(), bankroll: bank, label: 'start' }];
  // Copied sells count too, at the moment they happen (the bot's own bankroll counts them the same way).
  const held = new Map<string, { qty: number; cost: number }>();
  for (const r of log) {
    if ((r.event === 'buy' || r.event === 'dry_buy') && r.fill?.filledQty > 0) {
      const h = held.get(r.usSlug) ?? { qty: 0, cost: 0 };
      h.qty += r.fill.filledQty; h.cost += r.fill.filledQty * r.fill.avgPrice + (r.fill.feeUsd ?? 0);
      held.set(r.usSlug, h);
    } else if ((r.event === 'sell' || r.event === 'dry_sell') && r.fill?.filledQty > 0) {
      const h = held.get(r.usSlug);
      if (!h || h.qty <= 0) continue;
      const frac = Math.min(1, r.fill.filledQty / h.qty);
      const pnl = r.fill.filledQty * r.fill.avgPrice - (r.fill.feeUsd ?? 0) - h.cost * frac;
      h.qty -= r.fill.filledQty; h.cost *= 1 - frac;
      if (h.qty <= 1e-6) held.delete(r.usSlug);
      bank = +(bank + pnl).toFixed(2); equity.push({ at: r.at, bankroll: bank, label: `${r.usSlug} (sold)` });
    } else if (r.event === 'settled') {
      held.delete(r.usSlug);
      bank = +(bank + r.pnl).toFixed(2); equity.push({ at: r.at, bankroll: bank, label: r.usSlug });
    }
  }

  // Skip reasons, grouped.
  const skips: Record<string, number> = {};
  const group = (r: LogRow) => {
    if (r.event === 'skip_small') return 'Too small (under $' + cfg.MIN_WHALE_TRADE_USD + ')';
    if (r.event === 'skip_size') return /per game/.test(r.reason ?? '') ? 'Already bet this game' : 'Size limits';
    if (r.event === 'skip' && /not part of a game/.test(r.reason ?? '')) return 'Not a game market';
    if (r.event === 'skip' && /no matching US/.test(r.reason ?? '')) return 'Not listed on Polymarket US';
    if (r.event === 'skip_price') return 'Price moved too far';
    if (r.event === 'skip_both_sides') return 'Whale bet both sides';
    if (r.event === 'skip_halted' || r.event === 'skip_loss_limit') return 'Stop rule';
    if (r.event === 'skip_stale') return 'Seen too late';
    if (r.event.startsWith('skip')) return 'Other';
    return undefined;
  };
  for (const r of log) { const g = group(r); if (g) skips[g] = (skips[g] ?? 0) + 1; }

  // Feed: newest first, without the flood of tiny-trade skips.
  const feed = log
    .filter((r) => r.event !== 'skip_small')
    .slice(-200)
    .reverse()
    .map((r) => ({
      at: r.at, event: r.event, group: group(r) ?? null, reason: r.reason ?? null, usSlug: r.usSlug ?? null, side: r.side ?? null, pnl: r.pnl ?? null,
      team: r.whale?.outcome ?? null, title: r.whale?.title ?? null, whaleUsd: r.whale?.usdc_size ?? null, whalePrice: r.whale?.price ?? null,
      price: r.fill?.avgPrice ?? null, qty: r.fill?.filledQty ?? r.qty ?? null, message: r.message ?? null, backfilled: !!r.backfilled, wallet: r.wallet ?? null,
    }));

  const scaled = scaledForBankroll({ ...cfg, USER_BANKROLL_USD: src.start, ADDED_FUNDS_USD: 0 }, results.realizedPnlUsd); // `start` already includes any added funds
  const openExposure = Object.values<any>(state.positions ?? {}).reduce((a, p) => a + p.costUsd, 0);
  const heartbeat = existsSync(`${src.dir}/heartbeat.json`) ? JSON.parse(readFileSync(`${src.dir}/heartbeat.json`, 'utf8')) : null;
  const isLiveLog = log.some((r) => r.event === 'buy' || r.event === 'sell');
  return {
    source: srcKey, label: src.label, sources: Object.fromEntries(Object.entries(SOURCES).map(([k, v]) => [k, v.label])),
    mode: srcKey === 'live' ? (heartbeat ? (heartbeat.dryRun ? 'dry' : 'live') : cfg.DRY_RUN ? 'dry' : 'live') : isLiveLog ? 'live' : 'dry',
    wallet: src.wallet ?? cfg.TARGET_PROXY_WALLET,
    whaleName: src.name ?? 'chongchong37',
    lastActivity: [heartbeat?.at, mtime(stateFile), mtime(`${src.dir}/trades.log`)].filter(Boolean).sort().at(-1) ?? null,
    hasHeartbeat: !!heartbeat,
    startBankroll: src.start, addedFunds: src.added ?? 0, bankroll: scaled.USER_BANKROLL_USD, nextBet: Math.min(cfg.MAX_ORDER_USD, scaled.USER_BANKROLL_USD * cfg.PCT_PER_TRADE),
    results, entry, openExposure: +openExposure.toFixed(2),
    limits: { maxLoss: cfg.MAX_LOSS_USD, maxAvgSlip: cfg.MAX_AVG_SLIPPAGE_CENTS, minFills: cfg.SLIPPAGE_MIN_FILLS, perTradeSlip: cfg.MAX_SLIPPAGE_CENTS },
    halted: log.filter((r) => r.event === 'halted').at(-1)?.reason ?? null,
    positions: Object.values<any>(state.positions ?? {}),
    bets, equity, skips, feed, tierStats, byWallet,
    tiers: { thresholds: src.tiers ?? cfg.TIER_THRESHOLDS_USD, multipliers: cfg.TIER_MULTIPLIERS, sized: !!src.sized },
    running: heartbeat ? Date.now() - Date.parse(heartbeat.at) < 60_000 : null,
    whaleTradesSeen: log.length,
    buyingPower: srcKey === 'live' ? balance : null,
  };
}

// Account balance, refreshed every minute (read-only API call).
let balance: { buyingPower: number; currentBalance: number; at: string } | null = null;
const client = cfg.POLYMARKET_KEY_ID && cfg.POLYMARKET_SECRET_KEY ? new PolymarketUS({ keyId: cfg.POLYMARKET_KEY_ID, secretKey: cfg.POLYMARKET_SECRET_KEY, timeout: 15_000 }) : undefined;
async function refreshBalance() {
  if (!client) return;
  try {
    const r: any = await client.account.balances();
    const b = r.balances?.find((x: any) => x.currency === 'USD') ?? r.balances?.[0];
    if (b) balance = { buyingPower: b.buyingPower, currentBalance: b.currentBalance, at: new Date().toISOString() };
  } catch { /* keep the last value */ }
}
await refreshBalance();
setInterval(refreshBalance, 60_000);

// Watchdog: phone alert if the LIVE bot stops checking in (crash, window closed), and again when it is back.
// Only runs when NTFY_TOPIC is set. Cannot help if the whole PC is off or restarting.
let liveDownAlerted = false;
const downTimes: string[] = []; // when the watchdog saw the live bot stop (for the nightly recap)
async function watchLive() {
  if (!cfg.NTFY_TOPIC) return;
  try {
    if (!existsSync('data/heartbeat.json')) return;
    const hb = JSON.parse(readFileSync('data/heartbeat.json', 'utf8'));
    if (hb.dryRun) return;
    const ageMin = (Date.now() - Date.parse(hb.at)) / 60_000;
    if (ageMin > 3 && !liveDownAlerted) {
      downTimes.push(hb.at);
      liveDownAlerted = await sendNtfy(cfg.NTFY_SERVER, cfg.NTFY_TOPIC, 'Live bot is NOT running',
        `No check-in for ${Math.round(ageMin)} minutes (last ${new Date(hb.at).toLocaleString()}). ${process.platform === 'win32' ? 'Double-click start-live-bot.bat on the PC to restart it.' : 'On the server run (as root): systemctl restart polybot@start  (log: journalctl -u polybot@start -n 50)'}`,
        { priority: 'urgent', tags: ['rotating_light'] });
    } else if (ageMin <= 1 && liveDownAlerted) {
      liveDownAlerted = false;
      await sendNtfy(cfg.NTFY_SERVER, cfg.NTFY_TOPIC, 'Live bot is running again', 'It is checking in normally.', { tags: ['white_check_mark'] });
    }
  } catch { /* try again next minute */ }
}
setInterval(watchLive, 60_000);

// Watchdog: phone alert if the Polymarket account and the bot's own books disagree by more than $3 for 15+ minutes
// (a bet the bot doesn't know about, a missed result, money moved). Again when they match.
let mismatchSince = 0, mismatchAlerted = false;
// Fee rebates Polymarket pays into the account are real money the bot never sees, so they are counted here
// instead of raising a false alarm. Summed from the account history since the live bot's first bet.
let rebates = { usd: 0, n: 0, at: 0 };
async function refreshRebates() {
  if (!client || Date.now() - rebates.at < 30 * 60_000) return;
  try {
    const since = readLog('data').find((r) => r.event === 'buy')?.at ?? '';
    let usd = 0, n = 0, cursor: string | undefined;
    for (let i = 0; i < 20; i++) {
      const r: any = await client.portfolio.activities({ limit: 100, types: ['ACTIVITY_TYPE_TAKER_FEE_REBATE' as any], ...(cursor ? { cursor } : {}) });
      for (const a of r.activities ?? []) {
        const c = a.accountBalanceChange;
        if (c && c.status === 'ACCOUNT_BALANCE_CHANGE_STATUS_COMPLETED' && (c.createTime ?? '') >= since) { usd += Number(c.amount?.value ?? 0); n++; }
      }
      if (r.eof || !r.nextCursor) break;
      cursor = r.nextCursor;
    }
    rebates = { usd, n, at: Date.now() };
  } catch { /* keep the last total */ }
}
async function watchBalance() {
  if (!cfg.NTFY_TOPIC || !balance) return;
  try {
    await refreshRebates();
    const d = build('live');
    const expected = d.bankroll - d.openExposure + rebates.usd, diff = balance.buyingPower - expected;
    if (Math.abs(diff) > 3) {
      mismatchSince ||= Date.now();
      if (!mismatchAlerted && Date.now() - mismatchSince > 15 * 60_000) {
        mismatchAlerted = await sendNtfy(cfg.NTFY_SERVER, cfg.NTFY_TOPIC, 'Account and bot disagree',
          `Polymarket buying power is $${balance.buyingPower.toFixed(2)}, but the bot expects about $${expected.toFixed(2)} (bankroll $${d.bankroll.toFixed(2)} minus $${d.openExposure.toFixed(2)} in open bets${rebates.usd ? ` plus $${rebates.usd.toFixed(2)} in fee rebates` : ''}). Off by $${Math.abs(diff).toFixed(2)}. Check your positions on polymarket.us.`,
          { priority: 'high', tags: ['warning'] });
      }
    } else {
      if (mismatchAlerted) await sendNtfy(cfg.NTFY_SERVER, cfg.NTFY_TOPIC, 'Account and bot match again', `Off by $${Math.abs(diff).toFixed(2)} now.`, { tags: ['white_check_mark'] });
      mismatchSince = 0; mismatchAlerted = false;
    }
  } catch { /* try again next time */ }
}
setInterval(watchBalance, 5 * 60_000);

/* ---------- nightly recap (ntfy) ----------
 * At RECAP_HOUR local time, one message: each wallet's bets, record, ROI, copy cost and open bets for the day,
 * the total, bankroll, and bot health. "Today" = local midnight until the recap is sent.
 * Sent once per day (remembered in data/recap-sent.json, so a dashboard restart doesn't send it twice).
 */
const RECAP_HOUR = 22;
const usd = (n: number) => `${n < 0 ? '-' : ''}$${Math.abs(n).toFixed(2)}`;
const signed = (n: number) => `${n > 0 ? '+' : n < 0 ? '-' : ''}$${Math.abs(n).toFixed(2)}`;
const roiTxt = (pnl: number, staked: number) => (staked > 0 ? `ROI ${pnl >= 0 ? '+' : ''}${Math.round((pnl / staked) * 100)}%` : 'ROI -');
const slipTxt = (xs: number[]) => (xs.length ? `${(() => { const a = (xs.reduce((p, q) => p + q, 0) / xs.length) * 100; return `${a > 0 ? '+' : a < 0 ? '-' : ''}${Math.abs(a).toFixed(1)}c`; })()}` : '-');
const localDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function updatePauseDaysLeft(): number | undefined {
  try {
    const out = execSync('reg query "HKLM\\SOFTWARE\\Microsoft\\WindowsUpdate\\UX\\Settings" /v PauseUpdatesExpiryTime', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const m = out.match(/PauseUpdatesExpiryTime\s+REG_SZ\s+(\S+)/);
    return m ? (Date.parse(m[1]!) - Date.now()) / 864e5 : undefined;
  } catch { return undefined; }
}

export function buildRecap(now = new Date()): { title: string; body: string } {
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
  const live = build('live');
  const log = readLog('data').filter((r) => r.at >= dayStart);
  const inDay = (iso: string | null | undefined) => !!iso && iso >= dayStart && iso <= now.toISOString();
  const icons = ['🔵', '🟠', '🟢', '🟡']; // purple is kept for the Total
  const lines: string[] = [now.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })];
  const tot = { placed: 0, placedUsd: 0, won: 0, lost: 0, pnl: 0, staked: 0, open: 0, openUsd: 0, slips: [] as number[] };
  LIVE_WALLETS.forEach((w, i) => {
    const bets = live.bets.filter((b) => (b.walletAddr ? b.walletAddr === w.address : (b.wallet ?? LIVE_WALLETS[0]!.name) === w.name));
    const placed = bets.filter((b) => inDay(b.at));
    const done = bets.filter((b) => b.status !== 'open' && inDay(b.settledAt));
    const open = bets.filter((b) => b.status === 'open');
    const won = done.filter((b) => b.status === 'won').length, lost = done.filter((b) => b.status === 'lost').length;
    const pnl = done.reduce((a, b) => a + (b.pnl ?? 0), 0), staked = done.reduce((a, b) => a + b.cost, 0);
    const slips = placed.filter((b) => b.slip != null).map((b) => b.slip as number);
    const allDone = bets.filter((b) => b.status !== 'open');
    const allPnl = allDone.reduce((a, b) => a + (b.pnl ?? 0), 0), allStaked = allDone.reduce((a, b) => a + b.cost, 0);
    lines.push('', `${icons[i] ?? '-'} ${w.name}`,
      `Bets placed: ${placed.length}${placed.length ? ` (${usd(placed.reduce((a, b) => a + b.cost, 0))})` : ''}`,
      done.length ? `Record: ${won}-${lost} · ${signed(pnl)} · ${roiTxt(pnl, staked)}` : 'Record: no finished bets today',
      `Copy cost: ${slipTxt(slips)}`,
      `Open: ${open.length}${open.length ? ` (${usd(open.reduce((a, b) => a + b.cost, 0))})` : ''}`,
      `All-time: ${allDone.filter((b) => b.status === 'won').length}-${allDone.filter((b) => b.status === 'lost').length} · ${signed(allPnl)} · ${roiTxt(allPnl, allStaked)}`);
    tot.placed += placed.length; tot.placedUsd += placed.reduce((a, b) => a + b.cost, 0);
    tot.won += won; tot.lost += lost; tot.pnl += pnl; tot.staked += staked; tot.open += open.length; tot.openUsd += open.reduce((a, b) => a + b.cost, 0); tot.slips.push(...slips);
  });
  const bank = live.bankroll, allTime = live.results.realizedPnlUsd;
  lines.push('', '🟣 Total',
    `Bets placed: ${tot.placed}${tot.placed ? ` (${usd(tot.placedUsd)})` : ''}`,
    tot.won + tot.lost ? `Record: ${tot.won}-${tot.lost} · ${signed(tot.pnl)} · ${roiTxt(tot.pnl, tot.staked)}` : 'Record: no finished bets today',
    `Copy cost: ${slipTxt(tot.slips)}`,
    `Open: ${tot.open}${tot.open ? ` (${usd(tot.openUsd)})` : ''}`,
    `Bankroll: ${usd(bank)} (${signed(tot.pnl)} today, ${signed(allTime)} all-time)`);

  // health
  const notes: string[] = [];
  const hb = existsSync('data/heartbeat.json') ? JSON.parse(readFileSync('data/heartbeat.json', 'utf8')) : null;
  const ageMin = hb ? (Date.now() - Date.parse(hb.at)) / 60_000 : Infinity;
  const errors = log.filter((r) => r.event === 'error' || r.event === 'order_uncertain').length;
  const downs = downTimes.filter((t) => t >= dayStart);
  if (ageMin > 3) notes.push(`⚠️ Live bot NOT running (last check-in ${hb ? new Date(hb.at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) : 'never'})`);
  else if (downs.length) notes.push(`⚠️ Live bot stopped ${downs.length}x today (first at ${new Date(downs[0]!).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}); running now`);
  else notes.push('✅ Bot ran all day');
  if (errors) notes.push(`⚠️ ${errors} error${errors > 1 ? 's' : ''} today (check the dashboard)`);
  const skips = log.filter((r) => String(r.event).startsWith('skip') && r.event !== 'skip_small').length;
  if (skips) notes.push(`⏭️ Skipped ${skips} of the wallets' trades (no US market, price moved, already bet that game...)`);
  const pause = updatePauseDaysLeft();
  if (pause !== undefined && pause <= 3) notes.push(pause > 0 ? `⏳ Windows Update pause ends in ${Math.ceil(pause)} day${Math.ceil(pause) > 1 ? 's' : ''}: pause it again` : '⏳ Windows Update is no longer paused: the PC may restart overnight');
  lines.push('', ...notes);

  const rec = tot.won + tot.lost ? `${signed(tot.pnl)} | ${tot.won}-${tot.lost}` : 'no finished bets';
  return { title: `Daily recap: ${rec} | bankroll ${usd(bank)}`, body: lines.join('\n') };
}

const RECAP_FILE = 'data/recap-sent.json';
async function maybeSendRecap() {
  if (!cfg.NTFY_TOPIC) return;
  const now = new Date();
  if (now.getHours() < RECAP_HOUR) return;
  const today = localDay(now);
  try {
    const last = existsSync(RECAP_FILE) ? JSON.parse(readFileSync(RECAP_FILE, 'utf8')).day : '';
    if (last === today) return;
    const { title, body } = buildRecap(now);
    if (await sendNtfy(cfg.NTFY_SERVER, cfg.NTFY_TOPIC, title, body, { tags: ['clipboard'] })) writeFileSync(RECAP_FILE, JSON.stringify({ day: today, at: now.toISOString() }));
  } catch (e) { console.warn(`[recap] ${(e as Error).message}`); }
}
setInterval(maybeSendRecap, 60_000);

const page = new URL('./dashboard.html', import.meta.url);
createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  try {
    if (url.pathname === '/api/recap') {
      const r = buildRecap();
      if (url.searchParams.get('send') === '1' && cfg.NTFY_TOPIC) void sendNtfy(cfg.NTFY_SERVER, cfg.NTFY_TOPIC, `(test) ${r.title}`, r.body, { tags: ['clipboard'] });
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(`${r.title}\n\n${r.body}\n`);
    } else if (url.pathname === '/api/wallets') {
      // Head to head of the wallets the live bot copies: each wallet's bets, and when it joined the live bot.
      const live = build('live');
      const startFile = 'data/wallet-start.json';
      const joined: Record<string, string> = existsSync(startFile) ? JSON.parse(readFileSync(startFile, 'utf8')) : {};
      let changed = false;
      for (const w of LIVE_WALLETS) if (!w.primary && !joined[w.address]) { joined[w.address] = new Date().toISOString(); changed = true; }
      if (changed) writeFileSync(startFile, JSON.stringify(joined, null, 1));
      const wallets = LIVE_WALLETS.map((w) => {
        const bets = live.bets.filter((b) => (b.walletAddr ? b.walletAddr === w.address : (b.wallet ?? LIVE_WALLETS[0]!.name) === w.name));
        return {
          name: w.name, address: w.address, primary: w.primary, scale: w.scale, flat: !w.tiers.length,
          joined: w.primary ? bets[0]?.at ?? null : joined[w.address],
          bets: bets.map((b) => ({ at: b.at, settledAt: b.settledAt, status: b.status, pnl: b.pnl, cost: b.cost, slip: b.slip, team: b.team, title: b.title, usSlug: b.usSlug, tier: b.tier })),
        };
      });
      const raceStart = wallets.filter((w) => !w.primary).map((w) => w.joined).filter(Boolean).sort().at(-1) ?? null;
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ wallets, raceStart, now: new Date().toISOString() }));
    } else if (url.pathname === '/api/compare') {
      // Flat (live) vs sized (dry run): bankroll lines and per-game results on the games both bet.
      // [flat source, sized source, flat label, sized label, wallet name]
      const PAIRS: Record<string, [string, string, string, string, string]> = {
        live: ['w9674', 'live', 'Flat bets (dry run)', 'Sized bets (live)', '0x9674…1302'],
        w9674: ['w9674', 'w9674sized', 'Flat bets (dry run)', 'Sized bets (dry run)', '0x9674…1302'],
      };
      const [flatKey, sizedKey, flatLabel, sizedLabel, whaleName] = PAIRS[url.searchParams.get('pair') ?? 'w9674'] ?? PAIRS.w9674!;
      const live = build(flatKey), sized = build(sizedKey);
      const liveByGame = new Map(live.bets.map((b) => [b.game, b]));
      const shared = sized.bets.filter((b) => liveByGame.has(b.game) && b.status !== 'open' && liveByGame.get(b.game)!.status !== 'open');
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({
        series: [
          { key: 'live', label: flatLabel, start: live.startBankroll, equity: live.equity, bets: live.bets.length, pnl: live.results.realizedPnlUsd },
          { key: 'sized', label: sizedLabel, start: sized.startBankroll, equity: sized.equity, bets: sized.bets.length, pnl: sized.results.realizedPnlUsd },
        ],
        shared: { games: shared.length, flatPnl: +shared.reduce((a, b) => a + (liveByGame.get(b.game)!.pnl ?? 0), 0).toFixed(2), sizedPnl: +shared.reduce((a, b) => a + (b.pnl ?? 0), 0).toFixed(2) },
        tierStats: sized.tierStats,
        thresholds: sized.tiers.thresholds, whaleName, flatIsLive: flatKey === 'live', sizedIsLive: sizedKey === 'live',
      }));
    } else if (url.pathname === '/api/data') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(build(url.searchParams.get('src') ?? 'live')));
    } else if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(readFileSync(page));
    } else {
      res.writeHead(404).end('not found');
    }
  } catch (e) {
    res.writeHead(500, { 'content-type': 'text/plain' }).end((e as Error).message);
  }
}).listen(PORT, '127.0.0.1', () => console.log(`Dashboard: http://localhost:${PORT}  (read-only; Ctrl+C to stop)`));
