import { describe, expect, it } from "vitest";
import { parseOpenSsh, sameImportHost } from "./opensshImport";

const parse = (content: string) => parseOpenSsh({ path: "~/.ssh/config", home: "C:/Users/local", username: "local", content });

describe("OpenSSH import", () => {
  it("takes first matching values, expands home paths, and preserves a single proxy alias", () => {
    const result = parse(`
      Host bastion
        HostName jump.example.com
        User ops
      Host Orders Orders-Twin
        HostName %h.example.com
        Port=2222
        IdentityFile "~/.ssh/my identity"
        ProxyJump bastion
      Host * !bastion
        User dev
        Port 22
    `);
    expect(result.hosts.map(row => row.connection.name)).toEqual(["bastion", "orders", "orders-twin"]);
    expect(result.hosts[1]).toMatchObject({
      jump: "bastion", connection: {
        host: "orders.example.com", username: "dev", port: 2222, authType: "key",
        keyPath: "C:/Users/local/.ssh/my identity", rememberPassword: false,
      },
    });
    expect(result.hosts[0].connection.port).toBe(22);
    expect(sameImportHost(result.hosts[1].connection, { ...result.hosts[1].connection, name: "renamed" })).toBe(true);
  });

  it("leaves executable and unsupported routing directives out of import", () => {
    const result = parse(`
      Include other.conf
      Match exec "echo ignored"
        User wrong
      Host simple
      Host via-command
        ProxyCommand helper
      Host multi-hop
        ProxyJump a,b
    `);
    expect(result.unsupported).toEqual(["Include", "Match", "ProxyCommand"]);
    expect(result.hosts[0].connection.username).toBe("local");
    expect(result.hosts.slice(1).every(row => row.issue)).toBe(true);
  });

  it("requires explicit selection with unresolved directives and blocks skipped host-key policies", () => {
    const result = parse("Include other.conf\nHost ordinary\n  HostName ordinary.example.com\nHost pinned\n  HostKeyAlias pinned-key\nHost strict\n  StrictHostKeyChecking yes");
    expect(result).toMatchObject({ requiresReview: true });
    expect(result.hosts.find(row => row.connection.name === "ordinary")?.issue).toBeUndefined();
    expect(result.hosts.filter(row => row.issue).map(row => row.connection.name)).toEqual(["pinned", "strict"]);
  });
});
