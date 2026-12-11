/* PChome Daily Sign — 多帳號預先匯入工具（只跑一次就好）
 * 用途：你手上已經有 2 個帳號的 cookie / UA，不想再進 App 重新擷取時用。
 *
 * 用法：
 *   1. 把下面 SEED_ACCOUNTS 裡的 cookie 和 ua 換成你自己的。
 *      cookie 是 App 擷取到的那一整串，格式像：
 *        "aaa=xxx; bbb=yyy; ccc=zzz"
 *      ua 是 PChome App 的 User-Agent，格式像：
 *        "PChomeAPP/...."（擷取腳本只接受含 PChome APP 的 UA，簽到也需要它）
 *      label 可以自己改，方便在通知裡分辨，例如 "主帳號"、"小號"。
 *      不想匯入的就留空字串，那一筆會被跳過。
 *   2. 在 Surge 手動跑一次這個腳本（type=generic）。
 *      它會寫入 pchome.signin.accounts.v3，之後定時簽到就會用這份資料。
 *   3. 匯入成功後，立刻把這個檔案裡的 cookie 改回空字串 / 刪掉這個檔案，
 *      不要把含真實 cookie 的檔案留在 GitHub / Gist 上公開。
 *
 * 判斷邏輯和擷取腳本相同：
 *   cookie 完全相同 → 更新該帳號
 *   一半以上 cookie 值相同 → 視為同一帳號輪換更新
 *   都不符合 → 新增帳號（上限 MAX_ACCOUNTS，目前 4 個）
 */

const ACCOUNTS = 'pchome.signin.accounts.v3';
const LEGACY_SESSION = 'pchome.signin.session.v2';
const MAX_ACCOUNTS = 4;

// ===== 在這裡填，填完跑一次就好 =====
const SEED_ACCOUNTS = [
  { label: '帳號1', cookie: '', ua: '' },
  { label: '帳號2', cookie: '', ua: '' },
  // { label: '帳號3', cookie: '', ua: '' },
  // { label: '帳號4', cookie: '', ua: '' },
];
// ===== 填到這裡為止 =====

function read(k) { try { return JSON.parse($persistentStore.read(k) || 'null'); } catch (_) { return null; } }

function cookieMap(s) {
  const map = new Map();
  for (const x of String(s || '').split(';').map(x => x.trim()).filter(x => x.indexOf('=') > 0)) {
    map.set(x.slice(0, x.indexOf('=')), x.slice(x.indexOf('=') + 1));
  }
  return map;
}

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

function bestMatch(list, newMap) {
  let best = null;
  for (const acc of list) {
    const oldMap = cookieMap(acc.cookie);
    let matched = 0;
    for (const [k, v] of newMap) if (oldMap.get(k) === v) matched++;
    if (!best || matched > best.matched) best = {account: acc, matched, total: newMap.size};
  }
  return best;
}

try {
  const list = migrateLegacy();
  let added = 0, updated = 0, skipped = 0;
  const messages = [];

  for (const seed of SEED_ACCOUNTS) {
    const cookie = String(seed.cookie || '').trim();
    const ua = String(seed.ua || '').trim();
    const label = String(seed.label || '').trim();
    if (!cookie || !ua) { skipped++; continue; }
    if (cookie.indexOf('=') < 0) {
      messages.push((label || '未命名') + '：cookie 格式不對，已跳過');
      skipped++; continue;
    }
    if (!/PChome[_ /-]?APP/i.test(ua)) {
      console.log('[PChome] warning: ' + (label || 'seed') + ' UA 不是 PChome App，簽到可能失敗');
    }

    const newMap = cookieMap(cookie);
    const exact = list.find(a => a.cookie === cookie);
    if (exact) {
      exact.ua = ua; exact.capturedAt = new Date().toISOString(); exact.source = 'seed';
      if (label) exact.label = label;
      updated++; messages.push(exact.label + '：已更新');
      continue;
    }

    const best = list.length ? bestMatch(list, newMap) : null;
    const isSame = best && best.matched >= 1 && best.matched * 2 >= best.total;
    if (isSame) {
      const acc = best.account;
      acc.cookie = cookie; acc.ua = ua;
      acc.capturedAt = new Date().toISOString(); acc.source = 'seed';
      if (label) acc.label = label;
      updated++; messages.push(acc.label + '：已更新（輪換）');
      continue;
    }

    if (list.length >= MAX_ACCOUNTS) {
      messages.push((label || '新帳號') + '：已達上限 ' + MAX_ACCOUNTS + ' 個，未匯入');
      skipped++; continue;
    }
    const n = list.length + 1;
    list.push({
      id: 'acc' + n,
      label: label || '帳號' + n,
      cookie, ua,
      capturedAt: new Date().toISOString(),
      source: 'seed',
    });
    added++; messages.push((label || '帳號' + n) + '：已新增');
  }

  $persistentStore.write(JSON.stringify(list), ACCOUNTS);
  const summary = `新增 ${added} 個，更新 ${updated} 個，跳過 ${skipped} 個；目前共 ${list.length} 個帳號`;
  console.log('[PChome] seed: ' + summary + ' — ' + messages.join('；'));
  $notification.post('🧧 PChome 帳號已匯入', summary, messages.join('\n') || '請確認 cookie / UA 已填入 SEED_ACCOUNTS。');
  if (!added && !updated) {
    $notification.post('🧧 PChome 沒有匯入任何帳號', '', '請先在 pchome_seed_multi.js 的 SEED_ACCOUNTS 填入 cookie 和 UA，再手動跑一次。');
  }
} catch (e) {
  console.log('[PChome] seed failed: ' + String(e && e.message || e));
  $notification.post('🧧 PChome 匯入失敗', '', '請查看 Surge 日誌。');
} finally { $done(); }
