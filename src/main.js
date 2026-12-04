import naive from "naive-ui";
import { createPinia } from "pinia";
import { createApp } from "vue";

import App from "./App.vue";
import { applyThemePreference } from "./composables/useTheme";
import router from "./router";
import { assetUrl } from "./utils/assetPath";
import "@arco-design/web-vue/dist/arco.css";
import "virtual:uno.css";
import "./assets/styles/global.scss";

// 创建应用实例
const app = createApp(App);

// 使用插件
app.use(createPinia());
app.use(router);
app.use(naive);
// 模板统一通过该函数解析 public 资源，兼容 GitHub Pages 子路径。
app.config.globalProperties.$assetUrl = assetUrl;

// 挂载前应用已保存的主题，避免首屏闪烁；auto 不会固化为 light/dark。
applyThemePreference();

// GitHub Pages SPA 回退：404.html 把原始路径编码到 ?spa-redirect=，
// 这里在挂载前用 history API 还原到真实路由。
(function restoreSpaRedirect() {
  try {
    const params = new URLSearchParams(window.location.search);
    const redirected = params.get("spa-redirect");
    if (!redirected) return;
    // redirected 已包含原始路径、查询串和锚点，直接整体还原即可
    window.history.replaceState(null, "", redirected);
  } catch (e) {
    console.warn("SPA redirect restore failed", e);
  }
})();

// 挂载应用
app.mount("#app");
