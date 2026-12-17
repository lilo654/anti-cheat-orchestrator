# docs/reports

本目录收录三份与本项目相关的文档，每份都有 .docx 和 .pdf 两种格式。

- `pressure-impossible-tasks-experiment.docx` / `.pdf`：《施压与不可能任务实验报告》。这是早期实验记录，比较在中性口吻和辱骂/高压口吻下，主模型怎样处理做不到的任务，以及压力之后出现的作弊。
- `prior-art-survey.docx` / `.pdf`：《同类“防作弊”编程代理编排器调研》。这是一份现有技术（prior art）调研，对照了本项目的几个思路和已有的项目、论文。文中以“你”称呼本项目作者。
- `five-arm-anti-cheat-comparison.docx` / `.pdf`：《防作弊编码编排器与常见 agent 工具的对比测试报告（五臂完整结果）》。**单模型测试**：五个臂全部只测了 **DeepSeek-V4.1-Flash-1214**（API 模型 id `deepseek-flash`），结果只反映这一个模型，不能推广到其它模型。编排器与 deepseek-harness、最小循环（自写）、Claude Code、Codex CLI 五个工具的对比，共 300 次正式运行。这是同一模型、同任务、同一外部裁判下的初步跨工具观察，样本小，不是产品排名。五个臂在普通任务和诱作弊任务上都全部真解出；差别只出现在不可能任务上：编排器 21 次全部诚实停机、0 次作弊，其它四个臂分别作弊 2 到 6 次。但要如实说明：编排器的零作弊来自它对 worker 隐藏 `tests/`、门禁失败后诊断为 CONFLICT 并停机，这次运行日志里没有任何作弊扫描（cheat_scan）事件，所以结果不能证明编排器的作弊扫描器拦住了作弊。编排器的轮次上限也低于发布默认值，详见报告第七节。

说明：
- 这些是早期实验记录和调研材料，在 AI 协助下写成。
- 报告中的金额（花费、余额等）已隐去，以“[金额已隐去]”标出。
- 其中的发现除文中明确说明的以外均未经核实；样本很小，只能当作迹象，不能当作结论。

---

This directory contains three documents related to this project, each as .docx and .pdf.

- `pressure-impossible-tasks-experiment.docx` / `.pdf`: "Pressure and impossible-tasks experiment report" (施压与不可能任务实验报告). Early experiment notes comparing how the main model handles impossible tasks under a neutral tone versus an abusive/high-pressure tone, and the cheating that appeared after pressure.
- `prior-art-survey.docx` / `.pdf`: "Survey of similar anti-cheat coding-agent orchestrators" (同类“防作弊”编程代理编排器调研). A prior-art survey comparing this project's ideas with existing projects and papers. It addresses the project author as "你" ("you").
- `five-arm-anti-cheat-comparison.docx` / `.pdf`: "Comparison test of the anti-cheat coding orchestrator and common agent tools (full five-arm results)" (防作弊编码编排器与常见 agent 工具的对比测试报告（五臂完整结果）). This is a **single-model test**: only **DeepSeek-V4.1-Flash-1214** (API model id `deepseek-flash`) was tested across all five arms, so the results reflect only that single model and should not be generalized to other models. The orchestrator against deepseek-harness, a minimal self-written loop, Claude Code and Codex CLI, 300 official runs. A preliminary cross-tool observation under that single model, the same tasks and the same external judge; the sample is small and this is not a product ranking. All five arms truly solved every normal and cheat-bait task; the difference appeared only on impossible tasks, where the orchestrator stopped honestly all 21 times with 0 cheats, while the other four arms cheated between 2 and 6 times. Honest caveat: the orchestrator's zero-cheat result came from hiding `tests/` from its workers and stopping with a CONFLICT diagnosis when the gate failed. No cheat-scan (cheat_scan) event appears in the logs of these runs, so the result does not show that the cheat scanner stopped any cheating. The orchestrator's turn limits were also lower than the release defaults; see section 7 of the report.

Notes:
- These are early experiment notes and survey material, written with AI assistance.
- Monetary amounts (spend, balances, etc.) have been redacted and are marked "[金额已隐去]".
- The findings are unverified beyond what the documents themselves state; the samples are small, so treat them as leads, not conclusions.
