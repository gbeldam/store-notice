/** Shared (client-safe) notice types and labels. */

export type Severity = "urgent" | "warning" | "info" | "good";

export type NoticeItem = {
  kind:
    | "unshipped"
    | "no_scan"
    | "stalled"
    | "late"
    | "failed"
    | "attempted"
    | "pickup_waiting"
    | "out_for_delivery"
    | "delivered"
    | "no_tracking";
  severity: Severity;
  title: string;
  detail: string;
  action?: string;
  orderId: string;
  orderName: string;
  customerName?: string | null;
  carrier?: string | null;
  trackingNumber?: string | null;
  trackingUrl?: string | null;
  adminUrl: string;
  ageDays?: number;
  at?: string;
};

export const SECTION_LABELS: Record<Severity, string> = {
  urgent: "Needs attention",
  warning: "Keep an eye on",
  info: "FYI",
  good: "Good news",
};
