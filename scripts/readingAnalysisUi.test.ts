import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const appReading = readFileSync(new URL("../src/components/AppReading.tsx", import.meta.url), "utf8");
const repository = readFileSync(new URL("../src/core/storage/repositories/readingAnalysisRepository.ts", import.meta.url), "utf8");
assert.doesNotMatch(appReading, /aria-label="novel-analysis"/, "novel-analysis card is removed");
assert.doesNotMatch(appReading, /开始小说分析|从检查点重试|handleStartBookAnalysis|selectedAnalysisTasks/, "novel-analysis entry points are removed");
assert.match(appReading, /listReadingAnalysisEntities/, "story setup still reads analysis entities");
assert.match(appReading, /getReadingBookBible/, "Book Bible reading is retained");
assert.match(appReading, /Book Bible/);
assert.match(appReading, /保存 Book Bible/);
assert.match(appReading, /仅当前身份可见/);
assert.match(repository, /readingAnalysisStore/);
assert.match(repository, /sameScope/);
console.log("reading analysis UI integration checks passed");
