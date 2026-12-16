let loading: Promise<void> | null = null;
let loaded = false;

export function englishCatalogLoaded(): boolean {
  return loaded;
}

/** 英文词条按需加载：中文界面首屏不下载整份英文词典。 */
export function ensureEnglishCatalog(): Promise<void> {
  if (loaded) return Promise.resolve();
  loading ??= import("./index.ts").then(
    () => { loaded = true; },
    (error) => { loading = null; throw error; },
  );
  return loading;
}
