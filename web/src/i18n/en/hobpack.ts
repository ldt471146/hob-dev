// 分享包（.hobpack）的导出 / 导入界面词条。
export const hobpackEn = {
  // 入口与页面
  "助手与群": "Assistants & groups",
  "导入别人分享的助手或群；自己的一键导出成 .hobpack。": "Import an assistant or group someone shared, or export yours as a .hobpack in one click.",
  "要导出：助手或群的「⋯」菜单里点「导出为 .hobpack」。": "To export: open the ⋯ menu on an assistant or group and choose “Export as .hobpack”.",
  "导入后一律停用：技能进隔离区，助手的能力默认关闭，不会自动运行任何脚本。": "Everything starts disabled: skills go to quarantine, assistants get no abilities, and no script ever runs on its own.",

  // 导出
  "导出为 .hobpack": "Export as .hobpack",
  "导出「{name}」": "Export “{name}”",
  "正在打包并检查里面的内容…": "Packing and checking the contents…",
  "已保存「{name}」": "Saved “{name}”",
  "仍然导出": "Export anyway",
  "导出已过期，请重新导出。": "This export expired; export it again.",
  "下面几条是脱敏扫描的结果。确认没问题再导出 —— 导出后别人能看到包里的全部内容。":
    "These came up in the secret scan. Export only if you are fine with it — whoever gets the file sees everything inside.",
  "这个包生成不出来：先按下面的提示处理，再重新导出。":
    "This package cannot be produced yet: deal with the notes below, then export again.",
  "换一台 Hob，在市场页的「助手与群」里选这个文件就能导入；技能一律停用、助手的能力默认关闭，等你确认再打开。":
    "On another Hob, open “Assistants & groups” in the market and pick this file to import it. Skills start disabled and assistants get no abilities until you turn them on.",
  "作者": "Author",
  "版本": "Version",
  "体积": "Size",
  "哈希": "Hash",
  "只有基本档案": "Just the basic profile",
  "不依赖特定模型": "No particular model",
  "{size} · {n} 个文件": { one: "{size} · {n} file", other: "{size} · {n} files" },
  "{n} 个群": { one: "{n} group", other: "{n} groups" },
  "{n} 个技能": { one: "{n} skill", other: "{n} skills" },
  "{n} 个脚本": { one: "{n} script", other: "{n} scripts" },
  "{n} 条规则": { one: "{n} rule", other: "{n} rules" },
  "{n} 个话题": { one: "{n} topic", other: "{n} topics" },
  "{n} 个空话题": { one: "{n} empty topic", other: "{n} empty topics" },
  "头像": "Avatar",

  // 问题列表
  "{n} 条必须处理": { one: "{n} item must be fixed", other: "{n} items must be fixed" },
  "{n} 条强烈建议处理": { one: "{n} item strongly worth fixing", other: "{n} items strongly worth fixing" },
  "{n} 条建议处理": { one: "{n} item worth checking", other: "{n} items worth checking" },
  "{n} 条说明": { one: "{n} note", other: "{n} notes" },
  "{where} 第 {line} 行": "{where}, line {line}",
  "已移除": "Removed",
  "已跳过": "Skipped",
  "已替换": "Replaced",
  "请确认": "Please check",
  "已阻断": "Blocked",

  // 错误
  "文件太大：一个包最多 10 MB。": "The file is too large: a package can be at most 10 MB.",
  "这个文件 {size}，超过 10 MB 上限。": "This file is {size}, over the 10 MB limit.",
  "这不是一个 .hobpack 文件：它不像 ZIP，或者已经损坏。": "This is not a .hobpack file: it is not a ZIP, or it is damaged.",
  "这个包的格式版本不认识，先升级 Hob 再导入。": "This package uses a newer format; update Hob before importing it.",
  "这个包要求更高版本的 Hob。": "This package needs a newer version of Hob.",
  "预览已经过期（30 分钟或 Hob 重启过），请重新选一次文件。": "The preview expired (30 minutes, or Hob restarted). Pick the file again.",
  "预览已经刷新，请再确认一次。": "The preview was refreshed; please confirm once more.",
  "计划已经刷新，请再确认一次再导入。": "The plan was refreshed; please confirm once more before importing.",
  "计划已经变过了，正在重新预览。": "The plan changed; refreshing the preview.",
  "还有脚本没有逐条确认。": "Some scripts still need a per-file decision.",
  "包的内容和预览时不一致，请重新导入。": "The package no longer matches the preview; import it again.",
  "目标名字或 ID 已经被占用了。": "The target name or ID is already taken.",
  "这次请求被拒绝了，刷新页面再试。": "The request was rejected; reload the page and try again.",

  // 导入：选文件
  "把 .hobpack 文件拖到这里": "Drop a .hobpack file here",
  "或者点下面的按钮选一个文件，最大 10 MB。": "Or pick one with the button below; 10 MB max.",
  "正在检查这个包：结构、哈希、脚本和敏感内容…": "Checking the package: structure, hashes, scripts, and sensitive content…",

  // 导入：预览
  "换一个文件": "Choose another file",
  "{time}导出": "exported {time}",
  "导入后默认停用": "Disabled after import",
  "这个包你在 {time} 导入过；再导入会再建一份（同名助手会自动加编号）。":
    "You imported this package before ({time}); importing again creates another copy (same-name assistants get a number).",
  "技能放进隔离区、不写技能索引，技能列表里看不到，也不会自动运行任何脚本；助手建出来时「执行 / 写文件 / 生成图片」三项能力都是关的，要用再自己打开。":
    "Skills go to quarantine, are not added to the skill index, stay out of the skill list, and never run on their own. Assistants are created with the run, write, and image abilities all off; turn them on yourself when you need them.",
  "将创建": "Will create",
  "导入方式": "Import as",
  "另存为副本": "Save as copy",
  "复用现有助手": "Reuse existing assistant",
  "跳过": "Skip",
  "复用哪个助手": "Which assistant to reuse",
  "选一个助手": "Pick an assistant",
  "将创建为「{name}」": "will be created as “{name}”",
  "与已有助手同名": "same name as an existing assistant",
  "至少要导入一个助手": "Import at least one assistant",

  // 导入：技能与脚本
  "默认都不导入": "none imported by default",
  "与本机通用技能同名": "same name as a general skill here",
  "有脚本选了「不导入」：整份技能会被跳过。": "A script is marked “don’t import”: the whole skill will be skipped.",
  "这个包里没有技能。": "This package has no skills.",
  "这个脚本怎么处理": "What to do with this script",
  "仅存放，保持禁用": "Keep, stay disabled",
  "不导入": "Don’t import",
  "看文件": "Files",
  "收起文件": "Hide files",

  // 导入：话题、规则、提示词
  "话题模板": "Topic templates",
  "默认都不选": "none selected by default",
  "勾选后生成空话题，不带原来的消息。": "Selected templates become empty topics without the original messages.",
  "规则与提示词": "Rules and extra instructions",
  "{n} 条": { one: "{n} item", other: "{n} items" },
  "默认全部接受；不要的点「舍弃」。": "Everything is accepted by default; click “Discard” to drop an item.",
  "{owner} · 补充提示词": "{owner} · extra instructions",
  "接受": "Accept",
  "舍弃": "Discard",

  // 导入：提交与完成
  "还有 {n} 项没有选完": { one: "{n} item still needs a choice", other: "{n} items still need a choice" },
  "「{name}」还没选要复用哪个助手": "“{name}” still needs an assistant to reuse",
  "「{name}」的 {path} 还没选": "“{name}” still needs a decision for {path}",
  "已导入": "Imported",
  "新建助手「{name}」": "Created assistant “{name}”",
  "复用助手「{name}」": "Reused assistant “{name}”",
  "新建群「{name}」": "Created group “{name}”",
  "空话题「{name}」": "Empty topic “{name}”",
  "技能「{name}」放进隔离区：{n} 个文件，停用": "Skill “{name}” is in quarantine: {n} files, disabled",
  "技能「{name}」跳过了": "Skill “{name}” was skipped",
  "技能都在隔离区、处于停用状态，技能列表里看不到；助手的三项能力是关的。确认过内容后再启用。":
    "The skills sit in quarantine, disabled and out of the skill list, and the assistants have all three abilities off. Enable them after you review the contents.",
  "去查看": "Open it",
  "再导入一个": "Import another",

  // 所有者标签
  "助手 {ref}": "Assistant {ref}",
  "话题 {ref}": "Topic {ref}",
};
