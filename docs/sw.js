// SkyCliff v41 на GitHub Pages: в репозитории лежат index.wasm.gz / index.pck.gz,
// этот service worker перехватывает запросы движка к index.wasm / index.pck,
// качает .gz и распаковывает на лету. ?v=41 в URL .gz обходит HTTP-кэш
// прошлой версии, иначе пара wasm/pck/html может перемешаться.
self.addEventListener('install', (e) => { self.skipWaiting(); });
self.addEventListener('activate', (e) => { e.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', (e) => {
	const url = new URL(e.request.url);
	if (url.origin !== self.location.origin) return;
	const name = url.pathname.split('/').pop();
	if (name !== 'index.wasm' && name !== 'index.pck') return;
	e.respondWith((async () => {
		const res = await fetch(url.pathname + '.gz?v=41');
		if (!res.ok || !res.body) return res;
		const stream = res.body.pipeThrough(new DecompressionStream('gzip'));
		return new Response(stream, {
			headers: {
				'Content-Type': name.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream',
				'Cache-Control': 'no-store',
			},
		});
	})());
});
