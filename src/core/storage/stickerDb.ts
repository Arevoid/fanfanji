import { Sticker, StickerGroup } from "../../types";
import { API_REQUEST_TIMEOUTS, fetchWithTimeout } from "../../utils/fetchWithTimeout";
import { attachIndexedDbLifecycle } from "./idbLifecycle";

class StickerDB {
  private dbName = "StickerAppDB";
  private storeGroups = "stickerGroups";
  private storeImages = "stickerImages";
  private db: IDBDatabase | null = null;

  async init(): Promise<IDBDatabase> {
    if (this.db) return this.db;
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.dbName, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(this.storeGroups)) {
          db.createObjectStore(this.storeGroups, { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains(this.storeImages)) {
          db.createObjectStore(this.storeImages);
        }
      };
      request.onsuccess = () => {
        this.db = request.result;
        attachIndexedDbLifecycle(request.result, () => { this.db = null; });
        resolve(request.result);
      };
      request.onerror = () => reject(request.error);
    });
  }

  private async run<T>(storeName: string, mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await this.init();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(storeName, mode);
      let settled = false;
      let result: T;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        reject(error || transaction.error || new Error("Sticker transaction failed"));
      };
      transaction.oncomplete = () => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      transaction.onerror = () => fail(transaction.error);
      transaction.onabort = () => fail(transaction.error);
      try {
        const request = operation(transaction.objectStore(storeName));
        request.onsuccess = () => { result = request.result; };
        request.onerror = () => fail(request.error);
      } catch (error) {
        fail(error instanceof DOMException ? error : new Error(String(error)));
      }
    });
  }

  async saveGroup(group: StickerGroup): Promise<void> {
    // Strip dynamic Object URLs before saving to DB to avoid saving expired blob URLs
    const cleanedGroup: StickerGroup = {
      ...group,
      stickers: group.stickers.map((s) => ({
        ...s,
        url: s.url.startsWith("blob:") ? "" : s.url, // we will reconstruct blob URLs on load
      })),
    };
    await this.run(this.storeGroups, "readwrite", (store) => store.put(cleanedGroup));
  }

  async getGroups(): Promise<StickerGroup[]> {
    const db = await this.init();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(this.storeGroups, "readonly");
      const store = transaction.objectStore(this.storeGroups);
      const request = store.getAll();
      request.onsuccess = async () => {
        const groups = (request.result || []) as StickerGroup[];
        // Reconstruct Object URLs for local stickers
        const hydratedGroups = await Promise.all(
          groups.map(async (group) => {
            const hydratedStickers = await Promise.all(
              group.stickers.map(async (s) => {
                if (!s.url) {
                  // It's a local sticker, let's load from storeImages
                  try {
                    const blob = await this.getStickerImage(s.id);
                    if (blob) {
                      return { ...s, url: URL.createObjectURL(blob) };
                    }
                  } catch (err) {
                    console.error("Failed to load sticker image from DB:", s.id, err);
                  }
                }
                return s;
              })
            );
            return { ...group, stickers: hydratedStickers };
          })
        );
        resolve(hydratedGroups);
      };
      request.onerror = () => reject(request.error);
    });
  }

  /** Raw groups without ObjectURL hydration, for backup export. Local
   * stickers keep url:"" and resolve through stickerImages on restore. */
  async getRawGroups(): Promise<StickerGroup[]> {
    const groups = (await this.run(this.storeGroups, "readonly", (store) => store.getAll())) as StickerGroup[];
    return (groups || []).map((group) => ({
      ...group,
      stickers: (group.stickers || []).map((s) => ({ ...s, url: s.url?.startsWith("blob:") ? "" : s.url })),
    }));
  }

  async deleteGroup(id: string): Promise<void> {
    await this.run(this.storeGroups, "readwrite", (store) => store.delete(id));
  }

  async saveStickerImage(id: string, data: Blob): Promise<void> {
    await this.run(this.storeImages, "readwrite", (store) => store.put(data, id));
  }

  async getStickerImage(id: string): Promise<Blob | null> {
    const db = await this.init();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(this.storeImages, "readonly");
      const store = transaction.objectStore(this.storeImages);
      const request = store.get(id);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error);
    });
  }

  async deleteStickerImage(id: string): Promise<void> {
    await this.run(this.storeImages, "readwrite", (store) => store.delete(id));
  }

  async listStickerImages(ids?: readonly string[]): Promise<Array<{ id: string; blob: Blob }>> {
    const db = await this.init();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(this.storeImages, "readonly");
      const store = transaction.objectStore(this.storeImages);
      const requested = ids ? new Set(ids) : null;
      const result: Array<{ id: string; blob: Blob }> = [];
      const request = store.openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          resolve(result);
          return;
        }
        const id = String(cursor.key);
        if ((!requested || requested.has(id)) && cursor.value instanceof Blob) {
          result.push({ id, blob: cursor.value });
        }
        cursor.continue();
      };
      request.onerror = () => reject(request.error);
    });
  }

  async clearAll(): Promise<void> {
    const db = await this.init();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction([this.storeGroups, this.storeImages], "readwrite");
      transaction.objectStore(this.storeGroups).clear();
      transaction.objectStore(this.storeImages).clear();
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }
}

export const stickerDb = new StickerDB();

/** Resolve the actual bytes for local, cached-URL, data-URL and reachable remote stickers. */
export async function loadStickerImageBlob(sticker: Sticker): Promise<Blob | null> {
  const cached = await stickerDb.getStickerImage(sticker.id);
  if (cached) return cached;
  if (!sticker.url || sticker.url.startsWith("blob:")) return null;
  try {
    const response = await fetchWithTimeout(sticker.url, undefined, API_REQUEST_TIMEOUTS.remoteAsset);
    if (!response.ok) return null;
    const blob = await response.blob();
    const compressed = await compressImage(blob);
    await stickerDb.saveStickerImage(sticker.id, compressed);
    return compressed;
  } catch {
    return null;
  }
}

// Compress image to max 240x240px while preserving original aspect ratio
export function compressImage(fileOrBlob: Blob): Promise<Blob> {
  return new Promise((resolve) => {
    const img = new Image();
    const objectUrl = URL.createObjectURL(fileOrBlob);
    img.src = objectUrl;
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        resolve(fileOrBlob);
        return;
      }
      const maxDim = 240;
      let width = img.width;
      let height = img.height;
      if (width > maxDim || height > maxDim) {
        if (width > height) {
          height = Math.round((height * maxDim) / width);
          width = maxDim;
        } else {
          width = Math.round((width * maxDim) / height);
          height = maxDim;
        }
      }
      canvas.width = width;
      canvas.height = height;
      ctx.drawImage(img, 0, 0, width, height);
      canvas.toBlob(
        (blob) => {
          if (blob) {
            resolve(blob);
          } else {
            resolve(fileOrBlob);
          }
        },
        "image/png",
        0.85
      );
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(fileOrBlob);
    };
  });
}

// Convert Blob to Base64
export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const base64data = reader.result as string;
      // Extract pure base64 part
      const commaIdx = base64data.indexOf(",");
      if (commaIdx !== -1) {
        resolve(base64data.substring(commaIdx + 1));
      } else {
        resolve(base64data);
      }
    };
    reader.onerror = () => reject(new Error("Failed to convert blob to base64"));
    reader.readAsDataURL(blob);
  });
}

interface StickerSemanticAnalysis {
  name: string;
  description: string;
}

const stickerAnalysisPrompt = `请识别这张聊天表情包的画面、文字和表达意图。只返回 JSON，不要代码块：
{"name":"不超过8个中文字符的传神名称","description":"不超过80个中文字符，说明画面、可见文字、情绪以及适合在什么语境使用"}`;

const cleanStickerAnalysis = (raw: string): StickerSemanticAnalysis => {
  const text = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
  try {
    const parsed = JSON.parse(text) as { name?: unknown; description?: unknown };
    const name = typeof parsed.name === "string" ? parsed.name.replace(/[“”。！、？?.\s]/g, "").slice(0, 8) : "";
    const description = typeof parsed.description === "string" ? parsed.description.trim().slice(0, 120) : "";
    if (name && description) return { name, description };
  } catch {
    // Some compatible providers ignore JSON-only instructions. Keep a useful
    // semantic fallback rather than failing the entire sticker send.
  }
  const fallback = text.replace(/[“”"。！、？?\n\r]/g, " ").replace(/\s+/g, " ").trim();
  const name = fallback.replace(/\s/g, "").slice(0, 8) || "未命名表情";
  return { name, description: fallback.slice(0, 120) || name };
};

/** Let an OpenAI-compatible multimodal endpoint fetch an http(s) sticker when
 * browser CORS prevents the client from reading its bytes. */
export async function aiAnalyzeRemoteSticker(
  remoteUrl: string,
  apiKey: string,
  model: string,
  apiEndpoint?: string,
): Promise<StickerSemanticAnalysis> {
  if (!apiKey || !apiEndpoint || !/^https?:\/\//i.test(remoteUrl)) {
    throw new Error("Remote sticker analysis requires an API endpoint, key and http(s) image URL.");
  }
  let endpointUrl = apiEndpoint.trim();
  if (!endpointUrl.endsWith("/chat/completions")) {
    endpointUrl = endpointUrl.replace(/\/+$/, "") + "/chat/completions";
  }
  const response = await fetchWithTimeout(endpointUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: model || "gpt-4o-mini",
      messages: [{
        role: "user",
        content: [
          { type: "text", text: stickerAnalysisPrompt },
          { type: "image_url", image_url: { url: remoteUrl } },
        ],
      }],
    }),
  }, API_REQUEST_TIMEOUTS.textGeneration);
  if (!response.ok) throw new Error(`Remote sticker analysis failed (${response.status}).`);
  const data = await response.json();
  const text = data.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error("Empty remote sticker analysis response.");
  return cleanStickerAnalysis(text);
}

// Analyze once when a sticker is first used/named. The cached description is
// safe to send to text-only chat models; local blob URLs never leave the client.
export async function aiAnalyzeSticker(
  blob: Blob,
  apiKey: string,
  model: string,
  apiEndpoint?: string,
  analysisPrompt: string = stickerAnalysisPrompt,
): Promise<StickerSemanticAnalysis> {
  if (!apiKey) {
    throw new Error("No API Key configured. Please configure it in Settings.");
  }
  const base64 = await blobToBase64(blob);
  const mimeType = blob.type || "image/png";

  // If using custom endpoint
  if (apiEndpoint && apiEndpoint.trim()) {
    let endpointUrl = apiEndpoint.trim();
    if (!endpointUrl.endsWith("/chat/completions")) {
      endpointUrl = endpointUrl.replace(/\/+$/, "") + "/chat/completions";
    }

    try {
      const res = await fetchWithTimeout(endpointUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: model || "deepseek-chat",
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: analysisPrompt,
                },
                {
                  type: "image_url",
                  image_url: {
                    url: `data:${mimeType};base64,${base64}`,
                  },
                },
              ],
            },
          ],
        }),
      }, API_REQUEST_TIMEOUTS.textGeneration);

      if (res.ok) {
        const data = await res.json();
        const text = data.choices?.[0]?.message?.content?.trim();
        if (text) return cleanStickerAnalysis(text);
      }
    } catch (err) {
      console.warn("Custom endpoint sticker naming failed:", err);
    }
  }

  // Fallback to direct Gemini API multimodal call
  const cleanModel = model || "gemini-1.5-flash";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${cleanModel}:generateContent?key=${apiKey}`;

  const payload = {
    contents: [
      {
        parts: [
          {
            text: analysisPrompt,
          },
          {
            inlineData: {
              mimeType,
              data: base64,
            },
          },
        ],
      },
    ],
    generationConfig: {
      temperature: 0.4,
      maxOutputTokens: 160,
    },
  };

  const response = await fetchWithTimeout(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }, API_REQUEST_TIMEOUTS.textGeneration);

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Gemini naming failed: ${errText}`);
  }

  const result = await response.json();
  const text = result.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
  if (text) {
    return cleanStickerAnalysis(text);
  }
  throw new Error("Empty response from AI naming model");
}

// Backward-compatible API for callers that only need a display name.
