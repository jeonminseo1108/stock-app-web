import { SUPABASE_KEY, SUPABASE_URL } from './config.js';
import { buyState, dayCount, gain, isOpenDay, lastDay, position, heldPlan, withReviews } from './position.js';
import { priceStalled, summarize, recentFrom, watchList } from './stats.js';
import { average, mergeBars, monthStarts, spread } from './candles.js';
import { expiry, serviceState } from './status.js';
import { applyQuote } from './live.js';

const db = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);
const $ = (id) => document.getElementById(id);
navigator.serviceWorker?.register('./sw.js', { type: 'module' });
const native = window.RiceantApp; // 설치한 앱(ver1)에서만 있다. android의 MainActivity.Bridge
let data = null, loadedAt = 0;

// 추천과 뉴스 글은 HTML로 해석하지 않는다. 글자는 항상 글자로만 넣는다.
function fill(el, props, children) {
  for (const [k, v] of Object.entries(props ?? {}))
    if (k.startsWith('on')) el[k] = v; else if (v !== undefined && v !== false) el.setAttribute(k, v === true ? '' : v);
  el.append(...children.flat(9).filter((c) => c !== null && c !== undefined && c !== false));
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
  const [runs, trades, holidays, rates, sims, services, past, afternoons] = await Promise.all([
    get(db.from('runs').select('*').not('finished_at', 'is', null).order('trade_date', { ascending: false }).limit(1)),
    get(db.from('trades').select('*').order('traded_at')),
    get(db.from('market_holidays').select('date')),
    get(db.from('cost_rates').select('*').lte('from_date', kst().slice(0, 10)).order('from_date')),
    // shortcut: 최근 추천 1000건까지 채점에 넣는다.
    get(db.from('sim_trades').select('*, recommendations(name,market,horizon,first_date,dismissed)').order('rec_id', { ascending: false })),
    get(db.from('services').select('*')),
    get(db.from('backtests').select('*').gte('trade_date', recentFrom(kst().slice(0, 10))).order('points', { ascending: false })),
    get(db.from('afternoons').select('*').order('trade_date', { ascending: false }).limit(130)),
  ]);
  const since = kst(Date.now() - 95 * 86400e3).slice(0, 10);
  const traded = [...new Set(trades.map((t) => t.rec_id))];
  const recs = await get(db.from('recommendations').select('*, rec_versions(*)')
    // 성적 화면이 Top 5에서 빠진 추천도 따라가도록 최근 석 달 추천을 함께 읽는다.
    .or(`status.eq.active,first_date.gte.${since}${traded.length ? `,id.in.(${traded})` : ''}`));
  const days = new Set(holidays.map((x) => x.date));
  // shortcut: 지난 손익에도 지금 비용률을 쓴다. 비용률이 바뀌면 판 날짜의 값으로 고친다.
  const cost = Object.fromEntries(rates.map((r) => [r.market, { fee: +r.fee, sellTax: +r.sell_tax, slip: +r.slip }]));
  const run = runs[0] ?? null;
  const items = recs.map((r) => {
    const versions = r.rec_versions.sort((a, b) => (a.trade_date < b.trade_date ? 1 : -1));
    const own = trades.filter((t) => t.rec_id === r.id).map((t) => ({ ...t, price: +t.price }));
    const pos = position(own, cost[r.market]), lot = pos.lot?.version_id;
    const all = withReviews(versions, afternoons, r.id).sort((a, b) => b.id - a.id), last = all.find((v) => v.afternoon);
    return { ...r, versions, now: versions[0], before: versions[1], trades: own, pos, cost: cost[r.market],
      bought: versions.find((v) => v.id === lot), plan: heldPlan(all, lot),
      // 마지막 아침 분석 뒤에 나온 오후 점검
      review: last && last.trade_date >= (versions[0]?.trade_date ?? '') ? last : null,
      // 산 뒤에 나온 계획 수정, 큰 소식, 매도 의견. 최근 것부터
      news: lot ? all.filter((v) => v.id > lot && (v.opinion.update || v.action === 'sell')) : [] };
  });
  const held = items.filter((x) => x.pos.qty > 0);
  const heldCodes = new Set(held.map((x) => x.code));
  const top = items.filter((x) => x.status === 'active' && !x.hidden && !heldCodes.has(x.code) &&
    x.now?.trade_date === run?.trade_date && x.now?.action === 'buy' && x.now.rank).sort((a, b) => a.now.rank - b.now.rank);
  const sold = items.filter((x) => x.trades.length && !x.pos.qty);

  const recent = items.filter((x) => !x.dismissed && x.first_date >= recentFrom(kst().slice(0, 10)));
  const seen = (run?.reviewed ?? []).map((x) => ({ ...x, name: x.name ?? x.code, seen: true }));
  await Promise.all([...new Set([...top, ...held, ...sold, ...seen, ...recent, ...past].map((x) => x.code))].map(async (code) => {
    const [daily, minute, packet] = await Promise.all([
      get(db.from('daily_bars').select('date,open,high,low,close,volume').eq('code', code).gte('date', since).order('date')),
      get(db.from('minute_bars').select('t,close').eq('code', code).order('t', { ascending: false }).limit(1)),
      get(db.from('packets').select('last_date,closes,bars').eq('code', code).order('trade_date', { ascending: false }).limit(1)),
    ]);
    const bars = mergeBars(daily, packet[0]);
    const last = bars.at(-1), live = minute[0];
    const price = live && (!last || kst(live.t).slice(0, 10) > last.date)
      ? { value: live.close, t: live.t, at: `${day(kst(live.t))} ${kst(live.t).slice(11)}` }
      : last ? { value: last.close, at: `${day(last.date)} 마감` } : null;
    const base = price?.t ? bars.at(-1)?.close : bars.at(-2)?.close;
    for (const x of [...items, ...seen, ...past]) if (x.code === code) Object.assign(x, { bars, price, minuteAt: live?.t ?? null, prevClose: base, change: base ? price.value / base - 1 : null });
  }));
  const scored = sims.map((x) => ({ ...x.recommendations, ...x.state, id: x.rec_id, indexReturn: x.index_return === null ? null : +x.index_return }));
  const afternoon = afternoons[0] && afternoons[0].trade_date >= (run?.trade_date ?? '') ? afternoons[0] : null;
  data = { run, afternoon, days, seen, recent, past, top, held, sold, items, scored, cost, services };
  loadedAt = Date.now();
}

// 앱을 보고 있는 동안 현재가를 받는다. 장이 끝난 뒤에는 오늘 종가를 받는다.
async function loadPrices() {
  const now = kst(), today = now.slice(0, 10), time = now.slice(11), openDay = isOpenDay(today, data.days), rows = [...data.items, ...data.seen, ...data.past];
  const shown = [...data.top, ...data.held, ...data.seen, ...data.recent, ...data.items.filter((x) => location.hash === `#rec-${x.id}`), ...data.past];
  // shortcut: 한 번에 30종목까지 받는다. 넘으면 성적의 참고 종목부터 종가로 남는다. 모자라면 나눠 받는다.
  const codes = [...new Set(shown.map((x) => x.code))].slice(0, 30);
  if (!openDay || time < '09:00' || !codes.length) return;
  const from = data;
  const { data: quotes, error } = await db.functions.invoke('price', { body: { codes }, headers: { 'x-region': 'ap-northeast-2' }, timeout: 15000 });
  if (data !== from) return; // 그사이 새로 불러왔거나 로그아웃했다
  data.priceError = error ? (await error.context?.json?.().catch(() => null))?.error ?? '서버에 접속하지 못했습니다.' : null;
  for (const q of quotes ?? []) for (const x of rows) if (x.code === q.code) applyQuote(x, q, today, time, openDay);
}
// 입력하는 화면은 다시 그리지 않는다.
async function updatePrices() {
  await loadPrices();
  if (!data || $('dialog').open) return;
  if (location.hash !== '#settings') {
    const open = [...document.querySelectorAll('#view details')].map((d) => d.open), y = scrollY;
    render();
    document.querySelectorAll('#view details').forEach((d, i) => { d.open = open[i] ?? false; });
    scrollTo(0, y);
  }
  notices();
}

// ---------- 그림 ----------
// 왼쪽은 지나온 하루하루(캔들), 오른쪽은 앞으로의 계획(목표가, 살 구간, 손절가). 모두 같은 가격 눈금이다.
function stockChart(x, plan, { big, bought, since } = {}) {
  const all = x.bars ?? [], bars = all.slice(big ? -65 : -42), n = bars.length;
  if (n < 2) return h('p', { class: 'quiet' }, '그래프를 그릴 시세가 아직 없습니다.');
  const W = big ? 330 : 300, plot = big ? 190 : 118, volume = big ? 44 : 0, H = 16 + plot + volume + 22;
  const right = plan ? W - (big ? 88 : 84) : W, step = right / n, mean = average(all.map((b) => b.close), 20).slice(-n);
  const value = x.price?.value ?? bars.at(-1).close;
  const lows = bars.map((b) => b.low), highs = bars.map((b) => b.high);
  const lo = Math.min(value, ...lows, ...(plan ? [plan.stop] : [])), hi = Math.max(value, ...highs, ...(plan ? [plan.target] : []));
  const y = (v) => 16 + ((hi - v) / (hi - lo || 1)) * plot, mid = (i) => (i + .5) * step, f = (v) => v.toFixed(1), num = (v) => Math.round(v).toLocaleString('ko-KR');
  const line = (x1, x2, at, cls) => s('line', { x1, x2, y1: at, y2: at, class: cls }), box = (x1, y1, y2, cls) => s('rect', { x: x1, y: y1, width: W - x1, height: Math.max(0, y2 - y1), class: cls });
  const dir = (b) => (b.close >= b.open ? 'rise' : 'fall'), top = 16 + plot, maxVolume = Math.max(1, ...bars.map((b) => b.volume));
  const parts = [[0, .5, 1].map((q) => line(0, right, 16 + plot * q, 'grid')),
    monthStarts(bars.map((b) => b.date)).map(([i, label]) => [s('line', { x1: i * step, x2: i * step, y1: 16, y2: H - 20, class: 'grid' }), s('text', { x: Math.min(i * step + 3, right - 22), y: H - 5, class: 'axis' }, label)])];
  if (plan) {
    const from = bought ? y(bought) : y(plan.buyHigh), to = bought ? y(bought) : y(plan.buyLow ?? plan.stop);
    parts.push(box(right, y(plan.target), from, 'gain'), box(right, to, y(plan.stop), 'loss'), bought ? line(right, W, from, 'l-buy') : box(right, from, Math.max(to, from + 3), 'zone'),
      line(0, right, y(plan.target), 'l-up far'), line(0, right, y(plan.stop), 'l-down far'), line(right, W, y(plan.target), 'l-up'), line(right, W, y(plan.stop), 'l-down'));
  }
  parts.push(bars.map((b, i) => s('g', { class: dir(b) }, s('line', { x1: mid(i), x2: mid(i), y1: y(b.high), y2: y(b.low) }),
    s('rect', { x: f(mid(i) - step * .34), y: f(y(Math.max(b.open, b.close))), width: f(step * .68), height: f(Math.max(1.2, Math.abs(y(b.open) - y(b.close)))) }),
    big && s('rect', { class: 'volume', x: f(mid(i) - step * .34), y: f(top + 8 + (volume - 8) * (1 - b.volume / maxVolume)), width: f(step * .68), height: f((volume - 8) * (b.volume / maxVolume)) }))));
  parts.push(s('polyline', { class: 'mean', points: mean.flatMap((v, i) => (v === null || v < lo || v > hi ? [] : [`${f(mid(i))},${f(y(v))}`])).join(' ') }));
  // 기간 안의 가장 높은 값과 낮은 값
  const mark = (i, v, dy, word) => s('text', { x: Math.min(Math.max(mid(i), 34), right - 34), y: y(v) + dy, 'text-anchor': 'middle', class: 'axis' }, `${word} ${num(v)}`);
  parts.push(mark(highs.indexOf(Math.max(...highs)), Math.max(...highs), -5, '최고'), mark(lows.indexOf(Math.min(...lows)), Math.min(...lows), 13, '최저'));
  if (plan) {
    const rows = [[plan.target, '목표', 't-up'], [bought || (plan.buyHigh + (plan.buyLow ?? plan.buyHigh)) / 2, bought ? '산 값' : '사기', 't-buy'], [plan.stop, '손절', 't-down']];
    spread(rows.map(([v]) => y(v) + 4), 18, 14, top).forEach((at, i) => { const [v, word, cls] = rows[i];
      parts.push(s('g', { class: `label ${cls}` }, s('rect', { x: right + 9, y: at - 12, width: W - right - 9, height: 16, rx: 4 }), s('text', { x: right + 9 + (W - right - 9) / 2, y: at, 'text-anchor': 'middle' }, i === 1 && !bought ? '살 구간' : `${word} ${num(v)}`))); });
  }
  // 산 날부터 산 값에 선을 그어 그 뒤 얼마나 움직였는지 보여준다.
  const from = bars.findIndex((b) => b.date === since);
  if (from >= 0) parts.push(s('line', { x1: mid(from), x2: right, y1: y(bought), y2: y(bought), class: 'l-buy' }), s('line', { x1: mid(from), x2: mid(from), y1: 16, y2: top, class: 'l-buy far' }), s('circle', { cx: mid(from), cy: y(bought), r: 3.5, class: 'buy' }));
  parts.push(s('circle', { cx: plan ? right : mid(n - 1), cy: y(value), r: 4.5, class: 'now' }));
  const svg = s('svg', { class: 'candles', viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `${x.name} 최근 ${n}거래일. 가장 높은 값 ${won(Math.max(...highs))}, 가장 낮은 값 ${won(Math.min(...lows))}, 마지막 종가 ${won(bars.at(-1).close)}${plan ? `. 목표 ${won(plan.target)}, 손절 ${won(plan.stop)}` : ''}` }, parts);
  if (!big) return svg;
  // 손가락을 대고 움직이면 그날의 값을 보여준다.
  const cursor = s('line', { y1: 16, y2: H - 20, class: 'cursor' }), legend = '한 칸이 하루입니다. 손가락으로 짚으면 그날 가격이 나옵니다.', read = h('p', { class: 'read' }, legend);
  const show = (e) => {
    const area = svg.getBoundingClientRect(), i = Math.min(n - 1, Math.max(0, Math.floor(((e.clientX - area.left) / area.width) * W / step))), b = bars[i], before = all[all.length - n + i - 1]?.close;
    cursor.setAttribute('x1', mid(i)); cursor.setAttribute('x2', mid(i)); cursor.classList.add('on');
    read.replaceChildren(h('b', null, day(b.date)), ` ${won(b.close)} `, before ? h('span', { class: tone(b.close - before) }, pct(b.close / before - 1)) : '', h('br'), `시작 ${num(b.open)}  높음 ${num(b.high)}  낮음 ${num(b.low)}`);
  };
  svg.append(cursor);
  svg.onpointerdown = svg.onpointermove = show;
  svg.onpointerleave = svg.onpointercancel = () => { cursor.classList.remove('on'); read.replaceChildren(legend); };
  return h('figure', null, read, svg, h('figcaption', null, h('span', { class: 'key rise' }, '오른 날'), h('span', { class: 'key fall' }, '내린 날'), h('span', { class: 'key mean' }, '20일 평균'), h('span', null, '아래 막대는 거래량')));
}

// ---------- 화면 ----------
const priceLine = (x) => (x.price ? `${won(x.price.value)} (${x.price.at})` : '시세 없음');
// 긴 설명은 첫 문장이 핵심이다. 굵게 보여 훑어볼 수 있게 한다.
const lead = (t) => t.split(/(?<=\.)\s/)[0];
const points = (items) => h('ul', { class: 'reasons' }, items.map((t) => h('li', null, h('b', null, lead(t)), t.slice(lead(t).length))));
const list = (items) => h('ul', null, items.map((t) => h('li', null, t)));
const horizon = (x) => (x.horizon === 'long' ? '1~3개월' : '1~2주');
const rankText = (x) => (x.before?.rank && x.before.rank !== x.now.rank ? `${x.before.rank}위 → ${x.now.rank}위` : `${x.now.rank}위`);

const EFFECT = { good: '도움', bad: '부담', mixed: '엇갈림' }, SCOPE = { world: '세계', korea: '국내', sector: '업종' };
function outlookView(run) {
  const o = run?.outlook;
  return h('header', { class: 'sky' },
    h('p', null, run ? `${day(run.trade_date)} 아침 분석` : '분석을 기다리는 중'),
    h('h1', null, o?.summary ?? (run ? '이날은 시장 전망을 남기지 못했습니다' : '첫 분석이 끝나면 오늘의 전망이 여기에 나옵니다')),
    o && h('details', { class: 'points' }, h('summary', null, h('span', null, `핵심 ${o.points.length}가지`), h('span', null, Object.keys(EFFECT).map((k) => [k, o.points.filter((p) => p.effect === k).length]).filter(([, n]) => n).map(([k, n]) => h('span', { class: k }, `${EFFECT[k]} ${n}`)))),
      Object.keys(SCOPE).map((scope) => o.points.filter((p) => p.scope === scope).map((p, i) => h('details', { class: i ? '' : 'first' },
      h('summary', null, h('span', { class: 'scope' }, i ? '' : SCOPE[scope]), h('span', null, p.area), h('span', { class: p.effect }, EFFECT[p.effect])),
      h('p', null, p.text), source(p.source))))));
}

// 장이 끝나기 전 점검. 오늘 화면 맨 위에 한 번에 보여준다.
const avoid = (x) => !!x.review && x.review.action !== 'buy';
const verdict = (x) => (x.pos.qty > 0 ? (x.review.action === 'sell' ? '매도 의견' : x.review.opinion.update ? '계획 변경' : '그대로 보유')
  : { buy: '추천 그대로', hold: '오늘은 사지 않기', sell: '추천을 거둠' }[x.review.action]);
const alarming = (x) => (x.pos.qty > 0 ? x.review.action === 'sell' || !!x.review.opinion.update : avoid(x));
function afternoonView() {
  const a = data.afternoon, rows = data.items.filter((x) => a && x.review?.trade_date === a.trade_date && (!x.hidden || x.pos.qty > 0)).sort((x, y) => alarming(y) - alarming(x));
  return a && h('section', { class: 'news' }, h('h3', null, '오후 점검', h('small', null, when(kst(a.finished_at)))), h('p', null, a.summary),
    rows.map((x) => h('a', { class: 'row', href: `#rec-${x.id}` }, h('span', null, x.name), h('b', { class: alarming(x) ? 'down' : 'quiet' }, verdict(x)))));
}
const reviewView = (x, fresh) => h('section', { class: `news${fresh ? ' fresh' : ''}` }, h('h3', null, `오후 점검: ${verdict(x)}`, h('small', null, when(kst(x.review.at)))),
  h('p', { class: 'quiet' }, `점검할 때 ${won(x.review.price)}`), points(x.review.opinion.reasons), h('h3', null, '반대로 볼 이유'), points(x.review.opinion.counter), x.review.opinion.sources.map(source));

// ---------- 보유 종목 소식 ----------
// 기기마다 어디까지 봤는지 기억한다. 앱을 연 뒤에 본 것은 닫을 때까지 계속 강조한다.
const seenNews = () => { try { return JSON.parse(localStorage.getItem('seen-news')) ?? {}; } catch { return {}; } };
const seenBefore = seenNews();
const unread = (x) => x.news.length > 0 && x.news[0].id > (seenNews()[x.id] ?? 0);
const isFresh = (x) => x.news.length > 0 && (x.news[0].trade_date === data.run?.trade_date || x.news[0].id > (seenBefore[x.id] ?? 0));
function markSeen(x) {
  try { if (unread(x)) localStorage.setItem('seen-news', JSON.stringify({ ...seenNews(), [x.id]: x.news[0].id })); } catch { /* 저장할 수 없으면 표시만 남는다 */ }
}
const CHANGED = [['target', '목표가', won], ['stop', '손절가', won], ['maxDays', '보유 기간', (n) => `${n}거래일`]];
const moved = (v) => (v.opinion.update ? CHANGED.filter(([k]) => v.opinion.update[k] !== v.opinion.update.before[k]) : []);
const newsTitle = (v) => (v.action === 'sell' ? '매도 의견이 나왔어요' : moved(v).length ? '보유 계획을 바꿨어요' : '큰 소식이 있어요');
const newsView = (v, fresh) => h('section', { class: `news${fresh ? ' fresh' : ''}` },
  h('h3', null, newsTitle(v), h('small', null, day(v.trade_date))),
  moved(v).length > 0 && h('dl', null, moved(v).map(([k, label, show]) => [h('dt', null, label), h('dd', null, h('s', null, show(v.opinion.update.before[k])), ' → ', h('b', null, show(v.opinion.update[k])))])),
  v.action === 'sell' ? list(v.opinion.reasons) : h('p', null, v.opinion.update.why), v.opinion.sources.slice(0, 2).map(source));

const priceTag = (x) => h('span', { class: 'tag' }, x.price ? [h('b', null, h('small', null, '현재가'), won(x.price.value)),
  x.prevClose && h('span', null, `전날 종가 ${won(x.prevClose)} `, h('b', { class: tone(x.change) }, pct(x.change))),
  h('small', { class: x.price.live && 'live' }, `${x.price.at} 기준`)] : h('b', null, '시세 없음'));
// 계획을 한눈에: 얼마에 사서, 얼마를 기대하고, 얼마까지 잃을 수 있는지. 비율은 살 구간의 윗값 기준이다.
const planStrip = (p) => h('dl', { class: 'strip' },
  h('div', null, h('dt', null, '살 가격'), h('dd', null, `${p.buyLow === null ? '' : `${p.buyLow.toLocaleString('ko-KR')}~`}${p.buyHigh.toLocaleString('ko-KR')}`)),
  h('div', null, h('dt', null, '목표'), h('dd', { class: 'up' }, pct(p.target / p.buyHigh - 1))),
  h('div', null, h('dt', null, '손절'), h('dd', { class: 'down' }, pct(p.stop / p.buyHigh - 1))));

function topView() {
  const { top, run, days, seen } = data;
  return [outlookView(run), afternoonView(), h('h2', { class: 'lead' }, top.length ? `오늘 살 만한 종목 ${top.length}개` : '오늘은 살 만한 종목이 없습니다'),
    !top.length && h('p', { class: 'quiet' }, run ? '60점을 넘은 종목이 없으면 억지로 채우지 않습니다.' : '새 추천은 거래일 아침에 올라옵니다.'),
    top.map((x) => {
      const p = x.now.plan, n = dayCount(x.first_date, x.now.trade_date, days);
      return h('a', { class: 'stock pick', href: `#rec-${x.id}` },
        avoid(x) && h('p', { class: 'flag' }, h('b', null, `오후 점검: ${verdict(x)}`), h('span', null, lead(x.review.opinion.reasons[0]))),
        h('span', { class: 'title' }, h('b', { class: 'rank' }, x.now.rank), h('span', { class: 'name' }, x.name, h('small', null, `${x.now.score}점, ${horizon(x)}, ${n === 1 ? '새 추천' : `추천 ${n}일째`}`)), priceTag(x)),
        stockChart(x, p), planStrip(p),
        h('p', null, lead(x.now.opinion.reasons[0])),
        h('p', { class: 'quiet' }, `살 시간 ${p.buyFrom}~${p.buyTo}${x.price && !avoid(x) ? `. ${x.price.at} 기준 ${STATE[buyState(x.price.value, p)]}` : ''}`));
    }),
    seen.length > 0 && [h('h2', { class: 'lead' }, `함께 살펴본 종목 ${seen.length}개`), h('p', { class: 'quiet' }, '60점에 못 미쳐 추천하지 않았습니다. 가격은 산다면 참고할 값입니다. 누르면 자세한 이유가 나옵니다.'),
      seen.map((x) => h('a', { class: 'stock', href: `#see-${x.code}` },
        h('span', { class: 'title' }, h('span', { class: 'name' }, x.name, h('small', null, `${x.score}점, ${Math.max(0, 60 - x.score)}점 모자람`)), priceTag(x)),
        stockChart(x, x.opinion.plan), x.opinion.plan && planStrip(x.opinion.plan), h('p', null, h('b', null, '걸리는 점 '), lead(x.opinion.counter[0]))))]];
}

function seenView(code) {
  const x = data.seen.find((r) => r.code === code);
  if (!x) return [h('h1', null, '종목을 찾을 수 없습니다'), h('p', null, h('a', { href: '#top' }, '오늘 화면으로 돌아가기'))];
  return [h('div', { class: 'title' }, h('h1', { class: 'name' }, x.name), priceTag(x)),
    h('p', null, h('strong', null, '추천이 아닙니다. '), '아래 가격은 산다면 참고할 값이고, 이 종목은 알림과 모의투자 채점에서 빠집니다.'), stockChart(x, x.opinion.plan, { big: true }),
    x.opinion.plan && [planStrip(x.opinion.plan), planRows(x.opinion.plan)], opinionView(x.opinion)];
}

const source = (x) => x?.url?.startsWith('https://') && h('p', { class: 'src' }, h('a', { href: x.url, target: '_blank', rel: 'noopener noreferrer' }, x.title), x.date && ` (${day(x.date)})`);
const PARTS = [['earnings', '실적', 40], ['flow', '수급', 15], ['news', '뉴스와 전망', 25], ['trend', '추세', 20]];
function scoreBars(scores) {
  const total = PARTS.reduce((sum, [k]) => sum + scores[k], 0);
  return [h('p', { class: 'total' }, h('b', null, total), '점 (100점 중, 60점부터 추천)'), h('dl', { class: 'bars' }, PARTS.map(([k, label, max]) => {
    const fillBar = h('i');
    fillBar.style.width = `${(scores[k] / max) * 100}%`;
    return [h('dt', null, label), h('dd', null, h('span', { class: 'bar', 'aria-hidden': 'true' }, fillBar), `${scores[k]} / ${max}`)];
  }))];
}

function opinionView(o) {
  return [o.scores && scoreBars(o.scores), h('h3', null, '이렇게 본 이유'), points(o.reasons),
    o.outlook && [h('h3', null, '앞으로의 전망'), h('p', null, o.outlook)],
    h('h3', null, '반대로 볼 이유'), points(o.counter),
    o.invalidation?.length > 0 && [h('h3', null, '판단이 바뀌는 조건'), list(o.invalidation)],
    h('h3', null, '출처'), o.sources.map(source),
    h('p', { class: 'quiet' }, `${day(o.dataDate)}까지의 데이터로 판단했습니다.`)];
}

const tradeRows = (x) => [h('h2', null, '내 매매 기록'), x.trades.map((t) => h('div', { class: 'row' },
  h('span', null, `${day(kst(t.traded_at))} ${t.side === 'buy' ? '구매' : '판매'} ${t.qty}주, ${won(t.price)}`),
  h('button', { class: 'plain', onclick: () => tradeDialog(x, t.side, t) }, '고치기')))];

function planRows(p, from, changed = []) {
  const mark = (k) => (changed.includes(k) ? 'changed' : '');
  return h('dl', null,
    !from && [h('dt', null, '매수'), h('dd', null, `${p.buyFrom}~${p.buyTo}, ${range(p)}`), h('dt', null, '사지 않기'), h('dd', null, `${won(p.skipAbove)} 초과`)],
    h('dt', null, '목표가'), h('dd', { class: `up ${mark('target')}` }, won(p.target)),
    h('dt', null, '손절가'), h('dd', { class: `down ${mark('stop')}` }, won(p.stop)),
    h('dt', null, '보유 기간'), h('dd', { class: mark('maxDays') }, from ? `${day(lastDay(from, p.maxDays, data.days))}까지 (${p.maxDays}거래일)` : `최대 ${p.maxDays}거래일`));
}

function detailView(id) {
  const x = data.items.find((r) => r.id === id);
  if (!x?.now) return [h('h1', null, '추천을 찾을 수 없습니다'), h('p', null, h('a', { href: '#top' }, 'Top 5로 돌아가기'))];
  const holding = x.pos.qty > 0, v = x.now, plan = holding ? x.plan ?? v.plan : v.plan;
  const fresh = holding && isFresh(x), changed = fresh ? moved(x.news[0]).map(([k]) => k) : [];
  const told = x.news[0]?.action === 'sell' && x.news[0].id === x.review?.id; // 오후 점검 칸이 같은 내용을 보여준다
  if (holding) markSeen(x);
  const profit = holding && x.price && gain(x.pos.qty, x.pos.avgPrice, x.price.value, x.cost);
  const buyable = !holding && data.top.includes(x);
  return [h('div', { class: 'title' }, h('h1', { class: 'name' }, x.name), priceTag(x)),
    h('p', { class: 'quiet' }, holding ? `${x.pos.qty}주 보유, 평균 ${won(x.pos.avgPrice)}` :
      buyable ? `${rankText(x)}, 추천 ${dayCount(x.first_date, x.now.trade_date, data.days)}일째, 예상 보유 ${horizon(x)}` : '지금은 Top 5에 없는 추천입니다.'),
    holding && x.news.length > 0 && !told && newsView(x.news[0], fresh),
    x.review && reviewView(x, told && fresh),
    buyable && x.price && !avoid(x) && h('p', null, h('strong', null, STATE[buyState(x.price.value, plan)])),
    profit !== false && profit !== null && profit !== undefined && h('p', null, '지금 팔면 ', h('strong', { class: tone(profit) }, signed(profit)), ' (수수료와 세금을 뺀 추정)'),
    stockChart(x, plan, { big: true, bought: holding && x.pos.avgPrice }), !holding && planStrip(plan), planRows(plan, holding && kst(x.pos.lot.traded_at).slice(0, 10), changed),
    buyable && h('div', { class: 'actions' }, h('button', { class: 'primary', onclick: () => tradeDialog(x, 'buy') }, '구매함'), h('button', { onclick: () => hide(x) }, '관심 없음')),
    holding && h('div', { class: 'actions' }, h('button', { class: 'primary', onclick: () => tradeDialog(x, 'sell') }, '판매함'), h('button', { onclick: () => tradeDialog(x, 'buy') }, '더 구매함')),
    holding && x.news.length > 1 && [h('h2', null, '지난 변경과 소식'), x.news.slice(1).map((n) => newsView(n))],
    opinionView(v.opinion), x.trades.length > 0 && tradeRows(x)];
}

function holdView() {
  const { held, sold } = data;
  return [h('div', { class: 'head' }, h('h1', null, '보유')),
    !held.length && h('p', { class: 'quiet' }, '보유한 종목이 없습니다. 증권사 앱에서 산 뒤 추천 화면의 "구매함"을 누르면 여기로 옮겨집니다.'),
    [...held].sort((a, b) => isFresh(b) - isFresh(a)).map((x) => {
      const plan = x.plan ?? x.now.plan, latest = isFresh(x) && x.news[0], profit = x.price && gain(x.pos.qty, x.pos.avgPrice, x.price.value, x.cost);
      return h('a', { class: `stock${latest ? ' fresh' : ''}`, href: `#rec-${x.id}` },
        latest && h('p', { class: 'flag' }, h('b', null, newsTitle(latest)), moved(latest).map(([k, label, show]) => h('span', null, `${label} ${show(latest.opinion.update.before[k])} → ${show(latest.opinion.update[k])}`))),
        h('span', { class: 'title' }, h('span', null, x.name), profit !== null && h('span', { class: tone(profit) }, `${signed(profit)} (${((profit / (x.pos.qty * x.pos.avgPrice)) * 100).toFixed(1)}%)`)),
        stockChart(x, plan, { bought: x.pos.avgPrice }),
        h('p', null, `${x.pos.qty}주, 평균 ${won(x.pos.avgPrice)}, 현재 ${priceLine(x)}`),
        h('p', { class: 'quiet' }, `${day(lastDay(kst(x.pos.lot.traded_at).slice(0, 10), plan.maxDays, data.days))}까지 보유`));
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
    // 평균에는 모두 넣고, 목록은 최근 2주만 보여준다.
    sims.filter((x) => !x.dismissed && x.first_date >= recentFrom(kst().slice(0, 10))).map(simRow)];
}

function watchView() {
  const rows = watchList(data.items, data.past, data.cost, kst().slice(0, 10));
  return [h('h2', { class: 'lead' }, '안 산 종목은 어떻게 됐을까'),
    h('p', { class: 'quiet' }, '최근 2주 동안 나온 종목을 살 가격의 중간값에 샀다고 가정했습니다. 누르면 그래프가 나오고, X를 누르면 목록에서 지워집니다.'),
    rows.length ? h('ul', { class: 'watch' }, rows.map(watchRow)) : h('p', null, '보여줄 종목이 없습니다.')];
}
function watchRow({ x, a, plan, from }) {
  const diff = a.value / a.price - 1, status = a.exit ? `${EXIT[a.exit.reason]} ${day(a.exit.date)}에 끝남` : a.days ? `산 지 ${a.days}거래일째` : '아직 장이 열리지 않음';
  return h('li', null, h('details', null,
    h('summary', null, h('span', null, h('b', null, x.name), h('small', null, `${day(from)} 추천, ${won(a.price)}`)),
      h('span', { class: 'result' }, h('b', { class: tone(diff) }, pct(diff)), h('small', null, won(a.value)))),
    stockChart(x, plan, { bought: a.price, since: a.date }),
    h('p', null, `${status}. 수수료와 세금까지 빼면 `, h('b', { class: tone(a.net) }, pct(a.net))),
    x.versions && h('p', null, h('a', { href: `#rec-${x.id}` }, '추천 이유 보기'))),
  h('button', { class: 'remove', 'aria-label': `${x.name} 지우기`, onclick: () => dismiss(x) }, '×'));
}
async function dismiss(x) {
  const set = (dismissed) => {
    const query = db.from(x.versions ? 'recommendations' : 'backtests').update({ dismissed });
    return get(x.versions ? query.eq('id', x.id) : query.eq('trade_date', x.trade_date).eq('code', x.code)).then(refresh);
  };
  try {
    await set(true);
    toast(`${x.name}을(를) 지웠습니다`, '되돌리기', () => set(false).then(() => toast('다시 보입니다'), (e) => toast(reason(e))));
  } catch (e) { toast(`지우지 못했습니다. ${reason(e)}`); }
}
function scoreView() {
  const { scored, cost } = data, c = cost.KOSPI;
  return [h('div', { class: 'head' }, h('h1', null, '성적')),
    watchView(), h('h2', { class: 'lead' }, '모의투자 채점'),
    h('p', { class: 'quiet' }, '산 것과 관계없이 모든 추천을 모의투자로 채점합니다. 평균은 전체 기간이고, 종목은 최근 2주만 보입니다. 내 실제 손익은 보유 화면에 있습니다.'),
    !scored.length && h('p', { class: 'quiet' }, '아직 채점한 추천이 없습니다. 추천이 나온 날 장이 끝나면 채워집니다.'),
    scored.length > 0 && [scoreBlock('1~2주 추천', scored.filter((x) => x.horizon === 'short')), scoreBlock('1~3개월 추천', scored.filter((x) => x.horizon === 'long'))],
    c && h('p', { class: 'quiet note' }, `수익률은 살 때와 팔 때 수수료 ${+(c.fee * 100).toFixed(4)}%씩, 매도세 ${+(c.sellTax * 100).toFixed(4)}%, 체결 오차 ${+(c.slip * 100).toFixed(4)}%씩을 뺀 값입니다. 과거 성적이 앞으로의 수익을 보장하지 않습니다.`)];
}

// ---------- 설정 ----------
const VERSION = 'ver1.5'; // 새 버전을 낼 때 git 태그와 함께 올린다
const HELP = { kis: '가격과 수급을 받습니다. 하루짜리 접속 토큰은 앱이 알아서 새로 받습니다. 아래는 1년마다 다시 신청하는 키의 기한입니다.',
  data_go: '전 종목의 하루 시세를 받습니다. 키 하나를 계속 씁니다. 기한은 신청한 계정의 마이페이지, 활용기간에 나옵니다. 비워 두어도 기한이 지나면 여기에 원인이 표시됩니다.',
  dart: '공시와 실적을 받습니다. 기한이 따로 안내되어 있지 않습니다.', claude: '평일 아침 7시 30분쯤 종목을 평가하고, 오후 2시 40분쯤 추천과 보유 종목을 다시 점검합니다. Claude 구독 사용량을 씁니다.' };
function settingsView() {
  const today = kst().slice(0, 10);
  return [h('div', { class: 'head' }, h('h1', null, '설정')), h('h2', null, '연결 상태'),
    ['claude', 'kis', 'data_go', 'dart'].map((id) => data.services.find((x) => x.id === id)).filter(Boolean).map((x) => {
      const state = serviceState(x), left = expiry(x.expires_on, today), at = state.tone === 'bad' ? x.last_error_at : x.last_ok;
      const keyed = x.id === 'kis' || x.id === 'data_go';
      const input = h('input', { type: 'date', value: x.expires_on ?? '', 'aria-label': `${x.name} 키 기한`, onchange: async () => {
        try {
          await get(db.from('services').update({ expires_on: input.value || null }).eq('id', x.id));
          toast('기한을 저장했습니다');
          await refresh();
        } catch (e) { toast(`저장하지 못했습니다. ${reason(e)}`); }
      } });
      return h('section', { class: 'service' },
        h('p', { class: 'title' }, h('span', null, x.name), h('span', { class: `state ${state.tone}` }, { ok: '정상', bad: '문제 있음', idle: '기록 없음' }[state.tone])),
        state.tone === 'bad' && h('p', null, h('strong', null, state.text)),
        at && h('p', { class: 'quiet' }, `${state.tone === 'bad' ? '오류가 난 때' : '마지막 성공'} ${when(kst(at))}`),
        h('p', { class: 'quiet' }, HELP[x.id]),
        keyed && h('label', null, h('span', null, '키 기한 ', left ? h('b', { class: left.tone }, left.text) : h('b', { class: 'warn' }, '아직 모름')), input));
    }),
    h('h2', null, '계정'), h('p', { class: 'quiet' }, native ? '로그아웃하면 위젯의 추천이 지워지고 이 앱의 알림도 꺼집니다.' : '알림과 위젯은 설치한 앱에서만 됩니다.'), h('button', { onclick: logout }, '로그아웃'),
    native && [h('h2', null, '알림과 위젯'), h('p', null, native.pushToken?.() ? '이 앱으로 알림이 옵니다.' : '알림이 꺼져 있습니다. 화면 위쪽의 알림 켜기를 눌러 주세요.'), h('p', null, '위젯은 홈 화면의 빈 곳을 길게 눌러 위젯에서 Riceant를 고르면 나옵니다.')],
    h('h2', null, '앱 정보'), h('p', null, `Riceant ${VERSION}${native ? '' : ' (Chrome에서 실행)'}`), h('p', null, h('a', { href: 'Riceant.apk', download: 'Riceant.apk' }, '안드로이드 설치 파일 받기 (APK)'))];
}

function render() {
  const hash = location.hash.slice(1) || 'top', rec = hash.match(/^rec-(\d+)$/), see = hash.match(/^see-(\w+)$/);
  const view = rec ? detailView(+rec[1]) : see ? seenView(see[1]) : hash === 'hold' ? holdView() : hash === 'score' ? scoreView() : hash === 'settings' ? settingsView() : topView();
  document.body.dataset.view = rec || see ? 'rec' : hash;
  $('view').replaceChildren(...view.flat(9).filter(Boolean));
  $('tabs').hidden = false;
  for (const a of $('tabs').children) a.toggleAttribute('aria-current', a.hash === `#${see ? 'top' : hash}`);
  const count = data.held.filter(unread).length, tab = $('tabs').querySelector('[href="#hold"]');
  tab.querySelector('.count')?.remove();
  if (count) tab.append(h('span', { class: 'count' }, count, h('span', { class: 'hidden' }, '개 새 소식')));
}

// ---------- 상단 상태 ----------
function notices() {
  const out = [], now = kst(), today = now.slice(0, 10), time = now.slice(11);
  if (isOpenDay(today, data.days) && time >= '08:30' && data.run?.trade_date !== today)
    out.push(h('p', null, '오늘 분석이 없습니다. 아래는 지난 분석입니다.', h('a', { href: '#settings' }, '원인 보기')));
  if (isOpenDay(today, data.days) && time >= '15:15' && data.held.length + data.top.length > 0 && data.afternoon?.trade_date !== today)
    out.push(h('p', null, '오늘 오후 점검이 없습니다. 보유 종목은 현재가와 손절가를 직접 확인해 주세요.'));
  for (const x of data.services) {
    const left = expiry(x.expires_on, today);
    if (serviceState(x).tone === 'bad') out.push(h('p', null, `${x.name}에 문제가 있습니다.`, h('a', { href: '#settings' }, '원인 보기')));
    else if (left && left.tone !== 'ok') out.push(h('p', null, `${x.name} 키 기한이 ${left.text === '오늘까지' ? '오늘까지입니다' : left.text.replace('남음', '남았습니다').replace('지남', '지났습니다')}.`, h('a', { href: '#settings' }, '확인')));
  }
  const times = [...data.top, ...data.held].map((x) => x.minuteAt), latest = times.filter(Boolean).sort().at(-1);
  if (isOpenDay(today, data.days) && priceStalled(times, time, Date.now()))
    out.push(h('p', null, latest ? `가격 알림이 멈췄습니다. 마지막 확인 ${day(kst(latest))} ${kst(latest).slice(11)}` : '가격 알림이 아직 시작되지 않았습니다.'));
  if (data.priceError) out.push(h('p', null, `현재가를 받지 못했습니다. ${data.priceError}`, h('button', { onclick: updatePrices }, '다시 받기')));
  if (native && !native.pushToken?.()) out.push(h('p', null, '알림이 꺼져 있음', h('button', { onclick: () => (native.enablePush ? native.enablePush() : toast('설정 맨 아래에서 새 설치 파일을 받아 업데이트해 주세요.')) }, '알림 켜기')));
  $('notices').replaceChildren(...out);
}

addEventListener('push', async (e) => { // 앱이 알림 주소를 받았거나 실패했다
  try {
    if (e.detail) return toast(e.detail);
    await saveApp();
    toast('알림을 켰습니다');
    render();
    notices();
  } catch (err) { toast(`알림을 켜지 못했습니다. ${reason(err)}`); }
});
const saveApp = () => get(db.from('push_subscriptions').upsert({ endpoint: `fcm:${native.pushToken()}`, keys: {} }));
let toastTimer;
function toast(text, action, onclick) {
  clearTimeout(toastTimer);
  $('toast').replaceChildren(h('div', null, h('span', null, text), action && h('button', { onclick }, action)));
  toastTimer = setTimeout(() => $('toast').replaceChildren(), 7000);
}
// 무엇이 문제이고 무엇을 하면 되는지 적는다.
function reason(e) {
  const text = String(e?.message ?? e);
  if (e?.code === '23514') return text; // DB가 만든 수량 안내
  if (!navigator.onLine) return '인터넷이 끊겼습니다. 연결한 뒤 다시 눌러 주세요.';
  if (/fetch|network/i.test(text)) return '서버에 접속하지 못했습니다. 잠시 뒤 다시 눌러 주세요. 계속되면 Supabase 프로젝트가 멈췄는지 확인해 주세요.';
  if (e?.code === 'PGRST301' || e?.code === 'PGRST303' || /jwt/i.test(text)) return '로그인이 만료됐습니다. 로그아웃한 뒤 다시 로그인해 주세요.';
  if (e?.code === '42501') return '이 계정에는 권한이 없습니다. 앱 주인 계정으로 로그인했는지 확인해 주세요.';
  if (e?.status === 429) return '너무 여러 번 시도했습니다. 몇 분 뒤 다시 해 주세요.';
  return `다시 시도해 주세요. (${text})`;
}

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
  $('view').replaceChildren(h('div', { class: 'head' }, h('h1', { class: 'brand' }, h('img', { src: 'icon.png', alt: '', width: 56, height: 56 }), 'Riceant')), h('form', { onsubmit: async (e) => {
    e.preventDefault();
    button.disabled = true;
    error.textContent = '';
    const { error: failed } = await db.auth.signInWithPassword({ email: email.value, password: password.value });
    button.disabled = false;
    if (failed) error.textContent = failed.code === 'invalid_credentials' ? '이메일이나 비밀번호가 맞지 않습니다.' : `로그인하지 못했습니다. ${reason(failed)}`;
    else await refresh();
  } }, h('label', null, '이메일', email), h('label', null, '비밀번호', password), error, button));
}

// 위젯이 추천만 읽을 수 있게 이 폰의 열쇠를 등록한다. 서버에는 해시만 보낸다.
async function widgetHash() {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(native.widgetToken())));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function linkWidget() {
  await get(db.from('widget_tokens').upsert({ token_hash: await widgetHash() }, { ignoreDuplicates: true }));
  native.refreshWidget();
  if (native.pushToken?.()) await saveApp(); // 주소가 바뀌었을 수 있다
}
async function logout() {
  try {
    if (native) {
      await get(db.from('widget_tokens').delete().eq('token_hash', await widgetHash()));
      if (native.pushToken?.()) await get(db.from('push_subscriptions').delete().eq('endpoint', `fcm:${native.pushToken()}`));
      native.clearWidget();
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
    notices();
    if (native) linkWidget().catch((e) => toast(`위젯과 알림을 연결하지 못했습니다. ${reason(e)}`));
    updatePrices().catch(() => {}); // 저장된 가격을 먼저 보여주고 현재가로 바꾼다
  } catch (e) {
    if (data) return toast(`새로 불러오지 못했습니다. ${reason(e)}`);
    $('view').replaceChildren(h('h1', null, '불러오지 못했습니다'), h('p', null, reason(e)), h('button', { onclick: refresh }, '다시 불러오기'));
  }
}

addEventListener('hashchange', () => { if (data) { render(); scrollTo(0, 0); $('view').focus({ preventScroll: true }); } });
// 닫지 않고 오래 둔 앱은 화면 파일까지 새로 받는다. 입력하던 중이면 그대로 둔다.
const openedAt = Date.now();
document.addEventListener('visibilitychange', () => {
  if (document.hidden || $('dialog').open) return;
  const typing = [...document.querySelectorAll('#view form input')].some((i) => i.value);
  if (Date.now() - openedAt > 10 * 60e3 && navigator.onLine && !typing) location.reload();
  else if (data && Date.now() - loadedAt > 60e3) refresh();
});
setInterval(() => { if (!document.hidden && data && kst().slice(11) <= '15:31') updatePrices().catch(() => {}); }, 30e3);
await refresh();
