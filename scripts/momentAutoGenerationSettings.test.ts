import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  canRunMomentAutoInteraction,
  isMomentAutoCommentEnabled,
  isMomentPhotoAnalysisEnabled,
  RELATIONSHIP_NETWORK_TEXT_BUDGET_MAX,
  rollRelationshipNetworkTextBudget,
} from "../src/domain/moments/momentAutoGeneration";

// Default off: the switches did not exist before, so missing/false (the user
// never explicitly consented) must not trigger any automatic generation.
assert.equal(isMomentAutoCommentEnabled(undefined), false);
assert.equal(isMomentAutoCommentEnabled({}), false);
assert.equal(isMomentAutoCommentEnabled({ enableMomentAutoComment: false }), false);
assert.equal(isMomentAutoCommentEnabled({ enableMomentAutoComment: true }), true);
assert.equal(isMomentPhotoAnalysisEnabled(undefined), false);
assert.equal(isMomentPhotoAnalysisEnabled({}), false);
assert.equal(isMomentPhotoAnalysisEnabled({ enableMomentPhotoAnalysis: false }), false);
assert.equal(isMomentPhotoAnalysisEnabled({ enableMomentPhotoAnalysis: true }), true);

// Manual actions stay available while automatic generation is off; the
// automatic path requires the explicit opt-in.
assert.equal(canRunMomentAutoInteraction({}), false);
assert.equal(canRunMomentAutoInteraction({}, { manual: false }), false);
assert.equal(canRunMomentAutoInteraction({}, { manual: true }), true);
assert.equal(canRunMomentAutoInteraction({ enableMomentAutoComment: true }), true);

// Zero-call accounting: a gated trigger performs no generation call while
// off, exactly one when enabled, and one for a manual action while off.
let generationCalls = 0;
const gatedTrigger = (settings: { enableMomentAutoComment?: boolean }, manual = false) => {
  if (!canRunMomentAutoInteraction(settings, { manual })) return;
  generationCalls += 1;
};
gatedTrigger({});
gatedTrigger({ enableMomentAutoComment: false });
assert.equal(generationCalls, 0, "default off means zero automatic generation calls");
gatedTrigger({ enableMomentAutoComment: true });
assert.equal(generationCalls, 1, "enabling the switch allows automatic generation");
gatedTrigger({}, true);
assert.equal(generationCalls, 2, "manual action still generates while the switch is off");

// Relationship-network fan-out budget: automatic rolls 0..3, manual gets 3.
assert.equal(RELATIONSHIP_NETWORK_TEXT_BUDGET_MAX, 3);
assert.equal(rollRelationshipNetworkTextBudget(() => 0), 0);
assert.equal(rollRelationshipNetworkTextBudget(() => 0.26), 1);
assert.equal(rollRelationshipNetworkTextBudget(() => 0.51), 2);
assert.equal(rollRelationshipNetworkTextBudget(() => 0.99), 3);
assert.equal(rollRelationshipNetworkTextBudget(() => 0, true), 3);
for (let index = 0; index < 200; index += 1) {
  const budget = rollRelationshipNetworkTextBudget();
  assert.ok(budget >= 0 && budget <= 3, `automatic budget ${budget} exceeds the cap of 3`);
}

const types = readFileSync(new URL("../src/types.ts", import.meta.url), "utf8");
assert.match(types, /enableMomentAutoComment\?: boolean;/);
assert.match(types, /enableMomentPhotoAnalysis\?: boolean;/);

const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
assert.match(app, /enableMomentAutoComment: false,/);
assert.match(app, /enableMomentPhotoAnalysis: false,/);

const appChat = readFileSync(new URL("../src/components/AppChat.tsx", import.meta.url), "utf8");
// Photo analysis is gated before any vision call.
assert.match(appChat, /isMomentPhotoAnalysisEnabled\(settings\)\s*\?\s*analyzeMomentPhoto\(/);
// Pure-photo posts keep the no-blind-comment guard when analysis is off.
assert.match(appChat, /if \(!description && !renderMomentContent\(moment\.content\)\) return;/);
// Character auto-comments and auto-replies to user comments are gated.
assert.match(appChat, /const handleAutoCommentOnUserMoment = async \(newMo: Moment\) => \{\s*if \(!isMomentAutoCommentEnabled\(settings\)\) return;/);
assert.match(appChat, /const handleAutoReplyToUserComment = async \(momentId: string, userCommentText: string, replyingTo\?: MomentComment\) => \{\s*if \(!isMomentAutoCommentEnabled\(settings\)\) return;/);
// Every relationship-network entry (comments, likes, replies,
// character-to-character, character reply, interactions) is gated, with the
// manual marker as the only exemption.
const gatedEntries = appChat.match(/if \(!canRunMomentAutoInteraction\(settings, options\)\) return/g) || [];
assert.ok(gatedEntries.length >= 7, `expected relationship-network gates, found ${gatedEntries.length}`);
// NPC-moment and character-phone effects do not trigger while off.
assert.match(appChat, /if \(!isMomentAutoCommentEnabled\(settings\)\) return;\s*newlyPublished\.filter\(isMomentPublic\)/);
assert.match(appChat, /if \(!isMomentAutoCommentEnabled\(settings\)\) return;\s*newlyPublishedNpcMoments\.forEach/);
assert.match(appChat, /const handleRelationshipNetworkCharacterCommentsOnMoment = async \(newMo: Moment\) => \{\s*if \(!isMomentAutoCommentEnabled\(settings\)\) return;/);
// The manual "let the relationship network join" action carries the marker.
assert.match(appChat, /handleRelationshipNetworkInteractionsOnMoment\(moment, \{ force: true, manual: true \}\)/);
// The old 0-5 random budget is gone.
assert.doesNotMatch(appChat, /Math\.floor\(Math\.random\(\) \* 6\)/);
assert.match(appChat, /rollRelationshipNetworkTextBudget\(Math\.random, manual\)/);

const appSettings = readFileSync(new URL("../src/components/AppSettings.tsx", import.meta.url), "utf8");
assert.match(appSettings, /data-auto-generation-settings/);
assert.match(appSettings, /自动生成/);
assert.match(appSettings, /aria-checked=\{settings\.enableMomentAutoComment === true\}/);
assert.match(appSettings, /aria-checked=\{settings\.enableMomentPhotoAnalysis === true\}/);
assert.match(appSettings, /handleSave\(\{ enableMomentAutoComment: settings\.enableMomentAutoComment !== true \}\)/);
assert.match(appSettings, /handleSave\(\{ enableMomentPhotoAnalysis: settings\.enableMomentPhotoAnalysis !== true \}\)/);

console.log("Moment automatic generation settings: default-off, manual exemption, budget cap and UI checks passed");
