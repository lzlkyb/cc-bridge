// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { parseSecureCrt } from "./parseSecureCrt";
import { parseImportFiles } from "./index";
import { guessSourceId } from "./guessSource";
import { markDuplicates } from "./markDuplicates";
import type { ImportFile } from "./types";

const ctx = { username: "local-user" };
const ini = (body = "", relativePath = "生产/华东/Web.ini"): ImportFile => ({ sourceId: "securecrt", path: "D:/Config/Sessions/" + relativePath, relativePath, content: `S:"Protocol Name"=SSH2\nS:"Hostname"=192.0.2.10\nS:"Username"=ops\n${body}`, encoding: "UTF-8", error: null });
// 原创脱敏夹具；VanDyke/key/string/dword 结构依据公开 XML 样本及导出格式交叉确认。
const xml = (body: string): ImportFile => ({ ...ini(), path: "backup.xml", content: `<?xml version="1.0"?><VanDyke version="3.0"><key name="Sessions">${body}</key></VanDyke>` });
const session = `<key name="生产"><key name="Web &amp; DB"><string name="Protocol Name">SSH2</string><string name="Hostname">192.0.2.20</string><string name="Username">dev</string><dword name="[SSH2] Port">2222</dword><string name="Password V2">02:abcdef</string></key></key>`;

describe("SecureCRT INI / XML", () => {
  it("保留中文目录、名称大小写和旧密码引用，按字段类型读取十六进制端口", () => {
    const [host] = parseSecureCrt(ini(`D:"[SSH2] Port"=000008ae\nS:"Password"=ABCDEF`), ctx);
    expect(host.connection).toMatchObject({ name: "Web", host: "192.0.2.10", username: "ops", port: 2222 });
    expect(host.group).toBe("生产/华东");
    expect(host.issue).toBeUndefined();
    expect(host.secret).toEqual({ client: "securecrt", value: "ABCDEF", sessionVersion: "v1" });
    expect(parseSecureCrt(ini("Port=2222"), ctx)[0].connection.port).toBe(2222);
  });
  it("V2 优先，不把密文作为可保存的明文", () => {
    const [host] = parseSecureCrt(ini(`S:"Password"=old\nS:"Password V2"=03:new`), ctx);
    expect(host.secret).toEqual({ client: "securecrt", value: "03:new", sessionVersion: "v2" });
    expect(host.plainPassword).toBeUndefined();
    expect(host.connection.encryptedPassword).toBe("");
  });
  it("从真实 XML 结构读取层级、实体和十进制端口", () => {
    const [host] = parseSecureCrt(xml(session), ctx);
    expect(host.connection).toMatchObject({ name: "Web & DB", host: "192.0.2.20", username: "dev", port: 2222 });
    expect(host.group).toBe("生产");
    expect(host.secret?.sessionVersion).toBe("v2");
    expect(guessSourceId("SCRTConfig.xml")).toBe("securecrt");
    expect(parseImportFiles([xml(session)], ctx).hosts).toHaveLength(1);
  });
  it("不导入模板、元数据；非 SSH2 与非法端口不能绕过勾选", () => {
    expect(parseSecureCrt(ini("", "Default.ini"), ctx)).toEqual([]);
    expect(parseSecureCrt(ini("", "__FolderData__.ini"), ctx)).toEqual([]);
    const telnet = ini(); telnet.content = telnet.content.replace("SSH2", "Telnet");
    expect(parseSecureCrt(telnet, ctx)[0]).toMatchObject({ blocked: true, issue: expect.stringContaining("Telnet") });
    expect(parseSecureCrt(ini(`D:"[SSH2] Port"=ffffffff`), ctx)[0].blocked).toBe(true);
  });
  it("缺少协议、用户、私钥路径、跳板依赖均明确提示", () => {
    const f = ini(`S:"Identity Filename V2"=keys/test.ppk\nS:"Firewall Name"=Jump`);
    f.content = f.content.replace(`S:"Protocol Name"=SSH2\n`, "").replace(`S:"Username"=ops\n`, "");
    expect(parseSecureCrt(f, ctx)[0].issue).toMatch(/协议.*用户名.*私钥.*跳板/);
  });
  it("拒绝外部实体、其他产品 XML、损坏 XML 及深层级", () => {
    const entity = xml(session); entity.content = `<!DOCTYPE x [<!ENTITY xxe SYSTEM "file:///secret">]>` + entity.content;
    expect(() => parseSecureCrt(entity, ctx)).toThrow("XML");
    expect(() => parseSecureCrt({ ...xml(""), content: "<Other/>" }, ctx)).toThrow("SecureCRT");
    expect(() => parseSecureCrt(xml("<key>"), ctx)).toThrow("SecureCRT");
    expect(() => parseSecureCrt(xml(`<key name="a">`.repeat(35) + "</key>".repeat(35)), ctx)).toThrow("32");
  });
  it("重复目标只作标记，仍允许用户另存，现有连接不会被覆盖", () => {
    const first = parseSecureCrt(ini(), ctx)[0];
    const marked = markDuplicates([first], [first.connection]);
    expect(marked[0].issue).toContain("相同连接");
    expect(first.issue).toBeUndefined();
    expect(markDuplicates([first, first], [])[1].issue).toContain("本批重复");
  });
  it("明确的认证顺序优先于残留私钥路径和密码字段", () => {
    const key = 'S:"Identity Filename V2"=D:/keys/id_ed25519\n';
    expect(parseSecureCrt(ini(key + 'S:"Authentications V2"=password,keyboard-interactive'), ctx)[0].connection.authType).toBe("password");
    expect(parseSecureCrt(ini(key + 'S:"Authentications V2"=publickey,password\nS:"Password V2"=02:test'), ctx)[0].connection.authType).toBe("key");
  });
  it("仅有 GSSAPI 时不依据残留私钥猜认证，并要求确认", () => {
    const [host] = parseSecureCrt(ini('S:"Identity Filename V2"=D:/keys/id_ed25519\nS:"Authentications V2"=gssapi'), ctx);
    expect(host.connection.authType).toBe("password");
    expect(host.issue).toContain("认证方式");
  });
  it("中文和重音用户名与后端允许的字符集一致", () => {
    const f = ini(); f.content = f.content.replace('S:"Username"=ops', 'S:"Username"=用户-déploy');
    expect(parseSecureCrt(f, ctx)[0]).toMatchObject({ blocked: false, connection: { username: "用户-déploy" } });
    expect(parseSecureCrt(xml(session.replace('>dev<', '>用户-déploy<')), ctx)[0].blocked).toBe(false);
    f.content = f.content.replace('用户-déploy', '-unsafe');
    expect(parseSecureCrt(f, ctx)[0].blocked).toBe(true);
  });
  it("XML 展开超过 200 个会话时提示分批，避免大备份阻塞预览", () => {
    expect(() => parseSecureCrt(xml(session.repeat(201)), ctx)).toThrow("200");
    expect(parseSecureCrt(xml(session.repeat(200)), ctx)).toHaveLength(200);
  });
  it("多个 XML 的 SecureCRT 会话合计仍受 200 条上限约束", () => {
    const result = parseImportFiles([xml(session.repeat(150)), { ...xml(session.repeat(150)), path: "second.xml" }], ctx);
    expect(result.hosts).toHaveLength(150);
    expect(result.failures).toEqual([{ path: "second.xml", reason: expect.stringContaining("200") }]);
  });
});
