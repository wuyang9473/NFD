# NFD
No Fraud / Node Forward Bot

一个基于[魔改版](https://www.nodeseek.com/post-122678-1) Cloudflare Worker 的 Telegram 消息转发 Bot，集成了反欺诈功能。

## 特点
- 基于 Cloudflare Worker 搭建，成本低，一个 JS 文件即可完成搭建，不需要额外域名，利用 Worker 自带域名即可
- 基于 Worker KV 实现数据储存，稳定，全球 CDN 转发
- 两种转发模式，可用 `/mode` 随时切换：
    - 私聊模式（默认）：用户消息转发给超级管理员私聊，回复转发消息即可回复原发送者
    - 群组话题模式：每个用户在群组里有独立话题，消息按人分话题转发，适合多人客服式接待
- 多管理员：环境变量里配置的为超级管理员，还可用 `/addadmin` 动态添加普通管理员
- 新用户数学题验证：5 秒内答对才可发消息，答错或超时 3 次锁定 1 小时，验证有效期 1 天，防机器人骚扰
- 接入反欺诈系统，聊天对象在骗子库中时自动发出提醒；本地骗子库可用命令增删
- 支持屏蔽用户（被屏蔽后只提示一次，之后静默忽略）、按消息类型过滤（26 种类型，`/filter` 面板开关）
- 相册整组转发：访客或管理员发的相册会合并成一个相册转发，不散成多条，也不会重复转发成多份
- 双向引用回复：访客和管理员引用回复时，对方能看到被引用的原消息
- 访客限流：每人 1 分钟最多 20 条，超出的静默忽略，防刷爆 KV 免费额度
- 内容防护：访客消息含链接/@引流、敏感词（词库在仓库 `data/sensitive words.md`，每小时同步到 KV，可在 `/guard` 面板用添加词/删除词按钮增删）或 2 分钟内重复发送相同内容会被拦截（连发 3 条相同内容直接屏蔽），编辑消息同样检查类型过滤和内容防护；`/guard` 面板可分别开关（话题/私聊管理面板里也有入口按钮），可查看敏感词列表和最近拦截记录（可清空），白名单访客免内容检查（白名单列表带昵称序号，删除支持序号或 UID），内容拦截满 3 次自动屏蔽（拦截提示带剩余次数，计数 7 天无拦截则重置），昵称、用户名或个人简介命中敏感词在验证前直接屏蔽不提示（简介检查结果缓存 1 天），自动屏蔽会通知管理员（昵称可点击跳转主页、用户名、UID、原因，通知带解除屏蔽和删除消息按钮）；话题模式下按创建时间超过 7 天的话题自动删除（面板可关）
- 数据统计：`/stats` 查看今日/昨日及近 7 天访客、消息、拦截（类型/链接/敏感词/重复/昵称/简介分开统计）和管理员回复数，统计数据保留 7 天
- 转发失败会通知发送者重试；Telegram 限流（429）时自动按要求等待重试
- 用户编辑消息时，转发到管理员那边的消息会同步编辑
- 日志不记录消息内容和用户信息；管理接口需要密钥才能访问

## 搭建方法
1. 从 [@BotFather](https://t.me/BotFather) 获取 token，并且可以发送 `/setjoingroups` 来禁止此 Bot 被添加到群组（如果要用群组话题模式就不要禁止）
2. 从 [uuidgenerator](https://www.uuidgenerator.net/) 获取一个随机 uuid 作为 secret
3. 从 [@username_to_id_bot](https://t.me/username_to_id_bot) 获取你的用户 id
4. 登录 [Cloudflare](https://workers.cloudflare.com/)，创建一个 Worker
5. 配置 Worker 的变量：
    - `BOT_TOKEN`（必需）：步骤 1 的 token
    - `BOT_SECRET`（必需）：步骤 2 的 secret，同时用作 Webhook 校验和管理接口鉴权，没设 Worker 会直接报错
    - `ADMIN_UID`（必需）：步骤 3 的用户 id；多个超级管理员用逗号分隔，如 `123456,789012`，私聊模式下消息默认发给第一个
    - `GROUP_CHAT_ID`（可选）：`-100` 开头的群组 id，群组需开启话题功能；只用私聊模式可不填，也可部署后用 `/setgroup` 命令设置（命令设置的值优先于环境变量）
    - `FRAUD_DB_URL`、`START_MSG_URL`、`GUARD_WORDS_URL`（可选）：自定义远程骗子库、启动消息和敏感词库的地址，不填则用本仓库 `main` 分支的数据
6. 创建一个名称为 `nfd` 的 KV 数据库，在设置 -> 绑定 -> 添加绑定 `KV 命名空间`：nfd -> nfd
7. 点击 `编辑代码`，复制 [这个文件](./私聊%2B群组.js) 到编辑器中并部署
8. 打开 `https://xxx.workers.dev/registerWebhook?secret=你的BOT_SECRET` 注册 Webhook（把 `xxx` 换成你的 Worker 域名）
9. 命令菜单会自动同步（管理员给 Bot 发一条消息即可），也可打开 `https://xxx.workers.dev/setCommands?secret=你的BOT_SECRET` 手动设置

> 管理接口（`/registerWebhook`、`/unRegisterWebhook`、`/setCommands`）都需要带 `?secret=<BOT_SECRET>`，不带或带错返回 403。链接里含 secret，不要发给别人；也可以用请求头 `X-Admin-Secret` 代替。

> 群组话题模式的前提：群组开启话题功能，Bot 在群里设为管理员（需要管理话题、删除消息权限）。Bot 是群管理员时 Telegram 会把群里所有消息都发给它，不需要在 [@BotFather](https://t.me/BotFather) 用 `/setprivacy` 关闭隐私模式。

> 命令菜单按权限区分：普通用户只看到 `/start`，管理员在私聊里看到完整命令。新增管理员、命令列表变化后菜单都会自动同步。

## 使用方法
- 用户给 Bot 发消息（先过验证），消息会被转发给管理员；管理员回复转发来的消息，即可回复原发送者
- 群组话题模式下，在对应用户的话题里直接发消息即回复该用户

## 管理员命令
| 命令 | 说明 |
| --- | --- |
| `/start` | 启动机器人 |
| `/stats` | 数据统计 |
| `/help` | 显示帮助信息 |
| `/mode` | 私聊/话题模式切换，可带 `private` 或 `group` |
| `/setgroup` | 设置群组 ID |
| `/filter` | 消息过滤面板 |
| `/guard` | 内容防护面板，面板内添加词/删除词按钮增删敏感词 |
| `/del` | 删除临时数据（话题映射和临时 KV） |
| `/addadmin`、`/deladmin`、`/adminlist` | 添加/移除/查看管理员（增删仅超级管理员） |
| `/search` | 查看用户昵称 |
| `/block`、`/unblock`、`/checkblock`、`/blocklist` | 屏蔽/解除/检查/查看屏蔽列表 |
| `/fraud`、`/unfraud`、`/list` | 添加/移除/查看本地骗子 ID |

## 欺诈数据源
- 文件 [fraud.db](./data/fraud.db) 为远程欺诈数据，格式为每行一个 uid，Worker 每小时拉取一次并缓存到 KV
- 默认拉取的是本仓库 `main` 分支的 [fraud.db](./data/fraud.db)、[startMessage.md](./data/startMessage.md) 和 [sensitive words.md](./data/sensitive%20words.md)（敏感词库，每行一个词，支持 `*`/`?` 通配符），fork 部署可用 `FRAUD_DB_URL`、`START_MSG_URL`、`GUARD_WORDS_URL` 环境变量改成自己的地址
- 远程数据每小时拉取一次并缓存到 KV；拉取失败时用旧缓存，错误页面不会被当成数据缓存。启动消息拉取失败且无缓存时不发送欢迎消息。
- 可以通过 PR 扩展本数据，也可以通过提 Issue 方式补充
- 提供额外欺诈信息时，需要提供一定的消息出处