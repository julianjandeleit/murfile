const WASM_PREFIX = "/wasm/onnxruntime-web-1.31.1/";
const GITHUB_RAW_BASE =
  "https://raw.githubusercontent.com/julianjandeleit/murfile/main/soundbook/wasm/onnxruntime-web-1.31.1/";

const CACHE_TTL = 31_536_000;

const WASM_FILES = new Set([
  "ort-wasm-simd-threaded.wasm",
  "ort-wasm-simd-threaded.mjs",
  "ort-wasm-simd-threaded.jsep.wasm",
  "ort-wasm-simd-threaded.jsep.mjs",
]);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (!url.pathname.startsWith(WASM_PREFIX)) {
      return env.ASSETS.fetch(request);
    }

    if (request.method !== "GET") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "GET" },
      });
    }

    const filename = url.pathname.slice(WASM_PREFIX.length);

    if (!WASM_FILES.has(filename)) {
      return new Response("Not Found", { status: 404 });
    }

    let upstream;

    try {
      upstream = await fetch(GITHUB_RAW_BASE + filename, {
        cf: {
          cacheEverything: true,
          cacheTtl: CACHE_TTL,
        },
      });
    } catch (error) {
      console.error("ONNX Runtime asset fetch failed:", error);
      return new Response("Runtime asset unavailable.", { status: 502 });
    }

    if (!upstream.ok) {
      console.error("GitHub returned status:", upstream.status);
      return new Response("Runtime asset unavailable.", { status: 502 });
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

    return new Response(upstream.body, {
      status: upstream.status,
      headers,
    });
  },
};
