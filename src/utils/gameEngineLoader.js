/**
 * 游戏引擎按需加载器。
 *
 * src/xyzw 下的三个脚本是老式 IIFE：cocos2d 依赖非严格模式下的全局 `cc`，
 * index.js 负责挂载 `window.__require`。它们不能通过 ESM `import()` 加载
 * （ESM 默认严格模式会改变全局变量行为），因此用动态 `<script>` 按原顺序注入。
 * 只有真正需要生成登录凭据（调用 __require("13")）时才加载，避免把约 4MB
 * 的游戏引擎打进首屏入口，导致 GitHub Pages 长时间停留在"正在加载应用"。
 */

// ?url 让 Vite 将大脚本作为独立静态资源输出，而不是解析并合并进入口 chunk。
import cocosUrl from "@/xyzw/cocos2d-js-min.js?url";
// game-defines 很小，会被 Vite 内联成 data: URL；浏览器禁止 <script src="data:...">，
// 因此用 ?raw 取源码后以内联脚本执行。
import definesSource from "@/xyzw/game-defines.js?raw";
import engineUrl from "@/xyzw/index.js?url";

let loadingPromise = null;

function isEngineReady() {
  try {
    const dm = globalThis.__require?.("13");
    return Boolean(dm?.encMsg && dm?.lz4XorEncode && dm?.lz4XorDecode);
  } catch {
    return false;
  }
}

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

function runInlineScript(source) {
  const script = document.createElement("script");
  script.textContent = source;
  document.head.appendChild(script);
  script.remove();
}

/**
 * 确保游戏加密模块就绪。并发调用共享同一次加载；失败后允许重试。
 * @returns {Promise<void>}
 */
export function ensureGameEngine() {
  if (isEngineReady()) return Promise.resolve();

  if (!loadingPromise) {
    loadingPromise = (async () => {
      await loadScript(cocosUrl);
      runInlineScript(definesSource);
      await loadScript(engineUrl);
      if (!isEngineReady()) {
        throw new Error("游戏加密模块初始化失败");
      }
    })().catch((error) => {
      loadingPromise = null;
      throw error;
    });
  }

  return loadingPromise;
}
