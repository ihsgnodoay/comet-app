<img width="1866" height="1023" alt="image" src="https://github.com/user-attachments/assets/d6c3ddc2-936e-45bd-a6c7-c4f9dca54185" />

### 打包 Windows 版本

在项目根目录使用 Node.js 22.12.0 或更高版本，依次执行 `npm ci` 和 `npm run dist`。打包完成后，`release` 目录会生成 `Comet-Serial-Studio-Portable-*.exe`（免安装版）和 `Comet-Serial-Studio-Setup-*.exe`（安装版）。

### 串口重连

同一时间只有一个会话可以连接串口。多个配置可以保存为同一端口，连接标记只显示在当前持有连接的会话上。双击设备栏中已连接的会话会打开日志，双击未连接的会话会打开配置。要连接另一个会话，请先断开当前连接。「保存到设备栏」仅保存配置。

连接和断开完成前，连接按钮会暂时禁用。串口操作超时后，应用会请求终止串口进程，确认退出后重试会使用新进程。如果 Windows 驱动仍卡在原生请求中，可能需要重新初始化串口设备。刷新端口显示的是系统枚举结果，串口被占用时也可能出现在列表中。

运行 `npm run build` 后，可用 `npx electron scripts/serial-reconnect-test.js` 验证超时恢复和连续重连。设置 `COMET_TEST_PORT`（例如 `COM3`）可用实机执行连续重连测试。
