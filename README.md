<img width="1823" height="1123" alt="image" src="https://github.com/user-attachments/assets/24e497f6-dcdb-404a-9de2-2fd87dfd6530" />

### 打包 Windows 版本

在项目根目录使用 Node.js 22.12.0 或更高版本，依次执行 `npm ci` 和 `npm run dist`。打包完成后，`release` 目录会生成 `Comet-Serial-Studio-Portable-*.exe`（免安装版）和 `Comet-Serial-Studio-Setup-*.exe`（安装版）。

### 串口重连

同一时间只有一个会话可以连接串口。多个配置可以保存为同一端口，连接标记只显示在当前持有连接的会话上。单击设备栏中未连接的配置会在中间打开设置，点击「连接端口」后才尝试连接。单击已连接的会话会显示日志，双击会同时在左侧打开串口配置。要连接另一个会话，请先断开当前连接。「保存到设备栏」仅保存配置。

连接和断开完成前，连接按钮会暂时禁用。串口操作超时后，应用会请求终止串口进程，确认退出后重试会使用新进程。如果 Windows 驱动仍卡在原生请求中，可能需要重新初始化串口设备。刷新端口显示的是系统枚举结果，串口被占用时也可能出现在列表中。

运行 `npm run build` 后，可用 `npx electron scripts/serial-reconnect-test.js` 验证超时恢复和连续重连。设置 `COMET_TEST_PORT`（例如 `COM3`）可用实机执行连续重连测试。
### 串口中文乱码

「接收编码」默认自动识别。带 BOM 的 UTF-8 和 UTF-16 优先按 BOM 解码，无 BOM 时识别有明显字节特征的 UTF-16，其余文本先尝试严格 UTF-8，再尝试 GB18030（兼容 GBK / GB2312）。同一段字节可能同时符合多种编码。已知设备编码时，可以在连接设置中明确选择，也支持 Big5、Shift_JIS 和 Windows-1252。更改后重新连接生效。

整行无法解码时，按手动指定的编码、BOM 指示的编码或默认 UTF-8 恢复可解码字符，其余原始字节显示为 `\xNN`，可用 HEX 视图核对。接收编码只影响文本日志。运行 `npm run build` 和 `node scripts/smoke-test.js` 验证解码、拆包和混合帧。
