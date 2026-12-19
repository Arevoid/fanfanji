import assert from "node:assert/strict";
import { saveReadingStore } from "../src/core/storage/repositories/readingRepository";
import { getReadingBookBible, listReadingAnalysisEntities, listReadingAnalysisTasks, loadReadingAnalysisStore } from "../src/core/storage/repositories/readingAnalysisRepository";
import { commitReadingChapterAnalysisResult, createReadingAnalysisTask, markReadingAnalysisCheckpoint, markReadingAnalysisFailed, saveAnalysisEntity, saveBookBible, startReadingAnalysisTask } from "../src/features/reading/analysis/readingAnalysis";
import { validateReadingChapterAnalysisResponse } from "../src/features/reading/analysis/readingAnalysisProtocol";
import type { ReadingBook, ReadingStore } from "../src/domain/reading/types";

class MemoryStorage implements Storage {
  private data = new Map<string, string>();
  get length(): number { return this.data.size; }
  clear(): void { this.data.clear(); }
  getItem(key: string): string | null { return this.data.get(key) ?? null; }
  key(index: number): string | null { return [...this.data.keys()][index] ?? null; }
  removeItem(key: string): void { this.data.delete(key); }
  setItem(key: string, value: string): void { this.data.set(key, value); }
}
const localStorage = new MemoryStorage();
Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage } });
const book: ReadingBook = { id: "analysis-book", userIdentityId: "identity-a", assetId: "asset", contentHash: "hash", format: "txt", status: "ready", title: "Analysis", sourceFileName: "analysis.txt", sourceMimeType: "text/plain", sourceEncoding: "utf-8", byteLength: 10, wordCount: 20, chapterCount: 2, createdAt: 1, updatedAt: 1 };
const store: ReadingStore = { version: 1, books: [book], chapters: [
  { id: "analysis-chapter-1", userIdentityId: "identity-a", bookId: book.id, order: 0, title: "第一章", wordCount: 10 },
  { id: "analysis-chapter-2", userIdentityId: "identity-a", bookId: book.id, order: 1, title: "第二章", wordCount: 10 },
], paragraphAnchors: [], progress: [], annotations: [], preferences: [], assetCleanupTasks: [] };
saveReadingStore(store);
const scope = { userIdentityId: "identity-a", bookId: book.id };
const task = createReadingAnalysisTask({ scope, type: "chapter_summary", inputVersion: "hash-v1", chapterIds: ["analysis-chapter-1", "analysis-chapter-2"], now: 2 });
assert.equal(startReadingAnalysisTask(scope, task.id, 3).status, "running");
assert.equal(markReadingAnalysisCheckpoint({ scope, taskId: task.id, chapterId: "analysis-chapter-1", now: 4 }).checkpointIndex, 1);
assert.equal(markReadingAnalysisFailed({ scope, taskId: task.id, error: "API 暂时不可用", now: 5 }).status, "failed");
const resumed = startReadingAnalysisTask(scope, task.id, 6);
assert.equal(resumed.attempts, 2, "retry resumes from persisted checkpoint");
assert.equal(markReadingAnalysisCheckpoint({ scope, taskId: task.id, chapterId: "analysis-chapter-2", now: 7 }).status, "completed");
saveAnalysisEntity({ ...scope, id: "reading-entity-identity-a-analysis-book-character-主角", kind: "character", name: "主角", aliases: [], summary: "核心人物", chapterIds: ["analysis-chapter-1"], attributes: {}, confidence: 0.9, analysisVersion: "v1", createdAt: 8, updatedAt: 8 });
assert.equal(listReadingAnalysisEntities(scope, "character").length, 1);
saveBookBible({ ...scope, id: "bible-a", version: 1, analysisVersion: "v1", premise: "一个关于选择的故事", worldRules: ["规则一"], storyLines: [], coreCharacterIds: ["entity-char"], keyLocationIds: [], keyFactionIds: [], timeline: [], isUserEdited: true, createdAt: 9, updatedAt: 9 });
assert.equal(getReadingBookBible(scope)?.premise, "一个关于选择的故事");
const otherScope = { userIdentityId: "identity-b", bookId: book.id };
assert.equal(listReadingAnalysisTasks(otherScope).length, 0);
assert.equal(loadReadingAnalysisStore().value.tasks.length, 1);
const validated = validateReadingChapterAnalysisResponse({ summary: "本章摘要", keyPoints: ["关键点"], entities: [{ kind: "character", name: "主角", aliases: ["他"], summary: "人物出现", attributes: { role: "视角人物" }, confidence: 0.8 }], premise: "故事 premise", worldRules: ["规则"] });
assert.equal(validated.ok, true);
if (!validated.ok) throw new Error("expected valid analysis response");
const commitTask = createReadingAnalysisTask({ scope, type: "entity_index", inputVersion: "hash-v1", chapterIds: ["analysis-chapter-1"], now: 10 });
startReadingAnalysisTask(scope, commitTask.id, 11);
const committed = commitReadingChapterAnalysisResult({ scope, taskId: commitTask.id, chapterId: "analysis-chapter-1", sourceHash: "chapter-hash", analysisVersion: "analysis-v1", result: validated.value, now: 12 });
assert.equal(committed.task.status, "completed");
assert.equal(getReadingBookBible(scope)?.premise, "一个关于选择的故事", "chapter analysis must preserve user-edited source material");
assert.deepEqual(getReadingBookBible(scope)?.worldRules, ["规则一"]);
assert.equal(listReadingAnalysisEntities(scope, "character").length, 1);
assert.equal(validateReadingChapterAnalysisResponse({ summary: "", entities: [] }).ok, false);
// Stored queued/running chapter_summary tasks (created by the removed
// novel-analysis UI) are cancelled once on load and persisted; live
// book_bible tasks and finished chapter_summary tasks are untouched.
localStorage.setItem("phone_reading_analysis_store_v1", JSON.stringify({
  version: 1,
  tasks: [
    { ...scope, id: "legacy-running", type: "chapter_summary", status: "running", inputVersion: "v1", chapterIds: ["analysis-chapter-1"], completedChapterIds: [], checkpointIndex: 0, attempts: 1, createdAt: 20, updatedAt: 20 },
    { ...scope, id: "legacy-queued", type: "chapter_summary", status: "queued", inputVersion: "v1", chapterIds: ["analysis-chapter-1"], completedChapterIds: [], checkpointIndex: 0, attempts: 0, createdAt: 21, updatedAt: 21 },
    { ...scope, id: "legacy-done", type: "chapter_summary", status: "completed", inputVersion: "v1", chapterIds: ["analysis-chapter-1"], completedChapterIds: ["analysis-chapter-1"], checkpointIndex: 1, attempts: 1, createdAt: 22, updatedAt: 22 },
    { ...scope, id: "live-bible", type: "book_bible", status: "running", inputVersion: "v1", chapterIds: ["analysis-chapter-1"], completedChapterIds: [], checkpointIndex: 0, attempts: 1, createdAt: 23, updatedAt: 23 },
  ],
  chapterSummaries: [], entities: [], bookBibles: [],
}));
const migratedTasks = loadReadingAnalysisStore().value.tasks;
assert.equal(migratedTasks.find((task) => task.id === "legacy-running")?.status, "cancelled");
assert.equal(migratedTasks.find((task) => task.id === "legacy-queued")?.status, "cancelled");
assert.equal(migratedTasks.find((task) => task.id === "legacy-done")?.status, "completed", "finished tasks are untouched");
assert.equal(migratedTasks.find((task) => task.id === "live-bible")?.status, "running", "book_bible story preparation is untouched");
const persistedTasks = JSON.parse(localStorage.getItem("phone_reading_analysis_store_v1") || "{}").tasks as Array<{ id: string; status: string }>;
assert.equal(persistedTasks.find((task) => task.id === "legacy-running")?.status, "cancelled", "migration is persisted");
assert.equal(loadReadingAnalysisStore().value.tasks.length, 4, "migration deletes no tasks");

console.log("reading analysis task, checkpoint and scope tests passed");
