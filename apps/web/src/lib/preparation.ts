import type { EntryMatter, AssessmentForm, EntryGateInput, EntryGateResult, IntakeProfileInput } from "@yangxia/course-core";
import type { ScheduleCheckItem } from "../types.ts";
import { apiRequest } from "./api.ts";

export type EntryFields = Pick<
  EntryGateInput,
  "prereqs" | "checkupReady" | "neverChecked" | "bpMeasured" | "opinions" | "activationBase"
>;
export type ConsentSeen = { kind: "健康信息" | "风险告知"; by: "本人"; seenVersion: string; inPerson?: boolean };
export type Receipts = { health?: string; risk?: string };
export interface PreparationSummary {
  age: string;
  deleteOnly?: boolean;
  timezone: string;
  newAge?: string;
  id: string;
  code: string;
  version: number;
  product: string;
  screeningDate: string;
  expiresOn: string;
  hasEntry: boolean;
  reviewRequired: boolean;
  agedOut?: boolean;
  isManaged: boolean;
  memberUserId?: string | null;
}
interface EntrySource {
  input: IntakeProfileInput;
  gate: EntryFields;
  today: string;
  screeningDate: string;
  version: number;
}
export interface SavedPreparation extends PreparationSummary, EntrySource {
  consents: ConsentSeen[];
  receipts: Receipts;
  staleHealth?: boolean;
  staleRisk?: boolean;
  initialAssessment?: Record<string, unknown>;
  weightDate?: string;
  frequencyDate?: string;
  pendingPrereqs?: boolean;
  pendingOpinions?: EntryMatter[];
  keepGoal?: boolean;
}
export interface EntryRepair extends EntrySource {
  complete: boolean;
  missingScreening?: boolean;
  needsScreening?: boolean;
  existingEntry?: boolean;
  blockedReason?: string;
  historyTarget?: ScheduleCheckItem["historyTarget"];
  annual?: boolean;
  annualFrom?: string;
  annualCondition?: { name: string; ask: string; bmiAtLeast?: number; note: string };
  needDeviceCheck?: boolean;
  recheckTicket?: string;
  receipt?: { date: string; annual: boolean; previousStart: string; entryId?: string; annualId?: string };
  hasProgress?: boolean;
  needsProgressReview?: boolean;
  expiresOn?: string;
  eligible: boolean;
  repair: boolean;
  isManaged: boolean;
  reason?: string;
  preparationNotice: string;
  previousDoctorDate?: string;
}
export type ResumeSource = { saved: SavedPreparation; repair?: never } | { repair: EntryRepair; profileId: string; saved?: never };

export interface EntryCheck {
  gate: EntryGateResult;
  today: string;
  screeningDate: string;
  expiresOn: string;
  ticket: string;
  form?: Omit<AssessmentForm, "lines">;
  dayNotice?: string;
  goalChange?: string[];
}

export interface NewPreparation {
  age: string;
  input: IntakeProfileInput;
  today: string;
  consents: ConsentSeen[];
  receipts: Receipts;
  isManaged: boolean;
  memberUserId?: string;
}

export interface PreparationCallbacks {
  onRepairSaved?: (id: string) => void;
  onRecheck?: (id: string) => void;
  onReconcile: (id?: string) => void;
  onSaved: (code: string, newZone?: { timezone: string; today: string; agedOut: boolean }) => void;
  onCreated: (id: string, code: string, todo: string | null) => void;
  onCancel: () => void;
}

export const preparePath = "/api/intake/prepare";
export const readPreparation = (id: string) => apiRequest<SavedPreparation>(preparePath + "/" + id);
export const readRepair = (id: string) => apiRequest<EntryRepair>(`/api/profiles/${id}/entry-preparation`);
export const isAdult = (age?: string | null) => age === "a18" || age === "a40";
