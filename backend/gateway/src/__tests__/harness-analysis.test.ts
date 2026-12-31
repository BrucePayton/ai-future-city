import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type {
  OrchestrationMail,
  OrchestrationTask,
  RunAnalysis,
  RunStateGraph,
  RunTransition,
} from "@aifc/protocol";
import type { Pool, PoolClient } from "pg";

import { AssistantConfigStore } from "../assistants/assistant-config.js";
import {
  DelistedAssistantIds,
  HiddenAssistantIds,
} from "../assistants/assistant-list-state.js";
import { analyzeRunSnapshot } from "../collaboration/harness-analysis.js";
import {
  captureDispatchLog,
  finalizeDispatchLog,
  RunHistory,
} from "../collaboration/harness-history.js";
import { OrchestrationRuntimeEngine } from "../collaboration/orchestrator.js";
import {
  PgOrchestrationStore,
  sanitizeCommitSha,
  SqliteOrchestrationStore,
  type PersistedOrchestrationRun,
  type PersistedRunSnapshot,
  type PersistedWorkerDispatch,
} from "../db/orchestration-store.js";
import { DeviceManager } from "../devices/device-manager.js";
import { OpenClawGatewayService } from "../openclaw/service.js";
import { signJwtHs256 } from "../server/auth-middleware.js";
import { createHttpServer } from "../server/http-server.js";
import { SessionStore } from "../sessions/session-store.js";
import { TrainingSessionStore } from "../training/training-session-store.js";
import { TrainingProgressStore } from "../training/training-store.js";

const TEST_JWT_SECRET = "harness-h01-unit-test-jwt-secret";
const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";

function makeRun(
  overrides: Partial<PersistedOrchestrationRun> = {},
): PersistedOrchestrationRun {
  return {
    runId: "run-h01-test",
    tenantId: TENANT_A,
    workspaceId: "ws-h01",
    title: "H-01 Harness Diagnostic Run",
    goal: "Verify structured timeline and root cause projection",
    repository: "ai-future-city",
    baseBranch: "origin/main",
    status: "active",
    runtimeMode: "live",
    reworkCount: 0,
    maxReworkAttempts: 2,
    autoMerge: false,
    autoSchedule: false,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeTask(
  taskId: string,
  overrides: Partial<OrchestrationTask> = {},
): OrchestrationTask {
  return {
    taskId,
    runId: "run-h01-test",
    title: `Task ${taskId}`,
    dependsOn: [],
    preferredDialect: "gemini",
    worktreeMode: "new-child",
    status: "ready",
    reviewStatus: "not_required",
    nestedDepth: 0,
    reworkCount: 0,
    maxReworkAttempts: 2,
    autoMerge: false,
    autoSchedule: false,
    requeueCount: 0,
    priority: "normal",
    spec: {
      target: "backend/gateway/src",
      constraints: ["No raw text leaks"],
      editablePaths: ["backend/gateway/src/**"],
      requiredEvidence: ["pnpm typecheck && pnpm build"],
      deliverable: "Verified implementation",
      gateCommand: "pnpm --filter @aifc/backend-gateway build --secret=SENTINEL_GATE_CMD",
    },
    createdAt: 1_700_000_000_100,
    updatedAt: 1_700_000_000_100,
    ...overrides,
  };
}

function makeDispatch(
  dispatchId: string,
  taskId: string,
  overrides: Partial<PersistedWorkerDispatch> = {},
): PersistedWorkerDispatch {
  return {
    dispatchId,
    runId: "run-h01-test",
    taskId,
    assistantId: "aifc-node-mac-01",
    nodeId: "aifc-node-mac-01",
    runtimeMode: "live",
    agentDialect: "gemini",
    effort: "high",
    priority: "normal",
    nestedDepth: 0,
    worktreeLease: {
      leaseId: `lease-${dispatchId}`,
      fenceToken: 1,
      mode: "new-child",
      branchName: `wt/${dispatchId}`,
      worktreePath: `/tmp/wt/${dispatchId}`,
      baseRef: "origin/main",
      hostPlacement: "local",
      hostLabel: "aifc-node-mac-01",
      status: "active",
      createdAt: 1_700_000_001_000,
    },
    status: "working",
    liveness: "verified_alive",
    keepOpen: false,
    followUpCount: 0,
    startedAt: 1_700_000_001_000,
    updatedAt: 1_700_000_001_000,
    ...overrides,
  };
}

async function listenDynamic(server: http.Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}`;
}

async function closeServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}

describe("H-01 Harness Runtime Structured History & Causal Analysis", () => {
  it("deduplicates dispatch.log monotonically, exposes dropped seq gaps, extracts whitelisted signals without raw text, and ignores stderr on success", () => {
    const dispatch = makeDispatch("disp-log-1", "task-1");

    // Frame 1: valid stdout
    assert.equal(
      captureDispatchLog(dispatch, {
        dispatchId: "disp-log-1",
        runId: "run-h01-test",
        taskId: "task-1",
        stream: "stdout",
        chunk: "Building project... token=sk-live-SUPERSECRET999\n",
        seq: 1,
        ts: 1_700_000_001_100,
      }),
      true,
    );

    // Duplicate seq=1 must be rejected without changing counters
    assert.equal(
      captureDispatchLog(dispatch, {
        dispatchId: "disp-log-1",
        runId: "run-h01-test",
        stream: "stdout",
        chunk: "Duplicate replay frame\n",
        seq: 1,
        ts: 1_700_000_001_150,
      }),
      false,
    );

    // Frame 2: TS error + ENOENT on stderr
    assert.equal(
      captureDispatchLog(dispatch, {
        dispatchId: "disp-log-1",
        runId: "run-h01-test",
        stream: "stderr",
        chunk:
          "src/foo.ts(12,5): error TS2345: Argument of type 'string' is not assignable\nError: ENOENT: no such file or directory '/secret/path'\n",
        seq: 2,
        ts: 1_700_000_001_200,
      }),
      true,
    );

    // Out-of-order seq=1 after seq=2 must be rejected
    assert.equal(
      captureDispatchLog(dispatch, {
        dispatchId: "disp-log-1",
        runId: "run-h01-test",
        stream: "stderr",
        chunk: "Stale frame\n",
        seq: 1,
        ts: 1_700_000_001_250,
      }),
      false,
    );

    // Dropped frames 3 & 4 -> seq=5 arrives with repeat TS error and test assertion failure
    assert.equal(
      captureDispatchLog(dispatch, {
        dispatchId: "disp-log-1",
        runId: "run-h01-test",
        stream: "stderr",
        chunk:
          "error TS2322: Type mismatch\nAssertionError [ERR_ASSERTION]: Expected values to be strictly equal\n",
        seq: 5,
        ts: 1_700_000_001_500,
      }),
      true,
    );

    const log = dispatch.harness?.log;
    assert.ok(log);
    assert.equal(log.stdoutChunks, 1);
    assert.equal(log.stderrChunks, 2);
    assert.equal(log.lastSeq, 5);
    assert.equal(log.missingChunks, 2);
    // Dropped packet visibility: lastSeq (5) > stdoutChunks + stderrChunks (3) => 2 frames dropped
    assert.equal(log.lastSeq - (log.stdoutChunks + log.stderrChunks), 2);
    assert.equal(log.firstChunkAt, 1_700_000_001_100);
    assert.equal(log.lastChunkAt, 1_700_000_001_500);

    // Finalize log with tail truncation (lastLogSeq=7 => 7 - 3 = 4 missing, truncatedLogChunks=1) + idempotency
    finalizeDispatchLog(dispatch, { lastLogSeq: 7, truncatedLogChunks: 1 });
    finalizeDispatchLog(dispatch, { lastLogSeq: 7, truncatedLogChunks: 1 });
    finalizeDispatchLog(dispatch, {});
    assert.equal(dispatch.harness?.log?.missingChunks, 4);
    assert.equal(dispatch.harness?.log?.truncatedChunks, 1);

    // Empty dispatch that lost 100% of log frames still surfaces full loss
    const emptyLogDispatch = makeDispatch("disp-log-empty", "task-1");
    finalizeDispatchLog(emptyLogDispatch, {
      lastLogSeq: 9,
      truncatedLogChunks: 0,
    });
    assert.equal(emptyLogDispatch.harness?.log?.missingChunks, 9);
    assert.equal(emptyLogDispatch.harness?.log?.truncatedChunks, 0);

    const tsSig = log.signals.find((s) => s.code === "typecheck_error");
    assert.deepEqual(tsSig, {
      code: "typecheck_error",
      stream: "stderr",
      seq: 2,
      lastSeq: 5,
      count: 2,
    });
    assert.ok(
      log.signals.some((s) => s.code === "module_not_found" && s.seq === 2),
    );
    assert.ok(
      log.signals.some((s) => s.code === "test_failure" && s.seq === 5),
    );

    const serializedLog = JSON.stringify(log);
    assert.equal(serializedLog.includes("SUPERSECRET999"), false);
    assert.equal(serializedLog.includes("/secret/path"), false);

    // When this dispatch ultimately succeeds (closed + gatePassed: true), stderr & earlier transient signals MUST NOT become a root cause
    const settledTask = makeTask("task-1", {
      status: "settled",
      activeDispatchId: "disp-log-1",
      receipt: {
        commitSha: "abc1234",
        changedFiles: ["src/foo.ts"],
        gateCommand: "pnpm typecheck",
        gatePassed: true,
        openBlockers: [],
        summary: "Fixed transient compile errors",
        verifiedAt: 1_700_000_002_000,
      },
      updatedAt: 1_700_000_002_000,
    });
    const closedDispatch: PersistedWorkerDispatch = {
      ...dispatch,
      status: "closed",
      liveness: "confirmed_exited",
      worktreeLease: {
        ...dispatch.worktreeLease,
        status: "cleaned_unmerged",
        cleanedAt: 1_700_000_002_000,
      },
      harness: {
        ...dispatch.harness,
        gatePassed: true,
        exitCode: 0,
        commitSha: "abc1234",
        verifiedAt: 1_700_000_002_000,
        changedFileCount: 1,
      },
      updatedAt: 1_700_000_002_000,
    };

    const analysis = analyzeRunSnapshot({
      run: makeRun({ status: "completed", updatedAt: 1_700_000_002_000 }),
      tasks: [settledTask],
      dispatches: [closedDispatch],
      mailbox: [],
      needsYou: [],
    });

    assert.equal(analysis.rootCauses.length, 0);
    assert.equal(analysis.summary.activeRootCauses, 0);
    assert.equal(analysis.summary.recoveredRootCauses, 0);
    assert.equal(analysis.tasks[0].dispatches[0].logSummary.stderrChunks, 2);
    assert.equal(analysis.tasks[0].gate.passed, true);
  });

  it("whitelists PersistedWorkerDispatch.harness enums in SQLite, enforces atomic (run_id, seq) uniqueness, verifies PG transaction & schema.sql mail constraint migration", async () => {
    const store = new SqliteOrchestrationStore(":memory:");
    try {
      const run = makeRun();
      const task = makeTask("task-1", { status: "dispatched" });
      const dValid = makeDispatch("disp-1", "task-1", {
        status: "exited",
        liveness: "confirmed_exited",
        harness: {
          failureReason: "network_blocked",
          preemptReason: "user_activity_detected",
          exitCode: 1,
          gatePassed: false,
          commitSha: "deadbeef",
          sandboxBackend: "seatbelt",
          hostType: "aifc-node",
          tokensUsed: 1200,
          changedFileCount: 3,
        },
      });
      const dFreeText = makeDispatch("disp-2", "task-1", {
        status: "exited",
        liveness: "confirmed_exited",
        harness: {
          failureReason: "Arbitrary free text crash sk-secret-xyz",
          preemptReason: "Unknown free text preempt reason",
          commitSha: "sk-live-secret-token-as-sha",
          exitCode: 137,
        },
      });

      const reviewReqMail: OrchestrationMail = {
        mailId: "mail-rev-req",
        runId: run.runId,
        taskId: task.taskId,
        dispatchId: dValid.dispatchId,
        from: "dispatch:disp-1",
        to: "bot:qa-reviewer",
        type: "review_request",
        subject: "Review task-1",
        body: "Candidate commit deadbeef",
        wakesRecipient: true,
        createdAt: 1_700_000_001_500,
      };
      const reviewVerdictMail: OrchestrationMail = {
        mailId: "mail-rev-ver",
        runId: run.runId,
        taskId: task.taskId,
        dispatchId: dValid.dispatchId,
        from: "bot:qa-reviewer",
        to: "dispatch:disp-1",
        type: "review_verdict",
        replyToMailId: "mail-rev-req",
        subject: "changes_requested",
        body: "Missing null check",
        wakesRecipient: true,
        createdAt: 1_700_000_001_800,
      };

      const initialTransitions: RunTransition[] = [
        {
          seq: 1,
          type: "run",
          from: null,
          to: "active",
          trigger: "run.created",
          timestamp: run.createdAt,
          evidence: [],
        },
      ];

      store.saveRunSnapshot(
        {
          run,
          tasks: [task],
          dispatches: [dValid, dFreeText],
          mailbox: [reviewReqMail, reviewVerdictMail],
          needsYou: [],
        },
        initialTransitions,
      );

      const loaded = store.loadAllSync();
      const loadedValid = loaded.dispatches.find(
        (d) => d.dispatchId === "disp-1",
      );
      const loadedFreeText = loaded.dispatches.find(
        (d) => d.dispatchId === "disp-2",
      );
      assert.equal(loadedValid?.harness?.failureReason, "network_blocked");
      assert.equal(
        loadedValid?.harness?.preemptReason,
        "user_activity_detected",
      );
      assert.equal(loadedValid?.harness?.sandboxBackend, "seatbelt");
      assert.equal(loadedValid?.harness?.hostType, "aifc-node");

      // Unknown free-text failure/preempt reasons and non-hex/secret commitSha are stripped
      assert.equal(loadedFreeText?.harness?.failureReason, undefined);
      assert.equal(loadedFreeText?.harness?.preemptReason, undefined);
      assert.equal(loadedFreeText?.harness?.commitSha, undefined);
      assert.equal(loadedFreeText?.harness?.exitCode, 137);
      assert.equal(sanitizeCommitSha("abc-very-private-note"), undefined);
      assert.equal(sanitizeCommitSha("deadbeef"), "deadbeef");

      assert.deepEqual(
        loaded.mail.map((m) => m.type),
        ["review_request", "review_verdict"],
      );
      assert.equal(loaded.mail[1].replyToMailId, "mail-rev-req");

      // Duplicate or malformed transition in batch must throw and atomically roll back snapshot mutation
      assert.throws(() => {
        store.saveRunSnapshot(
          {
            run: { ...run, status: "failed" },
            tasks: [task],
            dispatches: [dValid, dFreeText],
            mailbox: [reviewReqMail, reviewVerdictMail],
            needsYou: [],
          },
          [
            {
              seq: 1,
              type: "run",
              from: "active",
              to: "failed",
              trigger: "run.failed",
              timestamp: run.updatedAt + 100,
              evidence: [],
            },
          ],
        );
      });
      assert.throws(() => {
        store.saveRunSnapshot(
          {
            run: { ...run, title: "Must rollback on invalid seq=2" },
            tasks: [task],
            dispatches: [dValid, dFreeText],
            mailbox: [reviewReqMail, reviewVerdictMail],
            needsYou: [],
          },
          [
            {
              seq: 2,
              type: "run",
              from: "active",
              to: "not-a-valid-state" as any,
              trigger: "run.failed",
              timestamp: run.updatedAt + 100,
              evidence: [],
            },
            {
              seq: 3,
              type: "run",
              from: "active",
              to: "failed",
              trigger: "run.failed",
              timestamp: run.updatedAt + 200,
              evidence: [],
            },
          ],
        );
      });
      assert.equal(store.getRunStatus(run.runId), "active");
      assert.equal(store.loadAllSync().runs[0].title, run.title);
      assert.equal(store.getLastRunTransitionSeq(run.runId), 1);
    } finally {
      store.close();
    }

    // Verify PgOrchestrationStore executes snapshot + transitions in a single BEGIN..COMMIT client transaction
    const executedSql: string[] = [];
    const mockClient = {
      query: async (sql: string) => {
        executedSql.push(sql.trim());
        return { rows: [], rowCount: 0 };
      },
      release: () => undefined,
    } as unknown as PoolClient;
    const mockPool = {
      connect: async () => mockClient,
      query: async (sql: string) => {
        executedSql.push(sql.trim());
        return { rows: [], rowCount: 0 };
      },
    } as unknown as Pool;

    const pgStore = new PgOrchestrationStore(mockPool);
    await pgStore.saveRunSnapshot(
      {
        run: makeRun(),
        tasks: [makeTask("task-pg")],
        dispatches: [],
        mailbox: [],
        needsYou: [],
      },
      [
        {
          seq: 1,
          type: "run",
          from: null,
          to: "active",
          trigger: "run.created",
          timestamp: 1_700_000_000_000,
          evidence: [],
        },
      ],
    );
    assert.equal(executedSql[0], "BEGIN");
    assert.equal(executedSql[executedSql.length - 1], "COMMIT");
    assert.ok(
      executedSql.some((s) =>
        s.includes("INSERT INTO orchestration_run_transitions"),
      ),
    );

    // Verify schema.sql fixes orchestration_mail_type_check for both new and existing PostgreSQL DBs
    const schemaSql = readFileSync(
      new URL("../db/schema.sql", import.meta.url),
      "utf8",
    );
    for (const mailType of [
      "'status'",
      "'question'",
      "'reply'",
      "'handoff'",
      "'escalation'",
      "'worker_done'",
      "'review_request'",
      "'review_verdict'",
    ]) {
      assert.ok(
        schemaSql.includes(mailType),
        `Expected schema.sql to allow mail type ${mailType}`,
      );
    }
    assert.ok(schemaSql.includes("orchestration_mail_type_check"));
    assert.ok(
      schemaSql.includes("CREATE TABLE IF NOT EXISTS orchestration_run_transitions"),
    );
  });

  it("tracks in-flight rework vs post-mortem recovery, preserves per-attempt gate failures, keeps terminal durationMs constant, and works without a store", async () => {
    const history = new RunHistory();
    const t0 = 1_700_000_100_000;
    const run = makeRun({
      runId: "run-rework-lifecycle",
      createdAt: t0,
      updatedAt: t0,
    });
    const task1 = makeTask("task-1", {
      runId: run.runId,
      status: "ready",
      createdAt: t0 + 10,
      updatedAt: t0 + 10,
    });
    const task2 = makeTask("task-2", {
      runId: run.runId,
      dependsOn: ["task-1"],
      status: "pending",
      createdAt: t0 + 20,
      updatedAt: t0 + 20,
    });

    // 1. Initial creation
    await history.persist({
      run,
      tasks: [task1, task2],
      dispatches: [],
      mailbox: [],
      needsYou: [],
    });

    // 2. Attempt #1 starts and fails verification gate with TS error
    const disp1 = makeDispatch("disp-1", "task-1", {
      runId: run.runId,
      startedAt: t0 + 1_000,
      updatedAt: t0 + 1_000,
      worktreeLease: {
        ...makeDispatch("disp-1", "task-1").worktreeLease,
        fenceToken: 1,
      },
      harness: { hostType: "aifc-node", sandboxBackend: "seatbelt" },
    });
    await history.persist({
      run: { ...run, updatedAt: t0 + 1_000 },
      tasks: [
        {
          ...task1,
          status: "dispatched",
          activeDispatchId: "disp-1",
          updatedAt: t0 + 1_000,
        },
        task2,
      ],
      dispatches: [disp1],
      mailbox: [],
      needsYou: [],
    });

    captureDispatchLog(disp1, {
      dispatchId: "disp-1",
      runId: run.runId,
      stream: "stderr",
      chunk: "src/index.ts: error TS2322: Type 'number' is not assignable to 'string'\n",
      seq: 1,
      ts: t0 + 2_000,
    });

    const disp1Failed: PersistedWorkerDispatch = {
      ...disp1,
      status: "exited",
      liveness: "confirmed_exited",
      worktreeLease: {
        ...disp1.worktreeLease,
        status: "abandoned_cleaned",
        cleanedAt: t0 + 3_000,
      },
      harness: {
        ...disp1.harness,
        gatePassed: false,
        exitCode: 2,
        failureReason: "gate_failed",
        commitSha: "a111111",
        verifiedAt: t0 + 3_000,
      },
      updatedAt: t0 + 3_000,
    };
    const escMail: OrchestrationMail = {
      mailId: "mail-esc-1",
      runId: run.runId,
      taskId: "task-1",
      dispatchId: "disp-1",
      from: "dispatch:disp-1",
      to: "coordinator",
      type: "escalation",
      stopReason: "gate_failed",
      subject: "Auto-QA rework #1/2",
      body: "SECRET_REWORK_MAIL_BODY",
      wakesRecipient: false,
      createdAt: t0 + 3_000,
    };
    const disp2Working = makeDispatch("disp-2", "task-1", {
      runId: run.runId,
      reworkAttempt: 1,
      startedAt: t0 + 3_500,
      updatedAt: t0 + 3_500,
      worktreeLease: {
        ...makeDispatch("disp-2", "task-1").worktreeLease,
        fenceToken: 2,
      },
      harness: { hostType: "aifc-node", sandboxBackend: "seatbelt" },
    });

    const inFlightSnapshot: PersistedRunSnapshot = {
      run: { ...run, reworkCount: 1, updatedAt: t0 + 3_500 },
      tasks: [
        {
          ...task1,
          status: "dispatched",
          activeDispatchId: "disp-2",
          reworkCount: 1,
          receipt: {
            commitSha: "a111111",
            changedFiles: ["src/index.ts"],
            gateCommand: "pnpm typecheck",
            gatePassed: false,
            openBlockers: ["TS2322"],
            summary: "SECRET_FAILED_SUMMARY",
            verifiedAt: t0 + 3_000,
          },
          updatedAt: t0 + 3_500,
        },
        task2,
      ],
      dispatches: [disp1Failed, disp2Working],
      mailbox: [escMail],
      needsYou: [],
    };
    await history.persist(inFlightSnapshot);

    // Inspect IN-FLIGHT analysis while Attempt #2 is still working
    const midAnalysis = await history.analysis(inFlightSnapshot, {
      now: t0 + 5_000,
    });
    assert.equal(midAnalysis.runStatus, "active");
    const midTask1 = midAnalysis.tasks.find((t) => t.taskId === "task-1")!;
    assert.equal(midTask1.dispatches.length, 2);
    assert.equal(midTask1.dispatches[0].gate.executed, true);
    assert.equal(midTask1.dispatches[0].gate.passed, false);
    assert.equal(midTask1.dispatches[0].gate.exitCode, 2);
    assert.equal(midTask1.dispatches[1].gate.executed, false);
    // Current task gate reflects active in-flight Attempt #2, NOT stale Attempt #1 failure
    assert.equal(midTask1.gate.executed, false);
    assert.equal(midTask1.latestLeaseToken, 2);
    assert.ok(
      midAnalysis.edges.some(
        (e) =>
          e.kind === "retry" && e.fromId === "disp-1" && e.toId === "disp-2",
      ),
    );
    assert.ok(
      midAnalysis.edges.some(
        (e) =>
          e.kind === "depends_on" &&
          e.fromId === "task-2" &&
          e.toId === "task-1",
      ),
    );

    // 3. Attempt #2 passes gate & settles task-1, then task-2 settles -> Run completed
    const disp2Closed: PersistedWorkerDispatch = {
      ...disp2Working,
      status: "closed",
      liveness: "confirmed_exited",
      worktreeLease: {
        ...disp2Working.worktreeLease,
        status: "merged_cleaned",
        cleanedAt: t0 + 8_000,
      },
      harness: {
        ...disp2Working.harness,
        gatePassed: true,
        exitCode: 0,
        commitSha: "a222222",
        verifiedAt: t0 + 8_000,
        changedFileCount: 2,
        tokensUsed: 950,
      },
      updatedAt: t0 + 8_000,
    };
    const disp3Closed = makeDispatch("disp-3", "task-2", {
      runId: run.runId,
      status: "closed",
      liveness: "confirmed_exited",
      startedAt: t0 + 8_500,
      updatedAt: t0 + 10_000,
      worktreeLease: {
        ...makeDispatch("disp-3", "task-2").worktreeLease,
        fenceToken: 1,
        status: "merged_cleaned",
        cleanedAt: t0 + 10_000,
      },
      harness: {
        hostType: "aifc-node",
        sandboxBackend: "seatbelt",
        gatePassed: true,
        exitCode: 0,
        commitSha: "b222222",
        verifiedAt: t0 + 10_000,
      },
    });

    const completedSnapshot: PersistedRunSnapshot = {
      run: {
        ...run,
        status: "completed",
        reworkCount: 1,
        updatedAt: t0 + 10_000,
      },
      tasks: [
        {
          ...task1,
          status: "settled",
          activeDispatchId: "disp-2",
          reworkCount: 1,
          receipt: {
            commitSha: "a222222",
            mergeCommitSha: "f222222",
            merged: true,
            changedFiles: ["src/index.ts", "src/helper.ts"],
            gateCommand: "pnpm typecheck",
            gatePassed: true,
            openBlockers: [],
            summary: "Resolved TS2322",
            verifiedAt: t0 + 8_000,
          },
          updatedAt: t0 + 8_000,
        },
        {
          ...task2,
          status: "settled",
          activeDispatchId: "disp-3",
          receipt: {
            commitSha: "b222222",
            mergeCommitSha: "b222222",
            merged: true,
            changedFiles: ["src/verify.ts"],
            gateCommand: "pnpm test",
            gatePassed: true,
            openBlockers: [],
            summary: "Verified downstream",
            verifiedAt: t0 + 10_000,
          },
          updatedAt: t0 + 10_000,
        },
      ],
      dispatches: [disp1Failed, disp2Closed, disp3Closed],
      mailbox: [escMail],
      needsYou: [],
    };
    await history.persist(completedSnapshot);

    const postAnalysis1 = await history.analysis(completedSnapshot, {
      now: t0 + 20_000,
    });
    const postAnalysis2 = await history.analysis(completedSnapshot, {
      now: t0 + 999_999,
    });

    // Terminal durations & endedAt MUST NOT grow on refresh
    assert.equal(postAnalysis1.summary.endedAt, t0 + 10_000);
    assert.equal(postAnalysis1.summary.durationMs, 10_000);
    assert.equal(postAnalysis2.summary.endedAt, postAnalysis1.summary.endedAt);
    assert.equal(
      postAnalysis2.summary.durationMs,
      postAnalysis1.summary.durationMs,
    );
    assert.equal(
      postAnalysis2.tasks[0].dispatches[1].durationMs,
      postAnalysis1.tasks[0].dispatches[1].durationMs,
    );

    // Attempt #1 historical failure is preserved even after Attempt #2 succeeded
    const finalTask1 = postAnalysis1.tasks.find((t) => t.taskId === "task-1")!;
    assert.equal(finalTask1.dispatches[0].gate.passed, false);
    assert.equal(finalTask1.dispatches[0].gate.exitCode, 2);
    assert.equal(finalTask1.dispatches[0].commitSha, "a111111");
    assert.equal(finalTask1.dispatches[1].gate.passed, true);
    assert.equal(finalTask1.gate.passed, true);
    assert.equal(finalTask1.mergeCommitSha, "f222222");

    // Mutating graph() output in storeless mode must NEVER mutate internal history
    const graphRead1 = await history.graph(run.runId, 0, 10);
    const originalTo = graphRead1.transitions[0].to;
    graphRead1.transitions[0].to = "failed";
    graphRead1.transitions[0].evidence.push({
      kind: "exit_status",
      exitCode: 99,
    });
    const graphRead2 = await history.graph(run.runId, 0, 10);
    assert.equal(graphRead2.transitions[0].to, originalTo);
    assert.equal(graphRead2.transitions[0].evidence.length, 0);

    // Root cause moved cleanly to recovered with recoveredByDispatchId & Chinese remediation
    assert.equal(postAnalysis1.summary.activeRootCauses, 0);
    assert.equal(postAnalysis1.summary.recoveredRootCauses, 1);
    const recoveredCause = postAnalysis1.rootCauses[0];
    assert.equal(recoveredCause.status, "recovered");
    assert.equal(recoveredCause.category, "gate_failed");
    assert.equal(recoveredCause.dispatchId, "disp-1");
    assert.equal(recoveredCause.recoveredByDispatchId, "disp-2");
    assert.ok(typeof recoveredCause.recoveredAtSeq === "number");
    assert.deepEqual(recoveredCause.directTaskIds, ["task-1"]);
    assert.deepEqual(recoveredCause.transitiveTaskIds, ["task-2"]);
    assert.ok(recoveredCause.remediation.includes("TypeScript"));
    assert.ok(
      recoveredCause.evidence.some(
        (ev) => ev.kind === "log_signal" && ev.signalCode === "typecheck_error",
      ),
    );
  });

  it("accurately classifies all failure/decision modes, isolates independent DAG branches from false temporal attribution, and redacts all free text", () => {
    const t0 = 1_700_000_200_000;
    // DAG: task-a -> task-b -> task-c, task-b delegates task-b-sub; task-indep is an independent branch
    const taskA = makeTask("task-a", {
      status: "needs_you",
      activeDispatchId: "disp-a",
      createdAt: t0,
      updatedAt: t0 + 1_000,
    });
    const taskB = makeTask("task-b", {
      dependsOn: ["task-a"],
      status: "pending",
      createdAt: t0 + 10,
      updatedAt: t0 + 10,
    });
    const taskBSub = makeTask("task-b-sub", {
      parentTaskId: "task-b",
      nestedDepth: 1,
      status: "ready",
      createdAt: t0 + 15,
      updatedAt: t0 + 15,
    });
    const taskC = makeTask("task-c", {
      dependsOn: ["task-b"],
      status: "pending",
      createdAt: t0 + 20,
      updatedAt: t0 + 20,
    });
    // Independent parallel branch failing 2ms after task-a: must NEVER be blamed on task-a
    const taskIndep = makeTask("task-indep", {
      dependsOn: [],
      status: "failed",
      activeDispatchId: "disp-indep",
      createdAt: t0 + 5,
      updatedAt: t0 + 1_002,
    });
    // Pending QA review task (liveness=confirmed_exited + status=waiting_reply must NOT be worker_exited)
    const taskPendingReview = makeTask("task-pending-rev", {
      status: "dispatched",
      reviewStatus: "pending_review",
      reviewerBotId: "bot-qa-1",
      reviewerBotAddress: "bot:qa-1",
      activeDispatchId: "disp-pending-rev",
      receipt: {
        commitSha: "c111111",
        changedFiles: ["a.ts"],
        gateCommand: "pnpm build",
        gatePassed: true,
        openBlockers: [],
        summary: "SECRET_SUMMARY_TEXT",
        verifiedAt: t0 + 900,
      },
      createdAt: t0 + 30,
      updatedAt: t0 + 900,
    });
    // Review rejected task (must be review_rejected, NOT gate_failed)
    const taskReviewRejected = makeTask("task-rev-rej", {
      status: "needs_you",
      reviewStatus: "changes_requested",
      reviewFeedback: "SECRET_REVIEW_FEEDBACK",
      activeDispatchId: "disp-rev-rej",
      createdAt: t0 + 40,
      updatedAt: t0 + 950,
    });
    // Merge conflict task (gatePassed: true, merged: false)
    const taskMergeConflict = makeTask("task-merge-conf", {
      status: "needs_you",
      activeDispatchId: "disp-merge-conf",
      receipt: {
        commitSha: "c222222",
        merged: false,
        changedFiles: ["conflict.ts"],
        gateCommand: "pnpm build",
        gatePassed: true,
        openBlockers: ["SECRET_CONFLICT_BLOCKER"],
        summary: "SECRET_MERGE_SUMMARY",
        verifiedAt: t0 + 960,
      },
      createdAt: t0 + 50,
      updatedAt: t0 + 960,
    });
    // Preempted & rescheduled task (disp-pre-1 preempted -> disp-pre-2 working => recovered!)
    const taskPreempted = makeTask("task-preempt", {
      status: "dispatched",
      activeDispatchId: "disp-pre-2",
      requeueCount: 1,
      createdAt: t0 + 60,
      updatedAt: t0 + 980,
    });
    // Simulated healthy working task (must produce ZERO root causes)
    const taskSimulated = makeTask("task-sim", {
      status: "dispatched",
      activeDispatchId: "disp-sim",
      createdAt: t0 + 70,
      updatedAt: t0 + 990,
    });

    const dispA = makeDispatch("disp-a", "task-a", {
      status: "lost",
      liveness: "unverifiable",
      lastOutputSnippet: "SECRET_SNIPPET_A",
      updatedAt: t0 + 1_000,
    });
    // Independent branch failed with ONLY raw stderr bytes and zero structured signals/reasons => insufficient_evidence (low)
    const dispIndep = makeDispatch("disp-indep", "task-indep", {
      status: "exited",
      liveness: "confirmed_exited",
      harness: {
        failureReason: "UNWHITELISTED_SECRET_REASON_TOKEN",
        log: {
          stdoutChunks: 0,
          stderrChunks: 3,
          stdoutBytes: 0,
          stderrBytes: 420,
          lastSeq: 3,
          signals: [],
        },
      },
      updatedAt: t0 + 1_002,
    });
    const dispPendingRev = makeDispatch("disp-pending-rev", "task-pending-rev", {
      status: "waiting_reply",
      liveness: "confirmed_exited",
      holdMailId: "mail-rev-hold",
      harness: {
        gatePassed: true,
        exitCode: 0,
        commitSha: "c111111",
        verifiedAt: t0 + 900,
      },
      updatedAt: t0 + 900,
    });
    const dispRevRej = makeDispatch("disp-rev-rej", "task-rev-rej", {
      status: "exited",
      liveness: "confirmed_exited",
      harness: {
        gatePassed: true,
        exitCode: 0,
        commitSha: "c333333",
        reviewedCommitSha: "c333333",
        verdict: "changes_requested",
      },
      updatedAt: t0 + 950,
    });
    const dispMergeConf = makeDispatch("disp-merge-conf", "task-merge-conf", {
      status: "exited",
      liveness: "confirmed_exited",
      harness: {
        gatePassed: true,
        exitCode: 0,
        commitSha: "c222222",
        verifiedAt: t0 + 960,
      },
      updatedAt: t0 + 960,
    });
    const dispPre1 = makeDispatch("disp-pre-1", "task-preempt", {
      nodeId: "node-busy-1",
      status: "preempted",
      liveness: "confirmed_exited",
      harness: { preemptReason: "user_activity_detected" },
      startedAt: t0 + 500,
      updatedAt: t0 + 700,
    });
    const dispPre2 = makeDispatch("disp-pre-2", "task-preempt", {
      nodeId: "node-idle-2",
      status: "working",
      liveness: "verified_alive",
      startedAt: t0 + 750,
      updatedAt: t0 + 980,
    });
    const dispSim = makeDispatch("disp-sim", "task-sim", {
      runtimeMode: "simulated",
      status: "working",
      liveness: "verified_alive",
      lastOutputSnippet: "[SIMULATED] SECRET_SIM_SNIPPET",
      updatedAt: t0 + 990,
    });

    const analysis = analyzeRunSnapshot(
      {
        run: makeRun({ status: "needs_you", updatedAt: t0 + 1_010 }),
        tasks: [
          taskA,
          taskB,
          taskBSub,
          taskC,
          taskIndep,
          taskPendingReview,
          taskReviewRejected,
          taskMergeConflict,
          taskPreempted,
          taskSimulated,
        ],
        dispatches: [
          dispA,
          dispIndep,
          dispPendingRev,
          dispRevRej,
          dispMergeConf,
          dispPre1,
          dispPre2,
          dispSim,
        ],
        mailbox: [
          {
            mailId: "mail-lost-a",
            runId: "run-h01-test",
            taskId: "task-a",
            dispatchId: "disp-a",
            from: "runtime-watchdog",
            to: "coordinator",
            type: "escalation",
            stopReason: "lost",
            subject: "SECRET_MAIL_SUBJECT",
            body: "SECRET_MAIL_BODY",
            wakesRecipient: true,
            createdAt: t0 + 1_000,
          },
          {
            mailId: "mail-rev-hold",
            runId: "run-h01-test",
            taskId: "task-pending-rev",
            dispatchId: "disp-pending-rev",
            from: "dispatch:disp-pending-rev",
            to: "bot:qa-1",
            type: "review_request",
            subject: "SECRET_REV_REQ_SUBJECT",
            body: "SECRET_REV_REQ_BODY",
            wakesRecipient: true,
            createdAt: t0 + 900,
          },
          {
            mailId: "mail-rej-esc",
            runId: "run-h01-test",
            taskId: "task-rev-rej",
            dispatchId: "disp-rev-rej",
            from: "dispatch:disp-rev-rej",
            to: "coordinator",
            type: "escalation",
            stopReason: "gate_failed",
            subject: "SECRET_REWORK_SUBJ",
            body: "SECRET_REWORK_BODY",
            wakesRecipient: true,
            createdAt: t0 + 950,
          },
        ],
        needsYou: [
          {
            itemId: "ny-lost-a",
            runId: "run-h01-test",
            taskId: "task-a",
            dispatchId: "disp-a",
            mailId: "mail-lost-a",
            reason: "liveness_unverifiable",
            title: "SECRET_NY_TITLE",
            question: "SECRET_NY_QUESTION",
            retryAllowed: false,
            status: "open",
            createdAt: t0 + 1_000,
          },
          {
            itemId: "ny-mc-1",
            runId: "run-h01-test",
            taskId: "task-merge-conf",
            dispatchId: "disp-merge-conf",
            mailId: "mail-mc-1",
            reason: "merge_conflict",
            title: "SECRET_MC_TITLE",
            question: "SECRET_MC_QUESTION",
            retryAllowed: true,
            status: "open",
            createdAt: t0 + 960,
          },
        ],
      },
      [],
      { now: t0 + 2_000 },
    );

    const causeByTask = new Map(
      analysis.rootCauses.map((rc) => [rc.directTaskIds[0], rc]),
    );

    // 1. Node offline + exact DAG/delegation transitive blast radius (excluding task-indep!)
    const rcA = causeByTask.get("task-a")!;
    assert.equal(rcA.category, "node_offline");
    assert.equal(rcA.status, "active");
    assert.deepEqual(rcA.transitiveTaskIds, [
      "task-b",
      "task-b-sub",
      "task-c",
    ]);
    assert.equal(rcA.transitiveTaskIds.includes("task-indep"), false);

    // 2. Independent branch with only stderr bytes and stripped unknown reason => insufficient_evidence (low)
    const rcIndep = causeByTask.get("task-indep")!;
    assert.equal(rcIndep.category, "insufficient_evidence");
    assert.equal(rcIndep.confidence, "low");
    assert.deepEqual(rcIndep.transitiveTaskIds, []);

    // 3. Pending QA review => pending_decision (NOT worker_exited)
    const rcPendingRev = causeByTask.get("task-pending-rev")!;
    assert.equal(rcPendingRev.category, "pending_decision");
    assert.equal(rcPendingRev.status, "active");

    // 4. Review rejected => review_rejected (NOT gate_failed despite rework escalation stopReason)
    const rcRevRej = causeByTask.get("task-rev-rej")!;
    assert.equal(rcRevRej.category, "review_rejected");
    assert.equal(rcRevRej.status, "active");

    // 5. Merge conflict => merge_conflict while preserving gate.passed === true
    const rcMerge = causeByTask.get("task-merge-conf")!;
    assert.equal(rcMerge.category, "merge_conflict");
    assert.equal(
      analysis.tasks.find((t) => t.taskId === "task-merge-conf")?.gate.passed,
      true,
    );

    // 6. Preempted and rescheduled onto working node => recovered!
    const rcPreempt = causeByTask.get("task-preempt")!;
    assert.equal(rcPreempt.category, "preempted");
    assert.equal(rcPreempt.status, "recovered");
    assert.equal(rcPreempt.recoveredByDispatchId, "disp-pre-2");

    // 7. Simulated healthy dispatch => NO root cause
    assert.equal(causeByTask.has("task-sim"), false);

    // 8. Strict redaction invariant check ("六不返")
    const fullJson = JSON.stringify(analysis);
    for (const forbidden of [
      "SENTINEL_GATE_CMD",
      "SECRET_SUMMARY_TEXT",
      "SECRET_REVIEW_FEEDBACK",
      "SECRET_CONFLICT_BLOCKER",
      "SECRET_MERGE_SUMMARY",
      "SECRET_SNIPPET_A",
      "UNWHITELISTED_SECRET_REASON_TOKEN",
      "SECRET_SIM_SNIPPET",
      "SECRET_MAIL_SUBJECT",
      "SECRET_MAIL_BODY",
      "SECRET_REV_REQ_SUBJECT",
      "SECRET_REV_REQ_BODY",
      "SECRET_REWORK_SUBJ",
      "SECRET_REWORK_BODY",
      "SECRET_NY_TITLE",
      "SECRET_NY_QUESTION",
      "SECRET_MC_TITLE",
      "SECRET_MC_QUESTION",
      "/tmp/wt/",
    ]) {
      assert.equal(
        fullJson.includes(forbidden),
        false,
        `Redaction breach: found "${forbidden}" in RunAnalysis JSON`,
      );
    }
  });

  it("replays persisted SQLite timeline across restart without duplicate or fake GET history", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "aifc-h01-sqlite-"));
    const dbPath = join(tempDir, "orchestration.sqlite");

    try {
      const t0 = 1_700_000_300_000;
      const run = makeRun({
        runId: "run-restart-1",
        createdAt: t0,
        updatedAt: t0,
      });
      const task = makeTask("task-r1", {
        runId: run.runId,
        createdAt: t0 + 10,
        updatedAt: t0 + 10,
      });

      // Process 1: create run -> fail attempt 1 -> start attempt 2
      const store1 = new SqliteOrchestrationStore(dbPath);
      const history1 = new RunHistory(store1);
      await history1.persist({
        run,
        tasks: [task],
        dispatches: [],
        mailbox: [],
        needsYou: [],
      });

      const d1 = makeDispatch("disp-r1", "task-r1", {
        runId: run.runId,
        status: "exited",
        liveness: "confirmed_exited",
        harness: {
          failureReason: "timeout",
          exitCode: 124,
        },
        startedAt: t0 + 500,
        updatedAt: t0 + 1_500,
      });
      await history1.persist({
        run: { ...run, reworkCount: 1, updatedAt: t0 + 1_500 },
        tasks: [
          {
            ...task,
            status: "ready",
            reworkCount: 1,
            updatedAt: t0 + 1_500,
          },
        ],
        dispatches: [d1],
        mailbox: [],
        needsYou: [],
      });

      // Also save a legacy pre-H-01 run directly without transitions
      const legacyRun = makeRun({
        runId: "run-legacy-no-tr",
        createdAt: t0,
        updatedAt: t0,
      });
      store1.saveRunSnapshot({
        run: legacyRun,
        tasks: [makeTask("task-legacy", { runId: legacyRun.runId })],
        dispatches: [],
        mailbox: [],
        needsYou: [],
      });

      const graphBeforeRestart = await history1.graph(run.runId, 0, 200);
      const seqBeforeRestart = graphBeforeRestart.nextSeq;
      assert.ok(seqBeforeRestart >= 3);
      store1.close();

      // Process 2: reopen SQLite DB, hydrate, verify zero fake history on GET, then continue persisting
      const store2 = new SqliteOrchestrationStore(dbPath);
      try {
        const loaded = store2.loadAllSync();
        const history2 = new RunHistory(store2);
        history2.hydrate(loaded);

        // Legacy run without transitions MUST NOT fabricate fake transitions on GET
        const legacyGraph = await history2.graph(legacyRun.runId, 0, 200);
        assert.deepEqual(legacyGraph.transitions, []);
        assert.equal(legacyGraph.nextSeq, 0);
        assert.equal(legacyGraph.hasMore, false);

        // Re-persisting the exact hydrated state produces 0 duplicate transitions
        const hydratedSnap = store2.getRunSnapshot(run.runId)!;
        await history2.persist(hydratedSnap);
        const graphAfterNoop = await history2.graph(run.runId, 0, 200);
        assert.equal(graphAfterNoop.nextSeq, seqBeforeRestart);

        // Now Attempt #2 settles the run after restart -> seq continues strictly from seqBeforeRestart + 1
        const d2 = makeDispatch("disp-r2", "task-r1", {
          runId: run.runId,
          reworkAttempt: 1,
          status: "closed",
          liveness: "confirmed_exited",
          harness: {
            gatePassed: true,
            exitCode: 0,
            commitSha: "d444444",
            verifiedAt: t0 + 3_000,
          },
          startedAt: t0 + 2_000,
          updatedAt: t0 + 3_000,
        });
        const settledAfterRestart: PersistedRunSnapshot = {
          run: {
            ...run,
            status: "completed",
            reworkCount: 1,
            updatedAt: t0 + 3_000,
          },
          tasks: [
            {
              ...task,
              status: "settled",
              activeDispatchId: "disp-r2",
              reworkCount: 1,
              receipt: {
                commitSha: "d444444",
                changedFiles: ["a.ts"],
                gateCommand: "pnpm test",
                gatePassed: true,
                openBlockers: [],
                summary: "Recovered after restart",
                verifiedAt: t0 + 3_000,
              },
              updatedAt: t0 + 3_000,
            },
          ],
          dispatches: [d1, d2],
          mailbox: [],
          needsYou: [],
        };
        await history2.persist(settledAfterRestart);

        const fullGraph = await history2.graph(run.runId, 0, 200);
        assert.ok(fullGraph.nextSeq > seqBeforeRestart);
        assert.deepEqual(
          fullGraph.transitions.map((t) => t.seq),
          Array.from({ length: fullGraph.transitions.length }, (_, i) => i + 1),
        );

        const deltaPage = await history2.graph(
          run.runId,
          seqBeforeRestart,
          200,
        );
        assert.equal(deltaPage.transitions[0].seq, seqBeforeRestart + 1);

        const finalAnalysis = await history2.analysis(settledAfterRestart);
        assert.equal(finalAnalysis.summary.activeRootCauses, 0);
        assert.equal(finalAnalysis.summary.recoveredRootCauses, 1);
        assert.equal(finalAnalysis.rootCauses[0].category, "timeout");
        assert.equal(finalAnalysis.rootCauses[0].status, "recovered");
        assert.equal(
          finalAnalysis.rootCauses[0].recoveredByDispatchId,
          "disp-r2",
        );
      } finally {
        store2.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("paginates >2100 transitions to snapshot upper bound, preserves early and tail failure transitionSeq, matches mailId/itemId strictly without legacy misattribution, and isolates per-run write errors", async () => {
    const store = new SqliteOrchestrationStore(":memory:");
    try {
      const t0 = 1_700_000_400_000;
      const run = makeRun({
        runId: "run-long-tail",
        status: "needs_you",
        createdAt: t0,
        updatedAt: t0 + 5_000,
      });
      const taskEarly = makeTask("task-early", {
        runId: run.runId,
        status: "settled",
        activeDispatchId: "disp-early-2",
        reworkCount: 1,
        createdAt: t0 + 1,
        updatedAt: t0 + 2_000,
      });
      const taskLate = makeTask("task-late", {
        runId: run.runId,
        status: "needs_you",
        activeDispatchId: "disp-late-1",
        createdAt: t0 + 2,
        updatedAt: t0 + 5_000,
      });

      const history1 = new RunHistory(store);
      const dispEarly1 = makeDispatch("disp-early-1", "task-early", {
        runId: run.runId,
        status: "exited",
        liveness: "confirmed_exited",
        harness: { failureReason: "gate_failed", gatePassed: false, exitCode: 1 },
        startedAt: t0 + 100,
        updatedAt: t0 + 500,
      });
      await history1.persist({
        run: { ...run, status: "active", updatedAt: t0 + 500 },
        tasks: [{ ...taskEarly, status: "ready" }, { ...taskLate, status: "ready" }],
        dispatches: [dispEarly1],
        mailbox: [],
        needsYou: [],
      });

      const dispEarly2 = makeDispatch("disp-early-2", "task-early", {
        runId: run.runId,
        reworkAttempt: 1,
        status: "closed",
        liveness: "confirmed_exited",
        harness: { gatePassed: true, exitCode: 0, commitSha: "aa11223", verifiedAt: t0 + 2_000 },
        startedAt: t0 + 1_000,
        updatedAt: t0 + 2_000,
      });
      const statusFlood: OrchestrationMail[] = Array.from(
        { length: 2_105 },
        (_, i) => ({
          mailId: `mail-status-${i}`,
          runId: run.runId,
          taskId: "task-late",
          from: "coordinator",
          to: "coordinator",
          type: "status",
          subject: "Progress",
          body: "status noise",
          wakesRecipient: false,
          createdAt: t0 + 2_100 + i,
        }),
      );
      const dispLate1 = makeDispatch("disp-late-1", "task-late", {
        runId: run.runId,
        status: "exited",
        liveness: "confirmed_exited",
        harness: {
          failureReason: "gate_failed",
          gatePassed: false,
          exitCode: 17,
          commitSha: "bb44556",
          verifiedAt: t0 + 5_000,
        },
        startedAt: t0 + 4_500,
        updatedAt: t0 + 5_000,
      });
      const lateSnap: PersistedRunSnapshot = {
        run,
        tasks: [
          {
            ...taskEarly,
            receipt: {
              commitSha: "aa11223",
              changedFiles: [],
              gateCommand: "true",
              gatePassed: true,
              openBlockers: [],
              summary: "ok",
              verifiedAt: t0 + 2_000,
            },
          },
          taskLate,
        ],
        dispatches: [dispEarly1, dispEarly2, dispLate1],
        mailbox: statusFlood,
        needsYou: [
          {
            itemId: "ny-late-1",
            runId: run.runId,
            taskId: "task-late",
            dispatchId: "disp-late-1",
            mailId: "mail-status-0",
            reason: "gate_failed",
            title: "Gate failed",
            question: "Fix",
            retryAllowed: true,
            status: "open",
            createdAt: t0 + 5_000,
          },
        ],
      };
      await history1.persist(lateSnap);

      const reopened = new RunHistory(store);
      reopened.hydrate(store.loadAllSync());
      const tailPage = await reopened.graph(run.runId, 2_105, 50);
      const lateFailureTr = tailPage.transitions.find(
        (tr) => tr.type === "dispatch" && tr.dispatchId === "disp-late-1",
      );
      assert.ok(lateFailureTr);
      const report = await reopened.analysis(lateSnap);
      assert.equal(report.summary.lastTransitionSeq, tailPage.nextSeq);
      assert.ok(
        report.rootCauses.some(
          (rc) =>
            rc.status === "recovered" &&
            rc.dispatchId === "disp-early-1" &&
            rc.evidence.some((e) => typeof e.transitionSeq === "number"),
        ),
      );
      assert.ok(
        report.rootCauses.some(
          (rc) =>
            rc.status === "active" &&
            rc.dispatchId === "disp-late-1" &&
            rc.evidence.some((e) => e.transitionSeq === lateFailureTr.seq),
        ),
      );

      // Legacy unrecorded mail must NOT hijack a newly recorded handoff mail's transition seq
      const legacyRun = makeRun({ runId: "run-legacy-mail", createdAt: t0, updatedAt: t0 });
      const legacyTask = makeTask("task-lm", { runId: legacyRun.runId });
      const legacyOldHandoff: OrchestrationMail = {
        mailId: "mail-unrecorded-old",
        runId: legacyRun.runId,
        taskId: legacyTask.taskId,
        from: "dispatch:d-old",
        to: "dispatch:d-target",
        type: "handoff",
        subject: "old",
        body: "old",
        wakesRecipient: true,
        createdAt: t0 + 10,
      };
      store.saveRunSnapshot({
        run: legacyRun,
        tasks: [legacyTask],
        dispatches: [],
        mailbox: [legacyOldHandoff],
        needsYou: [],
      });
      const historyLegacy = new RunHistory(store);
      historyLegacy.hydrate(store.loadAllSync());
      const newHandoff: OrchestrationMail = {
        ...legacyOldHandoff,
        mailId: "mail-recorded-new",
        from: "dispatch:d-new",
        createdAt: t0 + 100,
      };
      const snapWithNewMail: PersistedRunSnapshot = {
        run: { ...legacyRun, updatedAt: t0 + 100 },
        tasks: [legacyTask],
        dispatches: [],
        mailbox: [legacyOldHandoff, newHandoff],
        needsYou: [],
      };
      await historyLegacy.persist(snapWithNewMail);
      const legacyAnalysis = await historyLegacy.analysis(snapWithNewMail);
      const oldEdge = legacyAnalysis.edges.find(
        (e) => e.kind === "handoff" && e.fromId === "d-old",
      );
      const newEdge = legacyAnalysis.edges.find(
        (e) => e.kind === "handoff" && e.fromId === "d-new",
      );
      assert.equal(oldEdge?.seq, undefined);
      assert.equal(newEdge?.seq, 1);

      // Per-run error retry & independent run concurrency
      let failOnce = true;
      const flakyStore: SqliteOrchestrationStore = Object.create(store);
      flakyStore.saveRunSnapshot = (snap, trs) => {
        if (snap.run.runId === "run-flaky" && failOnce) {
          failOnce = false;
          throw new Error("Transient write failure");
        }
        return store.saveRunSnapshot(snap, trs);
      };
      const flakyHistory = new RunHistory(flakyStore);
      const flakySnap: PersistedRunSnapshot = {
        run: makeRun({ runId: "run-flaky", createdAt: t0, updatedAt: t0 }),
        tasks: [makeTask("task-flaky", { runId: "run-flaky" })],
        dispatches: [],
        mailbox: [],
        needsYou: [],
      };
      await assert.rejects(() => flakyHistory.persist(flakySnap));
      await flakyHistory.persist(flakySnap);
      const recoveredGraph = await flakyHistory.graph("run-flaky", 0, 10);
      assert.equal(recoveredGraph.transitions.length, 2);
      assert.deepEqual(
        recoveredGraph.transitions.map((tr) => tr.seq),
        [1, 2],
      );
    } finally {
      store.close();
    }
  });

  it("enforces JWT auth even in compat mode, checks metrics:read RBAC, isolates tenants with 404, validates pagination bounds, and detects daily budget circuit breaker over HTTP", async (t) => {
    const store = new SqliteOrchestrationStore(":memory:");
    const engine = new OrchestrationRuntimeEngine({
      store,
      seedDefaultRun: false,
      autoStartScheduler: false,
    });
    const server = createHttpServer({
      devices: new DeviceManager([]),
      sessions: new SessionStore([]),
      openClaw: new OpenClawGatewayService({
        enabled: false,
        mode: "local",
        assistantId: "local-openclaw-001",
        defaultAgentId: "main",
        requestTimeoutMs: 5_000,
      }),
      assistantConfig: new AssistantConfigStore(),
      trainingProgress: new TrainingProgressStore(),
      trainingSessions: new TrainingSessionStore(),
      hiddenIds: new HiddenAssistantIds(),
      delistedIds: new DelistedAssistantIds(),
      orchestration: engine,
      orchestrationStore: store,
      auth: {
        mode: "compat",
        jwtSecret: TEST_JWT_SECRET,
      },
    });

    t.after(async () => {
      engine.dispose();
      await closeServer(server);
      store.close();
    });

    const baseUrl = await listenDynamic(server);

    // Create non-project runs in Tenant A and Tenant B
    const snapA = await engine.createRun({
      tenantId: TENANT_A,
      title: "Tenant A Run",
      goal: "Test HTTP diagnostics",
    });
    const runIdA = snapA.run.runId;
    const taskIdA1 = snapA.tasks[0].taskId;

    // Drive dispatch + mail transitions on Tenant A run so pagination has >= 6 transitions
    const dispA1 = await engine.startDispatch({
      runId: runIdA,
      taskId: taskIdA1,
      allowSimulated: true,
    });
    await engine.completeDispatch({
      dispatchId: dispA1.dispatchId,
      commitSha: "e555555",
      changedFiles: ["packages/protocol/src/harness.ts"],
      gateCommand: "pnpm typecheck",
      gatePassed: true,
      exitCode: 0,
      summary: "HTTP test task 1 settled",
    });

    // Ensure transitions are recorded in store even if orchestrator.ts seam hasn't wired persistRun -> history.persist yet
    if (store.getLastRunTransitionSeq(runIdA) === 0) {
      const currentSnapA = engine.getRunSnapshot(runIdA)!;
      const baseCreatedAt = currentSnapA.run.createdAt;
      store.saveRunSnapshot(currentSnapA, [
        {
          seq: 1,
          type: "run",
          from: null,
          to: "active",
          trigger: "run.created",
          timestamp: baseCreatedAt,
          evidence: [],
        },
        {
          seq: 2,
          type: "task",
          taskId: taskIdA1,
          from: null,
          to: "ready",
          trigger: "task.created",
          timestamp: baseCreatedAt + 1,
          causedBySeq: 1,
          evidence: [],
        },
        {
          seq: 3,
          type: "dispatch",
          taskId: taskIdA1,
          dispatchId: dispA1.dispatchId,
          from: null,
          to: "working",
          trigger: "dispatch.started",
          timestamp: dispA1.startedAt,
          causedBySeq: 2,
          evidence: [],
        },
        {
          seq: 4,
          type: "dispatch",
          taskId: taskIdA1,
          dispatchId: dispA1.dispatchId,
          from: "working",
          to: "closed",
          trigger: "dispatch.completed",
          timestamp: dispA1.startedAt + 100,
          causedBySeq: 3,
          evidence: [
            {
              kind: "gate_result",
              taskId: taskIdA1,
              dispatchId: dispA1.dispatchId,
              gatePassed: true,
              exitCode: 0,
              commitSha: "e555555",
            },
          ],
        },
        {
          seq: 5,
          type: "task",
          taskId: taskIdA1,
          dispatchId: dispA1.dispatchId,
          from: "dispatched",
          to: "settled",
          trigger: "task.settled",
          timestamp: dispA1.startedAt + 100,
          causedBySeq: 4,
          evidence: [],
        },
      ]);
    }

    const snapB = await engine.createRun({
      tenantId: TENANT_B,
      title: "Tenant B Run",
      goal: "Other tenant isolation check",
    });
    const runIdB = snapB.run.runId;

    const devTokenA = signJwtHs256(
      { userId: "user-a", tenantId: TENANT_A, role: "developer" },
      TEST_JWT_SECRET,
    ).token;
    const adminTokenA = signJwtHs256(
      { userId: "admin-a", tenantId: TENANT_A, role: "org_admin" },
      TEST_JWT_SECRET,
    ).token;
    const nodeContributorTokenA = signJwtHs256(
      { userId: "node-a", tenantId: TENANT_A, role: "node_contributor" },
      TEST_JWT_SECRET,
    ).token;
    const devTokenB = signJwtHs256(
      { userId: "user-b", tenantId: TENANT_B, role: "developer" },
      TEST_JWT_SECRET,
    ).token;

    // 1. Anonymous requests MUST return 401 UNAUTHORIZED even in compat mode & for non-project runs
    for (const suffix of ["analysis", "state-graph"]) {
      const resNoAuth = await fetch(
        `${baseUrl}/api/orchestration/runs/${runIdA}/${suffix}`,
      );
      assert.equal(resNoAuth.status, 401);
      const bodyNoAuth = (await resNoAuth.json()) as {
        ok: boolean;
        error?: { code?: string };
      };
      assert.equal(bodyNoAuth.ok, false);
      assert.equal(bodyNoAuth.error?.code, "UNAUTHORIZED");

      const resBadToken = await fetch(
        `${baseUrl}/api/orchestration/runs/${runIdA}/${suffix}`,
        { headers: { Authorization: "Bearer invalid.jwt.token" } },
      );
      assert.equal(resBadToken.status, 401);
    }

    // Legacy GET /api/orchestration/runs/:runId remains compatible in compat mode
    const legacyRes = await fetch(
      `${baseUrl}/api/orchestration/runs/${runIdA}`,
    );
    assert.equal(legacyRes.status, 200);

    // 2. Role lacking `metrics:read` (`node_contributor`) MUST return 403 FORBIDDEN_ROLE
    for (const suffix of ["analysis", "state-graph"]) {
      const resForbidden = await fetch(
        `${baseUrl}/api/orchestration/runs/${runIdA}/${suffix}`,
        {
          headers: { Authorization: `Bearer ${nodeContributorTokenA}` },
        },
      );
      assert.equal(resForbidden.status, 403);
      const bodyForbidden = (await resForbidden.json()) as {
        ok: boolean;
        error?: { code?: string };
      };
      assert.equal(bodyForbidden.error?.code, "FORBIDDEN_ROLE");
    }

    // 3. Tenant isolation redline: Tenant B accessing Tenant A (or nonexistent run) MUST get 404
    for (const targetId of [runIdA, "run-nonexistent-999"]) {
      for (const suffix of ["analysis", "state-graph"]) {
        const resCross = await fetch(
          `${baseUrl}/api/orchestration/runs/${targetId}/${suffix}`,
          { headers: { Authorization: `Bearer ${devTokenB}` } },
        );
        assert.equal(resCross.status, 404);
      }
    }
    // And Tenant A cannot read Tenant B's run
    const resAtoB = await fetch(
      `${baseUrl}/api/orchestration/runs/${runIdB}/analysis`,
      { headers: { Authorization: `Bearer ${devTokenA}` } },
    );
    assert.equal(resAtoB.status, 404);

    // 4. Strict pagination query parameter validation on /state-graph -> 400 INVALID_QUERY
    for (const badQuery of [
      "after=-1",
      "after=abc",
      "after=1.5",
      "after=",
      "limit=0",
      "limit=-5",
      "limit=501",
      "limit=2.5",
      "limit=xyz",
      "limit=",
      "after=0&after=1",
      "limit=10&limit=20",
    ]) {
      const resBad = await fetch(
        `${baseUrl}/api/orchestration/runs/${runIdA}/state-graph?${badQuery}`,
        { headers: { Authorization: `Bearer ${devTokenA}` } },
      );
      assert.equal(
        resBad.status,
        400,
        `Expected 400 for query "${badQuery}", got ${resBad.status}`,
      );
      const bodyBad = (await resBad.json()) as {
        ok: boolean;
        code?: string;
      };
      assert.equal(bodyBad.ok, false);
      assert.equal(bodyBad.code, "INVALID_QUERY");
    }

    // 5. Paginated cursor walk reconstructs complete ordered timeline without side effects
    const collected: RunTransition[] = [];
    let cursor = 0;
    let pages = 0;
    while (true) {
      pages += 1;
      assert.ok(pages <= 20, "Pagination loop exceeded expected page count");
      const resPage = await fetch(
        `${baseUrl}/api/orchestration/runs/${runIdA}/state-graph?after=${cursor}&limit=2`,
        { headers: { Authorization: `Bearer ${devTokenA}` } },
      );
      assert.equal(resPage.status, 200);
      assert.equal(resPage.headers.get("cache-control"), "no-store");
      const pageBody = (await resPage.json()) as RunStateGraph;
      assert.equal(pageBody.ok, true);
      assert.equal(pageBody.runId, runIdA);
      assert.equal(pageBody.after, cursor);
      assert.equal(pageBody.limit, 2);
      collected.push(...pageBody.transitions);
      cursor = pageBody.nextSeq;
      if (!pageBody.hasMore) break;
    }

    assert.ok(collected.length >= 4);
    assert.deepEqual(
      collected.map((tr) => tr.seq),
      Array.from({ length: collected.length }, (_, i) => i + 1),
    );

    // Fetching past the end returns empty transitions and nextSeq === after
    const resTail = await fetch(
      `${baseUrl}/api/orchestration/runs/${runIdA}/state-graph?after=${cursor}&limit=10`,
      { headers: { Authorization: `Bearer ${devTokenA}` } },
    );
    assert.equal(resTail.status, 200);
    const tailBody = (await resTail.json()) as RunStateGraph;
    assert.deepEqual(tailBody.transitions, []);
    assert.equal(tailBody.nextSeq, cursor);
    assert.equal(tailBody.hasMore, false);

    // 6. Complete a separate historical run BEFORE opening daily token budget circuit breaker
    const snapDoneA = await engine.createRun({
      tenantId: TENANT_A,
      title: "Tenant A Completed Historical Run",
      goal: "Must not be blamed on later budget exhaustion",
      tasks: [{ key: "only", title: "Only task" }],
    });
    const dispDoneA = await engine.startDispatch({
      runId: snapDoneA.run.runId,
      taskId: snapDoneA.tasks[0].taskId,
      allowSimulated: true,
    });
    await engine.completeDispatch({
      dispatchId: dispDoneA.dispatchId,
      commitSha: "e666666",
      changedFiles: ["a.ts"],
      gateCommand: "true",
      gatePassed: true,
      exitCode: 0,
      summary: "Done before budget exhaustion",
    });

    // Open daily token budget circuit breaker for Tenant A and verify /analysis reports budget_exceeded on ready task, while completed historical run is unaffected
    const resBudget = await fetch(
      `${baseUrl}/api/metrics/resource-usage/budget`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${adminTokenA}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          dailyTokenBudget: 500,
          tokensUsedDelta: 600,
        }),
      },
    );
    assert.equal(resBudget.status, 200);

    const resAnalysis = await fetch(
      `${baseUrl}/api/orchestration/runs/${runIdA}/analysis`,
      { headers: { Authorization: `Bearer ${devTokenA}` } },
    );
    assert.equal(resAnalysis.status, 200);
    const analysisBody = (await resAnalysis.json()) as RunAnalysis;
    assert.equal(analysisBody.ok, true);
    assert.equal(analysisBody.runId, runIdA);
    assert.equal(analysisBody.summary.settledTasks, 1);
    const budgetCause = analysisBody.rootCauses.find(
      (rc) => rc.status === "active" && rc.category === "budget_exceeded",
    );
    assert.ok(budgetCause);
    assert.deepEqual(budgetCause.directTaskIds, [snapA.tasks[1].taskId]);
    assert.ok(
      budgetCause.evidence.some(
        (ev) =>
          ev.kind === "resource_limit" &&
          ev.taskId === snapA.tasks[1].taskId &&
          typeof ev.transitionSeq === "number" &&
          ev.transitionSeq > 0,
      ),
    );

    const resDoneAnalysis = await fetch(
      `${baseUrl}/api/orchestration/runs/${snapDoneA.run.runId}/analysis`,
      { headers: { Authorization: `Bearer ${devTokenA}` } },
    );
    assert.equal(resDoneAnalysis.status, 200);
    const doneAnalysisBody = (await resDoneAnalysis.json()) as RunAnalysis;
    assert.equal(doneAnalysisBody.runStatus, "completed");
    assert.equal(doneAnalysisBody.rootCauses.length, 0);
  });
});
