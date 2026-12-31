<?php
/**
 * 同源座標查詢代理（本檔需在 PHP 8.0+ 執行，部署於 網站同源目錄）。
 *
 * 存在原因：
 *   內政部國土測繪中心 `landmaps.nlsc.gov.tw/S_Maps/qryTileMapIndex` 會檢查 HTTP `Referer` 標頭。
 *   瀏覽器從本機或 NAS 跨網域直接 fetch 時，因無法偽造 `Referer: https://maps.nlsc.gov.tw/`，
 *   上游一律回傳 `cb1([[{"msg":"地號查詢無資料!"}]])`。
 *   因此必須透過同源後端代理於伺服器端補上該 `Referer` 標頭後轉回 JSON。
 *
 * 部署位置：
 *   與 `index.html` 同層。
 *
 * 契約同步對象：
 *   本檔與 `tools/dev_proxy.py` 為同一 HTTP/JSON 契約的兩個實作，
 *   若修改參數白名單規則、錯誤碼、形狀驗證或回傳 JSON 欄位，必須兩邊同步修改。
 */

declare(strict_types=1);

@ini_set('display_errors', '0');

const UPSTREAM_TIMEOUT_SEC = 10;
const MAX_UPSTREAM_BYTES = 1048576; // 1 MiB
const ASCII_WHITESPACE = " \t\n\r\x0b\x0c";
const DEFAULT_UPSTREAM_URL = 'https://landmaps.nlsc.gov.tw/S_Maps/qryTileMapIndex';
const PARCEL_TOTAL_BUDGET_SEC = 18.0; // act=parcel 單一總截止 18 秒（< 前端 25 秒）
const PARCEL_PER_CALL_TIMEOUT_SEC = 8.0; // act=parcel 單次上游請求逾時上限 8 秒
const PARCEL_MIN_RETRY_REMAINING_SEC = 2.0; // 剩餘不足 2 秒就不再重試
const RECYCLERS_UPSTREAM_URL = 'https://recycle.moenv.gov.tw/api/EpaSearch/ExportFactoryCSV'; // 資源回收網「我要回收」回收業查詢
const GEOCODE_UPSTREAM_URL = 'https://api.nlsc.gov.tw/MapSearch/QuerySearch'; // 國土測繪圖資服務雲門牌查詢
const RECYCLERS_TIMEOUT_SEC = 20;
const RECYCLER_CITIES = [
    'A' => '臺北市', 'B' => '臺中市', 'C' => '基隆市', 'D' => '臺南市', 'E' => '高雄市', 'F' => '新北市',
    'G' => '宜蘭縣', 'H' => '桃園市', 'I' => '嘉義市', 'J' => '新竹縣', 'K' => '苗栗縣', 'M' => '南投縣',
    'N' => '彰化縣', 'O' => '新竹市', 'P' => '雲林縣', 'Q' => '嘉義縣', 'T' => '屏東縣', 'U' => '臺東縣',
    'V' => '花蓮縣', 'W' => '金門縣', 'X' => '澎湖縣', 'Z' => '連江縣',
]; // 代碼與 js/app.js 的 CITIES 一致
const RECYCLER_ITEMS = ['01', '02', '03', '04', '05', '0508', '07', '08', '09', '11', '12', '13', '14'];
const MAX_PARCEL_ATTEMPTS = 3; // 首次 + 2 次重試
const PARCEL_RETRY_DELAY_USEC = 1500000; // 1.5 秒

/**
 * 輸出 JSON 回應並結束執行（PHP 8.0 相容，不使用 8.1+ never 型別）。
 */
function respondJson(int $statusCode, array $payload): void
{
    http_response_code($statusCode);
    if (($_SERVER['REQUEST_METHOD'] ?? 'GET') !== 'HEAD') {
        echo json_encode(
            $payload,
            JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRESERVE_ZERO_FRACTION
        );
    }
    exit;
}

/**
 * 僅修剪 ASCII 空白（避免與 Python str.strip() 的 Unicode 空白修剪產生差異）。
 */
function trimAscii(string $val): string
{
    return trim($val, ASCII_WHITESPACE);
}

/**
 * 嚴格拆解並驗證 NLSC_COORD_UPSTREAM_URL 環境變數：
 *   - 若未設定，回傳預設正式上游 URL。
 *   - 若有設定（含空字串），必須符合：
 *     scheme 恰為 http、host 恰為 127.0.0.1、port 限 1–65535、
 *     path 必須以 / 開頭，且不得含 userinfo、query (?) 或 fragment (#)。
 *
 * @throws InvalidArgumentException 格式不符時丟出例外拒絕使用。
 */
function resolveUpstreamBase(string $envName = 'NLSC_COORD_UPSTREAM_URL', string $defaultUrl = DEFAULT_UPSTREAM_URL): string
{
    $envUpstream = getenv($envName);
    if ($envUpstream === false) {
        return $defaultUrl;
    }
    if (
        $envUpstream === '' ||
        preg_match('/[\x00-\x20\x7f]/', $envUpstream) === 1 ||
        strpos($envUpstream, '?') !== false ||
        strpos($envUpstream, '#') !== false ||
        strpos($envUpstream, '@') !== false
    ) {
        throw new InvalidArgumentException($envName . ' 格式錯誤：不得為空或含空白、userinfo、query、fragment');
    }

    $parts = parse_url($envUpstream);
    if (!is_array($parts)) {
        throw new InvalidArgumentException($envName . ' 格式錯誤：無法解析 URL');
    }

    $scheme = $parts['scheme'] ?? '';
    $host = $parts['host'] ?? '';
    $port = $parts['port'] ?? null;
    $path = $parts['path'] ?? '';

    if (
        $scheme !== 'http' ||
        isset($parts['user']) ||
        isset($parts['pass']) ||
        $host !== '127.0.0.1' ||
        !is_int($port) ||
        $port < 1 ||
        $port > 65535 ||
        !is_string($path) ||
        $path === '' ||
        $path[0] !== '/' ||
        isset($parts['query']) ||
        isset($parts['fragment'])
    ) {
        throw new InvalidArgumentException($envName . ' 格式錯誤：僅允許 http://127.0.0.1:<1-65535>/<path>');
    }

    if (
        preg_match('/\Ahttp:\/\/127\.0\.0\.1:([1-9][0-9]*)\//', $envUpstream, $m) !== 1 ||
        (int) $m[1] !== $port
    ) {
        throw new InvalidArgumentException($envName . ' 格式錯誤：authority 與 port 語法不符');
    }

    return $envUpstream;
}

/**
 * 解析 QUERY_STRING 並統計每個參數出現次數，用於偵測重複參數（例如 office=NA&office=NB）。
 *
 * @return array<string, int>
 */
function countQueryParamKeys(string $queryString): array
{
    $counts = [];
    if ($queryString === '') {
        return $counts;
    }
    foreach (explode('&', $queryString) as $pair) {
        if ($pair === '') {
            continue;
        }
        $eqPos = strpos($pair, '=');
        $rawKey = $eqPos === false ? $pair : substr($pair, 0, $eqPos);
        $key = urldecode($rawKey);
        $counts[$key] = ($counts[$key] ?? 0) + 1;
    }
    return $counts;
}

/**
 * 嚴格解析有限浮點數，拒絕布林值、NaN、Infinity 與非 ASCII 數值字串。
 *
 * @param mixed $val
 */
function parseFiniteFloat($val): ?float
{
    if (is_bool($val) || $val === null) {
        return null;
    }
    if (is_int($val) || is_float($val)) {
        $num = (float) $val;
        return is_finite($num) ? $num : null;
    }
    if (is_string($val)) {
        $trimmed = trimAscii($val);
        if (preg_match('/\A[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?\z/', $trimmed) !== 1) {
            return null;
        }
        $num = (float) $trimmed;
        return is_finite($num) ? $num : null;
    }
    return null;
}

/**
 * 以 POST 向上游查詢並取回本文；不跟隨重新導向、限總時間與 1 MiB。失敗回傳 null。
 */
function postUpstream(string $url, string $body, string $contentType, int $timeoutSec, string $referer = ''): ?string
{
    // PHP 的 curl 預設不送 User-Agent，門牌服務遇到沒有 User-Agent 的請求一律回查無，因此必須帶
    $headers = ['Content-Type: ' . $contentType, 'Accept: */*', 'User-Agent: Mozilla/5.0'];
    if ($referer !== '') {
        $headers[] = 'Referer: ' . $referer;
    }
    if (!function_exists('curl_init')) {
        return null;
    }
    $ch = curl_init($url);
    if ($ch === false) {
        return null;
    }
    $data = '';
    $tooLarge = false;
    curl_setopt_array($ch, [
        CURLOPT_POST => true,
        CURLOPT_POSTFIELDS => $body,
        CURLOPT_HTTPHEADER => $headers,
        CURLOPT_TIMEOUT => $timeoutSec,
        CURLOPT_CONNECTTIMEOUT => $timeoutSec,
        CURLOPT_FOLLOWLOCATION => false,
        CURLOPT_WRITEFUNCTION => static function ($curlHandle, string $chunk) use (&$data, &$tooLarge): int {
            if (strlen($data) + strlen($chunk) > MAX_UPSTREAM_BYTES) {
                $tooLarge = true;
                return 0;
            }
            $data .= $chunk;
            return strlen($chunk);
        },
    ]);
    $ok = curl_exec($ch);
    $status = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
    unset($ch);
    return ($ok === true && !$tooLarge && $status >= 200 && $status < 300) ? $data : null;
}

/** act=recyclers：即時查詢資源循環署登記之回收業。只回傳名稱、貯存地址、登記證號與回收項目，不轉出負責人、聯絡人與電話。 */
function handleRecyclers(array $keyCounts): void
{
    $city = $_GET['city'] ?? null;
    $item = $_GET['item'] ?? null;
    if (
        ($keyCounts['city'] ?? 0) !== 1 || ($keyCounts['item'] ?? 0) !== 1 ||
        !is_string($city) || !isset(RECYCLER_CITIES[$city]) ||
        !is_string($item) || !in_array($item, RECYCLER_ITEMS, true)
    ) {
        respondJson(400, ['ok' => false, 'msg' => '參數格式錯誤']);
    }
    try {
        $url = resolveUpstreamBase('RECYCLERS_UPSTREAM_URL', RECYCLERS_UPSTREAM_URL);
    } catch (InvalidArgumentException $e) {
        respondJson(500, ['ok' => false, 'msg' => '伺服器上游設定錯誤']);
    }
    $payload = json_encode([
        'CompanyType' => 1, 'IsBonus' => false, 'Matrial' => $item, 'SubMatrial' => '',
        'CaddCity' => '', 'CaddDist' => '', 'FaddCity' => RECYCLER_CITIES[$city], 'FaddDist' => '',
        'ToFactory' => false, 'Homesrevice' => false, 'CompanyName' => '', 'page' => 1,
    ], JSON_UNESCAPED_UNICODE);
    $raw = postUpstream($url, $payload, 'application/json; charset=utf-8', RECYCLERS_TIMEOUT_SEC);
    if ($raw === null) {
        respondJson(502, ['ok' => false, 'msg' => '資源循環署查詢服務無回應']);
    }
    // 不轉關聯陣列，才能分辨 {} 與 []；上游以空字串表示查無資料，其他形狀一律視為異常
    $decoded = json_decode($raw);
    $list = $decoded === '' ? [] : ($decoded instanceof stdClass ? ($decoded->Factory ?? null) : null);
    if (!is_array($list)) {
        respondJson(502, ['ok' => false, 'msg' => '資源循環署查詢服務回傳格式已變更']);
    }
    $rows = [];
    foreach ($list as $f) {
        $f = $f instanceof stdClass ? get_object_vars($f) : null;
        $get = static fn(string $k): string => (is_array($f) && is_string($f[$k] ?? null)) ? trimAscii($f[$k]) : '';
        if ($get('FactoryName') === '') {
            // 缺名稱代表欄位已改，不可默默少列
            respondJson(502, ['ok' => false, 'msg' => '資源循環署查詢服務回傳格式已變更']);
        }
        $rows[] = [
            'name' => $get('FactoryName'),
            'addr' => $get('SaveAddress') !== '' ? $get('SaveAddress') : $get('DetailAddress'),
            'regno' => $get('RegistNo'),
            'items' => $get('ItemName'),
        ];
    }
    respondJson(200, [
        'ok' => true,
        'city' => RECYCLER_CITIES[$city],
        'date' => (new DateTime('now', new DateTimeZone('Asia/Taipei')))->format('Y-m-d'),
        'rows' => $rows,
    ]);
}

/** act=geocode：門牌查座標。上游查無時會回傳鄰近或同路名的其他門牌，是否同一門牌由前端比對後才採用。 */
function handleGeocode(array $keyCounts): void
{
    $addr = $_GET['addr'] ?? null;
    if (
        ($keyCounts['addr'] ?? 0) !== 1 || !is_string($addr) ||
        preg_match('/\A[\x{3400}-\x{9FFF}\x{3007}\x{25CB}0-9A-Za-z\-]{4,80}\z/u', $addr) !== 1
    ) {
        respondJson(400, ['ok' => false, 'msg' => '參數格式錯誤']);
    }
    try {
        $url = resolveUpstreamBase('GEOCODE_UPSTREAM_URL', GEOCODE_UPSTREAM_URL);
    } catch (InvalidArgumentException $e) {
        respondJson(500, ['ok' => false, 'msg' => '伺服器上游設定錯誤']);
    }
    // 上游要求 word 先做一次 URL 編碼，再以表單編碼送出
    // 明確指定 &，不受 php.ini 的 arg_separator.output 影響
    $form = http_build_query(['word' => rawurlencode($addr), 'IndexDB' => 'ADDRESS', 'feedback' => 'XML', 'mode' => 'exact'], '', '&');
    $raw = postUpstream($url, $form, 'application/x-www-form-urlencoded', UPSTREAM_TIMEOUT_SEC, 'https://maps.nlsc.gov.tw/');
    if ($raw === null) {
        respondJson(502, ['ok' => false, 'msg' => '門牌定位服務無回應']);
    }
    $items = [];
    // 查無資料時上游回傳 Java 序列化的 null（非 XML）
    if (strncmp($raw, "\xAC\xED", 2) !== 0) {
        if (preg_match('//u', $raw) !== 1 || strpos($raw, '<root') === false) {
            respondJson(502, ['ok' => false, 'msg' => '門牌定位服務回傳格式已變更']);
        }
        preg_match_all('/<CONTENT>([^<]*)<\/CONTENT>\s*<KEY>[^<]*<\/KEY>\s*<LOCATION>([0-9.]+),([0-9.]+)<\/LOCATION>/', $raw, $m, PREG_SET_ORDER);
        foreach ($m as $row) {
            $lon = parseFiniteFloat($row[2]);
            $lat = parseFiniteFloat($row[3]);
            if ($lon !== null && $lat !== null) {
                $items[] = ['name' => trimAscii($row[1]), 'lon' => $lon, 'lat' => $lat];
            }
        }
    }
    respondJson(200, ['ok' => true, 'items' => $items]);
}

// 啟動即驗證上游環境變數（若格式不符則明確拒絕，不得靜默退回正式上游）
try {
    $upstreamBase = resolveUpstreamBase();
} catch (InvalidArgumentException $e) {
    if (PHP_SAPI === 'cli') {
        fwrite(STDERR, $e->getMessage() . "\n");
        exit(1);
    }
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    error_log($e->getMessage());
    respondJson(500, ['ok' => false, 'msg' => '伺服器上游設定錯誤']);
}

if (PHP_SAPI !== 'cli') {
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
}

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
if ($method !== 'GET') {
    respondJson(405, ['ok' => false, 'msg' => '僅支援 GET 請求']);
}

// 檢查重複參數（PHP 預設 $_GET 會以最後一筆覆寫，故直接檢查 QUERY_STRING）
$keyCounts = countQueryParamKeys((string) ($_SERVER['QUERY_STRING'] ?? ''));
if (($keyCounts['act'] ?? 0) === 1 && ($_GET['act'] ?? null) === 'recyclers') {
    handleRecyclers($keyCounts);
}
if (($keyCounts['act'] ?? 0) === 1 && ($_GET['act'] ?? null) === 'geocode') {
    handleGeocode($keyCounts);
}
foreach (['act', 'office', 'sect', 'landno'] as $requiredKey) {
    if (($keyCounts[$requiredKey] ?? 0) !== 1) {
        respondJson(400, ['ok' => false, 'msg' => '參數格式錯誤']);
    }
}

// 參數白名單驗證（不得將未驗證參數拼入任意 URL）
$act = $_GET['act'] ?? null;
$office = $_GET['office'] ?? null;
$sect = $_GET['sect'] ?? null;
$landno = $_GET['landno'] ?? null;

if (
    !is_string($act) || ($act !== 'coord' && $act !== 'parcel') ||
    !is_string($office) || preg_match('/\A[A-Z]{2}\z/', $office) !== 1 ||
    !is_string($sect) || preg_match('/\A[0-9]{4}\z/', $sect) !== 1 ||
    !is_string($landno) || preg_match('/\A[0-9]{8}\z/', $landno) !== 1
) {
    respondJson(400, ['ok' => false, 'msg' => '參數格式錯誤']);
}

/**
 * 抓取上游 HTTP 本文並檢驗 UTF-8 與 JSONP 外殼。
 * 回傳 ['ok' => true, 'decoded' => mixed] 或 ['ok' => false]（應回 502）。
 */
function fetchAndDecodeUpstream(string $upstreamUrl, float $timeoutSec = UPSTREAM_TIMEOUT_SEC): array
{
    $rawBody = false;
    $httpStatus = 0;
    $effectiveTimeoutSec = max(0.1, $timeoutSec);

    if (function_exists('curl_init')) {
        $ch = curl_init($upstreamUrl);
        if ($ch !== false) {
            $chunks = [];
            $totalBytes = 0;
            $exceededLimit = false;
            $timeoutMs = max(100, (int) round($effectiveTimeoutSec * 1000));
            curl_setopt_array($ch, [
                CURLOPT_RETURNTRANSFER => false,
                CURLOPT_TIMEOUT_MS => $timeoutMs,
                CURLOPT_CONNECTTIMEOUT_MS => $timeoutMs,
                CURLOPT_FOLLOWLOCATION => false,
                CURLOPT_MAXREDIRS => 0,
                CURLOPT_HTTPHEADER => [
                    'Referer: https://maps.nlsc.gov.tw/',
                    'Accept: application/json, text/javascript, */*; q=0.01',
                ],
                CURLOPT_WRITEFUNCTION => static function ($curlHandle, string $chunk) use (&$chunks, &$totalBytes, &$exceededLimit): int {
                    $len = strlen($chunk);
                    $totalBytes += $len;
                    if ($totalBytes > MAX_UPSTREAM_BYTES) {
                        $exceededLimit = true;
                        return 0;
                    }
                    $chunks[] = $chunk;
                    return $len;
                },
            ]);
            $execOk = curl_exec($ch);
            $httpStatus = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
            $curlErr = curl_errno($ch);
            unset($ch); // PHP 8.0+ 會自動釋放 CurlHandle，且避免 PHP 8.5+ curl_close() deprecated 警告

            if ($execOk === true && $curlErr === 0 && !$exceededLimit) {
                $rawBody = implode('', $chunks);
            }
        }
    } else {
        // 使用 stream_get_meta_data()['wrapper_data'] 與總截止計時，避免 PHP 8.5+ 棄用警告及慢速滴流卡死
        $deadline = microtime(true) + $effectiveTimeoutSec;
        $context = stream_context_create([
            'http' => [
                'method' => 'GET',
                'header' => "Referer: https://maps.nlsc.gov.tw/\r\nAccept: application/json, text/javascript, */*; q=0.01\r\n",
                'timeout' => $effectiveTimeoutSec,
                'follow_location' => 0,
                'max_redirects' => 0,
                'ignore_errors' => true,
            ],
        ]);
        $fp = @fopen($upstreamUrl, 'rb', false, $context);
        if (is_resource($fp)) {
            $meta = stream_get_meta_data($fp);
            $wrapperHeaders = $meta['wrapper_data'] ?? [];
            if (is_array($wrapperHeaders)) {
                foreach ($wrapperHeaders as $hdr) {
                    if (is_string($hdr) && preg_match('/^HTTP\/\S+\s+(\d{3})\b/', $hdr, $m) === 1) {
                        $httpStatus = (int) $m[1];
                    }
                }
            }

            $chunks = [];
            $totalBytes = 0;
            $aborted = false;
            while (!feof($fp)) {
                $remaining = $deadline - microtime(true);
                if ($remaining <= 0.0) {
                    $aborted = true;
                    break;
                }
                $sec = (int) floor($remaining);
                $usec = (int) max(1000, ($remaining - $sec) * 1000000);
                stream_set_timeout($fp, $sec, $usec);
                $chunk = fread($fp, 8192);
                $readMeta = stream_get_meta_data($fp);
                if (!empty($readMeta['timed_out']) || (microtime(true) > $deadline && !feof($fp))) {
                    $aborted = true;
                    break;
                }
                if ($chunk === false) {
                    $aborted = true;
                    break;
                }
                if ($chunk !== '') {
                    $totalBytes += strlen($chunk);
                    if ($totalBytes > MAX_UPSTREAM_BYTES) {
                        $aborted = true;
                        break;
                    }
                    $chunks[] = $chunk;
                }
            }
            fclose($fp);
            if (!$aborted) {
                $rawBody = implode('', $chunks);
            }
        }
    }

    if ($rawBody === false || $httpStatus < 200 || $httpStatus >= 300) {
        return ['ok' => false];
    }

    // 整份回應須為合法 UTF-8（與 Python decode('utf-8') 契約一致）
    if (preg_match('//u', $rawBody) !== 1) {
        return ['ok' => false];
    }

    // 剝除 cb1(...) JSONP 外殼（僅修剪 ASCII 空白）
    $trimmed = trimAscii($rawBody);
    if ($trimmed === '') {
        return ['ok' => false];
    }
    if (preg_match('/\A[A-Za-z_$][A-Za-z0-9_$]*[ \t\n\r\x0b\x0c]*\(([\s\S]*)\)[ \t\n\r\x0b\x0c]*;?\z/', $trimmed, $matches) === 1) {
        $jsonText = $matches[1];
    } else {
        $jsonText = $trimmed;
    }

    // 以物件模式解碼（不傳 true），保留 JSON 陣列（array）與 JSON 物件（stdClass）之型別區分
    $decoded = json_decode($jsonText, false);
    if (json_last_error() !== JSON_ERROR_NONE) {
        return ['ok' => false];
    }

    return ['ok' => true, 'decoded' => $decoded];
}

if ($act === 'coord') {
    $upstreamUrl = $upstreamBase . '?' . http_build_query([
        'type' => '1',
        'flag' => '2',
        'office' => $office,
        'sect' => $sect,
        'landno' => $landno,
        'alpah' => '0.5f',
        'callback' => 'cb1',
    ]);

    $res = fetchAndDecodeUpstream($upstreamUrl);
    if (!$res['ok']) {
        respondJson(502, ['ok' => false, 'msg' => '上游服務無回應（HTTP 5xx）或逾時']);
    }
    $decoded = $res['decoded'];

    // 統一形狀規則：頂層必須為 array、第一元素必須為 array、record 必須為物件（stdClass）
    $record = (
        is_array($decoded) &&
        count($decoded) > 0 &&
        isset($decoded[0]) &&
        is_array($decoded[0]) &&
        count($decoded[0]) > 0 &&
        isset($decoded[0][0]) &&
        ($decoded[0][0] instanceof stdClass)
    )
        ? $decoded[0][0]
        : null;

    if ($record === null) {
        respondJson(200, ['ok' => false, 'msg' => '地號查詢無資料']);
    }

    if (property_exists($record, 'msg')) {
        if (is_string($record->msg)) {
            $msg = trimAscii(rtrim(trimAscii($record->msg), '!'));
            respondJson(200, ['ok' => false, 'msg' => $msg !== '' ? $msg : '地號查詢無資料']);
        }
        respondJson(200, ['ok' => false, 'msg' => '地號查詢無資料']);
    }

    $cx = property_exists($record, 'cx') ? parseFiniteFloat($record->cx) : null;
    $cy = property_exists($record, 'cy') ? parseFiniteFloat($record->cy) : null;

    if ($cx === null || $cy === null) {
        respondJson(200, ['ok' => false, 'msg' => '地號查詢無資料']);
    }

    respondJson(200, [
        'ok' => true,
        'cx' => $cx,
        'cy' => $cy,
        'lx' => property_exists($record, 'lx') ? parseFiniteFloat($record->lx) : null,
        'ly' => property_exists($record, 'ly') ? parseFiniteFloat($record->ly) : null,
        'rx' => property_exists($record, 'rx') ? parseFiniteFloat($record->rx) : null,
        'ry' => property_exists($record, 'ry') ? parseFiniteFloat($record->ry) : null,
    ]);
}

// act === 'parcel'：帶 imgflag=1 取得地籍圖形遮罩 base64 PNG 與定位框；
// 單一總截止 18 秒（< 前端 25 秒），最多嘗試 3 次（首次 + 2 次重試），每次間隔 1.5 秒；
// 每次上游請求逾時取 min(剩餘預算, 8 秒)，剩餘不足 2 秒即不再重試。
// cx/cy 取法（二選一）：由 imgflag=1 回傳之遮罩定位框 (lx/ly/rx/ry) 計算中心點 (lx+rx)/2, (ly+ry)/2，避免重複呼叫上游。
function sleepForParcelRetry(int $attempt, float $parcelDeadline): bool
{
    if ($attempt + 1 >= MAX_PARCEL_ATTEMPTS) {
        return false;
    }
    $remaining = $parcelDeadline - microtime(true);
    if ($remaining < PARCEL_MIN_RETRY_REMAINING_SEC) {
        return false;
    }
    usleep(PARCEL_RETRY_DELAY_USEC);
    return true;
}

$parcelUpstreamUrl = $upstreamBase . '?' . http_build_query([
    'type' => '1',
    'flag' => '2',
    'office' => $office,
    'sect' => $sect,
    'landno' => $landno,
    'alpah' => '0.5f',
    'callback' => 'cb1',
    'imgflag' => '1',
]);

$parcelDeadline = microtime(true) + PARCEL_TOTAL_BUDGET_SEC;

for ($attempt = 0; $attempt < MAX_PARCEL_ATTEMPTS; $attempt++) {
    $remaining = $parcelDeadline - microtime(true);
    if ($remaining <= 0.0) {
        respondJson(200, ['ok' => false, 'msg' => '地籍圖形產製中，請稍後再試']);
    }
    $callTimeoutSec = min($remaining, PARCEL_PER_CALL_TIMEOUT_SEC);
    $res = fetchAndDecodeUpstream($parcelUpstreamUrl, $callTimeoutSec);
    if (!$res['ok']) {
        respondJson(502, ['ok' => false, 'msg' => '上游服務無回應（HTTP 5xx）或逾時']);
    }
    $decoded = $res['decoded'];

    $firstRow = (
        is_array($decoded) &&
        count($decoded) > 0 &&
        isset($decoded[0]) &&
        is_array($decoded[0]) &&
        count($decoded[0]) > 0 &&
        isset($decoded[0][0]) &&
        ($decoded[0][0] instanceof stdClass)
    )
        ? $decoded[0][0]
        : null;

    if ($firstRow === null) {
        respondJson(200, ['ok' => false, 'msg' => '地號查詢無資料']);
    }

    if (property_exists($firstRow, 'msg')) {
        if (is_string($firstRow->msg)) {
            $msg = trimAscii(rtrim(trimAscii($firstRow->msg), '!'));
            if ($msg !== '' && strpos($msg, '影像產置中') !== false) {
                if (sleepForParcelRetry($attempt, $parcelDeadline)) {
                    continue;
                }
                respondJson(200, ['ok' => false, 'msg' => '地籍圖形產製中，請稍後再試']);
            }
            respondJson(200, ['ok' => false, 'msg' => $msg !== '' ? $msg : '地號查詢無資料']);
        }
        respondJson(200, ['ok' => false, 'msg' => '地號查詢無資料']);
    }

    $imgRecord = (isset($decoded[0][1]) && ($decoded[0][1] instanceof stdClass)) ? $decoded[0][1] : $firstRow;
    if (property_exists($imgRecord, 'msg') && is_string($imgRecord->msg) && strpos($imgRecord->msg, '影像產置中') !== false) {
        if (sleepForParcelRetry($attempt, $parcelDeadline)) {
            continue;
        }
        respondJson(200, ['ok' => false, 'msg' => '地籍圖形產製中，請稍後再試']);
    }

    $image = (property_exists($imgRecord, 'image') && is_string($imgRecord->image))
        ? trimAscii($imgRecord->image)
        : '';

    if ($image === '') {
        if (sleepForParcelRetry($attempt, $parcelDeadline)) {
            continue;
        }
        respondJson(200, ['ok' => false, 'msg' => '地籍圖形產製中，請稍後再試']);
    }

    $lx = property_exists($imgRecord, 'lx') ? parseFiniteFloat($imgRecord->lx) : null;
    $ly = property_exists($imgRecord, 'ly') ? parseFiniteFloat($imgRecord->ly) : null;
    $rx = property_exists($imgRecord, 'rx') ? parseFiniteFloat($imgRecord->rx) : null;
    $ry = property_exists($imgRecord, 'ry') ? parseFiniteFloat($imgRecord->ry) : null;

    if ($lx === null || $ly === null || $rx === null || $ry === null || $lx >= $rx || $ly >= $ry) {
        respondJson(200, ['ok' => false, 'msg' => '地號查詢無資料']);
    }

    $cx = ($lx + $rx) / 2.0;
    $cy = ($ly + $ry) / 2.0;

    respondJson(200, [
        'ok' => true,
        'cx' => $cx,
        'cy' => $cy,
        'lx' => $lx,
        'ly' => $ly,
        'rx' => $rx,
        'ry' => $ry,
        'image' => $image,
    ]);
}

respondJson(200, ['ok' => false, 'msg' => '地籍圖形產製中，請稍後再試']);
