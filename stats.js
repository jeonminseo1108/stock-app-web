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
