# agent-autoloop

改动提交前运行：

- `npm run format:check`
- `npm run typecheck`
- `npm run test:quick`（改动 `kernel/`、`protocol/`、`sim/` 时运行 `npm test`）

架构边界、零运行时依赖、插件规范、工作流 SHA 固定与文档链接均由 `tests/purity.test.ts` 与 `tests/guard-repo-rules.test.ts` 自动检查。

## 面向用户的卡片和通知

- 写短、高信号：先给结论，再给必要细节；同一信息只写一次，不堆时分秒、时区和重复解释。
- 不放内部规则名、英文 slug 或技术黑话（如 `来源：confirm-hapi`）；来源优先写事项所属仓库和编号（如 `来源：veniai/autoloop-extensions #67`），没有仓库时保留可读的中文规则名，看不懂的来源标签不展示。
- 重点信息用加粗或颜色突出，不靠缩小字体；非关键状态压成一行短标记。
- 两项选择的按钮放同一行：左侧取消/退回，右侧确认/通过；填写意见用单行：左侧确认按钮，右侧输入框。
