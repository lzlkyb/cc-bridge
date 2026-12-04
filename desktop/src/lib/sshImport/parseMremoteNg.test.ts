// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { parseMremoteNg } from "./parseMremoteNg";
import type { ImportFile } from "./types";

const ctx = { username: "local-user" };
const modern = 'ConfVersion="2.6" EncryptionEngine="AES" BlockCipherMode="GCM" KdfIterations="1000" FullFileEncryption="False"';
const file = (body: string, attrs = modern): ImportFile => ({ path: "confCons.xml", sourceId: "mremoteng", content: `<Connections ${attrs}>${body}</Connections>`, encoding: "UTF-8", error: null });
const connection = (attrs = "") => `<Node Type="Connection" Name="生产 &amp; 数据库" Hostname="192.0.2.8" Username="ops" Protocol="SSH2" Port="2222" ${attrs}/>`;

describe("mRemoteNG native XML", () => {
  it("外部凭据库继承必须提示且不迁移陈旧 XML 密码", () => {
    const body = `<Node Type="Container" Name="vault" ExternalCredentialProvider="OnePassword">${connection('Password="stale" InheritExternalCredentialProvider="True"')}</Node>`;
    const [host] = parseMremoteNg(file(body), ctx);
    expect(host.issue).toContain("外部凭据库");
    expect(host.secret).toBeUndefined();
  });
  it("用户名有空格必须阻止，不能修改成其他登录身份", () => {
    for (const username of [" ops ", "   "]) {
      const [host] = parseMremoteNg(file(connection().replace('Username="ops"', `Username="${username}"`)), ctx);
      expect(host.connection.username).toBe(username);
      expect(host.blocked).toBe(true);
    }
  });
  it("解析原生节点、分组与 AES-GCM 密码引用，密文绝不作为明文", () => {
    const [host] = parseMremoteNg(file(`<Node Name="生产" Type="Container">${connection('Password="ciphertext"')}</Node>`), ctx);
    expect(host.connection).toMatchObject({ name: "生产 & 数据库", host: "192.0.2.8", port: 2222, username: "ops", authType: "password", encryptedPassword: "" });
    expect(host.group).toBe("生产");
    expect(host.secret).toEqual({ client: "mremoteng", value: "ciphertext", sessionVersion: "gcm:1000" });
    expect(host.plainPassword).toBeUndefined();
    expect(host.issue).toBeUndefined();
  });

  it("按 InheritX 逐层解析父容器用户名、端口、协议与密码", () => {
    const body = `<Node Type="Container" Name="中国" Username="继承用户" Port="2200" Protocol="SSH2" Password="parent-secret">
      <Node Type="Container" Name="华东" Username="ignored" InheritUsername="True" InheritPort="true" InheritProtocol="True" InheritPassword="True">
        <Node Type="Connection" Name="Web" Hostname="web.example" Username="stale" Protocol="RDP" Port="3389" Password="stale" InheritUsername="True" InheritProtocol="True" InheritPort="True" InheritPassword="True"/>
        <Node Type="Connection" Name="Clear" Hostname="clear.example" Protocol="SSH2" Port="22" Username="own" Password=""/>
      </Node></Node>`;
    const [inherited, own] = parseMremoteNg(file(body), ctx);
    expect(inherited.connection).toMatchObject({ username: "继承用户", port: 2200 });
    expect(inherited.secret?.value).toBe("parent-secret");
    expect(inherited.group).toBe("中国/华东");
    expect(inherited.blocked).toBe(false);
    expect(own.connection.username).toBe("own");
    expect(own.secret).toBeUndefined();
  });

  it("支持 2.5 CBC 以及明确的 GCM KDF 参数", () => {
    expect(parseMremoteNg(file(connection('Password="cbc-secret"'), 'ConfVersion="2.5"'), ctx)[0].secret?.sessionVersion).toBe("cbc");
    expect(parseMremoteNg(file(connection('Password="gcm-secret"'), modern.replace('1000', '5000')), ctx)[0].secret?.sessionVersion).toBe("gcm:5000");
  });

  it("未知加密和非法 KDF 不将密文作为密码，保留连接并提示补填", () => {
    for (const attrs of [modern.replace('AES', 'Twofish'), modern.replace('GCM', 'CCM'), modern.replace('1000', '0'), modern.replace('1000', '1000001'), 'ConfVersion="2.6"']) {
      const [host] = parseMremoteNg(file(connection('Password="ciphertext"'), attrs), ctx);
      expect(host.secret).toBeUndefined();
      expect(host.plainPassword).toBeUndefined();
      expect(host.issue).toContain("加密引擎");
    }
  });

  it("SSH1、RDP、VNC 及未记录协议均阻止导入", () => {
    for (const protocol of ["SSH1", "RDP", "VNC", ""]) {
      const [host] = parseMremoteNg(file(connection('Password="secret"').replace('Protocol="SSH2"', `Protocol="${protocol}"`)), ctx);
      expect(host.blocked).toBe(true);
      expect(host.issue).toContain("仅支持 SSH2");
      expect(host.secret).toBeUndefined();
    }
  });

  it("缺失用户回退系统用户名，地址和端口无效时阻止导入", () => {
    const [fallback] = parseMremoteNg(file(connection().replace('Username="ops"', 'Username=""')), ctx);
    expect(fallback.connection.username).toBe("local-user");
    expect(fallback.issue).toContain("系统登录名");
    for (const body of [connection().replace('2222', '-1'), connection().replace('2222', '2.2'), connection().replace('192.0.2.8', '-evil'), connection().replace('ops', '-oOption')]) {
      expect(parseMremoteNg(file(body), ctx)[0].blocked).toBe(true);
    }
  });

  it("提示 PuTTY 会话、隧道及自动命令无法随连接迁移", () => {
    const [host] = parseMremoteNg(file(connection('PuttySession="key-auth" SSHTunnelConnectionName="jump" OpeningCommand="whoami"')), ctx);
    expect(host.issue).toContain("PuTTY");
    expect(host.issue).toContain("SSH 隧道");
    expect(host.issue).toContain("自动命令");
  });

  it("拒绝坏 XML、DTD、完整加密、DPAPI、未知配置版本与节点类型", () => {
    for (const content of ['<bad/>', '<Connections>', '<!DOCTYPE Connections [<!ENTITY ext SYSTEM "file:///private">]><Connections/>']) {
      expect(() => parseMremoteNg({ ...file(""), content }, ctx)).toThrow();
    }
    expect(() => parseMremoteNg(file("ciphertext", modern.replace('False', 'True')), ctx)).toThrow("整份加密");
    expect(() => parseMremoteNg(file("ciphertext"), ctx)).toThrow("整份加密");
    expect(() => parseMremoteNg(file(connection(), modern + ' KeyProtection="Dpapi"'), ctx)).toThrow("DPAPI");
    expect(() => parseMremoteNg(file(connection(), 'ConfVersion="3.0"'), ctx)).toThrow("ConfVersion");
    expect(() => parseMremoteNg(file('<Node Type="Unknown"/>'), ctx)).toThrow("Node 类型");
  });

  it("限制记录数与深度，跳过读取失败的文件", () => {
    expect(() => parseMremoteNg(file(connection().repeat(201)), ctx)).toThrow("200");
    expect(() => parseMremoteNg(file('<Node Type="Container" Name="folder">'.repeat(33) + connection() + '</Node>'.repeat(33)), ctx)).toThrow("32");
    expect(parseMremoteNg({ ...file(connection()), error: "read failed" }, ctx)).toEqual([]);
  });
});
