/**
 * 鄰近回收場標示模組（v1.4，v1.5 起名單可即時查詢）：解析業者清單、計算直線距離、於 2 公里圖標號並附清單。
 * 做法來源：興辦事業計畫「周邊 2 公里內已登記回收業」作業過程（圖二.3）。
 * 名單與座標由呼叫端提供（即時查詢見 registry.js，或使用者自行貼上），本模組不推測座標。
 */
(function (global) {
  'use strict';

  const RADIUS_METERS = 2000;
  const MAX_ENTRIES = 40;
  const MAX_NAME_LENGTH = 40;
  const LAT_SRC = '2[1-7](?:\\.\\d+)?';
  const LON_SRC = '1(?:1[89]|2[0-3])(?:\\.\\d+)?';
  // 名稱裡若還有臺灣範圍的經緯度組合（精度不拘）或三位以上小數，代表一行貼了多組座標
  const COORD_IN_NAME_RE = new RegExp(
    `\\d{2,3}\\.\\d{3,}|(?:^|[^\\d.])(?:${LAT_SRC}[\\s,、;；/]+${LON_SRC}|${LON_SRC}[\\s,、;；/]+${LAT_SRC})(?![\\d.])`
  );
  const GOOGLE_MAPS_RE = /^https?:\/\/(?:(?:www\.)?google\.[a-z]{2,3}(?:\.[a-z]{2})?|maps\.google\.[a-z]{2,3}(?:\.[a-z]{2})?)\/maps\/place\/\S+$/i;
  const MAX_IN_MAP_ROWS = 12; // 超過即改放圖下方，避免清單框蓋掉過多底圖
  const NEAR_SELF_METERS = 30;
  const BORDER_BAND_METERS = 50;
  const BLUE = 'rgb(20, 70, 170)';
  const DOT_R = 8;
  const DOT_BORDER = 1.5;
  const MERGE_PX = 10; // 約 16 公尺
  const EMPTY_TEXT = '已定位的業者均在 2 公里外';
  const MAX_IN_MAP_WIDTH = 1100;
  const BADGE_R = 27;
  const FONT_STACK = '"Noto Sans TC", "PingFang TC", "Microsoft JhengHei", "Heiti TC", sans-serif';

  function inLat(v) { return v >= 21 && v <= 27; }
  function inLon(v) { return v >= 118 && v <= 123; }

  function toHalf(str) {
    return String(str || '')
      .replace(/[０-９．]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
      .replace(/，/g, ',')
      .replace(/\u3000/g, ' ');
  }

  /**
   * 每行一家：「名稱, 緯度, 經度」，或「名稱 ＋ Google 地圖地點網址」（取網址內 !3d緯度!4d經度）。
   */
  function parseRecyclerList(text) {
    const lines = String(text || '').split(/\r?\n/);
    const entries = [];
    const seen = new Map();
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i].trim();
      const line = toHalf(raw); // 逐字對應、長度不變；名稱一律取自原文，不改寫
      if (!line) continue;
      const where = `鄰近回收場清單第 ${i + 1} 行`;
      let name = '';
      let latText;
      let lonText;
      const urlAt = line.search(/https?:\/\//i);
      if (urlAt >= 0) {
        name = raw.slice(0, urlAt);
        const url = line.slice(urlAt);
        if (!GOOGLE_MAPS_RE.test(url)) {
          throw new Error(`${where}只接受 Google 地圖的地點網址（點選地點後，網址含 /maps/place/），其他請直接填緯度、經度`);
        }
        // 座標只取地點網址路徑的 data= 段；查詢參數或其他位置出現座標字串一律視為無法判斷
        const dataPart = (url.split(/[?#]/)[0].match(/\/data=(\S+)$/) || [])[1] || '';
        const pairs = Array.from(dataPart.matchAll(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)(?=[!/]|$)/g));
        if ((url.match(/https?:\/\//gi) || []).length > 1 || (url.match(/!3d/g) || []).length !== pairs.length) {
          throw new Error(`${where}的網址不完整或貼了多個網址，請直接填核對過的緯度、經度`);
        }
        const found = new Set(pairs.map((m) => `${m[1]},${m[2]}`));
        if (found.size === 0) {
          throw new Error(`${where}的網址沒有地點座標，請在 Google 地圖點選該地點後再複製網址，或直接填緯度、經度`);
        }
        if (found.size > 1) {
          throw new Error(`${where}的網址含多組不同座標，無法判斷是哪一個地點，請直接填核對過的緯度、經度`);
        }
        [latText, lonText] = Array.from(found)[0].split(',');
      } else {
        const m = line.match(/^(.*?)[\s,、;；(（]+(\d{2,3}(?:\.\d+)?)[\s,、;；]+(\d{2,3}(?:\.\d+)?)\s*[)）]?$/);
        if (!m) {
          throw new Error(`${where}格式不符，請填「名稱, 緯度, 經度」：${raw}`);
        }
        name = raw.slice(0, m[1].length);
        latText = m[2];
        lonText = m[3];
      }
      if (COORD_IN_NAME_RE.test(toHalf(name))) {
        throw new Error(`${where}似乎有多組座標，每行只能填一家的一組緯度、經度：${raw}`);
      }
      if (!/\.\d{3,}$/.test(latText) || !/\.\d{3,}$/.test(lonText)) {
        throw new Error(`${where}座標小數位數不足（至少 3 位），無法計算距離：${raw}`);
      }
      const a = Number(latText);
      const b = Number(lonText);
      // 只移除「1. 」「2、」「3)」這類清單編號；句點後沒有空白時可能是正式名稱，保留原文
      name = name.replace(/^\s*\d{1,2}\s*(?:[、)）]\s*|[.．]\s+)/, '').replace(/[\s,，、;；:：]+$/, '').trim();
      if (Array.from(name).length > MAX_NAME_LENGTH) {
        throw new Error(`${where}名稱超過 ${MAX_NAME_LENGTH} 字，請確認是否貼錯內容`);
      }
      if (!name) {
        throw new Error(`${where}缺少業者名稱`);
      }
      let lat;
      let lon;
      if (inLat(a) && inLon(b)) {
        lat = a;
        lon = b;
      } else if (inLon(a) && inLat(b)) {
        lat = b;
        lon = a;
      } else {
        throw new Error(`${where}座標不在臺灣範圍內：${raw}`);
      }
      const key = name.replace(/\s+/g, '');
      if (seen.has(key)) {
        throw new Error(`${where}與第 ${seen.get(key)} 行名稱重複：${name}`);
      }
      seen.set(key, i + 1);
      entries.push({ name, lat, lon });
    }
    if (entries.length === 0) {
      throw new Error('已勾選「標示鄰近回收場」，請填入至少一家業者（名稱, 緯度, 經度）');
    }
    if (entries.length > MAX_ENTRIES) {
      throw new Error(`鄰近回收場清單最多 ${MAX_ENTRIES} 家，目前 ${entries.length} 家`);
    }
    return entries;
  }

  /** 約略距離：1 公里內取整至 10 公尺，1 公里以上取一位小數。 */
  function isNearBorder(meters) {
    return Math.abs(meters - RADIUS_METERS) <= BORDER_BAND_METERS;
  }

  /** 顯示用公尺數：界線內無條件捨去、界線外無條件進位，不會與 2 公里判定矛盾。 */
  function displayMeters(meters) {
    if (!isNearBorder(meters)) return Math.round(meters);
    return meters <= RADIUS_METERS ? Math.floor(meters) : Math.ceil(meters);
  }

  function formatApproxDistance(meters) {
    if (isNearBorder(meters)) {
      return `約 ${String(displayMeters(meters)).replace(/(\d)(\d{3})$/, '$1,$2')} 公尺`;
    }
    const tens = Math.max(10, Math.round(meters / 10) * 10);
    return tens < 1000 ? `約 ${tens} 公尺` : `約 ${(meters / 1000).toFixed(1)} 公里`;
  }

  /** 由近到遠編號；以 2 公里圓心為準，超出 2 公里者另列，不編號也不上圖。 */
  function buildRecyclerMarks(entries, center) {
    const withDist = entries
      .map((e) => ({
        ...e,
        distanceM: global.MapRenderer.haversineMeters(center.lon, center.lat, e.lon, e.lat),
      }))
      .sort((p, q) => p.distanceM - q.distanceM);
    for (const e of withDist) {
      e.distanceText = formatApproxDistance(e.distanceM);
      e.displayM = displayMeters(e.distanceM);
    }
    const inside = withDist.filter((e) => e.distanceM <= RADIUS_METERS).map((e, i) => ({ ...e, no: i + 1 }));
    const outside = withDist.filter((e) => e.distanceM > RADIUS_METERS);
    const warnings = [];
    for (const e of inside) {
      if (e.distanceM < NEAR_SELF_METERS) {
        warnings.push(`「${e.name}」距圓心僅 ${e.distanceText}，請確認是否為本場址自己（本場址不列入）`);
      }
    }
    for (const e of withDist) {
      if (isNearBorder(e.distanceM)) {
        warnings.push(`「${e.name}」距離 ${e.displayM} 公尺，貼近 2 公里界線，請再確認定位`);
      }
    }
    return { inside, outside, warnings };
  }

  /** confirmed＝使用者已確認名單篩選完整且候選業者全部定位；未確認時只陳述已定位的業者。 */
  function buildStatement(result, meta, confirmed) {
    // auto＝即時查詢資源循環署；version 留空代表使用者選擇不列出日期或版本
    const listNote = meta.auto
      ? `名單依${meta.source}${meta.version ? `，${meta.version}` : ''}`
      : `名單依${meta.source}已登記回收業者名單${meta.version}`;
    const count = result.inside.length;
    if (count === 0 && confirmed) {
      return `場（廠）址周圍2公里內，查無登記回收${meta.item}之回收業（${listNote}；距離依地圖定位量測，為約略值）。`;
    }
    if (count === 0) {
      // 只陳述本次已定位的業者，不推論「2 公里內查無」
      return `依名單篩選並完成定位之登記回收${meta.item}之回收業${result.outside.length}家，均位於場（廠）址周圍2公里外（${listNote}；距離依地圖定位量測，為約略值）。`;
    }
    const scope = confirmed ? '' : '，依名單篩選並完成定位之';
    return `場（廠）址周圍2公里內${scope}登記回收${meta.item}之回收業計${count}家，位置及直線距離如圖○（${listNote}；距離依地圖定位量測，為約略值）。`;
  }

  function overlap(a, b, pad) {
    const p = pad || 0;
    return !(
      a.x + a.width + p <= b.x ||
      b.x + b.width + p <= a.x ||
      a.y + a.height + p <= b.y ||
      b.y + b.height + p <= a.y
    );
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  function badgeLabel(p) {
    const runs = [];
    for (const n of p.nos.slice().sort((a, b) => a - b)) {
      const last = runs[runs.length - 1];
      if (last && n === last[1] + 1) last[1] = n;
      else runs.push([n, n]);
    }
    const parts = [];
    for (const [a, b] of runs) {
      if (b - a >= 3) parts.push(`${a}～${b}`);
      else for (let n = a; n <= b; n++) parts.push(String(n));
    }
    const lines = [];
    for (let i = 0; i < parts.length; i += 4) lines.push(parts.slice(i, i + 4).join('、'));
    return lines.join('\n');
  }

  function badgeHalfHeight(label) {
    return BADGE_R + (label.split('\n').length - 1) * 20;
  }

  function badgeHalfWidth(p) {
    const label = badgeLabel(p);
    return p.nos.length === 1 ? BADGE_R : Math.ceil((Math.max(...label.split('\n').map((t) => t.length)) * 26) / 2) + 16;
  }

  function drawBadge(ctx, x, y, label, halfWidth) {
    const hw = halfWidth || BADGE_R;
    const lines = String(label).split('\n');
    const hh = badgeHalfHeight(String(label));
    ctx.save();
    if (hw === BADGE_R) {
      ctx.beginPath();
      ctx.arc(x, y, BADGE_R, 0, Math.PI * 2);
    } else {
      roundRect(ctx, x - hw, y - hh, hw * 2, hh * 2, BADGE_R);
    }
    ctx.fillStyle = BLUE;
    ctx.fill();
    ctx.lineWidth = 4;
    ctx.strokeStyle = '#FFFFFF';
    ctx.stroke();
    ctx.fillStyle = '#FFFFFF';
    ctx.font = `bold 34px ${FONT_STACK}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    lines.forEach((t, i) => ctx.fillText(t, x, y + 2 + (i - (lines.length - 1) / 2) * 40));
    ctx.restore();
  }

  const PAD = 24;
  const TITLE_H = 60;
  const ROW_H = 58;
  const NOTE_LINE_H = 32;
  const NOTE_H = NOTE_LINE_H * 2 + 12;
  const COL_GAP = 60;

  /** 清單框尺寸：依實際文字寬度決定。所有文字都要完整顯示，放不下就由呼叫端換版面，不截字。 */
  function measureListBox(ctx, inside, meta, columns) {
    const title = `2 公里內登記之${meta.item}回收業`;
    const notes = [`名單：${meta.source}${meta.version ? `（${meta.version}）` : ''}`, '距離為直線約略值'];
    ctx.save();
    ctx.font = `bold 36px ${FONT_STACK}`;
    const titleW = ctx.measureText(title).width;
    ctx.font = `500 24px ${FONT_STACK}`;
    const noteW = Math.max(...notes.map((t) => ctx.measureText(t).width));
    ctx.font = `500 32px ${FONT_STACK}`;
    let rowW = ctx.measureText(EMPTY_TEXT).width;
    for (const e of inside) {
      rowW = Math.max(rowW, 70 + ctx.measureText(e.name).width + 40 + ctx.measureText(e.distanceText).width);
    }
    ctx.restore();
    const width = Math.ceil(Math.max(titleW, noteW, rowW * columns + COL_GAP * (columns - 1)) + PAD * 2);
    const rows = Math.max(1, Math.ceil(inside.length / columns));
    return { width, height: PAD + TITLE_H + rows * ROW_H + NOTE_H + 8, title, notes, columns, rows };
  }

  function drawListBox(ctx, x, y, box, inside) {
    ctx.save();
    roundRect(ctx, x, y, box.width, box.height, 14);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.96)';
    ctx.fill();
    ctx.lineWidth = 4;
    ctx.strokeStyle = BLUE;
    ctx.stroke();
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#0F172A';
    ctx.font = `bold 36px ${FONT_STACK}`;
    ctx.fillText(box.title, x + PAD, y + PAD + 20);
    const colW = (box.width - PAD * 2 - COL_GAP * (box.columns - 1)) / box.columns;
    const rowsTop = y + PAD + TITLE_H;
    if (inside.length === 0) {
      ctx.font = `500 32px ${FONT_STACK}`;
      ctx.fillText(EMPTY_TEXT, x + PAD, rowsTop + ROW_H / 2);
    }
    inside.forEach((e, i) => {
      const left = x + PAD + Math.floor(i / box.rows) * (colW + COL_GAP);
      const cy = rowsTop + (i % box.rows) * ROW_H + ROW_H / 2;
      drawBadge(ctx, left + BADGE_R, cy, e.no);
      ctx.fillStyle = '#0F172A';
      ctx.font = `500 32px ${FONT_STACK}`;
      ctx.textAlign = 'left';
      ctx.fillText(e.name, left + 70, cy);
      ctx.textAlign = 'right';
      ctx.fillText(e.distanceText, left + colW, cy);
      ctx.textAlign = 'left';
    });
    ctx.fillStyle = '#334155';
    ctx.font = `500 24px ${FONT_STACK}`;
    box.notes.forEach((t, i) => {
      ctx.fillText(t, x + PAD, rowsTop + box.rows * ROW_H + 8 + NOTE_LINE_H * (i + 0.5));
    });
    ctx.restore();
  }

  /**
   * 規劃清單框位置：依序試左上、右上、左下、右下，不得蓋住業者點位、廠址與既有圖面要素；
   * 找不到位置時回傳 rect=null，由呼叫端改放於圖下方。
   */
  function planListBox(ctx, inside, meta, points, layout, reservedRects) {
    if (inside.length <= MAX_IN_MAP_ROWS) {
      const box = measureListBox(ctx, inside, meta, 1);
      if (box.width > MAX_IN_MAP_WIDTH) return { rect: null, box: null };
      const blockers = (reservedRects || []).filter(Boolean).concat(
        points.map((p) => ({ x: p.x - 50, y: p.y - 50, width: 100, height: 100 }))
      );
      const top = layout.headerHeight + 30;
      const bottom = layout.canvasHeight - 30 - box.height;
      const left = 30;
      const right = layout.mapWidth - 30 - box.width;
      const slide = 480; // 只在角落附近微調，避免清單框移到圖中央
      for (const [x, y0, dir] of [[left, top, 1], [right, top, 1], [left, bottom, -1], [right, bottom, -1]]) {
        for (let d = 0; d <= slide; d += 20) {
          const rect = { x, y: y0 + d * dir, width: box.width, height: box.height };
          if (rect.y < top || rect.y > bottom) break;
          if (!blockers.some((b) => overlap(rect, b, 10))) {
            return { rect, box };
          }
        }
      }
    }
    return { rect: null, box: null };
  }

  function segDist(px, py, ax, ay, bx, by) {
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
    return Math.hypot(px - ax - t * dx, py - ay - t * dy);
  }

  /** 線段是否碰到矩形（含外擴 pad）。 */
  function segHitsRect(ax, ay, bx, by, r, pad) {
    let t0 = 0;
    let t1 = 1;
    for (const [p, d, lo, hi] of [
      [ax, bx - ax, r.x - pad, r.x + r.width + pad],
      [ay, by - ay, r.y - pad, r.y + r.height + pad],
    ]) {
      if (Math.abs(d) < 1e-9) {
        if (p < lo || p > hi) return false;
        continue;
      }
      const u = (lo - p) / d;
      const v = (hi - p) / d;
      t0 = Math.max(t0, Math.min(u, v));
      t1 = Math.min(t1, Math.max(u, v));
      if (t0 > t1) return false;
    }
    return true;
  }

  /** 點位重疊到難以分辨的業者合併成一個點，標號寫成「1、2」；各家編號與距離仍在清單。 */
  function groupPoints(points) {
    const groups = [];
    for (const p of points) {
      const g = groups.find((q) => Math.hypot(q.x - p.x, q.y - p.y) <= MERGE_PX);
      if (g) {
        g.nos.push(p.no);
        g.name = `${g.name}、${p.name}`;
      } else {
        groups.push({ x: p.x, y: p.y, nos: [p.no], name: p.name });
      }
    }
    // 近鄰但仍可分辨的點縮小半徑，讓含白邊的圓點互不遮蓋
    for (const g of groups) {
      const nearest = Math.min(Infinity, ...groups.filter((q) => q !== g).map((q) => Math.hypot(q.x - g.x, q.y - g.y)));
      g.r = Math.min(DOT_R, nearest / 2 - DOT_BORDER);
    }
    return groups;
  }

  /**
   * 標號位置，依序放寬：
   * 0＝引線不碰文字標籤、其他點位與標號；1＝允許引線經過文字標籤；2＝只保證標號與點位互不遮蓋。
   */
  function placeBadges(groups, layout, reservedRects) {
    const reserved = (reservedRects || []).filter(Boolean);
    const placed = [];
    groups.forEach((p, idx) => {
      const hw = badgeHalfWidth(p);
      const hh = badgeHalfHeight(badgeLabel(p));
      const minX = hw + 12;
      const maxX = layout.mapWidth - hw - 12;
      const minY = layout.headerHeight + hh + 12;
      const maxY = layout.canvasHeight - hh - 12;
      const fits = (x, y, level) => {
        if (x < minX || x > maxX || y < minY || y > maxY) return false;
        const rect = { x: x - hw, y: y - hh, width: hw * 2, height: hh * 2 };
        if (reserved.some((r) => overlap(rect, r, 8))) return false;
        if (groups.some((q) => overlap(rect, { x: q.x - DOT_R, y: q.y - DOT_R, width: DOT_R * 2, height: DOT_R * 2 }, 8))) return false;
        if (placed.some((b) => overlap(rect, b.rect, 8))) return false;
        if (level < 2) {
          if (groups.some((q, j) => j !== idx && segDist(q.x, q.y, p.x, p.y, x, y) < q.r + DOT_BORDER + 4)) return false;
          if (placed.some((b) => segHitsRect(p.x, p.y, x, y, b.rect, 4) || segHitsRect(b.px, b.py, b.x, b.y, rect, 4))) return false;
        }
        return level > 0 || !reserved.some((r) => segHitsRect(p.x, p.y, x, y, r, 2));
      };
      let best = null;
      for (let level = 0; level <= 2 && !best; level++) {
        for (let dist = 70; dist <= 610 && !best; dist += 30) {
          for (let k = 0; k < 24 && !best; k++) {
            const ang = -Math.PI / 4 + (k % 2 ? 1 : -1) * Math.ceil(k / 2) * (Math.PI / 12);
            const x = p.x + Math.cos(ang) * (dist + hw - BADGE_R);
            const y = p.y + Math.sin(ang) * (dist + hh - BADGE_R);
            if (fits(x, y, level)) {
              best = {
                x, y, px: p.x, py: p.y, r: p.r, hw, level, label: badgeLabel(p),
                rect: { x: x - hw, y: y - hh, width: hw * 2, height: hh * 2 },
              };
            }
          }
        }
      }
      if (!best) {
        throw new Error(`圖幅空間不足，無法在不重疊的情況下標示「${p.name}」`);
      }
      placed.push(best);
    });
    return placed;
  }

  function drawMarks(ctx, badges) {
    ctx.save();
    ctx.setLineDash([]);
    badges.forEach((b) => {
      for (const [color, width] of [['#FFFFFF', 8], [BLUE, 4]]) {
        ctx.beginPath();
        ctx.moveTo(b.px, b.py);
        ctx.lineTo(b.x, b.y);
        ctx.strokeStyle = color;
        ctx.lineWidth = width;
        ctx.stroke();
      }
    });
    badges.forEach((b) => {
      ctx.beginPath();
      ctx.arc(b.px, b.py, b.r, 0, Math.PI * 2);
      ctx.fillStyle = BLUE;
      ctx.fill();
      ctx.lineWidth = DOT_BORDER * 2;
      ctx.strokeStyle = '#FFFFFF';
      ctx.stroke();
    });
    badges.forEach((b) => drawBadge(ctx, b.x, b.y, b.label, b.hw));
    ctx.restore();
  }

  /** 清單無法放入圖面時，加高畫布並把清單放在地圖下方。 */
  function appendListBelow(canvas, inside, meta) {
    const ctx0 = canvas.getContext('2d');
    const maxW = canvas.width - 60;
    let box = measureListBox(ctx0, inside, meta, inside.length > 6 ? 2 : 1);
    if (box.width > maxW) {
      box = measureListBox(ctx0, inside, meta, 1); // 欄位長度上限（名稱 40、來源 30、版本 20 字）保證單欄放得下
    }
    const out = document.createElement('canvas');
    out.width = canvas.width;
    out.height = canvas.height + box.height + 60;
    const ctx = out.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.drawImage(canvas, 0, 0);
    drawListBox(ctx, 30, canvas.height + 30, box, inside);
    return out;
  }

  global.RecyclerMarks = {
    parseRecyclerList,
    formatApproxDistance,
    buildRecyclerMarks,
    buildStatement,
    planListBox,
    measureListBox,
    groupPoints,
    placeBadges,
    drawListBox,
    drawMarks,
    appendListBelow,
  };
})(window);
