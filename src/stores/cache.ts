// create by elishell <75950346@qq.com>
import type { App } from "vue";

const _timeout = 5 * 1000;

const key = Symbol("key");
const val = Symbol("val");
const timeout = Symbol("timeout");
const ok = Symbol("ok");
const reject = Symbol("reject");
const reslove = Symbol("reslove");
const config = Symbol("config");

type Resolve = (value: unknown) => void;
type Reject = (reason?: unknown) => void;
type Loader =
  ((key: string, config: CacheConfig) => Promise<unknown>) | unknown;

interface CacheConfig {
  content: Content;
  timeout: number;
}

class Content {
  [name: string]: unknown;
  [name: symbol]: unknown;
}

class CacheItem {
  [key]: string;
  [val]: unknown;
  [timeout]: number;
  [ok]: boolean;
  [reject]: Reject[];
  [reslove]: Resolve[];

  constructor(_key: string, _val: unknown, _t: number = _timeout) {
    this[key] = _key;
    this[val] = _val;
    this[timeout] = Date.now() + _t;
    this[ok] = false;
    this[reject] = [];
    this[reslove] = [];
  }

  get reject() {
    return this[reject];
  }

  get reslove() {
    return this[reslove];
  }

  get timeout() {
    return this[timeout];
  }

  get key() {
    return this[key];
  }

  set val(data: unknown) {
    this[ok] = true;
    this[val] = data;
  }

  get val() {
    return this[val];
  }

  toJSON() {
    return {
      key: this[key],
      val: this[val],
      timeout: this[timeout],
    };
  }

  isTimeout() {
    return this[timeout] < Date.now();
  }

  isOk() {
    return this[ok];
  }
}

class Cache {
  name: string;
  content: Content;
  [config]: CacheConfig;

  constructor(
    name: string,
    { content = new Content(), timeout = _timeout }: Partial<CacheConfig> = {},
  ) {
    this.name = name;
    this.content = content;
    this[config] = { content, timeout };
  }

  async get(key: string, callback: Loader, conf?: Partial<CacheConfig>) {
    const item = this.content[key] as CacheItem | undefined;
    if (item != null) {
      if (!item.isOk()) {
        return new Promise<unknown>((reslove, reject) => {
          item.reslove.push(reslove);
          item.reject.push(reject);
        });
      }
      if (!item.isTimeout()) return item.val;
    }
    return this.feach(key, callback, {
      ...this[config],
      ...conf,
    });
  }

  /**
   * Populate a cache entry and settle every reader waiting for the same key.
   * @param {string} key Cache key.
   * @param {Function|Promise<unknown>|unknown} callback Loader or already available value.
   * @param {object} conf Entry timeout configuration.
   * @returns {Promise<unknown>} Loaded value; loader failures reject and evict the entry.
   */
  async feach(key: string, callback: Loader, conf: CacheConfig = this[config]) {
    const oldItem = this.content[key] as CacheItem | undefined;
    const newItem = new CacheItem(key, null, conf.timeout);
    this.content[key] = newItem;
    const waitingItems = [oldItem, newItem].filter((item): item is CacheItem =>
      Boolean(item),
    );
    try {
      const data =
        typeof callback === "function"
          ? await callback(key, conf)
          : await callback;
      newItem.val = data;
      for (const item of waitingItems) {
        for (const resolve of item.reslove) resolve(data);
      }
      return data;
    } catch (error) {
      if (this.content[key] === newItem) delete this.content[key];
      for (const item of waitingItems) {
        for (const reject of item.reject) reject(error);
      }
      throw error;
    } finally {
      for (const item of waitingItems) {
        item.reject.length = 0;
        item.reslove.length = 0;
      }
    }
  }

  clean(content = new Content()) {
    this.content = content;
    this[config].content = content;
  }
}

class CacheManager {
  content: Content;
  timeout: number;

  constructor(content = new Content(), timeout = _timeout) {
    this.content = content;
    this.timeout = timeout;
  }

  getCache(name: string, options?: Partial<CacheConfig>) {
    let cache = this.content[name] as Cache | undefined;
    if (cache == null) {
      this.content[name] = cache = new Cache(name, {
        timeout: this.timeout,
        ...options,
      });
    } else if (typeof options?.timeout === "number") {
      // Update the config actually consumed by Cache#get/feach.
      cache[config].timeout = options.timeout;
    }
    return cache;
  }

  delCache(name: string) {
    delete this.content[name];
  }

  clear() {
    this.content = new Content();
  }
}

const $CacheManager = new CacheManager();

const install = (vm: App) => {
  if (!vm.version.startsWith("3.")) {
    throw new Error("CacheManager 仅支持 Vue 3");
  }
  vm.config.globalProperties.$CacheManager = $CacheManager;
};

if (typeof window !== "undefined") {
  (window as Window & { $CacheManager?: CacheManager }).$CacheManager =
    $CacheManager;
}

export { $CacheManager, Cache, CacheManager, Content, install };
