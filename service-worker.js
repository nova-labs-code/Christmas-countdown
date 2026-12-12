
"use strict";

const CACHE_NAME = "christmas-radio-v4";
const AUDIO_CACHE = "christmas-radio-audio-v4";
const STAGING_CACHE = "christmas-radio-audio-staging-v4";

const SPEECH_PATH = "./songs/speech.mp3";
const DURATIONS_PATH = "./songs/durations.json";
const INTERRUPTIONS_PATH = "./songs/interruptions.json";

const MANIFEST_PATHS = [DURATIONS_PATH, INTERRUPTIONS_PATH];

const SPEECH_TIMEOUT = 3000;

const CORE_FILES = [
    "./",
    "./index.html",
    "./favicon.ico",
    "./christmas-background.jpg",
    DURATIONS_PATH,
    INTERRUPTIONS_PATH,
    SPEECH_PATH
];

function scopedURL(path) {
    return new URL(path, self.registration.scope).href;
}

function isManifest(url) {
    return url.pathname.endsWith("/durations.json") ||
           url.pathname.endsWith("/interruptions.json");
}

function isSpeech(url) {
    return url.pathname.endsWith("/songs/speech.mp3");
}

async function notifyClients(message) {
    const clients = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true
    });

    for (const client of clients) {
        client.postMessage(message);
    }
}

/* =====================================================
   AUDIO RANGE SUPPORT
   ===================================================== */

async function createRangeResponse(cached, request) {
    const range = request.headers.get("Range");

    if (!range) return cached;

    const match = range.match(/bytes=(\d*)-(\d*)/);

    if (!match) return cached;

    const blob = await cached.blob();
    const size = blob.size;

    let start = match[1] ? Number(match[1]) : 0;
    let end = match[2] ? Number(match[2]) : size - 1;

    if (!match[1] && match[2]) {
        const suffixLength = Number(match[2]);
        start = Math.max(0, size - suffixLength);
        end = size - 1;
    }

    if (start >= size || start > end) {
        return new Response(null, {
            status: 416,
            headers: {
                "Content-Range": `bytes */${size}`
            }
        });
    }

    end = Math.min(end, size - 1);

    return new Response(
        blob.slice(start, end + 1),
        {
            status: 206,
            headers: {
                "Content-Type":
                    cached.headers.get("Content-Type") ||
                    "audio/mpeg",
                "Accept-Ranges": "bytes",
                "Content-Range":
                    `bytes ${start}-${end}/${size}`,
                "Content-Length": String(end - start + 1)
            }
        }
    );
}

/* =====================================================
   SPEECH AUDIO

   Network-first with a 3-second download deadline.

   The deadline includes receiving the complete MP3,
   not just receiving the response headers.

   If the download takes longer than 3 seconds,
   use the previously cached recording.
   ===================================================== */

async function fetchLatestSpeech(request, url) {
    const audioCache = await caches.open(AUDIO_CACHE);
    const coreCache = await caches.open(CACHE_NAME);

    const cached =
        await audioCache.match(url.href) ||
        await coreCache.match(url.href);

    // Offline: use the saved recording immediately.
    if (!navigator.onLine) {
        if (cached) {
            return await createRangeResponse(cached, request);
        }

        return new Response(
            "Speech audio is not available offline.",
            { status: 503 }
        );
    }

    const controller = new AbortController();

    let timeout;
    let downloadedResponse;

    try {
        timeout = setTimeout(() => {
            controller.abort();
        }, SPEECH_TIMEOUT);

        const freshRequest = new Request(url.href, {
            method: "GET",
            cache: "no-store",
            credentials: "same-origin",
            signal: controller.signal
        });

        const response = await fetch(freshRequest);

        if (
            response.status !== 200 ||
            response.type !== "basic"
        ) {
            throw new Error("Speech update returned an invalid response.");
        }

        // Read the entire MP3 before the 3-second deadline.
        const audioData = await response.arrayBuffer();

        if (controller.signal.aborted) {
            throw new Error("Speech update exceeded 3 seconds.");
        }

        downloadedResponse = new Response(audioData, {
            status: 200,
            headers: response.headers
        });

    } catch (error) {
        if (timeout) clearTimeout(timeout);

        console.warn(
            "Speech update unavailable within 3 seconds:",
            error
        );

        if (cached) {
            return await createRangeResponse(cached, request);
        }

        return new Response(
            "Speech audio is not available.",
            { status: 503 }
        );

    } finally {
        if (timeout) clearTimeout(timeout);
    }

    // The complete new recording arrived in time.
    // Update both caches independently of the download deadline.
    try {
        await audioCache.put(url.href, downloadedResponse.clone());
        await coreCache.put(url.href, downloadedResponse.clone());
    } catch (error) {
        console.warn(
            "Could not save updated speech audio:",
            error
        );
    }

    return await createRangeResponse(downloadedResponse, request);
}

/* =====================================================
   INSTALL
   ===================================================== */

self.addEventListener("install", event => {
    event.waitUntil((async () => {
        const cache = await caches.open(CACHE_NAME);

        for (const file of CORE_FILES) {
            try {
                const request = new Request(
                    scopedURL(file),
                    { cache: "reload" }
                );

                const response = await fetch(request);

                if (response.ok && response.type === "basic") {
                    await cache.put(request, response);
                }
            } catch (error) {
                console.error(
                    "Could not cache website file:",
                    file,
                    error
                );
            }
        }

        await self.skipWaiting();
    })());
});

/* =====================================================
   ACTIVATE
   ===================================================== */

self.addEventListener("activate", event => {
    event.waitUntil((async () => {
        const keys = await caches.keys();

        await Promise.all(
            keys
                .filter(key =>
                    key.startsWith("christmas-radio-") &&
                    key !== CACHE_NAME &&
                    key !== AUDIO_CACHE &&
                    key !== STAGING_CACHE
                )
                .map(key => caches.delete(key))
        );

        await self.clients.claim();
    })());
});

/* =====================================================
   AUDIO CACHE JOBS

   Normal caching:
   - Keep existing cached files.
   - Download missing files.

   Refresh:
   - Download everything into a staging cache.
   - Preserve the old cache if any file fails.
   - Replace the old cache only after a successful download.
   ===================================================== */

let cacheJob = Promise.resolve();

async function runCacheJob(files, refresh, signature, replyPort) {
    let completed = 0;
    let failed = 0;

    const destinationName = refresh
        ? STAGING_CACHE
        : AUDIO_CACHE;

    try {
        if (refresh) {
            await caches.delete(STAGING_CACHE);
        }

        const cache = await caches.open(destinationName);

        for (const file of files) {
            try {
                const url = new URL(
                    file,
                    self.registration.scope
                );

                if (url.origin !== self.location.origin) {
                    throw new Error(
                        "External audio URLs are not permitted."
                    );
                }

                // Speech is updated separately by its own network-first handler.
                if (isSpeech(url)) {
                    completed++;
                    continue;
                }

                if (!refresh) {
                    const existing = await cache.match(url.href);

                    if (existing) {
                        completed++;
                        continue;
                    }
                }

                const response = await fetch(
                    url.href,
                    refresh
                        ? { cache: "reload" }
                        : { cache: "no-store" }
                );

                if (
                    response.status !== 200 ||
                    response.type !== "basic"
                ) {
                    throw new Error(`HTTP ${response.status}`);
                }

                await cache.put(url.href, response);
                completed++;

            } catch (error) {
                failed++;

                console.error(
                    "Could not cache audio:",
                    file,
                    error
                );
            }

            const progress = {
                type: "RADIO_AUDIO_CACHE_PROGRESS",
                completed,
                total: files.length,
                failed,
                refreshed: refresh
            };

            if (replyPort) {
                replyPort.postMessage(progress);
            }

            await notifyClients(progress);
        }

        let refreshed = false;

        if (
            refresh &&
            failed === 0 &&
            completed === files.length
        ) {
            // The replacement is complete. Switch caches only now.
            await caches.delete(AUDIO_CACHE);

            const staging = await caches.open(STAGING_CACHE);
            const destination = await caches.open(AUDIO_CACHE);

            for (const request of await staging.keys()) {
                const response = await staging.match(request);

                if (response) {
                    await destination.put(request, response);
                }
            }

            await caches.delete(STAGING_CACHE);
            refreshed = true;

            // Remove stale speech from the core cache.
            const core = await caches.open(CACHE_NAME);

            await core.delete(scopedURL(SPEECH_PATH));

            // Refresh the cached manifests.
            for (const path of MANIFEST_PATHS) {
                try {
                    const response = await fetch(
                        scopedURL(path),
                        { cache: "reload" }
                    );

                    if (response.ok && response.type === "basic") {
                        await core.put(
                            scopedURL(path),
                            response
                        );
                    }
                } catch (error) {
                    console.warn(
                        "Could not refresh manifest:",
                        path,
                        error
                    );
                }
            }
        } else if (refresh) {
            await caches.delete(STAGING_CACHE);
        }

        const result = {
            type: "RADIO_AUDIO_CACHE_FINISHED",
            completed,
            total: files.length,
            failed,
            refreshed,
            signature: refreshed ? (signature || "") : ""
        };

        if (replyPort) {
            replyPort.postMessage(result);
            replyPort.close();
        }

        await notifyClients(result);

    } catch (error) {
        console.error("Audio cache job failed:", error);

        if (refresh) {
            await caches.delete(STAGING_CACHE);
        }

        const result = {
            type: "RADIO_AUDIO_CACHE_ERROR",
            message: error.message || "Audio caching failed."
        };

        if (replyPort) {
            replyPort.postMessage(result);
            replyPort.close();
        }

        await notifyClients(result);
    }
}

/* =====================================================
   MESSAGES
   ===================================================== */

self.addEventListener("message", event => {
    const data = event.data || {};

    const isRefresh = data.type === "REFRESH_RADIO_AUDIO";
    const isNormal = data.type === "CACHE_RADIO_AUDIO";

    if (!isRefresh && !isNormal) return;
    if (!Array.isArray(data.files)) return;

    const replyPort = event.ports && event.ports[0];

    cacheJob = cacheJob.then(() =>
        runCacheJob(
            data.files,
            isRefresh,
            typeof data.signature === "string"
                ? data.signature
                : "",
            replyPort
        )
    );

    event.waitUntil(cacheJob);
});

/* =====================================================
   FETCH
   ===================================================== */

self.addEventListener("fetch", event => {
    const request = event.request;

    if (request.method !== "GET") return;

    const url = new URL(request.url);

    if (url.origin !== self.location.origin) return;

    /*
     * Manifests: network first, cached fallback.
     */

    if (isManifest(url)) {
        event.respondWith((async () => {
            const cache = await caches.open(CACHE_NAME);

            try {
                const response = await fetch(request, {
                    cache: "no-store"
                });

                if (response.ok && response.type === "basic") {
                    await cache.put(url.href, response.clone());
                }

                return response;

            } catch {
                const cached = await cache.match(url.href);

                if (cached) return cached;

                const fallback = url.pathname.endsWith(
                    "/interruptions.json"
                )
                    ? '{"interruptions":[]}'
                    : '{"songs":[]}';

                return new Response(fallback, {
                    status: 503,
                    headers: {
                        "Content-Type": "application/json"
                    }
                });
            }
        })());

        return;
    }

    /*
     * Speech: network first with a 3-second deadline.
     */

    if (isSpeech(url)) {
        event.respondWith(
            fetchLatestSpeech(request, url)
        );

        return;
    }

    const isSong = url.pathname.includes("/songs/");
    const isBackground = url.pathname.endsWith(
        "/christmas-background.jpg"
    );
    const isFavicon = url.pathname.endsWith("/favicon.ico");

    if (isSong || isBackground || isFavicon) {
        event.respondWith((async () => {
            const audioCache = await caches.open(AUDIO_CACHE);
            const coreCache = await caches.open(CACHE_NAME);

            const cached =
                await audioCache.match(url.href) ||
                await coreCache.match(url.href);

            if (cached) {
                if (request.headers.get("Range") && isSong) {
                    return await createRangeResponse(
                        cached,
                        request
                    );
                }

                return cached;
            }

            try {
                const response = await fetch(request);

                if (
                    response.status === 200 &&
                    response.type === "basic"
                ) {
                    const destinationCache = isSong
                        ? audioCache
                        : coreCache;

                    try {
                        await destinationCache.put(
                            url.href,
                            response.clone()
                        );
                    } catch (error) {
                        console.warn(
                            "Could not store file:",
                            url.href,
                            error
                        );
                    }
                }

                return response;

            } catch {
                return new Response(
                    "This file is not available offline.",
                    { status: 503 }
                );
            }
        })());

        return;
    }

    /*
     * Everything else: network first, cached fallback.
     */

    event.respondWith((async () => {
        try {
            const response = await fetch(request);

            if (response.ok && response.type === "basic") {
                const cache = await caches.open(CACHE_NAME);

                await cache.put(
                    url.href,
                    response.clone()
                );
            }

            return response;

        } catch {
            const cache = await caches.open(CACHE_NAME);
            const cached = await cache.match(url.href);

            if (cached) return cached;

            if (request.mode === "navigate") {
                const index = await cache.match(
                    new URL(
                        "./index.html",
                        self.registration.scope
                    ).href
                );

                if (index) return index;
            }

            return new Response(
                "This page is not available offline.",
                { status: 503 }
            );
        }
    })());
});
