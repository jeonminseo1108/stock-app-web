const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

// sims: { status, netReturn, indexReturn, missing }. 수익률은 비용을 뺀 비율이다(0.01 = 1%).
export function summarize(sims) {
  const count = (status) => sims.filter((s) => s.status === status).length;
  const done = sims.filter((s) => s.status === 'closed'), net = done.map((s) => s.netReturn);
  const compared = done.filter((s) => s.indexReturn !== null);
  const closed = done.length, unfilled = count('unfilled');
  return {
    closed, unfilled, frozen: count('frozen'), open: count('open'), waiting: count('waiting'),
    missing: done.filter((s) => s.missing?.length).length,
    avgNet: mean(net),
    avgExcess: mean(compared.map((s) => s.netReturn - s.indexReturn)),
    compared: compared.length,
    winRate: mean(net.map((n) => +(n > 0))),
    worst: closed ? Math.min(0, ...net) : null,
    unfilledRate: closed + unfilled ? unfilled / (closed + unfilled) : null,
    enough: closed >= 30,
  };
}

// times: 화면에 보이는 종목들의 마지막 분봉 시각(없으면 null). 거래일에만 부른다.
export function priceStalled(times, time, now) {
  if (!times.length || time < '09:20' || time > '15:30') return false;
  return now - Math.max(...times.map((t) => (t ? new Date(t).getTime() : 0))) > 15 * 60e3;
}

// 살 가격의 중간값에 샀다고 가정한 결과. sameDay면 date에 그 값까지 내려와야 산다.
// 하루 봉만 보므로 같은 날 둘 다 닿으면 손절로 보고, 산 날의 고가는 사기 전이었을 수 있어 목표로 치지 않는다.
export function assumed(bars, date, plan, r, sameDay = false) {
  const at = bars.findIndex((b) => b.date === date);
  if (at < 0) return null;
  const price = Math.round(((plan.buyLow ?? plan.buyHigh) + plan.buyHigh) / 2), start = sameDay ? at : at + 1, after = bars.slice(start, start + plan.maxDays);
  if (sameDay && bars[at].low > price) return { date, price, value: price, days: 0, net: 0, exit: null, skipped: true };
  let value = bars[at].close, exit = null, days = 0;
  for (const b of after) {
    days++;
    const reason = b.low <= plan.stop ? 'stop' : b.high >= plan.target && b.date !== date ? 'target' : days === plan.maxDays ? 'time' : null;
    value = reason === 'stop' ? Math.min(b.open, plan.stop) : reason === 'target' ? plan.target : b.close;
    if (reason) { exit = { date: b.date, reason }; break; }
  }
  // 채점(costs.ts의 netReturn)과 같은 비용
  const net = (value * (1 - r.slip) * (1 - r.fee - r.sellTax)) / (price * (1 + r.slip) * (1 + r.fee)) - 1;
  return { date, price, value, days, net, exit };
}
