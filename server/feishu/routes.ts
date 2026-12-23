import { feishuDurations } from "../../shared/feishu.ts";
import { FeishuContactPermissionError } from "./transport.ts";
import { PASS, type RouteHandler } from "../routes/table.ts";
import { connectionInputSchema } from "./connection-store.ts";
import { FeishuServiceError, type FeishuService } from "./service.ts";
import { attachmentStorageUsage, ATTACHMENTS_DIR, attachmentsLimit, IMAGE_MAX_BYTES, saveFile, saveImageUpload, validateAttachmentUploadId } from "../attachments.ts";
import { createReadStream } from "node:fs";
import { z } from "zod";
import { attachmentBatchDirectory, attachmentBatchId, attachmentRelativePath } from "../attachment-layout.ts";
import { isLoopbackHost } from "../request-auth.ts";
import { resolveDownloadDirectory, saveDirectoryDownload } from "./download-directory.ts";

export function createFeishuRoutes(service: FeishuService): RouteHandler {
  return async ({ path, method, auth, req, res, json, readBody, url }) => {
    if (path === "/api/feishu/files" || path === "/api/feishu/directories") {
      res.setHeader("cache-control", "no-store");
      if (service.status().state === "blocked" || !auth.scopes.includes("admin") || auth.kind !== "session" || auth.via !== "bearer" ||
        !isLoopbackHost(req.headers.host) || !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "")) {
        req.resume(); return json(res, 403, { error: "Local owner connector session required" });
      }
      try {
        const directory = url.searchParams.get("directory");
        if (directory !== null) resolveDownloadDirectory(directory);
        if (path === "/api/feishu/directories") {
          if (method !== "POST") return json(res, 405, { error: "method not allowed" });
          const input = z.object({ batchId: attachmentBatchId, directories: z.array(attachmentRelativePath).max(1024) }).strict().parse(await readBody(req, 256 * 1024));
          return json(res, 201, { path: await attachmentBatchDirectory(directory ? resolveDownloadDirectory(directory) : ATTACHMENTS_DIR, input.batchId, input.directories) });
        }
        if (method === "GET") {
          if (directory) return json(res, 200, { maxFileBytes: Number.MAX_SAFE_INTEGER });
          const usage = attachmentStorageUsage();
          return json(res, 200, { maxFileBytes: usage.maxBytes, ...usage });
        }
        if (method !== "POST") return json(res, 405, { error: "method not allowed" });
        const uploadId = validateAttachmentUploadId(url.searchParams.get("uploadId") ?? undefined);
        const name = url.searchParams.get("name");
        if (!uploadId || !name) { req.resume(); return json(res, 400, { error: "name and uploadId are required" }); }
        const length = req.headers["content-length"];
        const chunks = req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>;
        const mime = String(req.headers["content-type"] ?? "");
        const batch = url.searchParams.get("batchId"), relative = url.searchParams.get("relativePath");
        const layout = batch !== null || relative !== null ? { batchId: attachmentBatchId.parse(batch), relativePath: attachmentRelativePath.parse(relative) } : undefined;
        if (layout && layout.relativePath.split("/").at(-1) !== name) { req.resume(); return json(res, 400, { error: "name must match the original filename" }); }
        const options = { uploadId, expectedBytes: length === undefined ? undefined : Number(length), maxBytes: directory ? Number.MAX_SAFE_INTEGER : attachmentsLimit(), allowEmpty: length === "0", layout };
        let nativePath: string | undefined;
        let content: AsyncIterable<Uint8Array> = chunks;
        if (url.searchParams.get("image") === "1") {
          const parts: Buffer[] = []; let bytes = 0;
          for await (const chunk of chunks) {
            bytes += chunk.length;
            if (bytes > IMAGE_MAX_BYTES) throw Object.assign(new Error("Image exceeds limit"), { status: 413 });
            parts.push(chunk);
          }
          if (options.expectedBytes !== undefined && bytes !== options.expectedBytes) throw Object.assign(new Error("Image length mismatch"), { status: 400 });
          nativePath = (await saveImageUpload(Buffer.concat(parts), mime, uploadId)).path;
          content = createReadStream(nativePath);
        }
        const saved = directory ? await saveDirectoryDownload(content, directory, name, mime, options) : await saveFile(content, name, mime, options);
        return json(res, 201, { ...saved, ...(nativePath ? { nativePath } : {}) });
      } catch (error) {
        req.resume();
        const problem = error as { status?: number; code?: string };
        const status = error instanceof z.ZodError ? 400 : problem.code === "ENOSPC" || problem.code === "EDQUOT" ? 507 : problem.status;
        return json(res, status === 400 || status === 409 || status === 413 || status === 507 ? status : 500, { error: "Could not save the connector attachment" });
      }
    }
    const accessPath = /^\/api\/feishu\/connections\/([a-z0-9-]+)\/(people|directory|departments|decision|grant|revoke|remark|profile)$/.exec(path);
    if (accessPath) {
      res.setHeader("cache-control", "no-store");
      if (!auth.scopes.includes("admin")) return json(res, 403, { error: "Admin required" });
      try {
        const manager = service.access(accessPath[1]!);
        const action = accessPath[2];
        if (method === "GET") {
          if (action === "people") return json(res, 200, manager.list());
          if (action === "directory") return json(res, 200, await manager.directory(url.searchParams.get("department") ?? "0", url.searchParams.get("pageToken") ?? ""));
          if (action === "departments") return json(res, 200, await manager.departments(url.searchParams.get("department") ?? "0", url.searchParams.get("pageToken") ?? ""));
          if (action === "profile") return json(res, 200, await manager.person(z.string().regex(/^ou_[\w-]+$/).parse(url.searchParams.get("id"))));
        }
        if (method !== "POST") return json(res, 405, { error: "method not allowed" });
        if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return json(res, 415, { error: "JSON required" });
        const body = await readBody(req, 4096);
        if (action === "decision") {
          const input = z.object({ id: z.uuid(), decision: z.enum(["approved", "rejected"]), duration: z.enum(feishuDurations).optional() }).strict().parse(body);
          manager.decide(input.id, input.decision, auth.kind === "session" ? auth.session.id : "workspace-admin", input.duration);
        } else if (action === "grant") {
          const input = z.object({ id: z.string().regex(/^ou_[\w-]+$/), duration: z.union([z.enum(feishuDurations), z.number().int().positive().max(8640000000000000)]) }).strict().parse(body);
          manager.grant(input.id, input.duration, auth.kind === "session" ? auth.session.id : "workspace-admin");
        } else if (action === "remark") {
          const input = z.object({ id: z.string().regex(/^ou_[\w-]+$/), remark: z.string().trim().max(100) }).strict().parse(body);
          manager.remark(input.id, input.remark);
        } else if (action === "revoke") manager.revoke(z.object({ id: z.string().regex(/^ou_[\w-]+$/) }).strict().parse(body).id, auth.kind === "session" ? auth.session.id : "workspace-admin");
        else return json(res, 405, { error: "method not allowed" });
        return json(res, 200, manager.list());
      } catch (error) {
        if (error instanceof FeishuContactPermissionError) return json(res, 403, { code: "contact_permission", error: "Feishu application contact permission required" });
        return json(res, 400, { error: "Could not manage Feishu access. Check connection, contacts permissions and application status." });
      }
    }
    const legacy = path === "/api/feishu";
    const match = /^\/api\/feishu\/connections(?:\/([a-z0-9-]+))?$/.exec(path);
    if (!legacy && !match) return PASS;
    const id = match?.[1];
    res.setHeader("cache-control", "no-store");
    if (!auth.scopes.includes("admin")) return json(res, 403, { error: "An owner or admin must connect Feishu", code: "admin" });
    const response = () => json(res, 200, legacy ? service.status() : service.list());
    if (method === "GET" && !id) return response();
    try {
      if (method === "DELETE" && (legacy || id)) {
        const target = legacy ? service.singleId() : id;
        if (target) await service.disconnect(target);
        return response();
      }
      if (method !== (legacy || id ? "PUT" : "POST")) return json(res, 405, { error: "method not allowed" });
      if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return json(res, 415, { error: "Send connection details as JSON", code: "configuration" });
      const parsed = connectionInputSchema.safeParse(await readBody(req, 16_384));
      if (!parsed.success) return json(res, 400, { error: "Check the Feishu connection details", code: "configuration" });
      const owner = auth.kind === "session" ? { email: auth.session.email, userId: auth.session.userId } : {};
      await service.connect(parsed.data, owner, legacy ? service.singleId() : id);
      return response();
    } catch (error) {
      const code = error instanceof FeishuServiceError ? error.code : "connection";
      return json(res, code === "busy" || code === "duplicate" ? 409 : code === "missing" ? 404 : code === "blocked" ? 403 : code === "configuration" ? 400 : 502, { error: "Feishu could not connect. Check the app credentials, bot and allowed users, then try again.", code });
    }
  };
}
