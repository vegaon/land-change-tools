#!/usr/bin/env python3
"""
段碼快照產生器（Python 3 標準庫）。

從內政部「地籍圖資網路便民服務系統」（easymap.moi.gov.tw）抓取全國 22 縣市之
鄉鎮市區與地段（含 4 位段碼及地政事務所代碼 officeCode），輸出為前端可直接讀取的
靜態 JSON 檔案至 data/sections/{縣市代碼}.json。
"""

import argparse
import datetime
import json
import os
import pathlib
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

# §4 縣市代碼（MOI 通用碼）
CITIES = [
    ("A", "臺北市"),
    ("B", "臺中市"),
    ("C", "基隆市"),
    ("D", "臺南市"),
    ("E", "高雄市"),
    ("F", "新北市"),
    ("G", "宜蘭縣"),
    ("H", "桃園市"),
    ("I", "嘉義市"),
    ("J", "新竹縣"),
    ("K", "苗栗縣"),
    ("M", "南投縣"),
    ("N", "彰化縣"),
    ("O", "新竹市"),
    ("P", "雲林縣"),
    ("Q", "嘉義縣"),
    ("T", "屏東縣"),
    ("U", "臺東縣"),
    ("V", "花蓮縣"),
    ("W", "金門縣"),
    ("X", "澎湖縣"),
    ("Z", "連江縣"),
]

TOWN_LIST_URL = "https://easymap.moi.gov.tw/Z10Web/City_json_getTownList"
SECTION_LIST_URL = "https://easymap.moi.gov.tw/Z10Web/City_json_getSectionList"

REQUEST_SLEEP_SEC = 0.15
MAX_RETRIES = 3
BASE_BACKOFF_SEC = 0.5
REQUEST_TIMEOUT_SEC = 20


def build_ssl_context():
    """建立 SSL Context；若環境有設定 SSL_CERT_FILE 則納入該憑證檔。"""
    cafile = os.environ.get("SSL_CERT_FILE")
    if cafile and os.path.exists(cafile):
        return ssl.create_default_context(cafile=cafile)
    return ssl.create_default_context()


def post_json(url, form_data, ssl_ctx):
    """以 POST 送出表單並解析 JSON 回應，含指數退避重試機制。"""
    encoded = urllib.parse.urlencode(form_data).encode("utf-8")
    headers = {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "User-Agent": "LocationMap-SectionSnapshot/1.0",
    }
    last_err = None
    for attempt in range(MAX_RETRIES):
        req = urllib.request.Request(url, data=encoded, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, context=ssl_ctx, timeout=REQUEST_TIMEOUT_SEC) as resp:
                raw = resp.read().decode("utf-8")
                return json.loads(raw)
        except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, json.JSONDecodeError, OSError) as exc:
            last_err = exc
            if attempt < MAX_RETRIES - 1:
                wait_sec = BASE_BACKOFF_SEC * (2 ** attempt)
                time.sleep(wait_sec)
    raise RuntimeError(f"請求失敗（重試 {MAX_RETRIES} 次後仍失敗）：{url} | {last_err}")


def fetch_city_sections(city_code, city_name, generated_date, ssl_ctx):
    """抓取單一縣市所有鄉鎮與地段，回傳 (縣市資料物件, 成功鄉鎮數, 失敗鄉鎮清單)。"""
    towns_raw = post_json(TOWN_LIST_URL, {"cityCode": city_code}, ssl_ctx)
    time.sleep(REQUEST_SLEEP_SEC)

    if not isinstance(towns_raw, list):
        raise RuntimeError(f"縣市 {city_code} 鄉鎮清單格式非陣列：{type(towns_raw).__name__}")

    # 依鄉鎮代碼排序，維持輸出穩定
    towns_sorted = sorted(towns_raw, key=lambda t: str(t.get("id", "")))

    towns_out = []
    ok_count = 0
    failed_towns = []

    for town in towns_sorted:
        town_id = str(town.get("id", "")).strip()
        town_name = str(town.get("name", "")).strip()
        if not town_id:
            continue

        try:
            sections_raw = post_json(
                SECTION_LIST_URL,
                {"center": "", "cityCode": city_code, "townCode": town_id},
                ssl_ctx,
            )
            time.sleep(REQUEST_SLEEP_SEC)

            if not isinstance(sections_raw, list):
                raise RuntimeError(f"地段清單格式非陣列：{type(sections_raw).__name__}")

            sections_out = []
            for sec in sections_raw:
                sec_id = str(sec.get("id", "")).strip()
                sec_name = str(sec.get("name", "")).strip()
                office_code = str(sec.get("officeCode", "")).strip()
                if not sec_id:
                    continue
                sections_out.append({
                    "id": sec_id,
                    "name": sec_name,
                    "officeCode": office_code,
                })

            sections_out.sort(key=lambda s: (s["id"], s["name"]))
            towns_out.append({
                "id": town_id,
                "name": town_name,
                "sections": sections_out,
            })
            ok_count += 1
        except Exception as exc:
            failed_towns.append((city_code, city_name, town_id, town_name, str(exc)))
            print(
                f"[警告] {city_code} {city_name} / {town_id} {town_name} 抓取失敗：{exc}",
                file=sys.stderr,
                flush=True,
            )

    payload = {
        "city": city_code,
        "cityName": city_name,
        "generated": generated_date,
        "towns": towns_out,
    }
    return payload, ok_count, failed_towns


def main():
    parser = argparse.ArgumentParser(description="產生全國 22 縣市地段代碼靜態快照 JSON")
    parser.add_argument(
        "--city",
        nargs="*",
        help="僅更新指定縣市代碼（例如：--city N A）；未指定則更新全部 22 縣市",
    )
    parser.add_argument(
        "--out-dir",
        default=str(pathlib.Path(__file__).resolve().parents[1] / "data" / "sections"),
        help="輸出目錄（預設為 data/sections）",
    )
    args = parser.parse_args()

    out_dir = pathlib.Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    target_codes = set(c.upper() for c in args.city) if args.city else None
    cities_to_run = [c for c in CITIES if target_codes is None or c[0] in target_codes]
    if not cities_to_run:
        print("錯誤：未指定有效的縣市代碼。", file=sys.stderr)
        sys.exit(2)

    generated_date = datetime.date.today().isoformat()
    ssl_ctx = build_ssl_context()

    total_town_ok = 0
    total_town_fail = 0
    all_failed_towns = []
    failed_cities = []

    print(f"開始產生段碼快照（日期：{generated_date}，目標縣市數：{len(cities_to_run)}）", flush=True)

    for city_code, city_name in cities_to_run:
        try:
            payload, ok_cnt, failed_list = fetch_city_sections(
                city_code, city_name, generated_date, ssl_ctx
            )
            total_town_ok += ok_cnt
            total_town_fail += len(failed_list)
            all_failed_towns.extend(failed_list)

            out_path = out_dir / f"{city_code}.json"
            with open(out_path, "w", encoding="utf-8") as f:
                json.dump(payload, f, ensure_ascii=False, indent=2)

            sec_cnt = sum(len(t["sections"]) for t in payload["towns"])
            print(
                f"  [{city_code}] {city_name}：鄉鎮 {ok_cnt} 成功 / {len(failed_list)} 失敗，地段共 {sec_cnt} 筆 → {out_path.name}",
                flush=True,
            )
        except Exception as exc:
            failed_cities.append((city_code, city_name, str(exc)))
            print(f"[錯誤] [{city_code}] {city_name} 整個縣市失敗：{exc}", file=sys.stderr, flush=True)

    print("\n=== 段碼快照產生統計 ===", flush=True)
    print(f"成功鄉鎮數：{total_town_ok}", flush=True)
    print(f"失敗鄉鎮數：{total_town_fail}", flush=True)
    if failed_cities:
        print(f"失敗縣市（{len(failed_cities)}）：{failed_cities}", file=sys.stderr, flush=True)
    if all_failed_towns:
        print("失敗鄉鎮明細：", file=sys.stderr, flush=True)
        for item in all_failed_towns:
            print(f"  {item[0]} {item[1]} {item[2]} {item[3]}: {item[4]}", file=sys.stderr, flush=True)

    if failed_cities or total_town_fail > 0:
        sys.exit(1)


if __name__ == "__main__":
    main()
