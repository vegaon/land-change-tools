/**
 * 前端主控邏輯：縣市/鄉鎮/地段連動、地號正規化、NLSC 雙端點查詢與出圖觸發。
 */
(function () {
  'use strict';

  const PER_REQUEST_TIMEOUT_MS = 15000;
  const TOTAL_QUERY_TIMEOUT_MS = 20000;
  const SECTION_LOAD_TIMEOUT_MS = 15000;

  // 預設維持正式值 15 秒 / 20 秒，僅供測試注入縮短逾時驗證
  const runtimeTimeouts = {
    perRequestMs: PER_REQUEST_TIMEOUT_MS,
    totalQueryMs: TOTAL_QUERY_TIMEOUT_MS,
    sectionLoadMs: SECTION_LOAD_TIMEOUT_MS,
  };

  // §4 縣市代碼（MOI 通用碼）
  const CITIES = [
    { code: 'A', name: '臺北市' },
    { code: 'B', name: '臺中市' },
    { code: 'C', name: '基隆市' },
    { code: 'D', name: '臺南市' },
    { code: 'E', name: '高雄市' },
    { code: 'F', name: '新北市' },
    { code: 'G', name: '宜蘭縣' },
    { code: 'H', name: '桃園市' },
    { code: 'I', name: '嘉義市' },
    { code: 'J', name: '新竹縣' },
    { code: 'K', name: '苗栗縣' },
    { code: 'M', name: '南投縣' },
    { code: 'N', name: '彰化縣' },
    { code: 'O', name: '新竹市' },
    { code: 'P', name: '雲林縣' },
    { code: 'Q', name: '嘉義縣' },
    { code: 'T', name: '屏東縣' },
    { code: 'U', name: '臺東縣' },
    { code: 'V', name: '花蓮縣' },
    { code: 'W', name: '金門縣' },
    { code: 'X', name: '澎湖縣' },
    { code: 'Z', name: '連江縣' },
  ];

  // §5.2 地目代碼對照表
  const LAND_TYPE_MAP = {
    A: '建',
    B: '見',
    C: '田',
    D: '旱',
    E: '林',
    F: '養',
    G: '牧',
    H: '礦',
    I: '鹽',
    J: '池',
    K: '溜',
    L: '溝',
    M: '道',
    N: '雜',
  };

  const sectionCache = new Map();
  const parcelMaskCache = new Map();

  let isLoadingSections = false;
  let isGenerating = false;
  let cityLoadSeq = 0;
  let cityLoadController = null;
  let generationToken = 0;
  let activeGenerateController = null;

  const els = {
    citySelect: document.getElementById('citySelect'),
    townSelect: document.getElementById('townSelect'),
    sectionSelect: document.getElementById('sectionSelect'),
    industrySelect: document.getElementById('industrySelect'),
    landNoInput: document.getElementById('landNoInput'),
    generateBtn: document.getElementById('generateBtn'),
    optOverview2km: document.getElementById('optOverview2km'),
    optOverviewCadastral: document.getElementById('optOverviewCadastral'),
    optDetail3Road: document.getElementById('optDetail3Road'),
    optDetail3Satellite: document.getElementById('optDetail3Satellite'),
    optDetail5Road: document.getElementById('optDetail5Road'),
    optDetail5Satellite: document.getElementById('optDetail5Satellite'),
    detailPausedNote: document.getElementById('detailPausedNote'),
    outputFormatSelect: document.getElementById('outputFormatSelect'),
    siteLabelModeDefault: document.getElementById('siteLabelModeDefault'),
    siteLabelModeCase: document.getElementById('siteLabelModeCase'),
    caseNameInput: document.getElementById('caseNameInput'),
    optRecyclers: document.getElementById('optRecyclers'),
    recyclerPanel: document.getElementById('recyclerPanel'),
    recyclerSourceAuto: document.getElementById('recyclerSourceAuto'),
    recyclerSourceManual: document.getElementById('recyclerSourceManual'),
    registryPanel: document.getElementById('registryPanel'),
    manualPanel: document.getElementById('manualPanel'),
    registryItemSelect: document.getElementById('registryItemSelect'),
    registryCitySelect: document.getElementById('registryCitySelect'),
    registryQueryBtn: document.getElementById('registryQueryBtn'),
    registryShowDate: document.getElementById('registryShowDate'),
    registryStatus: document.getElementById('registryStatus'),
    registryResult: document.getElementById('registryResult'),
    registrySearch: document.getElementById('registrySearch'),
    registryShowFar: document.getElementById('registryShowFar'),
    registryBody: document.getElementById('registryBody'),
    openMapBtn: document.getElementById('openMapBtn'),
    liveMapSection: document.getElementById('liveMapSection'),
    liveMap: document.getElementById('liveMap'),
    mapStatus: document.getElementById('mapStatus'),
    captureBtn: document.getElementById('captureBtn'),
    mapLayerRoad: document.getElementById('mapLayerRoad'),
    mapLayerSat: document.getElementById('mapLayerSat'),
    mapShowSite: document.getElementById('mapShowSite'),
    mapHomeBtn: document.getElementById('mapHomeBtn'),
    recyclerListInput: document.getElementById('recyclerListInput'),
    recyclerItemInput: document.getElementById('recyclerItemInput'),
    recyclerSourceInput: document.getElementById('recyclerSourceInput'),
    recyclerVersionInput: document.getElementById('recyclerVersionInput'),
    recyclerResult: document.getElementById('recyclerResult'),
    recyclerStatement: document.getElementById('recyclerStatement'),
    recyclerCopyBtn: document.getElementById('recyclerCopyBtn'),
    recyclerResultBody: document.getElementById('recyclerResultBody'),
    recyclerConfirm: document.getElementById('recyclerConfirm'),
    recyclerConfirmHint: document.getElementById('recyclerConfirmHint'),
    recyclerNotes: document.getElementById('recyclerNotes'),
    snapshotInfo: document.getElementById('snapshotInfo'),
    statusBox: document.getElementById('statusBox'),
    landInfoSection: document.getElementById('landInfoSection'),
    landInfoBody: document.getElementById('landInfoBody'),
    previewSection: document.getElementById('previewSection'),
    previewCanvasSize: document.getElementById('previewCanvasSize'),
    previewImage: document.getElementById('previewImage'),
    downloadLink: document.getElementById('downloadLink'),
    fileNameHint: document.getElementById('fileNameHint'),
    generatedFilesPanel: document.getElementById('generatedFilesPanel'),
    generatedFilesList: document.getElementById('generatedFilesList'),
  };

  // R5-4：已改用真實地籍多邊形，重新開啟基地放大圖
  const DETAIL_MAP_ENABLED = true;

  const DOWNLOAD_INTERVAL_MS = 300;
  let lastGeneratedOutputs = [];

  const ALL_DETAIL_OPTION_DEFS = [
    { id: 'optDetail3Road', el: els.optDetail3Road, scaleFactor: 3, layer: 'EMAP', layerShort: '道路', label: '基地放大 3 倍－道路圖' },
    { id: 'optDetail3Satellite', el: els.optDetail3Satellite, scaleFactor: 3, layer: 'PHOTO2', layerShort: '衛星', label: '基地放大 3 倍－衛星航照圖' },
    { id: 'optDetail5Road', el: els.optDetail5Road, scaleFactor: 5, layer: 'EMAP', layerShort: '道路', label: '基地放大 5 倍－道路圖' },
    { id: 'optDetail5Satellite', el: els.optDetail5Satellite, scaleFactor: 5, layer: 'PHOTO2', layerShort: '衛星', label: '基地放大 5 倍－衛星航照圖' },
  ];

  function getDetailOptionDefs() {
    if (!DETAIL_MAP_ENABLED) return [];
    return ALL_DETAIL_OPTION_DEFS.slice();
  }

  function isCaseNameMode() {
    return Boolean(els.siteLabelModeCase && els.siteLabelModeCase.checked);
  }

  function isOverviewSelected() {
    return Boolean(els.optOverview2km && els.optOverview2km.checked);
  }

  function isRecyclerMode() {
    return Boolean(els.optRecyclers && els.optRecyclers.checked);
  }

  function isRegistryMode() {
    return Boolean(els.recyclerSourceAuto && els.recyclerSourceAuto.checked);
  }

  function getRecyclerInputs() {
    return [els.recyclerListInput, els.recyclerItemInput, els.recyclerSourceInput, els.recyclerVersionInput].filter(Boolean);
  }

  /**
   * 讀取鄰近回收場設定；未勾選回傳 null。自行貼上名單時來源必填，版本可不填。
   */
  function readRecyclerOptions() {
    if (!isRecyclerMode()) return null;
    if (!window.RecyclerMarks) {
      throw new Error('鄰近回收場標示模組未載入，請重新整理頁面後再試');
    }
    if (isRegistryMode()) return readRegistryOptions();
    const meta = {
      auto: false,
      item: els.recyclerItemInput.value.trim(),
      source: els.recyclerSourceInput.value.trim(),
      version: els.recyclerVersionInput.value.trim(),
    };
    if (!meta.item) throw new Error('請填寫鄰近回收場的回收項目（例：廢機動車輛）');
    if (!meta.source) throw new Error('請填寫官方名單來源（例：桃園市政府環境管理處）');
    return { entries: window.RecyclerMarks.parseRecyclerList(els.recyclerListInput.value), meta };
  }

  function renderRecyclerResult(result, meta) {
    if (!els.recyclerResult || !result) return;
    lastRecyclerResult = { result, meta };
    updateRecyclerStatement();
    els.recyclerResultBody.innerHTML = '';
    const rows = result.inside.map((e) => [String(e.no), e.name, e.distanceText, String(e.displayM)])
      .concat((meta.auto ? result.outside.slice(0, 5) : result.outside).map((e) => ['未列入', e.name, `${e.distanceText}（超過 2 公里）`, String(e.displayM)]));
    for (const cells of rows) {
      const tr = document.createElement('tr');
      for (const val of cells) {
        const td = document.createElement('td');
        td.textContent = val;
        tr.appendChild(td);
      }
      els.recyclerResultBody.appendChild(tr);
    }
    // 即時名單涵蓋全縣市，2 公里外只列最近 5 家；界線警示也只取 2 公里附近的
    els.recyclerNotes.textContent = result.warnings.concat(meta.notes || []).join('；');
    els.recyclerResult.classList.remove('hidden');
  }

  let recyclerCopyTimer = null;
  let lastRecyclerResult = null;

  function updateRecyclerStatement() {
    if (!lastRecyclerResult) return;
    // 還有業者沒定位也沒確認時，不得寫成總家數或「查無」
    const pending = lastRecyclerResult.meta.pending || 0;
    if (els.recyclerConfirm) {
      els.recyclerConfirm.disabled = pending > 0;
      if (pending) els.recyclerConfirm.checked = false;
      els.recyclerConfirmHint.textContent = pending ? `還有 ${pending} 家未定位，請先在名單補座標或勾選「確認不在 2 公里內」，再重新產生圖面。` : '';
    }
    const confirmed = pending === 0 && Boolean(els.recyclerConfirm && els.recyclerConfirm.checked);
    els.recyclerStatement.value = window.RecyclerMarks.buildStatement(lastRecyclerResult.result, lastRecyclerResult.meta, confirmed);
    resetRecyclerCopyBtn();
  }

  function resetRecyclerCopyBtn() {
    clearTimeout(recyclerCopyTimer);
    if (els.recyclerCopyBtn) els.recyclerCopyBtn.textContent = '複製正文句';
  }

  function clearRecyclerResult() {
    if (!els.recyclerResult) return;
    els.recyclerResult.classList.add('hidden');
    lastRecyclerResult = null;
    if (els.recyclerConfirm) els.recyclerConfirm.checked = false;
    els.recyclerStatement.value = '';
    els.recyclerResultBody.innerHTML = '';
    els.recyclerNotes.textContent = '';
    resetRecyclerCopyBtn();
  }

  async function onRecyclerCopy() {
    const text = els.recyclerStatement.value;
    if (!text) return;
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch (_) {
      // http 內網頁面沒有 clipboard API，改用選取複製
      els.recyclerStatement.select();
      try {
        copied = document.execCommand('copy');
      } catch (err) {
        copied = false;
      }
    }
    if (els.recyclerStatement.value !== text) return; // 等待期間結果已清除或更新
    els.recyclerCopyBtn.textContent = copied ? '已複製' : '請按 Ctrl+C 複製';
    clearTimeout(recyclerCopyTimer);
    recyclerCopyTimer = setTimeout(resetRecyclerCopyBtn, copied ? 1500 : 5000);
  }

  function syncControlStates() {
    if (els.optRecyclers) {
      els.optRecyclers.disabled = isGenerating;
      if (els.recyclerPanel) {
        els.recyclerPanel.classList[isRecyclerMode() ? 'remove' : 'add']('hidden');
      }
      for (const input of getRecyclerInputs()) {
        input.disabled = isGenerating;
      }
      if (els.recyclerSourceAuto) {
        const auto = isRegistryMode();
        els.registryPanel.classList[auto ? 'remove' : 'add']('hidden');
        els.manualPanel.classList[auto ? 'add' : 'remove']('hidden');
        const locked = isGenerating || Boolean(siteTask);
        for (const el of [els.recyclerSourceAuto, els.recyclerSourceManual, els.registryItemSelect, els.registryCitySelect, els.registryShowDate]) {
          el.disabled = isGenerating;
        }
        els.registryQueryBtn.disabled = locked;
        for (const el of els.registryBody.querySelectorAll('input')) el.disabled = isGenerating || el.dataset.locked === '1';
      }
    }
    els.generateBtn.disabled = isLoadingSections || isGenerating;
    if (els.openMapBtn) {
      els.openMapBtn.disabled = isLoadingSections || isGenerating || Boolean(siteTask);
      els.captureBtn.disabled = isGenerating;
    }
    if (!isGenerating && els.generateBtn.textContent !== '產生圖面') {
      els.generateBtn.textContent = '產生圖面';
    }
    els.citySelect.disabled = isGenerating;
    els.townSelect.disabled = isLoadingSections || isGenerating;
    els.sectionSelect.disabled = isLoadingSections || isGenerating;
    els.industrySelect.disabled = isGenerating;
    els.landNoInput.disabled = isGenerating;
    if (els.outputFormatSelect) {
      els.outputFormatSelect.disabled = isGenerating;
    }
    if (els.optOverview2km) {
      els.optOverview2km.disabled = isGenerating;
    }
    if (els.optOverviewCadastral) {
      els.optOverviewCadastral.disabled = isGenerating || !(isOverviewSelected() || isRecyclerMode());
    }
    if (els.siteLabelModeDefault) {
      els.siteLabelModeDefault.disabled = isGenerating;
    }
    if (els.siteLabelModeCase) {
      els.siteLabelModeCase.disabled = isGenerating;
    }
    if (els.caseNameInput) {
      els.caseNameInput.disabled = isGenerating || !isCaseNameMode();
    }
    if (els.detailPausedNote && els.detailPausedNote.classList) {
      if (DETAIL_MAP_ENABLED) {
        els.detailPausedNote.classList.add('hidden');
      } else {
        els.detailPausedNote.classList.remove('hidden');
      }
    }
    // 一律遍歷四個固定選項（避免 DETAIL_MAP_ENABLED=false 時因 getDetailOptionDefs() 為空而成為死碼）
    for (const def of ALL_DETAIL_OPTION_DEFS) {
      const boxEl = def.el || document.getElementById(def.id);
      if (boxEl) {
        boxEl.disabled = isGenerating || !DETAIL_MAP_ENABLED;
        if (!DETAIL_MAP_ENABLED) {
          boxEl.checked = false;
        }
      }
    }
  }

  function invalidateGeneration(reason) {
    generationToken += 1;
    if (activeGenerateController) {
      activeGenerateController.abort(new Error(reason || '查詢條件已變更，取消本次出圖'));
      activeGenerateController = null;
    }
    if (isGenerating) {
      isGenerating = false;
    }
    syncControlStates();
  }

  function setStatus(type, message) {
    if (!message) {
      els.statusBox.className = 'status-box hidden';
      els.statusBox.textContent = '';
      return;
    }
    els.statusBox.className = `status-box ${type}`;
    els.statusBox.textContent = message;
  }

  function clearOutputs() {
    lastGeneratedOutputs = [];
    els.landInfoSection.classList.add('hidden');
    els.landInfoBody.innerHTML = '';
    els.previewSection.classList.add('hidden');
    clearRecyclerResult();
    els.previewImage.removeAttribute('src');
    els.downloadLink.removeAttribute('href');
    els.downloadLink.removeAttribute('download');
    els.fileNameHint.textContent = '';
    if (els.generatedFilesPanel) {
      els.generatedFilesPanel.classList.add('hidden');
    }
    if (els.generatedFilesList) {
      els.generatedFilesList.innerHTML = '';
    }
  }

  function makeAbortError(reason) {
    if (reason instanceof Error) {
      return reason;
    }
    const err = new Error(typeof reason === 'string' && reason ? reason : '請求已取消');
    err.name = 'AbortError';
    return err;
  }

  /**
   * 附帶硬截止時間與上層 AbortSignal 串接的完整請求封裝：
   * 由 fetch 發出請求、完整讀取本文至解析完成，全部涵蓋於同一截止範圍內，
   * 計時器與父層中止監聽器一律於 finally 才解除。
   */
  async function fetchAndReadWithTimeout(url, timeoutMs, parentSignal, timeoutMessage, readAndParse) {
    const controller = new AbortController();
    let timedOut = false;
    let onParentAbort = null;
    let onControllerAbort = null;

    if (parentSignal) {
      if (parentSignal.aborted) {
        controller.abort(parentSignal.reason);
      } else {
        onParentAbort = () => controller.abort(parentSignal.reason);
        parentSignal.addEventListener('abort', onParentAbort, { once: true });
      }
    }

    const abortPromise = new Promise((_, reject) => {
      const rejectNow = () => {
        reject(timedOut ? new Error(timeoutMessage) : makeAbortError(controller.signal.reason));
      };
      if (controller.signal.aborted) {
        rejectNow();
        return;
      }
      onControllerAbort = rejectNow;
      controller.signal.addEventListener('abort', onControllerAbort, { once: true });
    });
    // 防止瞬態未捕捉拒絕警告
    abortPromise.catch(() => {});

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(timeoutMessage));
    }, timeoutMs);

    try {
      const resp = await Promise.race([
        fetch(url, { signal: controller.signal }),
        abortPromise,
      ]);
      return await Promise.race([
        Promise.resolve().then(() => readAndParse(resp)),
        abortPromise,
      ]);
    } catch (err) {
      if (timedOut) {
        throw new Error(timeoutMessage);
      }
      if (parentSignal && parentSignal.aborted) {
        throw makeAbortError(parentSignal.reason);
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (parentSignal && onParentAbort) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
      if (onControllerAbort) {
        controller.signal.removeEventListener('abort', onControllerAbort);
      }
    }
  }

  /**
   * 將全形數字與各類連字號轉為半形。
   */
  function toHalfWidth(str) {
    return String(str || '')
      .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
      .replace(/[－—–‐‑−﹣]/g, '-');
  }

  /**
   * 正規化單筆地號為 8 位（主號 4 位 + 子號 4 位，補零）。
   * 接受：669、669-0、669之1、0669-0000、06690000。
   */
  function normalizeLandNo(rawToken) {
    const cleaned = toHalfWidth(rawToken)
      .trim()
      .replace(/(\d+)\s*之\s*(\d+)/g, '$1-$2');
    if (!cleaned) {
      throw new Error('地號不可為空');
    }

    let mainPart = '';
    let subPart = '0';

    if (cleaned.includes('-')) {
      const parts = cleaned.split('-');
      if (parts.length !== 2 || !/^\d{1,4}$/.test(parts[0]) || !/^\d{1,4}$/.test(parts[1])) {
        throw new Error(`地號格式錯誤：「${rawToken}」（應如 669、669-0 或 0669-0000）`);
      }
      mainPart = parts[0];
      subPart = parts[1];
    } else if (/^\d{8}$/.test(cleaned)) {
      mainPart = cleaned.slice(0, 4);
      subPart = cleaned.slice(4, 8);
    } else if (/^\d{1,4}$/.test(cleaned)) {
      mainPart = cleaned;
      subPart = '0';
    } else {
      throw new Error(`地號格式錯誤：「${rawToken}」（主號與子號須各為 1～4 位數字）`);
    }

    const mainInt = parseInt(mainPart, 10);
    const subInt = parseInt(subPart, 10);
    if (mainInt <= 0) {
      throw new Error(`地號主號不得為 0：「${rawToken}」`);
    }

    const main4 = String(mainInt).padStart(4, '0');
    const sub4 = String(subInt).padStart(4, '0');
    const norm8 = `${main4}${sub4}`;
    const shortLabel = subInt > 0 ? `${mainInt}-${subInt}` : `${mainInt}`;

    return {
      raw: cleaned,
      norm8,
      mainInt,
      subInt,
      shortLabel,
    };
  }

  const SECTION_HEAD_RE = /^((?:[\u4e00-\u9fff\u{20000}-\u{2ffff}]|[（(][\u4e00-\u9fff]+[）)]|\s)*?(?:[\u4e00-\u9fff\u{20000}-\u{2ffff}]|[（(][\u4e00-\u9fff]+[）)])+段(?:(?:[\u4e00-\u9fff\u{20000}-\u{2ffff}]|[（(][\u4e00-\u9fff]+[）)])*小段)?(?:\s*[（(][^()（）\d]+[）)])*)\s*[:：]?\s*(?=\d|$)/u;
  const CITY_PREFIX_RE = /^[^段\s]{2,4}[縣市]/;
  const TOWN_PREFIX_RE = /^(?:[東西南北中]區|[^段\s]{2,4}[鄉鎮市區])/;
  const TRAILING_SUMMARY_RE = /[,，、;；\s]*(?:等\s*(?:共|計)?|共|計)\s*\d+\s*筆\s*$/;

  /**
   * 正規化縣市、鄉鎮市區或地段名稱（統一「台」為「臺」、全形括號轉半形並去除空白）。
   */
  function normalizeGeoName(name) {
    return String(name || '')
      .trim()
      .replace(/台/g, '臺')
      .replace(/（/g, '(')
      .replace(/）/g, ')')
      .replace(/\s+/g, '');
  }

  /**
   * 建立忽略空白且正規化「台→臺、（）→()」的游標映射，以便精準剝除原字串前綴。
   */
  function buildNormalizedCursor(str) {
    let normStr = '';
    const origEndOffsets = [0];
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (/\s/.test(ch)) continue;
      const mapped = ch === '台' ? '臺' : ch === '（' ? '(' : ch === '）' ? ')' : ch;
      normStr += mapped;
      origEndOffsets.push(i + 1);
    }
    return { normStr, origEndOffsets };
  }

  /**
   * 正規化段名文字（統一全半形括號並去除空白）。
   */
  function normalizeSectionText(name) {
    return normalizeGeoName(name);
  }

  /**
   * 從完整行政區＋段名中剝離縣市與鄉鎮市區前綴，取得純段名片段進行比對（僅供無上下文純函式呼叫後備使用）。
   */
  function extractCoreSectionName(rawSection) {
    let s = normalizeSectionText(rawSection);
    if (!s) return '';
    const withoutCity = s.replace(CITY_PREFIX_RE, '');
    if (withoutCity !== s && /^[^段]+段/.test(withoutCity)) {
      s = withoutCity;
    }
    const withoutTown = s.replace(TOWN_PREFIX_RE, '');
    if (withoutTown !== s && /^[^段]+段/.test(withoutTown)) {
      s = withoutTown;
    }
    return s;
  }

  const cityTrieCache = new WeakMap();

  /**
   * 建立（並快取）單一縣市快照的 Trie 前綴索引，加速全量 17,059 筆地段比對。
   */
  function getCityPrefixTrie(cityData, fallbackCityRaw) {
    if (cityData && cityTrieCache.has(cityData)) {
      return cityTrieCache.get(cityData);
    }
    const secRoot = { ch: new Map(), val: null };
    const townRoot = { ch: new Map(), val: null };
    const insertTrie = (root, key, applyVal) => {
      if (!key) return;
      let node = root;
      for (let i = 0; i < key.length; i++) {
        const c = key[i];
        let next = node.ch.get(c);
        if (!next) {
          next = { ch: new Map(), val: null };
          node.ch.set(c, next);
        }
        node = next;
      }
      node.val = applyVal(node.val);
    };

    const dataCityRaw = (cityData && cityData.cityName) || fallbackCityRaw || '';
    const dataCityNorm = normalizeGeoName(dataCityRaw);
    const towns = (cityData && Array.isArray(cityData.towns)) ? cityData.towns : [];
    for (const town of towns) {
      const tRaw = (town && town.name) || '';
      const tNorm = normalizeGeoName(tRaw);
      if (tNorm) {
        const townVal = (prev) => prev || { townNorm: tNorm, rawName: `${dataCityRaw}${tRaw}` };
        if (dataCityNorm) insertTrie(townRoot, `${dataCityNorm}${tNorm}`, townVal);
        insertTrie(townRoot, tNorm, townVal);
      }
      const sections = (town && town.sections) || [];
      for (const sec of sections) {
        const sRaw = (sec && sec.name) || '';
        const sNorm = normalizeGeoName(sRaw);
        if (!sNorm) continue;
        const disp = `${dataCityRaw}${tRaw}${sRaw}` || sRaw;
        const addTownEntry = (prev) => {
          const box = prev || { townEntries: [], bareSecNorms: new Set(), bareDisplay: '' };
          box.townEntries.push({ townNorm: tNorm, secNorm: sNorm, displayLabel: disp });
          return box;
        };
        const addBareEntry = (prev) => {
          const box = prev || { townEntries: [], bareSecNorms: new Set(), bareDisplay: '' };
          box.bareSecNorms.add(sNorm);
          if (!box.bareDisplay) box.bareDisplay = sRaw;
          return box;
        };
        if (dataCityNorm && tNorm) insertTrie(secRoot, `${dataCityNorm}${tNorm}${sNorm}`, addTownEntry);
        if (tNorm) insertTrie(secRoot, `${tNorm}${sNorm}`, addTownEntry);
        if (dataCityNorm) insertTrie(secRoot, `${dataCityNorm}${sNorm}`, addBareEntry);
        insertTrie(secRoot, sNorm, addBareEntry);
      }
    }

    const res = { secRoot, townRoot };
    if (cityData) {
      cityTrieCache.set(cityData, res);
    }
    return res;
  }

  /**
   * 依傳入上下文建立目標與同縣市非目標地段前綴上下文（O(前綴長度) Trie 查詢）。
   */
  function buildSectionPrefixContext(options) {
    const opts = options || {};
    const expectedCityRaw = typeof opts.expectedCityName === 'string' ? opts.expectedCityName.trim() : '';
    const expectedTownRaw = typeof opts.expectedTownName === 'string' ? opts.expectedTownName.trim() : '';
    const expectedSecRaw = typeof opts.expectedSectionName === 'string' ? opts.expectedSectionName.trim() : '';
    const expCityNorm = normalizeGeoName(expectedCityRaw);
    const expTownNorm = normalizeGeoName(expectedTownRaw);
    const expSecNorm = normalizeGeoName(expectedSecRaw);

    let resolvedCityData = opts.cityData && Array.isArray(opts.cityData.towns) ? opts.cityData : null;
    if (!resolvedCityData && opts.cityData === undefined && expCityNorm) {
      const matchedCity = CITIES.find((c) => normalizeGeoName(c.name) === expCityNorm);
      if (matchedCity && sectionCache.has(matchedCity.code)) {
        resolvedCityData = sectionCache.get(matchedCity.code);
      }
    }

    const allCities = Array.isArray(opts.allCities) ? opts.allCities : CITIES;
    const allCityNorms = [];
    const otherCityPrefixes = [];
    for (const c of allCities) {
      const rawName = typeof c === 'string' ? c : (c && c.name) || '';
      const normName = normalizeGeoName(rawName);
      if (!normName) continue;
      allCityNorms.push({ key: normName, rawName });
      if (expCityNorm && normName !== expCityNorm) {
        otherCityPrefixes.push({ key: normName, rawName });
      }
    }
    allCityNorms.sort((a, b) => b.key.length - a.key.length);
    otherCityPrefixes.sort((a, b) => b.key.length - a.key.length);

    const targetDisplayLabel = expectedCityRaw && expectedTownRaw && expectedSecRaw
      ? `${expectedCityRaw}${expectedTownRaw}${expectedSecRaw}`
      : expectedTownRaw && expectedSecRaw
        ? `${expectedTownRaw}${expectedSecRaw}`
        : expectedSecRaw;

    const targetPrefixes = [];
    const seenTargetKeys = new Set();
    const pushTargetKey = (k) => {
      if (!k || seenTargetKeys.has(k)) return;
      seenTargetKeys.add(k);
      targetPrefixes.push(k);
    };
    if (expSecNorm) {
      if (expCityNorm && expTownNorm) pushTargetKey(`${expCityNorm}${expTownNorm}${expSecNorm}`);
      if (expTownNorm) pushTargetKey(`${expTownNorm}${expSecNorm}`);
      if (expCityNorm) pushTargetKey(`${expCityNorm}${expSecNorm}`);
      pushTargetKey(expSecNorm);
    }
    targetPrefixes.sort((a, b) => b.length - a.length);

    const cityTrie = resolvedCityData ? getCityPrefixTrie(resolvedCityData, expectedCityRaw) : null;
    const hasFullGeoContext = Boolean(expCityNorm || expTownNorm || resolvedCityData);
    const hasSectionContext = Boolean(expSecNorm || hasFullGeoContext);

    return {
      expectedCityRaw,
      expectedTownRaw,
      expectedSecRaw,
      expCityNorm,
      expTownNorm,
      expSecNorm,
      targetDisplayLabel,
      targetPrefixes,
      cityTrie,
      hasFullGeoContext,
      hasSectionContext,
      allCityNorms,
      otherCityPrefixes,
    };
  }

  /**
   * 解析多筆地號輸入（支援逗號、頓號、空白、分號、斜線或換行分隔，及「之」、段名與尾綴清理、跨段與地段不符防呆）。
   */
  function parseLandNoList(inputText, options) {
    let text = toHalfWidth(inputText).trim();
    if (!text) {
      throw new Error('請輸入至少一筆地號');
    }

    text = text.replace(TRAILING_SUMMARY_RE, '').trim();
    if (!text) {
      throw new Error('請輸入至少一筆地號');
    }

    text = text
      .replace(/(\d+)\s*之\s*(\d+)/g, '$1-$2')
      .replace(/(\d+(?:-\d+)?)\s+(?:地號|號)(?=[\s,，、;；/|\\]|$)/g, '$1');

    const segments = text
      .split(/[,，、;；/|\\\r\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    if (segments.length === 0) {
      throw new Error('請輸入至少一筆地號');
    }

    const ctx = buildSectionPrefixContext(options);
    const tokens = [];
    const matchedSections = [];
    let missingLandNoAfterPrefix = false;

    const matchTrieLongest = (root, rest, cursor, requireBoundary) => {
      if (!root) return null;
      let node = root;
      let best = null;
      for (let i = 0; i < cursor.normStr.length; i++) {
        node = node.ch.get(cursor.normStr[i]);
        if (!node) break;
        if (node.val) {
          const endIdx = cursor.origEndOffsets[i + 1];
          const tail = rest.slice(endIdx);
          if (!requireBoundary || tail === '' || /^[\s:：\d]/.test(tail)) {
            best = { val: node.val, len: i + 1, tail };
          }
        }
      }
      return best;
    };

    const matchPrefixEntry = (rest, cursor) => {
      let targetBest = null;
      for (const tKey of ctx.targetPrefixes) {
        if (!cursor.normStr.startsWith(tKey)) continue;
        const endIdx = cursor.origEndOffsets[tKey.length];
        const tail = rest.slice(endIdx);
        if (tail === '' || /^[\s:：\d]/.test(tail)) {
          targetBest = {
            len: tKey.length,
            tail,
            entry: {
              canonicalId: 'TARGET',
              displayLabel: ctx.targetDisplayLabel,
              isTarget: true,
            },
          };
          break;
        }
      }

      const trieBest = ctx.cityTrie
        ? matchTrieLongest(ctx.cityTrie.secRoot, rest, cursor, true)
        : null;

      if (targetBest && (!trieBest || targetBest.len >= trieBest.len)) {
        return targetBest;
      }
      if (trieBest) {
        const val = trieBest.val;
        if (val.townEntries.length > 0) {
          const targetTe = ctx.expSecNorm
            ? val.townEntries.find((te) => (!ctx.expTownNorm || te.townNorm === ctx.expTownNorm) && te.secNorm === ctx.expSecNorm)
            : null;
          if (targetTe) {
            return {
              len: trieBest.len,
              tail: trieBest.tail,
              entry: {
                canonicalId: 'TARGET',
                displayLabel: ctx.targetDisplayLabel || targetTe.displayLabel,
                isTarget: true,
              },
            };
          }
          const te = val.townEntries[0];
          return {
            len: trieBest.len,
            tail: trieBest.tail,
            entry: {
              canonicalId: `${te.townNorm}|${te.secNorm}`,
              displayLabel: te.displayLabel,
              isTarget: false,
            },
          };
        }
        if (ctx.expSecNorm && val.bareSecNorms.has(ctx.expSecNorm)) {
          return {
            len: trieBest.len,
            tail: trieBest.tail,
            entry: {
              canonicalId: 'TARGET',
              displayLabel: ctx.targetDisplayLabel || val.bareDisplay,
              isTarget: true,
            },
          };
        }
        const bareKey = cursor.normStr.slice(0, trieBest.len);
        return {
          len: trieBest.len,
          tail: trieBest.tail,
          entry: {
            canonicalId: `BARE|${bareKey}`,
            displayLabel: val.bareDisplay || bareKey,
            isTarget: false,
          },
        };
      }
      return null;
    };

    const matchPartialContextTarget = (rest, cursor) => {
      if (!ctx.expSecNorm || ctx.hasFullGeoContext) return null;
      let searchFrom = 0;
      while (searchFrom <= cursor.normStr.length - ctx.expSecNorm.length) {
        const idx = cursor.normStr.indexOf(ctx.expSecNorm, searchFrom);
        if (idx <= 0) break;
        const endIdx = cursor.origEndOffsets[idx + ctx.expSecNorm.length];
        const tail = rest.slice(endIdx);
        if (tail === '' || /^[\s:：\d]/.test(tail)) {
          let before = cursor.normStr.slice(0, idx);
          for (const c of ctx.allCityNorms) {
            if (before.startsWith(c.key)) {
              before = before.slice(c.key.length);
              break;
            }
          }
          if (before === '' || /^[^段()（）\d]{1,5}[鄉鎮市區]$/.test(before)) {
            return { tail };
          }
        }
        searchFrom = idx + 1;
      }
      return null;
    };

    for (const seg of segments) {
      let rest = seg;
      let segSawPrefix = false;
      let segHasTokenAfterPrefix = false;

      while (rest.length > 0) {
        rest = rest.trimStart();
        if (!rest) break;

        if (!/^\d/.test(rest)) {
          if (ctx.hasSectionContext) {
            const cursor = buildNormalizedCursor(rest);
            const dictHit = matchPrefixEntry(rest, cursor);
            if (dictHit) {
              matchedSections.push({
                canonicalId: dictHit.entry.canonicalId,
                displayLabel: dictHit.entry.displayLabel,
                isTarget: dictHit.entry.isTarget,
              });
              rest = dictHit.tail.replace(/^\s*[:：]?\s*/, '');
              segSawPrefix = true;
              segHasTokenAfterPrefix = false;
              continue;
            }

            const partialHit = matchPartialContextTarget(rest, cursor);
            if (partialHit) {
              matchedSections.push({
                canonicalId: 'TARGET',
                displayLabel: ctx.expectedSecRaw,
                isTarget: true,
              });
              rest = partialHit.tail.replace(/^\s*[:：]?\s*/, '');
              segSawPrefix = true;
              segHasTokenAfterPrefix = false;
              continue;
            }

            const otherCityHit = ctx.otherCityPrefixes.find((c) => cursor.normStr.startsWith(c.key));
            if (otherCityHit) {
              const headMatch = rest.match(/^([^\d:：]+?)\s*[:：]?\s*(?=\d|$)/);
              const rawHead = headMatch ? headMatch[1].trim() : otherCityHit.rawName;
              matchedSections.push({
                canonicalId: `CITY:${normalizeGeoName(rawHead)}`,
                displayLabel: rawHead,
                isTarget: false,
              });
              if (headMatch) {
                rest = rest.slice(headMatch[0].length);
                segSawPrefix = true;
                segHasTokenAfterPrefix = false;
                continue;
              }
            }

            const otherTownHit = ctx.cityTrie && ctx.expTownNorm
              ? matchTrieLongest(ctx.cityTrie.townRoot, rest, cursor, false)
              : null;
            if (otherTownHit && otherTownHit.val.townNorm !== ctx.expTownNorm) {
              const headMatch = rest.match(/^([^\d:：]+?)\s*[:：]?\s*(?=\d|$)/);
              const rawHead = headMatch ? headMatch[1].trim() : otherTownHit.val.rawName;
              matchedSections.push({
                canonicalId: `TOWN:${normalizeGeoName(rawHead)}`,
                displayLabel: rawHead,
                isTarget: false,
              });
              if (headMatch) {
                rest = rest.slice(headMatch[0].length);
                segSawPrefix = true;
                segHasTokenAfterPrefix = false;
                continue;
              }
            }
          }

          const secMatch = rest.match(SECTION_HEAD_RE);
          if (secMatch) {
            const coreSec = extractCoreSectionName(secMatch[1]);
            if (coreSec) {
              const normCore = normalizeGeoName(coreSec);
              const isTargetGeneric = ctx.hasSectionContext && !ctx.hasFullGeoContext && normCore === ctx.expSecNorm;
              matchedSections.push({
                canonicalId: isTargetGeneric ? 'TARGET' : `GENERIC:${normCore}`,
                displayLabel: coreSec,
                isTarget: isTargetGeneric,
              });
            }
            rest = rest.slice(secMatch[0].length);
            segSawPrefix = true;
            segHasTokenAfterPrefix = false;
            continue;
          }
        }

        const wsIdx = rest.search(/\s/);
        const tok = wsIdx === -1 ? rest : rest.slice(0, wsIdx);
        tokens.push(tok);
        if (segSawPrefix) {
          segHasTokenAfterPrefix = true;
        }
        if (wsIdx === -1) break;
        rest = rest.slice(wsIdx + 1);
      }

      if (segSawPrefix && !segHasTokenAfterPrefix) {
        missingLandNoAfterPrefix = true;
      }
    }

    const distinctSections = [];
    const seenCanon = new Set();
    for (const ms of matchedSections) {
      if (!seenCanon.has(ms.canonicalId)) {
        seenCanon.add(ms.canonicalId);
        distinctSections.push(ms);
      }
    }

    if (distinctSections.length >= 2) {
      const names = distinctSections.map((s) => s.displayLabel);
      throw new Error(
        `貼上內容包含多個不同地段（${names.join('、')}），每次僅能查詢單一地段，請確認後重試`
      );
    }

    if (ctx.hasSectionContext && distinctSections.length === 1 && !distinctSections[0].isTarget) {
      throw new Error(
        `貼上的地段「${distinctSections[0].displayLabel}」與目前選取的地段「${ctx.targetDisplayLabel}」不符，請先切換地段或確認貼上內容`
      );
    }

    if (missingLandNoAfterPrefix || tokens.length === 0) {
      throw new Error('請輸入至少一筆地號');
    }

    const seen = new Set();
    const parsed = [];
    for (const rawTok of tokens) {
      let tok = rawTok;
      if (/^\d+(?:-\d+)?(?:地號|號)$/.test(tok)) {
        tok = tok.replace(/(?:地號|號)$/, '');
      }
      const item = normalizeLandNo(tok);
      if (!seen.has(item.norm8)) {
        seen.add(item.norm8);
        parsed.push(item);
      }
    }

    return parsed;
  }

  /**
   * 剝除 JSONP 外殼（如 cb1([...]);）並解析 JSON。
   */
  function parseJsonpResponse(text) {
    const trimmed = String(text || '').trim();
    const match = trimmed.match(/^[A-Za-z_$][A-Za-z0-9_$]*\s*\(([\s\S]*)\)\s*;?\s*$/);
    const jsonText = match ? match[1] : trimmed;
    return JSON.parse(jsonText);
  }

  /**
   * 將 base64 欄位（AA11 / AA12）解碼為 UTF-8 字串。
   */
  function decodeBase64Utf8(b64) {
    if (!b64) return '';
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder('utf-8').decode(bytes);
  }

  /**
   * 嚴格解析必選座標數值（拒絕 null、空字串、布林與非有限數值）。
   */
  function parseStrictCoord(val) {
    if (val === null || val === undefined || typeof val === 'boolean') {
      return NaN;
    }
    if (typeof val === 'string' && val.trim() === '') {
      return NaN;
    }
    const num = Number(val);
    return Number.isFinite(num) ? num : NaN;
  }

  /**
   * 嚴格解析可選外接框數值；缺失或無效時保留 null（絕不轉成 0）。
   */
  function parseOptionalCoord(val) {
    if (val === null || val === undefined || typeof val === 'boolean') {
      return null;
    }
    if (typeof val === 'string' && val.trim() === '') {
      return null;
    }
    const num = Number(val);
    return Number.isFinite(num) ? num : null;
  }

  /**
   * 驗證並正規化代理回傳座標與外接框。
   */
  function normalizeCoordPayload(data, landInfo) {
    if (!data || data.ok !== true) {
      const msg = data && typeof data.msg === 'string' && data.msg.trim() !== ''
        ? data.msg
        : '地號查詢無資料';
      throw new Error(`地號 ${landInfo.raw}（${landInfo.norm8}）：${msg}`);
    }

    const cx = parseStrictCoord(data.cx);
    const cy = parseStrictCoord(data.cy);
    if (!window.MapRenderer.isValidLonLat(cx, cy)) {
      throw new Error(`地號 ${landInfo.raw}（${landInfo.norm8}）座標數值無效或超出經緯度範圍`);
    }

    return {
      cx,
      cy,
      lx: parseOptionalCoord(data.lx),
      ly: parseOptionalCoord(data.ly),
      rx: parseOptionalCoord(data.rx),
      ry: parseOptionalCoord(data.ry),
    };
  }

  /**
   * 查詢單筆地號座標（透過同源代理 api.php 轉呼 NLSC qryTileMapIndex 並補上 Referer）。
   */
  async function queryParcelCoord(officeCode, sectCode, landInfo, parentSignal) {
    const url =
      `api.php?act=coord` +
      `&office=${encodeURIComponent(officeCode)}` +
      `&sect=${encodeURIComponent(sectCode)}` +
      `&landno=${encodeURIComponent(landInfo.norm8)}`;

    const timeoutMsg = `地號 ${landInfo.raw}（${landInfo.norm8}）座標請求逾時（超過 15 秒）`;
    let bodyResult;
    try {
      bodyResult = await fetchAndReadWithTimeout(
        url,
        runtimeTimeouts.perRequestMs,
        parentSignal,
        timeoutMsg,
        async (resp) => {
          let parsed = null;
          let parseErr = null;
          try {
            if (typeof resp.text === 'function') {
              const rawText = await resp.text();
              parsed = JSON.parse(rawText);
            } else {
              parsed = await resp.json();
            }
          } catch (err) {
            parseErr = err;
          }
          return {
            status: resp.status,
            ok: resp.ok,
            data: parsed,
            parseErr,
          };
        }
      );
    } catch (err) {
      if (err.name === 'AbortError' || err.message === timeoutMsg) {
        throw err;
      }
      throw new Error(`地號 ${landInfo.raw}（${landInfo.norm8}）座標請求失敗：${err.message}`);
    }

    if (bodyResult.parseErr) {
      if (!bodyResult.ok) {
        throw new Error(`地號 ${landInfo.raw}（${landInfo.norm8}）座標代理服務回應 HTTP ${bodyResult.status}`);
      }
      throw new Error(`地號 ${landInfo.raw}（${landInfo.norm8}）座標回應解析失敗：${bodyResult.parseErr.message}`);
    }

    const data = bodyResult.data;
    if (!data || data.ok !== true) {
      const serverMsg = data && typeof data.msg === 'string' && data.msg.trim() !== ''
        ? data.msg
        : `座標代理服務回應 HTTP ${bodyResult.status}`;
      throw new Error(`地號 ${landInfo.raw}（${landInfo.norm8}）：${serverMsg}`);
    }

    return normalizeCoordPayload(data, landInfo);
  }

  /**
   * 查詢單筆地號地籍多邊形遮罩（透過同源代理 api.php?act=parcel）並轉為經緯度多邊形。
   * 同縣市事務所＋段碼＋8 碼地號於成功取得後快取，避免主圖與多張小圖重複抓取。
   */
  async function queryParcelMask(officeCode, sectCode, landInfo, parentSignal) {
    const cacheKey = `${officeCode}|${sectCode}|${landInfo.norm8}`;
    if (parcelMaskCache.has(cacheKey)) {
      return parcelMaskCache.get(cacheKey);
    }

    const url =
      `api.php?act=parcel` +
      `&office=${encodeURIComponent(officeCode)}` +
      `&sect=${encodeURIComponent(sectCode)}` +
      `&landno=${encodeURIComponent(landInfo.norm8)}`;

    // 後端 act=parcel 單一總截止為 18 秒 < 前端 25 秒（最多 3 次嘗試＋1.5 秒間隔），
    // 確保後端必定先於前端完成或結束，避免前端報逾時後後端仍持續佔用資源或使用者重按累積未完成工作；
    // 若測試縮短 perRequestMs 則尊重測試注入值。
    const maskTimeoutMs = runtimeTimeouts.perRequestMs === PER_REQUEST_TIMEOUT_MS
      ? 25000
      : runtimeTimeouts.perRequestMs;
    const timeoutMsg = `地號 ${landInfo.raw}（${landInfo.norm8}）地籍多邊形遮罩請求逾時`;

    let bodyResult;
    try {
      bodyResult = await fetchAndReadWithTimeout(
        url,
        maskTimeoutMs,
        parentSignal,
        timeoutMsg,
        async (resp) => {
          let parsed = null;
          let parseErr = null;
          try {
            if (typeof resp.text === 'function') {
              const rawText = await resp.text();
              parsed = JSON.parse(rawText);
            } else {
              parsed = await resp.json();
            }
          } catch (err) {
            parseErr = err;
          }
          return {
            status: resp.status,
            ok: resp.ok,
            data: parsed,
            parseErr,
          };
        }
      );
    } catch (err) {
      if (err.name === 'AbortError' || err.message === timeoutMsg) {
        throw err;
      }
      throw new Error(`地號 ${landInfo.raw}（${landInfo.norm8}）地籍多邊形請求失敗：${err.message}`);
    }

    if (bodyResult.parseErr) {
      if (!bodyResult.ok) {
        throw new Error(`地號 ${landInfo.raw}（${landInfo.norm8}）地籍多邊形代理回應 HTTP ${bodyResult.status}`);
      }
      throw new Error(`地號 ${landInfo.raw}（${landInfo.norm8}）地籍多邊形回應解析失敗：${bodyResult.parseErr.message}`);
    }

    const data = bodyResult.data;
    if (!data || data.ok !== true || typeof data.image !== 'string' || !data.image.trim()) {
      const serverMsg = data && typeof data.msg === 'string' && data.msg.trim() !== ''
        ? data.msg
        : `地籍多邊形代理回應 HTTP ${bodyResult.status}`;
      throw new Error(`地號 ${landInfo.raw}（${landInfo.norm8}）：${serverMsg}`);
    }

    const lx = parseStrictCoord(data.lx);
    const ly = parseStrictCoord(data.ly);
    const rx = parseStrictCoord(data.rx);
    const ry = parseStrictCoord(data.ry);
    const maskBbox = { lx, ly, rx, ry };
    if (!window.MapRenderer.isValidParcelBbox(maskBbox)) {
      throw new Error(`地號 ${landInfo.raw}（${landInfo.norm8}）地籍遮罩定位框無效`);
    }

    const extracted = await window.MapRenderer.extractParcelPolygonsFromImageBase64(
      data.image,
      maskBbox,
      parentSignal
    );
    if (!extracted.polygons || extracted.polygons.length === 0) {
      throw new Error(`地號 ${landInfo.raw}（${landInfo.norm8}）無法取得地籍多邊形輪廓，無法繪製基地放大圖`);
    }

    const result = {
      image: data.image,
      maskBbox,
      polygons: extracted.polygons,
      polygonVertexCount: extracted.vertexCount,
      polygonAreaM2: extracted.areaM2,
    };
    parcelMaskCache.set(cacheKey, result);
    return result;
  }

  /**
   * 查詢單筆地號地籍資料（NLSC getLandInfo）。
   */
  async function queryParcelRalid(cityCode, officeCode, sectCode, landInfo, parentSignal) {
    const url =
      `https://api.nlsc.gov.tw/S09_Ralid/getLandInfo` +
      `?city=${encodeURIComponent(cityCode)}` +
      `&office=${encodeURIComponent(officeCode)}` +
      `&sect=${encodeURIComponent(sectCode)}` +
      `&landno=${encodeURIComponent(landInfo.norm8)}`;

    const timeoutMsg = `地號 ${landInfo.raw}（${landInfo.norm8}）地籍請求逾時（超過 15 秒）`;
    let json;
    try {
      json = await fetchAndReadWithTimeout(
        url,
        runtimeTimeouts.perRequestMs,
        parentSignal,
        timeoutMsg,
        async (resp) => {
          if (!resp.ok) {
            throw new Error(`地號 ${landInfo.raw}（${landInfo.norm8}）地籍服務回應 HTTP ${resp.status}`);
          }
          const rawText = typeof resp.text === 'function'
            ? await resp.text()
            : JSON.stringify(await resp.json());
          if (!rawText.trim()) {
            return null;
          }
          try {
            return JSON.parse(rawText);
          } catch (err) {
            throw new Error(`地號 ${landInfo.raw}（${landInfo.norm8}）地籍回應解析失敗：${err.message}`);
          }
        }
      );
    } catch (err) {
      if (
        err.name === 'AbortError' ||
        err.message === timeoutMsg ||
        err.message.includes('地籍服務回應 HTTP') ||
        err.message.includes('地籍回應解析失敗')
      ) {
        throw err;
      }
      throw new Error(`地號 ${landInfo.raw}（${landInfo.norm8}）地籍請求失敗：${err.message}`);
    }

    const ralid = json && json.ralid;
    if (!ralid || Object.keys(ralid).length === 0) {
      throw new Error(`地號 ${landInfo.raw}（${landInfo.norm8}）查無地籍資料`);
    }

    const area = ralid.AA10 != null ? Number(ralid.AA10) : null;
    const zone = decodeBase64Utf8(ralid.AA11 || '');
    const landUse = decodeBase64Utf8(ralid.AA12 || '');
    const landTypeCode = String(ralid.AA08 || '').trim();
    const landTypeName = LAND_TYPE_MAP[landTypeCode] || landTypeCode || '—';

    return {
      area,
      zone: zone || '—',
      landUse: landUse || '—',
      landTypeCode,
      landTypeName,
    };
  }

  async function loadCitySections(cityCode, signal) {
    if (sectionCache.has(cityCode)) {
      return sectionCache.get(cityCode);
    }
    const data = await fetchAndReadWithTimeout(
      `data/sections/${encodeURIComponent(cityCode)}.json`,
      runtimeTimeouts.sectionLoadMs,
      signal,
      `載入縣市 ${cityCode} 段碼快照逾時`,
      async (resp) => {
        if (!resp.ok) {
          throw new Error(`無法載入縣市 ${cityCode} 段碼快照（HTTP ${resp.status}）`);
        }
        if (typeof resp.text === 'function') {
          const rawText = await resp.text();
          return JSON.parse(rawText);
        }
        return await resp.json();
      }
    );
    sectionCache.set(cityCode, data);
    return data;
  }

  function populateSections(townObj) {
    els.sectionSelect.innerHTML = '';
    const sections = (townObj && townObj.sections) || [];
    for (const sec of sections) {
      const opt = document.createElement('option');
      opt.value = sec.id;
      opt.textContent = `${sec.name}（${sec.id}）`;
      opt.dataset.name = sec.name;
      opt.dataset.officeCode = sec.officeCode || '';
      els.sectionSelect.appendChild(opt);
    }
  }

  function populateTowns(cityData) {
    els.townSelect.innerHTML = '';
    const towns = (cityData && cityData.towns) || [];
    for (const town of towns) {
      const opt = document.createElement('option');
      opt.value = town.id;
      opt.textContent = town.name;
      opt.dataset.name = town.name;
      els.townSelect.appendChild(opt);
    }
    if (towns.length > 0) {
      populateSections(towns[0]);
    } else {
      els.sectionSelect.innerHTML = '';
    }
  }

  async function onCityChange() {
    invalidateGeneration('縣市條件已變更');
    const cityCode = els.citySelect.value;
    const seq = ++cityLoadSeq;

    if (cityLoadController) {
      cityLoadController.abort();
    }
    cityLoadController = new AbortController();

    clearOutputs();
    setStatus('', '');
    els.townSelect.innerHTML = '<option value="">載入中…</option>';
    els.sectionSelect.innerHTML = '';
    els.snapshotInfo.textContent = '段碼快照載入中…';

    isLoadingSections = true;
    syncControlStates();

    try {
      const cityData = await loadCitySections(cityCode, cityLoadController.signal);
      // 競態保護：僅允許最新一次且與目前選單相符的回應更新 UI
      if (seq !== cityLoadSeq || els.citySelect.value !== cityCode) {
        return;
      }
      els.snapshotInfo.textContent = `段碼快照版本：${cityData.cityName}（產生日期 ${cityData.generated}，共 ${cityData.towns.length} 個鄉鎮市區）`;
      populateTowns(cityData);
    } catch (err) {
      if (seq !== cityLoadSeq || err.name === 'AbortError') {
        return;
      }
      els.townSelect.innerHTML = '';
      els.sectionSelect.innerHTML = '';
      els.snapshotInfo.textContent = '段碼快照載入失敗';
      setStatus('error', err.message);
    } finally {
      if (seq === cityLoadSeq) {
        isLoadingSections = false;
        syncControlStates();
      }
    }
  }

  function onTownChange() {
    invalidateGeneration('鄉鎮條件已變更');
    clearOutputs();
    setStatus('', '');
    const cityCode = els.citySelect.value;
    const townId = els.townSelect.value;
    const cityData = sectionCache.get(cityCode);
    if (!cityData) return;
    const townObj = cityData.towns.find((t) => t.id === townId);
    populateSections(townObj);
  }

  function onOptionChanged() {
    const wasGenerating = isGenerating;
    invalidateGeneration('查詢條件已變更');
    clearOutputs();
    if (wasGenerating) {
      setStatus('info', '查詢條件已變更，已取消本次出圖。');
    } else {
      setStatus('', '');
    }
  }

  function formatTodayYyyymmdd() {
    const now = new Date();
    const y = String(now.getFullYear());
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}${m}${d}`;
  }

  function renderLandInfoTable(parcels) {
    els.landInfoBody.innerHTML = '';
    for (const p of parcels) {
      const tr = document.createElement('tr');
      const cells = [
        p.raw,
        p.norm8,
        p.cx.toFixed(6),
        p.cy.toFixed(6),
        p.area != null && Number.isFinite(p.area) ? p.area.toFixed(2) : '—',
        p.zone,
        p.landUse,
        p.landTypeName,
      ];
      for (const val of cells) {
        const td = document.createElement('td');
        td.textContent = val;
        tr.appendChild(td);
      }
      els.landInfoBody.appendChild(tr);
    }
    els.landInfoSection.classList.remove('hidden');
  }

  async function onGenerateClick() {
    if (isLoadingSections || isGenerating) {
      return;
    }

    clearOutputs();
    setStatus('', '');

    const cityOpt = els.citySelect.selectedOptions[0];
    const townOpt = els.townSelect.selectedOptions[0];
    const secOpt = els.sectionSelect.selectedOptions[0];
    const industry = els.industrySelect.value;

    if (!cityOpt || !townOpt || !secOpt || !secOpt.value) {
      setStatus('error', '請完整選擇縣市、鄉鎮市區與地段。');
      return;
    }

    const cityCode = cityOpt.value;
    const cityName = cityOpt.dataset.name || cityOpt.textContent;
    const townName = townOpt.dataset.name || townOpt.textContent;
    const sectCode = secOpt.value;
    const sectionName = secOpt.dataset.name || secOpt.textContent;
    const officeCode = secOpt.dataset.officeCode || '';

    const hasDetailSelected = getDetailOptionDefs().some((def) => def.el && def.el.checked);
    if (!isOverviewSelected() && !isRecyclerMode() && !hasDetailSelected) {
      setStatus('error', '請至少勾選一種輸出圖面。');
      return;
    }

    let landList;
    try {
      landList = parseLandNoList(els.landNoInput.value, {
        expectedCityName: cityName,
        expectedTownName: townName,
        expectedSectionName: sectionName,
        cityData: sectionCache.get(cityCode),
      });
    } catch (err) {
      setStatus('error', err.message);
      return;
    }

    const caseNameMode = isCaseNameMode();
    const effectiveCaseName = caseNameMode && els.caseNameInput
      ? els.caseNameInput.value.trim()
      : '';
    if (caseNameMode && !effectiveCaseName) {
      setStatus('error', '請輸入案件名稱，或改選「僅標『廠址』」');
      return;
    }

    let recyclerOptions;
    try {
      recyclerOptions = readRecyclerOptions();
    } catch (err) {
      setStatus('error', err.message);
      return;
    }

    if (!officeCode) {
      setStatus('error', `地段「${sectionName}」缺少 officeCode，請重新產生段碼快照後再試。`);
      return;
    }

    const myToken = ++generationToken;
    const genController = new AbortController();
    activeGenerateController = genController;

    isGenerating = true;
    syncControlStates();
    setStatus('info', `正在查詢 ${landList.length} 筆地號座標與地籍資料…`);

    const totalController = new AbortController();
    const onGenAbortForTotal = () => totalController.abort(genController.signal.reason);
    genController.signal.addEventListener('abort', onGenAbortForTotal, { once: true });

    const totalTimer = setTimeout(() => {
      totalController.abort(new Error('查詢總時間超過 20 秒，請稍後再試'));
    }, runtimeTimeouts.totalQueryMs);

    try {
      const queriedParcels = [];
      for (const item of landList) {
        if (myToken !== generationToken) return;

        const parcelController = new AbortController();
        const onTotalAbort = () => parcelController.abort(totalController.signal.reason);
        if (totalController.signal.aborted) {
          parcelController.abort(totalController.signal.reason);
        } else {
          totalController.signal.addEventListener('abort', onTotalAbort, { once: true });
        }

        try {
          const abortSiblingOnFail = (err) => {
            parcelController.abort(err);
            throw err;
          };
          const [coordVal, ralidVal] = await Promise.all([
            queryParcelCoord(officeCode, sectCode, item, parcelController.signal).catch(abortSiblingOnFail),
            queryParcelRalid(cityCode, officeCode, sectCode, item, parcelController.signal).catch(abortSiblingOnFail),
          ]);
          if (myToken !== generationToken) return;
          queriedParcels.push({
            ...item,
            ...coordVal,
            ...ralidVal,
          });
        } finally {
          totalController.signal.removeEventListener('abort', onTotalAbort);
        }
      }

      clearTimeout(totalTimer);
      genController.signal.removeEventListener('abort', onGenAbortForTotal);

      if (myToken !== generationToken) return;

      // R3-9：多筆地號中心相距超過 2 公里即拒絕出圖
      window.MapRenderer.validateParcelSpread(queriedParcels);

      if (myToken !== generationToken) return;
      renderLandInfoTable(queriedParcels);

      const format = els.outputFormatSelect && els.outputFormatSelect.value === 'jpg' ? 'jpg' : 'png';
      const ext = format === 'jpg' ? 'jpg' : 'png';
      const firstMain = queriedParcels[0].mainInt;
      const dateStr = formatTodayYyyymmdd();
      const basePrefix = `${cityName}${townName}${sectionName}${firstMain}`;
      const safeCaseName = effectiveCaseName
        .replace(/[\\/:*?"<>|\r\n]+/g, '_')
        .replace(/^_+|_+$/g, '');
      const filePrefix = safeCaseName ? `${basePrefix}_${safeCaseName}` : basePrefix;

      const overlayCadastral = Boolean(els.optOverviewCadastral && els.optOverviewCadastral.checked);
      const plans = [];
      if (isOverviewSelected()) {
        plans.push({
          kind: 'overview',
          overlayCadastral,
          recyclers: null,
          label: '2 公里位置圖',
          filename: `${filePrefix}_2公里位置圖_${dateStr}.${ext}`,
        });
      }
      if (recyclerOptions) {
        plans.push({
          kind: 'overview',
          overlayCadastral,
          recyclers: recyclerOptions,
          label: '2 公里鄰近回收場圖',
          filename: `${filePrefix}_2公里鄰近回收場圖_${dateStr}.${ext}`,
        });
      }
      for (const def of getDetailOptionDefs()) {
        if (def.el && def.el.checked) {
          plans.push({
            kind: 'detail',
            scaleFactor: def.scaleFactor,
            layer: def.layer,
            label: def.label,
            filename: `${filePrefix}_基地放大${def.scaleFactor}倍_${def.layerShort}_${dateStr}.${ext}`,
          });
        }
      }

      if (plans.some((p) => p.kind === 'detail' || p.overlayCadastral)) {
        for (let i = 0; i < queriedParcels.length; i++) {
          if (myToken !== generationToken) return;
          const parcel = queriedParcels[i];
          setStatus(
            'info',
            `正在取得地籍多邊形遮罩（${i + 1}/${queriedParcels.length}：地號 ${parcel.shortLabel}）…`
          );
          const maskData = await queryParcelMask(officeCode, sectCode, parcel, genController.signal);
          if (myToken !== generationToken) return;
          queriedParcels[i] = { ...parcel, ...maskData };
        }
      }

      for (const plan of plans) {
        if (plan.kind === 'detail') {
          if (typeof window.MapRenderer.validateDetailViewport === 'function') {
            window.MapRenderer.validateDetailViewport(queriedParcels, plan.scaleFactor);
          } else {
            window.MapRenderer.computeSiteBoundingBox(queriedParcels);
          }
        }
      }

      const generatedOutputs = [];
      for (let idx = 0; idx < plans.length; idx++) {
        if (myToken !== generationToken) return;
        const plan = plans[idx];
        const stepLabel = plans.length > 1 ? `第 ${idx + 1}/${plans.length} 張` : '位置圖';
        if (plans.length > 1) {
          els.generateBtn.textContent = `產生中（${stepLabel}）…`;
        } else {
          els.generateBtn.textContent = '產生中…';
        }
        setStatus('info', `正在抓取 NLSC 圖磚並繪製${stepLabel}（${plan.label}）…`);

        const onProgress = (done, total) => {
          if (myToken !== generationToken) return;
          setStatus('info', `正在載入底圖圖磚（${stepLabel} ${plan.label}：${done}/${total}）…`);
        };

        const renderResult =
          plan.kind === 'overview'
            ? await window.MapRenderer.renderMapPng({
                parcels: queriedParcels,
                industry,
                caseName: effectiveCaseName,
                format,
                overlayCadastral: plan.overlayCadastral,
                recyclers: plan.recyclers,
                signal: genController.signal,
                onProgress,
              })
            : await window.MapRenderer.renderDetailMap({
                parcels: queriedParcels,
                industry,
                caseName: effectiveCaseName,
                scaleFactor: plan.scaleFactor,
                layer: plan.layer,
                format,
                signal: genController.signal,
                onProgress,
              });

        if (myToken !== generationToken) return;
        generatedOutputs.push({
          ...plan,
          format,
          dataUrl: renderResult.dataUrl,
          metrics: renderResult.metrics,
        });
      }

      // R4-2：所有 UI 更新、狀態訊息與下載動作前均再次比對 generation token
      if (myToken !== generationToken) return;

      lastGeneratedOutputs = generatedOutputs;
      const primaryOutput = generatedOutputs[0];
      showPreviewOutput(primaryOutput);
      renderGeneratedFilesList(generatedOutputs);
      els.previewSection.classList.remove('hidden');

      const m0 = primaryOutput.metrics || {};
      let successMsg;
      if (generatedOutputs.length === 1) {
        successMsg = primaryOutput.kind === 'overview'
          ? `${primaryOutput.recyclers ? '鄰近回收場圖' : '位置圖'}產生成功（縮放 z=${m0.zoom.toFixed(2)}、圖磚層級 ${m0.tileZ}、2 公里圓直徑佔短邊 ${(m0.diameterRatio * 100).toFixed(1)}%）。`
          : `${primaryOutput.label}產生成功（圖磚層級 ${m0.tileZ}）。`;
      } else {
        successMsg = `共 ${generatedOutputs.length} 張圖面產生成功（格式 ${format.toUpperCase()}）：${generatedOutputs.map((item) => item.label).join('、')}。`;
      }
      const recyclerOutput = generatedOutputs.find((item) => item.recyclers && item.metrics.recyclers);
      if (recyclerOutput) {
        const rec = recyclerOutput.metrics.recyclers;
        renderRecyclerResult(rec, recyclerOutput.recyclers.meta);
        const outMsg = rec.outside.length ? `，另 ${rec.outside.length} 家超過 2 公里未列入` : '';
        successMsg += `已標示鄰近回收場 ${rec.inside.length} 家${outMsg}。`;
      }
      setStatus('success', successMsg);

      // 依序觸發瀏覽器下載（多張間隔 300 ms 避免瀏覽器阻擋）
      for (let i = 0; i < generatedOutputs.length; i++) {
        if (i > 0) {
          await sleepAbortable(DOWNLOAD_INTERVAL_MS, genController.signal);
          if (myToken !== generationToken) return;
        }
        triggerBrowserDownload(generatedOutputs[i].dataUrl, generatedOutputs[i].filename);
      }
    } catch (err) {
      if (myToken !== generationToken) {
        return;
      }
      // §5.3 查無資料或請求失敗時不得產出空白圖或半成品圖
      clearOutputs();
      setStatus('error', err.message || '查詢或出圖失敗');
    } finally {
      clearTimeout(totalTimer);
      genController.signal.removeEventListener('abort', onGenAbortForTotal);
      if (activeGenerateController === genController) {
        activeGenerateController = null;
      }
      if (myToken === generationToken) {
        isGenerating = false;
        syncControlStates();
      }
    }
  }

  function sleepAbortable(ms, signal) {
    if (signal && signal.aborted) {
      return Promise.reject(makeAbortError(signal.reason));
    }
    return new Promise((resolve, reject) => {
      let onAbort = null;
      const timer = setTimeout(() => {
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
        resolve();
      }, ms);
      if (signal) {
        onAbort = () => {
          clearTimeout(timer);
          reject(makeAbortError(signal.reason));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  function triggerBrowserDownload(dataUrl, filename) {
    const autoLink = document.createElement('a');
    autoLink.href = dataUrl;
    autoLink.download = filename;
    document.body.appendChild(autoLink);
    autoLink.click();
    document.body.removeChild(autoLink);
  }

  function showPreviewOutput(output) {
    if (!output) return;
    const preset = window.MapRenderer.getLayoutPreset();
    const w = (output.metrics && output.metrics.canvasWidth) || preset.canvasWidth;
    const h = (output.metrics && output.metrics.canvasHeight) || preset.canvasHeight;
    if (els.previewCanvasSize) {
      els.previewCanvasSize.textContent = `${w} × ${h}`;
    }
    els.previewImage.src = output.dataUrl;
    els.downloadLink.href = output.dataUrl;
    els.downloadLink.download = output.filename;
    els.downloadLink.textContent = `下載 ${(output.format || 'png').toUpperCase()}`;
    els.fileNameHint.textContent = `建議檔名：${output.filename}`;
  }

  function renderGeneratedFilesList(outputs) {
    if (!els.generatedFilesPanel || !els.generatedFilesList) return;
    els.generatedFilesList.innerHTML = '';
    if (!outputs || outputs.length === 0) {
      els.generatedFilesPanel.classList.add('hidden');
      return;
    }
    const preset = window.MapRenderer.getLayoutPreset();
    for (const item of outputs) {
      const li = document.createElement('li');
      li.className = 'generated-file-item';

      const meta = document.createElement('div');
      meta.className = 'generated-file-meta';

      const nameSpan = document.createElement('span');
      nameSpan.className = 'generated-file-name';
      nameSpan.textContent = item.filename;
      meta.appendChild(nameSpan);

      const m = item.metrics || {};
      const w = m.canvasWidth || preset.canvasWidth;
      const h = m.canvasHeight || preset.canvasHeight;
      const specSpan = document.createElement('span');
      specSpan.className = 'generated-file-spec';
      specSpan.textContent =
        item.kind === 'detail'
          ? `${w} × ${h} px｜${item.format.toUpperCase()}｜z${m.tileZ} (${m.tileCount} 磚)｜圖幅 ${m.sideM.toFixed(1)} m`
          : `${w} × ${h} px｜${item.format.toUpperCase()}｜z${m.tileZ}`;
      meta.appendChild(specSpan);

      const actions = document.createElement('div');
      actions.className = 'generated-file-actions';

      const previewBtn = document.createElement('button');
      previewBtn.type = 'button';
      previewBtn.className = 'btn-mini';
      previewBtn.textContent = '預覽';
      previewBtn.addEventListener('click', () => showPreviewOutput(item));
      actions.appendChild(previewBtn);

      const dlLink = document.createElement('a');
      dlLink.className = 'btn-mini btn-mini-download';
      dlLink.href = item.dataUrl;
      dlLink.download = item.filename;
      dlLink.textContent = '下載';
      actions.appendChild(dlLink);

      li.appendChild(meta);
      li.appendChild(actions);
      els.generatedFilesList.appendChild(li);
    }
    els.generatedFilesPanel.classList.remove('hidden');
  }

  // ---------- v1.5：場址查詢（地圖與名單共用） ----------
  let siteTask = null; // 進行中的地圖／名單查詢（AbortController）
  let mapSite = null; // 地圖上目前顯示的場址
  let registry = null; // 最近一次名單查詢結果

  function readSiteInputs() {
    const cityOpt = els.citySelect.selectedOptions[0];
    const townOpt = els.townSelect.selectedOptions[0];
    const secOpt = els.sectionSelect.selectedOptions[0];
    if (!cityOpt || !townOpt || !secOpt || !secOpt.value) throw new Error('請完整選擇縣市、鄉鎮市區與地段。');
    const cityName = cityOpt.dataset.name || cityOpt.textContent;
    const townName = townOpt.dataset.name || townOpt.textContent;
    const sectionName = secOpt.dataset.name || secOpt.textContent;
    const officeCode = secOpt.dataset.officeCode || '';
    if (!officeCode) throw new Error(`地段「${sectionName}」缺少 officeCode，請重新產生段碼快照後再試。`);
    const landList = parseLandNoList(els.landNoInput.value, {
      expectedCityName: cityName,
      expectedTownName: townName,
      expectedSectionName: sectionName,
      cityData: sectionCache.get(cityOpt.value),
    });
    return {
      cityCode: cityOpt.value,
      cityName,
      officeCode,
      sectCode: secOpt.value,
      landList,
      prefix: `${cityName}${townName}${sectionName}${landList[0].mainInt}`,
      key: [cityOpt.value, townOpt.value, secOpt.value, landList.map((l) => l.norm8).join(',')].join('|'),
    };
  }

  /** 查詢場址各地號的座標與地籍多邊形。 */
  async function loadSite(signal) {
    const site = readSiteInputs();
    const parcels = [];
    for (const land of site.landList) {
      const coord = await queryParcelCoord(site.officeCode, site.sectCode, land, signal);
      const mask = await queryParcelMask(site.officeCode, site.sectCode, land, signal);
      parcels.push({ ...land, ...coord, ...mask });
    }
    return { ...site, parcels, center: window.MapRenderer.computeSiteCenter(parcels) };
  }

  /** 地號條件變更後，舊場址的地圖與名單距離都不再適用，一律收起。 */
  function resetSiteViews() {
    if (siteTask) {
      siteTask.abort(new Error('查詢條件已變更'));
      siteTask = null;
    }
    mapSite = null;
    if (els.liveMapSection) els.liveMapSection.classList.add('hidden');
    resetRegistry();
    syncControlStates();
  }

  function resetRegistry(message) {
    registry = null;
    if (!els.registryResult) return;
    els.registryResult.classList.add('hidden');
    els.registryBody.innerHTML = '';
    els.registryStatus.classList.remove('is-error');
    els.registryStatus.textContent = message || '先填好上方的縣市、地段與地號，再按「查詢名單」。場址靠近縣市界時，請加查鄰近縣市。';
  }

  async function runSiteTask(work, onError) {
    if (siteTask || isGenerating) return;
    const task = new AbortController();
    siteTask = task;
    syncControlStates();
    try {
      await work(task.signal);
    } catch (err) {
      if (siteTask === task) onError(err.message || '查詢失敗');
    } finally {
      if (siteTask === task) siteTask = null;
      syncControlStates();
    }
  }

  async function fetchProxyJson(query, timeoutMs, signal, label) {
    const res = await fetchAndReadWithTimeout(`api.php?${query}`, timeoutMs, signal, `${label}逾時，請稍後再試`, async (resp) => {
      try {
        return JSON.parse(await resp.text());
      } catch (_) {
        throw new Error(`${label}失敗（HTTP ${resp.status}）`);
      }
    });
    if (!res || res.ok !== true) throw new Error((res && res.msg) || `${label}失敗`);
    return res;
  }

  // ---------- v1.5：可縮放地圖 ----------
  function onOpenMap() {
    return runSiteTask(async (signal) => {
      setStatus('info', '正在查詢地號位置與地籍範圍…');
      const site = await loadSite(signal);
      if (signal.aborted) return;
      els.liveMapSection.classList.remove('hidden');
      window.LiveMap.show(els.liveMap, site.parcels);
      window.LiveMap.setSiteVisible(els.mapShowSite.checked);
      mapSite = site;
      els.mapStatus.textContent = '';
      setStatus('', '');
      if (els.liveMapSection.scrollIntoView) els.liveMapSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, (msg) => {
      els.liveMapSection.classList.add('hidden');
      mapSite = null;
      setStatus('error', msg);
    });
  }

  // 擷取進度同時顯示在地圖旁，避免捲到地圖時看不到上方狀態列
  function setCaptureStatus(type, message) {
    setStatus(type, message);
    els.mapStatus.classList[type === 'error' ? 'add' : 'remove']('is-error');
    els.mapStatus.textContent = message;
  }

  async function onCapture() {
    if (!mapSite || isGenerating) return;
    const view = window.LiveMap.getView();
    if (!view) return;
    const caseName = isCaseNameMode() ? els.caseNameInput.value.trim() : '';
    if (isCaseNameMode() && !caseName) {
      setCaptureStatus('error', '請輸入案件名稱，或改選「僅標『廠址』」');
      return;
    }
    const site = mapSite;
    const format = els.outputFormatSelect.value === 'jpg' ? 'jpg' : 'png';
    const layerShort = view.layer === 'PHOTO2' ? '衛星' : '道路';
    const myToken = ++generationToken;
    const controller = new AbortController();
    activeGenerateController = controller;
    isGenerating = true;
    syncControlStates();
    try {
      const res = await window.MapRenderer.renderDetailMap({
        parcels: els.mapShowSite.checked ? site.parcels : [],
        industry: els.industrySelect.value,
        caseName,
        layer: view.layer,
        view,
        format,
        signal: controller.signal,
        onProgress: (done, total) => {
          if (myToken === generationToken) setCaptureStatus('info', `正在擷取目前畫面（底圖 ${done}/${total}）…`);
        },
      });
      if (myToken !== generationToken) return;
      const now = new Date();
      const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map((n) => String(n).padStart(2, '0')).join('');
      const safeCase = caseName.replace(/[\\/:*?"<>|\r\n]+/g, '_').replace(/^_+|_+$/g, '');
      const output = {
        kind: 'detail',
        label: `自由取景圖（${layerShort}）`,
        filename: `${site.prefix}${safeCase ? `_${safeCase}` : ''}_自由取景_${layerShort}_${formatTodayYyyymmdd()}_${time}.${format}`,
        format,
        dataUrl: res.dataUrl,
        metrics: res.metrics,
      };
      lastGeneratedOutputs = lastGeneratedOutputs.concat(output);
      showPreviewOutput(output);
      renderGeneratedFilesList(lastGeneratedOutputs);
      els.previewSection.classList.remove('hidden');
      setCaptureStatus('success', `已擷取目前畫面並下載：${output.filename}`);
      triggerBrowserDownload(output.dataUrl, output.filename);
    } catch (err) {
      if (myToken === generationToken) setCaptureStatus('error', err.message || '擷取失敗');
    } finally {
      if (activeGenerateController === controller) activeGenerateController = null;
      if (myToken === generationToken) {
        isGenerating = false;
        syncControlStates();
      }
    }
  }

  // ---------- v1.5：資源循環署名單 ----------
  function setRegistryStatus(message, isError) {
    els.registryStatus.classList[isError ? 'add' : 'remove']('is-error');
    els.registryStatus.textContent = message;
  }

  function onRegistryQuery() {
    onOptionChanged();
    resetRegistry();
    return runSiteTask(async (signal) => {
      const G = window.RecyclerRegistry;
      setRegistryStatus('正在查詢場址位置…');
      const site = await loadSite(signal);
      const itemCode = els.registryItemSelect.value;
      const cities = [site.cityCode].concat(els.registryCitySelect.value || []).filter((c, i, a) => a.indexOf(c) === i);
      setRegistryStatus('正在查詢資源循環署名單…');
      const rows = [];
      let date = '';
      for (const city of cities) {
        const res = await fetchProxyJson(`act=recyclers&city=${city}&item=${itemCode}`, 25000, signal, '資源循環署名單查詢');
        date = res.date;
        rows.push(...res.rows.map((r) => ({ ...r, lon: null, lat: null, excluded: false, failed: false })));
      }
      let next = 0;
      let done = 0;
      const locate = async () => {
        while (next < rows.length) {
          const row = rows[next++];
          const addr = G.normalizeAddress(row.addr);
          if (addr) {
            try {
              const res = await fetchProxyJson(`act=geocode&addr=${encodeURIComponent(addr)}`, 15000, signal, '門牌定位');
              Object.assign(row, G.pickMatch(row.addr, res.items) || {});
            } catch (err) {
              if (signal.aborted) throw err;
              row.failed = true; // 服務失敗與查無此門牌要分開告知
            }
          }
          done += 1;
          if (!signal.aborted) setRegistryStatus(`名單共 ${rows.length} 家，正在定位（${done}/${rows.length}）…`);
        }
      };
      await Promise.all([locate(), locate(), locate(), locate()]);
      if (signal.aborted) return;
      registry = { site, rows, date, itemName: G.ITEMS.find((it) => it.code === itemCode).name };
      rows.forEach(updateRowDistance);
      els.registryResult.classList.remove('hidden');
      renderRegistry();
    }, (msg) => resetRegistryWithError(msg));
  }

  function resetRegistryWithError(msg) {
    resetRegistry();
    setRegistryStatus(`${msg}。也可以改用「自行貼上名單」。`, true);
  }

  function updateRowDistance(row) {
    const c = registry.site.center;
    row.distance = row.lon === null ? null : window.MapRenderer.haversineMeters(c.lon, c.lat, row.lon, row.lat);
    row.isSite = row.lon !== null && window.RecyclerRegistry.isInsideSite(row.lon, row.lat, registry.site.parcels);
  }

  function registryGroups() {
    const near = registry.rows.filter((r) => r.distance !== null && r.distance <= 2000).sort((a, b) => a.distance - b.distance);
    const missing = registry.rows.filter((r) => r.distance === null);
    const far = registry.rows.filter((r) => r.distance !== null && r.distance > 2000).sort((a, b) => a.distance - b.distance);
    return { near, missing, far };
  }

  function renderRegistry() {
    const { near, missing, far } = registryGroups();
    const pending = missing.filter((r) => !r.away);
    const failed = pending.filter((r) => r.failed).length;
    const parts = [`${registry.date} 查到 ${registry.rows.length} 家：2 公里內 ${near.length} 家、2 公里外 ${far.length} 家`];
    if (missing.length > pending.length) parts.push(`${missing.length - pending.length} 家已確認不在 2 公里內`);
    if (pending.length) {
      parts.push(`${pending.length} 家無法自動定位，請補座標或確認不在附近${failed ? `（其中 ${failed} 家是定位服務沒有回應，可重新查詢）` : ''}`);
    }
    setRegistryStatus(`${parts.join('；')}。`);
    const word = els.registrySearch.value.trim().toLowerCase();
    const list = near.concat(missing, els.registryShowFar.checked || word ? far : far.filter((r) => r.manual));
    els.registryBody.innerHTML = '';
    for (const row of list) {
      if (word && !`${row.name}${row.addr}${row.regno}`.toLowerCase().includes(word)) continue;
      els.registryBody.appendChild(registryRow(row));
    }
    syncControlStates();
  }

  function registryDistanceText(row) {
    const text = window.RecyclerMarks.formatApproxDistance(row.distance);
    return `${text}${row.isSite ? '（位於基地內，視為本場址，不列入）' : ''}${row.manual ? '（座標為手動填寫）' : ''}`;
  }

  function registryRow(row) {
    const tr = document.createElement('tr');
    const cell = (...nodes) => {
      const td = document.createElement('td');
      td.append(...nodes);
      tr.appendChild(td);
      return td;
    };
    const isNear = row.distance !== null && row.distance <= 2000;
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = isNear && !row.excluded && !row.isSite;
    box.dataset.locked = isNear && !row.isSite ? '' : '1';
    box.setAttribute('aria-label', `列入${row.name}`);
    box.addEventListener('change', () => {
      row.excluded = !box.checked;
      onOptionChanged();
    });
    cell(box);
    const reg = document.createElement('small');
    reg.textContent = row.regno;
    cell(row.name, document.createElement('br'), reg);
    cell(row.addr || '（名單未載地址）');
    if (row.distance === null || row.manual) {
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'registry-coord';
      input.placeholder = '緯度, 經度';
      if (row.manual) input.value = row.coordText;
      input.setAttribute('aria-label', `${row.name}的緯度、經度`);
      input.addEventListener('change', () => {
        const pos = window.RecyclerRegistry.parseManualCoord(input.value);
        if (!pos) {
          input.setCustomValidity('請填「緯度, 經度」，至少 3 位小數');
          input.reportValidity();
          return;
        }
        Object.assign(row, pos, { manual: true, away: false, coordText: input.value });
        updateRowDistance(row);
        onOptionChanged();
        renderRegistry();
      });
      input.addEventListener('input', () => input.setCustomValidity(''));
      if (row.manual) {
        cell(registryDistanceText(row), document.createElement('br'), input);
        return tr;
      }
      const away = document.createElement('input');
      away.type = 'checkbox';
      away.checked = Boolean(row.away);
      away.addEventListener('change', () => {
        row.away = away.checked;
        onOptionChanged();
        renderRegistry();
      });
      const label = document.createElement('label');
      label.className = 'registry-away';
      label.append(away, '確認不在 2 公里內');
      cell(row.failed ? '定位服務沒有回應' : '無法對應到單一門牌', document.createElement('br'), input, label);
    } else {
      cell(registryDistanceText(row));
    }
    return tr;
  }

  function readRegistryOptions() {
    if (!registry) throw new Error('請先按「查詢名單」，再產生鄰近回收場圖；或改用「自行貼上名單」');
    if (readSiteInputs().key !== registry.site.key) throw new Error('地號已變更，請重新按「查詢名單」');
    const { near, missing } = registryGroups();
    const names = (list) => list.map((r) => r.name).join('、');
    const removed = near.filter((r) => r.excluded || r.isSite);
    const pending = missing.filter((r) => !r.away);
    const away = missing.filter((r) => r.away);
    const notes = [];
    if (removed.length) notes.push(`2 公里內未列入：${names(removed)}`);
    if (pending.length) notes.push(`${pending.length} 家未定位、未列入：${names(pending)}`);
    if (away.length) notes.push(`${away.length} 家未定位，經使用者確認不在 2 公里內：${names(away)}`);
    return {
      entries: registry.rows
        .filter((r) => r.distance !== null && !r.excluded && !r.isSite)
        .map((r) => ({ name: r.name, lat: r.lat, lon: r.lon })),
      meta: {
        auto: true,
        pending: pending.length,
        item: registry.itemName,
        source: window.RecyclerRegistry.SOURCE_NAME,
        version: els.registryShowDate.checked ? window.RecyclerRegistry.formatQueryDate(registry.date) : '',
        notes,
      },
    };
  }

  function initSiteTools() {
    if (!els.recyclerSourceAuto) return;
    for (const it of window.RecyclerRegistry.ITEMS) els.registryItemSelect.add(new Option(it.name, it.code));
    for (const c of CITIES) els.registryCitySelect.add(new Option(c.name, c.code));
    for (const el of [els.citySelect, els.townSelect, els.sectionSelect]) el.addEventListener('change', resetSiteViews);
    els.landNoInput.addEventListener('input', resetSiteViews);
    for (const el of [els.recyclerSourceAuto, els.recyclerSourceManual, els.registryShowDate]) el.addEventListener('change', onOptionChanged);
    for (const el of [els.registryItemSelect, els.registryCitySelect]) {
      el.addEventListener('change', () => {
        if (siteTask) siteTask.abort(new Error('查詢條件已變更'));
        siteTask = null;
        onOptionChanged();
        resetRegistry('查詢條件已變更，請按「查詢名單」。');
      });
    }
    els.registryQueryBtn.addEventListener('click', onRegistryQuery);
    els.registrySearch.addEventListener('input', () => registry && renderRegistry());
    els.registryShowFar.addEventListener('change', () => registry && renderRegistry());
    els.openMapBtn.addEventListener('click', onOpenMap);
    els.captureBtn.addEventListener('click', onCapture);
    els.mapHomeBtn.addEventListener('click', () => window.LiveMap.home());
    for (const el of [els.mapLayerRoad, els.mapLayerSat]) el.addEventListener('change', () => el.checked && window.LiveMap.setLayer(el.value));
    els.mapShowSite.addEventListener('change', () => window.LiveMap.setSiteVisible(els.mapShowSite.checked));
  }

  function setTimeoutsForTest(overrides) {
    if (!overrides) {
      runtimeTimeouts.perRequestMs = PER_REQUEST_TIMEOUT_MS;
      runtimeTimeouts.totalQueryMs = TOTAL_QUERY_TIMEOUT_MS;
      runtimeTimeouts.sectionLoadMs = SECTION_LOAD_TIMEOUT_MS;
      return;
    }
    if (typeof overrides.perRequestMs === 'number') runtimeTimeouts.perRequestMs = overrides.perRequestMs;
    if (typeof overrides.totalQueryMs === 'number') runtimeTimeouts.totalQueryMs = overrides.totalQueryMs;
    if (typeof overrides.sectionLoadMs === 'number') runtimeTimeouts.sectionLoadMs = overrides.sectionLoadMs;
  }

  function init() {
    for (const c of CITIES) {
      const opt = document.createElement('option');
      opt.value = c.code;
      opt.textContent = `${c.name}（${c.code}）`;
      opt.dataset.name = c.name;
      els.citySelect.appendChild(opt);
    }

    // 預設選取第一個縣市（臺北市），立即載入連動下拉選單
    els.citySelect.value = 'A';
    els.citySelect.addEventListener('change', onCityChange);
    els.townSelect.addEventListener('change', onTownChange);
    els.sectionSelect.addEventListener('change', onOptionChanged);
    els.industrySelect.addEventListener('change', onOptionChanged);
    els.landNoInput.addEventListener('input', onOptionChanged);
    els.landNoInput.addEventListener('paste', () => {
      onOptionChanged();
    });
    if (els.outputFormatSelect) {
      els.outputFormatSelect.addEventListener('change', onOptionChanged);
    }
    if (els.optOverview2km) {
      els.optOverview2km.addEventListener('change', onOptionChanged);
    }
    if (els.optOverviewCadastral) {
      els.optOverviewCadastral.addEventListener('change', onOptionChanged);
    }
    if (els.siteLabelModeDefault) {
      els.siteLabelModeDefault.addEventListener('change', onOptionChanged);
    }
    if (els.siteLabelModeCase) {
      els.siteLabelModeCase.addEventListener('change', onOptionChanged);
    }
    if (els.caseNameInput) {
      els.caseNameInput.addEventListener('input', onOptionChanged);
    }
    if (els.optRecyclers) {
      els.optRecyclers.addEventListener('change', onOptionChanged);
      for (const input of getRecyclerInputs()) {
        input.addEventListener('input', onOptionChanged);
      }
      if (els.recyclerConfirm) {
        els.recyclerConfirm.addEventListener('change', updateRecyclerStatement);
      }
      if (els.recyclerCopyBtn) {
        els.recyclerCopyBtn.addEventListener('click', onRecyclerCopy);
      }
    }
    for (const def of ALL_DETAIL_OPTION_DEFS) {
      const boxEl = def.el || document.getElementById(def.id);
      if (boxEl) {
        boxEl.addEventListener('change', onOptionChanged);
      }
    }
    els.generateBtn.addEventListener('click', onGenerateClick);

    initSiteTools();
    syncControlStates();
    onCityChange();
  }

  // 匯出純函式供自動化測試驗證
  window.SiteMapApp = {
    CITIES,
    LAND_TYPE_MAP,
    toHalfWidth,
    normalizeGeoName,
    normalizeLandNo,
    parseLandNoList,
    parseJsonpResponse,
    decodeBase64Utf8,
    parseStrictCoord,
    parseOptionalCoord,
    normalizeCoordPayload,
    setTimeoutsForTest,
    getLastGeneratedOutputs: () => lastGeneratedOutputs.slice(),
    clearParcelMaskCache: () => parcelMaskCache.clear(),
    getParcelMaskCacheSize: () => parcelMaskCache.size,
  };

  init();
})();
