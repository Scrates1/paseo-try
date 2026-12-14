# Changelog

## Unreleased

## 0.2.0 - 2026-12-14

- 在 Try 主页面和侧栏速查中选择目标设备。临时切换会保留输入，也可以将常用设备设为默认。
- 在目标设备上新建实验、打开工作区或启动 Agent。其他设备的搜索结果单独分组，点击才会打开。
- 切换设备会清除待执行的回车操作。设备离线或设置尚未加载时，Try 不会改到本机创建。
- 远端搜索仅覆盖 Paseo 已登记的项目和工作区。没有匹配时，请点击「新建实验」明确创建。

### 安装与兼容性

- 下载 `paseo-try-0.2.0.zip` 并解压。首次安装时运行 `paseo plugin install <解压后的 paseo-try 目录>`。
- 远端新建需要目标设备运行 Paseo 0.20.2 或更新版本，并安装、启用新版 Try。Paseo 0.15.2 仍支持原有单机流程。

### Multi-device Try

- Choose a target in Try or Quick Search, pin a default, and open results from other devices explicitly.
- Remote results cover registered projects and workspaces. Select **Create** to start a new experiment on the chosen device.
- Remote creation requires Paseo 0.20.2 or later and this plugin enabled on the target. Local workflows still support Paseo 0.15.2.
