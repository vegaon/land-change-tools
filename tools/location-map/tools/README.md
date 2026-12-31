# 段碼快照、本機測試與 NAS 部署說明

## 為什麼需要段碼快照與同源座標代理

1. **段碼快照（`data/sections/{A..Z}.json`）**：
   前端查詢地號座標與地籍資料時，需要各筆地段的 4 位段碼（`sect`）與地政事務所代碼（`officeCode`）。
   這些代碼來自內政部便民系統 `https://easymap.moi.gov.tw/Z10Web`，但該站未開放 CORS 跨域標頭亦不支援 JSONP，瀏覽器無法直接呼叫。
   因此由 Python 工具預先抓取一次靜態快照存放在 `data/sections/{A..Z}.json`，供前端直接讀取。

2. **同源座標代理（`api.php` 與 `tools/dev_proxy.py`）**：
   `https://landmaps.nlsc.gov.tw/S_Maps/qryTileMapIndex` 會檢查 HTTP `Referer` 標頭，若無 `Referer: https://maps.nlsc.gov.tw/` 會一律回傳 `地號查詢無資料!`。
   瀏覽器跨網域 `fetch` 無法自行設定該 `Referer`，故由同源代理端點 `api.php?act=coord&office=..&sect=..&landno=..` 於伺服器端補上 `Referer` 後轉為 JSON 回傳。
   至於 `https://api.nlsc.gov.tw/S09_Ralid/getLandInfo`（面積、分區、地類）及 WMTS 圖磚無 `Referer` 限制且開放 CORS，仍維持前端直呼。

> **契約一致性提醒**：`api.php`（正式環境 PHP 8.0+）與 `tools/dev_proxy.py`（本機開發 Python 3）是**同一契約的兩個實作**（皆強制 `act=coord`、`office` `^[A-Z]{2}$`、`sect` `^[0-9]{4}$`、`landno` `^[0-9]{8}$` 白名單、重複參數拒絕、非 GET 回應 JSON 405、不跟隨重新導向、10 秒總時限與壞 UTF-8 攔截，回傳一致的 JSON 結構）。修改任一邊時，必須同步更新另一邊。

## v1.5 新增的兩個查詢端點與地圖元件

- `api.php?act=recyclers&city=桃園市&item=08`：向資源回收網（`recycle.moenv.gov.tw`）即時查詢登記回收業，只回傳名稱、貯存地址、登記證號與項目，不轉出負責人與電話。這是該網站網頁自用的查詢，不是正式公開介接；格式變更時端點回 502，頁面可改用「自行貼上名單」。
- `api.php?act=geocode&addr=門牌`：向國土測繪中心查門牌座標。上游查無時會回傳別的門牌，因此前端 `js/registry.js` 只採用完全相同的門牌。
- 測試時可用環境變數 `RECYCLERS_UPSTREAM_URL`、`GEOCODE_UPSTREAM_URL` 換成 `http://127.0.0.1:<port>/<path>`；正式環境不要設定。
- NAS 必須能對外連到 `recycle.moenv.gov.tw` 與 `api.nlsc.gov.tw`。
- 可縮放地圖使用 Leaflet 1.9.4（BSD-2-Clause），檔案放在 `js/vendor/` 與 `css/leaflet.css`，不從外部 CDN 載入。

## 如何本機起站測試（使用 `dev_proxy.py`）

不可再只用 `python3 -m http.server`，否則 `api.php` 無法執行代理查詢。請改在 `tools/location-map/` 執行：

```bash
python3 tools/dev_proxy.py 8765
```

接著在瀏覽器開啟：

```
http://127.0.0.1:8765/index.html
```

可直接使用瀏覽器輸入地號出圖，或以 `curl` 單獨測試代理端點：

```bash
curl "http://127.0.0.1:8765/api.php?act=coord&office=NA&sect=0108&landno=01000000"
```

## NAS 正式部署方式

- **部署路徑**：`<網站目錄>/`
- **執行環境**：需支援 **PHP 8.0+**（且啟用 `curl` 擴充或允許 `allow_url_fopen` 進行 HTTPS 外部連線）。
- **檔案配置**：將整個 `location-map/` 目錄內容上傳至 `<網站目錄>/`，確保 `api.php` 與 `index.html` 位於**同一層目錄**（例如 `<網站目錄>/index.html` 與 `<網站目錄>/api.php`），前端即會以相對路徑 `api.php?act=coord...` 進行同源呼叫，不須額外修改網址設定。
- **不需上傳**：整個 `tools/` 目錄僅供本機開發與抓檔使用，不要上傳到網站目錄。

## 如何重跑段碼快照產生器

本工具僅使用 Python 3 標準庫，不需安裝任何第三方套件。

在 `tools/location-map/` 執行：

```bash
python3 tools/gen_sections.py
```

- 執行後會依序向 `easymap.moi.gov.tw` 抓取全國 22 縣市的所有鄉鎮市區與地段資料，並**覆寫** `data/sections/{A..Z}.json`。
- 每次請求間隔 `0.15` 秒，單一請求失敗會以指數退避重試 3 次；單一鄉鎮失敗不會中斷整體流程，結束時會印出「成功/失敗鄉鎮數」統計。
- 若僅需更新特定縣市（例如彰化縣 `N` 與臺北市 `A`），可加上 `--city` 參數：

```bash
python3 tools/gen_sections.py --city N A
```

## 資料日期判讀方式

每一個快照 JSON 檔案的頂層都包含 `generated` 欄位，格式為 `YYYY-MM-DD`，代表該縣市快照產生的日期：

```json
{
  "city": "N",
  "cityName": "彰化縣",
  "generated": "2026-11-21",
  "towns": [...]
}
```

若現場有新辦重測、地段合併或新增地段導致查無段名，可依上述指令重跑產生器更新快照。
