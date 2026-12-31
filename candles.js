export const average = (xs, n) => xs.map((_, i) => (i + 1 < n ? null : xs.slice(i + 1 - n, i + 1).reduce((a, b) => a + b, 0) / n));

// 공공데이터의 전날 시세는 오후에야 올라온다. 아침 분석이 받은 시세가 있으면 그것을 먼저 쓴다.
export function mergeBars(daily, packet) {
  const close = packet?.closes?.at(-1);
  const extra = packet?.bars ?? (packet ? [{ date: packet.last_date, open: close, high: close, low: close, close, volume: 0 }] : []);
  const byDate = new Map((packet?.bars ? [...daily, ...extra] : [...extra, ...daily]).map((b) => [b.date, b]));
  return [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
}

export const monthStarts = (dates) => dates.flatMap((d, i) => (i && d.slice(0, 7) !== dates[i - 1].slice(0, 7) ? [[i, `${+d.slice(5, 7)}월`]] : []));

// ys는 위에서 아래 순서. 간격 gap을 지키며 min~max 안에 놓는다.
export function spread(ys, gap, min, max) {
  const at = [...ys];
  at.forEach((y, i) => { at[i] = Math.max(y, i ? at[i - 1] + gap : min); });
  for (let i = at.length - 1; i >= 0; i--) at[i] = Math.min(at[i], i === at.length - 1 ? max : at[i + 1] - gap);
  return at;
}
