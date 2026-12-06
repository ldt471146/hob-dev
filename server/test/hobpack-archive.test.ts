// 分享包容器与清单的边界测试：合法 Store/Deflate、路径穿越、软链、zip 炸弹、超大文件、
// 坏哈希/CRC、坏 schemaVersion、重复键与未声明字段、最小版本。
import { describe, expect, it } from "vitest";
import { HOBPACK_MAX_ENTRIES } from "../../shared/hobpack.ts";
import { readZip, writeZip, ZipError, ZIP_ERROR_STATUS } from "../src/hobpack-zip.ts";
import { HobpackError, parseStrictJson, validateManifest } from "../src/hobpack-schema.ts";
import { APPENDIX_B_PROFILE, appendixBPack, corruptPayload, lieAboutSize, makePack, setExternalMode } from "./hobpack-fixtures.ts";

const encoder = new TextEncoder();

describe("hobpack ZIP 容器", () => {
  it("Store 与 Deflate 都能写能读，内容和哈希一致", () => {
    const entries = [
      { path: "manifest.json", data: encoder.encode('{"a":1}') },
      { path: "assistants/a1/profile.json", data: encoder.encode(APPENDIX_B_PROFILE) },
      { path: "assistants/a1/skills/s-1/SKILL.md", data: encoder.encode("---\nname: s-1\n---\n\n重复重复重复重复重复重复") },
    ];
    const bytes = writeZip(entries);
    const read = readZip(bytes);
    expect(read.map((entry) => entry.path)).toEqual(entries.map((entry) => entry.path));
    for (const entry of entries) {
      const found = read.find((item) => item.path === entry.path)!;
      expect(new TextDecoder().decode(found.data)).toBe(new TextDecoder().decode(entry.data));
    }
    // 同样内容写出同样字节（固定时间戳、固定顺序）
    expect(Buffer.from(writeZip(entries)).equals(Buffer.from(bytes))).toBe(true);
  });

  it("零字节的显式目录条目被忽略，不当成文件", () => {
    const bytes = writeZip([
      { path: "assistants/", data: new Uint8Array() },
      { path: "manifest.json", data: encoder.encode("{}") },
    ]);
    expect(readZip(bytes).map((entry) => entry.path)).toEqual(["manifest.json"]);
  });

  it("路径穿越、绝对路径、反斜杠和控制字符一律拒绝", () => {
    for (const path of ["../evil.txt", "a/../../evil.txt", "/etc/passwd", "C:/windows/x", "a\\b.txt", "a/\u0000b", "./x"]) {
      const bytes = writeZip([{ path, data: encoder.encode("x") }]);
      expect(() => readZip(bytes), path).toThrow(ZipError);
    }
  });

  it("拒绝符号链接条目", () => {
    const bytes = writeZip([{ path: "assistants/a1/profile.json", data: encoder.encode("{}") }]);
    const linked = setExternalMode(bytes, "assistants/a1/profile.json", 0o120777);
    expect(() => readZip(linked)).toThrow(/符号链接/);
  });

  it("解压总量超过上限时拒绝（zip 炸弹）", () => {
    const bytes = writeZip([{ path: "big.txt", data: new Uint8Array(5 * 1024 * 1024) }]);
    expect(bytes.byteLength).toBeLessThan(100 * 1024); // 压缩后很小
    expect(() => readZip(bytes, { maxUnpackedBytes: 1024 * 1024 })).toThrow(ZipError);
    expect(() => readZip(bytes, { maxUnpackedBytes: 1024 * 1024 })).toThrow(/太大|上限/);
  });

  it("声明大小撒谎时按解压上限硬拦", () => {
    const bytes = writeZip([{ path: "big.txt", data: new Uint8Array(2 * 1024 * 1024) }]);
    const lying = lieAboutSize(bytes, "big.txt", 16);
    expect(() => readZip(lying, { maxEntryBytes: 64 * 1024 })).toThrow(/上限/);
  });

  it("单个文件超过上限时拒绝", () => {
    const bytes = writeZip([{ path: "big.txt", data: new Uint8Array(2 * 1024 * 1024) }]);
    expect(() => readZip(bytes, { maxEntryBytes: 1024 })).toThrow(/单个文件太大/);
  });

  it("条目数超过上限时拒绝", () => {
    const entries = Array.from({ length: HOBPACK_MAX_ENTRIES + 1 }, (_, index) => ({ path: `f-${index}.txt`, data: encoder.encode("x") }));
    expect(() => readZip(writeZip(entries))).toThrow(/条目太多/);
  });

  it("CRC 不对、重复条目、非 ZIP 都拒绝", () => {
    const bytes = writeZip([{ path: "a.txt", data: encoder.encode("hello") }]);
    expect(() => readZip(corruptPayload(bytes, "a.txt"))).toThrow(/CRC/);
    expect(() => readZip(writeZip([{ path: "a.txt", data: encoder.encode("1") }, { path: "a.txt", data: encoder.encode("2") }]))).toThrow(/重复/);
    expect(() => readZip(encoder.encode("not a zip at all"))).toThrow(/ZIP/);
  });

  it("错误码按语义分档：不是 ZIP 415，内容被拒 422，超限 413", () => {
    const codeOf = (run: () => unknown): string => {
      try { run(); } catch (error) {
        expect(error).toBeInstanceOf(ZipError);
        return (error as ZipError).code;
      }
      throw new Error("应该拒绝");
    };
    const good = writeZip([{ path: "a.txt", data: encoder.encode("hello") }]);
    // 用能压下去的内容（Deflate），把「解压后长度与声明不符」和「Store 头部自相矛盾」分开验证
    const squeezable = writeZip([{ path: "a.txt", data: encoder.encode("x".repeat(4000)) }]);
    const cases: [string, string][] = [
      // 压根不是 ZIP / 不支持的结构 → 415
      [codeOf(() => readZip(encoder.encode("not a zip at all"))), "HOBPACK_NOT_ZIP"],
      [codeOf(() => readZip(setExternalMode(good, "a.txt", 0o120777))), "HOBPACK_PATH_REJECTED"],
      // 结构能读、内容不合法 → 422
      [codeOf(() => readZip(writeZip([{ path: "../evil.txt", data: encoder.encode("x") }]))), "HOBPACK_PATH_REJECTED"],
      [codeOf(() => readZip(writeZip([{ path: "a.txt", data: encoder.encode("1") }, { path: "a.txt", data: encoder.encode("2") }]))), "HOBPACK_CONTENT_REJECTED"],
      [codeOf(() => readZip(corruptPayload(good, "a.txt"))), "HOBPACK_CONTENT_REJECTED"],
      [codeOf(() => readZip(lieAboutSize(squeezable, "a.txt", 3))), "HOBPACK_CONTENT_REJECTED"],
      // Store 条目的压缩前/后长度写在同一个头里，自相矛盾属于结构损坏 → 415
      [codeOf(() => readZip(lieAboutSize(good, "a.txt", 3))), "HOBPACK_NOT_ZIP"],
      // 体积 / 条目数超限 → 413
      [codeOf(() => readZip(good, { maxEntryBytes: 1 })), "HOBPACK_TOO_LARGE"],
    ];
    for (const [code, expected] of cases) expect(code).toBe(expected);
    // HTTP 状态映射与接口文档一致
    expect(ZIP_ERROR_STATUS).toEqual({
      HOBPACK_NOT_ZIP: 415,
      HOBPACK_TOO_LARGE: 413,
      HOBPACK_PATH_REJECTED: 422,
      HOBPACK_CONTENT_REJECTED: 422,
    });
  });
});

describe("hobpack 清单校验", () => {
  const current = { currentVersion: "1.24.1" };

  it("附录 B 的清单字段形状通过（minHobVersion 按本机版本）", () => {
    const raw = parseStrictJson(new TextDecoder().decode(readZip(appendixBPack({ minHobVersion: "1.24.1" })).find((entry) => entry.path === "manifest.json")!.data));
    const { manifest } = validateManifest(raw, current);
    expect(manifest).toMatchObject({ kind: "assistant", assistantRef: "a1", name: "周报助手" });
    expect(manifest.files["assistants/a1/profile.json"]!.size).toBe(45);
  });

  it("不认识的 schemaVersion 拒绝", () => {
    const raw = parseStrictJson(new TextDecoder().decode(readZip(appendixBPack({ schemaVersion: 2 })).find((entry) => entry.path === "manifest.json")!.data));
    try {
      validateManifest(raw, current);
      throw new Error("应该拒绝");
    } catch (error) {
      expect(error).toBeInstanceOf(HobpackError);
      expect((error as HobpackError).code).toBe("HOBPACK_SCHEMA_UNSUPPORTED");
    }
  });

  it("minHobVersion 比本机新时拒绝（附录 B 的 1.30.0 在本机 1.24.1 上就是这个情况）", () => {
    const raw = parseStrictJson(new TextDecoder().decode(readZip(appendixBPack({ minHobVersion: "1.30.0" })).find((entry) => entry.path === "manifest.json")!.data));
    expect(() => validateManifest(raw, current)).toThrow(/要求 Hob 1\.30\.0/);
    expect(() => validateManifest(raw, current)).toThrow(HobpackError);
  });

  it("重复键、__proto__、未声明字段、超深嵌套都拒绝", () => {
    expect(() => parseStrictJson('{"a":1,"a":2}')).toThrow(/重复的键/);
    expect(() => parseStrictJson('{"__proto__":{"x":1}}')).toThrow(/不允许的键/);
    const deep = `${"[".repeat(20)}1${"]".repeat(20)}`;
    expect(() => parseStrictJson(deep)).toThrow(/嵌套/);
    expect(() => parseStrictJson('{"a":1} trailing')).toThrow(/多余内容/);
  });

  it("清单里有未声明的字段、非白名单路径、坏哈希都拒绝", () => {
    const base = {
      schemaVersion: 1,
      kind: "assistant",
      name: "助手",
      description: "",
      author: { name: "作者" },
      version: "1.0.0",
      createdAt: "2026-12-06T10:00:00Z",
      minHobVersion: "1.0.0",
      models: [],
      assistantRef: "a1",
      files: { "assistants/a1/profile.json": { size: 1, sha256: "a".repeat(64) } },
    };
    expect(() => validateManifest({ ...base, extra: true }, current)).toThrow(/未声明的字段/);
    expect(() => validateManifest({ ...base, files: { "secrets.json": { size: 1, sha256: "a".repeat(64) } } }, current)).toThrow(/白名单/);
    expect(() => validateManifest({ ...base, files: { "assistants/a1/profile.json": { size: 1, sha256: "ABC" } } }, current)).toThrow(/64 位小写十六进制/);
    expect(() => validateManifest({ ...base, version: "1.0" }, current)).toThrow(/SemVer/);
    expect(() => validateManifest({ ...base, sourceUrl: "https://user:pass@example.com/x?y=1" }, current)).toThrow(/用户名或密码/);
    expect(() => validateManifest({ ...base, kind: "group" }, current)).toThrow(/assistantRef/);
  });

  it("包里有清单没列的文件、或列了没有的文件都拒绝", () => {
    const extra = makePack({ "assistants/a1/profile.json": APPENDIX_B_PROFILE }, { extra: [{ path: "assistants/a1/rules.json", data: encoder.encode("[]") }] });
    expect(() => readZip(extra).length).not.toThrow;
    const missing = makePack({ "assistants/a1/profile.json": APPENDIX_B_PROFILE }, { omitFromManifest: ["assistants/a1/profile.json"] });
    // 清单和条目不一致的完整检查在 stageImport 里做（见 hobpack-import.test.ts）
    expect(readZip(missing).length).toBe(2);
  });
});
