# mRemoteNG SSH 导入格式依据

核验日期：2026-12-04。核验上游 `mRemoteNG/mRemoteNG` 的 `v1.78.2-dev` 分支，固定提交为 `647e51342c41d7c8f609f5fef50ef5238ab1e9ff`。以下均为公开文件格式事实，本项目未复制上游实现代码。GitHub raw 域名连接失败，因此通过 GitHub Contents API 读取了原始源码及测试资源。

## 原生 XML 与继承

- [XmlConnectionNodeSerializer26.cs](https://github.com/mRemoteNG/mRemoteNG/blob/647e51342c41d7c8f609f5fef50ef5238ab1e9ff/mRemoteNG/Config/Serializers/ConnectionSerializers/Xml/XmlConnectionNodeSerializer26.cs)：`Connections` 根下递归 `Node`，`Type=Container/Connection`，使用 `Name/Hostname/Username/Password/Protocol/Port` 属性；`SaveFilter.SavePassword` 为真时保存加密密码，为假时保存空字符串。原生 XML 导出和配置文件使用相同结构。
- [ConnectionInfo.cs](https://github.com/mRemoteNG/mRemoteNG/blob/647e51342c41d7c8f609f5fef50ef5238ab1e9ff/mRemoteNG/Connection/ConnectionInfo.cs)：`ShouldThisPropertyBeInherited` 与 `TryGetInheritedPropertyValue` 按 `InheritX` 从父节点读取有效值，故需要逐层继承，不能仅遇到空属性时回退父值。未开启继承的空 `Password` 会清除父值。
- [XmlConnectionsDeserializer.cs](https://github.com/mRemoteNG/mRemoteNG/blob/647e51342c41d7c8f609f5fef50ef5238ab1e9ff/mRemoteNG/Config/Serializers/ConnectionSerializers/Xml/XmlConnectionsDeserializer.cs)：配置版本至 2.9；2.6 起支持 `FullFileEncryption=True`，先解密根节点内容再解析 Node。新分支还存在 `KeyProtection=Dpapi`。

本次实现保留容器路径，逐层处理用户名、端口、协议、密码及需提示的 PuTTY/隧道/自动命令配置。只导入 SSH2；SSH1、RDP、VNC、空协议等在预览中强制阻止。自动命令、私钥 PuTTY 会话、SSH 隧道只提示，不猜测映射。

独立审查补充核对 [PuttyBase.cs](https://github.com/mRemoteNG/mRemoteNG/blob/647e51342c41d7c8f609f5fef50ef5238ab1e9ff/mRemoteNG/Connection/Protocol/PuttyBase.cs)：外部凭据库会覆盖 XML 中的身份或密码。导入会继承并检测 ExternalCredentialProvider/UserViaAPI，要求核对身份与重填密码，不解密 XML 中可能陈旧的密码。非空用户名保留原值校验，空格等非法身份强制阻止。

## 密码格式

### 配置 2.6 及以后：AES-GCM

- [AeadCryptographyProvider.cs](https://github.com/mRemoteNG/mRemoteNG/blob/647e51342c41d7c8f609f5fef50ef5238ab1e9ff/mRemoteNG/Security/SymmetricEncryption/AeadCryptographyProvider.cs)：密钥固定 256 位、盐 16 字节、GCM nonce **16 字节**、标签 16 字节；Base64 内容为 `salt || nonce || ciphertext || tag`，**salt 同时是 AAD**。不能使用常见的 12 字节 nonce 默认别名。
- [Pkcs5S2KeyGenerator.cs](https://github.com/mRemoteNG/mRemoteNG/blob/647e51342c41d7c8f609f5fef50ef5238ab1e9ff/mRemoteNG/Security/KeyDerivation/Pkcs5S2KeyGenerator.cs)：BouncyCastle `Pkcs5S2ParametersGenerator()` 默认 HMAC-SHA1，输入经 `Pkcs5PasswordToBytes`，即每个 UTF-16 码元的低 8 位，**不是 UTF-8**。根属性 `KdfIterations` 决定迭代次数。
- [CryptoProviderFactoryFromXml.cs](https://github.com/mRemoteNG/mRemoteNG/blob/647e51342c41d7c8f609f5fef50ef5238ab1e9ff/mRemoteNG/Security/Factories/CryptoProviderFactoryFromXml.cs) 与 [CryptoProviderFactory.cs](https://github.com/mRemoteNG/mRemoteNG/blob/647e51342c41d7c8f609f5fef50ef5238ab1e9ff/mRemoteNG/Security/Factories/CryptoProviderFactory.cs)：由 `EncryptionEngine/BlockCipherMode/KdfIterations` 选择算法。上游还允许 Twofish、Serpent、CCM、EAX，不能把这些密文按 AES-GCM 处理。

本项目仅接受 `EncryptionEngine=AES`、`BlockCipherMode=GCM` 与 1000–1000000 的 KDF 迭代次数。其他组合保留主机但明确提示密码需重填，绝不把密文写成明文密码。Rust 依赖 `pbkdf2 0.13`、`sha1 0.11` 与已由 SSH 依赖树链接的版本一致。

### 配置 2.5：旧 AES-CBC

[LegacyRijndaelCryptographyProvider.cs](https://github.com/mRemoteNG/mRemoteNG/blob/647e51342c41d7c8f609f5fef50ef5238ab1e9ff/mRemoteNG/Security/SymmetricEncryption/LegacyRijndaelCryptographyProvider.cs)：密钥为 `MD5(UTF8(masterPassword))`，即 AES-128；前 16 字节为 IV，其余是 CBC/PKCS#7 密文。只对明确的 2.5 且没有现代算法根属性启用该路径。严格检查 Base64、块长、PKCS#7 及 UTF-8。旧 CBC 不提供认证标签，无法达到现代 GCM 的密钥真实性保证。

默认配置密码为 `mR3m`，可由导入界面传入配置/主密码覆盖。来源依据：[XmlConnectionsDeserializerTests.cs](https://github.com/mRemoteNG/mRemoteNG/blob/647e51342c41d7c8f609f5fef50ef5238ab1e9ff/mRemoteNGTests/Config/Serializers/ConnectionSerializers/Xml/XmlConnectionsDeserializerTests.cs) 使用 `mR3m` 读取默认样本、`Password` 读取自定义主密码样本。

## 独立固定向量与验证

Rust 单测没有使用自身加密函数生成夹具：

| 固定向量来源 | 格式/主密码 | 已知明文 |
|---|---|---|
| [confCons_v2_5.xml](https://github.com/mRemoteNG/mRemoteNG/blob/647e51342c41d7c8f609f5fef50ef5238ab1e9ff/mRemoteNGTests/Resources/confCons_v2_5.xml) 首个非空 Password | CBC / mR3m | folder1 |
| [confCons_v2_6.xml](https://github.com/mRemoteNG/mRemoteNG/blob/647e51342c41d7c8f609f5fef50ef5238ab1e9ff/mRemoteNGTests/Resources/confCons_v2_6.xml) 首个非空 Password | GCM / mR3m | folder1 |
| [confCons_v2_6_passwordis_Password.xml](https://github.com/mRemoteNG/mRemoteNG/blob/647e51342c41d7c8f609f5fef50ef5238ab1e9ff/mRemoteNGTests/Resources/confCons_v2_6_passwordis_Password.xml) 首个非空 Password | GCM / Password | folder1 |
| 独立 Node.js crypto/OpenSSL 固定生成向量 | GCM / 主密碼🔐 / 5000 次 | Sëcret 密码 |

前三条通过 Node.js 24 `crypto.createDecipheriv` / `pbkdf2Sync(...,'sha1')` 独立复核；根 Protected 字段同样解出 `ThisIsNotProtected`。Unicode 向量盐为十六进制 `00112233445566778899aabbccddeeff`，nonce 为 `ffeeddccbbaa99887766554433221100`，密文固定在 Rust 测试内。另测错主密码、错迭代参数、未知模式、损坏 Base64、跨格式误用、篡改盐/nonce/密文/tag。前端测试覆盖继承、协议门禁、密文隔离、未知算法、DTD/实体、坏 XML、整份加密/DPAPI、深度和数量上限。

## 明确范围

当前不解密整份加密文件（包括非 XML 的旧完整加密格式）、DPAPI、Twofish/Serpent、CCM/EAX、外部凭据库与私钥配置；前两者按文件级失败提示在原客户端重新导出未启用整份加密的密码保护 XML。`SecretRef.sessionVersion` 使用 `gcm:<iterations>` 或 `cbc`，Rust 解密返回值经现有保存流程再次加密入库。
