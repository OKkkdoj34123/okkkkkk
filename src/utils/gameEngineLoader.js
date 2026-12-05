/**
 * 游戏引擎按需加载器。
 *
 * src/xyzw 下的三个脚本是老式 IIFE：cocos2d 依赖非严格模式下的全局 `cc`，
 * index.js 负责挂载 `window.__require`。它们不能通过 ESM `import()` 加载
 * （ESM 默认严格模式会改变全局变量行为），因此用动态 `<script>` 按原顺序注入。
 * 只有真正需要生成登录凭据（调用 __require("13")）时才加载，避免把约 4MB
 * 的游戏引擎打进首屏入口，导致 GitHub Pages 长时间停留在"正在加载应用"。
 *
 * 加载分三段缓存：cocos → defines → engine。任一段失败只重试该段，
 * 已经成功注入的段不会重复执行，避免老式全局脚本被二次初始化。
 */

// ?url 让 Vite 将大脚本作为独立静态资源输出，而不是解析并合并进入口 chunk。
import cocosUrl from "@/xyzw/cocos2d-js-min.js?url";
// game-defines 很小，会被 Vite 内联成 data: URL；浏览器禁止 <script src="data:...">，
// 因此用 ?raw 取源码后以内联脚本执行。
import definesSource from "@/xyzw/game-defines.js?raw";
import engineUrl from "@/xyzw/index.js?url";

const ENGINE_LOAD_TIMEOUT_MS = 30000;

const completedStages = new Set();
const runningStages = new Map();
const stageScripts = new Map();
let loadingPromise = null;

function isEngineReady() {
  try {
    const dm = globalThis.__require?.("13");
    return Boolean(dm?.encMsg && dm?.lz4XorEncode && dm?.lz4XorDecode);
  } catch {
    return false;
  }
}

function removeStageScript(stage) {
  const script = stageScripts.get(stage);
  if (script) {
    script.remove();
    stageScripts.delete(stage);
  }
}

function loadScript(src, stage) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.async = false;
    script.onload = () => {
      // 脚本已执行完毕，DOM 节点可移除；完成状态由 completedStages 记录。
      script.remove();
      stageScripts.delete(stage);
      resolve();
    };
    script.onerror = () => {
      removeStageScript(stage);
      reject(new Error(`游戏引擎脚本加载失败：${src}`));
    };
    stageScripts.set(stage, script);
    document.head.appendChild(script);
  });
}

function runInlineScript(source) {
  const script = document.createElement("script");
  script.textContent = source;
  document.head.appendChild(script);
  script.remove();
}

/** 同一阶段只执行一次；失败后下次调用从其自身重新开始。 */
function runStage(stage, loader) {
  if (completedStages.has(stage)) return Promise.resolve();
  if (runningStages.has(stage)) return runningStages.get(stage);

  const task = Promise.resolve()
    .then(loader)
    .then(() => {
      completedStages.add(stage);
      runningStages.delete(stage);
    })
    .catch((error) => {
      runningStages.delete(stage);
      removeStageScript(stage);
      throw error;
    });
  runningStages.set(stage, task);
  return task;
}

function withTimeout(promise) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("游戏引擎加载超时")),
      ENGINE_LOAD_TIMEOUT_MS,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * 确保游戏加密模块就绪。并发调用共享同一次加载；失败后允许重试，
 * 但只重试失败的阶段，不重复执行已完成的全局脚本。
 * @returns {Promise<void>}
 */
export function ensureGameEngine() {
  if (isEngineReady()) return Promise.resolve();

  if (!loadingPromise) {
    loadingPromise = withTimeout(
      (async () => {
        await runStage("cocos", () => loadScript(cocosUrl, "cocos"));
        await runStage("defines", () => runInlineScript(definesSource));
        await runStage("engine", () => loadScript(engineUrl, "engine"));
        if (!isEngineReady()) {
          throw new Error("游戏加密模块初始化失败");
        }
      })(),
    ).catch((error) => {
      loadingPromise = null;
      // 超时或失败后移除仍未完成的脚本节点，避免下一次重试时页面上
      // 同时挂着多份脚本；已完成的阶段由 completedStages 保护，不会重跑。
      for (const script of stageScripts.values()) script.remove();
      stageScripts.clear();
      throw error;
    });
  }

  return loadingPromise;
}
