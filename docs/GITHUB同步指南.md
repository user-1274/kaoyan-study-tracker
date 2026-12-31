# GitHub 同步与在线更新指南

## 一、当前状态（截至 2026-12-31 13:40 实测）

1. **GitHub CLI（`gh`）已安装在本机（v2.108.0），但尚未登录你的 GitHub 账号**（`gh auth status` 显示未登录）。
2. **本机网络代理实测结果（很重要）**：
   - `api.github.com`（GitHub REST API）**畅通**（毫秒级返回 200）；
   - `uploads.github.com`（GitHub Release 附件上传接口）**畅通**（返回 302/正常响应）；
   - `github.com` **网页与 git HTTPS 域名超时（`http=000`）**，Release 附件直链（`github.com/.../releases/download/...`）及其跳转的下载 CDN 也**超时（`http=000`）**。

基于以上事实，项目采用了两条专门适配本机网络的实现：
- **源码与 Release 上传**：用专门脚本 `scripts/github-api-sync.js` 走 **`api.github.com`（Git Data API）+ `uploads.github.com`**，**不执行 `git push`**，因此**即使 `github.com` 网页域名被拦截也能把代码和安装包同步到 GitHub**。
- **软件内自动更新**：默认使用 **本地文件夹更新源**（读取本项目 `dist/latest.json`），本机 100% 稳定可用；同时支持 GitHub Releases 源和自定义 HTTP(S) 清单源。如果你在其他网络环境（或以后换代理规则能下载 GitHub 附件），在软件里切到 GitHub 源即可在线下载更新；在本机当前网络下若 GitHub 下载报网络错误，切回本地源即可。

---

## 二、第一次同步到 GitHub（需要你本人授权一次）

由于推送代码涉及你的个人 GitHub 账号权限，必须由你本人完成一次授权（任选一种方式，之后都可以一键自动同步）：

### 方式 A：用 `gh` 浏览器登录（推荐，不用手动管 Token）
1. 在你自己的终端（PowerShell 或 CMD 均可）运行：
   ```
   gh auth login
   ```
   依次选择：`GitHub.com` → `HTTPS` → `Login with a web browser` → 按提示复制一次性验证码并在浏览器中确认授权。
2. 登录成功后，在对话里告诉 Agent「GitHub 已登录，帮我同步」，或自己运行：
   ```
   npm run github:sync
   ```
   脚本会自动通过 `gh auth token` 读取登录凭证。

### 方式 B：用 Personal Access Token 环境变量（无需交互登录）
1. 在 GitHub 网页生成 Token：
   - Classic Token（`https://github.com/settings/tokens`）：勾选 `repo` 权限即可（若以后有 `.github/workflows` 目录还需勾 `workflow`）。
   - 或 Fine-grained Token：授予目标仓库 `Contents: Read and write` 和 `Metadata: Read`（首次建仓则 Classic Token 更简单）。
2. 在终端执行（PowerShell 示例）：
   ```powershell
   $env:GH_TOKEN="你的Token"
   npm run github:sync
   ```
   （Git Bash 用 `GH_TOKEN="你的Token" npm run github:sync`；CMD 用 `set GH_TOKEN=你的Token` 后运行 `npm run github:sync`。）

> **安全保证**：脚本只把 Token 放在内存与请求头里发送给 GitHub，**绝不写入项目文件、绝不打印明文 Token**（日志中出现 Token 会自动替换为 `***TOKEN***`）；JSON 备份也不会导出 Token（`SENSITIVE_SETTINGS_KEYS` 已包含 `github_token`）。

### 可选参数
- 默认仓库名 `kaoyan-study-tracker`、默认**公开（public）**；如需改为私有：`npm run github:sync -- --private`。
- 同步到指定已有仓库：`node scripts/github-api-sync.js --repo 用户名/仓库名`
- 只推源码不发 Release、不上传 exe：`node scripts/github-api-sync.js --skip-release`

脚本会自动完成：
1. 校验 Token 身份；目标仓库不存在时自动创建（默认公开，加 `--private` 则创建私有）。
2. 扫描本地 git 跟踪文件（自动排除 `node_modules`、`dist` 等），只上传内容有变化的文件 blob，生成增量 tree、commit 并更新 `main` 分支 ref（若远程有新提交会自动基于最新父提交重试，**不做强制覆盖**）。
3. 把本地 `package.json` 的 `build.publish` 和 `src/main/build-info.json` 中的 GitHub 仓库地址更新为你的真实仓库，以后打包 `latest.yml` 会自动指向正确仓库。
4. 创建（或更新）GitHub Release `v1.1.0`（或 `package.json` 当前版本），把 `CHANGELOG.md` 最新版本段落写入 Release 说明。
5. 上传 `kaoyan-tracker-setup-1.1.0.exe`（安装包）、`kaoyan-tracker-portable-1.1.0.exe`（便携版）、`latest.yml`、`latest.json` 到 Release 附件（同名旧附件自动替换，可重复执行）。

---

## 三、以后每次发布新版本的完整流程

1. 修改代码、跑测试：`npm test`、`npm run smoke`。
2. 升级版本号：把 `package.json` 中 `"version"` 改为递增版本（如 `"1.2.0"`），并在 `CHANGELOG.md` 顶部添加：
   ```markdown
   ## 1.2.0（2027-xx-xx）
   - 更新内容说明……
   ```
3. 打包并生成清单：`npm run dist`（会自动产出 `dist/latest.json` 和 `dist/latest.yml` 及新版本 exe）。
   - 此时本机已安装的 1.1.0 版本软件（默认本地更新源）打开或点击「🔄 检查更新」**就会立即发现 1.2.0 并支持一键自动安装重启**。
4. 同步到 GitHub：`npm run github:sync`（源码推送到 main 分支，并发布 v1.2.0 Release 与 exe 附件）。

## 四、关于「GitHub 在线自动下载更新」的诚实提醒
- 如果你的电脑网络能正常访问 GitHub 及 Release 下载 CDN：在「设置 → 软件更新」切到「GitHub Releases 仓库」（仓库地址已由同步脚本自动写入默认值）就能在线检查并下载更新。
- 在**当前这台电脑目前的网络代理规则下**，GitHub Release 文件下载 CDN 被拦截，因此**本机日常迭代请使用默认的「本地文件夹更新源」**——它是全自动检测新构建产物的，离线可用、速度更快；如果切到 GitHub 源下载失败，更新页上有醒目的「切回本地目录更新源并检查」一键恢复按钮。

---

## 六、首次同步已完成（2026-12-31 实测）

你的仓库已经建好并完成首次同步：
- **公开仓库**（已按用户要求从私有改为公开）：https://github.com/user-1274/kaoyan-study-tracker
- **最新版本 v1.2.0（到点自动开始计时）**：https://github.com/user-1274/kaoyan-study-tracker/releases/tag/v1.2.0
- **v1.1.0 Release（安装包下载页）**：https://github.com/user-1274/kaoyan-study-tracker/releases/tag/v1.1.0
- 仓库内已包含全部源码与交接文档（87 个文件）；Release 下已上传安装版 exe、便携版 exe 和更新清单 `latest.yml` / `latest.json`。
- 登录凭证未写入任何长期文件（临时令牌文件已在核验后删除）。以后如果你还想用 `gh` 命令行，可自己运行 `gh auth login` 登录。

### 以后改了代码想再同步一次
在项目目录打开 PowerShell（`GH_TOKEN` 用一个有 `repo` 权限的令牌；若 `gh auth login` 登录的账号令牌权限齐全也可省略第一行）：
```powershell
$env:GH_TOKEN="你的 GitHub Token"
npm run github:sync                  # 同步源码 + 打包并发布新版本 Release
npm run github:sync -- --skip-release # 只同步源码，不发 Release
```
同步脚本内置 Python（OpenSSL）网络通道，已规避本机 curl 的 TLS 兼容问题，可重复运行。
