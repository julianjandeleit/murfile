const WASM_PREFIX = "/wasm/onnxruntime-web-1.31.1/";
const GITHUB_RAW_BASE =
  "https://raw.githubusercontent.com/julianjandeleit/murfile/main/soundbook/wasm/onnxruntime-web-1.31.1/";

const NEXTCLOUD_BASE = "https://cloud.majahome.ddnss.de/";
const MODEL_PREFIX = "/models/";

const CACHE_TTL = 31_536_000;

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

  const headers = new Headers(upstream.headers);
  headers.set(
    "Content-Type",
    filename.endsWith(".wasm")
      ? "application/wasm"
      : "text/javascript; charset=utf-8",
  );
  headers.set("Cache-Control", "public, max-age=31536000, immutable");
  headers.set("Cross-Origin-Resource-Policy", "same-origin");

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

  // Preserve partial downloads and resumable model requests.
  for (const name of ["Range", "If-Range"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }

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

  // Avoid stale model versions after a new upload.
  responseHeaders.set("Cache-Control", "no-store");
  responseHeaders.set("Cross-Origin-Resource-Policy", "same-origin");

  return new Response(
    request.method === "HEAD" ? null : upstream.body,
    {
      status: upstream.status,
      headers: responseHeaders,
    },
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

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

    return env.ASSETS.fetch(request);
  },
};
