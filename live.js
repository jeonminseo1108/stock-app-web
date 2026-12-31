// 하루의 어느 때인지. 거래량이 0이면 아직 열리지 않은 날(예: 새해 첫날 10시 개장)로 본다.
export const phase = (time, openDay, volume) => (!openDay || time < '09:00' || !volume ? null : time <= '15:30' ? 'now' : 'closed');

export function applyQuote(x, q, today, time, openDay) {
  const now = phase(time, openDay, q.volume);
  if (!now) return;
  x.price = { value: q.price, at: now === 'now' ? `지금 ${time}` : '오늘 마감', live: now === 'now' };
  x.prevClose = q.before; // x.before는 지난번 추천이다
  x.change = q.before ? q.price / q.before - 1 : null;
  x.bars = [...(x.bars ?? []).filter((b) => b.date !== today), { date: today, open: q.open, high: q.high, low: q.low, close: q.price, volume: q.volume }];
}
