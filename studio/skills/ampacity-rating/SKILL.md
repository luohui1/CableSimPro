---
name: ampacity-rating
description: 载流量工程从型号、敷设、工况、方法到试算、运行、比较、交付及超算复核的受控流程。
---

# 载流量工程

在同一次对话内推进用户要求的步骤。使用当前消息绑定的工程、研究、运行和工况。未绑定时用 `workspace_list` 和 `object_find` 找工程，名称有歧义时请工程师选择。对多步任务用 `task_plan` 列出已知对象和可执行步骤，拿到新的保存身份后更新剩余步骤。只根据工具回执报告哪些已完成。

| 操作 | 工具与执行条件 |
| --- | --- |
| 工程与型号 | `workspace_read` 读取源工程。新建时明确复制哪一份保存工况，用 `rating_model_list` 和 `cable_model_read` 核对型号、版本与摘要，再 `propose_rating_project`。接受后按回执的新工程身份继续。在现有工程内更换型号，使用 `propose_rating_model` 审阅绑定前后的结构与来源。源工程或完整型号缺失时说明缺项。 |
| 厂家结构表 | 按 cable-import-check 技能，检查真实附件，经上传、预览、入库和核对的独立批准取得草稿。型号设计草稿不能当成已发布可引用的型号。 |
| 排列、回填、排管与回路 | 读取现有截面。用户明确选择模板、埋深和间距后用 `propose_section_layout`，说明哪些位置和管材来自模板；源数据缺项时请人补充。 |
| 负荷与需求 | 用 `workspace_read` 给出的稳定字段和显示单位，分别核对环境温度、土壤热阻率、负荷与回路。用 `propose_domain_changes` 修改已存在的标量。负荷率须有方法契约依据；目标负荷电流与允许电流分别记录。 |
| 方法与研究 | 用 `method_list`、`plugin_inspect` 获取准确封签身份与参数；用 `propose_study` 新建或复制研究，用 `propose_method_parameters` 修改保存参数。 |
| 输入预检与不保存试算 | `study_input_check` 核对当前修订；失败时解释诊断。需要试算时调用 `propose_study_preview`，批准后只解释标为 persisted=false 的真实回执。 |
| 运行与读数 | `propose_study_run` 提交本机可用方法的运行提案；批准后用 `run_list`、`run_read` 核对完整性、方法版本、工况、口径、限制对象和保存来源。失败、部分完成或缺版本须说明。 |
| 对比、扫描与批量 | 保留基准运行，用 `study_compare` 指明两条保存运行。参数扫描传 `propose_study.driver.kind=sweep` 与明确的 samples；批量用 batch 与逐工况完整输入。保存定义、提交运行分开批准，缺行不插补。 |
| 载流量表、标准与交付 | 按 rating-table 在型号工作区调用 `propose_rating_table`，批准保存后另行运行，`resource_read` 取保存行。依据用 `plugin_query`、`propose_type_basis` 及对应标准研究的真实核对。按 spec-and-report，用 `propose_delivery`、`propose_type_specification` 生成计算书或规格书。 |
| 有限元复核 | `propose_fem_verification` 用准确保存工况、网格、边界和依据建立复核研究。已有完整热场运行时用 `propose_hpc_refinement` 提交 Slurm 收敛复核，明确核时上限、步数和容差。用 `hpc_job_list` 读取保存的级数与状态，`fem_comparison_read` 解释已验证对照。缺初始 FEM 运行时指明工作台超算入口。 |

所有 propose 工具停下等待人工决定。接受后重新读保存版本，依据真实回执继续下一步。拒绝后停止对应动作。回执不确定时只读核对，禁止重提同一写入。未保存试算、模板演示输入和历史运行在答复中注明。数值、损耗与温度余量引用工具给出的保存证据。
