# 第三方组件与资产

运行依赖和开发工具的精确版本及完整性校验见 `package-lock.json`。安装包内的许可证以各依赖原始分发内容为准。

| 组件 | 用途 | 许可证 |
| --- | --- | --- |
| Three.js | 三维呈现、GLTF 加载、相机控制 | MIT |
| Express | HTTP 服务 | MIT |
| Vite | 前端构建 | MIT |
| Lucide | UI 图标 | ISC |
| eventsource-parser | SSE 解析 | MIT |
| Playwright | 浏览器验证 | Apache-2.0 |

`assets/park-bench.sculta` 是项目自制参数模型，`park-bench.glb` 和 PNG 为该模型的导出结果，按本项目 MIT 许可提供。

[Sculta](https://github.com/wrong-nebula/sculta)（此前名为 forma）仅作为资产制作工具使用，其 GPL-3.0-or-later 代码没有嵌入本仓库或运行时依赖。模型源保留，便于使用原工具复现导出。
