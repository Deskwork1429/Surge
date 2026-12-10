/* PChome Daily Sign v20261207.01-multi — capture, multi-account.
 * 改寫自單帳號原版 pchome_cookie.js：
 * - 帳號存在 pchome.signin.accounts.v3 陣列裡，每個帳號 {id,label,cookie,ua,capturedAt,source}
 * - 首次擷取舊版單帳號時，會先遷移為「帳號1」
 * - 怎麼判斷是「同一個帳號更新」還是「新帳號」？
 *   原版沒有帳號 ID 可用，cookie 裡也沒有公開的穩定 ID，
 *   所以用「cookie 值重疊度」判斷：
 *     1. cookie 完全相同 → 更新該帳號
 *     2. 否則找重疊最多的帳號：相同 cookie 名稱且值也相同的數量
 *        若 >= 一半名稱（且至少 1 個相同），視為同一帳號的輪換更新
 *        （伺服器輪換通常只換 1~2 個 cookie，其他值不變）
 *     3. 都不符合 → 新增帳號（帳號2、帳號3…，到 MAX_ACCOUNTS 為止）
 *   如果你的兩個帳號 cookie 有很多共同值（例如共用裝置 cookie），
 *   而這個判斷誤判，請告訴我 cookie 名稱，我再改成用特定 cookie 當 ID。
 *
 * 設定：MAX_ACCOUNTS 目前設為 3（配合使用者現有帳號數），改這裡就好。
 * 擷取方式不變：每個帳號都要在 PChome App 裡開一次簽到頁 / 手動簽到一次，
 * 依序切換帳號、依序擷取即可。
 */

const ACCOUNTS = 'pchome.signin.accounts.v3';
const LEGACY_SESSION = 'pchome.signin.session.v2';
const MAX_ACCOUNTS = 3;

function read(k) { try { return JSON.parse($persistentStore.read(k) || 'null'); } catch (_) { return null; } }

function values(h, name) {
  const pairs = Array.isArray(h) ? h.map(x => [x.field, x.value]) : Object.entries(h || {});
  return pairs.filter(([k]) => String(k).toLowerCase() === name.toLowerCase()).flatMap(([,v]) => Array.isArray(v) ? v : [v]).filter(v => typeof v === 'string' && v.trim());
}

function cookieMap(s) {
  const map = new Map();
  for (const x of s.split(';').map(x => x.trim()).filter(x => x.indexOf('=') > 0)) {
    map.set(x.slice(0, x.indexOf('=')), x.slice(x.indexOf('=') + 1));
  }
  return map;
}
function cookies(s) { return s.split(';').map(x => x.trim()).filter(x => x.indexOf('=') > 0); }
function names(s) { return new Set(cookies(s).map(x => x.slice(0,x.indexOf('=')))); }

function readAccounts() {
  const list = read(ACCOUNTS);
  if (Array.isArray(list)) return list.filter(a => a && a.cookie && a.ua);
  return [];
}

function migrateLegacy() {
  const existing = read(ACCOUNTS);
  if (Array.isArray(existing) && existing.length) return existing;
  const legacy = read(LEGACY_SESSION);
  const cookie = legacy && legacy.cookie ? legacy.cookie : $persistentStore.read('pchome.signin.cookie');
  const ua = legacy && legacy.ua ? legacy.ua : $persistentStore.read('pchome.signin.ua');
  if (!cookie || !ua) return [];
  const acc = {
    id: 'acc1', label: '帳號1', cookie, ua,
    capturedAt: (legacy && legacy.capturedAt) || $persistentStore.read('pchome.signin.last_capture') || new Date().toISOString(),
    source: 'legacy',
  };
  $persistentStore.write(JSON.stringify([acc]), ACCOUNTS);
  return [acc];
}

// 找最像的帳號：回傳 {account, matched, total}
function bestMatch(list, newMap) {
  let best = null;
  for (const acc of list) {
    const oldMap = cookieMap(acc.cookie);
    let matched = 0;
    for (const [k, v] of newMap) if (oldMap.get(k) === v) matched++;
    const total = newMap.size;
    if (!best || matched > best.matched) best = {account: acc, matched, total};
  }
  return best;
}

try {
  const req = $request;
  const match = String(req.url || '').match(/^https:\/\/ecapi\.pchome\.com\.tw\/fsapi\/marketing\/signingift\/v1\/(activity|signin)(?:\?|$)/);
  if (!match) throw new Error('unexpected endpoint');

  const endpoint = match[1];
  const cookie = cookies(values(req.headers, 'cookie').join('; ')).join('; ');
  const ua = values(req.headers, 'user-agent')[0] || '';
  const method = String(req.method || '').toUpperCase();

  if (!cookie || !ua || !/PChome[_ /-]?APP/i.test(ua)) {
    console.log('[PChome] skip: missing cookie or PChome App UA');
  } else if ((endpoint === 'signin' && method === 'POST') || (endpoint === 'activity' && method === 'GET')) {
    const list = migrateLegacy();
    const newMap = cookieMap(cookie);
    const prevExact = list.find(a => a.cookie === cookie);

    if (prevExact) {
      // 同帳號、cookie 沒變：只更新 ua / 時間
      prevExact.ua = ua;
      prevExact.capturedAt = new Date().toISOString();
      prevExact.source = endpoint;
      $persistentStore.write(JSON.stringify(list), ACCOUNTS);
      console.log(`[PChome] ${endpoint}: ${prevExact.label} unchanged`);
    } else {
      const best = list.length ? bestMatch(list, newMap) : null;
      const isSameAccount = best && best.matched >= 1 && best.matched * 2 >= best.total;

      if (isSameAccount) {
        const acc = best.account;
        const oldNames = names(acc.cookie), newNames = names(cookie);
        // 原版保護：activity 的 cookie 若比舊的少名稱，不用不完整的覆蓋舊的
        if (endpoint === 'activity' && [...oldNames].some(n => !newNames.has(n))) {
          console.log(`[PChome] ${acc.label} activity cookie incomplete; retained previous session`);
        } else {
          acc.cookie = cookie; acc.ua = ua;
          acc.capturedAt = new Date().toISOString(); acc.source = endpoint;
          $persistentStore.write(JSON.stringify(list), ACCOUNTS);
          console.log(`[PChome] ${endpoint}: ${acc.label} updated (${newMap.size} cookie names, ${best.matched}/${best.total} unchanged)`);
          $notification.post(`🧧 PChome ${acc.label} 登入狀態已更新`, `來源：${endpoint}`, 'Cookie 已儲存於 Surge 本機；不代表伺服器已驗證登入。');
        }
      } else {
        // 新帳號
        if (list.length >= MAX_ACCOUNTS) {
          console.log(`[PChome] max accounts (${MAX_ACCOUNTS}) reached; new cookie ignored`);
          $notification.post('🧧 PChome 帳號已達上限', `最多 ${MAX_ACCOUNTS} 個帳號`, '請先刪除舊帳號，或把 pchome_cookie_multi.js 的 MAX_ACCOUNTS 改大。');
        } else {
          const n = list.length + 1;
          const acc = {
            id: 'acc' + n,
            label: '帳號' + n,
            cookie, ua,
            capturedAt: new Date().toISOString(),
            source: endpoint,
          };
          list.push(acc);
          $persistentStore.write(JSON.stringify(list), ACCOUNTS);
          console.log(`[PChome] ${endpoint}: new ${acc.label} added (${newMap.size} cookie names)`);
          $notification.post(`🧧 PChome ${acc.label} 登入狀態已擷取`, `來源：${endpoint}，目前共 ${list.length} 個帳號`, 'Cookie 已儲存於 Surge 本機；不代表伺服器已驗證登入。');
        }
      }
    }
  }
} catch (_) { console.log('[PChome] capture failed; request unchanged'); }
finally { $done({}); }
