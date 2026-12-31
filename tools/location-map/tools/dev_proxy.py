#!/usr/bin/env python3
"""
本機開發用靜態伺服器與同源座標代理（Python 3 標準庫）。

用法：
  python3 tools/dev_proxy.py 8765
  接著在瀏覽器開啟 http://127.0.0.1:8765/index.html

契約同步說明：
  本檔提供的 `/api.php` 端點與 `api.php`（PHP 8.0+ 正式部署版）是同一契約的兩個實作，
  包含完全一致的參數白名單（act=coord／parcel 用 office / sect / landno；act=recyclers 用 city / item；act=geocode 用 addr）、重複參數拒絕、非 GET 一律 JSON 405、
  不跟隨重新導向、10 秒總時限（含讀取）、1 MiB 本文上限、壞 UTF-8 攔截、Referer 標頭、
  ASCII 數字/空白處理、統一形狀規則與 JSON 格式。
  任何一端修改契約時，必須同步修改另一端。
"""

import argparse
import datetime
import functools
import http.server
import json
import math
import os
import pathlib
import re
import socket
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

OUT_DIR = pathlib.Path(__file__).resolve().parents[1]
UPSTREAM_BASE = "https://landmaps.nlsc.gov.tw/S_Maps/qryTileMapIndex"
REFERER_URL = "https://maps.nlsc.gov.tw/"
UPSTREAM_TIMEOUT_SEC = 10.0
MAX_UPSTREAM_BYTES = 1048576  # 1 MiB
ASCII_WHITESPACE = " \t\n\r\x0b\x0c"
PARCEL_TOTAL_BUDGET_SEC = 18.0  # act=parcel 單一總截止 18 秒（< 前端 25 秒）
PARCEL_PER_CALL_TIMEOUT_SEC = 8.0  # act=parcel 單次上游請求逾時上限 8 秒
PARCEL_MIN_RETRY_REMAINING_SEC = 2.0  # 剩餘不足 2 秒就不再重試
RECYCLERS_UPSTREAM_URL = "https://recycle.moenv.gov.tw/api/EpaSearch/ExportFactoryCSV"  # 資源回收網「我要回收」回收業查詢
GEOCODE_UPSTREAM_URL = "https://api.nlsc.gov.tw/MapSearch/QuerySearch"  # 國土測繪圖資服務雲門牌查詢
RECYCLERS_TIMEOUT_SEC = 20.0
RECYCLER_CITIES = {
    "A": "臺北市", "B": "臺中市", "C": "基隆市", "D": "臺南市", "E": "高雄市", "F": "新北市",
    "G": "宜蘭縣", "H": "桃園市", "I": "嘉義市", "J": "新竹縣", "K": "苗栗縣", "M": "南投縣",
    "N": "彰化縣", "O": "新竹市", "P": "雲林縣", "Q": "嘉義縣", "T": "屏東縣", "U": "臺東縣",
    "V": "花蓮縣", "W": "金門縣", "X": "澎湖縣", "Z": "連江縣",
}  # 代碼與 js/app.js 的 CITIES 一致
RECYCLER_ITEMS = ("01", "02", "03", "04", "05", "0508", "07", "08", "09", "11", "12", "13", "14")
RE_ADDR = re.compile(r"[\u3400-\u9fff\u3007\u25cb0-9A-Za-z\-]{4,80}")
RE_GEOCODE_ITEM = re.compile(
    r"<CONTENT>([^<]*)</CONTENT>\s*<KEY>[^<]*</KEY>\s*<LOCATION>([0-9.]+),([0-9.]+)</LOCATION>", re.ASCII
)
MAX_PARCEL_ATTEMPTS = 3  # 首次 + 2 次重試
PARCEL_RETRY_DELAY_SEC = 1.5

RE_OFFICE = re.compile(r"[A-Z]{2}", re.ASCII)
RE_SECT = re.compile(r"[0-9]{4}", re.ASCII)
RE_LANDNO = re.compile(r"[0-9]{8}", re.ASCII)
RE_NUMBER = re.compile(r"[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?", re.ASCII)
RE_JSONP = re.compile(
    r"^[A-Za-z_$][A-Za-z0-9_$]*[ \t\n\r\x0b\x0c]*\(([\s\S]*)\)[ \t\n\r\x0b\x0c]*;?$",
    re.ASCII,
)
RE_AUTHORITY_LOOPBACK = re.compile(r"^http://127\.0\.0\.1:([1-9][0-9]*)/", re.ASCII)


def resolve_upstream_base(env_name="NLSC_COORD_UPSTREAM_URL", default_url=UPSTREAM_BASE):
    """
    嚴格拆解並驗證 NLSC_COORD_UPSTREAM_URL 環境變數：
    - 若未設定，回傳預設正式上游 URL。
    - 若有設定（含空字串），scheme 必須為 http、host 必須恰為 127.0.0.1、
      port 限 1–65535、path 必須以 / 開頭，不得含 userinfo、query (?) 或 fragment (#)。
    """
    if env_name not in os.environ:
        return default_url

    raw = os.environ[env_name]
    if (
        not raw
        or re.search(r"[\x00-\x20\x7f]", raw) is not None
        or "?" in raw
        or "#" in raw
        or "@" in raw
    ):
        raise ValueError(f"{env_name} 格式錯誤：不得為空或含空白、userinfo、query、fragment")

    parts = urllib.parse.urlsplit(raw)
    try:
        port = parts.port
    except ValueError as exc:
        raise ValueError(f"{env_name} 格式錯誤：port 無效（{exc}）") from exc

    if (
        parts.scheme != "http"
        or parts.username is not None
        or parts.password is not None
        or parts.hostname != "127.0.0.1"
        or port is None
        or port < 1
        or port > 65535
        or not parts.path.startswith("/")
        or parts.query != ""
        or parts.fragment != ""
    ):
        raise ValueError(f"{env_name} 格式錯誤：僅允許 http://127.0.0.1:<1-65535>/<path>")

    m = RE_AUTHORITY_LOOPBACK.match(raw)
    if m is None or int(m.group(1)) != port:
        raise ValueError(f"{env_name} 格式錯誤：authority 與 port 語法不符")

    return raw


def build_ssl_context():
    """建立 SSL Context；若環境有設定 SSL_CERT_FILE 則納入該憑證檔。"""
    cafile = os.environ.get("SSL_CERT_FILE")
    if cafile and os.path.exists(cafile):
        return ssl.create_default_context(cafile=cafile)
    return ssl.create_default_context()


class NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """禁止跟隨任何 HTTP 3xx 重新導向（與 PHP follow_location=0 / FOLLOWLOCATION=false 對齊）。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


SSL_CONTEXT = build_ssl_context()
NO_REDIRECT_OPENER = urllib.request.build_opener(
    urllib.request.HTTPHandler(),
    urllib.request.HTTPSHandler(context=SSL_CONTEXT),
    NoRedirectHandler(),
)


def parse_finite_float(val):
    """嚴格解析有限浮點數，拒絕布林值、NaN、Infinity 與非 ASCII 數值字串。"""
    if isinstance(val, bool) or val is None:
        return None
    if isinstance(val, (int, float)):
        num = float(val)
        return num if math.isfinite(num) else None
    if isinstance(val, str):
        trimmed = val.strip(ASCII_WHITESPACE)
        if RE_NUMBER.fullmatch(trimmed) is None:
            return None
        try:
            num = float(trimmed)
        except ValueError:
            return None
        return num if math.isfinite(num) else None
    return None


def _reject_json_constant(const_str):
    raise ValueError(f"Non-standard JSON constant: {const_str}")


def _set_resp_socket_timeout(resp, timeout_sec):
    try:
        raw = getattr(resp, "fp", None)
        if raw is not None and getattr(raw, "raw", None) is not None:
            sock = getattr(raw.raw, "_sock", None)
            if sock is not None:
                sock.settimeout(max(0.05, timeout_sec))
    except Exception:
        pass


def fetch_upstream_body(upstream_url, timeout_sec=UPSTREAM_TIMEOUT_SEC):
    """以總時限 timeout_sec（含連線與完整讀取）抓取上游 UTF-8 本文。"""
    effective_timeout = max(0.1, float(timeout_sec))
    req = urllib.request.Request(
        upstream_url,
        headers={
            "Referer": REFERER_URL,
            "Accept": "application/json, text/javascript, */*; q=0.01",
            "User-Agent": "LocationMap-DevProxy/1.0",
        },
        method="GET",
    )
    deadline = time.monotonic() + effective_timeout
    with NO_REDIRECT_OPENER.open(req, timeout=effective_timeout) as resp:
        if resp.status < 200 or resp.status >= 300:
            raise urllib.error.HTTPError(upstream_url, resp.status, "Non-2xx", resp.headers, None)
        chunks = []
        total_bytes = 0
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("Upstream total read timeout")
            _set_resp_socket_timeout(resp, remaining)
            chunk = resp.read(8192)
            if time.monotonic() > deadline and chunk:
                raise TimeoutError("Upstream total read timeout")
            if not chunk:
                break
            total_bytes += len(chunk)
            if total_bytes > MAX_UPSTREAM_BYTES:
                raise OSError("Upstream body exceeded limit")
            chunks.append(chunk)
    return b"".join(chunks).decode("utf-8")


def fetch_and_decode_upstream(upstream_url, timeout_sec=UPSTREAM_TIMEOUT_SEC):
    """抓取上游並解碼 JSONP；若連線/HTTP/UTF-8/JSON 失敗回傳 (False, None)。"""
    try:
        raw_body = fetch_upstream_body(upstream_url, timeout_sec=timeout_sec)
    except (
        urllib.error.HTTPError,
        urllib.error.URLError,
        TimeoutError,
        socket.timeout,
        OSError,
        UnicodeDecodeError,
    ):
        return False, None

    # 僅修剪 ASCII 空白
    trimmed = raw_body.strip(ASCII_WHITESPACE)
    if not trimmed:
        return False, None

    m = RE_JSONP.match(trimmed)
    json_text = m.group(1) if m else trimmed

    try:
        decoded = json.loads(json_text, parse_constant=_reject_json_constant)
    except (json.JSONDecodeError, ValueError):
        return False, None

    return True, decoded


def post_upstream(url, body, content_type, timeout_sec, referer=""):
    """以 POST 向上游查詢並取回本文 bytes；不跟隨重新導向、限總時間與 1 MiB。失敗回傳 None。"""
    headers = {"Content-Type": content_type, "Accept": "*/*"}
    if referer:
        headers["Referer"] = referer
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    deadline = time.monotonic() + timeout_sec
    chunks = []
    total = 0
    try:
        with NO_REDIRECT_OPENER.open(req, timeout=timeout_sec) as resp:
            if resp.status < 200 or resp.status >= 300:
                return None
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return None
                _set_resp_socket_timeout(resp, remaining)
                chunk = resp.read(8192)
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_UPSTREAM_BYTES:
                    return None
                chunks.append(chunk)
    except (urllib.error.URLError, OSError):
        return None
    return b"".join(chunks)


def handle_recyclers(params):
    """act=recyclers：即時查詢資源循環署登記之回收業。只回傳名稱、貯存地址、登記證號與回收項目。"""
    city = params.get("city", [])
    item = params.get("item", [])
    if len(city) != 1 or city[0] not in RECYCLER_CITIES or len(item) != 1 or item[0] not in RECYCLER_ITEMS:
        return 400, {"ok": False, "msg": "參數格式錯誤"}
    try:
        url = resolve_upstream_base("RECYCLERS_UPSTREAM_URL", RECYCLERS_UPSTREAM_URL)
    except ValueError:
        return 500, {"ok": False, "msg": "伺服器上游設定錯誤"}
    payload = {
        "CompanyType": 1, "IsBonus": False, "Matrial": item[0], "SubMatrial": "",
        "CaddCity": "", "CaddDist": "", "FaddCity": RECYCLER_CITIES[city[0]], "FaddDist": "",
        "ToFactory": False, "Homesrevice": False, "CompanyName": "", "page": 1,
    }
    raw = post_upstream(
        url, json.dumps(payload, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8", RECYCLERS_TIMEOUT_SEC
    )
    if raw is None:
        return 502, {"ok": False, "msg": "資源循環署查詢服務無回應"}
    changed = 502, {"ok": False, "msg": "資源循環署查詢服務回傳格式已變更"}
    try:
        decoded = json.loads(raw.decode("utf-8"), parse_constant=_reject_json_constant)
    except ValueError:
        return changed
    if decoded == "":  # 上游以空字串表示查無資料，其他形狀一律視為異常
        decoded = {"Factory": []}
    if not isinstance(decoded, dict) or not isinstance(decoded.get("Factory"), list):
        return changed
    rows = []
    for f in decoded["Factory"]:
        def get(key, src=f):
            val = src.get(key) if isinstance(src, dict) else None
            return val.strip(ASCII_WHITESPACE) if isinstance(val, str) else ""

        if not get("FactoryName"):
            return changed  # 缺名稱代表欄位已改，不可默默少列
        rows.append(
            {
                "name": get("FactoryName"),
                "addr": get("SaveAddress") or get("DetailAddress"),
                "regno": get("RegistNo"),
                "items": get("ItemName"),
            }
        )
    taipei = datetime.timezone(datetime.timedelta(hours=8))
    return 200, {
        "ok": True,
        "city": RECYCLER_CITIES[city[0]],
        "date": datetime.datetime.now(taipei).strftime("%Y-%m-%d"),
        "rows": rows,
    }


def handle_geocode(params):
    """act=geocode：門牌查座標。上游查無時會回傳其他門牌，是否同一門牌由前端比對後才採用。"""
    addr = params.get("addr", [])
    if len(addr) != 1 or RE_ADDR.fullmatch(addr[0]) is None:
        return 400, {"ok": False, "msg": "參數格式錯誤"}
    try:
        url = resolve_upstream_base("GEOCODE_UPSTREAM_URL", GEOCODE_UPSTREAM_URL)
    except ValueError:
        return 500, {"ok": False, "msg": "伺服器上游設定錯誤"}
    # 上游要求 word 先做一次 URL 編碼，再以表單編碼送出
    form = urllib.parse.urlencode(
        {"word": urllib.parse.quote(addr[0], safe=""), "IndexDB": "ADDRESS", "feedback": "XML", "mode": "exact"}
    ).encode("ascii")
    raw = post_upstream(url, form, "application/x-www-form-urlencoded", UPSTREAM_TIMEOUT_SEC, REFERER_URL)
    if raw is None:
        return 502, {"ok": False, "msg": "門牌定位服務無回應"}
    if raw.startswith(b"\xac\xed"):  # 查無資料時上游回傳 Java 序列化的 null（非 XML）
        return 200, {"ok": True, "items": []}
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        text = ""
    if "<root" not in text:
        return 502, {"ok": False, "msg": "門牌定位服務回傳格式已變更"}
    items = []
    for name, lon_text, lat_text in RE_GEOCODE_ITEM.findall(text):
        lon = parse_finite_float(lon_text)
        lat = parse_finite_float(lat_text)
        if lon is not None and lat is not None:
            items.append({"name": name.strip(ASCII_WHITESPACE), "lon": lon, "lat": lat})
    return 200, {"ok": True, "items": items}


def handle_coord_query(query_string):
    """執行與 api.php 完全一致的參數驗證、上游查詢與 JSON 組裝，回傳 (HTTP狀態碼, dict)。"""
    try:
        upstream_base = resolve_upstream_base()
    except ValueError:
        return 500, {"ok": False, "msg": "伺服器上游設定錯誤"}

    params = urllib.parse.parse_qs(query_string, keep_blank_values=True)
    if params.get("act") == ["recyclers"]:
        return handle_recyclers(params)
    if params.get("act") == ["geocode"]:
        return handle_geocode(params)

    def get_single(key):
        vals = params.get(key)
        if not vals or len(vals) != 1:
            return None
        return vals[0]

    act = get_single("act")
    office = get_single("office")
    sect = get_single("sect")
    landno = get_single("landno")

    if (
        act not in ("coord", "parcel")
        or office is None
        or RE_OFFICE.fullmatch(office) is None
        or sect is None
        or RE_SECT.fullmatch(sect) is None
        or landno is None
        or RE_LANDNO.fullmatch(landno) is None
    ):
        return 400, {"ok": False, "msg": "參數格式錯誤"}

    if act == "coord":
        upstream_qs = urllib.parse.urlencode(
            {
                "type": "1",
                "flag": "2",
                "office": office,
                "sect": sect,
                "landno": landno,
                "alpah": "0.5f",
                "callback": "cb1",
            }
        )
        upstream_url = f"{upstream_base}?{upstream_qs}"
        ok, decoded = fetch_and_decode_upstream(upstream_url)
        if not ok:
            return 502, {"ok": False, "msg": "上游服務無回應（HTTP 5xx）或逾時"}

        # 統一形狀規則：頂層必須為 array、第一元素必須為 array、record 必須為物件（dict）
        record = (
            decoded[0][0]
            if isinstance(decoded, list)
            and len(decoded) > 0
            and isinstance(decoded[0], list)
            and len(decoded[0]) > 0
            and isinstance(decoded[0][0], dict)
            else None
        )

        if record is None:
            return 200, {"ok": False, "msg": "地號查詢無資料"}

        if "msg" in record:
            raw_msg = record["msg"]
            if isinstance(raw_msg, str):
                msg = raw_msg.strip(ASCII_WHITESPACE).rstrip("!").strip(ASCII_WHITESPACE) or "地號查詢無資料"
                return 200, {"ok": False, "msg": msg}
            return 200, {"ok": False, "msg": "地號查詢無資料"}

        cx = parse_finite_float(record.get("cx"))
        cy = parse_finite_float(record.get("cy"))
        if cx is None or cy is None:
            return 200, {"ok": False, "msg": "地號查詢無資料"}

        return 200, {
            "ok": True,
            "cx": cx,
            "cy": cy,
            "lx": parse_finite_float(record.get("lx")),
            "ly": parse_finite_float(record.get("ly")),
            "rx": parse_finite_float(record.get("rx")),
            "ry": parse_finite_float(record.get("ry")),
        }

    # act == "parcel"：帶 imgflag=1 取得地籍圖形遮罩 base64 PNG 與定位框；
    # 單一總截止 18 秒（< 前端 25 秒），最多嘗試 3 次（首次 + 2 次重試），每次間隔 1.5 秒；
    # 每次上游請求逾時取 min(剩餘預算, 8 秒)，剩餘不足 2 秒即不再重試。
    # cx/cy 取法（二選一）：由 imgflag=1 回傳之遮罩定位框 (lx/ly/rx/ry) 計算中心點 (lx+rx)/2, (ly+ry)/2，避免重複呼叫上游。
    def _sleep_for_parcel_retry(attempt_idx, deadline):
        if attempt_idx + 1 >= MAX_PARCEL_ATTEMPTS:
            return False
        if (deadline - time.monotonic()) < PARCEL_MIN_RETRY_REMAINING_SEC:
            return False
        time.sleep(PARCEL_RETRY_DELAY_SEC)
        return True

    parcel_qs = urllib.parse.urlencode(
        {
            "type": "1",
            "flag": "2",
            "office": office,
            "sect": sect,
            "landno": landno,
            "alpah": "0.5f",
            "callback": "cb1",
            "imgflag": "1",
        }
    )
    parcel_url = f"{upstream_base}?{parcel_qs}"
    parcel_deadline = time.monotonic() + PARCEL_TOTAL_BUDGET_SEC

    for attempt in range(MAX_PARCEL_ATTEMPTS):
        remaining = parcel_deadline - time.monotonic()
        if remaining <= 0.0:
            return 200, {"ok": False, "msg": "地籍圖形產製中，請稍後再試"}
        call_timeout_sec = min(remaining, PARCEL_PER_CALL_TIMEOUT_SEC)
        ok, decoded = fetch_and_decode_upstream(parcel_url, timeout_sec=call_timeout_sec)
        if not ok:
            return 502, {"ok": False, "msg": "上游服務無回應（HTTP 5xx）或逾時"}

        first_row = (
            decoded[0][0]
            if isinstance(decoded, list)
            and len(decoded) > 0
            and isinstance(decoded[0], list)
            and len(decoded[0]) > 0
            and isinstance(decoded[0][0], dict)
            else None
        )

        if first_row is None:
            return 200, {"ok": False, "msg": "地號查詢無資料"}

        if "msg" in first_row:
            raw_msg = first_row["msg"]
            if isinstance(raw_msg, str):
                msg = raw_msg.strip(ASCII_WHITESPACE).rstrip("!").strip(ASCII_WHITESPACE)
                if msg and "影像產置中" in msg:
                    if _sleep_for_parcel_retry(attempt, parcel_deadline):
                        continue
                    return 200, {"ok": False, "msg": "地籍圖形產製中，請稍後再試"}
                return 200, {"ok": False, "msg": msg or "地號查詢無資料"}
            return 200, {"ok": False, "msg": "地號查詢無資料"}

        img_record = (
            decoded[0][1]
            if len(decoded[0]) > 1 and isinstance(decoded[0][1], dict)
            else first_row
        )
        if "msg" in img_record and isinstance(img_record["msg"], str) and "影像產置中" in img_record["msg"]:
            if _sleep_for_parcel_retry(attempt, parcel_deadline):
                continue
            return 200, {"ok": False, "msg": "地籍圖形產製中，請稍後再試"}

        raw_img = img_record.get("image")
        image = raw_img.strip(ASCII_WHITESPACE) if isinstance(raw_img, str) else ""
        if not image:
            if _sleep_for_parcel_retry(attempt, parcel_deadline):
                continue
            return 200, {"ok": False, "msg": "地籍圖形產製中，請稍後再試"}

        lx = parse_finite_float(img_record.get("lx"))
        ly = parse_finite_float(img_record.get("ly"))
        rx = parse_finite_float(img_record.get("rx"))
        ry = parse_finite_float(img_record.get("ry"))
        if lx is None or ly is None or rx is None or ry is None or lx >= rx or ly >= ry:
            return 200, {"ok": False, "msg": "地號查詢無資料"}

        return 200, {
            "ok": True,
            "cx": (lx + rx) / 2.0,
            "cy": (ly + ry) / 2.0,
            "lx": lx,
            "ly": ly,
            "rx": rx,
            "ry": ry,
            "image": image,
        }

    return 200, {"ok": False, "msg": "地籍圖形產製中，請稍後再試"}


class DevProxyHandler(http.server.SimpleHTTPRequestHandler):
    """同時提供本工具靜態檔與 /api.php 代理端點。"""

    def _is_api_path(self):
        return urllib.parse.urlparse(self.path).path == "/api.php"

    def send_json(self, status_code, payload, head_only=False):
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if not head_only:
            self.wfile.write(body)

    def _reject_non_get_api(self, head_only=False):
        self.send_json(405, {"ok": False, "msg": "僅支援 GET 請求"}, head_only=head_only)

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/api.php":
            status_code, payload = handle_coord_query(parsed.query)
            self.send_json(status_code, payload)
            return
        super().do_GET()

    def do_HEAD(self):
        if self._is_api_path():
            self._reject_non_get_api(head_only=True)
            return
        super().do_HEAD()

    def do_POST(self):
        if self._is_api_path():
            self._reject_non_get_api()
            return
        self.send_error(405, "Method Not Allowed")

    def do_PUT(self):
        if self._is_api_path():
            self._reject_non_get_api()
            return
        self.send_error(405, "Method Not Allowed")

    def do_DELETE(self):
        if self._is_api_path():
            self._reject_non_get_api()
            return
        self.send_error(405, "Method Not Allowed")

    def do_PATCH(self):
        if self._is_api_path():
            self._reject_non_get_api()
            return
        self.send_error(405, "Method Not Allowed")

    def do_OPTIONS(self):
        if self._is_api_path():
            self._reject_non_get_api()
            return
        self.send_error(405, "Method Not Allowed")

    def send_error(self, code, message=None, explain=None):
        if code == 501 and self._is_api_path():
            self._reject_non_get_api()
            return
        super().send_error(code, message, explain)


def main():
    parser = argparse.ArgumentParser(description="本機開發用靜態伺服器與 /api.php 座標代理")
    parser.add_argument("port", nargs="?", type=int, default=8765, help="監聽埠號（預設 8765）")
    parser.add_argument("--host", default="127.0.0.1", help="監聽位址（預設 127.0.0.1）")
    args = parser.parse_args()

    try:
        resolve_upstream_base()
    except ValueError as exc:
        print(f"啟動失敗：{exc}", file=sys.stderr, flush=True)
        sys.exit(1)

    handler = functools.partial(DevProxyHandler, directory=str(OUT_DIR))
    server = http.server.ThreadingHTTPServer((args.host, args.port), handler)
    print(f"本機開發伺服器已啟動：http://{args.host}:{args.port}/index.html（靜態目錄：{OUT_DIR}）", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n伺服器已停止。", flush=True)
        server.server_close()


if __name__ == "__main__":
    main()
