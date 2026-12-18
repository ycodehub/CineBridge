import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import zlib from "node:zlib";
import { loadConfig } from "../src/config.js";
import { createBridgeServer } from "../src/server.js";
import { MAX_SUBTITLE_BYTES, fetchCleanSingleSrt } from "../src/bilingual.js";

function listenOnEphemeralPort(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

describe("Security & Stability Hardening (Subtitle Size/Gzip Cap & Jellyfin Auth Rate Limit)", () => {
  it("blocks oversized raw/chunked subtitles and gzip bombs (> 5 MB) and falls back cleanly to valid SRT", async () => {
    const validSrt = "1\n00:00:01,000 --> 00:00:03,000\nSafe fallback subtitle.\n";
    const validGzip = zlib.gzipSync(Buffer.from(validSrt, "utf8"));
    // 6 MB of zeroes compresses to ~6 KB (classic gzip bomb exceeding 5 MB output cap!)
    const gzipBomb = zlib.gzipSync(Buffer.alloc(MAX_SUBTITLE_BYTES + 1024 * 1024, 0x41));
    assert.ok(gzipBomb.length < 32_768, "Expected gzip bomb to be tiny on wire");

    const srv = http.createServer((req, res) => {
      if (req.url === "/huge-header.srt") {
        res.writeHead(200, {
          "Content-Type": "text/plain",
          "Content-Length": String(MAX_SUBTITLE_BYTES + 500_000),
        });
        res.flushHeaders();
        res.once("close", () => {
          if (!res.destroyed) res.destroy();
        });
        return;
      }
      if (req.url === "/huge-chunked.srt") {
        // Chunked transfer without Content-Length streaming > 5 MB
        res.writeHead(200, { "Content-Type": "text/plain" });
        const chunk = Buffer.alloc(256 * 1024, 0x41);
        let sent = 0;
        const push = () => {
          if (res.destroyed || sent >= MAX_SUBTITLE_BYTES + 512 * 1024) {
            if (!res.writableEnded) res.end();
            return;
          }
          sent += chunk.length;
          if (res.write(chunk)) setImmediate(push);
          else res.once("drain", push);
        };
        push();
        return;
      }
      if (req.url === "/gzip-bomb.srt.gz") {
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(gzipBomb.length),
        });
        res.end(gzipBomb);
        return;
      }
      if (req.url === "/valid.srt.gz") {
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(validGzip.length),
        });
        res.end(validGzip);
        return;
      }
      if (req.url === "/valid.srt") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(validSrt);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const baseUrl = await listenOnEphemeralPort(srv);
    try {
      // 1. Oversized declared Content-Length -> rejected & falls back cleanly
      const fromHeaderFallback = await fetchCleanSingleSrt({
        url: `${baseUrl}/huge-header.srt`,
        fallbackUrls: [`${baseUrl}/valid.srt`],
        timeoutMs: 3000,
      });
      assert.ok(fromHeaderFallback.includes("Safe fallback subtitle."));

      // 2. Oversized chunked stream (no Content-Length) -> aborted early & falls back cleanly
      const fromChunkedFallback = await fetchCleanSingleSrt({
        url: `${baseUrl}/huge-chunked.srt`,
        fallbackUrls: [`${baseUrl}/valid.srt`],
        timeoutMs: 3000,
      });
      assert.ok(fromChunkedFallback.includes("Safe fallback subtitle."));

      // 3. Tiny gzip bomb expanding > 5 MB -> blocked by gunzipSync maxOutputLength & falls back cleanly
      const fromBombFallback = await fetchCleanSingleSrt({
        url: `${baseUrl}/gzip-bomb.srt.gz`,
        fallbackUrls: [`${baseUrl}/valid.srt`],
        timeoutMs: 3000,
      });
      assert.ok(fromBombFallback.includes("Safe fallback subtitle."));

      // 4. Legitimate raw .srt.gz under 5 MB still decompresses cleanly
      const fromValidGzip = await fetchCleanSingleSrt({
        url: `${baseUrl}/valid.srt.gz`,
        timeoutMs: 3000,
      });
      assert.ok(fromValidGzip.includes("Safe fallback subtitle."));
    } finally {
      await closeServer(srv);
    }
  });

  it("enforces per-IP brute-force rate limit (HTTP 429 + Retry-After) on /jf/Users/AuthenticateByName and resets on success", async () => {
    const SECRET = "hardening-secret-token-2026";
    const config = loadConfig({
      SECRET_TOKEN: SECRET,
      ENABLE_JELLYFIN_API: "true",
      JELLYFIN_USERNAME: "admin",
      LOG_LEVEL: "silent",
    });

    const bridge = createBridgeServer(config);
    const baseUrl = await listenOnEphemeralPort(bridge);

    const attemptAuth = (pw, forwardedIp) =>
      fetch(`${baseUrl}/jf/Users/AuthenticateByName`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": forwardedIp,
        },
        body: JSON.stringify({ Username: "admin", Pw: pw }),
      });

    try {
      // 10 consecutive failed logins from IP A -> all return 401
      for (let i = 0; i < 10; i += 1) {
        const res = await attemptAuth(`wrong-${i}`, "203.0.113.10");
        assert.equal(res.status, 401);
      }

      // 11th attempt from IP A (even with right password) -> 429 Too Many Requests with Retry-After!
      const blocked = await attemptAuth(SECRET, "203.0.113.10");
      assert.equal(blocked.status, 429);
      const retryAfter = Number.parseInt(blocked.headers.get("retry-after") || "0", 10);
      assert.ok(retryAfter > 0, `Expected positive Retry-After header, got ${retryAfter}`);

      // Different client IP B is NOT blocked and logs in cleanly
      const ipB = await attemptAuth(SECRET, "203.0.113.20");
      assert.equal(ipB.status, 200);

      // IP C makes 5 typos, then logs in successfully -> clears failure count
      for (let i = 0; i < 5; i += 1) {
        assert.equal((await attemptAuth("typo", "203.0.113.30")).status, 401);
      }
      assert.equal((await attemptAuth(SECRET, "203.0.113.30")).status, 200);
      // After successful login, IP C can survive another 6 typos without hitting 429
      for (let i = 0; i < 6; i += 1) {
        assert.equal((await attemptAuth("typo-again", "203.0.113.30")).status, 401);
      }
    } finally {
      await closeServer(bridge);
    }
  });
});
