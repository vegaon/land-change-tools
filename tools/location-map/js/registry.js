/**
 * 官方名單模組（v1.5）：門牌正規化與比對、名單列狀態判定。
 * 名單來源：環境部資源循環署「資源回收網」；門牌座標來源：國土測繪圖資服務雲（皆經 api.php 代查）。
 */
(function (global) {
  'use strict';

  const SOURCE_NAME = '環境部資源循環署回收業登記資料';
  // 代碼與名稱依資源回收網「我要回收」的回收項目清單
  const ITEMS = [
    { code: '08', name: '廢機動車輛' },
    { code: '09', name: '廢輪胎' },
    { code: '11', name: '廢鉛蓄電池' },
    { code: '07', name: '廢乾電池' },
    { code: '12', name: '廢電子電器' },
    { code: '13', name: '廢資訊物品' },
    { code: '14', name: '廢照明光源' },
    { code: '01', name: '廢鐵容器' },
    { code: '02', name: '廢鋁容器' },
    { code: '03', name: '廢玻璃容器' },
    { code: '04', name: '廢紙容器' },
    { code: '05', name: '廢塑膠容器' },
    { code: '0508', name: '農藥(含環境用藥)廢容器' },
  ];
  const SAME_DOOR_METERS = 50;
  const CN = '〇○零一二三四五六七八九十百千廿';
  const DIGIT = { 〇: 0, '○': 0, 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  const UNIT = { 十: 10, 百: 100, 千: 1000 };
  const SECTION_CN = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];

  // 門牌後面整段都必須是樓層（例：一樓、1、2樓、1樓之2、地下室、B1），其餘文字一律不判定
  const NUM = `[${CN}\\d]+`;
  const FLOOR = `(?:${NUM}(?:[、~至-]${NUM})*樓(?:之${NUM})?|地下(?:室|${NUM}樓)?|[Bb]\\d+樓?)`;
  const FLOOR_TAIL = new RegExp(`^(?:${FLOOR}(?:[、及]?${FLOOR})*|\\(${FLOOR}\\))?$`);

  /** 「四百八十六」→486、「一一一○」→1110。 */
  function chineseToNumber(text) {
    if (!/[十百千廿]/.test(text)) {
      return Array.from(text, (ch) => DIGIT[ch]).join('');
    }
    let total = 0;
    let cur = 0;
    for (const ch of text.replace(/廿/g, '二十')) {
      if (UNIT[ch]) {
        total += (cur || 1) * UNIT[ch];
        cur = 0;
      } else {
        cur = DIGIT[ch];
      }
    }
    return String(total + cur);
  }

  /**
   * 門牌正規化：去除郵遞區號、村里、鄰與樓層，數字一律半形。
   * 查詢與比對用同一規則；不是完整門牌（例如地號）時回傳空字串。
   */
  function normalizeAddress(raw) {
    let t = String(raw || '')
      .replace(/[\uff01-\uff5e]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
      .replace(/\s+/g, '')
      .replace(/台/g, '臺')
      .replace(/[－–—−‐]/g, '-')
      .replace(/^\d{3,6}/, '');
    if (/地號/.test(t)) return '';
    // 「6號之一」＝「6之1號」；後面緊接樓層時分不清是之號還是樓層，不判定
    t = t.replace(new RegExp(`號([之-])([${CN}]+|\\d+)(?!樓)(?![${CN}\\d])`), (_, sep, num) => `號${sep}${/\d/.test(num) ? num : chineseToNumber(num)}`);
    if (new RegExp(`號[之-][${CN}\\d]+樓`).test(t)) return '';
    // 「桃園市大園區桃園市大園區…」重複填寫縣市時，取最後一次
    const again = t.lastIndexOf(t.slice(0, 3));
    if (/^..[市縣]/.test(t) && again > 0 && again <= 8) t = t.slice(again);
    t = t.replace(new RegExp(`[${CN}]+(?=[之號巷弄鄰樓、-])`, 'g'), chineseToNumber);
    t = t.replace(new RegExp(`([之、-])([${CN}]+)(?=[號之])`, 'g'), (_, sep, num) => sep + chineseToNumber(num));
    t = t
      .replace(/(\d+)號[之-](\d+)/, '$1之$2號')
      .replace(/(\d+)-(\d+)(?=號)/g, '$1之$2')
      .replace(/(\d+)段/g, (m, n) => (SECTION_CN[Number(n)] ? `${SECTION_CN[Number(n)]}段` : m));
    const end = t.indexOf('號');
    if (end < 0 || !/\d號$/.test(t.slice(0, end + 1))) return '';
    // 多個門牌（6、8號）不能只取其中一個；門牌後面只容許樓層，「旁」「對面」等都不是該門牌
    if (/\d[、,;~及至和與]\d/.test(t.slice(0, end))) return '';
    if (!FLOOR_TAIL.test(t.slice(end + 1))) return '';
    t = t.slice(0, end + 1);
    // 直轄市、省轄市之下是區，縣之下是鄉鎮市；分開比對才不會把「平鎮區」切成「平鎮」
    const head = (t.match(/^(?:..市.{1,3}?區|..縣.{1,3}?[鄉鎮市])/) || [''])[0];
    const rest = t
      .slice(head.length)
      .replace(/^[^\d路街段巷]{1,4}?(?:里里|里|村)(?![路街段巷])(?=\D|\d+鄰)/, head ? '' : '$&');
    t = head + rest;
    return t.replace(/\d+鄰/, '');
  }

  /** 只採用與查詢門牌完全相同的結果；同門牌卻有相距過遠的多筆時，視為無法判斷。 */
  function pickMatch(address, items) {
    const want = normalizeAddress(address);
    if (!want) return null;
    const hits = (items || []).filter(
      (it) => it && normalizeAddress(it.name) === want && global.MapRenderer.isValidLonLat(it.lon, it.lat)
    );
    if (hits.length === 0) return null;
    const far = hits.some(
      (h) => global.MapRenderer.haversineMeters(hits[0].lon, hits[0].lat, h.lon, h.lat) > SAME_DOOR_METERS
    );
    return far ? null : { lon: hits[0].lon, lat: hits[0].lat };
  }

  function pointInRing(lon, lat, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[i];
      const b = ring[j];
      if (a.lat > lat !== b.lat > lat && lon < ((b.lon - a.lon) * (lat - a.lat)) / (b.lat - a.lat) + a.lon) {
        inside = !inside;
      }
    }
    return inside;
  }

  /** 點是否落在任一筆基地地號的多邊形內（以奇偶規則處理內環）。 */
  function isInsideSite(lon, lat, parcels) {
    return (parcels || []).some((p) => {
      const crossings = (p.polygons || []).filter((ring) => pointInRing(lon, lat, ring)).length;
      return crossings % 2 === 1;
    });
  }

  /** 查詢日期（YYYY-MM-DD）→「115年12月31日查詢」。 */
  function formatQueryDate(iso) {
    const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    return m ? `${Number(m[1]) - 1911}年${Number(m[2])}月${Number(m[3])}日查詢` : '';
  }

  /** 手動補座標：「緯度, 經度」或「經度, 緯度」，需落在臺灣範圍且至少 3 位小數。 */
  function parseManualCoord(text) {
    try {
      const [e] = global.RecyclerMarks.parseRecyclerList(`甲, ${String(text || '').trim()}`);
      return { lon: e.lon, lat: e.lat };
    } catch (_) {
      return null;
    }
  }

  global.RecyclerRegistry = {
    SOURCE_NAME,
    ITEMS,
    normalizeAddress,
    pickMatch,
    isInsideSite,
    formatQueryDate,
    parseManualCoord,
  };
})(window);
