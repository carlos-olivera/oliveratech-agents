import { AD_POLICY } from '../policy.js';
import {
  checkActivation,
  isNeverReactivate,
  type AccountSnapshot,
  type AdConfig,
  type Caps,
} from './guard.js';

/**
 * The only door to an ads platform. `AdsPlatform` is what an adapter (Google Ads, later) implements;
 * `GuardedAds` is what the rest of the code uses. This PR ships NO real adapter: without one, nothing
 * here can call any ads API. Rules enforced here, in code, whatever the caller asks:
 *
 *  - mode `off`: no credentials or no adapter → zero calls.
 *  - mode `pause_only`: credentials exist but the cap is 0, the tranche is not released or the copy is
 *    not approved → the only calls allowed are reading the account and PAUSING (never spend).
 *  - mode `active`: cap > 0, tranche released, copy approved, credentials and adapter present.
 *  Even then, no campaign/ad/keyword/audience creation exists in the interface, a campaign paused for
 *  policy_disapproval or cac_over_max cannot be resumed, and no daily budget may exceed the cap.
 */

export interface AdsPlatform {
  snapshot(): Promise<AccountSnapshot>;
  pauseCampaign(id: string, reason: string): Promise<void>;
  resumeCampaign(id: string): Promise<void>;
  setDailyBudgetUsd(id: string, usd: number): Promise<void>;
}

export class AdGuardError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = 'AdGuardError';
  }
}

export type AdsMode = 'off' | 'pause_only' | 'active';

export function adsMode(cfg: AdConfig, o: { adapterAvailable: boolean; approvedAdCopy: boolean }): AdsMode {
  if (!cfg.hasCredentials || !o.adapterAvailable) return 'off';
  return checkActivation(cfg, { ...o }).active ? 'active' : 'pause_only';
}

export class GuardedAds {
  readonly mode: AdsMode;
  private lastSnapshot: AccountSnapshot | null = null;

  constructor(
    private readonly platform: AdsPlatform | null,
    private readonly cfg: AdConfig,
    private readonly caps: Caps,
    o: { approvedAdCopy: boolean },
    /** Reasons each campaign was paused by policy (from persisted state). */
    private readonly pausedReasons: Readonly<Record<string, string>> = {},
  ) {
    this.mode = adsMode(cfg, { adapterAvailable: platform !== null, approvedAdCopy: o.approvedAdCopy });
  }

  private need(): AdsPlatform {
    if (this.mode === 'off' || !this.platform) throw new AdGuardError('ads_off');
    return this.platform;
  }

  async snapshot(): Promise<AccountSnapshot> {
    this.lastSnapshot = await this.need().snapshot();
    return this.lastSnapshot;
  }

  async pause(id: string, reason: string): Promise<void> {
    await this.need().pauseCampaign(id, reason);
  }

  async resume(id: string): Promise<void> {
    const p = this.need();
    if (this.mode !== 'active') throw new AdGuardError('resume_not_active');
    const why = this.pausedReasons[id];
    if (why && isNeverReactivate(why)) throw new AdGuardError('resume_forbidden_reason');
    await p.resumeCampaign(id);
  }

  async setDailyBudget(id: string, usd: number): Promise<void> {
    const p = this.need();
    if (this.mode !== 'active') throw new AdGuardError('budget_not_active');
    if (!Number.isFinite(usd) || usd < 0) throw new AdGuardError('budget_invalid');
    if (usd > this.caps.platformDailyBudgetUsd) throw new AdGuardError('budget_over_daily_cap');
    const snap = this.lastSnapshot;
    if (!snap) throw new AdGuardError('budget_needs_snapshot');
    const others = snap.campaigns
      .filter((c) => c.id !== id && c.status === 'ENABLED')
      .reduce((a, c) => a + c.dailyBudgetUsd, 0);
    if (others + usd > this.caps.platformDailyBudgetUsd + 0.005)
      throw new AdGuardError('budget_total_over_cap');
    if (snap.campaigns.filter((c) => c.status === 'ENABLED').length > AD_POLICY.campaignsMax)
      throw new AdGuardError('too_many_campaigns');
    await p.setDailyBudgetUsd(id, usd);
  }
}
