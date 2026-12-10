import type { TranslationEntry } from "../../../../shared/i18n-en.ts";

/** English for 知识库（按领域分组的库卡片、编辑表单）与助手面板的人格 / 工作笔记 / 可查的知识库。 */
export const knowledgeEn: Record<string, TranslationEntry> = {
  // 知识库页：导航与卡片
  "全部资料": "All files",
  "所有知识库": "All libraries",
  "还没写说明，助手不会知道什么时候该查它": "No description yet — the assistant won't know when to look here",
  "编辑这个库": "Edit this library",
  "「{name}」写的": "Written by {name}",
  "「{name}」写的 · {when} 更新": "Written by {name} · updated {when}",
  "编辑「{name}」": "Edit “{name}”",
  "库里的说明决定助手什么时候会来查。没有说明的库，助手只知道名字。": "A library's description is what tells the assistant when to look here. Without one it only sees the name.",
  "有 {n} 个库还没写说明，助手不会知道什么时候该查它。": "{n} libraries have no description yet — the assistant won't know when to look in them.",
  "还没有知识库。把常用的资料放进来，助手就查得到。": "No libraries yet. Put the material you use often here and the assistant can look it up.",
  "还没有": "None yet",
  "这一组还没有库。": "No libraries in this group yet.",
  "项目": "Project",
  "个人": "Personal",
  "素材": "Material",

  // 范围徽章
  "所有人可查": "Everyone",
  "仅某些群": "Some groups",
  "仅指定助手": "Selected assistants",
  "所有助手都能查": "Every assistant can look it up",
  "仅 {names} 的成员能查": "Members of {names} only",
  "还没选群，暂时没有助手能查到": "No groups selected — no assistant can look it up right now",
  "仅 {names} 能查": "{names} only",
  "还没选助手，暂时没有助手能查到": "No assistants selected — nobody can look it up right now",

  // 新建 / 编辑表单
  "编辑知识库": "Edit library",
  "例如「Hob 项目手册」": "e.g. “Hob project handbook”",
  "说明": "Description",
  "例如：Hob 的架构、部署方式和开发约定；问这个项目怎么跑、怎么改的时候查": "e.g. Hob's architecture, deployment and development conventions; look here when asked how to run or change this project",
  "助手按这句话判断什么时候该查这个库，尽量写「存什么 + 什么时候查」。": "The assistant uses this sentence to decide when to look here — say what is stored and when to check it.",
  "还没写说明。助手只知道库名，不知道该在什么时候查它。": "No description yet. The assistant only sees the name and won't know when to look here.",
  "领域": "Category",
  "范围": "Who can look it up",
  "只有选中那几个群的成员能查。": "Only members of the selected groups can look it up.",
  "只有选中的助手能查，其余助手查不到。": "Only the selected assistants can look it up.",
  "所有助手都能查（助手那边也可以单独排除）。": "Every assistant can look it up (each assistant can still exclude it).",
  "哪些群能查": "Groups that can look it up",
  "还没有群。先建群，再把库限定到群里。": "No groups yet. Create a group first, then limit the library to it.",
  "哪些助手能查": "Assistants that can look it up",
  "还没有助手。": "No assistants yet.",
  "建好后可以在库里上传文件，助手产出的文件和对话里上传的文件也可以加进来。": "After creating it, upload files into the library; files produced by assistants or uploaded in chats can be added too.",
  "请给知识库起个名字。": "Give the library a name.",
  "说明最多 {max} 字。": "The description can be at most {max} characters.",

  // 助手面板：可查的知识库
  "可查的知识库": "Libraries it can look up",
  "还没写说明": "No description yet",
  "默认全部可查。关掉哪个，助手就查不到哪个。": "All libraries are available by default. Turn one off and the assistant can't look it up.",
  "全部（{n} 个）": "All ({n})",
  "可查 {reachable} / {total} 个": "{reachable} of {total}",

  // 助手面板：人格
  "人格": "Persona",
  "你设定的，助手自己改不了。": "Set by you — the assistant can't change it.",
  "你是谁、什么语气、什么情况下先停下来问。会原样接进它的提示词。": "Who it is, what tone to use, when to stop and ask you first. Pasted into its prompt as written.",

  // 助手面板：工作笔记
  "工作笔记": "Working notes",
  "还没有工作笔记。助手做任务时会把摸索出来的做法记在这里，你也可以让它把某次的做法记下来。": "No working notes yet. The assistant writes down what it works out while doing jobs; you can also ask it to record how something was done.",
  "快到上限了，助手下次改动前得先合并精简。": "Close to the limit — the assistant has to merge and trim before its next edit.",
  "超出上限了，助手下次写之前要先合并精简。": "Over the limit — the assistant must merge and trim before its next edit.",
  "历史版本": "History",
  "没写原因": "No reason given",
  "恢复到这个版本": "Restore this version",
  "还没有历史版本。助手每改一次会留一份，可以回来恢复。": "No versions yet. Each change the assistant makes is kept here so you can restore it.",
  "把工作笔记恢复到这一版？现在的内容会作为一条新版本留着，不会丢。": "Restore the working notes to this version? The current content is kept as a new version, so nothing is lost.",
  "已恢复": "Restored",
  "恢复失败：{error}": "Couldn't restore: {error}",
  "你改的": "Changed by you",
  "任务 {id}": "Job {id}",
  "对话「{name}」": "Chat “{name}”",
  "群对话": "Group chat",
  "话题对话": "Topic chat",
  "和它的对话": "Your chat with it",
};
