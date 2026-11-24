import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { StateStore } from '../src/state.ts';
import { parseExtraWallets, sameWallet, walletsOf } from '../src/wallets.ts';

const A = '0x9674de4a6cf9988c629cafac79c6803984e11302';
const B = '0x0b5e2874b65238b1f1d331e7c91aab4ae3af9367';
const env = (extra: Record<string, string>) => ({ TARGET_PROXY_WALLET: A, DRY_RUN: 'true', SIZING_MODE: 'whale_tier', TIER_THRESHOLDS_USD: '300,600', TIER_MULTIPLIERS: '0.5,1,2', ...extra });

test('extra wallets: flat at half size, own cutoffs, and the main wallet keeps its tiers', () => {
  const cfg = loadConfig(env({ TARGET_NAME: '0x9674', EXTRA_WALLETS: `luckycat:${B}:flat:0.5; other:0x1111111111111111111111111111111111111111:1500,3000` }));
  const ws = walletsOf(cfg);
  assert.deepEqual(ws.map((w) => w.name), ['0x9674', 'luckycat', 'other']);
  assert.deepEqual(ws[0]!.tiers, [300, 600]);
  assert.deepEqual(ws[1]!, { name: 'luckycat', address: B, tiers: [], mults: [1], scale: 0.5, leagues: [], primary: false });
  assert.deepEqual(ws[2]!.tiers, [1500, 3000]);
  assert.deepEqual(ws[2]!.mults, [0.5, 1, 2]);
  assert.equal(ws[2]!.scale, 1);
});

test('a wallet can be limited to some leagues', () => {
  const [main, lucky] = walletsOf(loadConfig(env({ EXTRA_WALLETS: `luckycat:${B}:flat:1:nba` })));
  assert.deepEqual(main!.leagues, []);
  assert.deepEqual(lucky!.leagues, ['nba']);
  assert.equal(lucky!.scale, 1);
  assert.throws(() => loadConfig(env({ EXTRA_WALLETS: `luckycat:${B}:flat:1:nba!` })), /leagues/);
});

test('bad EXTRA_WALLETS entries stop the bot with a clear message', () => {
  assert.throws(() => loadConfig(env({ EXTRA_WALLETS: 'luckycat:0x123:flat' })), /name:0xaddress/);
  assert.throws(() => loadConfig(env({ EXTRA_WALLETS: `x:${B}:3000,1500` })), /rising/);
  assert.throws(() => loadConfig(env({ EXTRA_WALLETS: `x:${B}:flat:5` })), /scale/);
  assert.equal(parseExtraWallets('', [1]).wallets.length, 0);
});

test('each wallet only tops up and exits its own positions; old positions belong to the main wallet', () => {
  const s = new StateStore(join(mkdtempSync(join(tmpdir(), 'copybot-')), 'state.json'));
  const [main, lucky] = walletsOf(loadConfig(env({ EXTRA_WALLETS: `luckycat:${B}:flat:0.5` })));
  const base = { side: 'LONG' as const, qty: 4, costUsd: 2, whaleShares: 10, tick: 0.01, minQty: 0.01 };
  s.addBuy({ ...base, usSlug: 'aec-nba-a-b-2026-11-24', whaleTokenId: 'tok1' }); // from before multi-wallet: no wallet field
  s.addBuy({ ...base, usSlug: 'aec-nba-c-d-2026-11-24', whaleTokenId: 'tok2', wallet: B });
  const mine = (w: typeof main) => (p: { wallet?: string }) => sameWallet(p.wallet, w!);
  assert.equal(s.findByWhaleToken('tok1', mine(main))?.usSlug, 'aec-nba-a-b-2026-11-24');
  assert.equal(s.findByWhaleToken('tok1', mine(lucky)), undefined);
  assert.equal(s.findByWhaleToken('tok2', mine(lucky))?.usSlug, 'aec-nba-c-d-2026-11-24');
  assert.equal(s.findByWhaleToken('tok2', mine(main)), undefined);
  // one bet per game across wallets: the game is already taken whichever wallet opened it
  assert.equal(s.gameExposureUsd('asc-nba-c-d-2026-11-24-pos-3pt5'), 2);
});
