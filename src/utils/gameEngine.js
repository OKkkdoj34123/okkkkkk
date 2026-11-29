/**
 * 游戏引擎按需加载器
 *
 * 背景：cocos2d-js-min.js + index.js 合计约 4.1MB，唯一用途是提供
 * window.__require("13") 里的加解密函数（encMsg / lz4XorEncode / lz4XorDecode），
 * 用于扫码登录、手机号登录、刷新角色时生成登录 bin。
 *
 * 之前这三个脚本写在 index.html 里，被 Vite 当作入口打进首屏主包，
 * 导致主包 4.6MB，国内网络首屏要下 60 秒以上。
 *
 * 现在改为：脚本原样放在 public/game-engine/（不参与打包），首屏只加载 2MB 主包；
 * 本加载器在后台按顺序注入脚本，等用户真正用到加密功能时再 await 其就绪。
 *
 * 路径用 import.meta.env.BASE_URL 拼接，自动适配：
 *   - 本地开发    → /game-engine/xxx.js
 *   - GitHub Pages → /okkkkkk/game-engine/xxx.js
 */

const ENGINE_DIR = `${import.meta.env.BASE_URL}game-engine/`;

// 顺序与原 index.html 保持一致：引擎 → 全局配置 → 模块加载器（定义 __require）
const ENGINE_FILES = ["cocos2d-js-min.js", "game-defines.js", "index.js"];

let loadPromise = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.async = false;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(`游戏引擎脚本加载失败：${src}`));
    document.head.appendChild(script);
  });
}

function readCryptoModule() {
  const dm = globalThis.__require?.("13");
  if (!dm?.encMsg || !dm?.lz4XorEncode || !dm?.lz4XorDecode) return null;
  return dm;
}

async function doLoad() {
  const ready = readCryptoModule();
  if (ready) return ready;

  for (const file of ENGINE_FILES) {
    await loadScript(ENGINE_DIR + file);
  }

  const dm = readCryptoModule();
  if (!dm) throw new Error("游戏加密模块未就绪，请刷新页面重试");
  return dm;
}

/**
 * 确保加密模块就绪。多次调用返回同一个 Promise，不会重复加载。
 * 失败后清空缓存，下次调用会重试。
 */
export function ensureGameCrypto() {
  if (!loadPromise) {
    loadPromise = doLoad().catch((err) => {
      loadPromise = null;
      throw err;
    });
  }
  return loadPromise;
}

/** 后台预热：进页面即开始下载引擎，不阻塞首屏渲染，失败静默。 */
export function warmupGameEngine() {
  ensureGameCrypto().catch(() => {});
}
