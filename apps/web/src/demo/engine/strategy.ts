import { candleIntervalMs } from '@app/contracts';
import { buildStrategyRegistry } from '@app/strategy-registry';
import type { AnyStrategy } from '@app/strategy-core';

/** The real registry, so a strategy registered later shows up in the demo with no demo edit. */
const registry = buildStrategyRegistry();

/** @returns Every registered strategy, in registration order. */
export const allStrategies = (): readonly AnyStrategy[] => registry.list();

/**
 * @param name - A strategy name as stored on a profile.
 * @returns The registered plugin, or undefined for an unknown name.
 */
export const strategyOf = (name: string): AnyStrategy | undefined => registry.get(name);

/**
 * The strategy's own defaults, parsed by its schema the same way a saved config is.
 *
 * @param strategy - The plugin whose defaults are wanted.
 * @returns A full config with every default applied.
 */
export const defaultConfigOf = (strategy: AnyStrategy): unknown =>
  strategy.configSchema.parse(strategy.defaultConfig);

/**
 * Why the demo cannot replay a strategy, so the seed leaves it out instead of producing a page that never fills. The replay reads each profile's decision interval from `candleInterval` in its config, so a strategy without a usable one has nothing to run on.
 *
 * @param strategy - The plugin to check.
 * @returns The reason, or null when the strategy can be replayed.
 */
export const replayBlocker = (strategy: AnyStrategy): string | null => {
  const interval = (defaultConfigOf(strategy) as { candleInterval?: unknown }).candleInterval;
  return typeof interval === 'string' && candleIntervalMs(interval) !== null
    ? null
    : `${strategy.displayName} cannot be replayed in the demo: its config has no candle interval to replay on.`;
};

/** @returns The registered strategies the demo can replay, in registration order. */
export const replayableStrategies = (): readonly AnyStrategy[] =>
  allStrategies().filter((strategy) => replayBlocker(strategy) === null);
