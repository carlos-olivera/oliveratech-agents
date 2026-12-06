import type { Config } from '../config/env.js';
import type { AdsPlatform } from './ads/gateway.js';
import type { AdConfig } from './ads/guard.js';
import { AD_POLICY } from './policy.js';

/**
 * What the marketing jobs need from the process: the ad configuration (already validated by
 * `loadConfig`), an ads adapter if one exists, and the LinkedIn cadence Carlos defined. This PR ships NO
 * ads adapter (`adsPlatform: null`): Google Ads credentials do not exist yet, so the guardian makes no
 * call to any ads API. A follow-up adapter plugs in here and nowhere else.
 */
export interface MarketingRuntime {
  adConfig: AdConfig;
  adsPlatform: AdsPlatform | null;
  linkedinPostsPerWeek: number;
}

export type MarketingConfig = Partial<
  Pick<Config, 'adSpendCapUsd' | 'adTranche' | 'adCacMaxUsd' | 'googleAdsConfigured' | 'linkedinPostsPerWeek'>
>;

export function marketingRuntimeFrom(
  config: MarketingConfig = {},
  adsPlatform: AdsPlatform | null = null,
): MarketingRuntime {
  return {
    adConfig: {
      capEnvUsd: config.adSpendCapUsd ?? 0,
      tranche: config.adTranche ?? 0,
      cacMaxUsd: config.adCacMaxUsd ?? AD_POLICY.defaultCacMaxUsd,
      hasCredentials: config.googleAdsConfigured === true,
    },
    adsPlatform,
    linkedinPostsPerWeek: config.linkedinPostsPerWeek ?? 0,
  };
}
