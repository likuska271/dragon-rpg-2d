// SkyCliff на GitHub Pages: Pages не отдаёт .gz с Content-Encoding,
// а несжатый index.wasm (43,7 МБ) не влезает в браузерную загрузку GitHub (25 МБ).
// Поэтому в репозитории лежат index.wasm.gz / index.pck.gz, а этот
// service worker перехватывает запросы движка Godot к index.wasm / index.pck,
// качает .gz и распаковывает на лету.
self.addEventListener('install', (e) => { self.skipWaiting(); });
self.addEventListener('activate', (e) => { e.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', (e) => {
	const url = new URL(e.request.url);
	if (url.origin !== self.location.origin) return;
	const name = url.pathname.split('/').pop();
	if (name !== 'index.wasm' && name !== 'index.pck') return;
	e.respondWith((async () => {
		const res = await fetch(url.pathname + '.gz');
		if (!res.ok || !res.body) return res;
		const stream = res.body.pipeThrough(new DecompressionStream('gzip'));
		return new Response(stream, {
			headers: {
				'Content-Type': name.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream',
				'Cache-Control': 'public, max-age=3600',
			},
		});
	})());
});
