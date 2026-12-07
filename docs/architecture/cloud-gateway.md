# 企业云网关与离线桌面端协同架构

本文档记录 CableSimPro 可选云网关（`backend/gateway/`）与桌面端宿主（`backend/main.py`）的职责边界、安全契约与部署运维方式。

## 1. 职责边界与安全底线

1. **离线核心免登录可用**：未登录云账号或云网关不可达时，桌面端的 IEC 60287 载流量、参数扫描、热网络交叉校核、GB 产品标准尺寸核对、型号电气参数与短路容量、三维几何预览、计算书与正式交付（PDF/XLSX）、以及本机规则与离线 OCR 资料提取全部照常运行，不依赖外网连接。
2. **云端密钥与用户凭证隔离**：
   - 超算 SSH 私钥与商业大模型 / OCR API 密钥仅保存在云网关服务器（`.env` 或网关数据目录 `0600` 权限文件），绝不打包进桌面发行包，也不会经任何接口回显明文。
   - 桌面端登录企业账号后，仅在用户数据目录保存网关签发的短期会话令牌（`cloud-session.json`，与工程数据库 `engineering.sqlite` 分离，备份或分享工程库时不会泄露会话令牌），绝不保存用户密码明文。
   - 未登录或网关不可达时，仅云功能（云账号登录、经网关外发的资料 AI/OCR 提取、经网关提交的超算仿真与批量数据集）返回明确的中文错误（HTTP 4xx / 503 + `detail`），不改变桌面端本机鉴权语义（`LocalBoundary`）。
3. **零代码上传（防止远程代码注入）**：
   - 桌面端 `GatewayHpcBackend`（`backend/kernel/gateway_hpc.py`）仅向云网关上传纯 JSON 计算计划（`plan.json`）、批量样本 JSON（`inputs/*.json`）以及经内容寻址摘要校验的初场 JSON 快照包（`preload-<sha256>.tar.gz`），**绝不上传任何 `.py` 或可执行脚本**。
   - 云网关 `stage_trusted_job`（`backend/gateway/server.py`）使用网关自身经 `Plugin.verify()` 强校验的封签插件与源码执行 `freeze_runtime`，核对 `plugin_manifest` / `release_digest` 与 `runtime_sha256` 完全一致后，才按账号核时配额预留并调用 `SlurmBackend` 提交至超算 Slurm 队列。
4. **AI 模型与 Agent 优先级**：
   - Agent 模型连接（`backend/harness/model_settings.py`）：显式在桌面端“设置 · AI 模型”保存的配置优先；未单独保存时自动使用已登录且具备 AI 能力的云网关通道（支持非流式 JSON 与流式 `text/event-stream` 工具调用）；仍未登录时回退至宿主环境变量。
   - 厂家资料提取（`backend/kernel/datasheet_provider.py`）：未显式指定 `CABLESIM_DATASHEET_BASE_URL` 时，已登录云网关账号自动走网关 `/api/gateway/v1/ai/v1/chat/completions` 与 `/api/gateway/v1/ai/v1/ocr`，支持按 `Idempotency-Key` 幂等重放且不重复扣减额度。

## 2. 接口契约

### 2.1 桌面端宿主新增接口（OpenAPI 可见）

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/cloud-account` | 读取当前桌面端云账号会话状态与缓存配额；`refresh=true` 时向云网关同步最新额度（离线时保留本地状态并给出离线提示） |
| `POST /api/cloud-account/login` | 向指定 HTTPS 云网关验证企业账号密码，签发并保存短期会话令牌与可用能力声明 |
| `POST /api/cloud-account/logout` | 通知网关吊销当前令牌并清除本地 `cloud-session.json` |

### 2.2 独立云网关服务接口（`backend.gateway.server:app`）

- 健康与认证：`GET /api/gateway/v1/health`、`POST /api/gateway/v1/auth/login`、`GET /api/gateway/v1/auth/me`、`POST /api/gateway/v1/auth/logout`
- 大模型与 OCR 代理：`POST /api/gateway/v1/ai/v1/chat/completions`（支持 JSON 与 SSE 流式输出）、`POST /api/gateway/v1/ai/v1/ocr`
- 超算作业代理：`POST /api/gateway/v1/hpc/jobs/submit`、`GET /api/gateway/v1/hpc/jobs/{plan_id}/submissions/{submission_token}/poll`、`POST /api/gateway/v1/hpc/jobs/{plan_id}/submissions/{submission_token}/cancel`、`POST /api/gateway/v1/hpc/jobs/{plan_id}/submissions/{submission_token}/collect`（返回带 `X-Artifact-SHA256` 校验头的结果归档）
- 管理后台与管理接口：`GET /admin`（严格随机 Nonce CSP 内嵌管理台）与 `/api/gateway/v1/admin/*`（管理员会话、账号与配额 CRUD、用量审计流水、上游 AI/超算热配置与连通性实测）

## 3. 部署与账号管理

### 3.1 容器部署

1. 在网关服务器上复制 `.env.example` 为 `.env`，设置至少 8 位的强口令 `GATEWAY_ADMIN_PASSWORD` 及上游模型密钥（也可在启动后通过 `/admin` 网页配置上游 AI 与超算网关专用 SSH 私钥）。
2. 构建并启动网关容器（Compose 默认仅绑定宿主机回环地址 `127.0.0.1:8200`，并使用隔离的 Docker 命名卷 `cablesim-gateway-data` 存放网关数据库与专用凭据，不挂载宿主机 `~/.ssh`；请在前置可信反向代理终止 TLS，并按需配置 `GATEWAY_TRUSTED_PROXIES`）：
   ```sh
   docker compose up -d --build
   ```
   容器构建阶段通过 `.dockerignore` 排除 `.env`、`gateway-data/` 与各类密钥文件，并自动执行 `python scripts/plugin_sdk.py verify` 与 `python scripts/seal_plugin_catalog.py`，封签不一致时拒绝镜像构建。容器入口为 Uvicorn 显式指定 `--no-proxy-headers`，所有反向代理头（`X-Forwarded-For`、`X-Forwarded-Proto`）仅在直连对端命中 `GATEWAY_TRUSTED_PROXIES` 时由应用层统一解析。

### 3.2 旧版绑定目录与历史作业升级迁移

若旧版部署曾使用宿主机绑定目录 `./gateway-data`（以及共享的 `jobs/<plan_id>` 暂存布局或不含域名来源标记的 `upstream-ai.json`），升级至命名卷 `cablesim-gateway-data` 时按以下步骤迁移，保证在途 Slurm 作业与账本可继续查询、取消和结算：

1. 停用旧容器并备份原目录：
   ```sh
   docker compose down
   cp -a ./gateway-data ./gateway-data.bak
   ```
2. 创建新版容器并读取实际挂载的卷名。将旧数据库、超算预算账本、上游配置及 `jobs/` 暂存目录拷入该卷，保留文件权限。
   ```sh
   docker compose create --build cablesim-gateway &&
   container=$(docker compose ps --all --quiet cablesim-gateway) &&
   volume=$(docker inspect --format '{{range .Mounts}}{{if and (eq .Type "volume") (eq .Destination "/var/lib/cablesim-gateway")}}{{.Name}}{{end}}{{end}}' "$container") &&
   test -n "$volume" &&
   docker run --rm \
     -v "$(pwd)/gateway-data:/from:ro" \
     -v "$volume:/to" \
     python:3.12-slim cp -a /from/. /to/
   ```
3. 启动新版网关容器：
   ```sh
   docker compose up -d --build
   ```
   启动时网关会自动执行两项升级保护：
   - **历史超算作业迁移与冲突隔离**：能从 `hpc_allocations` 账本确认唯一归属账号的旧作业目录 `jobs/<plan_id>` 会自动迁移至 `jobs/accounts/<username>/<plan_id>`，同时保留其远端旧作业位置（`remote_scope='legacy_root'`）供该唯一所有者继续 `poll`、`cancel` 与 `collect`；若历史共享目录存在跨账号归属冲突，则自动隔离至 `jobs/quarantine-conflicts/<plan_id>` 并转入 `conflict_reconcile` 待人工对账，拒绝任何账号越权读取。
   - **旧版上游密钥重绑定**：缺少 `api_key_origin` 或 `ocr_key_origin` 的旧版保存密钥会分别标记为“待重新绑定”并暂停对应 AI 或 OCR 通道，防止将旧密钥发往变更后的上游域名；管理员在 `/admin` 重新录入密钥或确认当前域名绑定后即可恢复。

### 3.3 命令行账号管理（`scripts/gateway_admin.py`）

除浏览器访问 `https://<网关域名>/admin` 可视化管理外，还可通过命令行批量管理企业账号与配额：

```sh
# 新建企业账号（默认有效 30 天、超算 50 核时、大模型与识别 200 次）
docker compose exec cablesim-gateway python scripts/gateway_admin.py create-user \
  --username engineer01 --password "<strong-password>" --display-name "某电缆厂技术部" \
  --days 30 --hpc-hours 50 --ai-calls 200

# 查看全部账号与剩余额度
docker compose exec cablesim-gateway python scripts/gateway_admin.py list-users

# 调整额度或续期
docker compose exec cablesim-gateway python scripts/gateway_admin.py update-user \
  --username engineer01 --hpc-hours 120 --ai-calls 500 --days 60

# 停用账号（自动吊销该账号全部活跃会话）
docker compose exec cablesim-gateway python scripts/gateway_admin.py disable-user --username engineer01
```
