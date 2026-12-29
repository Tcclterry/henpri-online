import META from "./chunk-meta.js";
const GZIP_CHUNKS = null;

// Every file in META is stored as 1 MiB objects under /chunks/<id>/<nnnnn>.
// The browser still requests the original logical paths (/assets/HENPRI.pfs*,
// /henpri.wasm) and gets standards-compliant Range/206 responses from here.
const CHUNK_SIZE = 1048576;

function chunkPath(meta, index) {
  return `/chunks/${meta.id}/${String(index).padStart(5, "0")}`;
}

function gzipChunkPath(meta, index) {
  return chunkPath(meta, index) + ".gz";
}

async function fetchChunk(env, requestUrl, meta, index) {
  const url = new URL(chunkPath(meta, index), requestUrl).toString();
  const response = await env.ASSETS.fetch(new Request(url, { method: "GET" }));
  if (!response.ok) {
    throw new Error(`chunk ${meta.id}/${index} returned HTTP ${response.status}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

function contentTypeFor(key) {
  return key === "henpri.wasm" ? "application/wasm" : "application/octet-stream";
}

function baseHeaders(key, meta) {
  return {
    "Accept-Ranges": "bytes",
    "Cache-Control": (key === "henpri.wasm" ? "public, max-age=0, must-revalidate" : "public, max-age=86400"),
    "Content-Type": contentTypeFor(key),
    "X-Content-Type-Options": "nosniff",
  };
}

function parseRange(value, total) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(value || "").trim());
  if (!match) return null;
  let start;
  let end;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? total - 1 : Number(match[2]);
  }
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= total ||
    end < start
  ) {
    return null;
  }
  return { start, end: Math.min(end, total - 1) };
}

function streamRange(env, requestUrl, meta, start, end) {
  let position = start;
  return new ReadableStream({
    async pull(controller) {
      if (position > end) {
        controller.close();
        return;
      }
      try {
        const chunkIndex = Math.floor(position / CHUNK_SIZE);
        const offset = position - chunkIndex * CHUNK_SIZE;
        const chunk = await fetchChunk(env, requestUrl, meta, chunkIndex);
        const take = Math.min(chunk.length - offset, end - position + 1);
        controller.enqueue(chunk.subarray(offset, offset + take));
        position += take;
      } catch (error) {
        controller.error(error);
      }
    },
  });
}

async function serveLogicalFile(request, env, key, meta) {
  const total = meta.size;
  const headers = baseHeaders(key, meta);

  if (request.method === "HEAD") {
    headers["Content-Length"] = String(total);
    return new Response(null, { status: 200, headers });
  }
  if (request.method !== "GET") {
    headers["Allow"] = "GET, HEAD";
    return new Response("Method not allowed", { status: 405, headers });
  }

  const rangeHeader = request.headers.get("Range");
  if (!rangeHeader) {
    // Emscripten fetches the WASM binary as a normal GET.  It is only 29
    // chunks, below the Free plan's 50-subrequest limit, so stream it whole.
    // PFS volumes are always read through LazyFile Range requests.
    if (key === "henpri.wasm") {
      headers["Content-Length"] = String(total);
      return new Response(streamRange(env, request.url, meta, 0, total - 1), {
        status: 200,
        headers,
      });
    }
    return new Response("Range header required for game data", { status: 400, headers });
  }

  const range = parseRange(rangeHeader, total);
  if (!range) {
    headers["Content-Range"] = `bytes */${total}`;
    return new Response("Requested range not satisfiable", { status: 416, headers });
  }
  const { start, end } = range;
  headers["Content-Range"] = `bytes ${start}-${end}/${total}`;
  headers["Content-Length"] = String(end - start + 1);

  const firstChunk = Math.floor(start / CHUNK_SIZE);
  const lastChunk = Math.floor(end / CHUNK_SIZE);
  if (firstChunk === lastChunk) {
    const chunk = await fetchChunk(env, request.url, meta, firstChunk);
    const offset = start - firstChunk * CHUNK_SIZE;
    const slice = chunk.subarray(offset, offset + (end - start + 1));
    return new Response(slice, { status: 206, headers });
  }

  return new Response(streamRange(env, request.url, meta, start, end), {
    status: 206,
    headers,
  });
}

// The Emscripten lazy-file getter requests one 1 MiB chunk without a Range
// header via ?chunk=N.  Returning 200 (not 206) lets browsers transparently
// decode Content-Encoding:gzip for compact padded chunks.
async function serveDirectChunk(request, env, key, meta, index) {
  const headers = baseHeaders(key, meta);
  headers["Cache-Control"] = "public, max-age=31536000, immutable, no-transform";
  if (!Number.isInteger(index) || index < 0 || index >= meta.chunks) {
    return new Response("Bad chunk index", { status: 400, headers });
  }
  if (request.method !== "GET") {
    headers["Allow"] = "GET";
    return new Response("Method not allowed", { status: 405, headers });
  }
  const padded = String(index).padStart(5, "0");
  const hasGz = !!(GZIP_CHUNKS && Object.prototype.hasOwnProperty.call(GZIP_CHUNKS, meta.id + "/" + padded));
  const useBrotli = hasGz;
  const path = hasGz
    ? (useBrotli ? chunkPath(meta, index) + ".br" : gzipChunkPath(meta, index))
    : chunkPath(meta, index);
  const url = new URL(path, request.url).toString();
  const upstream = await env.ASSETS.fetch(new Request(url, { method: "GET" }));
  if (!upstream.ok) {
    return new Response("Chunk missing", { status: 404, headers });
  }
  const body = await upstream.arrayBuffer();
  headers["Content-Length"] = String(body.byteLength);
  if (hasGz) headers["Content-Encoding"] = useBrotli ? "br" : "gzip";
  return new Response(body, { status: 200, headers, encodeBody: "manual" });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    let key = "";
    if (url.pathname === "/henpri.wasm") {
      key = "henpri.wasm";
    } else if (url.pathname.startsWith("/assets/")) {
      try {
        key = decodeURIComponent(url.pathname.slice("/assets/".length));
      } catch (_) {
        key = "";
      }
    }
    if (key && Object.prototype.hasOwnProperty.call(META, key)) {
      const chunkParam = url.searchParams.get("chunk");
      if (chunkParam !== null) {
        return serveDirectChunk(request, env, key, META[key], Number(chunkParam));
      }
      return serveLogicalFile(request, env, key, META[key]);
    }
    // Everything else is the normal static site (index.html, app.js,
    // worker.js, style.css, favicon.svg, henpri.js, assets/manifest.json).
    return env.ASSETS.fetch(request);
  },
};
