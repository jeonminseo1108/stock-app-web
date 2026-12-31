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
self.addEventListener('push', (e) => e.waitUntil(show(e.data.json())));
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.openWindow(new URL(e.notification.data.url, self.registration.scope)));
});
