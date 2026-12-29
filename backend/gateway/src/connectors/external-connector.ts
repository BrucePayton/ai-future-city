import { createHmac, timingSafeEqual } from "node:crypto";
import {
  TeamError,
  type OrchestrationRuntimeEngine,
} from "../collaboration/orchestrator.js";
import {
  ProjectError,
  type ProjectSpaceStore,
} from "../db/project-space-store.js";
import type {
  ExternalTriggerRunReceipt,
  ExternalWebhookTriggerInput,
  FeishuCardActionPayload,
} from "@aifc/protocol";

type Event = Partial<ExternalWebhookTriggerInput & FeishuCardActionPayload> & {
  type?: string;
  challenge?: string;
  projectId?: string;
  header?: { token?: string };
  token?: string;
  action?: { value?: FeishuCardActionPayload };
  event?: {
    message?: { content?: string };
    action?: { value?: FeishuCardActionPayload };
  };
};
export class ExternalConnector {
  constructor(
    private projects: ProjectSpaceStore,
    private engine: OrchestrationRuntimeEngine,
  ) {}
  async handle(path: string, raw: Buffer, signature?: string) {
    const body: Event = JSON.parse(raw.toString("utf8"));
    const webhook = path.startsWith("/api/connectors/webhook/");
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
        const { itemId, resolution, retry } =
          body.event?.action?.value ?? body.action?.value ?? body;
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
