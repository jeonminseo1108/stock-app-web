import { SUPABASE_KEY, SUPABASE_URL, VAPID_PUBLIC_KEY } from './config.js';
import { scalePoints } from './chart.js';
import { buyState, dayCount, gain, isOpenDay, lastDay, position } from './position.js';
import { priceStalled, summarize } from './stats.js';

const db = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);
const $ = (id) => document.getElementById(id);
const worker = navigator.serviceWorker?.register('./sw.js', { type: 'module' });
let data = null, loadedAt = 0;

// 추천과 뉴스 글은 HTML로 해석하지 않는다. 글자는 항상 글자로만 넣는다.
function fill(el, props, children) {
  for (const [k, v] of Object.entries(props ?? {}))
    if (k.startsWith('on')) el[k] = v; else if (v !== undefined && v !== false) el.setAttribute(k, v === true ? '' : v);
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}
const h = (tag, props, ...children) => fill(document.createElement(tag), props, children);
const s = (tag, props, ...children) => fill(document.createElementNS('http://www.w3.org/2000/svg', tag), props, children);

const won = (n) => `${Math.round(n).toLocaleString('ko-KR')}원`;
const signed = (n) => `${Math.round(n) > 0 ? '+' : ''}${won(n)}`;
const tone = (n) => (n > 0 ? 'up' : n < 0 ? 'down' : '');
const day = (date) => `${+date.slice(5, 7)}월 ${+date.slice(8, 10)}일`;
const kst = (t = Date.now()) => new Date(new Date(t).getTime() + 9 * 3600e3).toISOString().slice(0, 16);
const range = (p) => (p.buyLow === null ? `${won(p.buyHigh)} 이하` : `${p.buyLow.toLocaleString('ko-KR')}~${won(p.buyHigh)}`);
const STATE = { in: '살 구간 안이에요', above: '살 구간보다 비싸요', skip: '너무 올라서 사지 않아요', below: '살 구간보다 싸요', broken: '손절가 아래라 사지 않아요' };

async function get(query) {
  const { data: rows, error } = await query;
  if (error) throw error;
  return rows;
}

// ---------- 불러오기 ----------
async function load() {
  // shortcut: 매매 기록은 1000건까지 읽는다. 그보다 많아지면 나눠 읽는다.
  const [runs, trades, holidays, rates, sims] = await Promise.all([
    get(db.from('runs').select('*').not('finished_at', 'is', null).order('trade_date', { ascending: false }).limit(1)),
    get(db.from('trades').select('*').order('traded_at')),
    get(db.from('market_holidays').select('date')),
    get(db.from('cost_rates').select('*').lte('from_date', kst().slice(0, 10)).order('from_date')),
    // shortcut: 최근 추천 1000건까지 채점에 넣는다.
    get(db.from('sim_trades').select('*, recommendations(name,market,horizon,first_date)').order('rec_id', { ascending: false })),
  ]);
  const traded = [...new Set(trades.map((t) => t.rec_id))];
  const recs = await get(db.from('recommendations').select('*, rec_versions(*)')
    .or(`status.eq.active${traded.length ? `,id.in.(${traded})` : ''}`));
  const days = new Set(holidays.map((x) => x.date));
  // shortcut: 지난 손익에도 지금 비용률을 쓴다. 비용률이 바뀌면 판 날짜의 값으로 고친다.
  const cost = Object.fromEntries(rates.map((r) => [r.market, { fee: +r.fee, sellTax: +r.sell_tax, slip: +r.slip }]));
  const run = runs[0] ?? null;
  const items = recs.map((r) => {
    const versions = r.rec_versions.sort((a, b) => (a.trade_date < b.trade_date ? 1 : -1));
    const own = trades.filter((t) => t.rec_id === r.id).map((t) => ({ ...t, price: +t.price }));
    const pos = position(own, cost[r.market]);
    return { ...r, versions, now: versions[0], before: versions[1], trades: own, pos, cost: cost[r.market],
      bought: versions.find((v) => v.id === pos.lot?.version_id) };
  });
  const held = items.filter((x) => x.pos.qty > 0);
  const heldCodes = new Set(held.map((x) => x.code));
  const top = items.filter((x) => x.status === 'active' && !x.hidden && !heldCodes.has(x.code) &&
    x.now?.trade_date === run?.trade_date && x.now?.action === 'buy' && x.now.rank).sort((a, b) => a.now.rank - b.now.rank);
  const sold = items.filter((x) => x.trades.length && !x.pos.qty);

  const since = kst(Date.now() - 95 * 86400e3).slice(0, 10);
  await Promise.all([...new Set([...top, ...held, ...sold].map((x) => x.code))].map(async (code) => {
    const [bars, minute] = await Promise.all([
      get(db.from('daily_bars').select('date,close').eq('code', code).gte('date', since).order('date')),
      get(db.from('minute_bars').select('t,close').eq('code', code).order('t', { ascending: false }).limit(1)),
    ]);
    const last = bars.at(-1), live = minute[0];
    const price = live && (!last || kst(live.t).slice(0, 10) > last.date)
      ? { value: live.close, t: live.t, at: `${day(kst(live.t))} ${kst(live.t).slice(11)}` }
      : last ? { value: last.close, at: `${day(last.date)} 종가` } : null;
    for (const x of items) if (x.code === code) Object.assign(x, { closes: bars.map((b) => b.close), price });
  }));
  const scored = sims.map((x) => ({ ...x.recommendations, ...x.state, id: x.rec_id, indexReturn: x.index_return === null ? null : +x.index_return }));
  data = { run, days, top, held, sold, items, scored, cost };
  loadedAt = Date.now();
}

// ---------- 그림 ----------
function rail(plan, price) {
  const lo = Math.min(plan.stop, price ?? plan.stop), hi = Math.max(plan.target, price ?? plan.target);
  const at = (n) => ((n - lo) / (hi - lo)) * 100;
  const low = plan.buyLow ?? plan.stop;
  const zone = h('i'), mark = h('b');
  zone.style.left = `${at(low)}%`;
  zone.style.width = `${at(plan.buyHigh) - at(low)}%`;
  mark.style.left = `${at(price)}%`;
  return h('div', { 'aria-hidden': 'true' },
    h('div', { class: 'rail' }, zone, price && mark),
    h('div', { class: 'ends' }, h('span', { class: 'down' }, `손절 ${won(plan.stop)}`), h('span', { class: 'up' }, `목표 ${won(plan.target)}`)));
}

function chart({ name, closes }, plan) {
  if (!closes || closes.length < 2) return h('p', { class: 'quiet' }, '그래프를 그릴 시세가 아직 없습니다.');
  const W = 360, H = 200, plot = 268, pad = 12;
  const lo = Math.min(plan.stop, ...closes), hi = Math.max(plan.target, ...closes);
  const y = (n) => pad + scalePoints([n], 0, H - 2 * pad, lo, hi)[0][1];
  const low = plan.buyLow ?? plan.stop;
  const labels = [[plan.target, `목표 ${plan.target.toLocaleString()}`, 'var(--up)'], [(low + plan.buyHigh) / 2, '살 구간', 'var(--zone)'], [plan.stop, `손절 ${plan.stop.toLocaleString()}`, 'var(--down)']];
  let last = -Infinity;
  const text = labels.map(([n, t, color]) => {
    last = Math.min(Math.max(y(n) + 4, last + 15), H - 2);
    return s('text', { x: plot + 6, y: last, fill: color, 'font-size': 12 }, t);
  });
  return s('svg', { class: 'chart', viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `${name} 최근 3개월 종가. ${won(closes[0])}에서 ${won(closes.at(-1))}. 목표 ${won(plan.target)}, 손절 ${won(plan.stop)}` },
    s('rect', { x: 0, y: y(plan.buyHigh), width: plot, height: Math.max(3, y(low) - y(plan.buyHigh)), fill: 'var(--zone-soft)' }),
    [[plan.target, 'var(--up)'], [plan.stop, 'var(--down)']].map(([n, stroke]) => s('line', { x1: 0, x2: plot, y1: y(n), y2: y(n), stroke, 'stroke-dasharray': '5 4' })),
    s('polyline', { points: scalePoints(closes, plot, H - 2 * pad, lo, hi).map(([px, py]) => `${px},${py + pad}`).join(' '), fill: 'none', stroke: 'var(--ink)', 'stroke-width': 2, 'stroke-linejoin': 'round' }),
    text);
}

// ---------- 화면 ----------
const priceLine = (x) => (x.price ? `${won(x.price.value)} (${x.price.at})` : '시세 없음');
const list = (items) => h('ul', null, items.map((t) => h('li', null, t)));
const horizon = (x) => (x.horizon === 'long' ? '1~3개월' : '1~2주');
const rankText = (x) => (x.before?.rank && x.before.rank !== x.now.rank ? `${x.before.rank}위 → ${x.now.rank}위` : `${x.now.rank}위`);

function topView() {
  const { top, run, days } = data;
  return [h('div', { class: 'head' }, h('h1', null, 'Top 5'), run && h('span', { class: 'quiet' }, `${day(run.trade_date)} 분석`)),
    !top.length && h('p', { class: 'quiet' }, run ? '지금 살 만한 추천이 없습니다. 새 추천은 거래일 아침에 올라옵니다.' : '아직 분석한 적이 없습니다. 분석이 시작되면 여기에 추천이 올라옵니다.'),
    top.map((x) => {
      const p = x.now.plan, n = dayCount(x.first_date, x.now.trade_date, days);
      return h('a', { class: 'stock', href: `#rec-${x.id}` },
        h('span', { class: 'title' }, h('span', null, h('span', { class: 'rank' }, x.now.rank), x.name), h('span', null, x.price ? won(x.price.value) : '')),
        rail(p, x.price?.value),
        h('p', null, `${p.buyFrom}~${p.buyTo}, ${range(p)}일 때 사기`),
        h('p', { class: 'quiet' }, `${x.price ? `${STATE[buyState(x.price.value, p)]} (${x.price.at}). ` : ''}${n === 1 ? '새 추천' : `추천 ${n}일째`}`));
    })];
}

function opinionView(o) {
  return [h('h2', null, '근거'), list(o.reasons), h('h2', null, '반대 근거'), list(o.counter),
    o.invalidation?.length > 0 && [h('h2', null, '판단이 바뀌는 조건'), list(o.invalidation)],
    h('h2', null, '출처'),
    h('ul', null, o.sources.filter((x) => x.url?.startsWith('https://')).map((x) => h('li', null,
      h('a', { href: x.url, target: '_blank', rel: 'noopener noreferrer' }, x.title), x.date && ` (${day(x.date)})`))),
    h('p', { class: 'quiet' }, `${day(o.dataDate)}까지의 데이터로 판단했습니다.`)];
}

const tradeRows = (x) => [h('h2', null, '내 매매 기록'), x.trades.map((t) => h('div', { class: 'row' },
  h('span', null, `${day(kst(t.traded_at))} ${t.side === 'buy' ? '구매' : '판매'} ${t.qty}주, ${won(t.price)}`),
  h('button', { class: 'plain', onclick: () => tradeDialog(x, t.side, t) }, '고치기')))];

function planRows(p, from) {
  return h('dl', null,
    !from && [h('dt', null, '매수'), h('dd', null, `${p.buyFrom}~${p.buyTo}, ${range(p)}`), h('dt', null, '사지 않기'), h('dd', null, `${won(p.skipAbove)} 초과`)],
    h('dt', null, '목표가'), h('dd', { class: 'up' }, won(p.target)),
    h('dt', null, '손절가'), h('dd', { class: 'down' }, won(p.stop)),
    h('dt', null, '보유 기간'), h('dd', null, from ? `${day(lastDay(from, p.maxDays, data.days))}까지 (${p.maxDays}거래일)` : `최대 ${p.maxDays}거래일`));
}

function detailView(id) {
  const x = data.items.find((r) => r.id === id);
  if (!x?.now) return [h('h1', null, '추천을 찾을 수 없습니다'), h('p', null, h('a', { href: '#top' }, 'Top 5로 돌아가기'))];
  const holding = x.pos.qty > 0, v = holding ? x.bought ?? x.now : x.now;
  const profit = holding && x.price && gain(x.pos.qty, x.pos.avgPrice, x.price.value, x.cost);
  const buyable = !holding && data.top.includes(x);
  return [h('h1', null, x.name),
    h('p', { class: 'quiet' }, holding ? `${x.pos.qty}주 보유, 평균 ${won(x.pos.avgPrice)}` :
      buyable ? `${rankText(x)}, 추천 ${dayCount(x.first_date, x.now.trade_date, data.days)}일째, 예상 보유 ${horizon(x)}` : '지금은 Top 5에 없는 추천입니다.'),
    holding && x.now.action === 'sell' && h('div', { class: 'alert' }, h('strong', null, `${day(x.now.trade_date)} 매도 의견`), list(x.now.opinion.reasons)),
    h('p', null, `현재가 ${priceLine(x)}`),
    buyable && x.price && h('p', null, h('strong', null, STATE[buyState(x.price.value, v.plan)])),
    profit !== false && profit !== null && profit !== undefined && h('p', null, '지금 팔면 ', h('strong', { class: tone(profit) }, signed(profit)), ' (수수료와 세금을 뺀 추정)'),
    chart(x, v.plan), planRows(v.plan, holding && kst(x.pos.lot.traded_at).slice(0, 10)),
    buyable && h('div', { class: 'actions' }, h('button', { class: 'primary', onclick: () => tradeDialog(x, 'buy') }, '구매함'), h('button', { onclick: () => hide(x) }, '관심 없음')),
    holding && h('div', { class: 'actions' }, h('button', { class: 'primary', onclick: () => tradeDialog(x, 'sell') }, '판매함'), h('button', { onclick: () => tradeDialog(x, 'buy') }, '더 구매함')),
    opinionView(v.opinion), x.trades.length > 0 && tradeRows(x)];
}

function holdView() {
  const { held, sold } = data;
  return [h('div', { class: 'head' }, h('h1', null, '보유')),
    !held.length && h('p', { class: 'quiet' }, '보유한 종목이 없습니다. 증권사 앱에서 산 뒤 추천 화면의 "구매함"을 누르면 여기로 옮겨집니다.'),
    held.map((x) => {
      const v = x.bought ?? x.now, profit = x.price && gain(x.pos.qty, x.pos.avgPrice, x.price.value, x.cost);
      return h('a', { class: 'stock', href: `#rec-${x.id}` },
        h('span', { class: 'title' }, h('span', null, x.name), profit !== null && h('span', { class: tone(profit) }, `${signed(profit)} (${((profit / (x.pos.qty * x.pos.avgPrice)) * 100).toFixed(1)}%)`)),
        rail(v.plan, x.price?.value),
        x.now.action === 'sell' && h('p', null, h('strong', { class: 'down' }, `${day(x.now.trade_date)} 매도 의견이 나왔어요`)),
        h('p', null, `${x.pos.qty}주, 평균 ${won(x.pos.avgPrice)}, 현재 ${priceLine(x)}`),
        h('p', { class: 'quiet' }, `${day(lastDay(kst(x.pos.lot.traded_at).slice(0, 10), v.plan.maxDays, data.days))}까지 보유`));
    }),
    sold.length > 0 && [h('h2', null, '모두 판 종목'), sold.map((x) => h('a', { class: 'row', href: `#rec-${x.id}` }, x.name, h('span', { class: tone(x.pos.realized) }, signed(x.pos.realized))))],
    held.length + sold.length > 0 && h('p', { class: 'quiet' }, '손익은 수수료와 세금을 뺀 추정값이라 증권사 앱과 조금 다를 수 있습니다.')];
}

const pct = (n, unit = '%') => (n === null ? '아직 없음' : `${n > 0 ? '+' : ''}${(n * 100).toFixed(1)}${unit}`);
const share = (n) => (n === null ? '아직 없음' : `${Math.round(n * 100)}%`);
const EXIT = { target: '목표가에 닿아서', stop: '손절가에 닿아서', time: '보유 기간이 끝나서', signal: '매도 의견이 나와서' };
const SIM = { waiting: '사기 전', open: '모의 보유 중', unfilled: '미체결', frozen: '채점 제외' };
const WHY = { waiting: '살 시간과 가격에 들어오기를 기다립니다.', unfilled: '살 시간과 가격에 들어온 적이 없이 추천이 끝났습니다.', frozen: '액면분할처럼 가격이 크게 조정되어 채점을 멈췄습니다.' };
const when = (t) => `${day(t)} ${t.slice(11, 16)}`;

function simRow(x) {
  const done = x.status === 'closed';
  return h('details', null,
    h('summary', null, h('span', null, x.name), h('span', { class: done ? tone(x.netReturn) : 'quiet' }, done ? pct(x.netReturn) : SIM[x.status])),
    h('p', { class: 'quiet' }, `${day(x.first_date)} 추천`),
    x.entry && h('p', null, `${when(x.entry.t)}, ${won(x.entry.price)}에 산 것으로 계산`),
    done && h('p', null, `${when(x.exit.t)}, ${EXIT[x.exit.reason]} ${won(x.exit.price)}에 판 것으로 계산`),
    done && h('p', null, x.indexReturn === null ? '지수 수익률은 다음 거래일 이후에 채워집니다.' : `같은 기간 ${x.market === 'KOSPI' ? '코스피' : '코스닥'} ${pct(x.indexReturn)}`),
    WHY[x.status] && h('p', null, WHY[x.status]),
    x.missing?.length > 0 && h('p', { class: 'quiet' }, `데이터 누락: ${x.missing.map(day).join(', ')}. 실제와 다를 수 있습니다.`));
}

function scoreBlock(title, sims) {
  const r = summarize(sims);
  const more = [r.open && `모의 보유 중 ${r.open}건`, r.waiting && `사기 전 ${r.waiting}건`, r.frozen && `가격 조정으로 제외 ${r.frozen}건`, r.missing && `데이터 누락 ${r.missing}건`].filter(Boolean);
  return [h('h2', null, title),
    !r.enough && h('p', null, h('strong', null, '표본 부족'), ` 끝난 추천이 ${r.closed}건입니다. 30건은 넘어야 믿을 만합니다.`),
    r.closed + r.unfilled > 0 && h('dl', null,
      h('dt', null, '평균 수익률'), h('dd', { class: tone(r.avgNet) }, pct(r.avgNet)),
      h('dt', null, '지수와 차이'), h('dd', { class: tone(r.avgExcess) }, pct(r.avgExcess, '%p'), r.compared > 0 && r.compared < r.closed && ` (${r.compared}건 기준)`),
      h('dt', null, '이익 난 비율'), h('dd', null, share(r.winRate)),
      h('dt', null, '가장 큰 손실'), h('dd', { class: tone(r.worst) }, pct(r.worst)),
      h('dt', null, '미체결 비율'), h('dd', null, share(r.unfilledRate))),
    more.length > 0 && h('p', { class: 'quiet' }, more.join(', ')),
    sims.map(simRow)];
}

function scoreView() {
  const { scored, cost } = data, c = cost.KOSPI;
  return [h('div', { class: 'head' }, h('h1', null, '성적')),
    h('p', { class: 'quiet' }, '산 것과 관계없이 모든 추천을 모의투자로 채점합니다. 내 실제 손익은 보유 화면에 있습니다.'),
    !scored.length && h('p', { class: 'quiet' }, '아직 채점한 추천이 없습니다. 추천이 나온 날 장이 끝나면 채워집니다.'),
    scored.length > 0 && [scoreBlock('1~2주 추천', scored.filter((x) => x.horizon === 'short')), scoreBlock('1~3개월 추천', scored.filter((x) => x.horizon === 'long'))],
    c && h('p', { class: 'quiet note' }, `수익률은 살 때와 팔 때 수수료 ${+(c.fee * 100).toFixed(4)}%씩, 매도세 ${+(c.sellTax * 100).toFixed(4)}%, 체결 오차 ${+(c.slip * 100).toFixed(4)}%씩을 뺀 값입니다. 과거 성적이 앞으로의 수익을 보장하지 않습니다.`),
    h('h2', null, '계정'), h('p', { class: 'quiet' }, '로그아웃하면 이 기기의 알림도 꺼집니다.'), h('button', { onclick: logout }, '로그아웃')];
}

function render() {
  const hash = location.hash.slice(1) || 'top', rec = hash.match(/^rec-(\d+)$/);
  const view = rec ? detailView(+rec[1]) : hash === 'hold' ? holdView() : hash === 'score' ? scoreView() : topView();
  $('view').replaceChildren(...view.flat(9).filter(Boolean));
  $('tabs').hidden = false;
  for (const a of $('tabs').children) a.toggleAttribute('aria-current', a.hash === `#${hash}`);
}

// ---------- 상단 상태 ----------
async function notices() {
  const out = [], now = kst(), today = now.slice(0, 10), time = now.slice(11);
  if (data.run && data.run.trade_date !== today) out.push(h('p', null, `지난 분석 · ${day(data.run.trade_date)}`));
  const times = [...data.top, ...data.held].map((x) => x.price?.t ?? null), latest = times.filter(Boolean).sort().at(-1);
  if (isOpenDay(today, data.days) && priceStalled(times, time, Date.now()))
    out.push(h('p', null, latest ? `시세가 멈췄습니다. 마지막 시세 ${day(kst(latest))} ${kst(latest).slice(11)}` : '장중 시세가 아직 들어오지 않았습니다.'));
  if (!(await subscription().catch(() => null))) out.push(h('p', null, '알림이 꺼져 있음', h('button', { onclick: enablePush }, '알림 켜기')));
  $('notices').replaceChildren(...out);
}

async function subscription() {
  if (!worker || !('PushManager' in window) || Notification.permission !== 'granted') return null;
  await worker;
  return (await navigator.serviceWorker.ready).pushManager.getSubscription();
}
const savePush = (sub) => get(db.from('push_subscriptions').upsert({ endpoint: sub.endpoint, keys: sub.toJSON().keys }));

async function enablePush() {
  try {
    if (!worker || !('PushManager' in window)) return toast('이 브라우저는 알림을 지원하지 않습니다. Chrome에서 열어 주세요.');
    if (await Notification.requestPermission() !== 'granted') return toast('알림이 막혀 있습니다. Chrome 사이트 설정에서 알림을 허용해 주세요.');
    await worker;
    const reg = await navigator.serviceWorker.ready;
    await savePush(await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: VAPID_PUBLIC_KEY }));
    toast('알림을 켰습니다');
    await notices();
  } catch (e) { toast(`알림을 켜지 못했습니다. ${reason(e)}`); }
}

let toastTimer;
function toast(text, action, onclick) {
  clearTimeout(toastTimer);
  $('toast').replaceChildren(h('div', null, h('span', null, text), action && h('button', { onclick }, action)));
  toastTimer = setTimeout(() => $('toast').replaceChildren(), 7000);
}
const reason = (e) => (e?.code === '23514' ? e.message : !navigator.onLine || /fetch/i.test(e?.message) ? '인터넷 연결을 확인하고 다시 눌러 주세요.' : `다시 시도해 주세요. (${e?.message ?? e})`);

// ---------- 매매 기록 ----------
async function hide(x) {
  const set = (hidden) => get(db.from('recommendations').update({ hidden }).eq('id', x.id)).then(refresh);
  try {
    await set(true);
    location.hash = '#top';
    toast(`${x.name}을(를) 숨겼습니다`, '되돌리기', () => set(false).then(() => toast('다시 보입니다'), (e) => toast(reason(e))));
  } catch (e) { toast(`숨기지 못했습니다. ${reason(e)}`); }
}

function tradeDialog(x, side, old) {
  const buy = side === 'buy', name = buy ? '구매함' : '판매함', dialog = $('dialog');
  const input = (label, props) => { const i = h('input', { required: true, ...props }); return [h('label', null, label, i), i]; };
  const [priceRow, price] = input(buy ? '산 가격 (원)' : '판 가격 (원)', { type: 'number', inputmode: 'decimal', min: 1, step: 'any', value: old?.price ?? x.price?.value });
  const [qtyRow, qty] = input('수량 (주)', { type: 'number', inputmode: 'numeric', min: 1, step: 1, value: old?.qty });
  const [atRow, at] = input(buy ? '산 시각' : '판 시각', { type: 'datetime-local', max: kst(), value: kst(old?.traded_at) });
  const error = h('p', { class: 'error', role: 'alert' });
  const save = h('button', { class: 'primary' }, old ? '저장' : name);
  const run = async (work, done) => {
    if (save.disabled) return; // 연달아 눌러 두 번 기록되는 것을 막는다
    save.disabled = true;
    error.textContent = '';
    try {
      await work();
      dialog.close();
      toast(done);
    } catch (e) { error.textContent = reason(e); save.disabled = false; return; }
    await refresh();
  };
  const remove = old && h('button', { type: 'button', class: 'danger', onclick: () => {
    if (remove.textContent === '삭제') remove.textContent = '정말 삭제';
    else run(() => get(db.from('trades').delete().eq('id', old.id)), '기록을 삭제했습니다');
  } }, '삭제');
  dialog.replaceChildren(h('h2', { id: 'dialog-title' }, `${x.name} ${old ? '기록 고치기' : name}`),
    h('form', { onsubmit: (e) => {
      e.preventDefault();
      const row = { price: +price.value, qty: +qty.value, traded_at: `${at.value}:00+09:00` };
      const version_id = buy ? (x.bought ?? x.now).id : null;
      run(() => get(old ? db.from('trades').update(row).eq('id', old.id) : db.from('trades').insert({ ...row, rec_id: x.id, version_id, side })),
        old ? '고쳤습니다' : `${name}으로 기록했습니다`);
    } }, !old && h('p', { class: 'quiet' }, '증권사 앱에서 실제로 체결된 값으로 고쳐 주세요.'), priceRow, qtyRow, atRow, error,
    h('div', { class: 'actions' }, remove, h('button', { type: 'button', onclick: () => dialog.close() }, '취소'), save)));
  dialog.showModal();
  qty.focus();
}

// ---------- 로그인 ----------
function loginView() {
  data = null;
  $('tabs').hidden = true;
  $('notices').replaceChildren();
  const email = h('input', { type: 'email', name: 'email', autocomplete: 'username', required: true });
  const password = h('input', { type: 'password', name: 'password', autocomplete: 'current-password', required: true });
  const error = h('p', { class: 'error', role: 'alert' }), button = h('button', { class: 'primary' }, '로그인');
  $('view').replaceChildren(h('div', { class: 'head' }, h('h1', null, '주식 추천')), h('form', { onsubmit: async (e) => {
    e.preventDefault();
    button.disabled = true;
    error.textContent = '';
    const { error: failed } = await db.auth.signInWithPassword({ email: email.value, password: password.value });
    button.disabled = false;
    if (failed) error.textContent = failed.code === 'invalid_credentials' ? '이메일이나 비밀번호가 맞지 않습니다.' : `로그인하지 못했습니다. ${reason(failed)}`;
    else await refresh();
  } }, h('label', null, '이메일', email), h('label', null, '비밀번호', password), error, button));
}

async function logout() {
  try {
    const sub = await subscription();
    if (sub) {
      await get(db.from('push_subscriptions').delete().eq('endpoint', sub.endpoint));
      await sub.unsubscribe();
    }
    const { error } = await db.auth.signOut({ scope: 'local' });
    if (error) throw error;
    location.hash = '';
    loginView();
  } catch (e) { toast(`로그아웃하지 못했습니다. ${reason(e)}`); }
}

async function refresh() {
  const { data: { session } } = await db.auth.getSession();
  if (!session) return loginView();
  try {
    await load();
    render();
    await notices();
  } catch (e) {
    if (data) return toast(`새로 불러오지 못했습니다. ${reason(e)}`);
    $('view').replaceChildren(h('h1', null, '불러오지 못했습니다'), h('p', null, reason(e)), h('button', { onclick: refresh }, '다시 불러오기'));
  }
}

addEventListener('hashchange', () => { if (data) { render(); scrollTo(0, 0); $('view').focus({ preventScroll: true }); } });
document.addEventListener('visibilitychange', () => { if (!document.hidden && data && !$('dialog').open && Date.now() - loadedAt > 60e3) refresh(); });
await refresh();
// 이미 켜 둔 기기는 서버 기록이 지워졌어도 다시 등록해 둔다.
if (data) subscription().then((sub) => sub && savePush(sub)).catch(() => {});
