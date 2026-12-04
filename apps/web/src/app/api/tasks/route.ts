import { parsePagination } from '@/lib/api/pagination';
import { buildIlikeAnyFilter } from '@/lib/api/postgrest-filter';
import { logActivity } from '@/lib/audit';
import { createNotification, getUserDisplayName } from '@/lib/notifications/create-notification';
import { taskCreateSchema } from '@/lib/schemas/task.schema';
import {
  canAssignUser,
  getManagedMemberIds,
  getWorkManagementScope,
} from '@/lib/work-management/permissions';
import { type NextRequest, NextResponse } from 'next/server';
import {
  attachTaskPeople,
  getTaskAuthedContext,
  getTaskWriteErrorMessage,
  validateTaskAssignee,
  validateTaskProjectLink,
} from './_lib';

interface TaskRow {
  id: string;
  title: string;
  description: string | null;
  assigned_to: string | null;
  assigned_by: string;
  priority: 'low' | 'medium' | 'high' | 'urgent';
  status: 'pending' | 'in_progress' | 'blocked' | 'completed' | 'cancelled';
  category:
    | 'launch'
    | 'optimization'
    | 'maintenance'
    | 'research'
    | 'administrative'
    | 'other'
    | null;
  tags: Array<string> | null;
  due_date: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  deleted_at: string | null;
  project_id: string | null;
  milestone_id: string | null;
  blocked_reason: string | null;
  position: number;
}

/**
 * GET /api/tasks
 * List tasks with filters and pagination
 */
export async function GET(request: NextRequest) {
  try {
    const auth = await getTaskAuthedContext();

    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    const { supabaseAdmin, user, role } = auth.context;

    const searchParams = request.nextUrl.searchParams;
    const search = searchParams.get('search') || '';
    const status = searchParams.get('status') || '';
    const excludeCancelled = searchParams.get('excludeCancelled') === 'true';
    const priority = searchParams.get('priority') || '';
    const category = searchParams.get('category') || '';
    const tags = (searchParams.get('tags') || '')
      .split(',')
      .map((tag) => tag.trim())
      .filter(Boolean);
    const assigneeId = searchParams.get('assigneeId') || '';
    const projectId = searchParams.get('projectId') || '';
    const milestoneId = searchParams.get('milestoneId') || '';
    const pagination = parsePagination(searchParams, 10);
    if (!pagination) return NextResponse.json({ error: 'Invalid pagination' }, { status: 400 });
    const { page, pageSize } = pagination;

    // Use admin client to bypass RLS cross-table subquery failures.
    // Auth is already validated above via getTaskAuthedContext().
    let query = supabaseAdmin
      .from('tasks')
      .select('*', { count: 'exact' })
      .is('deleted_at', null)
      .order('created_at', { ascending: false });

    // The admin client bypasses RLS, so visibility must be enforced here.
    // Global managers see all tasks; department leads see only their department; members see self.
    const managedMemberIds = await getManagedMemberIds(supabaseAdmin, user.id, role);
    if (managedMemberIds !== null) {
      const visibleAssigneeIds = managedMemberIds.length > 0 ? managedMemberIds : [user.id];
      query =
        visibleAssigneeIds.length === 1
          ? query.eq('assigned_to', visibleAssigneeIds[0])
          : query.in('assigned_to', visibleAssigneeIds);
    }

    if (search) {
      query = query.or(buildIlikeAnyFilter(['title', 'description'], search));
    }

    if (status) {
      query = query.eq('status', status);
    } else if (excludeCancelled) {
      query = query.neq('status', 'cancelled');
    }

    if (priority) {
      query = query.eq('priority', priority);
    }

    if (category) {
      query = query.eq('category', category);
    }

    if (tags.length > 0) {
      query = query.overlaps('tags', tags);
    }

    if (assigneeId === 'unassigned') {
      query = query.is('assigned_to', null);
    } else if (assigneeId) {
      query = query.eq('assigned_to', assigneeId);
    }

    if (projectId === 'adhoc') {
      query = query.is('project_id', null);
    } else if (projectId) {
      query = query.eq('project_id', projectId);
    }

    if (milestoneId) {
      query = query.eq('milestone_id', milestoneId);
    }

    const from = (page - 1) * pageSize;
    const to = from + pageSize - 1;
    query = query.range(from, to);

    const { data: tasks, error, count } = await query;

    if (error) {
      console.error('Error fetching tasks:', error);
      return NextResponse.json({ error: 'Failed to fetch tasks' }, { status: 500 });
    }

    const taskRows = (tasks || []) as Array<TaskRow>;

    const projectNames = new Map<string, string>();
    const milestoneNames = new Map<string, string>();

    const projectIds = Array.from(
      new Set(taskRows.map((task) => task.project_id).filter((value): value is string => !!value))
    );
    const milestoneIds = Array.from(
      new Set(taskRows.map((task) => task.milestone_id).filter((value): value is string => !!value))
    );
    if (projectIds.length > 0) {
      const { data: projects } = await supabaseAdmin
        .from('projects')
        .select('id, name')
        .in('id', projectIds);
      for (const project of projects ?? []) projectNames.set(project.id, project.name);
    }
    if (milestoneIds.length > 0) {
      const { data: milestones } = await supabaseAdmin
        .from('project_milestones')
        .select('id, title')
        .in('id', milestoneIds);
      for (const milestone of milestones ?? []) milestoneNames.set(milestone.id, milestone.title);
    }

    const data = (await attachTaskPeople(supabaseAdmin, taskRows)).map((task) => ({
      ...task,
      project_name: task.project_id ? (projectNames.get(task.project_id) ?? null) : null,
      milestone_name: task.milestone_id ? (milestoneNames.get(task.milestone_id) ?? null) : null,
    }));

    return NextResponse.json({
      data,
      pagination: {
        page,
        pageSize,
        total: count || 0,
        totalPages: Math.ceil((count || 0) / pageSize),
      },
    });
  } catch (error) {
    console.error('Unexpected error in GET /api/tasks:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * POST /api/tasks
 * Create task
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await getTaskAuthedContext();

    if (!auth.ok) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    const { supabaseAdmin, user, role } = auth.context;

    const managementScope = await getWorkManagementScope(supabaseAdmin, user.id, role);
    const isAssigner = managementScope.isGlobal || managementScope.ledDepartmentIds.length > 0;

    const body = await request.json().catch(() => null);
    const parsed = taskCreateSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid request body', details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    // Non-admin users can only self-assign
    let assignedTo = parsed.data.assignedTo || null;
    if (!isAssigner) {
      assignedTo = user.id;
    }

    if (assignedTo && isAssigner) {
      // Use admin client for assignee validation too (users table may have RLS)
      const assigneeValidation = await validateTaskAssignee(supabaseAdmin, assignedTo);
      if (!assigneeValidation.ok) {
        return NextResponse.json(
          { error: assigneeValidation.error },
          { status: assigneeValidation.status }
        );
      }
      if (
        !(await canAssignUser(
          supabaseAdmin,
          user.id,
          role,
          assignedTo,
          parsed.data.projectId ?? null
        ))
      ) {
        return NextResponse.json(
          { error: 'You can only assign work to eligible members of a department you lead' },
          { status: 403 }
        );
      }
    }

    const projectLinkValidation = await validateTaskProjectLink(
      supabaseAdmin,
      parsed.data.projectId ?? null,
      parsed.data.milestoneId ?? null,
      user.id,
      role
    );
    if (!projectLinkValidation.ok) {
      return NextResponse.json(
        { error: projectLinkValidation.error },
        { status: projectLinkValidation.status }
      );
    }

    // Use admin client for INSERT — RLS tasks_insert_policy fails for
    // super_admin due to cross-table reference issues. Auth is enforced
    // at the application layer above (only super_admin can reach here).
    const { data, error } = await supabaseAdmin
      .from('tasks')
      .insert({
        title: parsed.data.title,
        description: parsed.data.description || null,
        assigned_to: assignedTo,
        assigned_by: user.id,
        priority: parsed.data.priority,
        status: parsed.data.status,
        category: parsed.data.category || null,
        tags: parsed.data.tags ?? [],
        due_date: parsed.data.dueDate || null,
        project_id: parsed.data.projectId ?? null,
        milestone_id: parsed.data.milestoneId ?? null,
        blocked_reason: parsed.data.blockedReason ?? null,
        created_by: user.id,
      })
      .select('*')
      .single();

    if (error || !data) {
      console.error('Error creating task:', error);
      return NextResponse.json(
        { error: getTaskWriteErrorMessage(error) },
        { status: error?.code === '42501' ? 403 : 500 }
      );
    }

    // Notify assignee about the new task
    if (data.assigned_to) {
      const assignerName = await getUserDisplayName(user.id);
      createNotification({
        userId: data.assigned_to,
        type: 'task_assigned',
        title: 'New Task Assigned',
        message: `${assignerName} assigned you a task: "${data.title}"`,
        link: '/tasks',
        metadata: { taskId: data.id, assignedBy: user.id },
      });
    }

    logActivity(supabaseAdmin, {
      userId: user.id,
      action: 'create_task',
      tableName: 'tasks',
      recordId: data.id,
      metadata: { title: data.title, assignedTo: data.assigned_to },
    });

    return NextResponse.json({ data }, { status: 201 });
  } catch (error) {
    console.error('Unexpected error in POST /api/tasks:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
