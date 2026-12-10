/* PChome Daily Sign v20261207.01-multi — multi-account, normal daily limit.
 * 改寫自單帳號原版 pchome_signin.js，邏輯 per-account 獨立：
 * - 每個帳號有自己的 state / plan / 結果，不會互相覆蓋
 * - 每個帳號在 08:01~08:05 各自抽一個隨機分鐘，錯開執行，避免同時送出
 * - 帳號之間依序執行，中間間隔 2 秒；某帳號失敗不會中斷其他帳號
 * - 首次執行會把舊版單帳號 pchome.signin.session.v2 遷移為「帳號1」
 *
 * 設定（改這裡就好）：
 *   MAX_ACCOUNTS: 最多帳號數，目前設為 3（配合使用者現有帳號數）
 *   ACCOUNT_DELAY_MS: 帳號之間間隔，預設 2000ms
 */

const BASE = 'https://ecapi.pchome.com.tw/fsapi/marketing/signingift/v1/';

const ACCOUNTS = 'pchome.signin.accounts.v3';
const LEGACY_SESSION = 'pchome.signin.session.v2';
const STATE_PREFIX = 'pchome.signin.state.v3.';
const PLAN_PREFIX = 'pchome.signin.plan.v3.';
const RESULT = 'pchome.signin.last_result.v3';

const MAX_ACCOUNTS = 3;
const ACCOUNT_DELAY_MS = 2000;

const DAY = 86400000;
const PAGE = 'https://24h.pchome.com.tw/sign/';

function read(k) { try { return JSON.parse($persistentStore.read(k) || 'null'); } catch (_) { return null; } }
function write(k, v) { if (!$persistentStore.write(JSON.stringify(v), k)) throw new Error('STORE_ERROR'); }
function log(s) { console.log('[PChome] ' + s); }
function notify(title, detail, label) {
  $notification.post('🧧 PChome ' + (label ? label + ' ' : '') + title, '', detail, {url: PAGE});
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// Shift Taiwan local clock by the 08:00 activity boundary. Taiwan UTC+8 cancels it.
function activityDay(ms) { return Math.floor(ms / DAY); }
function dateKey(ms) { return new Date(activityDay(ms)*DAY).toISOString().slice(0,10); }

function parseDate(s, isEnd) {
  if (typeof s !== 'string') return NaN;
  s = s.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return Date.parse(s+'T08:00:00+08:00') + (isEnd ? DAY-1 : 0);
  s = s.replace(' ', 'T');
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(s)) s += '+08:00';
  return Date.parse(s);
}

function giftFor(current, now) {
  if (!current || !current.activity_id) throw new Error('ACTIVITY_MISSING');
  const start = parseDate(current.activity_star_date || current.activity_start_date, false);
  const end = parseDate(current.activity_end_date, true);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) throw new Error('ACTIVITY_DATE_INVALID');
  if (now < start || now > end) throw new Error('ACTIVITY_OUTSIDE');
  const day = activityDay(now) - activityDay(start) + 1;
  const gifts = current.activity_duration;
  if (!Array.isArray(gifts) || day < 1) throw new Error('GIFT_MISSING');
  const hasDays = gifts.some(g => g && g.day !== undefined && g.day !== null && g.day !== '');
  const matches = hasDays ? gifts.filter(g => g && Number(g.day) === day) : [gifts[day-1]];
  const gift = matches.length === 1 ? matches[0] : null;
  if (!gift || !gift.gift_id) throw new Error('GIFT_MISSING');
  return {activity_id:current.activity_id, gift_id:gift.gift_id, day, p_coin:gift.p_coin};
}

function minutes(field) {
  const out = new Set();
  for (const part of String(field || '').split(',')) {
    const m = part.match(/^(\d{1,2})(?:-(\d{1,2}))?$/);
    if (!m) return [];
    const a = +m[1], b = m[2] === undefined ? a : +m[2];
    if (a > b || b > 59) return [];
    for (let i=a;i<=b;i++) out.add(i);
  }
  return [...out].sort((a,b)=>a-b);
}

// ---- accounts ----

function readAccounts() {
  const list = read(ACCOUNTS);
  if (Array.isArray(list)) return list.filter(a => a && a.cookie && a.ua);
  return [];
}

function writeAccounts(list) { write(ACCOUNTS, list); }

// 舊版單帳號遷移：只在還沒有任何多帳號資料時做一次
function migrateLegacy() {
  const existing = read(ACCOUNTS);
  if (Array.isArray(existing) && existing.length) return existing;
  const legacy = read(LEGACY_SESSION);
  const cookie = legacy && legacy.cookie ? legacy.cookie : $persistentStore.read('pchome.signin.cookie');
  const ua = legacy && legacy.ua ? legacy.ua : $persistentStore.read('pchome.signin.ua');
  if (!cookie || !ua) return [];
  const acc = {
    id: 'acc1',
    label: '帳號1',
    cookie, ua,
    capturedAt: (legacy && legacy.capturedAt) || $persistentStore.read('pchome.signin.last_capture') || new Date().toISOString(),
    source: 'legacy',
  };
  writeAccounts([acc]);
  log('migrated legacy single session to 帳號1');
  return [acc];
}

function getAccount(id) {
  return readAccounts().find(a => a.id === id) || null;
}

function updateAccount(next) {
  const list = readAccounts();
  const i = list.findIndex(a => a.id === next.id);
  if (i < 0) throw new Error('ACCOUNT_NOT_FOUND');
  list[i] = next;
  writeAccounts(list);
  return next;
}

// 每個帳號獨立抽籤：cron 1-5 分，各帳號各自決定要在哪一分鐘跑
function scheduleAllows(now, date, manual, account) {
  if (manual) return true;
  const cron = typeof $cronexp === 'undefined' ? '' : String($cronexp).trim();
  const fields = cron.split(/\s+/);
  const list = fields.length === 5 ? minutes(fields[0]) : [];
  if (list.length < 2) return true;
  const minute = new Date(now).getMinutes();
  if (!list.includes(minute)) return false;

  const key = PLAN_PREFIX + account.id;
  let p = read(key);
  if (!p || p.date !== date || p.cron !== cron || !list.includes(p.minute)) {
    const remaining = list.filter(x => x >= minute);
    const pool = remaining.length > 1 ? remaining.slice(0,-1) : remaining;
    p = {date, cron, minute:pool[Math.floor(Math.random()*pool.length)]};
    write(key, p);
  }
  return minute >= p.minute;
}

function http(method, endpoint, s, body) {
  return new Promise((resolve,reject) => {
    const headers = {'Accept':'application/json, text/plain, */*','Content-Type':'application/json','Origin':'https://24h.pchome.com.tw','Referer':'https://24h.pchome.com.tw/','User-Agent':s.ua,'Accept-Language':'zh-TW,zh-Hant;q=0.9','Cookie':s.cookie};
    const opts = {url:BASE+endpoint,headers,timeout:8,'auto-cookie':false,'auto-redirect':false,'full-header-mode':true};
    if (body) opts.body=JSON.stringify(body);
    $httpClient[method](opts,(err,res,data)=>{
      if (err || !res) return reject(new Error('NETWORK'));
      let json=null; try { json=JSON.parse(data); } catch (_) {}
      resolve({status:Number(res.status || res.statusCode || 0),headers:res.headers,json});
    });
  });
}

function statusOf(r) { const j=r.json; return j && typeof j==='object' ? String(j.status || j.code || '') : ''; }

function headerValues(headers,name) {
  const pairs=Array.isArray(headers) ? headers.map(h=>[h.field,h.value]) : Object.entries(headers||{});
  return pairs.filter(([k])=>String(k).toLowerCase()===name).flatMap(([,v])=>Array.isArray(v)?v:[v]).filter(v=>typeof v==='string');
}

// 只更新已存在的 cookie 名稱，且只在同來源成功回應後；per-account 檢查 SESSION_CHANGED
function rotate(s, r, account) {
  if (r.status<200 || r.status>=300 || !r.json) return s;
  const oldParts=s.cookie.split(';').map(x=>x.trim()).filter(x=>x.indexOf('=')>0);
  const map=new Map(oldParts.map(x=>[x.slice(0,x.indexOf('=')),x.slice(x.indexOf('=')+1)]));
  if(map.size!==oldParts.length) return s;
  for(const line of headerValues(r.headers,'set-cookie')) {
    if(/,\s*[^;,=\s]+\s*=/.test(line)) continue;
    const parts=line.split(';').map(x=>x.trim());
    const i=parts[0].indexOf('='); if(i<1) continue;
    const n=parts[0].slice(0,i), v=parts[0].slice(i+1);
    if(!map.has(n)) continue;
    const attrs={}; for(const a of parts.slice(1)){const k=a.indexOf('=');attrs[(k<0?a:a.slice(0,k)).toLowerCase()]=k<0?'':a.slice(k+1);}
    const domain=String(attrs.domain||'ecapi.pchome.com.tw').toLowerCase().replace(/^\./,'');
    if(!['ecapi.pchome.com.tw','pchome.com.tw'].includes(domain)) continue;
    const path=attrs.path || '/fsapi/marketing/signingift/v1';
    if(!['/fsapi/marketing/signingift/v1/activity','/fsapi/marketing/signingift/v1/signin'].every(p=>p===path || p.startsWith(path.endsWith('/')?path:path+'/'))) continue;
    const expired=attrs['max-age']!==undefined ? Number(attrs['max-age'])<=0 : Number.isFinite(Date.parse(attrs.expires)) && Date.parse(attrs.expires)<=Date.now();
    if(expired || !v) map.delete(n); else map.set(n,v);
  }
  const cookie=[...map].map(([k,v])=>`${k}=${v}`).join('; ');
  if(cookie===s.cookie) return s;
  const latest=getAccount(account.id);
  if(!latest || latest.cookie!==s.cookie || latest.ua!==s.ua) throw new Error('SESSION_CHANGED');
  const next={...s,cookie,capturedAt:new Date().toISOString(),source:'server-response'};
  updateAccount(next); log(account.label + ' server cookie update saved'); return next;
}

// 單一帳號的完整流程（原版 main() 的本體，改為 per-account）
async function signinOne(account, now, date, manual) {
  const stateKey = STATE_PREFIX + account.id;
  let st=read(stateKey); if(!st || st.date!==date) st={date,attempts:0,phase:'ready'};

  function finish(phase,message,details={}) {
    write(stateKey,{...st,phase});
    const all = read(RESULT); const list = Array.isArray(all) ? all : [];
    const entry = {account:account.id, label:account.label, date, time:new Date().toISOString(), result:phase, ...details};
    write(RESULT, [...list.filter(x => !(x.account===account.id && x.date===date)), entry]);
    log(account.label + ' ' + phase);
    notify(message, details.detail||'', account.label);
    return phase;
  }

  if(['success','already','full','post_unknown','pending'].includes(st.phase)) {
    log(account.label + ' today stopped: '+st.phase);
    if(manual) notify('今日已停止執行', st.phase==='post_unknown'||st.phase==='pending'?'上次簽到結果不明，請在 App 確認，不會再自動送出。':st.phase, account.label);
    return st.phase;
  }

  if(!scheduleAllows(now,date,manual,account)) return 'waiting';

  let s=account;
  if(!s.cookie || !s.ua) {
    if(st.phase!=='auth' || manual) notify('需要重新登入','請開啟 App 簽到頁或手動簽到一次。', account.label);
    write(stateKey,{...st,phase:'auth'}); return 'auth';
  }

  if(st.phase==='auth' && st.capturedAt===s.capturedAt && !manual) return 'auth';
  if(st.phase==='rate_limited' || st.phase==='stopped') {
    if(manual) notify('今日已停止執行','請檢查 App 簽到狀態；不再自動重試。', account.label);
    return st.phase;
  }
  if(st.phase==='auth' && st.capturedAt!==s.capturedAt) st={date,attempts:0,phase:'ready'};
  if(st.attempts>=2 && !manual) return 'attempts_exceeded';

  st={...st,phase:'get',attempts:st.attempts+1,capturedAt:s.capturedAt}; write(stateKey,st);

  let a;
  try { a=await http('get','activity',s); } catch (_) { return finish('retry_get','活動查詢暫時失敗',{detail:'未送出簽到；排程內最多再試一次。'}); }

  if(a.status===401||a.status===403||(a.status>=300&&a.status<400)) { return finish('auth','登入狀態需確認',{detail:`HTTP ${a.status}；請在 App 重新登入。`}); }
  if(a.status===429){ return finish('rate_limited','伺服器限流',{detail:'HTTP 429，今日不再重試。'}); }
  if(a.status>=500){ return finish('retry_get','活動查詢暫時失敗',{detail:`HTTP ${a.status}；未送出簽到。`}); }
  if(a.status<200||a.status>=300||!a.json||!a.json.current){ return finish('stopped','活動資料異常',{detail:`HTTP ${a.status}；請在 App 確認。`}); }

  const current=a.json.current;
  if(current.current_activity_status==='BUDGETS_FULL'){ return finish('full','今日名額已滿'); }
  if(current.current_activity_status!=='IN_PROGRESS'){ return finish('stopped','活動未開放',{detail:'未送出簽到。'}); }

  let gift;
  try { gift=giftFor(current,now); s=rotate(s,a,account); } catch(e){ return finish('stopped','活動或登入資料異常',{detail:String(e.message)}); }
  if(!s.cookie){ return finish('auth','登入狀態已失效',{detail:'請開啟 App 簽到頁。'}); }

  // 重新讀一次，避免中途被其他流程改掉
  if(dateKey(Date.now())!==date || (getAccount(account.id)||{}).cookie!==s.cookie){ return finish('stopped','活動日或登入狀態已改變',{detail:'未送出簽到，請在 App 確認。'}); }

  write(stateKey,{...st,phase:'pending'});

  let b;
  try{ b=await http('post','signin',s,{activity_id:gift.activity_id,gift_id:gift.gift_id}); }
  catch(_){ return finish('post_unknown','簽到結果不明',{detail:'請求可能已送達，請在 App 確認；不再自動重送。'}); }

  const code=statusOf(b), detail=`第 ${gift.day} 天${gift.p_coin!==undefined&&gift.p_coin!==''?'｜預定 '+gift.p_coin+' P幣':''}`;
  const meta={activity_id:gift.activity_id,gift_id:gift.gift_id,http_status:b.status,detail};

  if(b.status>=200&&b.status<300&&code.toLowerCase()==='success'){ try{ rotate(s,b,account); }catch(_){ log(account.label + ' cookie update skipped'); } return finish('success','簽到成功',meta); }
  else if((b.status===400||(b.status>=200&&b.status<300))&&code==='400-004') return finish('already','今日已簽到',meta);
  else if(b.status===401||b.status===403||(b.status>=300&&b.status<400)) return finish('auth','登入狀態需確認',{detail:`HTTP ${b.status}；請開啟 App。`});
  else if(b.status===429) return finish('rate_limited','伺服器限流',{detail:'HTTP 429；不再重試。'});
  else return finish('post_unknown','簽到結果需確認',{detail:`HTTP ${b.status}；請在 App 確認，不再自動重送。`});
}

async function main() {
  const now=Date.now(), date=dateKey(now);
  const manual=(typeof $script!=='undefined' && $script.type==='generic') || (typeof $trigger!=='undefined' && ['editor','http-api','intent','button'].includes($trigger));

  const accounts = migrateLegacy();
  if (!accounts.length) {
    log('no accounts; need capture first');
    notify('需要重新登入','請開啟 App 簽到頁或手動簽到一次，以擷取 Cookie。');
    return;
  }
  if (accounts.length > MAX_ACCOUNTS) log('warning: ' + accounts.length + ' accounts, MAX_ACCOUNTS=' + MAX_ACCOUNTS);

  const results = [];
  for (let i=0; i<accounts.length; i++) {
    const account = accounts[i];
    try {
      const r = await signinOne(account, now, date, manual);
      results.push(account.label + ':' + r);
    } catch (e) {
      log(account.label + ' unexpected error: ' + String(e && e.message || e));
      // 不自動重送 POST，留給下一次排程 / 手動確認
      try { notify('執行異常','請查看 Surge 日誌或開啟 App 確認。', account.label); } catch (_) {}
      results.push(account.label + ':error');
    }
    if (i < accounts.length - 1) await sleep(ACCOUNT_DELAY_MS);
  }
  log('done: ' + results.join(', '));
}

(async()=>{ try{ await main(); }catch(_){ log('unexpected error; no automatic POST replay'); notify('執行異常','請查看 Surge 日誌或開啟 App 確認。'); }finally{ $done(); } })();
