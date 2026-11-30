import axios from "axios";
import { enc, lib, MD5 } from "crypto-js";
import { g_utils } from "@/utils/bonProtocol";

/**
 * Derive the existing storage identity from the exact credential bytes.
 * @param {string|ArrayBuffer|Uint8Array} token Credential data used by the token store.
 * @returns {string} Hexadecimal digest used as the stable local token key.
 */
export const getTokenId = (token: string | ArrayBuffer | Uint8Array) => {
  const binHash = MD5(lib.WordArray.create(token)).toString(enc.Hex);
  return binHash;
};

type WaitCallback = (waitTimeMs: number, queueSize: number) => void;

class RateLimiter {
  private maxRequests: number;
  private windowMs: number;
  private requests: number[] = [];
  private queueSize: number = 0;
  private onWaitCallback: WaitCallback | null = null;

  constructor(maxRequests: number, windowMs: number) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
  }

  onWait(callback: WaitCallback): void {
    this.onWaitCallback = callback;
  }

  private cleanOldRequests(): void {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    this.requests = this.requests.filter((time) => time > cutoff);
  }

  private async waitForSlot(): Promise<void> {
    // 滑动窗口预约制：保持"任意 windowMs 内最多 maxRequests 个"的原始语义，
    // 同时让排队者按各自 slot 依次唤醒（而非旧实现里所有等待者睡同一个
    // waitTime、到点一起苏醒再竞争），消除惊群与定时器堆积。
    // requests 存每个请求的占位时间戳（可能是未来的预约时间），始终按升序排列。
    this.cleanOldRequests();

    const now = Date.now();
    let slot = now;
    if (this.requests.length >= this.maxRequests) {
      // 排到第 (len - maxRequests + 1) 个占位释放的时刻：
      // 第 26 个等 requests[0]+window，第 27 个等 requests[1]+window ……
      // 因此每个等待者唤醒时间递增、互不重叠，且窗口内请求总数不超标。
      const releaseIndex = this.requests.length - this.maxRequests;
      slot = this.requests[releaseIndex] + this.windowMs;
      if (slot < now) slot = now; // 时钟漂移/清理后的兜底
    }
    // 保持升序插入，供后续等待者按顺序计算自己的 slot
    this.requests.push(slot);

    const waitTime = slot - now;
    if (waitTime > 0) {
      const updateCallback = () => {
        if (this.onWaitCallback) {
          const remaining = Math.max(0, slot - Date.now());
          this.onWaitCallback(remaining, this.queueSize);
        }
      };

      updateCallback();
      const intervalId = setInterval(updateCallback, 1000);
      try {
        await new Promise((resolve) => setTimeout(resolve, waitTime + 20));
      } finally {
        clearInterval(intervalId);
        updateCallback();
      }
    }
  }

  async schedule<T>(fn: () => Promise<T>): Promise<T> {
    this.queueSize++;
    try {
      await this.waitForSlot();
      return fn();
    } finally {
      this.queueSize--;
    }
  }
}

const authUserRateLimiter = new RateLimiter(25, 60000);

export const setAuthUserRateLimiterCallback = (
  callback: WaitCallback,
): void => {
  authUserRateLimiter.onWait(callback);
};

/**
 * Schedule a login operation within the shared authentication rate window.
 * @template T
 * @param {Function} fn Asynchronous login operation.
 * @returns {Promise<T>} Resolves with the operation result, or rejects with its error.
 */
export const scheduleAuthUserRequest = <T>(
  fn: () => Promise<T>,
): Promise<T> => {
  return authUserRateLimiter.schedule(fn);
};

/**
 * Exchange credential bytes through the shared login limiter and create session metadata.
 * @param {ArrayBuffer} arrayBuffer Imported credential bytes.
 * @returns {Promise<string>} Serialized role token for the WebSocket connection.
 */
export const transformToken = async (arrayBuffer: ArrayBuffer) => {
  return authUserRateLimiter.schedule(async () => {
    const res = await axios.post(
      "https://xxz-xyzw.hortorgames.com/login/authuser",
      arrayBuffer,
      {
        params: {
          _seq: 1,
        },
        headers: {
          "Content-Type": "application/octet-stream",
          referrerPolicy: "no-referrer",
        },
        responseType: "arraybuffer",
      },
    );
    const msg = g_utils.parse(res.data);
    const data = msg.getData();
    const currentTime = Date.now();
    const sessId = currentTime * 100 + Math.floor(Math.random() * 100);
    const connId = currentTime + Math.floor(Math.random() * 10);

    return JSON.stringify({
      ...data,
      sessId,
      connId,
      isRestore: 0,
    });
  });
};

export const getServerList = async (arrayBuffer: ArrayBuffer) => {
  // 如果是data URL格式，提取base64部分
  const res = await axios.post(
    "https://xxz-xyzw.hortorgames.com/login/serverlist",
    arrayBuffer,
    {
      params: {
        _seq: 3,
      },
      headers: {
        "Content-Type": "application/octet-stream",
        referrerPolicy: "no-referrer",
      },
      responseType: "arraybuffer",
    },
  );
  // console.log("res:", res);

  const msg = g_utils.parse(res.data);
  // console.log("解析结果:", msg);

  const data = msg.getData();
  console.log("数据内容:", data);
  return JSON.stringify({
    ...data.roles,
  });
};
