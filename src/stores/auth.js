import { defineStore } from "pinia";
import { computed, ref } from "vue";
import { useLocalTokenStore } from "./localTokenManager";

export const useAuthStore = defineStore("auth", () => {
  // 状态
  const user = ref(null);
  const token = ref(null);
  const isLoading = ref(false);

  const localTokenStore = useLocalTokenStore();

  // 计算属性
  const isAuthenticated = computed(() => !!token.value && !!user.value);
  const userInfo = computed(() => user.value);

  // 旧账户体系已停用：不再接受任意凭据并伪造登录成功。
  const login = async () => ({
    success: false,
    message: "账户登录已停用，请使用 Token 管理",
  });

  // 旧账户体系已停用：不得继续把密码明文写入 localStorage。
  const register = async () => ({
    success: false,
    message: "账户注册已停用，请使用 Token 管理",
  });

  // 登出
  const logout = () => {
    user.value = null;
    token.value = null;

    // 清除本地存储
    localStorage.removeItem("token");
    localStorage.removeItem("user");
    localStorage.removeItem("gameRoles");

    // 清除token管理器中的数据
    localTokenStore.clearUserToken();
    localTokenStore.clearAllGameTokens();
  };

  // 获取用户信息：旧认证已停用，不再恢复本地伪造身份。
  const fetchUserInfo = async () => false;

  // 初始化时清理旧认证遗留，尤其是可能含明文密码的 registeredUsers。
  const initAuth = async () => {
    user.value = null;
    token.value = null;
    for (const key of ["token", "user", "registeredUsers"]) {
      try {
        localStorage.removeItem(key);
      } catch (error) {
        console.warn(`清理旧认证数据失败: ${key}`, error);
      }
    }
  };

  return {
    // 状态
    user,
    token,
    isLoading,

    // 计算属性
    isAuthenticated,
    userInfo,

    // 方法
    login,
    register,
    logout,
    fetchUserInfo,
    initAuth,
  };
});
