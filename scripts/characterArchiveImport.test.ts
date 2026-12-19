import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { extractCharacterBook, getCharacterBookEntries, parseCharacterCardJson } from "../src/features/archives/characterImport";
import { buildCharacterExport } from "../src/features/archives/characterExport";

const source = readFileSync(new URL("../src/components/AppArchives.tsx", import.meta.url), "utf8");

assert.match(source, /accept="\.png,\.txt,\.docx,\.json"/, "档案馆人设导入开放 PNG、TXT、DOCX 和角色卡 JSON");
assert.match(source, /const isJson = file\.name\.toLowerCase\(\)\.endsWith\("\.json"\)/, "档案馆检测 JSON 角色卡文件");
assert.match(source, /else if \(isJson\)/, "档案馆解析 JSON 角色卡文件");
assert.match(source, /parseCharacterCardJson\(parsedJson, "char-import-" \+ Date\.now\(\)\)/, "JSON 导入使用新 id，不覆盖现有角色");
assert.doesNotMatch(source, /暂不支持 JSON 人设导入/, "不再拒绝全部 JSON");

// 档案详情页接通：列表「详情」按钮进入详情态，头部返回/标题处理详情态，
// 详情页有「编辑」入口，且渲染期不再调用 setSelectedCharId。
assert.match(source, /setSelectedCharId\(char\.id\)/, "列表卡片详情按钮应进入详情页");
assert.match(source, /selectedCharId \? \(\) => setSelectedCharId\(null\) : onClose/, "详情态头部返回应回到列表而非关闭档案馆");
assert.match(source, /"角色详情"/, "详情态标题应显示角色详情");
assert.match(source, /onClick=\{\(\) => handleEdit\(selectedChar\)\}/, "详情页应有编辑入口");
assert.doesNotMatch(source, /if \(!char\) \{\s*setSelectedCharId\(null\);/, "详情分支不得在渲染期 setState");
assert.match(source, /compressImage\(file, 1000, 1000, 0\.75\)/, "相册上传应压缩图片而非存原始 dataURL");

// PNG 角色卡世界书导入接通：characterBook 必须真正从解析结果赋值，
// 且 finishImport 先存角色再存词条，角色保存失败不留孤儿词条。
assert.match(source, /characterBook = extractCharacterBook\(parsedJson\)/, "PNG 分支应读取内嵌 character_book");
const finishImportSource = source.slice(source.indexOf("const finishImport"));
assert.ok(
  finishImportSource.indexOf("await onSaveCharacter(importedChar)") < finishImportSource.indexOf("onSaveWorldBookEntries(mappedEntries)"),
  "finishImport 应先保存角色再保存世界书词条",
);

// 带 character_book 的 chara 卡（PNG 内嵌 JSON 的形态）应触发世界书导入计数。
const charaWithBook = {
  spec: "chara_card_v2",
  data: {
    name: "祁澈",
    personality: "克制",
    character_book: {
      entries: [
        { keys: ["基地"], content: "基地设定", comment: "基地" },
        { keys: ["祁澈"], content: "专属设定", comment: "专属" },
      ],
    },
  },
};
assert.equal(getCharacterBookEntries(extractCharacterBook(charaWithBook)).length, 2, "chara 卡 character_book 词条应被识别");
// 历史别名与顶层放置（镜像 AppWorldBook 导入逻辑）。
assert.equal(getCharacterBookEntries(extractCharacterBook({ name: "x", world_book: { entries: [{ content: "a" }] } })).length, 1);
assert.equal(getCharacterBookEntries(extractCharacterBook({ data: { worldbook: { entries: { "0": { content: "a" }, "1": { content: "b" } } } } })).length, 2, "索引键对象形态 entries 应归一化");
assert.equal(extractCharacterBook({ data: { name: "无世界书" } }), null);
assert.deepEqual(getCharacterBookEntries(null), []);
assert.deepEqual(getCharacterBookEntries({ entries: "nope" }), []);

// 自家导出 JSON 往返：导出 -> 序列化 -> 导入，字段逐字还原（不经
// SillyTavern 拼串），新 id，专属世界书随卡带回。
const exported = buildCharacterExport(
  {
    id: "char-original",
    name: "祁澈",
    age: 28,
    gender: "男",
    mbti: "INTJ",
    avatar: "avatar-data",
    personality: "克制寡言，【性格】二字只是原文的一部分",
    backstory: "背景原文",
    replyLanguage: "Japanese",
    greeting: "你好",
    chatIdentityMode: "roleplay",
    album: [],
    references: [],
  } as any,
  [
    { id: "bound", characterId: "char-original", title: "专属设定", category: "祁澈世界书", content: "只属于祁澈", timestamp: 1, keywords: "祁澈", isActive: true },
  ] as any,
  true,
);
const roundTripped = parseCharacterCardJson(JSON.parse(JSON.stringify(exported)), "char-import-new");
assert.equal(roundTripped.character.id, "char-import-new", "导入必须使用新 id");
assert.equal(roundTripped.character.name, "祁澈");
assert.equal(roundTripped.character.age, 28);
assert.equal(roundTripped.character.personality, "克制寡言，【性格】二字只是原文的一部分", "自家导出的人设不得被拼串变形");
assert.equal(roundTripped.character.backstory, "背景原文");
assert.equal(roundTripped.character.replyLanguage, "Japanese");
assert.equal(roundTripped.character.greeting, "你好");
assert.equal(roundTripped.character.chatIdentityMode, "roleplay");
assert.deepEqual(roundTripped.character.album, []);
assert.deepEqual(roundTripped.character.references, []);
const roundTripEntries = getCharacterBookEntries(roundTripped.characterBook);
assert.equal(roundTripEntries.length, 1, "导出附带的专属世界书应随导入带回");
assert.equal(roundTripEntries[0].content, "只属于祁澈");

// 自家形态但夹带私有字段时，白名单净化仍然生效。
const smuggled = parseCharacterCardJson({
  spec: "chara_card_v2",
  data: {
    name: "祁澈",
    extensions: {
      fanfanji: {
        character: { name: "祁澈", personality: "克制", remark: "私密备注", compressedMemory: "私密记忆", album: ["private"] },
      },
    },
  },
}, "char-import-smuggled");
assert.equal((smuggled.character as any).remark, undefined);
assert.equal((smuggled.character as any).compressedMemory, undefined);
assert.deepEqual(smuggled.character.album, []);

// 标准 SillyTavern / chara_card_v2 JSON 走映射并带回 character_book。
const standardCard = parseCharacterCardJson({
  spec: "chara_card_v2",
  spec_version: "2.0",
  data: {
    name: "标准卡角色",
    personality: "活泼",
    description: "来自远方",
    first_mes: "初次见面",
    character_book: { entries: [{ keys: ["远方"], content: "远方设定", comment: "远方" }] },
  },
}, "char-import-standard");
assert.equal(standardCard.character.id, "char-import-standard");
assert.equal(standardCard.character.name, "标准卡角色");
assert.match(standardCard.character.personality, /活泼/);
assert.equal(standardCard.character.greeting, "初次见面");
assert.equal(getCharacterBookEntries(standardCard.characterBook).length, 1);

// 旧式顶层 ST 卡（无 spec/data 包裹）同样接受。
const legacyCard = parseCharacterCardJson(
  { name: "旧卡角色", personality: "沉稳", world_book: { entries: { "0": { content: "旧设定" } } } },
  "char-import-legacy",
);
assert.equal(legacyCard.character.name, "旧卡角色");
assert.equal(getCharacterBookEntries(legacyCard.characterBook).length, 1);

// 非角色卡 JSON 一律明确拒绝：备份、纯世界书、空对象、数组、只有名字。
for (const invalid of [
  { characters: [{ name: "备份里的角色", personality: "x" }] },
  { entries: [{ content: "纯世界书词条" }] },
  {},
  [],
  null,
  "just a string",
  { data: { name: "只有名字" } },
  { spec: "chara_card_v2", data: { name: "只有名字" } },
]) {
  assert.throws(() => parseCharacterCardJson(invalid, "char-import-invalid"), /不是角色卡/, `应拒绝非角色卡 JSON: ${JSON.stringify(invalid)}`);
}

console.log("PASS archive detail page, PNG world book and JSON character card import wired");
