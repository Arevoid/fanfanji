import type { UserSettings } from "../../types";

/**
 * Automatic forum generation is opt-in. The setting did not exist before, so
 * a missing value means the user never consented: only an explicit `true`
 * enables paid generation triggered by posting, replying, liking, or
 * commenting on a story thread. Manual refresh actions are exempt.
 */
export const isForumAutoGenerationEnabled = (
  settings: Pick<UserSettings, "enableForumAutoGeneration"> | null | undefined,
): boolean => settings?.enableForumAutoGeneration === true;

/**
 * Extra AI calls a manual homepage refresh may spend on invalid/duplicate
 * candidates beyond one call per planned thread. The total for one refresh
 * is therefore capped at planned + 4 instead of the previous worst case of
 * planned * 2 attempts with up to 2 validation calls each (32 for 8 posts).
 */
export const FORUM_REFRESH_AI_CALL_BUDGET_EXTRA = 4;

export const forumRefreshAiCallBudget = (planned: number): number =>
  Math.max(0, Math.floor(planned)) + FORUM_REFRESH_AI_CALL_BUDGET_EXTRA;
