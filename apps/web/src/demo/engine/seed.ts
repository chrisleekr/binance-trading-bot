import { asDecimalString } from '@app/contracts';
import { Decimal } from '@app/money';

import { uuidFrom } from './plan';
import { defaultConfigOf, replayableStrategies } from './strategy';

/** One trading profile as the demo runs it: a registered strategy at its default config on its own symbols. */
export interface DemoProfile {
  readonly id: string;
  readonly accountId: string;
  readonly name: string;
  readonly strategy: string;
  /** Already parsed by the strategy's own schema. */
  readonly config: unknown;
  readonly symbols: readonly string[];
}

export interface DemoAccount {
  readonly id: string;
  readonly name: string;
  readonly binanceMode: 'live' | 'test';
  /** The account's one wallet in the quote asset, split evenly across its profiles when replayed. */
  readonly quoteBalance: string;
}

/** Everything the demo shows. It never changes, because the demo is read-only. */
export interface World {
  readonly accounts: readonly DemoAccount[];
  readonly profiles: readonly DemoProfile[];
}

export const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
export const TESTNET_ACCOUNT_ID = '33333333-3333-4333-8333-333333333333';

/** Liquid USDT majors, handed out three per registered strategy in registration order so a new strategy gets its own symbols with no demo edit. */
const MAJORS = [
  'BTCUSDT',
  'ETHUSDT',
  'BNBUSDT',
  'SOLUSDT',
  'XRPUSDT',
  'ADAUSDT',
  'DOGEUSDT',
  'LTCUSDT',
  'LINKUSDT',
  'AVAXUSDT',
  'TRXUSDT',
  'DOTUSDT',
] as const;
const PER_PROFILE = 3;

const ACCOUNTS: readonly DemoAccount[] = [
  { id: ACCOUNT_ID, name: 'Main account', binanceMode: 'live', quoteBalance: '30000' },
  { id: TESTNET_ACCOUNT_ID, name: 'Testnet account', binanceMode: 'test', quoteBalance: '10000' },
];

/**
 * Cuts one account's wallet into equal profile shares, in the quote asset's decimal places.
 *
 * @param account - The account whose wallet is split.
 * @param profileCount - How many profiles share it; at least one.
 * @returns One profile's starting quote balance as a decimal string.
 */
export const profileShare = (account: DemoAccount, profileCount: number): string =>
  asDecimalString(
    new Decimal(account.quoteBalance).div(Math.max(1, profileCount)).toDecimalPlaces(8),
  );

/**
 * Config fields a strategy cannot run without but its defaults leave empty, so the seeded profile actually trades. Keyed by strategy name; a strategy absent here is seeded with its plain defaults.
 */
const NEEDS_BASKET: Readonly<
  Record<string, (config: unknown, symbols: readonly string[], budget: string) => unknown>
> = {
  // Defaults to `enabled: false` with no targets, which is inert. An equal-weight basket over the profile's own symbols, funded with its share of the wallet.
  rebalance: (config, symbols, budget) => ({
    ...(config as object),
    enabled: true,
    targets: symbols.map((symbol) => ({
      symbol,
      weight: asDecimalString(
        new Decimal(1).div(symbols.length).toDecimalPlaces(2, Decimal.ROUND_DOWN),
      ),
    })),
    basketBudgetQuote: budget,
  }),
};

/**
 * The world a first-time visitor sees. Main account: one profile per registered strategy on its own symbols. Testnet account: one profile of the first strategy.
 *
 * @returns Seeded accounts and profiles; every config is parsed by its strategy's own schema.
 */
export function buildSeed(): World {
  const strategies = replayableStrategies();
  const main = ACCOUNTS[0] as DemoAccount;
  const testnet = ACCOUNTS[1] as DemoAccount;
  const profile = (
    account: DemoAccount,
    strategyIndex: number,
    symbols: readonly string[],
    count: number,
  ): DemoProfile => {
    const strategy = strategies[strategyIndex];
    if (!strategy) throw new Error('no strategy to seed');
    const seeded = NEEDS_BASKET[strategy.name]?.(
      defaultConfigOf(strategy),
      symbols,
      profileShare(account, count),
    );
    return {
      id: uuidFrom(`seed-profile|${account.id}|${strategy.name}`),
      accountId: account.id,
      name: account === testnet ? `Testnet ${strategy.displayName}` : strategy.displayName,
      strategy: strategy.name,
      config: strategy.configSchema.parse(seeded ?? defaultConfigOf(strategy)),
      symbols,
    };
  };
  if (strategies.length * PER_PROFILE > MAJORS.length) {
    throw new Error(
      `demo seed: ${strategies.length} strategies need ${strategies.length * PER_PROFILE} USDT majors but MAJORS has ${MAJORS.length}; add more USDT majors to MAJORS in apps/web/src/demo/engine/seed.ts`,
    );
  }
  const mainProfiles = strategies.map((_, i) =>
    profile(main, i, MAJORS.slice(i * PER_PROFILE, (i + 1) * PER_PROFILE), strategies.length),
  );
  return {
    accounts: ACCOUNTS,
    profiles: [...mainProfiles, profile(testnet, 0, MAJORS.slice(0, 2), 1)],
  };
}

/** Id of the Main account's trailing-trade profile, the one the walk and the tests open first. */
export const TT_PROFILE_ID = uuidFrom(`seed-profile|${ACCOUNT_ID}|trailing-trade`);
