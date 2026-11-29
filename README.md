<img width="1866" height="1023" alt="image" src="https://github.com/user-attachments/assets/d6c3ddc2-936e-45bd-a6c7-c4f9dca54185" />

### 串口重连

连接和断开完成前，连接按钮会暂时禁用。串口操作超时后，应用会请求终止串口进程，确认退出后重试会使用新进程。如果 Windows 驱动仍卡在原生请求中，可能需要重新初始化串口设备。刷新端口显示的是系统枚举结果，串口被占用时也可能出现在列表中。

运行 `npm run build` 后，可用 `npx electron scripts/serial-reconnect-test.js` 验证超时恢复和连续重连。设置 `COMET_TEST_PORT`（例如 `COM3`）可用实机执行连续重连测试。
