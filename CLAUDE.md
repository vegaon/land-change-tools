# land-change-tools — 土地變更 + 環保工程專案工具總專案

## 對話開始時請先讀
進度與最近更動都在 Obsidian：`secondbrain/land-change-tools/工作筆記.md`

## 身份背景
- 專案工程師，負責土地變更、環保工程類專案
- 這個工具庫是工程專案的第二大腦與自動化工作室

## 工作模式
- **加新工具**：對 Claude 說「我想做一個 XXX 工具」→ Claude 會建 `tools/<工具名>/` 子資料夾
- **結束工作**：對 Claude 說「**收工**」→ 自動 commit + push + 更新 Obsidian 工作筆記
- **接續工作**：對 Claude 說「**開工**」或「讀工作筆記、告訴我上次做到哪」

## 工作桌 + 三個家
- 📋 GDrive 工作桌：`G:\我的雲端硬碟\土地興辦\land-change-tools\`（自動跨電腦同步）
- 🐙 GitHub repo：`vegaon/land-change-tools`（公開，網頁的家）
- 📘 Obsidian 駕駛艙：`secondbrain/land-change-tools/工作筆記.md`（想法的家）

## 工具清單
（之後加新工具時會自動更新）
- `tools/location-map/`：廠（場）區周圍 2 公里位置圖產生器（v1.5）

## 工作注意事項
- 案件資料一律去識別化（只用案號 + 地段代號，不含地主真名）
- commit 訊息要寫清楚做了什麼 + 為什麼
- 收工前說「收工」讓 Claude 同步三方
- `.claude/` 永遠不要 commit
