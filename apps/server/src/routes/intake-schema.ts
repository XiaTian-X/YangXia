import { z } from "zod";

export const ConsentInputSchema = z.object({
  kind: z.enum(["风险告知", "健康信息"]),
  by: z.enum(["本人", "监护人"]),
  scope: z.enum(["训练", "菜单"]).optional(),
  /** 代管的人：本人在场、自己看完了告知。 */
  inPerson: z.boolean().optional(),
  /** 看的是哪一版告知（告知接口给的）：看过以后变了的不收。 */
  seenVersion: z.string().min(1).max(80),
});

export const IntakeAnswersSchema = z.object({
  stage: z.string().max(40).optional(),
  venue: z.string().max(10).optional(),
  product: z.string().max(60).optional(),
  direct: z.boolean().optional(),
  screening: z.record(z.string().max(300), z.enum(["是", "否"])).optional(),
  conditions: z.record(z.string().max(40), z.boolean()).optional(),
});

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const IntakeProfileSchema = z.object({
  answers: IntakeAnswersSchema,
  code: z.string().trim().min(1).max(20),
  startDate: z.string().regex(DATE_RE),
  timezone: z.string().min(1).max(64),
  wake: z
    .string()
    .regex(/^\d{2}:\d{2}$/)
    .optional(),
  birth: z
    .string()
    .regex(/^\d{4}-\d{2}$/)
    .optional(),
  school: z.object({ stage: z.string().max(10), entry: z.number().int(), system: z.enum(["63", "54"]).optional() }).optional(),
  body: z.enum(["记", "不记"]).optional(),
  walkBase: z.number().int().min(1).max(300).optional(),
  choices: z.array(z.string().max(60)).max(20).optional(),
  focus: z
    .array(z.enum(["作息", "饮食", "训练"]))
    .max(3)
    .optional(),
  doctorCleared: z.boolean().optional(),
  doctorDate: z.string().regex(DATE_RE).optional(),
  household: z.array(z.string().max(40)).max(20).optional(),
  /** 阶段 9：入门评估 base 是 2、规则是"本人选"时，本人选不选培训期。 */
  training: z.boolean().optional(),
});

export const CreateFromIntakeSchema = z.object({
  weightDate: z.iso.date().optional(),
  input: IntakeProfileSchema,
  initialAssessment: z.record(z.string(), z.unknown()).optional(),
  isManaged: z.boolean().optional(),
  memberVerified: z.boolean().optional(),
  memberUserId: z.string().uuid().nullable().optional(),
  consents: z.array(ConsentInputSchema).max(8).optional(),
});
