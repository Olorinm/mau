import { useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { backgroundRead } from "../api/read-retry";
import type { Session } from "../api/session";
import { refreshPreferences } from "../settings/preferences";
import { ApiError, request } from "../api/http";
import { newIdempotencyKey } from "../api/ledger";
import { starterSeats, starterKernels, type KernelId, type KernelInfo, type StarterSeat, type StarterRole } from "./starter-team";

interface Guide {
  version: number;
  permissionVersion?: number;
  stage: "pending" | "welcome" | "discuss" | "done";
  leaderId?: string;
  partial: boolean;
  question?: string;
  members?: Record<string, { id: string; kernel: string; fallback?: boolean }>;
  canDiscuss: boolean;
  peers: { id: string; name: string; kernel: string }[];
}
interface Plan {
  report?: { kernels: { kernel: string; installed: boolean; auth: string; installCommand?: string }[] };
  enabled: boolean;
  canOpenTerminal?: boolean;
  kernels: KernelId[];
  seats: Array<{
    role: StarterRole;
    state: StarterSeat["state"];
    preferred: KernelId;
    kernel?: KernelId;
    model?: string;
    duty: string;
  }>;
}
export function fromPlan(plan: Plan): StarterSeat[] {
  return plan.seats.map((item) => {
    const probe = plan.report?.kernels.find(k => k.kernel === item.preferred);
    const status = !probe ? "unknown" as const : !probe.installed ? "missing" as const :
      probe.auth === "timeout" ? "timeout" as const : probe.auth === "checking" ? "checking" as const :
      probe.auth === "unauthenticated" ? "signedOut" as const :
      ["authenticated", "managed"].includes(probe.auth) ? "ready" as const : "unknown" as const;
    const spec = starterSeats.find((s) => s.role === item.role)!;
    return {
      ...spec,
      duty: [item.duty, spec.duty[1]],
      state: item.state,
      ...(item.kernel ? { kernel: { ...starterKernels[item.kernel], model: item.model ?? "default" } } : {}),
      ...(item.state === "active" ? {} : { wants: { ...starterKernels[item.preferred], status,
        ...(status === "missing" && probe?.installCommand ? { installCommand: probe.installCommand } : {}) } }),
    };
  });
}
export function useTeam({ token, owner }: Session, empty: boolean) {
  const root = "/_mau/v1",
    key = ["onboarding", owner],
    queries = useQueryClient();
  const update = (next: Guide) =>
    queries.setQueryData<Guide>(key, (old) => (old && old.version > next.version ? old : next));
  const guide = useQuery({
    queryKey: key,
    queryFn: () => request<Guide>(root + "/onboarding", { token }),
    ...backgroundRead,
    refetchInterval: (q) => (q.state.data?.stage === "welcome" ? 3500 : 30000),
  });
  const single = !!guide.data?.members && Object.keys(guide.data.members).length === 2;
  const force = useRef(false);
  const fallback = Object.values(guide.data?.members ?? {}).some(member => member.fallback);
  const showPlan = fallback || single || (guide.data?.stage !== "done" && !!guide.data?.partial) ||
    (empty && guide.data?.stage === "pending");
  const plan = useQuery({
    queryKey: ["starter-plan", owner],
    queryFn: ({signal}) => {
      const suffix = force.current ? "?refresh=1" : "";
      force.current = false;
      return request<Plan>(root + "/starter-teams/plan"+suffix, { token,signal });
    },
    enabled: showPlan,
    ...backgroundRead,
    refetchInterval: q => {
      const data = q.state.data;
      if (!showPlan || !data?.enabled) return false;
      if (data.report?.kernels.some(item => item.auth === "checking")) return 4000;
      if (data.seats.some(seat => guide.data?.members?.[seat.role]?.fallback && !data.kernels.includes(seat.preferred)))
        return guide.data?.stage === "done" && !single ? 60000 : 4000;
      return data.seats.some(seat => !guide.data?.members?.[seat.role] && (single ? !seat.kernel : seat.state !== "active")) ? 4000 : false;
    },
    refetchIntervalInBackground: false,
  });
  // TanStack observes visibility changes. Returning from Terminal may only fire a window focus event.
  const { refetch, isEnabled } = plan;
  const refreshPlan = () => { force.current = true; void refetch(); };
  useEffect(() => {
    if (!isEnabled) return;
    const resume = () => { if (!document.hidden) { force.current = true; void refetch(); } };
    window.addEventListener("focus", resume);
    return () => window.removeEventListener("focus", resume);
  }, [isEnabled, refetch]);
  const apply = useMutation({
    mutationFn: (template: "starter" | "blank") =>
      request<Guide>(root + "/starter-teams/apply", {
        token,
        body: { template, key: newIdempotencyKey() },
        timeoutMs: 300000,
      }),
    onSuccess: (next) => {
      update(next);
      void queries.invalidateQueries({ queryKey: ["starter-plan", owner] });
    },
    onError: () => {
      void guide.refetch();
    },
  });
  const permission = useMutation({
    mutationFn: (choice: "bypass" | "default") =>
      request<Guide>(root + "/onboarding/permission", {
        token,
        body: {
          version: guide.data?.version,
          preferenceVersion: guide.data?.permissionVersion,
          choice,
          ...(choice === "bypass" ? { confirmBypass: true } : {}),
        },
      }),
    retry: false,
    onSuccess: update,
    onSettled: () => {
      void refreshPreferences();
      void queries.invalidateQueries({ queryKey: ["agents", owner] });
      void guide.refetch();
    },
  });
  const action = async (action: "replay" | "skip" | "delegate", text?: string) => {
    const send = (version: number) => request<Guide>(root + "/onboarding/action", {
      token, body: { action, version, key: newIdempotencyKey(), text },
    });
    const next = await send(guide.data?.version ?? 0).catch(async error => {
      if (action !== "skip" || !(error instanceof ApiError) || error.code !== "onboarding_changed") throw error;
      const current = (await guide.refetch({ throwOnError: true })).data!;
      if (current.stage === "done" || current.leaderId !== guide.data?.leaderId) return current;
      return send(current.version);
    });
    update(next);
    return next;
  };
  const openTerminal = async (kernel: KernelInfo) => {
    try {
      await request(root + "/starter-teams/login", {
        token,
        body: { kernel: kernel.id, ...(kernel.status === "missing" ? { install: true } : {}) },
      });
    } catch (error) {
      if (error instanceof ApiError && error.code === "kernel_installation_changed") void plan.refetch();
      throw error;
    }
  };
  return { guide: guide.data, plan: plan.data, refreshPlan, checking:plan.isFetching, apply, action, permission, single, openTerminal };
}
