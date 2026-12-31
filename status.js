export function serviceState(s) {
  if (s.last_error_at && !(Date.parse(s.last_ok) > Date.parse(s.last_error_at))) return { tone: 'bad', text: s.last_error };
  return s.last_ok ? { tone: 'ok', text: '정상' } : { tone: 'idle', text: '아직 접속한 적이 없습니다.' };
}

export function expiry(date, today) {
  if (!date) return null;
  const left = Math.round((Date.parse(date) - Date.parse(today)) / 86400e3);
  if (left < 0) return { tone: 'bad', text: `${-left}일 지남` };
  return { tone: left <= 30 ? 'warn' : 'ok', text: left ? `${left}일 남음` : '오늘까지' };
}
