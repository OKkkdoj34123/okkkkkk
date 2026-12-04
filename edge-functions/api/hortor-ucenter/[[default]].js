// 把 /api/hortor-ucenter/* 转发到 ucenter-app-server。
// 直接使用真实上游域名，避免不同运行时对 Host 头改写能力不一致。

const TARGET = "https://ucenter-app-server.hortorgames.com/";
const PREFIX = "/api/hortor-ucenter/";

const UA =
  "Mozilla/5.0 (Linux; Android 12; ALN-AL80 Build/HUAWEIALN-AL80; wv) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Version/4.0 Chrome/114.0.5735.196 Mobile Safari/537.36";

const EXTRA_HEADERS = {
  "User-Agent": UA,
  Accept: "application/json",
  "Content-Type": "application/json; charset=utf-8",
};

async function proxy(request) {
  const url = new URL(request.url);
  const target = TARGET + url.pathname.slice(PREFIX.length) + url.search;

  const headers = new Headers(request.headers);
  for (const [key, value] of Object.entries(EXTRA_HEADERS))
    headers.set(key, value);
  if (!("Host" in EXTRA_HEADERS)) headers.delete("Host");

  const init = { method: request.method, headers, redirect: "follow" };
  if (request.method !== "GET" && request.method !== "HEAD")
    init.body = request.body;

  return fetch(target, init);
}

export async function onRequest(context) {
  const request = context.request ?? context;
  return proxy(request);
}
