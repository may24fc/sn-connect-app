import { logActivity } from '@/lib/audit';
import { createNotification, getUserDisplayName } from '@/lib/notifications/create-notification';
import { taskUpdateSchema } from '@/lib/schemas/task.schema';
import {
  canAssignUser,
  canManageProject,
  isGlobalWorkManager,
} from '@/lib/work-management/permissions';
import { type NextRequest, NextResponse } from 'next/server';
import {
  TASK_ASSIGNER_ROLE,
  attachTaskPeople,
  getTaskAuthedContext,
  getTaskWriteErrorMessage,
  validateTaskAssignee,
  validateTaskProjectLink,
} from '../_lib';

/**
 * GET /api/tasks/[id]
 * Get task details
 */
export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const auth = await getTaskAuthedContext();

    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    const { supabase, supabaseAdmin } = auth.context;

    const { data: task, error } = await supabase
      .from('tasks')
      .select('*')
      .eq('id', id)
      .is('deleted_at', null)
      .single();

    if (error || !task) {
      return NextResponse.json({ error: 'Task not found' }, { status: 404 });
    }

    const [taskWithPeople] = await attachTaskPeople(supabaseAdmin, [task]);

    return NextResponse.json({ data: taskWithPeople });
  } catch (error) {
    console.error('Unexpected error in GET /api/tasks/[id]:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * PATCH /api/tasks/[id]
 * Update task
 */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const auth = await getTaskAuthedContext();

    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    const { supabase, supabaseAdmin, user, role } = auth.context;

    const body = await request.json().catch(() => null);
    const parsed = taskUpdateSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid request body', details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const { data: authorizationTask } = await supabaseAdmin
      .from('tasks')
      .select('assigned_to, assigned_by, blocked_reason, project_id')
      .eq('id', id)
      .is('deleted_at', null)
      .maybeSingle();
    if (!authorizationTask) {
      return NextResponse.json({ error: 'Task not found' }, { status: 404 });
    }
    const hasDepartmentAuthority = isGlobalWorkManager(role)
      ? true
      : authorizationTask.assigned_to
        ? await canAssignUser(
          supabaseAdmin,
          user.id,
          role,
          authorizationTask.assigned_to,
          authorizationTask.project_id
        )
        : authorizationTask.project_id
          ? await canManageProject(supabaseAdmin, authorizationTask.project_id, user.id, role)
          : false;
    if (
      !hasDepartmentAuthority &&
      authorizationTask.assigned_to !== user.id &&
      authorizationTask.assigned_by !== user.id
    ) {
      return NextResponse.json({ error: 'Task update access denied' }, { status: 403 });
    }

    const orderedTaskIds = parsed.data.orderedTaskIds;
    if (orderedTaskIds) {
      const uniqueTaskIds = new Set(orderedTaskIds);
      if (
        !parsed.data.status ||
        uniqueTaskIds.size !== orderedTaskIds.length ||
        !uniqueTaskIds.has(id)
      ) {
        return NextResponse.json({ error: 'Invalid task order' }, { status: 400 });
      }

      const { data: orderedTasks, error: orderedTasksError } = await supabaseAdmin
        .from('tasks')
        .select('id, status, assigned_to, assigned_by')
        .in('id', orderedTaskIds)
        .is('deleted_at', null);
      if (orderedTasksError || orderedTasks?.length !== orderedTaskIds.length) {
        return NextResponse.json({ error: 'Could not validate task order' }, { status: 400 });
      }

      const canReorderEveryTask = orderedTasks.every(
        (task) =>
          task.id === id ||
          ((task.status === parsed.data.status || task.id === id) &&
            (role === TASK_ASSIGNER_ROLE ||
              role === 'admin' ||
              task.assigned_to === user.id ||
              task.assigned_by === user.id))
      );
      if (!canReorderEveryTask) {
        return NextResponse.json({ error: 'Task reorder access denied' }, { status: 403 });
      }
    }

    const updates: Record<string, string | number | Array<string> | null> = {};

    if (parsed.data.title !== undefined) updates.title = parsed.data.title;
    if (parsed.data.description !== undefined) {
      updates.description = parsed.data.description || null;
    }
    if (parsed.data.assignedTo !== undefined) {
      if (!hasDepartmentAuthority) {
        return NextResponse.json({ error: 'Task reassignment access denied' }, { status: 403 });
      }
      if (
        parsed.data.assignedTo &&
        !(await canAssignUser(
          supabaseAdmin,
          user.id,
          role,
          parsed.data.assignedTo,
          authorizationTask.project_id
        ))
      ) {
        return NextResponse.json(
          { error: 'You can only reassign work to eligible members of a department you lead' },
          { status: 403 }
        );
      }

      if (parsed.data.assignedTo) {
        const assigneeValidation = await validateTaskAssignee(supabase, parsed.data.assignedTo);
        if (!assigneeValidation.ok) {
          return NextResponse.json(
            { error: assigneeValidation.error },
            { status: assigneeValidation.status }
          );
        }
      }

      updates.assigned_to = parsed.data.assignedTo || null;
      updates.assigned_by = user.id;
    }
    if (parsed.data.priority !== undefined) updates.priority = parsed.data.priority;
    if (parsed.data.status !== undefined) updates.status = parsed.data.status;
    if (orderedTaskIds) updates.position = orderedTaskIds.indexOf(id);
    if (parsed.data.blockedReason !== undefined) {
      updates.blocked_reason = parsed.data.blockedReason || null;
    }
    if (
      parsed.data.status === 'blocked' &&
      !parsed.data.blockedReason?.trim() &&
      !authorizationTask.blocked_reason
    ) {
      return NextResponse.json(
        { error: 'Add a short reason when blocking a task' },
        { status: 400 }
      );
    }
    if (parsed.data.status && parsed.data.status !== 'blocked') updates.blocked_reason = null;
    if (parsed.data.category !== undefined) updates.category = parsed.data.category || null;
    if (parsed.data.tags !== undefined) updates.tags = parsed.data.tags;
    if (parsed.data.dueDate !== undefined) {
      updates.due_date = parsed.data.dueDate || null;
    }
    if (parsed.data.projectId !== undefined || parsed.data.milestoneId !== undefined) {
      const { data: existingLink } = await supabaseAdmin
        .from('tasks')
        .select('project_id, milestone_id')
        .eq('id', id)
        .is('deleted_at', null)
        .maybeSingle();
      const projectId =
        parsed.data.projectId !== undefined
          ? parsed.data.projectId
          : (existingLink?.project_id ?? null);
      const milestoneId =
        parsed.data.milestoneId !== undefined
          ? parsed.data.milestoneId
          : (existingLink?.milestone_id ?? null);
      const projectLinkValidation = await validateTaskProjectLink(
        supabaseAdmin,
        projectId ?? null,
        milestoneId ?? null,
        user.id,
        role
      );
      if (!projectLinkValidation.ok) {
        return NextResponse.json(
          { error: projectLinkValidation.error },
          { status: projectLinkValidation.status }
        );
      }
      updates.project_id = projectId ?? null;
      updates.milestone_id = milestoneId ?? null;
    }

    if (parsed.data.status === 'completed') {
      updates.completed_at = new Date().toISOString();
    } else if (parsed.data.status) {
      updates.completed_at = null;
    }

    // Fetch existing task data before update for comparison
    const { data: existingTask } = await supabase
      .from('tasks')
      .select('title, status, assigned_to, assigned_by')
      .eq('id', id)
      .is('deleted_at', null)
      .single();

    if (orderedTaskIds) {
      const movedTaskIndex = orderedTaskIds.indexOf(id);
      const reorderResults = await Promise.all(
        orderedTaskIds
          .filter((taskId) => taskId !== id)
          .map((taskId, index) => {
            const position = index >= movedTaskIndex ? index + 1 : index;
            return supabaseAdmin
              .from('tasks')
              .update({ position })
              .eq('id', taskId)
              .is('deleted_at', null);
          })
      );
      if (reorderResults.some((result) => result.error)) {
        console.error(
          'Error reordering tasks:',
          reorderResults.find((result) => result.error)?.error
        );
        return NextResponse.json({ error: 'Could not save task order' }, { status: 500 });
      }
    }

    const { data, error } = await supabase
      .from('tasks')
      .update(updates)
      .eq('id', id)
      .is('deleted_at', null)
      .select('*')
      .single();

    if (error || !data) {
      console.error('Error updating task:', error);
      return NextResponse.json(
        { error: getTaskWriteErrorMessage(error) },
        { status: error?.code === '42501' ? 403 : 500 }
      );
    }

    // Send notifications based on what changed
    const updaterName = await getUserDisplayName(user.id);
    const taskTitle = data.title;

    // If task was re-assigned to a new person, notify the new assignee
    if (parsed.data.assignedTo && parsed.data.assignedTo !== existingTask?.assigned_to) {
      createNotification({
        userId: parsed.data.assignedTo,
        type: 'task_assigned',
        title: 'Task Assigned to You',
        message: `${updaterName} assigned you a task: "${taskTitle}"`,
        link: '/tasks',
        metadata: { taskId: id, assignedBy: user.id },
      });
    }

    // If status changed, notify relevant parties
    if (parsed.data.status && parsed.data.status !== existingTask?.status) {
      const statusLabels: Record<string, string> = {
        pending: 'Pending',
        in_progress: 'In Progress',
        completed: 'Completed',
        blocked: 'Blocked',
        cancelled: 'Cancelled',
      };
      const statusLabel = statusLabels[parsed.data.status] ?? parsed.data.status;

      // If an employee/associate updated the status, notify the assigner (admin)
      if (role !== TASK_ASSIGNER_ROLE && role !== 'admin' && data.assigned_by) {
        createNotification({
          userId: data.assigned_by,
          type: parsed.data.status === 'completed' ? 'system' : 'system',
          title: parsed.data.status === 'completed' ? 'Task Completed' : 'Task Status Updated',
          message: `${updaterName} updated "${taskTitle}" to ${statusLabel}`,
          link: `/super-admin/tasks/${id}`,
          metadata: { taskId: id, newStatus: parsed.data.status },
        });
      }

      // If admin updated the status, notify the assignee
      if (
        (role === TASK_ASSIGNER_ROLE || role === 'admin') &&
        data.assigned_to &&
        data.assigned_to !== user.id
      ) {
        createNotification({
          userId: data.assigned_to,
          type: 'system',
          title: 'Task Status Updated',
          message: `${updaterName} updated "${taskTitle}" to ${statusLabel}`,
          link: '/tasks',
          metadata: { taskId: id, newStatus: parsed.data.status },
        });
      }
    }

    logActivity(supabase, {
      userId: user.id,
      action: 'update_task',
      tableName: 'tasks',
      recordId: id,
      metadata: { title: data.title, status: data.status },
    });

    const [taskWithPeople] = await attachTaskPeople(supabaseAdmin, [data]);

    return NextResponse.json({ data: taskWithPeople });
  } catch (error) {
    console.error('Unexpected error in PATCH /api/tasks/[id]:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * DELETE /api/tasks/[id]
 * Soft delete task
 */
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const auth = await getTaskAuthedContext();

    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    const { supabaseAdmin, user, role } = auth.context;

    const { data: existingTask, error: existingTaskError } = await supabaseAdmin
      .from('tasks')
      .select('id, assigned_by')
      .eq('id', id)
      .is('deleted_at', null)
      .maybeSingle();

    if (existingTaskError) {
      console.error('Error loading task for deletion:', existingTaskError);
      return NextResponse.json({ error: 'Failed to delete task' }, { status: 500 });
    }

    if (!existingTask) {
      return NextResponse.json({ error: 'Task not found' }, { status: 404 });
    }

    const canDelete =
      existingTask.assigned_by === user.id || role === 'admin' || role === TASK_ASSIGNER_ROLE;

    if (!canDelete) {
      return NextResponse.json(
        { error: 'Only task assigners or admins can delete tasks' },
        { status: 403 }
      );
    }

    const { error } = await supabaseAdmin
      .from('tasks')
      .update({ deleted_at: new Date().toISOString() })
      .eq('id', id)
      .is('deleted_at', null);

    if (error) {
      console.error('Error deleting task:', error);
      return NextResponse.json({ error: getTaskWriteErrorMessage(error) }, { status: 500 });
    }

    logActivity(supabaseAdmin, {
      userId: user.id,
      action: 'delete_task',
      tableName: 'tasks',
      recordId: id,
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Unexpected error in DELETE /api/tasks/[id]:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
