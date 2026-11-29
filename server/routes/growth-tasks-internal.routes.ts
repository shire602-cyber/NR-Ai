/**
 * Growth (C3) internal routes: NR platform staff only. Accountable acquisition tasks (owner, due date,
 * retry state, append-only completion record). Nothing here sends a message.
 *
 *   GET  /api/internal/growth/tasks                     list; ?owner ?kind ?status ?due=today|overdue
 *   POST /api/internal/growth/tasks/run                 run the generators now; returns counts
 *   GET  /api/internal/growth/tasks/:taskId             task plus its events
 *   POST /api/internal/growth/tasks/:taskId/assign
 *   POST /api/internal/growth/tasks/:taskId/start
 *   POST /api/internal/growth/tasks/:taskId/complete    outcome and note required
 *   POST /api/internal/growth/tasks/:taskId/cancel      reason required
 *
 * Gate: authMiddleware + adminMiddleware (platform admin). Anonymous gets 401, customer roles 403.
 */
import type { Express, Request, Response } from "express";
import { Router } from "express";
import { z } from "zod";
import { adminMiddleware, authMiddleware } from "../middleware/auth";
import { asyncHandler } from "../middleware/errorHandler";
import { strictBody } from "../http/strict-body";
import { parsedBody } from "../http/parsed-body";
import { DomainError } from "../errors";
import {
  taskAssignSchema,
  taskCancelSchema,
  taskCompleteSchema,
  taskListQuerySchema,
  taskRunSchema,
  taskStartSchema,
  type TaskAssignInput,
  type TaskCancelInput,
  type TaskCompleteInput,
} from "../../shared/validators/growth-tasks";
import { recordAudit } from "../services/audit.service";
import {
  assignTask,
  cancelTask,
  completeTask,
  getTaskDetail,
  listTasks,
  startTask,
} from "../services/growth/tasks";
import { GeneratorBusyError, runGrowthTaskGenerators } from "../services/growth/task-generator";

const idParam = z.string().uuid();

function taskId(req: Request): string {
  const parsed = idParam.safeParse(req.params.taskId);
  if (!parsed.success) throw new DomainError("INVALID_ID", 400, { parameter: "taskId" });
  return parsed.data;
}

export function registerGrowthTaskInternalRoutes(app: Express): void {
  const router = Router();
  router.use("/internal/growth/tasks", authMiddleware, adminMiddleware);

  router.get(
    "/internal/growth/tasks",
    asyncHandler(async (req: Request, res: Response) => {
      const parsed = taskListQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new DomainError("VALIDATION_ERROR", 400, parsed.error.flatten(), "Invalid query");
      }
      res.json(await listTasks(parsed.data));
    })
  );

  router.post(
    "/internal/growth/tasks/run",
    strictBody(taskRunSchema),
    asyncHandler(async (req: Request, res: Response) => {
      let result;
      try {
        result = await runGrowthTaskGenerators();
      } catch (err) {
        if (err instanceof GeneratorBusyError) {
          throw new DomainError("GROWTH_TASK_RUN_IN_PROGRESS", 409, undefined, err.message);
        }
        throw err;
      }
      await recordAudit({
        userId: req.user!.id,
        action: "growth.task_run",
        entityType: "growth_task",
        entityId: null,
        after: { ...result },
        req,
      });
      res.json(result);
    })
  );

  router.get(
    "/internal/growth/tasks/:taskId",
    asyncHandler(async (req: Request, res: Response) => {
      res.json(await getTaskDetail(taskId(req)));
    })
  );

  router.post(
    "/internal/growth/tasks/:taskId/assign",
    strictBody(taskAssignSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const id = taskId(req);
      const body = parsedBody<TaskAssignInput>(req);
      const task = await assignTask(id, body.ownerUserId, req.user!.id);
      await recordAudit({
        userId: req.user!.id,
        action: "growth.task_assign",
        entityType: "growth_task",
        entityId: id,
        after: { ownerUserId: task.ownerUserId },
        req,
      });
      res.json(task);
    })
  );

  router.post(
    "/internal/growth/tasks/:taskId/start",
    strictBody(taskStartSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const id = taskId(req);
      const task = await startTask(id, req.user!.id);
      await recordAudit({
        userId: req.user!.id,
        action: "growth.task_start",
        entityType: "growth_task",
        entityId: id,
        after: { status: task.status, ownerUserId: task.ownerUserId },
        req,
      });
      res.json(task);
    })
  );

  router.post(
    "/internal/growth/tasks/:taskId/complete",
    strictBody(taskCompleteSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const id = taskId(req);
      const body = parsedBody<TaskCompleteInput>(req);
      const task = await completeTask(id, body, req.user!.id);
      await recordAudit({
        userId: req.user!.id,
        action: "growth.task_complete",
        entityType: "growth_task",
        entityId: id,
        after: { outcome: body.outcome },
        req,
      });
      res.json(task);
    })
  );

  router.post(
    "/internal/growth/tasks/:taskId/cancel",
    strictBody(taskCancelSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const id = taskId(req);
      const body = parsedBody<TaskCancelInput>(req);
      const task = await cancelTask(id, body.reason, req.user!.id);
      await recordAudit({
        userId: req.user!.id,
        action: "growth.task_cancel",
        entityType: "growth_task",
        entityId: id,
        after: { reason: body.reason },
        req,
      });
      res.json(task);
    })
  );

  app.use("/api", router);
}
