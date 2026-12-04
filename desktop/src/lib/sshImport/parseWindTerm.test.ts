import { describe, expect, it } from "vitest";
import { parseWindTerm } from "./parseWindTerm";
import type { ImportFile } from "./types";

const ctx = { username: "本机用户" };
const file = (data: unknown): ImportFile => ({
  path: "user.sessions", sourceId: "windterm", content: JSON.stringify(data), encoding: "UTF-8", error: null,
});
// 原创最小样本，键名/结构依据官方仓库 issues #853、#1228、#2977；未复制应用代码或真实凭据。
const session = (extra: Record<string, unknown> = {}) => ({
  "session.label": "生产数据库", "session.protocol": "SSH", "session.target": "运维员@db.example",
  "session.port": 2222, "session.group": "生产>数据库", ...extra,
});
const parse = (extra: Record<string, unknown> = {}) => parseWindTerm(file([session(extra)]), ctx)[0];

describe("WindTerm 原生 user.sessions", () => {
  it("读取点号键、Unicode 登录名和 > 分组层级", () => {
    const host = parse();
    expect(host.connection).toMatchObject({ name: "生产数据库", host: "db.example", username: "运维员", port: 2222, authType: "password" });
    expect(host).toMatchObject({ group: "生产/数据库", origin: "WindTerm", jump: "", blocked: false });
    expect(host.issue).toBeUndefined();
  });

  it("从 target 拆出 IPv6 和用户名，缺省端口为 22", () => {
    const host = parse({ "session.target": "root@[2001:db8::1]", "session.port": undefined });
    expect(host.connection).toMatchObject({ host: "[2001:db8::1]", username: "root", port: 22 });
    expect(host.blocked).toBe(false);
  });

  it("无用户名时采用系统用户并明确提醒", () => {
    const host = parse({ "session.target": "db.example" });
    expect(host.connection.username).toBe("本机用户");
    expect(host.issue).toContain("未保存用户名");
  });

  it("兼容 session.user，冲突的登录身份必须阻断", () => {
    const host = parse({ "session.target": "db.example", "session.user": "用户甲" });
    expect(host.connection.username).toBe("用户甲");
    expect(host.blocked).toBe(false);
    expect(parse({ "session.user": "用户乙" })).toMatchObject({ blocked: true, issue: expect.stringContaining("冲突") });
  });

  it.each(["Telnet", "Serial", "Shell", "SFTP", "", undefined])("阻断非 SSH 或缺失协议 %s", protocol => {
    expect(parse({ "session.protocol": protocol }).blocked).toBe(true);
  });

  it.each([0, 65536, -1, 22.5, "22oops", "", null, false, {}, " 22 "])("阻断无效端口 %j，不默默导入为 22", port => {
    const host = parse({ "session.port": port });
    expect(host.blocked).toBe(true);
    expect(host.issue).toContain("端口无效");
  });

  it("接受十进制数字端口，并保留合法的边界", () => {
    expect(parse({ "session.port": "2200" }).connection.port).toBe(2200);
    expect(parse({ "session.port": 65535 }).blocked).toBe(false);
  });

  it("错误的原生字段类型不能悄悄丢掉分组或切换认证方式", () => {
    for (const key of ["session.target", "session.protocol", "session.user", "session.group", "session.label", "ssh.identityFilePath", "session.proxy"]) {
      const host = parse({ [key]: {} });
      expect(host.blocked, key).toBe(true);
      expect(host.issue, key).toContain("字段类型无效");
    }
  });

  it.each(["", "-oProxyCommand=calc", "server;calc", "host name", "root@"])("阻断无效地址 %s", target => {
    const host = parse({ "session.target": target });
    expect(host.blocked).toBe(true);
    expect(host.issue).toContain("地址无效");
  });

  it.each(["-admin@db.example", "admin user@db.example", "@db.example", " user@db.example"])("阻断非法身份并保留原始身份供核对 %s", target => {
    const host = parse({ "session.target": target });
    expect(host.connection.username).toBe(target.slice(0, target.indexOf("@")));
    expect(host.blocked).toBe(true);
    expect(host.issue).toContain("登录名无效");
  });

  it("session.autoLogin 即使看似明文或有空格也绝不当作密码保存", () => {
    const encrypted = "  not-proven-plaintext  ";
    const input = file([session({ "session.autoLogin": encrypted, password: "  unrelated password  " })]);
    const host = parseWindTerm(input, ctx)[0];
    expect(host.secret).toBeUndefined();
    expect(host.plainPassword).toBeUndefined();
    expect(host.connection.encryptedPassword).toBe("");
    expect(host.issue).toContain("凭据无法解密");
    expect(JSON.stringify(host)).not.toContain(encrypted);
    expect(JSON.parse(input.content)[0]["session.autoLogin"]).toBe(encrypted);
  });

  it("OneKey 凭据引用需要重新填写，不泄露引用值", () => {
    const host = parse({ "session.oneKey": "fixture-reference-id" });
    expect(host.issue).toContain("凭据无法解密");
    expect(JSON.stringify(host)).not.toContain("fixture-reference-id");
    expect(host.plainPassword).toBeUndefined();
  });

  it("保留私钥路径中的空格，说明文件未复制且不迁移口令", () => {
    const host = parse({ "ssh.identityFilePath": "C:/SSH Keys/生产 key", "session.autoLogin": "opaque-data" });
    expect(host.connection).toMatchObject({ authType: "key", keyPath: "C:/SSH Keys/生产 key", encryptedPassphrase: "" });
    expect(host.issue).toContain("私钥文件未复制");
    expect(host.issue).toContain("私钥口令需重新填写");
    expect(host.secret).toBeUndefined();
  });

  it("平台私钥只提示用户选择，不在不知道目标系统时擅自选择", () => {
    const host = parse({ "ssh.identityFilePath.macos": "/Users/demo/key.pem" });
    expect(host.connection.keyPath).toBe("");
    expect(host.issue).toContain("平台专用私钥路径");
  });

  it("代理、隧道、Agent 和未知脚本字段只给出迁移提醒", () => {
    const host = parse({ "session.proxy": "corporate-proxy", "ssh.tunnels": "dynamic:Dynamic(localhost),19999,Any;",
      "ssh.authAgent": true, "fixture.script": "do-not-execute" });
    expect(host.jump).toBe("");
    expect(host.issue).toContain("代理或跳板");
    expect(host.issue).toContain("端口转发不迁移");
    expect(host.issue).toContain("Agent 认证配置不迁移");
    expect(host.issue).toContain("脚本、自动命令");
    expect(JSON.stringify(host)).not.toContain("do-not-execute");
    expect(parse({ "session.proxy": "None", "ssh.authAgent": false }).issue).toBeUndefined();
  });

  it("拒绝任意 host JSON、未知包装和破损文件", () => {
    expect(() => parseWindTerm(file([{ host: "unrelated" }]), ctx)).toThrow("原生");
    expect(() => parseWindTerm(file({ sessions: [session()] }), ctx)).toThrow("数组");
    expect(() => parseWindTerm({ ...file([]), content: "[{" }, ctx)).toThrow("有效的 JSON");
    expect(() => parseWindTerm(file([null]), ctx)).toThrow("原生");
    expect(parseWindTerm(file([]), ctx)).toEqual([]);
    expect(parseWindTerm({ ...file([]), error: "读取失败" }, ctx)).toEqual([]);
  });

  it("接受 BOM，且不按嵌套对象中看似主机的键再生成会话", () => {
    const input = file([session({ nested: { host: "not-a-session" } })]);
    expect(parseWindTerm({ ...input, content: `\uFEFF${input.content}` }, ctx)).toHaveLength(1);
  });

  it("限制 200 条，包含非 SSH 会话，禁止静默截断", () => {
    expect(parseWindTerm(file(Array.from({ length: 200 }, () => session())), ctx)).toHaveLength(200);
    expect(() => parseWindTerm(file(Array.from({ length: 201 }, () => session({ "session.protocol": "Telnet" }))), ctx)).toThrow("200");
  });

  it("限制分组与 JSON 嵌套深度，并拒绝路径穿越分组", () => {
    expect(parse({ "session.group": Array(32).fill("组").join(">") }).group.split("/")).toHaveLength(32);
    expect(() => parse({ "session.group": Array(33).fill("组").join(">") })).toThrow("32");
    expect(parse({ "session.group": "生产>..>数据库" }).blocked).toBe(true);
    let nested: unknown = {};
    for (let i = 0; i < 33; i++) nested = { child: nested };
    expect(() => parse({ nested })).toThrow("32");
  });
});
