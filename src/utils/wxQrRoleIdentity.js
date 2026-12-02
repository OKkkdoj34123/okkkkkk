/**
 * 微信扫码获取（WxQrcodeForm）选中角色时的账号身份决策。
 *
 * 与 bin 单角色 / 扫码批量导入共用同一套稳定身份规则（accountKey = 服务器:角色ID）：
 *   - 命中已有账号：复用其 id，把新 bin 覆盖写到该 id 下，定时任务/分组/账号设置里的引用继续有效；
 *   - 未命中：用本次 bin 内容 MD5 作为新 id，新增账号。
 *
 * 逻辑与 UI 解耦，便于单测。
 */
import { buildAccountKey, findMatchingToken } from "./accountIdentity.js";

/**
 * 由 serverId 推算区服号与角色槽位。
 * 规则与 qrRoleImport.decodeServerId / WxQrcodeForm 原有逻辑一致：
 * >=2,000,000 为槽位 2，>=1,000,000 为槽位 1，区服号 = 剩余值 - 27。
 * @param {string|number} serverId 游戏返回的 serverId
 * @returns {{serverNum:number, roleIndex:number}} 区服号与角色槽位
 */
export const decodeWxQrServerId = (serverId) => {
  let sid = Number(serverId);
  let roleIndex = 0;
  if (sid >= 2000000) {
    roleIndex = 2;
    sid -= 2000000;
  } else if (sid >= 1000000) {
    roleIndex = 1;
    sid -= 1000000;
  }
  return { serverNum: sid - 27, roleIndex };
};

/**
 * 构造微信扫码角色的导入计划（不落库）。
 * @param {object} roleInfo 扫码返回的角色 { serverId, roleId, name }
 * @param {string} contentId getTokenId(newBin) 的结果，作为新账号的 id 候选
 * @param {Array<object>} tokens 现有 tokenStore.gameTokens
 * @returns {{id:string, accountKey:string|null, roleId:string, roleIndex:number,
 *            server:string, wsUrl:string|null, isUpdate:boolean}} 导入计划
 */
export const buildWxQrRolePlan = (roleInfo, contentId, tokens = []) => {
  const { serverNum, roleIndex } = decodeWxQrServerId(roleInfo?.serverId);
  const roleId = String(roleInfo?.roleId ?? "");
  const roleName = roleInfo?.name || `角色_${roleId}`;
  const accountKey = buildAccountKey(String(serverNum), roleId);

  // 不传 server：accountKey 精确命中优先，其次靠全局唯一的 roleId 命中。
  // 这样历史微信扫码账号(server="153服")与 bin/扫码批量账号(server="1530")
  // 两种 server 存储格式都能被复用，避免同一个游戏角色被拆成两条账号。
  const existing = findMatchingToken(tokens, {
    accountKey,
    roleId: roleId || null,
    name: roleName,
  });

  return {
    // 命中旧账号则复用其 id，定时任务/分组引用不变；否则用 bin 内容 MD5 新建
    id: existing?.id || contentId,
    accountKey,
    roleId,
    roleIndex,
    server: `${String(serverNum)}服`,
    wsUrl: existing?.wsUrl || null,
    isUpdate: Boolean(existing),
  };
};
