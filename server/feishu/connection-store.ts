import { accessDataSchema } from "./access-record.ts";
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "../atomic.ts";
import { decryptBrowserState, encryptBrowserState } from "../browser-sites.ts";
import { feishuConfigSchema } from "./config.ts";

export const connectionInputSchema = feishuConfigSchema.omit({ appSecretEnv: true, tokenEnv: true, url: true, publicUrl: true })
  .extend({ displayName: z.string().trim().min(1).max(80).optional(), appSecret: z.string().trim().min(1).max(512).optional() }).strict();
const legacyRecord = z.object({
  configuration: connectionInputSchema.omit({ appSecret: true }), appSecret: z.string().min(1), token: z.string().min(1), sessionId: z.string().min(1),
}).strict();
const recordSchema = legacyRecord.extend({ accessData: accessDataSchema.optional(), id: z.union([z.uuid(), z.literal("legacy")]) });
const recordsSchema = z.array(recordSchema).refine(records =>
  new Set(records.map(item => item.id)).size === records.length &&
  new Set(records.map(item => item.configuration.appId.toLowerCase())).size === records.length);
export type FeishuConnectionRecord = z.infer<typeof recordSchema>;

export class FeishuConnectionStore {
  private readonly file: string;
  private readonly keyFile: string;
  private readonly dir: string;
  constructor(dataDir: string) {
    this.dir = dataDir;
    this.file = join(dataDir, "feishu.json.enc");
    this.keyFile = join(dataDir, "feishu-key");
  }
  read(): FeishuConnectionRecord[] {
    let bytes: Buffer;
    try { bytes = readFileSync(this.file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw new Error("Cannot read the saved Feishu connection"); }
    try {
      const data: unknown = JSON.parse(decryptBrowserState(bytes, readFileSync(this.keyFile, "utf8")));
      return Array.isArray(data) ? recordsSchema.parse(data) : [{ ...legacyRecord.parse(data), id: "legacy" }];
    } catch { throw new Error("Cannot unlock the saved Feishu connection"); }
  }
  write(records: FeishuConnectionRecord[]): void {
    if (!records.length) return this.clear();
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    let key: string;
    try { key = readFileSync(this.keyFile, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      key = randomBytes(32).toString("hex");
      const fd = openSync(this.keyFile, "wx", 0o600);
      try { writeFileSync(fd, key); } finally { closeSync(fd); }
    }
    writeFileAtomic(this.file, encryptBrowserState(JSON.stringify(recordsSchema.parse(records)), key), { mode: 0o600 });
  }
  private clear(): void {
    try { unlinkSync(this.file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}
