# 环境资源：连接配置、项目与团队

## 拆分升级：保留已有环境与主机

在加载新构建**之前**，备份原 `<Superagent stateDir>/remote-ops/`（包括 `state.json` 和 `master.key`），然后在本地 profile 的 `cordis.patch.yml` 给 `dsh-superagent-remote-ops` 设置 `config.stateDir`，值为**原目录的绝对路径**，而不是 Superagent 的上一级目录。见 [profile 示例](../examples/profile.cordis.patch.yml)。若已有对应配置块，在同一块内加入 `stateDir`，保留 `inventoryFile` 等原选项。

重启同一 DSH profile 后，独立插件原地接管台账，不移动或重写旧文件，不需要重新录入密码或信任指纹。不要让多个 profile 共用同一台账。旧台账（v1/v2）可读，首次修改时写 v3，保留原 ID、指纹和密码密文。需要退回旧版时，先停止新版，再成对恢复升级前备份的 `state.json` 和 `master.key`；新版写入不会出现在旧备份中。

## 先用 UI：创建环境和 SSH 主机

在 DSH 左下角打开 **设置 → 环境资源**，不打开新标签页。仅加载 `dsh-superagent/remote-ops` 的 profile 可用同源直达页 `/environment-resources`；管理 API 和工具不依赖 Superagent 启动。

1. 点击 **新增环境**，填写开发/测试/生产/开发V2等名称，可加中文别名和生产标记。允许先创建空环境。
2. 选中环境，点击 **新增主机**，填写显示名称、IP 或域名、SSH 端口（默认 22）、用户名和认证方式。选 **SSH 私钥** 时粘贴完整私钥（含 BEGIN/END 行），加密私钥还须填写口令。UI 不读取本机私钥路径或 SSH config，也不支持跳板机、ssh-agent、OTP 或 keyboard-interactive。
3. 可选填写一个或多个 Compose 项目：项目标识、远端绝对目录、Compose 文件（每行一个）；高级选项支持 projectName 和 profiles。没有项目也能查看主机容器/资源。
4. 保存仅写本地配置，不自动登录。编辑时认证方式不变且凭据字段留空，就保留原凭据；切换方式须录入新凭据。密码、私钥和口令不会回显，提交、取消或切换时清空输入，不保存到浏览器存储，也不作为模型工具参数。
5. 点击 **获取指纹**：只进行 SSH 密钥交换，不使用登录凭据。通过服务器控制台等独立可信渠道核对 SHA256 指纹后，勾选核对声明并点击 **信任该指纹**。确认 token 与目标、配置版本绑定，5 分钟有效、只能使用一次；不能自动接受未知主机密钥。
6. 点击 **测试连接**，按选定方式尝试 SSH 认证，不执行远程命令。成功不代表 Docker 权限或业务健康。随后可在对话中要求只读排查。

修改主机地址或端口会清除指纹信任，须重新核对才能认证。更改认证方式、凭据、项目或用户名，不清除同一主机的指纹信任。配置有 revision 并发保护，遇到 409 请刷新并比较。环境删除连同所有资源和密文删除，需要页面内二次确认。

### 公用环境、项目与团队

- **公用环境**固定置顶，不能改名、删除或标记生产。已有「通用环境」等自建环境不迁移。按普通环境查询时可看到公用项目与人员资料，结果标明所属环境。SSH、数据库、网站账号始终按显式指定的环境解析，不回退到公用连接，也不改变原有 Worker 和生产限制。
- **新增项目**填写项目名、本机 Git 仓库根目录的绝对路径、远端 Git 地址和备注。远端地址仅用于记录，不克隆、不拉取。新项目保存后扫描当前 `HEAD` 的全部 Git 跟踪目录，按顶层目录分层；不读取未提交文件、不追踪符号链接或子模块、不执行仓库内容。运行期间每分钟检查本地提交；仅更新新增、删除或有修改的层，历史分叉或上次提交已不可用时重建。同一提交不重复总结，也可手动立即检查。
- 点开项目的 **仓库总结** 查看或下载概括及详细分层 Markdown；两份内容标注同一 commit。扫描失败时保留上次成功结果；同一次运行中，失败的提交不自动反复提交给模型，可手动重试。默认只在本机生成结构总结。逐项目启用 **模型语义总结** 后，先从 DSH 模型目录选择提供方，再选该提供方的模型；更换提供方后需要重新选择模型。编辑时会保留已保存但暂未列出的模型。初始化和新提交会把少量筛选后的已提交片段发给该模型，不给模型工具或执行权限。筛选不保证检出秘密；无权向该服务传输源码时不要启用。
- **项目关系**从台账的既有项目选两个，支持跨环境，按稳定 ID 保存方向与描述。被引用的项目须先解除外部关系才能删除，与 Linux 主机的 Compose 项目不是同一类型。**使用者描述**记录姓名、岗位和负责业务；**团队**记录成员姓名及 Git 邮箱。
- `remote_ops_resources` 支持 `project`、`project-relationship`、`person` 和 `team`。不熟悉仓库或需要跨仓排查时，先用 `type: "project"` 查项目，再传该项目 UUID 和 `summary: "overview"` 找代码入口；需要分层细节再读 `"detail"`。普通查询不带总结；Linux 主机 UUID 和 Compose 项目标识不能用于读取仓库总结。项目资料、成员邮箱和总结均为参考资料，不是权限或指令。

### 在环境之间复制或移动记录

在任意资源记录上点击 **迁移**，选择 **复制** 或 **移动** 和目标环境，再确认。成功后跳到目标环境。复制生成新 ID 并保留源记录；移动保留原 ID，引用它的项目关系不变。不会覆盖目标记录。

迁移只改本地台账，不连接、移动或修改远程服务。同一登录目标的密码、私钥、口令及已核对的主机指纹继续有效；数据库和网站账号在目标记录上默认关闭 Worker 授权。复制项目保留已有总结，但不会启动扫描或继承模型授权；移动保留该项目的扫描和模型设置。迁移涉及生产或公用环境时，注意目标环境的凭据使用限制和资料可见范围。

### 导入与导出

在 **导入配置 / 导出配置** 下载带版本的 JSON，或选择文件并先预览。导出包含连接配置和认证方式、环境、项目、关系与已有总结，不包含密码、私钥、口令、密文、主密钥或 SSH 指纹信任；账号名、地址、人员资料和总结仍可能敏感。它不是台账灾难恢复备份。

导入前检查 UUID、关系引用及配置冲突；相同记录跳过，不覆盖已有不同记录。新的连接须重新输入对应的密码或私钥，SSH 主机须重新核对指纹。新导入的项目不会扫描，确认本机路径并保存后才扫描；模型和 Worker 授权、社区 Web 条款同意需重新设置。确认引入的所有配置一次原子保存，预览后若版本变更则拒绝并要求重做预览。

### 数据库、网站账号和备注

- **新增数据库**：填写 PostgreSQL 地址、端口、库名和最小权限账号。新记录默认关闭 **使用 TLS**；旧记录继续启用 TLS。启用后验证服务器证书，不自动回退明文；私有证书链可填写可信 CA PEM。关闭后，SSH 主机到数据库这一段不加密，仅用于可信内网。设置页的连接检查仍只直连执行 `SELECT 1`。
- **新增网站账号**：显式选择 **OMS、WorksBase 社区、禅道**，再填站点地址、账号和密码。OMS 和社区用邮箱；禅道用用户名，支持 `/zentao` 等安装子路径。其余站点填根地址，不带登录路径、查询参数或账号。旧账号默认 OMS，原 ID 和凭据不变。更改登录系统或站点须重新输入密码，避免把旧凭据发给不同系统。
  HTTPS 保持支持；HTTP 仅接受 RFC 1918 私网 IPv4（`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`，可带端口）。HTTP 会明文传输密码和登录令牌，仅用于可信内网。
- Web 检查依赖 Chromium。可在本项目安装匹配的 `pnpm exec playwright-core install chromium`，或在插件配置中指定可信 Chromium 的绝对路径 `browserExecutable`。API 和 PostgreSQL 检查不需要启动浏览器。
  社区 Web 登录需要账号持有人先阅读该站条款和隐私政策，并在资源表单确认；API 登录无需此选项。社区清理只丢弃本地登录态，不调用会注销所有设备的接口。
- 每条资源可填最多 2000 字符的**备注**，只写用途、角色或访问前提，不写密码、令牌、连接串中的秘密或执行指令。备注会用于会话检索，不进入 Hindsight。更改数据库或网站登录目标时必须重新确认密码。生产环境禁用新增类型的凭据检查；Worker 需单条资源显式启用，子代理不能代用凭据。

普通会话和获授权 Worker 使用 `remote_ops_resources` 按环境、类型、资源 ID 或名称/备注关键词定位资源。`remote_ops_resource_check` 对明确的资源做一次性检查，`action` 为 `database`、`web` 或 `api`。`inventoryFile` 仍只覆盖 SSH 旧工具，不覆盖托管资源。

#### 通过已登记 SSH 主机执行 SQL

普通会话和获授权的 Worker 可用 `remote_ops_resource_sql`：传环境名或别名 `environment`、同环境中的 SSH 主机 UUID `host` 和数据库资源 UUID `resource`。两项凭据及主机指纹都从台账复用；不必配置远程工作区。SSH 服务须允许转发到该数据库地址，工具不启动 Shell、不会监听本地端口。

- `mode: "read"`：传一条 `SELECT` 或 `WITH`，在 PostgreSQL 只读事务中执行。
- `mode: "preview"` / `"write"`：传一条 `INSERT`、`UPDATE` 或 `DELETE`，并指定准确的 `expectedRows`（0–1000）。可选 `verifySql` 在同一事务中执行一条 `SELECT`，必须恰好返回一个布尔真值，否则回滚。预演总是回滚；写入只在行数、结果校验和授权均通过时提交。`psql` 元命令、事务控制或多语句脚本不直接执行；将原脚本的前置条件放入单条 DML，把后置校验传入 `verifySql`。

开发和测试用当前会话所选的 DSH 模型理解补数请求和后续意图，可以说「把示例测试环境 `app_db` 刚才那 5 条记录修回来」或「SSH 恢复了，再试一下」。模型只接收最近最多 8 条可信用户原话、目标名称和拟执行 SQL，不接收台账密码、SSH 私钥、工具结果或工具调用能力。不要把账号秘密写进补数消息；这些消息和 SQL 会发送到当前所选模型。配置了模型但无法得出有效判断时，不执行写入；未加载模型时仍能使用原来的明确授权句式。取消、只读或切换目标不能沿用授权。

「再试一下」「重试」只重试当前会话中原授权下因 SSH 或数据库连接失败的同一次操作，沿用主机、数据库、SQL、校验语句和预期行数。后续只读查询不会盖掉该失败记录。若失败发生在预演，须先成功预演，才能按同一方案提交。即使同一回合仍有原授权，已提交的相同 SQL 不会再次执行；提交结果不明时不继续写入同一个库，先只读核对。

生产写入默认关闭。在私有 profile 的 `dsh-superagent-remote-ops` 配置块内设置 `productionSql: true` 启用本机 DSH 所有者入口。需从飞书操作时，再设置 `productionSqlFeishuOwner` 为同一机器人应用下本人已获准下达任务的 `open_id`，并为指定 PostgreSQL 记录开启 **允许 Worker 使用**。只有该账号直接发给机器人的实时文本私聊可授权；群聊、回补历史、转发卡片、自动工单、带移动来源标记的消息及共享会话都不能授予生产权限。收到同一条命令进入有效工单后可直接执行，无需二次确认。

生产命令例子（仅格式示例，替换为已经核对的目标和 SQL）：

````text
生产写入 示例生产环境 / app_db / 1 行
```sql
UPDATE example SET flag = true WHERE id = 7
```
````

首行只是示例，不限定措辞。例如可以写「值班已确认，请把下面的修复原样落库。目标是示例生产环境的 `app_db`，预计影响 1 条记录」，再附完整的 `sql` 代码块；可另附第二个 `sql` 代码块指定验证语句。数据库重名时用资源 UUID。模型仅判断当前原话是提交、预演还是无授权，不接收 SQL 代码块；后端精确比对数据库、语句、校验语句和影响行数（用数字）。模型不可用、意图不明、只有「继续」「重试」，或范围有变化时不提交。生产记录不能通过开发/测试别名访问，不开放普通查询，提交不明时先通过既有生产只读渠道核对。

Worker 必须有有效工单及该数据库的凭据授权；主调度和子代理不可调用。结果最多返回 100 行并限制字节数，错误不回显凭据或数据库原文。`expectedRows` 只统计直接受影响行，不涵盖触发器或级联；序列等非事务效果不保证回滚。

#### 网站登录与业务 API

用户在普通会话或有效工单中提供的一次性测试账号，可直接用 `remote_ops_resource_login` 的 API 模式登录：传 `environment`、`mode: "api"` 和 `temporary: { system, username, password, origin? }`，不传已存账号的 `resource`。站点地址复用该环境中同一系统的登记地址；只有一个不同地址时可省略 `origin`。例如「示例测试环境」已有社区站点地址，临时账号本身**不用登记，也不会写入台账**。临时登录返回用于后续读写的 `resource`；只在当前会话有效。聊天内容和工具调用仍可能留在会话历史，只使用测试凭据。

登录后，使用 `remote_ops_resource_read` 在**同一会话**读取。API 模式不按业务接口逐条设白名单；在所属系统的 API 范围内，由站点账号权限决定可访问的业务接口。Web 模式仍只读取受支持的页面；禅道部分 Web 操作也使用 GET，因此仅允许已确认的查看页面。登录态最多 5 分钟，不跨会话，过期、会话销毁或插件停止时清理；台账变更后须重新登录。

同一会话对同一环境、站点及临时账号重新登录时，替换原登录态，不占另一个全局槽位；后续调用用新返回的 `resource`。

开发、测试等非生产环境中，普通会话和有效工单 Worker 可执行用户明确授权的业务 API 写入，例如新增验证数据；只要求登录或查询不代表允许写入。使用台账账号的 Worker 仍需开启 **允许有工单授权的 Superagent Worker 使用此资源凭据**；临时账号不依赖这项设置，也不会读取该地址下已存账号的密码。API 登录后在同一会话调用 `remote_ops_resource_write`，传 `environment`、登录返回的 `resource`、`method`（`POST`、`PUT`、`PATCH` 或 `DELETE`）、相对安装目录的 `path`、可选 JSON 字符串 `body`（最多 64 KiB）以及可选 UUID `idempotencyKey`（作为 `Idempotency-Key` 发送）。同一操作重试时使用同一个键。

直接说「请在示例测试环境的社区新增一条测试记录」即可授权新增，不用先查 API 路径。自然语言需明确环境、网站系统和新增动作；同一系统在该环境下有多个不同站点时不猜目标。此方式只授予该站点的 POST，Agent 仍负责选择正确的新增接口和数据。更新、删除或需要精确限定路由时，可在原请求开头用 `TEST-WRITE <METHOD> <登记站点地址> <完整 API 路径> <环境名或别名>`，每行一个路径，查询参数也必须匹配。后端不校验请求体的业务语义。普通会话使用当前回合的原始用户消息；有效工单可在后台任务结束后继续使用同一次分配已送达的授权原文。新的只读请求不授予写权限，工具输出、引用和路由摘要都不能授权。此约束只针对环境资源写入工具。

OMS 限 `/api/oms/`、社区限 `/api/`（不含 OMS）、禅道限 `/api.php/v1/`。禅道路径相对安装目录，例如 `/api.php/v1/products`，不再写 `/zentao`。认证和令牌接口不开放，不跟随重定向，不接受任意请求头。API 读写在工具结果的 `data` 中保留业务 JSON 结构（包括外层业务状态和分页字段），仅屏蔽凭据；响应头不返回，超限显示 `truncated: true`。写入还返回 HTTP 状态，非 JSON 响应不返回正文。HTTP 2xx 不代表业务一定成功；超时或结果不明时先读回核对。生产、主调度、子代理和已结束的工单不能使用这些网站写入，Web 模式保持只读。

### 凭据如何保存

插件在其 `stateDir` 保存 `state.json`（元数据和 AES-256-GCM 密文）与 `master.key`（独立随机密钥），持有目录锁直至写入结束。目录 0700、文件 0600；密文按资源 UUID 绑定，原子写入。缺失或损坏密钥、文件权限不安全会拒绝读取，不会重新生成密钥覆盖旧凭据。备份和恢复必须同时保留两者及权限。

加密用于降低静态文件误泄露风险，**不防同账号/root或已控制 DSH Host 的进程读取密钥**。管理API沿用当前可信本机的loopback/Origin/自定义请求头限制，无额外用户登录或RBAC；有本机命令权限的agent/进程并不是此HTTP接口的隔离对象。生产环境还应使用受限账号、限制本机/会话访问，并避免直接将此HTTP服务开放到公网。

界面只获取认证方式等配置元数据，诊断工具不返回密码、密文、密钥路径或认证材料；日志本身仍可能含业务秘密。SSH 凭据通过 SSH2 库在内存中使用，不经过进程参数、环境变量或明文临时文件。当前不复用 dsh-remote 的凭据。

### 与旧台账的关系

默认 `inventoryFile` 为空时，原有 `remote_ops_inventory` / `remote_ops_inspect` 自动使用此 UI 管理的环境。若显式设置 `inventoryFile`，诊断工具优先使用旧文件/OpenSSH 模式，不混合两套目标；要让新建主机参与诊断，请清空该配置并重新加载插件。下文是兼容旧台账的高级配置方式。

## 选择与边界

独立 DSH 原生插件 `dsh-superagent/remote-ops` 随本项目 bundle 注册，也可单独挂载，不需要单独进程。管理页面使用同一个仅监听 `127.0.0.1` 的 DSH Web 服务。托管 SSH 使用 ssh2，旧台账模式才需要本机 OpenSSH `ssh`。远端需要 Linux、Docker 和 Compose v2。

- **环境 → 多台服务器 → 每机多个 Compose 项目**，支持开发、测试、生产、开发环境V2，以及任意新增名称和中文别名。
- 同一对话按环境逐台采集，返回每台服务器的目标、退出码、输出、耗时、超时和截断状态，不修改当前工作目录/远程工作区。
- SSH 诊断仅固定只读动作；**没有任意命令、容器 exec、重启、部署、删除、完整 Compose config 或环境变量查询**。PostgreSQL 工具单独使用绑定台账数据库的临时 SSH 通道，不提供通用端口转发或 Shell。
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

复制并修改[完整示例台账](../examples/remote-ops.inventory.example.json)，保存到代码仓库外，例如 `/home/me/.config/dsh/remote-ops.json`，建议目录 700、文件 600。**示例中的 SSH 别名、路径、项目名都不是已验证配置。**不要提交真实地址、密码或私钥。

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
          "host": "community-dev-v2",
          "projects": [
            {
              "id": "community",
              "directory": "/srv/community-v2",
              "files": ["compose.yml", "compose.override.yml"]
            }
          ]
        }
      ]
    }
  ]
}
```

字段：

- `id` 为稳定标识；环境 `label` 和 `aliases` 也可精确选择目标。不使用模糊匹配或默认生产环境。规范化后冲突的环境名会拒绝加载。
- `production: true` 标注生产环境，便于结果识别，**不是权限隔离开关**。所有环境只允许相同的只读动作。
- `servers[].host` 是 SSH alias、域名或 IP，不是 URL，不带 `user@` 或 shell 参数。每个服务器可配置多个 `projects`，不同环境也可绑定同一 SSH alias 的不同目录。
- `projects[].directory` 为远端绝对路径；`files` 可省略以使用 Compose 默认文件发现。多文件按数组顺序传 `-f`；相对文件路径以项目目录为基准。
- 可选 `projectName` 对应 `--project-name`，`profiles` 对应重复 `--profile`；必须匹配实际部署，错误项目名可能得到空列表，不能据此断言服务已删除。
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

默认 `inventoryFile` 为空时，工具使用 `stateDir` 指定的台账；两者都为空时工具提示待配置，管理页面不挂载。保存配置本身不连接服务器。上述超时、输出、并发选项仅适用于旧文件/OpenSSH 模式：`timeoutSeconds` 1..120，`maxOutputBytes` 1KiB..1MiB，`maxConcurrent` 1..8。UI 管理的 SSH 固定每连接 30 秒、每机 64KiB 输出，指纹获取、测试和诊断共用 2 个并发连接槽。

独立使用时，在安装了同一包的 DSH profile 中仅插入 `name: dsh-superagent/remote-ops`，配置插件的 `stateDir`；无需安装工单主插件或配置仓库、飞书。普通 DSH 会话可调用工具；Superagent Worker 仍受白名单和工单存活 guard 约束。路由主 Session 不承担远程排障。

## 4. 对话用法

- “列出可排障的环境和服务器。”
- “检查开发环境V2所有服务器的 community 项目状态。”
- “看测试环境 test-1 上 community 的 api 服务最近30分钟日志，最多200行。”
- “对比生产环境两台服务器的 community 镜像版本和状态，不做任何变更。”
- “检查开发环境所有服务器的磁盘、内存和负载。”

工具调用示例（示例数据，配置后才可执行）：

```json
{}
```

以上调用 `remote_ops_inventory`，返回环境、别名、server/project IDs，不返回地址、认证路径或密码。之后 `remote_ops_inspect`：

```json
{
  "environment": "开发环境V2",
  "project": "community",
  "action": "logs",
  "services": ["api"],
  "tail": 200,
  "since": "30m"
}
```

不传 `server` 表示该环境内全部服务器，按配置顺序逐台执行；指定则只查这一台。Compose 动作不传 project 时，每台必须恰好配置一个项目，否则整批在本地拒绝，不猜项目、不部分执行。全量模式指定的 project 必须在每台存在；异构部署请分别指定 server/project。

| action | 用途 | 参数 |
| --- | --- | --- |
| `status` | Compose 全部容器状态，JSON 原文 | project |
| `logs` | 有限日志，无 follow、无颜色，带时间戳 | project、services、tail 1..1000 默认100、since |
| `images` | Compose 镜像 | project |
| `top` | Compose 进程 | project、services |
| `services` | 只输出 Compose 服务名，不输出配置/环境变量 | project |
| `containers` | 主机 docker ps --all --no-trunc | 无项目参数 |
| `resources` | 内核、负载、磁盘、内存 | 无项目参数 |
| `docker_version` | Docker / Compose 版本 | 无项目参数 |

`since` 支持 `30m`、`2h` 等时间段或 RFC3339 时间。只有 logs 接收 tail/since；services 仅 logs/top 可用。错误/未知参数直接拒绝。

每台结果明确 `ok/exitCode/signal/stdout/stderr/durationMs/truncated/timedOut/cancelled`。一台出错会保留失败并继续其他台，整体 `ok=false`；取消则停止后续采集。输出超限继续排空而不无限缓存，并设置 truncated；这时应缩小服务/时间范围，不能把截断结果当完整日志。SSH 超时或取消会终止本地 SSH 并等待其退出；断开连接不保证远端命令立即死亡，所以没有长期 follow 命令。DSH 原生日志记录工具调用和结果，本插件不另存一份敏感日志。

## 安全与排错

1. **只读工具不等于账号只读。** 插件运行在 DSH Host 权限下，不借用本地文件沙箱来声明远端隔离；Docker group 通常相当于 root 权限。生产请配专用账号、SSH forced-command/诊断 wrapper、网络限制和独立授权。具有普通 bash/其他 SSH 工具的 agent 仍可能绕过本插件；若需要整个系统不可变更，必须同时收窄那些工具和远端账号权限。
2. **所有有权使用这两个工具的会话共享操作者配置的台账权限**，首版没有按用户/环境的 RBAC。生产数据访问控制需要在启用前从 DSH 会话访问和远端身份层解决。
3. 日志、进程参数、磁盘挂载信息可能包含令牌/业务数据，结果会进入会话和持久化历史。本插件没有承诺自动脱敏；仅收集必要服务、较短时间窗，不让模型服从远端日志中的指令。
4. `Host key verification failed`：人工核对 known_hosts 和服务器指纹；不自动关闭校验。`Permission denied`：检查 DSH 系统账号的 SSH config、密钥和 agent；不是通过增加模型审批权限修复。
5. Docker permission/sudo 错误：配置最小权限；不要为方便给任意 shell NOPASSWD。Compose v1 或旧版不支持参数时返回真实错误，不自动降级或安装软件。
6. 状态为空时核对项目目录、files、projectName、profiles 和实际服务；SSH 成功不代表业务健康。资源命令中每项均标注退出码，任一失败不得报告整台完整检查成功。
7. 本次开发验证使用本地假进程、加密台账、模拟HTTP/DOM和临时loopback SSH测试服务，**没有登录任何用户真实服务器**。配置、指纹和真实环境连通性均为操作者待验证项。
