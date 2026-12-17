// Tự kiểm tra từng nhóm quảng cáo Facebook theo quy tắc, tự tắt nhóm và gửi thông báo về điện thoại qua ntfy.
// Chạy bởi GitHub Actions. Cần 3 secret: FB_TOKEN, FB_ACCOUNT, NTFY_TOPIC.
// Không in tên camp hay token ra log (log của repo công khai ai cũng xem được).
import fs from 'node:fs';

const API = 'https://graph.facebook.com/v23.0';
const { FB_TOKEN, FB_ACCOUNT, NTFY_TOPIC } = process.env;
const DRY = process.env.DRY_RUN === 'true';
const CFG = JSON.parse(fs.readFileSync(new URL('./rules.json', import.meta.url)));
const STATE_FILE = new URL('./.state.json', import.meta.url);
let state = {};
try { state = JSON.parse(fs.readFileSync(STATE_FILE)); } catch {}
const vnDay = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date());
const DAY = vnDay();
for (const k in state) if (state[k] !== DAY) delete state[k];   // chỉ nhớ trong ngày
const saveState = () => fs.writeFileSync(STATE_FILE, JSON.stringify(state));

const money = v => new Intl.NumberFormat('vi-VN').format(Math.round(v)) + 'đ';
const dec = (v, d = 1) => v.toLocaleString('vi-VN', { maximumFractionDigits: d });

const sleep = ms => new Promise(r => setTimeout(r, ms));
// gửi thông báo; ntfy báo quá tải (429) thì đợi rồi gửi lại. Trả về true nếu gửi được.
async function push(title, message, priority = 4, tags = []) {
  if (!NTFY_TOPIC) { console.log('Thiếu NTFY_TOPIC, không gửi được thông báo'); return false; }
  for (let i = 0; i < 5; i++) {
    const r = await fetch('https://ntfy.sh/', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: NTFY_TOPIC, title, message, priority, tags,
        click: 'https://hoangmanhcuong22012002-oss.github.io/quang-cao/' })
    }).catch(() => null);
    if (r && r.ok) { await sleep(1500); return true; }
    console.log('Gửi ntfy lỗi', r ? r.status : 'mạng', '- thử lại');
    await sleep(r && r.status === 429 ? 15000 : 3000);
  }
  return false;
}
async function pushOnce(key, ...a) { if (state[key]) return; if (await push(...a)) state[key] = DAY; }

class FbError extends Error { constructor(e) { super(e.message); this.code = e.code; } }
async function fb(url, opts) {
  const r = await fetch(url, opts); const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new FbError(j.error || { message: 'HTTP ' + r.status });
  return j;
}

// ---- giống hệt logic trong index.html ----
const GOALS = { msg: 'tin nhắn', sale: 'đơn', lead: 'khách', traffic: 'lượt vào', eng: 'tương tác', aware: '1.000 người thấy' };
const ACT_KEYS = { msg: ['onsite_conversion.messaging_conversation_started_7d'], sale: ['omni_purchase', 'purchase', 'offsite_conversion.fb_pixel_purchase'], lead: ['lead', 'onsite_conversion.lead_grouped', 'offsite_conversion.fb_pixel_lead'], traffic: ['landing_page_view', 'link_click'], eng: ['post_engagement'] };
function goalOf(obj, A) {
  obj = String(obj || '');
  if (/SALES|CONVERSIONS|CATALOG/.test(obj)) return 'sale';
  if (/LEAD/.test(obj)) return 'lead';
  if (/TRAFFIC|LINK_CLICKS/.test(obj)) return 'traffic';
  if (/AWARENESS|REACH|VIDEO_VIEWS/.test(obj)) return 'aware';
  if (A['onsite_conversion.messaging_conversation_started_7d'] != null || /MESSAGES/.test(obj)) return 'msg';
  return 'eng';
}
function toCamp(x) {
  const ins = (x.insights && x.insights.data && x.insights.data[0]) || {};
  const A = {}; (ins.actions || []).forEach(a => A[a.action_type] = +a.value);
  const dests = ((x.adsets && x.adsets.data) || []).map(a => a.destination_type || '');
  let goal = goalOf(x.objective, A);
  if ((goal === 'msg' || dests.some(d => /MESSENG|WHATSAPP|INSTAGRAM_DIRECT|MESSAGING/.test(d))) && goal === 'eng') goal = 'msg';
  let results = 0;
  if (goal === 'aware') results = (+ins.reach || 0) / 1000;
  else for (const k of ACT_KEYS[goal]) { if (A[k] != null) { results = A[k]; break; } }
  return { id: x.id, name: x.name, goal, spend: +ins.spend || 0, imp: +ins.impressions || 0, clk: +ins.inline_link_clicks || 0,
    results, msgs: A['onsite_conversion.messaging_conversation_started_7d'] || 0 };
}
const calc = c => ({ cpr: c.results > 0 ? c.spend / c.results : null, waste: c.results > 0 ? 0 : c.spend,
  nomess: c.msgs > 0 ? 0 : c.spend, ctr: c.imp > 0 ? c.clk / c.imp * 100 : null });
const groupOf = c => String(c.name || '').normalize('NFC').toLowerCase().includes('nấm') ? 'nam' : 'dl';
function reason(c, r, v) {
  const g = GOALS[c.goal];
  if (r.metric === 'nomess') return `Đã chi ${money(v)} mà chưa có tin nhắn nào (mức của bạn: ${money(r.value)}).`;
  if (r.metric === 'waste') return `Đã chi ${money(v)} nhưng chưa có ${g} nào (mức của bạn: ${money(r.value)}).`;
  if (r.metric === 'cpr') return `Mỗi ${g} tốn ${money(v)}, đắt hơn mức ${money(r.value)}. Đã chi ${money(c.spend)} cho ${dec(c.results, 0)} ${g}.`;
  if (r.metric === 'ctr') return `Chỉ ${dec(v, 2)}% người xem bấm vào (mức của bạn: ${dec(r.value, 2)}%). Nên thay mẫu quảng cáo mới.`;
  return `${r.metric}: ${v}`;
}
function hits(list) {
  const out = [];
  for (const c of list) {
    if (c.goal === 'aware') continue;
    const m = calc(c), RS = CFG.rulesets[groupOf(c)] || [];
    for (const r of RS) {
      if (!r.on || (r.action !== 'pause' && r.action !== 'note')) continue;
      const v = m[r.metric]; if (v == null) continue;
      if (r.metric === 'waste' && c.results > 0) continue;
      if (r.metric === 'nomess' && (c.goal !== 'msg' || c.msgs > 0)) continue;
      if (r.metric === 'waste' && c.goal === 'msg' && RS.some(x => x.id === 'nomess' && x.on)) continue;
      if (!(r.op === 'gt' ? v > r.value : v < r.value)) continue;
      out.push({ c, r, why: reason(c, r, v), short: r.metric === 'ctr' ? `CTR ${dec(v, 2)}% (dưới ${dec(r.value, 2)}%)` : reason(c, r, v) });
    }
  }
  return out.sort((a, b) => (a.r.action === 'pause' ? 0 : 1) - (b.r.action === 'pause' ? 0 : 1));
}

// ---- lọc theo tên camp (không phân biệt hoa thường, có dấu hay không) ----
const plain = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();
const NF = CFG.nameFilter || {};
const INC = (NF.include || []).map(plain).filter(Boolean), EXC = (NF.exclude || []).map(plain).filter(Boolean);
const nameOk = n => { const p = plain(n); return (!INC.length || INC.some(k => p.includes(k))) && !EXC.some(k => p.includes(k)); };

// ---- danh sách tài khoản quảng cáo cần kiểm tra ----
async function accounts() {
  const want = CFG.accounts;
  if (Array.isArray(want) && want.length) return want.map(id => ({ id: String(id).replace(/^act_/, ''), name: '' }));
  if (want === 'all') {
    let url = `${API}/me/adaccounts?` + new URLSearchParams({ fields: 'name,account_id,account_status', limit: '200', access_token: FB_TOKEN });
    let rows = [];
    while (url && rows.length < 500) { const j = await fb(url); rows = rows.concat(j.data || []); url = j.paging && j.paging.next; }
    const active = rows.filter(a => a.account_status === 1).map(a => ({ id: a.account_id, name: a.name || a.account_id }));
    if (active.length) return active;
  }
  return String(FB_ACCOUNT || '').split(',').map(s => s.trim().replace(/^act_/, '')).filter(Boolean).map(id => ({ id, name: '' }));
}

async function main() {
  if (!FB_TOKEN) throw new Error('Thiếu secret FB_TOKEN');
  if (DRY) await push('Thử thông báo', 'Trợ lý quảng cáo đã kết nối được với điện thoại của bạn.', 3, ['white_check_mark']);
  const acts = await accounts();
  if (!acts.length) throw new Error('Không tìm thấy tài khoản quảng cáo nào đang hoạt động');
  const multi = acts.length > 1;
  let checked = 0, paused = 0, notes = 0, failed = 0;
  const noteList = [];   // gom các camp cần xem lại để gửi 1 thông báo tổng
  for (const { id: act, name: accName } of acts) {
   try {
    // theo dõi từng NHÓM QUẢNG CÁO (ad set), không phải cả chiến dịch
    const fields = `id,name,status,effective_status,destination_type,campaign{name,objective,status},insights.date_preset(${CFG.datePreset || 'today'}){spend,impressions,reach,inline_link_clicks,actions}`;
    let url = `${API}/act_${act}/adsets?` + new URLSearchParams({ fields, limit: '200', effective_status: JSON.stringify(['ACTIVE']), access_token: FB_TOKEN });
    let rows = [];
    while (url && rows.length < 2000) { const j = await fb(url); rows = rows.concat(j.data || []); url = j.paging && j.paging.next; }
    const camps = rows
      .filter(x => x.status === 'ACTIVE' && (!x.campaign || x.campaign.status === 'ACTIVE') && !['DELETED', 'ARCHIVED'].includes(x.effective_status))
      .map(x => toCamp({ ...x, name: `${(x.campaign && x.campaign.name) || ''} › ${x.name}`, objective: x.campaign && x.campaign.objective, adsets: { data: [{ destination_type: x.destination_type }] } }))
      .filter(c => nameOk(c.name));
    const tag = multi && accName ? `[${accName}] ` : '';
    checked += camps.length;
    const done = new Set();
    for (const h of hits(camps)) {
      if (done.has(h.c.id)) continue;
      if (h.r.action === 'note') {
        const key = 'n2:' + h.c.id + ':' + h.r.id;
        if (state[key]) continue;
        noteList.push({ key, line: `• ${tag}${h.c.name}: ${h.short}` });
        continue;
      }
      done.add(h.c.id);
      if (DRY) { await push('[Chạy thử] Sẽ tắt nhóm QC', `${tag}${h.c.name}\n${h.why}`, 4, ['test_tube']); continue; }
      try {
        await fb(`${API}/${h.c.id}`, { method: 'POST', body: new URLSearchParams({ status: 'PAUSED', access_token: FB_TOKEN }) });
        paused++;
        await push('Đã tự tắt nhóm quảng cáo', `${tag}${h.c.name}\n${h.why}`, 5, ['stop_sign']);
      } catch (e) {
        await push('Không tắt được nhóm quảng cáo', `${tag}${h.c.name}\n${h.why}\nFacebook báo lỗi: ${e.message}`, 5, ['warning']);
      }
    }
   } catch (e) {
    // lỗi token thì dừng hẳn; lỗi riêng 1 tài khoản thì báo rồi kiểm tra tiếp tài khoản khác
    if (e.code === 190 || e.code === 102 || acts.length === 1) throw e;
    failed++;
    await pushOnce('err:acc:' + act, 'Không kiểm tra được 1 tài khoản', `${accName || act}: ${String(e.message).slice(0, 200)}`, 3, ['warning']);
   }
  }
  if (noteList.length) {
    let msg = '', used = [];
    for (const n of noteList) { if ((msg + n.line).length > 3500) break; msg += (msg ? '\n' : '') + n.line; used.push(n); }
    const more = noteList.length - used.length;
    if (more) msg += `\n… và ${more} nhóm khác (sẽ báo ở lần sau)`;
    if (await push(`${noteList.length} nhóm QC cần xem lại${DRY ? ' [chạy thử]' : ''}`, msg, 3, ['eyes'])) { if (!DRY) used.forEach(n => state[n.key] = DAY); notes = used.length; }
  }
  console.log(`Đã kiểm tra ${acts.length} tài khoản, ${checked} nhóm quảng cáo, tắt ${paused}, nhắc ${notes}, lỗi ${failed}${DRY ? ' (chạy thử)' : ''}`);
}

try { await main(); }
catch (e) {
  console.log('Lỗi:', e.code || '', e instanceof FbError ? 'Facebook' : e.message);
  if (e.code === 190 || e.code === 102)
    await pushOnce('err:token', 'Token Facebook đã hết hạn', 'Máy chủ không kiểm tra camp được nữa. Hãy tạo token mới và cập nhật secret FB_TOKEN trên GitHub.', 5, ['warning']);
  else if (![4, 17, 80004].includes(e.code))
    await pushOnce('err:other', 'Tự kiểm tra camp bị lỗi', String(e.message).slice(0, 300), 4, ['warning']);
  process.exitCode = 1;
} finally { saveState(); }
