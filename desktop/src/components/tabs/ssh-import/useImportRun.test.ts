import { describe, expect, it } from "vitest";
import { connectionOf } from "../../../lib/sshImport/common";
import type { ParsedHost } from "../../../lib/sshImport";
import { toSaveArgs } from "./useImportRun";

const host = (overrides: Partial<ParsedHost> = {}): ParsedHost => ({
  connection: connectionOf({ name: "prod", host: "10.0.0.1", port: 22, username: "root" }),
  jump: "",
  group: "生产",
  origin: "Xshell",
  ...overrides,
});

describe("toSaveArgs", () => {
  it("带上密码时必须置 rememberPassword，否则后端会把密码丢掉", () => {
    // 后端 save_ssh_connection 只在 remember_password 为真时加密落库，
    // 为假走 encrypted_password.clear()。解析器构造的连接该字段恒为 false，
    // 漏掉这一项 = 界面显示「已导入密码」而库里一条没有。
    const { args } = toSaveArgs(host(), "s3cret", "");

    expect(args.password).toBe("s3cret");
    expect(args.connection.rememberPassword).toBe(true);
  });

  it("解不开密码（null）时不得置真，避免存下空凭据", () => {
    const { args } = toSaveArgs(host(), null, "");

    expect(args.password).toBeNull();
    expect(args.connection.rememberPassword).toBe(false);
  });

  it("分组与跳板机 id 一起写进连接", () => {
    const { args } = toSaveArgs(host(), null, "jump-id");

    expect(args.connection.group).toBe("生产");
    expect(args.connection.proxyJumpId).toBe("jump-id");
    // 导入的连接是新建的，id 必须为空，后端才会生成 uuid
    expect(args.connection.id).toBe("");
  });
});
