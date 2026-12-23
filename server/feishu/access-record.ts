import { z } from "zod";
const userId = z.string().regex(/^ou_[\w-]+$/);
export const personSchema = z.object({ id: userId, name: z.string().max(200).optional(), avatar: z.string().url().optional(), department: z.string().max(500).optional(), remark: z.string().max(100).optional() });
export const accessRequestSchema = z.object({
  id: z.uuid(), userId, at: z.number(), state: z.enum(["pending", "approved", "rejected", "cancelled", "expired", "revoked", "lapsed", "renewed"]),
  expiresAt: z.number().optional(), reminded: z.boolean().optional(), renewal: z.boolean().optional(),
  decidedBy: z.string().optional(), decidedAt: z.number().optional(),
  notices: z.array(z.object({ userId, messageId: z.string(), state: z.string() })), announced: z.boolean().optional(),
});
export const accessDataSchema = z.object({ people: z.array(personSchema), requests: z.array(accessRequestSchema) });
export type FeishuAccessData = z.infer<typeof accessDataSchema>;
