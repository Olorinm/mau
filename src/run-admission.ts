import { z } from "zod";

/** Trusted composition metadata. Never accepted from model arguments or forwarded as Host HTTP policy. */
export const partnerAccess = z.union([z.literal("auto"), z.literal(false), z.array(z.string().trim().normalize().min(1).max(100)).max(64)]);
const runAdmissionSchema = z.object({
  kind: z.enum(["owner", "delegation", "schedule"]),
  owner: z.string().min(1), agentId: z.string().min(1), reference: z.string().min(1),
  expiresAt: z.iso.datetime().optional(),
  maxToolCalls: z.number().int().min(1).max(1000).optional(),
  toolGrants: z.object({
    allowPartners: partnerAccess.optional(), allowSessionSearch: z.boolean().optional(),
    // `business` appears in grants stored before business data was removed; nothing reads it.
    business: z.boolean().optional(), feishu: z.boolean().optional(),
    connectedApps: z.object({ connections: z.array(z.string()).max(64),
      operations: z.array(z.string()).max(200).optional() }).strict().optional(),
  }).strict().optional(),
}).strict();
export type RunAdmission = z.infer<typeof runAdmissionSchema>;
export type AdmissionValidator = (admission: RunAdmission) => boolean;

export function validAdmission(value: unknown, agentId: string, owner: string, validate?: AdmissionValidator): RunAdmission | undefined {
  const parsed = runAdmissionSchema.safeParse(value);
  if (!parsed.success || parsed.data.agentId !== agentId || parsed.data.owner !== owner) return;
  const admission = parsed.data;
  if (admission.expiresAt && Date.parse(admission.expiresAt) <= Date.now()) return;
  if (admission.kind !== "owner" && !admission.toolGrants) return;
  if (validate && !validate(admission)) return;
  return admission;
}

export function scheduledTool(admission: RunAdmission, name: string) {
  if (admission.kind !== "schedule") return true;
  const grants = admission.toolGrants;
  if (name === "proactive_work") return true;
  return name === "partners" ? !!grants?.allowPartners && grants.allowPartners.length > 0
    : name === "session_search" && grants?.allowSessionSearch === true;
}

// Router validates a closed schema. Keep Mau-specific capabilities local and
// resolve them again from the saved trigger on every tool call.
export function routerAdmission(admission: RunAdmission): RunAdmission {
  const { allowPartners, allowSessionSearch, ...toolGrants } = admission.toolGrants ?? {};
  return { ...admission, toolGrants };
}
