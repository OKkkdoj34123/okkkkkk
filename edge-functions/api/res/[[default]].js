// 把 /api/res/* 转发到官方游戏资源 CDN，供任务配置读取失败时同源回退。

const TARGET = "https://xxz-xyzw-res.hortorgames.com/";
const PREFIX = "/api/res/";

const UA =
  "Mozilla/5.0 (Linux; Android 12; 23117RK66C Build/V417IR; wv) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Version/4.0 Chrome/95.0.4638.74 Mobile Safari/537.36";

async function proxy(request) {
  const url = new URL(request.url);
  const target = TARGET + url.pathname.slice(PREFIX.length) + url.search;

  const headers = new Headers(request.headers);
  headers.set("User-Agent", UA);
  headers.set("Accept", "*/*");
  headers.delete("Host");

  const init = { method: request.method, headers, redirect: "follow" };
  if (request.method !== "GET" && request.method !== "HEAD")
    init.body = request.body;

  return fetch(target, init);
}

export async function onRequest(context) {
  const request = context.request ?? context;
  return proxy(request);
}
