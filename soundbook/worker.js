const WASM_PATH =
  "/wasm/onnxruntime-web-1.31.1/ort-wasm-simd-threaded.asyncify.wasm";

const WASM_SOURCE_URL =
  "https://raw.githubusercontent.com/julianjandeleit/murfile/main/soundbook/wasm/onnxruntime-web-1.31.1/ort-wasm-simd-threaded.asyncify.wasm";

const CACHE_TTL = 31_536_000;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname !== WASM_PATH) {
      return env.ASSETS.fetch(request);
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "GET, HEAD" },
      });
    }

    const upstream = await fetch(WASM_SOURCE_URL, {
      method: request.method,
      cf: { cacheEverything: true, cacheTtl: CACHE_TTL },
    });

    if (!upstream.ok) {
      return new Response("ONNX Runtime WASM unavailable.", {
        status: 502,
      });
    }

    const headers = new Headers(upstream.headers);
    headers.set("Content-Type", "application/wasm");
    headers.set("Cache-Control", `public, max-age=${CACHE_TTL}, immutable`);

    return new Response(request.method === "HEAD" ? null : upstream.body, {
      status: upstream.status,
      headers,
    });
  },
};
