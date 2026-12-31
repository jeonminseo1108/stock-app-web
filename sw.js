import { drawCharts } from './chart.js';

async function chartImage(charts) {
  const canvas = new OffscreenCanvas(900, 450);
  drawCharts(canvas, charts.slice(0, 5));
  const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return `data:image/png;base64,${btoa(s)}`;
}

async function show({ title, body, url, tag, charts }) {
  const options = { body, tag, icon: './icon.png', badge: './badge.png', data: { url } };
  try {
    if (charts?.length) options.image = await chartImage(charts);
  } catch {
    // 그래프를 못 그려도 글 알림은 보낸다.
  }
  await self.registration.showNotification(title, options);
}

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
// GitHub Pages는 파일을 10분 동안 다시 쓰게 한다. 앱을 열 때마다 새 화면인지 확인하고, 접속이 안 되면 저장된 것을 쓴다.
async function latest(request) {
  const res = await fetch(request, { cache: 'no-cache' });
  const headers = new Headers(res.headers);
  headers.set('cache-control', 'no-cache'); // Chrome이 메모리에 둔 파일을 다시 쓰지 않게 한다
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
self.addEventListener('fetch', (e) => {
  if (e.request.method === 'GET' && e.request.url.startsWith(self.registration.scope))
    e.respondWith(latest(e.request).catch(() => fetch(e.request)));
});
self.addEventListener('push', (e) => e.waitUntil(show(e.data.json())));
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.openWindow(new URL(e.notification.data.url, self.registration.scope)));
});
