import { addEnglish } from "../../../../shared/i18n.ts";
import { userFacingEn } from "./user-facing.ts";
import { cleanupEn } from "./cleanup.ts";

addEnglish({ ...userFacingEn, ...cleanupEn });
