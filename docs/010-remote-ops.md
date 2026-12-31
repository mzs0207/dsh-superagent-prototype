# 环境资源：连接配置、项目与团队

## 拆分升级：保留已有环境与主机

在加载新构建**之前**，备份原 `<Superagent stateDir>/remote-ops/`（包括 `state.json` 和 `master.key`），然后在本地 profile 的 `cordis.patch.yml` 给 `dsh-superagent-remote-ops` 设置 `config.stateDir`，值为**原目录的绝对路径**，而不是 Superagent 的上一级目录。见 [profile 示例](../examples/profile.cordis.patch.yml)。若已有对应配置块，在同一块内加入 `stateDir`，保留 `inventoryFile` 等原选项。

重启同一 DSH profile 后，独立插件原地接管台账，不移动或重写旧文件，不需要重新录入密码或信任指纹。不要让多个 profile 共用同一台账。旧台账（v1/v2）可读，首次修改时写 v3，保留原 ID、指纹和密码密文。需要退回旧版时，先停止新版，再成对恢复升级前备份的 `state.json` 和 `master.key`；新版写入不会出现在旧备份中。

## 先用 UI：创建环境和 SSH 主机

在 DSH 左下角打开 **设置 → 环境资源**，不打开新标签页。仅加载 `dsh-superagent/remote-ops` 的 profile 可用同源直达页 `/environment-resources`；管理 API 和工具不依赖 Superagent 启动。

1. 点击 **新增环境**，填写开发/测试/生产/开发V2等名称，可加中文别名和生产标记。允许先创建空环境。
2. 选中环境，点击 **新增主机**，填写显示名称、IP 或域名、SSH 端口（默认 22）、用户名和认证方式。选 **SSH 私钥** 时粘贴完整私钥（含 BEGIN/END 行），加密私钥还须填写口令。UI 不读取本机私钥路径或 SSH config，也不支持跳板机、ssh-agent、OTP 或 keyboard-interactive。
3. 保存仅写本地配置，不自动登录。编辑时认证方式不变且凭据字段留空，就保留原凭据；切换方式须录入新凭据。密码、私钥和口令不会回显，提交、取消或切换时清空输入，不保存到浏览器存储，也不作为模型工具参数。
4. 点击 **获取指纹**：只进行 SSH 密钥交换，不使用登录凭据。通过服务器控制台等独立可信渠道核对 SHA256 指纹后，勾选核对声明并点击 **信任该指纹**。确认 token 与目标、配置版本绑定，5 分钟有效、只能使用一次；不能自动接受未知主机密钥。
5. 点击 **测试连接**，按选定方式尝试 SSH 认证，不执行远程命令。成功不代表 Docker 权限或业务健康。随后可在对话中要求只读排查，无须填写 Compose 项目。

修改主机地址或端口会清除指纹信任，须重新核对才能认证。更改认证方式、凭据或用户名，不清除同一主机的指纹信任。旧台账和导入文件中的 Compose 项目配置会被忽略，不影响主机 ID、原有凭据或指纹。配置有 revision 并发保护，遇到 409 请刷新并比较。环境删除连同所有资源和密文删除，需要页面内二次确认。

### 公用环境、项目与团队

- **公用环境**固定置顶，不能改名、删除或标记生产。已有「通用环境」等自建环境不迁移。按普通环境查询时可看到公用项目与人员资料，结果标明所属环境。SSH、数据库、网站账号始终按显式指定的环境解析，不回退到公用连接，也不改变原有 Worker 和生产限制。
- **新增项目**填写项目名、本机 Git 仓库根目录的绝对路径、远端 Git 地址和备注。远端地址仅用于记录，不克隆、不拉取。新项目保存后扫描当前 `HEAD` 的全部 Git 跟踪目录，按顶层目录分层；不读取未提交文件、不追踪符号链接或子模块、不执行仓库内容。运行期间每分钟检查本地提交；仅更新新增、删除或有修改的层，历史分叉或上次提交已不可用时重建。同一提交不重复总结，也可手动立即检查。
- 点开项目的 **仓库总结** 查看或下载概括及详细分层 Markdown；两份内容标注同一 commit。扫描失败时保留上次成功结果；同一次运行中，失败的提交不自动反复提交给模型，可手动重试。默认只在本机生成结构总结。逐项目启用 **模型语义总结** 后，先从 DSH 模型目录选择提供方，再选该提供方的模型；更换提供方后需要重新选择模型。编辑时会保留已保存但暂未列出的模型。初始化和新提交会把少量筛选后的已提交片段发给该模型，不给模型工具或执行权限。筛选不保证检出秘密；无权向该服务传输源码时不要启用。
- **项目关系**从台账的既有项目选两个，支持跨环境，按稳定 ID 保存方向与描述。被引用的项目须先解除外部关系才能删除。**使用者描述**记录姓名、岗位和负责业务；**团队**记录成员姓名及 Git 邮箱。
- `remote_ops_resources` 支持 `project`、`project-relationship`、`person` 和 `team`。不熟悉仓库或需要跨仓排查时，先用 `type: "project"` 查项目，再传该项目 UUID 和 `summary: "overview"` 找代码入口；需要分层细节再读 `"detail"`。普通查询不带总结；Linux 主机 UUID 不能用于读取仓库总结。项目资料、成员邮箱和总结均为参考资料，不是权限或指令。

### 在环境之间复制或移动记录

在任意资源记录上点击 **迁移**，选择 **复制** 或 **移动** 和目标环境，再确认。成功后跳到目标环境。复制生成新 ID 并保留源记录；移动保留原 ID，引用它的项目关系不变。不会覆盖目标记录。

迁移只改本地台账，不连接、移动或修改远程服务。同一登录目标的密码、私钥、口令及已核对的主机指纹继续有效；数据库和网站账号在目标记录上默认关闭 Worker 授权。复制项目保留已有总结，但不会启动扫描或继承模型授权；移动保留该项目的扫描和模型设置。迁移涉及生产或公用环境时，注意目标环境的凭据使用限制和资料可见范围。

### 导入与导出

在 **导入配置 / 导出配置** 下载带版本的 JSON，或选择文件并先预览。导出包含连接配置和认证方式、环境、项目、关系与已有总结，不包含密码、私钥、口令、密文、主密钥或 SSH 指纹信任；账号名、地址、人员资料和总结仍可能敏感。它不是台账灾难恢复备份。

导入前检查 UUID、关系引用及配置冲突；相同记录跳过，不覆盖已有不同记录。新的连接须重新输入对应的密码或私钥，SSH 主机须重新核对指纹。新导入的项目不会扫描，确认本机路径并保存后才扫描；模型和 Worker 授权、社区 Web 条款同意需重新设置。确认引入的所有配置一次原子保存，预览后若版本变更则拒绝并要求重做预览。

### 数据库、网站账号和备注

- **新增数据库**：填写 PostgreSQL 地址、端口、数据库列表和最小权限账号。每行一个库名；同一地址、端口及账号共用一份密码。旧单库记录可直接编辑补充库名，无需重录密码；不同端点或账号使用不同记录。新记录默认关闭 **使用 TLS**；旧记录继续启用 TLS。启用后验证服务器证书，不自动回退明文；私有证书链可填写可信 CA PEM。关闭后，SSH 主机到数据库这一段不加密，仅用于可信内网。设置页可选库，连接检查仅直连执行 `SELECT 1`。
- **新增网站账号**：显式选择 **OMS、WorksBase 社区、禅道**，再填站点地址、账号和密码。OMS 和社区用邮箱；禅道用用户名，支持 `/zentao` 等安装子路径。其余站点填根地址，不带登录路径、查询参数或账号。旧账号默认 OMS，原 ID 和凭据不变。更改登录系统或站点须重新输入密码，避免把旧凭据发给不同系统。
  HTTPS 保持支持；HTTP 仅接受 RFC 1918 私网 IPv4（`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`，可带端口）。HTTP 会明文传输密码和登录令牌，仅用于可信内网。
- Web 检查依赖 Chromium。可在本项目安装匹配的 `pnpm exec playwright-core install chromium`，或在插件配置中指定可信 Chromium 的绝对路径 `browserExecutable`。API 和 PostgreSQL 检查不需要启动浏览器。
  社区 Web 登录需要账号持有人先阅读该站条款和隐私政策，并在资源表单确认；API 登录无需此选项。社区清理只丢弃本地登录态，不调用会注销所有设备的接口。
- 每条资源可填最多 2000 字符的**备注**，只写用途、角色或访问前提，不写密码、令牌、连接串中的秘密或执行指令。备注会用于会话检索，不进入 Hindsight。编辑时，密码留空沿用已保存的密码；更改数据库端点、CA、账号或网站登录目标时需重新输入。生产环境也可检查连接；Worker 需有效工单及单条资源授权，数据库记录的授权覆盖该记录所列各库，子代理不能代用凭据。

普通会话和获授权 Worker 使用 `remote_ops_resources` 按环境、类型、资源 ID 或名称、备注、库名关键词定位资源。`remote_ops_resource_check` 对明确的资源做一次性检查，`action` 为 `database`、`web` 或 `api`。多库记录必须另传该记录列出的 `database`；单库记录可省略。`inventoryFile` 仍只覆盖 SSH 旧工具，不覆盖托管资源。

### 绑定生产动态密码

按目标环境当前的**生产标记**判断，不按名称、ID 或单独的会话开关。**生产 SSH 写命令、SQL 预演和提交、网站业务 API 写入**均须由原所有者核对计划并用当前 6 位动态码确认。未绑定时不能执行。准备计划不发送业务请求；只读诊断、SSH 与 SQL 查询、网站登录、API 查询和非生产操作不需要动态码。

1. 在可信本机打开 **设置 → 环境资源 → 绑定生产动态密码**。一份台账共用一个验证器。二维码仅在主动发起时显示，5 分钟内有效；重新生成会使旧二维码失效。二维码含密钥，勿截图、分享或发到会话。
2. 在 Microsoft Authenticator 选择 **添加账户 → 其他账户**，扫码添加 `DSH:Production`。输入当前 6 位数字，点击 **验证并绑定**。绑定成功后不再展示二维码，也不能通过此页面覆盖已有绑定。密钥加密保存在私有台账，不随配置导出；更换设备前请先安全迁移验证器并备份台账。
3. 核对目标和操作。看到「确认提交 P…：请单独回复 6 位动态码」等提示时，**下一条只发六位数字**，保留前导零，不需要复制计划号、加说明或附图。飞书本人私聊原线程中，生产计划有效期内的六位码和完整确认口令会隐藏动态码，Worker 只看到待核验提示，不再唤醒主调度。飞书原消息仍存在，旧记录不会追溯清理。桌面和手机直接发送的动态码仍会进入原会话和模型上下文。**不要发送二维码或绑定密钥**。
4. 动态码每 30 秒更新。桌面和手机按 DSH 收到消息的时间，飞书按原消息的创建时间验码，不按 Worker 转交时间。首次校验必须在该时间起 30 秒内完成。每轮全局仅能成功一次，绑定也会消耗当轮码。预演后须等下一轮再提交。每轮最多尝试 5 次；校验失败时检查设备自动校时，等新码再发。连接失败不退回已使用的动态码或已执行的计划动作。

请在**发起操作的入口**回复：DSH 桌面原会话、已配对的 DSH 手机插件原会话，或已绑定的飞书本人私聊原线程。手机须有发送消息权限，由插件校验配对；DSH 将手机消息归为本机所有者，不区分同一所有者的不同配对设备。不能换入口代确认。飞书须等计划通知发送成功后再回复；提前发送的六位码即使延迟转交也无效。

快捷回复只对应刚展示的唯一动作。如果同一会话有多个待确认操作、提示未展示或中途换了话题，请重新准备计划，或使用完整口令 `执行 S0123456789ab 123456`、`执行 W0123456789ab 123456`、`预演 P0123456789ab 123456`、`提交 P0123456789ab 123456`。替换为真实计划号和当轮数字。完整口令也不能恢复已过期、已替换或已执行的动作。

#### 通过已登记 SSH 主机执行 SQL

普通会话和获授权的 Worker 可用 `remote_ops_resource_sql`：传环境名或别名 `environment`、同环境中的 SSH 主机 UUID `host` 和数据库资源 UUID `resource`。多库记录必须显式传登记的 `database`；单库记录可省略。两项凭据及主机指纹都从台账复用；不必配置远程工作区。SSH 服务须允许转发到该数据库地址，工具不启动 Shell、不会监听本地端口。

- `mode: "read"`：传一条 `SELECT` 或 `WITH`，在 PostgreSQL 只读事务中执行。
- `mode: "preview"` / `"write"`：传一条 `INSERT`、`UPDATE` 或 `DELETE`，并指定准确的 `expectedRows`（0–1000）。可选 `verifySql` 在同一事务中执行一条 `SELECT`，必须恰好返回一个布尔真值，否则回滚。预演总是回滚；写入在行数和结果校验通过后提交，生产还须完成下文的计划确认。`psql` 元命令、事务控制或多语句脚本不直接执行；将原脚本的前置条件放入单条 DML，把后置校验传入 `verifySql`。

开发和测试的 SQL 预演及执行按任务直接调用，无需专门的授权句式、二次确认或额外模型判定。Worker 仍须有开放工单及该数据库的使用许可。事务和行数保护不变。

同一会话中已提交的相同 SQL 不会再次执行；同一库存在结果不明的提交时，先走只读渠道核对，不盲目重试。连接失败重试时，沿用原主机、数据库、SQL、验证语句和预期行数。

中断或超时时，尚未发出 `COMMIT` 就不再提交；已发送但未收到回执时按 `database_commit_unknown` 处理，不能假定已回滚。已经收到提交确认的操作不会因为连接关闭缓慢而要求重新执行。

生产 SQL 查询直接用 `mode: "read"`，仍需信任同环境 SSH 主机并选定已登记的库。生产 SQL **写入和预演**默认关闭；在私有 profile 的 `dsh-superagent-remote-ops` 设置 `productionSql: true` 后，可从 DSH 桌面或手机发起生产写入计划。飞书确认另需配置 `productionSqlFeishuOwner`（同一机器人应用下该用户的 `open_id`）；Worker 必须在明确的有效工单里，并获准使用该数据库。群聊、转发、历史回补、自动工单、旧手机网关及共享会话不能确认生产写入。

1. 本人发出任务请求。Agent 用 `mode: "plan"` 准备生产计划，展示目标环境、库、完整 SQL、可选验证 SQL 和预期行数。SSH 主机的指纹必须已信任，否则不生成计划或发送确认通知。此步只读本机台账，不连接数据库。
2. 核对动作再回复六位码。计划默认 `confirmAction: "preview"`，只预演并回滚。预演成功后会另行提示提交，须再回复下一轮的新码；预演失败不会发起快捷提交。用户明确要求直接提交时，计划可指定 `confirmAction: "write"`，此时提示为「确认提交」，一次确认就会实际写入。飞书消息放不下完整 SQL 时，先从 DSH 工单会话查看。
3. 后端把同一计划的目标、SSH 路由、SQL、验证语句和行数逐项比对。每种动作最多执行一次，`预演` 只回滚，不授权 `提交`。计划有效期 15 分钟；换计划、台账配置变动或 DSH 重启后需重新准备和确认。连接失败后若需重试，也要准备新计划；提交不明时先走既有生产只读渠道核对，不能盲重试。

不能通过开发／测试记录访问同一生产库。只读事务不能代替最小权限：避免给查询账号授予能产生外部副作用的函数权限。

Worker 必须有有效工单及该数据库的凭据授权；主调度和子代理不可调用。结果最多返回 100 行并限制字节数，错误不回显凭据或数据库原文。`expectedRows` 只统计直接受影响行，不涵盖触发器或级联；序列等非事务效果不保证回滚。

#### 网站登录与业务 API

用户在普通会话或有效工单中提供的一次性测试账号，可直接用 `remote_ops_resource_login` 的 API 模式登录：传 `environment`、`mode: "api"` 和 `temporary: { system, username, password, origin? }`，不传已存账号的 `resource`。站点地址复用该环境中同一系统的登记地址；只有一个不同地址时可省略 `origin`。例如「示例测试环境」已有社区站点地址，临时账号本身**不用登记，也不会写入台账**。临时登录返回用于后续读写的 `resource`；只在当前会话有效。聊天内容和工具调用仍可能留在会话历史，只使用测试凭据。

生产和非生产均可用 `remote_ops_resource_login` 登录已登记的网站，再用 `remote_ops_resource_read` 在**同一会话**查询。生产优先选已存账号，避免在对话中输入密码。生产 Worker 使用临时账号时，同一系统和站点地址也须有已授权的资源。API 模式仅发送 GET，在所属系统的 API 范围内由站点账号权限决定可见数据。Web 模式仍只读取受支持的页面；禅道部分 Web 操作也使用 GET，因此仅允许已确认的查看页面。登录态最多 5 分钟，不跨会话，过期、会话销毁或插件停止时清理；台账变更后须重新登录。

同一会话对同一环境、站点及临时账号重新登录时，替换原登录态，不占另一个全局槽位；后续调用用新返回的 `resource`。

仅在用户明确要求业务变更时使用写入工具；登录或查询不代表允许写入。使用台账账号的 Worker 仍需开启 **允许有工单授权的 Superagent Worker 使用此资源凭据**。API 登录后在同一会话调用 `remote_ops_resource_write`，传 `environment`、登录返回的 `resource`、`method`（`POST`、`PUT`、`PATCH` 或 `DELETE`）、相对安装目录的 `path`、可选 JSON 字符串 `body`（最多 64 KiB）以及可选 UUID `idempotencyKey`（作为 `Idempotency-Key` 发送）。同一操作重试时使用同一个键。

- **非生产**：省略 `mode` 和 `planId`，按任务直接执行。临时账号无需已存账号的 Worker 授权。生产站点不能经开发或测试记录写入。
- **生产**：先用 `mode: "plan"` 展示站点、账号资源、方法、完整路径、请求体、幂等键和到期时间。核对后，按「确认执行 W…」提示单独回复六位码。飞书复用 `productionSqlFeishuOwner`，仅限原本人私聊线程；通知省略查询串和请求体，须先在 DSH 工单会话核对。不要把动态码放进工具参数。
- 执行时用 `mode: "execute"` 和已确认的 `planId`，其余请求参数必须与计划完全一致。计划只用一次，随本次 API 登录到期；重新登录、替换计划、台账变更或重启后需重新准备并确认。站点仍会检查业务权限。

OMS 限 `/api/oms/`、社区限 `/api/`（不含 OMS）、禅道限 `/api.php/v1/`。禅道路径相对安装目录，例如 `/api.php/v1/products`，不再写 `/zentao`。认证和令牌接口不开放，不跟随重定向，不接受任意请求头。API 读写在工具结果的 `data` 中保留业务 JSON 结构（包括外层业务状态和分页字段），仅屏蔽凭据；响应头不返回，超限显示 `truncated: true`。写入还返回 HTTP 状态，非 JSON 响应不返回正文。HTTP 2xx 不代表业务一定成功；超时或结果不明时先读回核对。主调度、子代理和已结束的工单不能使用这些网站写入，Web 模式保持只读。

### 凭据如何保存

插件在其 `stateDir` 保存 `state.json`（元数据和 AES-256-GCM 密文）与 `master.key`（独立随机密钥），持有目录锁直至写入结束。目录 0700、文件 0600；密文按资源 UUID 绑定，原子写入。缺失或损坏密钥、文件权限不安全会拒绝读取，不会重新生成密钥覆盖旧凭据。备份和恢复必须同时保留两者及权限。

加密用于降低静态文件误泄露风险，**不防同账号/root或已控制 DSH Host 的进程读取密钥**。管理API沿用当前可信本机的loopback/Origin/自定义请求头限制，无额外用户登录或RBAC；有本机命令权限的agent/进程并不是此HTTP接口的隔离对象。生产环境还应使用受限账号、限制本机/会话访问，并避免直接将此HTTP服务开放到公网。

界面只获取认证方式等配置元数据，诊断工具不返回密码、密文、密钥路径或认证材料；日志本身仍可能含业务秘密。SSH 凭据通过 SSH2 库在内存中使用，不经过进程参数、环境变量或明文临时文件。当前不复用 dsh-remote 的凭据。

### 在指定环境执行 SSH 命令

普通会话和工单仍有效的 Worker 可在一台已信任的主机上按权限执行命令。**命令使用所存 SSH 账号，文件、日志和进程参数可能含秘密，命令和输出会进入会话历史。** 仅查询必要内容，不把密码、令牌或私钥写进命令。先用 `remote_ops_inventory` 确认环境和服务器 UUID。

先核对所有环境的**生产标记**。在私有 profile 的 `dsh-superagent-remote-ops.config` 里按需开启下表选项（[示例](../examples/profile.cordis.patch.yml)）并重新加载插件。三项默认关闭，互不授权。保持 `inventoryFile` 为空。

| 生产标记 | 设置为 `true` 的选项 | 服务器能力 | 工具 |
| --- | --- | --- | --- |
| 未勾选 | `nonProductionSshCommands` | `canExec` | `remote_ops_resource_exec`，非交互命令及脚本 |
| 已勾选 | `productionSshQueries` | `canQuery` | `remote_ops_resource_query`，只读查询，无需确认 |
| 已勾选 | `productionSshWrites` | `canPlanWrite` | `remote_ops_resource_ssh_write`，先制定计划，逐次确认 |

- 公用环境不开放以上能力。与生产主机共用 SSH 地址端口或可信指纹的非生产记录不能执行任意命令。
- 新建环境默认未勾选。环境名称含「生产」并不能代替勾选生产。
- 保存标记或迁移主机后，下一次查询和执行即按最新台账判断，无需重启。仅改名不改变标记。变更不会中断已发出的远程命令。

#### 生产查询

传 `environment`、`host` 和 `command`。例如 `ls -la /app`、`ps aux`、`df -h`、`du -sh /var/log`、`journalctl -u api -n 100`、`docker exec api-1 tail -n 100 /app/api.log | grep -i error`。容器名先用 `remote_ops_inspect` 的 `containers` 确认。

- 文件与文本：`ls`、`stat`、`readlink`、`realpath`、`find` 的常用筛选和打印、`cat`、`head`、`tail`、`grep`、`cut`、`tr`、`wc`、校验和、只读排序、管道内的 `uniq`、`sed -n '1,20p'`。
- 系统：`ps`、`pgrep`、`pidof`、`top -bn1`、`uptime`、`free`、`df`、`du`、`lsblk`、`lscpu`、`uname`、`ss -lntp`、`ip addr`、`systemctl status/show/is-active`、`journalctl` 等。
- Docker：`ps`、`images`、`inspect`、`logs`、`stats`（单次）、`top`、`version`、`info`、`system df`、网络和卷的列表与详情。`docker exec 容器名 查询命令` 只允许直接运行同类查询，不允许额外 Docker 参数、嵌套 Docker 或 `sh -c`。
- 单行，最多 16 段管道。空格、通配符和正则请用引号包成字面参数，如 `find /app -name '*.log'`；不展开变量或通配符。不允许重定向、命令串、替换、脚本或可写参数。不能确认只读时直接拒绝，不自动转为写入。
- 主机需有 `/bin/bash` 和标准 Linux 工具。插件约束命令语法，不是远端沙箱；须信任主机和容器中的工具及运行环境，使用最小权限账号。

#### 生产写入

1. 所有者明确提出变更。使用 `mode: \"plan\"` 和目标 `environment`、`host`、完整 `command`。此时只查台账，不连接 SSH。核对返回的环境、主机名及 UUID、**完整命令**和过期时间，勿只看模型摘要。
2. 在 DSH 桌面、手机插件或飞书原入口按「确认执行 S…」提示单独回复六位码。Worker 复用 `productionSqlFeishuOwner` 绑定账号，只接受有效明确工单、同一飞书私聊线程的实时纯文本。计划过长时先在 DSH 工单会话查看全文。群聊、转发、历史回补、旧手机网关、子代理或模型提供的确认均无效。
3. 使用 `mode: \"execute\"`、原参数和 `planId`。计划只在当前会话保留 15 分钟，更换计划、台账变更或重启后失效。确认在尝试连接前消耗，连接失败也须重新准备。**一次确认授权整条命令，包括其中的多个步骤，不自动回滚**。中断或失败可能已部分执行，应先只读核对，不自动重放。生产 SQL 的 `P…` 计划与 SSH 的 `S…` 不能互用。

#### 非生产命令

用 `remote_ops_resource_exec` 在 `canExec: true` 的主机上执行，例如：

```json
{
  "environment": "开发环境V2",
  "host": "22222222-2222-4222-8222-222222222222",
  "command": "docker exec api-1 sh -c 'pwd && ls /app'"
}
```

`host` 必须是该环境中的服务器 UUID，不对所有主机批量执行。命令可多行，最多 64 KiB；每次独立执行，无交互终端或后续输入，不使用 `-it`。托管 SSH 命令和 SQL 操作各自共用 30 秒期限，包含排队、连接和执行；手动中断后不等待远端确认关闭。标准输出与错误合计最多返回 64 KiB。

除 `exitCode`、`truncated`、`timedOut` 和 `cancelled` 外，SSH 命令的 `commandState` 区分未发送（`not_sent`）、已收到退出状态（`exited`）和结果不明（`unknown`）。中断不保证远端进程停止。生产写命令结果不明，或已收到退出状态但输出被中断时，同一会话拒绝重放同一主机上的相同命令。退出码 0 不代表业务状态已核实，仍须通过只读查询确认。运行日志记录阶段耗时、取消或超时时间和退出状态，不记录命令、SQL、凭据或远程输出。

### 与旧台账的关系

默认 `inventoryFile` 为空时，原有 `remote_ops_inventory` / `remote_ops_inspect` 自动使用此 UI 管理的环境。若显式设置 `inventoryFile`，诊断工具优先使用旧文件/OpenSSH 模式，不混合两套目标；要让新建主机参与诊断，请清空该配置并重新加载插件。下文是兼容旧台账的高级配置方式。

## 选择与边界

独立 DSH 原生插件 `dsh-superagent/remote-ops` 随本项目 bundle 注册，也可单独挂载，不需要单独进程。管理页面使用同一个仅监听 `127.0.0.1` 的 DSH Web 服务。托管 SSH 使用 ssh2，旧台账模式才需要本机 OpenSSH `ssh`。容器诊断需要远端 Docker，不依赖 Compose。

- 一个环境可登记多台 Linux 主机，支持自定义名称和中文别名。
- 同一对话按环境逐台采集，返回每台服务器的目标、退出码、输出、耗时、超时和截断状态，不修改当前工作目录/远程工作区。
- `remote_ops_inspect` 仅允许固定只读动作；`file_sha256` 使用受限 `docker exec` 计算容器文件指纹。其他 SSH 操作见上方查询、写入和非生产命令的独立授权。PostgreSQL 工具使用绑定台账数据库的临时 SSH 通道，不提供通用端口转发或 Shell。
- 当前已安装的第三方 [dsh-remote](https://github.com/flymysql/dsh-remote) 仍负责交互式 SSH、密码登录、终端和远程工作区。本插件不读取其机器注册文件或密码，不依赖内部连接池，也不会自动导入旧 skill 中的真实服务器地址。
- UI 管理的主机使用加密保存的密码或私钥；可选旧台账使用本机 OpenSSH 身份：密钥、ssh-agent、`~/.ssh/config`、ProxyJump、Kerberos 等。仅保存在 dsh-remote 中的凭据不会自动复用；需要 OTP 或交互式终端时继续使用原插件。

为什么不直接复用 `rw_exec`：当前安装版本的执行按会话绑定的远程镜像选择机器，本地总控会话不能显式传 machineId 执行；公共 Host API 也没有 exec。直接切全局“当前机器”会导致多机串线，因此不采用。

## 1. 配置 SSH 身份与指纹

由运行 DSH 的本机系统账号配置 OpenSSH。以下均为**示例数据**，需替换：

```sshconfig
Host community-dev
  HostName dev.example.invalid
  User diagnostics
  IdentityFile ~/.ssh/id_ed25519
  IdentitiesOnly yes

Host community-prod-1
  HostName prod-1.example.invalid
  User diagnostics
  IdentityFile ~/.ssh/id_ed25519
  IdentitiesOnly yes
  ProxyJump bastion

Host bastion
  HostName bastion.example.invalid
  User diagnostics
  IdentityFile ~/.ssh/id_ed25519
```

其余 test/prod-2/dev-v2 别名同理。也可以在台账直接配置 `host`（域名/IP）、`user`、`port`、`identityFile`（本地绝对路径或 `~/`）。未提供的 user/port/密钥参数交给 OpenSSH config；不会强行覆盖成 root 或 22。

首次连接前，操作者通过可信渠道核对目标和跳板机的主机指纹，并建立 known_hosts 信任。本插件强制 `StrictHostKeyChecking=yes`，不会自动接受未知/变化的主机密钥；不要以关闭校验绕过生产环境指纹问题。强制 BatchMode，不能弹出密码或 OTP 输入。ssh-agent 中的密钥须预先解锁。

插件禁用 agent/X11 转发、本地 LocalCommand、SSH 连接复用和端口转发。受信任的本机 SSH config 仍可包含 ProxyJump/ProxyCommand/Match 等配置，应由操作者管理，不从日志或模型输出生成并执行。

## 2. 创建台账

复制并修改[完整示例台账](../examples/remote-ops.inventory.example.json)，保存到代码仓库外，例如 `/home/me/.config/dsh/remote-ops.json`，建议目录 700、文件 600。**示例中的 SSH 别名不是已验证配置。**不要提交真实地址、密码或私钥。

最小台账（示例数据）：

```json
{
  "version": 1,
  "environments": [
    {
      "id": "dev-v2",
      "label": "开发环境V2",
      "aliases": ["开发V2", "dev2"],
      "servers": [
        {
          "id": "app-1",
          "host": "community-dev-v2"
        }
      ]
    }
  ]
}
```

字段：

- `id` 为稳定标识；环境 `label` 和 `aliases` 也可精确选择目标。不使用模糊匹配或默认生产环境。规范化后冲突的环境名会拒绝加载。
- 旧文件台账中的 `production: true` 标注生产环境，便于结果识别，**不是权限隔离开关**。旧文件模式仅支持只读诊断。
- `servers[].host` 是 SSH alias、域名或 IP，不是 URL，不带 `user@` 或 shell 参数。旧台账的 `servers[].projects` 会被忽略。
- 可选服务器字段 `sudo: true` 仅使固定 Docker 命令使用 `sudo -n docker`，不支持交互密码；不授予其他 shell 命令。优先直接配置最小权限诊断账号。
- 台账严格校验未知字段，不能写 `password`、`passphrase` 或自定义命令。台账有大小上限；每次调用重新读取，修改后不必重启。

## 3. 启用插件

本项目构建后包含插件入口及独立页面。升级 bundle 时先验证新构建，按开头说明设置 `stateDir`，并**重启当前 DSH 实例**。仅修改源码或构建不会让正在运行的旧 Host 插件自动生效。

在 DSH 插件管理中配置 `dsh-superagent-remote-ops` 的 `inventoryFile`，或在该 profile 配置中加入（示例数据）：

```yaml
- id: dsh-superagent-remote-ops
  config:
    inventoryFile: /home/me/.config/dsh/remote-ops.json
    timeoutSeconds: 30
    maxOutputBytes: 65536
    maxConcurrent: 2
```

默认 `inventoryFile` 为空时，工具使用 `stateDir` 指定的台账；两者都为空时工具提示待配置，管理页面不挂载。保存配置本身不连接服务器。上述超时、输出、并发选项仅适用于旧文件/OpenSSH 模式：`timeoutSeconds` 1..120，`maxOutputBytes` 1KiB..1MiB，`maxConcurrent` 1..8。UI 管理的 SSH 固定每次调用 30 秒、每机 64KiB 输出，指纹获取、测试和诊断共用 2 个并发连接槽。多机诊断从读取台账开始计时，所有主机共用这 30 秒，排队也计入期限。

独立使用时，在安装了同一包的 DSH profile 中仅插入 `name: dsh-superagent/remote-ops`，配置插件的 `stateDir`；无需安装工单主插件或配置仓库、飞书。普通 DSH 会话可调用工具；Superagent Worker 仍受白名单和工单存活 guard 约束。路由主 Session 不承担远程排障。

## 4. 对话用法

- “列出可排障的环境和服务器。”
- “列出开发环境V2所有服务器的运行中和已停止容器。”
- “看测试环境 test-1 上 community-api-1 容器最近30分钟日志，最多200行。”
- “对比生产环境两台服务器上的容器状态和镜像，不做任何变更。”
- “检查开发环境所有服务器的磁盘、内存和负载。”

工具调用示例（示例数据，配置后才可执行）：

```json
{}
```

以上调用 `remote_ops_inventory`，返回环境、别名和服务器 ID，不返回地址、认证路径或密码。之后 `remote_ops_inspect`：

```json
{
  "environment": "开发环境V2",
  "server": "app-1",
  "action": "logs",
  "container": "community-api-1",
  "tail": 200,
  "since": "30m"
}
```

除 `file_sha256` 外，不传 `server` 表示该环境内全部服务器，按配置顺序逐台执行。先用 `containers` 或 `status` 查到实际容器名或 ID，再对对应服务器执行 `logs`、`top` 或 `file_sha256`，不要猜测容器名。

| action | 用途 | 参数 |
| --- | --- | --- |
| `status` | `docker ps --all`，每容器一行 JSON | — |
| `logs` | `docker logs`，带时间戳，不持续跟随 | `container` 必填，`tail` 1..1000（默认 100），可选 `since` |
| `images` | `docker image ls`，列出主机本地镜像 | — |
| `top` | `docker top`，查看指定容器内进程 | `container` 必填 |
| `file_sha256` | `docker exec` 计算运行中容器里的文件 SHA-256，不返回文件内容 | `server`、`container`、绝对文件 `path` 必填 |
| `containers` | `docker ps --all --no-trunc` | — |
| `resources` | 内核、负载、磁盘、内存 | — |
| `docker_version` | `docker version` | — |

`since` 支持 `30m`、`2h` 等时间段或 RFC3339 时间。旧的 `project` 和 `services` 参数不再接受。

核对容器代码：例如「检查测试环境的 `api-1` 容器里 `/app/service.py` 是否与本地 `services/api/service.py` 一致」。Agent 应使用 `file_sha256` 获取容器文件指纹，再用 `sha256sum -- services/api/service.py` 校验本地文件；若对照部署提交，取对应 Git blob 的字节而不是工作区。文本指纹不一致时，可在本地把 `CRLF` 转为 `LF`，再分别计算纯 `LF` 和纯 `CRLF` 版本的指纹，不修改文件。命中任一变体即可确认差异仅为换行；若均不命中，只能确认字节不同，不能排除远端混用换行格式。相同指纹只证明该文件字节一致，不证明整个版本或已加载进程一致。容器需有 `sh`、`sha256sum` 和 `timeout`；路径不存在、不是普通文件或执行失败时不能判断一致。

每台结果明确 `ok/exitCode/signal/stdout/stderr/durationMs/truncated/timedOut/cancelled`。一台出错会保留失败并继续其他台，整体 `ok=false`；取消则停止后续采集。输出超限继续排空而不无限缓存，并设置 truncated；日志截断时应缩短时间范围，不能把截断结果当完整日志。SSH 超时或取消会终止本地 SSH 并等待其退出；断开连接不保证远端命令立即死亡，所以没有长期 follow 命令。DSH 原生日志记录工具调用和结果，本插件不另存一份敏感日志。

## 安全与排错

1. **只读工具不等于账号只读。** 插件运行在 DSH Host 权限下，不借用本地文件沙箱来声明远端隔离；Docker group 通常相当于 root 权限。生产请配专用账号、SSH forced-command/诊断 wrapper、网络限制和独立授权。具有普通 bash/其他 SSH 工具的 agent 仍可能绕过本插件；若需要整个系统不可变更，必须同时收窄那些工具和远端账号权限。
2. **所有有权使用这两个工具的会话共享操作者配置的台账权限**，首版没有按用户/环境的 RBAC。生产数据访问控制需要在启用前从 DSH 会话访问和远端身份层解决。
3. 日志、进程参数、磁盘挂载信息可能包含令牌/业务数据，结果会进入会话和持久化历史。本插件没有承诺自动脱敏；仅收集必要服务、较短时间窗，不让模型服从远端日志中的指令。
4. `Host key verification failed`：人工核对 known_hosts 和服务器指纹；不自动关闭校验。`Permission denied`：检查 DSH 系统账号的 SSH config、密钥和 agent；不是通过增加模型审批权限修复。
5. Docker permission/sudo 错误：配置最小权限；不要为方便给任意 shell NOPASSWD。Docker 返回错误时不会自动降级或安装软件。
6. 容器名或 ID 不匹配时重新查询目标主机的容器列表。SSH 成功不代表业务健康；资源命令中每项均标注退出码，任一失败不得报告整台完整检查成功。
7. 本次开发验证使用本地假进程、加密台账、模拟HTTP/DOM和临时loopback SSH测试服务，**没有登录任何用户真实服务器**。配置、指纹和真实环境连通性均为操作者待验证项。
