import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { platform } from "node:os";
import process from "node:process";
import { buildStablePermissionCommand, stableShellQuote } from "./stableAccess";

/**
 * 子进程用例给足预算。
 *
 * 全局默认是 5 秒，而这两条各自 `spawnSync` 一个 python（冷启动就要几百毫秒）；
 * 本仓全量跑时 260+ 个测试文件并行，机器一忙就会被拖过 5 秒 —— 2026-11-30 首次
 * `git push` 就是这么被挡的：用例本身零改动、单跑 573ms 通过，却在 pre-push 里
 * 报 `Test timed out in 5000ms`，白等一轮八分钟的门禁。
 *
 * 60 秒不是「容忍慢」，是「只在真的卡死时才报」：这两条正常耗时都在 1 秒内。
 */
const SPAWN_TIMEOUT = 60_000;

it("自定义接入的权限命令使用原名称，特殊字符不会成为命令", () => {
  const name = "我的桥'$(touch SHOULD_NOT_EXIST)";
  const command = buildStablePermissionCommand("project", "/work/project with spaces", false, name);
  const harness = `import json,shlex,sys,tempfile,os
command=json.loads(sys.argv[1])
parts=shlex.split(command)
assert parts[:3]==['cd','/work/project with spaces','&&']
assert parts[3:5]==['python3','-c']
source,payload=parts[5:7]
assert json.loads(payload)[0]==${JSON.stringify(name)}
original_cwd=os.getcwd()
with tempfile.TemporaryDirectory() as d:
    os.chdir(d)
    try:
        sys.argv=['-c',payload]
        exec(source,{})
        saved=json.load(open('.claude/settings.local.json',encoding='utf-8'))
        assert saved['enabledMcpjsonServers']==[json.loads(payload)[0]]
        assert all(rule.startswith('mcp__'+json.loads(payload)[0]+'__') for rule in saved['permissions']['allow'])
        assert not os.path.exists('SHOULD_NOT_EXIST')
    finally:
        # 不恢复 cwd，临时目录清理会因被占用报 WinError 32，把真正的断言/编码错误盖掉。
        os.chdir(original_cwd)
print('PERMISSION_OK')`;
  const python = platform() === "win32" ? "python" : "python3";
  const executed = spawnSync(python, ["-c", harness, JSON.stringify(command)], { encoding: "utf8" });
  expect(executed.status, executed.stderr).toBe(0);
  expect(executed.stdout).toContain("PERMISSION_OK");
  expect(stableShellQuote("a'b")).toBe(`'a'"'"'b'`);
}, SPAWN_TIMEOUT);

// 写文件成功之后才 print 中文：在 LC_ALL=C 的远端 / cp1252 的 Windows 上，这行会让整条命令
// 以 UnicodeEncodeError 退出。文件其实已经写好了，用户看到的却是报错 —— 比真失败更误导。
// 用 PYTHONIOENCODING 把 stdout 强制成 cp1252，稳定复现，不依赖跑测试的机器 locale。
it("stdout 编码装不下中文时也不崩（写完之后那一行 print）", () => {
  const command = buildStablePermissionCommand("project", "/work/x", false, "我的桥");
  const harness = `import json,shlex,sys,tempfile,os
command=json.loads(sys.argv[1])
parts=shlex.split(command)
assert parts[3:5]==['python3','-c'], parts[:6]
source,payload=parts[5:7]
d=tempfile.mkdtemp()
os.chdir(d)
try:
    sys.argv=['-c',payload]
    exec(source,{})
    assert os.path.exists('.claude/settings.local.json')
finally:
    os.chdir(os.path.dirname(d))
print('STDOUT_OK')`;
  const python = platform() === "win32" ? "python" : "python3";
  const executed = spawnSync(python, ["-c", harness, JSON.stringify(command)], {
    encoding: "utf8",
    env: { ...process.env, PYTHONIOENCODING: "cp1252" },
  });
  expect(executed.status, executed.stderr).toBe(0);
  expect(executed.stdout).toContain("STDOUT_OK");
}, SPAWN_TIMEOUT);

// 本机（中文 Windows，cp936）能编码中文，测不出 cp1252 下的失败；CI 的 en-US runner 才能。
// 这里钉住「源码必须自带 encoding」，不依赖运行环境 locale。
it("生成的命令显式声明 UTF-8，不依赖远端或本机 locale", () => {
  const command = buildStablePermissionCommand("project", "/work/x", false, "我的桥");
  // 命令里的 python 源码被单引号包裹，内层单引号会转义成 '"'"'，所以只钉编码标记本身。
  expect(command).toContain("utf-8-sig");
  expect(command).toMatch(/open\(p,'"'"'w'"'"',encoding='/);
});
