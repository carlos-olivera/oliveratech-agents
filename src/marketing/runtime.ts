import type { Config } from '../config/env.js';
import type { AdsPlatform } from './ads/gateway.js';
import type { AdConfig } from './ads/guard.js';
import type { Owner } from './content.js';
import { DEFAULT_AD_POLICY } from './policy.js';

/**
 * What the marketing jobs need from the process: the ad configuration (already validated by
 * `loadConfig`), an ads adapter if one exists, the LinkedIn cadence the owner defined and the sender of
 * signed drafts. No ads adapter ships yet (`adsPlatform: null`): without one the guardian makes no call
 * to any ads API. A future adapter plugs in here and nowhere else.
 */
export interface MarketingRuntime {
  adConfig: AdConfig;
  adsPlatform: AdsPlatform | null;
  linkedinPostsPerWeek: number;
  /** Sender of signed drafts (OT_OWNER_NAME / OT_OWNER_BIO); null = the drafts keep {{placeholders}}. */
  owner: Owner;
}

export type MarketingConfig = Partial<
  Pick<
    Config,
    | 'adSpendCapUsd'
    | 'adTranche'
    | 'adCacMaxUsd'
    | 'adPolicy'
    | 'googleAdsConfigured'
    | 'linkedinPostsPerWeek'
    | 'ownerName'
    | 'ownerBio'
  >
>;

export function marketingRuntimeFrom(
  config: MarketingConfig = {},
  adsPlatform: AdsPlatform | null = null,
): MarketingRuntime {
  const policy = config.adPolicy ?? DEFAULT_AD_POLICY;
  return {
    adConfig: {
      capEnvUsd: config.adSpendCapUsd ?? 0,
      tranche: config.adTranche ?? 0,
      cacMaxUsd: config.adCacMaxUsd ?? policy.defaultCacMaxUsd,
      hasCredentials: config.googleAdsConfigured === true,
      policy,
    },
    adsPlatform,
    linkedinPostsPerWeek: config.linkedinPostsPerWeek ?? 0,
    owner: { name: config.ownerName ?? null, bio: config.ownerBio ?? null },
  };
}
