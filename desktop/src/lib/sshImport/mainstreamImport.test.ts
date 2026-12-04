// @vitest-environment jsdom
import { expect, it } from "vitest";
import { parseImportFiles } from "./index";
import { guessSourceId } from "./guessSource";
import { parseTermius } from "./parseTermius";
import type { ImportFile } from "./types";
const ctx = { username: "ops" };
const file = (sourceId: string, content: string): ImportFile => ({ sourceId, content, path: "fixture", encoding: "UTF-8", error: null });
it("Termius 官方 SSH 导出保留名称地址用户端口及私钥引用", () => {
  const hosts = parseTermius(file("termius", 'Host 华东生产\n hostname 192.0.2.1\n user 运维\n port 2222\n identityfile ~/.termius/ssh_keys/prod'), ctx);
  expect(hosts[0].connection).toMatchObject({ name: "华东生产", username: "运维", host: "192.0.2.1", port: 2222, keyPath: "~/.termius/ssh_keys/prod", authType: "key" });
  expect(hosts[0].issue).toContain("私钥路径");
  expect(hosts[0].secret).toBeUndefined(); expect(hosts[0].plainPassword).toBeUndefined();
});
it("Termius 拒绝通配符非法端口及后端不接受的身份", () => {
  for (const text of ['Host *\n Hostname example.com', 'Host prod\n Port 0', 'Host prod\n User DOMAIN\\ops', 'Host prod\n User ops@example.com']) {
    expect(parseTermius(file("termius", text), ctx)[0].blocked).toBe(true);
  }
});
it("Termius 不执行 Include/Match/命令或递归处理私有 JSON", () => {
  expect(() => parseTermius(file("termius", '{"password":"cipher"}'), ctx)).toThrow();
  expect(() => parseTermius(file("termius", 'Include ~/.ssh/*'), ctx)).toThrow();
  expect(parseTermius(file("termius", 'Host prod\n ProxyCommand touch demo'), ctx)[0].issue).toContain("未迁移");
});
it("手动来源识别区分原生 XML 和点号键 JSON", () => {
  expect(guessSourceId("export.xml", '<Connections ConfVersion="2.6"/>')).toBe("mremoteng");
  expect(guessSourceId("export.xml", '<VanDyke/>')).toBe("securecrt");
  expect(guessSourceId("user.sessions")).toBe("windterm");
  expect(guessSourceId("backup.json", '[{"session.target":"ops@example.com"}]')).toBe("windterm");
  expect(guessSourceId("sshconfig")).toBe("termius");
});
it("通用 JSON 不会把 WindTerm 密文送到明文密码回退", () => {
  const parsed = parseImportFiles([file("json", '[{"session.target":"ops@example.com","session.protocol":"SSH","session.autoLogin":"cipher","password":"cipher"}]')], ctx);
  expect(parsed.hosts[0].origin).toBe("WindTerm");
  expect(parsed.hosts[0].plainPassword).toBeUndefined();
});
it("跨文件限制 200 条，保留此前成功文件", () => {
  const content = Array.from({ length: 101 }, (_, i) => `Host prod${i}\n Hostname 192.0.2.1\n User ops`).join("\n");
  const parsed = parseImportFiles([file("termius", content), file("termius", content)], ctx);
  expect(parsed.hosts).toHaveLength(101); expect(parsed.failures[0].reason).toContain("200");
});
