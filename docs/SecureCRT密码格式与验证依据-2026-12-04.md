# SecureCRT 密码格式与验证依据

## 支持边界

实现位于 `desktop/src-tauri/src/commands/ssh_securecrt.rs`，只读取并解密用户选择导入的会话密码，不修改 SecureCRT 数据。

| 会话字段 | 实际格式 | 处理 |
|---|---|---|
| Password | 可带 u 标记的十六进制，两层 Blowfish-CBC，固定文件格式常量 | 支持；校验内外块长度、UTF-16LE 终止符和填充长度 |
| Password V2，02 前缀 | AES-256-CBC，SHA-256 配置口令作为密钥，零 IV | 支持无配置口令和用户给出的配置口令；校验长度、SHA-256、填充长度和 UTF-8 |
| Password V2，03 前缀 | 16 字节盐；bcrypt_pbkdf 固定 16 轮派生 32 字节密钥和 16 字节 IV；AES-256-CBC | 支持无配置口令和用户给出的配置口令；使用与 02 相同的内容完整性检查 |
| 其他版本或前缀 | 未经验证 | 返回无可用密码，不能报告已成功迁移密码 |

配置口令是 SecureCRT 保护配置的口令，与远端 SSH 登录密码不同；只使用用户输入，不尝试猜测或遍历口令。口令中的空格不能被 trim。

旧 Password 格式没有密码学校验和，无法提供与 V2 相同的抗篡改保证；严格结构和编码检查是该格式本身能提供的验证上限。公开研究尚未完整说明 SecureCRT 9.4+ 的所有变化，本实现只承诺上表中通过固定样本验证的格式，不按软件版本号承诺全量兼容。

## 实现与依赖

使用现有依赖树中的 RustCrypto `aes 0.9`、`blowfish 0.10`、`cipher 0.5`、`sha2 0.10` 和 `subtle`。前两者只增加直接引用，没有引入第二套相同版本的算法实现。CBC 封装和文件帧解析为本项目独立实现，没有复制第三方应用程序源码。

03 派生采用公开 OpenBSD bcrypt_pbkdf 的固定参数构造。现成 OpenSSH 高层接口拒绝空口令，而 SecureCRT 允许空口令，因此使用 Blowfish 提供的公开 bcrypt 块操作完成同一标准构造，并独立验证空口令派生。

密码解密命令放入 `spawn_blocking`，避免 bcrypt 计算阻塞 GUI 线程。每条密文和配置口令限制为 8 KiB；未知格式、错误口令、校验失败、非法编码均返回无可用密码，明文不写日志、不放进错误提示、不落中间文件。成功结果交回既有连接保存接口，重新加密保存。

## 验证依据

公开格式文档与固定示例，查阅日期 2026-12-04：

- [格式说明](https://github.com/HyperSine/how-does-SecureCRT-encrypt-password/blob/master/doc/how-does-SecureCRT-encrypt-password.md)：旧格式常量、两层 Blowfish 与 V2 02 字段事实。
- [公开固定示例](https://github.com/HyperSine/how-does-SecureCRT-encrypt-password/blob/master/README.md)：旧格式明文 DoubleLabyrinth、V2 03 明文 Hypersine；README 同时提示 9.4+ 研究未完备。
- [OpenBSD bcrypt_pbkdf 介绍](https://flak.tedunangst.com/post/bcrypt-pbkdf)：派生算法依据。

测试使用两类证据：公开固定密文和独立 PyCryptodome 原语生成后冻结的固定密文。后者覆盖 02 空口令、02 中文口令及 Unicode 登录密码、03 中文口令以及空口令派生结果。生产测试不调用加密函数生成待解密数据，避免同一错误同时出现在加密与解密两侧却仍然通过。

另有错误口令、未知前缀、空密文、奇数长度、非十六进制、截断帧、长度溢出、超长输入与篡改校验和回归用例。

已完成定向变异验证：临时禁用 V2 校验和比较时，`altered_checksum_is_not_a_successful_password_import` 明确 FAILED，cargo 退出码 101；随后恢复原实现。初次密码模块 6 项测试通过；恢复后执行 `cargo test --lib --no-default-features securecrt`，包括 6 项密码解析、1 项命令分派和 2 项来源导入相关用例在内的 9 项全部通过。此处没有声称执行全量 Rust 测试。

本记录不等同于已经连接用户的真实服务器或验证其全部 SecureCRT 配置；真实会话导入和登录验收由主实施记录另列。
