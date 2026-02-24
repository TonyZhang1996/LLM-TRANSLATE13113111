"use strict";

const DEFAULT_SETTINGS = {
  enabled: true,
  provider: "mock",
  sourceLang: "auto",
  targetLang: "zh-CN",
  displayMode: "bilingual",
  autoTranslateOnOpen: false,
  autoTranslateDynamic: false,
  maxBlocks: 120,
  batchSize: 8,
  minTextLength: 8,
  openaiBaseUrl: "https://api.openai.com",
  openaiApiKey: "",
  openaiModel: "gpt-4o-mini",
  libreEndpoint: "https://libretranslate.com/translate",
  libreApiKey: ""
};

const CACHE_PREFIX = "itx_cache_v1:";

function storageGet(keys) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.get(keys, (result) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      resolve(result);
    });
  });
}

function storageSet(values) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.set(values, () => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      resolve();
    });
  });
}

function safeStorageSet(values) {
  return storageSet(values).catch((error) => {
    console.warn("Cache write skipped:", error?.message || error);
  });
}

async function getSettings() {
  const current = await storageGet(Object.keys(DEFAULT_SETTINGS));
  return { ...DEFAULT_SETTINGS, ...current };
}

async function ensureDefaults() {
  const current = await storageGet(Object.keys(DEFAULT_SETTINGS));
  const patch = {};
  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    if (current[key] === undefined) patch[key] = value;
  }
  if (Object.keys(patch).length) await storageSet(patch);
}

chrome.runtime.onInstalled.addListener(() => {
  ensureDefaults().catch((error) => console.error("Init defaults failed:", error));
});

function normalizeBatchPayload(message) {
  if (!message || !Array.isArray(message.texts)) {
    throw new Error("Invalid translation payload");
  }
  return message.texts.map((item) => String(item || "").trim()).filter(Boolean);
}

function extractJsonArray(text) {
  const raw = String(text || "").trim();
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
  } catch (_) {}
  const match = raw.match(/\[[\s\S]*\]/);
  if (!match) throw new Error("模型返回不是 JSON 数组");
  const parsed = JSON.parse(match[0]);
  if (!Array.isArray(parsed)) throw new Error("模型返回不是 JSON 数组");
  return parsed;
}

async function translateBatchWithMock(texts, settings) {
  return texts.map((text) => `【${settings.targetLang}】${text}`);
}

async function translateBatchWithLibre(texts, settings) {
  const endpoint = (settings.libreEndpoint || "").trim();
  if (!endpoint) throw new Error("LibreTranslate endpoint 未配置");

  const out = [];
  for (const text of texts) {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        q: text,
        source: settings.sourceLang === "auto" ? "auto" : settings.sourceLang,
        target: settings.targetLang,
        format: "text",
        api_key: settings.libreApiKey || undefined
      })
    });
    if (!response.ok) {
      const body = await response.text();
      throw new Error(`LibreTranslate 请求失败(${response.status}): ${body.slice(0, 200)}`);
    }
    const data = await response.json();
    out.push(String(data?.translatedText || text));
  }
  return out;
}

async function translateBatchWithOpenAI(texts, settings) {
  const baseUrl = String(settings.openaiBaseUrl || "").replace(/\/+$/, "");
  const apiKey = String(settings.openaiApiKey || "").trim();
  const model = String(settings.openaiModel || "").trim();
  if (!baseUrl) throw new Error("OpenAI Base URL 未配置");
  if (!apiKey) throw new Error("OpenAI API Key 未配置");
  if (!model) throw new Error("OpenAI 模型未配置");

  const response = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      messages: [
        {
          role: "system",
          content:
            "You are a translation engine. Return ONLY a JSON array of translated strings in the same order."
        },
        {
          role: "user",
          content: JSON.stringify({
            task: "translate_batch",
            source_language: settings.sourceLang,
            target_language: settings.targetLang,
            preserve_formatting: true,
            texts
          })
        }
      ]
    })
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`OpenAI 兼容接口请求失败(${response.status}): ${body.slice(0, 300)}`);
  }
  const data = await response.json();
  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new Error("OpenAI 兼容接口返回格式异常");
  const arr = extractJsonArray(content).map((item) => String(item ?? ""));
  if (arr.length !== texts.length) {
    throw new Error(`返回条数不匹配: expected ${texts.length}, got ${arr.length}`);
  }
  return arr;
}

async function translateBatchDirect(texts, settings) {
  if (!texts.length) return [];
  if (settings.provider === "libre") return translateBatchWithLibre(texts, settings);
  if (settings.provider === "openai") return translateBatchWithOpenAI(texts, settings);
  return translateBatchWithMock(texts, settings);
}

function fnv1aHash(input) {
  let hash = 0x811c9dc5;
  const str = String(input || "");
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

function getProviderFingerprint(settings) {
  if (settings.provider === "openai") {
    return [
      "openai",
      String(settings.openaiBaseUrl || "").replace(/\/+$/, ""),
      String(settings.openaiModel || "").trim(),
      String(settings.sourceLang || "auto"),
      String(settings.targetLang || "zh-CN")
    ].join("|");
  }
  if (settings.provider === "libre") {
    return [
      "libre",
      String(settings.libreEndpoint || "").trim(),
      String(settings.sourceLang || "auto"),
      String(settings.targetLang || "zh-CN")
    ].join("|");
  }
  return [
    "mock",
    String(settings.sourceLang || "auto"),
    String(settings.targetLang || "zh-CN")
  ].join("|");
}

function buildCacheKey(text, settings) {
  const fingerprint = getProviderFingerprint(settings);
  return `${CACHE_PREFIX}${fnv1aHash(`${fingerprint}\n${text}`)}`;
}

async function getCachedBatch(texts, settings) {
  const keys = texts.map((text) => buildCacheKey(text, settings));
  const stored = await storageGet(keys);
  const fingerprint = getProviderFingerprint(settings);
  const translations = new Array(texts.length).fill(null);
  const misses = [];

  for (let i = 0; i < texts.length; i += 1) {
    const key = keys[i];
    const entry = stored[key];
    if (
      entry &&
      typeof entry === "object" &&
      entry.fingerprint === fingerprint &&
      entry.text === texts[i] &&
      typeof entry.translation === "string"
    ) {
      translations[i] = entry.translation;
    } else {
      misses.push({ index: i, text: texts[i], key });
    }
  }

  return { translations, misses, fingerprint };
}

async function saveCachedBatch(items, translations, settings, fingerprint) {
  if (!items.length) return;
  const patch = {};
  for (let i = 0; i < items.length; i += 1) {
    const translation = String(translations[i] ?? "");
    if (!translation) continue;
    patch[items[i].key] = {
      text: items[i].text,
      translation,
      fingerprint,
      updatedAt: Date.now()
    };
  }
  if (Object.keys(patch).length) {
    await safeStorageSet(patch);
  }
}

async function translateBatch(texts, settings) {
  if (!texts.length) return [];

  const { translations, misses, fingerprint } = await getCachedBatch(texts, settings);
  if (!misses.length) {
    return translations;
  }

  const missTexts = misses.map((item) => item.text);
  const missTranslations = await translateBatchDirect(missTexts, settings);

  for (let i = 0; i < misses.length; i += 1) {
    translations[misses[i].index] = String(missTranslations[i] ?? "");
  }

  await saveCachedBatch(misses, missTranslations, settings, fingerprint);
  return translations;
}

async function sendMessageToActiveTab(message) {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs[0];
  if (!tab?.id) throw new Error("未找到当前标签页");
  return chrome.tabs.sendMessage(tab.id, message);
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== "string") return;

  if (message.type === "ITX_TRANSLATE_BATCH") {
    (async () => {
      try {
        const settings = await getSettings();
        const texts = normalizeBatchPayload(message);
        const translations = await translateBatch(texts, settings);
        sendResponse({ ok: true, translations });
      } catch (error) {
        sendResponse({ ok: false, error: error.message || String(error) });
      }
    })();
    return true;
  }

  if (message.type === "ITX_GET_SETTINGS") {
    (async () => {
      try {
        sendResponse({ ok: true, settings: await getSettings() });
      } catch (error) {
        sendResponse({ ok: false, error: error.message || String(error) });
      }
    })();
    return true;
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  try {
    if (command === "translate-page") {
      await sendMessageToActiveTab({ type: "ITX_RUN_TRANSLATE", force: true });
    }
    if (command === "clear-page") {
      await sendMessageToActiveTab({ type: "ITX_CLEAR_TRANSLATIONS" });
    }
  } catch (error) {
    console.warn("Command failed:", command, error);
  }
});
