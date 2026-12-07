import { addEnglish } from "../../../../shared/i18n.ts";
import { userFacingEn } from "./user-facing.ts";
import { cleanupEn } from "./cleanup.ts";
import { categoriesEn } from "./categories.ts";
import { jobRevertEn } from "./job-revert.ts";

addEnglish({ ...userFacingEn, ...cleanupEn, ...jobRevertEn, ...categoriesEn });
