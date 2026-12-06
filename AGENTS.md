# AGENTS.md — TapLedger

本文件记录 TapLedger 的硬规则，发版前必读。

## 发完 GitHub 必须同步 SCTale 工坊站点

GitHub Release 建好不等于发布结束，**必须**把新版本同步到 SCTale 工坊（`https://pocket-workshop-oepevwxacy6.qoder.zone`）：

1. 使用 `sctale-workshop-publish` 技能，只更新 `D:\V-Coding\sctale-workshop\site-data.js` 中 `id: "tapledger"` 条目的 `release` 段：
   `version` / `date` / `size` / `download` / `page` / `notes`，数据一律取自
   `gh release view -R sctale/TapLedger --json tagName,publishedAt,assets,body`，不要手算或编造。
2. 重建 dist：`bash "<skill-dir>/scripts/sync-dist.sh" "D:/V-Coding/sctale-workshop"`。
3. 自检：`node "<skill-dir>/scripts/verify-site.mjs"` 必须 `[RESULT] OK`（含每个国内加速节点 × 每个安装包实测），不过先修再发。
4. 发布（Qoder Sites MCP，复用已有站点，projectId `01a1f418-a767-7dc7-b8ee-4e05687c4e97`）：
   `prepare_site`（`webDirectory: "dist"`，每次新 `actionId`）→ `publish_site` → `get_publish_status`
   直到 `published: true` 且 `readiness: "publication_completed"` → `show_publish_confirmation`。
5. 验收：站点首页返回 200，线上 `site-data.js` 包含新版本号与新的 Releases 下载直链。

约束：APK 只作为 GitHub Release 资产，不上传 Sites；下载链接一律指 GitHub Releases 直链；
站点访问策略是 public，不要改；只动 `tapledger` 条目，不改其它作品。

## 发版入口

app 发版走 `scripts/release-app.ps1 -Version X.Y.Z`（先补 CHANGELOG 顶部 `## [X.Y.Z]` 条目），
以上站点同步是发版流程的收尾步骤，不是可选项。
