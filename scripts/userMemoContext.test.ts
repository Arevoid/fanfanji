import assert from "node:assert/strict";
import { buildUserMemoPromptContext, isMemoChatSharingEnabled, loadUserMemoPromptContext, USER_MEMO_CONTEXT_MAX_CHARS, USER_MEMO_MENTION_LEDGER_KEY } from "../src/features/chat/prompts/userMemoContext";

const notes = [
  { id: "note-1", title: "今天的计划", content: "下班后买菜，晚上做饭", timestamp: 1, ownerIdentityId: "user-1" },
  { id: "note-2", title: "情绪", content: "今天真的很生气，感觉快要崩溃了", timestamp: 2, ownerIdentityId: "user-1" },
];
const todos = [
  { id: "todo-1", text: "背单词", checked: false, ownerIdentityId: "user-1" },
  { id: "todo-done", text: "已完成事项", checked: true, ownerIdentityId: "user-1" },
];
const diaries = [{
  id: "diary-1",
  ownerIdentityId: "user-1",
  authorType: "user" as const,
  authorNameSnapshot: "我",
  title: "今天的心事",
  body: "今天终于把一直拖着的事情处理完了，心里轻松了很多。",
  emotionalState: "轻松",
  tags: [],
  occurredAt: 3,
  createdAt: 3,
  updatedAt: 3,
  source: "manual" as const,
  isFavorite: false,
}];

const relevant = buildUserMemoPromptContext({
  scopeKey: "relation-a",
  queryText: "今天买菜了吗？",
  hasUserMessage: true,
  nowMs: 10_000,
  notes,
  todos,
  diaryEntries: diaries,
  ownerIdentityId: "user-1",
});
assert.match(relevant.text, /买菜/);
assert.match(relevant.text, /高情绪/);
assert.doesNotMatch(relevant.text, /已完成事项/);
assert.ok(relevant.normalItemIds.includes("note-1"));
assert.ok(relevant.urgentItemIds.includes("note-2"));

const diaryRelevant = buildUserMemoPromptContext({
  scopeKey: "relation-diary",
  ownerIdentityId: "user-1",
  queryText: "你今天处理完那件拖着的事情了吗？",
  hasUserMessage: true,
  nowMs: 10_000,
  notes: [],
  todos: [],
  diaryEntries: diaries,
});
assert.match(diaryRelevant.text, /今天的心事|处理完/u, "relevant user diary content is available to the character");

const throttled = buildUserMemoPromptContext({
  scopeKey: "relation-a",
  ownerIdentityId: "user-1",
  queryText: "天气不错。",
  hasUserMessage: true,
  nowMs: 11_000,
  notes,
  todos,
  ledger: relevant.ledger,
  diaryEntries: diaries,
});
assert.doesNotMatch(throttled.text, /【本轮可自然参考的普通事项】/);
assert.doesNotMatch(throttled.text, /【本轮需要优先关心的高情绪内容】/);

// 无选中子集时不发任何文案（含规则）。
assert.equal(throttled.text, "");

// 身份隔离：无主存量与他人身份条目一律不注入，日记 owner 缺失同样不放行。
const isolated = buildUserMemoPromptContext({
  scopeKey: "relation-iso",
  ownerIdentityId: "user-1",
  queryText: "买菜背单词秘密日记",
  hasUserMessage: true,
  nowMs: 20_000,
  notes: [
    { id: "note-unowned", title: "旧笔记", content: "无主买菜秘密", timestamp: 5 },
    { id: "note-other", title: "他人笔记", content: "他人买菜秘密", timestamp: 6, ownerIdentityId: "user-2" },
  ],
  todos: [{ id: "todo-unowned", text: "无主背单词秘密", checked: false }],
  diaryEntries: [{ ...diaries[0], id: "diary-unowned", ownerIdentityId: undefined as unknown as string, body: "无主秘密日记内容" }],
});
assert.equal(isolated.text, "");
assert.deepEqual(isolated.normalItemIds, []);
assert.deepEqual(isolated.urgentItemIds, []);

// 未传当前身份时同样不注入任何条目。
const noIdentity = buildUserMemoPromptContext({
  scopeKey: "relation-none",
  queryText: "今天买菜了吗？",
  hasUserMessage: true,
  nowMs: 20_000,
  notes,
  todos,
  diaryEntries: diaries,
});
assert.equal(noIdentity.text, "");

// 只注入选中子集且总长封顶：大量长笔记也不能突破上限，未选中条目不出现。
const manyNotes = Array.from({ length: 12 }, (_, index) => ({
  id: `note-many-${index}`,
  title: `长笔记${index}`,
  content: `买菜${"长".repeat(350)}标记${index}`,
  timestamp: 100 + index,
  ownerIdentityId: "user-1",
}));
const capped = buildUserMemoPromptContext({
  scopeKey: "relation-cap",
  ownerIdentityId: "user-1",
  queryText: "买菜了吗？",
  hasUserMessage: true,
  nowMs: 30_000,
  notes: manyNotes,
  todos: [],
  diaryEntries: [],
});
assert.ok(capped.text.length <= USER_MEMO_CONTEXT_MAX_CHARS, `capped at ${USER_MEMO_CONTEXT_MAX_CHARS}, got ${capped.text.length}`);
assert.ok(capped.normalItemIds.length <= 6);
assert.doesNotMatch(capped.text, /标记0(?![0-9])/u, "oldest unselected notes stay out of the prompt");

// 开关：缺失/false 关，只有明确 true 开。
assert.equal(isMemoChatSharingEnabled(undefined), false);
assert.equal(isMemoChatSharingEnabled({}), false);
assert.equal(isMemoChatSharingEnabled({ enableMemoChatSharing: false }), false);
assert.equal(isMemoChatSharingEnabled({ enableMemoChatSharing: true }), true);

// 关时 load 不读不写账本、不注入；开时才读并写账本。
class MemoryStorage {
  private readonly values = new Map<string, string>();
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
}
const localStorage = new MemoryStorage();
Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage } });
localStorage.setItem("phone_memo_notes", JSON.stringify(notes));
localStorage.setItem("phone_memo_todos", JSON.stringify(todos));
const ledgerBefore = JSON.stringify({ "relation-a": { turnCount: 7 } });
localStorage.setItem(USER_MEMO_MENTION_LEDGER_KEY, ledgerBefore);
for (const enabled of [undefined, false]) {
  const off = loadUserMemoPromptContext({
    enabled,
    scopeKey: "relation-a",
    ownerIdentityId: "user-1",
    queryText: "今天买菜了吗？",
    hasUserMessage: true,
    nowMs: 40_000,
  });
  assert.equal(off.text, "");
  assert.equal(localStorage.getItem(USER_MEMO_MENTION_LEDGER_KEY), ledgerBefore, "off: ledger untouched");
}
const on = loadUserMemoPromptContext({
  enabled: true,
  scopeKey: "relation-a",
  ownerIdentityId: "user-1",
  queryText: "今天买菜了吗？",
  hasUserMessage: true,
  nowMs: 40_000,
});
assert.match(on.text, /买菜/);
assert.notEqual(localStorage.getItem(USER_MEMO_MENTION_LEDGER_KEY), ledgerBefore, "on: ledger written");

console.log("user memo and todo prompt context tests passed");
