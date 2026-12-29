const APP_BASE_PATH = "/murfile/soundbook/";
const WASM_PREFIX = `${APP_BASE_PATH}wasm/onnxruntime-web-1.31.1/`;
const GITHUB_RAW_BASE =
  "https://raw.githubusercontent.com/julianjandeleit/murfile/main/soundbook/wasm/onnxruntime-web-1.31.1/";

const NEXTCLOUD_BASE = "https://cloud.majahome.ddnss.de/";
const MODEL_PREFIX = `${APP_BASE_PATH}models/`;

const CACHE_TTL = 31_536_000;
const MODEL_BROWSER_CACHE_TTL = 300;
const MODEL_CACHE_TAG = "soundbook-dac-models";
const WASM_CACHE_TAG = "soundbook-ort-wasm";
const CACHE_PURGE_PATH = `${APP_BASE_PATH}_internal/purge-model-cache`;

const WASM_FILES = new Set([
  "ort-wasm-simd-threaded.wasm",
  "ort-wasm-simd-threaded.mjs",
  "ort-wasm-simd-threaded.jsep.wasm",
  "ort-wasm-simd-threaded.jsep.mjs",
]);

const MODEL_FILES = new Set([
  "dac_16k_manifest.json",
  "dac_16k_quantizer.onnx",
  "dac_16k_decoder.onnx",
  "dac_16k_decoder_fp16.onnx",
  "dac_16k_decoder_fp16.ort",
]);

function base64Utf8(value) {
  const bytes = new TextEncoder().encode(value);
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary);
}

async function serveWasm(request, filename) {
  if (!WASM_FILES.has(filename)) {
    return new Response("Not Found", { status: 404 });
  }

  const upstream = await fetch(GITHUB_RAW_BASE + filename, {
    method: request.method,
    cf: {
      cacheEverything: true,
      cacheTtl: CACHE_TTL,
    },
  });

  if (!upstream.ok) {
    return new Response("ONNX Runtime WASM unavailable.", {
      status: upstream.status,
    });
  }

  // Build the headers explicitly instead of cloning GitHub's: raw.githubusercontent.com sends a
  // restrictive Content-Security-Policy that a worker script would inherit. This route also runs
  // before static-asset routing, so _headers does not apply: set the cross-origin isolation
  // headers that worker scripts need here. Content-Length is omitted on purpose, because the
  // upstream body may be transparently decompressed.
  const headers = new Headers();
  for (const name of ["ETag", "Last-Modified"]) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  headers.set(
    "Content-Type",
    filename.endsWith(".wasm")
      ? "application/wasm"
      : "text/javascript; charset=utf-8",
  );
  headers.set("Cache-Control", "public, max-age=31536000, immutable");
  headers.set("Cache-Tag", WASM_CACHE_TAG);
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  headers.set("Cross-Origin-Embedder-Policy", "require-corp");
  headers.set("Cross-Origin-Opener-Policy", "same-origin");

  return new Response(
    request.method === "HEAD" ? null : upstream.body,
    { status: upstream.status, headers },
  );
}

async function serveModel(request, env, filename) {
  if (!MODEL_FILES.has(filename)) {
    return new Response("Model not found.", { status: 404 });
  }

  const token = env.NEXTCLOUD_SHARE_TOKEN;

  if (!token) {
    return new Response("Nextcloud share token is not configured.", {
      status: 503,
    });
  }

  const target = new URL(
    `public.php/dav/files/${encodeURIComponent(token)}/${encodeURIComponent(filename)}`,
    NEXTCLOUD_BASE,
  );

  const headers = new Headers();

  if (env.NEXTCLOUD_SHARE_PASSWORD) {
    headers.set(
      "Authorization",
      `Basic ${base64Utf8(`anonymous:${env.NEXTCLOUD_SHARE_PASSWORD}`)}`,
    );
  }

  let upstream;

  try {
    upstream = await fetch(target, {
      method: request.method,
      headers,
      redirect: "follow",
      cf: {
        cacheEverything: true,
        cacheTtl: CACHE_TTL,
        cacheTtlByStatus: { "200-299": CACHE_TTL, "400-599": 0 },
      },
    });
  } catch (error) {
    console.error("Nextcloud model request failed:", error);

    return new Response("Could not reach Nextcloud model storage.", {
      status: 502,
    });
  }

  const responseHeaders = new Headers();

  for (const name of [
    "Content-Length",
    "Content-Range",
    "Accept-Ranges",
    "ETag",
    "Last-Modified",
  ]) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }

  responseHeaders.set(
    "Content-Type",
    filename.endsWith(".json")
      ? "application/json"
      : "application/octet-stream",
  );

  responseHeaders.set(
    "Cache-Control",
    `public, max-age=${MODEL_BROWSER_CACHE_TTL}`,
  );
  responseHeaders.set(
    "Cloudflare-CDN-Cache-Control",
    `public, max-age=${CACHE_TTL}`,
  );
  responseHeaders.set("Cache-Tag", MODEL_CACHE_TAG);
  responseHeaders.set(
    "X-Upstream-Cache",
    upstream.headers.get("cf-cache-status") ?? "none",
  );
  responseHeaders.set("Cross-Origin-Resource-Policy", "same-origin");

  return new Response(
    request.method === "HEAD" ? null : upstream.body,
    {
      status: upstream.status,
      headers: responseHeaders,
    },
  );
}

async function handleModelCachePurge(request, env, ctx) {
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { Allow: "POST" },
    });
  }

  const expectedToken = env.MODEL_CACHE_PURGE_TOKEN;

  if (!expectedToken) {
    return new Response("Cache purge token is not configured.", {
      status: 503,
    });
  }

  if (request.headers.get("Authorization") !== `Bearer ${expectedToken}`) {
    return new Response("Unauthorized", { status: 401 });
  }

  try {
    await ctx.cache.purge({
      tags: [MODEL_CACHE_TAG, WASM_CACHE_TAG],
      pathPrefixes: [WASM_PREFIX],
    });
  } catch (error) {
    console.error("Model cache purge failed:", error);
    return new Response("Cache purge failed.", { status: 500 });
  }

  return new Response(
    JSON.stringify({
      ok: true,
      purged: [MODEL_CACHE_TAG, WASM_CACHE_TAG],
      pathPrefixes: [WASM_PREFIX],
    }),
    {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    },
  );
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/" || url.pathname === APP_BASE_PATH.slice(0, -1)) {
      return Response.redirect(new URL(APP_BASE_PATH, url), 308);
    }

    if (url.pathname === CACHE_PURGE_PATH) {
      return handleModelCachePurge(request, env, ctx);
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "GET, HEAD" },
      });
    }

    if (url.pathname.startsWith(WASM_PREFIX)) {
      const filename = url.pathname.slice(WASM_PREFIX.length);

      try {
        return await serveWasm(request, filename);
      } catch (error) {
        console.error("WASM request failed:", error);
        return new Response("Runtime asset unavailable.", {
          status: 502,
        });
      }
    }

    if (url.pathname.startsWith(MODEL_PREFIX)) {
      const filename = url.pathname.slice(MODEL_PREFIX.length);
      return serveModel(request, env, filename);
    }

    const assetPath = url.pathname.startsWith(APP_BASE_PATH)
      ? `/${url.pathname.slice(APP_BASE_PATH.length)}`
      : url.pathname;
    const assetUrl = new URL(request.url);
    assetUrl.pathname = assetPath;
    const assetResponse = await env.ASSETS.fetch(new Request(assetUrl, request));
    const isMutableAppEntry =
      assetPath === "/" ||
      assetPath.endsWith(".html") ||
      assetPath === "/sw.js" ||
      assetPath === "/manifest.webmanifest" ||
      assetPath === "/icon.svg";

    if (!isMutableAppEntry || !assetResponse.ok) return assetResponse;

    const headers = new Headers(assetResponse.headers);
    headers.set("Cache-Control", "no-store, no-cache, must-revalidate");
    headers.set("Cloudflare-CDN-Cache-Control", "no-store");

    return new Response(assetResponse.body, {
      status: assetResponse.status,
      statusText: assetResponse.statusText,
      headers,
    });
  },
};
