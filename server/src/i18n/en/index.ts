import { addEnglish } from "../../../../shared/i18n.ts";
import { userFacingEn } from "./user-facing.ts";
import { cleanupEn } from "./cleanup.ts";
import { categoriesEn } from "./categories.ts";
import { jobRevertEn } from "./job-revert.ts";
import { sessionRoutesEn } from "./sessions.ts";
import { modelsEn } from "./models.ts";
import { backupsEn } from "./backups.ts";

addEnglish({ ...userFacingEn, ...cleanupEn, ...jobRevertEn, ...categoriesEn, ...sessionRoutesEn, ...modelsEn, ...backupsEn });
