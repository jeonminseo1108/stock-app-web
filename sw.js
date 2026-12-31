// 앱이 항상 최신 화면을 받게 한다. 알림은 설치한 앱이 직접 받는다.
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
