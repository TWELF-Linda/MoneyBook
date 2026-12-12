/* 🌸 小帳本 MoneyBook — Service Worker
 *
 * 策略：
 * - 只快取 App shell（index / manifest / icons），逐項容錯。
 * - 導覽與 shell 靜態檔：stale-while-revalidate（先給快取、背景更新，離線可開）。
 * - 絕不快取跨域與 API（Apps Script / OpenRouter / 匯率等）：只處理同源 GET，
 *   且明示排除已知 API 網域，避免記帳資料被快取或攔截。
 * - 不自動 skipWaiting：新版由前端橫幅提示，使用者確認後以
 *   postMessage({ type: 'SKIP_WAITING' }) 觸發啟用。
 */
'use strict';

const MB_SW_VERSION = '2026-12-12-mb6.1';
const MB_CACHE_PREFIX = 'moneybook-shell-';
const MB_CACHE_NAME = MB_CACHE_PREFIX + MB_SW_VERSION;

const MB_APP_SHELL = [
  './',
  './index.html',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png'
];

/* 已知 API / 跨域服務網域：一律不攔截、不快取。
 * （同源檢查本來就會排除它們，這裡明示判斷作為第二道防線，
 *   也避免日後改成同源代理時誤快取資料。） */
const MB_API_HOSTS = [
  'script.google.com',
  'script.googleusercontent.com',
  'openrouter.ai'
];
const MB_API_HOST_KEYWORDS = ['exchangerate'];

function mbIsApiHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (MB_API_HOSTS.indexOf(host) !== -1) return true;
  return MB_API_HOST_KEYWORDS.some(function (keyword) {
    return host.indexOf(keyword) !== -1;
  });
}

function mbShellPathnames() {
  return MB_APP_SHELL.map(function (entry) {
    return new URL(entry, self.registration.scope).pathname;
  });
}

function mbIsShellRequest(url) {
  return mbShellPathnames().indexOf(url.pathname) !== -1;
}

function mbIsCacheableResponse(response) {
  return !!response && response.status === 200 && response.type === 'basic';
}

/* install：逐項快取 shell，單檔缺失（404 / 網路錯誤）不讓 install 全失敗。
 * 不呼叫 skipWaiting，等前端橫幅控制更新時機。 */
self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(MB_CACHE_NAME).then(function (cache) {
      return Promise.all(
        MB_APP_SHELL.map(function (entry) {
          return cache.add(entry).catch(function (err) {
            console.warn('[MoneyBook SW] shell 快取失敗（略過）：', entry, err);
          });
        })
      );
    })
  );
});

/* activate：只清本 App 的舊版 cache（不動同源其他 App 的 cache），並接管頁面。 */
self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys()
      .then(function (keys) {
        return Promise.all(
          keys
            .filter(function (key) {
              return key.indexOf(MB_CACHE_PREFIX) === 0 && key !== MB_CACHE_NAME;
            })
            .map(function (key) { return caches.delete(key); })
        );
      })
      .then(function () { return self.clients.claim(); })
  );
});

/* 前端新版橫幅：使用者確認更新後送 { type: 'SKIP_WAITING' }。 */
self.addEventListener('message', function (event) {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', function (event) {
  const request = event.request;

  /* 只處理 GET；POST 等一律不攔截（同步 / AI / 匯率請求不受影響）。 */
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch (err) {
    return;
  }

  /* 只處理 http/https；chrome-extension:、data:、blob: 等不攔截。 */
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

  /* 絕不快取跨域與 API：script.google.com、script.googleusercontent.com、
   * openrouter.ai、exchangerate 等直接放行，不 respondWith。 */
  if (mbIsApiHost(url.hostname)) return;
  if (url.origin !== self.location.origin) return;

  const isNavigation = request.mode === 'navigate';

  /* 其他同源 GET（非導覽、非 shell）：不攔截，避免快取到任何資料回應。 */
  if (!isNavigation && !mbIsShellRequest(url)) return;

  /* 導覽與 shell：stale-while-revalidate。
   * 有快取先回快取、背景抓新版更新；無快取等網路；離線且無快取時，
   * 導覽 fallback 到快取的 index.html。 */
  event.respondWith(
    caches.open(MB_CACHE_NAME).then(function (cache) {
      const cacheKey = isNavigation ? './index.html' : request;
      return cache.match(cacheKey, { ignoreSearch: isNavigation }).then(function (cached) {
        const network = fetch(request)
          .then(function (response) {
            if (mbIsCacheableResponse(response)) {
              cache.put(cacheKey, response.clone()).catch(function () { /* 快取寫入失敗不影響回應 */ });
            }
            return response;
          })
          .catch(function (err) {
            if (cached) return cached;
            if (isNavigation) {
              return cache.match('./index.html').then(function (fallback) {
                if (fallback) return fallback;
                return cache.match('./').then(function (root) {
                  if (root) return root;
                  throw err;
                });
              });
            }
            throw err;
          });

        if (cached) {
          /* 背景更新，不阻塞畫面；失敗靜默（已回快取）。 */
          event.waitUntil(network.catch(function () { /* 離線時保留舊快取 */ }));
          return cached;
        }
        return network;
      });
    })
  );
});
