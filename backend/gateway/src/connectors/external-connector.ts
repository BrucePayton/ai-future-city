import { createHmac, timingSafeEqual } from "node:crypto";
import {
  TeamError,
  type OrchestrationRuntimeEngine,
} from "../collaboration/orchestrator.js";
import type { ImChannelStore } from "../db/im-channel-store.js";
import {
  ProjectError,
  type ProjectSpaceStore,
} from "../db/project-space-store.js";
import { decryptFeishuPayload } from "../im/feishu-adapter.js";
import type { NodeBridgeRegistry } from "../server/node-bridge-ws.js";
import type {
  ExternalTriggerRunReceipt,
  ExternalWebhookTriggerInput,
  FeishuCardActionPayload,
} from "@aifc/protocol";

type CardValue = FeishuCardActionPayload & {
  command?: string;
  runId?: string;
};

type Event = Partial<ExternalWebhookTriggerInput & CardValue> & {
  encrypt?: string;
  type?: string;
  challenge?: string;
  projectId?: string;
  uuid?: string;
  header?: { token?: string; event_id?: string };
  token?: string;
  action?: { value?: CardValue };
  event?: {
    message?: { message_id?: string; content?: string };
    action?: { value?: CardValue };
  };
};
export class ExternalConnector {
  constructor(
    private projects: ProjectSpaceStore,
    private engine: OrchestrationRuntimeEngine,
    private imStore?: ImChannelStore,
    private nodeBridge?: NodeBridgeRegistry,
  ) {}
  async handle(path: string, raw: Buffer, signature?: string) {
    let body: Event = JSON.parse(raw.toString("utf8"));
    const webhook = path.startsWith("/api/connectors/webhook/");
    if (!webhook && typeof body.encrypt === "string" && body.encrypt.trim()) {
      const encryptKey = process.env.AIFC_FEISHU_ENCRYPT_KEY?.trim();
      if (!encryptKey)
        throw new TeamError(
          401,
          "FEISHU_ENCRYPT_KEY_MISSING",
          "Missing AIFC_FEISHU_ENCRYPT_KEY",
        );
      body = JSON.parse(decryptFeishuPayload(body.encrypt.trim(), encryptKey));
    }
    let id = webhook ? path.split("/").pop() : body.projectId,
      slug = body.botSlug,
      goal = body.goal;
    if (!webhook) {
      if (
        path.endsWith("/events") &&
        (body.type === "url_verification" || typeof body.challenge === "string")
      )
        return { challenge: body.challenge };
      const token = process.env.AIFC_FEISHU_VERIFICATION_TOKEN;
      if (token && token !== (body.header?.token || body.token))
        throw new TeamError(
          401,
          "INVALID_FEISHU_TOKEN",
          "Invalid verification token",
        );
      if (path.endsWith("/card-action")) {
        const val =
          body.event?.action?.value ?? body.action?.value ?? body;
        if (val.command === "stop" && val.runId) {
          const snap = this.engine.getRunSnapshot(val.runId);
          if (!snap) throw new ProjectError(404, "Run not found");
          const active = snap.dispatches.filter(
            (d) =>
              d.liveness !== "confirmed_exited" &&
              (d.status === "working" || d.status === "waiting_reply"),
          );
          for (const disp of active) {
            if (disp.nodeId && this.nodeBridge?.isConnected(disp.nodeId)) {
              await this.nodeBridge
                .request(disp.nodeId, "dispatch.cancel", {
                  dispatchId: disp.dispatchId,
                  reason: "Stopped via Feishu card action",
                })
                .catch(() => undefined);
            }
            await this.engine
              .escalateDispatch({
                dispatchId: disp.dispatchId,
                stopReason: "exited",
                detail: "Stopped via Feishu card action",
              })
              .catch(() => undefined);
          }
          return { ok: true, stoppedCount: active.length };
        }
        const { itemId, resolution, retry } = val;
        const item = this.engine
          .listNeedsYou("open")
          .find((i) => i.itemId === itemId);
        if (!item) throw new ProjectError(404, "Item not found");
        if (typeof resolution !== "string" || !resolution.trim())
          throw new ProjectError(400, "Missing resolution");
        await this.engine.replyToMail({
          mailId: item.mailId,
          body: resolution,
          from: "feishu",
        });
        if (retry === true && item.retryAllowed)
          await this.engine.retryDispatch({ dispatchId: item.dispatchId });
        return { ok: true, item };
      }
      const dedupId =
        body.header?.event_id || body.uuid || body.event?.message?.message_id;
      if (dedupId && this.imStore) {
        const first = await this.imStore.claimMessageDedup(
          "legacy_feishu_connector",
          dedupId,
        );
        if (!first) {
          return { ok: true, deduplicated: true };
        }
      }
      const content = body.event?.message?.content || goal || "";
      let text = content;
      try {
        text = JSON.parse(content).text ?? content;
      } catch {}
      slug = slug || text.match(/@bot:([\w-]+)/)?.[1];
      goal = text.replace(/@bot:[\w-]+/, "").trim() || text;
    }
    if (!id && slug) id = await this.engine.botStore?.connectorProjectId(slug);
    if (!id) throw new ProjectError(400, "Missing project or bot");
    const project = await this.projects.connectorProject(id);
    const { tenantId, projectId, webhookSecretEnvRef: ref } = project;
    if (webhook && ref) {
      const secret = process.env[ref];
      const expected = Buffer.from(
        "sha256=" +
          createHmac("sha256", secret || "")
            .update(raw)
            .digest("hex"),
      );
      const actual = Buffer.from(signature || "");
      if (
        !secret ||
        actual.length !== expected.length ||
        !timingSafeEqual(actual, expected)
      )
        throw new TeamError(
          401,
          "INVALID_WEBHOOK_SIGNATURE",
          "Invalid webhook signature",
        );
    }
    if (typeof goal !== "string" || !goal.trim())
      throw new ProjectError(400, "Missing goal");
    const {
      run: { runId },
    } = await this.engine.createRun({
      tenantId,
      projectId,
      goal,
      title: body.title || goal,
      baseBranch: body.baseRef,
    });
    const plan =
      webhook && body.autoPlan === false
        ? undefined
        : await this.engine.planRun(runId, {
            tenantId,
            goal,
            baseRef: body.baseRef,
            assignedBotSlug: slug,
          });
    return {
      ok: true,
      runId,
      projectId,
      plannedTaskCount: plan?.plannedTasks.length ?? 0,
      assignedBotSlug: slug,
    } satisfies ExternalTriggerRunReceipt;
  }
}
