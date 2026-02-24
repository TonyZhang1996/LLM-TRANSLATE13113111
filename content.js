"use strict";

(function () {
  const ATTR_PROCESSED = "data-itx-processed";
  const ATTR_REPLACED = "data-itx-replaced";
  const ATTR_ORIGINAL_HTML = "data-itx-original-html";
  const ATTR_TRANSLATED_TEXT = "data-itx-translated-text";
  const BLOCK_CLASS = "itx-translated-block";
  const REPLACED_CLASS = "itx-original-replaced";
  const TOAST_ID = "itx-extension-toast";
  const PAGE_VIEW_ATTR = "data-itx-page-view";
  const FAB_ID = "itx-floating-toggle";
  const FAB_TOP_ATTR = "data-itx-fab-top";
  const FAB_TOP_KEY = "itxFloatingButtonTop";
  const CANDIDATE_SELECTOR = [
    "p",
    "li",
    "blockquote",
    "figcaption",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "td",
    "th",
    "dd",
    "dt",
    "summary"
  ].join(",");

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

  const state = {
    running: false,
    observer: null,
    observerTimer: null,
    throttleTimer: null,
    debounceTimer: null,
    routeTimer: null,
    lastUrl: location.href,
    lastAutoRunAt: 0,
    pendingElements: new Set()
  };
  const loadingIndicatorMap = new WeakMap();
  let floatingButtonEl = null;
  let floatingDrag = null;

  function storageGet(keys) {
    return new Promise((resolve, reject) => {
      chrome.storage.local.get(keys, (result) => {
        if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
        resolve(result);
      });
    });
  }

  function normalizeText(text) {
    return String(text || "").replace(/\s+/g, " ").trim();
  }

  function asElement(node) {
    if (!node) return null;
    if (node.nodeType === Node.ELEMENT_NODE) return node;
    if (node.nodeType === Node.TEXT_NODE) return node.parentElement;
    return null;
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.closest("." + BLOCK_CLASS)) return false;
    if (el.closest("#" + TOAST_ID)) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function getElementText(el) {
    return normalizeText(el?.innerText || el?.textContent || "");
  }

  async function getStoredFabTop() {
    try {
      const data = await storageGet([FAB_TOP_KEY]);
      const value = Number(data?.[FAB_TOP_KEY]);
      if (!Number.isFinite(value)) return null;
      return Math.max(40, Math.min(window.innerHeight - 40, value));
    } catch (_) {
      return null;
    }
  }

  function saveFabTop(topPx) {
    const top = Math.round(topPx);
    chrome.storage.local.set({ [FAB_TOP_KEY]: top }, () => {});
  }

  function applyFabTop(btn, topPx) {
    const vh = window.innerHeight || document.documentElement.clientHeight || 800;
    const top = Math.max(40, Math.min(vh - 40, Number(topPx) || vh / 2));
    btn.style.top = `${Math.round(top)}px`;
    btn.style.transform = "translate(44%, -50%)";
    btn.setAttribute(FAB_TOP_ATTR, String(Math.round(top)));
  }

  function hasTranslationData() {
    return (
      document.querySelector("." + BLOCK_CLASS) ||
      document.querySelector("[" + ATTR_REPLACED + "]") ||
      document.querySelector("[" + ATTR_TRANSLATED_TEXT + "]")
    );
  }

  function getPageViewMode() {
    return document.documentElement.getAttribute(PAGE_VIEW_ATTR) || "translated";
  }

  function isShowingOriginal() {
    return getPageViewMode() === "original";
  }

  function setPageViewMode(mode) {
    document.documentElement.setAttribute(PAGE_VIEW_ATTR, mode);
    updateFloatingButtonState();
  }

  function getFloatingButton() {
    if (floatingButtonEl && floatingButtonEl.isConnected) return floatingButtonEl;
    let el = document.getElementById(FAB_ID);
    if (el) {
      floatingButtonEl = el;
      return el;
    }

    el = document.createElement("button");
    el.id = FAB_ID;
    el.className = "itx-fab";
    el.type = "button";
    el.innerHTML = '<span class="itx-fab-dot" aria-hidden="true"></span><span class="itx-fab-text">翻译</span>';
    applyFabTop(el, (window.innerHeight || 800) / 2);
    installFloatingButtonDrag(el);
    el.addEventListener("click", () => {
      if (floatingDrag?.moved) {
        floatingDrag.moved = false;
        return;
      }
      onFloatingButtonClick().catch((error) => {
        console.warn("[ITX] floating button failed:", error);
        showToast("操作失败: " + (error.message || String(error)), 2800);
        updateFloatingButtonState();
      });
    });
    document.documentElement.appendChild(el);
    floatingButtonEl = el;
    return el;
  }

  function installFloatingButtonDrag(btn) {
    const onPointerMove = (event) => {
      if (!floatingDrag || floatingDrag.pointerId !== event.pointerId) return;
      const nextTop = floatingDrag.startTop + (event.clientY - floatingDrag.startY);
      applyFabTop(btn, nextTop);
      if (Math.abs(event.clientY - floatingDrag.startY) > 4) {
        floatingDrag.moved = true;
      }
      event.preventDefault();
    };

    const onPointerUp = (event) => {
      if (!floatingDrag || floatingDrag.pointerId !== event.pointerId) return;
      try {
        btn.releasePointerCapture(event.pointerId);
      } catch (_) {}
      window.removeEventListener("pointermove", onPointerMove, true);
      window.removeEventListener("pointerup", onPointerUp, true);
      window.removeEventListener("pointercancel", onPointerUp, true);
      const top = Number(btn.getAttribute(FAB_TOP_ATTR) || btn.style.top.replace("px", ""));
      if (Number.isFinite(top)) saveFabTop(top);
      setTimeout(() => {
        if (floatingDrag) floatingDrag.moved = false;
      }, 0);
      floatingDrag = null;
    };

    btn.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      const currentTop = Number(btn.getAttribute(FAB_TOP_ATTR) || btn.style.top.replace("px", ""));
      floatingDrag = {
        pointerId: event.pointerId,
        startY: event.clientY,
        startTop: Number.isFinite(currentTop) ? currentTop : (window.innerHeight || 800) / 2,
        moved: false
      };
      btn.setPointerCapture(event.pointerId);
      window.addEventListener("pointermove", onPointerMove, true);
      window.addEventListener("pointerup", onPointerUp, true);
      window.addEventListener("pointercancel", onPointerUp, true);
    });
  }

  function updateFloatingButtonState() {
    const btn = floatingButtonEl?.isConnected ? floatingButtonEl : document.getElementById(FAB_ID);
    if (!btn) return;
    const textEl = btn.querySelector(".itx-fab-text");
    const hasData = !!hasTranslationData();
    let label = "翻译";
    if (state.running) {
      label = "翻译中";
    } else if (!hasData) {
      label = "翻译";
    } else if (isShowingOriginal()) {
      label = "译文";
    } else {
      label = "原文";
    }
    if (textEl) textEl.textContent = label;
    btn.setAttribute("aria-busy", state.running ? "true" : "false");
    btn.title = label;
  }

  async function onFloatingButtonClick() {
    if (state.running) return;
    const hasData = !!hasTranslationData();
    if (!hasData) {
      await translatePage({ showToast: true, viewportOnly: true });
      updateFloatingButtonState();
      return;
    }
    toggleOriginalView(true);
    updateFloatingButtonState();
  }

  function showLoadingIndicator(el) {
    if (!el || !el.isConnected) return;
    const current = loadingIndicatorMap.get(el);
    if (current && current.isConnected) return;

    const indicator = document.createElement("span");
    indicator.className = "itx-loading-indicator";
    indicator.setAttribute("aria-label", "正在翻译");
    indicator.title = "正在翻译";
    indicator.dataset.itxLoading = "1";
    el.insertAdjacentElement("afterend", indicator);
    loadingIndicatorMap.set(el, indicator);
  }

  function hideLoadingIndicator(el) {
    const indicator = loadingIndicatorMap.get(el);
    if (indicator && indicator.isConnected) {
      indicator.remove();
    }
    loadingIndicatorMap.delete(el);
  }

  function hasNestedCandidateWithText(el, minTextLength) {
    const children = el.querySelectorAll(`${CANDIDATE_SELECTOR}, [data-testid="tweetText"]`);
    for (const child of children) {
      if (child === el) continue;
      if (getElementText(child).length >= minTextLength) return true;
    }
    return false;
  }

  async function getSettings() {
    const current = await storageGet(Object.keys(DEFAULT_SETTINGS));
    return { ...DEFAULT_SETTINGS, ...current };
  }

  function getToast() {
    let toast = document.getElementById(TOAST_ID);
    if (toast) return toast;
    toast = document.createElement("div");
    toast.id = TOAST_ID;
    toast.className = "itx-toast";
    toast.hidden = true;
    document.documentElement.appendChild(toast);
    return toast;
  }

  function showToast(message, timeout = 2200) {
    const toast = getToast();
    toast.textContent = message;
    toast.hidden = false;
    window.clearTimeout(showToast._timer);
    showToast._timer = window.setTimeout(() => {
      toast.hidden = true;
    }, timeout);
  }

  function requestTranslations(texts) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ type: "ITX_TRANSLATE_BATCH", texts }, (response) => {
        if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
        if (!response?.ok) return reject(new Error(response?.error || "翻译失败"));
        resolve(response.translations || []);
      });
    });
  }

  function isNearViewport(el, expandScreens = 1.5) {
    const rect = el.getBoundingClientRect();
    const vh = window.innerHeight || document.documentElement.clientHeight || 800;
    const margin = Math.max(240, vh * expandScreens);
    return rect.bottom >= -margin && rect.top <= vh + margin;
  }

  function viewportDistance(el) {
    const rect = el.getBoundingClientRect();
    const vh = window.innerHeight || document.documentElement.clientHeight || 800;
    const center = vh / 2;
    if (rect.bottom < 0) return Math.abs(rect.bottom - center);
    if (rect.top > vh) return Math.abs(rect.top - center);
    return Math.abs((rect.top + rect.bottom) / 2 - center);
  }

  function addPendingElement(node) {
    const el = asElement(node);
    if (!el || !el.isConnected) return;
    state.pendingElements.add(el);
  }

  function flushPendingElements() {
    const arr = [];
    state.pendingElements.forEach((el) => {
      if (el && el.isConnected) arr.push(el);
    });
    state.pendingElements.clear();
    return arr;
  }

  function runAutoTranslateFromQueue() {
    window.clearTimeout(state.throttleTimer);
    state.throttleTimer = null;
    if (state.running) {
      state.throttleTimer = window.setTimeout(() => {
        runAutoTranslateFromQueue();
      }, 700);
      return;
    }
    state.lastAutoRunAt = Date.now();
    const seedElements = flushPendingElements();
    translatePage({ showToast: false, seedElements, viewportOnly: true });
  }

  function scheduleAutoTranslate() {
    const throttleMs = 900;
    const debounceMs = 1400;
    const now = Date.now();
    const elapsed = now - state.lastAutoRunAt;

    window.clearTimeout(state.debounceTimer);
    state.debounceTimer = window.setTimeout(() => {
      runAutoTranslateFromQueue();
    }, debounceMs);

    if (elapsed >= throttleMs) {
      runAutoTranslateFromQueue();
      return;
    }

    if (!state.throttleTimer) {
      state.throttleTimer = window.setTimeout(() => {
        runAutoTranslateFromQueue();
      }, throttleMs - elapsed);
    }
  }

  function getTargetLangFamily(targetLang) {
    const lang = String(targetLang || "").toLowerCase();
    if (lang.startsWith("zh")) return "zh";
    if (lang.startsWith("ja")) return "ja";
    if (lang.startsWith("ko")) return "ko";
    if (lang.startsWith("en")) return "en";
    return "other";
  }

  function containsChineseChar(text) {
    const s = String(text || "");
    for (const ch of s) {
      const code = ch.codePointAt(0) || 0;
      const isCjk =
        (code >= 0x4e00 && code <= 0x9fff) ||
        (code >= 0x3400 && code <= 0x4dbf) ||
        (code >= 0x20000 && code <= 0x2a6df) ||
        (code >= 0x2a700 && code <= 0x2b73f) ||
        (code >= 0x2b740 && code <= 0x2b81f) ||
        (code >= 0x2b820 && code <= 0x2ceaf) ||
        (code >= 0xf900 && code <= 0xfaff);
      if (isCjk) return true;
    }
    return false;
  }

  function containsTraditionalHintChar(text) {
    return /[體臺萬與專東絲兩嚴喪個豐臨為麗舉麼義樂喬習鄉書買亂爭於雲亞產親複觀觸計訂訊訴評詞詩試話該詳誤語請讀變讓貝財責賬質購轉辦這還進遠違連適選醫邊郵鄧鄭釋鐘鐵開關電腦網頁點擊評論顯示譯]/.test(
      String(text || "")
    );
  }

  function isSimplifiedChineseTarget(targetLang) {
    const lang = String(targetLang || "").toLowerCase();
    return lang.startsWith("zh-cn") || lang.startsWith("zh-sg") || lang.includes("hans");
  }

  function shouldSkipTranslationForText(text, settings) {
    const targetFamily = getTargetLangFamily(settings.targetLang);
    if (targetFamily !== "zh") return false;
    if (!containsChineseChar(text)) return false;
    if (isSimplifiedChineseTarget(settings.targetLang) && containsTraditionalHintChar(text)) {
      return false;
    }
    return true;
  }

  function expandToCandidateElements(seedElements) {
    const out = [];
    const seen = new Set();
    const push = (el) => {
      if (!el || seen.has(el)) return;
      seen.add(el);
      out.push(el);
    };

    for (const seed of seedElements || []) {
      const el = asElement(seed);
      if (!el) continue;
      if (el.matches?.(CANDIDATE_SELECTOR) || el.matches?.('[data-testid="tweetText"]')) {
        push(el);
      }
      const tweetParent = el.closest?.('[data-testid="tweetText"]');
      if (tweetParent) push(tweetParent);
      el.querySelectorAll?.(`${CANDIDATE_SELECTOR}, [data-testid="tweetText"]`).forEach(push);
    }
    return out;
  }

  function collectCandidates(settings, options = {}) {
    const minTextLength = Math.max(1, Number(settings.minTextLength) || 8);
    const maxBlocks = Math.max(1, Number(settings.maxBlocks) || 120);
    const all = Array.from(document.querySelectorAll(CANDIDATE_SELECTOR));
    const xSpecific = Array.from(document.querySelectorAll('[data-testid="tweetText"]'));
    const seedCandidates = expandToCandidateElements(options.seedElements || []);
    const merged = Array.from(new Set([...seedCandidates, ...xSpecific, ...all]));
    const candidates = [];
    const viewportOnly = options.viewportOnly !== false;
    const seedSet = new Set(seedCandidates);

    for (const el of merged) {
      if (candidates.length >= maxBlocks) break;
      if (!isVisible(el)) continue;
      if (el.hasAttribute(ATTR_PROCESSED)) continue;
      if (el.closest("pre, code, textarea, input, button, nav, header, footer")) continue;
      if (viewportOnly && !isNearViewport(el, 1.5)) continue;
      const text = getElementText(el);
      if (text.length < minTextLength || text.length > 4000) continue;
      if (hasNestedCandidateWithText(el, minTextLength)) continue;
      candidates.push({ el, text });
    }

    candidates.sort((a, b) => {
      const aSeed = seedSet.has(a.el) ? 1 : 0;
      const bSeed = seedSet.has(b.el) ? 1 : 0;
      if (aSeed !== bSeed) return bSeed - aSeed;
      return viewportDistance(a.el) - viewportDistance(b.el);
    });

    return candidates.slice(0, maxBlocks);
  }

  function injectTranslation(item, translatedText, settings) {
    const { el } = item;
    const displayMode = settings.displayMode || "bilingual";
    hideLoadingIndicator(el);

    if (displayMode === "translationOnly") {
      if (!el.hasAttribute(ATTR_REPLACED)) {
        el.setAttribute(ATTR_ORIGINAL_HTML, el.innerHTML);
      }
      el.setAttribute(ATTR_TRANSLATED_TEXT, translatedText);
      if (!isShowingOriginal()) {
        el.textContent = translatedText;
        el.classList.add(REPLACED_CLASS);
      }
      el.setAttribute(ATTR_REPLACED, "1");
      el.setAttribute(ATTR_PROCESSED, "1");
      const extraBlock = el.nextElementSibling;
      if (extraBlock && extraBlock.classList.contains(BLOCK_CLASS)) extraBlock.remove();
      return;
    }

    const next = el.nextElementSibling;
    if (next && (next.classList.contains(BLOCK_CLASS) || next.classList.contains("itx-loading-indicator"))) {
      next.remove();
    }

    const block = document.createElement("div");
    block.className = BLOCK_CLASS;

    const label = document.createElement("span");
    label.className = "itx-translated-label";
    label.textContent = "译文";
    const text = document.createElement("span");
    text.textContent = translatedText;

    block.append(label, text);
    if (isShowingOriginal()) {
      block.hidden = true;
    }
    el.insertAdjacentElement("afterend", block);
    el.setAttribute(ATTR_PROCESSED, "1");
  }

  function showOriginalView(showNotice = true) {
    setPageViewMode("original");
    document.querySelectorAll(".itx-loading-indicator").forEach((node) => node.remove());
    document.querySelectorAll("." + BLOCK_CLASS).forEach((node) => {
      node.hidden = true;
    });
    document.querySelectorAll("[" + ATTR_REPLACED + "]").forEach((node) => {
      const originalHtml = node.getAttribute(ATTR_ORIGINAL_HTML);
      if (originalHtml !== null) node.innerHTML = originalHtml;
      node.classList.remove(REPLACED_CLASS);
    });
    if (showNotice) showToast("已显示原文");
    updateFloatingButtonState();
    return { showingOriginal: true };
  }

  function showTranslatedView(showNotice = true) {
    setPageViewMode("translated");
    document.querySelectorAll("." + BLOCK_CLASS).forEach((node) => {
      node.hidden = false;
    });
    document.querySelectorAll("[" + ATTR_REPLACED + "]").forEach((node) => {
      const translatedText = node.getAttribute(ATTR_TRANSLATED_TEXT);
      if (!translatedText) return;
      node.textContent = translatedText;
      node.classList.add(REPLACED_CLASS);
    });
    if (showNotice) showToast("已显示译文");
    updateFloatingButtonState();
    return { showingOriginal: false };
  }

  function toggleOriginalView(showNotice = true) {
    if (isShowingOriginal()) {
      return showTranslatedView(showNotice);
    }
    return showOriginalView(showNotice);
  }

  function clearTranslations(showNotice = true) {
    setPageViewMode("translated");
    document.querySelectorAll(".itx-loading-indicator").forEach((node) => node.remove());
    document.querySelectorAll("." + BLOCK_CLASS).forEach((node) => node.remove());
    document.querySelectorAll("[" + ATTR_REPLACED + "]").forEach((node) => {
      const originalHtml = node.getAttribute(ATTR_ORIGINAL_HTML);
      if (originalHtml !== null) node.innerHTML = originalHtml;
      node.removeAttribute(ATTR_REPLACED);
      node.removeAttribute(ATTR_ORIGINAL_HTML);
      node.removeAttribute(ATTR_TRANSLATED_TEXT);
      node.classList.remove(REPLACED_CLASS);
    });
    document.querySelectorAll("[" + ATTR_PROCESSED + "]").forEach((node) => {
      node.removeAttribute(ATTR_PROCESSED);
    });
    updateFloatingButtonState();
    if (showNotice) showToast("已显示原文");
    return { cleared: true };
  }

  async function translatePage(options = {}) {
    if (state.running) return { translated: 0, skipped: true, reason: "running" };
    state.running = true;
    updateFloatingButtonState();

    try {
      const settings = await getSettings();
      if (!settings.enabled) {
        if (options.showToast !== false) showToast("扩展已关闭，请先启用");
        return { translated: 0, skipped: true, reason: "disabled" };
      }

      const candidates = collectCandidates(settings, options);
      if (!candidates.length) {
        if (options.showToast !== false) showToast("未找到可翻译段落");
        return { translated: 0 };
      }

      const batchSize = Math.max(1, Number(settings.batchSize) || 8);
      const maxConcurrency = 2;
      let translatedCount = 0;
      const batches = [];
      for (let i = 0; i < candidates.length; i += batchSize) {
        batches.push(candidates.slice(i, i + batchSize));
      }

      const processBatch = async (batch) => {
        const toTranslate = [];
        const resultMap = new Array(batch.length).fill(null);

        for (let j = 0; j < batch.length; j += 1) {
          const item = batch[j];
          if (shouldSkipTranslationForText(item.text, settings)) {
            item.el.setAttribute(ATTR_PROCESSED, "1");
            hideLoadingIndicator(item.el);
            continue;
          }
          toTranslate.push({ index: j, text: item.text });
        }

        if (toTranslate.length) {
          try {
            for (const item of toTranslate) {
              showLoadingIndicator(batch[item.index].el);
            }

            const texts = toTranslate.map((it) => it.text);
            const translations = await requestTranslations(texts);
            for (let k = 0; k < toTranslate.length; k += 1) {
              resultMap[toTranslate[k].index] = translations[k];
            }
          } finally {
            for (const item of toTranslate) {
              hideLoadingIndicator(batch[item.index].el);
            }
          }
        }

        let count = 0;
        for (let j = 0; j < batch.length; j += 1) {
          const translated = normalizeText(resultMap[j] || "");
          if (!translated) continue;
          injectTranslation(batch[j], translated, settings);
          count += 1;
        }
        return count;
      };

      let cursor = 0;
      const workers = Array.from({ length: Math.min(maxConcurrency, batches.length) }, async () => {
        let local = 0;
        while (cursor < batches.length) {
          const index = cursor;
          cursor += 1;
          local += await processBatch(batches[index]);
        }
        return local;
      });
      const counts = await Promise.all(workers);
      translatedCount = counts.reduce((sum, n) => sum + n, 0);

      if (options.showToast !== false) showToast(`已翻译 ${translatedCount} 个段落`);
      return { translated: translatedCount };
    } catch (error) {
      console.error("[ITX] translatePage failed:", error);
      showToast("翻译失败: " + (error.message || String(error)), 4000);
      return { translated: 0, error: error.message || String(error) };
    } finally {
      state.running = false;
      updateFloatingButtonState();
    }
  }

  async function configureObserver() {
    const settings = await getSettings();
    if (!settings.enabled || !settings.autoTranslateDynamic) {
      if (state.observer) {
        state.observer.disconnect();
        state.observer = null;
      }
      return;
    }

    if (state.observer) return;
    const root = document.body || document.documentElement;
    if (!root) return;

    state.observer = new MutationObserver((mutations) => {
      const hasRelevantChanges = mutations.some((m) => {
        if (m.type === "characterData") {
          const parent = m.target?.parentElement;
          return !!(parent && isVisible(parent));
        }
        return Array.from(m.addedNodes || []).some((n) => n.nodeType === Node.ELEMENT_NODE);
      });
      if (!hasRelevantChanges) return;
      for (const m of mutations) {
        if (m.type === "characterData") {
          addPendingElement(m.target);
          continue;
        }
        Array.from(m.addedNodes || []).forEach(addPendingElement);
      }
      scheduleAutoTranslate();
    });

    state.observer.observe(root, {
      childList: true,
      subtree: true,
      characterData: true
    });
  }

  function handleSpaRouteMaybeChanged() {
    const currentUrl = location.href;
    if (currentUrl === state.lastUrl) return;
    state.lastUrl = currentUrl;

    window.clearTimeout(state.routeTimer);
    state.routeTimer = window.setTimeout(async () => {
      try {
        const settings = await getSettings();
        if (!settings.enabled || !settings.autoTranslateOnOpen) return;
        clearTranslations(false);
        translatePage({ showToast: false, viewportOnly: true });
      } catch (error) {
        console.warn("[ITX] route auto-translate failed:", error);
      }
    }, 900);
  }

  function setupSpaNavigationHooks() {
    if (window.__itxSpaHooksInstalled) return;
    window.__itxSpaHooksInstalled = true;

    const wrapHistory = (methodName) => {
      const original = history[methodName];
      if (typeof original !== "function") return;
      history[methodName] = function (...args) {
        const result = original.apply(this, args);
        window.dispatchEvent(new Event("itx:urlchange"));
        return result;
      };
    };

    wrapHistory("pushState");
    wrapHistory("replaceState");

    window.addEventListener("popstate", handleSpaRouteMaybeChanged);
    window.addEventListener("hashchange", handleSpaRouteMaybeChanged);
    window.addEventListener("itx:urlchange", handleSpaRouteMaybeChanged);
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message.type !== "string") return;

    if (message.type === "ITX_RUN_TRANSLATE") {
      translatePage({ showToast: true }).then((result) => {
        sendResponse({ ok: true, result });
      });
      return true;
    }

    if (message.type === "ITX_CLEAR_TRANSLATIONS") {
      sendResponse({ ok: true, result: clearTranslations(true) });
      return;
    }

    if (message.type === "ITX_TOGGLE_ORIGINAL_VIEW") {
      sendResponse({ ok: true, result: toggleOriginalView(true) });
      return;
    }

    if (message.type === "ITX_GET_VIEW_STATE") {
      sendResponse({ ok: true, result: { showingOriginal: isShowingOriginal() } });
      return;
    }

    if (message.type === "ITX_PING") {
      sendResponse({ ok: true });
    }
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") return;
    if (changes.enabled || changes.autoTranslateDynamic) {
      configureObserver().catch((error) => console.warn("[ITX] observer config failed:", error));
    }
    if (changes.autoTranslateOnOpen) {
      handleSpaRouteMaybeChanged();
    }
  });

  async function init() {
    try {
      setPageViewMode("translated");
      const btn = getFloatingButton();
      const storedTop = await getStoredFabTop();
      if (storedTop !== null) applyFabTop(btn, storedTop);
      updateFloatingButtonState();
      setupSpaNavigationHooks();
      await configureObserver();
      const settings = await getSettings();
      if (settings.enabled && settings.autoTranslateOnOpen) {
        window.setTimeout(() => {
          translatePage({ showToast: true });
        }, 900);
      }
    } catch (error) {
      console.warn("[ITX] init failed:", error);
    }
  }

  window.addEventListener("resize", () => {
    const btn = floatingButtonEl?.isConnected ? floatingButtonEl : document.getElementById(FAB_ID);
    if (!btn) return;
    const currentTop = Number(btn.getAttribute(FAB_TOP_ATTR) || btn.style.top.replace("px", ""));
    if (Number.isFinite(currentTop)) applyFabTop(btn, currentTop);
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
})();
