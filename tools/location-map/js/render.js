/**
 * 離屏 Canvas 繪製模組（現行預設＝preset A：2800 × 2800 px；preset `default` 為相容舊構圖 3200 × 2400，供對照）。
 * 負責 Web Mercator 投影、自動 zoom 計算、NLSC WMTS 圖磚拼貼與圖面標註。
 */
(function (global) {
  'use strict';

  const CANVAS_WIDTH = 3200;
  const CANVAS_HEIGHT = 2400;
  const HEADER_HEIGHT = 200;
  const MAP_WIDTH = CANVAS_WIDTH;
  const MAP_HEIGHT = CANVAS_HEIGHT - HEADER_HEIGHT; // 2200
  const TILE_SIZE = 256;
  const RADIUS_METERS = 2000;
  const SCALE_BAR_METERS = 500;
  const TARGET_DIAMETER_RATIO = 0.75; // 介於短邊 70%～80% 中點
  const MAX_WMTS_ZOOM = 18;
  const TILE_CONCURRENCY = 8;
  const TILE_TIMEOUT_MS = 15000;
  const VERSION_LABEL = 'v1.5（2026-12-31）';
  const ATTRIBUTION_TEXT = '底圖：內政部國土測繪中心 國土測繪圖資服務雲（NLSC）通用版電子地圖';
  const FONT_STACK = '"Noto Sans TC", "PingFang TC", "Microsoft JhengHei", "Heiti TC", sans-serif';

  const DETAIL_CANVAS_WIDTH = 2400;
  const DETAIL_CANVAS_HEIGHT = 2550;
  const DETAIL_HEADER_HEIGHT = 150;
  const DETAIL_MAP_WIDTH = DETAIL_CANVAS_WIDTH;
  const DETAIL_MAP_HEIGHT = DETAIL_CANVAS_HEIGHT - DETAIL_HEADER_HEIGHT; // 2400（正方形圖幅）
  const DETAIL_DISCLAIMER_TEXT = '註：地籍界線依內政部地籍圖資繪製，僅供位置參考；實際界址以地政事務所鑑界為準。';
  const OVERVIEW_DISCLAIMER_TEXT = '註：基地範圍依內政部地籍圖資繪製，僅供位置參考；實際界址以地政事務所鑑界為準。';
  const DETAIL_MIN_SIDE_METERS = 250;
  const DETAIL_MAX_WMTS_ZOOM = 20;
  const DETAIL_MAX_TILE_COUNT = 400;
  // NLSC qryTileMapIndex 搭配 alpah=0.5f 回傳之遮罩 RGBA alpha 為 127（半透明）或 0（透明）；
  // 門檻設為 64 可同時相容 NLSC 半透明遮罩（127）與不透明測試遮罩（255）。
  const MASK_ALPHA_THRESHOLD = 64;
  const MASK_RDP_EPSILON_PX = 1.2;
  const MASK_RDP_FALLBACK_EPSILON_PX = 0.6;
  const MASK_DECODE_TIMEOUT_MS = 10000;
  const MASK_MAX_DIMENSION_PX = 4096;
  const MASK_MAX_PIXELS = MASK_MAX_DIMENSION_PX * MASK_MAX_DIMENSION_PX; // 4096×4096
  const MASK_MAX_BASE64_LENGTH = 4 * 1024 * 1024; // 4 MiB 字元上限（解碼前擋掉超大資料）
  const MASK_MAX_CONTOUR_POINTS = 20000;
  const DETAIL_ATTRIBUTION_MAP = {
    EMAP: '底圖：內政部國土測繪中心 國土測繪圖資服務雲（NLSC）通用版電子地圖',
    PHOTO2: '底圖：NLSC 正射影像（PHOTO2）',
  };
  const DETAIL_LAYER_LABELS = {
    EMAP: '道路圖',
    PHOTO2: '衛星航照圖',
  };
  const OVERVIEW_POLYGON_FILL = 'rgba(211, 47, 47, 0.35)';
  const OVERVIEW_POLYGON_STROKE = '#8B0000';
  const OVERVIEW_POLYGON_LINE_WIDTH = 3;

  const DEFAULT_PRESET_KEY = 'A';

  const LAYOUT_PRESETS = {
    default: {
      key: 'default',
      label: '相容舊構圖（3200×2400，4:3，已非預設）',
      canvasWidth: CANVAS_WIDTH,
      canvasHeight: CANVAS_HEIGHT,
      headerHeight: HEADER_HEIGHT,
      targetDiameterRatio: TARGET_DIAMETER_RATIO,
      tileZ: null,
    },
    A: {
      key: 'A',
      label: '候選 A（2800×2800 方形，z16）',
      canvasWidth: 2800,
      canvasHeight: 2800,
      headerHeight: 160,
      targetDiameterRatio: 0.92,
      tileZ: 16,
    },
    B: {
      key: 'B',
      label: '候選 B（2800×2800 方形，z17）',
      canvasWidth: 2800,
      canvasHeight: 2800,
      headerHeight: 160,
      targetDiameterRatio: 0.92,
      tileZ: 17,
    },
    C: {
      key: 'C',
      label: '候選 C（2800×2100 4:3 裁切，z16）',
      canvasWidth: 2800,
      canvasHeight: 2100,
      headerHeight: 160,
      targetDiameterRatio: 0.92,
      tileZ: 16,
    },
  };

  function getPresetKeyFromLocation() {
    try {
      if (
        typeof global.location === 'object' &&
        global.location &&
        typeof global.location.search === 'string' &&
        typeof URLSearchParams === 'function'
      ) {
        const key = new URLSearchParams(global.location.search).get('preset');
        if (key && Object.prototype.hasOwnProperty.call(LAYOUT_PRESETS, key)) {
          return key;
        }
      }
    } catch (_) {
      // 忽略非瀏覽器測試環境
    }
    return null;
  }

  let activePresetKey = getPresetKeyFromLocation() || DEFAULT_PRESET_KEY;

  function setLayoutPreset(key) {
    if (!key || !Object.prototype.hasOwnProperty.call(LAYOUT_PRESETS, key)) {
      throw new Error(`無效的構圖 preset：${key}`);
    }
    activePresetKey = key;
    return getLayoutPreset();
  }

  function getLayoutPreset(key) {
    const targetKey = key || activePresetKey || DEFAULT_PRESET_KEY;
    const preset = LAYOUT_PRESETS[targetKey] || LAYOUT_PRESETS[DEFAULT_PRESET_KEY];
    return {
      ...preset,
      mapWidth: preset.canvasWidth,
      mapHeight: preset.canvasHeight - preset.headerHeight,
    };
  }

  /**
   * 依 §2.3 公式計算指定緯度與縮放層級下的地面解析度（每像素公尺數）。
   */
  function metersPerPixel(lat, zoom) {
    return (156543.03392 * Math.cos((lat * Math.PI) / 180)) / Math.pow(2, zoom);
  }

  /**
   * 自動選擇連續縮放層級 z，使 2 公里圓直徑佔地圖區短邊 TARGET_DIAMETER_RATIO（75%）。
   */
  function computeAutoZoom(lat, mapWidth, mapHeight, targetRatio) {
    const ratio = typeof targetRatio === 'number' ? targetRatio : TARGET_DIAMETER_RATIO;
    const shortSide = Math.min(mapWidth, mapHeight);
    const targetRadiusPx = (shortSide * ratio) / 2;
    const targetMpp = RADIUS_METERS / targetRadiusPx;
    const cosLat = Math.cos((lat * Math.PI) / 180);
    return Math.log2((156543.03392 * cosLat) / targetMpp);
  }

  /**
   * Web Mercator：經緯度轉為指定縮放層級下的世界像素座標。
   */
  function lonLatToWorldPx(lon, lat, zoom) {
    const worldSize = TILE_SIZE * Math.pow(2, zoom);
    const x = ((lon + 180) / 360) * worldSize;
    const sinLat = Math.sin((lat * Math.PI) / 180);
    const clampedSin = Math.max(-0.999999, Math.min(0.999999, sinLat));
    const y = (0.5 - Math.log((1 + clampedSin) / (1 - clampedSin)) / (4 * Math.PI)) * worldSize;
    return { x, y };
  }

  /**
   * 驗證經緯度是否為有限數值且落在合法 Web Mercator 範圍內。
   */
  function isValidLonLat(lon, lat) {
    return (
      typeof lon === 'number' &&
      typeof lat === 'number' &&
      Number.isFinite(lon) &&
      Number.isFinite(lat) &&
      lon >= -180 &&
      lon <= 180 &&
      lat >= -85.05112878 &&
      lat <= 85.05112878
    );
  }

  /**
   * 驗證單筆外接框：四個欄位須皆為有限數值、lx < rx、ly < ry 且落在合法經緯度範圍內。
   */
  function isValidParcelBbox(p) {
    if (!p) return false;
    if (
      typeof p.lx !== 'number' ||
      typeof p.ly !== 'number' ||
      typeof p.rx !== 'number' ||
      typeof p.ry !== 'number'
    ) {
      return false;
    }
    if (!isValidLonLat(p.lx, p.ly) || !isValidLonLat(p.rx, p.ry)) {
      return false;
    }
    return p.lx < p.rx && p.ly < p.ry;
  }

  /**
   * Haversine 公式計算兩筆 WGS84 座標之間的球面距離（公尺）。
   */
  function haversineMeters(lon1, lat1, lon2, lat2) {
    const R = 6371000;
    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
  }

  // 2 公里同一廠址檢查設定：
  // 距離量測採用球面 Haversine 公式（地球半徑 R = 6,371,000 公尺）。
  // 比較容差為 0 公尺（嚴格比對 maxDist > 2000，不放寬上限）；
  // 超界顯示數值無條件進位至小數點後一位（0.1 公尺），避免 2000.01 公尺顯示成「相距 2000 公尺」而自相矛盾。
  const PARCEL_SPREAD_TOLERANCE_METERS = 0;

  /**
   * 驗證所有地號中心座標有效性，並檢查任兩筆地號中心距離不得超過 2 公里。
   */
  function validateParcelSpread(parcels) {
    if (!parcels || parcels.length === 0) {
      throw new Error('無有效座標資料，無法計算廠址圓心');
    }
    for (const p of parcels) {
      if (!p || !isValidLonLat(p.cx, p.cy)) {
        throw new Error('地號中心座標無效或超出經緯度範圍，無法計算廠址圓心');
      }
    }
    let maxDist = 0;
    for (let i = 0; i < parcels.length; i++) {
      for (let j = i + 1; j < parcels.length; j++) {
        const dist = haversineMeters(parcels[i].cx, parcels[i].cy, parcels[j].cx, parcels[j].cy);
        if (dist > maxDist) {
          maxDist = dist;
        }
      }
    }
    if (maxDist > RADIUS_METERS + PARCEL_SPREAD_TOLERANCE_METERS) {
      const displayMeters = (Math.ceil(maxDist * 10) / 10).toFixed(1);
      throw new Error(
        `多筆地號相距 ${displayMeters} 公尺，超過 2 公里，請確認是否同一廠址（本工具一次只畫一個廠址）`
      );
    }
    return maxDist;
  }

  /**
   * 計算多筆地號的外接框中心，或單筆地號自身中心；缺框或無效框則退回該筆 cx/cy。
   */
  function computeSiteCenter(parcels) {
    validateParcelSpread(parcels);
    if (parcels.length === 1) {
      return { lon: parcels[0].cx, lat: parcels[0].cy };
    }
    let minLon = Infinity;
    let maxLon = -Infinity;
    let minLat = Infinity;
    let maxLat = -Infinity;
    for (const p of parcels) {
      const useBbox = isValidParcelBbox(p);
      const lx = useBbox ? p.lx : p.cx;
      const rx = useBbox ? p.rx : p.cx;
      const ly = useBbox ? p.ly : p.cy;
      const ry = useBbox ? p.ry : p.cy;
      if (lx < minLon) minLon = lx;
      if (rx > maxLon) maxLon = rx;
      if (ly < minLat) minLat = ly;
      if (ry > maxLat) maxLat = ry;
    }
    return {
      lon: (minLon + maxLon) / 2,
      lat: (minLat + maxLat) / 2,
    };
  }

  function createAbortError(msg) {
    const err = new Error(msg || '操作已取消');
    err.name = 'AbortError';
    return err;
  }

  /**
   * 載入單張 WMTS 圖磚（支援 crossOrigin="anonymous"、逾時與 AbortSignal 取消）。
   */
  function loadTileImage(url, signal) {
    if (signal && signal.aborted) {
      return Promise.reject(createAbortError('圖磚載入已取消'));
    }
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      let done = false;
      let onAbort = null;

      const cleanup = () => {
        clearTimeout(timer);
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          cleanup();
          img.onload = null;
          img.onerror = null;
          img.src = '';
          reject(new Error(`圖磚載入逾時：${url}`));
        }
      }, TILE_TIMEOUT_MS);

      if (signal) {
        onAbort = () => {
          if (!done) {
            done = true;
            cleanup();
            img.onload = null;
            img.onerror = null;
            img.src = '';
            reject(createAbortError('圖磚載入已取消'));
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }

      img.onload = () => {
        if (!done) {
          done = true;
          cleanup();
          if ('naturalWidth' in img && (img.naturalWidth === 0 || img.naturalHeight === 0)) {
            reject(new Error(`圖磚影像為空白：${url}`));
            return;
          }
          resolve(img);
        }
      };
      img.onerror = () => {
        if (!done) {
          done = true;
          cleanup();
          reject(new Error(`圖磚載入失敗：${url}`));
        }
      };
      img.src = url;
    });
  }

  async function loadTileWithRetry(z, y, x, signal, layer) {
    const tileLayer = layer === 'PHOTO2' ? 'PHOTO2' : 'EMAP';
    // NLSC WMTS 順序為 z / y / x
    const url = `https://wmts.nlsc.gov.tw/wmts/${tileLayer}/default/GoogleMapsCompatible/${z}/${y}/${x}`;
    const attempts = 2;
    let lastErr;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (signal && signal.aborted) {
        throw createAbortError('圖磚載入已取消');
      }
      try {
        return await loadTileImage(url, signal);
      } catch (err) {
        if (err && err.name === 'AbortError') {
          throw err;
        }
        lastErr = err;
      }
    }
    throw lastErr;
  }

  /**
   * 併發上限控制地載入地圖區域所需的 WMTS 圖磚（支援 AbortSignal 中止）。
   */
  async function fetchAllTiles(tileCoords, tileZ, onProgress, signal, layer) {
    const results = new Array(tileCoords.length);
    let nextIdx = 0;
    let completed = 0;

    async function worker() {
      while (nextIdx < tileCoords.length) {
        if (signal && signal.aborted) {
          throw createAbortError('圖磚載入已取消');
        }
        const idx = nextIdx++;
        const { tx, ty } = tileCoords[idx];
        const maxIndex = Math.pow(2, tileZ);
        const wrappedX = ((tx % maxIndex) + maxIndex) % maxIndex;
        const img = await loadTileWithRetry(tileZ, ty, wrappedX, signal, layer);
        if (signal && signal.aborted) {
          throw createAbortError('圖磚載入已取消');
        }
        results[idx] = { tx, ty, img };
        completed++;
        if (onProgress) {
          onProgress(completed, tileCoords.length);
        }
      }
    }

    const workers = [];
    const count = Math.min(TILE_CONCURRENCY, tileCoords.length);
    for (let i = 0; i < count; i++) {
      workers.push(worker());
    }
    await Promise.all(workers);
    return results;
  }

  function drawTileMosaic(ctx, tiles, bounds, layout, alpha) {
    if (!tiles || tiles.length === 0) return;
    const { minTx, maxTx, minTy, maxTy, worldLeft, worldTop, tileScale } = bounds;
    const cols = maxTx - minTx + 1;
    const rows = maxTy - minTy + 1;
    const mosaicCanvas = document.createElement('canvas');
    mosaicCanvas.width = cols * TILE_SIZE;
    mosaicCanvas.height = rows * TILE_SIZE;
    const mosaicCtx = mosaicCanvas.getContext('2d');
    for (const item of tiles) {
      if (!item || !item.img) continue;
      const mx = (item.tx - minTx) * TILE_SIZE;
      const my = (item.ty - minTy) * TILE_SIZE;
      mosaicCtx.drawImage(item.img, mx, my);
    }

    const effectiveAlpha = typeof alpha === 'number' ? alpha : 1;
    const srcLeft = worldLeft / tileScale - minTx * TILE_SIZE;
    const srcTop = worldTop / tileScale - minTy * TILE_SIZE;
    const srcWidth = layout.mapWidth / tileScale;
    const srcHeight = layout.mapHeight / tileScale;

    const clampedLeft = Math.max(0, srcLeft);
    const clampedTop = Math.max(0, srcTop);
    const clampedRight = Math.min(mosaicCanvas.width, srcLeft + srcWidth);
    const clampedBottom = Math.min(mosaicCanvas.height, srcTop + srcHeight);
    const clampedW = clampedRight - clampedLeft;
    const clampedH = clampedBottom - clampedTop;

    if (clampedW > 0 && clampedH > 0) {
      const dstX = (clampedLeft - srcLeft) * tileScale;
      const dstY = layout.headerHeight + (clampedTop - srcTop) * tileScale;
      const dstW = clampedW * tileScale;
      const dstH = clampedH * tileScale;
      ctx.save();
      if (effectiveAlpha < 1) {
        ctx.globalAlpha = effectiveAlpha;
      }
      ctx.drawImage(mosaicCanvas, clampedLeft, clampedTop, clampedW, clampedH, dstX, dstY, dstW, dstH);
      ctx.restore();
    }

    mosaicCanvas.width = 0;
    mosaicCanvas.height = 0;
  }

  function drawRoundedRect(ctx, x, y, w, h, r) {
    const radius = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.lineTo(x + w - radius, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
    ctx.lineTo(x + w, y + h - radius);
    ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
    ctx.lineTo(x + radius, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
    ctx.lineTo(x, y + radius);
    ctx.quadraticCurveTo(x, y, x + radius, y);
    ctx.closePath();
  }

  function resolvePinLabelFontSize(label, baseFontSize) {
    const base = baseFontSize || 32;
    const len = Array.from(String(label || '')).length;
    if (len > 24) return Math.min(base, 22);
    if (len >= 15) return Math.min(base, 26);
    return base;
  }

  function computePinLabelLayout(ctx, x, y, label, opts) {
    const scale = opts && opts.small ? 0.68 : 1;
    const tipHeight = 28 * scale;
    const headRadius = 15 * scale;
    const headCenterY = y - tipHeight;
    const baseFontSize = opts && opts.fontSize ? opts.fontSize : 32;
    const initialFontSize = opts && opts.small
      ? baseFontSize
      : resolvePinLabelFontSize(label, baseFontSize);

    const padX = opts && opts.small ? 10 : 14;
    const padY = opts && opts.small ? 6 : 8;
    const fallbackLayout = getLayoutPreset();
    const layoutOpt = opts && opts.layout ? opts.layout : null;
    const canvasWidth =
      (opts && typeof opts.canvasWidth === 'number' && opts.canvasWidth > 0 ? opts.canvasWidth : 0) ||
      (layoutOpt && typeof layoutOpt.canvasWidth === 'number' && layoutOpt.canvasWidth > 0 ? layoutOpt.canvasWidth : 0) ||
      (ctx && ctx.canvas && typeof ctx.canvas.width === 'number' && ctx.canvas.width > 0 ? ctx.canvas.width : 0) ||
      fallbackLayout.canvasWidth;
    const canvasHeight =
      (opts && typeof opts.canvasHeight === 'number' && opts.canvasHeight > 0 ? opts.canvasHeight : 0) ||
      (layoutOpt && typeof layoutOpt.canvasHeight === 'number' && layoutOpt.canvasHeight > 0 ? layoutOpt.canvasHeight : 0) ||
      fallbackLayout.canvasHeight;
    const headerHeight =
      (opts && typeof opts.headerHeight === 'number' && opts.headerHeight >= 0 ? opts.headerHeight : null) ??
      (layoutOpt && typeof layoutOpt.headerHeight === 'number' ? layoutOpt.headerHeight : fallbackLayout.headerHeight);

    const minX = 12;
    const maxX = canvasWidth - 12;
    const minY = headerHeight + 8;
    const maxY = canvasHeight - 8;
    const maxBoxW = Math.max(40, canvasWidth - 24);

    const measurePinText = (text, fs) => {
      ctx.save();
      ctx.font = `bold ${fs}px ${FONT_STACK}`;
      const w = ctx.measureText(text).width;
      ctx.restore();
      return w;
    };

    const fitTextAtFont = (fs, availBoxW, allowTruncate) => {
      const availTextW = Math.floor(availBoxW - padX * 2);
      if (availBoxW < padX * 2 + 12 || availTextW <= 0) return null;
      const raw = String(label || '');
      if (measurePinText(raw, fs) <= availTextW) {
        return {
          fontSize: fs,
          displayLabel: raw,
          boxW: Math.min(availBoxW, Math.ceil(measurePinText(raw, fs) + padX * 2)),
          boxH: fs + padY * 2,
        };
      }
      if (!allowTruncate) return null;
      const chars = Array.from(raw);
      while (chars.length > 0) {
        chars.pop();
        const cand = `${chars.join('')}…`;
        if (measurePinText(cand, fs) <= availTextW) {
          return {
            fontSize: fs,
            displayLabel: cand,
            boxW: Math.min(availBoxW, Math.ceil(measurePinText(cand, fs) + padX * 2)),
            boxH: fs + padY * 2,
          };
        }
      }
      return null;
    };

    const fitsBounds = (bx, by, bw, bh) =>
      bx >= minX && bx + bw <= maxX && by >= minY && by + bh <= maxY;

    const trySidePlacements = (fs, allowTruncate) => {
      const rightX = x + headRadius + 10;
      const availRightW = maxX - rightX;
      const leftEdge = x - headRadius - 10;
      const availLeftW = leftEdge - minX;
      const sides = availRightW >= availLeftW
        ? [
            { dir: 'right', availW: availRightW, xStart: rightX },
            { dir: 'left', availW: availLeftW, xEnd: leftEdge },
          ]
        : [
            { dir: 'left', availW: availLeftW, xEnd: leftEdge },
            { dir: 'right', availW: availRightW, xStart: rightX },
          ];
      for (const side of sides) {
        const fit = fitTextAtFont(fs, side.availW, allowTruncate);
        if (!fit || fit.boxH > maxY - minY) continue;
        const boxX = side.dir === 'right' ? side.xStart : side.xEnd - fit.boxW;
        const boxY = Math.max(minY, Math.min(headCenterY - fit.boxH / 2, maxY - fit.boxH));
        if (fitsBounds(boxX, boxY, fit.boxW, fit.boxH)) {
          return { ...fit, boxX, boxY };
        }
      }
      return null;
    };

    const preferBelow = Boolean(opts && opts.labelBelow);
    let chosen = null;

    for (let fs = initialFontSize; fs >= 12; fs--) {
      const allowTruncate = fs === 12;
      const fullFit = fitTextAtFont(fs, maxBoxW, allowTruncate);
      if (fullFit) {
        const maxBoxX = Math.max(minX, maxX - fullFit.boxW);
        const cxBoxX = Math.max(minX, Math.min(x - fullFit.boxW / 2, maxBoxX));
        const aboveY = headCenterY - headRadius - fullFit.boxH - 8;
        const belowY = y + 10;
        const verticalOrder = preferBelow ? [belowY, aboveY] : [aboveY, belowY];
        for (const candY of verticalOrder) {
          if (fitsBounds(cxBoxX, candY, fullFit.boxW, fullFit.boxH)) {
            chosen = { ...fullFit, boxX: cxBoxX, boxY: candY };
            break;
          }
        }
        if (chosen) break;
      }

      const sideChosen = trySidePlacements(fs, allowTruncate);
      if (sideChosen) {
        chosen = sideChosen;
        break;
      }
    }

    if (!chosen) {
      throw new Error('圖幅高度不足，無法在地圖範圍內放置紅釘標籤');
    }

    return {
      scale,
      tipHeight,
      headRadius,
      headCenterY,
      fontSize: chosen.fontSize,
      displayLabel: chosen.displayLabel,
      boxW: chosen.boxW,
      boxH: chosen.boxH,
      boxX: chosen.boxX,
      boxY: chosen.boxY,
    };
  }

  /**
   * 計算紅點釘標與標籤的佔位矩形（供主圖標籤避讓）。
   */
  function getPinReservedRects(ctx, x, y, label, opts) {
    const scale = opts && opts.small ? 0.68 : 1;
    const tipHeight = 28 * scale;
    const headRadius = 15 * scale;
    const headCenterY = y - tipHeight;
    const rects = [
      {
        x: x - headRadius - 4,
        y: headCenterY - headRadius - 4,
        width: (headRadius + 4) * 2,
        height: tipHeight + headRadius + 8,
      },
    ];
    if (label) {
      const info = computePinLabelLayout(ctx, x, y, label, opts);
      rects.push({ x: info.boxX, y: info.boxY, width: info.boxW, height: info.boxH });
    }
    return rects;
  }

  function getSouthDistanceReservedRects(ctx, cx, cy, radiusPx) {
    const label = '2,000 公尺';
    ctx.save();
    ctx.font = `bold 28px ${FONT_STACK}`;
    const textW = ctx.measureText(label).width;
    ctx.restore();
    const boxW = textW + 28;
    const boxH = 28 + 16;
    const midY = cy + radiusPx * 0.5;
    return [
      { x: cx - 12, y: cy, width: 24, height: radiusPx },
      { x: cx - boxW / 2, y: midY - boxH / 2, width: boxW, height: boxH },
    ];
  }

  function getNorthArrowRect(layout) {
    const cfg = layout || getLayoutPreset();
    return {
      x: cfg.canvasWidth - 108 - 68,
      y: cfg.headerHeight + 110 - 68,
      width: 136,
      height: 136,
    };
  }

  function getAttributionRect(ctx, layout, attributionText) {
    const cfg = layout || getLayoutPreset();
    const text = attributionText || ATTRIBUTION_TEXT;
    ctx.save();
    ctx.font = `500 20px ${FONT_STACK}`;
    const textW = ctx.measureText(text).width;
    ctx.restore();
    const boxW = textW + 32;
    const boxH = 36;
    return {
      x: cfg.canvasWidth - 24 - boxW,
      y: cfg.canvasHeight - 24 - boxH,
      width: boxW,
      height: boxH,
    };
  }

  /**
   * 繪製紅點＋紅色尖端釘標與白底文字標籤。
   */
  function drawPin(ctx, x, y, label, opts) {
    const scale = opts && opts.small ? 0.68 : 1;
    const tipHeight = 28 * scale;
    const headRadius = 15 * scale;
    const headCenterY = y - tipHeight;

    // 紅色尖端與圓頭
    ctx.save();
    ctx.fillStyle = '#D32F2F';
    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = 3 * scale;

    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x - headRadius * 0.72, headCenterY + headRadius * 0.45);
    ctx.arc(x, headCenterY, headRadius, Math.PI * 0.85, Math.PI * 2.15, false);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // 釘頭中央白點
    ctx.beginPath();
    ctx.arc(x, headCenterY, headRadius * 0.36, 0, Math.PI * 2);
    ctx.fillStyle = '#FFFFFF';
    ctx.fill();
    ctx.restore();

    // 標籤文字（白底紅字或白底黑字，自適應字級與畫布左右夾限）
    if (label) {
      const info = computePinLabelLayout(ctx, x, y, label, opts);
      const textColor = (opts && opts.textColor) || '#D32F2F';
      const borderColor = (opts && opts.borderColor) || '#D32F2F';
      ctx.save();
      ctx.font = `bold ${info.fontSize}px ${FONT_STACK}`;

      ctx.fillStyle = 'rgba(255, 255, 255, 0.96)';
      ctx.strokeStyle = borderColor;
      ctx.lineWidth = 2.5;
      drawRoundedRect(ctx, info.boxX, info.boxY, info.boxW, info.boxH, 8);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = textColor;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(info.displayLabel, info.boxX + info.boxW / 2, info.boxY + info.boxH / 2 + 1);
      ctx.restore();
    }
  }

  function fitHeaderTitleFont(ctx, titleText, baseFontSize, versionFontSize, canvasWidth, scale) {
    ctx.save();
    ctx.font = `500 ${versionFontSize}px ${FONT_STACK}`;
    const versionW = ctx.measureText(VERSION_LABEL).width;
    const versionRight = canvasWidth - Math.round(36 * scale);
    const versionLeft = versionRight - versionW;
    const symHalf = Math.min(canvasWidth / 2 - 12, versionLeft - Math.round(16 * scale) - canvasWidth / 2);
    const maxTitleWidth = Math.floor(symHalf * 2);
    if (maxTitleWidth < 40) {
      ctx.restore();
      throw new Error('圖幅寬度不足，無法同時容納標題與版號');
    }

    let fontSize = baseFontSize;
    let text = String(titleText || '');
    ctx.font = `bold ${fontSize}px ${FONT_STACK}`;
    const titleW = ctx.measureText(text).width;
    if (titleW > maxTitleWidth && titleW > 0) {
      fontSize = Math.max(12, Math.floor(baseFontSize * (maxTitleWidth / titleW)));
      ctx.font = `bold ${fontSize}px ${FONT_STACK}`;
      while (fontSize > 12 && ctx.measureText(text).width > maxTitleWidth) {
        fontSize -= 1;
        ctx.font = `bold ${fontSize}px ${FONT_STACK}`;
      }
      if (ctx.measureText(text).width > maxTitleWidth) {
        const chars = Array.from(text);
        let truncated = '…';
        while (chars.length > 0) {
          chars.pop();
          const cand = `${chars.join('')}…`;
          if (ctx.measureText(cand).width <= maxTitleWidth) {
            truncated = cand;
            break;
          }
        }
        text = truncated;
      }
      if (ctx.measureText(text).width > maxTitleWidth) {
        ctx.restore();
        throw new Error('圖幅寬度不足，無法同時容納標題與版號');
      }
    }
    ctx.restore();
    return { fontSize, text };
  }

  /**
   * 繪製頂部圖名帶（白底，依 preset headerHeight 等比調整字級與位置）。
   */
  function drawHeaderBand(ctx, industry, layout, caseName) {
    const cfg = layout || getLayoutPreset();
    const canvasWidth = cfg.canvasWidth;
    const headerHeight = cfg.headerHeight;
    const scale = headerHeight / HEADER_HEIGHT;
    const trimmedIndustry = typeof industry === 'string' ? industry.trim() : '';
    const industryPrefix = trimmedIndustry ? `【${trimmedIndustry}】` : '';
    const trimmedCaseName = typeof caseName === 'string' ? caseName.trim() : '';
    const titleText = trimmedCaseName
      ? `${industryPrefix}${trimmedCaseName} — 廠(場)區周圍二公里範圍內之相關位置圖`
      : `${industryPrefix}廠(場)區周圍二公里範圍內之相關位置圖`;

    ctx.save();
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvasWidth, headerHeight);

    // 主標題（預設 52 px；160 px 圖名帶時 42 px，超長案件名稱自動縮字避讓版號，最小 12 px 並適度省略）
    const baseTitleFontSize = Math.round(52 * scale);
    const versionFontSize = Math.round(24 * scale);
    const { fontSize: titleFontSize, text: displayTitle } = fitHeaderTitleFont(
      ctx,
      titleText,
      baseTitleFontSize,
      versionFontSize,
      canvasWidth,
      scale
    );
    const titleY = titleFontSize < baseTitleFontSize ? Math.round(80 * scale) : Math.round(78 * scale);

    ctx.fillStyle = '#0F172A';
    ctx.font = `bold ${titleFontSize}px ${FONT_STACK}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(displayTitle, canvasWidth / 2, titleY);

    // 副標（預設 34 px；160 px 圖名帶時 27 px）
    ctx.fillStyle = '#334155';
    ctx.font = `500 ${Math.round(34 * scale)}px ${FONT_STACK}`;
    ctx.fillText('說明：2 公里範圍', canvasWidth / 2, Math.round(146 * scale));

    // 右上角版號＋日期（預設 24 px；160 px 圖名帶時 19 px）
    ctx.fillStyle = '#475569';
    ctx.font = `500 ${versionFontSize}px ${FONT_STACK}`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'top';
    ctx.fillText(VERSION_LABEL, canvasWidth - Math.round(36 * scale), Math.round(26 * scale));

    // 分隔線
    ctx.strokeStyle = '#334155';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(0, headerHeight - 1.5);
    ctx.lineTo(canvasWidth, headerHeight - 1.5);
    ctx.stroke();
    ctx.restore();
  }

  function getScaleBarRect(scaleBarPx, layout) {
    const cfg = layout || getLayoutPreset();
    const padX = 24;
    const cardW = scaleBarPx + padX * 2 + 44; // 預留右側「公尺」文字空間
    const cardH = 88;
    const cardX = 48;
    const cardY = cfg.canvasHeight - 48 - cardH;
    return { x: cardX, y: cardY, width: cardW, height: cardH };
  }

  /**
   * 繪製左下角黑白相間比例尺（長度與圖面實際公尺一致）。
   */
  function drawScaleBar(ctx, scaleBarPx, layout, scaleMeters) {
    const cfg = layout || getLayoutPreset();
    const meters = typeof scaleMeters === 'number' && scaleMeters > 0 ? scaleMeters : SCALE_BAR_METERS;
    const segments = 5;
    const segW = scaleBarPx / segments;
    const barH = 18;
    const padX = 24;
    const padY = 18;
    const rect = getScaleBarRect(scaleBarPx, cfg);
    const cardX = rect.x;
    const cardY = rect.y;
    const cardW = rect.width;
    const cardH = rect.height;
    const barX = cardX + padX;
    const barY = cardY + padY + 6;

    ctx.save();
    ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
    ctx.strokeStyle = '#94A3B8';
    ctx.lineWidth = 2;
    drawRoundedRect(ctx, cardX, cardY, cardW, cardH, 10);
    ctx.fill();
    ctx.stroke();

    for (let i = 0; i < segments; i++) {
      ctx.fillStyle = i % 2 === 0 ? '#111111' : '#FFFFFF';
      ctx.fillRect(barX + i * segW, barY, segW, barH);
    }
    ctx.strokeStyle = '#111111';
    ctx.lineWidth = 2.5;
    ctx.strokeRect(barX, barY, scaleBarPx, barH);

    ctx.fillStyle = '#111111';
    ctx.font = `bold 24px ${FONT_STACK}`;
    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';
    ctx.fillText('0', barX - 4, barY + barH + 8);
    ctx.textAlign = 'center';
    ctx.fillText(String(meters / 2), barX + scaleBarPx / 2, barY + barH + 8);
    ctx.fillText(`${meters} 公尺`, barX + scaleBarPx, barY + barH + 8);
    ctx.restore();
    return rect;
  }

  /**
   * 繪製指北針（地圖區右上角，箭頭朝上 + N）。
   */
  function drawNorthArrow(ctx, layout) {
    const cfg = layout || getLayoutPreset();
    const cx = cfg.canvasWidth - 108;
    const cy = cfg.headerHeight + 110;
    const r = 68;

    ctx.save();
    ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
    ctx.strokeStyle = '#334155';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // 箭頭（朝上）
    const tipY = cy - 46;
    const baseY = cy + 16;
    const notchY = cy + 2;
    const halfW = 22;

    // 左半深色
    ctx.beginPath();
    ctx.moveTo(cx, tipY);
    ctx.lineTo(cx - halfW, baseY);
    ctx.lineTo(cx, notchY);
    ctx.closePath();
    ctx.fillStyle = '#111111';
    ctx.fill();

    // 右半淺色
    ctx.beginPath();
    ctx.moveTo(cx, tipY);
    ctx.lineTo(cx + halfW, baseY);
    ctx.lineTo(cx, notchY);
    ctx.closePath();
    ctx.fillStyle = '#E2E8F0';
    ctx.fill();
    ctx.strokeStyle = '#111111';
    ctx.lineWidth = 2;
    ctx.stroke();

    // N 字樣
    ctx.fillStyle = '#111111';
    ctx.font = `bold 30px ${FONT_STACK}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText('N', cx, baseY + 6);
    ctx.restore();
  }

  /**
   * 繪製右下角圖資出處小字（20 px）。
   */
  function drawAttribution(ctx, layout, attributionText) {
    const cfg = layout || getLayoutPreset();
    const text = attributionText || ATTRIBUTION_TEXT;
    ctx.save();
    ctx.font = `500 20px ${FONT_STACK}`;
    const textW = ctx.measureText(text).width;
    const padX = 16;
    const padY = 8;
    const boxW = textW + padX * 2;
    const boxH = 20 + padY * 2;
    const boxX = cfg.canvasWidth - 24 - boxW;
    const boxY = cfg.canvasHeight - 24 - boxH;

    ctx.fillStyle = 'rgba(255, 255, 255, 0.9)';
    drawRoundedRect(ctx, boxX, boxY, boxW, boxH, 6);
    ctx.fill();

    ctx.fillStyle = '#1E293B';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, boxX + boxW - padX, boxY + boxH / 2 + 1);
    ctx.restore();
    return { x: boxX, y: boxY, width: boxW, height: boxH };
  }

  /**
   * 繪製往正南方向至 2 公里圓周的距離標註線與「2,000 公尺」文字。
   */
  function drawSouthDistanceLine(ctx, cx, cy, radiusPx) {
    const endY = cy + radiusPx;
    ctx.save();
    ctx.strokeStyle = '#111111';
    ctx.lineWidth = 4;
    ctx.setLineDash([18, 12]);
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx, endY);
    ctx.stroke();
    ctx.setLineDash([]);

    // 圓周端點箭頭
    ctx.fillStyle = '#111111';
    ctx.beginPath();
    ctx.moveTo(cx, endY);
    ctx.lineTo(cx - 10, endY - 18);
    ctx.lineTo(cx + 10, endY - 18);
    ctx.closePath();
    ctx.fill();

    // 中段「2,000 公尺」白底黑字標籤
    const midY = cy + radiusPx * 0.5;
    const label = '2,000 公尺';
    ctx.font = `bold 28px ${FONT_STACK}`;
    const textW = ctx.measureText(label).width;
    const padX = 14;
    const padY = 8;
    const boxW = textW + padX * 2;
    const boxH = 28 + padY * 2;

    ctx.fillStyle = 'rgba(255, 255, 255, 0.95)';
    ctx.strokeStyle = '#111111';
    ctx.lineWidth = 2;
    drawRoundedRect(ctx, cx - boxW / 2, midY - boxH / 2, boxW, boxH, 8);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#111111';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, cx, midY + 1);
    ctx.restore();
  }

  async function resolveParcelsWithPolygons(parcels, signal) {
    const resolved = [];
    for (const p of parcels || []) {
      if (hasValidParcelPolygons(p)) {
        resolved.push(p);
      } else if (p && typeof p.image === 'string' && p.image.trim() && isValidParcelBbox(p)) {
        const extracted = await extractParcelPolygonsFromImageBase64(p.image, p, signal);
        resolved.push({ ...p, polygons: extracted.polygons });
      } else {
        resolved.push(p);
      }
    }
    return resolved;
  }

  function rectIntersectsCircleStroke(rect, cx, cy, radiusPx, margin) {
    const pad = typeof margin === 'number' ? margin : 10;
    const nearX = Math.max(rect.x, Math.min(cx, rect.x + rect.width));
    const nearY = Math.max(rect.y, Math.min(cy, rect.y + rect.height));
    const minDist = Math.hypot(nearX - cx, nearY - cy);

    const farX = Math.max(Math.abs(rect.x - cx), Math.abs(rect.x + rect.width - cx));
    const farY = Math.max(Math.abs(rect.y - cy), Math.abs(rect.y + rect.height - cy));
    const maxDist = Math.hypot(farX, farY);

    return minDist <= radiusPx + pad && maxDist >= Math.max(0, radiusPx - pad);
  }

  function drawParcelPolygons(ctx, parcels, zoom, centerWorld, mapCenterX, mapCenterY, style) {
    let totalVertices = 0;
    let drawnParcelCount = 0;
    const parcelStats = [];

    for (const p of parcels) {
      if (!hasValidParcelPolygons(p)) continue;
      let parcelVertices = 0;
      ctx.save();
      ctx.beginPath();
      for (const ring of p.polygons) {
        if (!Array.isArray(ring) || ring.length < 3) continue;
        for (let i = 0; i < ring.length; i++) {
          const pt = ring[i];
          const wpt = lonLatToWorldPx(pt.lon, pt.lat, zoom);
          const x = mapCenterX + (wpt.x - centerWorld.x);
          const y = mapCenterY + (wpt.y - centerWorld.y);
          if (i === 0) {
            ctx.moveTo(x, y);
          } else {
            ctx.lineTo(x, y);
          }
          parcelVertices += 1;
        }
        ctx.closePath();
      }
      ctx.fillStyle = style.fillColor;
      ctx.fill('evenodd');
      ctx.strokeStyle = style.strokeStyle;
      ctx.lineWidth = style.lineWidth;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.setLineDash([]);
      ctx.stroke();
      ctx.restore();

      totalVertices += parcelVertices;
      drawnParcelCount += 1;
      parcelStats.push({
        label: p.shortLabel || (p.mainInt != null ? String(p.mainInt) : ''),
        vertexCount: parcelVertices,
        areaM2: computePolygonsAreaM2(p.polygons),
      });
    }

    return { totalVertices, drawnParcelCount, parcelStats };
  }

  const OVERVIEW_SINGLE_LABEL_FONTS = [24, 22, 20, 18, 16, 14];

  function extractParcelShortLabels(parcels) {
    const labels = [];
    for (const p of parcels || []) {
      if (!p) continue;
      const lbl = p.shortLabel || (p.mainInt != null ? String(p.mainInt) : '');
      if (lbl) labels.push(String(lbl));
    }
    return labels;
  }

  /**
   * 格式化 2 公里主圖多筆（或單筆）地號為單行文字，並在超過可用寬度時依序縮字或截斷，保證含 padX 框寬 <= maxWidth。
   */
  function formatOverviewSingleLineLabel(parcels, opts) {
    const cfg = opts || {};
    const labels = extractParcelShortLabels(parcels);
    const totalCount = labels.length;
    const minFont = OVERVIEW_SINGLE_LABEL_FONTS[OVERVIEW_SINGLE_LABEL_FONTS.length - 1];
    const padX = typeof cfg.padX === 'number' ? cfg.padX : 10;

    if (totalCount === 0) {
      return { text: '', fontSize: 24, truncated: false, totalCount: 0, shownCount: 0, insufficientSpace: false };
    }

    const hasExplicitMaxWidth =
      Object.prototype.hasOwnProperty.call(cfg, 'maxWidth') &&
      cfg.maxWidth !== undefined &&
      cfg.maxWidth !== null;
    if (
      hasExplicitMaxWidth &&
      (typeof cfg.maxWidth !== 'number' || !Number.isFinite(cfg.maxWidth) || cfg.maxWidth <= padX * 2 + 12)
    ) {
      return {
        text: '',
        fontSize: minFont,
        truncated: true,
        totalCount,
        shownCount: 0,
        insufficientSpace: true,
      };
    }

    const fullText = labels.join('、');
    const ctx = cfg.ctx || null;
    if (!ctx || typeof ctx.measureText !== 'function') {
      return { text: fullText, fontSize: 24, truncated: false, totalCount, shownCount: totalCount, insufficientSpace: false };
    }

    const layout = cfg.layout || getLayoutPreset();
    const maxWidth = hasExplicitMaxWidth ? cfg.maxWidth : layout.mapWidth * 0.42;

    const measureAt = (text, fontSize) => {
      if (typeof ctx.save === 'function') ctx.save();
      ctx.font = `bold ${fontSize}px ${FONT_STACK}`;
      const w = ctx.measureText(text).width;
      if (typeof ctx.restore === 'function') ctx.restore();
      return w;
    };
    const fitsBox = (text, fontSize) => Math.ceil(measureAt(text, fontSize) + padX * 2) <= maxWidth;
    const truncateCharsToFit = (rawText, fontSize) => {
      const chars = Array.from(String(rawText || ''));
      while (chars.length > 0) {
        chars.pop();
        const cand = `${chars.join('')}…`;
        if (fitsBox(cand, fontSize)) return cand;
      }
      return fitsBox('…', fontSize) ? '…' : '';
    };

    for (const fs of OVERVIEW_SINGLE_LABEL_FONTS) {
      if (fitsBox(fullText, fs)) {
        return { text: fullText, fontSize: fs, truncated: false, totalCount, shownCount: totalCount, insufficientSpace: false };
      }
    }

    if (totalCount === 1) {
      const truncText = truncateCharsToFit(labels[0], minFont);
      if (!truncText) {
        return { text: '', fontSize: minFont, truncated: true, totalCount: 1, shownCount: 0, insufficientSpace: true };
      }
      return {
        text: truncText,
        fontSize: minFont,
        truncated: true,
        totalCount: 1,
        shownCount: 1,
        insufficientSpace: false,
      };
    }

    const truncFonts = OVERVIEW_SINGLE_LABEL_FONTS.filter((fs) => fs <= 18);
    for (const fs of truncFonts) {
      for (let k = totalCount - 1; k >= 1; k--) {
        const candText = `${labels.slice(0, k).join('、')}…等共 ${totalCount} 筆`;
        if (fitsBox(candText, fs)) {
          return { text: candText, fontSize: fs, truncated: true, totalCount, shownCount: k, insufficientSpace: false };
        }
      }
    }

    const compactCand = `${labels[0]}…(${totalCount}筆)`;
    if (fitsBox(compactCand, minFont)) {
      return { text: compactCand, fontSize: minFont, truncated: true, totalCount, shownCount: 1, insufficientSpace: false };
    }

    const countOnlyCand = `共 ${totalCount} 筆`;
    if (fitsBox(countOnlyCand, minFont)) {
      return { text: countOnlyCand, fontSize: minFont, truncated: true, totalCount, shownCount: 0, insufficientSpace: false };
    }

    const fallbackTrunc = truncateCharsToFit(countOnlyCand, minFont);
    if (!fallbackTrunc) {
      return {
        text: '',
        fontSize: minFont,
        truncated: true,
        totalCount,
        shownCount: 0,
        insufficientSpace: true,
      };
    }

    return {
      text: fallbackTrunc,
      fontSize: minFont,
      truncated: true,
      totalCount,
      shownCount: 0,
      insufficientSpace: false,
    };
  }

  /**
   * 2 公里主圖專用單行地號放置函式：嚴格檢查畫布安全邊界、2 公里紅圓邊線與全部保留區，
   * 必要時依字級與筆數降級重搜；若全圖幅皆無法無碰撞放置，拒絕出圖並拋出明確錯誤。
   */
  function placeAndDrawOverviewSingleLabel(
    ctx,
    parcels,
    anchorLon,
    anchorLat,
    zoom,
    centerWorld,
    mapCenterX,
    mapCenterY,
    layout,
    reservedRects,
    opts
  ) {
    const cfg = opts || {};
    const padX = cfg.padX != null ? cfg.padX : 10;
    const padY = cfg.padY != null ? cfg.padY : 5;
    const circleConstraint = cfg.circleConstraint || null;
    const labels = extractParcelShortLabels(parcels);
    if (labels.length === 0) {
      return null;
    }

    const activeReserved = (reservedRects || []).filter(Boolean);
    const minX = 12;
    const maxX = layout.mapWidth - 12;
    const minY = layout.headerHeight + 12;
    const maxY = layout.canvasHeight - 12;

    const isInsideLabelBounds = (rect) =>
      rect.x >= minX &&
      rect.x + rect.width <= maxX &&
      rect.y >= minY &&
      rect.y + rect.height <= maxY;

    const isValidPlacement = (cand) => {
      if (!isInsideLabelBounds(cand)) return false;
      if (
        circleConstraint &&
        rectIntersectsCircleStroke(
          cand,
          circleConstraint.cx,
          circleConstraint.cy,
          circleConstraint.radiusPx,
          circleConstraint.margin
        )
      ) {
        return false;
      }
      if (activeReserved.some((r) => rectsOverlap(cand, r, 6))) {
        return false;
      }
      return true;
    };

    const pw = lonLatToWorldPx(anchorLon, anchorLat, zoom);
    const px = mapCenterX + (pw.x - centerWorld.x);
    const py = mapCenterY + (pw.y - centerWorld.y);

    const buildCandidates = (boxW, boxH) => {
      const candidates = [
        { x: px + 24, y: py - boxH / 2 },
        { x: px - boxW - 24, y: py - boxH / 2 },
        { x: px + 24, y: py - boxH - 16 },
        { x: px - boxW - 24, y: py - boxH - 16 },
        { x: px + 24, y: py + 16 },
        { x: px - boxW - 24, y: py + 16 },
        { x: px - boxW / 2, y: py - boxH - 120 },
        { x: px - boxW / 2, y: py + 16 },
        { x: px - boxW / 2, y: py - boxH - 16 },
      ];
      for (let step = 1; step <= 8; step++) {
        const dy = step * (boxH + 10);
        const dx = step * (boxW + 14);
        candidates.push({ x: px + dx, y: py - boxH / 2 });
        candidates.push({ x: px - boxW - dx, y: py - boxH / 2 });
        candidates.push({ x: px - boxW / 2, y: py - boxH / 2 - dy });
        candidates.push({ x: px - boxW / 2, y: py - boxH / 2 + dy });
        candidates.push({ x: px + 24, y: py - boxH / 2 - dy });
        candidates.push({ x: px - boxW - 24, y: py - boxH / 2 - dy });
      }

      if (circleConstraint) {
        const { cx, cy, radiusPx } = circleConstraint;
        const margin = typeof circleConstraint.margin === 'number' ? circleConstraint.margin : 12;
        // 紅圓內四象限空曠處候選點
        for (const frac of [0.42, 0.56, 0.7]) {
          const rIn = radiusPx * frac;
          candidates.push(
            { x: cx - rIn - boxW / 2, y: cy - boxH / 2 },
            { x: cx + rIn - boxW / 2, y: cy - boxH / 2 },
            { x: cx - rIn * 0.7 - boxW / 2, y: cy - rIn * 0.7 - boxH / 2 },
            { x: cx + rIn * 0.7 - boxW / 2, y: cy - rIn * 0.7 - boxH / 2 },
            { x: cx - rIn * 0.7 - boxW / 2, y: cy + rIn * 0.55 - boxH / 2 },
            { x: cx + rIn * 0.7 - boxW / 2, y: cy + rIn * 0.55 - boxH / 2 }
          );
        }
        // 紅圓外四角與八方位環狀候選點
        const rOut = radiusPx + margin + 10;
        candidates.push(
          { x: cx + rOut, y: cy - boxH / 2 },
          { x: cx + rOut, y: minY + 8 },
          { x: cx + rOut, y: maxY - boxH - 8 },
          { x: cx - rOut - boxW, y: cy - boxH / 2 },
          { x: cx - rOut - boxW, y: minY + 8 },
          { x: cx - rOut - boxW, y: maxY - boxH - 8 },
          { x: minX + 4, y: minY + 4 },
          { x: maxX - boxW - 4, y: minY + 4 },
          { x: minX + 4, y: maxY - boxH - 4 },
          { x: maxX - boxW - 4, y: maxY - boxH - 4 }
        );
      }

      return candidates;
    };

    const findValidInArea = (boxW, boxH, fineMode) => {
      for (const c of buildCandidates(boxW, boxH)) {
        const cand = { x: c.x, y: c.y, width: boxW, height: boxH };
        if (isValidPlacement(cand)) return cand;
      }
      const maxCandX = maxX - boxW;
      const maxCandY = maxY - boxH;
      if (maxCandX < minX || maxCandY < minY) return null;

      // 重要基準線座標與保留區四側貼邊線交點搜尋
      const xLinesSet = new Set([
        minX,
        maxCandX,
        (minX + maxCandX) / 2,
        px - boxW / 2,
        px + 12,
        px - boxW - 12,
      ]);
      const yLinesSet = new Set([
        minY,
        maxCandY,
        (minY + maxCandY) / 2,
        py - boxH / 2,
        py + 12,
        py - boxH - 12,
      ]);
      for (const r of activeReserved) {
        xLinesSet.add(r.x - boxW - 6);
        xLinesSet.add(r.x + r.width + 6);
        xLinesSet.add(Math.ceil(r.x + r.width + 6));
        xLinesSet.add(Math.floor(r.x - boxW - 6));
        yLinesSet.add(r.y - boxH - 6);
        yLinesSet.add(r.y + r.height + 6);
        yLinesSet.add(Math.ceil(r.y + r.height + 6));
        yLinesSet.add(Math.floor(r.y - boxH - 6));
      }
      const xLines = Array.from(xLinesSet).filter((vx) => vx >= minX && vx <= maxCandX);
      const yLines = Array.from(yLinesSet).filter((vy) => vy >= minY && vy <= maxCandY);
      const boundaryGrid = [];
      for (const gy of yLines) {
        for (const gx of xLines) {
          boundaryGrid.push({
            x: gx,
            y: gy,
            dist: Math.hypot(gx + boxW / 2 - px, gy + boxH / 2 - py),
          });
        }
      }
      boundaryGrid.sort((a, b) => a.dist - b.dist);
      for (const g of boundaryGrid) {
        const cand = { x: g.x, y: g.y, width: boxW, height: boxH };
        if (isValidPlacement(cand)) return cand;
      }

      // 廣域格點後備搜尋（按距基地中心由近到遠排序），確保只要畫布內有合規空間必能找到
      const stepX = Math.max(16, Math.min(48, Math.floor((maxX - minX) / 14) || 16));
      const stepY = Math.max(12, Math.min(36, Math.floor((maxY - minY) / 14) || 12));
      const grid = [];
      for (let gy = minY; gy <= maxCandY; gy += stepY) {
        for (let gx = minX; gx <= maxCandX; gx += stepX) {
          const dist = Math.hypot(gx + boxW / 2 - px, gy + boxH / 2 - py);
          grid.push({ x: gx, y: gy, dist });
        }
      }
      grid.sort((a, b) => a.dist - b.dist);
      for (const g of grid) {
        const cand = { x: g.x, y: g.y, width: boxW, height: boxH };
        if (isValidPlacement(cand)) return cand;
      }

      // 細掃描（小步距補查狹小空隙，最緊湊階段啟用 2px / 1px 整數像素掃描）
      const availW = maxCandX - minX;
      const availH = maxCandY - minY;
      const fineStepX = fineMode ? 2 : Math.max(4, Math.min(8, Math.floor(availW / 40) || 4));
      const fineStepY = fineMode ? 2 : Math.max(4, Math.min(8, Math.floor(availH / 40) || 4));
      const fineGrid = [];
      for (let gy = Math.ceil(minY); gy <= Math.floor(maxCandY); gy += fineStepY) {
        for (let gx = Math.ceil(minX); gx <= Math.floor(maxCandX); gx += fineStepX) {
          fineGrid.push({
            x: gx,
            y: gy,
            dist: Math.hypot(gx + boxW / 2 - px, gy + boxH / 2 - py),
          });
        }
      }
      fineGrid.sort((a, b) => a.dist - b.dist);
      for (const g of fineGrid) {
        const cand = { x: g.x, y: g.y, width: boxW, height: boxH };
        if (isValidPlacement(cand)) return cand;
      }

      if (fineMode && availW * availH <= 250000) {
        let best = null;
        let bestDist = Infinity;
        for (let gy = Math.ceil(minY); gy <= Math.floor(maxCandY); gy += 1) {
          for (let gx = Math.ceil(minX); gx <= Math.floor(maxCandX); gx += 1) {
            const dist = Math.hypot(gx + boxW / 2 - px, gy + boxH / 2 - py);
            if (dist < bestDist && isValidPlacement({ x: gx, y: gy, width: boxW, height: boxH })) {
              bestDist = dist;
              best = { x: gx, y: gy, width: boxW, height: boxH };
            }
          }
        }
        if (best) return best;
      }
      return null;
    };

    const overviewLabelInfo = formatOverviewSingleLineLabel(parcels, { ctx, layout, padX });
    const stages = [];
    const seenStages = new Set();
    const pushStage = (text, fonts) => {
      if (!text) return;
      for (const fs of fonts) {
        const key = `${fs}|${text}`;
        if (!seenStages.has(key)) {
          seenStages.add(key);
          stages.push({ text, fontSize: fs });
        }
      }
    };

    const primaryFonts = OVERVIEW_SINGLE_LABEL_FONTS.filter((fs) => fs <= overviewLabelInfo.fontSize);
    if (!primaryFonts.includes(overviewLabelInfo.fontSize)) {
      primaryFonts.unshift(overviewLabelInfo.fontSize);
    }
    pushStage(overviewLabelInfo.text, primaryFonts);

    const totalCount = labels.length;
    if (totalCount > 1) {
      const startK = overviewLabelInfo.truncated
        ? Math.max(0, overviewLabelInfo.shownCount - 1)
        : totalCount - 1;
      for (let k = startK; k >= 1; k--) {
        pushStage(`${labels.slice(0, k).join('、')}…等共 ${totalCount} 筆`, [18, 16, 14]);
      }
      pushStage(`${labels[0]}…(${totalCount}筆)`, [16, 14]);
      pushStage(`共 ${totalCount} 筆`, [16, 14]);
    } else {
      const chars = Array.from(labels[0]);
      while (chars.length > 1) {
        chars.pop();
        pushStage(`${chars.join('')}…`, [14]);
      }
    }

    let chosen = null;
    let chosenText = '';
    let chosenFontSize = overviewLabelInfo.fontSize;
    for (const stage of stages) {
      ctx.save();
      ctx.font = `bold ${stage.fontSize}px ${FONT_STACK}`;
      const textW = ctx.measureText(stage.text).width;
      ctx.restore();
      const boxW = Math.ceil(textW + padX * 2);
      const boxH = stage.fontSize + padY * 2;
      const fineMode = stage.fontSize === 14 && (
        stage.text.startsWith('共 ') ||
        stage.text.includes('…(') ||
        labels.length === 1
      );
      const cand = findValidInArea(boxW, boxH, fineMode);
      if (cand) {
        chosen = cand;
        chosenText = stage.text;
        chosenFontSize = stage.fontSize;
        break;
      }
    }

    if (!chosen) {
      throw new Error('圖幅空間不足，無法在不重疊的情況下放置地號標籤');
    }

    const boxW = chosen.width;
    const boxH = chosen.height;
    ctx.save();
    ctx.font = `bold ${chosenFontSize}px ${FONT_STACK}`;

    const isOffset = Math.abs(chosen.x + boxW / 2 - px) > boxW * 0.6 || Math.abs(chosen.y + boxH / 2 - py) > boxH * 0.6;
    if (isOffset) {
      const targetX = Math.max(chosen.x, Math.min(px, chosen.x + boxW));
      const targetY = Math.max(chosen.y, Math.min(py, chosen.y + boxH));
      ctx.beginPath();
      ctx.moveTo(px, py);
      ctx.lineTo(targetX, targetY);
      ctx.strokeStyle = '#8B0000';
      ctx.lineWidth = 2;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(px, py, 5, 0, Math.PI * 2);
      ctx.fillStyle = '#8B0000';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#FFFFFF';
      ctx.stroke();
    }

    ctx.fillStyle = 'rgba(255, 255, 255, 0.96)';
    ctx.strokeStyle = '#8B0000';
    ctx.lineWidth = 2.5;
    drawRoundedRect(ctx, chosen.x, chosen.y, boxW, boxH, 8);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#8B0000';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(chosenText, chosen.x + boxW / 2, chosen.y + boxH / 2 + 1);
    ctx.restore();

    return { rect: chosen, text: chosenText, fontSize: chosenFontSize };
  }

  function placeAndDrawParcelLabels(ctx, parcels, zoom, centerWorld, mapCenterX, mapCenterY, layout, reservedRects, opts) {
    const cfg = opts || {};
    const fontSize = cfg.fontSize || 28;
    const padX = cfg.padX != null ? cfg.padX : 12;
    const padY = cfg.padY != null ? cfg.padY : 6;
    const circleConstraint = cfg.circleConstraint || null;
    const preferOutside = Boolean(cfg.preferOutside);
    const getLabel = cfg.getLabel || ((p) => (p.mainInt != null ? String(p.mainInt) : (p.shortLabel || '')));

    const placedRects = [...reservedRects];
    const labelRects = [];
    const minX = 12;
    const maxX = layout.mapWidth - 12;
    const minY = layout.headerHeight + 12;
    const maxY = layout.canvasHeight - 12;

    const isInsideLabelBounds = (rect) =>
      rect.x >= minX &&
      rect.x + rect.width <= maxX &&
      rect.y >= minY &&
      rect.y + rect.height <= maxY;

    const isValidPlacement = (cand, checkCollisions) => {
      if (!isInsideLabelBounds(cand)) return false;
      if (circleConstraint && rectIntersectsCircleStroke(cand, circleConstraint.cx, circleConstraint.cy, circleConstraint.radiusPx, circleConstraint.margin)) {
        return false;
      }
      if (checkCollisions && placedRects.some((r) => rectsOverlap(cand, r, 6))) {
        return false;
      }
      return true;
    };

    for (const p of parcels) {
      const label = getLabel(p);
      if (!label) continue;

      const pw = lonLatToWorldPx(p.cx, p.cy, zoom);
      const px = mapCenterX + (pw.x - centerWorld.x);
      const py = mapCenterY + (pw.y - centerWorld.y);

      ctx.save();
      ctx.font = `bold ${fontSize}px ${FONT_STACK}`;
      const textW = ctx.measureText(label).width;
      const boxW = Math.ceil(textW + padX * 2);
      const boxH = fontSize + padY * 2;

      const candidates = preferOutside
        ? [
            { x: px + 24, y: py - boxH / 2 },
            { x: px - boxW - 24, y: py - boxH / 2 },
            { x: px - boxW / 2, y: py + 16 },
            { x: px - boxW / 2, y: py - boxH - 16 },
            { x: px + 22, y: py + 14 },
            { x: px - boxW - 22, y: py + 14 },
            { x: px + 22, y: py - boxH - 14 },
            { x: px - boxW - 22, y: py - boxH - 14 },
          ]
        : [
            { x: px - boxW / 2, y: py - boxH / 2 },
            { x: px - boxW / 2, y: py - boxH - 14 },
            { x: px - boxW / 2, y: py + 14 },
            { x: px + 16, y: py - boxH / 2 },
            { x: px - boxW - 16, y: py - boxH / 2 },
          ];
      for (let step = 1; step <= 6; step++) {
        const dy = step * (boxH + 10);
        const dx = step * (boxW + 14);
        candidates.push({ x: px + dx, y: py - boxH / 2 });
        candidates.push({ x: px - boxW - dx, y: py - boxH / 2 });
        candidates.push({ x: px - boxW / 2, y: py - boxH / 2 - dy });
        candidates.push({ x: px - boxW / 2, y: py - boxH / 2 + dy });
      }

      let chosen = null;
      for (const c of candidates) {
        const cand = { x: c.x, y: c.y, width: boxW, height: boxH };
        if (isValidPlacement(cand, true)) {
          chosen = cand;
          break;
        }
      }
      if (!chosen) {
        for (const c of candidates) {
          const cand = { x: c.x, y: c.y, width: boxW, height: boxH };
          if (isValidPlacement(cand, false)) {
            chosen = cand;
            break;
          }
        }
      }
      if (!chosen) {
        chosen = { x: px - boxW / 2, y: py - boxH / 2, width: boxW, height: boxH };
      }
      placedRects.push(chosen);
      labelRects.push(chosen);

      if (Math.abs(chosen.x + boxW / 2 - px) > boxW * 0.6 || Math.abs(chosen.y + boxH / 2 - py) > boxH * 0.6) {
        ctx.beginPath();
        ctx.arc(px, py, 5, 0, Math.PI * 2);
        ctx.fillStyle = '#8B0000';
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = '#FFFFFF';
        ctx.stroke();
      }

      ctx.fillStyle = 'rgba(255, 255, 255, 0.96)';
      ctx.strokeStyle = '#8B0000';
      ctx.lineWidth = 2.5;
      drawRoundedRect(ctx, chosen.x, chosen.y, boxW, boxH, 8);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = '#8B0000';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, chosen.x + boxW / 2, chosen.y + boxH / 2 + 1);
      ctx.restore();
    }

    return labelRects;
  }

  /**
   * 鄰近回收場標示：先規劃清單框，再於其他標註完成後放置標號，確保互不遮蓋。
   */
  function prepareRecyclerOverlay(ctx, recyclerOpts, env) {
    const api = global.RecyclerMarks;
    if (!api) {
      throw new Error('鄰近回收場標示模組未載入，請重新整理頁面後再試');
    }
    const meta = recyclerOpts.meta;
    const result = api.buildRecyclerMarks(recyclerOpts.entries, env.center);
    const points = result.inside.map((e) => ({ ...env.toCanvas(e.lon, e.lat), no: e.no, name: e.name }));
    const siteRects = env.parcels.filter(isValidParcelBbox).map((p) => {
      const tl = env.toCanvas(p.lx, p.ry);
      const br = env.toCanvas(p.rx, p.ly);
      return { x: tl.x, y: tl.y, width: br.x - tl.x, height: br.y - tl.y };
    });
    const reserved = env.reservedRects.filter(Boolean).concat(siteRects);
    const { rect: listRect, box } = api.planListBox(ctx, result.inside, meta, points, env.layout, reserved);
    const overlay = {
      result,
      listRect,
      badges: [],
      labelBlockers: points
        .map((p) => ({ x: p.x - 12, y: p.y - 12, width: 24, height: 24 }))
        .concat(listRect ? [listRect] : []),
      draw(drawCtx, labelRects) {
        const blockers = reserved.concat(labelRects, listRect ? [listRect] : []);
        overlay.badges = api.placeBadges(api.groupPoints(points), env.layout, blockers);
        if (listRect) {
          api.drawListBox(drawCtx, listRect.x, listRect.y, box, result.inside);
        }
        api.drawMarks(drawCtx, overlay.badges);
      },
    };
    return overlay;
  }

  /**
   * 主要出圖函式：回傳 PNG/JPG Data URL 與計算細節。
   */
  async function renderMapPng(options) {
    const opts = options || {};
    const { parcels, industry, onProgress, signal, preset } = opts;
    if (signal && signal.aborted) {
      throw createAbortError('出圖已取消');
    }
    const useCadastralOverlay = opts.overlayCadastral !== false;

    const layout =
      typeof preset === 'string'
        ? getLayoutPreset(preset)
        : preset && typeof preset.canvasWidth === 'number'
          ? {
              ...LAYOUT_PRESETS[DEFAULT_PRESET_KEY],
              ...preset,
              mapWidth: preset.canvasWidth,
              mapHeight: preset.canvasHeight - preset.headerHeight,
            }
          : getLayoutPreset();

    const { canvasWidth, canvasHeight, headerHeight, mapWidth, mapHeight, targetDiameterRatio } = layout;

    const resolvedParcels = useCadastralOverlay
      ? await resolveParcelsWithPolygons(parcels, signal)
      : (parcels || []);

    const center = computeSiteCenter(resolvedParcels);
    const zoom = computeAutoZoom(center.lat, mapWidth, mapHeight, targetDiameterRatio);
    const mpp = metersPerPixel(center.lat, zoom);
    const radiusPx = RADIUS_METERS / mpp;
    const scaleBarPx = SCALE_BAR_METERS / mpp;

    const tileZ =
      typeof layout.tileZ === 'number'
        ? Math.min(MAX_WMTS_ZOOM, Math.max(1, layout.tileZ))
        : Math.min(MAX_WMTS_ZOOM, Math.max(1, Math.ceil(zoom)));
    const tileScale = Math.pow(2, zoom - tileZ);
    const tileDrawSize = TILE_SIZE * tileScale;

    const mapCenterX = mapWidth / 2;
    const mapCenterY = headerHeight + mapHeight / 2;
    const centerWorld = lonLatToWorldPx(center.lon, center.lat, zoom);

    // 計算覆蓋整個地圖區的圖磚範圍
    const worldLeft = centerWorld.x - mapWidth / 2;
    const worldRight = centerWorld.x + mapWidth / 2;
    const worldTop = centerWorld.y - mapHeight / 2;
    const worldBottom = centerWorld.y + mapHeight / 2;

    const minTx = Math.floor(worldLeft / tileDrawSize);
    const maxTx = Math.floor(worldRight / tileDrawSize);
    const minTy = Math.max(0, Math.floor(worldTop / tileDrawSize));
    const maxTy = Math.min(Math.pow(2, tileZ) - 1, Math.floor(worldBottom / tileDrawSize));

    const tileCoords = [];
    for (let ty = minTy; ty <= maxTy; ty++) {
      for (let tx = minTx; tx <= maxTx; tx++) {
        tileCoords.push({ tx, ty });
      }
    }

    const loadedTiles = await fetchAllTiles(tileCoords, tileZ, onProgress, signal, 'EMAP');
    if (signal && signal.aborted) {
      throw createAbortError('出圖已取消');
    }

    const canvas = document.createElement('canvas');
    canvas.width = canvasWidth;
    canvas.height = canvasHeight;
    const ctx = canvas.getContext('2d');

    // 先填滿淺灰底，再裁切於地圖區拼貼圖磚
    ctx.fillStyle = '#E2E8F0';
    ctx.fillRect(0, 0, canvasWidth, canvasHeight);

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, headerHeight, mapWidth, mapHeight);
    ctx.clip();

    const mosaicBounds = { minTx, maxTx, minTy, maxTy, worldLeft, worldTop, tileScale };
    drawTileMosaic(ctx, loadedTiles, mosaicBounds, layout, 1);

    let polyDrawStats = { totalVertices: 0, drawnParcelCount: 0, parcelStats: [] };
    if (useCadastralOverlay) {
      polyDrawStats = drawParcelPolygons(ctx, resolvedParcels, zoom, centerWorld, mapCenterX, mapCenterY, {
        fillColor: OVERVIEW_POLYGON_FILL,
        strokeStyle: OVERVIEW_POLYGON_STROKE,
        lineWidth: OVERVIEW_POLYGON_LINE_WIDTH,
      });
    }

    // 2 公里真圓（#D32F2F，線寬 6 px）
    ctx.save();
    ctx.strokeStyle = '#D32F2F';
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.arc(mapCenterX, mapCenterY, radiusPx, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    // 正南方向 2,000 公尺距離標註線
    drawSouthDistanceLine(ctx, mapCenterX, mapCenterY, radiusPx);

    const scaleBarRect = getScaleBarRect(scaleBarPx, layout);
    const northArrowRect = getNorthArrowRect(layout);
    const attrRect = getAttributionRect(ctx, layout, ATTRIBUTION_TEXT);
    const overviewDisclaimerText = useCadastralOverlay ? OVERVIEW_DISCLAIMER_TEXT : null;
    const disclaimerRect = useCadastralOverlay
      ? getDetailDisclaimerRect(ctx, layout, overviewDisclaimerText)
      : null;
    const legendRect = useCadastralOverlay
      ? getCadastralLegendRect(ctx, scaleBarRect)
      : null;

    const trimmedCaseName = typeof opts.caseName === 'string' ? opts.caseName.trim() : '';
    const siteLabelText = trimmedCaseName || '廠址';
    const anchorLon = resolvedParcels.length === 1 ? resolvedParcels[0].cx : center.lon;
    const anchorLat = resolvedParcels.length === 1 ? resolvedParcels[0].cy : center.lat;
    const anchorWorld = lonLatToWorldPx(anchorLon, anchorLat, zoom);
    const anchorX = mapCenterX + (anchorWorld.x - centerWorld.x);
    const anchorY = mapCenterY + (anchorWorld.y - centerWorld.y);

    // 鄰近回收場標示（未啟用時 recyclers 為 null，出圖流程與 v1.3 相同）
    const recyclers = opts.recyclers
      ? prepareRecyclerOverlay(ctx, opts.recyclers, {
          center,
          layout,
          toCanvas: (lon, lat) => {
            const w = lonLatToWorldPx(lon, lat, zoom);
            return { x: mapCenterX + (w.x - centerWorld.x), y: mapCenterY + (w.y - centerWorld.y) };
          },
          parcels: resolvedParcels,
          reservedRects: [
            scaleBarRect,
            legendRect,
            northArrowRect,
            attrRect,
            disclaimerRect,
            ...getSouthDistanceReservedRects(ctx, mapCenterX, mapCenterY, radiusPx),
            ...getPinReservedRects(ctx, anchorX, anchorY, siteLabelText, {
              small: false,
              fontSize: 32,
              canvasWidth,
              layout,
            }),
          ],
        })
      : null;

    let labelRects = [];
    let overviewParcelLabelText = '';
    if (useCadastralOverlay) {
      const reservedRects = [
        ...(recyclers ? recyclers.labelBlockers : []),
        scaleBarRect,
        legendRect,
        northArrowRect,
        attrRect,
        disclaimerRect,
        ...getSouthDistanceReservedRects(ctx, mapCenterX, mapCenterY, radiusPx),
      ];
      const pinOpts = { small: false, fontSize: 32, canvasWidth, layout };
      drawPin(ctx, anchorX, anchorY, siteLabelText, pinOpts);
      reservedRects.push(...getPinReservedRects(ctx, anchorX, anchorY, siteLabelText, pinOpts));

      const placed = placeAndDrawOverviewSingleLabel(
        ctx,
        resolvedParcels,
        anchorLon,
        anchorLat,
        zoom,
        centerWorld,
        mapCenterX,
        mapCenterY,
        layout,
        reservedRects,
        {
          padX: 10,
          padY: 5,
          circleConstraint: { cx: mapCenterX, cy: mapCenterY, radiusPx, margin: 12 },
        }
      );
      if (placed) {
        overviewParcelLabelText = placed.text;
        labelRects = [placed.rect];
      }
    } else {
      // 取消勾選「2 公里圖繪製地籍範圍及地號」時統一只畫 1 支標準大紅釘＋單一地點標籤
      drawPin(ctx, anchorX, anchorY, siteLabelText, { small: false, fontSize: 32, canvasWidth, layout });
    }

    // 比例尺、圖例、指北針、出處小字與（若啟用基地標示）基地範圍註記
    drawScaleBar(ctx, scaleBarPx, layout);
    if (useCadastralOverlay) {
      drawCadastralLegend(ctx, scaleBarRect);
    }
    drawNorthArrow(ctx, layout);
    drawAttribution(ctx, layout);
    if (useCadastralOverlay) {
      drawDetailDisclaimer(ctx, layout, overviewDisclaimerText);
    }
    if (recyclers) {
      recyclers.draw(ctx, labelRects);
    }

    ctx.restore(); // 解除地圖區裁切

    // 頂部圖名帶
    drawHeaderBand(ctx, industry, layout, trimmedCaseName);

    const outputCanvas = recyclers && !recyclers.listRect
      ? global.RecyclerMarks.appendListBelow(canvas, recyclers.result.inside, opts.recyclers.meta)
      : canvas;

    const mimeType = opts.format === 'jpg' ? 'image/jpeg' : 'image/png';
    const dataUrl =
      mimeType === 'image/jpeg'
        ? outputCanvas.toDataURL('image/jpeg', 0.92)
        : outputCanvas.toDataURL('image/png');
    return {
      dataUrl,
      metrics: {
        preset: layout.key,
        format: mimeType === 'image/jpeg' ? 'jpg' : 'png',
        canvasWidth,
        canvasHeight: outputCanvas.height,
        recyclers: recyclers ? { ...recyclers.result, listRect: recyclers.listRect, badges: recyclers.badges } : null,
        headerHeight,
        mapWidth,
        mapHeight,
        zoom,
        tileZ,
        tileScale,
        mpp,
        radiusPx,
        diameterPx: radiusPx * 2,
        diameterRatio: (radiusPx * 2) / Math.min(mapWidth, mapHeight),
        widthDiameterRatio: (radiusPx * 2) / canvasWidth,
        scaleBarPx,
        tileCount: loadedTiles.length,
        overlayCadastral: useCadastralOverlay,
        caseName: trimmedCaseName,
        siteLabelText,
        overviewParcelLabelText,
        polygonVertexCount: polyDrawStats.totalVertices,
        drawnParcelPolygonCount: polyDrawStats.drawnParcelCount,
        parcelStats: polyDrawStats.parcelStats,
        labelRects,
        disclaimerRect,
        legendRect,
        scaleBarRect,
        northArrowRect,
        attrRect,
        center,
      },
    };
  }

  // Marching squares 有向邊查詢表（確保 inside=1 恆在行走方向左側，並在外圍補一圈 0 保證貼邊輪廓閉合）
  // bit 3 (8): TL(ix,iy), bit 2 (4): TR(ix+1,iy), bit 1 (2): BR(ix+1,iy+1), bit 0 (1): BL(ix,iy+1)
  // 邊索引：0=Top, 1=Right, 2=Bottom, 3=Left
  const MARCHING_EDGE_CASES = [
    [],
    [[3, 2]],
    [[2, 1]],
    [[3, 1]],
    [[1, 0]],
    [[3, 0], [1, 2]],
    [[2, 0]],
    [[3, 0]],
    [[0, 3]],
    [[0, 2]],
    [[0, 1], [2, 3]],
    [[0, 1]],
    [[1, 3]],
    [[1, 2]],
    [[2, 3]],
    [],
  ];

  function extractMaskContours(alphaChannel, width, height, threshold) {
    if (!alphaChannel || width <= 0 || height <= 0) {
      return [];
    }
    if (
      width > MASK_MAX_DIMENSION_PX ||
      height > MASK_MAX_DIMENSION_PX ||
      width * height > MASK_MAX_PIXELS
    ) {
      throw new Error(
        `地籍遮罩影像尺寸 ${width}×${height} 超過上限（最大 ${MASK_MAX_DIMENSION_PX}×${MASK_MAX_DIMENSION_PX} px）`
      );
    }
    const th = typeof threshold === 'number' ? threshold : MASK_ALPHA_THRESHOLD;
    const inside = (x, y) => {
      if (x < 0 || x >= width || y < 0 || y >= height) return 0;
      return alphaChannel[y * width + x] >= th ? 1 : 0;
    };

    const stride = (width + 4) * 2;
    const encodePt = (hx, hy) => (hy + 2) * stride + (hx + 2);
    const edgePt = (ix, iy, edge) => {
      if (edge === 0) return [2 * ix + 2, 2 * iy + 1];
      if (edge === 1) return [2 * ix + 3, 2 * iy + 2];
      if (edge === 2) return [2 * ix + 2, 2 * iy + 3];
      return [2 * ix + 1, 2 * iy + 2];
    };

    const nextMap = new Map();
    for (let iy = -1; iy < height; iy++) {
      for (let ix = -1; ix < width; ix++) {
        const code =
          (inside(ix, iy) << 3) |
          (inside(ix + 1, iy) << 2) |
          (inside(ix + 1, iy + 1) << 1) |
          inside(ix, iy + 1);
        const segs = MARCHING_EDGE_CASES[code];
        for (let s = 0; s < segs.length; s++) {
          const [e0, e1] = segs[s];
          const [hx0, hy0] = edgePt(ix, iy, e0);
          const [hx1, hy1] = edgePt(ix, iy, e1);
          nextMap.set(encodePt(hx0, hy0), encodePt(hx1, hy1));
          if (nextMap.size > MASK_MAX_CONTOUR_POINTS) {
            throw new Error(`地籍遮罩輪廓點數超過上限（最大 ${MASK_MAX_CONTOUR_POINTS} 點）`);
          }
        }
      }
    }

    const loops = [];
    let totalExtractedPoints = 0;
    while (nextMap.size > 0) {
      const startKey = nextMap.keys().next().value;
      const ring = [];
      let curr = startKey;
      while (curr !== undefined) {
        totalExtractedPoints += 1;
        if (totalExtractedPoints > MASK_MAX_CONTOUR_POINTS) {
          throw new Error(`地籍遮罩輪廓點數超過上限（最大 ${MASK_MAX_CONTOUR_POINTS} 點）`);
        }
        const hx = (curr % stride) - 2;
        const hy = Math.floor(curr / stride) - 2;
        ring.push({ x: hx / 2, y: hy / 2 });
        const nxt = nextMap.get(curr);
        nextMap.delete(curr);
        if (nxt === undefined || nxt === startKey) {
          break;
        }
        curr = nxt;
      }
      if (ring.length >= 3) {
        let area2 = 0;
        for (let i = 0; i < ring.length; i++) {
          const a = ring[i];
          const b = ring[(i + 1) % ring.length];
          area2 += a.x * b.y - b.x * a.y;
        }
        if (Math.abs(area2) >= 2.0) {
          loops.push({ ring, absArea: Math.abs(area2) / 2 });
        }
      }
    }

    loops.sort((a, b) => b.absArea - a.absArea);
    return loops.map((item) => item.ring);
  }

  function perpDistPx(pt, a, b) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    if (dx === 0 && dy === 0) {
      return Math.hypot(pt.x - a.x, pt.y - a.y);
    }
    const t = ((pt.x - a.x) * dx + (pt.y - a.y) * dy) / (dx * dx + dy * dy);
    const projX = a.x + t * dx;
    const projY = a.y + t * dy;
    return Math.hypot(pt.x - projX, pt.y - projY);
  }

  function rdpOpenPath(pts, eps) {
    if (pts.length <= 2) {
      return pts.slice();
    }
    const a = pts[0];
    const b = pts[pts.length - 1];
    let maxDist = -1;
    let bestIdx = 0;
    for (let i = 1; i < pts.length - 1; i++) {
      const d = perpDistPx(pts[i], a, b);
      if (d > maxDist) {
        maxDist = d;
        bestIdx = i;
      }
    }
    if (maxDist > eps) {
      const left = rdpOpenPath(pts.slice(0, bestIdx + 1), eps);
      const right = rdpOpenPath(pts.slice(bestIdx), eps);
      return left.slice(0, -1).concat(right);
    }
    return [a, b];
  }

  function orient2d(p, q, r) {
    return (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  }

  function pointOnSegment(p, q, r, eps) {
    return (
      r.x >= Math.min(p.x, q.x) - eps &&
      r.x <= Math.max(p.x, q.x) + eps &&
      r.y >= Math.min(p.y, q.y) - eps &&
      r.y <= Math.max(p.y, q.y) + eps
    );
  }

  function segmentsIntersect(a, b, c, d) {
    const EPS = 1e-9;
    if (
      Math.max(a.x, b.x) < Math.min(c.x, d.x) - EPS ||
      Math.max(c.x, d.x) < Math.min(a.x, b.x) - EPS ||
      Math.max(a.y, b.y) < Math.min(c.y, d.y) - EPS ||
      Math.max(c.y, d.y) < Math.min(a.y, b.y) - EPS
    ) {
      return false;
    }
    const d1 = orient2d(c, d, a);
    const d2 = orient2d(c, d, b);
    const d3 = orient2d(a, b, c);
    const d4 = orient2d(a, b, d);

    if (
      ((d1 > EPS && d2 < -EPS) || (d1 < -EPS && d2 > EPS)) &&
      ((d3 > EPS && d4 < -EPS) || (d3 < -EPS && d4 > EPS))
    ) {
      return true;
    }
    if (Math.abs(d1) <= EPS && pointOnSegment(c, d, a, EPS)) return true;
    if (Math.abs(d2) <= EPS && pointOnSegment(c, d, b, EPS)) return true;
    if (Math.abs(d3) <= EPS && pointOnSegment(a, b, c, EPS)) return true;
    if (Math.abs(d4) <= EPS && pointOnSegment(a, b, d, EPS)) return true;
    return false;
  }

  /**
   * 檢查封閉多邊形環是否發生自我相交（僅比對非相鄰邊的兩兩線段）。
   */
  function hasRingSelfIntersection(ring) {
    if (!Array.isArray(ring) || ring.length < 4) {
      return false;
    }
    const n = ring.length;
    for (let i = 0; i < n; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % n];
      for (let j = i + 2; j < n; j++) {
        if (i === 0 && j === n - 1) continue;
        const c = ring[j];
        const d = ring[(j + 1) % n];
        if (segmentsIntersect(a, b, c, d)) {
          return true;
        }
      }
    }
    return false;
  }

  function rawSimplifyPolygonRDP(ring, eps) {
    const p0 = ring[0];
    let farIdx = 0;
    let maxD2 = -1;
    for (let i = 1; i < ring.length; i++) {
      const dx = ring[i].x - p0.x;
      const dy = ring[i].y - p0.y;
      const d2 = dx * dx + dy * dy;
      if (d2 > maxD2) {
        maxD2 = d2;
        farIdx = i;
      }
    }
    const h1 = rdpOpenPath(ring.slice(0, farIdx + 1), eps);
    const h2 = rdpOpenPath(ring.slice(farIdx).concat([ring[0]]), eps);
    return h1.slice(0, -1).concat(h2.slice(0, -1));
  }

  /**
   * 對封閉輪廓進行 RDP 簡化並保護不輸出自交壞多邊形：
   * 1. 先以 epsilonPx（預設 1.2 px）簡化並檢查非相鄰邊自交；
   * 2. 若偵測到自交（或少於 3 頂點），退回較低容差（0.6 px）重簡化；
   * 3. 若仍自交，使用未簡化的原始輪廓並在 console 標記。
   */
  function simplifyPolygonRDP(ring, epsilonPx) {
    if (!Array.isArray(ring) || ring.length <= 3) {
      return Array.isArray(ring) ? ring.slice() : [];
    }
    const eps = typeof epsilonPx === 'number' ? epsilonPx : MASK_RDP_EPSILON_PX;
    const primary = rawSimplifyPolygonRDP(ring, eps);
    if (primary.length >= 3 && !hasRingSelfIntersection(primary)) {
      return primary;
    }

    const fallbackEps = eps > MASK_RDP_FALLBACK_EPSILON_PX
      ? MASK_RDP_FALLBACK_EPSILON_PX
      : eps * 0.5;
    if (fallbackEps > 0) {
      const fallback = rawSimplifyPolygonRDP(ring, fallbackEps);
      if (fallback.length >= 3 && !hasRingSelfIntersection(fallback)) {
        console.warn(
          `[MapRenderer] RDP 簡化（${eps} px）發生自我相交，已退回容差 ${fallbackEps} px 重簡化（${ring.length} → ${fallback.length} 頂點）`
        );
        return fallback;
      }
    }

    console.warn(
      `[MapRenderer] RDP 簡化（${fallbackEps} px）仍發生自我相交，已改用未簡化原始輪廓（頂點數=${ring.length}）`
    );
    return ring.slice();
  }

  function maskContoursToLonLatPolygons(pixelRings, width, height, bbox) {
    if (!Array.isArray(pixelRings) || !bbox || width <= 0 || height <= 0) {
      return [];
    }
    const lonSpan = bbox.rx - bbox.lx;
    const latSpan = bbox.ry - bbox.ly;
    return pixelRings.map((ring) =>
      ring.map((pt) => ({
        lon: bbox.lx + (pt.x / width) * lonSpan,
        lat: bbox.ry - (pt.y / height) * latSpan,
      }))
    );
  }

  function computePolygonsAreaM2(polygons) {
    if (!Array.isArray(polygons) || polygons.length === 0) {
      return 0;
    }
    let minLat = Infinity;
    let maxLat = -Infinity;
    let refLon = null;
    for (const ring of polygons) {
      if (!Array.isArray(ring) || ring.length < 3) continue;
      for (const pt of ring) {
        if (refLon === null) refLon = pt.lon;
        if (pt.lat < minLat) minLat = pt.lat;
        if (pt.lat > maxLat) maxLat = pt.lat;
      }
    }
    if (refLon === null || !Number.isFinite(minLat) || !Number.isFinite(maxLat)) {
      return 0;
    }
    const R = 6371000;
    const midLatRad = (((minLat + maxLat) / 2) * Math.PI) / 180;
    const cosLat = Math.cos(midLatRad);
    const toRad = Math.PI / 180;

    let signedSum = 0;
    for (const ring of polygons) {
      if (!Array.isArray(ring) || ring.length < 3) continue;
      let area2 = 0;
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i];
        const b = ring[(i + 1) % ring.length];
        const ax = (a.lon - refLon) * toRad * R * cosLat;
        const ay = (a.lat - minLat) * toRad * R;
        const bx = (b.lon - refLon) * toRad * R * cosLat;
        const by = (b.lat - minLat) * toRad * R;
        area2 += ax * by - bx * ay;
      }
      signedSum += area2 / 2;
    }
    return Math.abs(signedSum);
  }

  function extractParcelPolygonsFromImageBase64(imageBase64, bbox, signal) {
    if (signal && signal.aborted) {
      return Promise.reject(createAbortError('地籍遮罩解碼已取消'));
    }
    if (typeof imageBase64 !== 'string' || !imageBase64.trim()) {
      return Promise.reject(new Error('地籍圖形遮罩資料為空'));
    }
    if (!isValidParcelBbox(bbox)) {
      return Promise.reject(new Error('地籍遮罩定位框（lx/ly/rx/ry）無效'));
    }

    const trimmedBase64 = imageBase64.trim();
    const dataPrefixIdx = trimmedBase64.startsWith('data:') ? trimmedBase64.indexOf(',') : -1;
    const base64Payload = dataPrefixIdx >= 0 ? trimmedBase64.slice(dataPrefixIdx + 1) : trimmedBase64;
    if (base64Payload.length > MASK_MAX_BASE64_LENGTH) {
      return Promise.reject(
        new Error(
          `地籍遮罩 base64 資料長度超過上限（${base64Payload.length} > ${MASK_MAX_BASE64_LENGTH} 字元）`
        )
      );
    }

    const src = trimmedBase64.startsWith('data:')
      ? trimmedBase64
      : `data:image/png;base64,${trimmedBase64}`;

    return new Promise((resolve, reject) => {
      const img = new Image();
      let done = false;
      let onAbort = null;

      const cleanup = () => {
        clearTimeout(timer);
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          cleanup();
          img.onload = null;
          img.onerror = null;
          img.src = '';
          reject(new Error('地籍遮罩影像解碼逾時'));
        }
      }, MASK_DECODE_TIMEOUT_MS);

      if (signal) {
        onAbort = () => {
          if (!done) {
            done = true;
            cleanup();
            img.onload = null;
            img.onerror = null;
            img.src = '';
            reject(createAbortError('地籍遮罩解碼已取消'));
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }

      img.onload = () => {
        if (done) return;
        done = true;
        cleanup();
        try {
          const w = img.naturalWidth || img.width || 0;
          const h = img.naturalHeight || img.height || 0;
          if (w <= 0 || h <= 0) {
            reject(new Error('地籍遮罩影像尺寸無效'));
            return;
          }
          if (
            w > MASK_MAX_DIMENSION_PX ||
            h > MASK_MAX_DIMENSION_PX ||
            w * h > MASK_MAX_PIXELS
          ) {
            reject(
              new Error(
                `地籍遮罩影像尺寸 ${w}×${h} 超過上限（最大 ${MASK_MAX_DIMENSION_PX}×${MASK_MAX_DIMENSION_PX} px）`
              )
            );
            return;
          }
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0);
          const imgData = ctx.getImageData(0, 0, w, h);
          const rgba = imgData.data;
          const alphaChannel = new Uint8Array(w * h);
          for (let i = 0; i < w * h; i++) {
            alphaChannel[i] = rgba[i * 4 + 3];
          }
          canvas.width = 0;
          canvas.height = 0;

          const rawContours = extractMaskContours(alphaChannel, w, h, MASK_ALPHA_THRESHOLD);
          const simplifiedContours = rawContours.map((ring) => simplifyPolygonRDP(ring, MASK_RDP_EPSILON_PX));
          const polygons = maskContoursToLonLatPolygons(simplifiedContours, w, h, bbox);
          const vertexCount = polygons.reduce((sum, ring) => sum + ring.length, 0);
          const areaM2 = computePolygonsAreaM2(polygons);

          resolve({
            polygons,
            width: w,
            height: h,
            rawContourCount: rawContours.length,
            vertexCount,
            areaM2,
          });
        } catch (err) {
          reject(err);
        }
      };

      img.onerror = () => {
        if (done) return;
        done = true;
        cleanup();
        reject(new Error('地籍遮罩 PNG 解碼失敗'));
      };

      img.src = src;
    });
  }

  function hasValidParcelPolygons(p) {
    if (!p || !Array.isArray(p.polygons) || p.polygons.length === 0) {
      return false;
    }
    let hasRing = false;
    for (const ring of p.polygons) {
      if (!Array.isArray(ring) || ring.length < 3) continue;
      for (const pt of ring) {
        if (!pt || !isValidLonLat(pt.lon, pt.lat)) {
          return false;
        }
      }
      hasRing = true;
    }
    return hasRing;
  }

  /**
   * 計算多筆地號的所有地籍多邊形外接框聯集：
   * - 先通過 validateParcelSpread(parcels) 檢查所有地號中心座標與 2 公里限制。
   * - 任一筆地號取不到有效多邊形遮罩即拒絕出圖並點名該地號（不退回方框或點位）。
   */
  function computeSiteBoundingBox(parcels) {
    validateParcelSpread(parcels);
    const missingLabels = [];
    let minLon = Infinity;
    let maxLon = -Infinity;
    let minLat = Infinity;
    let maxLat = -Infinity;

    for (const p of parcels) {
      if (!hasValidParcelPolygons(p)) {
        const label = (p && (p.shortLabel || (p.mainInt != null ? String(p.mainInt) : p.raw))) || '未知';
        missingLabels.push(label);
        continue;
      }
      for (const ring of p.polygons) {
        if (!Array.isArray(ring) || ring.length < 3) continue;
        for (const pt of ring) {
          if (pt.lon < minLon) minLon = pt.lon;
          if (pt.lon > maxLon) maxLon = pt.lon;
          if (pt.lat < minLat) minLat = pt.lat;
          if (pt.lat > maxLat) maxLat = pt.lat;
        }
      }
    }

    if (missingLabels.length > 0) {
      throw new Error(
        `地號 ${missingLabels.join('、')} 無法取得地籍多邊形遮罩資料，無法繪製基地放大圖（拒絕出圖）`
      );
    }

    return {
      minLon,
      maxLon,
      minLat,
      maxLat,
      hasValidPolygons: true,
      parcelCount: parcels.length,
      center: {
        lon: (minLon + maxLon) / 2,
        lat: (minLat + maxLat) / 2,
      },
    };
  }

  /**
   * 小圖專用圖磚層級挑選：
   * 1. 候選 z (1..20) 中選 tileScale = 2^(zoom - z) 落在 [0.7, 1.0] 的最大 z。
   * 2. 若都不符，取使 tileScale 最接近 1.0 的 z。
   * 3. 單張圖圖磚總數上限 400，超過就往下降一級。
   */
  function selectDetailTileZ(zoom, centerWorld, mapWidth, mapHeight) {
    function buildGridForZ(z) {
      const tileScale = Math.pow(2, zoom - z);
      const tileDrawSize = TILE_SIZE * tileScale;
      const worldLeft = centerWorld.x - mapWidth / 2;
      const worldRight = centerWorld.x + mapWidth / 2;
      const worldTop = centerWorld.y - mapHeight / 2;
      const worldBottom = centerWorld.y + mapHeight / 2;

      const minTx = Math.floor(worldLeft / tileDrawSize);
      const maxTx = Math.floor(worldRight / tileDrawSize);
      const minTy = Math.max(0, Math.floor(worldTop / tileDrawSize));
      const maxTy = Math.min(Math.pow(2, z) - 1, Math.floor(worldBottom / tileDrawSize));

      const tileCoords = [];
      for (let ty = minTy; ty <= maxTy; ty++) {
        for (let tx = minTx; tx <= maxTx; tx++) {
          tileCoords.push({ tx, ty });
        }
      }
      return {
        tileZ: z,
        tileScale,
        worldLeft,
        worldTop,
        minTx,
        maxTx,
        minTy,
        maxTy,
        tileCoords,
        tileCount: tileCoords.length,
      };
    }

    let bestInRangeZ = null;
    let closestZ = 1;
    let minDiff = Infinity;

    for (let z = 1; z <= DETAIL_MAX_WMTS_ZOOM; z++) {
      const scale = Math.pow(2, zoom - z);
      if (scale >= 0.7 && scale <= 1.0) {
        bestInRangeZ = z;
      }
      const diff = Math.abs(scale - 1.0);
      if (diff < minDiff) {
        minDiff = diff;
        closestZ = z;
      }
    }

    const initialZ = bestInRangeZ !== null ? bestInRangeZ : closestZ;
    let grid = buildGridForZ(initialZ);
    let currentZ = initialZ;
    while (grid.tileCount > DETAIL_MAX_TILE_COUNT && currentZ > 1) {
      currentZ -= 1;
      grid = buildGridForZ(currentZ);
    }

    return {
      ...grid,
      initialZ,
      downgradedByCap: currentZ < initialZ,
    };
  }

  function rectsOverlap(a, b, pad) {
    const p = pad || 0;
    return !(
      a.x + a.width + p <= b.x ||
      b.x + b.width + p <= a.x ||
      a.y + a.height + p <= b.y ||
      b.y + b.height + p <= a.y
    );
  }

  /**
   * 繪製基地放大圖頂部圖名帶（2400 × 150 px）。
   */
  function drawDetailHeaderBand(ctx, industry, scaleFactor, layer, caseName, freeSideM) {
    const canvasWidth = DETAIL_CANVAS_WIDTH;
    const headerHeight = DETAIL_HEADER_HEIGHT;
    const scale = headerHeight / HEADER_HEIGHT;
    const layerLabel = DETAIL_LAYER_LABELS[layer] || DETAIL_LAYER_LABELS.EMAP;
    const trimmedIndustry = typeof industry === 'string' ? industry.trim() : '';
    const industryPrefix = trimmedIndustry ? `【${trimmedIndustry}】` : '';
    const trimmedCaseName = typeof caseName === 'string' ? caseName.trim() : '';
    // freeSideM：自由取景圖的圖幅邊長（公尺），沒有固定倍率
    const subject = freeSideM ? '基地周邊位置圖' : `基地範圍放大 ${scaleFactor} 倍`;
    const titleText = trimmedCaseName
      ? `${industryPrefix}${trimmedCaseName} — ${subject}－${layerLabel}`
      : `${industryPrefix}${subject}－${layerLabel}`;
    const { fontSize: titleFontSize, text: displayTitle } = fitHeaderTitleFont(ctx, titleText, 40, 19, canvasWidth, scale);
    const titleY = titleFontSize < 40 ? 58 : 56;

    ctx.save();
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvasWidth, headerHeight);

    ctx.fillStyle = '#0F172A';
    ctx.font = `bold ${titleFontSize}px ${FONT_STACK}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(displayTitle, canvasWidth / 2, titleY);

    ctx.fillStyle = '#334155';
    ctx.font = `500 26px ${FONT_STACK}`;
    const note = freeSideM
      ? `說明：圖幅約 ${formatSideMeters(freeSideM)} × ${formatSideMeters(freeSideM)}`
      : `說明：基地範圍外擴 ${scaleFactor} 倍範圍`;
    ctx.fillText(note, canvasWidth / 2, 112);

    ctx.fillStyle = '#475569';
    ctx.font = `500 19px ${FONT_STACK}`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'top';
    ctx.fillText(VERSION_LABEL, canvasWidth - 28, 18);

    ctx.strokeStyle = '#334155';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(0, headerHeight - 1.5);
    ctx.lineTo(canvasWidth, headerHeight - 1.5);
    ctx.stroke();
    ctx.restore();
  }

  const CADASTRAL_LEGEND_ITEMS = [
    { kind: 'site', label: '深紅框＝本案基地' },
  ];

  function getCadastralLegendRect(ctx, scaleBarRect) {
    const padX = 20;
    const padY = 14;
    const fontSize = 26;
    const swatchW = 28;
    const swatchGap = 12;
    const rowHeight = 32;
    const rowGap = 8;

    ctx.save();
    ctx.font = `500 ${fontSize}px ${FONT_STACK}`;
    let maxTextW = 0;
    for (const item of CADASTRAL_LEGEND_ITEMS) {
      maxTextW = Math.max(maxTextW, ctx.measureText(item.label).width);
    }
    ctx.restore();

    const boxW = Math.ceil(padX * 2 + swatchW + swatchGap + maxTextW);
    const boxH = padY * 2 + CADASTRAL_LEGEND_ITEMS.length * rowHeight + (CADASTRAL_LEGEND_ITEMS.length - 1) * rowGap;
    return {
      x: scaleBarRect.x,
      y: scaleBarRect.y - 16 - boxH,
      width: boxW,
      height: boxH,
      padX,
      padY,
      fontSize,
      swatchW,
      swatchGap,
      rowHeight,
      rowGap,
    };
  }

  /**
   * 繪製主圖左下比例尺上方的本案基地圖例（26 px 深灰、白底半透明圓角）。
   */
  function drawCadastralLegend(ctx, scaleBarRect) {
    const rect = getCadastralLegendRect(ctx, scaleBarRect);
    const swatchH = 20;

    ctx.save();
    ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
    ctx.strokeStyle = '#94A3B8';
    ctx.lineWidth = 2;
    drawRoundedRect(ctx, rect.x, rect.y, rect.width, rect.height, 10);
    ctx.fill();
    ctx.stroke();

    ctx.font = `500 ${rect.fontSize}px ${FONT_STACK}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';

    CADASTRAL_LEGEND_ITEMS.forEach((item, idx) => {
      const rowY = rect.y + rect.padY + idx * (rect.rowHeight + rect.rowGap);
      const centerY = rowY + rect.rowHeight / 2;
      const sx = rect.x + rect.padX;
      const sy = centerY - swatchH / 2;

      ctx.fillStyle = OVERVIEW_POLYGON_FILL;
      ctx.fillRect(sx, sy, rect.swatchW, swatchH);
      ctx.strokeStyle = OVERVIEW_POLYGON_STROKE;
      ctx.lineWidth = 3;
      ctx.strokeRect(sx, sy, rect.swatchW, swatchH);

      ctx.fillStyle = '#334155';
      ctx.fillText(item.label, sx + rect.swatchW + rect.swatchGap, centerY + 1);
    });

    ctx.restore();
    return rect;
  }

  function getDetailDisclaimerRect(ctx, layout, textOverride) {
    const text = textOverride || DETAIL_DISCLAIMER_TEXT;
    const padX = 18;
    const padY = 10;
    const fontSize = 28;
    ctx.save();
    ctx.font = `500 ${fontSize}px ${FONT_STACK}`;
    const textW = ctx.measureText(text).width;
    ctx.restore();
    const boxW = Math.ceil(textW + padX * 2);
    const boxH = fontSize + padY * 2;
    return {
      x: 24,
      y: layout.headerHeight + 20,
      width: boxW,
      height: boxH,
      fontSize,
      padX,
      padY,
      text,
    };
  }

  /**
   * 繪製圖名帶下方左上角註記：地籍界線依內政部地籍圖資繪製，僅供位置參考；實際界址以地政事務所鑑界為準。
   */
  function drawDetailDisclaimer(ctx, layout, textOverride) {
    const rect = getDetailDisclaimerRect(ctx, layout, textOverride);
    ctx.save();
    ctx.fillStyle = 'rgba(255, 255, 255, 0.94)';
    ctx.strokeStyle = '#94A3B8';
    ctx.lineWidth = 2;
    drawRoundedRect(ctx, rect.x, rect.y, rect.width, rect.height, 8);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#334155';
    ctx.font = `500 ${rect.fontSize}px ${FONT_STACK}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(rect.text, rect.x + rect.padX, rect.y + rect.height / 2 + 1);
    ctx.restore();
    return rect;
  }

  /**
   * 繪製各筆地號真實地籍多邊形（填色 + #8B0000 4 px 實線地籍界線）與地號標籤（避開保留區）。
   */
  function drawDetailSiteAndLabels(ctx, parcels, bbox, zoom, centerWorld, layout, reservedRects, tileLayer) {
    const mapCenterX = layout.mapWidth / 2;
    const mapCenterY = layout.headerHeight + layout.mapHeight / 2;

    const nwWorld = lonLatToWorldPx(bbox.minLon, bbox.maxLat, zoom);
    const seWorld = lonLatToWorldPx(bbox.maxLon, bbox.minLat, zoom);

    const rectLeft = mapCenterX + (nwWorld.x - centerWorld.x);
    const rectRight = mapCenterX + (seWorld.x - centerWorld.x);
    const rectTop = mapCenterY + (nwWorld.y - centerWorld.y);
    const rectBottom = mapCenterY + (seWorld.y - centerWorld.y);
    const rawW = rectRight - rectLeft;
    const rawH = rectBottom - rectTop;

    // 依底圖區分基地填色透明度：
    // - EMAP（道路圖）底色淺，維持 0.18 淡紅填色即可兼顧路網與文字可讀性。
    // - PHOTO2（衛星航照圖）深綠／暗灰地表多，提高為 0.30 提升辨識度，外框統一使用 #8B0000 4 px 實線（不用虛線）。
    const isSatellite = tileLayer === 'PHOTO2';
    const fillColor = isSatellite ? 'rgba(211, 47, 47, 0.30)' : 'rgba(211, 47, 47, 0.18)';

    const polyStats = drawParcelPolygons(ctx, parcels, zoom, centerWorld, mapCenterX, mapCenterY, {
      fillColor,
      strokeStyle: '#8B0000',
      lineWidth: 4,
    });

    const labelRects = placeAndDrawParcelLabels(
      ctx,
      parcels,
      zoom,
      centerWorld,
      mapCenterX,
      mapCenterY,
      layout,
      reservedRects,
      {
        fontSize: 28,
        padX: 12,
        padY: 6,
        preferOutside: false,
        getLabel: (p) => (p.mainInt != null ? String(p.mainInt) : (p.shortLabel || '')),
      }
    );

    return {
      x: rectLeft,
      y: rectTop,
      width: rawW,
      height: rawH,
      marginLeft: rectLeft,
      marginRight: layout.mapWidth - rectRight,
      marginTop: rectTop - layout.headerHeight,
      marginBottom: layout.canvasHeight - rectBottom,
      labelRects,
      totalVertices: polyStats.totalVertices,
      parcelStats: polyStats.parcelStats,
    };
  }

  /**
   * 計算基地放大圖之圖幅、縮放層級與圖窗中心（供出圖與前置驗證共用）。
   */
  function computeDetailViewport(parcels, scaleFactor) {
    const scale = Number(scaleFactor);
    if (scale !== 3 && scale !== 5) {
      throw new Error(`無效的基地放大倍率：${scaleFactor}（僅支援 3 或 5）`);
    }
    const layout = {
      canvasWidth: DETAIL_CANVAS_WIDTH,
      canvasHeight: DETAIL_CANVAS_HEIGHT,
      headerHeight: DETAIL_HEADER_HEIGHT,
      mapWidth: DETAIL_MAP_WIDTH,
      mapHeight: DETAIL_MAP_HEIGHT,
    };

    const bbox = computeSiteBoundingBox(parcels);
    const center = bbox.center;
    const mpp0 = metersPerPixel(center.lat, 0);
    const nw0 = lonLatToWorldPx(bbox.minLon, bbox.maxLat, 0);
    const se0 = lonLatToWorldPx(bbox.maxLon, bbox.minLat, 0);
    const siteWidthM = (se0.x - nw0.x) * mpp0;
    const siteHeightM = (se0.y - nw0.y) * mpp0;
    const sideM = Math.max(DETAIL_MIN_SIDE_METERS, Math.max(siteWidthM, siteHeightM) * scale);

    const shortSide = Math.min(layout.mapWidth, layout.mapHeight);
    const targetMpp = sideM / shortSide;
    const cosLat = Math.cos((center.lat * Math.PI) / 180);
    const zoom = Math.log2((156543.03392 * cosLat) / targetMpp);
    const mpp = metersPerPixel(center.lat, zoom);

    const mapCenterX = layout.mapWidth / 2;
    const mapCenterY = layout.headerHeight + layout.mapHeight / 2;
    const centerWorld = lonLatToWorldPx(center.lon, center.lat, zoom);

    return {
      scale,
      layout,
      bbox,
      center,
      siteWidthM,
      siteHeightM,
      sideM,
      zoom,
      mpp,
      mapCenterX,
      mapCenterY,
      centerWorld,
    };
  }

  function formatSideMeters(m) {
    return m < 1000 ? `${Math.round(m)} 公尺` : `${(m / 1000).toFixed(m < 10000 ? 2 : 1)} 公里`;
  }

  /** 自由取景的比例尺長度：取不超過圖幅寬四分之一的整數刻度。 */
  function pickScaleBarMeters(sideM) {
    let best = 10;
    for (let unit = 10; unit <= 100000; unit *= 10) {
      for (const k of [1, 2, 5]) {
        if (unit * k <= sideM / 4) best = unit * k;
      }
    }
    return best;
  }

  /**
   * 自由取景圖窗：view = { lon, lat, zoom }，zoom 為輸出圖（2400 px 寬）的縮放層級。
   */
  function computeFreeViewport(view) {
    if (!view || !isValidLonLat(view.lon, view.lat) || !Number.isFinite(view.zoom) || view.zoom < 8 || view.zoom > 25) {
      throw new Error('地圖取景範圍無效，請重新調整後再擷取');
    }
    const layout = {
      canvasWidth: DETAIL_CANVAS_WIDTH,
      canvasHeight: DETAIL_CANVAS_HEIGHT,
      headerHeight: DETAIL_HEADER_HEIGHT,
      mapWidth: DETAIL_MAP_WIDTH,
      mapHeight: DETAIL_MAP_HEIGHT,
    };
    const mpp = metersPerPixel(view.lat, view.zoom);
    return {
      scale: null,
      layout,
      bbox: null,
      center: { lon: view.lon, lat: view.lat },
      siteWidthM: null,
      siteHeightM: null,
      sideM: layout.mapWidth * mpp,
      zoom: view.zoom,
      mpp,
      centerWorld: lonLatToWorldPx(view.lon, view.lat, view.zoom),
    };
  }

  /** 自由取景圖的地籍範圍：只標示中心在圖幅內的地號，圖幅外的不硬塞標籤。 */
  function drawFreeViewSite(ctx, parcels, zoom, centerWorld, layout, reservedRects, tileLayer) {
    const cx = layout.mapWidth / 2;
    const cy = layout.headerHeight + layout.mapHeight / 2;
    const stats = drawParcelPolygons(ctx, parcels, zoom, centerWorld, cx, cy, {
      fillColor: tileLayer === 'PHOTO2' ? 'rgba(211, 47, 47, 0.30)' : 'rgba(211, 47, 47, 0.18)',
      strokeStyle: '#8B0000',
      lineWidth: 4,
    });
    const visible = parcels.filter((p) => {
      const w = lonLatToWorldPx(p.cx, p.cy, zoom);
      return Math.abs(w.x - centerWorld.x) < layout.mapWidth / 2 && Math.abs(w.y - centerWorld.y) < layout.mapHeight / 2;
    });
    const labelRects = placeAndDrawParcelLabels(ctx, visible, zoom, centerWorld, cx, cy, layout, reservedRects, { fontSize: 28 });
    return { labelRects, totalVertices: stats.totalVertices, parcelStats: stats.parcelStats };
  }

  /**
   * 驗證基地放大圖圖幅與所有地號多邊形遮罩完整性。
   */
  function validateDetailViewport(parcels, scaleFactor, precomputed) {
    return precomputed || computeDetailViewport(parcels, scaleFactor);
  }

  /**
   * 繪製基地範圍放大圖（3 倍／5 倍、EMAP／PHOTO2，2400 × 2550 px，地圖區正方形 2400 × 2400 px）。
   */
  async function renderDetailMap(options) {
    const opts = options || {};
    const { parcels, industry, scaleFactor, layer, format, onProgress, signal } = opts;
    const trimmedCaseName = typeof opts.caseName === 'string' ? opts.caseName.trim() : '';
    if (signal && signal.aborted) {
      throw createAbortError('出圖已取消');
    }

    // 若呼叫端直接傳入含 base64 image 的地號物件，先解碼為向量多邊形
    const resolvedParcels = await resolveParcelsWithPolygons(parcels, signal);

    const vp = opts.view ? computeFreeViewport(opts.view) : validateDetailViewport(resolvedParcels, scaleFactor);
    const { scale, layout, bbox, center, siteWidthM, siteHeightM, sideM, zoom, mpp, centerWorld } = vp;
    const tileLayer = layer === 'PHOTO2' ? 'PHOTO2' : 'EMAP';
    const mimeType = format === 'jpg' ? 'image/jpeg' : 'image/png';

    const scaleBarMeters = opts.view ? pickScaleBarMeters(sideM) : sideM <= 400 ? 100 : sideM <= 800 ? 200 : 500;
    const scaleBarPx = scaleBarMeters / mpp;

    const tilePlan = selectDetailTileZ(zoom, centerWorld, layout.mapWidth, layout.mapHeight);
    const { tileZ, tileScale, worldLeft, worldTop, minTx, maxTx, minTy, maxTy, tileCoords } = tilePlan;

    const loadedTiles = await fetchAllTiles(tileCoords, tileZ, onProgress, signal, tileLayer);
    if (signal && signal.aborted) {
      throw createAbortError('出圖已取消');
    }

    const canvas = document.createElement('canvas');
    canvas.width = layout.canvasWidth;
    canvas.height = layout.canvasHeight;
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = '#E2E8F0';
    ctx.fillRect(0, 0, layout.canvasWidth, layout.canvasHeight);

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, layout.headerHeight, layout.mapWidth, layout.mapHeight);
    ctx.clip();

    drawTileMosaic(ctx, loadedTiles, { minTx, maxTx, minTy, maxTy, worldLeft, worldTop, tileScale }, layout, 1);

    // 先計算保留區（比例尺、指北針、出處與地籍圖資註記）避免地號標籤壓到
    const attributionText = DETAIL_ATTRIBUTION_MAP[tileLayer];
    const attrRect = getAttributionRect(ctx, layout, attributionText);
    const scaleBarRect = getScaleBarRect(scaleBarPx, layout);
    const northArrowRect = getNorthArrowRect(layout);
    const disclaimerRect = getDetailDisclaimerRect(ctx, layout);

    const reserved = [scaleBarRect, northArrowRect, attrRect, disclaimerRect];
    const siteResult = opts.view
      ? drawFreeViewSite(ctx, resolvedParcels, zoom, centerWorld, layout, reserved, tileLayer)
      : drawDetailSiteAndLabels(ctx, resolvedParcels, bbox, zoom, centerWorld, layout, reserved, tileLayer);

    drawScaleBar(ctx, scaleBarPx, layout, scaleBarMeters);
    drawNorthArrow(ctx, layout);
    drawAttribution(ctx, layout, attributionText);
    if (!opts.view || resolvedParcels.length > 0) drawDetailDisclaimer(ctx, layout);

    ctx.restore(); // 解除地圖區裁切

    drawDetailHeaderBand(ctx, industry, scale, tileLayer, trimmedCaseName, opts.view ? sideM : 0);

    const dataUrl =
      mimeType === 'image/jpeg'
        ? canvas.toDataURL('image/jpeg', 0.92)
        : canvas.toDataURL('image/png');

    return {
      dataUrl,
      metrics: {
        kind: 'detail',
        scaleFactor: scale,
        layer: tileLayer,
        caseName: trimmedCaseName,
        format: mimeType === 'image/jpeg' ? 'jpg' : 'png',
        canvasWidth: layout.canvasWidth,
        canvasHeight: layout.canvasHeight,
        headerHeight: layout.headerHeight,
        mapWidth: layout.mapWidth,
        mapHeight: layout.mapHeight,
        siteWidthM,
        siteHeightM,
        sideM,
        coveredWidthM: layout.mapWidth * mpp,
        coveredHeightM: layout.mapHeight * mpp,
        zoom,
        tileZ,
        initialTileZ: tilePlan.initialZ,
        downgradedByCap: tilePlan.downgradedByCap,
        tileScale,
        mpp,
        scaleBarMeters,
        scaleBarPx,
        tileCount: loadedTiles.length,
        center,
        bbox,
        polygonVertexCount: siteResult.totalVertices,
        parcelStats: siteResult.parcelStats,
        siteBboxPx: {
          x: siteResult.x,
          y: siteResult.y,
          width: siteResult.width,
          height: siteResult.height,
          marginLeft: siteResult.marginLeft,
          marginRight: siteResult.marginRight,
          marginTop: siteResult.marginTop,
          marginBottom: siteResult.marginBottom,
        },
        labelRects: siteResult.labelRects,
        disclaimerRect,
        scaleBarRect,
        northArrowRect,
        attrRect,
      },
    };
  }

  global.MapRenderer = {
    CANVAS_WIDTH,
    CANVAS_HEIGHT,
    HEADER_HEIGHT,
    MAP_WIDTH,
    MAP_HEIGHT,
    DEFAULT_PRESET_KEY,
    LAYOUT_PRESETS,
    setLayoutPreset,
    getLayoutPreset,
    metersPerPixel,
    computeAutoZoom,
    lonLatToWorldPx,
    isValidLonLat,
    isValidParcelBbox,
    haversineMeters,
    validateParcelSpread,
    computeSiteCenter,
    MASK_MAX_DIMENSION_PX,
    MASK_MAX_BASE64_LENGTH,
    MASK_MAX_CONTOUR_POINTS,
    extractMaskContours,
    hasRingSelfIntersection,
    simplifyPolygonRDP,
    maskContoursToLonLatPolygons,
    computePolygonsAreaM2,
    extractParcelPolygonsFromImageBase64,
    hasValidParcelPolygons,
    computeSiteBoundingBox,
    validateDetailViewport,
    selectDetailTileZ,
    formatOverviewSingleLineLabel,
    placeAndDrawOverviewSingleLabel,
    getPinReservedRects,
    drawPin,
    renderMapPng,
    renderDetailMap,
  };
})(window);
