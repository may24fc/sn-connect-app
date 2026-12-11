import { requestInvalidate, rollbackOrRefetch } from '@/lib/mutation-helpers';
import { queryKeys } from '@/lib/query-keys';
import type { TaskUpdateInput } from '@/lib/schemas/task.schema';
import {
  type QueryClient,
  type QueryKey,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query';
import { useRef } from 'react';
import type { TaskRecord } from './useTasks';

/**
 * Cache keys every task update touches (`meta.affects`). The Work Tracker key is
 * shared with project checklist mutations, so the two coordinate (B3). Project
 * progress and health are server-computed from child tasks.
 */
export const TASK_AFFECTS: Array<QueryKey> = [
  queryKeys.tasks.all,
  queryKeys.workTracker.all,
  queryKeys.projects.all,
  queryKeys.adminProjects.all,
];

interface TaskMutationContext {
  previousTaskLists: Array<[ReadonlyArray<unknown>, unknown]>;
  previousTask: unknown;
  previousWorkTracker: Array<[ReadonlyArray<unknown>, unknown]>;
}

async function applyOptimisticTaskUpdate(
  queryClient: QueryClient,
  taskId: string,
  payload: TaskUpdateInput
): Promise<TaskMutationContext> {
  await queryClient.cancelQueries({ queryKey: queryKeys.tasks.all });
  await queryClient.cancelQueries({ queryKey: queryKeys.workTracker.all });

  const previousTaskLists = queryClient.getQueriesData({
    queryKey: queryKeys.tasks.lists(),
  });
  const previousTask = queryClient.getQueryData(queryKeys.tasks.detail(taskId));
  const previousWorkTracker = queryClient.getQueriesData({
    queryKey: queryKeys.workTracker.all,
  });
  const updatedAt = new Date().toISOString();
  const taskPatch = {
    ...(payload.title !== undefined ? { title: payload.title } : {}),
    ...(payload.description !== undefined ? { description: payload.description } : {}),
    ...(payload.status !== undefined ? { status: payload.status } : {}),
    ...(payload.priority !== undefined ? { priority: payload.priority } : {}),
    ...(payload.dueDate !== undefined ? { due_date: payload.dueDate } : {}),
    ...(payload.projectId !== undefined ? { project_id: payload.projectId } : {}),
    ...(payload.milestoneId !== undefined ? { milestone_id: payload.milestoneId } : {}),
    ...(payload.blockedReason !== undefined ? { blocked_reason: payload.blockedReason } : {}),
  };
  const orderedPositionByTaskId = new Map(
    (payload.orderedTaskIds ?? []).map((orderedTaskId, index) => [orderedTaskId, index])
  );

  queryClient.setQueryData(queryKeys.tasks.detail(taskId), (old: any) => {
    if (!old?.data) return old;
    return { ...old, data: { ...old.data, ...taskPatch, updated_at: updatedAt } };
  });

  queryClient.setQueriesData({ queryKey: queryKeys.tasks.lists() }, (old: any) => {
    if (!old?.data || !Array.isArray(old.data)) return old;
    return {
      ...old,
      data: old.data.map((task: TaskRecord) => {
        const position = orderedPositionByTaskId.get(task.id);
        return {
          ...task,
          ...(task.id === taskId ? { ...taskPatch, updated_at: updatedAt } : {}),
          ...(position !== undefined ? { position } : {}),
        };
      }),
    };
  });

  queryClient.setQueriesData({ queryKey: queryKeys.workTracker.all }, (old: any) => {
    if (!old) return old;
    const patchPerson = (person: any) => {
      if (!person?.items) return person;
      const items = person.items.map((item: any) =>
        item.source === 'task' && item.id === taskId
          ? {
              ...item,
              ...(payload.title !== undefined ? { title: payload.title } : {}),
              ...(payload.description !== undefined ? { description: payload.description } : {}),
              ...(payload.status !== undefined ? { status: payload.status } : {}),
              ...(payload.priority !== undefined ? { priority: payload.priority } : {}),
              ...(payload.dueDate !== undefined ? { dueDate: payload.dueDate } : {}),
              ...(payload.projectId !== undefined ? { projectId: payload.projectId } : {}),
              ...(payload.blockedReason !== undefined
                ? { blockedReason: payload.blockedReason }
                : {}),
              updatedAt,
            }
          : item
      );
      const tasks = items.filter((item: any) => item.source === 'task');
      return {
        ...person,
        items,
        openTaskCount: tasks.filter((item: any) =>
          ['pending', 'in_progress', 'blocked'].includes(item.status)
        ).length,
        blockedCount: tasks.filter((item: any) => item.status === 'blocked').length,
      };
    };
    return {
      ...old,
      ...(old.person ? { person: patchPerson(old.person) } : {}),
      ...(old.people ? { people: old.people.map(patchPerson) } : {}),
    };
  });

  return { previousTaskLists, previousTask, previousWorkTracker };
}

function rollbackOptimisticTaskUpdate(
  queryClient: QueryClient,
  taskId: string,
  context: TaskMutationContext | undefined
): void {
  if (!context) return;
  rollbackOrRefetch(queryClient, TASK_AFFECTS, () => {
    for (const [key, data] of context.previousTaskLists) {
      queryClient.setQueryData(key, data);
    }
    if (context.previousTask !== undefined) {
      queryClient.setQueryData(queryKeys.tasks.detail(taskId), context.previousTask);
    }
    for (const [key, data] of context.previousWorkTracker) {
      queryClient.setQueryData(key, data);
    }
  });
}

/** Keys reconciled once no overlapping mutation is pending. */
function taskReconcileKeys(taskId: string): Array<QueryKey> {
  return [
    queryKeys.tasks.all,
    queryKeys.workTracker.all,
    queryKeys.tasks.detail(taskId),
    // Project progress and health are server-computed from all child tasks.
    queryKeys.projects.all,
    queryKeys.adminProjects.all,
  ];
}

export function useUpdateTask(taskId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    meta: { affects: TASK_AFFECTS },
    mutationFn: async (payload: TaskUpdateInput): Promise<{ data: TaskRecord }> => {
      const response = await fetch(`/api/tasks/${taskId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to update task');
      }

      return response.json();
    },
    onMutate: (payload) => applyOptimisticTaskUpdate(queryClient, taskId, payload),
    onError: (_err, _payload, context) => {
      rollbackOptimisticTaskUpdate(queryClient, taskId, context);
    },
    onSettled: () => {
      requestInvalidate(queryClient, taskReconcileKeys(taskId));
    },
  });
}

export function useUpdateTaskStatus() {
  const queryClient = useQueryClient();
  const taskQueues = useRef(new Map<string, Promise<void>>());
  const latestMutationByTask = useRef(new Map<string, number>());

  return useMutation({
    meta: { affects: TASK_AFFECTS },
    mutationFn: async ({
      taskId,
      status,
      blockedReason,
      orderedTaskIds,
    }: {
      taskId: string;
      status: TaskRecord['status'];
      blockedReason?: string | null | undefined;
      orderedTaskIds?: Array<string> | undefined;
    }): Promise<{ data: TaskRecord }> => {
      const previousRequest = taskQueues.current.get(taskId) ?? Promise.resolve();
      const request = previousRequest
        .catch(() => undefined)
        .then(async () => {
          const response = await fetch(`/api/tasks/${taskId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status, blockedReason, orderedTaskIds }),
          });

          if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || 'Failed to update task');
          }

          return response.json() as Promise<{ data: TaskRecord }>;
        });
      const settledRequest = request.then(
        () => undefined,
        () => undefined
      );
      taskQueues.current.set(taskId, settledRequest);

      return request.finally(() => {
        if (taskQueues.current.get(taskId) === settledRequest) {
          taskQueues.current.delete(taskId);
        }
      });
    },
    onMutate: async ({ taskId, status, blockedReason, orderedTaskIds }) => {
      const mutationVersion = (latestMutationByTask.current.get(taskId) ?? 0) + 1;
      latestMutationByTask.current.set(taskId, mutationVersion);
      const context = await applyOptimisticTaskUpdate(queryClient, taskId, {
        status,
        blockedReason,
        orderedTaskIds,
      });
      return { ...context, mutationVersion };
    },
    onError: (_error, { taskId }, context) => {
      // A superseded move never rolls back: the newer move for this card owns its state.
      if (context?.mutationVersion === latestMutationByTask.current.get(taskId)) {
        rollbackOptimisticTaskUpdate(queryClient, taskId, context);
      }
    },
    onSettled: (_data, _error, { taskId }, context) => {
      const latest = context?.mutationVersion === latestMutationByTask.current.get(taskId);
      if (latest) latestMutationByTask.current.delete(taskId);
      // Only the latest move for a card requests its reconcile; the coordinator drains
      // it once no overlapping mutation is pending, whichever move settles last.
      requestInvalidate(queryClient, latest ? taskReconcileKeys(taskId) : []);
    },
  });
}
