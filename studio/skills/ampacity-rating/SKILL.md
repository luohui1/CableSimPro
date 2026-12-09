---
name: ampacity-rating
description: 载流量全流程。建立工程、绑定型号、草拟敷设工况、预检试算、扫描选型、保存结果与计算书，按核时预算申请 Slurm 有限元复核。问“能带多大电流”“建直埋校核”“改条件重算”时使用。
---

# 载流量研究

## 读取结论

1. 用 `object_find` 按准确名称查研究，取名片的所属工程；有歧义时列名称请人选，不能猜标识。用 `study_list`、`study_read` 核对保存定义与条件。
2. 用 `project_digest` 或 `run_list` 找保存运行，再用 `run_read` 读取关键量值、显示单位、限制对象、方法版本、来源、适用范围和当前性。默认用工具摘要说明结论；需要核对具体量值时才按分页参数读取该项，不能为了有省略项就把全部明细灌入上下文，未读明细不能称已逐项核对。
3. 让界面展示结果卡和工作台入口。回答先给允许电流及口径，再给限制、数据来源和当前性；负荷电流不能当允许电流，历史结果不能说成当前结果。

## 在同一对话中完成研究

1. 用 `task_plan` 按阶段记录目标和可核验的工具回执。已有工程先读 `workspace_read`，新建工程先用 `project_model_list` 取型号与内容摘要，再用 `propose_project_create`。换绑用 `propose_model_binding`。两者均等 L1 人工决定。切换型号或工程时先读取目标，使用目标自己的会话和修订。新工程的系统演示条件须逐项核对。
2. 用 `draft_read` 读取基准与来源，`draft_update(template)` 写入明确的模板、中心埋深和间距（m）。沿返回的 draft_id 继续设置工况，使用宿主字段路径及显示单位。用 `draft_geometry` 检查断面，明确缺项。草稿和几何检查均为 L0。
3. `method_list`、`plugin_inspect` 核对封签与参数。用 `simulation_prepare` 把领域分析配置绑定草稿，再以 `draft_propose` 将输入与研究一起提交 L1 审阅。也可复制已保存研究或用 `propose_study` 建立研究。修改已有方法参数用 `propose_method_parameters`。等人工决定和实际保存回执。
4. 新研究先执行 `study_preflight` 和 `study_preview`。检查输入、锁、适用性和拒算工况。预览回执的 persisted 为 false。与已有结果比较时，先用 `study_baseline` 绑定保存运行和工况；若基准失效，停止给出变化量。正式运行通过 `propose_study_run` 等待 L1 批准。成功后用 `run_read` 取数值、单位、输入摘要、来源和限制。
5. `study_compare` 比较 2 至 10 条已保存运行。按用户指定取点与目标构造 sweep、selection 或 crosscheck 驱动，交叉校核须明确对照方法和参数。新建用 `propose_study`，修改已有驱动用 `propose_study_driver`。同阶段多项研究配置用 `propose_stage` 合并一次 L1 审阅，按实际获选子项继续。扫描图保留失败点与错误原文，选型保留每条候选的单位、口径与裕量来源。
6. 载流量表按 `rating-table` 准备 `propose_rating_table`，保存、运行后用 `resource_read` 读取表行。标准核对读取型号 requirements/review，按需要调用 `plugin_query` 或人工接受依据提案。遇 GB 50217 基准确认，停在人工确认处。用 `propose_delivery` 单独请求 L2 正式计算书导出，文件编号、单位和版次取自用户。
7. 从真实 IEC 运行及明确 case_id 用 `propose_fem_verification` 提出复核研究，等 L1 保存。先读 `hpc_input_preflight` 和 `hpc_estimate`，展示网格、适用边界与核时。用 `propose_hpc_run` 单独申请 L2 预检和运行。按回执 ID 用 `hpc_job_read` 查状态，取消用 `propose_hpc_cancel` 单独批准。存在已验证的同研究场后，用 `propose_hpc_convergence` 单独审阅源运行、网格、容差、级数和累计核时。用 `hpc_field_read` 展示保存场，用 `fem_comparison_read` 读取已收敛的同工况偏差。签字和型号发布在人工工作台完成。

## 边界

- 模型只能提出业务写入提案；新建、修改、计算和生成文件都不得跳过批准。拒绝后停止相应后续动作，不换工具重试同一写入。
- 会话修订冲突时重新读对象、重新提案；不能把旧批准用于新输入。
- 扫描、选型和原生仿真仅在桥的工具与方法实际支持时执行；没有工具就给出工作台入口和缺能力说明。原生求解只能按宿主指定的超算途径。
- 不自行计算未返回的百分比、温度、损耗或核对结论。方法显示名称和版本，内部标识只用于工具调用。
