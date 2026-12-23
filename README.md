# iPad mini 会议实时提词助手

专为 **iPad mini** 设计的轻量级会议辅助 PWA 应用：

- **本地声纹区分「我」vs「别人」**：纯前端 Web Audio + 26 维 MFCC 声纹特征提取，提前录 10 秒自己的声音，开会时实时比对相似度，自动过滤自己说的话、聚焦别人提到的陌生概念。
- **双引擎语音转写**：支持 **Gemini 2.5 Flash 音频直出**（普通话 / 粤语 / 中英混杂极强）与 **OpenAI Whisper**。
- **一键三段式提词卡**：支持 **Gemini 2.5 Flash / Pro（内置 Google 实时联网搜索）**、**OpenAI GPT-4o / 4o-mini**、**DeepSeek Chat**，几秒内输出「一句话白话解释 + 关键要点 + 两种可直接说出口的回应话术」。
- **隐私安全**：API Key 和个人声纹仅保存在 iPad 浏览器本地 `localStorage`。

## 使用方式

### 方式一：局域网快速试跑（Mac + iPad mini）
1. 双击本目录下的 `启动_iPad会议助手.command`（或在终端运行 `python3 server.py`）。
2. 在同一 Wi-Fi 下的 iPad mini Safari 打开终端显示的 `https://<Mac局域网IP>:8443`。
3. 首次打开自签名证书页面时，点击「显示详细信息 → 访问此网站」即可获得麦克风权限。

### 方式二：出门只带 iPad mini（完全独立运行）
本目录内的 `index.html`、`app.js`、`voiceprint.js`、`styles.css`、`manifest.json`、`icon.svg` 为纯静态前端文件，无需后端：
1. 将上述静态文件部署到任意免费 HTTPS 托管平台（如 Cloudflare Pages、Vercel 或 GitHub Pages）。
2. 用 iPad mini Safari 打开部署好的 HTTPS 网址，点右上角「共享 → 添加到主屏幕」，即可像原生 App 一样全屏运行。

## 开会操作三步
1. 点 **⚙️ 设置** 填入你的 Gemini / OpenAI / DeepSeek API Key（推荐先只填一个 Gemini Key，就能同时搞定转写和联网提词）。
2. 点 **🎙️ 录声纹** 按提示朗读 10 秒，让助手记住你的声音。
3. 点 **▶ 开始监听**；别人提到不懂的词或话题时，点右下角 **「⚡ 帮我查 / 怎么回」**（或按蓝牙键盘空格键），几秒内即可在屏幕看到提词卡。
