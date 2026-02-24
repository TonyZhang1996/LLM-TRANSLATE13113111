"use strict";

const DEFAULT_SETTINGS = {
  openaiBaseUrl: "https://api.openai.com",
  openaiApiKey: "",
  openaiModel: "gpt-4o-mini",
  libreEndpoint: "https://libretranslate.com/translate",
  libreApiKey: ""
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
  const status = $("status");
  status.textContent = text;
  status.style.color = isError ? "#b42318" : "";
}

function fillForm(settings) {
  $("openaiBaseUrl").value = settings.openaiBaseUrl || "";
  $("openaiApiKey").value = settings.openaiApiKey || "";
  $("openaiModel").value = settings.openaiModel || "";
  $("libreEndpoint").value = settings.libreEndpoint || "";
  $("libreApiKey").value = settings.libreApiKey || "";
}

function collectForm() {
  return {
    openaiBaseUrl: $("openaiBaseUrl").value.trim() || DEFAULT_SETTINGS.openaiBaseUrl,
    openaiApiKey: $("openaiApiKey").value.trim(),
    openaiModel: $("openaiModel").value.trim() || DEFAULT_SETTINGS.openaiModel,
    libreEndpoint: $("libreEndpoint").value.trim() || DEFAULT_SETTINGS.libreEndpoint,
    libreApiKey: $("libreApiKey").value.trim()
  };
}

async function load() {
  const current = await storageGet(Object.keys(DEFAULT_SETTINGS));
  fillForm({ ...DEFAULT_SETTINGS, ...current });
}

async function save() {
  await storageSet(collectForm());
  setStatus("已保存");
}

async function init() {
  try {
    await load();
    $("save").addEventListener("click", () => {
      save().catch((error) => setStatus(error.message || String(error), true));
    });
    setStatus("就绪");
  } catch (error) {
    setStatus(error.message || String(error), true);
  }
}

init();
