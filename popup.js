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
  minTextLength: 8
};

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

function $(id) {
  return document.getElementById(id);
}

function setStatus(text, isError = false) {
  const el = $("status");
  el.textContent = text;
  el.style.color = isError ? "#b42318" : "";
}

function setToggleButton(showingOriginal) {
  const btn = $("clear-now");
  if (!btn) return;
  btn.textContent = showingOriginal ? "显示译文" : "显示原文";
}

async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0];
}

async function sendToActiveTab(message) {
  const tab = await getActiveTab();
  if (!tab?.id) throw new Error("未找到当前标签页");
  return chrome.tabs.sendMessage(tab.id, message);
}

async function getViewStateFromActiveTab() {
  const response = await sendToActiveTab({ type: "ITX_GET_VIEW_STATE" });
  if (!response?.ok) return { showingOriginal: false };
  return response.result || { showingOriginal: false };
}

function fillForm(settings) {
  $("enabled").checked = !!settings.enabled;
  $("provider").value = settings.provider || "mock";
  $("sourceLang").value = settings.sourceLang || "auto";
  $("targetLang").value = settings.targetLang || "zh-CN";
  $("displayMode").value = settings.displayMode || "bilingual";
  $("autoTranslateOnOpen").checked = !!settings.autoTranslateOnOpen;
  $("autoTranslateDynamic").checked = !!settings.autoTranslateDynamic;
  $("maxBlocks").value = String(settings.maxBlocks ?? 120);
  $("batchSize").value = String(settings.batchSize ?? 8);
  $("minTextLength").value = String(settings.minTextLength ?? 8);
}

function collectFormValues() {
  return {
    enabled: $("enabled").checked,
    provider: $("provider").value.trim(),
    sourceLang: $("sourceLang").value.trim() || "auto",
    targetLang: $("targetLang").value.trim() || "zh-CN",
    displayMode: $("displayMode").value || "bilingual",
    autoTranslateOnOpen: $("autoTranslateOnOpen").checked,
    autoTranslateDynamic: $("autoTranslateDynamic").checked,
    maxBlocks: Number($("maxBlocks").value) || 120,
    batchSize: Number($("batchSize").value) || 8,
    minTextLength: Number($("minTextLength").value) || 8
  };
}

async function saveSettings() {
  await storageSet(collectFormValues());
  setStatus("设置已保存");
}

async function loadSettings() {
  const current = await storageGet(Object.keys(DEFAULT_SETTINGS));
  fillForm({ ...DEFAULT_SETTINGS, ...current });
}

function bindAutoSave(ids) {
  ids.forEach((id) => {
    const el = $(id);
    const onChange = () => {
      saveSettings().catch((error) => setStatus(error.message, true));
    };
    el.addEventListener("change", onChange);
    if (el.tagName === "INPUT" && el.type !== "checkbox") {
      el.addEventListener("input", onChange);
    }
  });
}

async function runTranslate() {
  setStatus("正在翻译当前页面...");
  await saveSettings();
  const response = await sendToActiveTab({ type: "ITX_RUN_TRANSLATE", force: true });
  if (!response?.ok) throw new Error("内容脚本未响应");
  if (response.result?.error) throw new Error(response.result.error);
  setStatus(`完成，翻译 ${response.result?.translated ?? 0} 个段落`);
}

async function clearTranslate() {
  setStatus("正在切换显示...");
  const response = await sendToActiveTab({ type: "ITX_TOGGLE_ORIGINAL_VIEW" });
  if (!response?.ok) throw new Error("内容脚本未响应");
  const showingOriginal = !!response.result?.showingOriginal;
  setToggleButton(showingOriginal);
  setStatus(showingOriginal ? "已显示原文" : "已显示译文");
}

async function init() {
  try {
    await loadSettings();
    bindAutoSave([
      "enabled",
      "provider",
      "sourceLang",
      "targetLang",
      "displayMode",
      "autoTranslateOnOpen",
      "autoTranslateDynamic",
      "maxBlocks",
      "batchSize",
      "minTextLength"
    ]);

    $("translate-now").addEventListener("click", () => {
      runTranslate().catch((error) => setStatus(error.message, true));
    });

    $("clear-now").addEventListener("click", () => {
      clearTranslate().catch((error) => setStatus(error.message, true));
    });

    $("open-options").addEventListener("click", () => chrome.runtime.openOptionsPage());
    try {
      const viewState = await getViewStateFromActiveTab();
      setToggleButton(!!viewState.showingOriginal);
    } catch (_) {
      setToggleButton(false);
    }
    setStatus("就绪");
  } catch (error) {
    setStatus(error.message || String(error), true);
  }
}

init();
