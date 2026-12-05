import { z } from "zod";

export const DecideRequestSchema = z.object({
  provider: z.enum(["claude", "jev"]),
  kind: z.enum(["hazard_response", "unknown_object", "blocked_route"]),
  question: z.string().max(400),
  briefing: z.string().max(1200),
  options: z.array(z.string().max(40)).min(2).max(6),
  context: z.record(z.string().max(40), z.union([z.number(), z.string().max(80), z.boolean()])).refine((o) => Object.keys(o).length <= 24),
});
export type DecideRequest = z.infer<typeof DecideRequestSchema>;

export const ExplainRequestSchema = z.object({
  machineId: z.string().max(12),
  facts: z.array(z.string().max(500)).min(1).max(24),
});
export type ExplainRequest = z.infer<typeof ExplainRequestSchema>;

export const ReportRequestSchema = z.object({
  facts: z.array(z.string().max(600)).min(1).max(80),
});
export type ReportRequest = z.infer<typeof ReportRequestSchema>;

export const AskRequestSchema = z.object({
  question: z.string().min(2).max(300),
  facts: z.array(z.string().max(400)).min(1).max(260),
});
export type AskRequest = z.infer<typeof AskRequestSchema>;
