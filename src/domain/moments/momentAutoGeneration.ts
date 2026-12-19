import type { UserSettings } from "../../types";

/**
 * Automatic Moment generation is opt-in. These settings did not exist before,
 * so a missing value means the user never consented: only an explicit `true`
 * enables paid automatic generation.
 */
export const isMomentAutoCommentEnabled = (
  settings: Pick<UserSettings, "enableMomentAutoComment"> | null | undefined,
): boolean => settings?.enableMomentAutoComment === true;

export const isMomentPhotoAnalysisEnabled = (
  settings: Pick<UserSettings, "enableMomentPhotoAnalysis"> | null | undefined,
): boolean => settings?.enableMomentPhotoAnalysis === true;

/**
 * Whether a Moment comment/reply/relationship-network interaction may run.
 * Explicit manual actions (for example tapping "let the relationship network
 * join" or approving a pending interaction) stay available while the
 * automatic switch is off; everything else requires the opt-in.
 */
export const canRunMomentAutoInteraction = (
  settings: Pick<UserSettings, "enableMomentAutoComment"> | null | undefined,
  options: { manual?: boolean } = {},
): boolean => options.manual === true || isMomentAutoCommentEnabled(settings);

/** Hard cap on relationship-network text interactions generated per Moment. */
export const RELATIONSHIP_NETWORK_TEXT_BUDGET_MAX = 3;

/**
 * Initial per-Moment relationship-network text budget. Automatic fan-out
 * rolls 0..3 so threads are not filled every time; an explicit manual
 * request gets the full budget so the action reliably does something.
 */
export const rollRelationshipNetworkTextBudget = (
  random: () => number = Math.random,
  manual = false,
): number => {
  if (manual) return RELATIONSHIP_NETWORK_TEXT_BUDGET_MAX;
  const roll = Math.floor(random() * (RELATIONSHIP_NETWORK_TEXT_BUDGET_MAX + 1));
  return Math.max(0, Math.min(RELATIONSHIP_NETWORK_TEXT_BUDGET_MAX, roll));
};
