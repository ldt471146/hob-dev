import { addEnglish } from "../../../../shared/i18n.ts";
import { conversationEn } from "./conversation.ts";
import { sessionsEn } from "./sessions.ts";
import { settingsEn } from "./settings.ts";
import { pluginsEn } from "./plugins.ts";
import { cardsEn } from "./cards.ts";
import { hobpackEn } from "./hobpack.ts";
import { communityEn } from "./community.ts";
import { homeGroupsEn } from "./home-groups.ts";
import { rowMenuEn } from "./row-menu.ts";
import { homeFoldEn } from "./home-fold.ts";
import { contextEn } from "./context.ts";
import { homeContextEn } from "./home-context.ts";
import { notificationsEn } from "./notifications.ts";
import { knowledgeEn } from "./knowledge.ts";
import { statsEn } from "./stats.ts";
import { jobChangesEn } from "./job-changes.ts";
import { categoriesEn } from "./categories.ts";
import { assistantOverviewEn } from "./assistant-overview.ts";
import { appearanceEn } from "./appearance.ts";
import { backupsEn } from "./backups.ts";

// 各区域一个文件，分票翻译时互不冲突；导入这个文件就把词条并进 t() 用的总表
addEnglish({ ...settingsEn, ...conversationEn, ...pluginsEn, ...cardsEn, ...hobpackEn, ...communityEn, ...homeGroupsEn, ...rowMenuEn, ...homeFoldEn, ...contextEn, ...homeContextEn, ...notificationsEn, ...knowledgeEn, ...statsEn, ...jobChangesEn, ...categoriesEn, ...sessionsEn, ...assistantOverviewEn, ...appearanceEn, ...backupsEn });
