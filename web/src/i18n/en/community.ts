// 社区市场（发现 / 详情 / 安装 / 投稿 / 我安装的）的界面词条。
export const communityEn = {
  // 入口与页头
  "发现": "Discover",
  "分享": "Share",
  "分享到社区": "Share to community",
  "分享到社区…": "Share to community…",
  "包详情": "Package",
  "导入助手或群": "Import an assistant or group",
  "别人分享的助手和群：先看清单、逐项确认，导入后一律停用。":
    "Assistants and groups others shared: read the list, confirm each item, and everything starts disabled.",
  "返回市场": "Back to market",
  "我安装的": "Installed",

  // 发现页
  "搜索助手、群、作者": "Search assistants, groups, authors",
  "排序": "Sort",
  "最新发布": "Newest",
  "最近更新": "Recently updated",
  "最多安装": "Most installed",
  "刷新社区索引": "Refresh community index",
  "投稿": "Publish",
  "分类": "Category",
  "全部分类": "All categories",
  "这次没拉到社区索引，先显示 {time} 的缓存。": "Couldn't refresh the community index; showing the cache from {time}.",
  "社区还是空的": "The community is empty",
  "有人把助手或群分享出来之后，就会出现在这里。你可以当第一个：选中一个助手，打包、预检、填几项信息就发出去了。":
    "Assistants and groups show up here once someone shares them. You can be the first: pick one, run the checks, fill in a few fields, and it's out.",
  "投稿第一个": "Publish the first one",
  "索引 {name} · {time}同步": "Index {name} · synced {time}",
  "投稿需要一个有仓库写权限的 GitHub 令牌，第一次会引导你填。":
    "Publishing needs a GitHub token with write access to the repo; we'll ask for it the first time.",
  "没有找到「{query}」相关的助手或群。": "No assistants or groups match “{query}”.",
  "这个分类还没有内容。": "Nothing in this category yet.",
  "清除筛选": "Clear filters",
  "有更新": "Update available",
  "到底了，共 {n} 个包。": "That's all — {n} packages.",
  "{n} 分钟前": "{n} min ago",
  "{n} 小时前": "{n} h ago",
  "{n} 天前": "{n} d ago",
  "{n} 周前": "{n} wk ago",
  "{n} 个月前": "{n} mo ago",
  "{n} 年前": "{n} yr ago",

  // 详情页
  "返回社区": "Back to community",
  "读不到这个包": "Couldn't read this package",
  "已下架": "Withdrawn",
  "已撤销": "Revoked",
  "已发布": "Published",
  "需要 Hob {version}": "Needs Hob {version}",
  "重新导入": "Import again",
  "更新到 v{version}": "Update to v{version}",
  "这个包已从来源移除（{status}），本地已安装的副本不受影响。":
    "This package was removed from its source ({status}); copies you already installed are unaffected.",
  "{n} 次安装": "{n} installs",
  "{time}更新": "Updated {time}",
  "共 {n} 个版本": "{n} versions",
  "这个包要求 Hob {min} 或更高版本（当前 {current}），先升级 Hob 再安装。":
    "This package needs Hob {min} or newer (you have {current}); upgrade Hob before installing.",
  "本地装的是 v{old}；更新会作为新的助手/群导入，原来的不会被改动。":
    "You have v{old} installed; updating imports a new assistant/group and leaves the old one alone.",
  "查看我安装的": "See what I installed",
  "简介": "About",
  "{n} 个 · 其中 {k} 个带脚本": "{n} · {k} with scripts",
  "{n} 个文件": "{n} files",
  "脚本": "Script",
  "展开全部（{n}）": "Show all ({n})",
  "需要的模型": "Models",
  "对话": "Chat",
  "工作": "Work",
  "可选": "Optional",
  "不依赖特定模型，用你当前的默认模型。": "No specific model required — it uses your default.",
  "兼容与体积": "Compatibility & size",
  "最低 Hob 版本": "Minimum Hob version",
  "没有要求": "Not specified",
  "包大小": "Package size",
  "格式版本": "Format version",
  "未声明": "Not declared",
  "许可证": "License",
  "更新日志": "Release notes",
  "作者名由分享者填写，Hob 只校验来源；安装前请自行判断。导入后一律停用，确认过内容再启用。":
    "The author name is whatever the sharer typed; Hob only verifies where the file came from. Judge for yourself before installing. Everything starts disabled until you confirm it.",

  // 安装
  "安装没有开始": "Install didn't start",
  "下载这个包时出错了。": "Something went wrong downloading this package.",
  "下载并校验": "Download and verify",
  "按索引里记录的 SHA-256 核对，对不上就不装。": "Checked against the SHA-256 in the index; a mismatch means no install.",
  "检查包结构": "Check package structure",
  "等你逐项确认": "Wait for your confirmation",
  "来自社区 · {kind} · v{version}": "From the community · {kind} · v{version}",
  "你已经装过 v{old}：这次会作为新的助手/群导入，原来的不会被改动。":
    "You already installed v{old}: this imports a new assistant/group and leaves the old one alone.",

  // 我安装的
  "已卸载「{name}」": "Uninstalled “{name}”",
  "还没有从社区装过东西": "Nothing installed from the community yet",
  "在市场里找一个助手或群试试；装完会出现在这里，能看版本、更新和卸载。":
    "Find an assistant or group in the market; once installed it shows up here with its version, updates, and an uninstall button.",
  "去发现": "Browse the market",
  "我安装的 {n}": "Installed ({n})",
  "检查更新中…": "Checking for updates…",
  "v{version} · 来自{source} · {time}导入": "v{version} · from {source} · imported {time}",
  "社区": "the community",
  "本地已经找不到这次导入的助手/群了（可能被归档了）。":
    "The assistant/group from this import is gone (it may have been archived).",
  "查不到最新版本：{error}": "Couldn't check the latest version: {error}",
  "v{version}": "v{version}",
  "卸载": "Uninstall",
  "需要处理的排在前面。点一行看详情，或者用右边的垃圾桶卸载。":
    "Things that need attention come first. Tap a row for details, or use the bin on the right to uninstall.",
  "卸载「{name}」": "Uninstall “{name}”",
  "卸载「{name}」？": "Uninstall “{name}”?",
  "会把「{name}」这个群归档（从列表移出），并清掉本地的安装记录。":
    "This archives the group “{name}” (it leaves the list) and clears the local install record.",
  "会把这次导入的 {n} 个助手归档（从列表移出），并清掉本地的安装记录。":
    "This archives the {n} assistants from this import (they leave the list) and clears the local install record.",
  "已经导入的技能默认保留在技能页，需要的话自己删。":
    "Imported skills stay in the skills page by default; delete them yourself if you want.",
  "同时删除这次导入的 {n} 个技能": "Also delete the {n} skills from this import",

  // 投稿
  "选一个助手或群，打包、预检、填几项信息，就能发到社区市场。":
    "Pick an assistant or group, run the checks, fill in a few fields, and it's on the community market.",
  "还没有可以分享的助手或群。": "There's no assistant or group to share yet.",
  "正在打包并检查里面的内容：脚本、敏感信息、体积…": "Packing and checking the contents: scripts, secrets, size…",
  "这个包生成不出来": "This package can't be produced",
  "这个版本之前就发过了，索引里已经是同一份包。":
    "This version was published before; the index already points at the same package.",
  "已经写进社区索引，别人刷新市场就能看到。": "It's in the community index now; anyone who refreshes the market will see it.",
  "查看这次发布的 Release": "View this release",
  "查看社区索引": "View the community index",
  "再分享一个": "Share another",
  "分享「{name}」": "Share “{name}”",
  "预检：下面几项是打包时顺手查出来的，确认没问题再填信息。":
    "Pre-flight: these came up while packing. Once they look fine, fill in the details.",
  "有 {n} 处必须先处理": "{n} things must be fixed first",
  "有 {n} 处提醒": "{n} things to check",
  "没有发现敏感内容": "No secrets found",
  "没有邮箱、密钥、绝对路径这类会被别人看到的内容。": "No emails, keys, or absolute paths that others would see.",
  "{n} 个脚本会随包分享": "{n} scripts will be shared",
  "没有脚本": "No scripts",
  "别人导入时脚本默认停用，要自己逐条确认才会放进来。":
    "Scripts stay disabled when someone imports this; they only come in after a per-file confirmation.",
  "体积 {size} / 上限 10 MB": "Size {size} / 10 MB limit",
  "包内结构检查通过。": "The package structure checks out.",
  "助手记忆：{n} 条": "Assistant memory: {n} entries",
  "只打包能归属到此助手的会话记忆；无法归属和用户手写的记忆不会导出。": "Only session memories attributable to this assistant are included; unattributed and user-written memories are not exported.",
  "导出时包含记忆": "Include memory in export",
  "知识库：{included} 篇已打包，{skipped} 篇未打包": "Knowledge: {included} packed, {skipped} skipped",
  "只打包文本类资料，按最近更新排序，最多 5 MiB；未打包的资料会列在下方。": "Only text documents are packed, newest first, up to 5 MiB; skipped documents are listed below.",
  "导出时包含知识库": "Include knowledge in export",
  "将分享的记忆：{items}": "Memory to share: {items}",
  "将分享的知识库资料：{items}": "Knowledge documents to share: {items}",
  "已提交": "Submitted",
  "用到这些模型：{list}": "Uses these models: {list}",
  "对方没配同样的模型时，需要自己换一个。": "If the other side doesn't have the same model, they'll need to switch.",
  "先按上面的提示处理掉阻断项，再回来分享。": "Fix the blocking items above, then come back to share.",
  "没有拿到导出快照，重新预检一次再投稿。": "No export snapshot was created; run the checks again before publishing.",
  "这些信息会显示在社区市场的卡片和详情页上，随时可以改版本号重新发。":
    "This shows on the market card and detail page; bump the version to publish changes.",
  "还没有配置 GitHub 令牌": "No GitHub token yet",
  "投稿要把包传到 {repo} 的 Release 并更新索引，需要一个有仓库写权限的令牌。令牌只写不读回，存在本机的 secrets.json 里。":
    "Publishing uploads the package to a release in {repo} and updates the index, so it needs a token with write access. The token is write-only and lives in the local secrets.json.",
  "GitHub 个人访问令牌": "GitHub personal access token",
  "标识": "ID",
  "别人看到的是名称，这个是索引里的 id": "People see the name; this is the id in the index",
  "标签": "Tags",
  "最多 {n} 个": "Up to {n}",
  "去掉「{tag}」": "Remove “{tag}”",
  "输入后回车添加": "Type and press Enter",
  "作者显示名": "Displayed author",
  "来源链接": "Source link",
  "可选，必须是 https": "Optional, must be https",
  "这次改了什么，一句话也行": "What changed — one line is fine",
  "返回预检": "Back to checks",
  "还有 {n} 项要改": "{n} fields still need fixing",
  "提交后会直接写进社区索引（不经过审核队列），刷新市场就能看到。":
    "Submitting writes straight into the community index (no review queue); refresh the market to see it.",
  "投稿仓库：{repo} · 分支 {branch} · 索引更新于 {time}": "Publishing repo: {repo} · branch {branch} · index updated {time}",
  "还没拉过": "never fetched",
  "名称最多 {n} 个字": "Name is limited to {n} characters",
  "简介最多 {n} 个字": "Summary is limited to {n} characters",
  "标识只能用字母、数字、点、横线和下划线，最多 64 个字符":
    "An id may only use letters, digits, dots, dashes, and underscores, up to 64 characters",
  "版本号要像 1.0.0 这样的严格 SemVer": "The version must be strict SemVer such as 1.0.0",
  "来源链接必须是 https 地址": "The source link must be an https address",
  "更新日志最多 {n} 个字": "Release notes are limited to {n} characters",

  // 错误码 → 人话
  "社区里没有这个包，可能已经被作者下架了。": "There's no such package in the community; the author may have withdrawn it.",
  "这个版本已下架，不能再安装。": "This version was withdrawn and can't be installed.",
  "还没有配置 GitHub 令牌，先把令牌填进投稿设置。": "No GitHub token yet — add one in the publish settings first.",
  "GitHub 那边没通过：检查令牌的权限，或者稍后再试。": "GitHub refused: check the token's permissions, or try again later.",
  "投稿信息有问题：{error}": "Something's wrong with the details: {error}",
  "同一个版本号已经发过别的包，把版本号改大一点。": "That version number already holds different content; bump it.",
  "这个标识已经被另一种包占用了，换一个标识。": "That id is taken by the other kind of package; pick another.",
  "导出快照过期了（30 分钟），重新预检一次再投稿。":
    "The export snapshot expired (30 minutes); run the checks again before publishing.",
  "包太大了，社区上限是 10 MB。": "The package is too big; the community limit is 10 MB.",
  "下载的内容和索引里记录的不一致，已丢弃。可以稍后再试。":
    "What was downloaded didn't match the index, so it was discarded. Try again later.",
  "包下载不下来：来源地址失效或者网络不通。": "Couldn't download the package: the source is gone or the network is down.",
  "读不到社区索引：可能没联网，或者索引地址写错了。":
    "Couldn't read the community index: maybe offline, or the index URL is wrong.",
};
