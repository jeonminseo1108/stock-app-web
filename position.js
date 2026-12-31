// 매도세와 수수료를 뺀 손익. 실제 체결가라 체결 오차는 넣지 않는다.
export const gain = (qty, avgPrice, price, r) => qty * price * (1 - r.fee - r.sellTax) - qty * avgPrice * (1 + r.fee);

// lot: 지금 보유분을 처음 산 기록. 목표가와 손절가는 이때의 추천 조건을 쓴다.
export function position(trades, rates) {
  const order = (t) => [Date.parse(t.traded_at), t.side === 'sell' ? 1 : 0, t.id];
  const rows = trades.map((t) => [order(t), t]).sort(([a], [b]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  let qty = 0, avgPrice = 0, realized = 0, lot = null;
  for (const [, t] of rows) {
    if (t.side === 'buy') {
      if (!qty) lot = t;
      avgPrice = (qty * avgPrice + t.qty * t.price) / (qty + t.qty);
      qty += t.qty;
    } else {
      realized += gain(t.qty, avgPrice, t.price, rates);
      qty -= t.qty;
    }
  }
  return { qty, avgPrice: qty ? avgPrice : 0, realized, lot: qty ? lot : null };
}

// 산 날의 계획에서 시작해, 그 뒤 분석이 고친 것 중 가장 최근 것을 쓴다. 서버의 positions.ts와 같다.
export const heldPlan = (versions, bought) =>
  (versions.filter((v) => v.id > bought && v.opinion?.update).sort((a, b) => b.id - a.id)[0] ?? versions.find((v) => v.id === bought))?.plan;

// 오후 점검을 그 추천의 기록처럼 다룬다. id는 그날까지의 마지막 기록 바로 뒤가 되게 한다. 서버의 positions.ts와 같다.
export const withReviews = (versions, afternoons, recId) => [...versions, ...afternoons.flatMap((a) => a.reviews.filter((r) => r.recId === recId).map((r) => ({ ...r,
  id: Math.max(0, ...versions.filter((v) => v.trade_date <= a.trade_date).map((v) => v.id)) + Date.parse(a.finished_at) / 1e13, trade_date: a.trade_date, at: a.finished_at, afternoon: true })))];

const nextDay = (date) => new Date(Date.parse(date) + 86400e3).toISOString().slice(0, 10);
export const isOpenDay = (date, holidays) => new Date(date).getUTCDay() % 6 !== 0 && !holidays.has(date);

// 산 날을 1일째로 세어 days번째 거래일
export function lastDay(from, days, holidays) {
  let date = from;
  for (let left = days - 1; left > 0;) {
    date = nextDay(date);
    if (isOpenDay(date, holidays)) left--;
  }
  return date;
}

export function dayCount(from, to, holidays) {
  let n = 1;
  for (let d = from; d < to;) {
    d = nextDay(d);
    if (isOpenDay(d, holidays)) n++;
  }
  return n;
}

export function buyState(price, { buyLow, buyHigh, skipAbove, stop }) {
  if (price <= stop) return 'broken';
  if (price > skipAbove) return 'skip';
  if (price > buyHigh) return 'above';
  return buyLow !== null && price < buyLow ? 'below' : 'in';
}
