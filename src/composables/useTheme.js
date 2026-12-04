import { onMounted, onUnmounted, ref } from "vue";
import { listenForThemeChanges } from "@/utils/themeListener.js";

// 全局响应式主题状态
const isDark = ref(false);

const applyDomTheme = (dark) => {
  document.documentElement.classList.toggle("dark", dark);
  document.documentElement.toggleAttribute("data-theme", dark);
  document.body.classList.toggle("dark", dark);
  document.body.toggleAttribute("data-theme", dark);
};

const dispatchThemeChange = (dark) => {
  window.dispatchEvent(
    new CustomEvent("theme-change", { detail: { isDark: dark } }),
  );
};

/**
 * Apply the saved theme without rewriting an explicit `auto` preference.
 * @returns {boolean} Whether the applied theme is dark.
 */
export function applyThemePreference() {
  const savedTheme = localStorage.getItem("theme") || "auto";
  const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  const dark = savedTheme === "dark" || (savedTheme === "auto" && prefersDark);
  applyDomTheme(dark);
  isDark.value = dark;
  return dark;
}

/**
 * Share reactive theme state while owning each instance's DOM and media listeners.
 * @returns {object} Theme state, setters, initialization and listener setup functions.
 */
export function useTheme() {
  let mutationObserver = null;
  let removeSystemThemeListener = null;

  // 初始化主题（auto 保持跟随系统，不固化成 light/dark）
  const initTheme = () => {
    applyThemePreference();
  };

  // 设置深色主题
  const setDarkTheme = () => {
    applyDomTheme(true);
    localStorage.setItem("theme", "dark");
    isDark.value = true;
    dispatchThemeChange(true);
  };

  // 设置浅色主题
  const setLightTheme = () => {
    applyDomTheme(false);
    localStorage.setItem("theme", "light");
    isDark.value = false;
    dispatchThemeChange(false);
  };

  // 设置跟随系统
  const setAutoTheme = () => {
    localStorage.setItem("theme", "auto");
    const dark = applyThemePreference();
    dispatchThemeChange(dark);
  };

  // 切换主题
  const toggleTheme = () => {
    if (isDark.value) setLightTheme();
    else setDarkTheme();
  };

  // 监听系统主题变化
  /** Register one system-theme listener per composable instance. */
  const setupSystemThemeListener = () => {
    removeSystemThemeListener?.();
    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => {
      const savedTheme = localStorage.getItem("theme") || "auto";
      if (savedTheme === "auto") {
        const dark = applyThemePreference();
        dispatchThemeChange(dark);
      }
    };
    removeSystemThemeListener = listenForThemeChanges(mediaQuery, onChange);
  };

  // 设置DOM变化监听器（确保响应式状态同步）
  const setupDOMObserver = () => {
    if (typeof window !== "undefined") {
      mutationObserver = new MutationObserver(() => {
        updateReactiveState();
      });

      // 监听documentElement和body的变化
      mutationObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["class", "data-theme"],
      });

      mutationObserver.observe(document.body, {
        attributes: true,
        attributeFilter: ["class", "data-theme"],
      });
    }
  };

  // 清理监听器
  const cleanup = () => {
    removeSystemThemeListener?.();
    removeSystemThemeListener = null;
    if (mutationObserver) {
      mutationObserver.disconnect();
      mutationObserver = null;
    }
  };

  // 获取当前主题
  const getCurrentTheme = () => (isDark.value ? "dark" : "light");

  // 更新响应式状态
  const updateReactiveState = () => {
    isDark.value =
      document.documentElement.classList.contains("dark") ||
      document.documentElement.getAttribute("data-theme") === "dark";
  };

  // 组件挂载时初始化
  onMounted(() => {
    setupDOMObserver();
    updateReactiveState();
  });

  // 组件卸载时清理
  onUnmounted(() => {
    cleanup();
  });

  return {
    isDark,
    initTheme,
    toggleTheme,
    setDarkTheme,
    setLightTheme,
    setAutoTheme,
    setupSystemThemeListener,
    getCurrentTheme,
    updateReactiveState,
  };
}
