import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildWxQrRolePlan,
  decodeWxQrServerId,
} from "../src/utils/wxQrRoleIdentity.js";

// 游戏 serverId：低 27 位是区服偏移，1000000/2000000 位是角色槽位
const SERVER_153_SLOT0 = 180; // 180 - 27 = 153, slot 0
const role = (serverId, roleId, name = "测试角色") => ({
  serverId,
  roleId,
  name,
});

test("decodeWxQrServerId maps slot bits and server number", () => {
  assert.deepEqual(decodeWxQrServerId(180), { serverNum: 153, roleIndex: 0 });
  assert.deepEqual(decodeWxQrServerId(1000180), {
    serverNum: 153,
    roleIndex: 1,
  });
  assert.deepEqual(decodeWxQrServerId(2000180), {
    serverNum: 153,
    roleIndex: 2,
  });
});

test("new role gets the bin content id and is marked as create", () => {
  const plan = buildWxQrRolePlan(
    role(SERVER_153_SLOT0, "1234567"),
    "md5-new",
    [],
  );
  assert.equal(plan.isUpdate, false);
  assert.equal(plan.id, "md5-new");
  assert.equal(plan.accountKey, "153:1234567");
  assert.equal(plan.roleId, "1234567");
  assert.equal(plan.server, "153服");
});

test("existing account matched by accountKey reuses id so scheduled tasks stay valid", () => {
  const tokens = [
    {
      id: "old-id-aaa",
      name: "测试角色",
      server: "1530",
      accountKey: "153:1234567",
      roleId: "1234567",
      wsUrl: "wss://keep-this",
    },
  ];
  // 每次扫码重新生成的 bin 内容 MD5 都不同，但稳定身份没变
  const plan = buildWxQrRolePlan(
    role(SERVER_153_SLOT0, "1234567"),
    "md5-fresh",
    tokens,
  );
  assert.equal(plan.isUpdate, true);
  assert.equal(plan.id, "old-id-aaa", "existing account id must be reused");
  assert.equal(plan.wsUrl, "wss://keep-this");
});

test("legacy wxQrcode account without accountKey is still matched by roleId", () => {
  // 改动前由微信扫码导入的老账号：server="153服"，无 accountKey，有 roleId
  const tokens = [
    {
      id: "legacy-wx-id",
      name: "测试角色-0-1234567",
      server: "153服",
      roleId: "1234567",
      importMethod: "wxQrcode",
    },
  ];
  const plan = buildWxQrRolePlan(
    role(SERVER_153_SLOT0, "1234567"),
    "md5-fresh",
    tokens,
  );
  assert.equal(plan.isUpdate, true);
  assert.equal(plan.id, "legacy-wx-id");
});

test("account created by bin single-role import is also matched (cross-method)", () => {
  // bin 单角色账号 server="1530"，带 accountKey
  const tokens = [
    {
      id: "bin-single-id",
      name: "测试角色",
      server: "1530",
      accountKey: "153:1234567",
      roleId: "1234567",
      importMethod: "bin",
    },
  ];
  const plan = buildWxQrRolePlan(
    role(SERVER_153_SLOT0, "1234567"),
    "md5-fresh",
    tokens,
  );
  assert.equal(plan.isUpdate, true);
  assert.equal(plan.id, "bin-single-id");
});

test("a different role is not matched to an existing account", () => {
  const tokens = [
    {
      id: "account-a",
      name: "角色A",
      server: "153服",
      accountKey: "153:111111",
      roleId: "111111",
    },
  ];
  const plan = buildWxQrRolePlan(
    role(SERVER_153_SLOT0, "222222", "角色B"),
    "md5-b",
    tokens,
  );
  assert.equal(plan.isUpdate, false);
  assert.equal(plan.id, "md5-b");
});
