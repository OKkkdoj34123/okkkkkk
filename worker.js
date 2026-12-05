// Cloudflare Worker 代理层：把 /api/* 转发到游戏后端，同时托管静态资源。
// 与 edge-functions 相比，这里额外做了来源限制与简单限流，避免公开代理被滥用。

const DEFAULT_ALLOWED_ORIGINS = [
  "https://okkkdoj34123.github.io",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:4173",
];

const RATE_LIMIT = 120;
const RATE_WINDOW_MS = 60 * 1000;
const rateWindows = new Map();

function allowedOrigins(env) {
  const configured =
    typeof env?.ALLOWED_ORIGINS === "string"
      ? env.ALLOWED_ORIGINS.split(",")
          .map((item) => item.trim())
          .filter(Boolean)
      : [];
  return new Set([...DEFAULT_ALLOWED_ORIGINS, ...configured]);
}

function isAllowedOrigin(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return true; // 同源请求与非浏览器调用通常不带 Origin
  const requestOrigin = new URL(request.url).origin;
  return origin === requestOrigin || allowedOrigins(env).has(origin);
}

function checkRateLimit(request) {
  const ip =
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
    "unknown";
  const now = Date.now();
  const current = rateWindows.get(ip);
  if (!current || now - current.start >= RATE_WINDOW_MS) {
    rateWindows.set(ip, { start: now, count: 1 });
    return { allowed: true };
  }
  current.count += 1;
  if (rateWindows.size > 5000) {
    for (const [key, value] of rateWindows) {
      if (now - value.start >= RATE_WINDOW_MS) rateWindows.delete(key);
    }
  }
  if (current.count > RATE_LIMIT) {
    return {
      allowed: false,
      retryAfter: Math.ceil((current.start + RATE_WINDOW_MS - now) / 1000),
    };
  }
  return { allowed: true };
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  const requestOrigin = new URL(request.url).origin;
  const allowOrigin =
    origin && (origin === requestOrigin || allowedOrigins(env).has(origin))
      ? origin
      : requestOrigin;
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers":
      "Content-Type, Authorization, X-Requested-With",
    Vary: "Origin",
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);

    if (!isAllowedOrigin(request, env)) {
      return new Response(JSON.stringify({ error: "Origin not allowed" }), {
        status: 403,
        headers: { ...cors, "Content-Type": "application/json" },
      });
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: cors });
    }

    const proxies = [
      {
        // Official game resource CDN (daily-task config.json, ~15 MB).
        // Same-origin path lets the browser retry when the CDN is blocked
        // or rate-limited from the client network.
        prefix: "/api/res/",
        target: "https://xxz-xyzw-res.hortorgames.com",
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Linux; Android 12; 23117RK66C Build/V417IR; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/95.0.4638.74 Mobile Safari/537.36",
          Accept: "*/*",
        },
      },
      {
        prefix: "/api/hortor-ucenter",
        target: "https://ucenter-app-server.hortorgames.com",
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Linux; Android 12; ALN-AL80 Build/HUAWEIALN-AL80; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/114.0.5735.196 Mobile Safari/537.36",
          Accept: "application/json",
          "Content-Type": "application/json; charset=utf-8",
        },
      },
      {
        prefix: "/api/weixin-long",
        target: "https://long.open.weixin.qq.com",
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Linux; Android 7.0; Mi-4c Build/NRD90M; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/53.0.2785.49 Mobile MQQBrowser/6.2 TBS/043632 Safari/537.36 MicroMessenger/6.6.1.1220(0x26060135) NetType/WIFI Language/zh_CN",
          Accept: "*/*",
          Referer: "https://open.weixin.qq.com/",
        },
      },
      {
        prefix: "/api/weixin",
        target: "https://open.weixin.qq.com",
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Linux; Android 7.0; Mi-4c Build/NRD90M; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/53.0.2785.49 Mobile MQQBrowser/6.2 TBS/043632 Safari/537.36 MicroMessenger/6.6.1.1220(0x26060135) NetType/WIFI Language/zh_CN",
          Accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
          Referer: "https://open.weixin.qq.com/",
        },
      },
      {
        prefix: "/api/hortor",
        target: "https://comb-platform.hortorgames.com",
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Linux; Android 12; 23117RK66C Build/V417IR; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/95.0.4638.74 Mobile Safari/537.36",
          Accept: "*/*",
          Host: "comb-platform.hortorgames.com",
          Connection: "keep-alive",
          "Content-Type": "text/plain; charset=utf-8",
          Origin: "https://open.weixin.qq.com",
          Referer: "https://open.weixin.qq.com/",
        },
      },
    ].sort((a, b) => b.prefix.length - a.prefix.length);

    const proxy = proxies.find((p) => url.pathname.startsWith(p.prefix));

    if (proxy) {
      const limit = checkRateLimit(request);
      if (!limit.allowed) {
        return new Response(JSON.stringify({ error: "Too many requests" }), {
          status: 429,
          headers: {
            ...cors,
            "Content-Type": "application/json",
            "Retry-After": String(limit.retryAfter),
          },
        });
      }

      const targetUrl = new URL(proxy.target);
      targetUrl.pathname = url.pathname.replace(proxy.prefix, "") || "/";
      targetUrl.search = url.search;

      const newHeaders = new Headers(request.headers);
      newHeaders.delete("Host");
      Object.entries(proxy.headers).forEach(([key, value]) => {
        newHeaders.set(key, value);
      });

      // 与 edge-functions 保持一致：GET/HEAD 不带 body。
      const hasBody = !["GET", "HEAD"].includes(request.method);
      const newRequest = new Request(targetUrl.toString(), {
        method: request.method,
        headers: newHeaders,
        body: hasBody ? request.body : undefined,
        redirect: "follow",
      });

      try {
        const response = await fetch(newRequest);
        const newResponse = new Response(response.body, response);
        Object.entries(cors).forEach(([key, value]) => {
          newResponse.headers.set(key, value);
        });
        if (proxy.prefix === "/api/res/") {
          newResponse.headers.set("Cache-Control", "public, max-age=3600");
        }
        return newResponse;
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), {
          status: 500,
          headers: { ...cors, "Content-Type": "application/json" },
        });
      }
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response("Not Found", { status: 404, headers: cors });
  },
};
