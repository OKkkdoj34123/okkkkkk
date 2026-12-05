const startOfWeek = (date: Date) => {
  const result = new Date(date);
  result.setHours(0, 0, 0, 0);
  // 把周日(0)换算成 6，周一(1)换算成 0，得到距离本周一的天数
  const daysFromMonday = (result.getDay() + 6) % 7;
  result.setDate(result.getDate() - daysFromMonday);
  return result.getTime();
};

/** 判断时间戳是否在本周内（周一 00:00 重置） */
export const isInCurrentWeek = (timestamp: number) =>
  startOfWeek(new Date(timestamp)) === startOfWeek(new Date());

/** 生成 [min,max] 的随机整数 */
export const randInt = (min: number, max: number) =>
  Math.floor(Math.random() * (max - min + 1)) + min;

/** Promise 版 sleep */
export { sleep } from "./helperTaskRunner.js";
