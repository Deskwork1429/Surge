/* PChome Daily Sign — 匯出已擷取的 Cookie（在「有 cookie 的那支手機」上跑）
 * 用途：cookie 存在不同手機的 Surge $persistentStore 裡，Surge 不會跨裝置同步，
 * 所以要在每支手機上各跑一次，把那支手機的 cookie 拿出來，再貼到主手機的 Seed 腳本。
 *
 * 會讀的 key（有哪個讀哪個）：
 *   pchome.signin.accounts.v3   多帳號版
 *   pchome.signin.session.v2    舊版單帳號（JSON，含 cookie / ua / capturedAt）
 *   pchome.signin.cookie        舊版 legacy cookie
 *   pchome.signin.ua            舊版 legacy UA
 *
 * 拿出來的方法（二選一，建議用方法 A）：
 *
 * 方法 A — 看 Surge 日誌複製（不用經過任何第三方伺服器，最安全）：
 *   1. 在這支手機的 Surge 手動跑一次這個腳本。
 *   2. 到 Surge 的腳本日誌 / Logbook 看 console.log 印出的那一行完整 JSON。
 *   3. 長按複製，AirDrop / iMessage / 備忘錄傳給自己，再貼到主手機的
 *      pchome_seed_multi.js 的 SEED_ACCOUNTS 裡。
 *   注意：通知欄只會顯示摘要，不會顯示完整 cookie，cookie 只在日誌裡。
 *   日誌裡除了原始匯出（export），還有一行可以直接貼進 Seed 的
 *   seed_accounts：那是已經整理成 {label, cookie, ua} 的陣列，
 *   直接貼進 SEED_ACCOUNTS 就好，不要把整段 export JSON 當成 cookie 貼進去
 *   （export 裡的 session_v2 本身還是一層 JSON 字串，直接貼會匯入失敗）。
 *
 * 方法 B — POST 到你自己的接收端（只有在你有私人接收端時用）：
 *   1. 先開一個你自己能控制的接收端，例如 webhook.site 的臨時網址、
 *      或你自己的伺服器，取得 URL。
 *   2. 把下面 EXPORT_URL 換成那個 URL，再跑一次腳本。
 *   3. 到接收端複製收到的 JSON。
 *   4. 用完立刻刪掉那個接收端 / 連結，不要把 cookie 留在公開的地方。
 *   不要用公開的 Pastebin、不要把 URL / 收到的內容傳給別人。
 */

const EXPORT_URL = ''; // 方法 B 才填，例如 'https://webhook.site/xxxx-xxxx'

function readRaw(k) { try { return $persistentStore.read(k); } catch (_) { return null; } }

try {
  const out = {
    accounts_v3: readRaw('pchome.signin.accounts.v3'),
    session_v2: readRaw('pchome.signin.session.v2'),
    legacy_cookie: readRaw('pchome.signin.cookie'),
    legacy_ua: readRaw('pchome.signin.ua'),
  };

  const found = Object.entries(out).filter(([, v]) => v).map(([k]) => k);
  const json = JSON.stringify(out);
  console.log('[PChome] export: ' + json);
  console.log('[PChome] export found keys: ' + (found.join(', ') || 'none'));

  // 整理成可以直接貼進 pchome_seed_multi.js 的 SEED_ACCOUNTS 的格式：
  // {label, cookie, ua}。session_v2 本身是一層 JSON 字串，這裡先解開，
  // 免得使用者把整段 export JSON 當成 cookie 貼進 Seed 而匯入失敗。
  function parseSession(raw) {
    try { const o = JSON.parse(raw); return (o && o.cookie && o.ua) ? {cookie: o.cookie, ua: o.ua} : null; }
    catch (_) { return null; }
  }
  const seedAccounts = [];
  const pushSeed = (label, cookie, ua) => {
    if (!cookie || !ua) return;
    if (seedAccounts.some(a => a.cookie === cookie)) return; // 同一個 cookie 不重複
    seedAccounts.push({label, cookie, ua});
  };
  try {
    const arr = JSON.parse(out.accounts_v3 || 'null');
    if (Array.isArray(arr)) arr.forEach((a, i) => pushSeed((a && a.label) || ('帳號' + (i + 1)), a && a.cookie, a && a.ua));
  } catch (_) {}
  const s2 = parseSession(out.session_v2);
  if (s2) pushSeed('帳號1', s2.cookie, s2.ua);
  pushSeed('帳號1', out.legacy_cookie, out.legacy_ua);
  console.log('[PChome] seed_accounts: ' + JSON.stringify(seedAccounts));
  if (seedAccounts.length) {
    console.log('[PChome] seed snippet (paste into SEED_ACCOUNTS):\n' +
      seedAccounts.map(a => '  { label: ' + JSON.stringify(a.label) + ', cookie: ' + JSON.stringify(a.cookie) + ', ua: ' + JSON.stringify(a.ua) + ' },').join('\n'));
  }

  if (!found.length) {
    $notification.post('🧧 PChome 沒有找到已擷取的 Cookie', '', '這支手機的 $persistentStore 裡沒有 pchome.signin.session.v2 / accounts.v3。請確認模組有安裝、且有在 App 開過簽到頁。');
  } else {
    $notification.post('🧧 PChome Cookie 已匯出到日誌', '找到：' + found.join(', ') + '，可直接貼進 Seed 的帳號：' + seedAccounts.length + ' 個', '請到 Surge 日誌複製 seed_accounts 那一行，再傳到主手機。不要把完整內容截圖傳到公開的地方。');
  }

  if (EXPORT_URL) {
    $httpClient.post({url: EXPORT_URL, headers: {'Content-Type': 'application/json'}, body: json, timeout: 10}, (err, res) => {
      console.log('[PChome] export POST: ' + (err ? String(err) : ('HTTP ' + res.status)));
      $done();
    });
    // 等 POST 回來才 $done，上面 callback 會處理；這裡不先 $done()
    return;
  }
} catch (e) {
  console.log('[PChome] export failed: ' + String(e && e.message || e));
  $notification.post('🧧 PChome 匯出失敗', '', '請查看 Surge 日誌。');
}
$done();
