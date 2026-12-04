import { describe, expect, it } from "vitest";
import { parseImportFiles } from "./index";
import type { ImportFile, ParseContext } from "./types";

const ctx: ParseContext = { username: "me" };

const file = (
  sourceId: string,
  content: string,
  path = `C:/sessions/${sourceId}.dat`,
): ImportFile => ({ path, sourceId, content, encoding: "UTF-8", error: null });

describe("Xshell", () => {
  it("reads the XML form used by Xshell 5 and later", () => {
    const [host] = parseImportFiles(
      [
        file(
          "xshell",
          `<?xml version="1.0" encoding="UTF-8"?>
<Connections>
<Session>
<Object Type="Connection" Version="5.1">
<Name>Sessions\\生产\\prod.xsh</Name>
<UserName>root</UserName>
<Host>10.0.0.7</Host>
<Port>22</Port>
<Password>YWJjZGVm</Password>
</Object>
</Session>
</Connections>`,
        ),
      ],
      ctx,
    ).hosts;

    expect(host.connection).toMatchObject({
      name: "prod",
      host: "10.0.0.7",
      port: 22,
      username: "root",
    });
    // `Sessions\` 前缀不该进组名
    expect(host.group).toBe("生产");
    // 档位要带出去，Rust 侧按它选 RC4 key 派生
    expect(host.secret).toEqual({
      client: "xshell",
      value: "YWJjZGVm",
      sessionVersion: "5.1",
      login: "root",
    });
    expect(host.origin).toBe("Xshell");
  });

  it("falls back to line-based Key=Value for older files", () => {
    const [host] = parseImportFiles(
      [file("xshell", "Host=10.0.0.8\r\nPort=2200\r\nUserName=ops\r\nPassword=Zm9v")],
      ctx,
    ).hosts;

    expect(host.connection).toMatchObject({
      host: "10.0.0.8",
      port: 2200,
      username: "ops",
    });
    expect(host.secret?.value).toBe("Zm9v");
  });

  it("skips sessions that are not SSH instead of importing them as SSH", () => {
    const result = parseImportFiles(
      [file("xshell", "<Connections><Object Type=\"Connection\"><Host>10.0.0.9</Host><UserName>a</UserName><Protocol>Telnet</Protocol></Object></Connections>")],
      ctx,
    );

    expect(result.hosts).toHaveLength(1);
    expect(result.hosts[0].issue).toContain("Telnet");
  });

  it("reports a file with no usable session as a failure", () => {
    const result = parseImportFiles([file("xshell", "<html>not xshell</html>")], ctx);
    expect(result.hosts).toHaveLength(0);
    expect(result.failures[0].reason).toBe("没有解析出可导入的主机");
  });
});

describe("FinalShell", () => {
  it("reads connect_config json and keeps the password as a secret", () => {
    const [host] = parseImportFiles(
      [
        file(
          "finalshell",
          JSON.stringify({
            name: "prod",
            host: "10.0.1.1",
            port: 22,
            user_name: "root",
            password: "PgpoZmsfN3j3rMA10bxQU4ehh9/EqGJB",
          }),
          "C:/files/prod_connect_config.json",
        ),
      ],
      ctx,
    ).hosts;

    expect(host.connection).toMatchObject({ name: "prod", host: "10.0.1.1", username: "root" });
    expect(host.secret).toEqual({
      client: "finalshell",
      value: "PgpoZmsfN3j3rMA10bxQU4ehh9/EqGJB",
    });
  });

  it("accepts the host_name / username spelling and derives a name from the file", () => {
    const [host] = parseImportFiles(
      [
        file(
          "finalshell",
          JSON.stringify({ host_name: "10.0.1.2", port: "2200", username: "dev" }),
          "C:/files/staging_connect_config.json",
        ),
      ],
      ctx,
    ).hosts;

    expect(host.connection).toMatchObject({ name: "staging", host: "10.0.1.2", port: 2200 });
  });

  it("treats broken json as a failure rather than crashing", () => {
    const result = parseImportFiles([file("finalshell", "{\"host\": ") ], ctx);
    expect(result.failures).toHaveLength(1);
  });
});

describe("PuTTY", () => {
  const reg = `Windows Registry Editor Version 5.00

[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\My%20Server]
"HostName"="10.0.2.1"
"UserName"="root"
"PortNumber"=dword:00000016
"PublicKeyFile"="C:\\\\keys\\\\id.ppk"

[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\SshHostKeys]
"ssh-ed25519@22:10.0.2.1"="0x00"
`;

  it("reads session keys and ignores the SshHostKeys branch", () => {
    const result = parseImportFiles([file("putty", reg, "C:/files/putty.reg")], ctx);

    expect(result.hosts).toHaveLength(1);
    const [host] = result.hosts;
    // 注册表里的会话名是 URL 编码的
    expect(host.connection.name).toBe("My Server");
    // dword:00000016 是十六进制，读成十进制会得到 16
    expect(host.connection.port).toBe(22);
    expect(host.connection.keyPath).toBe("C:\\keys\\id.ppk");
    expect(host.issue).toContain(".ppk");
  });
});

describe("MobaXterm", () => {
  it("picks host/port/user at the verified offsets", () => {
    const [host] = parseImportFiles(
      [
        file(
          "mobaxterm",
          `[Bookmarks]
0=#109#0%10.0.3.1%2222%admin%%-1%-1%%%%0%0%7%%%0%0%0%0%#0

[Passwords]
admin@10.0.3.1=ENCRYPTED
`,
          "C:/files/MobaXterm.ini",
        ),
      ],
      ctx,
    ).hosts;

    // 索引错位一格的话 host 会变成 "2222"、port 变成 user 名——这条断言就是为它写的
    expect(host.connection).toMatchObject({
      host: "10.0.3.1",
      port: 2222,
      username: "admin",
    });
    expect(host.issue).toContain("主密码");
  });

  it("leaves no issue when no password was saved for that host", () => {
    const [host] = parseImportFiles(
      [file("mobaxterm", "[Bookmarks]\n0=1%0%#109#0%10.0.3.2%22%dev%%")],
      ctx,
    ).hosts;

    expect(host.issue).toBeUndefined();
    expect(host.connection.name).toBe("dev@10.0.3.2");
  });

  it("tolerates the older two-segment marker prefix", () => {
    const [host] = parseImportFiles(
      [file("mobaxterm", "[Bookmarks]\n0=1%0%#109#0%10.0.3.3%22%ops%%")],
      ctx,
    ).hosts;

    // 偏移若按死索引算，这里 host 会变成 "#109#0"
    expect(host.connection).toMatchObject({ host: "10.0.3.3", port: 22, username: "ops" });
  });
});

describe("SecureCRT and WinSCP", () => {
  it("reads a SecureCRT session that has no section header", () => {
    const [host] = parseImportFiles(
      [
        file(
          "securecrt",
          `S:"Hostname"=10.0.4.1
S:"Username"=ops
D:"[SSH2] Port"=00000016
S:"Password V2"=02:1234
`,
          "C:/sessions/Prod Web.ini",
        ),
      ],
      ctx,
    ).hosts;

    expect(host.connection).toMatchObject({
      name: "Prod Web",
      host: "10.0.4.1",
      username: "ops",
      // 8 位十六进制
      port: 22,
    });
    expect(host.secret).toEqual({ client: "securecrt", value: "02:1234", sessionVersion: "v2" });
  });

  it("reads every Sessions entry in a WinSCP ini", () => {
    const result = parseImportFiles(
      [
        file(
          "winscp",
          `[Sessions\\Prod]
HostName=10.0.5.1
UserName=web
PortNumber=2200

[Sessions\\Staging]
HostName=10.0.5.2
UserName=web2
`,
          "C:/files/WinSCP.ini",
        ),
      ],
      ctx,
    );

    expect(result.hosts.map(host => host.connection.name)).toEqual(["Prod", "Staging"]);
    expect(result.hosts[0].connection.port).toBe(2200);
    expect(result.hosts[1].connection.port).toBe(22);
  });
});

describe("electerm JSON", () => {
  it("finds bookmarks nested under any wrapper and carries the plain password", () => {
    const [host] = parseImportFiles(
      [
        file(
          "electerm",
          JSON.stringify({
            version: 1,
            bookmarks: [
              { title: "box", host: "10.0.6.1", port: "22", username: "root", password: "p@ss" },
            ],
          }),
          "C:/files/electerm.bookmarks.json",
        ),
      ],
      ctx,
    ).hosts;

    expect(host.connection).toMatchObject({ name: "box", host: "10.0.6.1" });
    // electerm 存的是明文，没有可解密的东西
    expect(host.plainPassword).toBe("p@ss");
    expect(host.secret).toBeUndefined();
  });
});

describe("Tabby YAML", () => {
  it("flattens profiles and drops non-ssh entries", () => {
    const result = parseImportFiles(
      [
        file(
          "tabby",
          `version: 7
profiles:
  - id: a1
    type: ssh
    name: prod
    options:
      host: 10.0.7.1
      port: 2200
      user: root
  - id: b2
    type: local
    name: local-shell
`,
          "C:/files/config.yaml",
        ),
      ],
      ctx,
    );

    expect(result.hosts).toHaveLength(1);
    expect(result.hosts[0].connection).toMatchObject({
      name: "prod",
      host: "10.0.7.1",
      port: 2200,
      username: "root",
    });
  });
});

describe("CSV", () => {
  it("maps columns by header, including Chinese headers and quoted cells", () => {
    const result = parseImportFiles(
      [
        file(
          "csv",
          `名称,地址,端口,用户名,分组
"web, 01",10.0.8.1,22,root,生产
api,10.0.8.2,2200,,生产
`,
          "C:/files/hosts.csv",
        ),
      ],
      ctx,
    );

    expect(result.hosts).toHaveLength(2);
    // 引号内的逗号不能拆列
    expect(result.hosts[0].connection.name).toBe("web, 01");
    expect(result.hosts[0].group).toBe("生产");
    // 空用户名回落到系统登录名
    expect(result.hosts[1].connection.username).toBe("me");
  });
});

describe("dispatch", () => {
  it("keeps names unique across sources and reports per-file failures", () => {
    const result = parseImportFiles(
      [
        file("xshell", "Host=10.0.9.1\nPort=22\nUserName=root"),
        file("putty", `[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\root@10.0.9.1]\n"HostName"="10.0.9.1"\n"UserName"="root"`),
        file("finalshell", "not json"),
      ],
      ctx,
      ["existing"],
    );

    expect(result.hosts).toHaveLength(2);
    expect(result.hosts[0].connection.name).toBe("root@10.0.9.1");
    // 同一台机器来自两个客户端，名字不能撞
    expect(result.hosts[1].connection.name).toBe("root@10.0.9.1 (2)");
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].path).toContain("finalshell");
  });

  it("rejects unknown source ids with a readable reason", () => {
    const result = parseImportFiles([file("unknown-client", "x")], ctx);
    expect(result.failures[0].reason).toContain("暂不支持解析");
  });
});
