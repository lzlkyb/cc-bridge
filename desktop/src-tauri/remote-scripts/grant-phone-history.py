#!/usr/bin/env python3
# 手机端「看对话历史」的授权脚本（方案 A，见 cc-bridge/docs/手机看对话历史-ACL只读授权方案-2026-12-07.md）。
# 由 cc-bridge 随软件携带，放到用户自己的家目录下，再让「运行 claude 的那个账号」执行（共享服务账号形态下，
# 转录属于服务账号、用户本人读不了，只有它能给用户开读权限）。不依赖任何机器相关路径或账号名：
#   - 服务账号 = 运行本脚本的账号（不是 root）；
#   - 转录目录 = $CLAUDE_CONFIG_DIR/projects，没设就用 ~/.claude/projects；
#   - 用户 = --user 指定，没指定就找「家目录正好等于当前目录」的系统用户。
# 用法：
#   grant-phone-history.py [--user 名字]            授权（要求该用户家目录里有开关文件 .ccbridge/phone-history）
#   grant-phone-history.py [--user 名字] --revoke   收回
#   grant-phone-history.py --probe [--user 名字]    只检查，不改任何权限：说明这台机器能不能用、要不要授权
# 授权只会落在「该用户自己的」转录目录上，绝不给任何人开别人的目录。
import glob
import json
import os
import pwd
import re
import shutil
import stat
import subprocess
import sys
import time

SVC = pwd.getpwuid(os.geteuid()).pw_name
PROJECTS = os.environ.get("CCB_PROJECTS") or os.path.join(
    os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude"), "projects"
)


def die(msg, code=1):
    print("未执行：" + msg)
    sys.exit(code)


def enc(path):
    return re.sub(r"[^A-Za-z0-9]", "-", path)


def setfacl(*args, tolerate=False):
    r = subprocess.run(["setfacl", *args], capture_output=True, text=True)
    if r.returncode and not tolerate:
        die("setfacl 失败（文件系统可能不支持 ACL）：" + r.stderr.strip())
    return r.returncode == 0


def pick_user(argv):
    if "--user" in argv:
        name = argv[argv.index("--user") + 1] if argv.index("--user") + 1 < len(argv) else ""
        try:
            return pwd.getpwnam(name)
        except KeyError:
            die("%s 不是系统用户" % name)
    cwd = os.path.realpath(os.getcwd())
    for p in pwd.getpwall():
        if os.path.realpath(p.pw_dir) == cwd:
            return p
    die("没有指定 --user，当前目录 %s 也不是任何用户的家目录" % cwd)


def project_dirs(home):
    """这个用户的转录目录：目录名 = 家目录的编码，或以它加 '-' 开头（子目录里开的会话）。
    编码有歧义（/home/a/b 与 /home/a-b 同名），所以每个候选目录都用里面转录自带的 cwd 字段核对。"""
    base = enc(home)
    out = []
    if not os.path.isdir(PROJECTS):
        return out
    for name in sorted(os.listdir(PROJECTS)):
        if name != base and not name.startswith(base + "-"):
            continue
        d = os.path.join(PROJECTS, name)
        if os.path.islink(d) or not os.path.isdir(d):
            continue
        cwd = None
        for f in sorted(glob.glob(d + "/*.jsonl"))[:3]:
            with open(f, errors="ignore") as fh:
                for line in fh:
                    try:
                        cwd = json.loads(line).get("cwd")
                    except ValueError:
                        continue
                    if cwd:
                        break
            if cwd:
                break
        if cwd is None:
            if name == base:  # 家目录本身的目录，没有会话也照样处理（以后新建的会话会继承）
                out.append(d)
            continue
        if cwd == home or cwd.startswith(home.rstrip("/") + "/"):
            out.append(d)
    return out


def write_result(home, dirs, state):
    """把结果写到用户自己的 .ccbridge/，桌面端据此知道读哪里；写不进去就算了（尽力而为）。"""
    try:
        data = {"state": state, "svc": SVC, "projects": PROJECTS,
                "dirs": [os.path.basename(d) for d in dirs], "time": int(time.time())}
        fd = os.open(os.path.join(home, ".ccbridge", "phone-history.result.json"),
                     os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o640)  # 不能用 0o600：会把用户本人的读权限一起屏蔽
        with os.fdopen(fd, "w") as fh:
            json.dump(data, fh, ensure_ascii=False)
    except OSError:
        pass


def main():
    argv = sys.argv[1:]
    revoke, probe = "--revoke" in argv, "--probe" in argv
    if os.geteuid() == 0:
        die("不要用 root 运行，要用运行 claude 的那个账号")
    pw = pick_user(argv)
    home = os.path.realpath(pw.pw_dir)
    if pw.pw_name == SVC or pw.pw_uid == 0 or not os.path.isdir(home):
        die("%s 不是可授权的真人用户" % pw.pw_name)
    dirs = project_dirs(home)

    if probe:
        print("服务账号=%s；转录目录=%s；用户=%s；找到该用户的转录目录 %d 个；setfacl=%s"
              % (SVC, PROJECTS, pw.pw_name, len(dirs), "有" if shutil.which("setfacl") else "没有"))
        return
    if not shutil.which("setfacl"):
        die("这台机器没有 setfacl，无法用 ACL 授权")
    if not dirs:
        die("没有找到 %s 的转录目录（还没开过会话？）" % pw.pw_name)

    if revoke:
        ok = setfacl("-x", "u:" + pw.pw_name, PROJECTS, tolerate=True)
        for d in dirs:
            ok = setfacl("-R", "-x", "u:" + pw.pw_name, d, tolerate=True) and ok
            ok = setfacl("-R", "-d", "-x", "u:" + pw.pw_name, d, tolerate=True) and ok
        write_result(home, dirs, "revoked")
        print("已收回 %s 对自己转录目录的只读权限%s" % (pw.pw_name, "" if ok else "（部分条目本来就不存在）"))
        return

    # 开关文件：必须在用户自己家目录里、是普通文件（不是符号链接）、属主是他本人
    marker = os.path.join(home, ".ccbridge", "phone-history")
    try:
        st = os.lstat(marker)
    except OSError:
        die("没有找到开关文件 %s。请先在桌面端开启手机连接" % marker)
    if not stat.S_ISREG(st.st_mode) or st.st_uid != pw.pw_uid:
        die("开关文件必须是 %s 本人创建的普通文件" % pw.pw_name)

    setfacl("-m", "u:%s:--x" % pw.pw_name, PROJECTS)         # 只能穿过 projects/，列不出别人的目录名
    for d in dirs:
        setfacl("-R", "-m", "u:%s:rX" % pw.pw_name, d)       # 现有会话文件只读
        setfacl("-R", "-d", "-m", "u:%s:rX" % pw.pw_name, d)  # 以后新建的会话文件自动只读
    write_result(home, dirs, "granted")
    n = sum(len(glob.glob(d + "/*.jsonl")) for d in dirs)
    print("已授权 %s：只读访问自己的 %d 个转录目录（现有 %d 个会话，之后新建的也会继承）。关闭手机连接后可用 --revoke 收回"
          % (pw.pw_name, len(dirs), n))


if __name__ == "__main__":
    main()
